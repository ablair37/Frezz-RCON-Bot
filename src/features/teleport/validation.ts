import { escapeDiscordText as escapeModerationText } from '../moderation/report.js';
import { isValidDiscordId, isValidPlayFabId, type Coordinates } from '../../db/index.js';
import { TeleportValidationError } from './types.js';

export const MAX_MAP_LENGTH = 100;
export const MAX_NAME_LENGTH = 80;
export const MAX_ALIAS_LENGTH = 80;
export const MAX_ALIASES = 25;
export const MAX_COORD_ABS = 1_000_000_000;

const CONTROL_CHAR_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const COORD_TOKEN_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const FAILURE_RESPONSE_RE =
  /\b(?:not connected|failed|error|invalid|unknown command|not found|unable to|could not|cannot|no player|does not exist)\b/i;

/** Canonical case-insensitive lookup key; preserves spaces and dots. */
export function normalizeTeleportKey(value: string): string {
  return value.trim().toLowerCase();
}

function validateLabel(raw: string, kind: string, maxLength: number): string {
  if (typeof raw !== 'string') {
    throw new TeleportValidationError(`${kind} must be a string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new TeleportValidationError(`${kind} is required.`);
  }
  if (trimmed.length > maxLength) {
    throw new TeleportValidationError(`${kind} must be ${maxLength} characters or fewer.`);
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new TeleportValidationError(`${kind} cannot contain control characters.`);
  }
  return trimmed;
}

/** Validates a map name, preserving spaces, dots, and display casing. */
export function validateMapName(raw: string): string {
  return validateLabel(raw, 'Map name', MAX_MAP_LENGTH);
}

/** Validates a teleport location name, preserving spaces, dots, and display casing. */
export function validateLocationName(raw: string): string {
  return validateLabel(raw, 'Location name', MAX_NAME_LENGTH);
}

/**
 * Parses `|`-separated or array alias input, rejecting control chars and deduplicating
 * case-insensitively while preserving the first-seen display casing.
 */
export function parseAliasesInput(raw: string | readonly string[] | undefined): string[] {
  if (raw === undefined) {
    return [];
  }

  const entries = typeof raw === 'string' ? raw.split('|') : raw;
  const aliases: string[] = [];
  const seenKeys = new Set<string>();

  for (const entry of entries) {
    if (typeof entry !== 'string') {
      throw new TeleportValidationError('Each alias must be a string.');
    }
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.length > MAX_ALIAS_LENGTH) {
      throw new TeleportValidationError(
        `Alias "${trimmed.slice(0, 20)}..." must be ${MAX_ALIAS_LENGTH} characters or fewer.`,
      );
    }
    if (CONTROL_CHAR_RE.test(trimmed)) {
      throw new TeleportValidationError('Aliases cannot contain control characters.');
    }
    const key = normalizeTeleportKey(trimmed);
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    aliases.push(trimmed);
  }

  if (aliases.length > MAX_ALIASES) {
    throw new TeleportValidationError(`At most ${MAX_ALIASES} aliases are allowed per location.`);
  }

  return aliases;
}

/** Validates aliases and rejects any alias that matches the location's own name. */
export function validateAliasesAgainstName(name: string, aliases: readonly string[]): string[] {
  const cleanName = validateLocationName(name);
  const nameKey = normalizeTeleportKey(cleanName);
  const parsed = parseAliasesInput(aliases);
  for (const alias of parsed) {
    if (normalizeTeleportKey(alias) === nameKey) {
      throw new TeleportValidationError(`Alias "${alias}" cannot match the location name.`);
    }
  }
  return parsed;
}

function validateCoordinateValue(value: number, axis: 'x' | 'y' | 'z'): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TeleportValidationError(`Coordinate ${axis.toUpperCase()} must be a finite number.`);
  }
  if (Math.abs(value) > MAX_COORD_ABS) {
    throw new TeleportValidationError(
      `Coordinate ${axis.toUpperCase()} must be between -${MAX_COORD_ABS} and ${MAX_COORD_ABS}.`,
    );
  }
  return Object.is(value, -0) ? 0 : value;
}

/** Validates finite floating-point coordinates while preserving decimal precision. */
export function validateCoordinates(coords: Coordinates): Coordinates {
  if (!coords || typeof coords !== 'object') {
    throw new TeleportValidationError('Coordinates are required.');
  }
  return {
    x: validateCoordinateValue(coords.x, 'x'),
    y: validateCoordinateValue(coords.y, 'y'),
    z: validateCoordinateValue(coords.z, 'z'),
  };
}

/** Parses a strict finite decimal coordinate token (`12.5`, `-40`, `.5`), returning `null` if invalid. */
export function parseCoordinateToken(token: string): number | null {
  const trimmed = token.trim();
  if (!COORD_TOKEN_RE.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || Math.abs(value) > MAX_COORD_ABS) {
    return null;
  }
  return Object.is(value, -0) ? 0 : value;
}

/** Formats a coordinate number without `-0`. */
export function formatCoordinate(n: number): string {
  return String(Object.is(n, -0) ? 0 : n);
}

/** Formats coordinates for Discord and in-game messages (`X=..., Y=..., Z=...`). */
export function formatCoordinates(coords: Coordinates): string {
  return `X=${formatCoordinate(coords.x)}, Y=${formatCoordinate(coords.y)}, Z=${formatCoordinate(coords.z)}`;
}

/** Valid SteamID64 range for public individual desktop accounts (`0x0110000100000000`..`0x01100001FFFFFFFF`). */
const STEAM_ID64_MIN = 76561197960265728n;
const STEAM_ID64_MAX = 76561202255233023n;
const STEAM_ID64_RE = /^7656\d{13}$/;

function isValidSteamId64(value: string): boolean {
  if (!STEAM_ID64_RE.test(value)) {
    return false;
  }
  const numeric = BigInt(value);
  return numeric >= STEAM_ID64_MIN && numeric <= STEAM_ID64_MAX;
}

/** Validates a PlayFab ID or individual SteamID64, rejecting Discord snowflakes and out-of-range IDs. */
export function normalizePlayFabId(raw: string): string {
  if (typeof raw !== 'string') {
    throw new TeleportValidationError('PlayFab ID must be a string.');
  }
  const trimmed = raw.trim();
  if (isValidSteamId64(trimmed)) return trimmed;
  if (isValidDiscordId(trimmed)) {
    throw new TeleportValidationError('Discord IDs cannot be used as PlayFab IDs.');
  }
  if (!isValidPlayFabId(trimmed)) {
    throw new TeleportValidationError('PlayFab ID must be 14-16 hexadecimal characters.');
  }
  return trimmed.toUpperCase();
}

/** Builds a Mordhau `teleportplayer` RCON command with validated PlayFab ID and float coordinates. */
export function buildTeleportCommand(playFabId: string, coords: Coordinates): string {
  const id = normalizePlayFabId(playFabId);
  const c = validateCoordinates(coords);
  return `teleportplayer ${id} x=${formatCoordinate(c.x)},y=${formatCoordinate(c.y)},z=${formatCoordinate(c.z)}`;
}

/** Returns true when a Mordhau RCON reply indicates the teleport failed. */
export function isTeleportFailureResponse(response: string): boolean {
  const trimmed = response.trim();
  if (!trimmed) {
    return false;
  }
  return FAILURE_RESPONSE_RE.test(trimmed);
}

/** Strips control characters and collapses whitespace for RCON `say` replies. */
export function sanitizeRconText(value: string): string {
  return value.replace(CONTROL_CHARS_GLOBAL_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** Escapes Discord markdown and neutralizes `@everyone`/`@here` and `<@...>` mentions. */
export function escapeDiscordText(value: string): string {
  return escapeModerationText(value.replace(/\r?\n/g, ' '));
}
