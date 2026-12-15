import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCommandArguments } from '../parser.js';
import { InGameCommandRouter, type InGameCommandContext } from '../router.js';
import {
  createRequestAdminCommand,
  createTimeleftCommand,
  registerUtilityCommands,
  type AdminCallPayload,
  type RequestAdminOptions,
} from './index.js';

const EU_ROLE = '100000000000000001';
const NA_ROLE = '100000000000000002';
const GLOBAL_ROLE = '100000000000000003';
const CHANNEL = '100000000000000004';
const WEBHOOK = 'https://discord.com/api/webhooks/100000000000000005/test-token';

function context(serverId = 'eu', args: string[] = []): InGameCommandContext {
  return {
    serverId,
    playFabId: 'AABBCCDDEEFF0011',
    playerName: 'Player',
    channel: 'ALL',
    args,
    parsed: { ...parseCommandArguments(''), raw: args.join(' ') },
    reply: vi.fn((message: string) => Promise.resolve({ sent: true, message })),
    isAdmin: false,
    rawLine: '',
    command: 'requestadmin',
  };
}

function harness(overrides: Partial<RequestAdminOptions> = {}) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{}'));
  const resolveWebhookUrl = vi.fn().mockResolvedValue(WEBHOOK);
  let clock = 0;
  const options: RequestAdminOptions = {
    config: {
      servers: [
        { id: 'eu', name: 'EU #1', logChannels: { adminCalls: CHANNEL } },
        { id: 'na', name: 'NA #1', logChannels: { adminCalls: CHANNEL } },
        { id: 'disabled', name: 'Unconfigured' },
      ],
      discord: {
        roles: [
          { ids: [EU_ROLE], receiveMentions: true, servers: ['eu'] },
          { ids: [NA_ROLE], receiveMentions: true, servers: ['na'] },
          { ids: [GLOBAL_ROLE, GLOBAL_ROLE], receiveMentions: true },
          { ids: ['100000000000000006'], receiveMentions: false },
          { ids: ['invalid'], receiveMentions: true },
          { ids: ['100000000000000007'], receiveMentions: true, servers: [] },
        ],
      },
    },
    fetch,
    resolveWebhookUrl,
    now: () => clock,
    ...overrides,
  };
  return {
    command: createRequestAdminCommand(options),
    options,
    fetch,
    resolveWebhookUrl,
    advance(ms: number) {
      clock += ms;
    },
    payload(index = 0): AdminCallPayload {
      const body = fetch.mock.calls[index]?.[1]?.body;
      if (typeof body !== 'string') throw new Error('Expected a JSON request body');
      return JSON.parse(body) as AdminCallPayload;
    },
  };
}

afterEach(() => vi.useRealTimers());

describe('timeleft', () => {
  it.each([
    ['There are 754 seconds remaining', 'Time remaining: 12m 34s.'],
    ['There are 45 seconds', 'Time remaining: 45s.'],
    ['3600', 'Time remaining: 1h.'],
    ['0', 'Time remaining: 0s.'],
  ])('reports the parsed duration for %s', async (response, expected) => {
    const send = vi.fn().mockResolvedValue(response);
    const ctx = context();
    await createTimeleftCommand({ send }).handler(ctx);
    expect(send).toHaveBeenCalledWith('eu', 'getmatchduration');
    expect(ctx.reply).toHaveBeenCalledWith(expected);
  });

  it.each(['Error 5s', '', 'Not connected', '9'.repeat(400)])(
    'never turns invalid response %s into a short match',
    async (response) => {
      const ctx = context();
      await createTimeleftCommand({ send: vi.fn().mockResolvedValue(response) }).handler(ctx);
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('Could not retrieve'));
    },
  );

  it('handles RCON rejection without disclosing the error', async () => {
    const ctx = context();
    await createTimeleftCommand({ send: vi.fn().mockRejectedValue(new Error('secret')) }).handler(
      ctx,
    );
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('Could not retrieve'));
  });

  it('ignores extra words, preserving the legacy timeleft behavior', async () => {
    const send = vi.fn().mockResolvedValue('60');
    const ctx = context('eu', ['extra']);
    await createTimeleftCommand({ send }).handler(ctx);
    expect(send).toHaveBeenCalledWith('eu', 'getmatchduration');
    expect(ctx.reply).toHaveBeenCalledWith('Time remaining: 1m.');
  });
});

