import {
  MessageFlags,
  REST,
  type ChatInputCommandInteraction,
  type Interaction,
  type InteractionEditReplyOptions,
} from 'discord.js';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, ServerConfig } from '../../../config/index.js';
import { AdminActionModel } from '../../../db/index.js';
import { RconDisconnectedError, RconTimeoutError } from '../../../rcon/index.js';
import { createInteractionHandler, MESSAGES } from '../../router.js';
import { commands as allCommands } from '../index.js';
import { CommandRegistry } from '../registry.js';
import type { CommandContext, SlashCommand } from '../types.js';
import {
  buildAdminActionAuditUpdate,
  createAdminActionRconAuditStore,
  createDiscordChannelAuditSink,
  createRconCommand,
  formatRconAuditMessage,
  formatRconSuccessReply,
  getDefaultRconAuditSink,
  getDefaultRconAuditStore,
  getDefaultRconServerManager,
  getFallbackRconAuditSink,
  MAX_RCON_COMMAND_LENGTH,
  ownerDeniedMessage,
  RCON_AUDIT_MESSAGE_LIMIT,
  RCON_AUDIT_TEXT_LIMIT,
  RCON_REPLY_LIMIT,
  redactSecrets,
  resolveOwnerDiscordId,
  rconCommand,
  sanitizeDiscordError,
  setDefaultRconAuditSink,
  setDefaultRconAuditStore,
  setDefaultRconServerManager,
  validateRconCommand,
  type RconAuditEntry,
  type RconAuditSink,
  type RconAuditStore,
  type RconServerManagerLike,
} from './index.js';

const GUILD = '100000000000000001';
const OWNER_ROLE = '100000000000000002';
const HEAD_ADMIN_ROLE = '100000000000000005';
const OWNER_ID = '300000000000000001';
const NON_OWNER_ID = '300000000000000002';
const AUDIT_CHANNEL = '100000000000000021';
const RCON_PASSWORD = 'rcon-super-secret-password';
const DISCORD_TOKEN = 'discord-super-secret-token';
const CLOCK = new Date('2026-12-14T12:34:56.789Z');

const EU_SERVER: ServerConfig = {
  id: 'eu_1',
  name: 'EU #1',
  rcon: {
    host: '203.0.113.10',
    port: 27020,
    commandTimeoutMs: 2500,
    password: RCON_PASSWORD,
  },
  ignoreGlobalPunishments: false,
  adminListSaving: false,
  saveAdminActivity: true,
  teleportSystem: false,
  automod: false,
  whitelist: { enabled: false, kickOnlineOnEnable: true },
  punishments: { save: true },
  killstreaks: { enabled: false, countBotKills: false },
  status: { updateIntervalSeconds: 60, showPlayerList: true, hideIpPort: false },
  mapVote: {
    enabled: false,
    voteDurationSeconds: 60,
    cooldownSeconds: 600,
    initialDelaySeconds: 120,
    threshold: 0.5,
    maps: [],
  },
  serverDown: { afterMinutes: 5, pingRoles: [] },
  stats: {},
  logChannels: { audit: AUDIT_CHANNEL },
  ingameCommands: [],
};

function makeConfig(
  options: {
    ownerId?: string | undefined;
    envOwnerId?: string;
    servers?: ServerConfig[];
  } = {},
): AppConfig {
  const env: Record<string, unknown> = {
    DISCORD_TOKEN,
    DISCORD_APP_ID: '100000000000000099',
    MONGODB_URI: 'mongodb://user:db-secret@127.0.0.1/frezz',
    PLAYFAB_CUSTOM_ID: 'playfab-secret-id',
    CONFIG_PATH: 'config.json',
  };
  if (options.envOwnerId !== undefined) env.OWNER_DISCORD_ID = options.envOwnerId;

  return {
    discord: {
      guildId: GUILD,
      ...(options.ownerId !== undefined ? { ownerId: options.ownerId } : {}),
      roles: [
        { name: 'Owner', ids: [OWNER_ROLE], commands: ['*'], receiveMentions: false },
        { name: 'Head Admin', ids: [HEAD_ADMIN_ROLE], commands: ['*'], receiveMentions: false },
      ],
    },
    env,
    servers: options.servers ?? [EU_SERVER],
  } as unknown as AppConfig;
}

interface FakeContextOptions {
  config?: AppConfig;
  userId?: string;
  username?: string;
  server?: string | null;
  command?: string | null;
  ctxServer?: ServerConfig;
  logger?: CommandContext['logger'];
}

function makeContext(options: FakeContextOptions = {}) {
  const replies: (string | InteractionEditReplyOptions)[] = [];
  const interaction = {
    id: 'i1',
    commandName: 'rcon',
    guildId: GUILD,
    user: { id: options.userId ?? OWNER_ID, username: options.username ?? 'owner_user' },
    member: { roles: [] },
    options: {
      getString: (name: string) => {
        if (name === 'server') return options.server === undefined ? 'eu_1' : options.server;
        if (name === 'command')
          return options.command === undefined ? 'say hello' : options.command;
        return null;
      },
    },
  } as unknown as ChatInputCommandInteraction;
  const ctx: CommandContext = {
    interaction,
    config: options.config ?? makeConfig({ ownerId: OWNER_ID }),
    ...(options.ctxServer !== undefined ? { server: options.ctxServer } : {}),
    logger: options.logger ?? pino({ level: 'silent' }),
    reply: (payload) => {
      replies.push(payload);
      return Promise.resolve();
    },
  };
  const text = (): string =>
    replies
      .map((payload) => (typeof payload === 'string' ? payload : (payload.content ?? '')))
      .join('\n');
  return { ctx, replies, text };
}

