import { Schema } from 'mongoose';

export const PLATFORM_TYPES = ['playfab', 'steam', 'epic', 'xbox', 'psn', 'unknown'] as const;
export type PlatformType = (typeof PLATFORM_TYPES)[number];

export interface PlatformId {
  platform: PlatformType;
  id: string;
}

export const platformIdSchema = new Schema<PlatformId>(
  {
    platform: { type: String, enum: PLATFORM_TYPES, required: true },
    id: { type: String, required: true, trim: true, minlength: 1 },
  },
  { _id: false },
);

export const ADMIN_SOURCES = ['discord', 'ingame', 'automod', 'system'] as const;
export type AdminSource = (typeof ADMIN_SOURCES)[number];

/**
 * Structured admin attribution.
 * Hard rule: Discord IDs live strictly in `discordId` and PlayFab IDs in `playFabId` —
 * never store a Discord snowflake in `playFabId`.
 */
export interface AdminIdentity {
  source: AdminSource;
  name: string;
  playFabId?: string;
  discordId?: string;
}

export const adminIdentitySchema = new Schema<AdminIdentity>(
  {
    source: { type: String, enum: ADMIN_SOURCES, required: true },
    name: { type: String, required: true, trim: true, minlength: 1 },
    playFabId: { type: String, trim: true, minlength: 1 },
    discordId: {
      type: String,
      trim: true,
      match: [/^\d{17,20}$/, 'discordId must be a 17-20 digit Discord snowflake'],
    },
  },
  { _id: false },
);

export const PUNISHMENT_TYPES = [
  'ban',
  'kick',
  'mute',
  'unban',
  'unmute',
  'kill',
  'rename',
  'say',
  'warn',
  'globalban',
  'globalmute',
  'globalunban',
  'globalunmute',
] as const;

export type PunishmentType = (typeof PUNISHMENT_TYPES)[number];

/** YYYY-MM-DD UTC date key validator. */
export const UTC_DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
