import { EventEmitter } from 'node:events';
import type { ChatInputCommandInteraction, InteractionEditReplyOptions } from 'discord.js';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../config/index.js';
import type { OnlinePlayer, ServerChatEvent, ServerLiveState } from '../../../servers/index.js';
import { commands as allCommands } from '../index.js';
import { CommandRegistry } from '../registry.js';
import type { CommandContext } from '../types.js';
import {
  chatlogCommand,
  createChatlogCommand,
  createInfoCommand,
  createPingCommand,
  createPlayersCommand,
  createServerCommand,
  InMemoryChatLogStore,
  playersCommand,
  serverCommand,
  setDefaultChatLogStore,
  setDefaultInfoServerManager,
  statsCommand,
  type ChatLogEntry,
  type ChatLogStoreLike,
  type InfoServerLike,
  type InfoServerManagerLike,
} from './index.js';

const GUILD = '100000000000000001';
const OWNER_ROLE = '100000000000000002';
const MOD_ROLE = '100000000000000003';
const ADMIN_USER = '300000000000000001';
const EU_PLAYER_ID = 'AAAAAAAAAAAAAA';
const NA_PLAYER_ID = 'BBBBBBBBBBBBBB';

const DEFAULT_ROLES = [
  { name: 'Owner', ids: [OWNER_ROLE], commands: ['*'], receiveMentions: true },
  { name: 'Moderator', ids: [MOD_ROLE], commands: ['kick'], receiveMentions: false },
];

const DEFAULT_SERVERS = [
  {
    id: 'eu_1',
    name: 'EU #1',
    rcon: { host: '203.0.113.10', port: 27020, commandTimeoutMs: 5000 },
    status: { hideIpPort: false },
  },
  {
    id: 'na_1',
    name: 'NA #1',
    rcon: { host: '203.0.113.20', port: 27020, commandTimeoutMs: 5000 },
    status: { hideIpPort: true },
  },
];

function makeConfig(overrides: { servers?: unknown[] } = {}): AppConfig {
  return {
    discord: { guildId: GUILD, roles: DEFAULT_ROLES },
    servers: overrides.servers ?? DEFAULT_SERVERS,
  } as unknown as AppConfig;
}

function makeState(
  overrides: Partial<ServerLiveState> & Pick<ServerLiveState, 'serverId' | 'serverName'>,
): ServerLiveState {
  return {
    connected: true,
    clientState: 'authenticated',
    map: 'Contraband',
    gamemode: 'Skirmish',
    hostname: 'Freds Fights',
    maxPlayers: 32,
    matchState: null,
    rawMatchState: null,
    players: new Map(),
    admins: new Set(),
    adminsKnown: true,
    adminsRefreshedAt: new Date('2026-12-14T10:00:00.000Z'),
    lastConnectedAt: new Date('2026-12-14T10:00:00.000Z'),
    lastDisconnectedAt: null,
    downSince: null,
    downAlertSent: false,
    subscribedChannels: new Set(),
    ...overrides,
  };
}

function player(id: string, name: string): OnlinePlayer {
  return {
    playFabId: id,
    name,
    ping: 42,
    team: 'Blue',
    joinedAt: new Date('2026-12-14T10:00:00.000Z'),
  };
}

type StateSource = ServerLiveState | Error | (() => ServerLiveState);

function makeHandle(
  id: string,
  name: string,
  state: StateSource,
  extra: Partial<InfoServerLike> = {},
): InfoServerLike {
  const getState = (): ServerLiveState => {
    if (state instanceof Error) throw state;
    return typeof state === 'function' ? state() : state;
  };
  return {
    id,
    name,
    getState,
    getOnlinePlayers: () => [...getState().players.values()],
    ...extra,
  };
}

function makeManager(
  handles: InfoServerLike[],
  overrides: Partial<InfoServerManagerLike> = {},
): InfoServerManagerLike {
  const byId = new Map(handles.map((handle) => [handle.id, handle]));
  return {
    getAllServers: () => handles,
    getServer: (id) => byId.get(id),
    getServerState: (id) => byId.get(id)?.getState?.(),
    getOnlinePlayers: (id) => [...(byId.get(id)?.getOnlinePlayers?.() ?? [])],
    send: (id, command, options) => {
      const handle = byId.get(id);
      if (!handle?.send) return Promise.reject(new Error(`No RCON send for ${id}`));
      return handle.send(command, options);
    },
    ...overrides,
  };
}