function makeAuditCapture() {
  const sinkEntries: RconAuditEntry[] = [];
  const storeEntries: RconAuditEntry[] = [];
  const sink = vi.fn<RconAuditSink>((entry) => {
    sinkEntries.push(entry);
  });
  const store: RconAuditStore = {
    record: vi.fn((entry: RconAuditEntry) => {
      storeEntries.push(entry);
    }),
  };
  return { sink, store, sinkEntries, storeEntries };
}

interface RunOptions extends FakeContextOptions {
  manager?: RconServerManagerLike;
  timeoutMs?: number;
  maxCommandLength?: number;
  ownerDiscordId?: string;
  auditSink?: RconAuditSink;
  auditStore?: RconAuditStore;
}

async function runRcon(options: RunOptions = {}) {
  const audit = makeAuditCapture();
  const command = createRconCommand({
    manager: options.manager,
    auditSink: options.auditSink ?? audit.sink,
    auditStore: options.auditStore ?? audit.store,
    now: () => new Date(CLOCK.getTime()),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxCommandLength !== undefined
      ? { maxCommandLength: options.maxCommandLength }
      : {}),
    ...(options.ownerDiscordId !== undefined ? { ownerDiscordId: options.ownerDiscordId } : {}),
  });
  const context = makeContext(options);
  await command.execute(context.ctx);
  return { ...context, ...audit, command };
}

afterEach(() => {
  setDefaultRconServerManager(undefined);
  setDefaultRconAuditSink(undefined);
  setDefaultRconAuditStore(undefined);
  vi.restoreAllMocks();
});

describe('/rcon command definition and registration', () => {
  it('registers /rcon as public-router/ephemeral with strict owner check in execute', () => {
    expect(rconCommand.data.name).toBe('rcon');
    // Public at the router so execute handles the owner-ID check and audits every member.
    expect(rconCommand.access).toBe('public');
    expect(rconCommand.serverOption).toBe(true);
    expect(rconCommand.visibility).toBe('ephemeral');
    expect(rconCommand.data.default_member_permissions).toBe('0');
    expect(rconCommand.onRejected).toBeTypeOf('function');

    const options = rconCommand.data.options ?? [];
    const server = options.find((option) => option.name === 'server');
    const command = options.find((option) => option.name === 'command');
    expect(server && 'required' in server ? server.required : false).toBe(true);
    expect(command && 'required' in command ? command.required : false).toBe(true);
    expect(command && 'max_length' in command ? command.max_length : undefined).toBe(
      MAX_RCON_COMMAND_LENGTH,
    );
    expect(allCommands.map((entry) => entry.data.name)).toContain('rcon');
    expect(() => new CommandRegistry(allCommands)).not.toThrow();
  });

  it('resolves owner identity from explicit override, config, then env (fail closed when absent)', () => {
    expect(resolveOwnerDiscordId(undefined)).toBeUndefined();
    expect(resolveOwnerDiscordId({})).toBeUndefined();
    expect(resolveOwnerDiscordId({ env: { OWNER_DISCORD_ID: OWNER_ID } })).toBe(OWNER_ID);
    expect(resolveOwnerDiscordId({ discord: { ownerId: NON_OWNER_ID } })).toBe(NON_OWNER_ID);
    expect(
      resolveOwnerDiscordId(
        { discord: { ownerId: NON_OWNER_ID }, env: { OWNER_DISCORD_ID: OWNER_ID } },
        undefined,
      ),
    ).toBe(NON_OWNER_ID);
    expect(resolveOwnerDiscordId({ discord: { ownerId: NON_OWNER_ID } }, OWNER_ID)).toBe(OWNER_ID);
  });
});

describe('/rcon owner-only access', () => {
  it('allows the configured owner, sends via ServerManager.send with timeout, and replies with output', async () => {
    const manager = {
      send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('Alive\nMap: Contraband'),
    };
    const { text, sinkEntries, storeEntries } = await runRcon({
      config: makeConfig({ ownerId: OWNER_ID }),
      server: 'eu_1',
      command: '  say hello  ',
      manager,
    });

    expect(manager.send).toHaveBeenCalledWith('eu_1', 'say hello', { timeoutMs: 2500 });
    expect(text()).toContain('**RCON on EU #1**');
    expect(text()).toContain('Command: `say hello`');
    expect(text()).toContain('Alive');
    expect(text()).toContain('Map: Contraband');

    expect(sinkEntries).toHaveLength(1);
    expect(storeEntries).toHaveLength(1);
    const entry = sinkEntries[0];
    expect(entry).toMatchObject({
      type: 'rcon',
      source: 'discord',
      serverId: 'eu_1',
      serverName: 'EU #1',
      channelId: AUDIT_CHANNEL,
      adminKey: `discord:${OWNER_ID}`,
      adminDiscordId: OWNER_ID,
      adminName: 'owner_user',
      command: 'say hello',
      timestamp: CLOCK.toISOString(),
      date: '2026-12-14',
      outcome: 'success',
      success: true,
      error: null,
    });
    expect(entry?.response).toContain('Alive');
    expect(storeEntries[0]).toEqual(entry);
  });

  it('allows the owner configured via env OWNER_DISCORD_ID and honours a timeout override', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const { text, storeEntries } = await runRcon({
      config: makeConfig({ envOwnerId: OWNER_ID }),
      manager,
      timeoutMs: 777,
    });
    expect(manager.send).toHaveBeenCalledWith('eu_1', 'say hello', { timeoutMs: 777 });
    expect(text()).toContain('OK');
    expect(storeEntries[0]?.outcome).toBe('success');
  });

  it('denies a non-owner clearly without leaking data, sending RCON, or running validation', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>() };
    const { text, sinkEntries, storeEntries } = await runRcon({
      config: makeConfig({ ownerId: OWNER_ID }),
      userId: NON_OWNER_ID,
      username: 'intruder',
      server: 'eu_1',
      command: 'say secret-command-value',
      manager,
    });

    expect(manager.send).not.toHaveBeenCalled();
    expect(text()).toBe(ownerDeniedMessage());
    expect(text()).not.toContain('EU #1');
    expect(text()).not.toContain('secret-command-value');
    expect(text()).not.toContain(OWNER_ID);
    expect(text()).not.toContain(RCON_PASSWORD);
    expect(sinkEntries).toHaveLength(1);
    expect(storeEntries).toHaveLength(0);
    expect(sinkEntries[0]).toMatchObject({
      type: 'rcon',
      source: 'discord',
      serverId: 'eu_1',
      serverName: 'EU #1',
      channelId: AUDIT_CHANNEL,
      adminDiscordId: NON_OWNER_ID,
      adminName: 'intruder',
      outcome: 'denied',
      success: false,
      error: 'Only the bot owner may run /rcon.',
    });
    expect(storeEntries).toHaveLength(0);
  });

  it('fails closed when no owner Discord ID is configured', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>() };
    const { text, sinkEntries, storeEntries } = await runRcon({
      config: makeConfig(),
      userId: OWNER_ID,
      manager,
    });
    expect(manager.send).not.toHaveBeenCalled();
    expect(text()).toBe(ownerDeniedMessage());
    expect(sinkEntries[0]).toMatchObject({
      serverId: 'eu_1',
      serverName: 'EU #1',
      channelId: AUDIT_CHANNEL,
      outcome: 'denied',
      success: false,
      error: 'Owner Discord ID is not configured.',
    });
    expect(storeEntries).toHaveLength(0);
  });
});

