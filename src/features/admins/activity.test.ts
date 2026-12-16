import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  AdminActivityTracker,
  splitSessionAtUtcMidnight,
  type AdminEventManager,
} from './index.js';
import { createInMemoryAdminActivityStore } from './fixtures/in-memory-stores.js';
import type { AdminActivityRecord } from './types.js';

const PLAYFAB = '8DB047B901A3A6D0';
const DISCORD_ID = '100000000000000001';

const flushEventLoop = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

function setup(initial?: readonly AdminActivityRecord[]) {
  const store = createInMemoryAdminActivityStore(initial);
  let now = new Date('2026-01-01T10:00:00Z');
  const tracker = new AdminActivityTracker({ store, now: () => now });
  const setNow = (value: string) => {
    now = new Date(value);
  };
  return { store, tracker, setNow };
}

describe('splitSessionAtUtcMidnight', () => {
  it('splits a session crossing midnight UTC into one row per day without losing time', () => {
    const segments = splitSessionAtUtcMidnight(
      new Date('2026-01-01T23:50:00Z'),
      new Date('2026-01-02T00:20:00Z'),
    );
    expect(segments).toEqual([
      {
        date: '2026-01-01',
        startedAt: new Date('2026-01-01T23:50:00Z'),
        endedAt: new Date('2026-01-02T00:00:00Z'),
        durationSeconds: 600,
      },
      {
        date: '2026-01-02',
        startedAt: new Date('2026-01-02T00:00:00Z'),
        endedAt: new Date('2026-01-02T00:20:00Z'),
        durationSeconds: 1200,
      },
    ]);
  });

  it('splits multi-day sessions into consecutive full-day buckets', () => {
    const segments = splitSessionAtUtcMidnight(
      new Date('2026-01-01T23:30:00Z'),
      new Date('2026-01-03T00:30:00Z'),
    );
    expect(segments.map((s) => [s.date, s.durationSeconds])).toEqual([
      ['2026-01-01', 1800],
      ['2026-01-02', 86400],
      ['2026-01-03', 1800],
    ]);
  });

  it('returns one zero-duration segment for a zero-length interval', () => {
    const at = new Date('2026-01-01T12:00:00Z');
    expect(splitSessionAtUtcMidnight(at, at)).toEqual([
      { date: '2026-01-01', startedAt: at, endedAt: at, durationSeconds: 0 },
    ]);
  });
});

