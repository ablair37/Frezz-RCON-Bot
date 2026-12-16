import mongoose, { Schema } from 'mongoose';
import { PunishmentModel, type PunishmentType } from '../../db/models/index.js';
import type { PersistedPunishment } from '../moderation/types.js';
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
    date: { type: Date, required: true },
    ticket: location,
    reviewerId: String,
    reviewerName: String,
    denialReason: { type: String, maxlength: 1000 },
    outcome: String,
    decidedAt: Date,
    history: { type: [historyEntry], default: [] },
  },
  { collection: 'ban_appeals', versionKey: false },
);
// One open appeal per ban, enforced by the database rather than a read-then-write check.
schema.index({ banId: 1 }, { unique: true, partialFilterExpression: { active: true } });
schema.index({ banId: 1, status: 1, decidedAt: -1 });
schema.index({ openerId: 1, active: 1 });
schema.index({ playFabId: 1, date: -1 });

export const AppealModel =
  (mongoose.models.BanAppeal as mongoose.Model<Appeal> | undefined) ??
  mongoose.model<Appeal>('BanAppeal', schema);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class MongoAppealStore implements AppealStore {
  async get(id: string): Promise<Appeal | null> {
    return AppealModel.findOne({ id }, { _id: 0 }).lean();
  }
  async create(appeal: Appeal): Promise<void> {
    await AppealModel.create(appeal);
  }
  async transition(
    id: string,
    from: AppealStatus,
    patch: Partial<Omit<Appeal, 'id' | 'history'>>,
    entry: AppealHistoryEntry,
  ): Promise<Appeal | null> {
    return AppealModel.findOneAndUpdate(
      { id, status: from },
      { $set: patch, $push: { history: entry } },
      { new: true, projection: { _id: 0 } },
    ).lean();
  }
  async activeForBan(banId: string): Promise<Appeal | null> {
    return AppealModel.findOne({ banId, active: true }, { _id: 0 }).lean();
  }
  async lastDenial(banId: string): Promise<Appeal | null> {
    return AppealModel.findOne({ banId, status: 'denied' }, { _id: 0 })
      .sort({ decidedAt: -1 })
      .lean();
  }
  async countActiveByOpener(openerId: string): Promise<number> {
    return AppealModel.countDocuments({ openerId, active: true });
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
    const rows = await PunishmentModel.aggregate<{ _id: string; name: string }>([
      { $match: { playerName: { $regex: `^${escapeRegex(name)}$`, $options: 'i' } } },
      { $sort: { date: -1 } },
      { $group: { _id: { $toUpper: '$playFabId' }, name: { $first: '$playerName' } } },
      { $limit: limit },
    ]);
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