describe('/rcon denial audit cooldown', () => {
  it('limits concurrent denials across servers per user, retains logs, and expires after a minute', async () => {
    const audit = makeAuditCapture();
    const logger = pino({ level: 'silent' });
    const log = vi.spyOn(logger, 'info');
    let now = CLOCK.getTime();
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const command = createRconCommand({
      manager,
      auditSink: audit.sink,
      auditStore: audit.store,
      now: () => new Date(now),
    });
    const config = makeConfig({
      ownerId: OWNER_ID,
      servers: [EU_SERVER, { ...EU_SERVER, id: 'us_1' }],
    });
    const attempt = (userId = NON_OWNER_ID, server = 'eu_1') =>
      command.execute(makeContext({ config, userId, server, logger }).ctx);
    await Promise.all([attempt(), attempt(), attempt(NON_OWNER_ID, 'us_1')]);
    expect(audit.sinkEntries).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(3);
    expect(audit.storeEntries).toHaveLength(0);
    expect(manager.send).not.toHaveBeenCalled();
    await attempt('300000000000000003');
    expect(audit.sinkEntries).toHaveLength(2);
    now += 59_999;
    await attempt();
    expect(audit.sinkEntries).toHaveLength(2);
    now += 1;
    await attempt();
    expect(audit.sinkEntries).toHaveLength(3);
    expect(log).toHaveBeenCalledTimes(6);
    await attempt(OWNER_ID);
    await attempt(OWNER_ID);
    expect(audit.sinkEntries).toHaveLength(5);
    expect(audit.storeEntries).toHaveLength(2);
  });

  it('shares the cooldown between router rejection and execution, without suppressing owner actions', async () => {
    const audit = makeAuditCapture();
    const command = createRconCommand({
      auditSink: audit.sink,
      auditStore: audit.store,
      manager: {
        send: vi
          .fn<RconServerManagerLike['send']>()
          .mockRejectedValue(new RconTimeoutError('late')),
      },
      now: () => CLOCK,
    });
    const { ctx } = makeContext({ server: 'unchecked_server' });
    await command.onRejected?.({
      ...ctx,
      reason: 'wrong_guild',
      message: MESSAGES.wrongGuild,
      requestedServerId: 'unchecked_server',
    });
    await command.execute(makeContext({ command: '' }).ctx);
    expect(audit.sinkEntries).toHaveLength(1);
    expect(audit.storeEntries).toHaveLength(0);
    await command.execute(makeContext().ctx);
    await command.execute(makeContext().ctx);
    expect(audit.sinkEntries).toHaveLength(3);
    expect(audit.storeEntries.map((entry) => entry.outcome)).toEqual(['error', 'error']);
  });

  it('does not retry a failing denial sink on every invocation', async () => {
    const audit = makeAuditCapture();
    const sink = vi.fn<RconAuditSink>().mockRejectedValue(new Error('Discord unavailable'));
    const command = createRconCommand({ auditSink: sink, auditStore: audit.store });
    const { ctx } = makeContext({ userId: NON_OWNER_ID });
    await command.execute(ctx);
    await command.execute(ctx);
    expect(sink).toHaveBeenCalledTimes(1);
    expect(audit.storeEntries).toHaveLength(0);
  });
});

