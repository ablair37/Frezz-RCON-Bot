import {
  DEFAULT_RETRY_BACKOFF_MS,
  DEFAULT_RETRY_MAX_ATTEMPTS,
  DEFAULT_RETRY_TTL_HOURS,
  type ClaimedRetryEntry,
  type GlobalRetryEntry,
  type GlobalRetryStore,
  type RetryResolution,
} from './global-retry-store.js';
import type {
  ExpiryOutcome,
  GlobalPunishmentService,
  RedeliveryOutcome,
  RetryQueueSettings,
} from './global.js';
import { escapeDiscordText } from './report.js';
import type { ModerationLogger } from './types.js';

/** A resolution worth telling staff about (a superseded entry is only logged). */
export interface RetryNotice {
  resolution: Exclude<RetryResolution, 'superseded'>;
  entry: GlobalRetryEntry;
  serverName: string;
  /** Server reply or error text; untrusted. */
  detail?: string;
  /** `applied` global operations: whether the GLOBAL row is written. */
  recorded?: boolean;
}

/** The `ServerManager` surface the worker uses; `ServerManager` satisfies it. */
export interface GlobalRetryManagerLike {
  on(
    event: 'stateChange',
    listener: (payload: { serverId: string; connected: boolean }) => void,
  ): unknown;
  off(
    event: 'stateChange',
    listener: (payload: { serverId: string; connected: boolean }) => void,
  ): unknown;
  getServerState?(serverId: string): { connected: boolean } | undefined;
}

export interface GlobalRetryWorkerOptions {
  config: {
    servers: readonly { id: string; name: string }[];
    globalPunishments?: { retryQueue?: RetryQueueSettings };
  };
  manager: GlobalRetryManagerLike;
  /** The same service instance the commands and sync handler use (one per-player queue). */
  service: Pick<GlobalPunishmentService, 'redeliver' | 'reconcileExpired'>;
  store: GlobalRetryStore;
  /**
   * Required: dead-lettered destinations (`exhausted`, `refused`, `uncertain`, `expired`) must
   * reach staff, e.g. a punishments-channel post of `formatRetryNotice(notice)`. Bounded;
   * failures are logged.
   */
  notify: (notice: RetryNotice) => Promise<void> | void;
  logger?: ModerationLogger;
  now?: () => number;
  /** Entries handled per sweep before yielding to the next one. Default 25. */
  maxPerSweep?: number;
  /** Claim lease; a crashed claim is picked up again after it. Default 5 minutes. */
  leaseMs?: number;
  /** Periodic sweep interval. Defaults to `retryQueue.backoffMs`; 0 disables the timer. */
  intervalMs?: number;
  /** Bound for one `notify` call. Default 5 seconds. */
  notifyTimeoutMs?: number;
}

export interface GlobalRetryWorker {
  /** Runs one bounded sweep after any sweep already running (all servers, or one). */
  sweep(serverId?: string): Promise<void>;
  /** Stops the triggers and waits for the running sweep to finish. */
  stop(): Promise<void>;
}

export const DEFAULT_RETRY_SWEEP_LIMIT = 25;
export const DEFAULT_RETRY_LEASE_MS = 5 * 60_000;
const DEFAULT_NOTIFY_TIMEOUT_MS = 5000;
const MAX_ERROR_LENGTH = 300;

const noopLogger: ModerationLogger = { warn: () => undefined, error: () => undefined };

/**
 * Starts redelivering queued global/sync destinations (see `GlobalPunishmentService.redeliver`).
 *
 * Triggers: a server's `stateChange` to connected (reconnect or re-auth) makes its entries due
 * at once; a periodic sweep (every `backoffMs`) retries due entries for connected servers and
 * resolves entries past their `ttlHours` deadline from their durable delivery evidence
 * (`GlobalPunishmentService.reconcileExpired`, which never sends); one sweep runs at start.
 * Sweeps run one at a time and each entry is leased, so the same destination is never
 * redelivered twice at once.
 *
 * An attempt counts only when the server was connected. After `maxAttempts` the entry is
 * resolved `exhausted`; between attempts it waits `backoffMs · 2^(attempts − 1)`. Every
 * resolution is logged; all but `superseded` also go to `notify`.
 *
 * Store writes only land for the lease holder. A worker whose lease was lost (it ran past
 * `leaseMs` and another claim took over) logs that and neither records, logs nor announces a
 * resolution; the current holder reconciles the destination instead.
 *
 * Composition root: call `store.initialize()` first and `stop()` on shutdown, before the
 * manager stops. Returns an inert worker when `retryQueue.enabled` is false; an enabled worker
 * without `notify` throws.
 */
