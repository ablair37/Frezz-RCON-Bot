import {
  ADMIN_SOURCES,
  DISCORD_ID_REGEX,
  PLATFORM_TYPES,
  PLAYFAB_ID_REGEX,
  PUNISHMENT_TYPES,
  isValidDiscordId,
  isValidPlayFabId,
  type AdminIdentity,
  type AdminSource,
  type PlatformId,
  type PlatformType,
  type PunishmentType,
} from '../../db/models/index.js';

export { isValidDiscordId, isValidPlayFabId };
import type { PunishmentAction } from '../../rcon/index.js';
import type { AdminInput, AdminResolutionQuery } from './types.js';

export class PunishmentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PunishmentValidationError';
  }
}

/** Valid SteamID64 range for public individual desktop accounts. */
export const STEAM_ID64_MIN = 76561197960265728n;
export const STEAM_ID64_MAX = 76561202255233023n;

export function isValidSteamId64(value: string): boolean {
  const trimmed = value.trim();
  if (!/^\d{17}$/.test(trimmed)) return false;
  const numeric = BigInt(trimmed);
  return numeric >= STEAM_ID64_MIN && numeric <= STEAM_ID64_MAX;
}

/** Validates a PlayFab ID and canonicalizes hex letters to uppercase. */
export function normalizePlayFabId(value: string, label = 'PlayFab ID'): string {
  const trimmed = value.trim();
  if (!PLAYFAB_ID_REGEX.test(trimmed)) {
    if (DISCORD_ID_REGEX.test(trimmed)) {
      throw new PunishmentValidationError(
        `${label} must be a PlayFab ID, not a Discord ID (never store Discord IDs in PlayFab fields)`,
      );
    }
    throw new PunishmentValidationError(
      `${label} must be a 14-16 character hexadecimal PlayFab ID`,
    );
  }
  return trimmed.toUpperCase();
}

export function normalizeDiscordId(value: string, label = 'Discord ID'): string {
  const trimmed = value.trim();
  if (!DISCORD_ID_REGEX.test(trimmed)) {
    throw new PunishmentValidationError(`${label} must be a 17-20 digit Discord snowflake`);
  }
  return trimmed;
}

export function normalizePunishmentType(value: string): PunishmentType {
  const normalized = value.trim().toLowerCase();
  if (!(PUNISHMENT_TYPES as readonly string[]).includes(normalized)) {
    throw new PunishmentValidationError(`Unknown punishment type: "${value}"`);
  }
  return normalized as PunishmentType;
}

export function normalizeDuration(value: number | null | undefined): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new PunishmentValidationError('durationMinutes must be a finite number');
  }
  if (value < 0) {
    throw new PunishmentValidationError('durationMinutes cannot be negative (0 = permanent)');
  }
  if (!Number.isInteger(value)) {
    throw new PunishmentValidationError('durationMinutes must be an integer number of minutes');
  }
  return value;
}

export function normalizeRequiredText(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new PunishmentValidationError(`${label} is required`);
  }
  return trimmed;
}

export function normalizeOptionalText(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizeDate(value: Date, label = 'date'): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new PunishmentValidationError(`${label} must be a valid Date`);
  }
  return new Date(value.getTime());
}