describe('/rcon validation and server/manager resolution', () => {
  it.each([
    ['empty command', '', 'Command cannot be empty.'],
    ['whitespace command', '   ', 'Command cannot be empty.'],
    ['NUL character', 'say hi\0kick', 'Command cannot contain NUL characters.'],
    [
      'newline injection',
      'say hi\nkick',
      'Command must be a single line without control characters.',
    ],
    [
      'control character',
      'say hi\u0007',
      'Command must be a single line without control characters.',
    ],
    [
      'overlong command',
      'a'.repeat(MAX_RCON_COMMAND_LENGTH + 1),
      `Command is too long (maximum ${MAX_RCON_COMMAND_LENGTH} characters).`,
    ],
  ])('rejects %s safely before sending', async (_label, command, expectedError) => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>() };
    const { text, sinkEntries, storeEntries } = await runRcon({
      manager,
      command,
    });
    expect(manager.send).not.toHaveBeenCalled();
    expect(text()).toContain('RCON failed');
    expect(text()).toContain(expectedError);
    expect(sinkEntries[0]).toMatchObject({
      serverId: 'eu_1',
      serverName: 'EU #1',
      channelId: AUDIT_CHANNEL,
      outcome: 'invalid',
      success: false,
      error: expectedError,
    });
    expect(storeEntries).toHaveLength(0);
  });

  it('exposes validation as a reusable pure function', () => {
    expect(validateRconCommand('  say hi  ')).toEqual({ ok: true, command: 'say hi' });
    expect(validateRconCommand('')).toEqual({ ok: false, error: 'Command cannot be empty.' });
    expect(validateRconCommand('12345', 5)).toEqual({ ok: true, command: '12345' });
    expect(validateRconCommand('123456', 5).ok).toBe(false);
    expect(validateRconCommand(undefined).ok).toBe(false);
  });

  it('rejects an unknown server without calling the manager and audits the attempted server', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>() };
    const { text, sinkEntries, storeEntries } = await runRcon({
      manager,
      server: 'missing_srv',
      command: 'say hi',
    });
    expect(manager.send).not.toHaveBeenCalled();
    expect(text()).toBe('Unknown server. Pick one from the list.');
    expect(sinkEntries[0]).toMatchObject({
      serverId: 'missing_srv',
      serverName: null,
      channelId: null,
      outcome: 'invalid',
      success: false,
      error: 'Unknown server. Pick one from the list.',
    });
    expect(storeEntries).toHaveLength(0);
  });

  it('reports a missing manager clearly and audits the failure', async () => {
    const { text, sinkEntries, storeEntries } = await runRcon();
    expect(getDefaultRconServerManager()).toBeUndefined();
    expect(text()).toContain('RCON manager is not configured.');
    expect(sinkEntries[0]).toMatchObject({
      outcome: 'error',
      success: false,
      error: 'RCON manager is not configured.',
    });
    expect(storeEntries).toHaveLength(1);
  });

  it('does not count invalid input as a manager error when the manager is absent', async () => {
    const { sinkEntries, storeEntries } = await runRcon({ command: '' });
    expect(sinkEntries[0]?.outcome).toBe('invalid');
    expect(storeEntries).toHaveLength(0);
  });

  it('uses ctx.server when the router supplies it', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const { text, storeEntries } = await runRcon({
      manager,
      ctxServer: EU_SERVER,
      server: null,
    });
    expect(manager.send).toHaveBeenCalledWith('eu_1', 'say hello', { timeoutMs: 2500 });
    expect(text()).toContain('OK');
    expect(storeEntries).toHaveLength(1);
  });
});

describe('/rcon RCON error handling and secret redaction', () => {
  it.each(['disconnected', 'timeout', 'unknown server'])(
    'does not infer an error type from message text: %s',
    async (message) => {
      const manager = {
        send: vi.fn<RconServerManagerLike['send']>().mockRejectedValue(new Error(message)),
      };
      const { text, sinkEntries } = await runRcon({ manager });
      expect(text()).toContain(`RCON command failed: ${message}`);
      expect(sinkEntries[0]?.error).toBe(`RCON command failed: ${message}`);
    },
  );
  it('maps disconnected errors to a clear message and audits them', async () => {
    const manager = {
      send: vi.fn<RconServerManagerLike['send']>().mockRejectedValue(new RconDisconnectedError()),
    };
    const { text, sinkEntries, storeEntries } = await runRcon({ manager });
    expect(text()).toContain('**RCON failed:**');
    expect(text()).toContain('Server');
    expect(text()).toContain('EU #1');
    expect(text()).toContain('disconnected');
    expect(sinkEntries[0]).toMatchObject({
      outcome: 'error',
      success: false,
      error: 'Server "EU #1" is disconnected; the command may still have run on the server.',
    });
    expect(storeEntries).toHaveLength(1);
  });

  it('enforces a hard timeout when the manager promise never settles', async () => {
    const manager = {
      send: vi.fn<RconServerManagerLike['send']>().mockReturnValue(new Promise<string>(() => {})),
    };
    const { text, sinkEntries, storeEntries } = await runRcon({ manager, timeoutMs: 5 });
    expect(text()).toContain('RCON command timed out after 5ms.');
    expect(sinkEntries[0]).toMatchObject({
      outcome: 'error',
      success: false,
      error:
        'RCON command timed out after 5ms. The command may still have run on the server; check before retrying.',
    });
    expect(storeEntries).toHaveLength(1);
  });

  it('maps RconTimeoutError rejections to the timeout message', async () => {
    const manager = {
      send: vi
        .fn<RconServerManagerLike['send']>()
        .mockRejectedValue(new RconTimeoutError('socket timeout')),
    };
    const { text, sinkEntries } = await runRcon({ manager });
    expect(text()).toContain('RCON command timed out after 2500ms.');
    expect(sinkEntries[0]?.error).toBe(
      'RCON command timed out after 2500ms. The command may still have run on the server; check before retrying.',
    );
    expect(text()).toContain('may still have run');
  });

  it('redacts configured secrets and escapes errors in replies and audits', async () => {
    const manager = {
      send: vi
        .fn<RconServerManagerLike['send']>()
        .mockRejectedValue(
          new Error(
            `auth failed password=${RCON_PASSWORD} token: ${DISCORD_TOKEN} @everyone **boom**`,
          ),
        ),
    };
    const { text, sinkEntries, storeEntries } = await runRcon({
      config: makeConfig({ ownerId: OWNER_ID }),
      manager,
      command: `say password=${RCON_PASSWORD}`,
    });

    expect(text()).not.toContain(RCON_PASSWORD);
    expect(text()).not.toContain(DISCORD_TOKEN);
    expect(text()).toContain('[redacted]');
    expect(text()).not.toContain('@everyone');
    expect(text()).toContain('@\u200beveryone');
    expect(text()).toContain('\\*\\*boom\\*\\*');

    const entry = sinkEntries[0];
    expect(entry?.command).not.toContain(RCON_PASSWORD);
    expect(entry?.command).toContain('[redacted]');
    expect(entry?.error).not.toContain(RCON_PASSWORD);
    expect(entry?.error).not.toContain(DISCORD_TOKEN);
    expect(storeEntries[0]).toEqual(entry);
  });

  it('sanitizes, redacts, neutralizes mentions, and truncates RCON output', async () => {
    const manager = {
      send: vi
        .fn<RconServerManagerLike['send']>()
        .mockResolvedValue(
          `password=${RCON_PASSWORD}\n@everyone **bold** \`\`\` ${'x'.repeat(4000)}\0`,
        ),
    };
    const { text, sinkEntries } = await runRcon({ manager });
    const reply = text();

    expect(reply.length).toBeLessThanOrEqual(RCON_REPLY_LIMIT);
    expect(reply).not.toContain(RCON_PASSWORD);
    expect(reply).toContain('[redacted]');
    expect(reply).not.toContain('\0');
    expect(reply).not.toContain('@everyone');
    expect(reply).toContain('@\u200beveryone');

    const entry = sinkEntries[0];
    expect(entry?.response).not.toBeNull();
    expect(entry?.response?.length).toBeLessThanOrEqual(RCON_AUDIT_TEXT_LIMIT);
    expect(entry?.response).not.toContain(RCON_PASSWORD);
    expect(entry?.response).not.toContain('\0');
    expect(entry?.response).toContain('@\u200beveryone');
  });

  it('reports an empty RCON response clearly', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('') };
    const { text, sinkEntries } = await runRcon({ manager });
    expect(text()).toContain('(empty response)');
    expect(sinkEntries[0]).toMatchObject({ outcome: 'success', success: true, response: null });
  });
});

