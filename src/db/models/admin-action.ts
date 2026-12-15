import mongoose, { Schema, type Model } from 'mongoose';
import {
  ADMIN_SOURCES,
  DISCORD_ID_ERROR,
  DISCORD_ID_REGEX,
  PLAYFAB_ID_ERROR,
  PLAYFAB_ID_REGEX,
  UTC_DATE_KEY_REGEX,
  type AdminSource,
} from './shared.js';

export interface AdminAction {
  serverId: string;
  /** Stable attribution key, e.g. "playfab:<id>" or "discord:<id>" (never unsanitized embed text). */
  adminKey: string;
  adminName: string;
  playFabId?: string;
  discordId?: string;
  /** Original execution source when known (discord/ingame/console/automod/system). */
  source?: AdminSource;
  command: string;
  /** UTC day bucket in YYYY-MM-DD format. */
  date: string;
  count: number;
  /** Most recent raw input/command for audited one-off commands such as `/rcon`. */
  lastCommand?: string;
  /** Timestamp of the most recent audited invocation. */
  lastTimestamp?: Date;
  /** Whether the most recent audited invocation succeeded. */
  lastSuccess?: boolean;
  /** Error/denial reason from the most recent audited invocation, if it failed. */
  lastError?: string;
}

const adminActionSchema = new Schema<AdminAction>(
  {
    serverId: { type: String, required: true, trim: true, minlength: 1 },
    adminKey: { type: String, required: true, trim: true, minlength: 1 },
    adminName: { type: String, required: true, trim: true, minlength: 1 },
    playFabId: {
      type: String,
      trim: true,
      match: [PLAYFAB_ID_REGEX, PLAYFAB_ID_ERROR],
    },
    discordId: {
      type: String,
      trim: true,
      match: [DISCORD_ID_REGEX, DISCORD_ID_ERROR],
    },
    source: { type: String, enum: ADMIN_SOURCES },
    command: { type: String, required: true, trim: true, lowercase: true, minlength: 1 },
    date: {
      type: String,
      required: true,
      match: [UTC_DATE_KEY_REGEX, 'date must be YYYY-MM-DD (UTC)'],
    },
    count: {
      type: Number,
      required: true,
      default: 0,
      min: [0, 'count cannot be negative'],
    },
    lastCommand: { type: String, trim: true },
    lastTimestamp: { type: Date },
    lastSuccess: { type: Boolean },
    lastError: { type: String, trim: true },
  },
  {
    collection: 'admin_actions',
    versionKey: false,
  },
);

// Atomic $inc key per server/admin/command/day.
adminActionSchema.index({ serverId: 1, adminKey: 1, command: 1, date: 1 }, { unique: true });
// Per-server date-range chart queries.
adminActionSchema.index({ serverId: 1, date: -1 });
// Per-admin date-range queries (canonical key, PlayFab ID, and Discord snowflake).
adminActionSchema.index({ adminKey: 1, date: -1 });
adminActionSchema.index({ playFabId: 1, date: -1 });
adminActionSchema.index({ discordId: 1, date: -1 });
// Cross-server global date-range queries (not covered by serverId-prefixed indexes).
adminActionSchema.index({ date: -1 });

export const AdminActionModel: Model<AdminAction> =
  (mongoose.models.AdminAction as Model<AdminAction> | undefined) ??
  mongoose.model<AdminAction>('AdminAction', adminActionSchema);