interface FakeContextOptions {
  config?: AppConfig;
  roles?: string[];
  server?: string | null;
  count?: number | null;
  wsPing?: number | null;
}

function makeContext(options: FakeContextOptions = {}) {
  const replies: (string | InteractionEditReplyOptions)[] = [];
  const interaction = {
    id: 'i1',
    commandName: 'info',
    guildId: GUILD,
    user: { id: ADMIN_USER },
    member: { roles: options.roles ?? [OWNER_ROLE] },
    options: {
      getString: (name: string) => (name === 'server' ? (options.server ?? null) : null),
      getInteger: (name: string) => (name === 'count' ? (options.count ?? null) : null),
      getFocused: () => '',
    },
    client: options.wsPing === null ? undefined : { ws: { ping: options.wsPing ?? 42 } },
  } as unknown as ChatInputCommandInteraction;
  const ctx: CommandContext = {
    interaction,
    config: options.config ?? makeConfig(),
    logger: pino({ level: 'silent' }),
    reply: (payload) => {
      replies.push(payload);
      return Promise.resolve();
    },
  };
  const text = () =>
    replies
      .map((payload) => (typeof payload === 'string' ? payload : (payload.content ?? '')))
      .join('\n');
  return { ctx, replies, text };
}

afterEach(() => {
  setDefaultInfoServerManager(undefined);
  setDefaultChatLogStore(new InMemoryChatLogStore());
});

describe('info command registration', () => {
  it('registers the six info commands with the right access levels', () => {
    const names = allCommands.map((entry) => entry.data.name);
    expect(names).toEqual(
      expect.arrayContaining(['players', 'server', 'chatlog', 'info', 'ping', 'stats']),
    );
    expect(() => new CommandRegistry(allCommands)).not.toThrow();
    expect(playersCommand.access).toBe('restricted');
    expect(chatlogCommand.access).toBe('restricted');
    expect(serverCommand.access).toBe('public');
    expect(allCommands.find((entry) => entry.data.name === 'info')?.access).toBe('public');
    expect(allCommands.find((entry) => entry.data.name === 'ping')?.access).toBe('public');
    expect(statsCommand.access).toBe('public');
  });

  it('exposes optional server options with autocomplete', () => {
    for (const entry of [playersCommand, serverCommand, chatlogCommand]) {
      const serverOption = entry.data.options?.find((option) => option.name === 'server');
      expect(serverOption).toBeDefined();
      expect(serverOption && 'required' in serverOption ? serverOption.required : false).toBe(
        false,
      );
      expect(
        serverOption && 'autocomplete' in serverOption ? serverOption.autocomplete : false,
      ).toBe(true);
    }
  });
});

