import {
  Client,
  Collection,
  Events,
  MessageFlags,
  REST,
  type ChatInputCommandInteraction,
  type MessageCreateOptions,
  type MessageEditOptions,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import { vi } from 'vitest';

export interface CapturedChannelMessage {
  id: string;
  channelId: string;
  payload: MessageCreateOptions;
}

export interface CapturedWebhookPost {
  channelId: string;
  url: string;
  body: Record<string, unknown>;
}

export interface CapturedRestCall {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  route: string;
  body?: unknown;
}

export interface FakeDiscordBoundaryOptions {
  appId: string;
  guildId: string;
  memberRoles?: Readonly<Record<string, readonly string[]>>;
  playFabProfiles?: Readonly<Record<string, { displayName: string; steamId?: string }>>;
}

interface FakeMessageRecord {
  id: string;
  author: { id: string };
  embeds: Array<{ footer?: { text?: string }; title?: string }>;
  content?: string;
  edit: (options: MessageEditOptions) => Promise<FakeMessageRecord>;
}

interface FakeWebhookRecord {
  id: string;
  owner: { id: string };
  token: string;
  url: string;
}

/**
 * Intercepts Discord gateway/REST and outbound webhook/PlayFab HTTP requests so the REAL
 * `createApplication` / `createRuntimeServices` / `createDiscordBot` run end-to-end with
 * zero external network access.
 */
export class FakeDiscordBoundary {
  private readonly appId: string;
  private readonly guildId: string;
  private readonly memberRoles: Readonly<Record<string, readonly string[]>>;
  private readonly playFabProfiles: Readonly<
    Record<string, { displayName: string; steamId?: string }>
  >;
  private readonly channelMessagesByChannel = new Map<string, FakeMessageRecord[]>();
  private readonly webhooksByChannel = new Map<string, FakeWebhookRecord[]>();
  private nextId = 1;
  private activeClient: Client | null = null;
  private restored = false;

  public registeredCommands: RESTPostAPIChatInputApplicationCommandsJSONBody[] = [];
  public readonly channelMessages: CapturedChannelMessage[] = [];
  public readonly webhookPosts: CapturedWebhookPost[] = [];
  public readonly restCalls: CapturedRestCall[] = [];
  public destroyed = false;

  constructor(options: FakeDiscordBoundaryOptions) {
    this.appId = options.appId;
    this.guildId = options.guildId;
    this.memberRoles = options.memberRoles ?? {};
    this.playFabProfiles = options.playFabProfiles ?? {};
  }

  get client(): Client {
    if (!this.activeClient) {
      throw new Error('Discord client has not logged in yet');
    }
    return this.activeClient;
  }

  install(): void {
    this.restored = false;

    vi.spyOn(REST.prototype, 'put').mockImplementation((route, options) => {
      const body = options?.body;
      this.restCalls.push({ method: 'PUT', route: String(route), body });
      if (
        String(route) === `/applications/${this.appId}/guilds/${this.guildId}/commands` &&
        Array.isArray(body)
      ) {
        this.registeredCommands = body as RESTPostAPIChatInputApplicationCommandsJSONBody[];
      }
      return Promise.resolve(body ?? []);
    });

    vi.spyOn(REST.prototype, 'post').mockImplementation((route, options) => {
      const body = options?.body;
      this.restCalls.push({ method: 'POST', route: String(route), body });
      const id = this.allocateSnowflake();
      const channelMatch = /^\/channels\/(\d+)\/messages$/.exec(String(route));
      if (channelMatch?.[1] && body && typeof body === 'object') {
        this.channelMessages.push({
          id,
          channelId: channelMatch[1],
          payload: body,
        });
      }
      return Promise.resolve({ id, embeds: [] });
    });

    vi.spyOn(REST.prototype, 'patch').mockImplementation((route, options) => {
      const body = options?.body;
      this.restCalls.push({ method: 'PATCH', route: String(route), body });
      return Promise.resolve({ id: this.allocateSnowflake(), embeds: [] });
    });

    vi.spyOn(REST.prototype, 'get').mockImplementation((route) => {
      this.restCalls.push({ method: 'GET', route: String(route) });
      return Promise.resolve({ id: this.allocateSnowflake(), embeds: [] });
    });

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const selfBoundary = this;

    vi.spyOn(Client.prototype, 'login').mockImplementation(function (this: Client) {
      selfBoundary.activeClient = this;
      selfBoundary.destroyed = false;

      Object.defineProperty(this, 'user', {
        configurable: true,
        writable: true,
        value: { id: selfBoundary.appId, tag: 'FrezzSmoke#0001', username: 'FrezzSmoke' },
      });

      const fakeChannels = {
        fetch: (channelId: string) => Promise.resolve(selfBoundary.getOrCreateChannel(channelId)),
      };
      Object.defineProperty(this, 'channels', {
        configurable: true,
        writable: true,
        value: fakeChannels,
      });

      const fakeGuilds = {
        fetch: (guildId: string) => {
          if (guildId !== selfBoundary.guildId) {
            return Promise.reject(new Error(`Unknown guild ${guildId}`));
          }
          return Promise.resolve({
            id: guildId,
            members: {
              fetch: (arg: string | { user: string }) => {
                const userId = typeof arg === 'string' ? arg : arg.user;
                const roleIds = selfBoundary.memberRoles[userId] ?? [];
                const cache = new Collection<string, { id: string }>(
                  roleIds.map((roleId) => [roleId, { id: roleId }]),
                );
                return Promise.resolve({ id: userId, roles: { cache } });
              },
            },
          });
        },
      };
      Object.defineProperty(this, 'guilds', {
        configurable: true,
        writable: true,
        value: fakeGuilds,
      });

      queueMicrotask(() => {
        this.emit(Events.ClientReady, this as Client<true>);
      });
      return Promise.resolve('fake-token');
    });

    vi.spyOn(Client.prototype, 'destroy').mockImplementation(function (this: Client) {
      selfBoundary.destroyed = true;
      this.removeAllListeners();
      return Promise.resolve();
    });

    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      this.handleFetch(input, init),
    );
  }

  restore(): void {
    if (this.restored) return;
    this.restored = true;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }

  /** Dispatches a synthetic slash-command interaction through the real `Events.InteractionCreate` listener. */
  async dispatchSlashCommand(options: {
    commandName: string;
    userId: string;
    username: string;
    roleIds: readonly string[];
    stringOptions?: Readonly<Record<string, string | null>>;
    integerOptions?: Readonly<Record<string, number | null>>;
    booleanOptions?: Readonly<Record<string, boolean | null>>;
  }): Promise<{
    deferred: boolean;
    ephemeral: boolean;
    replies: unknown[];
  }> {
    const replies: unknown[] = [];
    let deferred = false;
    let replied = false;
    let ephemeral = false;
    let resolveDone!: () => void;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      timer = setTimeout(() => {
        reject(new Error(`Slash command /${options.commandName} did not reply within 10s`));
      }, 10_000);
    });

    const interaction = {
      id: this.allocateSnowflake(),
      guildId: this.guildId,
      channelId: '100000000000000090',
      commandName: options.commandName,
      user: { id: options.userId, username: options.username, discriminator: '0' },
      member: { roles: [...options.roleIds] },
      get deferred() {
        return deferred;
      },
      get replied() {
        return replied;
      },
      inGuild: () => true,
      isChatInputCommand: () => true,
      isAutocomplete: () => false,
      isMessageComponent: () => false,
      isButton: () => false,
      isModalSubmit: () => false,
      options: {
        getString: (name: string, required?: boolean) => {
          const value = options.stringOptions?.[name] ?? null;
          if (required && value === null) throw new Error(`Missing required string option ${name}`);
          return value;
        },
        getInteger: (name: string, required?: boolean) => {
          const value = options.integerOptions?.[name] ?? null;
          if (required && value === null)
            throw new Error(`Missing required integer option ${name}`);
          return value;
        },
        getBoolean: (name: string) => options.booleanOptions?.[name] ?? null,
        getSubcommand: () => {
          throw new Error('No subcommand');
        },
      },
      deferReply: (opts?: { flags?: number }) => {
        deferred = true;
        ephemeral = Boolean(opts?.flags && (opts.flags & MessageFlags.Ephemeral) !== 0);
        return Promise.resolve();
      },
      editReply: (payload: unknown) => {
        replied = true;
        replies.push(payload);
        resolveDone();
        return Promise.resolve({ id: this.allocateSnowflake() });
      },
      reply: (payload: unknown) => {
        replied = true;
        replies.push(payload);
        resolveDone();
        return Promise.resolve({ id: this.allocateSnowflake() });
      },
      followUp: (payload: unknown) => {
        replies.push(payload);
        return Promise.resolve({ id: this.allocateSnowflake() });
      },
    } as unknown as ChatInputCommandInteraction;

    this.client.emit(Events.InteractionCreate, interaction);
    try {
      await done;
    } finally {
      clearTimeout(timer);
    }

    return { deferred, ephemeral, replies };
  }

  private allocateSnowflake(): string {
    const id = BigInt('110000000000000000') + BigInt(this.nextId++);
    return id.toString();
  }

  private getOrCreateChannel(channelId: string) {
    let storedMessages = this.channelMessagesByChannel.get(channelId);
    if (!storedMessages) {
      storedMessages = [];
      this.channelMessagesByChannel.set(channelId, storedMessages);
    }
    let hooks = this.webhooksByChannel.get(channelId);
    if (!hooks) {
      hooks = [];
      this.webhooksByChannel.set(channelId, hooks);
    }

    const createMessageRecord = (payload: MessageCreateOptions): FakeMessageRecord => {
      const id = this.allocateSnowflake();
      const record: FakeMessageRecord = {
        id,
        author: { id: this.appId },
        content: typeof payload.content === 'string' ? payload.content : undefined,
        embeds: (payload.embeds ?? []).map((embed) => {
          if (embed && typeof embed === 'object' && 'toJSON' in embed) {
            return (
              embed as { toJSON: () => { footer?: { text?: string }; title?: string } }
            ).toJSON();
          }
          return embed as { footer?: { text?: string }; title?: string };
        }),
        edit: (editOptions: MessageEditOptions) => {
          if (typeof editOptions.content === 'string') {
            record.content = editOptions.content;
          }
          if (editOptions.embeds) {
            record.embeds = editOptions.embeds.map((embed) => {
              if (embed && typeof embed === 'object' && 'toJSON' in embed) {
                return (
                  embed as { toJSON: () => { footer?: { text?: string }; title?: string } }
                ).toJSON();
              }
              return embed as { footer?: { text?: string }; title?: string };
            });
          }
          return Promise.resolve(record);
        },
      };
      return record;
    };

    return {
      id: channelId,
      isTextBased: () => true,
      isSendable: () => true,
      send: (payload: MessageCreateOptions) => {
        const record = createMessageRecord(payload);
        storedMessages.push(record);
        this.channelMessages.push({ id: record.id, channelId, payload });
        return Promise.resolve(record);
      },
      messages: {
        fetch: (arg: string | { limit?: number }) => {
          if (typeof arg === 'string') {
            const found = storedMessages.find((m) => m.id === arg);
            if (!found) return Promise.reject(new Error(`Unknown message ${arg}`));
            return Promise.resolve(found);
          }
          return Promise.resolve(new Collection(storedMessages.map((m) => [m.id, m])));
        },
      },
      fetchWebhooks: () => Promise.resolve(new Collection(hooks.map((hook) => [hook.id, hook]))),
      createWebhook: (opts: { name: string }) => {
        const id = this.allocateSnowflake();
        const token = `fake-token-${opts.name.toLowerCase()}`;
        const hook: FakeWebhookRecord = {
          id,
          owner: { id: this.appId },
          token,
          url: `https://discord.test/api/webhooks/${channelId}/${token}`,
        };
        hooks.push(hook);
        return Promise.resolve(hook);
      },
    };
  }

  private handleFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    const webhookMatch = /^https:\/\/discord\.test\/api\/webhooks\/(\d+)\/[^/?]+/.exec(url);
    if (webhookMatch?.[1]) {
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        parsed = { raw: rawBody };
      }
      this.webhookPosts.push({ channelId: webhookMatch[1], url, body: parsed });
      return Promise.resolve(new Response(null, { status: 204 }));
    }

    if (url.startsWith('https://12d56.playfabapi.com/')) {
      return Promise.resolve(this.handlePlayFabFetch(url, init));
    }

    return Promise.reject(
      new Error(`Unexpected external network request in startup smoke test: ${url}`),
    );
  }

  private handlePlayFabFetch(url: string, init?: RequestInit): Response {
    const bodyText = typeof init?.body === 'string' ? init.body : '{}';
    const body = JSON.parse(bodyText) as Record<string, unknown>;

    if (url.endsWith('/Client/LoginWithCustomID')) {
      return Response.json({
        code: 200,
        status: 'OK',
        data: { SessionTicket: 'fake-playfab-session-ticket' },
      });
    }

    if (url.endsWith('/Client/GetPlayerProfile')) {
      const id = typeof body.PlayFabId === 'string' ? body.PlayFabId.toUpperCase() : '';
      const profile = this.playFabProfiles[id];
      return Response.json({
        code: 200,
        status: 'OK',
        data: {
          PlayerProfile: {
            DisplayName: profile?.displayName ?? `Player_${id.slice(0, 6)}`,
            LinkedAccounts: profile?.steamId
              ? [{ Platform: 'Steam', PlatformUserId: profile.steamId }]
              : [],
          },
        },
      });
    }

    if (url.endsWith('/Client/GetAccountInfo')) {
      const id = typeof body.PlayFabId === 'string' ? body.PlayFabId.toUpperCase() : '';
      const profile = this.playFabProfiles[id];
      return Response.json({
        code: 200,
        status: 'OK',
        data: {
          AccountInfo: {
            TitleInfo: {
              DisplayName: profile?.displayName ?? `Player_${id.slice(0, 6)}`,
            },
            SteamInfo: profile?.steamId ? { SteamId: profile.steamId } : undefined,
          },
        },
      });
    }

    return Response.json({ code: 200, status: 'OK', data: {} });
  }
}
