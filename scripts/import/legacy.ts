import {
  PLATFORM_TYPES,
  PUNISHMENT_TYPES,
  UTC_DATE_KEY_REGEX,
  isValidDiscordId,
  isValidPlayFabId,
  type AdminAction,
  type AdminActivity,
  type AdminIdentity,
  type Coordinates,
  type Infraction,
  type PlatformId,
  type PlatformType,
  type Punishment,
  type PunishmentType,
  type TeleportLocation,
  type Warn,
  type Whitelist,
  type WhitelistEntry,
} from '../../src/db/models/index.js';

export type MapResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface JsonMapResult<T> {
  records: T[];
  scanned: number;
  invalid: number;
  reasons: Record<string, number>;
}

export interface BannedWordsMapResult {
  scanned: number;
  unmapped: number;
  invalid: number;
  reasons: Record<string, number>;
}

function ok<T>(value: T): MapResult<T> {
  return { ok: true, value };
}

function fail<T>(reason: string): MapResult<T> {
  return { ok: false, reason };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function addReason(reasons: Record<string, number>, reason: string, count = 1): void {
  reasons[reason] = (reasons[reason] ?? 0) + count;
}

function emptyJsonResult<T>(): JsonMapResult<T> {
  return { records: [], scanned: 0, invalid: 0, reasons: {} };
}

function markInvalid<T>(result: JsonMapResult<T>, reason: string): void {
  result.invalid += 1;
  addReason(result.reasons, reason);
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Reads a JS number, numeric string, BSON Long, or BSON Decimal128 without throwing.
 */
export function parseNumeric(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (typeof value === 'object' && value !== null) {
    const candidate = value as { toNumber?: unknown; toString?: unknown };
    if (typeof candidate.toNumber === 'function') {
      try {
        const result: unknown = (candidate.toNumber as () => unknown)();
        if (typeof result === 'number' && Number.isFinite(result)) {
          return result;
        }
      } catch {
        // Malformed BSON values are reported as invalid by the caller.
      }
    }
    if (
      typeof candidate.toString === 'function' &&
      candidate.toString !== Object.prototype.toString
    ) {
      try {
        const result: unknown = (candidate.toString as () => unknown)();
        if (typeof result === 'string') {
          const parsed = Number(result);
          if (Number.isFinite(parsed)) {
            return parsed;
          }
        }
      } catch {
        // Malformed BSON values are reported as invalid by the caller.
      }
    }
  }
  return undefined;
}

function epochToDate(value: number): Date | undefined {
  if (!Number.isFinite(value)) {
    return undefined;
  }
  // Legacy timestamps may be seconds (10 digits) or milliseconds (13 digits).
  const milliseconds = Math.abs(value) < 1e11 ? value * 1000 : value;
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

export function parseLegacyDate(value: unknown): Date | undefined {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? new Date(time) : undefined;
  }
  if (typeof value === 'number') {
    return epochToDate(value);
  }
  if (typeof value === 'bigint') {
    return epochToDate(Number(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        return epochToDate(parsed);
      }
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed) : undefined;
  }
  if (isPlainRecord(value)) {
    if ('$date' in value) {
      return parseLegacyDate(value.$date);
    }
    const numeric = parseNumeric(value);
    return numeric !== undefined ? epochToDate(numeric) : undefined;
  }
  return undefined;
}

export function extractLegacyId(raw: Record<string, unknown>): string | undefined {
  const id = raw._id ?? raw.legacyId;
  if (typeof id === 'string') {
    return trimmedString(id);
  }
  if (typeof id === 'number' && Number.isFinite(id)) {
    return String(id);
  }
  if (isPlainRecord(id)) {
    if (typeof id.$oid === 'string') {
      const oid = trimmedString(id.$oid);
      if (oid) {
        return oid;
      }
    }
    const candidate = id as { toHexString?: unknown; toString?: unknown };
    if (typeof candidate.toHexString === 'function') {
      try {
        const result: unknown = (candidate.toHexString as () => unknown)();
        if (typeof result === 'string') {
          const hex = trimmedString(result);
          if (hex) {
            return hex;
          }
        }
      } catch {
        // Fall through to toString below.
      }
    }
    if (
      typeof candidate.toString === 'function' &&
      candidate.toString !== Object.prototype.toString
    ) {
      try {
        const result: unknown = (candidate.toString as () => unknown)();
        if (typeof result === 'string' && result.trim() && result !== '[object Object]') {
          return result.trim();
        }
      } catch {
        // No usable legacy id.
      }
    }
  }
  return undefined;
}

function dateFromObjectId(legacyId: string): Date | undefined {
  if (!/^[0-9a-fA-F]{24}$/.test(legacyId)) {
    return undefined;
  }
  const seconds = Number.parseInt(legacyId.slice(0, 8), 16);
  if (!Number.isFinite(seconds)) {
    return undefined;
  }
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function extractPlayFabId(raw: Record<string, unknown>): string | undefined {
  const directCandidates = [raw.id, raw.playFabId, raw.playfabId, raw.playerId];
  for (const candidate of directCandidates) {
    if (typeof candidate === 'string' && isValidPlayFabId(candidate)) {
      return candidate.trim();
    }
  }
  if (Array.isArray(raw.ids)) {
    for (const entry of raw.ids) {
      if (!isPlainRecord(entry)) {
        continue;
      }
      const platform =
        typeof entry.platform === 'string' ? entry.platform.trim().toLowerCase() : '';
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (platform === 'playfab' && id && isValidPlayFabId(id)) {
        return id;
      }
    }
  }
  return undefined;
}

function extractPlatformIds(rawIds: unknown): PlatformId[] {
  if (!Array.isArray(rawIds)) {
    return [];
  }
  const result: PlatformId[] = [];
  const seen = new Set<string>();
  for (const entry of rawIds) {
    if (!isPlainRecord(entry)) {
      continue;
    }
    const id = trimmedString(entry.id);
    if (!id) {
      continue;
    }
    const platformRaw =
      typeof entry.platform === 'string' ? entry.platform.trim().toLowerCase() : '';
    const platform: PlatformType = (PLATFORM_TYPES as readonly string[]).includes(platformRaw)
      ? (platformRaw as PlatformType)
      : 'unknown';
    const key = `${platform}:${id}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({ platform, id });
  }
  return result;
}

/**
 * Parses the legacy `"name (id)"` admin string without ever putting a Discord snowflake
 * in `playFabId` or a PlayFab ID in `discordId`.
 */
export function parseLegacyAdmin(value: unknown): AdminIdentity {
  const raw = trimmedString(value);
  if (!raw) {
    return { source: 'unknown', name: 'Unknown' };
  }
  const match = /^(.*)\s*\(([^()]*)\)\s*$/.exec(raw);
  if (match) {
    const name = (match[1] ?? '').trim();
    const id = (match[2] ?? '').trim();
    if (id && isValidDiscordId(id)) {
      return { source: 'discord', name: name || id, discordId: id };
    }
    if (id && isValidPlayFabId(id)) {
      return { source: 'ingame', name: name || id, playFabId: id };
    }
  }
  return { source: 'unknown', name: raw };
}

const PUNISHMENT_TYPE_ALIASES: Record<string, PunishmentType> = {
  tempban: 'ban',
  tempmute: 'mute',
  globaltempban: 'globalban',
  globaltempmute: 'globalmute',
};

function parsePunishmentType(value: unknown): PunishmentType | undefined {
  const raw = trimmedString(value);
  if (!raw) {
    return undefined;
  }
  const lower = raw.toLowerCase();
  const aliased = PUNISHMENT_TYPE_ALIASES[lower] ?? lower;
  return (PUNISHMENT_TYPES as readonly string[]).includes(aliased)
    ? (aliased as PunishmentType)
    : undefined;
}

const TIMED_PUNISHMENT_TYPES = new Set<PunishmentType>(['ban', 'mute', 'globalban', 'globalmute']);

export function normalizeServerId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.toLowerCase() === 'global') {
    return 'GLOBAL';
  }
  if (/^[a-z0-9_]+$/.test(trimmed)) {
    return trimmed;
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'global';
}

export function mapLegacyLog(raw: unknown): MapResult<Punishment> {
  if (!isPlainRecord(raw)) {
    return fail('invalid_record');
  }
  const legacyId = extractLegacyId(raw);
  if (!legacyId) {
    return fail('missing_legacy_id');
  }
  const type = parsePunishmentType(raw.type);
  if (!type) {
    return fail('invalid_type');
  }
  const playFabId = extractPlayFabId(raw);
  if (!playFabId) {
    return fail('invalid_player_id');
  }
  const date = parseLegacyDate(raw.date);
  if (!date) {
    return fail('invalid_date');
  }

  let durationMinutes: number | undefined;
  if (TIMED_PUNISHMENT_TYPES.has(type)) {
    if (raw.duration === null || raw.duration === undefined) {
      durationMinutes = 0;
    } else {
      const parsedDuration = parseNumeric(raw.duration);
      if (
        parsedDuration === undefined ||
        !Number.isSafeInteger(parsedDuration) ||
        parsedDuration < 0
      ) {
        return fail('invalid_duration');
      }
      durationMinutes = parsedDuration;
    }
  }

  const serverName = trimmedString(raw.server);
  const serverId = serverName ? normalizeServerId(serverName) : 'GLOBAL';
  const doc: Punishment = {
    playFabId,
    platformIds: extractPlatformIds(raw.ids),
    serverId,
    type,
    admin: parseLegacyAdmin(raw.admin),
    date,
    legacyId,
  };
  const playerName = trimmedString(raw.player);
  if (playerName) {
    doc.playerName = playerName;
  }
  if (serverName) {
    doc.serverName = serverName;
  }
  const reason = trimmedString(raw.reason);
  if (reason) {
    doc.reason = reason;
  }
  if (durationMinutes !== undefined) {
    doc.durationMinutes = durationMinutes;
  }
  return ok(doc);
}

export function mapLegacyWarn(raw: unknown): MapResult<Warn> {
  if (!isPlainRecord(raw)) {
    return fail('invalid_record');
  }
  const legacyId = extractLegacyId(raw);
  if (!legacyId) {
    return fail('missing_legacy_id');
  }
  const playFabId = extractPlayFabId(raw);
  if (!playFabId) {
    return fail('invalid_player_id');
  }

  let count = 1;
  const rawCount = raw.infractions ?? raw.count;
  if (rawCount !== undefined && rawCount !== null) {
    const parsedCount = parseNumeric(rawCount);
    if (parsedCount === undefined || !Number.isSafeInteger(parsedCount) || parsedCount < 1) {
      return fail('invalid_count');
    }
    count = parsedCount;
  }

  const expiresAt = parseLegacyDate(raw.expirationDate ?? raw.expiresAt);
  if (!expiresAt) {
    return fail('invalid_expiration_date');
  }
  const createdAt =
    parseLegacyDate(raw.createdAt ?? raw.date) ?? dateFromObjectId(legacyId) ?? expiresAt;

  const doc: Warn = {
    playFabId,
    serverId: 'GLOBAL',
    count,
    legacy: true,
    legacyId,
    createdAt,
    expiresAt,
  };
  const playerName = trimmedString(raw.player ?? raw.playerName);
  if (playerName) {
    doc.playerName = playerName;
  }
  const reason = trimmedString(raw.reason);
  if (reason) {
    doc.reason = reason;
  }
  if (raw.admin !== undefined && raw.admin !== null && raw.admin !== '') {
    doc.admin = parseLegacyAdmin(raw.admin);
  }
  return ok(doc);
}

function flattenWords(value: unknown, out: string[] = [], seen: Set<string> = new Set()): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      flattenWords(item, out, seen);
    }
  }
  return out;
}

export function mapLegacyInfraction(raw: unknown): MapResult<Infraction> {
  if (!isPlainRecord(raw)) {
    return fail('invalid_record');
  }
  const legacyId = extractLegacyId(raw);
  if (!legacyId) {
    return fail('missing_legacy_id');
  }
  const playFabId = extractPlayFabId(raw);
  if (!playFabId) {
    return fail('invalid_player_id');
  }

  let count = 1;
  const rawCount = raw.infractions ?? raw.count;
  if (rawCount !== undefined && rawCount !== null) {
    const parsedCount = parseNumeric(rawCount);
    if (parsedCount === undefined || !Number.isSafeInteger(parsedCount) || parsedCount < 1) {
      return fail('invalid_count');
    }
    count = parsedCount;
  }

  const matchedWords = flattenWords(raw.words ?? raw.matchedWords);
  const createdAt =
    parseLegacyDate(raw.createdAt ?? raw.date) ?? dateFromObjectId(legacyId) ?? new Date(0);

  const doc: Infraction = {
    playFabId,
    serverId: 'GLOBAL',
    source: 'legacy',
    matchedWords,
    count,
    legacy: true,
    legacyId,
    createdAt,
  };
  const playerName = trimmedString(raw.player ?? raw.playerName);
  if (playerName) {
    doc.playerName = playerName;
  }
  return ok(doc);
}

export function mapWhitelistJson(raw: unknown, updatedAt: Date): JsonMapResult<Whitelist> {
  const result = emptyJsonResult<Whitelist>();
  if (!isPlainRecord(raw)) {
    result.scanned += 1;
    markInvalid(result, 'invalid_root');
    return result;
  }

  const serversRaw = raw.servers;
  const playersRaw = raw.players;
  if (serversRaw !== undefined && !Array.isArray(serversRaw)) {
    result.scanned += 1;
    markInvalid(result, 'invalid_servers');
  }
  if (playersRaw !== undefined && !Array.isArray(playersRaw)) {
    result.scanned += 1;
    markInvalid(result, 'invalid_players');
  }
  const servers = Array.isArray(serversRaw) ? serversRaw : [];
  const players = Array.isArray(playersRaw) ? playersRaw : [];

  interface ServerBucket {
    enabled: boolean;
    players: WhitelistEntry[];
    playerIds: Set<string>;
  }
  const buckets = new Map<string, ServerBucket>();

  for (const entry of servers) {
    result.scanned += 1;
    if (!isPlainRecord(entry)) {
      markInvalid(result, 'invalid_server');
      continue;
    }
    const name = trimmedString(entry.name);
    if (!name) {
      markInvalid(result, 'invalid_server');
      continue;
    }
    const serverId = normalizeServerId(name);
    if (!serverId) {
      markInvalid(result, 'invalid_server');
      continue;
    }
    const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : false;
    const existing = buckets.get(serverId);
    if (existing) {
      existing.enabled = enabled;
    } else {
      buckets.set(serverId, { enabled, players: [], playerIds: new Set() });
    }
  }

  for (const entry of players) {
    result.scanned += 1;
    if (!isPlainRecord(entry)) {
      markInvalid(result, 'invalid_player');
      continue;
    }
    const id = trimmedString(entry.id);
    if (!id || !isValidPlayFabId(id)) {
      markInvalid(result, 'invalid_player_id');
      continue;
    }
    const serverName = trimmedString(entry.server);
    if (!serverName) {
      markInvalid(result, 'invalid_server_name');
      continue;
    }
    const serverId = normalizeServerId(serverName);
    if (!serverId) {
      markInvalid(result, 'invalid_server_name');
      continue;
    }
    let bucket = buckets.get(serverId);
    if (!bucket) {
      bucket = { enabled: false, players: [], playerIds: new Set() };
      buckets.set(serverId, bucket);
    }
    if (bucket.playerIds.has(id)) {
      continue;
    }
    bucket.playerIds.add(id);
    bucket.players.push({ playFabId: id, addedAt: updatedAt });
  }

  for (const [serverId, bucket] of buckets) {
    result.records.push({
      serverId,
      enabled: bucket.enabled,
      players: bucket.players,
      updatedAt,
    });
  }
  return result;
}

function parseCoordinate(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseCoordinates(location: Record<string, unknown>): Coordinates | undefined {
  let source: Record<string, unknown>;
  if ('coordinates' in location) {
    if (!isPlainRecord(location.coordinates)) {
      return undefined;
    }
    source = location.coordinates;
  } else {
    source = location;
  }
  const x = parseCoordinate(source.x);
  const y = parseCoordinate(source.y);
  const z = parseCoordinate(source.z);
  if (x === undefined || y === undefined || z === undefined) {
    return undefined;
  }
  return { x, y, z };
}

function normalizeAliases(raw: unknown): { aliases: string[]; aliasKeys: string[] } {
  if (!Array.isArray(raw)) {
    return { aliases: [], aliasKeys: [] };
  }
  const aliases = raw
    .filter((alias): alias is string => typeof alias === 'string')
    .map((alias) => alias.trim())
    .filter((alias) => alias.length > 0);
  const aliasKeys = [...new Set(aliases.map((alias) => alias.toLowerCase()))];
  return { aliases, aliasKeys };
}

export function mapTeleportLocationsJson(
  raw: unknown,
  updatedAt: Date,
): JsonMapResult<TeleportLocation> {
  const result = emptyJsonResult<TeleportLocation>();
  if (!isPlainRecord(raw)) {
    result.scanned += 1;
    markInvalid(result, 'invalid_root');
    return result;
  }

  let mapsSource: Record<string, unknown>;
  if ('maps' in raw) {
    if (!isPlainRecord(raw.maps)) {
      result.scanned += 1;
      markInvalid(result, 'invalid_maps');
      return result;
    }
    mapsSource = raw.maps;
  } else {
    mapsSource = raw;
  }

  const claimedByMap = new Map<string, { names: Set<string>; keys: Set<string> }>();

  for (const [mapNameRaw, mapValue] of Object.entries(mapsSource)) {
    const mapName = mapNameRaw.trim();
    if (!mapName) {
      result.scanned += 1;
      markInvalid(result, 'invalid_map_name');
      continue;
    }
    if (!isPlainRecord(mapValue)) {
      result.scanned += 1;
      markInvalid(result, 'invalid_map');
      continue;
    }

    let locations: Record<string, unknown>;
    if ('locations' in mapValue) {
      if (!isPlainRecord(mapValue.locations)) {
        result.scanned += 1;
        markInvalid(result, 'invalid_locations');
        continue;
      }
      locations = mapValue.locations;
    } else {
      locations = mapValue;
    }

    const mapKey = mapName.toLowerCase();
    let claimed = claimedByMap.get(mapKey);
    if (!claimed) {
      claimed = { names: new Set<string>(), keys: new Set<string>() };
      claimedByMap.set(mapKey, claimed);
    }

    for (const [locationNameRaw, locationValue] of Object.entries(locations)) {
      result.scanned += 1;
      const locationName = locationNameRaw.trim();
      if (!locationName) {
        markInvalid(result, 'invalid_location_name');
        continue;
      }
      if (!isPlainRecord(locationValue)) {
        markInvalid(result, 'invalid_location');
        continue;
      }
      const coordinates = parseCoordinates(locationValue);
      if (!coordinates) {
        markInvalid(result, 'invalid_coordinates');
        continue;
      }
      const { aliases, aliasKeys } = normalizeAliases(locationValue.aliases);
      const nameKey = locationName.toLowerCase();
      const lookupKeys = [...new Set([nameKey, ...aliasKeys])];
      if (claimed.names.has(nameKey)) {
        markInvalid(result, 'duplicate_location_name');
        continue;
      }
      if (lookupKeys.some((key) => claimed.keys.has(key))) {
        markInvalid(result, 'duplicate_location_alias');
        continue;
      }
      claimed.names.add(nameKey);
      for (const key of lookupKeys) {
        claimed.keys.add(key);
      }
      result.records.push({
        map: mapName,
        mapKey,
        name: locationName,
        nameKey,
        aliases,
        aliasKeys,
        lookupKeys,
        coordinates,
        updatedAt,
      });
    }
  }
  return result;
}

export function mapAdminActivityJson(raw: unknown): JsonMapResult<AdminActivity> {
  const result = emptyJsonResult<AdminActivity>();
  if (!isPlainRecord(raw)) {
    result.scanned += 1;
    markInvalid(result, 'invalid_root');
    return result;
  }
  const adminsRaw = raw.admins;
  if (adminsRaw === undefined) {
    return result;
  }
  if (!isPlainRecord(adminsRaw)) {
    result.scanned += 1;
    markInvalid(result, 'invalid_admins');
    return result;
  }

  for (const [adminIdRaw, adminValue] of Object.entries(adminsRaw)) {
    if (!isPlainRecord(adminValue)) {
      result.scanned += 1;
      markInvalid(result, 'invalid_admin');
      continue;
    }
    const adminId = adminIdRaw.trim();
    const validAdmin = isValidPlayFabId(adminId);
    const adminName =
      trimmedString(adminValue.name) ??
      trimmedString(adminValue.adminName) ??
      (adminId || 'Unknown');

    const serversRaw = adminValue.servers;
    if (serversRaw === undefined) {
      continue;
    }
    if (!isPlainRecord(serversRaw)) {
      result.scanned += 1;
      markInvalid(result, validAdmin ? 'invalid_servers' : 'invalid_admin_id');
      continue;
    }

    for (const [serverKeyRaw, serverValue] of Object.entries(serversRaw)) {
      if (!isPlainRecord(serverValue)) {
        result.scanned += 1;
        markInvalid(result, validAdmin ? 'invalid_server' : 'invalid_admin_id');
        continue;
      }
      const serverName = serverKeyRaw.trim();
      const serverId = serverName ? normalizeServerId(serverName) : '';
      const activityRaw = serverValue.activity;
      if (activityRaw === undefined) {
        continue;
      }
      if (!isPlainRecord(activityRaw)) {
        result.scanned += 1;
        markInvalid(result, validAdmin ? 'invalid_activity' : 'invalid_admin_id');
        continue;
      }

      for (const [dateKeyRaw, sessionValue] of Object.entries(activityRaw)) {
        result.scanned += 1;
        if (!validAdmin) {
          markInvalid(result, 'invalid_admin_id');
          continue;
        }
        if (!serverId) {
          markInvalid(result, 'invalid_server');
          continue;
        }
        const date = dateKeyRaw.trim();
        if (!UTC_DATE_KEY_REGEX.test(date)) {
          markInvalid(result, 'invalid_date');
          continue;
        }
        if (!isPlainRecord(sessionValue)) {
          markInvalid(result, 'invalid_activity');
          continue;
        }
        const startedAt = parseLegacyDate(sessionValue.start);
        if (!startedAt) {
          markInvalid(result, 'invalid_start');
          continue;
        }
        let endedAt: Date | undefined;
        if (sessionValue.end !== undefined && sessionValue.end !== null) {
          endedAt = parseLegacyDate(sessionValue.end);
          if (!endedAt) {
            markInvalid(result, 'invalid_end');
            continue;
          }
        }

        let durationSeconds: number;
        if (endedAt) {
          const elapsedMs = endedAt.getTime() - startedAt.getTime();
          if (elapsedMs < 0) {
            markInvalid(result, 'invalid_end');
            continue;
          }
          durationSeconds = Math.round(elapsedMs / 1000);
        } else if (sessionValue.duration !== undefined && sessionValue.duration !== null) {
          const duration = parseNumeric(sessionValue.duration);
          if (duration === undefined || !Number.isFinite(duration) || duration < 0) {
            markInvalid(result, 'invalid_duration');
            continue;
          }
          durationSeconds = duration;
        } else {
          durationSeconds = 0;
        }

        const doc: AdminActivity = {
          playFabId: adminId,
          adminName,
          serverId,
          date,
          startedAt,
          durationSeconds,
        };
        if (endedAt) {
          doc.endedAt = endedAt;
        }
        result.records.push(doc);
      }
    }
  }
  return result;
}

export function mapStatsJson(raw: unknown): JsonMapResult<AdminAction> {
  const result = emptyJsonResult<AdminAction>();
  if (!isPlainRecord(raw)) {
    result.scanned += 1;
    markInvalid(result, 'invalid_root');
    return result;
  }
  const adminsRaw = raw.admins;
  if (adminsRaw === undefined) {
    return result;
  }
  if (!isPlainRecord(adminsRaw)) {
    result.scanned += 1;
    markInvalid(result, 'invalid_admins');
    return result;
  }

  for (const [adminIdRaw, adminValue] of Object.entries(adminsRaw)) {
    if (!isPlainRecord(adminValue)) {
      result.scanned += 1;
      markInvalid(result, 'invalid_admin');
      continue;
    }
    const adminId = adminIdRaw.trim();
    let adminKey = '';
    let playFabId: string | undefined;
    let discordId: string | undefined;
    if (isValidPlayFabId(adminId)) {
      playFabId = adminId;
      adminKey = `playfab:${adminId}`;
    } else if (isValidDiscordId(adminId)) {
      discordId = adminId;
      adminKey = `discord:${adminId}`;
    }
    const adminName =
      trimmedString(adminValue.name) ??
      trimmedString(adminValue.adminName) ??
      (adminId || 'Unknown');

    const serversRaw = adminValue.servers;
    if (serversRaw === undefined) {
      continue;
    }
    if (!isPlainRecord(serversRaw)) {
      result.scanned += 1;
      markInvalid(result, adminKey ? 'invalid_servers' : 'invalid_admin_id');
      continue;
    }

    for (const [serverKeyRaw, serverValue] of Object.entries(serversRaw)) {
      if (!isPlainRecord(serverValue)) {
        result.scanned += 1;
        markInvalid(result, adminKey ? 'invalid_server' : 'invalid_admin_id');
        continue;
      }
      const serverName = serverKeyRaw.trim();
      const serverId = serverName ? normalizeServerId(serverName) : '';
      const adminActionsRaw = serverValue.adminActions;
      if (adminActionsRaw === undefined) {
        continue;
      }
      if (!isPlainRecord(adminActionsRaw)) {
        result.scanned += 1;
        markInvalid(result, adminKey ? 'invalid_admin_actions' : 'invalid_admin_id');
        continue;
      }

      for (const [dateKeyRaw, actionsValue] of Object.entries(adminActionsRaw)) {
        if (!isPlainRecord(actionsValue)) {
          result.scanned += 1;
          markInvalid(result, 'invalid_actions');
          continue;
        }
        const date = dateKeyRaw.trim();
        const commandEntries = Object.entries(actionsValue);
        for (const [commandRaw, countRaw] of commandEntries) {
          result.scanned += 1;
          if (!adminKey) {
            markInvalid(result, 'invalid_admin_id');
            continue;
          }
          if (!serverId) {
            markInvalid(result, 'invalid_server');
            continue;
          }
          if (!UTC_DATE_KEY_REGEX.test(date)) {
            markInvalid(result, 'invalid_date');
            continue;
          }
          const command = commandRaw.trim().toLowerCase();
          if (!command) {
            markInvalid(result, 'invalid_command');
            continue;
          }
          const count = parseNumeric(countRaw);
          if (count === undefined || !Number.isFinite(count) || count < 0) {
            markInvalid(result, 'invalid_count');
            continue;
          }
          const doc: AdminAction = {
            serverId,
            adminKey,
            adminName,
            command,
            date,
            count,
          };
          if (playFabId) {
            doc.playFabId = playFabId;
          }
          if (discordId) {
            doc.discordId = discordId;
          }
          result.records.push(doc);
        }
      }
    }
  }
  return result;
}

export function mapBannedWordsJson(raw: unknown): BannedWordsMapResult {
  const result: BannedWordsMapResult = {
    scanned: 0,
    unmapped: 0,
    invalid: 0,
    reasons: {},
  };
  let words: unknown;
  if (Array.isArray(raw)) {
    words = raw;
  } else if (isPlainRecord(raw)) {
    words = raw.words;
  } else {
    result.scanned = 1;
    result.invalid = 1;
    addReason(result.reasons, 'invalid_root');
    return result;
  }
  if (!Array.isArray(words)) {
    result.scanned = 1;
    result.invalid = 1;
    addReason(result.reasons, 'invalid_words');
    return result;
  }
  for (const word of words) {
    result.scanned += 1;
    if (typeof word === 'string' && word.trim()) {
      result.unmapped += 1;
    } else {
      result.invalid += 1;
      addReason(result.reasons, 'invalid_word');
    }
  }
  return result;
}