export function startGlobalPunishmentRetry(options: GlobalRetryWorkerOptions): GlobalRetryWorker {
  const settings = options.config.globalPunishments?.retryQueue;
  if (settings?.enabled === false) {
    return { sweep: () => Promise.resolve(), stop: () => Promise.resolve() };
  }
  const { manager, service, store, notify } = options;
  if (typeof notify !== 'function')
    throw new TypeError('startGlobalPunishmentRetry needs notify so dead letters reach staff');
  const logger = options.logger ?? noopLogger;
  const now = options.now ?? (() => Date.now());
  const maxAttempts = settings?.maxAttempts ?? DEFAULT_RETRY_MAX_ATTEMPTS;
  const backoffMs = settings?.backoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  const ttlMs = (settings?.ttlHours ?? DEFAULT_RETRY_TTL_HOURS) * 3_600_000;
  const limit = options.maxPerSweep ?? DEFAULT_RETRY_SWEEP_LIMIT;
  const leaseMs = options.leaseMs ?? DEFAULT_RETRY_LEASE_MS;
  const notifyTimeoutMs = options.notifyTimeoutMs ?? DEFAULT_NOTIFY_TIMEOUT_MS;
  const names = new Map(options.config.servers.map((server) => [server.id, server.name]));
  let stopped = false;
  let chain = Promise.resolve();

  const leaseLost = (entry: ClaimedRetryEntry, step: string): void => {
    logger.warn(
      {
        event: 'global_retry_lease_lost',
        step,
        operationId: entry.operationId,
        serverId: entry.serverId,
      },
      'Lost the retry lease; another claim owns this destination now',
    );
  };

  const defer = async (
    entry: ClaimedRetryEntry,
    update: Parameters<GlobalRetryStore['defer']>[1],
  ): Promise<void> => {
    if (!(await store.defer(entry, update))) leaseLost(entry, 'defer');
  };

  const finish = async (
    entry: ClaimedRetryEntry,
    resolution: RetryResolution,
    detail?: string,
    recorded?: boolean,
  ): Promise<void> => {
    const at = now();
    const lastError = detail ? detail.slice(0, MAX_ERROR_LENGTH) : undefined;
    const persisted = await store.resolve(entry, {
      resolution,
      resolvedAt: new Date(at),
      purgeAt: new Date(at + ttlMs),
      ...(lastError ? { lastError } : {}),
    });
    if (!persisted) {
      leaseLost(entry, resolution);
      return;
    }
    logger.warn(
      {
        event: 'global_retry_resolved',
        resolution,
        operationId: entry.operationId,
        serverId: entry.serverId,
        attempts: entry.attempts,
      },
      'Queued global punishment destination resolved',
    );
    if (resolution === 'superseded') return;
    const notice: RetryNotice = {
      resolution,
      entry,
      serverName: names.get(entry.serverId) ?? entry.serverId,
      ...(lastError ? { detail: lastError } : {}),
      ...(recorded !== undefined ? { recorded } : {}),
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => notify(notice)),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('notify timed out')), notifyTimeoutMs);
        }),
      ]);
    } catch (error) {
      logger.error(
        { event: 'global_retry_notify_failed', operationId: entry.operationId, err: error },
        'Could not send the retry notification',
      );
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * Whether an attempt that ended in an unexpected error left a dispatch marker. The claim-time
   * snapshot can't say (the attempt may have set one), so read it again; if that read fails
   * too, the attempt may have sent it.
   */
  const dispatchMarked = async (entry: ClaimedRetryEntry): Promise<boolean> => {
    try {
      return await store.isDispatchMarked(entry);
    } catch (error) {
      logger.error(
        {
          event: 'global_retry_marker_read_failed',
          operationId: entry.operationId,
          serverId: entry.serverId,
          err: error,
        },
        'Could not read the dispatch marker; treating the attempt as possibly sent',
      );
      return true;
    }
  };

  const expireEntry = async (entry: ClaimedRetryEntry): Promise<void> => {
    let outcome: ExpiryOutcome;
    try {
      outcome = await service.reconcileExpired(entry);
    } catch (error) {
      // Nothing can be said without the evidence: keep the lease, so a claim after it tries again.
      logger.error(
        {
          event: 'global_retry_expiry_reconcile_failed',
          operationId: entry.operationId,
          serverId: entry.serverId,
          err: error,
        },
        'Could not reconcile an expired retry entry; it is retried after its lease',
      );
      return;
    }
    if (outcome.status === 'applied') await finish(entry, 'applied', undefined, outcome.recorded);
    else await finish(entry, outcome.status, outcome.detail);
  };

  const redeliverEntry = async (entry: ClaimedRetryEntry): Promise<void> => {
    let outcome: RedeliveryOutcome;
    // `retry` and `waiting` outcomes mean this attempt sent nothing, so its dispatch marker may go.
    let clearDispatch = true;
    try {
      outcome = await service.redeliver(entry);
    } catch (error) {
      // Thrown before any dispatch (validation, a blocked player, a storage read). Keep any
      // marker anyway: an unexpected failure must never make a sent command look unsent.
      outcome = { status: 'retry', detail: error instanceof Error ? error.message : String(error) };
      clearDispatch = false;
    }
    switch (outcome.status) {
      case 'waiting':
        await defer(entry, {
          attempts: entry.attempts,
          nextAttemptAt: new Date(now() + backoffMs),
          lastError: outcome.detail,
          clearDispatch,
        });
        return;
      case 'retry': {
        const attempts = entry.attempts + 1;
        if (attempts >= maxAttempts) {
          // A marked dispatch may have applied: never tell staff to apply it again by hand.
          const marked = clearDispatch
            ? entry.dispatchingAt !== undefined
            : await dispatchMarked(entry);
          await finish({ ...entry, attempts }, marked ? 'uncertain' : 'exhausted', outcome.detail);
          return;
        }
        await defer(entry, {
          attempts,
          nextAttemptAt: new Date(now() + backoffMs * 2 ** (attempts - 1)),
          lastError: outcome.detail.slice(0, MAX_ERROR_LENGTH),
          clearDispatch,
        });
        return;
      }
      case 'applied':
        await finish(entry, 'applied', undefined, outcome.recorded);
        return;
      default:
        await finish(entry, outcome.status, outcome.detail);
    }
  };

  const run = async (serverId: string | undefined, reconnected: boolean): Promise<void> => {
    const at = new Date(now());
    if (reconnected && serverId) await store.makeDue(serverId, at);
    let budget = limit;
    while (budget > 0 && !stopped) {
      const entry = await store.claimExpired(at, leaseMs);
      if (!entry) break;
      budget--;
      await expireEntry(entry);
    }
    const connected = options.config.servers
      .filter((server) => !serverId || server.id === serverId)
      .filter((server) => manager.getServerState?.(server.id)?.connected !== false)
      .map((server) => server.id);
    while (connected.length && budget > 0 && !stopped) {
      const entry = await store.claimDue(connected, at, leaseMs);
      if (!entry) break;
      budget--;
      await redeliverEntry(entry);
    }
    // More work may be due: continue in another bounded sweep rather than holding the chain.
    if (budget === 0 && !stopped) void schedule(serverId, false);
  };

  const schedule = (serverId: string | undefined, reconnected: boolean): Promise<void> => {
    const next = chain.then(async () => {
      if (stopped) return;
      try {
        await run(serverId, reconnected);
      } catch (error) {
        // A claimed entry stays leased and is picked up again once the lease ends.
        logger.error(
          { event: 'global_retry_sweep_failed', serverId, err: error },
          'Global punishment retry sweep failed',
        );
      }
    });
    chain = next;
    return next;
  };

  const onStateChange = (payload: { serverId: string; connected: boolean }) => {
    if (payload.connected) void schedule(payload.serverId, true);
  };
  manager.on('stateChange', onStateChange);
  const intervalMs = options.intervalMs ?? backoffMs;
  const interval =
    intervalMs > 0 ? setInterval(() => void schedule(undefined, false), intervalMs) : undefined;
  interval?.unref();
  void schedule(undefined, false);

  return {
    sweep: (serverId) => schedule(serverId, false),
    stop: async () => {
      stopped = true;
      manager.off('stateChange', onStateChange);
      clearInterval(interval);
      await chain;
    },
  };
}

