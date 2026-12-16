import { describe, expect, it, vi } from 'vitest';
import type { PunishmentService } from '../../features/moderation/index.js';
import { RconDisconnectedError, RconTimeoutError, type SendOptions } from '../../rcon/index.js';
import { parseCommandArguments } from '../parser.js';
import { InGameCommandRouter, type InGameCommandContext } from '../router.js';
import {
  createInGameBanLimitCheck,
  createInGameModerationCommands,
  registerInGameModerationCommands,
  type InGameModerationAction,
  type InGameModerationOptions,
} from './moderation.js';

const ADMIN = '1122334455667788';
const TARGET = 'AABBCCDDEEFF0011';
const OTHER = 'BBBBCCDDEEFF0011';
const OFFLINE = 'CCCCCCDDEEFF0011';

function context(raw: string, serverId = 'eu'): InGameCommandContext {
  const parsed = parseCommandArguments(raw);
  return {
    serverId,
    playFabId: ADMIN,
    playerName: 'Admin',
    channel: 'ALL',
    args: [...parsed.tokens],
    parsed,
    isAdmin: true,
    rawLine: '',
    command: 'ban',
    reply: vi.fn((message: string) => Promise.resolve({ sent: true, message })),
  };
}

function harness(overrides: Partial<InGameModerationOptions> = {}) {
  const players: Record<string, { playFabId: string; name: string }[]> = {
    eu: [
      { playFabId: TARGET, name: 'Test Player' },
      { playFabId: OTHER, name: 'Other Player' },
    ],
    na: [{ playFabId: OTHER, name: 'NA Only' }],
  };
  const connected = new Set(['eu', 'na']);
  const manager = {
    send: vi.fn((_server: string, command: string, options?: SendOptions) => {
      void options;
      return Promise.resolve(
        command.startsWith('killplayer')
          ? ''
          : command.startsWith('kick')
            ? 'Kick succeeded.'
            : 'Command processed successfully.',
      );
    }),
    getOnlinePlayers: vi.fn((server: string) => players[server] ?? []),
    getServerState: vi.fn((server: string) => ({ connected: connected.has(server) })),
    isLiveAdmin: vi.fn((_server: string, id: string): boolean | null => id.toUpperCase() === ADMIN),
  };
  const cancellations: ReturnType<typeof vi.fn>[] = [];
  const punishments = {
    recordPunishment: vi.fn<PunishmentService['recordPunishment']>().mockResolvedValue({
      duplicate: false,
      adminActionRecorded: true,
      punishment: {
        playFabId: TARGET,
        platformIds: [],
        serverId: 'eu',
        type: 'ban',
        admin: { source: 'ingame', name: 'Admin', playFabId: ADMIN },
        date: new Date(),
      },
    }),
    registerExpectedEcho: vi
      .fn<PunishmentService['registerExpectedEcho']>()
      .mockImplementation(() => {
        const cancel = vi.fn();
        cancellations.push(cancel);
        return cancel;
      }),
  };
  const options: InGameModerationOptions = {
    manager,
    punishments,
    config: {
      servers: [
        { id: 'eu', name: 'EU' },
        { id: 'na', name: 'NA' },
      ],
    },
    getEchoAdmin: () => ({ source: 'console', name: 'Server console' }),
    ...overrides,
  };
  const commands = createInGameModerationCommands(options);
  return {
    manager,
    punishments,
    players,
    connected,
    cancellations,
    options,
    async run(action: InGameModerationAction, raw: string, serverId = 'eu') {
      const ctx = context(raw, serverId);
      await commands.find((command) => command.name === action)!.handler(ctx);
      return ctx;
    },
    commands,
  };
}

