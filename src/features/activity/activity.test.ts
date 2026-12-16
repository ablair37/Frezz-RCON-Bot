import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ServerManagerEvents } from '../../servers/index.js';
import { ActivityFeed } from './feed.js';
import { formatBanDuration, formatJoin, formatSession } from './format.js';
import { createMongoBanHistoryProvider, type BanQueryModel } from './history.js';
import type {
  ActivityManager,
  ActivityPost,
  ActivitySink,
  ActivityTimers,
  BanHistory,
  BanHistoryProvider,
} from './types.js';

const PF = 'AABBCCDDEEFF0011';
const PF2 = '1122334455667788';

class FakeTimers implements ActivityTimers {
  time = 1_000_000;
  private next = 1;
  private readonly tasks = new Map<number, { at: number; fn: () => void }>();

  get pendingCount(): number {
    return this.tasks.size;
  }

  now = (): number => this.time;
  setTimeout = (fn: () => void, ms: number): NodeJS.Timeout => {
    const id = this.next++;
    this.tasks.set(id, { at: this.time + ms, fn });
    return id as unknown as NodeJS.Timeout;
  };
  clearTimeout = (handle: NodeJS.Timeout): void => {
    this.tasks.delete(handle as unknown as number);
  };
  advance(ms: number): void {
    this.time += ms;
    for (const [id, task] of [...this.tasks]) {
      if (task.at <= this.time) {
        this.tasks.delete(id);
        task.fn();
      }
    }
  }
}

function history(totalBans: number): BanHistory {
  return {
    totalBans,
    recent:
      totalBans > 0
        ? [
            {
              type: 'ban',
              date: new Date('2026-12-01T00:00:00Z'),
              durationMinutes: 1440,
              reason: 'teamkilling',
              serverName: 'EU 1',
            },
          ]
        : [],
  };
}

function setup(
  opts: { bans?: Record<string, number>; lookup?: BanHistoryProvider; sink?: ActivitySink } = {},
) {
  const emitter = new EventEmitter<ServerManagerEvents>();
  const timers = new FakeTimers();
  const posts: ActivityPost[] = [];
  const lookup = vi.fn<BanHistoryProvider>(
    opts.lookup ?? ((id) => Promise.resolve(history(opts.bans?.[id] ?? 0))),
  );
  const feed = new ActivityFeed({
    config: {
      servers: [
        { id: 'eu1', name: 'EU 1', logChannels: { activity: '111', wanted: '222' } },
        { id: 'eu2', name: 'EU 2', logChannels: { activity: '333' } },
      ],
    },
    manager: emitter as unknown as ActivityManager,
    banHistory: lookup,
    sink: (post) => {
      posts.push(post);
      return opts.sink?.(post);
    },
    timers,
    mapChangeGraceMs: 60_000,
  });
  feed.start();

  const login = (serverId: string, playFabId: string, name = 'Bob') => {
    emitter.emit('login', {
      serverId,
      serverName: serverId === 'eu1' ? 'EU 1' : 'EU 2',
      event: { type: 'login', action: 'in', playFabId, name, timestamp: null, raw: '' },
      player: {
        playFabId,
        name,
        ping: null,
        team: null,
        joinedAt: new Date(timers.now()),
      },
    });
  };
  const logout = (serverId: string, playFabId: string, name = 'Bob') => {
    emitter.emit('logout', {
      serverId,
      serverName: serverId === 'eu1' ? 'EU 1' : 'EU 2',
      event: { type: 'login', action: 'out', playFabId, name, timestamp: null, raw: '' },
      player: null,
    });
  };
  const leavingMap = (serverId: string) => {
    emitter.emit('matchstate', {
      serverId,
      serverName: 'x',
      event: { type: 'match_state', state: 'leaving_map', rawState: 'Leaving map', raw: '' },
      previousState: 'waiting_post_match',
    });
  };

  return { emitter, timers, posts, lookup, feed, login, logout, leavingMap };
}

