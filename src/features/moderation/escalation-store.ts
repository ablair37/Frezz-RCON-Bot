import mongoose, { Schema } from 'mongoose';
import { PunishmentModel } from '../../db/models/index.js';
import type { PersistedPunishment } from './types.js';

export type EscalationStatus =
  | 'delivering'
  | 'pending'
  | 'processing'
  | 'approved'
  | 'denied'
  | 'failed'
  | 'unknown'
  | 'expired'
  | 'resolved';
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
  deliveryDeadline?: Date;
  deliveryFailed?: boolean;
  deliveryNeedsUpdate?: boolean;
  processingAt?: Date;
  resolvedAt?: Date;
  resolvedById?: string;
  resolvedByName?: string;
  resolutionReason?: string;
  reviewerId?: string;
  reviewerName?: string;
  denialReason?: string;
  outcome?: string;
}
export interface EscalationStore {
  deliveryCandidates(now: Date, banId?: string): Promise<EscalationRequest[]>;
  failDelivery(id: string, now: Date, immediate?: boolean): Promise<EscalationRequest | null>;
  deliveryUpdated(id: string, notification?: MessageLocation): Promise<void>;
  get(id: string): Promise<EscalationRequest | null>;
  create(request: EscalationRequest): Promise<void>;
  transition(
    id: string,
    from: EscalationStatus,
    patch: Partial<EscalationRequest>,
  ): Promise<EscalationRequest | null>;
  expire(banId: string, now: Date): Promise<EscalationRequest[]>;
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
      enum: [
        'delivering',
        'pending',
        'processing',
        'approved',
        'denied',
        'failed',
        'unknown',
        'expired',
        'resolved',
      ],
      required: true,
    },
    active: { type: Boolean, required: true },
    source: location,
    notification: location,
    deliveryDeadline: Date,
    deliveryFailed: Boolean,
    deliveryNeedsUpdate: Boolean,
    processingAt: Date,
    resolvedAt: Date,
    resolvedById: String,
    resolvedByName: String,
    resolutionReason: { type: String, maxlength: 1000 },
    reviewerId: String,
    reviewerName: String,
    denialReason: { type: String, maxlength: 1000 },
    outcome: String,
  },
  { collection: 'ban_escalations', versionKey: false },
);
schema.index({ banId: 1 }, { unique: true, partialFilterExpression: { active: true } });
schema.index({ status: 1, expiresAt: 1 });
schema.index({ status: 1, deliveryDeadline: 1 });
schema.index({ deliveryNeedsUpdate: 1, date: 1 });
export const EscalationModel =
  (mongoose.models.BanEscalation as mongoose.Model<EscalationRequest> | undefined) ??
  mongoose.model<EscalationRequest>('BanEscalation', schema);

export const DELIVERY_LEASE_MS = 30_000;
export const DELIVERY_BATCH_SIZE = 20;
export function staleDelivery(now: Date, immediate = false) {
  const cutoff = new Date(now.getTime() - DELIVERY_LEASE_MS);
  return {
    active: true,
    $or: [
      {
        status: 'delivering' as const,
        ...(immediate
          ? {}
          : {
              $or: [
                { deliveryDeadline: { $lte: now } },
                { deliveryDeadline: { $exists: false }, date: { $lte: cutoff } },
              ],
            }),
      },
      {
        status: 'pending' as const,
        'notification.messageId': { $exists: false },
        date: { $lte: cutoff },
      },
    ],
  };
}
export class MongoEscalationStore implements EscalationStore {
  async deliveryCandidates(now: Date, banId?: string): Promise<EscalationRequest[]> {
    return (
      EscalationModel.find({
        ...(banId ? { banId } : {}),
        $or: [
          staleDelivery(now),
          { status: 'failed', deliveryFailed: true, deliveryNeedsUpdate: true },
        ],
      })
        // Retire active orphans before retrying edits on already-inactive requests.
        // A full backlog of permission failures must not keep newer bans locked.
        .sort({ active: -1, date: 1 })
        .limit(DELIVERY_BATCH_SIZE)
        .lean()
    );
  }
  async failDelivery(id: string, now: Date, immediate = false): Promise<EscalationRequest | null> {
    return EscalationModel.findOneAndUpdate(
      { id, ...staleDelivery(now, immediate) },
      {
        $set: {
          status: 'failed',
          active: false,
          deliveryFailed: true,
          deliveryNeedsUpdate: true,
          outcome: 'Delivery did not finish; this request cannot send a punishment.',
        },
      },
      { new: true },
    ).lean();
  }
  async deliveryUpdated(id: string, notification?: MessageLocation): Promise<void> {
    // A late notification may arrive while an earlier cleanup is running. Only
    // acknowledge the exact location that this cleanup actually updated.
    await EscalationModel.updateOne(
      {
        id,
        status: 'failed',
        deliveryFailed: true,
        ...(notification
          ? {
              'notification.channelId': notification.channelId,
              'notification.messageId': notification.messageId,
            }
          : { 'notification.messageId': { $exists: false } }),
      },
      { $set: { deliveryNeedsUpdate: false } },
    );
  }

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
        { banId, status: 'pending' as const, expiresAt: { $lte: now } },
        { $set: { status: 'expired', active: false, outcome: 'Request expired; no action sent.' } },
        { new: true },
      ).lean();
      if (!row) return expired;
      expired.push(row);
    }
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
