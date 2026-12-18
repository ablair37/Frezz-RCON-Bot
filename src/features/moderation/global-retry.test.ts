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
  DEFAULT_RETRY_LEASE_MS,
  formatRetryNotice,
  startGlobalPunishmentRetry,
  type GlobalRetryManagerLike,
  type GlobalRetryWorker,
  type RetryNotice,
} from './global-retry.js';
import type { AdminInput, ModerationLogger, RecordPunishmentInput } from './types.js';

const PLAYER = 'aabbccddeeff0011';
const ID = PLAYER.toUpperCase();
const T0 = Date.parse('2026-12-16T12:00:00Z');
const OK = 'Command processed successfully';
const KEY = '6f1c2a52-8d0e-4c1b-9a43-0b7d2f9e5a10';
const OTHER_KEY = 'a3c5e7f9-0b1d-4f2a-8c4e-6a8b0c2d4e6f';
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
  vi.spyOn(destinationState, 'deliveryEvidence').mockImplementation((operationId, serverId) => {
    const own = receipts.filter((r) => r.operationId === operationId && r.serverId === serverId);
    return Promise.resolve(
      own.some((r) => !r.uncertain) ? 'confirmed' : own.length ? 'uncertain' : null,
    );
  });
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
  isDispatchMarked(entry: GlobalRetryEntry): Promise<boolean> {
    return Promise.resolve(this.find(entry)?.dispatchingAt !== undefined);
  }
  markDispatching(entry: ClaimedRetryEntry, at: Date): Promise<boolean> {
    const row = this.owned(entry);
    if (!row || row.dispatchingAt) return Promise.resolve(false);
    row.dispatchingAt = at;
    return Promise.resolve(true);
  }
  defer(
    entry: ClaimedRetryEntry,
    update: { attempts: number; nextAttemptAt: Date; lastError?: string; clearDispatch?: boolean },
  ): Promise<boolean> {
    const row = this.owned(entry);
    if (!row) return Promise.resolve(false);
    const { clearDispatch, ...fields } = update;
    Object.assign(row, fields, { leaseId: undefined, leaseUntil: undefined });
    if (clearDispatch) delete row.dispatchingAt;
    return Promise.resolve(true);
  }
  resolve(
    entry: ClaimedRetryEntry,
    update: { resolution: RetryResolution; resolvedAt: Date; purgeAt: Date; lastError?: string },
  ): Promise<boolean> {
    const row = this.owned(entry);
    if (!row) return Promise.resolve(false);
    Object.assign(row, update, { status: 'resolved', leaseId: undefined, leaseUntil: undefined });
    return Promise.resolve(true);
  }
  /** Leases a row as a claim would, storing it first if needed. */
  lease(row: GlobalRetryEntry): ClaimedRetryEntry {
    if (!this.rows.includes(row)) this.rows.push(row);
    row.leaseId = `lease-${++this.leases}`;
    row.leaseUntil = new Date(T0 + DEFAULT_RETRY_LEASE_MS);
    return { ...row, leaseId: row.leaseId };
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
    /** A queue shared with another harness: the same database after a restart. */
    store?: MemoryRetryStore;
    perServerTimeoutMs?: number;
    /** The expected echo's cancel function throws. */
    cancelEchoThrows?: boolean;
  } = {},
) {
  const clock = { now: T0 };
  const disconnected = new Set(opts.disconnected ?? []);
  const sent: { serverId: string; command: string }[] = [];
  const records: RecordPunishmentInput[] = [];
  const echoes: { serverId: string; type: string }[] = [];
  const notices: RetryNotice[] = [];
  const store = opts.store ?? new MemoryRetryStore();
  const config: GlobalPunishmentConfig = {
    servers: opts.servers ?? SERVERS.slice(0, 2).concat(SERVERS[4]!),
    syncServerPunishments: true,
    globalPunishments: {
      perServerTimeoutMs: opts.perServerTimeoutMs ?? 50,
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
        if (opts.cancelEchoThrows)
          return () => {
            throw new Error('echo registry gone');
          };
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
    start(overrides: { notify?: (notice: RetryNotice) => void; logger?: ModerationLogger } = {}) {
      worker = startGlobalPunishmentRetry({
        config,
        manager,
        service,
        store,
        notify: overrides.notify ?? ((notice) => void notices.push(notice)),
        ...(overrides.logger ? { logger: overrides.logger } : {}),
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

  it('redelivers a queued ban after a newer appeal of it is refused by its precondition', async () => {
    const h = harness({ disconnected: ['eu2'] });
    await h.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 60,
      reason: 'cheating',
      admin: ADMIN,
    });
    expect(h.store.rows).toMatchObject([{ serverId: 'eu2', status: 'pending' }]);

    h.clock.now += MINUTE;
    await expect(
      h.service.apply({
        type: 'globalunban',
        idempotencyKey: OTHER_KEY,
        playFabId: PLAYER,
        admin: ADMIN,
        precondition: () => Promise.reject(new Error('The global ban changed before dispatch')),
      }),
    ).rejects.toThrow('changed before dispatch');
    expect(h.sent.map((s) => s.command)).toEqual([`ban ${ID} 60 cheating`]);

    const worker = h.start();
    h.connect('eu2');
    await worker.sweep();
    expect(h.sent.at(-1)).toEqual({ serverId: 'eu2', command: `ban ${ID} 59 cheating` });
    expect(h.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'applied' });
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
    const outcome = await h.service.redeliver(h.store.lease(h.store.rows[0]!));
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

  it('never queues a refused command, even if cancelling its expected echo throws', async () => {
    const h = harness({
      cancelEchoThrows: true,
      reply: (serverId) => Promise.resolve(serverId === 'eu2' ? 'Player not found' : OK),
    });
    const result = await h.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 60,
      admin: ADMIN,
    });
    expect(result.results.find((r) => r.serverId === 'eu2')).toMatchObject({
      outcome: 'failed',
      detail: 'Player not found',
    });
    expect(result.queued).toBeUndefined();
    expect(h.store.rows).toEqual([]);
  });

  it('a ban and a later unban queued for one disconnected server: only the unban reaches it', async () => {
    const h = harness({ disconnected: ['eu2'] });
    await h.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 60,
      admin: ADMIN,
    });
    h.clock.now += MINUTE;
    await h.service.apply({
      type: 'globalunban',
      idempotencyKey: OTHER_KEY,
      playFabId: PLAYER,
      admin: ADMIN,
    });
    expect(h.store.rows.map((r) => r.action)).toEqual(['ban', 'unban']);

    h.clock.now += MINUTE;
    const worker = h.start();
    h.connect('eu2');
    await worker.sweep();
    expect(h.sent.filter((s) => s.serverId === 'eu2')).toEqual([
      { serverId: 'eu2', command: `unban ${ID}` },
    ]);
    expect(h.store.rows.map((r) => [r.action, r.resolution])).toEqual([
      ['ban', 'superseded'],
      ['unban', 'applied'],
    ]);
    expect(h.notices).toMatchObject([{ resolution: 'applied', entry: { action: 'unban' } }]);
    await h.stop();
  });
});

