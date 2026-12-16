import { EventEmitter } from 'node:events';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { PunishmentModel } from '../../db/models/index.js';
import { RconTimeoutError } from '../../rcon/index.js';
import type { ServerManager } from '../../servers/index.js';
import { destinationState, type DestinationReceipt } from './destination-state.js';
import {
  GlobalPunishmentService,
  formatGlobalResult,
  type GlobalPunishmentConfig,
  type RedeliveryOutcome,
  type RetryQueueSettings,
} from './global.js';
import type {
  ClaimedRetryEntry,
  GlobalRetryEntry,
  GlobalRetryStore,
  NewRetryEntry,
  RetryResolution,
} from './global-retry-store.js';
import {
  formatRetryNotice,
  startGlobalPunishmentRetry,
  type GlobalRetryManagerLike,
  type GlobalRetryWorker,
  type RetryNotice,
} from './global-retry.js';
import type { AdminInput, RecordPunishmentInput } from './types.js';

const PLAYER = 'aabbccddeeff0011';
const ID = PLAYER.toUpperCase();
const T0 = Date.parse('2026-12-16T12:00:00Z');
const OK = 'Command processed successfully';
const KEY = '6f1c2a52-8d0e-4c1b-9a43-0b7d2f9e5a10';
const ADMIN: AdminInput = { source: 'discord', discordId: '123456789012345678', name: 'Mod' };
const MINUTE = 60_000;

/** GLOBAL rows by idempotency key -> appliedServerIds; written by the fake recorder. */
let globalRows: Map<string, Set<string>>;
let receipts: DestinationReceipt[];
let globalRowUpdates: MockInstance;

// Replace only storage I/O; ordering, classification and duration logic are the real ones.
beforeEach(() => {
  globalRows = new Map();
  receipts = [];
  vi.spyOn(destinationState, 'save').mockImplementation((batch) => {
    receipts.push(...batch);
    return Promise.resolve();
  });
  vi.spyOn(destinationState, 'settle').mockResolvedValue();
  vi.spyOn(destinationState, 'latestConfirmed').mockResolvedValue(null);
  vi.spyOn(destinationState, 'longestPossibleEnd').mockResolvedValue(null);
  vi.spyOn(destinationState, 'latestEventAt').mockImplementation((id, server, kind) =>
    Promise.resolve(
      receipts
        .filter((r) => r.playFabId === id && r.serverId === server && r.kind === kind)
        .map((r) => r.eventAt ?? r.date)
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null,
    ),
  );
  vi.spyOn(destinationState, 'confirmedServerIds').mockImplementation((operationId) =>
    Promise.resolve(
      receipts.filter((r) => r.operationId === operationId && !r.uncertain).map((r) => r.serverId),
    ),
  );
  globalRowUpdates = vi.spyOn(PunishmentModel, 'updateOne').mockImplementation(((
    filter: { idempotencyKey: string },
    update: { $addToSet: { appliedServerIds: { $each: string[] } } },
  ) => ({
    exec: () => {
      const row = globalRows.get(filter.idempotencyKey);
      if (row) for (const id of update.$addToSet.appliedServerIds.$each) row.add(id);
      return Promise.resolve({ matchedCount: row ? 1 : 0 });
    },
  })) as never);
});
afterEach(() => vi.restoreAllMocks());

/** In-memory `GlobalRetryStore` with the same lease and idempotency rules as the Mongo one. */
class MemoryRetryStore implements GlobalRetryStore {
  rows: GlobalRetryEntry[] = [];
  newerDecision = false;
  private leases = 0;