describe('/players', () => {
  it('lists online players with PlayFab IDs and reports offline servers non-fatally', async () => {
    const eu = makeHandle(
      'eu_1',
      'EU #1',
      makeState({
        serverId: 'eu_1',
        serverName: 'EU #1',
        players: new Map([
          [EU_PLAYER_ID, player(EU_PLAYER_ID, 'Alice')],
          [NA_PLAYER_ID, player(NA_PLAYER_ID, '*Neo* @everyone')],
        ]),
      }),
    );
    const na = makeHandle(
      'na_1',
      'NA #1',
      makeState({
        serverId: 'na_1',
        serverName: 'NA #1',
        connected: false,
        clientState: 'disconnected',
      }),
    );
    const command = createPlayersCommand({ manager: makeManager([eu, na]) });
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    const output = text();
    expect(output).toContain('EU #1');
    expect(output).toContain('online');
    expect(output).toContain('Alice');
    expect(output).toContain(`\`${EU_PLAYER_ID}\``);
    expect(output).toContain('\\*Neo\\*');
    expect(output).not.toContain('*Neo*');
    expect(output).not.toContain('@everyone');
    expect(output).toContain('NA #1');
    expect(output).toContain('offline');
    expect(output).toContain('disconnected');
  });

  it('filters to the selected server', async () => {
    const eu = makeHandle(
      'eu_1',
      'EU #1',
      makeState({
        serverId: 'eu_1',
        serverName: 'EU #1',
        players: new Map([[EU_PLAYER_ID, player(EU_PLAYER_ID, 'Alice')]]),
      }),
    );
    const na = makeHandle(
      'na_1',
      'NA #1',
      makeState({
        serverId: 'na_1',
        serverName: 'NA #1',
        players: new Map([[NA_PLAYER_ID, player(NA_PLAYER_ID, 'Bob')]]),
      }),
    );
    const command = createPlayersCommand({ manager: makeManager([eu, na]) });
    const { ctx, text } = makeContext({ server: 'na_1' });

    await command.execute(ctx);

    expect(text()).toContain('NA #1');
    expect(text()).toContain('Bob');
    expect(text()).not.toContain('EU #1');
  });

  it('denies non-admins without touching server state', async () => {
    const getAllServers = vi.fn(() => []);
    const command = createPlayersCommand({
      manager: makeManager([], { getAllServers }),
    });
    const { ctx, text } = makeContext({ roles: [MOD_ROLE] });

    await command.execute(ctx);

    expect(text()).toContain('permission');
    expect(text()).toContain('administrators');
    expect(getAllServers).not.toHaveBeenCalled();
  });

  it('rejects an unknown selected server', async () => {
    const command = createPlayersCommand({ manager: makeManager([]) });
    const { ctx, text } = makeContext({ server: 'xx_9' });

    await command.execute(ctx);

    expect(text()).toContain('Unknown server');
  });

  it('isolates a throwing server and escapes the error', async () => {
    const eu = makeHandle('eu_1', 'EU #1', new Error('boom *markdown* @everyone'));
    const na = makeHandle(
      'na_1',
      'NA #1',
      makeState({
        serverId: 'na_1',
        serverName: 'NA #1',
        players: new Map([[NA_PLAYER_ID, player(NA_PLAYER_ID, 'Bob')]]),
      }),
    );
    const command = createPlayersCommand({ manager: makeManager([eu, na]) });
    const { ctx, text } = makeContext();

    await expect(command.execute(ctx)).resolves.toBeUndefined();

    const output = text();
    expect(output).toContain('EU #1');
    expect(output).toContain('boom \\*markdown\\*');
    expect(output).not.toContain('*markdown*');
    expect(output).not.toContain('@everyone');
    expect(output).toContain('NA #1');
    expect(output).toContain('Bob');
  });

  it('reports a configured server with no live state', async () => {
    const command = createPlayersCommand({ manager: makeManager([]) });
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    expect(text()).toContain('EU #1');
    expect(text()).toContain('offline (no live state available)');
    expect(text()).toContain('NA #1');
  });

  it('reports when the server manager is not configured', async () => {
    const command = createPlayersCommand();
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    expect(text()).toContain('Server manager is not configured.');
  });
});

