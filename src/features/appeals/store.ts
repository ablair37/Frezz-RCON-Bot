import mongoose, { Schema } from 'mongoose';
import { PunishmentModel, type PunishmentType } from '../../db/models/index.js';
import type { PersistedPunishment } from '../moderation/types.js';
import { DuplicateLockError } from './locks.js';
import type {
  Appeal,
  AppealHistoryEntry,
  AppealStatus,
  AppealStore,
  MessageLocation,
} from './types.js';

const STATUSES: AppealStatus[] = [
  'opening',
  'open',
  'processing',
  'approved',
  'denied',
  'failed',
  'unknown',
];
const location = new Schema<MessageLocation>(
  { channelId: String, messageId: String },
  { _id: false },
);
const historyEntry = new Schema<AppealHistoryEntry>(
  {
    at: { type: Date, required: true },
    status: { type: String, enum: STATUSES, required: true },
    actorId: String,
    actorName: String,
    note: String,
  },
  { _id: false },
);
const schema = new Schema<Appeal>(
  {
    id: { type: String, required: true, unique: true },
    banId: { type: String, required: true },
    banServerId: { type: String, required: true },
    banType: { type: String, enum: ['ban', 'globalban'], required: true },
    banDurationMinutes: Number,
    banDate: Date,
    banReason: String,
    playFabId: { type: String, required: true },
    playerName: String,
    openerId: { type: String, required: true },
    openerName: String,
    openerLinked: Boolean,
    reason: { type: String, maxlength: 1000 },
    status: { type: String, enum: STATUSES, required: true },
    active: { type: Boolean, required: true },
    // No default: an empty array would be indexed and collide in the unique lock index.
    locks: { type: [String], default: undefined },
    holdUntil: Date,
    claimedAt: Date,
    date: { type: Date, required: true },
    ticket: location,
    ticketClosedAt: Date,
    reviewerId: String,
    reviewerName: String,
    denialReason: { type: String, maxlength: 1000 },
    outcome: String,
    decidedAt: Date,
    history: { type: [historyEntry], default: [] },
  },
  { collection: 'ban_appeals', versionKey: false },
);
// Every appeal guard (one per ban, cooldown, per-account cap) is a key in `locks`, unique across
// rows; see locks.ts. The database decides each guard at insert, never a read-then-write check.
schema.index({ locks: 1 }, { unique: true, partialFilterExpression: { locks: { $exists: true } } });
schema.index({ playFabId: 1, date: -1 });

export const AppealModel =
  (mongoose.models.BanAppeal as mongoose.Model<Appeal> | undefined) ??
  mongoose.model<Appeal>('BanAppeal', schema);

/** Must match the `playerName` index on punishments, or the lookup cannot use it. */
export const PLAYER_NAME_COLLATION = { locale: 'en', strength: 2 } as const;

function duplicateLock(error: unknown): DuplicateLockError | undefined {
  const e = error as { code?: unknown; keyValue?: { locks?: unknown }; message?: unknown };
  if (e?.code !== 11000) return undefined;
  if (typeof e.keyValue?.locks === 'string') return new DuplicateLockError(e.keyValue.locks);
  const match = /dup key: \{ locks: "([^"]+)" \}/.exec(
    typeof e.message === 'string' ? e.message : '',
  );
  return new DuplicateLockError(match?.[1]);
}

export class MongoAppealStore implements AppealStore {
  async get(id: string): Promise<Appeal | null> {
    return AppealModel.findOne({ id }, { _id: 0 }).lean();
  }
  async create(appeal: Appeal): Promise<void> {
    const { locks, ...rest } = appeal;
    try {
      await AppealModel.create(locks?.length ? { ...rest, locks } : rest);
    } catch (error) {
      throw duplicateLock(error) ?? error;
    }
  }
  async transition(
    id: string,
    from: AppealStatus,
    patch: Partial<Omit<Appeal, 'id' | 'history'>>,
    entry: AppealHistoryEntry,
  ): Promise<Appeal | null> {
    const { locks, ...set } = patch;
    // Released locks are removed, never stored as []: see the schema.
    const fields = locks?.length ? { ...set, locks } : set;
    return AppealModel.findOneAndUpdate(
      { id, status: from },
      {
        ...(Object.keys(fields).length ? { $set: fields } : {}),
        $push: { history: entry },
        ...(locks?.length === 0 ? { $unset: { locks: 1 } } : {}),
      },
      { new: true, projection: { _id: 0 } },
    ).lean();
  }
  async holderOf(lock: string): Promise<Appeal | null> {
    return AppealModel.findOne({ locks: lock }, { _id: 0 }).lean();
  }
  async markTicketClosed(id: string, at: Date, entry: AppealHistoryEntry): Promise<Appeal | null> {
    return AppealModel.findOneAndUpdate(
      { id, active: false, ticketClosedAt: { $exists: false } },
      { $set: { ticketClosedAt: at }, $push: { history: entry } },
      { new: true, projection: { _id: 0 } },
    ).lean();
  }
  async listForPlayer(playFabId: string, limit: number): Promise<Appeal[]> {
    return AppealModel.find({ playFabId: playFabId.toUpperCase() }, { _id: 0 })
      .sort({ date: -1 })
      .limit(limit)
      .lean();
  }
  async findPlayersByName(
    name: string,
    limit: number,
  ): Promise<{ playFabId: string; name: string }[]> {
    // Case-insensitive equality under the index's collation: an index seek, not a scan.
    const rows = await PunishmentModel.aggregate<{ _id: string; name: string }>(
      [
        { $match: { playerName: name } },
        { $sort: { date: -1 } },
        { $group: { _id: { $toUpper: '$playFabId' }, name: { $first: '$playerName' } } },
        { $limit: limit },
      ],
      { collation: PLAYER_NAME_COLLATION },
    );
    return rows.map((row) => ({ playFabId: row._id, name: row.name }));
  }
  async latestAction(
    playFabId: string,
    serverIds: readonly string[],
    types: readonly PunishmentType[],
  ): Promise<PersistedPunishment | null> {
    const row = await PunishmentModel.findOne({
      // Legacy imported rows may be lowercase; both forms stay on the playFabId index.
      playFabId: { $in: [playFabId.toUpperCase(), playFabId.toLowerCase()] },
      serverId: { $in: [...serverIds] },
      type: { $in: [...types] },
    })
      .sort({ date: -1, _id: -1 })
      .lean();
    return row ? { ...row, id: row._id.toString() } : null;
  }
}