describe('a reclaimed entry is never sent twice', () => {
  const actions = [{ type: 'globalban', durationMinutes: 60 }, { type: 'globalunban' }] as const;

  it.each(actions)(
    '$type: confirmed but not resolved (resolve failed), it resolves on reclaim without a resend',
    async ({ type, ...duration }) => {
      const h = harness({ disconnected: ['eu2'] });
      await h.service.apply({
        type,
        idempotencyKey: KEY,
        playFabId: PLAYER,
        admin: ADMIN,
        ...duration,
      });
      const resolve = vi.spyOn(h.store, 'resolve').mockRejectedValueOnce(new Error('mongo hiccup'));
      const worker = h.start();
      h.connect('eu2');
      await worker.sweep();
      expect(h.sent.filter((s) => s.serverId === 'eu2')).toHaveLength(1);
      expect(h.store.rows[0]).toMatchObject({ status: 'pending' });
      expect(h.notices).toEqual([]);

      // The lease runs out and the next sweep claims the same destination again.
      h.clock.now += DEFAULT_RETRY_LEASE_MS;
      await worker.sweep();
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(h.sent.filter((s) => s.serverId === 'eu2')).toHaveLength(1);
      expect(h.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'applied' });
      expect(h.notices).toMatchObject([{ resolution: 'applied', recorded: true }]);
      expect(h.records).toHaveLength(1);
      expect(globalRows.get(KEY)).toEqual(new Set(['eu1', 'eu2']));
      await h.stop();
    },
  );

  it.each(actions)(
    '$type: a crash after the socket write, before any receipt, is never resent',
    async ({ type, ...duration }) => {
      const store = new MemoryRetryStore();
      let markedAtSend: Date | undefined;
      let hang: ((error: Error) => void) | undefined;
      const crashed = harness({
        store,
        disconnected: ['eu2'],
        perServerTimeoutMs: 60_000,
        reply: (serverId) => {
          if (serverId !== 'eu2') return Promise.resolve(OK);
          markedAtSend = store.rows[0]?.dispatchingAt;
          return new Promise<string>((_resolve, reject) => {
            hang = reject;
          });
        },
      });
      await crashed.service.apply({
        type,
        idempotencyKey: KEY,
        playFabId: PLAYER,
        admin: ADMIN,
        ...duration,
      });
      crashed.clock.now = T0 + MINUTE;
      crashed.connect('eu2');
      const claimed = await store.claimDue(['eu2'], new Date(T0 + MINUTE), DEFAULT_RETRY_LEASE_MS);
      const inFlight = crashed.service.redeliver(claimed!);
      await vi.waitFor(() => expect(hang).toBeTypeOf('function'));
      // The marker was durable before the socket write.
      expect(markedAtSend).toEqual(new Date(T0 + MINUTE));

      // The process dies here. A restarted one shares the queue and receipts; the lease ends.
      const restarted = harness({ store });
      restarted.clock.now = T0 + MINUTE + DEFAULT_RETRY_LEASE_MS;
      await restarted.start().sweep();
      expect(restarted.sent).toEqual([]);
      expect(store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'uncertain' });
      expect(restarted.notices).toMatchObject([{ resolution: 'uncertain' }]);
      expect(formatRetryNotice(restarted.notices[0]!)).toContain('will not be resent');
      await restarted.stop();

      hang?.(new Error('connection lost'));
      await inFlight;
    },
  );
});

