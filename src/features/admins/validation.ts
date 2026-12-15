import {
  DISCORD_ID_ERROR,
  isValidDiscordId,
  isValidPlayFabId,
  PLAYFAB_ID_ERROR,
} from '../../db/index.js';

export type AdminFeatureErrorCode =
  | 'INVALID_PLAYFAB_ID'
  | 'INVALID_DISCORD_ID'
  | 'INVALID_SERVER_ID'
  | 'INVALID_DATE_RANGE'
  | 'INVALID_TIMESTAMP';

export class AdminFeatureError extends Error {
  readonly code: AdminFeatureErrorCode;

  constructor(code: AdminFeatureErrorCode, message: string) {
    super(message);
    this.name = 'AdminFeatureError';
    this.code = code;
  }
}

/** Validates a PlayFab ID (never a Discord snowflake) and returns it normalized uppercase. */
export function requirePlayFabId(value: string): string {
  if (typeof value !== 'string' || !isValidPlayFabId(value)) {
    throw new AdminFeatureError('INVALID_PLAYFAB_ID', PLAYFAB_ID_ERROR);
  }
  return value.trim().toUpperCase();
}

/** Validates an optional Discord user ID; the value stays in the `discordId` field. */
export function optionalDiscordId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !isValidDiscordId(value)) {
    throw new AdminFeatureError('INVALID_DISCORD_ID', DISCORD_ID_ERROR);
  }
  return value.trim();
}

export function requireServerId(value: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AdminFeatureError('INVALID_SERVER_ID', 'serverId must be a non-empty string');
  }
  return value.trim();
}

export function optionalTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function requireValidDate(value: Date, label: string): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new AdminFeatureError('INVALID_TIMESTAMP', `${label} must be a valid Date`);
  }
  return new Date(value.getTime());
}