describe('/server', () => {
  it('summarises all servers, including dead servers and connection hiding', async () => {
    const eu = makeHandle(
      'eu_1',
      'EU #1',
      makeState({
        serverId: 'eu_1',
        serverName: 'EU #1',
        players: new Map([
          [EU_PLAYER_ID, player(EU_PLAYER_ID, 'Alice')],
          [NA_PLAYER_ID, player(NA_PLAYER_ID, 'Bob')],
        ]),
      }),
    );
    const na = makeHandle(
      'na_1',
      'NA #1',
      makeState({
        serverId: 'na_1',
        serverName: 'NA #1',
        connected: false,
        clientState: 'disconnected',
        map: 'Camp',
        gamemode: 'Frontline',
      }),
    );
    const command = createServerCommand({ manager: makeManager([eu, na]) });
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    const output = text();
    expect(output).toContain('**EU #1** — online');
    expect(output).toContain('Map: Contraband | Mode: Skirmish');
    expect(output).toContain('Players: 2/32');
    expect(output).toContain('Connect: 203.0.113.10:27020');
    expect(output).toContain('**NA #1** — offline (disconnected)');
    expect(output).toContain('Map: Camp | Mode: Frontline');
    expect(output).toContain('Connect: hidden');
  });

  it('filters to the selected server', async () => {
    const eu = makeHandle('eu_1', 'EU #1', makeState({ serverId: 'eu_1', serverName: 'EU #1' }));
    const na = makeHandle('na_1', 'NA #1', makeState({ serverId: 'na_1', serverName: 'NA #1' }));
    const command = createServerCommand({ manager: makeManager([eu, na]) });
    const { ctx, text } = makeContext({ server: 'eu_1' });

    await command.execute(ctx);

    expect(text()).toContain('EU #1');
    expect(text()).not.toContain('NA #1');
  });

  it('reports a throwing server without breaking the others', async () => {
    const eu = makeHandle('eu_1', 'EU #1', new Error('state broke'));
    const na = makeHandle('na_1', 'NA #1', makeState({ serverId: 'na_1', serverName: 'NA #1' }));
    const command = createServerCommand({ manager: makeManager([eu, na]) });
    const { ctx, text } = makeContext();

    await expect(command.execute(ctx)).resolves.toBeUndefined();

    expect(text()).toContain('EU #1');
    expect(text()).toContain('state broke');
    expect(text()).toContain('NA #1');
    expect(text()).toContain('online');
  });

  it('reports configured servers with no live state and connection details', async () => {
    const command = createServerCommand({ manager: makeManager([]) });
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    expect(text()).toContain('EU #1');
    expect(text()).toContain('offline (no live state available)');
    expect(text()).toContain('Connect: 203.0.113.10:27020');
    expect(text()).toContain('NA #1');
    expect(text()).toContain('Connect: hidden');
  });

  it('reports when the server manager is not configured', async () => {
    const command = createServerCommand();
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    expect(text()).toContain('Server manager is not configured.');
  });
});