describe('in-game moderation execution', () => {
  it.each(['ban', 'kick', 'mute', 'unban', 'unmute', 'kill'] as const)(
    '%s works for PlayFab players when a Steam player is also online',
    async (action) => {
      const h = harness();
      h.players.eu!.push({ playFabId: '76561198012345678', name: 'Charlie' });
      h.players.eu![0]!.playFabId = TARGET.toLowerCase();
      await h.run(action, `Test Player${action === 'ban' || action === 'mute' ? ' -d 5' : ''}`);
      expect(h.manager.send).toHaveBeenCalledOnce();
      expect(h.punishments.recordPunishment).toHaveBeenCalledWith(
        expect.objectContaining({ playerId: TARGET }),
      );
    },
  );

  it.each(['Charlie', '76561198012345678'])(
    'rejects a selected Steam target clearly: %s',
    async (query) => {
      const h = harness();
      h.players.eu!.push({ playFabId: '76561198012345678', name: 'Charlie' });
      const ctx = await h.run('ban', `${query} -d 5`);
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining('Unsupported target identity'),
      );
      expect(h.manager.send).not.toHaveBeenCalled();
      expect(h.punishments.recordPunishment).not.toHaveBeenCalled();
      expect(h.punishments.registerExpectedEcho).not.toHaveBeenCalled();
    },
  );

  it('does not reinterpret an offline Steam ID as a PlayFab player name', async () => {
    const h = harness();
    h.players.eu![0]!.name = '76561198012345678';
    const ctx = await h.run('ban', '76561198012345678 -d 5');
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('Unsupported target identity'));
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it.each(['ban', 'kick', 'mute', 'unban', 'unmute', 'kill'] as const)(
    '%s rejects a live Steam admin clearly before dispatch',
    async (action) => {
      const h = harness();
      h.manager.isLiveAdmin.mockReturnValue(true);
      const ctx = context(`${TARGET}${action === 'ban' || action === 'mute' ? ' -d 5' : ''}`);
      ctx.playFabId = '76561198012345678';
      await h.commands.find((command) => command.name === action)!.handler(ctx);
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('Unsupported admin identity'));
      expect(h.manager.send).not.toHaveBeenCalled();
      expect(h.punishments.recordPunishment).not.toHaveBeenCalled();
      expect(h.punishments.registerExpectedEcho).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['ban', 'Test Player -d 15 -r random death matching', `ban ${TARGET} 15 random death matching`],
    ['kick', '"Test Player" -r "random death matching"', `kick ${TARGET} random death matching`],
    ['mute', `--duration=0 ${TARGET} -r chat abuse`, `mute ${TARGET} 0`],
    ['unban', OFFLINE, `unban ${OFFLINE}`],
    ['unmute', TARGET, `unmute ${TARGET}`],
    ['kill', TARGET, `killplayer ${TARGET}`],
  ] as const)('sends and audits %s on the selected server', async (action, args, expected) => {
    const h = harness();
    const ctx = await h.run(action, args);
    expect(h.manager.send).toHaveBeenCalledWith('eu', expected, { timeoutMs: 5000 });
    expect(h.punishments.recordPunishment).toHaveBeenCalledWith(
      expect.objectContaining({
        playerId: action === 'unban' ? OFFLINE : TARGET,
        type: action,
        serverId: 'eu',
        serverName: 'EU',
        admin: { source: 'ingame', playFabId: ADMIN, name: 'Admin' },
      }),
    );
    expect(h.punishments.recordPunishment.mock.calls[0]?.[0].idempotencyKey).toEqual(
      expect.any(String),
    );
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining(`${action} confirmed`));
    if (action === 'kill') expect(h.punishments.registerExpectedEcho).not.toHaveBeenCalled();
    else {
      expect(h.punishments.registerExpectedEcho).toHaveBeenCalledWith(
        expect.objectContaining({ admin: { source: 'console', name: 'Server console' } }),
      );
      expect(h.cancellations[0]).not.toHaveBeenCalled();
    }
  });

  it.each(['0', '0m', 'permanent', 'perm', '1h30m'])(
    'supports duration %s without falsy-zero rejection',
    async (duration) => {
      const h = harness();
      await h.run('ban', `${TARGET} -d ${duration}`);
      expect(h.manager.send).toHaveBeenCalledWith(
        'eu',
        `ban ${TARGET} ${duration === '1h30m' ? 90 : 0}`,
        expect.anything(),
      );
    },
  );

  it('does not turn absent reasons into null/undefined or lose unquoted reason words', async () => {
    const h = harness();
    await h.run('kick', TARGET);
    expect(h.manager.send).toHaveBeenLastCalledWith('eu', `kick ${TARGET}`, expect.anything());
    expect(h.punishments.recordPunishment.mock.calls[0]?.[0].reason).toBeUndefined();
    await h.run('ban', 'Test Player -d 20 -r multiple words and -flags in reason');
    expect(h.manager.send).toHaveBeenLastCalledWith(
      'eu',
      `ban ${TARGET} 20 multiple words and -flags in reason`,
      expect.anything(),
    );
  });

  it.each([
    ['kick', 'Command succeeded.', 'Test Player'],
    ['ban', 'Request processed successfully.', `${TARGET} -d 10`],
  ] as const)('accepts the shared %s acknowledgement %j', async (action, response, args) => {
    const h = harness();
    h.manager.send.mockResolvedValueOnce(response);
    await h.run(action, args);
    expect(h.punishments.recordPunishment).toHaveBeenCalledOnce();
  });

  it.each([
    '',
    TARGET,
    `${TARGET} -d`,
    `${TARGET} -d -1`,
    `${TARGET} -d 1.5`,
    `${TARGET} -d 30s`,
    `${TARGET} -d NaN`,
    `${TARGET} -d 2147483648`,
    `${TARGET} -d 1 -d 2`,
    `${TARGET} -d 1 --duration=2`,
    `${TARGET} -duration 2`,
    `${TARGET} -x 5 -d 1`,
    `${TARGET} -d 10 -r`,
    `${TARGET} -r reason -d 10`,
  ])('rejects malformed ban arguments %s before RCON', async (raw) => {
    const h = harness();
    const ctx = await h.run('ban', raw);
    expect(h.manager.send).not.toHaveBeenCalled();
    expect(h.punishments.registerExpectedEcho).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledOnce();
  });

  it('rejects duration on an untimed command', async () => {
    const h = harness();
    await h.run('kill', `${TARGET} -d 5`);
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('supports names starting with a dash via the option terminator', async () => {
    const h = harness();
    h.players.eu![0]!.name = '-Trouble Maker';
    await h.run('ban', '-d 15 -- "-Trouble Maker"');
    expect(h.manager.send).toHaveBeenCalledWith('eu', `ban ${TARGET} 15`, expect.anything());
  });

  it('requires an explicit exact target for partial and ambiguous names', async () => {
    const h = harness();
    const partial = await h.run('kick', 'Test');
    expect(partial.reply).toHaveBeenCalledWith(expect.stringContaining(TARGET));
    const ambiguous = await h.run('kick', 'Player');
    expect(ambiguous.reply).toHaveBeenCalledWith(expect.stringContaining('Several players'));
    h.players.eu!.push({ playFabId: OFFLINE, name: 'Test Player' });
    await h.run('ban', 'Test Player -d 10');
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('preserves a full offline ID before matching a different player whose name equals that ID', async () => {
    const h = harness();
    h.players.eu![0]!.name = OFFLINE;
    await h.run('ban', `${OFFLINE.toLowerCase()} -d 0`);
    expect(h.manager.send).toHaveBeenCalledWith('eu', `ban ${OFFLINE} 0`, expect.anything());
    const kick = await h.run('kick', OFFLINE);
    expect(kick.reply).toHaveBeenCalledWith(expect.stringContaining('not online'));
    expect(h.manager.send).toHaveBeenCalledTimes(1);
  });

  it.each(['kick', 'kill'] as const)(
    'rejects %s for players on a different server',
    async (action) => {
      const h = harness();
      await h.run(action, TARGET, 'na');
      expect(h.manager.send).not.toHaveBeenCalled();
    },
  );

  it('never sends an unresolved name or invalid ID as a target', async () => {
    const h = harness();
    await h.run('unban', 'nobody');
    await h.run('unban', 'undefined');
    await h.run('unban', '123456789012345678');
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('removes control characters and console separators and bounds wire reasons', async () => {
    const h = harness();
    await h.run('ban', `${TARGET} -d 10 -r "abuse\u0000\n;| kick ${OTHER} ${'x'.repeat(400)}"`);
    const wire = h.manager.send.mock.calls[0]![1];
    for (const separator of ['\u0000', '\n', ';', '|']) expect(wire).not.toContain(separator);
    expect(wire).toBe(
      `ban ${TARGET} 10 ${h.punishments.recordPunishment.mock.calls[0]![0].reason}`,
    );
    expect(
      Array.from(h.punishments.recordPunishment.mock.calls[0]![0].reason!).length,
    ).toBeLessThanOrEqual(200);
  });

  it.each([
    '',
    'OK',
    'Unknown command',
    'Not connected',
    'Command not processed successfully',
    'Ban failed',
    'Player not found',
  ])(
    'rejects an unconfirmed ban response %s without recording and cancels its echo',
    async (response) => {
      const h = harness();
      h.manager.send.mockResolvedValueOnce(response);
      const ctx = await h.run('ban', `${TARGET} -d 10`);
      expect(h.punishments.recordPunishment).not.toHaveBeenCalled();
      expect(h.cancellations[0]).toHaveBeenCalledOnce();
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('did not confirm'));
    },
  );

  it.each([
    new RconTimeoutError('private host'),
    new RconDisconnectedError('private host'),
    new Error('secret'),
  ])('reports uncertain send outcome and cancels the echo on %s', async (error) => {
    const h = harness();
    h.manager.send.mockRejectedValueOnce(error);
    const ctx = await h.run('ban', `${TARGET} -d 10`);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('may have run'));
    expect(h.punishments.recordPunishment).not.toHaveBeenCalled();
    expect(h.cancellations[0]).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(ctx.reply).mock.calls)).not.toContain(error.message);
  });

  it('does not send if echo correlation cannot be prepared', async () => {
    const h = harness({
      getEchoAdmin: () => {
        throw new Error('missing actor');
      },
    });
    const ctx = await h.run('ban', `${TARGET} -d 10`);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('no action was sent'));
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('warns about audit failure without repeating the already-applied action', async () => {
    const h = harness();
    h.punishments.recordPunishment.mockRejectedValueOnce(new Error('database offline'));
    const ctx = await h.run('ban', `${TARGET} -d 10`);
    expect(h.manager.send).toHaveBeenCalledOnce();
    expect(h.cancellations[0]).toHaveBeenCalledOnce();
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('Do not repeat'));
  });

  it('uses different occurrence keys for identical later actions', async () => {
    const h = harness();
    await h.run('ban', `${TARGET} -d 10`);
    await h.run('ban', `${TARGET} -d 10`);
    expect(h.punishments.recordPunishment.mock.calls[0]![0].idempotencyKey).not.toBe(
      h.punishments.recordPunishment.mock.calls[1]![0].idempotencyKey,
    );
  });
});

