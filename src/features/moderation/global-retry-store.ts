import { randomUUID } from 'node:crypto';
import mongoose, { Schema, type Model } from 'mongoose';
import { PunishmentModel, type PunishmentType } from '../../db/models/index.js';
import type { GlobalPunishmentType, ServerAction } from './global.js';
import type { AdminInput } from './types.js';

/** Defaults matching `globalPunishments.retryQueue` in the config schema. */
export const DEFAULT_RETRY_MAX_ATTEMPTS = 5;
export const DEFAULT_RETRY_BACKOFF_MS = 60_000;
export const DEFAULT_RETRY_TTL_HOURS = 24;

/** How a queued destination ended. */
export type RetryResolution =
  /** The command was confirmed on the server. */
  | 'applied'
  /** A newer decision for this player on this server exists, or the server left global punishments. */
  | 'superseded'
  /** The temporary punishment already ended, or the retry deadline (`ttlHours`) passed. */
  | 'expired'
  /** `maxAttempts` attempts reached the server and none got the command there. */
  | 'exhausted'
  /** The server definitively rejected the command; it is never sent again (POLICY.md). */
  | 'refused'
  /** The command was written to the socket without a reply; never resent blindly. */
  | 'uncertain';

/**
 * One destination of a global or synchronized operation that the command provably never reached.
 * The operation key (`operationId`) is the policy admission / GLOBAL row key from #84/#170, so a
 * redelivery never takes a second admin slot or writes a second punishment row.
 */
export interface GlobalRetryEntry {
  operationId: string;
  serverId: string;
  origin: 'global' | 'sync';
  /** The GLOBAL row type and the expected echo type. */
  type: GlobalPunishmentType;
  action: ServerAction;
  kind: 'ban' | 'mute';
  playFabId: string;
  playerName?: string;
  /** The original duration in minutes (0 = permanent); absent for releases. */
  durationMinutes?: number;
  /** Already RCON-sanitized. */
  reason: string;
  admin: AdminInput;
  /** Time of the original decision; ordering and supersession compare against it. */
  eventAt: Date;
  /** Date of the GLOBAL row (global operations); written with it if it was never recorded. */
  recordDate: Date;
  /** Original end of a temporary ban/mute; a redelivery sends only the time left until then. */
  endsAt?: Date;
  status: 'pending' | 'resolved';
  /** Attempts that reached a connected server. Waiting for a disconnected one doesn't count. */
  attempts: number;
  nextAttemptAt: Date;
  /** Retry deadline (`ttlHours` after queueing). */
  expiresAt: Date;
  /** TTL index: the document is removed after this. */
  purgeAt: Date;
  leaseId?: string;
  leaseUntil?: Date;
  /**
   * Set under the lease just before a redelivery writes to the socket. While it is set the
   * destination may already have the command, so it is never sent again automatically; only a
   * redelivery that provably sent nothing clears it (`defer` with `clearDispatch`).
   */
  dispatchingAt?: Date;
  lastError?: string;
  resolution?: RetryResolution;
  resolvedAt?: Date;
}

/** What `GlobalPunishmentService` writes when it queues a destination. */
export type NewRetryEntry = Omit<
  GlobalRetryEntry,
  | 'status'
  | 'attempts'
  | 'leaseId'
  | 'leaseUntil'
  | 'dispatchingAt'
  | 'lastError'
  | 'resolution'
  | 'resolvedAt'
>;

/** A claimed entry: only the claim's lease holder can defer or resolve it. */
export type ClaimedRetryEntry = GlobalRetryEntry & { leaseId: string };

