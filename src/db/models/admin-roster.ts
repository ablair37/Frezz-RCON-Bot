import mongoose, { Schema, type Model } from 'mongoose';
import {
  DISCORD_ID_ERROR,
  DISCORD_ID_REGEX,
  PLAYFAB_ID_ERROR,
  PLAYFAB_ID_REGEX,
  adminIdentitySchema,
  type AdminIdentity,
} from './shared.js';

/**
 * Durable per-server admin roster entry created or updated after a verified RCON
 * `addadmin`/`removeadmin` command succeeds. PlayFab and Discord identifiers are stored in
 * strictly separate fields: a Discord snowflake never occupies `playFabId`.
 */
export interface AdminRosterEntry {
  playFabId: string;
  serverId: string;
  adminName?: string;
  discordId?: string;
  discordUsername?: string;
  addedBy?: AdminIdentity;
  addedAt: Date;
  updatedAt: Date;
}

const adminRosterSchema = new Schema<AdminRosterEntry>(
  {
    playFabId: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      match: [PLAYFAB_ID_REGEX, PLAYFAB_ID_ERROR],
    },
    serverId: { type: String, required: true, trim: true, minlength: 1 },
    adminName: { type: String, trim: true, minlength: 1 },
    discordId: {
      type: String,
      trim: true,
      match: [DISCORD_ID_REGEX, DISCORD_ID_ERROR],
    },
    discordUsername: { type: String, trim: true, minlength: 1 },
    addedBy: { type: adminIdentitySchema },
    addedAt: { type: Date, required: true, default: () => new Date() },
    updatedAt: { type: Date, required: true, default: () => new Date() },
  },
  {
    collection: 'admin_rosters',
    versionKey: false,
  },
);

adminRosterSchema.index({ playFabId: 1, serverId: 1 }, { unique: true });
adminRosterSchema.index({ serverId: 1 });
adminRosterSchema.index({ discordId: 1 }, { sparse: true });

export const AdminRosterModel: Model<AdminRosterEntry> =
  (mongoose.models.AdminRoster as Model<AdminRosterEntry> | undefined) ??
  mongoose.model<AdminRosterEntry>('AdminRoster', adminRosterSchema);
