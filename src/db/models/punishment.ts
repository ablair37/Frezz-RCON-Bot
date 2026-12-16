import mongoose, { Schema, type Model } from 'mongoose';
import {
  PLAYFAB_ID_ERROR,
  PLAYFAB_ID_REGEX,
  PUNISHMENT_TYPES,
  adminIdentitySchema,
  platformIdSchema,
  type AdminIdentity,
  type PlatformId,
  type PunishmentType,
} from './shared.js';

export interface Punishment {
  /** Target player's PlayFab ID (canonical player key). */
  playFabId: string;
  /** Optional for legacy M7 imported rows that omitted `player`. */
  playerName?: string;
  platformIds: PlatformId[];
  /** Stable server id from config, or "GLOBAL" for global punishments. */
  serverId: string;
  serverName?: string;
  type: PunishmentType;
  /** Duration in minutes; 0 means permanent; omitted for untimed actions (kick/kill/unban). */
  durationMinutes?: number;
  reason?: string;
  admin: AdminIdentity;
  date: Date;
  /** Optional original ObjectId string from the legacy Schweppes `logs` collection for idempotent import. */
  legacyId?: string;
  /** Optional idempotency key for deduplicating retries and bot-issued echo events. */
  idempotencyKey?: string;
  /**
   * GLOBAL rows only: the server ids where the RCON command was confirmed. Absent on legacy
   * GLOBAL rows (treated as applied everywhere) and on per-server rows.
   */
  appliedServerIds?: string[];
  /**
   * True until the AdminAction count commits; false until its best-effort report is claimed.
   * The count and true-to-false transition share a transaction. Absent (including legacy and
   * imported rows) means already handled. Retries must use the same idempotency key.
   */
  adminActionPending?: boolean;
}

const punishmentSchema = new Schema<Punishment>(
  {
    playFabId: {
      type: String,
      required: true,
      trim: true,
      match: [PLAYFAB_ID_REGEX, PLAYFAB_ID_ERROR],
    },
    playerName: { type: String, trim: true },
    platformIds: { type: [platformIdSchema], default: [] },
    serverId: { type: String, required: true, trim: true, minlength: 1 },
    serverName: { type: String, trim: true },
    type: { type: String, enum: PUNISHMENT_TYPES, required: true, trim: true, lowercase: true },
    durationMinutes: {
      type: Number,
      min: [0, 'durationMinutes cannot be negative (0 = permanent)'],
      validate: {
        validator: (value: number | undefined) => value === undefined || Number.isInteger(value),
        message: 'durationMinutes must be an integer',
      },
    },
    reason: { type: String, trim: true },
    admin: { type: adminIdentitySchema, required: true },
    date: { type: Date, required: true, default: () => new Date() },
    legacyId: { type: String, trim: true },
    idempotencyKey: { type: String, trim: true },
    appliedServerIds: { type: [String], default: undefined },
    adminActionPending: { type: Boolean },
  },
  {
    collection: 'punishments',
    versionKey: false,
  },
);

// Player history & rolling-window ban-limit / wanted-feed queries.
punishmentSchema.index({ playFabId: 1, date: -1 });
punishmentSchema.index({ playFabId: 1, type: 1, date: -1 });
// Admin history queries (both in-game PlayFab and Discord snowflake attribution).
punishmentSchema.index({ 'admin.playFabId': 1, date: -1 });
punishmentSchema.index({ 'admin.discordId': 1, date: -1 });
// Ban appeal lookup by in-game name; case-insensitive, so queries must use this collation.
punishmentSchema.index({ playerName: 1, date: -1 }, { collation: { locale: 'en', strength: 2 } });
// Per-server audit & global timeline.
punishmentSchema.index({ serverId: 1, date: -1 });
punishmentSchema.index({ date: -1 });
// Idempotent M7 import from legacy Mongo logs.
punishmentSchema.index({ legacyId: 1 }, { unique: true, sparse: true });
// Idempotent moderation event recording (retries / bot echo suppression).
punishmentSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });

export const PunishmentModel: Model<Punishment> =
  (mongoose.models.Punishment as Model<Punishment> | undefined) ??
  mongoose.model<Punishment>('Punishment', punishmentSchema);
