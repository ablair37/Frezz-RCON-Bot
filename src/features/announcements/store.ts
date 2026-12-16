import mongoose, { Schema, type Model } from 'mongoose';
import type { AnnouncementRecord, AnnouncementStore } from './types.js';

interface AnnouncementDoc {
  serverId: string;
  messages: string[];
  updatedAt: Date;
  updatedBy?: string;
}

const announcementSchema = new Schema<AnnouncementDoc>(
  {
    serverId: { type: String, required: true, trim: true },
    messages: { type: [String], required: true, default: [] },
    updatedAt: { type: Date, required: true, default: () => new Date() },
    updatedBy: { type: String, trim: true },
  },
  { collection: 'server_announcements', versionKey: false },
);

announcementSchema.index({ serverId: 1 }, { unique: true });

export const AnnouncementModel: Model<AnnouncementDoc> =
  (mongoose.models.Announcement as Model<AnnouncementDoc> | undefined) ??
  mongoose.model<AnnouncementDoc>('Announcement', announcementSchema);

function cloneRecord(doc: AnnouncementDoc): AnnouncementRecord {
  return {
    serverId: doc.serverId,
    messages: [...doc.messages],
    updatedAt: new Date(doc.updatedAt),
    ...(doc.updatedBy ? { updatedBy: doc.updatedBy } : {}),
  };
}

/** Mongoose persistence store for per-server announcement message lists. */
export class MongoAnnouncementStore implements AnnouncementStore {
  async get(serverId: string): Promise<AnnouncementRecord | null> {
    const doc = await AnnouncementModel.findOne({ serverId }).lean().exec();
    return doc ? cloneRecord(doc) : null;
  }

  async getAll(serverIds: readonly string[]): Promise<Map<string, AnnouncementRecord>> {
    const out = new Map<string, AnnouncementRecord>();
    if (serverIds.length === 0) {
      return out;
    }
    const docs = await AnnouncementModel.find({ serverId: { $in: [...serverIds] } })
      .lean()
      .exec();
    for (const doc of docs) {
      out.set(doc.serverId, cloneRecord(doc));
    }
    return out;
  }

  async save(
    serverId: string,
    messages: readonly string[],
    updatedBy?: string,
  ): Promise<AnnouncementRecord> {
    const now = new Date();
    const update: {
      $set: { messages: string[]; updatedAt: Date; updatedBy?: string };
      $unset?: { updatedBy: 1 };
    } = {
      $set: {
        messages: [...messages],
        updatedAt: now,
        ...(updatedBy ? { updatedBy } : {}),
      },
      ...(!updatedBy ? { $unset: { updatedBy: 1 } } : {}),
    };

    const doc = await AnnouncementModel.findOneAndUpdate({ serverId }, update, {
      upsert: true,
      new: true,
    })
      .lean()
      .exec();

    return doc
      ? cloneRecord(doc)
      : {
          serverId,
          messages: [...messages],
          updatedAt: now,
          ...(updatedBy ? { updatedBy } : {}),
        };
  }
}

/** In-memory store for deterministic unit tests. */
export class InMemoryAnnouncementStore implements AnnouncementStore {
  private readonly records = new Map<string, AnnouncementRecord>();

  get(serverId: string): Promise<AnnouncementRecord | null> {
    const existing = this.records.get(serverId);
    return Promise.resolve(existing ? cloneRecord(existing) : null);
  }

  getAll(serverIds: readonly string[]): Promise<Map<string, AnnouncementRecord>> {
    const out = new Map<string, AnnouncementRecord>();
    for (const serverId of serverIds) {
      const existing = this.records.get(serverId);
      if (existing) {
        out.set(serverId, cloneRecord(existing));
      }
    }
    return Promise.resolve(out);
  }

  save(
    serverId: string,
    messages: readonly string[],
    updatedBy?: string,
  ): Promise<AnnouncementRecord> {
    const record: AnnouncementRecord = {
      serverId,
      messages: [...messages],
      updatedAt: new Date(),
      ...(updatedBy ? { updatedBy } : {}),
    };
    this.records.set(serverId, cloneRecord(record));
    return Promise.resolve(cloneRecord(record));
  }
}
