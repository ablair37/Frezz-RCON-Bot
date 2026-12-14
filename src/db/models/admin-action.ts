import mongoose, { Schema, type Model } from 'mongoose';
import { UTC_DATE_KEY_REGEX } from './shared.js';

export interface AdminAction {
  serverId: string;
  /** Stable attribution key, e.g. "playfab:<id>" or "discord:<id>" (never unsanitized embed text). */
  adminKey: string;
  adminName: string;
  playFabId?: string;
  discordId?: string;
  command: string;
  /** UTC day bucket in YYYY-MM-DD format. */
  date: string;
  count: number;
}

const adminActionSchema = new Schema<AdminAction>(
  {
    serverId: { type: String, required: true, trim: true, minlength: 1 },
    adminKey: { type: String, required: true, trim: true, minlength: 1 },
    adminName: { type: String, required: true, trim: true, minlength: 1 },
    playFabId: { type: String, trim: true, minlength: 1 },
    discordId: {
      type: String,
      trim: true,
      match: [/^\d{17,20}$/, 'discordId must be a 17-20 digit Discord snowflake'],
    },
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
  },
  {
    collection: 'admin_actions',
    versionKey: false,
  },
);

adminActionSchema.index({ serverId: 1, adminKey: 1, command: 1, date: 1 }, { unique: true });
adminActionSchema.index({ serverId: 1, date: -1 });
adminActionSchema.index({ adminKey: 1, date: -1 });
adminActionSchema.index({ playFabId: 1, date: -1 });
adminActionSchema.index({ discordId: 1, date: -1 });
adminActionSchema.index({ date: -1 });

export const AdminActionModel: Model<AdminAction> =
  (mongoose.models.AdminAction as Model<AdminAction> | undefined) ??
  mongoose.model<AdminAction>('AdminAction', adminActionSchema);
