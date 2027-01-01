import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GameServerListing } from '../../services/index.js';
import {
  ModWatchService,
  buildModWatchTargets,
  formatModWatchAlert,
  type ModWatchAlert,
  type ModWatchTarget,
} from './index.js';

const MODS = Array.from({ length: 18 }, (_, i) => String(1000 + i));

const dc: ModWatchTarget = {
  serverId: 'dc',
  serverName: 'Duels DC',
  host: '203.0.113.4',
  port: 7737,
  expectedMods: 18,
  channelId: '100000000000000011',
  pingRoleIds: ['100000000000000002'],
};

function listing(overrides: Partial<GameServerListing> = {}): GameServerListing {
  return { host: dc.host, port: dc.port, runTime: 600, modIds: MODS, isModded: true, ...overrides };
}

function setup(options: { targets?: ModWatchTarget[]; confirmChecks?: number } = {}) {
  let next: GameServerListing[] | Error = [listing()];
  const alerts: ModWatchAlert[] = [];
  const notify = vi.fn((alert: ModWatchAlert) => {
    alerts.push(alert);
    return Promise.resolve();
  });
  const warn = vi.fn();
  const service = new ModWatchService({
    targets: options.targets ?? [dc],
    listServers: () => (next instanceof Error ? Promise.reject(next) : Promise.resolve(next)),
    notify,
    logger: { warn },
    confirmChecks: options.confirmChecks,
  });
  return {
    service,
    alerts,
    notify,
    warn,
    async check(value: GameServerListing[] | Error) {
      next = value;
      await service.checkNow();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ModWatchService', () => {
  it('stays quiet while the listing shows every mod', async () => {
    const t = setup();
    await t.check([listing()]);
    await t.check([listing({ runTime: 900 })]);
    expect(t.alerts).toEqual([]);
  });

  it('alerts once after two short listings in a row, then stays quiet for that boot', async () => {
    const t = setup();
    await t.check([listing({ modIds: [], isModded: false })]);
    expect(t.alerts).toEqual([]);
    await t.check([listing({ modIds: [], isModded: false, runTime: 900 })]);
    expect(t.alerts).toEqual([
      {
        serverId: 'dc',
        serverName: 'Duels DC',
        expectedMods: 18,
        foundMods: 0,
        channelId: dc.channelId,
        pingRoleIds: dc.pingRoleIds,
      },
    ]);
    await t.check([listing({ modIds: [], runTime: 1200 })]);
    await t.check([listing({ modIds: [], runTime: 1500 })]);
    expect(t.alerts).toHaveLength(1);
  });

  it('counts a partly downloaded mod list as short', async () => {
    const t = setup({ confirmChecks: 1 });
    await t.check([listing({ modIds: MODS.slice(0, 11) })]);
    expect(t.alerts.map((alert) => alert.foundMods)).toEqual([11]);
  });

  it('does not alert for a single short listing that recovers', async () => {
    const t = setup();
    await t.check([listing({ modIds: [] })]);
    await t.check([listing()]);
    await t.check([listing({ modIds: [] })]);
    expect(t.alerts).toEqual([]);
  });

  it('alerts again when the server restarts and is still short', async () => {
    const t = setup();
    await t.check([listing({ modIds: [], runTime: 600 })]);
    await t.check([listing({ modIds: [], runTime: 900 })]);
    expect(t.alerts).toHaveLength(1);
    // RunTime dropped: a new boot. It needs two short checks again.
    await t.check([listing({ modIds: [], runTime: 30 })]);
    expect(t.alerts).toHaveLength(1);
    await t.check([listing({ modIds: [], runTime: 330 })]);
    expect(t.alerts).toHaveLength(2);
  });

  it('alerts again after the mods came back and were lost on a later boot', async () => {
    const t = setup({ confirmChecks: 1 });
    await t.check([listing({ modIds: [], runTime: null })]);
    await t.check([listing({ runTime: null })]);
    await t.check([listing({ modIds: [], runTime: null })]);
    expect(t.alerts).toHaveLength(2);
  });

  it('does nothing when the server is missing from the listing', async () => {
    const t = setup({ confirmChecks: 1 });
    await t.check([]);
    await t.check([listing({ host: '198.51.100.9', modIds: [] })]);
    await t.check([listing({ port: 7777, modIds: [] })]);
    expect(t.alerts).toEqual([]);
  });

  it('keeps its count through a missing listing or a failed read', async () => {
    const t = setup();
    await t.check([listing({ modIds: [] })]);
    await t.check(new Error('PlayFab is down'));
    await t.check([]);
    expect(t.alerts).toEqual([]);
    expect(t.warn).toHaveBeenCalledTimes(1);
    await t.check([listing({ modIds: [] })]);
    expect(t.alerts).toHaveLength(1);
  });

  it('retries an alert that could not be delivered', async () => {
    const t = setup({ confirmChecks: 1 });
    t.notify.mockRejectedValueOnce(new Error('Discord is down'));
    await t.check([listing({ modIds: [] })]);
    await t.check([listing({ modIds: [] })]);
    await t.check([listing({ modIds: [] })]);
    expect(t.notify).toHaveBeenCalledTimes(2);
  });

  it("checks every server even when one server's alert fails", async () => {
    const dallas: ModWatchTarget = { ...dc, serverId: 'dallas', host: '203.0.113.53' };
    const t = setup({ targets: [dc, dallas], confirmChecks: 1 });
    t.notify.mockRejectedValueOnce(new Error('Discord is down'));
    await t.check([listing({ modIds: [] }), listing({ host: dallas.host, modIds: [] })]);
    expect(t.notify.mock.calls.map(([alert]) => alert.serverId)).toEqual(['dc', 'dallas']);
  });

  it('matches the host without regard to case or padding', async () => {
    const t = setup({ targets: [{ ...dc, host: ' Game.Example.NET ' }], confirmChecks: 1 });
    await t.check([listing({ host: 'game.example.net', modIds: [] })]);
    expect(t.alerts).toHaveLength(1);
  });

  it('checks on start and on every interval until stopped', async () => {
    vi.useFakeTimers();
    const listServers = vi.fn(() => Promise.resolve([listing()]));
    const service = new ModWatchService({
      targets: [dc],
      listServers,
      notify: () => Promise.resolve(),
      intervalMs: 1000,
    });
    service.start();
    service.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(listServers).toHaveBeenCalledTimes(3);
    await service.stop();
    await vi.advanceTimersByTimeAsync(5000);
    await service.checkNow();
    expect(listServers).toHaveBeenCalledTimes(3);
  });

  it('never counts an entry with no readable mod list as short', async () => {
    const t = setup({ confirmChecks: 1 });
    await t.check([listing({ modIds: null, isModded: null })]);
    await t.check([listing({ modIds: null, isModded: null, runTime: 900 })]);
    expect(t.alerts).toEqual([]);
    // It does not clear a real count either.
    const two = setup();
    await two.check([listing({ modIds: [] })]);
    await two.check([listing({ modIds: null })]);
    await two.check([listing({ modIds: [] })]);
    expect(two.alerts).toHaveLength(1);
  });

  it('stops at once while the listing read is hanging, and ignores its late result', async () => {
    let finishRead: (listings: GameServerListing[]) => void = () => undefined;
    const listServers = vi.fn(
      () =>
        new Promise<GameServerListing[]>((resolve) => {
          finishRead = resolve;
        }),
    );
    const notify = vi.fn(() => Promise.resolve());
    const service = new ModWatchService({ targets: [dc], listServers, notify, confirmChecks: 1 });
    service.start();
    expect(listServers).toHaveBeenCalledTimes(1);

    // The read never answers. stop() must still resolve: a timeout here is the regression.
    await service.stop();

    // The read finishes during shutdown with a mod-less listing: no alert after stop().
    finishRead([listing({ modIds: [] })]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not report a read that fails after stop()', async () => {
    let failRead: (err: Error) => void = () => undefined;
    const warn = vi.fn();
    const service = new ModWatchService({
      targets: [dc],
      listServers: () =>
        new Promise<GameServerListing[]>((_resolve, reject) => {
          failRead = reject;
        }),
      notify: () => Promise.resolve(),
      logger: { warn },
    });
    service.start();
    await service.stop();
    failRead(new Error('aborted'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not wait for an alert that is still being delivered when stopped', async () => {
    const notify = vi.fn(() => new Promise<void>(() => undefined));
    const service = new ModWatchService({
      targets: [dc],
      listServers: () => Promise.resolve([listing({ modIds: [] })]),
      notify,
      confirmChecks: 1,
    });
    service.start();
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    await service.stop();
  });

  it('never starts a timer when nothing is watched', async () => {
    vi.useFakeTimers();
    const listServers = vi.fn(() => Promise.resolve([]));
    const service = new ModWatchService({
      targets: [],
      listServers,
      notify: () => Promise.resolve(),
    });
    service.start();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(listServers).not.toHaveBeenCalled();
  });

  it('rejects a bad interval or confirm count', () => {
    const base = { targets: [dc], listServers: () => Promise.resolve([]), notify: vi.fn() };
    expect(() => new ModWatchService({ ...base, intervalMs: 0 })).toThrow(RangeError);
    expect(() => new ModWatchService({ ...base, confirmChecks: 0 })).toThrow(RangeError);
  });
});

describe('buildModWatchTargets', () => {
  const server = {
    id: 'dc',
    name: 'Duels DC',
    serverDown: {
      afterMinutes: 5,
      channel: '100000000000000011',
      pingRoles: ['100000000000000002'],
    },
  };

  it('skips servers with the watch off', () => {
    expect(buildModWatchTargets([{ ...server, modWatch: { enabled: false } }])).toEqual([]);
    expect(buildModWatchTargets([{ ...server, modWatch: undefined }])).toEqual([]);
  });

  const modWatch = { enabled: true, gameHost: '203.0.113.4', gamePort: 7737, expectedMods: 18 };

  it('builds a target from the game address and the serverDown channel and roles', () => {
    expect(buildModWatchTargets([{ ...server, modWatch }])).toEqual([dc]);
  });

  it('never watches a server it could not match or alert on', () => {
    expect(
      buildModWatchTargets([
        { ...server, modWatch: { ...modWatch, gameHost: undefined } },
        { ...server, serverDown: { afterMinutes: 5, pingRoles: [] }, modWatch },
      ]),
    ).toEqual([]);
  });
});

describe('formatModWatchAlert', () => {
  const alert: ModWatchAlert = {
    serverId: 'dc',
    serverName: 'Duels *DC*',
    expectedMods: 18,
    foundMods: 0,
    channelId: '100000000000000011',
    pingRoleIds: ['1', '2'],
  };

  it('pings the roles and escapes the server name', () => {
    expect(formatModWatchAlert(alert, (text) => text.replaceAll('*', '\\*'))).toBe(
      '<@&1> <@&2>\nDuels \\*DC\\* is running with no mods (expected at least 18). It probably failed to download its mods at startup; restart it to bring them back.',
    );
  });

  it('gives the count for a partial list and has no ping line without roles', () => {
    expect(formatModWatchAlert({ ...alert, foundMods: 11, pingRoleIds: [] })).toMatch(
      /^Duels \*DC\* is running with 11 mods \(expected at least 18\)/,
    );
  });
});
