import mongoose, { Schema, type Model } from 'mongoose';
import { PLAYFAB_ID_ERROR, PLAYFAB_ID_REGEX, platformIdSchema, type PlatformId } from './shared.js';

export interface PlayerCache {
  /** Canonical PlayFab ID; required non-empty so failed lookups can never poison the cache. */
  playFabId: string;
  steamId?: string;
  /** Last known display name; required non-empty. */
  name: string;
  avatarUrl?: string;
  previousNames: string[];
  platformIds: PlatformId[];
  updatedAt: Date;
  /** TTL expiry timestamp: stale cache entries are purged automatically by MongoDB. */
  expiresAt: Date;
}

const playerCacheSchema = new Schema<PlayerCache>(
  {
    playFabId: {
      type: String,
      required: true,
      trim: true,
      match: [PLAYFAB_ID_REGEX, PLAYFAB_ID_ERROR],
    },
    steamId: { type: String, trim: true, minlength: 1 },
    name: { type: String, required: true, trim: true, minlength: 1 },
    avatarUrl: {
      type: String,
      trim: true,
      match: [/^https:\/\//, 'avatarUrl must use HTTPS'],
    },
    previousNames: { type: [String], default: [] },
    platformIds: { type: [platformIdSchema], default: [] },
    updatedAt: { type: Date, required: true, default: () => new Date() },
    expiresAt: { type: Date, required: true },
  },
  {
    collection: 'player_cache',
    versionKey: false,
  },
);

playerCacheSchema.index({ playFabId: 1 }, { unique: true });
playerCacheSchema.index({ steamId: 1 }, { sparse: true });
playerCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const PlayerCacheModel: Model<PlayerCache> =
  (mongoose.models.PlayerCache as Model<PlayerCache> | undefined) ??
  mongoose.model<PlayerCache>('PlayerCache', playerCacheSchema);
