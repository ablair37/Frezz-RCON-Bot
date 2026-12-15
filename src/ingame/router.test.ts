import { describe, expect, it, vi } from 'vitest';
import type { ServerChatEvent } from '../servers/index.js';
import {
  InGameCommandRouter,
  NON_ADMIN_REPLY,
  parseDuration,
  type InGameCommandContext,
  type InGameRouterConfig,
  type InGameRouterServer,
  type SayResult,
} from './index.js';

const PLAYER_ID = 'AABBCCDDEEFF0011';
const OTHER_PLAYER_ID = 'BBBBCCCCDDDDEEEE';

function serverEntry(id: string, name: string, ingameCommands: string[]): InGameRouterServer {
  return { id, name, ingameCommands };
}

function makeConfig(overrides: Partial<InGameRouterConfig> = {}): InGameRouterConfig {
  return {
    ingamePrefix: '!',
    servers: [
      serverEntry('eu_1', 'EU #1', ['kick', 'kill']),
      serverEntry('na_1', 'NA #1', ['kill', 'boot']),
    ],
    ...overrides,
  };
}

function makeHarness(
  options: {
    config?: InGameRouterConfig;
    sayOptions?: { burst?: number; refillIntervalMs?: number; maxLength?: number };
  } = {},
) {
  const config = options.config ?? makeConfig();
  let now = 0;
  const sent: { serverId: string; command: string }[] = [];
  const admins = new Map<string, Set<string>>();
  for (const server of config.servers) {
    admins.set(server.id, new Set());
  }

  const send = vi.fn((serverId: string, command: string) => {
    sent.push({ serverId, command });
    return Promise.resolve('OK');
  });
  const isLiveAdmin = vi.fn((serverId: string, playFabId: string) =>
    (admins.get(serverId) ?? new Set<string>()).has(playFabId),
  );

  const router = new InGameCommandRouter({
    config,
    manager: { send, isLiveAdmin },
    now: () => now,
    sayOptions: options.sayOptions ?? { burst: 20, refillIntervalMs: 1000 },
  });

  const setAdmin = (serverId: string, playFabId: string, enabled: boolean): void => {
    const set = admins.get(serverId);
    if (!set) {
      return;
    }
    if (enabled) {
      set.add(playFabId);
    } else {
      set.delete(playFabId);
    }
  };

  return {
    router,
    send,
    sent,
    isLiveAdmin,
    setAdmin,
    setNow: (value: number): void => {
      now = value;
    },
    advanceNow: (ms: number): void => {
      now += ms;
    },
  };
}

function chatEvent(
  serverId: string,
  message: string,
  opts: { playFabId?: string; name?: string; channel?: string } = {},
): ServerChatEvent {
  const playFabId = opts.playFabId ?? PLAYER_ID;
  const name = opts.name ?? 'Bob';
  const channel = opts.channel ?? 'ALL';
  return {
    serverId,
    serverName: serverId === 'eu_1' ? 'EU #1' : 'NA #1',
    event: {
      type: 'chat',
      playFabId,
      name,
      channel,
      message,
      raw: `Chat: ${playFabId}, ${name}, (${channel}) ${message}`,
    },
  };
}

class FakeChatSource {
  private readonly listeners = new Set<(payload: ServerChatEvent) => void>();

  on(_event: 'chat', listener: (payload: ServerChatEvent) => void): this {
    this.listeners.add(listener);
    return this;
  }

  off(_event: 'chat', listener: (payload: ServerChatEvent) => void): this {
    this.listeners.delete(listener);
    return this;
  }

