import { StatusMessageModel } from '../../db/models/index.js';

export interface PersistedStatusMessage {
  serverId: string;
  channelId: string;
  messageId: string;
}

/** Persistent mapping of (server, channel) to the Discord message id holding its status embed. */
export interface StatusMessageStore {
  get(serverId: string, channelId: string): Promise<string | null>;
  set(record: PersistedStatusMessage): Promise<void>;
}

/** MongoDB-backed store using the indexed `status_messages` collection. */
export class MongoStatusMessageStore implements StatusMessageStore {
  async get(serverId: string, channelId: string): Promise<string | null> {
    const doc = await StatusMessageModel.findOne({ serverId, channelId })
      .select({ messageId: 1 })
      .lean()
      .exec();
    return doc?.messageId ?? null;
  }

  async set(record: PersistedStatusMessage): Promise<void> {
    await StatusMessageModel.updateOne(
      { serverId: record.serverId, channelId: record.channelId },
      { $set: { messageId: record.messageId, updatedAt: new Date() } },
      { upsert: true },
    ).exec();
  }
}
