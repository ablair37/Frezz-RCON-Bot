import mongoose, { Schema } from 'mongoose';
import { PunishmentModel } from '../../db/models/index.js';
import type { PersistedPunishment } from './types.js';

export type EscalationStatus =
  'pending' | 'processing' | 'approved' | 'denied' | 'failed' | 'unknown' | 'expired';
export interface MessageLocation {
  channelId: string;
  messageId: string;
}
export interface EscalationRequest {
  id: string;
  banId: string;
  serverId: string;
  playerId: string;
  playerName: string;
  originalMinutes: number;
  requestedMinutes: number;
  requesterId: string;
  requesterName: string;
  reason: string;
  date: Date;
  expiresAt: Date;
  status: EscalationStatus;
  active: boolean;
  source: MessageLocation;
  notification?: MessageLocation;
  reviewerId?: string;
  reviewerName?: string;
  denialReason?: string;
  outcome?: string;
}
export type UndeliveredMatch = { id: string } | { banId: string; before: Date };
export interface EscalationStore {
  get(id: string): Promise<EscalationRequest | null>;
  create(request: EscalationRequest): Promise<void>;
  transition(
    id: string,
    from: EscalationStatus,
    patch: Partial<EscalationRequest>,
  ): Promise<EscalationRequest | null>;
  expire(banId: string, now: Date): Promise<EscalationRequest[]>;
  /** Atomically fail a pending request, only while no notification message is bound to it. */
  failUndelivered(match: UndeliveredMatch): Promise<EscalationRequest | null>;
  loadBan(id: string): Promise<PersistedPunishment | null>;
  latestAction(serverId: string, playerId: string): Promise<string | null>;
}
const location = new Schema<MessageLocation>(
  { channelId: String, messageId: String },
  { _id: false },
);
const schema = new Schema<EscalationRequest>(
  {
    id: { type: String, required: true, unique: true },
    banId: { type: String, required: true },
    serverId: String,
    playerId: String,
    playerName: String,
    originalMinutes: Number,
    requestedMinutes: Number,
    requesterId: String,
    requesterName: String,
    reason: String,
    date: Date,
    expiresAt: Date,
    status: {
      type: String,
      enum: ['pending', 'processing', 'approved', 'denied', 'failed', 'unknown', 'expired'],
      required: true,
    },
    active: { type: Boolean, required: true },
    source: location,
    notification: location,
    reviewerId: String,
    reviewerName: String,
    denialReason: { type: String, maxlength: 1000 },
    outcome: String,
  },
  { collection: 'ban_escalations', versionKey: false },
);
schema.index({ banId: 1 }, { unique: true, partialFilterExpression: { active: true } });
schema.index({ status: 1, expiresAt: 1 });
export const EscalationModel =
  (mongoose.models.BanEscalation as mongoose.Model<EscalationRequest> | undefined) ??
  mongoose.model<EscalationRequest>('BanEscalation', schema);

export class MongoEscalationStore implements EscalationStore {
  async get(id: string): Promise<EscalationRequest | null> {
    return EscalationModel.findOne({ id }).lean();
  }
  async create(request: EscalationRequest): Promise<void> {
    await EscalationModel.create(request);
  }
  async transition(
    id: string,
    from: EscalationStatus,
    patch: Partial<EscalationRequest>,
  ): Promise<EscalationRequest | null> {
    return EscalationModel.findOneAndUpdate(
      { id, status: from },
      { $set: patch },
      { new: true },
    ).lean();
  }
  async expire(banId: string, now: Date): Promise<EscalationRequest[]> {
    const expired: EscalationRequest[] = [];
    // Return only rows this caller actually expires. A concurrent decision wins
    // or loses the same pending-state comparison; processing/unknown stay active.
    for (;;) {
      const row = await EscalationModel.findOneAndUpdate(
        { banId, status: 'pending', expiresAt: { $lte: now } },
        { $set: { status: 'expired', active: false, outcome: 'Request expired; no action sent.' } },
        { new: true },
      ).lean();
      if (!row) return expired;
      expired.push(row);
    }
  }
  async failUndelivered(match: UndeliveredMatch): Promise<EscalationRequest | null> {
    // A notification write and this cleanup race on the same row: whichever commits
    // first makes the other's condition false.
    return EscalationModel.findOneAndUpdate(
      {
        ...('id' in match
          ? { id: match.id }
          : { banId: match.banId, date: { $lte: match.before } }),
        status: 'pending',
        notification: { $exists: false },
      },
      {
        $set: {
          status: 'failed',
          active: false,
          outcome: 'Request was not delivered; no punishment was sent.',
        },
      },
      { new: true },
    ).lean();
  }
  async loadBan(id: string): Promise<PersistedPunishment | null> {
    if (!/^[a-f0-9]{24}$/i.test(id)) return null;
    const row = await PunishmentModel.findById(id).lean();
    return row ? { ...row, id: row._id.toString() } : null;
  }
  async latestAction(serverId: string, playerId: string): Promise<string | null> {
    const row = await PunishmentModel.findOne({
      playFabId: playerId,
      serverId: { $in: [serverId, 'GLOBAL'] },
      type: { $in: ['ban', 'unban', 'globalban', 'globalunban'] },
    })
      .sort({ date: -1, _id: -1 })
      .lean();
    return row?._id.toString() ?? null;
  }
}
