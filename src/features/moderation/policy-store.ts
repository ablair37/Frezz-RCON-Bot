import mongoose, { Schema, type ClientSession, type Model, type PipelineStage } from 'mongoose';
import { PunishmentModel } from '../../db/models/index.js';
import type { CanonicalAdminIdentity } from '../identity/index.js';
import type {
  ModerationPolicyStore,
  PolicyAuditEvent,
  PolicyBarrier,
  PolicyTransaction,
} from './policy-types.js';

const barrierSchema = new Schema<PolicyBarrier>(
  {
    serverId: { type: String, required: true },
    limit: { type: String, required: true },
    message: { type: String, required: true },
    overridden: { type: Boolean, required: true },
    enforced: Boolean,
    count: Number,
    max: Number,
    maxMinutes: Number,
    windowMinutes: Number,
  },
  { _id: false },
);

const eventSchema = new Schema<PolicyAuditEvent>(
  {
    id: { type: String, required: true },
    date: { type: Date, required: true },
    admin: { type: Schema.Types.Mixed, required: true },
    source: { type: String, enum: ['discord', 'ingame', 'console'], required: true },
    serverIds: { type: [String], required: true },
    type: { type: String, enum: ['ban', 'mute', 'globalban', 'globalmute'], required: true },
    playFabId: { type: String, required: true },
    durationMinutes: { type: Number, required: true },
    admitted: { type: Boolean, required: true },
    overrideRequested: { type: Boolean, required: true },
    overrideReason: String,
    barriers: { type: [barrierSchema], default: [] },
    notifyChannels: { type: [String], default: [] },
    deliveredChannels: { type: [String], default: [] },
    pending: { type: Boolean, default: false },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, required: true },
  },
  { collection: 'moderation_policy_events', versionKey: false },
);
eventSchema.index({ id: 1 }, { unique: true });
eventSchema.index({ 'admin.playFabId': 1, admitted: 1, date: -1 });
eventSchema.index({ 'admin.discordId': 1, admitted: 1, date: -1 });
eventSchema.index({ pending: 1, nextAttemptAt: 1 });

export const PolicyAuditModel: Model<PolicyAuditEvent> =
  (mongoose.models.ModerationPolicyEvent as Model<PolicyAuditEvent> | undefined) ??
  mongoose.model<PolicyAuditEvent>('ModerationPolicyEvent', eventSchema);

interface Gate {
  _id: string;
  revision: number;
}
const gateSchema = new Schema<Gate>(
  { _id: String, revision: { type: Number, default: 0 } },
  { collection: 'moderation_policy_gate', versionKey: false },
);
const PolicyGateModel =
  (mongoose.models.ModerationPolicyGate as Model<Gate> | undefined) ??
  mongoose.model<Gate>('ModerationPolicyGate', gateSchema);

function aliases(admin: CanonicalAdminIdentity): Record<string, string>[] {
  const result: Record<string, string>[] = [];
  if (admin.playFabId) result.push({ 'admin.playFabId': admin.playFabId });
  if (admin.discordId) result.push({ 'admin.discordId': admin.discordId });
  if (!result.length) throw new Error('A stable admin identifier is required');
  return result;
}

/** Existing punishments + durable admissions not yet represented by a punishment row. */
export function adminCountPipelines(
  admin: CanonicalAdminIdentity,
  since: Date,
): { history: PipelineStage[]; admissions: PipelineStage[] } {
  const match = { $or: aliases(admin), date: { $gte: since } };
  return {
    history: [
      { $match: { ...match, type: { $in: ['ban', 'mute', 'globalban', 'globalmute'] } } },
      { $group: { _id: { $ifNull: ['$idempotencyKey', { $toString: '$_id' }] } } },
      { $count: 'count' },
    ],
    admissions: [
      { $match: { ...match, admitted: true } },
      {
        $lookup: {
          from: 'punishments',
          localField: 'id',
          foreignField: 'idempotencyKey',
          as: 'recorded',
        },
      },
      { $match: { 'recorded.0': { $exists: false } } },
      { $count: 'count' },
    ],
  };
}

function transaction(session: ClientSession): PolicyTransaction {
  return {
    async countPunishments(query) {
      return PunishmentModel.countDocuments({
        playFabId: query.playFabId,
        type: { $in: [...query.types] },
        ...(query.since ? { date: { $gte: query.since } } : {}),
      })
        .session(session)
        .exec();
    },
    async countAdminActions(admin, since) {
      const pipelines = adminCountPipelines(admin, since);
      // MongoDB does not support parallel operations inside a transaction.
      const history = await PunishmentModel.aggregate<{ count: number }>(pipelines.history)
        .session(session)
        .exec();
      const admissions = await PolicyAuditModel.aggregate<{ count: number }>(pipelines.admissions)
        .session(session)
        .exec();
      return (history[0]?.count ?? 0) + (admissions[0]?.count ?? 0);
    },
    async append(event) {
      await PolicyAuditModel.create([event], { session });
    },
  };
}

/** Requires a transaction-capable Mongo deployment (replica set/Atlas); never falls back unlocked. */
export class MongoModerationPolicyStore implements ModerationPolicyStore {
  private initialized?: Promise<void>;

  async initialize(): Promise<void> {
    this.initialized ??= (async () => {
      await PolicyAuditModel.init();
      await PolicyGateModel.init();
      try {
        await PolicyGateModel.updateOne(
          { _id: 'admission' },
          { $setOnInsert: { revision: 0 } },
          { upsert: true },
        ).exec();
      } catch (error) {
        if (!(
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 11000
        ))
          throw error;
      }
    })().catch((error: unknown) => {
      this.initialized = undefined;
      throw error;
    });
    return this.initialized;
  }

  async transact<T>(work: (tx: PolicyTransaction) => Promise<T>): Promise<T> {
    await this.initialize();
    const session = await mongoose.startSession();
    try {
      return await session.withTransaction(
        async () => {
          // All admissions contend on one short transaction. Mongo retries conflicting snapshots,
          // so two processes cannot both observe the last free slot and admit separate actions.
          const gate = await PolicyGateModel.updateOne(
            { _id: 'admission' },
            { $inc: { revision: 1 } },
            { session },
          ).exec();
          if (gate.matchedCount !== 1) throw new Error('Policy gate unavailable');
          return work(transaction(session));
        },
        {
          readConcern: { level: 'snapshot' },
          writeConcern: { w: 'majority' },
          maxCommitTimeMS: 5000,
          timeoutMS: 10_000,
        },
      );
    } finally {
      await session.endSession();
    }
  }

  async pendingNotifications(now: Date, limit: number): Promise<PolicyAuditEvent[]> {
    return PolicyAuditModel.find({ pending: true, nextAttemptAt: { $lte: now } })
      .sort({ nextAttemptAt: 1 })
      .limit(limit)
      .lean()
      .exec();
  }

  async recordDelivery(id: string, channels: string[], nextAttemptAt: Date): Promise<void> {
    // Pipeline merge is monotonic if multiple bot workers happen to deliver the same outbox row.
    await PolicyAuditModel.updateOne(
      { id },
      [
        {
          $set: {
            deliveredChannels: { $setUnion: ['$deliveredChannels', { $literal: channels }] },
            nextAttemptAt,
            attempts: { $add: ['$attempts', 1] },
          },
        },
        {
          $set: {
            pending: {
              $gt: [{ $size: { $setDifference: ['$notifyChannels', '$deliveredChannels'] } }, 0],
            },
          },
        },
      ],
      { updatePipeline: true },
    ).exec();
  }
}