describe('requestadmin', () => {
  it('escapes masked links in both player names and request messages', async () => {
    const h = harness();
    const ctx = context('eu', ['[free admin](https://evil.example/x)']);
    ctx.playerName = '[admin](https://evil.example/x)';
    await h.command.handler(ctx);
    expect(h.payload().embeds[0]?.fields[1]?.value).toBe('\\[admin\\]\\(https://evil.example/x\\)');
    expect(h.payload().embeds[0]?.fields[3]?.value).toBe(
      '\\[free admin\\]\\(https://evil.example/x\\)',
    );
  });

  it('limits one player for five minutes without blocking another player after the server cooldown', async () => {
    const h = harness();
    await h.command.handler(context());
    h.advance(60_000);
    const blocked = context();
    blocked.playFabId = blocked.playFabId.toLowerCase();
    await h.command.handler(blocked);
    expect(blocked.reply).toHaveBeenCalledWith(
      'Please wait 240s before sending another admin request yourself.',
    );
    const other = context();
    other.playFabId = 'BBBBCCDDEEFF0011';
    await h.command.handler(other);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    h.advance(240_000);
    await h.command.handler(context());
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });

  it('uses monotonic time so a backward wall-clock jump cannot extend cooldowns', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const h = harness({ now: undefined });
    const router = new InGameCommandRouter({
      config: { ingamePrefix: '!', servers: [{ id: 'eu', ingameCommands: ['requestadmin'] }] },
      manager: { send: vi.fn().mockResolvedValue(''), isLiveAdmin: () => false },
    });
    router.register(h.command);
    const chat = () =>
      router.handleChat('eu', 'Chat: AABBCCDDEEFF0011, Player, (ALL) !requestadmin');
    await chat();
    vi.setSystemTime(Date.now() - 86_400_000);
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await chat()).status).toBe('handled');
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps a successful delivery and cooldown when body cleanup rejects', async () => {
    const h = harness();
    const response = new Response('{}');
    const reader = response.body!.getReader(); // A locked stream rejects cancel().
    h.fetch.mockResolvedValueOnce(response);
    const ctx = context();
    await h.command.handler(ctx);
    expect(ctx.reply).toHaveBeenCalledWith('Requested admins.');
    await h.command.handler(context());
    expect(h.fetch).toHaveBeenCalledOnce();
    reader.releaseLock();
  });

  it('does not turn a stalled response cleanup into a delivery timeout', async () => {
    vi.useFakeTimers();
    const h = harness({ requestTimeoutMs: 100 });
    h.fetch.mockResolvedValueOnce(
      new Response(new ReadableStream({ cancel: () => new Promise(() => {}) })),
    );
    const ctx = context();
    const task = h.command.handler(ctx);
    await vi.advanceTimersByTimeAsync(101);
    await task;
    expect(ctx.reply).toHaveBeenCalledWith('Requested admins.');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delivers server/player/message details and pings only opted-in server roles', async () => {
    const h = harness();
    const ctx = context('eu', ['Please', 'help', '-r', 'griefing']);
    await h.command.handler(ctx);
    const payload = h.payload();
    expect(payload.content).toBe(`<@&${EU_ROLE}> <@&${GLOBAL_ROLE}>`);
    expect(payload.allowed_mentions).toEqual({
      parse: [],
      roles: [EU_ROLE, GLOBAL_ROLE],
      users: [],
      replied_user: false,
    });
    expect(payload.embeds[0]?.fields).toEqual([
      { name: 'Server', value: 'EU \\#1 (eu)' },
      { name: 'Player', value: 'Player' },
      { name: 'PlayFab ID', value: ctx.playFabId },
      { name: 'Message', value: 'Please help -r griefing' },
    ]);
    expect(h.fetch.mock.calls[0]?.[0]).toEqual(new URL(`${WEBHOOK}?wait=true`));
    expect(h.fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(ctx.reply).toHaveBeenCalledWith('Requested admins.');
  });

  it('supports no message and no role pings', async () => {
    const h = harness({
      config: { servers: [{ id: 'eu', name: 'EU', logChannels: { adminCalls: CHANNEL } }] },
    });
    await h.command.handler(context());
    expect(h.payload().content).toBe('');
    expect(h.payload().allowed_mentions.roles).toEqual([]);
    expect(h.payload().embeds[0]?.fields[3]?.value).toBe('Not provided');
  });

  it('escapes names and messages, neutralizes injected mentions, and bounds Discord fields', async () => {
    const h = harness();
    const ctx = context('eu', [
      `@everyone <@&${EU_ROLE}> <@${NA_ROLE}> **bad**\u0000\n${'😀'.repeat(2000)}`,
    ]);
    ctx.playerName = '`name` @here\n';
    await h.command.handler(ctx);
    const payload = h.payload();
    const fields = payload.embeds[0]!.fields;
    const text = fields.map((field) => field.value).join(' ');
    expect(text).not.toContain('@everyone');
    expect(text).not.toContain('@here');
    expect(text).not.toContain(`<@&${EU_ROLE}>`);
    expect(text).not.toContain('\u0000');
    expect(text).not.toContain('\n');
    expect(text).toContain('\\`name\\`');
    expect(fields.every((field) => field.value.length <= 1024)).toBe(true);
    expect(fields[3]?.value).toMatch(/…$/);
  });

  it('shares the successful cooldown across players, expires at the boundary, and isolates servers', async () => {
    const h = harness();
    await h.command.handler(context());
    const other = context();
    other.playFabId = 'BBBBCCDDEEFF0011';
    h.advance(59_999);
    await h.command.handler(other);
    expect(other.reply).toHaveBeenCalledWith('Please wait 1s before requesting admins again.');
    await h.command.handler(context('na'));
    expect(h.payload(1).allowed_mentions.roles).toEqual([NA_ROLE, GLOBAL_ROLE]);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    h.advance(1);
    await h.command.handler(other);
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });

  it('reserves before awaiting delivery without blocking another server', async () => {
    let finish!: (url: string) => void;
    const h = harness();
    h.resolveWebhookUrl.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const first = h.command.handler(context());
    const second = context();
    await h.command.handler(second);
    expect(second.reply).toHaveBeenCalledWith(expect.stringContaining('already being sent'));
    await h.command.handler(context('na'));
    expect(h.fetch).toHaveBeenCalledTimes(1);
    finish(WEBHOOK);
    await first;
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['disabled', 'unknown'])(
    'reports unconfigured server %s without sending',
    async (server) => {
      const h = harness();
      const ctx = context(server);
      await h.command.handler(ctx);
      expect(h.resolveWebhookUrl).not.toHaveBeenCalled();
      expect(h.fetch).not.toHaveBeenCalled();
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('not configured'));
    },
  );

  it.each([403, 429, 500])(
    'reports HTTP %s as failure and permits a later successful retry',
    async (status) => {
      const h = harness();
      h.fetch.mockResolvedValueOnce(new Response('', { status }));
      const first = context();
      await h.command.handler(first);
      expect(first.reply).toHaveBeenCalledWith(expect.stringContaining('Could not confirm'));
      const retry = context();
      await h.command.handler(retry);
      expect(retry.reply).toHaveBeenCalledWith('Requested admins.');
      expect(h.resolveWebhookUrl).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    null,
    'http://discord.com/api/webhooks/100000000000000005/token',
    'https://example.com/token',
  ])('does not send to a missing/invalid webhook %s', async (url) => {
    const h = harness();
    h.resolveWebhookUrl.mockResolvedValueOnce(url);
    const ctx = context();
    await h.command.handler(ctx);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('Could not confirm'));
    await h.command.handler(context());
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not leak resolver/transport errors or poison later requests', async () => {
    const warn = vi.fn();
    const h = harness({ logger: { warn } as unknown as RequestAdminOptions['logger'] });
    h.resolveWebhookUrl.mockRejectedValueOnce(new Error(WEBHOOK));
    h.fetch.mockRejectedValueOnce(new Error(WEBHOOK));
    const ctx = context();
    await h.command.handler(ctx);
    await h.command.handler(ctx);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('test-token');
    expect(JSON.stringify(vi.mocked(ctx.reply).mock.calls)).not.toContain('test-token');
    await h.command.handler(ctx);
    expect(ctx.reply).toHaveBeenLastCalledWith('Requested admins.');
  });

  it('times out a stuck resolver, releases the reservation, and never sends its late result', async () => {
    vi.useFakeTimers();
    let finish!: (url: string) => void;
    const h = harness({ requestTimeoutMs: 100 });
    h.resolveWebhookUrl.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const ctx = context();
    const first = h.command.handler(ctx);
    await vi.advanceTimersByTimeAsync(100);
    await first;
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining('Could not confirm'));
    await h.command.handler(context());
    expect(h.fetch).toHaveBeenCalledTimes(1);
    finish(WEBHOOK);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a stalled transport and does not lock other servers', async () => {
    vi.useFakeTimers();
    const h = harness({ requestTimeoutMs: 100 });
    h.fetch.mockImplementationOnce(() => new Promise(() => {}));
    const first = h.command.handler(context());
    await vi.advanceTimersByTimeAsync(0);
    await h.command.handler(context('na'));
    await vi.advanceTimersByTimeAsync(100);
    await first;
    expect(h.fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await h.command.handler(context());
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });

  it.each([0, -1, NaN, Infinity, 1.5, 2_147_483_648])('rejects invalid timing %s', (value) => {
    expect(() => harness({ cooldownMs: value })).toThrow(RangeError);
    expect(() => harness({ playerCooldownMs: value })).toThrow(RangeError);
    expect(() => harness({ requestTimeoutMs: value })).toThrow(RangeError);
  });
});

