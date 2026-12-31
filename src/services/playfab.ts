import { z } from 'zod';
import {
  PLAYFAB_ID_REGEX,
  isValidPlayFabId,
  type PlatformId,
  type PlatformType,
  type PlayerCache,
} from '../db/index.js';

export { PLAYFAB_ID_REGEX, isValidPlayFabId };

/** Mordhau's PlayFab Title ID. */
export const DEFAULT_PLAYFAB_TITLE_ID = '12D56';
/** PlayFab `GetPlayFabIDsFromSteamIDs` hard batch limit. */
export const PLAYFAB_STEAM_BATCH_LIMIT = 25;
/** Steam Web API `GetPlayerSummaries` hard batch limit. */
export const STEAM_SUMMARY_BATCH_LIMIT = 100;
/** Default two-tier cache TTL (15 minutes). */
export const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
/** Default upper bound on L1 in-memory LRU cache entries. */
export const DEFAULT_MAX_CACHE_ENTRIES = 2000;
/** Default per-request HTTP timeout (10 seconds). */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
/** Default concurrency bound for per-player PlayFab profile fetches in batch mode. */
export const DEFAULT_MAX_CONCURRENCY = 5;
/** Steam Web API base URL — strictly HTTPS. */
export const DEFAULT_STEAM_API_BASE_URL = 'https://api.steampowered.com';

/** SteamID64 format prefix validator: 17 decimal digits starting with `7656` (individual universe/type). */
export const STEAM_ID_64_REGEX = /^7656\d{13}$/;
/** Minimum valid individual SteamID64 (`0x0110000100000000`). */
export const STEAM_ID_64_MIN = 76561197960265728n;
/** Maximum valid individual SteamID64 (`0x01100001FFFFFFFF`). */
export const STEAM_ID_64_MAX = 76561202255233023n;

const PLAYFAB_NOT_FOUND_CODES: Record<number, true> = {
  1001: true, // AccountNotFound
  1342: true, // PlayerNotFound
};
const PLAYFAB_NOT_FOUND_NAMES: Record<string, true> = {
  AccountNotFound: true,
  PlayerNotFound: true,
  UserNotFound: true,
};
const PLAYFAB_VIEW_CONSTRAINT_CODES: Record<number, true> = {
  1303: true, // RequestViewConstraintParamsNotAllowed
};
const PLAYFAB_VIEW_CONSTRAINT_NAMES: Record<string, true> = {
  RequestViewConstraintParamsNotAllowed: true,
};
/**
 * `/Client/GetPlayerProfile` constraints. A client session may only ask for the fields the
 * title's client profile settings allow; Mordhau's title allows DisplayName, Created and
 * BannedUntil, and PlayFab rejects the whole request if any other field is asked for.
 * Linked accounts (Steam ID) and avatar are therefore never requested in client mode.
 */
const CLIENT_PROFILE_CONSTRAINTS = { ShowDisplayName: true } as const;
/** `/Server/GetPlayerProfile` constraints: the Server API is not bound by client profile settings. */
const SERVER_PROFILE_CONSTRAINTS = {
  ShowDisplayName: true,
  ShowLinkedAccounts: true,
  ShowAvatarUrl: true,
} as const;

function isPlayFabNotFound(err: unknown): boolean {
  return (
    err instanceof PlayFabApiError &&
    ((err.errorCode !== undefined && PLAYFAB_NOT_FOUND_CODES[err.errorCode] === true) ||
      (err.apiError !== undefined && PLAYFAB_NOT_FOUND_NAMES[err.apiError] === true))
  );
}

function isPlayFabViewConstraintError(err: unknown): err is PlayFabApiError {
  return (
    err instanceof PlayFabApiError &&
    ((err.errorCode !== undefined && PLAYFAB_VIEW_CONSTRAINT_CODES[err.errorCode] === true) ||
      (err.apiError !== undefined && PLAYFAB_VIEW_CONSTRAINT_NAMES[err.apiError] === true))
  );
}

const PLAYFAB_AUTH_ERROR_CODES: Record<number, true> = {
  1014: true, // InvalidSessionTicket
  1027: true, // ExpiredSessionTicket
  1074: true, // NotAuthenticated
};
const PLAYFAB_AUTH_ERROR_NAMES: Record<string, true> = {
  InvalidSessionTicket: true,
  ExpiredSessionTicket: true,
  NotAuthenticated: true,
};

const PLAYFAB_PLATFORM_MAP: Record<string, PlatformType> = {
  playfab: 'playfab',
  steam: 'steam',
  epic: 'epic',
  epicgames: 'epic',
  xbox: 'xbox',
  xboxlive: 'xbox',
  psn: 'psn',
  playstation: 'psn',
};

// Boundary schemas for external PlayFab and Steam HTTP payloads.
const playFabEnvelopeSchema = z.object({
  code: z.number().optional(),
  status: z.string().optional(),
  data: z.unknown().optional(),
  error: z.string().optional(),
  errorCode: z.number().optional(),
  errorMessage: z.string().optional(),
});

const playFabLoginDataSchema = z.object({
  SessionTicket: z.string().optional(),
});

const playFabSteamMappingDataSchema = z.object({
  Data: z
    .array(
      z.object({
        SteamStringId: z.string().optional(),
        PlayFabId: z.string().optional(),
      }),
    )
    .optional(),
});

const playFabLinkedAccountSchema = z.object({
  Platform: z.string().optional(),
  PlatformUserId: z.string().optional(),
});

const playFabProfileDataSchema = z.object({
  PlayerProfile: z
    .object({
      DisplayName: z.string().optional(),
      AvatarUrl: z.string().optional(),
      LinkedAccounts: z.array(playFabLinkedAccountSchema).optional(),
    })
    .optional(),
});

