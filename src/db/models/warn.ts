import mongoose, { Schema, type Model } from 'mongoose';
import { adminIdentitySchema, type AdminIdentity } from './shared.js';

export interface Warn {
  playFabId: string;
  playerName: string;
  serverId: string;
  reason?: string;
  admin: AdminIdentity;
  createdAt: Date;
  /** TTL expiry timestamp: MongoDB automatically purges expired warns. */
  expiresAt: Date;
}

const warnSchema = new Schema<Warn>(
  {
    playFabId: { type: String, required: true, trim: true, minlength: 1 },
    playerName: { type: String, required: true, trim: true, minlength: 1 },
    serverId: { type: String, required: true, trim: true, minlength: 1 },
    reason: { type: String, trim: true },
    admin: { type: adminIdentitySchema, required: true },
    createdAt: { type: Date, required: true, default: () => new Date() },
    expiresAt: { type: Date, required: true },
  },
  {
    collection: 'warns',
    versionKey: false,
  },
);

warnSchema.index({ playFabId: 1, createdAt: -1 });
warnSchema.index({ serverId: 1, createdAt: -1 });
warnSchema.index({ 'admin.playFabId': 1, createdAt: -1 });
warnSchema.index({ 'admin.discordId': 1, createdAt: -1 });
warnSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const WarnModel: Model<Warn> =
  (mongoose.models.Warn as Model<Warn> | undefined) ?? mongoose.model<Warn>('Warn', warnSchema);
