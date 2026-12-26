import mongoose, { Schema, type Model } from 'mongoose';
import type { ServerAction } from './global.js';

/** Delivery evidence only. These documents are never counted as additional admin actions. */
export interface DestinationReceipt {
  operationId: string;
  serverId: string;
  playFabId: string;
  kind: 'ban' | 'mute';
  action: ServerAction;
  date: Date;
  /** Source event time; dispatch time remains separate for actual expiry. */
  eventAt?: Date;
  /** Missing for releases. Zero-duration punishments have no expiry. */
  endsAt?: Date;
  uncertain: boolean;
}

const schema = new Schema<DestinationReceipt>(
  {
    operationId: { type: String, required: true },
    serverId: { type: String, required: true },
    playFabId: { type: String, required: true },
    kind: { type: String, required: true },
    action: { type: String, required: true },
    date: { type: Date, required: true },
    eventAt: Date,
    endsAt: Date,
    uncertain: { type: Boolean, required: true },
  },
  { collection: 'punishment_destinations', versionKey: false },
);
schema.index({ operationId: 1, serverId: 1, uncertain: 1 }, { unique: true });
schema.index({ playFabId: 1, serverId: 1, kind: 1, uncertain: 1, date: -1 });
const model: Model<DestinationReceipt> =
  (mongoose.models.PunishmentDestination as Model<DestinationReceipt> | undefined) ??
  mongoose.model('PunishmentDestination', schema);

export const destinationState = {
  async save(this: void, receipts: DestinationReceipt[]): Promise<void> {
    if (!receipts.length) return;
    await model.bulkWrite(
      receipts.map(({ operationId, serverId, uncertain, date, endsAt, ...fields }) => ({
        updateOne: {
          filter: { operationId, serverId, uncertain },
          // Track actual writes, including a later reapplication of the same operation.
          // An uncertain release can never advance the timestamp of a confirmed one.
          update: { $setOnInsert: fields, $max: { date, ...(endsAt ? { endsAt } : {}) } },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  },
  /** Resolve only uncertain observations at or before this particular dispatch.
   * A newer retry of the same operation must retain its own evidence. */
  async settle(this: void, receipt: DestinationReceipt, confirmed: boolean): Promise<void> {
    if (confirmed) await destinationState.save([{ ...receipt, uncertain: false }]);
    await model
      .deleteMany({
        operationId: receipt.operationId,
        serverId: receipt.serverId,
        uncertain: true,
        date: { $lte: receipt.date },
      })
      .exec();
  },
  /** What is known about one destination of one operation: a confirmed receipt wins. */
  async deliveryEvidence(
    this: void,
    operationId: string,
    serverId: string,
  ): Promise<'confirmed' | 'uncertain' | null> {
    const rows = await model
      .find({ operationId, serverId }, { uncertain: 1, _id: 0 })
      .lean()
      .exec();
    if (rows.some((row) => !row.uncertain)) return 'confirmed';
    return rows.length ? 'uncertain' : null;
  },
  /** Servers where this operation was confirmed. */
  async confirmedServerIds(this: void, operationId: string): Promise<string[]> {
    return model.distinct('serverId', { operationId, uncertain: false }).exec();
  },
  async latestConfirmed(
    playFabId: string,
    serverId: string,
    kind: 'ban' | 'mute',
  ): Promise<DestinationReceipt | null> {
    return model
      .findOne({ playFabId, serverId, kind, uncertain: false })
      .sort({ date: -1, _id: -1 })
      .lean()
      .exec();
  },
  /** Newest source event time for this player, server and kind, confirmed or uncertain.
   * Event ordering must see a newer restriction even when its reply never arrived. */
  async latestEventAt(
    playFabId: string,
    serverId: string,
    kind: 'ban' | 'mute',
  ): Promise<Date | null> {
    const [row] = await model
      .aggregate<{ latest: Date | null }>([
        { $match: { playFabId, serverId, kind } },
        { $group: { _id: null, latest: { $max: { $ifNull: ['$eventAt', '$date'] } } } },
      ])
      .exec();
    return row?.latest ?? null;
  },
  async longestPossibleEnd(
    playFabId: string,
    serverId: string,
    kind: 'ban' | 'mute',
    since: Date | undefined,
    now: Date,
  ): Promise<Date | 'permanent' | null> {
    // Only restrictions with uncertain delivery can extend the last confirmed state.
    const [row] = await model
      .aggregate<{ permanent: boolean; latest?: Date }>([
        {
          $match: {
            playFabId,
            serverId,
            kind,
            action: kind,
            uncertain: true,
            ...(since ? { date: { $gte: since } } : {}),
            $or: [{ endsAt: { $exists: false } }, { endsAt: { $gt: now } }],
          },
        },
        {
          $group: {
            _id: null,
            permanent: { $max: { $eq: [{ $type: '$endsAt' }, 'missing'] } },
            latest: { $max: '$endsAt' },
          },
        },
      ])
      .exec();
    return row?.permanent ? 'permanent' : (row?.latest ?? null);
  },
};