describe('/rcon auditing never blocks or breaks replies', () => {
  it('does not wait for a pending audit sink or store before replying', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const pendingSink = vi.fn<RconAuditSink>(() => new Promise<void>(() => {}));
    const pendingRecord = vi.fn<RconAuditStore['record']>(() => new Promise<void>(() => {}));
    const pendingStore: RconAuditStore = { record: pendingRecord };
    const { text } = await runRcon({
      manager,
      auditSink: pendingSink,
      auditStore: pendingStore,
    });
    expect(text()).toContain('OK');
    expect(pendingSink).toHaveBeenCalledTimes(1);
    expect(pendingRecord).toHaveBeenCalledTimes(1);
  });

  it('starts audit delivery only after the reply completes', async () => {
    const events: string[] = [];
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const sink = vi.fn<RconAuditSink>(() => {
      events.push('audit');
    });
    const storeRecord = vi.fn<RconAuditStore['record']>();
    const context = makeContext({ config: makeConfig({ ownerId: OWNER_ID }) });
    const originalReply = context.ctx.reply;
    context.ctx.reply = async (payload) => {
      events.push('reply');
      await originalReply(payload);
    };
    await createRconCommand({
      manager,
      auditSink: sink,
      auditStore: { record: storeRecord },
    }).execute(context.ctx);
    expect(events).toEqual(['reply', 'audit']);
    expect(storeRecord).toHaveBeenCalledTimes(1);
  });

  it('audits the invocation even when sending the reply fails', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const audit = makeAuditCapture();
    const context = makeContext({ config: makeConfig({ ownerId: OWNER_ID }) });
    context.ctx.reply = () => Promise.reject(new Error('Discord unavailable'));
    await expect(
      createRconCommand({
        manager,
        auditSink: audit.sink,
        auditStore: audit.store,
        now: () => new Date(CLOCK.getTime()),
      }).execute(context.ctx),
    ).rejects.toThrow('Discord unavailable');
    expect(audit.sinkEntries[0]?.outcome).toBe('success');
    expect(audit.storeEntries[0]?.success).toBe(true);
  });

  it('still replies when the sink throws and the store rejects', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const sink = vi.fn<RconAuditSink>(() => {
      throw new Error('sink down');
    });
    const storeRecord = vi.fn<RconAuditStore['record']>(() => Promise.reject(new Error('db down')));
    const store: RconAuditStore = { record: storeRecord };
    const { text } = await runRcon({ manager, auditSink: sink, auditStore: store });
    expect(text()).toContain('OK');
    expect(sink).toHaveBeenCalledTimes(1);
    expect(storeRecord).toHaveBeenCalledTimes(1);
    // Let the rejected store promise's catch handler run; an unhandled rejection would fail the test.
    await Promise.resolve();
    await Promise.resolve();
  });
});

