import mongoose, { Schema, type Model } from 'mongoose';
import { PLAYFAB_ID_ERROR, PLAYFAB_ID_REGEX, UTC_DATE_KEY_REGEX } from './shared.js';

export interface AdminActivity {
  playFabId: string;
  adminName: string;
  serverId: string;
  /** UTC day bucket in YYYY-MM-DD format; midnight-crossing sessions split across day buckets. */
  date: string;
  startedAt: Date;
  endedAt?: Date;
  durationSeconds: number;
}

const adminActivitySchema = new Schema<AdminActivity>(
  {
    playFabId: {
      type: String,
      required: true,
      trim: true,
      match: [PLAYFAB_ID_REGEX, PLAYFAB_ID_ERROR],
    },
    adminName: { type: String, required: true, trim: true, minlength: 1 },
    serverId: { type: String, required: true, trim: true, minlength: 1 },
    date: {
      type: String,
      required: true,
      match: [UTC_DATE_KEY_REGEX, 'date must be YYYY-MM-DD (UTC)'],
    },
    startedAt: { type: Date, required: true },
    endedAt: { type: Date },
    durationSeconds: {
      type: Number,
      required: true,
      default: 0,
      min: [0, 'durationSeconds cannot be negative'],
    },
  },
  {
    collection: 'admin_activity',
    versionKey: false,
  },
);

// Prevents double-counting sessions on write retries or M7 re-imports.
adminActivitySchema.index({ playFabId: 1, serverId: 1, date: 1, startedAt: 1 }, { unique: true });
adminActivitySchema.index({ playFabId: 1, serverId: 1, date: -1 });
adminActivitySchema.index({ serverId: 1, date: -1 });
adminActivitySchema.index({ date: -1 });
// A normal index includes null/missing endedAt values used by startup recovery.
adminActivitySchema.index({ endedAt: 1 });

export const AdminActivityModel: Model<AdminActivity> =
  (mongoose.models.AdminActivity as Model<AdminActivity> | undefined) ??
  mongoose.model<AdminActivity>('AdminActivity', adminActivitySchema);