describe('the dispatch marker', () => {
  it('is cleared when an attempt provably sent nothing, so the next attempt still sends', async () => {
    const neverDispatched = ['eu2'];
    const h = harness({
      disconnected: ['eu2'],
      neverDispatched,
      reply: (serverId) =>
        serverId === 'eu2' && neverDispatched.length
          ? Promise.reject(new RconTimeoutError('queued too long'))
          : Promise.resolve(OK),
    });
    await h.service.apply({
      type: 'globalunban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      admin: ADMIN,
    });
    const worker = h.start();
    h.connect('eu2');
    await worker.sweep();
    expect(h.store.rows[0]).toMatchObject({ status: 'pending', attempts: 1 });
    expect(h.store.rows[0]!.dispatchingAt).toBeUndefined();

    neverDispatched.length = 0;
    h.clock.now += MINUTE;
    await worker.sweep();
    expect(h.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'applied' });
    await h.stop();
  });

  it('a deadline that passes while the marker write is acknowledged stops the send', async () => {
    const h = harness({ disconnected: ['eu2'] });
    await h.service.apply({
      type: 'globalunban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      admin: ADMIN,
    });
    // The marker write lands, but its acknowledgement arrives only after the per-server deadline.
    const mark = h.store.markDispatching.bind(h.store);
    let written!: () => void;
    const landed = new Promise<void>((resolve) => (written = resolve));
    let acknowledge!: () => void;
    const acknowledged = new Promise<void>((resolve) => (acknowledge = resolve));
    vi.spyOn(h.store, 'markDispatching').mockImplementation(async (claimed, at) => {
      const ok = await mark(claimed, at);
      written();
      await acknowledged;
      return ok;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const worker = h.start();
      h.connect('eu2');
      const sweeping = worker.sweep();
      await landed;
      expect(h.store.rows[0]!.dispatchingAt).toEqual(new Date(T0));
      await vi.advanceTimersByTimeAsync(h.config.globalPunishments!.perServerTimeoutMs!);
      await sweeping;
      // The worker treats the attempt as never sent and clears the marker.
      expect(h.store.rows[0]).toMatchObject({
        status: 'pending',
        attempts: 1,
        lastError: 'timed out after 50ms before sending',
      });
      expect(h.store.rows[0]!.dispatchingAt).toBeUndefined();

      // The late acknowledgement must not let the command out after that.
      acknowledge();
      await vi.runAllTimersAsync();
      expect(h.sent.filter((s) => s.serverId === 'eu2')).toEqual([]);
      expect(h.echoes.filter((e) => e.serverId === 'eu2')).toEqual([]);
      expect(receipts.filter((r) => r.serverId === 'eu2' && r.uncertain === false)).toEqual([]);
      expect(h.store.rows[0]).toMatchObject({ status: 'pending', attempts: 1 });
      expect(h.store.rows[0]!.dispatchingAt).toBeUndefined();
      expect(h.notices).toEqual([]);
    } finally {
      // Also on a failed assertion: release the held write and stop the worker on fake timers.
      acknowledge();
      await h.stop();
      vi.useRealTimers();
    }
  });
});