describe('/rcon default AdminActionModel audit store', () => {
  const baseEntry: RconAuditEntry = {
    type: 'rcon',
    source: 'discord',
    serverId: 'eu_1',
    serverName: 'EU #1',
    channelId: AUDIT_CHANNEL,
    adminKey: `discord:${OWNER_ID}`,
    adminDiscordId: OWNER_ID,
    adminName: 'owner_user',
    command: 'say hello',
    timestamp: CLOCK.toISOString(),
    date: '2026-12-14',
    outcome: 'success',
    success: true,
    error: null,
    response: 'OK',
  };

  it('maps audit entries onto an AdminActionModel upsert row with audit metadata', () => {
    const success = buildAdminActionAuditUpdate(baseEntry);
    expect(success.filter).toEqual({
      serverId: 'eu_1',
      adminKey: `discord:${OWNER_ID}`,
      command: 'rcon',
      date: '2026-12-14',
    });
    expect(success.update).toEqual({
      $set: {
        serverId: 'eu_1',
        adminKey: `discord:${OWNER_ID}`,
        adminName: 'owner_user',
        source: 'discord',
        command: 'rcon',
        date: '2026-12-14',
        discordId: OWNER_ID,
        lastCommand: 'say hello',
        lastTimestamp: CLOCK,
        lastSuccess: true,
      },
      $inc: { count: 1 },
      $unset: { lastError: 1 },
    });

    const failed = buildAdminActionAuditUpdate({
      ...baseEntry,
      outcome: 'error',
      success: false,
      error: 'Server down',
      response: null,
    });
    expect(failed.update).toEqual({
      $set: {
        serverId: 'eu_1',
        adminKey: `discord:${OWNER_ID}`,
        adminName: 'owner_user',
        source: 'discord',
        command: 'rcon',
        date: '2026-12-14',
        discordId: OWNER_ID,
        lastCommand: 'say hello',
        lastTimestamp: CLOCK,
        lastSuccess: false,
        lastError: 'Server down',
      },
      $inc: { count: 1 },
    });

    const denied = buildAdminActionAuditUpdate({
      ...baseEntry,
      outcome: 'denied',
      success: false,
      error: 'Only the bot owner may run /rcon.',
      response: null,
    });
    expect(denied.update.$set).toMatchObject({
      command: 'rcon',
      lastSuccess: false,
      lastError: 'Only the bot owner may run /rcon.',
    });
  });

  it('default store refuses to buffer writes when MongoDB is not connected', async () => {
    const store = createAdminActionRconAuditStore();
    await expect(store.record(baseEntry)).rejects.toThrow(/Database is not connected/);
    expect(getDefaultRconAuditStore()).toBeDefined();
  });

  it.each(['denied', 'invalid'] as const)(
    'never writes %s attempts even when the production store is called directly',
    async (outcome) => {
      const update = vi.spyOn(AdminActionModel, 'updateOne');
      await expect(
        createAdminActionRconAuditStore().record({ ...baseEntry, outcome, success: false }),
      ).resolves.toBeUndefined();
      expect(update).not.toHaveBeenCalled();
    },
  );

  it('keeps the default AdminActionModel schema compatible with audit metadata', async () => {
    const doc = new AdminActionModel({
      serverId: 'eu_1',
      adminKey: `discord:${OWNER_ID}`,
      adminName: 'owner_user',
      discordId: OWNER_ID,
      source: 'discord',
      command: 'RCON',
      date: '2026-12-14',
      count: 1,
      lastCommand: 'say hello',
      lastTimestamp: CLOCK,
      lastSuccess: true,
    });
    await expect(doc.validate()).resolves.toBeUndefined();
    expect(doc.command).toBe('rcon');
  });
});

describe('/rcon formatting/reply helpers', () => {
  it('formats output inside a code fence and truncates to the Discord limit', () => {
    const reply = formatRconSuccessReply('*EU*', 'say `hi`', 'line1\nline2', [], 2000);
    expect(reply).toContain('**RCON on \\*EU\\***');
    expect(reply).toContain('Command: `say \\`hi\\``');
    expect(reply).toContain('```\nline1\nline2\n```');
    expect(reply.length).toBeLessThanOrEqual(2000);
  });

  it('escapes markdown/mentions in error and redacts known secrets', () => {
    expect(sanitizeDiscordError('**bad** @here <@123456789012345678>', ['bad-token'])).toContain(
      '\\*\\*bad\\*\\*',
    );
    expect(sanitizeDiscordError('@here <@123456789012345678>')).toContain('@\u200bhere');
    expect(sanitizeDiscordError('<@123456789012345678>')).toContain('<\u200b@123456789012345678>');
    expect(redactSecrets('password=abc token: xyz', [])).toBe(
      'password=[redacted] token: [redacted]',
    );
  });
});