  enqueue(entries: readonly NewRetryEntry[]): Promise<void> {
    for (const entry of entries)
      if (!this.find(entry)) this.rows.push({ ...entry, status: 'pending', attempts: 0 });
    return Promise.resolve();
  }
  isSuperseded(entry: GlobalRetryEntry): Promise<boolean> {
    return Promise.resolve(
      this.newerDecision ||
        this.rows.some(
          (r) =>
            r.playFabId === entry.playFabId &&
            r.serverId === entry.serverId &&
            r.kind === entry.kind &&
            r.eventAt > entry.eventAt &&
            r.operationId !== entry.operationId,
        ),
    );
  }
  claimDue(serverIds: readonly string[], now: Date, leaseMs: number) {
    return this.claim(
      (r) => serverIds.includes(r.serverId) && r.nextAttemptAt <= now && r.expiresAt > now,
      now,
      leaseMs,
    );
  }
  claimExpired(now: Date, leaseMs: number) {
    return this.claim((r) => r.expiresAt <= now, now, leaseMs);
  }
  makeDue(serverId: string, now: Date): Promise<void> {
    for (const r of this.rows)
      if (r.status === 'pending' && r.serverId === serverId && r.nextAttemptAt > now)
        r.nextAttemptAt = now;
    return Promise.resolve();
  }
  defer(
    entry: ClaimedRetryEntry,
    update: { attempts: number; nextAttemptAt: Date; lastError?: string },
  ): Promise<void> {
    const row = this.owned(entry);
    if (row) Object.assign(row, update, { leaseId: undefined, leaseUntil: undefined });
    return Promise.resolve();
  }
  resolve(
    entry: ClaimedRetryEntry,
    update: { resolution: RetryResolution; resolvedAt: Date; purgeAt: Date; lastError?: string },
  ): Promise<void> {
    const row = this.owned(entry);
    if (row)
      Object.assign(row, update, { status: 'resolved', leaseId: undefined, leaseUntil: undefined });
    return Promise.resolve();
  }
  private find(entry: { operationId: string; serverId: string }) {
    return this.rows.find(
      (r) => r.operationId === entry.operationId && r.serverId === entry.serverId,
    );
  }
  private owned(entry: ClaimedRetryEntry) {
    const row = this.find(entry);
    return row?.status === 'pending' && row.leaseId === entry.leaseId ? row : undefined;
  }
  private claim(
    match: (row: GlobalRetryEntry) => boolean,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedRetryEntry | null> {
    const row = this.rows.find(
      (r) => r.status === 'pending' && (!r.leaseUntil || r.leaseUntil <= now) && match(r),
    );
    if (!row) return Promise.resolve(null);
    row.leaseId = `lease-${++this.leases}`;
    row.leaseUntil = new Date(now.getTime() + leaseMs);
    return Promise.resolve({ ...row, leaseId: row.leaseId });
  }
}

const SERVERS = [
  { id: 'eu1', name: 'EU 1' },
  { id: 'eu2', name: 'EU 2' },
  { id: 'eu3', name: 'EU 3' },
  { id: 'eu4', name: 'EU 4' },
  { id: 'na1', name: 'NA 1', ignoreGlobalPunishments: true },
];

function harness(
  opts: {
    servers?: GlobalPunishmentConfig['servers'];
    disconnected?: string[];
    reply?: (serverId: string, command: string) => Promise<string>;
    /** Servers whose command expires in the client queue: no socket write. */
    neverDispatched?: string[];
    lookupFails?: string[];
    retryQueue?: RetryQueueSettings;
  } = {},
) {
  const clock = { now: T0 };
  const disconnected = new Set(opts.disconnected ?? []);
  const sent: { serverId: string; command: string }[] = [];
  const records: RecordPunishmentInput[] = [];
  const echoes: { serverId: string; type: string }[] = [];
  const notices: RetryNotice[] = [];
  const store = new MemoryRetryStore();
  const config: GlobalPunishmentConfig = {
    servers: opts.servers ?? SERVERS.slice(0, 2).concat(SERVERS[4]!),
    syncServerPunishments: true,
    globalPunishments: {
      perServerTimeoutMs: 50,
      maxConcurrency: 4,
      retryQueue: { maxAttempts: 3, backoffMs: MINUTE, ttlHours: 24, ...opts.retryQueue },
    },
  };
  const events = new EventEmitter();
  const manager = Object.assign(events, {
    send: (serverId: string, command: string, options?: { onDispatched?: () => void }) => {
      if (!opts.neverDispatched?.includes(serverId)) options?.onDispatched?.();
      sent.push({ serverId, command });
      return opts.reply ? opts.reply(serverId, command) : Promise.resolve(OK);
    },
    getServerState: (serverId: string) => ({ connected: !disconnected.has(serverId) }),
  });
  const service = new GlobalPunishmentService({
    config,
    manager,
    recorder: {
      recordPunishment: (input) => {
        records.push(input);
        const key = input.idempotencyKey!;
        if (!globalRows.has(key)) globalRows.set(key, new Set(input.appliedServerIds ?? []));
        return Promise.resolve({
          duplicate: false,
          adminActionRecorded: true,
          punishment: {} as never,
        });
      },
      registerExpectedEcho: (input) => {
        echoes.push({ serverId: input.serverId, type: input.type });
      },
    },
    activeLookup: {
      activeUntil: (_id, serverId) =>
        opts.lookupFails?.includes(serverId)
          ? Promise.reject(new Error('lookup down'))
          : Promise.resolve(null),
    },
    now: () => clock.now,
    retryQueue: store,
  });
  let worker: GlobalRetryWorker | undefined;
  return {
    clock,
    sent,
    records,
    echoes,
    notices,
    store,
    service,
    config,
    manager,
    connect(serverId: string) {
      disconnected.delete(serverId);
      events.emit('stateChange', { serverId, connected: true });
    },
    start(overrides: { notify?: (notice: RetryNotice) => void } = {}) {
      worker = startGlobalPunishmentRetry({
        config,
        manager,
        service,
        store,
        notify: overrides.notify ?? ((notice) => void notices.push(notice)),
        now: () => clock.now,
        intervalMs: 0,
      });
      return worker;
    },
    stop: () => worker?.stop(),
  };
}

function entry(patch: Partial<GlobalRetryEntry> = {}): GlobalRetryEntry {
  return {
    operationId: KEY,
    serverId: 'eu1',
    origin: 'global',
    type: 'globalban',
    action: 'ban',
    kind: 'ban',
    playFabId: ID,
    durationMinutes: 60,
    reason: 'cheating',
    admin: ADMIN,
    eventAt: new Date(T0),
    recordDate: new Date(T0),
    endsAt: new Date(T0 + 60 * MINUTE),
    status: 'pending',
    attempts: 0,
    nextAttemptAt: new Date(T0),
    expiresAt: new Date(T0 + 24 * 60 * MINUTE),
    purgeAt: new Date(T0 + 48 * 60 * MINUTE),
    ...patch,
  };
}

describe('queueing undelivered destinations', () => {
  it('queues a disconnected server and redelivers it when that server reconnects', async () => {
    const h = harness({ disconnected: ['eu2'] });
    const result = await h.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 60,
      reason: 'cheating',
      admin: ADMIN,
    });
    expect(result.results.find((r) => r.serverId === 'eu2')).toMatchObject({
      outcome: 'skipped',
      skipReason: 'disconnected',
      queued: true,
    });
    expect(result.queued).toBe(1);
    expect(formatGlobalResult(result)).toContain('EU 2: skipped (not connected) (queued to retry)');
    expect(h.store.rows).toMatchObject([
      { operationId: KEY, serverId: 'eu2', origin: 'global', durationMinutes: 60, attempts: 0 },
    ]);

    // Not due yet (backoff) and still disconnected: a sweep sends nothing.
    h.clock.now += 30_000;
    const worker = h.start();
    await worker.sweep();
    expect(h.sent.map((s) => s.serverId)).toEqual(['eu1']);

    expectTypeOf<ServerManager>().toExtend<GlobalRetryManagerLike>();
    h.connect('eu2');
    await worker.sweep();
    // 59.5 minutes are left of the original hour: rounded up, never the full duration again.
    expect(h.sent.at(-1)).toEqual({ serverId: 'eu2', command: `ban ${ID} 60 cheating` });
    expect(h.echoes.at(-1)).toEqual({ serverId: 'eu2', type: 'globalban' });
    expect(h.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'applied' });
    // The original GLOBAL row gains the server; no second row or admin count.
    expect(globalRows.get(KEY)).toEqual(new Set(['eu1', 'eu2']));
    expect(h.records).toHaveLength(1);
    expect(h.notices).toMatchObject([{ resolution: 'applied', recorded: true }]);
    await h.stop();
  });

  it('queues only destinations the command never reached', async () => {
    const h = harness({
      servers: SERVERS,
      neverDispatched: ['eu3'],
      lookupFails: ['eu4'],
      reply: (serverId) =>
        serverId === 'eu1'
          ? Promise.resolve('Player not found')
          : serverId === 'eu2'
            ? new Promise<string>(() => undefined)
            : Promise.reject(new RconTimeoutError('queued too long')),
    });
    const result = await h.service.apply({
      type: 'globalmute',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 0,
      admin: ADMIN,
    });
    const byId = Object.fromEntries(result.results.map((r) => [r.serverId, r]));
    // eu1 refused it, eu2 may have applied it: neither is ever sent again automatically.
    expect(byId.eu1).toMatchObject({ outcome: 'failed' });
    expect(byId.eu1!.queued).toBeUndefined();
    expect(byId.eu2).toMatchObject({ outcome: 'timeout', uncertain: true });
    expect(byId.eu2!.queued).toBeUndefined();
    // eu3 expired in the client queue and eu4's lookup failed before anything was sent.
    expect(byId.eu3).toMatchObject({ outcome: 'timeout', queued: true });
    expect(byId.eu4).toMatchObject({ outcome: 'failed', queued: true });
    expect(byId.na1!.queued).toBeUndefined();
    expect(h.store.rows.map((r) => r.serverId).sort()).toEqual(['eu3', 'eu4']);
  });

  it('queues a synced punishment without ever recording it again', async () => {
    const h = harness({ disconnected: ['eu2'] });
    const result = await h.service.syncFromServer({
      occurredAt: new Date(T0 - MINUTE),
      sourceServerId: 'eu1',
      action: 'unban',
      playFabId: PLAYER,
      admin: { source: 'ingame', playFabId: 'AABBCCDDEEFF0099', name: 'Admin' },
      idempotencyKey: KEY,
    });
    expect(result?.queued).toBe(1);
    h.connect('eu2');
    const outcome = await h.service.redeliver(h.store.rows[0]!);
    expect(outcome).toMatchObject({ status: 'applied', recorded: true });
    expect(h.sent.at(-1)).toEqual({ serverId: 'eu2', command: `unban ${ID}` });
    expect(h.records).toEqual([]);
    expect(globalRowUpdates).not.toHaveBeenCalled();
  });

  it('queues nothing and starts no worker when the retry queue is disabled', async () => {
    const h = harness({ disconnected: ['eu2'], retryQueue: { enabled: false } });
    const result = await h.service.apply({
      type: 'globalunban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      admin: ADMIN,
    });
    expect(result.queued).toBeUndefined();
    expect(h.store.rows).toEqual([]);
    h.start();
    expect(h.manager.listenerCount('stateChange')).toBe(0);
  });
});