describe('/chatlog', () => {
  function seedStore() {
    const store = new InMemoryChatLogStore();
    store.record({
      serverId: 'eu_1',
      timestamp: new Date('2026-12-14T12:00:01.000Z'),
      playerName: 'Alice',
      channel: 'ALL',
      message: 'first message',
    });
    store.record({
      serverId: 'eu_1',
      timestamp: new Date('2026-12-14T12:00:02.000Z'),
      playerName: 'Alice',
      channel: 'ALL',
      message: 'second message',
    });
    store.record({
      serverId: 'eu_1',
      timestamp: new Date('2026-12-14T12:00:03.000Z'),
      playerName: '*Bob*',
      channel: 'ADMIN',
      message: '*bold* @everyone <@123>',
    });
    store.record({
      serverId: 'na_1',
      timestamp: new Date('2026-12-14T12:00:04.000Z'),
      playerName: 'Carol',
      channel: 'TEAM',
      message: 'na message',
    });
    return store;
  }

  it('shows the requested recent lines, escapes text, and reports dead servers', async () => {
    const manager = makeManager([
      makeHandle('eu_1', 'EU #1', makeState({ serverId: 'eu_1', serverName: 'EU #1' })),
      makeHandle(
        'na_1',
        'NA #1',
        makeState({
          serverId: 'na_1',
          serverName: 'NA #1',
          connected: false,
          clientState: 'disconnected',
        }),
      ),
    ]);
    const store = seedStore();
    const command = createChatlogCommand({ manager, store });
    const { ctx, text } = makeContext({ count: 2 });

    await command.execute(ctx);

    const output = text();
    expect(output).toContain('**EU #1**');
    expect(output).not.toContain('first message');
    expect(output).toContain('second message');
    expect(output).toContain('[12:00:03]');
    expect(output).toContain('\\*Bob\\*');
    expect(output).not.toContain('*Bob*');
    expect(output).toContain('\\*bold\\*');
    expect(output).not.toContain('*bold*');
    expect(output).not.toContain('@everyone');
    expect(output).not.toContain('<@123>');
    expect(output).toContain('**NA #1** — offline (disconnected)');
    expect(output).toContain('na message');
  });

  it('denies non-admins without reading the store', async () => {
    const recent = vi.fn(() => []);
    const store: ChatLogStoreLike = { recent };
    const command = createChatlogCommand({ manager: makeManager([]), store });
    const { ctx, text } = makeContext({ roles: [MOD_ROLE] });

    await command.execute(ctx);

    expect(text()).toContain('permission');
    expect(text()).toContain('administrators');
    expect(recent).not.toHaveBeenCalled();
  });

  it('validates count bounds and defaults to 10', async () => {
    const recent = vi.fn(() => []);
    const store: ChatLogStoreLike = { recent };
    const manager = makeManager([
      makeHandle('eu_1', 'EU #1', makeState({ serverId: 'eu_1', serverName: 'EU #1' })),
      makeHandle('na_1', 'NA #1', makeState({ serverId: 'na_1', serverName: 'NA #1' })),
    ]);
    const command = createChatlogCommand({ manager, store });

    for (const count of [0, 51]) {
      const { ctx, text } = makeContext({ count });
      await command.execute(ctx);
      expect(text()).toContain('Count must be between 1 and 50.');
    }
    expect(recent).not.toHaveBeenCalled();

    const { ctx, text } = makeContext();
    await command.execute(ctx);
    expect(recent).toHaveBeenCalledWith('eu_1', 10);
    expect(text()).toContain('No recent chat messages.');
  });

  it('isolates a store failure on one server', async () => {
    const entries: ChatLogEntry[] = [
      {
        serverId: 'na_1',
        timestamp: new Date('2026-12-14T12:00:04.000Z'),
        playerName: 'Carol',
        channel: 'TEAM',
        message: 'still here',
      },
    ];
    const store: ChatLogStoreLike = {
      recent: (serverId) => {
        if (serverId === 'eu_1') throw new Error('db *down* @everyone');
        return entries;
      },
    };
    const manager = makeManager([
      makeHandle(
        'eu_1',
        'EU #1',
        makeState({
          serverId: 'eu_1',
          serverName: 'EU #1',
          connected: false,
          clientState: 'disconnected',
        }),
      ),
      makeHandle('na_1', 'NA #1', makeState({ serverId: 'na_1', serverName: 'NA #1' })),
    ]);
    const command = createChatlogCommand({ manager, store });
    const { ctx, text } = makeContext();

    await expect(command.execute(ctx)).resolves.toBeUndefined();

    const output = text();
    expect(output).toContain('**EU #1** — offline (disconnected)');
    expect(output).toContain('Could not load chat log: db \\*down\\*');
    expect(output).not.toContain('*down*');
    expect(output).not.toContain('@everyone');
    expect(output).toContain('still here');
  });

  it('rejects an unknown selected server', async () => {
    const command = createChatlogCommand({
      manager: makeManager([]),
      store: new InMemoryChatLogStore(),
    });
    const { ctx, text } = makeContext({ server: 'xx_9' });

    await command.execute(ctx);

    expect(text()).toContain('Unknown server');
  });

  it('works with an injected store when no manager is configured', async () => {
    const store = new InMemoryChatLogStore();
    store.record({
      serverId: 'eu_1',
      timestamp: new Date('2026-12-14T12:00:00.000Z'),
      playerName: 'Alice',
      message: 'stored line',
    });
    const command = createChatlogCommand({ store });
    const { ctx, text } = makeContext({ server: 'eu_1' });

    await command.execute(ctx);

    expect(text()).toContain('EU #1');
    expect(text()).toContain('stored line');
  });

  it('captures live chat events from the default manager into the default store', async () => {
    const emitter = new EventEmitter();
    const handle = makeHandle(
      'eu_1',
      'EU #1',
      makeState({ serverId: 'eu_1', serverName: 'EU #1' }),
    );
    const manager: InfoServerManagerLike = Object.assign(emitter, {
      getAllServers: () => [handle],
      getServer: (id: string) => (id === 'eu_1' ? handle : undefined),
      getServerState: (id: string) => (id === 'eu_1' ? handle.getState?.() : undefined),
    });
    setDefaultChatLogStore(new InMemoryChatLogStore());
    setDefaultInfoServerManager(manager);
    const event: ServerChatEvent = {
      serverId: 'eu_1',
      serverName: 'EU #1',
      event: {
        type: 'chat',
        playFabId: EU_PLAYER_ID,
        name: 'LivePlayer',
        channel: 'ALL',
        message: 'live *hello* @everyone',
        raw: 'Chat: ...',
      },
    };
    emitter.emit('chat', event);

    const { ctx, text } = makeContext();
    await chatlogCommand.execute(ctx);

    const output = text();
    expect(output).toContain('LivePlayer');
    expect(output).toContain('live \\*hello\\*');
    expect(output).not.toContain('@everyone');
  });
});