/** One-line staff notice for a retry resolution; player, server and detail text are escaped. */
export function formatRetryNotice(notice: RetryNotice): string {
  const { entry } = notice;
  const what = `${entry.origin === 'global' ? 'global' : 'synced'} ${entry.action} of ${escapeDiscordText(entry.playerName ? `${entry.playerName} (${entry.playFabId})` : entry.playFabId)}`;
  const server = escapeDiscordText(notice.serverName);
  const detail = notice.detail ? ` (${escapeDiscordText(notice.detail.slice(0, 150))})` : '';
  switch (notice.resolution) {
    case 'applied':
      return `Queued ${what} is now applied on ${server}.${notice.recorded === false ? ' Warning: the punishment log could not be written.' : ''}`;
    case 'exhausted':
      return `Gave up on the queued ${what} for ${server} after ${entry.attempts} attempts${detail}. Apply it there by hand.`;
    case 'refused':
      return `${server} rejected the queued ${what}${detail}. It will not be retried.`;
    case 'uncertain':
      return `The queued ${what} may have reached ${server} but was never confirmed${detail}. It will not be resent automatically; check that server.`;
    case 'expired':
      return `Dropped the queued ${what} for ${server}: ${notice.detail ? escapeDiscordText(notice.detail) : 'expired'}.`;
  }
}