const playFabAccountInfoDataSchema = z.object({
  AccountInfo: z
    .object({
      Username: z.string().optional(),
      TitleInfo: z
        .object({
          DisplayName: z.string().optional(),
          AvatarUrl: z.string().optional(),
        })
        .optional(),
      SteamInfo: z
        .object({
          SteamId: z.string().optional(),
          SteamName: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});

const playFabCombinedInfoDataSchema = z.object({
  InfoResultPayload: z.object({
    PlayerStatistics: z
      .array(
        z.object({
          StatisticName: z.string(),
          Value: z.number(),
        }),
      )
      .optional(),
  }),
});

// Lenient on purpose: the server browser listing is Mordhau's, not ours. Entries are read one by
// one, so a single odd entry is skipped instead of failing the whole listing.
const playFabCurrentGamesDataSchema = z.object({
  Games: z.array(z.unknown()).optional(),
});

/** Accepts a finite number or a numeric string (PlayFab tags are strings). */
function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Mod IDs from `Tags.Mods`: a comma-separated string, or a list of strings/numbers. Any other
 * shape is `null` (unknown), which is not the same as an empty list.
 */
function parseModIds(value: unknown): string[] | null {
  const parts: unknown[] | null =
    typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : null;
  if (parts === null) return null;
  return parts
    .map((part) => (typeof part === 'number' ? String(part) : typeof part === 'string' ? part : ''))
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

function parseGameListing(raw: unknown): GameServerListing | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const game = raw as Record<string, unknown>;
  const host = asNonEmptyString(game.ServerIPV4Address);
  const port = asFiniteNumber(game.ServerPort);
  if (!host || port === null) return null;
  const tags =
    typeof game.Tags === 'object' && game.Tags !== null && !Array.isArray(game.Tags)
      ? (game.Tags as Record<string, unknown>)
      : {};
  const rawModded = tags.IsModded;
  const isModded =
    typeof rawModded === 'string'
      ? rawModded.trim().toLowerCase() === 'true'
      : typeof rawModded === 'boolean'
        ? rawModded
        : null;
  // A server with no mods is listed with no `Mods` tag and `IsModded: "false"` (live listing,
  // 2026-12-31: 316 of 467 entries). Only that reads as "no mods"; a missing `Mods` tag without
  // it, or unreadable tags, is unknown.
  const modIds =
    tags.Mods === undefined || tags.Mods === null
      ? isModded === false
        ? []
        : null
      : parseModIds(tags.Mods);
  return { host, port, runTime: asFiniteNumber(game.RunTime), modIds, isModded };
}

const steamSummariesResponseSchema = z.object({
  response: z
    .object({
      players: z
        .array(
          z.object({
            steamid: z.string().optional(),
            personaname: z.string().optional(),
            avatarfull: z.string().optional(),
            avatarmedium: z.string().optional(),
            avatar: z.string().optional(),
            profileurl: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

/** Base error for PlayFab/Steam lookup service failures. */
export class PlayFabError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PlayFabError';
  }
}

/** Thrown when PlayFab credentials or service options are missing or invalid. */
export class PlayFabConfigError extends PlayFabError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PlayFabConfigError';
  }
}

/** Thrown when a caller supplies an invalid PlayFab ID or SteamID64. */
export class PlayFabInvalidIdError extends PlayFabError {
  readonly input: string;

  constructor(input: string, message?: string) {
    super(
      message ??
        `Invalid player ID "${input}": expected a 14-16 character hexadecimal PlayFab ID or 17-digit SteamID64`,
    );
    this.name = 'PlayFabInvalidIdError';
    this.input = input;
  }
}

/** Thrown when a PlayFab HTTP or API request fails. */
export class PlayFabApiError extends PlayFabError {
  readonly endpoint: string;
  readonly status?: number;
  readonly errorCode?: number;
  readonly apiError?: string;

  constructor(
    endpoint: string,
    message: string,
    details?: { status?: number; errorCode?: number; apiError?: string; cause?: unknown },
  ) {
    super(message, details?.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'PlayFabApiError';
    this.endpoint = endpoint;
    this.status = details?.status;
    this.errorCode = details?.errorCode;
    this.apiError = details?.apiError;
  }
}

/** Thrown when a PlayFab or Steam HTTP request exceeds `requestTimeoutMs`. */
export class PlayFabTimeoutError extends PlayFabError {
  readonly endpoint: string;
  readonly timeoutMs: number;

  constructor(endpoint: string, timeoutMs: number, options?: ErrorOptions) {
    super(`Request to ${endpoint} timed out after ${timeoutMs}ms`, options);
    this.name = 'PlayFabTimeoutError';
    this.endpoint = endpoint;
    this.timeoutMs = timeoutMs;
  }
}

/** Thrown when a Steam Web API request fails (never embeds the API key). */
export class SteamApiError extends PlayFabError {
  readonly endpoint: string;
  readonly status?: number;

  constructor(endpoint: string, message: string, details?: { status?: number; cause?: unknown }) {
    super(message, details?.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'SteamApiError';
    this.endpoint = endpoint;
    this.status = details?.status;
  }
}

export type ParsedPlayerId = { kind: 'playfab'; id: string } | { kind: 'steam'; id: string };

export interface SteamProfile {
  steamId: string;
  personaName: string;
  avatarUrl?: string;
  profileUrl?: string;
}

export interface PlayerProfile {
  /** Canonical uppercase 14-16 character hexadecimal PlayFab ID. */
  playFabId: string;
  /** 17-digit SteamID64 when known. */
  steamId?: string;
  /** Non-empty resolved display name. */
  name: string;
  /** HTTPS avatar URL when available. */
  avatarUrl?: string;
  previousNames: string[];
  platformIds: PlatformId[];
  updatedAt: Date;
  expiresAt: Date;
}

export interface PlayerRankModeStats {
  /** MMR/rank value; 0 when not recorded. */
  mmr: number;
  /** Number of ranked fights; 0 when not recorded. */
  fights: number;
}

export interface PlayerRankStats {
  teamfight: PlayerRankModeStats;
  duel: PlayerRankModeStats;
  casual: PlayerRankModeStats;
}

/** One dedicated server as shown in Mordhau's PlayFab server browser listing. */
export interface GameServerListing {
  /** Game (not RCON) address of the server. */
  host: string;
  port: number;
  /** PlayFab `RunTime` for the game session; `null` when the listing omits it. */
  runTime: number | null;
  /**
   * mod.io IDs from `Tags.Mods`. Empty when the server lists no mods (Mordhau sends no `Mods` tag
   * and `IsModded: "false"` for those). `null` when the entry does not say either way: `Tags` or
   * `Mods` unreadable, or `Mods` absent without `IsModded` being false.
   */
  modIds: string[] | null;
  /** `Tags.IsModded`; `null` when the listing omits it. */
  isModded: boolean | null;
}

export interface PlayFabLogger {
  debug?(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error?(obj: Record<string, unknown>, msg?: string): void;
}

export interface PlayerCacheQueryLike<T> {
  lean(): PromiseLike<readonly T[]>;
}

/**
 * Minimal persistence surface satisfied directly by Mongoose `PlayerCacheModel`
 * and by lightweight unit-test doubles.
 */
export interface PlayerCacheModelLike {
  find(filter: Record<string, unknown>): PlayerCacheQueryLike<PlayerCache>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { upsert?: boolean },
  ): PromiseLike<unknown>;
  bulkWrite?: (
    operations: Array<{
      updateOne: {
        filter: Record<string, unknown>;
        update: Record<string, unknown>;
        upsert?: boolean;
      };
    }>,
    options?: { ordered?: boolean },
  ) => PromiseLike<unknown>;
}

export interface PlayFabServiceOptions {
  /** PlayFab title ID (defaults to Mordhau's `12D56`). */
  titleId?: string;
  /** PlayFab Client API custom ID (from `PLAYFAB_CUSTOM_ID`). */
  playFabCustomId?: string;
  /** Optional PlayFab Server API secret key (uses `/Server/*` with `X-SecretKey` when set). */
  playFabSecretKey?: string;
  /** Optional Steam Web API key (from `STEAM_API_KEY`); omits Steam enrichment when absent. */
  steamApiKey?: string;
  /** Optional HTTPS PlayFab API base URL override. */
  playFabBaseUrl?: string;
  /** Optional HTTPS Steam Web API base URL override (strictly HTTPS). */
  steamApiBaseUrl?: string;
  /** Cache TTL in milliseconds (defaults to 15 minutes). */
  cacheTtlMs?: number;
  /** Maximum entries kept in the L1 in-memory LRU cache (defaults to 2000). */
  maxCacheEntries?: number;
  /** Per-request HTTP timeout in milliseconds via `AbortSignal.timeout` (defaults to 10s). */
  requestTimeoutMs?: number;
  /** Maximum concurrent PlayFab profile requests during batch lookups (defaults to 5). */
  maxConcurrency?: number;
  /** Optional MongoDB `PlayerCacheModel` (or test double) for L2 persistence. */
  cacheModel?: PlayerCacheModelLike | null;
  /** Injectable fetch function (defaults to `globalThis.fetch`). */
  fetch?: typeof globalThis.fetch;
  /** Injectable wall-clock function returning epoch ms (defaults to `Date.now`). */
  now?: () => number;
  /** Optional structured logger. */
  logger?: PlayFabLogger;
}

/** Returns true if `value` is a valid individual SteamID64 string (`76561197960265728`..`76561202255233023`). */
export function isValidSteamId64(value: string): boolean {
  return normalizeSteamId64(value) !== null;
}

/** Normalizes a 14-16 char hexadecimal PlayFab ID to uppercase, or returns `null` if invalid. */
export function normalizePlayFabId(value: string): string | null {
  const trimmed = value.trim();
  if (!PLAYFAB_ID_REGEX.test(trimmed)) return null;
  return trimmed.toUpperCase();
}

/** Normalizes a valid individual SteamID64 string (`76561197960265728`..`76561202255233023`), or returns `null`. */
export function normalizeSteamId64(value: string): string | null {
  const trimmed = value.trim();
  if (!STEAM_ID_64_REGEX.test(trimmed)) return null;
  const numeric = BigInt(trimmed);
  if (numeric < STEAM_ID_64_MIN || numeric > STEAM_ID_64_MAX) return null;
  return trimmed;
}

/** Parses and normalizes either a PlayFab ID (14-16 hex) or a SteamID64 (17 digits). */
export function parsePlayerId(value: string): ParsedPlayerId | null {
  const playFabId = normalizePlayFabId(value);
  if (playFabId !== null) {
    return { kind: 'playfab', id: playFabId };
  }
  const steamId = normalizeSteamId64(value);
  if (steamId !== null) {
    return { kind: 'steam', id: steamId };
  }
  return null;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/** Bounded LRU map with per-entry TTL expiry. */
class BoundedTtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(maxEntries: number, now: () => number) {
    this.maxEntries = maxEntries;
    this.now = now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): T | undefined {
    if (this.maxEntries <= 0) return undefined;
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh LRU order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, expiresAt: number): void {
    if (this.maxEntries <= 0) return;
    if (expiresAt <= this.now()) return;
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Prevent unhandledRejection when a batch caller settles via allSettled or discards errors.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeHttpsUrl(value: unknown): string | undefined {
  const str = asNonEmptyString(value);
  if (!str) return undefined;
  try {
    const parsed = new URL(str);
    return parsed.protocol === 'https:' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function assertHttpsBaseUrl(rawUrl: string, label: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new PlayFabConfigError(`${label} must be a valid HTTPS URL`, { cause: err });
  }
  if (parsed.protocol !== 'https:') {
    throw new PlayFabConfigError(`${label} must strictly use HTTPS (got "${parsed.protocol}")`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function dedupePlatformIds(ids: readonly PlatformId[]): PlatformId[] {
  const seen = new Set<string>();
  const out: PlatformId[] = [];
  for (const item of ids) {
    const cleanId = item.id.trim();
    if (!cleanId) continue;
    const normalizedId = item.platform === 'playfab' ? cleanId.toUpperCase() : cleanId;
    const key = `${item.platform}:${normalizedId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ platform: item.platform, id: normalizedId });
  }
  return out;
}

function cloneProfile(profile: PlayerProfile): PlayerProfile {
  return {
    playFabId: profile.playFabId,
    ...(profile.steamId !== undefined ? { steamId: profile.steamId } : {}),
    name: profile.name,
    ...(profile.avatarUrl !== undefined ? { avatarUrl: profile.avatarUrl } : {}),
    previousNames: [...profile.previousNames],
    platformIds: profile.platformIds.map((p) => ({ platform: p.platform, id: p.id })),
    updatedAt: new Date(profile.updatedAt.getTime()),
    expiresAt: new Date(profile.expiresAt.getTime()),
  };
}

const RANK_STAT_NAMES = {
  teamfight: { mmr: 'TeamfightRank', fights: 'TeamfightRankSamples' },
  duel: { mmr: 'DuelRank', fights: 'DuelRankSamples' },
  casual: { mmr: 'CasualRank', fights: 'CasualRankSamples' },
} as const;

function cloneRankStats(stats: PlayerRankStats): PlayerRankStats {
  return {
    teamfight: { ...stats.teamfight },
    duel: { ...stats.duel },
    casual: { ...stats.casual },
  };
}

function parseRankStats(
  statistics: readonly { StatisticName: string; Value: number }[],
): PlayerRankStats {
  const values = new Map<string, number>();
  for (const stat of statistics) {
    values.set(stat.StatisticName, stat.Value);
  }
  const readMode = (names: { mmr: string; fights: string }): PlayerRankModeStats => ({
    mmr: values.get(names.mmr) ?? 0,
    fights: values.get(names.fights) ?? 0,
  });
  return {
    teamfight: readMode(RANK_STAT_NAMES.teamfight),
    duel: readMode(RANK_STAT_NAMES.duel),
    casual: readMode(RANK_STAT_NAMES.casual),
  };
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      const item = items[current];
      if (item !== undefined) {
        await worker(item);
      }
    }
  });
  await Promise.all(runners);
}

interface RawPlayFabProfile {
  playFabId: string;
  name?: string;
  steamId?: string;
  avatarUrl?: string;
  platformIds: PlatformId[];
}

/**
 * PlayFab & Steam player lookup service with two-tier TTL caching (bounded L1 LRU +
 * optional L2 MongoDB `PlayerCacheModel`) and single-flight request deduplication.
 *
 * Failed HTTP requests, transient API errors, and unresolved/not-found lookups are
 * never cached in memory or persisted to MongoDB.
 */
export class PlayFabService {
  private readonly titleId: string;
  private readonly playFabCustomId?: string;
  private readonly playFabSecretKey?: string;
  private readonly steamApiKey?: string;
  private readonly playFabBaseUrl: string;
  private readonly steamApiBaseUrl: string;
  private readonly cacheTtlMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly cacheModel: PlayerCacheModelLike | null;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly logger?: PlayFabLogger;

  private readonly profileCache: BoundedTtlCache<PlayerProfile>;
  private readonly steamToPlayFabCache: BoundedTtlCache<string>;
  private readonly statsCache: BoundedTtlCache<PlayerRankStats>;

  private readonly inFlightPlayFab = new Map<string, Promise<PlayerProfile | null>>();
  private readonly inFlightSteam = new Map<string, Promise<PlayerProfile | null>>();
  private readonly inFlightSteamToPlayFab = new Map<string, Promise<string | null>>();
  private readonly inFlightStats = new Map<string, Promise<PlayerRankStats | null>>();

  private sessionTicket: string | null = null;
  private inFlightLogin: Promise<string> | null = null;

  constructor(options: PlayFabServiceOptions = {}) {
    const titleId = asNonEmptyString(options.titleId ?? DEFAULT_PLAYFAB_TITLE_ID);
    if (!titleId || !/^[A-Za-z0-9]+$/.test(titleId)) {
      throw new PlayFabConfigError('titleId must be a non-empty alphanumeric PlayFab Title ID');
    }
    this.titleId = titleId.toUpperCase();
    this.playFabCustomId = asNonEmptyString(options.playFabCustomId);
    this.playFabSecretKey = asNonEmptyString(options.playFabSecretKey);
    this.steamApiKey = asNonEmptyString(options.steamApiKey);

    this.playFabBaseUrl = assertHttpsBaseUrl(
      options.playFabBaseUrl ?? `https://${this.titleId.toLowerCase()}.playfabapi.com`,
      'playFabBaseUrl',
    );
    this.steamApiBaseUrl = assertHttpsBaseUrl(
      options.steamApiBaseUrl ?? DEFAULT_STEAM_API_BASE_URL,
      'steamApiBaseUrl',
    );

    const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    if (!Number.isFinite(cacheTtlMs) || cacheTtlMs <= 0) {
      throw new PlayFabConfigError('cacheTtlMs must be a positive finite number');
    }
    this.cacheTtlMs = cacheTtlMs;

    const maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    if (!Number.isInteger(maxCacheEntries) || maxCacheEntries < 0) {
      throw new PlayFabConfigError('maxCacheEntries must be a non-negative integer');
    }

    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
      throw new PlayFabConfigError('requestTimeoutMs must be a positive finite number');
    }
    this.requestTimeoutMs = requestTimeoutMs;

    const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new PlayFabConfigError('maxConcurrency must be a positive integer');
    }
    this.maxConcurrency = maxConcurrency;

    this.cacheModel = options.cacheModel ?? null;
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;

    this.profileCache = new BoundedTtlCache<PlayerProfile>(maxCacheEntries, this.now);
    this.steamToPlayFabCache = new BoundedTtlCache<string>(maxCacheEntries, this.now);
    this.statsCache = new BoundedTtlCache<PlayerRankStats>(maxCacheEntries, this.now);
  }

  /** Number of PlayFab player profiles currently held in the L1 in-memory cache. */
  get memoryCacheSize(): number {
    return this.profileCache.size;
  }

  /** Clears all L1 in-memory caches (does not touch MongoDB). */
  clearMemoryCache(): void {
    this.profileCache.clear();
    this.steamToPlayFabCache.clear();
    this.statsCache.clear();
  }

  /**
   * Looks up a single player by either a 14-16 char hex PlayFab ID or a 17-digit SteamID64.
   * Returns `null` if the player does not exist (without caching the miss).
   */
  async lookupPlayer(id: string): Promise<PlayerProfile | null> {
    const parsed = parsePlayerId(id);
    if (!parsed) {
      throw new PlayFabInvalidIdError(id);
    }
    return parsed.kind === 'playfab'
      ? this.lookupByPlayFabId(parsed.id)
      : this.lookupBySteamId(parsed.id);
  }

  /**
   * Looks up Mordhau ranked statistics (Teamfight/Duel/Casual MMR and fight counts) for a
   * canonical PlayFab ID. Successful non-empty results are cached for `cacheTtlMs`; failures,
   * timeouts and responses without `PlayerStatistics` are never cached and can be retried.
   * Returns `null` when PlayFab omitted `PlayerStatistics` (statistics unavailable); an empty
   * `PlayerStatistics` array is a genuine 0/0 result.
   */
  async lookupPlayerStats(rawPlayFabId: string): Promise<PlayerRankStats | null> {
    const playFabId = normalizePlayFabId(rawPlayFabId);
    if (!playFabId) {
      throw new PlayFabInvalidIdError(
        rawPlayFabId,
        `Invalid PlayFab ID "${rawPlayFabId}": must be 14-16 hexadecimal characters`,
      );
    }

    const cached = this.statsCache.get(playFabId);
    if (cached) return cloneRankStats(cached);

    const existing = this.inFlightStats.get(playFabId);
    if (existing) {
      const stats = await existing;
      return stats ? cloneRankStats(stats) : null;
    }

    const promise = this.fetchPlayerStats(playFabId)
      .then((stats) => {
        if (stats) {
          this.statsCache.set(playFabId, cloneRankStats(stats), this.now() + this.cacheTtlMs);
        }
        return stats;
      })
      .finally(() => {
        this.inFlightStats.delete(playFabId);
      });
    this.inFlightStats.set(playFabId, promise);

    const stats = await promise;
    return stats ? cloneRankStats(stats) : null;
  }

  /**
   * Reads Mordhau's server browser listing (`/Client/GetCurrentGames`). Never cached: callers
   * want the live state. Needs `playFabCustomId`, because the listing is a Client API call.
   */
  async listGameServers(): Promise<GameServerListing[]> {
    const endpoint = '/Client/GetCurrentGames';
    if (!this.playFabCustomId) {
      throw new PlayFabConfigError(
        'The server listing needs playFabCustomId (PLAYFAB_CUSTOM_ID): it is a Client API call',
      );
    }
    const data = await this.clientPlayFabPost(endpoint, {});
    const parsed = playFabCurrentGamesDataSchema.safeParse(data);
    if (!parsed.success || !parsed.data.Games) {
      throw new PlayFabApiError(endpoint, `PlayFab ${endpoint} returned an invalid server listing`);
    }
    const listings: GameServerListing[] = [];
    for (const game of parsed.data.Games) {
      const listing = parseGameListing(game);
      if (listing) listings.push(listing);
    }
    return listings;
  }

  /** Looks up a single player by canonical 14-16 char hexadecimal PlayFab ID. */
  async lookupByPlayFabId(rawPlayFabId: string): Promise<PlayerProfile | null> {
    const playFabId = normalizePlayFabId(rawPlayFabId);
    if (!playFabId) {
      throw new PlayFabInvalidIdError(
        rawPlayFabId,
        `Invalid PlayFab ID "${rawPlayFabId}": must be 14-16 hexadecimal characters`,
      );
    }

    const cached = this.profileCache.get(playFabId);
    if (cached) return cloneProfile(cached);

    const existing = this.inFlightPlayFab.get(playFabId);
    if (existing) {
      const profile = await existing;
      return profile ? cloneProfile(profile) : null;
    }

    const promise = this.fetchSingleByPlayFabId(playFabId).finally(() => {
      this.inFlightPlayFab.delete(playFabId);
    });
    this.inFlightPlayFab.set(playFabId, promise);

    const profile = await promise;
    return profile ? cloneProfile(profile) : null;
  }

  /** Looks up a single player by 17-digit SteamID64 (SteamID -> PlayFab ID -> profile). */
  async lookupBySteamId(rawSteamId: string): Promise<PlayerProfile | null> {
    const steamId = normalizeSteamId64(rawSteamId);
    if (!steamId) {
      throw new PlayFabInvalidIdError(
        rawSteamId,
        `Invalid SteamID64 "${rawSteamId}": must be a 17-digit numeric string`,
      );
    }

    const cached = this.getMemoryProfileBySteamId(steamId);
    if (cached) return cloneProfile(cached);

    const existing = this.inFlightSteam.get(steamId);
    if (existing) {
      const profile = await existing;
      return profile ? cloneProfile(profile) : null;
    }

    const promise = this.fetchSingleBySteamId(steamId).finally(() => {
      this.inFlightSteam.delete(steamId);
    });
    this.inFlightSteam.set(steamId, promise);

    const profile = await promise;
    return profile ? cloneProfile(profile) : null;
  }

  /**
   * Resolves a single 17-digit SteamID64 to its canonical uppercase PlayFab ID.
   * Returns `null` when SteamID has no linked PlayFab account (never cached).
   */
  async resolveSteamId(rawSteamId: string): Promise<string | null> {
    const steamId = normalizeSteamId64(rawSteamId);
    if (!steamId) {
      throw new PlayFabInvalidIdError(
        rawSteamId,
        `Invalid SteamID64 "${rawSteamId}": must be a 17-digit numeric string`,
      );
    }

    const cached = this.steamToPlayFabCache.get(steamId);
    if (cached) return cached;

    const existing = this.inFlightSteamToPlayFab.get(steamId);
    if (existing) return existing;

    const promise = this.fetchSingleSteamToPlayFab(steamId).finally(() => {
      this.inFlightSteamToPlayFab.delete(steamId);
    });
    this.inFlightSteamToPlayFab.set(steamId, promise);
    return promise;
  }

  /**
   * Resolves a batch of 17-digit SteamID64s to PlayFab IDs with deduplication, L1/L2 cache
   * checks, single-flight joining, and PlayFab 25-ID chunking.
   */
  async resolveSteamIds(rawSteamIds: readonly string[]): Promise<Map<string, string>> {
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawSteamIds) {
      const id = normalizeSteamId64(raw);
      if (!id) {
        throw new PlayFabInvalidIdError(
          raw,
          `Invalid SteamID64 "${raw}": must be a 17-digit numeric string`,
        );
      }
      if (!seen.has(id)) {
        seen.add(id);
        normalized.push(id);
      }
    }

    const results = new Map<string, string>();
    if (normalized.length === 0) return results;

    const joinWaiters: Array<{ steamId: string; promise: Promise<string | null> }> = [];
    const needLookup: string[] = [];

    for (const steamId of normalized) {
      const cached = this.steamToPlayFabCache.get(steamId);
      if (cached) {
        results.set(steamId, cached);
        continue;
      }
      const inFlight = this.inFlightSteamToPlayFab.get(steamId);
      if (inFlight) {
        joinWaiters.push({ steamId, promise: inFlight });
        continue;
      }
      needLookup.push(steamId);
    }

    // Register deferred single-flight entries synchronously before any await.
    const ownDeferred = new Map<string, Deferred<string | null>>();
    for (const steamId of needLookup) {
      const deferred = createDeferred<string | null>();
      ownDeferred.set(steamId, deferred);
      this.inFlightSteamToPlayFab.set(steamId, deferred.promise);
    }

    const settled = new Set<string>();
    const finishSuccess = (steamId: string, playFabId: string | null): void => {
      if (settled.has(steamId)) return;
      settled.add(steamId);
      this.inFlightSteamToPlayFab.delete(steamId);
      if (playFabId !== null) {
        results.set(steamId, playFabId);
      }
      ownDeferred.get(steamId)?.resolve(playFabId);
    };
    const finishError = (steamId: string, err: unknown): void => {
      if (settled.has(steamId)) return;
      settled.add(steamId);
      this.inFlightSteamToPlayFab.delete(steamId);
      ownDeferred.get(steamId)?.reject(err);
    };

    try {
      if (needLookup.length > 0) {
        const dbDocs = await this.readCacheBySteamIds(needLookup);
        const remainingForApi: string[] = [];
        for (const steamId of needLookup) {
          const doc = dbDocs.get(steamId);
          if (doc) {
            this.putInMemoryCache(doc);
            finishSuccess(steamId, doc.playFabId);
          } else {
            remainingForApi.push(steamId);
          }
        }

        if (remainingForApi.length > 0) {
          this.assertPlayFabConfigured();
          const chunks = chunkArray(remainingForApi, PLAYFAB_STEAM_BATCH_LIMIT);
          for (const chunk of chunks) {
            try {
              const mapped = await this.callPlayFabSteamToPlayFab(chunk);
              const expiresAt = this.now() + this.cacheTtlMs;
              for (const steamId of chunk) {
                const playFabId = mapped.get(steamId) ?? null;
                if (playFabId !== null) {
                  this.steamToPlayFabCache.set(steamId, playFabId, expiresAt);
                }
                finishSuccess(steamId, playFabId);
              }
            } catch (err) {
              for (const steamId of chunk) {
                finishError(steamId, err);
              }
              throw err;
            }
          }
        }
      }
    } catch (err) {
      for (const steamId of needLookup) {
        finishError(steamId, err);
      }
      throw err;
    } finally {
      for (const steamId of needLookup) {
        finishSuccess(steamId, null);
      }
    }

    if (joinWaiters.length > 0) {
      const joined = await Promise.all(
        joinWaiters.map(async ({ steamId, promise }) => ({ steamId, playFabId: await promise })),
      );
      for (const { steamId, playFabId } of joined) {
        if (playFabId !== null) {
          results.set(steamId, playFabId);
        }
      }
    }

    return results;
  }

  /**
   * Batch player lookup accepting any mix of 14-16 char hex PlayFab IDs and 17-digit SteamID64s.
   *
   * Returns a `Map` keyed by each normalized input ID (uppercase PlayFab ID or 17-digit SteamID64).
   * Deduplicates inputs, joins concurrent in-flight lookups, batches L2 Mongo reads, Steam->PlayFab
   * resolution (25/request), Steam summaries (100/request), and L2 Mongo upserts.
   * Failed or unresolved IDs are omitted and never cached.
   */
  async lookupPlayers(rawIds: readonly string[]): Promise<Map<string, PlayerProfile>> {
    const parsedPlayFabIds: string[] = [];
    const parsedSteamIds: string[] = [];
    const seenPlayFab = new Set<string>();
    const seenSteam = new Set<string>();

    for (const raw of rawIds) {
      const parsed = parsePlayerId(raw);
      if (!parsed) {
        throw new PlayFabInvalidIdError(raw);
      }
      if (parsed.kind === 'playfab') {
        if (!seenPlayFab.has(parsed.id)) {
          seenPlayFab.add(parsed.id);
          parsedPlayFabIds.push(parsed.id);
        }
      } else if (!seenSteam.has(parsed.id)) {
        seenSteam.add(parsed.id);
        parsedSteamIds.push(parsed.id);
      }
    }

    const results = new Map<string, PlayerProfile>();
    if (parsedPlayFabIds.length === 0 && parsedSteamIds.length === 0) {
      return results;
    }

    const joinWaiters: Array<{ key: string; promise: Promise<PlayerProfile | null> }> = [];
    const needPlayFab: string[] = [];
    const needSteam: string[] = [];

    for (const playFabId of parsedPlayFabIds) {
      const cached = this.profileCache.get(playFabId);
      if (cached) {
        results.set(playFabId, cloneProfile(cached));
        continue;
      }
      const inFlight = this.inFlightPlayFab.get(playFabId);
      if (inFlight) {
        joinWaiters.push({ key: playFabId, promise: inFlight });
        continue;
      }
      needPlayFab.push(playFabId);
    }

    for (const steamId of parsedSteamIds) {
      const cached = this.getMemoryProfileBySteamId(steamId);
      if (cached) {
        results.set(steamId, cloneProfile(cached));
        continue;
      }
      const inFlight = this.inFlightSteam.get(steamId);
      if (inFlight) {
        joinWaiters.push({ key: steamId, promise: inFlight });
        continue;
      }
      needSteam.push(steamId);
    }

    // Register deferred single-flight entries synchronously before any await.
    const ownPlayFabDeferred = new Map<string, Deferred<PlayerProfile | null>>();
    const ownSteamDeferred = new Map<string, Deferred<PlayerProfile | null>>();
    const registerOwnPlayFab = (playFabId: string): void => {
      if (ownPlayFabDeferred.has(playFabId) || this.inFlightPlayFab.has(playFabId)) return;
      const deferred = createDeferred<PlayerProfile | null>();
      ownPlayFabDeferred.set(playFabId, deferred);
      this.inFlightPlayFab.set(playFabId, deferred.promise);
    };

    for (const playFabId of needPlayFab) {
      registerOwnPlayFab(playFabId);
    }
    for (const steamId of needSteam) {
      const deferred = createDeferred<PlayerProfile | null>();
      ownSteamDeferred.set(steamId, deferred);
      this.inFlightSteam.set(steamId, deferred.promise);
    }

    const requestedPlayFabSet = new Set(needPlayFab);
    const settledPlayFab = new Set<string>();
    const settledSteam = new Set<string>();

    const settlePlayFab = (playFabId: string, profile: PlayerProfile | null): void => {
      if (settledPlayFab.has(playFabId)) return;
      settledPlayFab.add(playFabId);
      if (ownPlayFabDeferred.has(playFabId)) {
        this.inFlightPlayFab.delete(playFabId);
      }
      if (profile && requestedPlayFabSet.has(playFabId)) {
        results.set(playFabId, cloneProfile(profile));
      }
      ownPlayFabDeferred.get(playFabId)?.resolve(profile);
    };
    const rejectPlayFab = (playFabId: string, err: unknown): void => {
      if (settledPlayFab.has(playFabId)) return;
      settledPlayFab.add(playFabId);
      if (ownPlayFabDeferred.has(playFabId)) {
        this.inFlightPlayFab.delete(playFabId);
      }
      ownPlayFabDeferred.get(playFabId)?.reject(err);
    };
    const settleSteam = (steamId: string, profile: PlayerProfile | null): void => {
      if (settledSteam.has(steamId)) return;
      settledSteam.add(steamId);
      this.inFlightSteam.delete(steamId);
      if (profile) {
        results.set(steamId, cloneProfile(profile));
      }
      ownSteamDeferred.get(steamId)?.resolve(profile);
    };
    const rejectSteam = (steamId: string, err: unknown): void => {
      if (settledSteam.has(steamId)) return;
      settledSteam.add(steamId);
      this.inFlightSteam.delete(steamId);
      ownSteamDeferred.get(steamId)?.reject(err);
    };

    const attachSteamIfMissing = (profile: PlayerProfile, steamId: string): PlayerProfile => {
      if (profile.steamId !== undefined) return profile;
      const enriched: PlayerProfile = {
        ...profile,
        steamId,
        platformIds: dedupePlatformIds([
          ...profile.platformIds,
          { platform: 'steam', id: steamId },
        ]),
      };
      this.putInMemoryCache(enriched);
      return enriched;
    };

    try {
      const playFabIdsToFetch = new Set<string>();
      const steamIdsByPlayFab = new Map<string, string[]>();
      const knownSteamByPlayFab = new Map<string, string>();
      const externalSteamJoins: Array<{
        steamId: string;
        promise: Promise<PlayerProfile | null>;
      }> = [];

      const linkSteamToPlayFab = (steamId: string, playFabId: string): void => {
        const list = steamIdsByPlayFab.get(playFabId) ?? [];
        list.push(steamId);
        steamIdsByPlayFab.set(playFabId, list);
        knownSteamByPlayFab.set(playFabId, steamId);
      };

      // Step 1: L2 MongoDB batch lookups for uncached PlayFab and Steam IDs.
      const [dbPlayFabHits, dbSteamHits] = await Promise.all([
        this.readCacheByPlayFabIds(needPlayFab),
        this.readCacheBySteamIds(needSteam),
      ]);

      for (const playFabId of needPlayFab) {
        const hit = dbPlayFabHits.get(playFabId);
        if (hit) {
          this.putInMemoryCache(hit);
          settlePlayFab(playFabId, hit);
        } else {
          playFabIdsToFetch.add(playFabId);
        }
      }

      const steamNeedingIdResolution: string[] = [];
      for (const steamId of needSteam) {
        const hit = dbSteamHits.get(steamId);
        if (hit) {
          this.putInMemoryCache(hit);
          settleSteam(steamId, hit);
          continue;
        }
        const mappedPlayFabId = this.steamToPlayFabCache.get(steamId);
        if (mappedPlayFabId) {
          const alreadyResolved =
            results.get(mappedPlayFabId) ?? this.profileCache.get(mappedPlayFabId);
          if (alreadyResolved) {
            settleSteam(steamId, attachSteamIfMissing(alreadyResolved, steamId));
            continue;
          }
          const externalInFlight = this.inFlightPlayFab.get(mappedPlayFabId);
          if (externalInFlight && !ownPlayFabDeferred.has(mappedPlayFabId)) {
            externalSteamJoins.push({ steamId, promise: externalInFlight });
          } else {
            registerOwnPlayFab(mappedPlayFabId);
            linkSteamToPlayFab(steamId, mappedPlayFabId);
            playFabIdsToFetch.add(mappedPlayFabId);
          }
        } else {
          steamNeedingIdResolution.push(steamId);
        }
      }

      // Step 2: Resolve remaining SteamIDs -> PlayFab IDs in PlayFab batches of 25.
      if (steamNeedingIdResolution.length > 0) {
        this.assertPlayFabConfigured();
        const chunks = chunkArray(steamNeedingIdResolution, PLAYFAB_STEAM_BATCH_LIMIT);
        const resolvedPlayFabIdsForDbCheck: string[] = [];
        const steamWaitingForDbCheck: Array<{ steamId: string; playFabId: string }> = [];

        for (const chunk of chunks) {
          try {
            const mapped = await this.callPlayFabSteamToPlayFab(chunk);
            const expiresAt = this.now() + this.cacheTtlMs;
            for (const steamId of chunk) {
              const playFabId = mapped.get(steamId);
              if (!playFabId) {
                settleSteam(steamId, null);
                continue;
              }
              this.steamToPlayFabCache.set(steamId, playFabId, expiresAt);

              const inMem = results.get(playFabId) ?? this.profileCache.get(playFabId);
              if (inMem) {
                settleSteam(steamId, attachSteamIfMissing(inMem, steamId));
                continue;
              }

              if (playFabIdsToFetch.has(playFabId)) {
                linkSteamToPlayFab(steamId, playFabId);
                continue;
              }

              const externalInFlight = this.inFlightPlayFab.get(playFabId);
              if (externalInFlight && !ownPlayFabDeferred.has(playFabId)) {
                externalSteamJoins.push({ steamId, promise: externalInFlight });
                continue;
              }

              resolvedPlayFabIdsForDbCheck.push(playFabId);
              steamWaitingForDbCheck.push({ steamId, playFabId });
            }
          } catch (err) {
            if (err instanceof PlayFabConfigError) {
              for (const steamId of chunk) rejectSteam(steamId, err);
              throw err;
            }
            this.logger?.warn(
              { err, chunkSize: chunk.length },
              'PlayFab batch SteamID resolution chunk failed',
            );
            for (const steamId of chunk) {
              rejectSteam(steamId, err);
            }
          }
        }

        // Check L2 Mongo once for newly resolved PlayFab IDs (e.g., cached under PlayFab ID only).
        if (resolvedPlayFabIdsForDbCheck.length > 0) {
          const secondaryDbHits = await this.readCacheByPlayFabIds(resolvedPlayFabIdsForDbCheck);
          for (const { steamId, playFabId } of steamWaitingForDbCheck) {
            const hit = secondaryDbHits.get(playFabId);
            if (hit) {
              const enriched = attachSteamIfMissing(hit, steamId);
              this.putInMemoryCache(enriched);
              settleSteam(steamId, enriched);
            } else {
              const externalInFlight = this.inFlightPlayFab.get(playFabId);
              if (externalInFlight && !ownPlayFabDeferred.has(playFabId)) {
                externalSteamJoins.push({ steamId, promise: externalInFlight });
              } else {
                registerOwnPlayFab(playFabId);
                linkSteamToPlayFab(steamId, playFabId);
                playFabIdsToFetch.add(playFabId);
              }
            }
          }
        }
      }

      // Step 3: Fetch PlayFab profiles with bounded concurrency.
      const fetchList = [...playFabIdsToFetch];
      if (fetchList.length > 0) {
        this.assertPlayFabConfigured();

        const rawProfiles = new Map<string, RawPlayFabProfile>();
        const failedPlayFab = new Map<string, unknown>();
        const notFoundPlayFab = new Set<string>();

        await runWithConcurrency(fetchList, this.maxConcurrency, async (playFabId) => {
          try {
            const raw = await this.fetchPlayFabRawProfile(
              playFabId,
              knownSteamByPlayFab.get(playFabId),
            );
            if (raw === null) {
              notFoundPlayFab.add(playFabId);
            } else {
              rawProfiles.set(playFabId, raw);
            }
          } catch (err) {
            if (err instanceof PlayFabConfigError) {
              throw err;
            }
            failedPlayFab.set(playFabId, err);
            this.logger?.warn({ err, playFabId }, 'PlayFab profile lookup failed in batch');
          }
        });

        for (const playFabId of notFoundPlayFab) {
          settlePlayFab(playFabId, null);
          for (const steamId of steamIdsByPlayFab.get(playFabId) ?? []) {
            settleSteam(steamId, null);
          }
        }
        for (const [playFabId, err] of failedPlayFab) {
          rejectPlayFab(playFabId, err);
          for (const steamId of steamIdsByPlayFab.get(playFabId) ?? []) {
            rejectSteam(steamId, err);
          }
        }

        // Step 4: Optional HTTPS Steam enrichment in batches of 100.
        const steamIdsForEnrichment = new Set<string>();
        for (const raw of rawProfiles.values()) {
          if (raw.steamId) {
            steamIdsForEnrichment.add(raw.steamId);
          }
        }
        let steamSummaries = new Map<string, SteamProfile>();
        if (this.steamApiKey && steamIdsForEnrichment.size > 0) {
          steamSummaries = await this.fetchSteamSummariesBestEffort([...steamIdsForEnrichment]);
        }

        // Step 5: Finalize valid profiles, populate L1 cache, and batch-upsert L2 Mongo.
        const profilesToPersist: PlayerProfile[] = [];
        for (const [playFabId, raw] of rawProfiles) {
          const steamProfile = raw.steamId ? steamSummaries.get(raw.steamId) : undefined;
          const profile = this.buildFinalProfile(raw, steamProfile);
          if (!profile) {
            settlePlayFab(playFabId, null);
            for (const steamId of steamIdsByPlayFab.get(playFabId) ?? []) {
              settleSteam(steamId, null);
            }
            continue;
          }
          this.putInMemoryCache(profile);
          profilesToPersist.push(profile);
          settlePlayFab(playFabId, profile);
          for (const steamId of steamIdsByPlayFab.get(playFabId) ?? []) {
            settleSteam(steamId, profile);
          }
        }

        if (profilesToPersist.length > 0) {
          await this.persistProfiles(profilesToPersist);
        }
      }

      // Resolve any Steam lookups that joined an external in-flight PlayFab lookup.
      if (externalSteamJoins.length > 0) {
        await Promise.all(
          externalSteamJoins.map(async ({ steamId, promise }) => {
            try {
              const profile = await promise;
              settleSteam(steamId, profile ? attachSteamIfMissing(profile, steamId) : null);
            } catch (err) {
              rejectSteam(steamId, err);
            }
          }),
        );
      }
    } catch (err) {
      for (const playFabId of ownPlayFabDeferred.keys()) rejectPlayFab(playFabId, err);
      for (const steamId of needSteam) rejectSteam(steamId, err);
      throw err;
    } finally {
      for (const playFabId of ownPlayFabDeferred.keys()) settlePlayFab(playFabId, null);
      for (const steamId of needSteam) settleSteam(steamId, null);
    }

    if (joinWaiters.length > 0) {
      const settledJoins = await Promise.allSettled(
        joinWaiters.map(async ({ key, promise }) => ({ key, profile: await promise })),
      );
      for (const outcome of settledJoins) {
        if (outcome.status === 'fulfilled' && outcome.value.profile !== null) {
          results.set(outcome.value.key, cloneProfile(outcome.value.profile));
        }
      }
    }

    return results;
  }

  /**
   * Looks up a single Steam Web API player summary strictly over HTTPS.
   * Returns `null` when `steamApiKey` is not configured or Steam reports no matching player.
   */
  async lookupSteamProfile(rawSteamId: string): Promise<SteamProfile | null> {
    const steamId = normalizeSteamId64(rawSteamId);
    if (!steamId) {
      throw new PlayFabInvalidIdError(
        rawSteamId,
        `Invalid SteamID64 "${rawSteamId}": must be a 17-digit numeric string`,
      );
    }
    if (!this.steamApiKey) return null;
    const map = await this.lookupSteamProfiles([steamId]);
    return map.get(steamId) ?? null;
  }

  /**
   * Looks up Steam Web API player summaries in batches of up to 100 strictly over HTTPS.
   * Returns an empty `Map` when `steamApiKey` is not configured.
   */
  async lookupSteamProfiles(rawSteamIds: readonly string[]): Promise<Map<string, SteamProfile>> {
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawSteamIds) {
      const id = normalizeSteamId64(raw);
      if (!id) {
        throw new PlayFabInvalidIdError(
          raw,
          `Invalid SteamID64 "${raw}": must be a 17-digit numeric string`,
        );
      }
      if (!seen.has(id)) {
        seen.add(id);
        normalized.push(id);
      }
    }

    const results = new Map<string, SteamProfile>();
    if (!this.steamApiKey || normalized.length === 0) {
      return results;
    }

    const chunks = chunkArray(normalized, STEAM_SUMMARY_BATCH_LIMIT);
    for (const chunk of chunks) {
      const chunkMap = await this.callSteamPlayerSummaries(chunk);
      for (const [steamId, profile] of chunkMap) {
        results.set(steamId, profile);
      }
    }
    return results;
  }

  private getMemoryProfileBySteamId(steamId: string): PlayerProfile | undefined {
    const playFabId = this.steamToPlayFabCache.get(steamId);
    if (!playFabId) return undefined;
    return this.profileCache.get(playFabId);
  }

  private putInMemoryCache(profile: PlayerProfile): void {
    const expiresAtMs = profile.expiresAt.getTime();
    if (expiresAtMs <= this.now()) return;
    const stored = cloneProfile(profile);
    this.profileCache.set(stored.playFabId, stored, expiresAtMs);
    if (stored.steamId) {
      this.steamToPlayFabCache.set(stored.steamId, stored.playFabId, expiresAtMs);
    }
  }

  private assertPlayFabConfigured(): void {
    if (!this.playFabSecretKey && !this.playFabCustomId) {
      throw new PlayFabConfigError(
        'PlayFab credentials are missing: configure playFabCustomId (PLAYFAB_CUSTOM_ID) or playFabSecretKey',
      );
    }
  }

  private async fetchPlayerStats(playFabId: string): Promise<PlayerRankStats | null> {
    this.assertPlayFabConfigured();
    const endpoint =
      this.playFabSecretKey !== undefined
        ? '/Server/GetPlayerCombinedInfo'
        : '/Client/GetPlayerCombinedInfo';
    const data = await this.playFabPost(endpoint, {
      PlayFabId: playFabId,
      InfoRequestParameters: { GetPlayerStatistics: true },
    });
    const parsed = playFabCombinedInfoDataSchema.safeParse(data);
    if (!parsed.success) {
      throw new PlayFabApiError(
        endpoint,
        `PlayFab ${endpoint} returned an invalid player statistics payload`,
      );
    }
    const statistics = parsed.data.InfoResultPayload.PlayerStatistics;
    if (statistics === undefined) return null;
    return parseRankStats(statistics);
  }

  private async fetchSingleSteamToPlayFab(steamId: string): Promise<string | null> {
    const dbHits = await this.readCacheBySteamIds([steamId]);
    const dbHit = dbHits.get(steamId);
    if (dbHit) {
      this.putInMemoryCache(dbHit);
      return dbHit.playFabId;
    }

    this.assertPlayFabConfigured();
    const mapped = await this.callPlayFabSteamToPlayFab([steamId]);
    const playFabId = mapped.get(steamId) ?? null;
    if (playFabId !== null) {
      this.steamToPlayFabCache.set(steamId, playFabId, this.now() + this.cacheTtlMs);
    }
    return playFabId;
  }

  private async fetchSingleByPlayFabId(
    playFabId: string,
    knownSteamId?: string,
  ): Promise<PlayerProfile | null> {
    const dbHits = await this.readCacheByPlayFabIds([playFabId]);
    const dbHit = dbHits.get(playFabId);
    if (dbHit) {
      const hydrated: PlayerProfile =
        knownSteamId && !dbHit.steamId
          ? {
              ...dbHit,
              steamId: knownSteamId,
              platformIds: dedupePlatformIds([
                ...dbHit.platformIds,
                { platform: 'steam', id: knownSteamId },
              ]),
            }
          : dbHit;
      this.putInMemoryCache(hydrated);
      return hydrated;
    }

    this.assertPlayFabConfigured();
    const raw = await this.fetchPlayFabRawProfile(playFabId, knownSteamId);
    if (!raw) return null;

    let steamProfile: SteamProfile | undefined;
    if (this.steamApiKey && raw.steamId) {
      try {
        steamProfile = (await this.callSteamPlayerSummaries([raw.steamId])).get(raw.steamId);
      } catch (err) {
        this.logger?.warn(
          { err, playFabId, steamId: raw.steamId },
          'Steam profile enrichment failed; returning PlayFab profile',
        );
      }
    }

    const profile = this.buildFinalProfile(raw, steamProfile);
    if (!profile) return null;

    this.putInMemoryCache(profile);
    await this.persistProfiles([profile]);
    return profile;
  }

  private async fetchSingleBySteamId(steamId: string): Promise<PlayerProfile | null> {
    const dbHits = await this.readCacheBySteamIds([steamId]);
    const dbHit = dbHits.get(steamId);
    if (dbHit) {
      this.putInMemoryCache(dbHit);
      return dbHit;
    }

    const playFabId = await this.resolveSteamId(steamId);
    if (!playFabId) return null;

    const cached = this.profileCache.get(playFabId);
    if (cached) return cached;

    const existingPlayFab = this.inFlightPlayFab.get(playFabId);
    if (existingPlayFab) return existingPlayFab;

    const promise = this.fetchSingleByPlayFabId(playFabId, steamId).finally(() => {
      this.inFlightPlayFab.delete(playFabId);
    });
    this.inFlightPlayFab.set(playFabId, promise);
    return promise;
  }

  private buildFinalProfile(
    raw: RawPlayFabProfile,
    steamProfile?: SteamProfile,
  ): PlayerProfile | null {
    const playFabId = normalizePlayFabId(raw.playFabId);
    if (!playFabId) return null;

    const name = asNonEmptyString(raw.name) ?? asNonEmptyString(steamProfile?.personaName);
    if (!name) return null;

    const steamId = raw.steamId ? (normalizeSteamId64(raw.steamId) ?? undefined) : undefined;
    const avatarUrl = sanitizeHttpsUrl(steamProfile?.avatarUrl) ?? sanitizeHttpsUrl(raw.avatarUrl);

    const platformIds: PlatformId[] = [{ platform: 'playfab', id: playFabId }, ...raw.platformIds];
    if (steamId) {
      platformIds.push({ platform: 'steam', id: steamId });
    }

    const nowMs = this.now();
    return {
      playFabId,
      ...(steamId !== undefined ? { steamId } : {}),
      name,
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
      previousNames: [],
      platformIds: dedupePlatformIds(platformIds),
      updatedAt: new Date(nowMs),
      expiresAt: new Date(nowMs + this.cacheTtlMs),
    };
  }

  private async fetchPlayFabRawProfile(
    playFabId: string,
    knownSteamId?: string,
  ): Promise<RawPlayFabProfile | null> {
    const isServerMode = this.playFabSecretKey !== undefined;
    const profileEndpoint = isServerMode ? '/Server/GetPlayerProfile' : '/Client/GetPlayerProfile';

    let name: string | undefined;
    let avatarUrl: string | undefined;
    let steamId: string | undefined = knownSteamId;
    const platformIds: PlatformId[] = [{ platform: 'playfab', id: playFabId }];
    let sawLinkedAccounts = false;
    let rejectedConstraints: PlayFabApiError | undefined;

    try {
      const data = await this.playFabPost(profileEndpoint, {
        PlayFabId: playFabId,
        ProfileConstraints: isServerMode ? SERVER_PROFILE_CONSTRAINTS : CLIENT_PROFILE_CONSTRAINTS,
      });
      const parsed = playFabProfileDataSchema.safeParse(data);
      const pp = parsed.success ? parsed.data.PlayerProfile : undefined;
      if (pp) {
        name = asNonEmptyString(pp.DisplayName);
        avatarUrl = sanitizeHttpsUrl(pp.AvatarUrl);
        if (pp.LinkedAccounts !== undefined) {
          sawLinkedAccounts = true;
          for (const account of pp.LinkedAccounts) {
            const rawPlatform = asNonEmptyString(account.Platform)?.toLowerCase();
            const platform: PlatformType =
              (rawPlatform !== undefined ? PLAYFAB_PLATFORM_MAP[rawPlatform] : undefined) ??
              'unknown';
            const platformUserId = asNonEmptyString(account.PlatformUserId);
            if (!platformUserId) continue;
            platformIds.push({ platform, id: platformUserId });
            if (platform === 'steam' && !steamId) {
              const normalizedSteam = normalizeSteamId64(platformUserId);
              if (normalizedSteam) {
                steamId = normalizedSteam;
              }
            }
          }
        }
      }
    } catch (err) {
      if (isPlayFabNotFound(err)) return null;
      // A title that forbids a requested profile field fails the whole request; the account
      // info fallback below can still supply the name, so one field never fails the lookup.
      if (!isPlayFabViewConstraintError(err)) throw err;
      this.logger?.warn(
        { err, playFabId, endpoint: profileEndpoint },
        'PlayFab rejected the profile view constraints; falling back to account info',
      );
      rejectedConstraints = err;
    }

    // Fall back to GetAccountInfo / GetUserAccountInfo when DisplayName is absent or
    // LinkedAccounts were omitted and SteamID is not yet known.
    if (!name || (!steamId && !sawLinkedAccounts)) {
      const accountEndpoint = isServerMode
        ? '/Server/GetUserAccountInfo'
        : '/Client/GetAccountInfo';
      try {
        const data = await this.playFabPost(accountEndpoint, { PlayFabId: playFabId });
        const parsed = playFabAccountInfoDataSchema.safeParse(data);
        const info = parsed.success ? parsed.data.AccountInfo : undefined;
        if (info) {
          name =
            name ??
            asNonEmptyString(info.TitleInfo?.DisplayName) ??
            asNonEmptyString(info.SteamInfo?.SteamName) ??
            asNonEmptyString(info.Username);
          avatarUrl = avatarUrl ?? sanitizeHttpsUrl(info.TitleInfo?.AvatarUrl);

          const rawSteam = asNonEmptyString(info.SteamInfo?.SteamId);
          if (rawSteam) {
            const normalizedSteam = normalizeSteamId64(rawSteam);
            if (normalizedSteam) {
              steamId = steamId ?? normalizedSteam;
              platformIds.push({ platform: 'steam', id: normalizedSteam });
            }
          }
        }
      } catch (err) {
        if (isPlayFabNotFound(err)) {
          if (!name) return null;
        } else if (!name) {
          // If we already got a valid name from GetPlayerProfile, keep it rather than failing.
          throw err;
        }
      }
    }

    // The profile request was rejected and account info had no name either: that is a
    // failed lookup, not a missing player.
    if (!name && rejectedConstraints) throw rejectedConstraints;

    return {
      playFabId,
      name,
      steamId,
      avatarUrl,
      platformIds: dedupePlatformIds(platformIds),
    };
  }

  private async callPlayFabSteamToPlayFab(
    steamIds: readonly string[],
  ): Promise<Map<string, string>> {
    const isServerMode = this.playFabSecretKey !== undefined;
    const endpoint = isServerMode
      ? '/Server/GetPlayFabIDsFromSteamIDs'
      : '/Client/GetPlayFabIDsFromSteamIDs';

    const data = await this.playFabPost(endpoint, { SteamStringIDs: steamIds });
    const mapped = new Map<string, string>();
    const parsed = playFabSteamMappingDataSchema.safeParse(data);
    if (!parsed.success || !parsed.data.Data) {
      return mapped;
    }

    for (const entry of parsed.data.Data) {
      const steamId = entry.SteamStringId ? normalizeSteamId64(entry.SteamStringId) : null;
      const playFabId = entry.PlayFabId ? normalizePlayFabId(entry.PlayFabId) : null;
      if (steamId && playFabId) {
        mapped.set(steamId, playFabId);
      }
    }
    return mapped;
  }

  private async ensureClientSessionTicket(): Promise<string> {
    if (this.sessionTicket) return this.sessionTicket;
    if (this.inFlightLogin) return this.inFlightLogin;

    const customId = this.playFabCustomId;
    if (!customId) {
      throw new PlayFabConfigError(
        'PlayFab credentials are missing: configure playFabCustomId (PLAYFAB_CUSTOM_ID) or playFabSecretKey',
      );
    }

    const loginPromise = (async (): Promise<string> => {
      const data = await this.rawPlayFabPost('/Client/LoginWithCustomID', {
        TitleId: this.titleId,
        CustomId: customId,
        CreateAccount: true,
      });
      const parsed = playFabLoginDataSchema.safeParse(data);
      const ticket = parsed.success ? asNonEmptyString(parsed.data.SessionTicket) : undefined;
      if (!ticket) {
        throw new PlayFabApiError(
          '/Client/LoginWithCustomID',
          'PlayFab login response did not include a SessionTicket',
        );
      }
      this.sessionTicket = ticket;
      return ticket;
    })().finally(() => {
      this.inFlightLogin = null;
    });

    this.inFlightLogin = loginPromise;
    return loginPromise;
  }

  private async playFabPost(endpoint: string, body: Record<string, unknown>): Promise<unknown> {
    if (this.playFabSecretKey) {
      return this.rawPlayFabPost(endpoint, body, { 'X-SecretKey': this.playFabSecretKey });
    }
    return this.clientPlayFabPost(endpoint, body);
  }

  /** Session-ticket (Client API) request with one re-login on an expired ticket. */
  private async clientPlayFabPost(
    endpoint: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const ticket = await this.ensureClientSessionTicket();
    try {
      return await this.rawPlayFabPost(endpoint, body, { 'X-Authorization': ticket });
    } catch (err) {
      if (
        err instanceof PlayFabApiError &&
        (err.status === 401 ||
          (err.errorCode !== undefined && PLAYFAB_AUTH_ERROR_CODES[err.errorCode] === true) ||
          (err.apiError !== undefined && PLAYFAB_AUTH_ERROR_NAMES[err.apiError] === true))
      ) {
        if (this.sessionTicket === ticket) {
          this.sessionTicket = null;
        }
        const freshTicket = await this.ensureClientSessionTicket();
        return this.rawPlayFabPost(endpoint, body, { 'X-Authorization': freshTicket });
      }
      throw err;
    }
  }

  private async rawPlayFabPost(
    endpoint: string,
    body: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<unknown> {
    const url = `${this.playFabBaseUrl}${endpoint}`;
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...extraHeaders,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new PlayFabTimeoutError(endpoint, this.requestTimeoutMs, { cause: err });
      }
      throw new PlayFabApiError(endpoint, `PlayFab request to ${endpoint} failed`, { cause: err });
    }

    let envelope: z.infer<typeof playFabEnvelopeSchema> | undefined;
    try {
      const json: unknown = await response.json();
      const parsed = playFabEnvelopeSchema.safeParse(json);
      if (parsed.success) {
        envelope = parsed.data;
      }
    } catch (err) {
      if (!response.ok) {
        throw new PlayFabApiError(
          endpoint,
          `PlayFab request to ${endpoint} failed with HTTP ${response.status}`,
          { status: response.status, cause: err },
        );
      }
      throw new PlayFabApiError(endpoint, `PlayFab request to ${endpoint} returned invalid JSON`, {
        status: response.status,
        cause: err,
      });
    }

    const apiCode = envelope?.code ?? response.status;
    const errorCode = envelope?.errorCode;
    const apiError = asNonEmptyString(envelope?.error);
    const errorMessage = asNonEmptyString(envelope?.errorMessage);

    if (!response.ok || apiCode !== 200 || errorCode !== undefined || apiError !== undefined) {
      const detail = errorMessage ?? apiError ?? `HTTP ${response.status}`;
      throw new PlayFabApiError(endpoint, `PlayFab ${endpoint} error: ${detail}`, {
        status: response.status,
        errorCode,
        apiError,
      });
    }

    return envelope?.data;
  }

  private async fetchSteamSummariesBestEffort(
    steamIds: readonly string[],
  ): Promise<Map<string, SteamProfile>> {
    const results = new Map<string, SteamProfile>();
    const chunks = chunkArray(steamIds, STEAM_SUMMARY_BATCH_LIMIT);
    for (const chunk of chunks) {
      try {
        const chunkMap = await this.callSteamPlayerSummaries(chunk);
        for (const [steamId, profile] of chunkMap) {
          results.set(steamId, profile);
        }
      } catch (err) {
        this.logger?.warn(
          { err, chunkSize: chunk.length },
          'Steam GetPlayerSummaries batch chunk failed; continuing with PlayFab profiles',
        );
      }
    }
    return results;
  }

  private async callSteamPlayerSummaries(
    steamIds: readonly string[],
  ): Promise<Map<string, SteamProfile>> {
    const endpoint = '/ISteamUser/GetPlayerSummaries/v0002/';
    if (!this.steamApiKey || steamIds.length === 0) {
      return new Map();
    }

    const url = new URL(`${this.steamApiBaseUrl}${endpoint}`);
    url.searchParams.set('key', this.steamApiKey);
    url.searchParams.set('steamids', steamIds.join(','));

    let response: Response;
    try {
      response = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new PlayFabTimeoutError(endpoint, this.requestTimeoutMs, { cause: err });
      }
      throw new SteamApiError(endpoint, `Steam API request to ${endpoint} failed`, { cause: err });
    }

    if (!response.ok) {
      throw new SteamApiError(
        endpoint,
        `Steam API request to ${endpoint} failed with HTTP ${response.status}`,
        { status: response.status },
      );
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch (err) {
      throw new SteamApiError(endpoint, `Steam API request to ${endpoint} returned invalid JSON`, {
        status: response.status,
        cause: err,
      });
    }

    const results = new Map<string, SteamProfile>();
    const parsed = steamSummariesResponseSchema.safeParse(json);
    const players = parsed.success ? parsed.data.response?.players : undefined;
    if (!players) {
      return results;
    }

    for (const rawPlayer of players) {
      const steamId = rawPlayer.steamid ? normalizeSteamId64(rawPlayer.steamid) : null;
      const personaName = asNonEmptyString(rawPlayer.personaname);
      if (!steamId || !personaName) continue;

      const avatarUrl =
        sanitizeHttpsUrl(rawPlayer.avatarfull) ??
        sanitizeHttpsUrl(rawPlayer.avatarmedium) ??
        sanitizeHttpsUrl(rawPlayer.avatar);
      const profileUrl = sanitizeHttpsUrl(rawPlayer.profileurl);

      results.set(steamId, {
        steamId,
        personaName,
        ...(avatarUrl !== undefined ? { avatarUrl } : {}),
        ...(profileUrl !== undefined ? { profileUrl } : {}),
      });
    }

    return results;
  }

  private async readCacheByPlayFabIds(
    playFabIds: readonly string[],
  ): Promise<Map<string, PlayerProfile>> {
    const hits = new Map<string, PlayerProfile>();
    if (!this.cacheModel || playFabIds.length === 0) return hits;

    const nowMs = this.now();
    try {
      const docs = await this.cacheModel
        .find({
          playFabId: { $in: playFabIds },
          expiresAt: { $gt: new Date(nowMs) },
        })
        .lean();
      for (const doc of docs) {
        const hydrated = this.hydrateCacheDoc(doc, nowMs);
        if (hydrated) {
          hits.set(hydrated.playFabId, hydrated);
        }
      }
    } catch (err) {
      this.logger?.warn({ err, count: playFabIds.length }, 'L2 PlayerCache PlayFab read failed');
    }
    return hits;
  }

  /**
   * Every unexpired cached profile with this SteamID64, for spotting accounts that share it.
   * Reads the L2 cache only (no API calls). Read failures are thrown, not hidden.
   */
  async findCachedBySteamId(rawSteamId: string): Promise<PlayerProfile[]> {
    const steamId = normalizeSteamId64(rawSteamId);
    if (!steamId) throw new PlayFabInvalidIdError(rawSteamId);
    if (!this.cacheModel) return [];
    const nowMs = this.now();
    const docs = await this.cacheModel
      .find({ steamId, expiresAt: { $gt: new Date(nowMs) } })
      .lean();
    return docs.flatMap((doc) => {
      const hydrated = this.hydrateCacheDoc(doc, nowMs);
      return hydrated ? [hydrated] : [];
    });
  }

  private async readCacheBySteamIds(
    steamIds: readonly string[],
  ): Promise<Map<string, PlayerProfile>> {
    const hits = new Map<string, PlayerProfile>();
    if (!this.cacheModel || steamIds.length === 0) return hits;

    const nowMs = this.now();
    try {
      const docs = await this.cacheModel
        .find({
          steamId: { $in: steamIds },
          expiresAt: { $gt: new Date(nowMs) },
        })
        .lean();
      for (const doc of docs) {
        const hydrated = this.hydrateCacheDoc(doc, nowMs);
        if (hydrated?.steamId) {
          hits.set(hydrated.steamId, hydrated);
        }
      }
    } catch (err) {
      this.logger?.warn({ err, count: steamIds.length }, 'L2 PlayerCache Steam read failed');
    }
    return hits;
  }

  private hydrateCacheDoc(doc: PlayerCache, nowMs: number): PlayerProfile | null {
    const playFabId = normalizePlayFabId(doc.playFabId);
    const name = asNonEmptyString(doc.name);
    if (!playFabId || !name) return null;

    const expiresAtDate = doc.expiresAt instanceof Date ? doc.expiresAt : new Date(doc.expiresAt);
    const expiresAtMs = expiresAtDate.getTime();
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return null;

    const updatedAtDate = doc.updatedAt instanceof Date ? doc.updatedAt : new Date(doc.updatedAt);
    const updatedAt = Number.isFinite(updatedAtDate.getTime()) ? updatedAtDate : new Date(nowMs);

    const steamId = doc.steamId ? (normalizeSteamId64(doc.steamId) ?? undefined) : undefined;
    const avatarUrl = sanitizeHttpsUrl(doc.avatarUrl);
    const previousNames = Array.isArray(doc.previousNames)
      ? doc.previousNames
          .map((item) => asNonEmptyString(item))
          .filter((item): item is string => item !== undefined)
      : [];
    const platformIds = Array.isArray(doc.platformIds)
      ? dedupePlatformIds(doc.platformIds)
      : [{ platform: 'playfab' as const, id: playFabId }];

    // Clamp L1 TTL so an L2 entry never outlives its MongoDB expiresAt or our configured TTL.
    const clampedExpiry = new Date(Math.min(expiresAtMs, nowMs + this.cacheTtlMs));

    return {
      playFabId,
      ...(steamId !== undefined ? { steamId } : {}),
      name,
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
      previousNames,
      platformIds,
      updatedAt,
      expiresAt: clampedExpiry,
    };
  }

  private async persistProfiles(profiles: readonly PlayerProfile[]): Promise<void> {
    if (!this.cacheModel || profiles.length === 0) return;

    const validProfiles = profiles.filter(
      (p) => normalizePlayFabId(p.playFabId) !== null && asNonEmptyString(p.name) !== undefined,
    );
    if (validProfiles.length === 0) return;

    const buildUpdate = (profile: PlayerProfile): Record<string, unknown> => {
      const setFields: Record<string, unknown> = {
        playFabId: profile.playFabId,
        name: profile.name,
        platformIds: profile.platformIds,
        updatedAt: profile.updatedAt,
        expiresAt: profile.expiresAt,
      };
      if (profile.steamId !== undefined) {
        setFields.steamId = profile.steamId;
      }
      if (profile.avatarUrl !== undefined) {
        setFields.avatarUrl = profile.avatarUrl;
      }

      if (profile.previousNames.length > 0) {
        return {
          $set: setFields,
          $addToSet: { previousNames: { $each: profile.previousNames } },
        };
      }
      return {
        $set: setFields,
        $setOnInsert: { previousNames: [] },
      };
    };

    try {
      if (validProfiles.length > 1 && typeof this.cacheModel.bulkWrite === 'function') {
        await this.cacheModel.bulkWrite(
          validProfiles.map((profile) => ({
            updateOne: {
              filter: { playFabId: profile.playFabId },
              update: buildUpdate(profile),
              upsert: true,
            },
          })),
          { ordered: false },
        );
      } else {
        await Promise.all(
          validProfiles.map((profile) =>
            this.cacheModel!.updateOne({ playFabId: profile.playFabId }, buildUpdate(profile), {
              upsert: true,
            }),
          ),
        );
      }
    } catch (err) {
      this.logger?.warn({ err, count: validProfiles.length }, 'L2 PlayerCache upsert failed');
    }
  }
}

/** Convenience factory for `PlayFabService`. */
export function createPlayFabService(options: PlayFabServiceOptions = {}): PlayFabService {
  return new PlayFabService(options);
}
