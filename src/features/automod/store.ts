import mongoose, { Schema, type Model } from 'mongoose';
import { InfractionModel, type Infraction, type InfractionSource } from '../../db/models/index.js';

/** One editable banned-word entry. A trailing `*` matches any word starting with it. */
export interface AutomodWord {
  word: string;
  addedBy?: string;
  createdAt: Date;
}

const automodWordSchema = new Schema<AutomodWord>(
  {
    word: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      minlength: 1,
      maxlength: 64,
    },
    addedBy: { type: String, trim: true },
    createdAt: { type: Date, required: true, default: () => new Date() },
  },
  { collection: 'automod_words', versionKey: false },
);
automodWordSchema.index({ word: 1 }, { unique: true });

export const AutomodWordModel: Model<AutomodWord> =
  (mongoose.models.AutomodWord as Model<AutomodWord> | undefined) ??
  mongoose.model<AutomodWord>('AutomodWord', automodWordSchema);

/** The editable word list. */
export interface WordListStore {
  list(): Promise<string[]>;
  /** Returns false when the word was already there. */
  add(word: string, addedBy?: string): Promise<boolean>;
  /** Returns false when the word wasn't there. */
  remove(word: string): Promise<boolean>;
}

export function normalizeWordEntry(word: string): string {
  return word.replace(/\s+/g, ' ').trim().toLowerCase();
}

export class MongoWordListStore implements WordListStore {
  async list(): Promise<string[]> {
    const rows = await AutomodWordModel.find({}, { word: 1, _id: 0 })
      .sort({ word: 1 })
      .lean()
      .exec();
    return rows.map((row) => row.word);
  }

  async add(word: string, addedBy?: string): Promise<boolean> {
    const normalized = normalizeWordEntry(word);
    if (!normalized) return false;
    try {
      const result = await AutomodWordModel.updateOne(
        { word: normalized },
        {
          $setOnInsert: {
            word: normalized,
            createdAt: new Date(),
            ...(addedBy ? { addedBy } : {}),
          },
        },
        { upsert: true },
      ).exec();
      return result.upsertedCount > 0;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 11000)
        return false;
      throw error;
    }
  }

  async remove(word: string): Promise<boolean> {
    const result = await AutomodWordModel.deleteOne({ word: normalizeWordEntry(word) }).exec();
    return result.deletedCount > 0;
  }
}

export interface NewInfraction {
  playFabId: string;
  playerName: string;
  serverId: string;
  source: Exclude<InfractionSource, 'legacy'>;
  matchedWords: string[];
  actionTaken?: string;
  createdAt: Date;
  expiresAt: Date;
}

/** Infraction history with decay: only infractions not yet expired count. */
export interface InfractionStore {
  record(infraction: NewInfraction): Promise<void>;
  /** Sum of active (unexpired) infractions for the player across all servers. */
  countActive(playFabId: string, now: Date, decayDays: number): Promise<number>;
}

export class MongoInfractionStore implements InfractionStore {
  async record(infraction: NewInfraction): Promise<void> {
    await InfractionModel.create({ ...infraction, count: 1, legacy: false });
  }

  async countActive(playFabId: string, now: Date, decayDays: number): Promise<number> {
    const cutoff = new Date(now.getTime() - decayDays * 86_400_000);
    // Legacy imports keep the source casing of the ID, so match it case-insensitively.
    const id = playFabId.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rows = await InfractionModel.aggregate<{ total: number }>([
      {
        $match: {
          playFabId: { $regex: `^${id}$`, $options: 'i' },
          $or: [
            { expiresAt: { $gt: now } },
            // Legacy imports without an expiry decay by age.
            { expiresAt: { $exists: false }, createdAt: { $gt: cutoff } },
          ],
        },
      },
      { $group: { _id: null, total: { $sum: '$count' } } },
    ]).exec();
    return rows[0]?.total ?? 0;
  }

  /** Read-only: all-time weighted total and the newest rows, for player profiles. */
  async summarizeForPlayer(playFabId: string, limit: number): Promise<InfractionSummary> {
    const id = playFabId.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = { playFabId: { $regex: `^${id}$`, $options: 'i' } };
    const [rows, latest] = await Promise.all([
      InfractionModel.aggregate<{ total: number }>([
        { $match: match },
        { $group: { _id: null, total: { $sum: '$count' } } },
      ]).exec(),
      InfractionModel.find(match, { _id: 0 })
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit)
        .lean()
        .exec(),
    ]);
    return {
      total: rows[0]?.total ?? 0,
      latest,
    };
  }
}

export interface InfractionSummary {
  /** Weighted count of every stored infraction, including legacy imports. */
  total: number;
  latest: Infraction[];
}
