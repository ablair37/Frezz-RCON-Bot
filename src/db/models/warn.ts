import mongoose, { Schema, type Model } from 'mongoose';
import {
  PLAYFAB_ID_ERROR,
  PLAYFAB_ID_REGEX,
  adminIdentitySchema,
  type AdminIdentity,
} from './shared.js';

export interface Warn {
  playFabId: string;
  /** Optional on legacy M7 imported rows (`{ id, infractions, expirationDate }`). */
  playerName?: string;
  /** Stable server id from config, or "GLOBAL" for imported legacy rows. */
  serverId: string;
  reason?: string;
  /** Optional on legacy M7 imported rows that did not record per-warn admin attribution. */
  admin?: AdminIdentity;
  /** Weight/count of warns represented by this document (1 for new rows, N for imported legacy aggregates). */
  count: number;
  /** True when imported from the legacy Schweppes `warns` collection. */
  legacy: boolean;
  /** Optional original ObjectId string from the legacy `warns` collection for idempotent import. */
  legacyId?: string;
  createdAt: Date;
  /** TTL expiry timestamp: MongoDB automatically purges expired warns. */
  expiresAt: Date;
}

const warnSchema = new Schema<Warn>(
  {
    playFabId: {
      type: String,
      required: true,
      trim: true,
      match: [PLAYFAB_ID_REGEX, PLAYFAB_ID_ERROR],
    },
    playerName: {
      type: String,
      trim: true,
      minlength: 1,
      required: [
        function (this: Warn): boolean {
          return !this.legacy;
        },
        'playerName is required for non-legacy warns',
      ],
    },
    serverId: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      default: function (this: Warn): string | undefined {
        return this.legacy ? 'GLOBAL' : undefined;
      },
    },
    reason: { type: String, trim: true },
    admin: {
      type: adminIdentitySchema,
      required: [
        function (this: Warn): boolean {
          return !this.legacy;
        },
        'admin is required for non-legacy warns',
      ],
    },
    count: {
      type: Number,
      required: true,
      default: 1,
      min: [1, 'count must be at least 1'],
      validate: {
        validator: (value: number) => Number.isInteger(value),
        message: 'count must be an integer',
      },
    },
    legacy: { type: Boolean, required: true, default: false },
    legacyId: { type: String, trim: true },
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
warnSchema.index({ legacyId: 1 }, { unique: true, sparse: true });

export const WarnModel: Model<Warn> =
  (mongoose.models.Warn as Model<Warn> | undefined) ?? mongoose.model<Warn>('Warn', warnSchema);