describe('/rcon Discord audit sink and production fallback', () => {
  const entry: RconAuditEntry = {
    type: 'rcon',
    source: 'discord',
    serverId: 'eu_1',
    serverName: 'EU *1*',
    channelId: AUDIT_CHANNEL,
    adminKey: `discord:${OWNER_ID}`,
    adminDiscordId: OWNER_ID,
    adminName: 'owner_user',
    command: 'say **hi** @here',
    timestamp: CLOCK.toISOString(),
    date: '2026-12-14',
    outcome: 'error',
    success: false,
    error: '**boom** <@123456789012345678> @everyone',
    response: `\`\`\`\n@everyone ${'y'.repeat(4000)}`,
  };

  it('formats Discord-safe audit messages with mention neutralization and length bound', () => {
    const message = formatRconAuditMessage(entry);
    expect(message.length).toBeLessThanOrEqual(RCON_AUDIT_MESSAGE_LIMIT);
    expect(message).toContain('**RCON audit (error)**');
    expect(message).not.toContain('@everyone');
    expect(message).not.toContain('@here');
    expect(message).not.toContain('<@123456789012345678>');
    expect(message).toContain('@\u200beveryone');
    expect(message).toContain('@\u200bhere');
    expect(message).toContain('<\u200b@123456789012345678>');
    expect(message).toContain('\\*\\*boom\\*\\*');
    expect(formatRconAuditMessage(entry, 120).length).toBeLessThanOrEqual(120);
  });

  it('posts to the configured channel through REST with allowed_mentions parse []', async () => {
    const post = vi.fn<(route: string, options: { body: unknown }) => Promise<unknown>>(() =>
      Promise.resolve({}),
    );
    const sink = createDiscordChannelAuditSink({ post });
    await sink(entry);
    expect(post).toHaveBeenCalledWith(`/channels/${AUDIT_CHANNEL}/messages`, {
      body: {
        content: expect.stringContaining('say **hi**') as unknown,
        allowed_mentions: { parse: [] },
      },
    });
    const call = post.mock.calls[0];
    const body = call?.[1].body as { content: string; allowed_mentions: { parse: string[] } };
    expect(body.content).toContain('@\u200bhere');
    expect(body.content).not.toContain('@everyone');
    expect(body.content.length).toBeLessThanOrEqual(RCON_AUDIT_MESSAGE_LIMIT);
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });

  it('rejects when the server has no configured audit channel', async () => {
    const post = vi.fn(() => Promise.resolve({}));
    const sink = createDiscordChannelAuditSink({ post });
    await expect(sink({ ...entry, channelId: null })).rejects.toThrow(
      /No audit channel configured/,
    );
    expect(post).not.toHaveBeenCalled();
  });

  it('caches the default Discord sink per token and returns undefined without one', () => {
    expect(getFallbackRconAuditSink(undefined)).toBeUndefined();
    expect(getFallbackRconAuditSink('   ')).toBeUndefined();
    const first = getFallbackRconAuditSink('test-token-a');
    const second = getFallbackRconAuditSink('test-token-a');
    expect(first).toBeDefined();
    expect(first).toBe(second);
    expect(getFallbackRconAuditSink('test-token-b')).not.toBe(first);
  });

  it('uses a registered default sink when options.auditSink is omitted', async () => {
    const audit = makeAuditCapture();
    setDefaultRconAuditSink(audit.sink);
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const storeRecord = vi.fn<RconAuditStore['record']>();
    await createRconCommand({
      manager,
      auditStore: { record: storeRecord },
      now: () => new Date(CLOCK.getTime()),
    }).execute(makeContext({ config: makeConfig({ ownerId: OWNER_ID }) }).ctx);
    expect(getDefaultRconAuditSink()).toBe(audit.sink);
    expect(audit.sinkEntries[0]?.outcome).toBe('success');
    expect(storeRecord).toHaveBeenCalledTimes(1);
  });

  it('production fallback posts to server.logChannels.audit when no sink is injected/configured', async () => {
    const post = vi.spyOn(REST.prototype, 'post').mockResolvedValue({});
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const storeRecord = vi.fn<RconAuditStore['record']>();
    await createRconCommand({
      manager,
      auditStore: { record: storeRecord },
      now: () => new Date(CLOCK.getTime()),
    }).execute(makeContext({ config: makeConfig({ ownerId: OWNER_ID }) }).ctx);
    expect(post).toHaveBeenCalledWith(
      `/channels/${AUDIT_CHANNEL}/messages`,
      expect.objectContaining({
        body: expect.objectContaining({
          content: expect.stringContaining('RCON audit (success)') as unknown,
          allowed_mentions: { parse: [] },
        }) as unknown,
      }),
    );
    expect(storeRecord).toHaveBeenCalledTimes(1);
  });
});

