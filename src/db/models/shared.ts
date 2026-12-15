import { Schema } from 'mongoose';

export const PLATFORM_TYPES = ['playfab', 'steam', 'epic', 'xbox', 'psn', 'unknown'] as const;
export type PlatformType = (typeof PLATFORM_TYPES)[number];

export interface PlatformId {
  platform: PlatformType;
  id: string;
}

/**
 * PlayFab IDs are 14-16 hexadecimal characters (includes 15-char legacy IDs without a
 * leading zero such as `909275ECE8FEDDB` as well as 16-char IDs like `8DB047B901A3A6D0`).
 * Length 14-16 naturally rejects all 17-20 digit Discord snowflakes.
 */
export const PLAYFAB_ID_REGEX = /^[0-9A-F]{14,16}$/i;
export const PLAYFAB_ID_ERROR =
  'playFabId must be a 14-16 character hexadecimal PlayFab ID (never a Discord snowflake)';

/** Discord snowflake validator (17-20 decimal digits). */
export const DISCORD_ID_REGEX = /^\d{17,20}$/;
export const DISCORD_ID_ERROR = 'discordId must be a 17-20 digit Discord snowflake';

export function isValidPlayFabId(value: string): boolean {
  return PLAYFAB_ID_REGEX.test(value.trim());
}

export function isValidDiscordId(value: string): boolean {
  return DISCORD_ID_REGEX.test(value.trim());
}

export const platformIdSchema = new Schema<PlatformId>(
  {
    platform: { type: String, enum: PLATFORM_TYPES, required: true, trim: true, lowercase: true },
    id: { type: String, required: true, trim: true, minlength: 1 },
  },
  { _id: false },
);

export const ADMIN_SOURCES = [
  'discord',
  'ingame',
  'console',
  'automod',
  'system',
  'unknown',
] as const;
export type AdminSource = (typeof ADMIN_SOURCES)[number];

/**
 * Structured admin attribution.
 * Hard rule: Discord IDs live strictly in `discordId` and PlayFab IDs in `playFabId` —
 * never store a Discord snowflake in `playFabId`.
 * Linked accounts may populate both fields, but each source requires its own identifier:
 * - `discord` requires `discordId`
 * - `ingame` and `console` require `playFabId`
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
    playFabId: {
      type: String,
      trim: true,
      required: [
        function (this: AdminIdentity): boolean {
          return this.source === 'ingame' || this.source === 'console';
        },
        'playFabId is required when admin source is "ingame" or "console"',
      ],
      match: [PLAYFAB_ID_REGEX, PLAYFAB_ID_ERROR],
    },
    discordId: {
      type: String,
      trim: true,
      required: [
        function (this: AdminIdentity): boolean {
          return this.source === 'discord';
        },
        'discordId is required when admin source is "discord"',
      ],
      match: [DISCORD_ID_REGEX, DISCORD_ID_ERROR],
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
