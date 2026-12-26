import { destinationState, type DestinationReceipt } from './destination-state.js';
import {
  DEFAULT_RETRY_BACKOFF_MS,
  DEFAULT_RETRY_TTL_HOURS,
  type ClaimedRetryEntry,
  type GlobalRetryEntry,
  type GlobalRetryStore,
  type NewRetryEntry,
} from './global-retry-store.js';
import type { PunishmentType } from '../../db/models/index.js';
import { PunishmentModel } from '../../db/models/index.js';
import { RconTimeoutError, type SendOptions } from '../../rcon/index.js';
import type {
  AdminInput,
  ExpectedEchoInput,
  ModerationLogger,
  RecordPunishmentInput,
  RecordPunishmentResult,
} from './types.js';
import { isPunishmentFailureResponse } from './rcon-response.js';
import { escapeDiscordText } from './report.js';
import {
  PunishmentValidationError,
  normalizePlayFabId,
  parseAdminIdentifiers,
} from './validation.js';

export { isPunishmentFailureResponse, isPunishmentSuccessResponse } from './rcon-response.js';

/** Server id used for punishment rows that apply to every server. */
export const GLOBAL_SERVER_ID = 'GLOBAL';

export type GlobalPunishmentType = 'globalban' | 'globalmute' | 'globalunban' | 'globalunmute';
export type ServerAction = 'ban' | 'mute' | 'unban' | 'unmute';

const SERVER_ACTION: Record<GlobalPunishmentType, ServerAction> = {
  globalban: 'ban',
  globalmute: 'mute',
  globalunban: 'unban',
  globalunmute: 'unmute',
};

const GLOBAL_TYPE: Record<ServerAction, GlobalPunishmentType> = {
  ban: 'globalban',
  mute: 'globalmute',
  unban: 'globalunban',
  unmute: 'globalunmute',
};

/** The per-server config this feature reads (a `ServerConfig` satisfies it). */
export interface GlobalServerConfig {
  id: string;
  name: string;
  ignoreGlobalPunishments?: boolean;
}

/** `globalPunishments.retryQueue` (see the config schema for defaults). */
export interface RetryQueueSettings {
  enabled?: boolean;
  maxAttempts?: number;
  backoffMs?: number;
  ttlHours?: number;
}

export interface GlobalPunishmentConfig {
  servers: readonly GlobalServerConfig[];
  syncServerPunishments?: boolean;
  globalPunishments?: {
    perServerTimeoutMs?: number;
    maxConcurrency?: number;
    retryQueue?: RetryQueueSettings;
  };
}

/** The `ServerManager` surface used here; `ServerManager` satisfies it. */
export interface GlobalServerManagerLike {
  send(serverId: string, command: string, options?: SendOptions): Promise<string>;
  getServerState?(serverId: string): { connected: boolean } | undefined;
}

/** The `PunishmentService` surface used here; `PunishmentService` satisfies it. */
export interface GlobalPunishmentRecorder {
  recordPunishment(input: RecordPunishmentInput): Promise<RecordPunishmentResult>;
  /** Returns an idempotent cancel function (as `PunishmentService` does). */
  registerExpectedEcho(input: ExpectedEchoInput): (() => void) | void;
}

/**
 * When the player's current ban/mute on a server ends: a date, `'permanent'` (an explicit 0
 * duration), `'unknown'` (active row with no recorded duration; never treated as permanent,
 * see #78), or null (none).
 */
export type ActiveUntil = Date | 'permanent' | 'unknown' | null;

/** Finds the player's current ban or mute on a server (counting GLOBAL rows). */
export interface ActivePunishmentLookup {
  activeUntil(playFabId: string, serverId: string, kind: 'ban' | 'mute'): Promise<ActiveUntil>;
}

export type ServerOutcome = 'ok' | 'failed' | 'timeout' | 'skipped';
export type SkipReason =
  | 'ignores_global'
  | 'disconnected'
  | 'longer_existing'
  | 'unknown_existing'
  | 'source_server'
  | 'stale_event';

export interface ServerResult {
  serverId: string;
  serverName: string;
  outcome: ServerOutcome;
  skipReason?: SkipReason;
  /** Server reply or error text (trimmed, at most 300 characters). */
  detail?: string;
  /**
   * Set on a `timeout` when the command was already sent but no reply arrived in time: the
   * punishment may have applied. Absent when the deadline passed before anything was sent.
   */
  uncertain?: true;
  /** Local socket write time; absent if the command never left the queue. */
  dispatchedAt?: Date;
  /** The command never reached this server and it was queued for redelivery. */
  queued?: true;
}

export interface GlobalResult {
  /** `global` from `apply` (writes the GLOBAL row); `sync` from `syncFromServer` (records nothing). */
  kind: 'global' | 'sync';
  type: GlobalPunishmentType;
  playFabId: string;
  results: ServerResult[];
  succeeded: number;
  /** Failures and timeouts (including uncertain ones). */
  failed: number;
  /** Timeouts after the command was sent (may have applied); a subset of `failed`. */
  uncertain: number;
  skipped: number;
  /**
   * Whether the single GLOBAL punishment row was written. It is written when at least one
   * server confirmed, or when a command was sent with an uncertain outcome (its echo was
   * already registered, so the server broadcast would otherwise go unlogged).
   */
  recorded: boolean;
  /** False if destination evidence could not be saved; never blindly replay this operation. */
  statePersisted?: false;
  /** Servers queued for redelivery (the command provably never reached them). */
  queued?: number;
}

/**
 * What one redelivery of a queued destination did. Only `retry` and `waiting` keep the entry
 * pending, and both mean this attempt sent nothing; `waiting` (server not connected) is not
 * counted as an attempt.
 */
export type RedeliveryOutcome =
  | { status: 'applied'; recorded: boolean }
  | {
      status: 'refused' | 'uncertain' | 'superseded' | 'expired' | 'waiting' | 'retry';
      detail: string;
    };

/**
 * How `reconcileExpired` settles a destination past its retry deadline. Nothing is sent: it is
 * decided by the durable delivery evidence alone.
 */
export type ExpiryOutcome =
  { status: 'applied'; recorded: boolean } | { status: 'uncertain' | 'expired'; detail: string };

export interface GlobalPunishmentInput {
  type: GlobalPunishmentType;
  playFabId: string;
  playerName?: string | null;
  /** Minutes; 0 = permanent. Required for bans and mutes (a missing value is rejected). */
  durationMinutes?: number;
  reason?: string | null;
  admin: AdminInput;
  /**
   * Stable key for this one logical global operation; it becomes the GLOBAL row's
   * `idempotencyKey`, so a retry never writes a second row. For globalban/globalmute pass the
   * `admission.id` from the single `ModerationPolicy.execute` that wraps this call (POLICY.md);
   * for globalunban/globalunmute pass a command-generated UUID. Never take it from user text.
   */
  idempotencyKey: string;
  /**
   * Runs first inside this player's serialized operation: after every earlier operation on the
   * player has finished and before anything is sent or saved. Throw to refuse; the error
   * propagates from `apply` and no server state changes. A refused operation also leaves no
   * ordering trace: its event time is recorded only after the check passes, so it never makes
   * an older sync or a queued redelivery look stale. Use it for a check that must not go
   * stale before dispatch, such as an appeal confirming the ban it lifts is still the current
   * one. It holds the player's queue while it runs, so it must be bounded.
   */
  precondition?: () => Promise<void>;
}

