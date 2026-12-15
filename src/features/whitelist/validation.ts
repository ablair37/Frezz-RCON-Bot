import {
  ADMIN_SOURCES,
  isValidDiscordId,
  isValidPlayFabId,
  type AdminIdentity,
} from '../../db/index.js';
import { WhitelistValidationError } from './types.js';

export const DEFAULT_KICK_REASON = 'Not on the whitelist';
const MAX_RCON_REASON_LENGTH = 120;

/** Canonical upper-case PlayFab ID. Does not validate; use `validatePlayFabId` before storing/kicking. */
export function normalizePlayFabId(value: string): string {
  return value.trim().toUpperCase();
}

/**
 * Validates and normalizes a PlayFab ID. Discord snowflakes are rejected explicitly so a
 * Discord ID can never be stored or kicked as a PlayFab ID.
 */
export function validatePlayFabId(value: string): string {
  const id = normalizePlayFabId(value);
  if (isValidDiscordId(id)) {
    throw new WhitelistValidationError('Discord IDs cannot be used as PlayFab IDs.');
  }
  if (!isValidPlayFabId(id)) {
    throw new WhitelistValidationError('PlayFab ID must be 14-16 hexadecimal characters.');
  }
  return id;
}

/** Validates structured admin attribution while keeping Discord and PlayFab IDs in their own fields. */
export function validateAdminIdentity(identity: AdminIdentity): AdminIdentity {
  if (!ADMIN_SOURCES.includes(identity.source)) {
    throw new WhitelistValidationError('Unknown admin source.');
  }
  const name = identity.name.trim();
  if (!name) {
    throw new WhitelistValidationError('Admin name is required.');
  }

  const clean: AdminIdentity = { source: identity.source, name };

  if (identity.playFabId !== undefined) {
    const playFabId = normalizePlayFabId(identity.playFabId);
    if (isValidDiscordId(playFabId)) {
      throw new WhitelistValidationError('Discord IDs cannot be stored in playFabId.');
    }
    if (!isValidPlayFabId(playFabId)) {
      throw new WhitelistValidationError('Admin PlayFab ID must be 14-16 hexadecimal characters.');
    }
    clean.playFabId = playFabId;
  }

  if (identity.discordId !== undefined) {
    const discordId = identity.discordId.trim();
    if (!isValidDiscordId(discordId)) {
      throw new WhitelistValidationError(
        'Admin discordId must be a 17-20 digit Discord snowflake.',
      );
    }
    clean.discordId = discordId;
  }

  if (identity.source === 'discord' && clean.discordId === undefined) {
    throw new WhitelistValidationError('Discord admins require discordId.');
  }
  if (
    (identity.source === 'ingame' || identity.source === 'console') &&
    clean.playFabId === undefined
  ) {
    throw new WhitelistValidationError('In-game/console admins require playFabId.');
  }

  return clean;
}

/** Builds a Discord-sourced admin identity without ever placing the snowflake in `playFabId`. */
export function adminIdentityFromDiscordUser(user: {
  id: string;
  username?: string | null;
}): AdminIdentity {
  const discordId = user.id.trim();
  if (!isValidDiscordId(discordId)) {
    throw new WhitelistValidationError('Invalid Discord user ID.');
  }
  const name = user.username?.trim() || 'Unknown';
  return validateAdminIdentity({ source: 'discord', name, discordId });
}

/** Removes control characters and newlines from free text placed in a single RCON command. */
export function sanitizeRconText(value: string, maxLength = MAX_RCON_REASON_LENGTH): string {
  let cleaned = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : char;
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, maxLength).trim();
}

/** Builds `kick <PlayFab ID> [reason]` using a validated ID and sanitized single-line reason. */
export function buildKickCommand(playFabId: string, reason?: string): string {
  const id = validatePlayFabId(playFabId);
  const rawReason = reason === undefined ? DEFAULT_KICK_REASON : reason;
  const safeReason = sanitizeRconText(rawReason);
  return safeReason ? `kick ${id} ${safeReason}` : `kick ${id}`;
}

const KICK_FAILURE_RE =
  /\b(unknown\s+command|invalid|failed|error|not\s+connected|not\s+found|no\s+such|no\s+player)\b/i;

/** True when a Mordhau RCON reply indicates the kick did not happen. */
export function isKickFailureResponse(response: string): boolean {
  const trimmed = response.trim();
  if (!trimmed) return false;
  return KICK_FAILURE_RE.test(trimmed);
}