describe('GlobalPunishmentService.redeliver', () => {
  it.each([
    { label: '45 minutes in', elapsed: 45 * MINUTE, duration: 60, sends: `ban ${ID} 15 cheating` },
    {
      label: 'with seconds left',
      elapsed: 59.5 * MINUTE,
      duration: 60,
      sends: `ban ${ID} 1 cheating`,
    },
    {
      label: 'a permanent ban',
      elapsed: 10 * 24 * 60 * MINUTE,
      duration: 0,
      sends: `ban ${ID} 0 cheating`,
    },
  ])('sends only the time left ($label)', async ({ elapsed, duration, sends }) => {
    const h = harness();
    h.clock.now = T0 + elapsed;
    const outcome = await h.service.redeliver(
      entry({
        durationMinutes: duration,
        ...(duration ? {} : { endsAt: undefined }),
        expiresAt: new Date(T0 + elapsed + MINUTE),
      }),
    );
    expect(outcome.status).toBe('applied');
    expect(h.sent).toEqual([{ serverId: 'eu1', command: sends }]);
  });

  it('drops a temporary ban that already ended instead of sending 0 (permanent)', async () => {
    const h = harness();
    h.clock.now = T0 + 60 * MINUTE;
    expect(await h.service.redeliver(entry())).toMatchObject({ status: 'expired' });
    expect(h.sent).toEqual([]);
  });

  it('never redelivers a ban that a newer release overtook', async () => {
    const h = harness({ disconnected: ['eu2'] });
    await h.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 60,
      admin: ADMIN,
    });
    const queued = { ...h.store.rows[0]! };
    h.clock.now += MINUTE;
    h.connect('eu2');
    await h.service.apply({
      type: 'globalunban',
      idempotencyKey: 'a3c5e7f9-0b1d-4f2a-8c4e-6a8b0c2d4e6f',
      playFabId: PLAYER,
      admin: ADMIN,
    });
    h.sent.length = 0;
    expect(await h.service.redeliver(queued)).toMatchObject({
      status: 'superseded',
      detail: 'stale_event',
    });
    expect(h.sent).toEqual([]);
  });

  it('never redelivers when the store reports a newer decision for that server', async () => {
    const h = harness();
    h.store.newerDecision = true;
    expect(await h.service.redeliver(entry())).toMatchObject({ status: 'superseded' });
    expect(h.sent).toEqual([]);
  });

  it('writes the GLOBAL row once when no server had confirmed the operation', async () => {
    const h = harness({ disconnected: ['eu1', 'eu2'] });
    const result = await h.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 60,
      reason: 'cheating',
      admin: ADMIN,
    });
    expect(result).toMatchObject({ recorded: false, queued: 2 });
    expect(h.records).toEqual([]);

    h.clock.now += 5 * MINUTE;
    const worker = h.start();
    h.connect('eu1');
    h.connect('eu2');
    await worker.sweep();
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).toMatchObject({
      serverId: 'GLOBAL',
      type: 'globalban',
      durationMinutes: 60,
      idempotencyKey: KEY,
      date: new Date(T0),
      appliedServerIds: ['eu1'],
    });
    expect(globalRows.get(KEY)).toEqual(new Set(['eu1', 'eu2']));
    expect(h.store.rows.map((r) => r.resolution)).toEqual(['applied', 'applied']);
    await h.stop();
  });
});