export function normalizePlatformIds(input: readonly PlatformId[] | undefined): PlatformId[] {
  if (!input || input.length === 0) return [];
  const seen = new Set<string>();
  const result: PlatformId[] = [];
  for (const entry of input) {
    const platform = entry.platform.trim().toLowerCase();
    if (!(PLATFORM_TYPES as readonly string[]).includes(platform)) {
      throw new PunishmentValidationError(`Unknown platform id type: "${entry.platform}"`);
    }
    let id = entry.id.trim();
    if (!id) {
      throw new PunishmentValidationError('Platform ID cannot be empty');
    }
    if (platform === 'playfab') {
      id = normalizePlayFabId(id, 'PlayFab platform ID');
    } else if (platform === 'steam') {
      if (!isValidSteamId64(id)) {
        throw new PunishmentValidationError(
          'Steam platform ID must be a valid SteamID64 in the public individual range',
        );
      }
    }
    const key = `${platform}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ platform: platform as PlatformType, id });
  }
  return result;
}

/**
 * Lenient duration for RCON `Punishment:` broadcasts: the server is the source of truth, so a
 * real punishment is never dropped over an odd duration. Fractions round up to whole minutes
 * (so 0.5 stays temporary instead of becoming 0 = permanent); negative, non-finite or missing
 * values are stored as unknown (omitted).
 */
export function normalizeBroadcastDuration(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.ceil(value);
}

/**
 * Permanent ban: an explicit duration of 0 only (the parser maps "Permanent" to 0). A missing or
 * unparseable duration is unknown, not permanent, so it never goes to the permanent-ban webhook.
 */
export function isPermanentBan(record: {
  type: PunishmentType;
  durationMinutes?: number | null;
}): boolean {
  if (record.type !== 'ban' && record.type !== 'globalban') return false;
  return record.durationMinutes === 0;
}

const BROADCAST_ACTIONS: Partial<Record<PunishmentType, PunishmentAction>> = {
  ban: 'ban',
  unban: 'unban',
  kick: 'kick',
  mute: 'mute',
  unmute: 'unmute',
  globalban: 'ban',
  globalunban: 'unban',
  globalmute: 'mute',
  globalunmute: 'unmute',
};

export function toBroadcastAction(type: PunishmentType): PunishmentAction {
  const action = BROADCAST_ACTIONS[type];
  if (!action) {
    throw new PunishmentValidationError(
      `Punishment type "${type}" does not produce an RCON Punishment broadcast echo`,
    );
  }
  return action;
}

export function isAdminSource(value: string): value is AdminSource {
  return (ADMIN_SOURCES as readonly string[]).includes(value);
}

export interface ParsedAdminInput {
  source?: AdminSource;
  name?: string;
  playFabId?: string;
  discordId?: string;
}

const LEGACY_ADMIN_RE = /^(?<name>.*)\s+\((?<id>[^()]+)\)\s*$/;

/**
 * Parses structured admin input or legacy strings:
 * - `"Name (PlayFabID)"` / `"Name (DiscordID)"`
 * - bare PlayFab or Discord ID
 */
export function parseAdminIdentifiers(input: AdminInput): ParsedAdminInput {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new PunishmentValidationError('Admin identity is required');
    }
    if (isValidPlayFabId(trimmed)) {
      return { source: 'ingame', name: trimmed.toUpperCase(), playFabId: trimmed.toUpperCase() };
    }
    if (isValidDiscordId(trimmed)) {
      return { source: 'discord', name: trimmed, discordId: trimmed };
    }
    const legacy = LEGACY_ADMIN_RE.exec(trimmed);
    if (legacy?.groups?.id) {
      const name = (legacy.groups.name ?? '').trim();
      const rawId = legacy.groups.id.trim();
      if (!name) {
        throw new PunishmentValidationError('Legacy admin identity must include an admin name');
      }
      if (isValidDiscordId(rawId)) {
        return { source: 'discord', name, discordId: normalizeDiscordId(rawId) };
      }
      if (isValidPlayFabId(rawId)) {
        return {
          source: 'ingame',
          name,
          playFabId: normalizePlayFabId(rawId),
        };
      }
      throw new PunishmentValidationError(
        'Legacy admin identifier must be a valid PlayFab ID or Discord ID',
      );
    }
    throw new PunishmentValidationError(
      'Admin string must be a legacy "Name (ID)" value or a PlayFab/Discord ID',
    );
  }

  if (typeof input !== 'object' || input === null) {
    throw new PunishmentValidationError('Admin identity is required');
  }

  let source: AdminSource | undefined;
  if (input.source !== undefined) {
    const normalizedSource = input.source.trim().toLowerCase();
    if (!isAdminSource(normalizedSource)) {
      throw new PunishmentValidationError(`Unknown admin source: "${input.source}"`);
    }
    source = normalizedSource;
  }

  let playFabId: string | undefined;
  if (input.playFabId !== undefined) {
    playFabId = normalizePlayFabId(input.playFabId, 'admin.playFabId');
  }
  let discordId: string | undefined;
  if (input.discordId !== undefined) {
    discordId = normalizeDiscordId(input.discordId, 'admin.discordId');
  }
  const name = normalizeOptionalText(input.name);

  if (source === undefined) {
    if (discordId !== undefined) source = 'discord';
    else if (playFabId !== undefined) source = 'ingame';
  }

  return {
    ...(source !== undefined ? { source } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(playFabId !== undefined ? { playFabId } : {}),
    ...(discordId !== undefined ? { discordId } : {}),
  };
}

export function validateAdminSourceRequirements(admin: AdminIdentity): void {
  if (admin.source === 'discord' && !admin.discordId) {
    throw new PunishmentValidationError('Discord-sourced admin identity requires discordId');
  }
  if ((admin.source === 'ingame' || admin.source === 'console') && !admin.playFabId) {
    throw new PunishmentValidationError(
      `${admin.source}-sourced admin identity requires playFabId`,
    );
  }
}

export function adminQueryFromParsed(parsed: ParsedAdminInput): AdminResolutionQuery {
  return {
    ...(parsed.source !== undefined ? { source: parsed.source } : {}),
    ...(parsed.name !== undefined ? { name: parsed.name } : {}),
    ...(parsed.playFabId !== undefined ? { playFabId: parsed.playFabId } : {}),
    ...(parsed.discordId !== undefined ? { discordId: parsed.discordId } : {}),
  };
}

/** Canonical AdminAction attribution key: prefers PlayFab when linked, else Discord/source slug. */
export function adminKeyFor(admin: AdminIdentity): string {
  if (admin.playFabId) return `playfab:${admin.playFabId}`;
  if (admin.discordId) return `discord:${admin.discordId}`;
  const slug =
    admin.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'unknown';
  return `${admin.source}:${slug}`;
}

export function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}