describe('/info', () => {
  it('shows map, info, match state and connection details for every server', async () => {
    const manager = makeManager([
      makeHandle(
        'eu_1',
        'EU #1',
        makeState({
          serverId: 'eu_1',
          serverName: 'EU #1',
          hostname: 'Freds *EU*',
          map: 'Contraband',
          gamemode: 'Skirmish',
          matchState: 'in_progress',
          rawMatchState: 'In Progress',
          players: new Map([[EU_PLAYER_ID, player(EU_PLAYER_ID, 'Alice')]]),
        }),
      ),
      makeHandle(
        'na_1',
        'NA #1',
        makeState({
          serverId: 'na_1',
          serverName: 'NA #1',
          connected: false,
          clientState: 'disconnected',
          hostname: 'Freds NA',
          map: 'Camp',
          gamemode: 'Frontline',
          lastDisconnectedAt: new Date('2026-12-14T11:00:00.000Z'),
          downSince: new Date('2026-12-14T11:05:00.000Z'),
        }),
      ),
    ]);
    const command = createInfoCommand({ manager });
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    const output = text();
    expect(output).toContain('**EU #1** — online');
    expect(output).toContain('Hostname: Freds \\*EU\\*');
    expect(output).not.toContain('Freds *EU*');
    expect(output).toContain('Map: Contraband');
    expect(output).toContain('Mode: Skirmish');
    expect(output).toContain('Players: 1/32');
    expect(output).toContain('Match: In Progress');
    expect(output).toContain('Connect: 203.0.113.10:27020');
    expect(output).toContain('**NA #1** — offline (disconnected)');
    expect(output).toContain('Last disconnected: 2026-12-14 11:00:00 UTC');
    expect(output).toContain('Down since: 2026-12-14 11:05:00 UTC');
    expect(output).toContain('Connect: hidden');
  });

  it('filters to the selected server', async () => {
    const manager = makeManager([
      makeHandle('eu_1', 'EU #1', makeState({ serverId: 'eu_1', serverName: 'EU #1' })),
      makeHandle('na_1', 'NA #1', makeState({ serverId: 'na_1', serverName: 'NA #1' })),
    ]);
    const command = createInfoCommand({ manager });
    const { ctx, text } = makeContext({ server: 'eu_1' });

    await command.execute(ctx);

    expect(text()).toContain('EU #1');
    expect(text()).not.toContain('NA #1');
  });

  it('isolates a throwing server and escapes the error', async () => {
    const manager = makeManager([
      makeHandle('eu_1', 'EU #1', new Error('read *failed*')),
      makeHandle('na_1', 'NA #1', makeState({ serverId: 'na_1', serverName: 'NA #1' })),
    ]);
    const command = createInfoCommand({ manager });
    const { ctx, text } = makeContext();

    await expect(command.execute(ctx)).resolves.toBeUndefined();

    expect(text()).toContain('read \\*failed\\*');
    expect(text()).not.toContain('read *failed*');
    expect(text()).toContain('NA #1');
  });

  it('reports configured servers with no live state', async () => {
    const command = createInfoCommand({ manager: makeManager([]) });
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    expect(text()).toContain('EU #1');
    expect(text()).toContain('offline (no live state available)');
    expect(text()).toContain('Connect: 203.0.113.10:27020');
  });

  it('reports when the server manager is not configured', async () => {
    const command = createInfoCommand();
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    expect(text()).toContain('Server manager is not configured.');
  });
});

