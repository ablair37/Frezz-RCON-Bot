import mongoose, { Schema, type Model } from 'mongoose';

export interface WhitelistEntry {
  playFabId: string;
  addedAt: Date;
  addedBy?: string;
}

export interface Whitelist {
  /** Stable server id from config (not server name, so renames never drop the whitelist). */
  serverId: string;
  enabled: boolean;
  players: WhitelistEntry[];
  updatedAt: Date;
}

const whitelistEntrySchema = new Schema<WhitelistEntry>(
  {
    playFabId: { type: String, required: true, trim: true, minlength: 1 },
    addedAt: { type: Date, required: true, default: () => new Date() },
    addedBy: { type: String, trim: true },
  },
  { _id: false },
);

const whitelistSchema = new Schema<Whitelist>(
  {
    serverId: { type: String, required: true, trim: true, minlength: 1 },
    enabled: { type: Boolean, required: true, default: false },
    players: { type: [whitelistEntrySchema], default: [] },
    updatedAt: { type: Date, required: true, default: () => new Date() },
  },
  {
    collection: 'whitelists',
    versionKey: false,
  },
);

whitelistSchema.index({ serverId: 1 }, { unique: true });
whitelistSchema.index({ 'players.playFabId': 1 });

export const WhitelistModel: Model<Whitelist> =
  (mongoose.models.Whitelist as Model<Whitelist> | undefined) ??
  mongoose.model<Whitelist>('Whitelist', whitelistSchema);