export interface SyncInput {
  /** Timestamp of the source event, retained across delayed delivery/retries. */
  occurredAt: Date;
  /** The server where the punishment already happened (and was already recorded). */
  sourceServerId: string;
  action: ServerAction;
  playFabId: string;
  durationMinutes?: number;
  reason?: string | null;
  admin: AdminInput;
  /**
   * The key of the one policy admission (or command-generated UUID for unban/unmute) covering
   * the whole replication. Nothing new is recorded by a sync; the key ties the fan-out to its
   * admission in logs and is required so no caller can skip the policy boundary by accident.
   */
  idempotencyKey: string;
}

export interface GlobalPunishmentServiceOptions {
  config: GlobalPunishmentConfig;
  manager: GlobalServerManagerLike;
  recorder: GlobalPunishmentRecorder;
  /**
   * Bans and mutes never replace a longer one already active on a server. Defaults to
   * MongoActivePunishmentLookup; there is no way to turn the safeguard off. A lookup that
   * throws fails closed for that server (nothing is sent there).
   */
  activeLookup?: ActivePunishmentLookup;
  logger?: ModerationLogger;
  now?: () => number;
  /** Bound for each receipt/audit write. Defaults to DEFAULT_PERSISTENCE_TIMEOUT_MS. */
  persistenceTimeoutMs?: number;
  /**
   * Durable redelivery queue (`MongoGlobalRetryStore`). Destinations the command provably never
   * reached are queued here (unless `globalPunishments.retryQueue.enabled` is false), and
   * `redeliver` needs it. Without it nothing is queued.
   */
  retryQueue?: Pick<GlobalRetryStore, 'enqueue' | 'isSuperseded' | 'markDispatching'>;
}

export const DEFAULT_PER_SERVER_TIMEOUT_MS = 5000;
export const DEFAULT_MAX_CONCURRENCY = 5;
/** Upper bound for one receipt/audit write, so a hung database call cannot stall a player's queue. */
export const DEFAULT_PERSISTENCE_TIMEOUT_MS = 10_000;
/** In-memory ordering is kept this long after a player's queue drains; persisted receipts cover the rest. */
export const ORDER_RETENTION_MS = 10 * 60_000;
const MAX_REASON_LENGTH = 200;
const MAX_DETAIL_LENGTH = 300;

/** One-line RCON-safe text. */
export function sanitizeRconText(value: string | null | undefined, maxLength: number): string {
  let cleaned = '';
  for (const char of value ?? '') {
    const code = char.codePointAt(0) ?? 0;
    cleaned += code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f) ? ' ' : char;
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, maxLength).trim();
}

/** Builds the per-server RCON command. Duration must already be validated. */
export function buildServerCommand(
  action: ServerAction,
  playFabId: string,
  durationMinutes: number | undefined,
  reason: string,
): string {
  switch (action) {
    case 'ban': {
      const base = `ban ${playFabId} ${durationMinutes ?? 0}`;
      return reason ? `${base} ${reason}` : base;
    }
    case 'mute':
      return `mute ${playFabId} ${durationMinutes ?? 0}`;
    case 'unban':
      return `unban ${playFabId}`;
    case 'unmute':
      return `unmute ${playFabId}`;
  }
}

/**
 * True when `existing` lasts (or may last) longer than a new punishment ending at `newEnd`. An
 * active punishment of unknown length is kept unless the new one is permanent.
 */
export function outlasts(existing: ActiveUntil, newEnd: ActiveUntil): boolean {
  if (existing === null) return false;
  if (existing === 'permanent' || existing === 'unknown') return newEnd !== 'permanent';
  if (newEnd === 'permanent' || newEnd === 'unknown' || newEnd === null) return false;
  return existing.getTime() > newEnd.getTime();
}

class TimeoutError extends Error {
  constructor(
    ms: number,
    readonly dispatchedAt?: Date,
  ) {
    super(
      dispatchedAt
        ? `no reply within ${ms}ms (sent; it may have applied)`
        : `timed out after ${ms}ms before sending`,
    );
    this.name = 'TimeoutError';
  }
}

/**
 * Per-server attempt state shared between the outer deadline and the work. Once `expired` is
 * set the work must not dispatch; `dispatched` tells a timeout whether the command already left.
 */
interface Attempt {
  expired: boolean;
  controller: AbortController;
  dispatchedAt?: Date;
  broadcastConfirmed?: boolean;
}

/**
 * Stops waiting after `ms` and marks the attempt expired. It never cancels an RCON command that
 * is already in flight (that is the RCON client's own `commandTimeoutMs`, and an in-flight
 * timeout there drops the connection), it only stops waiting for it.
 */
function withDeadline<T>(
  work: (attempt: Attempt) => Promise<T>,
  ms: number,
  onLate: (result: T) => void,
): Promise<T> {
  const attempt: Attempt = { expired: false, controller: new AbortController() };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      attempt.expired = true;
      attempt.controller.abort();
      reject(new TimeoutError(ms, attempt.dispatchedAt));
    }, ms);
  });
  const running = work(attempt);
  void running.then(
    (result) => {
      if (attempt.expired) onLate(result);
    },
    () => undefined,
  );
  return Promise.race([running, timeout]).finally(() => clearTimeout(timer));
}