describe('ActivityFeed', () => {
  it('posts a join with ban history and a leave with session length', async () => {
    const t = setup({ bans: { [PF]: 1 } });
    t.login('eu1', PF);
    t.timers.advance(65 * 60_000);
    t.logout('eu1', PF);
    await t.feed.flush();

    expect(t.posts.map((p) => [p.feed, p.kind, p.channelId])).toEqual([
      ['activity', 'join', '111'],
      ['activity', 'leave', '111'],
    ]);
    expect(t.posts[0]?.content).toContain('Ban history: 1 ban');
    expect(t.posts[0]?.content).toContain('teamkilling');
    expect(t.posts[1]?.content).toContain('after 1h 5m');
  });

  it('also posts players with 3+ bans to the wanted channel, on join and leave', async () => {
    const t = setup({ bans: { [PF]: 3, [PF2]: 2 } });
    t.login('eu1', PF);
    t.login('eu1', PF2, 'Alice');
    t.logout('eu1', PF);
    await t.feed.flush();

    const wanted = t.posts.filter((p) => p.feed === 'wanted');
    expect(wanted.map((p) => [p.kind, p.playFabId, p.channelId])).toEqual([
      ['join', PF, '222'],
      ['leave', PF, '222'],
    ]);
    expect(wanted[0]?.content).toContain('Wanted player joined');
  });

  it('skips feeds whose channel is not configured', async () => {
    const t = setup({ bans: { [PF]: 5 } });
    t.login('eu2', PF);
    await t.feed.flush();
    expect(t.posts.map((p) => p.feed)).toEqual(['activity']);
  });

  it('does not re-announce players carried over a map change', async () => {
    const t = setup();
    t.login('eu1', PF);
    await t.feed.flush();
    t.posts.length = 0;

    t.leavingMap('eu1');
    t.logout('eu1', PF);
    t.timers.advance(20_000);
    t.login('eu1', PF);
    t.timers.advance(120_000);
    await t.feed.flush();

    expect(t.posts).toEqual([]);
    expect(t.feed.pendingLeaveCount('eu1')).toBe(0);
    expect(t.lookup).toHaveBeenCalledTimes(1);
  });

  it('posts a held leave once the map-change window passes without a re-join', async () => {
    const t = setup();
    t.login('eu1', PF);
    t.leavingMap('eu1');
    t.logout('eu1', PF);
    await t.feed.flush();
    expect(t.posts.map((p) => p.kind)).toEqual(['join']);

    t.timers.advance(60_000);
    await t.feed.flush();
    expect(t.posts.map((p) => p.kind)).toEqual(['join', 'leave']);
  });

  it('posts leaves immediately outside a map change', async () => {
    const t = setup();
    t.login('eu1', PF);
    t.leavingMap('eu1');
    t.timers.advance(61_000);
    t.logout('eu1', PF);
    await t.feed.flush();
    expect(t.posts.map((p) => p.kind)).toEqual(['join', 'leave']);
  });

  it('ignores a duplicate login for a player already present', async () => {
    const t = setup();
    t.login('eu1', PF);
    t.login('eu1', PF.toLowerCase());
    await t.feed.flush();
    expect(t.posts).toHaveLength(1);
  });

  it('still posts the join when the ban lookup fails, and does not cache the failure', async () => {
    let fail = true;
    const t = setup({
      lookup: () => (fail ? Promise.reject(new Error('db down')) : Promise.resolve(history(4))),
    });
    t.login('eu1', PF);
    t.logout('eu1', PF);
    await t.feed.flush();
    expect(t.posts.map((p) => p.feed)).toEqual(['activity', 'activity']);
    expect(t.posts[0]?.content).toContain('unavailable');
    expect(t.posts[0]?.totalBans).toBeNull();

    fail = false;
    t.posts.length = 0;
    t.login('eu1', PF);
    await t.feed.flush();
    expect(t.posts.map((p) => p.feed)).toEqual(['activity', 'wanted']);
  });

  it('keeps a slow join lookup ahead of the leave', async () => {
    let release: (value: BanHistory) => void = () => undefined;
    const t = setup({
      lookup: () =>
        new Promise<BanHistory>((resolve) => {
          release = resolve;
        }),
    });
    t.login('eu1', PF);
    t.logout('eu1', PF);
    await vi.waitFor(() => {
      expect(t.lookup).toHaveBeenCalled();
    });
    release(history(3));
    await t.feed.flush();
    expect(t.posts.map((p) => `${p.feed}:${p.kind}`)).toEqual([
      'activity:join',
      'wanted:join',
      'activity:leave',
      'wanted:leave',
    ]);
  });

  it('keeps a slow lookup result across a map-change carryover, so the wanted leave is posted', async () => {
    let release: (value: BanHistory) => void = () => undefined;
    const t = setup({
      lookup: () =>
        new Promise<BanHistory>((resolve) => {
          release = resolve;
        }),
    });
    t.login('eu1', PF);
    t.leavingMap('eu1');
    t.logout('eu1', PF);
    t.timers.advance(10_000);
    t.login('eu1', PF);
    await vi.waitFor(() => {
      expect(t.lookup).toHaveBeenCalled();
    });
    release(history(3));
    await t.feed.flush();

    t.timers.advance(120_000);
    t.logout('eu1', PF);
    await t.feed.flush();

    expect(t.posts.map((p) => `${p.feed}:${p.kind}`)).toEqual([
      'activity:join',
      'wanted:join',
      'activity:leave',
      'wanted:leave',
    ]);
    expect(t.posts[2]?.totalBans).toBe(3);
  });

  it('reports no session length for a player the feed never saw join', async () => {
    const t = setup();
    // Already online before the bot connected: ServerConnection stamps joinedAt on its first
    // playerlist refresh, which is not when the player really joined.
    t.timers.advance(30 * 60_000);
    t.emitter.emit('logout', {
      serverId: 'eu1',
      serverName: 'EU 1',
      event: { type: 'login', action: 'out', playFabId: PF, name: 'Bob', timestamp: null, raw: '' },
      player: {
        playFabId: PF,
        name: 'Bob',
        ping: null,
        team: null,
        joinedAt: new Date(t.timers.now() - 30 * 60_000),
      },
    });
    await t.feed.flush();
    expect(t.posts.map((p) => p.kind)).toEqual(['leave']);
    expect(t.posts[0]?.content).not.toContain('after');
  });

  it('isolates servers: a throwing sink on one server does not stop another', async () => {
    const emitter = new EventEmitter<ServerManagerEvents>();
    const delivered: string[] = [];
    const feed = new ActivityFeed({
      config: {
        servers: [
          { id: 'a', name: 'A', logChannels: { activity: '1' } },
          { id: 'b', name: 'B', logChannels: { activity: '2' } },
        ],
      },
      manager: emitter as unknown as ActivityManager,
      banHistory: () => Promise.resolve(history(0)),
      sink: (post) => {
        if (post.serverId === 'a') throw new Error('discord down');
        delivered.push(post.serverId);
      },
    });
    feed.start();
    for (const serverId of ['a', 'b']) {
      emitter.emit('login', {
        serverId,
        serverName: serverId,
        event: { type: 'login', action: 'in', playFabId: PF, name: 'X', timestamp: null, raw: '' },
        player: { playFabId: PF, name: 'X', ping: null, team: null, joinedAt: new Date() },
      });
    }
    await feed.flush();
    expect(delivered).toEqual(['b']);
  });

  it('forgets players on disconnect and drops held leaves', async () => {
    const t = setup();
    t.login('eu1', PF);
    t.login('eu1', PF2);
    t.leavingMap('eu1');
    t.logout('eu1', PF2);
    t.emitter.emit('stateChange', {
      serverId: 'eu1',
      serverName: 'EU 1',
      connected: false,
      reconnected: false,
      state: {} as never,
    });
    expect(t.feed.pendingLeaveCount('eu1')).toBe(0);
    t.timers.advance(120_000);
    t.login('eu1', PF);
    await t.feed.flush();
    expect(t.posts.map((p) => `${p.playFabId}:${p.kind}`)).toEqual([
      `${PF}:join`,
      `${PF2}:join`,
      `${PF}:join`,
    ]);
  });

  it('escapes player names', async () => {
    const t = setup();
    t.login('eu1', PF, '**@everyone**');
    await t.feed.flush();
    expect(t.posts[0]?.content).not.toContain('**@everyone**');
  });

  it('stop() detaches listeners and drops held leaves', async () => {
    const t = setup();
    t.login('eu1', PF);
    t.leavingMap('eu1');
    t.logout('eu1', PF);
    await t.feed.stop();
    expect(t.timers.pendingCount).toBe(0);
    t.timers.advance(120_000);
    t.login('eu1', PF2);
    await t.feed.flush();
    expect(t.posts.map((p) => p.kind)).toEqual(['join']);
  });

  it('bounds a stalled sink at three seconds and drops late wanted/queued posts', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = setup({ bans: { [PF]: 3 }, sink: () => pending });
    t.login('eu1', PF);
    t.login('eu1', PF2);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(t.posts.map((p) => p.feed)).toEqual(['activity']);

    let stopped = false;
    const stopping = t.feed.stop();
    void stopping.then(() => {
      stopped = true;
    });
    expect(t.feed.stop()).toBe(stopping);
    expect(t.timers.pendingCount).toBe(1);
    t.timers.advance(2999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    t.timers.advance(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(true);
    expect(t.timers.pendingCount).toBe(0);

    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(t.posts.map((p) => p.feed)).toEqual(['activity']);
    expect(t.lookup).toHaveBeenCalledOnce();
    t.feed.start();
    expect(t.emitter.listenerCount('login')).toBe(1);
    await t.feed.stop();
    expect(t.timers.pendingCount).toBe(0);
  });

  it('abandons a lookup settling in the same turn as the shutdown deadline', async () => {
    let release!: (value: BanHistory) => void;
    const t = setup({
      lookup: () =>
        new Promise<BanHistory>((resolve) => {
          release = resolve;
        }),
    });
    t.login('eu1', PF);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const stopping = t.feed.stop();
    t.timers.advance(3000);
    release(history(3));
    await stopping;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(t.posts).toEqual([]);
    expect(t.timers.pendingCount).toBe(0);
  });

  it('rejects duplicate server ids and bad options', () => {
    const base = {
      manager: new EventEmitter() as unknown as ActivityManager,
      banHistory: () => Promise.resolve(history(0)),
      sink: () => undefined,
    };
    expect(
      () =>
        new ActivityFeed({
          ...base,
          config: {
            servers: [
              { id: 'a', name: 'A' },
              { id: 'a', name: 'B' },
            ],
          },
        }),
    ).toThrow(/Duplicate/);
    expect(
      () => new ActivityFeed({ ...base, config: { servers: [] }, wantedThreshold: 0 }),
    ).toThrow(RangeError);
  });
});

describe('format helpers', () => {
  it('formats durations and sessions', () => {
    expect(formatBanDuration(0)).toBe('permanent');
    expect(formatBanDuration(45)).toBe('45m');
    expect(formatBanDuration(185)).toBe('3h 5m');
    expect(formatBanDuration(3120)).toBe('2d 4h');
    expect(formatBanDuration(null)).toBe('unknown length');
    expect(formatSession(30_000)).toBe('<1m');
    expect(formatSession(65 * 60_000)).toBe('1h 5m');
  });

  it('formats a join with no history', () => {
    const text = formatJoin({
      serverName: 'EU 1',
      playerName: 'Bob',
      playFabId: PF,
      history: history(0),
    });
    expect(text).toContain('Ban history: none');
  });
});

describe('createMongoBanHistoryProvider', () => {
  it('counts ban + globalban records and returns the newest few', async () => {
    const calls: unknown[] = [];
    const model: BanQueryModel = {
      countDocuments: (filter) => {
        calls.push(filter);
        return { exec: () => Promise.resolve(4) };
      },
      find: (filter) => {
        calls.push(filter);
        return {
          sort: () => ({
            limit: (n: number) => ({
              lean: () => ({
                exec: () =>
                  Promise.resolve(
                    [
                      { type: 'globalban', date: new Date(), durationMinutes: 0, reason: 'cheat' },
                      { type: 'ban', date: new Date() },
                    ].slice(0, n),
                  ),
              }),
            }),
          }),
        };
      },
    };
    const lookup = createMongoBanHistoryProvider(model, 2);
    const result = await lookup(PF.toLowerCase());
    expect(result.totalBans).toBe(4);
    expect(result.recent).toHaveLength(2);
    expect(result.recent[0]).toMatchObject({ type: 'globalban', durationMinutes: 0 });
    expect(result.recent[1]).toMatchObject({ durationMinutes: null, reason: null });
    expect(calls[0]).toMatchObject({ type: { $in: ['ban', 'globalban'] } });
  });

  it('matches legacy rows stored with lowercase or mixed-case PlayFab IDs', async () => {
    let filter: Record<string, unknown> = {};
    const model: BanQueryModel = {
      countDocuments: (f) => {
        filter = f;
        return { exec: () => Promise.resolve(0) };
      },
      find: () => ({
        sort: () => ({ limit: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }) }),
      }),
    };
    await createMongoBanHistoryProvider(model)(PF);
    const idFilter = filter.playFabId as { $regex: string; $options: string };
    const re = new RegExp(idFilter.$regex, idFilter.$options);
    expect(re.test(PF)).toBe(true);
    expect(re.test(PF.toLowerCase())).toBe(true);
    expect(re.test('AaBbCcDdEeFf0011')).toBe(true);
    expect(re.test(`${PF}0`)).toBe(false);
    expect(re.test(`x${PF}`)).toBe(false);
  });
});