describe('AdminActivityTracker', () => {
  it('persists an open session on start and closes it on end (same UTC day)', async () => {
    const { store, tracker, setNow } = setup();
    const started = await tracker.startSession({
      serverId: 'eu_1',
      playFabId: PLAYFAB.toLowerCase(),
      adminName: 'ModGuy',
    });
    expect(started.created).toBe(true);
    const openRows = await store.findOpenActivity();
    expect(openRows).toHaveLength(1);
    expect(openRows[0]).toMatchObject({
      playFabId: PLAYFAB,
      serverId: 'eu_1',
      date: '2026-01-01',
      durationSeconds: 0,
    });

    // Duplicate start is idempotent and does not add another row.
    const duplicate = await tracker.startSession({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
    });
    expect(duplicate.created).toBe(false);
    expect((await store.findOpenActivity()).length).toBe(1);

    setNow('2026-01-01T11:30:00Z');
    const ended = await tracker.endSession({ serverId: 'eu_1', playFabId: PLAYFAB });
    expect(ended).toEqual({ closed: true, seconds: 5400 });
    expect(await store.findOpenActivity()).toEqual([]);
    const rows = await store.findActivityInRange('2026-01-01', '2026-01-01');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      date: '2026-01-01',
      durationSeconds: 5400,
    });
    expect(rows[0]?.startedAt.toISOString()).toBe('2026-01-01T10:00:00.000Z');
    expect(rows[0]?.endedAt?.toISOString()).toBe('2026-01-01T11:30:00.000Z');
  });

  it('splits a live session crossing midnight UTC across day buckets', async () => {
    const { store, tracker } = setup();
    await tracker.startSession({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
      adminName: 'ModGuy',
      startedAt: new Date('2026-01-01T23:50:00Z'),
    });
    const ended = await tracker.endSession({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
      endedAt: new Date('2026-01-02T00:20:00Z'),
    });
    expect(ended).toEqual({ closed: true, seconds: 1800 });
    expect(await store.findOpenActivity()).toEqual([]);
    const day1 = await store.findActivityInRange('2026-01-01', '2026-01-01');
    const day2 = await store.findActivityInRange('2026-01-02', '2026-01-02');
    expect(day1).toHaveLength(1);
    expect(day1[0]).toMatchObject({ date: '2026-01-01', durationSeconds: 600 });
    expect(day1[0]?.endedAt?.toISOString()).toBe('2026-01-02T00:00:00.000Z');
    expect(day2).toHaveLength(1);
    expect(day2[0]).toMatchObject({ date: '2026-01-02', durationSeconds: 1200 });
    expect(day2[0]?.startedAt.toISOString()).toBe('2026-01-02T00:00:00.000Z');
    expect(day2[0]?.endedAt?.toISOString()).toBe('2026-01-02T00:20:00.000Z');
  });

  it('rolls over an active session at midnight and keeps it open on the new day', async () => {
    const { store, tracker, setNow } = setup();
    await tracker.startSession({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
      adminName: 'ModGuy',
      startedAt: new Date('2026-01-01T23:50:00Z'),
    });
    const segmentsClosed = await tracker.rollover(new Date('2026-01-02T00:05:00Z'));
    expect(segmentsClosed).toBe(1);
    const day1 = await store.findActivityInRange('2026-01-01', '2026-01-01');
    expect(day1).toHaveLength(1);
    expect(day1[0]).toMatchObject({ durationSeconds: 600 });
    const open = await store.findOpenActivity();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ date: '2026-01-02', durationSeconds: 0 });
    expect(open[0]?.startedAt.toISOString()).toBe('2026-01-02T00:00:00.000Z');
    expect(tracker.getActiveSessions()[0]?.startedAt.toISOString()).toBe(
      '2026-01-02T00:00:00.000Z',
    );

    setNow('2026-01-02T00:20:00Z');
    const ended = await tracker.endSession({ serverId: 'eu_1', playFabId: PLAYFAB });
    expect(ended).toEqual({ closed: true, seconds: 1200 });
    const day2 = await store.findActivityInRange('2026-01-02', '2026-01-02');
    expect(day2).toHaveLength(1);
    expect(day2[0]).toMatchObject({ durationSeconds: 1200 });
  });

  it('recovers stale open sessions on startup by closing them at now across midnights', async () => {
    const { store, tracker } = setup([
      {
        playFabId: PLAYFAB,
        adminName: 'ModGuy',
        serverId: 'eu_1',
        date: '2026-01-01',
        startedAt: new Date('2026-01-01T23:50:00Z'),
        durationSeconds: 0,
      },
    ]);
    const recovered = await tracker.recoverOpenSessions({
      now: new Date('2026-01-02T00:20:00Z'),
    });
    expect(recovered).toEqual({ closed: 1, continued: 0, closedSeconds: 1800 });
    expect(await store.findOpenActivity()).toEqual([]);
    const day1 = await store.findActivityInRange('2026-01-01', '2026-01-01');
    const day2 = await store.findActivityInRange('2026-01-02', '2026-01-02');
    expect(day1[0]).toMatchObject({ durationSeconds: 600 });
    expect(day2[0]).toMatchObject({ durationSeconds: 1200 });
  });

  it('closes a persisted row where a live session started during recovery begins (#125)', async () => {
    const { store, tracker, setNow } = setup([
      {
        playFabId: PLAYFAB,
        adminName: 'ModGuy',
        serverId: 'eu_1',
        date: '2026-01-01',
        startedAt: new Date('2026-01-01T07:00:00Z'),
        durationSeconds: 0,
      },
    ]);
    const recoveryNow = new Date('2026-01-01T10:00:00Z');
    // A login handled while recovery was starting opens a newer live session.
    setNow('2026-01-01T10:00:05Z');
    await tracker.startSession({ serverId: 'eu_1', playFabId: PLAYFAB, adminName: 'ModGuy' });
    const recovered = await tracker.recoverOpenSessions({
      now: recoveryNow,
      isAdminOnline: () => true,
    });
    // The old row is closed at recovery time; the live session's own row is continued.
    expect(recovered).toEqual({ closed: 1, continued: 1, closedSeconds: 3 * 60 * 60 });
    expect(tracker.getActiveSessions()).toMatchObject([
      { startedAt: new Date('2026-01-01T10:00:05Z') },
    ]);
    await tracker.endSession({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
      endedAt: new Date('2026-01-01T11:00:05Z'),
    });
    expect(await store.findOpenActivity()).toEqual([]);
    const all = await store.findActivityInRange('2026-01-01', '2026-01-01');
    expect(all.reduce((sum, row) => sum + row.durationSeconds, 0)).toBe(4 * 60 * 60);
  });

  it('continues open sessions on startup when the admin is still online, then ends normally', async () => {
    const { store, tracker } = setup([
      {
        playFabId: PLAYFAB,
        adminName: 'ModGuy',
        serverId: 'eu_1',
        date: '2026-01-01',
        startedAt: new Date('2026-01-01T23:50:00Z'),
        durationSeconds: 0,
      },
    ]);
    const recovered = await tracker.recoverOpenSessions({
      now: new Date('2026-01-02T00:20:00Z'),
      isAdminOnline: (serverId, playFabId) => serverId === 'eu_1' && playFabId === PLAYFAB,
    });
    expect(recovered).toEqual({ closed: 0, continued: 1, closedSeconds: 0 });
    expect(tracker.getActiveSessions()).toHaveLength(1);
    const open = await store.findOpenActivity();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ date: '2026-01-02', durationSeconds: 0 });

    const ended = await tracker.endSession({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
      endedAt: new Date('2026-01-02T00:20:00Z'),
    });
    expect(ended).toEqual({ closed: true, seconds: 1200 });
    const all = await store.findActivityInRange('2026-01-01', '2026-01-02');
    const total = all.reduce((sum, row) => sum + row.durationSeconds, 0);
    expect(total).toBe(1800);
  });

  it('closes active sessions on graceful stop and per-server disconnect without double counting', async () => {
    const { store, tracker, setNow } = setup();
    await tracker.startSession({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
      adminName: 'ModGuy',
      startedAt: new Date('2026-01-01T10:00:00Z'),
    });
    await tracker.startSession({
      serverId: 'na_1',
      playFabId: 'A1B2C3D4E5F60718',
      adminName: 'Other',
      startedAt: new Date('2026-01-01T10:00:00Z'),
    });

    const serverClosed = await tracker.endSessionsForServer(
      'eu_1',
      new Date('2026-01-01T10:10:00Z'),
    );
    expect(serverClosed).toEqual({ closed: 1, seconds: 600 });
    expect(tracker.getActiveSessions().map((s) => s.serverId)).toEqual(['na_1']);

    setNow('2026-01-01T10:20:00Z');
    const stopped = await tracker.stop();
    expect(stopped).toEqual({ closed: 1, seconds: 1200 });
    expect(tracker.getActiveSessions()).toEqual([]);
    expect(await store.findOpenActivity()).toEqual([]);
    const euRows = await store.findActivityInRange('2026-01-01', '2026-01-01', 'eu_1');
    expect(euRows[0]?.durationSeconds).toBe(600);
    const naRows = await store.findActivityInRange('2026-01-01', '2026-01-01', 'na_1');
    expect(naRows[0]?.durationSeconds).toBe(1200);
  });

  it('rejects Discord snowflakes as PlayFab IDs', async () => {
    const { tracker } = setup();
    await expect(
      tracker.startSession({ serverId: 'eu_1', playFabId: DISCORD_ID }),
    ).rejects.toMatchObject({ code: 'INVALID_PLAYFAB_ID' });
  });

  it('handles unknown (null) adminlist during reconcile by preserving an online session', async () => {
    const { store, tracker } = setup();
    await tracker.startSession({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
      adminName: 'ModGuy',
      startedAt: new Date('2026-01-01T10:00:00Z'),
    });
    const onlinePlayers = new Map([[PLAYFAB, { playFabId: PLAYFAB, name: 'ModGuy' }]]);
    const server = {
      id: 'eu_1',
      name: 'EU #1',
      isConnected: true,
      config: { saveAdminActivity: true, ignoreGlobalPunishments: false },
      getOnlinePlayer: (id: string) => onlinePlayers.get(id.toUpperCase()),
      getOnlinePlayers: () => [...onlinePlayers.values()],
    };
    let adminState: boolean | null = null;
    const manager = {
      isLiveAdmin: () => adminState,
      getServer: () => server,
    } as unknown as AdminEventManager;

    const unknown = await tracker.reconcileServer(
      'eu_1',
      manager,
      new Date('2026-01-01T10:05:00Z'),
    );
    expect(unknown).toEqual({ started: 0, ended: 0 });
    expect(tracker.getActiveSessions()).toHaveLength(1);
    expect((await store.findOpenActivity()).length).toBe(1);

    adminState = false;
    const removed = await tracker.reconcileServer(
      'eu_1',
      manager,
      new Date('2026-01-01T10:10:00Z'),
    );
    expect(removed).toEqual({ started: 0, ended: 1 });
    expect(tracker.getActiveSessions()).toEqual([]);
    expect(await store.findOpenActivity()).toEqual([]);
    const rows = await store.findActivityInRange('2026-01-01', '2026-01-01');
    expect(rows[0]?.durationSeconds).toBe(600);
  });

  it('does not start sessions on unknown adminlist and closes sessions on disconnect event', async () => {
    const { store, tracker } = setup();
    let adminState: boolean | null = null;
    const server = {
      id: 'eu_1',
      name: 'EU #1',
      isConnected: true,
      config: { saveAdminActivity: true, ignoreGlobalPunishments: false },
    };
    const bus = new EventEmitter();
    const manager = Object.assign(bus, {
      isLiveAdmin: () => adminState,
      getServer: () => server,
    }) as unknown as AdminEventManager;
    const detach = tracker.attachServerManager(manager);
    const loginPayload = {
      serverId: 'eu_1',
      serverName: 'EU #1',
      event: {
        type: 'login',
        action: 'in',
        playFabId: PLAYFAB,
        name: 'ModGuy',
        timestamp: null,
        raw: '',
      },
      player: {
        playFabId: PLAYFAB,
        name: 'ModGuy',
        ping: 0,
        team: '1',
        joinedAt: new Date(),
      },
    };

    bus.emit('login', loginPayload);
    await flushEventLoop();
    expect(await store.findOpenActivity()).toEqual([]);

    adminState = true;
    bus.emit('login', loginPayload);
    await flushEventLoop();
    expect((await store.findOpenActivity()).length).toBe(1);

    bus.emit('stateChange', {
      serverId: 'eu_1',
      serverName: 'EU #1',
      connected: false,
      state: { lastDisconnectedAt: new Date('2026-01-01T10:20:00Z') },
    });
    await flushEventLoop();
    expect(await store.findOpenActivity()).toEqual([]);
    const rows = await store.findActivityInRange('2026-01-01', '2026-01-01');
    expect(rows[0]).toMatchObject({ durationSeconds: 1200 });
    expect(rows[0]?.endedAt?.toISOString()).toBe('2026-01-01T10:20:00.000Z');
    detach();
  });

  it('reconciles online admins after reconnect and ends sessions for offline admins', async () => {
    const { store, tracker } = setup();
    const onlinePlayers = new Map<string, { playFabId: string; name: string }>();
    const server = {
      id: 'eu_1',
      name: 'EU #1',
      isConnected: true,
      config: { saveAdminActivity: true, ignoreGlobalPunishments: false },
      getOnlinePlayer: (id: string) => onlinePlayers.get(id.toUpperCase()),
      getOnlinePlayers: () => [...onlinePlayers.values()],
      refreshState: () => Promise.resolve(),
    };
    let liveAdmin = false;
    const bus = new EventEmitter();
    const manager = Object.assign(bus, {
      isLiveAdmin: () => liveAdmin,
      getServer: () => server,
    }) as unknown as AdminEventManager;
    const detach = tracker.attachServerManager(manager);

    onlinePlayers.set(PLAYFAB, { playFabId: PLAYFAB, name: 'ModGuy' });
    liveAdmin = true;
    bus.emit('stateChange', {
      serverId: 'eu_1',
      serverName: 'EU #1',
      connected: true,
      reconnected: true,
      state: { lastDisconnectedAt: null },
    });
    await flushEventLoop();
    await flushEventLoop();
    expect((await store.findOpenActivity()).length).toBe(1);
    expect(tracker.getActiveSessions()).toHaveLength(1);

    onlinePlayers.clear();
    const reconciled = await tracker.reconcileServer(
      'eu_1',
      manager,
      new Date('2026-01-01T10:15:00Z'),
    );
    expect(reconciled).toEqual({ started: 0, ended: 1 });
    expect(await store.findOpenActivity()).toEqual([]);
    const rows = await store.findActivityInRange('2026-01-01', '2026-01-01');
    expect(rows[0]?.durationSeconds).toBe(900);
    detach();
  });

  it('wires login/logout server events to session start/end', async () => {
    const { store, tracker } = setup();
    const server = {
      id: 'eu_1',
      name: 'EU #1',
      isConnected: true,
      config: { saveAdminActivity: true, ignoreGlobalPunishments: false },
      getOnlinePlayer: () => ({ name: 'ModGuy' }),
    };
    const bus = new EventEmitter();
    const manager = Object.assign(bus, {
      isLiveAdmin: () => true,
      getServer: () => server,
    }) as unknown as AdminEventManager;
    const detach = tracker.attachServerManager(manager);

    bus.emit('login', {
      serverId: 'eu_1',
      serverName: 'EU #1',
      event: {
        type: 'login',
        action: 'in',
        playFabId: PLAYFAB,
        name: 'ModGuy',
        timestamp: null,
        raw: '',
      },
      player: {
        playFabId: PLAYFAB,
        name: 'ModGuy',
        ping: 0,
        team: '1',
        joinedAt: new Date(),
      },
    });
    await flushEventLoop();
    expect((await store.findOpenActivity()).length).toBe(1);

    bus.emit('logout', {
      serverId: 'eu_1',
      serverName: 'EU #1',
      event: {
        type: 'login',
        action: 'out',
        playFabId: PLAYFAB,
        name: 'ModGuy',
        timestamp: null,
        raw: '',
      },
      player: null,
    });
    await flushEventLoop();
    expect(await store.findOpenActivity()).toEqual([]);
    expect((await store.findActivityInRange('2026-01-01', '2026-01-01')).length).toBe(1);
    detach();
  });
});
