import mongoose, { Schema, type Model } from 'mongoose';
import {
  DISCORD_ID_ERROR,
  DISCORD_ID_REGEX,
  PLAYFAB_ID_ERROR,
  PLAYFAB_ID_REGEX,
} from './shared.js';

export const LINK_SOURCES = ['self-verify', 'onboarding', 'admin'] as const;
export type LinkSource = (typeof LINK_SOURCES)[number];

/**
 * Dedicated PlayFab ID <-> Discord ID identity mapping.
 * Hard invariant: PlayFab IDs (14-16 hex chars, normalized uppercase) live strictly in `playFabId`;
 * Discord snowflakes (17-20 digits) live strictly in `discordId`.
 */
export interface PlayerLink {
  playFabId: string;
  discordId: string;
  /** Optional cached Discord username/tag for lookup and audit display. */
  discordUsername?: string;
  /** Lowercased, trimmed `discordUsername` for deterministic case-insensitive lookup. */
  discordUsernameKey?: string;
  linkedBy: LinkSource;
  /** Optional Discord snowflake of the senior admin/owner who performed the bind. */
  linkedByDiscordId?: string;
  linkedAt: Date;
  updatedAt: Date;
}

export function normalizePlayFabId(value: string): string {
  return value.trim().toUpperCase();
}

export function normalizeDiscordUsernameKey(value: string): string {
  return value.trim().replace(/^@+/, '').toLowerCase();
}

const playerLinkSchema = new Schema<PlayerLink>(
  {
    playFabId: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      match: [PLAYFAB_ID_REGEX, PLAYFAB_ID_ERROR],
    },
    discordId: {
      type: String,
      required: true,
      trim: true,
      match: [DISCORD_ID_REGEX, DISCORD_ID_ERROR],
    },
    discordUsername: {
      type: String,
      trim: true,
      minlength: 1,
    },
    discordUsernameKey: {
      type: String,
      trim: true,
      lowercase: true,
      minlength: 1,
    },
    linkedBy: {
      type: String,
      enum: LINK_SOURCES,
      required: true,
    },
    linkedByDiscordId: {
      type: String,
      trim: true,
      match: [DISCORD_ID_REGEX, DISCORD_ID_ERROR],
    },
    linkedAt: {
      type: Date,
      required: true,
      default: () => new Date(),
    },
    updatedAt: {
      type: Date,
      required: true,
      default: () => new Date(),
    },
  },
  {
    collection: 'player_links',
    versionKey: false,
  },
);

playerLinkSchema.pre('validate', function syncNormalizedFields() {
  if (typeof this.playFabId === 'string') {
    this.playFabId = normalizePlayFabId(this.playFabId);
  }
  if (typeof this.discordUsername === 'string') {
    const trimmed = this.discordUsername.trim();
    if (trimmed.length > 0) {
      this.discordUsername = trimmed;
      this.discordUsernameKey = normalizeDiscordUsernameKey(trimmed);
    } else {
      this.discordUsername = undefined;
      this.discordUsernameKey = undefined;
    }
  } else {
    this.discordUsernameKey = undefined;
  }
});

playerLinkSchema.index({ playFabId: 1 }, { unique: true });
playerLinkSchema.index({ discordId: 1 }, { unique: true });
playerLinkSchema.index({ discordUsernameKey: 1 }, { sparse: true });

export const PlayerLinkModel: Model<PlayerLink> =
  (mongoose.models.PlayerLink as Model<PlayerLink> | undefined) ??
  mongoose.model<PlayerLink>('PlayerLink', playerLinkSchema);