describe('permissions, limits and concurrency', () => {
  it('adapts the shared BanLimitChecker request and result without granting exemptions', async () => {
    const check = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, message: 'Duration cap exceeded.' })
      .mockResolvedValueOnce({ ok: true });
    const h = harness({ checkLimits: createInGameBanLimitCheck({ check }) });
    const denied = await h.run('ban', `${TARGET} -d 100`);
    expect(denied.reply).toHaveBeenCalledWith('Duration cap exceeded.');
    expect(h.manager.send).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledWith({
      serverId: 'eu',
      type: 'ban',
      playFabId: TARGET,
      durationMinutes: 100,
    });
    await h.run('mute', `${TARGET} -d 10`);
    expect(h.manager.send).toHaveBeenCalledOnce();
  });

  it.each([false, null])('rejects unknown or revoked live admin access (%s)', async (access) => {
    const h = harness();
    h.manager.isLiveAdmin.mockReturnValue(access);
    await h.run('ban', `${TARGET} -d 10`);
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('fails closed when limits are enabled and no checker is wired', async () => {
    const h = harness({
      config: { banLimits: { enabled: true }, servers: [{ id: 'eu', name: 'EU' }] },
    });
    const ctx = await h.run('ban', `${TARGET} -d 10`);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('checker is unavailable'));
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('respects a per-server limits enable override', async () => {
    const h = harness({
      config: {
        banLimits: { enabled: false },
        servers: [{ id: 'eu', name: 'EU', banLimits: { enabled: true } }],
      },
    });
    await h.run('mute', `${TARGET} -d 0`);
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('allows a server with enforcement explicitly disabled when the global flag is enabled', async () => {
    const h = harness({
      config: {
        banLimits: { enabled: true },
        servers: [{ id: 'eu', name: 'EU', banLimits: { enabled: false } }],
      },
    });
    await h.run('mute', `${TARGET} -d 0`);
    expect(h.manager.send).toHaveBeenCalledOnce();
  });

  it('reports the named policy barrier before sending, and handles checker failure', async () => {
    const checkLimits = vi
      .fn<NonNullable<InGameModerationOptions['checkLimits']>>()
      .mockResolvedValueOnce({ allowed: false, message: 'Per-target window limit exceeded.' })
      .mockRejectedValueOnce(new Error('database secret'));
    const h = harness({ checkLimits });
    const blocked = await h.run('ban', `${TARGET} -d 10`);
    expect(blocked.reply).toHaveBeenCalledWith('Per-target window limit exceeded.');
    const failed = await h.run('mute', `${TARGET} -d 0`);
    expect(failed.reply).toHaveBeenCalledWith(expect.stringContaining('Could not check'));
    expect(checkLimits).toHaveBeenCalledWith(
      expect.objectContaining({
        playerId: TARGET,
        serverId: 'eu',
        type: 'ban',
        durationMinutes: 10,
      }),
    );
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('rechecks live permission after asynchronous policy validation', async () => {
    const h = harness({
      checkLimits: () => {
        h.manager.isLiveAdmin.mockReturnValue(false);
        return { allowed: true };
      },
    });
    await h.run('ban', `${TARGET} -d 10`);
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('rechecks connection after asynchronous policy validation', async () => {
    const h = harness({
      checkLimits: () => {
        h.connected.delete('eu');
        return { allowed: true };
      },
    });
    await h.run('mute', `${TARGET} -d 10`);
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('reserves across actions on one player without blocking other targets/servers, then releases', async () => {
    let release!: (response: string) => void;
    const h = harness();
    h.manager.send.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const first = h.run('ban', `${TARGET} -d 10`);
    const blocked = await h.run('mute', `${TARGET} -d 10`);
    expect(blocked.reply).toHaveBeenCalledWith(expect.stringContaining('still in progress'));
    await h.run('kick', OTHER);
    await h.run('ban', `${TARGET} -d 10`, 'na');
    expect(h.manager.send).toHaveBeenCalledTimes(3);
    release('Command processed successfully.');
    await first;
    await h.run('mute', `${TARGET} -d 10`);
    expect(h.manager.send).toHaveBeenCalledTimes(4);
  });

  it('registers admin-only commands and enforces router server allow-lists', async () => {
    const h = harness();
    const router = new InGameCommandRouter({
      config: {
        ingamePrefix: '!',
        servers: [
          { id: 'eu', ingameCommands: ['ban'] },
          { id: 'na', ingameCommands: [] },
        ],
      },
      manager: h.manager,
      sayOptions: { burst: 100 },
    });
    registerInGameModerationCommands(router, h.options);
    const chat = (server: string, id: string, command: string) =>
      router.handleChat(server, `Chat: ${id}, Player, (ALL) !${command}`);
    expect((await chat('na', ADMIN, `ban ${TARGET} -d 1`)).status).toBe('disabled');
    expect((await chat('eu', TARGET, `ban ${OTHER} -d 1`)).status).toBe('not_admin');
    expect((await chat('eu', ADMIN, `kick ${TARGET}`)).status).toBe('disabled');
    expect(h.punishments.recordPunishment).not.toHaveBeenCalled();
    expect((await chat('eu', ADMIN, `ban ${TARGET} -d 0 -r testing multiple words`)).status).toBe(
      'handled',
    );
    expect(h.punishments.recordPunishment).toHaveBeenCalledOnce();
    expect(h.manager.send).toHaveBeenCalledWith('eu', `ban ${TARGET} 0 testing multiple words`, {
      timeoutMs: 5000,
    });
  });
});