describe('an entry past its retry deadline is settled from durable evidence, never sent', () => {
  const actions = [
    { type: 'globalban', action: 'ban', durationMinutes: 60 },
    { type: 'globalunban', action: 'unban', durationMinutes: undefined },
  ] as const;
  const DEADLINE = T0 + 24 * 60 * MINUTE;

  /** Queues `eu2` (disconnected) for this action; it stays disconnected unless reconnected. */
  async function queuedFor(type: (typeof actions)[number]['type'], durationMinutes?: number) {
    const h = harness({ disconnected: ['eu2'] });
    await h.service.apply({
      type,
      idempotencyKey: KEY,
      playFabId: PLAYER,
      admin: ADMIN,
      ...(durationMinutes !== undefined ? { durationMinutes } : {}),
    });
    expect(h.store.rows).toMatchObject([{ serverId: 'eu2', status: 'pending' }]);
    return h;
  }

  it.each(actions)(
    '$type: confirmed by an attempt that never resolved, it expires as "applied"',
    async ({ type, durationMinutes }) => {
      const h = await queuedFor(type, durationMinutes);
      vi.spyOn(h.store, 'resolve').mockRejectedValueOnce(new Error('mongo hiccup'));
      const worker = h.start();
      h.connect('eu2');
      await worker.sweep();
      // Sent, confirmed and receipted, but the entry is still pending (and marked).
      expect(h.sent.filter((s) => s.serverId === 'eu2')).toHaveLength(1);
      expect(h.store.rows[0]).toMatchObject({ status: 'pending' });
      expect(h.store.rows[0]!.dispatchingAt).toBeDefined();

      h.clock.now = DEADLINE;
      await worker.sweep();
      expect(h.sent.filter((s) => s.serverId === 'eu2')).toHaveLength(1);
      expect(h.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'applied' });
      expect(h.notices).toMatchObject([{ resolution: 'applied', recorded: true }]);
      expect(globalRows.get(KEY)).toEqual(new Set(['eu1', 'eu2']));
      await h.stop();
    },
  );

  it.each(actions)(
    '$type: a dispatch marker with no confirmed receipt expires as "uncertain"',
    async ({ type, durationMinutes }) => {
      const h = await queuedFor(type, durationMinutes);
      // An attempt marked it, then the process died before any receipt was written.
      h.store.rows[0]!.dispatchingAt = new Date(T0 + MINUTE);
      h.clock.now = DEADLINE;
      await h.start().sweep();
      expect(h.sent.filter((s) => s.serverId === 'eu2')).toEqual([]);
      expect(h.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'uncertain' });
      expect(h.notices).toMatchObject([{ resolution: 'uncertain' }]);
      await h.stop();
    },
  );

  it.each(actions)(
    '$type: an uncertain receipt expires as "uncertain" even without a marker',
    async ({ type, action, durationMinutes }) => {
      const h = await queuedFor(type, durationMinutes);
      receipts.push({
        operationId: KEY,
        serverId: 'eu2',
        playFabId: ID,
        kind: 'ban',
        action,
        date: new Date(T0 + MINUTE),
        uncertain: true,
      });
      h.clock.now = DEADLINE;
      await h.start().sweep();
      expect(h.sent.filter((s) => s.serverId === 'eu2')).toEqual([]);
      expect(h.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'uncertain' });
      expect(h.notices).toMatchObject([{ resolution: 'uncertain' }]);
      await h.stop();
    },
  );

  it.each(actions)(
    '$type: with no delivery evidence at all it expires as "expired"',
    async ({ type, durationMinutes }) => {
      const h = await queuedFor(type, durationMinutes);
      h.clock.now = DEADLINE;
      await h.start().sweep();
      expect(h.sent.filter((s) => s.serverId === 'eu2')).toEqual([]);
      expect(h.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'expired' });
      expect(h.notices).toMatchObject([{ resolution: 'expired' }]);
      await h.stop();
    },
  );

  it('a worker that lost its lease while reconciling neither logs nor announces the outcome', async () => {
    const h = await queuedFor('globalban', 60);
    h.clock.now = DEADLINE;
    vi.spyOn(destinationState, 'deliveryEvidence').mockImplementationOnce(() => {
      // It ran past its lease, and another worker claimed the destination meanwhile.
      h.store.rows[0]!.leaseId = 'another-worker';
      return Promise.resolve('confirmed');
    });
    const logger = { warn: vi.fn(), error: vi.fn() };
    await h.start({ logger }).sweep();
    expect(h.notices).toEqual([]);
    expect(h.store.rows[0]).toMatchObject({ status: 'pending', leaseId: 'another-worker' });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'global_retry_lease_lost' }),
      expect.any(String),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'global_retry_resolved' }),
      expect.anything(),
    );
    await h.stop();
  });

  it('keeps the entry leased when the evidence cannot be read, and settles it on a later claim', async () => {
    const h = await queuedFor('globalban', 60);
    h.clock.now = DEADLINE;
    vi.spyOn(destinationState, 'deliveryEvidence').mockRejectedValueOnce(new Error('mongo down'));
    const worker = h.start();
    await worker.sweep();
    expect(h.store.rows[0]).toMatchObject({ status: 'pending' });
    expect(h.notices).toEqual([]);

    h.clock.now += DEFAULT_RETRY_LEASE_MS;
    await worker.sweep();
    expect(h.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'expired' });
    expect(h.notices).toMatchObject([{ resolution: 'expired' }]);
    await h.stop();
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
      h.store.lease(
        entry({
          durationMinutes: duration,
          ...(duration ? {} : { endsAt: undefined }),
          expiresAt: new Date(T0 + elapsed + MINUTE),
        }),
      ),
    );
    expect(outcome.status).toBe('applied');
    expect(h.sent).toEqual([{ serverId: 'eu1', command: sends }]);
  });

  it('drops a temporary ban that already ended instead of sending 0 (permanent)', async () => {
    const h = harness();
    h.clock.now = T0 + 60 * MINUTE;
    expect(await h.service.redeliver(h.store.lease(entry()))).toMatchObject({ status: 'expired' });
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
    const queued = h.store.lease(h.store.rows[0]!);
    h.clock.now += MINUTE;
    h.connect('eu2');
    await h.service.apply({
      type: 'globalunban',
      idempotencyKey: OTHER_KEY,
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
    expect(await h.service.redeliver(h.store.lease(entry()))).toMatchObject({
      status: 'superseded',
    });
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
    logger?: ModerationLogger,
  ) {
    const clock = { now: T0 };
    const store = new MemoryRetryStore();
    store.rows.push(entry(seed));
    const notices: RetryNotice[] = [];
    const redeliver = vi.fn<(claimed: ClaimedRetryEntry) => Promise<RedeliveryOutcome>>(() =>
      Promise.resolve(outcomes.shift() ?? { status: 'retry', detail: 'again' }),
    );
    const reconcileExpired = vi.fn(() =>
      Promise.resolve({ status: 'expired' as const, detail: 'the retry deadline passed' }),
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
      service: { redeliver, reconcileExpired },
      store,
      notify: notify ?? ((notice) => void notices.push(notice)),
      ...(logger ? { logger } : {}),
      now: () => clock.now,
      intervalMs: 0,
    });
    return { clock, store, notices, redeliver, reconcileExpired, worker, manager };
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
          release = () => resolve({ status: 'applied', recorded: true });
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
    expect(w.reconcileExpired).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ resolution: 'expired' }));
    expect(w.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'expired' });
    await w.worker.stop();
  });

  it('keeps a dispatch marker through an unexpected error; exhaustion then means "uncertain"', async () => {
    const marked = new Date(T0 - MINUTE);
    const w = workerHarness([], { attempts: 1, dispatchingAt: marked });
    w.redeliver.mockRejectedValue(new Error('evidence read failed'));
    await w.worker.sweep();
    expect(w.store.rows[0]).toMatchObject({
      status: 'pending',
      attempts: 2,
      dispatchingAt: marked,
    });

    w.clock.now += 2000;
    await w.worker.sweep();
    expect(w.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'uncertain' });
    expect(w.notices).toMatchObject([{ resolution: 'uncertain' }]);
  });

  it('exhaustion after an unexpected error that set the marker means "uncertain", not "exhausted"', async () => {
    // The claim-time snapshot has no marker; the failed attempt stored one before it threw.
    const w = workerHarness([], { attempts: 2 });
    w.redeliver.mockImplementationOnce(async (claimed) => {
      expect(await w.store.markDispatching(claimed, new Date(T0))).toBe(true);
      throw new Error('receipt write timed out');
    });
    await w.worker.sweep();
    expect(w.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'uncertain' });
    expect(w.notices).toMatchObject([{ resolution: 'uncertain', entry: { attempts: 3 } }]);
  });

  it('exhaustion after an unexpected error before any marker still means "exhausted"', async () => {
    const w = workerHarness([], { attempts: 2 });
    w.redeliver.mockRejectedValueOnce(new Error('evidence read failed'));
    await w.worker.sweep();
    expect(w.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'exhausted' });
  });

  it('exhaustion after an unexpected error means "uncertain" when the marker cannot be read', async () => {
    const w = workerHarness([], { attempts: 2 });
    w.redeliver.mockRejectedValueOnce(new Error('send path failed'));
    vi.spyOn(w.store, 'isDispatchMarked').mockRejectedValueOnce(new Error('mongo down'));
    await w.worker.sweep();
    expect(w.store.rows[0]).toMatchObject({ status: 'resolved', resolution: 'uncertain' });
  });

  it('a worker that lost its lease neither logs nor announces a resolution it did not persist', async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const w = workerHarness([], {}, undefined, logger);
    w.redeliver.mockImplementationOnce(() => {
      // It ran past its lease, and another worker claimed the destination meanwhile.
      w.store.rows[0]!.leaseId = 'another-worker';
      return Promise.resolve<RedeliveryOutcome>({ status: 'applied', recorded: true });
    });
    await w.worker.sweep();
    expect(w.notices).toEqual([]);
    expect(w.store.rows[0]).toMatchObject({ status: 'pending', leaseId: 'another-worker' });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'global_retry_lease_lost' }),
      expect.any(String),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'global_retry_resolved' }),
      expect.anything(),
    );
  });

  it('refuses to start an enabled worker without notify', () => {
    const manager = Object.assign(new EventEmitter(), {
      getServerState: () => ({ connected: true }),
    });
    const start = () =>
      // @ts-expect-error notify is required: dead letters must reach staff.
      startGlobalPunishmentRetry({
        config: { servers: SERVERS },
        manager,
        service: { redeliver: vi.fn(), reconcileExpired: vi.fn() },
        store: new MemoryRetryStore(),
        intervalMs: 0,
      });
    expect(start).toThrow(/notify/);
    expect(manager.listenerCount('stateChange')).toBe(0);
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