describe('router registration', () => {
  it.each([
    ["he's hacking", "he's hacking"],
    ["he's teamkilling, don't ignore", "he's teamkilling, don't ignore"],
    ['hi\\', 'hi\\\\'],
    ['"unclosed quote', '"unclosed quote'],
  ])('delivers literal request text through the router: %s', async (input, expected) => {
    const h = harness();
    const router = new InGameCommandRouter({
      config: { ingamePrefix: '!', servers: [{ id: 'eu', ingameCommands: ['requestadmin'] }] },
      manager: { send: vi.fn().mockResolvedValue(''), isLiveAdmin: () => false },
    });
    router.register(h.command);
    expect(
      (
        await router.handleChat(
          'eu',
          `Chat: AABBCCDDEEFF0011, Player, (ALL) !requestadmin ${input}`,
        )
      ).status,
    ).toBe('handled');
    expect(h.payload().embeds[0]?.fields[3]?.value).toBe(expected);
  });

  it('does not silently drop a second player using timeleft or requestadmin', async () => {
    const h = harness();
    const manager = { send: vi.fn().mockResolvedValue('60'), isLiveAdmin: () => false };
    const router = new InGameCommandRouter({
      config: {
        ingamePrefix: '!',
        servers: [{ id: 'eu', ingameCommands: ['timeleft', 'requestadmin'] }],
      },
      manager,
      sayOptions: { burst: 100 },
    });
    registerUtilityCommands(router, manager, h.options);
    const chat = (id: string, command: string) =>
      router.handleChat('eu', `Chat: ${id}, Player, (ALL) !${command}`);
    await chat('AABBCCDDEEFF0011', 'timeleft');
    expect((await chat('BBBBCCDDEEFF0011', 'timeleft now')).status).toBe('handled');
    expect(manager.send.mock.calls.filter((call) => call[1] === 'getmatchduration')).toHaveLength(
      2,
    );
    await chat('AABBCCDDEEFF0011', 'requestadmin');
    expect((await chat('BBBBCCDDEEFF0011', 'requestadmin')).status).toBe('handled');
    expect(manager.send).toHaveBeenLastCalledWith(
      'eu',
      'say Please wait 60s before requesting admins again.',
    );
    expect(h.fetch).toHaveBeenCalledOnce();
  });

  it('honors enablement, supports every legacy alias for non-admins, and throttles failed attempts', async () => {
    const h = harness();
    const manager = {
      send: vi.fn().mockResolvedValue('There are 60 seconds'),
      isLiveAdmin: () => false,
    };
    let now = 0;
    const router = new InGameCommandRouter({
      config: {
        ingamePrefix: '!',
        servers: [
          { id: 'eu', ingameCommands: ['timeleft', 'requestadmin'] },
          { id: 'na', ingameCommands: [] },
        ],
      },
      manager,
      now: () => now,
      sayOptions: { burst: 100 },
    });
    registerUtilityCommands(router, manager, { ...h.options, now: () => now });
    const chat = (server: string, command: string) =>
      router.handleChat(server, `Chat: AABBCCDDEEFF0011, Player, (ALL) !${command}`);
    expect((await chat('na', 'requestadmin')).status).toBe('disabled');
    expect((await chat('na', 'timeleft')).status).toBe('disabled');
    expect(h.fetch).not.toHaveBeenCalled();
    expect((await chat('eu', 'timeleft')).status).toBe('handled');
    expect(manager.send).toHaveBeenCalledWith('eu', 'say Time remaining: 1m.');
    for (const alias of ['requestadmin', 'requestadmins', 'reqadmins', 'reqadmin', 'admincall']) {
      expect((await chat('eu', `${alias} "Help please" -r griefing`)).status).toBe('handled');
      expect(h.payload(h.fetch.mock.calls.length - 1).embeds[0]?.fields[3]?.value).toBe(
        '"Help please" -r griefing',
      );
      expect((await chat('eu', 'reqadmin')).status).toBe('throttled');
      now += 300_000;
    }
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    await chat('eu', 'admincall');
    expect((await chat('eu', 'reqadmin')).status).toBe('throttled');
    now += 5000;
    await chat('eu', 'admincall');
    expect(h.fetch).toHaveBeenCalledTimes(7);
  });
});