export interface GlobalRetryStore {
  /** Idempotent per `(operationId, serverId)`: queueing the same destination twice is a no-op. */
  enqueue(entries: readonly NewRetryEntry[]): Promise<void>;
  /**
   * True when a newer decision exists for this player and kind on this server: a newer
   * ban/unban (or mute/unmute) row on the server or GLOBAL, or a newer queued destination.
   */
  isSuperseded(entry: GlobalRetryEntry): Promise<boolean>;
  /** Atomically leases one due, unexpired pending entry for one of `serverIds`. */
  claimDue(
    serverIds: readonly string[],
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedRetryEntry | null>;
  /** Atomically leases one pending entry whose retry deadline has passed. */
  claimExpired(now: Date, leaseMs: number): Promise<ClaimedRetryEntry | null>;
  /** On reconnect: makes every pending entry for the server due now. */
  makeDue(serverId: string, now: Date): Promise<void>;
  /**
   * Durably sets `dispatchingAt` before a redelivery's socket write. False when this claim no
   * longer holds the lease or the entry is already marked: the caller must not send.
   */
  markDispatching(entry: ClaimedRetryEntry, at: Date): Promise<boolean>;
  /**
   * Reads the stored dispatch marker (not a claim's snapshot): true when this destination is
   * marked now. Used after an attempt whose outcome is unknown, since it may have set one.
   */
  isDispatchMarked(entry: GlobalRetryEntry): Promise<boolean>;
  /**
   * Releases the lease and schedules the next attempt. `clearDispatch` only when this attempt
   * provably sent nothing. False when this claim no longer held the lease (nothing written).
   */
  defer(
    entry: ClaimedRetryEntry,
    update: { attempts: number; nextAttemptAt: Date; lastError?: string; clearDispatch?: boolean },
  ): Promise<boolean>;
  /** Resolves the entry. False when this claim no longer held the lease (nothing written). */
  resolve(
    entry: ClaimedRetryEntry,
    update: { resolution: RetryResolution; resolvedAt: Date; purgeAt: Date; lastError?: string },
  ): Promise<boolean>;
}

const schema = new Schema<GlobalRetryEntry>(
  {
    operationId: { type: String, required: true },
    serverId: { type: String, required: true },
    origin: { type: String, required: true },
    type: { type: String, required: true },
    action: { type: String, required: true },
    kind: { type: String, required: true },
    playFabId: { type: String, required: true },
    playerName: String,
    durationMinutes: Number,
    reason: { type: String, default: '' },
    admin: { type: Schema.Types.Mixed, required: true },
    eventAt: { type: Date, required: true },
    recordDate: { type: Date, required: true },
    endsAt: Date,
    status: { type: String, required: true },
    attempts: { type: Number, required: true },
    nextAttemptAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    purgeAt: { type: Date, required: true },
    leaseId: String,
    leaseUntil: Date,
    dispatchingAt: Date,
    lastError: String,
    resolution: String,
    resolvedAt: Date,
  },
  { collection: 'global_punishment_retries', versionKey: false, minimize: false },
);
schema.index({ operationId: 1, serverId: 1 }, { unique: true });
schema.index({ status: 1, serverId: 1, nextAttemptAt: 1 });
schema.index({ status: 1, expiresAt: 1 });
schema.index({ playFabId: 1, serverId: 1, kind: 1, eventAt: -1 });
schema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export const GlobalRetryModel: Model<GlobalRetryEntry> =
  (mongoose.models.GlobalPunishmentRetry as Model<GlobalRetryEntry> | undefined) ??
  mongoose.model('GlobalPunishmentRetry', schema);

const FAMILY: Record<'ban' | 'mute', PunishmentType[]> = {
  ban: ['ban', 'globalban', 'unban', 'globalunban'],
  mute: ['mute', 'globalmute', 'unmute', 'globalunmute'],
};

/** Server id of punishment rows that apply to every server (`GLOBAL_SERVER_ID`). */
const GLOBAL = 'GLOBAL';

/** `global_punishment_retries`: call `initialize()` at startup, before the first operation. */
export class MongoGlobalRetryStore implements GlobalRetryStore {
  private initialized?: Promise<void>;

  /** Builds the unique, claim, supersession and TTL indexes. */
  initialize(): Promise<void> {
    this.initialized ??= GlobalRetryModel.createIndexes().catch((error: unknown) => {
      this.initialized = undefined;
      throw error;
    });
    return this.initialized;
  }