/** Rejects when `work` has not settled after `ms`. The write itself may still land later. */
function boundedWrite<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${what} did not finish within ${ms}ms`);
      error.name = 'PersistenceTimeoutError';
      reject(error);
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function detailOf(text: string): string {
  return text.replace(/\0+$/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_DETAIL_LENGTH);
}

/** How the game server attributes a punishment issued over RCON in its `Punishment:` broadcast. */
const RCON_ECHO_ADMIN: AdminInput = { source: 'system', name: 'RCON' };

const noopLogger: ModerationLogger = { warn: () => undefined, error: () => undefined };

/**
 * Global bans/mutes/unbans/unmutes and `syncServerPunishments` propagation.
 *
 * - Fans out to every server in parallel (at most `maxConcurrency` at once), each bounded by
 *   `perServerTimeoutMs`, so one hung server never stalls the rest.
 * - Skips servers with `ignoreGlobalPunishments` and servers that are not connected. With a
 *   `retryQueue`, every destination the command provably never reached (not connected, deadline
 *   or queue timeout before sending, send/lookup error before dispatch) is queued for
 *   `redeliver`; uncertain sends and definitive refusals are never queued.
 * - Never lifts an existing punishment first, so a failed apply can't lose a temporary ban; with
 *   the active-punishment lookup, a ban or mute is not sent where a longer one is already active.
 * - Checks every RCON reply (explicit success only) and reports a result per server. One GLOBAL
 *   row is recorded when at least one server confirmed it or a sent command timed out.
 * - The per-server deadline stops waiting but never shortens the RCON client's own command
 *   timeout; work that misses the deadline before sending never sends afterwards.
 */
export class GlobalPunishmentService {
  private readonly config: GlobalPunishmentConfig;
  private readonly manager: GlobalServerManagerLike;
  private readonly recorder: GlobalPunishmentRecorder;
  private readonly activeLookup: ActivePunishmentLookup;
  private readonly logger: ModerationLogger;
  private readonly now: () => number;
  private readonly perServerTimeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly persistenceTimeoutMs: number;
  private readonly blockedPlayers = new Set<string>();
  private readonly playerQueues = new Map<string, Promise<unknown>>();
  private readonly latestEvents = new Map<string, { time: number; sequence: number }>();
  private sequence = 0;
  private readonly dispatchTimes = new Map<string, number>();
  private readonly settlements = new Set<Promise<void>>();
  private readonly retryQueue: GlobalPunishmentServiceOptions['retryQueue'];
  /** Results whose command provably never left this process: safe to deliver later. */
  private readonly neverSent = new WeakSet<ServerResult>();

  /** Drain reconciliation work already observed; does not wait forever for silent servers. */
  async flush(): Promise<void> {
    while (this.settlements.size) await Promise.all([...this.settlements]);
  }

  private serialize<T>(id: string, run: () => Promise<T>): Promise<T> {
    const previous = this.playerQueues.get(id) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => {
        if (this.blockedPlayers.has(id))
          throw new PunishmentValidationError(
            'Destination evidence could not be saved. Reconcile this player before restarting the service or issuing another operation.',
          );
        return run();
      });
    this.playerQueues.set(id, next);
    void next
      .finally(() => {
        if (this.playerQueues.get(id) === next) {
          this.playerQueues.delete(id);
          this.pruneOrdering();
        }
      })
      .catch(() => undefined);
    return next;
  }

  /** Drop ordering state for idle players once it is older than ORDER_RETENTION_MS. */
  private pruneOrdering(): void {
    const cutoff = this.now() - ORDER_RETENTION_MS;
    const idle = (key: string) => !this.playerQueues.has(key.slice(0, key.indexOf(':')));
    for (const [key, order] of this.latestEvents)
      if (order.time < cutoff && idle(key)) this.latestEvents.delete(key);
    for (const [key, time] of this.dispatchTimes)
      if (time < cutoff && idle(key)) this.dispatchTimes.delete(key);
  }

  /**
   * Records an event as the player's latest of its kind if it is newer by (time, sequence).
   * `sequence` defaults to the next one; pass one reserved earlier to observe late in call order.
   */
  private observe(id: string, action: ServerAction, date: Date, sequence = ++this.sequence) {
    const key = `${id}:${action === 'ban' || action === 'unban' ? 'ban' : 'mute'}`;
    const order = { time: date.getTime(), sequence };
    const latest = this.latestEvents.get(key);
    if (
      !latest ||
      order.time > latest.time ||
      (order.time === latest.time && order.sequence > latest.sequence)
    )
      this.latestEvents.set(key, order);
    return { key, ...order };
  }

  private settlement(
    operationId: string,
    playFabId: string,
    action: ServerAction,
    duration: number | undefined,
    eventAt: Date,
    global: boolean,
  ) {
    let complete!: () => void;
    let tail = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const onResult = (result: ServerResult) => {
      if (
        !result.dispatchedAt ||
        (result.outcome !== 'ok' && (result.uncertain || result.outcome !== 'failed'))
      )
        return;
      const receipt: DestinationReceipt = {
        operationId,
        playFabId,
        serverId: result.serverId,
        kind: action === 'ban' || action === 'unban' ? 'ban' : 'mute',
        action,
        date: result.dispatchedAt,
        eventAt,
        uncertain: false,
        ...(duration
          ? { endsAt: new Date(result.dispatchedAt.getTime() + duration * 60_000) }
          : {}),
      };
      const task = tail
        .then(() =>
          boundedWrite(
            (async () => {
              await destinationState.settle(receipt, result.outcome === 'ok');
              if (global && result.outcome === 'ok')
                await PunishmentModel.updateOne(
                  { idempotencyKey: operationId, serverId: GLOBAL_SERVER_ID },
                  { $addToSet: { appliedServerIds: result.serverId } },
                ).exec();
            })(),
            this.persistenceTimeoutMs,
            'Late outcome reconciliation',
          ),
        )
        .catch((error: unknown) => {
          this.logger.error(
            { operationId, serverId: result.serverId, errorName: nameOf(error) },
            'Late punishment outcome could not be reconciled',
          );
        });
      if (global && result.outcome === 'ok') lateConfirmed.add(result.serverId);
      tail = task;
      this.track(task);
    };
    const lateConfirmed = new Set<string>();
    /**
     * The GLOBAL insert timed out but may still land. When it does, re-apply every destination
     * confirmed meanwhile: an earlier `$addToSet` may have matched no row. Never records again.
     */
    const afterLateRecord = (write: Promise<unknown>) => {
      void write.then(
        () => {
          this.logger.warn(
            { event: 'global_punishment_recorded_late', operationId },
            'Global punishment record landed after its timeout',
          );
          // Wait for reconciliation already queued so its servers are included.
          const task = tail.then(async () => {
            if (!lateConfirmed.size) return;
            await boundedWrite(
              PunishmentModel.updateOne(
                { idempotencyKey: operationId, serverId: GLOBAL_SERVER_ID },
                { $addToSet: { appliedServerIds: { $each: [...lateConfirmed] } } },
              ).exec(),
              this.persistenceTimeoutMs,
              'Late GLOBAL row reconciliation',
            ).catch((error: unknown) => {
              this.logger.error(
                { operationId, errorName: nameOf(error) },
                'Late punishment outcome could not be reconciled',
              );
            });
          });
          tail = task;
          this.track(task);
        },
        () => undefined,
      );
    };
    return { complete, onResult, afterLateRecord };
  }

  private track(task: Promise<void>): void {
    this.settlements.add(task);
    void task.finally(() => this.settlements.delete(task));
  }

  constructor(options: GlobalPunishmentServiceOptions) {
    this.config = options.config;
    this.manager = options.manager;
    this.recorder = options.recorder;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? (() => Date.now());
    this.activeLookup = options.activeLookup ?? new MongoActivePunishmentLookup(this.now);
    this.perServerTimeoutMs =
      options.config.globalPunishments?.perServerTimeoutMs ?? DEFAULT_PER_SERVER_TIMEOUT_MS;
    this.maxConcurrency =
      options.config.globalPunishments?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    this.persistenceTimeoutMs = options.persistenceTimeoutMs ?? DEFAULT_PERSISTENCE_TIMEOUT_MS;
    this.retryQueue = options.retryQueue;
  }

  /**
   * Every destination of a global (or, with `sourceServerId`, synchronized) operation, for the
   * single `ModerationPolicy` admission that must wrap the whole fan-out (`serverIds`). Includes
   * the source server for a sync, as POLICY.md requires; excludes servers that ignore global
   * punishments. Connection state is not considered: a disconnected server is still a target.
   */
  policyServerIds(sourceServerId?: string): string[] {
    const ids = this.config.servers
      .filter((server) => !server.ignoreGlobalPunishments || server.id === sourceServerId)
      .map((server) => server.id);
    if (sourceServerId && !ids.includes(sourceServerId)) ids.unshift(sourceServerId);
    return ids;
  }

  /**
   * Applies a global punishment on every eligible server and records it once as GLOBAL.
   *
   * Policy boundary: for globalban/globalmute, call this inside ONE
   * `policy.execute({ serverIds: service.policyServerIds(), type, ... }, (admission) =>
   * service.apply({ ..., idempotencyKey: admission.id }))`. One admission covers the whole
   * logical operation; never admit each destination separately.
   */
  async apply(input: GlobalPunishmentInput): Promise<GlobalResult> {
    const id = normalizePlayFabId(input.playFabId, 'playFabId');
    this.validateDuration(SERVER_ACTION[input.type], input.durationMinutes);
    validateAdmin(input.admin);
    requireIdempotencyKey(input.idempotencyKey);
    const eventAt = new Date(this.now());
    // Call-time order. With a precondition it is observed only once the check passes.
    const sequence = ++this.sequence;
    if (!input.precondition) this.observe(id, SERVER_ACTION[input.type], eventAt, sequence);
    return await this.serialize(id, () => this.applyOperation(input, eventAt, sequence));
  }

  private async applyOperation(
    input: GlobalPunishmentInput,
    eventAt: Date,
    sequence: number,
  ): Promise<GlobalResult> {
    const action = SERVER_ACTION[input.type];
    const playFabId = normalizePlayFabId(input.playFabId, 'playFabId');
    const duration = this.validateDuration(action, input.durationMinutes);
    validateAdmin(input.admin);
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const reason = sanitizeRconText(input.reason, MAX_REASON_LENGTH);
    if (input.precondition) {
      await input.precondition();
      this.observe(playFabId, action, eventAt, sequence);
    }

    const startedAt = new Date(this.now());
    const settlement = this.settlement(idempotencyKey, playFabId, action, duration, eventAt, true);
    try {
      const results = await this.fanOut({
        action,
        echoType: input.type,
        playFabId,
        durationMinutes: duration,
        reason,
        exclude: null,
        eventAt,
        onResult: settlement.onResult,
      });
      const summary = summarize('global', input.type, playFabId, results);

      await this.saveDestinations(summary, idempotencyKey, action, duration, eventAt);
      await this.queueRetries(summary, {
        operationId: idempotencyKey,
        origin: 'global',
        type: input.type,
        action,
        playFabId,
        ...(input.playerName ? { playerName: input.playerName } : {}),
        ...(duration !== undefined ? { durationMinutes: duration } : {}),
        reason,
        admin: input.admin,
        eventAt,
        recordDate: startedAt,
      });

      // An uncertain send counts: its echo is registered, so its broadcast would not be logged.
      if (summary.succeeded > 0 || summary.uncertain > 0) {
        let recording: Promise<unknown> | undefined;
        try {
          await boundedWrite(
            (recording = this.recorder.recordPunishment({
              playerId: playFabId,
              playerName: input.playerName ?? null,
              serverId: GLOBAL_SERVER_ID,
              serverName: 'All servers',
              type: input.type,
              ...(duration !== undefined ? { durationMinutes: duration } : {}),
              ...(reason ? { reason } : {}),
              admin: input.admin,
              date: startedAt,
              idempotencyKey,
              // Only confirmed servers: the lookup must not treat this row as active elsewhere.
              appliedServerIds: results.filter((r) => r.outcome === 'ok').map((r) => r.serverId),
            })),
            this.persistenceTimeoutMs,
            'Global punishment record',
          );
          summary.recorded = true;
        } catch (error) {
          if (recording && nameOf(error) === 'PersistenceTimeoutError')
            settlement.afterLateRecord(recording);
          this.logger.error(
            {
              event: 'global_punishment_record_failed',
              type: input.type,
              errorName: nameOf(error),
            },
            'Global punishment applied but could not be recorded',
          );
        }
      }
      return summary;
    } finally {
      settlement.complete();
    }
  }

  /**
   * `syncServerPunishments`: copies a punishment made on one server to the others. The source
   * punishment is already recorded, so nothing new is recorded here. Does nothing (returns null)
   * when sync is off.
   *
   * Policy boundary: one admission for the whole replication, using the originating human
   * identity and `serverIds: service.policyServerIds(sourceServerId)`; pass its id as
   * `idempotencyKey`. Do not re-admit each destination.
   */
  async syncFromServer(input: SyncInput): Promise<GlobalResult | null> {
    if (!this.config.syncServerPunishments) return Promise.resolve(null);
    if (!(input.occurredAt instanceof Date) || !Number.isFinite(input.occurredAt.getTime()))
      return Promise.reject(
        new PunishmentValidationError('occurredAt must be the source event timestamp'),
      );
    const id = normalizePlayFabId(input.playFabId, 'playFabId');
    this.validateDuration(input.action, input.durationMinutes);
    validateAdmin(input.admin);
    requireIdempotencyKey(input.idempotencyKey);
    const order = this.observe(id, input.action, input.occurredAt);
    return await this.serialize(id, () => this.syncOperation(input, order));
  }

  private async syncOperation(
    input: SyncInput,
    order: { key: string; time: number; sequence: number },
  ): Promise<GlobalResult | null> {
    if (!this.config.syncServerPunishments) return null;
    const playFabId = normalizePlayFabId(input.playFabId, 'playFabId');
    const duration = this.validateDuration(input.action, input.durationMinutes);
    validateAdmin(input.admin);
    requireIdempotencyKey(input.idempotencyKey);
    const settlement = this.settlement(
      input.idempotencyKey.trim(),
      playFabId,
      input.action,
      duration,
      input.occurredAt,
      false,
    );
    try {
      const results = await this.fanOut({
        action: input.action,
        echoType: GLOBAL_TYPE[input.action],
        playFabId,
        durationMinutes: duration,
        reason: sanitizeRconText(input.reason, MAX_REASON_LENGTH),
        exclude: input.sourceServerId,
        eventAt: input.occurredAt,
        order,
        onResult: settlement.onResult,
      });
      const summary = summarize('sync', GLOBAL_TYPE[input.action], playFabId, results);
      await this.saveDestinations(
        summary,
        input.idempotencyKey.trim(),
        input.action,
        duration,
        input.occurredAt,
      );
      await this.queueRetries(summary, {
        operationId: input.idempotencyKey.trim(),
        origin: 'sync',
        type: GLOBAL_TYPE[input.action],
        action: input.action,
        playFabId,
        ...(duration !== undefined ? { durationMinutes: duration } : {}),
        reason: sanitizeRconText(input.reason, MAX_REASON_LENGTH),
        admin: input.admin,
        eventAt: input.occurredAt,
        recordDate: input.occurredAt,
      });
      return summary;
    } finally {
      settlement.complete();
    }
  }

  /**
   * Redelivers one claimed queued destination under its original operation key: no new policy
   * admission, admin slot or punishment row. It runs in the player's queue with the same checks
   * as a live operation, and is dropped when a newer decision exists for that player on that
   * server. A temporary ban/mute is sent with only the time left until its original end (never
   * `0`, which is permanent), so a resend can never extend it.
   *
   * Sent at most once per destination: delivery evidence for this operation and server is
   * reconciled first (see `reconcileDelivery`), and `dispatchingAt` is stored under the lease
   * before the socket write, so a crash or a failed resolve after sending never sends again.
   */
  async redeliver(entry: ClaimedRetryEntry): Promise<RedeliveryOutcome> {
    const queue = this.retryQueue;
    if (!queue) throw new Error('redeliver needs the retryQueue option');
    const playFabId = normalizePlayFabId(entry.playFabId, 'playFabId');
    return await this.serialize(playFabId, () => this.redeliverOperation(entry, playFabId, queue));
  }

  /**
   * Settles a claimed destination whose retry deadline passed, without entering the send path.
   * It reconciles the same delivery evidence `redeliver` checks before sending (see
   * `reconcileDelivery`): a confirmed receipt is `applied` (adding the server to the GLOBAL row),
   * an uncertain receipt or a dispatch marker is `uncertain`, and no evidence at all is
   * `expired`. Runs in the player's queue, after any attempt for that player still in flight.
   */
  async reconcileExpired(entry: ClaimedRetryEntry): Promise<ExpiryOutcome> {
    const playFabId = normalizePlayFabId(entry.playFabId, 'playFabId');
    return await this.serialize(
      playFabId,
      async () =>
        (await this.reconcileDelivery(entry, playFabId)) ?? {
          status: 'expired',
          detail: 'the retry deadline passed before the server took it',
        },
    );
  }

  /**
   * What is durably known about this operation on this server, before anything is sent again.
   * A confirmed receipt means it applied: resolve without sending. An uncertain receipt, or a
   * dispatch marker with no confirmed receipt, means it may have applied: never resend it
   * automatically. Applies to releases as much as to bans and mutes. Shared by `redeliver` and
   * `reconcileExpired`; undefined means nothing durable says it was ever dispatched.
   */
  private async reconcileDelivery(
    entry: ClaimedRetryEntry,
    playFabId: string,
  ): Promise<ExpiryOutcome | undefined> {
    const evidence = await boundedWrite(
      destinationState.deliveryEvidence(entry.operationId, entry.serverId),
      this.persistenceTimeoutMs,
      'Destination evidence read',
    );
    if (evidence !== 'confirmed' && evidence !== 'uncertain' && !entry.dispatchingAt) return;
    this.logger.warn(
      {
        event: 'global_redelivery_reconciled',
        operationId: entry.operationId,
        serverId: entry.serverId,
        evidence: evidence ?? 'dispatch_marker',
      },
      'Queued destination was already dispatched; not sending it again',
    );
    if (evidence === 'confirmed') {
      const recorded =
        entry.origin === 'global'
          ? await this.recordRedelivery(entry, playFabId, entry.serverId)
          : true;
      return { status: 'applied', recorded };
    }
    return { status: 'uncertain', detail: 'an earlier attempt may have sent it' };
  }

  private async redeliverOperation(
    entry: ClaimedRetryEntry,
    playFabId: string,
    queue: Pick<GlobalRetryStore, 'isSuperseded' | 'markDispatching'>,
  ): Promise<RedeliveryOutcome> {
    const reconciled = await this.reconcileDelivery(entry, playFabId);
    if (reconciled) return reconciled;
    const server = this.config.servers.find((candidate) => candidate.id === entry.serverId);
    if (!server || server.ignoreGlobalPunishments)
      return { status: 'superseded', detail: 'the server no longer takes global punishments' };
    if (this.manager.getServerState?.(server.id)?.connected === false)
      return { status: 'waiting', detail: 'not connected' };
    let duration = this.validateDuration(entry.action, entry.durationMinutes);
    if (duration) {
      const end = entry.endsAt?.getTime() ?? entry.eventAt.getTime() + duration * 60_000;
      const left = Math.ceil((end - this.now()) / 60_000);
      if (left <= 0) return { status: 'expired', detail: 'the temporary punishment already ended' };
      duration = left;
    }
    const superseded = await boundedWrite(
      queue.isSuperseded(entry),
      this.persistenceTimeoutMs,
      'Retry supersession check',
    );
    if (superseded)
      return { status: 'superseded', detail: 'a newer decision exists for this player there' };

    const global = entry.origin === 'global';
    const settlement = this.settlement(
      entry.operationId,
      playFabId,
      entry.action,
      duration,
      entry.eventAt,
      global,
    );
    try {
      const [delivered] = await this.fanOut({
        action: entry.action,
        echoType: entry.type,
        playFabId,
        durationMinutes: duration,
        reason: entry.reason,
        exclude: null,
        eventAt: entry.eventAt,
        // Strictly newer events only: the original operation observed this same time.
        order: {
          key: `${playFabId}:${entry.kind}`,
          time: entry.eventAt.getTime(),
          sequence: Number.POSITIVE_INFINITY,
        },
        onResult: settlement.onResult,
        targets: [server],
        beforeDispatch: async () => {
          if (!(await queue.markDispatching(entry, new Date(this.now()))))
            throw new Error('the retry lease was lost before sending');
        },
      });
      if (!delivered) throw new Error('redelivery produced no result');
      const summary = summarize(entry.origin, entry.type, playFabId, [delivered]);
      await this.saveDestinations(
        summary,
        entry.operationId,
        entry.action,
        duration,
        entry.eventAt,
      );
      if (delivered.outcome === 'ok') {
        const recorded = global ? await this.recordRedelivery(entry, playFabId, server.id) : true;
        return { status: 'applied', recorded };
      }
      if (delivered.outcome === 'skipped')
        return delivered.skipReason === 'disconnected'
          ? { status: 'waiting', detail: 'not connected' }
          : { status: 'superseded', detail: delivered.skipReason ?? 'skipped' };
      if (this.neverSent.has(delivered))
        return { status: 'retry', detail: delivered.detail ?? delivered.outcome };
      return {
        status: delivered.uncertain ? 'uncertain' : 'refused',
        detail: delivered.detail ?? delivered.outcome,
      };
    } finally {
      settlement.complete();
    }
  }

  /**
   * Adds a redelivered server to the GLOBAL row, or writes that row once if no server had
   * confirmed the operation before (same key, so never a second row or admin count).
   */
  private async recordRedelivery(
    entry: GlobalRetryEntry,
    playFabId: string,
    serverId: string,
  ): Promise<boolean> {
    const addApplied = (ids: string[]) =>
      boundedWrite(
        PunishmentModel.updateOne(
          { idempotencyKey: entry.operationId, serverId: GLOBAL_SERVER_ID },
          { $addToSet: { appliedServerIds: { $each: ids } } },
        ).exec(),
        this.persistenceTimeoutMs,
        'GLOBAL row redelivery update',
      );
    try {
      if ((await addApplied([serverId])).matchedCount > 0) return true;
      const confirmed = await boundedWrite(
        destinationState.confirmedServerIds(entry.operationId),
        this.persistenceTimeoutMs,
        'Confirmed destination read',
      );
      const applied = [...new Set([...confirmed, serverId])];
      await boundedWrite(
        this.recorder.recordPunishment({
          playerId: playFabId,
          playerName: entry.playerName ?? null,
          serverId: GLOBAL_SERVER_ID,
          serverName: 'All servers',
          type: entry.type,
          ...(entry.durationMinutes !== undefined
            ? { durationMinutes: entry.durationMinutes }
            : {}),
          ...(entry.reason ? { reason: entry.reason } : {}),
          admin: entry.admin,
          date: entry.recordDate,
          idempotencyKey: entry.operationId,
          appliedServerIds: applied,
        }),
        this.persistenceTimeoutMs,
        'Global punishment record',
      );
      // A late original insert may have won the key with its own server list.
      await addApplied(applied);
      return true;
    } catch (error) {
      this.logger.error(
        {
          event: 'global_redelivery_record_failed',
          operationId: entry.operationId,
          errorName: nameOf(error),
        },
        'Redelivered global punishment could not be recorded',
      );
      return false;
    }
  }

  /** Queues every destination the command provably never reached (see `neverSent`). */
  private async queueRetries(
    summary: GlobalResult,
    base: Omit<
      NewRetryEntry,
      'serverId' | 'kind' | 'endsAt' | 'nextAttemptAt' | 'expiresAt' | 'purgeAt'
    >,
  ): Promise<void> {
    const settings = this.config.globalPunishments?.retryQueue;
    if (!this.retryQueue || settings?.enabled === false) return;
    const targets = summary.results.filter((result) => this.neverSent.has(result));
    if (!targets.length) return;
    const now = this.now();
    const ttlMs = (settings?.ttlHours ?? DEFAULT_RETRY_TTL_HOURS) * 3_600_000;
    const duration = base.durationMinutes;
    const shared = {
      ...base,
      kind: base.action === 'ban' || base.action === 'unban' ? 'ban' : 'mute',
      ...(duration ? { endsAt: new Date(base.eventAt.getTime() + duration * 60_000) } : {}),
      nextAttemptAt: new Date(now + (settings?.backoffMs ?? DEFAULT_RETRY_BACKOFF_MS)),
      expiresAt: new Date(now + ttlMs),
      purgeAt: new Date(now + 2 * ttlMs),
    } as const;
    try {
      await boundedWrite(
        this.retryQueue.enqueue(
          targets.map((result) => ({ ...shared, serverId: result.serverId })),
        ),
        this.persistenceTimeoutMs,
        'Retry queue write',
      );
      for (const result of targets) result.queued = true;
      summary.queued = targets.length;
    } catch (error) {
      this.logger.error(
        {
          event: 'global_retry_enqueue_failed',
          operationId: base.operationId,
          servers: targets.map((result) => result.serverId),
          errorName: nameOf(error),
        },
        'Undelivered destinations could not be queued for retry',
      );
    }
  }

  private async saveDestinations(
    summary: GlobalResult,
    operationId: string,
    action: ServerAction,
    duration: number | undefined,
    eventAt: Date,
  ): Promise<void> {
    const receipts: DestinationReceipt[] = [];
    for (const result of summary.results) {
      if (!result.dispatchedAt || (result.outcome !== 'ok' && !result.uncertain)) continue;
      receipts.push({
        operationId,
        serverId: result.serverId,
        playFabId: summary.playFabId,
        kind: action === 'ban' || action === 'unban' ? 'ban' : 'mute',
        action,
        date: result.dispatchedAt,
        eventAt,
        ...(duration
          ? { endsAt: new Date(result.dispatchedAt.getTime() + duration * 60_000) }
          : {}),
        uncertain: result.uncertain === true,
      });
    }
    try {
      // A timed-out write may still land, so it blocks the player just like a failed one.
      await boundedWrite(
        destinationState.save(receipts),
        this.persistenceTimeoutMs,
        'Destination evidence write',
      );
    } catch (error) {
      this.blockedPlayers.add(summary.playFabId);
      summary.statePersisted = false;
      this.logger.error(
        { operationId, errorName: nameOf(error) },
        'Could not persist punishment destination state',
      );
    }
  }

  private validateDuration(action: ServerAction, value: number | undefined): number | undefined {
    if (action === 'unban' || action === 'unmute') return undefined;
    // A missing duration must never silently become a permanent global punishment.
    if (value === undefined || !Number.isInteger(value) || value < 0) {
      throw new RangeError(
        'durationMinutes is required: a whole number of minutes, 0 (permanent) or more',
      );
    }
    return value;
  }

  private async fanOut(job: {
    action: ServerAction;
    echoType: GlobalPunishmentType;
    playFabId: string;
    durationMinutes: number | undefined;
    reason: string;
    exclude: string | null;
    eventAt: Date;
    order?: { key: string; time: number; sequence: number };
    onResult: (result: ServerResult) => void;
    /** Defaults to every configured server. */
    targets?: readonly GlobalServerConfig[];
    /** Durable step right before the socket write; a throw means nothing is sent. */
    beforeDispatch?: () => Promise<void>;
  }): Promise<ServerResult[]> {
    const command = buildServerCommand(job.action, job.playFabId, job.durationMinutes, job.reason);
    const newEnd: ActiveUntil =
      job.durationMinutes === undefined
        ? null
        : job.durationMinutes === 0
          ? 'permanent'
          : new Date(this.now() + job.durationMinutes * 60_000);

    const neverSent = (result: ServerResult): ServerResult => {
      this.neverSent.add(result);
      return result;
    };
    return mapLimited(job.targets ?? this.config.servers, this.maxConcurrency, async (server) => {
      const base = { serverId: server.id, serverName: server.name };
      if (server.id === job.exclude) {
        return { ...base, outcome: 'skipped', skipReason: 'source_server' } as const;
      }
      if (server.ignoreGlobalPunishments) {
        return { ...base, outcome: 'skipped', skipReason: 'ignores_global' } as const;
      }
      if (this.manager.getServerState?.(server.id)?.connected === false) {
        return neverSent({ ...base, outcome: 'skipped', skipReason: 'disconnected' });
      }
      try {
        return await withDeadline(
          (attempt) => this.applyOnServer(server, job, command, newEnd, attempt),
          this.perServerTimeoutMs,
          job.onResult,
        );
      } catch (error) {
        // Errors here never follow a socket write (applyOnServer reports those itself), and
        // work that missed the deadline before sending never sends afterwards.
        if (error instanceof TimeoutError) {
          if (error.dispatchedAt)
            return {
              ...base,
              outcome: 'timeout',
              detail: error.message,
              uncertain: true,
              dispatchedAt: error.dispatchedAt,
            } as const;
          return neverSent({ ...base, outcome: 'timeout', detail: error.message });
        }
        if (error instanceof RconTimeoutError) {
          // The client can expire a command while queued, before any socket write.
          return neverSent({ ...base, outcome: 'timeout', detail: detailOf(messageOf(error)) });
        }
        return neverSent({ ...base, outcome: 'failed', detail: detailOf(messageOf(error)) });
      }
    });
  }

  private async applyOnServer(
    server: GlobalServerConfig,
    job: {
      action: ServerAction;
      echoType: GlobalPunishmentType;
      playFabId: string;
      eventAt: Date;
      order?: { key: string; time: number; sequence: number };
      onResult: (result: ServerResult) => void;
      beforeDispatch?: () => Promise<void>;
    },
    command: string,
    newEnd: ActiveUntil,
    attempt: Attempt,
  ): Promise<ServerResult> {
    const base = { serverId: server.id, serverName: server.name };
    if (job.action === 'ban' || job.action === 'mute') {
      const existing = await this.activeLookup.activeUntil(job.playFabId, server.id, job.action);
      if (outlasts(existing, newEnd)) {
        const skipReason = existing === 'unknown' ? 'unknown_existing' : 'longer_existing';
        return { ...base, outcome: 'skipped', skipReason };
      }
    }
    if (job.order) {
      // Persisted evidence includes uncertain attempts, so a restart cannot let an older
      // release overtake a newer restriction whose reply never arrived.
      const persisted = await destinationState.latestEventAt(
        job.playFabId,
        server.id,
        job.action === 'ban' || job.action === 'unban' ? 'ban' : 'mute',
      );
      const latest = this.latestEvents.get(job.order.key);
      const newer =
        latest &&
        (latest.time > job.order.time ||
          (latest.time === job.order.time && latest.sequence > job.order.sequence));
      if (newer || (persisted && persisted > job.eventAt))
        return { ...base, outcome: 'skipped', skipReason: 'stale_event' };
    }
    // The caller already reported a timeout for this server: never send a late, unaudited command.
    if (attempt.expired) throw new TimeoutError(this.perServerTimeoutMs);
    if (job.beforeDispatch) {
      await job.beforeDispatch();
      if (attempt.expired) throw new TimeoutError(this.perServerTimeoutMs);
    }
    let cancelEcho: (() => void) | undefined;
    const onDispatched = () => {
      const dispatchKey = `${job.playFabId}:${server.id}`;
      const dispatchedAt = Math.max(
        this.now(),
        (this.dispatchTimes.get(dispatchKey) ?? -Infinity) + 1,
      );
      this.dispatchTimes.set(dispatchKey, dispatchedAt);
      attempt.dispatchedAt = new Date(dispatchedAt);
      try {
        const cancel = this.recorder.registerExpectedEcho({
          serverId: server.id,
          type: job.echoType,
          targetId: job.playFabId,
          // RCON commands carry no admin identity: Mordhau broadcasts them as `Admin RCON (RCON)`
          // (src/rcon/fixtures/mordhau-lines.ts), so the echo must match that, not the issuer.
          admin: RCON_ECHO_ADMIN,
          onConfirmed: () => {
            attempt.broadcastConfirmed = true;
            job.onResult({ ...base, outcome: 'ok', dispatchedAt: attempt.dispatchedAt! });
          },
        });
        if (typeof cancel === 'function') cancelEcho = cancel;
      } catch (error) {
        this.logger.warn(
          { event: 'global_echo_register_failed', serverId: server.id, errorName: nameOf(error) },
          'Could not register expected echo; the server broadcast may be logged separately',
        );
      }
    };
    let reply: string;
    try {
      reply = await this.manager.send(server.id, command, {
        signal: attempt.controller.signal,
        onDispatched,
      });
    } catch (error) {
      if (attempt.broadcastConfirmed)
        return { ...base, outcome: 'ok', dispatchedAt: attempt.dispatchedAt! };
      if (attempt.dispatchedAt) {
        return {
          ...base,
          outcome: error instanceof RconTimeoutError ? 'timeout' : 'failed',
          uncertain: true,
          dispatchedAt: attempt.dispatchedAt,
          detail: detailOf(messageOf(error)),
        };
      }
      throw error;
    }
    const text = typeof reply === 'string' ? reply : '';
    if (!attempt.broadcastConfirmed && isPunishmentFailureResponse(text)) {
      // This command reached the server: a throw here must not turn it into "never sent".
      try {
        cancelEcho?.();
      } catch (error) {
        this.logger.warn(
          { event: 'global_echo_cancel_failed', serverId: server.id, errorName: nameOf(error) },
          'Could not cancel the expected echo of a refused command',
        );
      }
      return {
        ...base,
        outcome: 'failed',
        detail: detailOf(text) || 'empty reply (not confirmed)',
        ...(attempt.dispatchedAt ? { dispatchedAt: attempt.dispatchedAt } : {}),
      };
    }
    const detail = detailOf(text);
    return {
      ...base,
      outcome: 'ok',
      dispatchedAt: attempt.dispatchedAt ?? new Date(this.now()),
      ...(detail ? { detail } : {}),
    };
  }
}

/**
 * Rejects an admin identity that `recordPunishment` would refuse, before anything is sent, so a
 * punishment is never applied and then left unlogged.
 */
function validateAdmin(admin: AdminInput): void {
  const parsed = parseAdminIdentifiers(admin);
  const source =
    parsed.source ??
    (parsed.discordId !== undefined
      ? 'discord'
      : parsed.playFabId !== undefined
        ? 'ingame'
        : undefined);
  if (!source) {
    throw new PunishmentValidationError('Admin source or a PlayFab/Discord ID is required');
  }
  if (source === 'discord' && !parsed.discordId) {
    throw new PunishmentValidationError('Discord-sourced admin identity requires discordId');
  }
  if ((source === 'ingame' || source === 'console') && !parsed.playFabId) {
    throw new PunishmentValidationError(`${source}-sourced admin identity requires playFabId`);
  }
}

function requireIdempotencyKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key) {
    throw new PunishmentValidationError(
      'idempotencyKey is required (the policy admission id for this global operation)',
    );
  }
  return key;
}

function summarize(
  kind: GlobalResult['kind'],
  type: GlobalPunishmentType,
  playFabId: string,
  results: ServerResult[],
): GlobalResult {
  return {
    kind,
    type,
    playFabId,
    results,
    succeeded: results.filter((r) => r.outcome === 'ok').length,
    failed: results.filter((r) => r.outcome === 'failed' || r.outcome === 'timeout').length,
    uncertain: results.filter((r) => r.uncertain === true).length,
    skipped: results.filter((r) => r.outcome === 'skipped').length,
    recorded: false,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Discord's message content limit. */
const DISCORD_MESSAGE_LIMIT = 2000;
const MAX_REPORT_DETAIL_LENGTH = 150;

function truncateText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * Per-server report for a Discord reply. Server names and RCON/error details are untrusted
 * (a detail can echo the command, including the user-supplied reason), so they are escaped with
 * `escapeDiscordText` (no markdown, masked links or mentions) and the whole text is bounded to
 * `maxLength` (default: Discord's 2000-character limit), summarizing any servers that don't fit.
 */
export function formatGlobalResult(
  result: GlobalResult,
  maxLength: number = DISCORD_MESSAGE_LIMIT,
): string {
  const verb: Record<GlobalPunishmentType, string> = {
    globalban: 'Global ban',
    globalmute: 'Global mute',
    globalunban: 'Global unban',
    globalunmute: 'Global unmute',
  };
  const skip: Record<SkipReason, string> = {
    ignores_global: 'skipped (ignores global punishments)',
    disconnected: 'skipped (not connected)',
    longer_existing: 'skipped (a longer one is already active)',
    unknown_existing: 'skipped (one of unknown length is already active)',
    source_server: 'skipped (source server)',
    stale_event: 'skipped (a newer punishment event was observed)',
  };
  const title =
    result.kind === 'sync' ? `Sync of ${SERVER_ACTION[result.type]}` : verb[result.type];
  const header = `${title} of ${escapeDiscordText(result.playFabId)}: ${result.succeeded} applied, ${result.failed} failed, ${result.skipped} skipped.`;
  const footer: string[] = [];
  if (result.uncertain > 0) {
    footer.push(
      `Note: ${result.uncertain} command(s) were written to a socket without confirmation and may have applied.`,
    );
  }
  if (result.statePersisted === false) {
    footer.push(
      'Warning: destination state could not be saved. Verify affected servers before another action.',
    );
  }
  if (result.queued) {
    footer.push(
      `Note: ${result.queued} server(s) never received the command; it will be retried when they are reachable.`,
    );
  }
  // A sync records nothing itself: the source punishment was already logged.
  if (
    result.kind === 'global' &&
    (result.succeeded > 0 || result.uncertain > 0) &&
    !result.recorded
  ) {
    footer.push('Warning: applied, but the punishment log could not be written.');
  }

  const lines = result.results.map((r) => {
    const queued = r.queued ? ' (queued to retry)' : '';
    const status =
      r.outcome === 'ok'
        ? 'applied'
        : r.outcome === 'skipped'
          ? `${skip[r.skipReason ?? 'disconnected']}${queued}`
          : r.outcome === 'timeout'
            ? r.uncertain
              ? 'timed out after sending (may have applied)'
              : `timed out${queued}`
            : `failed${queued}${r.detail ? `: ${escapeDiscordText(truncateText(r.detail, MAX_REPORT_DETAIL_LENGTH))}` : ''}`;
    return `- ${escapeDiscordText(truncateText(r.serverName, 100))}: ${status}`;
  });

  const fixed = [header, ...footer].join('\n').length;
  const kept: string[] = [];
  let used = fixed;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const remaining = lines.length - i - 1;
    // Reserve room for the "...and N more" line whenever servers would be left out.
    const reserve = remaining > 0 ? `\n…and ${lines.length} more servers`.length : 0;
    if (used + 1 + line.length + reserve > maxLength) {
      kept.push(`…and ${lines.length - i} more server${lines.length - i === 1 ? '' : 's'}`);
      break;
    }
    kept.push(line);
    used += 1 + line.length;
  }
  const text = [header, ...kept, ...footer].join('\n');
  return truncateText(text, maxLength);
}
type ActiveRow = { type: PunishmentType; date: Date; durationMinutes?: number | null };

/**
 * `ActivePunishmentLookup` backed by the `punishments` collection: the newest ban/unban (or
 * mute/unmute) row for the player that applies to that server decides what is active. A GLOBAL
 * row applies only to the servers in its `appliedServerIds`; legacy GLOBAL rows without that
 * field applied everywhere. So a partial global punishment, or a global unban that failed on a
 * server, never hides what is really active there.
 */
export class MongoActivePunishmentLookup implements ActivePunishmentLookup {
  constructor(private readonly now: () => number = () => Date.now()) {}

  async activeUntil(
    playFabId: string,
    serverId: string,
    kind: 'ban' | 'mute',
  ): Promise<ActiveUntil> {
    const types: PunishmentType[] =
      kind === 'ban'
        ? ['ban', 'globalban', 'unban', 'globalunban']
        : ['mute', 'globalmute', 'unmute', 'globalunmute'];
    const playerId = playFabId.trim().toUpperCase();
    const [row, confirmed] = await Promise.all([
      PunishmentModel.findOne({
        playFabId: playerId,
        type: { $in: types },
        $or: [
          { serverId },
          { serverId: GLOBAL_SERVER_ID, appliedServerIds: { $exists: false } },
          { serverId: GLOBAL_SERVER_ID, appliedServerIds: serverId },
        ],
      })
        .sort({ date: -1 })
        .lean()
        .exec(),
      destinationState.latestConfirmed(playerId, serverId, kind),
    ]);
    const now = this.now();
    let since = row?.date;
    let active = activeUntilFromRow(row, now);
    if (confirmed && (!since || confirmed.date >= since)) {
      since = confirmed.date;
      active =
        confirmed.action !== kind
          ? null
          : confirmed.endsAt === undefined
            ? 'permanent'
            : confirmed.endsAt.getTime() > now
              ? confirmed.endsAt
              : null;
    }
    const possible = await destinationState.longestPossibleEnd(
      playerId,
      serverId,
      kind,
      since,
      new Date(now),
    );
    if (possible && (active === null || outlasts(possible, active))) return possible;
    return active;
  }
}

/** What a newest ban/unban (or mute/unmute) row means at time `now`. */
export function activeUntilFromRow(row: ActiveRow | null, now: number): ActiveUntil {
  if (!row) return null;
  if (row.type.startsWith('un') || row.type.startsWith('globalun')) return null;
  const duration = row.durationMinutes;
  // Only an explicit 0 is permanent (#78); a missing duration is unknown.
  if (duration === 0) return 'permanent';
  if (duration === undefined || duration === null) return 'unknown';
  const end = new Date(new Date(row.date).getTime() + duration * 60_000);
  return end.getTime() > now ? end : null;
}