describe('/rcon through the interaction router', () => {
  it('defers ephemerally and edits the ephemeral reply for the owner', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const audit = makeAuditCapture();
    const config = makeConfig({ ownerId: OWNER_ID });
    const command: SlashCommand = createRconCommand({
      manager,
      auditSink: audit.sink,
      auditStore: audit.store,
      now: () => new Date(CLOCK.getTime()),
    });

    const replies: unknown[] = [];
    const deferReply = vi.fn(() => Promise.resolve());
    const editReply = vi.fn((payload: unknown) => {
      replies.push(payload);
      return Promise.resolve();
    });
    const interaction = {
      id: 'i1',
      commandName: 'rcon',
      guildId: GUILD,
      user: { id: OWNER_ID, username: 'owner_user' },
      member: { roles: [OWNER_ROLE] },
      options: {
        getString: (name: string) => (name === 'server' ? 'eu_1' : 'say hello'),
      },
      isChatInputCommand: () => true,
      isAutocomplete: () => false,
      isMessageComponent: () => false,
      inGuild: () => true,
      deferReply,
      editReply,
      reply: vi.fn(() => Promise.resolve()),
    } as unknown as Interaction;

    const handle = createInteractionHandler({
      registry: new CommandRegistry([command]),
      config,
      logger: pino({ level: 'silent' }),
    });
    await handle(interaction);

    expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('OK') as unknown,
        allowedMentions: { parse: [] },
      }),
    );
    expect(audit.storeEntries[0]?.outcome).toBe('success');
  });

  it('denies a non-owner holding an unrestricted role after the router permits the command', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>() };
    const audit = makeAuditCapture();
    const config = makeConfig({ ownerId: OWNER_ID });
    const command = createRconCommand({
      manager,
      auditSink: audit.sink,
      auditStore: audit.store,
    });

    const deferReply = vi.fn(() => Promise.resolve());
    const editReply = vi.fn(() => Promise.resolve());
    const interaction = {
      id: 'i1',
      commandName: 'rcon',
      guildId: GUILD,
      user: { id: NON_OWNER_ID, username: 'head_admin' },
      member: { roles: [HEAD_ADMIN_ROLE] },
      options: { getString: (name: string) => (name === 'server' ? 'eu_1' : 'say hi') },
      isChatInputCommand: () => true,
      isAutocomplete: () => false,
      isMessageComponent: () => false,
      inGuild: () => true,
      deferReply,
      editReply,
      reply: vi.fn(() => Promise.resolve()),
    } as unknown as Interaction;

    const handle = createInteractionHandler({
      registry: new CommandRegistry([command]),
      config,
      logger: pino({ level: 'silent' }),
    });
    await handle(interaction);

    expect(manager.send).not.toHaveBeenCalled();
    expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: ownerDeniedMessage() }),
    );
    expect(audit.sinkEntries[0]).toMatchObject({
      outcome: 'denied',
      success: false,
      serverId: 'eu_1',
      serverName: 'EU #1',
      channelId: AUDIT_CHANNEL,
    });
    expect(audit.storeEntries).toHaveLength(0);
  });

  function rconRouterInteraction(options: {
    userId: string;
    username: string;
    roles: string[];
    server: string;
    command?: string;
    guildId?: string | null;
  }) {
    const fake = {
      id: 'i1',
      commandName: 'rcon',
      guildId: options.guildId === undefined ? GUILD : options.guildId,
      user: { id: options.userId, username: options.username },
      member: { roles: options.roles },
      options: {
        getString: (name: string) =>
          name === 'server' ? options.server : (options.command ?? 'say hello'),
      },
      isChatInputCommand: () => true,
      isAutocomplete: () => false,
      isMessageComponent: () => false,
      inGuild: () => fake.guildId !== null,
      deferReply: vi.fn(() => Promise.resolve()),
      editReply: vi.fn(() => Promise.resolve()),
      reply: vi.fn(() => Promise.resolve()),
    };
    return fake;
  }

  it('reaches execute (public router) for roleless non-owners, denying and auditing with server context', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>() };
    const audit = makeAuditCapture();
    const command = createRconCommand({
      manager,
      auditSink: audit.sink,
      auditStore: audit.store,
    });
    const interaction = rconRouterInteraction({
      userId: NON_OWNER_ID,
      username: 'random_member',
      roles: [],
      server: 'eu_1',
    });
    const handle = createInteractionHandler({
      registry: new CommandRegistry([command]),
      config: makeConfig({ ownerId: OWNER_ID }),
      logger: pino({ level: 'silent' }),
    });
    await handle(interaction as unknown as Interaction);

    expect(manager.send).not.toHaveBeenCalled();
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: ownerDeniedMessage() }),
    );
    expect(audit.sinkEntries[0]).toMatchObject({
      outcome: 'denied',
      success: false,
      adminDiscordId: NON_OWNER_ID,
      serverId: 'eu_1',
      serverName: 'EU #1',
      channelId: AUDIT_CHANNEL,
    });
    expect(audit.storeEntries).toHaveLength(0);
  });

  it('allows the configured owner without any configured role', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>().mockResolvedValue('OK') };
    const audit = makeAuditCapture();
    const command = createRconCommand({
      manager,
      auditSink: audit.sink,
      auditStore: audit.store,
    });
    const interaction = rconRouterInteraction({
      userId: OWNER_ID,
      username: 'owner_user',
      roles: [],
      server: 'eu_1',
    });
    await createInteractionHandler({
      registry: new CommandRegistry([command]),
      config: makeConfig({ ownerId: OWNER_ID }),
      logger: pino({ level: 'silent' }),
    })(interaction as unknown as Interaction);
    expect(manager.send).toHaveBeenCalledWith('eu_1', 'say hello', { timeoutMs: 2500 });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('OK') as unknown,
        allowedMentions: { parse: [] },
      }),
    );
    expect(audit.sinkEntries[0]?.outcome).toBe('success');
  });

  it('audits router-level unknown-server rejections for any member', async () => {
    const manager = { send: vi.fn<RconServerManagerLike['send']>() };
    const audit = makeAuditCapture();
    const command = createRconCommand({
      manager,
      auditSink: audit.sink,
      auditStore: audit.store,
    });
    const interaction = rconRouterInteraction({
      userId: NON_OWNER_ID,
      username: 'random_member',
      roles: [],
      server: 'missing_srv',
      command: 'say hi',
    });
    await createInteractionHandler({
      registry: new CommandRegistry([command]),
      config: makeConfig({ ownerId: OWNER_ID }),
      logger: pino({ level: 'silent' }),
    })(interaction as unknown as Interaction);

    expect(manager.send).not.toHaveBeenCalled();
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: MESSAGES.unknownServer,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    expect(audit.sinkEntries[0]).toMatchObject({
      type: 'rcon',
      outcome: 'invalid',
      success: false,
      error: MESSAGES.unknownServer,
      serverId: 'missing_srv',
      serverName: null,
      channelId: null,
      adminDiscordId: NON_OWNER_ID,
      command: 'say hi',
    });
    expect(audit.storeEntries).toHaveLength(0);
  });

  it.each(['999999999999999999', null])(
    'audits wrong-guild/DM rejections without admin stats (%s)',
    async (guildId) => {
      const manager = { send: vi.fn<RconServerManagerLike['send']>() };
      const audit = makeAuditCapture();
      const command = createRconCommand({
        manager,
        auditSink: audit.sink,
        auditStore: audit.store,
      });
      const interaction = rconRouterInteraction({
        userId: OWNER_ID,
        username: 'owner_user',
        roles: [OWNER_ROLE],
        server: 'eu_1',
        guildId,
      });
      await createInteractionHandler({
        registry: new CommandRegistry([command]),
        config: makeConfig({ ownerId: OWNER_ID }),
        logger: pino({ level: 'silent' }),
      })(interaction as unknown as Interaction);

      expect(manager.send).not.toHaveBeenCalled();
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: MESSAGES.wrongGuild }),
      );
      expect(audit.sinkEntries[0]).toMatchObject({
        outcome: 'denied',
        success: false,
        error: MESSAGES.wrongGuild,
        serverId: 'eu_1',
        serverName: 'EU #1',
        channelId: AUDIT_CHANNEL,
      });
      expect(audit.storeEntries).toHaveLength(0);
    },
  );
});

it('has no lingering default manager and a distinct default audit store', () => {
  expect(getDefaultRconServerManager()).toBeUndefined();
  expect(getDefaultRconAuditStore()).not.toBeUndefined();
});
