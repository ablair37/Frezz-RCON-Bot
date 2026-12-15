import mongoose, { Schema, type Model } from 'mongoose';
import { PLAYFAB_ID_ERROR, PLAYFAB_ID_REGEX } from './shared.js';
import { normalizePlayFabId } from './player-link.js';

/**
 * Short-lived, single-use verification code issued in-game to bind a PlayFab ID to a Discord ID.
 */
export interface LinkCode {
  code: string;
  playFabId: string;
  playerName?: string;
  serverId?: string;
  createdAt: Date;
  /** TTL expiry timestamp: MongoDB automatically purges expired codes. */
  expiresAt: Date;
  /** Set atomically when redeemed to enforce single-use semantics. */
  consumedAt?: Date;
}

export const LINK_CODE_REGEX = /^[A-Z0-9-]{6,32}$/;
export const LINK_CODE_ERROR = 'code must be 6-32 uppercase alphanumeric/hyphen characters';

export function normalizeLinkCode(value: string): string {
  return value.trim().toUpperCase();
}

const linkCodeSchema = new Schema<LinkCode>(
  {
    code: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      match: [LINK_CODE_REGEX, LINK_CODE_ERROR],
    },
    playFabId: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      match: [PLAYFAB_ID_REGEX, PLAYFAB_ID_ERROR],
    },
    playerName: {
      type: String,
      trim: true,
      minlength: 1,
    },
    serverId: {
      type: String,
      trim: true,
      minlength: 1,
    },
    createdAt: {
      type: Date,
      required: true,
      default: () => new Date(),
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    consumedAt: {
      type: Date,
    },
  },
  {
    collection: 'link_codes',
    versionKey: false,
  },
);

linkCodeSchema.pre('validate', function syncNormalizedCodeFields() {
  if (typeof this.playFabId === 'string') {
    this.playFabId = normalizePlayFabId(this.playFabId);
  }
  if (typeof this.code === 'string') {
    this.code = normalizeLinkCode(this.code);
  }
});

linkCodeSchema.index({ code: 1 }, { unique: true });
linkCodeSchema.index({ playFabId: 1, consumedAt: 1 });
linkCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const LinkCodeModel: Model<LinkCode> =
  (mongoose.models.LinkCode as Model<LinkCode> | undefined) ??
  mongoose.model<LinkCode>('LinkCode', linkCodeSchema);