  emit(payload: ServerChatEvent): void {
    for (const listener of [...this.listeners]) {
      listener(payload);
    }
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
}

describe('InGameCommandRouter matching', () => {
  it('matches the configured prefix, case-insensitive names and aliases, and passes context', async () => {
    const { router, sent } = makeHarness();
    let captured: InGameCommandContext | undefined;
    const handler = vi.fn(async (ctx: InGameCommandContext) => {
      captured = ctx;
      await ctx.reply('Kicked Bob');
    });
    router.register({ name: 'kick', aliases: ['k', 'boot'], handler });

    expect((await router.handleChatEvent(chatEvent('eu_1', 'hello there'))).status).toBe('ignored');

    const aliasResult = await router.handleChatEvent(chatEvent('eu_1', '!k Bob -r "team killing"'));
    expect(aliasResult).toEqual({ status: 'handled', serverId: 'eu_1', command: 'kick' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(captured).toMatchObject({
      serverId: 'eu_1',
      playFabId: PLAYER_ID,
      playerName: 'Bob',
      channel: 'ALL',
      command: 'kick',
      isAdmin: false,
    });
    expect(captured?.rawLine).toBe(`Chat: ${PLAYER_ID}, Bob, (ALL) !k Bob -r "team killing"`);
    expect(captured?.args).toEqual(['Bob', '-r', 'team killing']);
    expect(captured?.parsed).toEqual({
      raw: 'Bob -r "team killing"',
      tokens: ['Bob', '-r', 'team killing'],
      positional: ['Bob'],
      options: { r: 'team killing' },
    });
    expect(sent).toEqual([{ serverId: 'eu_1', command: 'say Kicked Bob' }]);

    const upper = await router.handleChatEvent(chatEvent('eu_1', '!KICK Bob'));
    expect(upper.status).toBe('handled');
    // `boot` is an alias and is also enabled on na_1.
    const naAlias = await router.handleChatEvent(chatEvent('na_1', '!bot Bob'));
    expect(naAlias.status).toBe('unknown_command');
    const boot = await router.handleChatEvent(chatEvent('na_1', '!boot Bob'));
    expect(boot.status).toBe('handled');
    expect(handler).toHaveBeenCalledTimes(3);
    expect(captured?.command).toBe('kick');
    expect(captured?.args).toEqual(['Bob']);
    expect(captured?.parsed.positional).toEqual(['Bob']);
  });

  it('uses a custom configured prefix and ignores other prefixes', async () => {
    const { router } = makeHarness({
      config: {
        ingamePrefix: '-',
        servers: [serverEntry('eu_1', 'EU #1', ['kill'])],
      },
    });
    const handler = vi.fn();
    router.register({ name: 'kill', handler });

    expect((await router.handleChatEvent(chatEvent('eu_1', '!kill Bob'))).status).toBe('ignored');
    expect((await router.handleChatEvent(chatEvent('eu_1', '-kill Bob'))).status).toBe('handled');
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('InGameCommandRouter per-server enabled lists', () => {
  it('only dispatches commands enabled on the event server', async () => {
    const { router } = makeHarness({
      config: {
        ingamePrefix: '!',
        servers: [
          serverEntry('eu_1', 'EU #1', ['kick']),
          serverEntry('na_1', 'NA #1', ['boot']),
          serverEntry('empty_1', 'Empty', []),
        ],
      },
    });
    const handler = vi.fn();
    router.register({ name: 'kick', aliases: ['boot'], handler });
    router.register({ name: 'kill', handler });

    expect((await router.handleChatEvent(chatEvent('eu_1', '!kick Bob'))).status).toBe('handled');
    expect((await router.handleChatEvent(chatEvent('eu_1', '!kill Bob'))).status).toBe('disabled');
    // Enabling an alias enables the command (and its canonical name) on that server.
    expect((await router.handleChatEvent(chatEvent('na_1', '!boot Bob'))).status).toBe('handled');
    expect((await router.handleChatEvent(chatEvent('na_1', '!kick Bob'))).status).toBe('handled');
    expect((await router.handleChatEvent(chatEvent('na_1', '!kill Bob'))).status).toBe('disabled');
    expect((await router.handleChatEvent(chatEvent('empty_1', '!kick Bob'))).status).toBe(
      'disabled',
    );
    expect((await router.handleChatEvent(chatEvent('unknown', '!kick Bob'))).status).toBe(
      'disabled',
    );
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('honors per-command server scoping in addition to config', async () => {
    const { router } = makeHarness({
      config: {
        ingamePrefix: '!',
        servers: [serverEntry('eu_1', 'EU #1', ['ban']), serverEntry('na_1', 'NA #1', ['ban'])],
      },
    });
    const handler = vi.fn();
    router.register({ name: 'ban', servers: ['eu_1'], handler });

    expect((await router.handleChatEvent(chatEvent('eu_1', '!ban Bob'))).status).toBe('handled');
    expect((await router.handleChatEvent(chatEvent('na_1', '!ban Bob'))).status).toBe('disabled');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('silently ignores unknown commands and empty command messages', async () => {
    const { router, send } = makeHarness({
      config: {
        ingamePrefix: '!',
        servers: [serverEntry('eu_1', 'EU #1', ['kick'])],
      },
    });
    const handler = vi.fn();
    const kill = vi.fn();
    router.register({ name: 'kick', handler });
    router.register({ name: 'kill', handler: kill });

    expect((await router.handleChatEvent(chatEvent('eu_1', '!'))).status).toBe('no_command');
    expect((await router.handleChatEvent(chatEvent('eu_1', '!   '))).status).toBe('no_command');
    expect((await router.handleChatEvent(chatEvent('eu_1', '!nope'))).status).toBe(
      'unknown_command',
    );
    expect((await router.handleChatEvent(chatEvent('eu_1', '!kill Bob'))).status).toBe('disabled');
    expect(handler).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('InGameCommandRouter admin checks', () => {
  it('checks the live adminlist on every dispatch and denies non-admins clearly', async () => {
    const { router, sent, isLiveAdmin, setAdmin } = makeHarness();
    const seen: boolean[] = [];
    const handler = vi.fn((ctx: InGameCommandContext) => {
      seen.push(ctx.isAdmin);
    });
    router.register({ name: 'kick', adminOnly: true, handler });

    const denied = await router.handleChatEvent(chatEvent('eu_1', '!kick Bob'));
    expect(denied).toEqual({ status: 'not_admin', serverId: 'eu_1', command: 'kick' });
    expect(handler).not.toHaveBeenCalled();
    expect(isLiveAdmin).toHaveBeenCalledWith('eu_1', PLAYER_ID);
    expect(sent).toEqual([{ serverId: 'eu_1', command: `say ${NON_ADMIN_REPLY}` }]);

    setAdmin('eu_1', PLAYER_ID, true);
    const allowed = await router.handleChatEvent(
      chatEvent('eu_1', '!kick Bob', { playFabId: PLAYER_ID }),
    );
    expect(allowed.status).toBe('handled');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([true]);
    expect(isLiveAdmin).toHaveBeenCalledTimes(2);

    // Admin on another server does not grant admin on eu_1.
    setAdmin('na_1', OTHER_PLAYER_ID, true);
    const wrongServer = await router.handleChatEvent(
      chatEvent('eu_1', '!kick Bob', { playFabId: OTHER_PLAYER_ID }),
    );
    expect(wrongServer.status).toBe('not_admin');

    setAdmin('eu_1', PLAYER_ID, false);
    const deniedAgain = await router.handleChatEvent(chatEvent('eu_1', '!kick Bob'));
    expect(deniedAgain.status).toBe('not_admin');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(isLiveAdmin).toHaveBeenCalledTimes(4);
  });

  it('treats unknown live admin status (null) as not admin', async () => {
    const sent: { serverId: string; command: string }[] = [];
    const router = new InGameCommandRouter({
      config: {
        ingamePrefix: '!',
        servers: [serverEntry('eu_1', 'EU #1', ['kick'])],
      },
      manager: {
        send: (serverId, command) => {
          sent.push({ serverId, command });
          return Promise.resolve('OK');
        },
        isLiveAdmin: () => null,
      },
      sayOptions: { burst: 5, refillIntervalMs: 1000 },
    });
    const handler = vi.fn();
    router.register({ name: 'kick', adminOnly: true, handler });

    const result = await router.handleChatEvent(chatEvent('eu_1', '!kick Bob'));
    expect(result).toEqual({ status: 'not_admin', serverId: 'eu_1', command: 'kick' });
    expect(handler).not.toHaveBeenCalled();
    expect(sent).toEqual([{ serverId: 'eu_1', command: `say ${NON_ADMIN_REPLY}` }]);
  });

  it('exposes live admin status to non-gated commands without blocking them', async () => {
    const { router, setAdmin } = makeHarness();
    let seenAdmin: boolean | undefined;
    router.register({
      name: 'kill',
      handler: (ctx) => {
        seenAdmin = ctx.isAdmin;
      },
    });

    await router.handleChatEvent(chatEvent('eu_1', '!kill Bob'));
    expect(seenAdmin).toBe(false);

    setAdmin('eu_1', PLAYER_ID, true);
    await router.handleChatEvent(chatEvent('eu_1', '!kill Bob'));
    expect(seenAdmin).toBe(true);
  });
});

describe('InGameCommandRouter arguments and throttling', () => {
  it('passes quoted/escaped args and parses permanent durations', async () => {
    const { router, setAdmin } = makeHarness({
      config: {
        ingamePrefix: '!',
        servers: [serverEntry('eu_1', 'EU #1', ['ban'])],
      },
    });
    let captured: InGameCommandContext | undefined;
    router.register({
      name: 'ban',
      adminOnly: true,
      handler: (ctx) => {
        captured = ctx;
      },
    });
    setAdmin('eu_1', PLAYER_ID, true);

    const message = '!ban Bob -d 0 -r "he said \\"sorry\\""';
    const result = await router.handleChatEvent(chatEvent('eu_1', message));
    expect(result.status).toBe('handled');
    expect(captured?.args).toEqual(['Bob', '-d', '0', '-r', 'he said "sorry"']);
    expect(captured?.parsed.positional).toEqual(['Bob']);
    expect(captured?.parsed.options).toEqual({ d: '0', r: 'he said "sorry"' });
    expect(parseDuration(captured?.parsed.options.d as string).permanent).toBe(true);
  });

  it('replies with invalid arguments on malformed quotes and does not call the handler', async () => {
    const { router, sent } = makeHarness();
    const handler = vi.fn();
    router.register({ name: 'kick', handler });

    const result = await router.handleChatEvent(chatEvent('eu_1', '!kick Bob -r "unterminated'));
    expect(result.status).toBe('invalid_arguments');
    expect(result.error).toContain('Unterminated');
    expect(handler).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.serverId).toBe('eu_1');
    expect(sent[0]?.command).toMatch(/^say Invalid arguments:/);
  });

  it('throttles handler replies through the per-server say throttle', async () => {
    const { router, sent, advanceNow } = makeHarness({
      sayOptions: { burst: 1, refillIntervalMs: 1000 },
    });
    const results: SayResult[] = [];
    router.register({
      name: 'kill',
      handler: async (ctx) => {
        results.push(await ctx.reply('first'));
        results.push(await ctx.reply('second'));
      },
    });

    await router.handleChatEvent(chatEvent('eu_1', '!kill Bob'));
    expect(results).toEqual([
      { sent: true, message: 'first', command: 'say first' },
      { sent: false, message: 'second', reason: 'throttled' },
    ]);
    expect(sent).toEqual([{ serverId: 'eu_1', command: 'say first' }]);

    advanceNow(1000);
    await router.handleChatEvent(chatEvent('eu_1', '!kill Bob'));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ serverId: 'eu_1', command: 'say first' });
  });

  it('enforces per-command throttling per server and optional per-player scope', async () => {
    const { router, sent, setNow } = makeHarness({
      config: {
        ingamePrefix: '!',
        servers: [
          serverEntry('eu_1', 'EU #1', ['ping', 'vote']),
          serverEntry('na_1', 'NA #1', ['ping', 'vote']),
        ],
      },
    });
    const ping = vi.fn();
    const vote = vi.fn();
    router.register({
      name: 'ping',
      throttle: { burst: 1, refillIntervalMs: 1000 },
      handler: ping,
    });
    router.register({
      name: 'vote',
      throttle: { burst: 1, refillIntervalMs: 1000, scope: 'player' },
      handler: vote,
    });

    expect((await router.handleChatEvent(chatEvent('eu_1', '!ping'))).status).toBe('handled');
    expect((await router.handleChatEvent(chatEvent('eu_1', '!ping'))).status).toBe('throttled');
    expect(ping).toHaveBeenCalledTimes(1);
    // A second server has its own bucket.
    expect((await router.handleChatEvent(chatEvent('na_1', '!ping'))).status).toBe('handled');
    expect(ping).toHaveBeenCalledTimes(2);
    setNow(1000);
    expect((await router.handleChatEvent(chatEvent('eu_1', '!ping'))).status).toBe('handled');
    expect(ping).toHaveBeenCalledTimes(3);

    expect(
      (await router.handleChatEvent(chatEvent('eu_1', '!vote', { playFabId: PLAYER_ID }))).status,
    ).toBe('handled');
    expect(
      (await router.handleChatEvent(chatEvent('eu_1', '!vote', { playFabId: OTHER_PLAYER_ID })))
        .status,
    ).toBe('handled');
    expect(
      (await router.handleChatEvent(chatEvent('eu_1', '!vote', { playFabId: PLAYER_ID }))).status,
    ).toBe('throttled');
    expect(vote).toHaveBeenCalledTimes(2);
    expect(sent).toEqual([]);
  });

  it('contains handler failures and keeps dispatching later commands', async () => {
    const { router, sent } = makeHarness();
    const boom = vi.fn(() => Promise.reject(new Error('explosion')));
    const after = vi.fn();
    router.register({ name: 'kill', handler: boom });
    router.register({ name: 'kick', handler: after });

    const failed = await router.handleChatEvent(chatEvent('eu_1', '!kill Bob'));
    expect(failed).toEqual({
      status: 'command_error',
      serverId: 'eu_1',
      command: 'kill',
      error: 'explosion',
    });
    expect(sent).toEqual([]);

    expect((await router.handleChatEvent(chatEvent('eu_1', '!kick Bob'))).status).toBe('handled');
    expect(after).toHaveBeenCalledTimes(1);
  });
});

describe('InGameCommandRouter registration and wiring', () => {
  it('rejects invalid and duplicate command names/aliases and bad throttle options', () => {
    const { router } = makeHarness();
    const handler = vi.fn();

    expect(() => router.register({ name: '', handler })).toThrow(/without whitespace/);
    expect(() => router.register({ name: 'bad name', handler })).toThrow(/without whitespace/);
    expect(() => router.register({ name: 'kick', aliases: ['bad alias'], handler })).toThrow(
      /without whitespace/,
    );
    expect(() => router.register({ name: 'kick', aliases: ['kick'], handler })).toThrow(
      /Duplicate name or alias/,
    );
    expect(() => router.register({ name: 'ban', servers: [''], handler })).toThrow(/empty server/);
    expect(() => router.register({ name: 'throttled', throttle: { burst: 0 }, handler })).toThrow(
      RangeError,
    );

    router.register({ name: 'kick', aliases: ['k'], handler });
    expect(() => router.register({ name: 'KICK', handler })).toThrow(/already registered/);
    expect(() => router.register({ name: 'ban', aliases: ['K'], handler })).toThrow(
      /already registered/,
    );
  });

  it('parses raw chat lines through handleChat', async () => {
    const { router } = makeHarness();
    let captured: InGameCommandContext | undefined;
    const handler = vi.fn((ctx: InGameCommandContext) => {
      captured = ctx;
    });
    router.register({ name: 'kick', handler });

    const ignored = await router.handleChat('eu_1', 'not a chat broadcast');
    expect(ignored).toEqual({ status: 'ignored', serverId: 'eu_1' });

    const handled = await router.handleChat(
      'eu_1',
      `Chat: ${PLAYER_ID}, Bob, (ALL) !kick Bob -r "reason here"`,
    );
    expect(handled).toEqual({ status: 'handled', serverId: 'eu_1', command: 'kick' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(captured?.args).toEqual(['Bob', '-r', 'reason here']);
  });

  it('attaches to and detaches from a chat event source', async () => {
    const { router } = makeHarness();
    const handler = vi.fn();
    router.register({ name: 'kick', handler });
    const source = new FakeChatSource();

    const detach = router.attach(source);
    source.emit(chatEvent('eu_1', '!kick Bob'));
    await flushMicrotasks();
    expect(handler).toHaveBeenCalledTimes(1);

    detach();
    detach();
    source.emit(chatEvent('eu_1', '!kick Bob'));
    await flushMicrotasks();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty configured prefix', () => {
    expect(
      () =>
        new InGameCommandRouter({
          config: { ingamePrefix: '', servers: [] },
          manager: { send: () => Promise.resolve('OK'), isLiveAdmin: () => false },
        }),
    ).toThrow(/prefix/);
  });
});