describe('startGlobalPunishmentRetry', () => {
  function workerHarness(
    outcomes: RedeliveryOutcome[],
    seed: Partial<GlobalRetryEntry> = {},
    notify?: (notice: RetryNotice) => Promise<void>,
  ) {
    const clock = { now: T0 };
    const store = new MemoryRetryStore();
    store.rows.push(entry(seed));
    const notices: RetryNotice[] = [];
    const redeliver = vi.fn(() =>
      Promise.resolve(outcomes.shift() ?? { status: 'retry' as const, detail: 'again' }),
    );
    const manager = Object.assign(new EventEmitter(), {
      getServerState: () => ({ connected: true }),
    });
    const worker = startGlobalPunishmentRetry({
      config: {
        servers: SERVERS,
        globalPunishments: { retryQueue: { maxAttempts: 3, backoffMs: 1000, ttlHours: 1 } },
      },
      manager,
      service: { redeliver },
      store,
      notify: notify ?? ((notice) => void notices.push(notice)),
      now: () => clock.now,
      intervalMs: 0,
    });
    return { clock, store, notices, redeliver, worker, manager };
  }

  it('backs off exponentially and gives up after maxAttempts', async () => {
    const w = workerHarness([]);
    await w.worker.sweep();
    expect(w.store.rows[0]).toMatchObject({ attempts: 1, nextAttemptAt: new Date(T0 + 1000) });
    w.clock.now = T0 + 999;
    await w.worker.sweep();
    expect(w.redeliver).toHaveBeenCalledTimes(1);
    w.clock.now = T0 + 1000;
    await w.worker.sweep();
    expect(w.store.rows[0]).toMatchObject({ attempts: 2, nextAttemptAt: new Date(T0 + 3000) });
    w.clock.now = T0 + 3000;
    await w.worker.sweep();
    expect(w.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'exhausted' });
    expect(w.notices).toMatchObject([{ resolution: 'exhausted', entry: { attempts: 3 } }]);
    await w.worker.sweep();
    expect(w.redeliver).toHaveBeenCalledTimes(3);
  });

  it('does not count waiting for a disconnected server as an attempt', async () => {
    const w = workerHarness([
      { status: 'waiting', detail: 'not connected' },
      { status: 'waiting', detail: 'not connected' },
    ]);
    await w.worker.sweep();
    w.clock.now += 1000;
    await w.worker.sweep();
    expect(w.redeliver).toHaveBeenCalledTimes(2);
    expect(w.store.rows[0]).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('redelivers an entry once when a reconnect and sweeps overlap', async () => {
    let release!: () => void;
    const w = workerHarness([]);
    w.redeliver.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ status: 'applied', result: {} as never, recorded: true });
        }),
    );
    w.manager.emit('stateChange', { serverId: 'eu1', connected: true });
    const sweeps = [w.worker.sweep(), w.worker.sweep('eu1')];
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    await Promise.all(sweeps);
    expect(w.redeliver).toHaveBeenCalledTimes(1);
    expect(w.store.rows[0]).toMatchObject({ resolution: 'applied' });
  });

  it('resolves an entry past its retry deadline without sending, even if notify fails', async () => {
    const notify = vi.fn(() => Promise.reject(new Error('webhook down')));
    const w = workerHarness([], { expiresAt: new Date(T0 - 1) }, notify);
    await w.worker.sweep();
    expect(w.redeliver).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ resolution: 'expired' }));
    expect(w.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'expired' });
    await w.worker.stop();
  });

  it('formats notices with escaped player, server and detail text', () => {
    const text = formatRetryNotice({
      resolution: 'refused',
      entry: entry({ playerName: '@everyone [x](https://evil)' }),
      serverName: '<@123456789012345678>',
      detail: '**bold**',
    });
    expect(text).not.toContain('@everyone');
    expect(text).not.toContain('](');
    expect(text).not.toContain('<@123456789012345678>');
    expect(text).not.toContain('**bold**');
    expect(text).toContain('It will not be retried.');
  });
});