describe('/ping', () => {
  it('reports gateway latency and per-server RCON latency without probing offline servers', async () => {
    const euSend = vi.fn(() => Promise.resolve('Server is alive'));
    const naSend = vi.fn(() => Promise.resolve('Server is alive'));
    const manager = makeManager([
      makeHandle('eu_1', 'EU #1', makeState({ serverId: 'eu_1', serverName: 'EU #1' }), {
        send: euSend,
      }),
      makeHandle(
        'na_1',
        'NA #1',
        makeState({
          serverId: 'na_1',
          serverName: 'NA #1',
          connected: false,
          clientState: 'disconnected',
        }),
        { send: naSend },
      ),
    ]);
    let clock = 1000;
    const command = createPingCommand({
      manager,
      now: () => {
        const value = clock;
        clock += 25;
        return value;
      },
    });
    const { ctx, text } = makeContext({ wsPing: 42 });

    await command.execute(ctx);

    const output = text();
    expect(output).toContain('**Pong**');
    expect(output).toContain('Discord gateway: 42 ms');
    expect(output).toContain('EU #1**: 25 ms (online)');
    expect(output).toContain('NA #1**: offline (disconnected)');
    expect(euSend).toHaveBeenCalledWith('alive', { timeoutMs: 3000 });
    expect(naSend).not.toHaveBeenCalled();
  });

  it('isolates a failing RCON probe and escapes the error', async () => {
    const manager = makeManager([
      makeHandle('eu_1', 'EU #1', makeState({ serverId: 'eu_1', serverName: 'EU #1' }), {
        send: () => Promise.reject(new Error('rcon *timeout* @everyone')),
      }),
      makeHandle('na_1', 'NA #1', makeState({ serverId: 'na_1', serverName: 'NA #1' }), {
        send: () => Promise.resolve('Server is alive'),
      }),
    ]);
    let clock = 0;
    const command = createPingCommand({
      manager,
      now: () => {
        clock += 10;
        return clock;
      },
    });
    const { ctx, text } = makeContext();

    await expect(command.execute(ctx)).resolves.toBeUndefined();

    const output = text();
    expect(output).toContain('EU #1**: latency error — rcon \\*timeout\\*');
    expect(output).not.toContain('*timeout*');
    expect(output).not.toContain('@everyone');
    expect(output).toContain('NA #1**: 10 ms (online)');
  });

  it('times out a hanging RCON probe without breaking other servers', async () => {
    const hanging = new Promise<string>(() => undefined);
    const manager = makeManager([
      makeHandle('eu_1', 'EU #1', makeState({ serverId: 'eu_1', serverName: 'EU #1' }), {
        send: () => hanging,
      }),
      makeHandle('na_1', 'NA #1', makeState({ serverId: 'na_1', serverName: 'NA #1' }), {
        send: () => Promise.resolve('Server is alive'),
      }),
    ]);
    const command = createPingCommand({
      manager,
      rconTimeoutMs: 10,
      now: () => 100,
    });
    const { ctx, text } = makeContext();

    await expect(command.execute(ctx)).resolves.toBeUndefined();

    const output = text();
    expect(output).toContain('EU #1**: latency error');
    expect(output).toContain('timed out after 10ms');
    expect(output).toContain('NA #1**: 0 ms (online)');
  });

  it('reports an alive failure response as unreachable', async () => {
    const manager = makeManager([
      makeHandle('eu_1', 'EU #1', makeState({ serverId: 'eu_1', serverName: 'EU #1' }), {
        send: () => Promise.resolve('Not connected'),
      }),
    ]);
    const command = createPingCommand({ manager, now: () => 0 });
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    expect(text()).toContain('EU #1**: unreachable');
    expect(text()).toContain('Not connected');
  });

  it('reports when RCON send is unavailable for an online server', async () => {
    const manager = makeManager(
      [makeHandle('eu_1', 'EU #1', makeState({ serverId: 'eu_1', serverName: 'EU #1' }))],
      { send: undefined },
    );
    const command = createPingCommand({ manager });
    const { ctx, text } = makeContext();

    await command.execute(ctx);

    expect(text()).toContain('online (latency unavailable');
  });

  it('reports when the server manager is not configured and when gateway ping is unavailable', async () => {
    const command = createPingCommand();
    const { ctx, text } = makeContext({ wsPing: null });

    await command.execute(ctx);

    const output = text();
    expect(output).toContain('**Pong**');
    expect(output).toContain('Discord gateway: unavailable');
    expect(output).toContain('Server manager is not configured.');
  });
});