  async enqueue(entries: readonly NewRetryEntry[]): Promise<void> {
    if (!entries.length) return;
    await GlobalRetryModel.bulkWrite(
      entries.map((entry) => ({
        updateOne: {
          filter: { operationId: entry.operationId, serverId: entry.serverId },
          update: { $setOnInsert: { ...entry, status: 'pending', attempts: 0 } },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }

  async isSuperseded(entry: GlobalRetryEntry): Promise<boolean> {
    const [row, queued] = await Promise.all([
      PunishmentModel.exists({
        playFabId: entry.playFabId,
        type: { $in: FAMILY[entry.kind] },
        date: { $gt: entry.eventAt },
        serverId: { $in: [entry.serverId, GLOBAL] },
        idempotencyKey: { $ne: entry.operationId },
      }).exec(),
      GlobalRetryModel.exists({
        playFabId: entry.playFabId,
        serverId: entry.serverId,
        kind: entry.kind,
        eventAt: { $gt: entry.eventAt },
        operationId: { $ne: entry.operationId },
      }).exec(),
    ]);
    return row !== null || queued !== null;
  }

  claimDue(
    serverIds: readonly string[],
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedRetryEntry | null> {
    return this.claim(
      {
        serverId: { $in: [...serverIds] },
        nextAttemptAt: { $lte: now },
        expiresAt: { $gt: now },
      },
      now,
      leaseMs,
      { nextAttemptAt: 1 },
    );
  }

  claimExpired(now: Date, leaseMs: number): Promise<ClaimedRetryEntry | null> {
    return this.claim({ expiresAt: { $lte: now } }, now, leaseMs, { expiresAt: 1 });
  }

  async makeDue(serverId: string, now: Date): Promise<void> {
    await GlobalRetryModel.updateMany(
      { status: 'pending', serverId, nextAttemptAt: { $gt: now } },
      { $set: { nextAttemptAt: now } },
    ).exec();
  }

  async markDispatching(entry: ClaimedRetryEntry, at: Date): Promise<boolean> {
    const { matchedCount } = await GlobalRetryModel.updateOne(
      { ...this.owned(entry), dispatchingAt: { $exists: false } },
      { $set: { dispatchingAt: at } },
    ).exec();
    return matchedCount > 0;
  }

  async isDispatchMarked(entry: GlobalRetryEntry): Promise<boolean> {
    const marked = await GlobalRetryModel.exists({
      operationId: entry.operationId,
      serverId: entry.serverId,
      dispatchingAt: { $exists: true },
    }).exec();
    return marked !== null;
  }

  async defer(
    entry: ClaimedRetryEntry,
    update: { attempts: number; nextAttemptAt: Date; lastError?: string; clearDispatch?: boolean },
  ): Promise<boolean> {
    const { clearDispatch, ...fields } = update;
    const { matchedCount } = await GlobalRetryModel.updateOne(this.owned(entry), {
      $set: fields,
      $unset: { leaseId: 1, leaseUntil: 1, ...(clearDispatch ? { dispatchingAt: 1 } : {}) },
    }).exec();
    return matchedCount > 0;
  }

  async resolve(
    entry: ClaimedRetryEntry,
    update: { resolution: RetryResolution; resolvedAt: Date; purgeAt: Date; lastError?: string },
  ): Promise<boolean> {
    const { matchedCount } = await GlobalRetryModel.updateOne(this.owned(entry), {
      $set: { ...update, status: 'resolved' },
      $unset: { leaseId: 1, leaseUntil: 1 },
    }).exec();
    return matchedCount > 0;
  }

  /** Writes only land while this claim still holds the lease. */
  private owned(entry: ClaimedRetryEntry) {
    return {
      operationId: entry.operationId,
      serverId: entry.serverId,
      status: 'pending' as const,
      leaseId: entry.leaseId,
    };
  }

  private async claim(
    filter: Record<string, unknown>,
    now: Date,
    leaseMs: number,
    sort: Record<string, 1>,
  ): Promise<ClaimedRetryEntry | null> {
    const leaseId = randomUUID();
    const row = await GlobalRetryModel.findOneAndUpdate(
      {
        ...filter,
        status: 'pending',
        $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }],
      },
      { $set: { leaseId, leaseUntil: new Date(now.getTime() + leaseMs) } },
      { sort, returnDocument: 'after' },
    )
      .lean()
      .exec();
    return row ? { ...row, leaseId } : null;
  }
}
