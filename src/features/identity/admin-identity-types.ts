import {
  DISCORD_ID_ERROR,
  PLAYFAB_ID_ERROR,
  UTC_DATE_KEY_REGEX,
  isValidDiscordId,
  isValidPlayFabId,
  normalizePlayFabId,
  type AdminIdentity,
  type AdminSource,
  type LinkSource,
  type PlayerLink,
  type PlatformId,
  type PunishmentType,
} from '../../db/index.js';
import type { BindAdminInput, BindAdminResult, UnlinkResult } from './link-service.js';

export type AdminIdentityErrorCode =
  | 'INVALID_PLAYFAB_ID'
  | 'INVALID_DISCORD_ID'
  | 'INVALID_IDENTITY_QUERY'
  | 'IDENTITY_CONFLICT'
  | 'AMBIGUOUS_DISCORD_USERNAME'
  | 'MISSING_DISCORD_ID'
  | 'MISSING_PLAYFAB_ID'
  | 'INVALID_CURSOR'
  | 'INVALID_GROUP_BY'
  | 'INVALID_DATE_RANGE'
  | 'INVALID_LIMIT';

export class AdminIdentityError extends Error {
  readonly code: AdminIdentityErrorCode;

  constructor(code: AdminIdentityErrorCode, message: string) {
    super(message);
    this.name = 'AdminIdentityError';
    this.code = code;
  }
}

export function requirePlayFabId(value: string): string {
  if (typeof value !== 'string' || !isValidPlayFabId(value)) {
    throw new AdminIdentityError('INVALID_PLAYFAB_ID', PLAYFAB_ID_ERROR);
  }
  const normalized = normalizePlayFabId(value);
  // Defensive invariant: a 17-20 digit Discord snowflake is all hex-shaped but too long.
  if (!isValidPlayFabId(normalized) || /^\d{17,20}$/.test(normalized)) {
    throw new AdminIdentityError('INVALID_PLAYFAB_ID', PLAYFAB_ID_ERROR);
  }
  return normalized;
}

export function requireDiscordId(value: string): string {
  if (typeof value !== 'string' || !isValidDiscordId(value)) {
    throw new AdminIdentityError('INVALID_DISCORD_ID', DISCORD_ID_ERROR);
  }
  return value.trim();
}

export function cleanText(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeCommand(value: string): string {
  return value.trim().toLowerCase();
}

export function validateGroupBy(
  groupBy: AdminAuditDimension | readonly AdminAuditDimension[] | undefined,
): AdminAuditDimension[] {
  const allowed: readonly AdminAuditDimension[] = ['admin', 'server', 'command', 'date'];
  if (groupBy === undefined) return [...allowed];
  const values = typeof groupBy === 'string' ? [groupBy] : [...groupBy];
  if (values.length === 0) {
    throw new AdminIdentityError('INVALID_GROUP_BY', 'groupBy must contain at least one dimension');
  }
  for (const value of values) {
    if (!allowed.includes(value)) {
      throw new AdminIdentityError(
        'INVALID_GROUP_BY',
        `Unknown groupBy dimension "${String(value)}". Expected admin, server, command, or date.`,
      );
    }
  }
  return [...new Set(values)];
}

export function normalizeDateValue(
  value: Date | string | undefined,
  label: string,
): Date | undefined {
  if (value === undefined) return undefined;
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new AdminIdentityError('INVALID_DATE_RANGE', `${label} is not a valid date`);
  }
  const dayStart = Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
  // Both punishments (Date timestamps) and admin_actions (YYYY-MM-DD keys) use inclusive
  // UTC day bounds so timestamp-bearing inputs cannot disagree across collections.
  return label === 'to' ? new Date(dayStart + 24 * 60 * 60 * 1000 - 1) : new Date(dayStart);
}

export function validateDateRange(from: Date | undefined, to: Date | undefined): void {
  if (from && to && from.getTime() > to.getTime()) {
    throw new AdminIdentityError('INVALID_DATE_RANGE', 'from must be earlier than or equal to to');
  }
}

export function toUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function parseUtcDateKey(value: string): Date {
  if (!UTC_DATE_KEY_REGEX.test(value)) {
    throw new AdminIdentityError('INVALID_DATE_RANGE', `Invalid UTC date key "${value}"`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || toUtcDateKey(parsed) !== value) {
    throw new AdminIdentityError('INVALID_DATE_RANGE', `Invalid UTC date key "${value}"`);
  }
  return parsed;
}

export function canonicalKeyFromIds(
  playFabId: string | undefined,
  discordId: string | undefined,
): string | undefined {
  if (playFabId !== undefined) return `playfab:${normalizePlayFabId(playFabId)}`;
  if (discordId !== undefined) return `discord:${discordId}`;
  return undefined;
}

export function fallbackCanonicalKey(source: AdminSource | undefined, name: string): string {
  const normalizedName = name.trim().toLowerCase() || 'unknown';
  return `${source ?? 'unknown'}:${normalizedName}`;
}

export interface ParsedAdminKey {
  playFabId?: string;
  discordId?: string;
}

export function parseCanonicalKey(key: string): ParsedAdminKey | null {
  const trimmed = key.trim();
  if (trimmed.startsWith('playfab:')) {
    const raw = trimmed.slice('playfab:'.length);
    if (!isValidPlayFabId(raw)) return null;
    return { playFabId: normalizePlayFabId(raw) };
  }
  if (trimmed.startsWith('discord:')) {
    const raw = trimmed.slice('discord:'.length);
    if (!isValidDiscordId(raw)) return null;
    return { discordId: raw };
  }
  return null;
}

export function parseAdminSelectorText(value: string): {
  playFabId?: string;
  discordId?: string;
  canonicalKey?: string;
  discordUsername?: string;
} {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new AdminIdentityError('INVALID_IDENTITY_QUERY', 'Admin selector cannot be empty');
  }
  const parsedKey = parseCanonicalKey(trimmed);
  if (parsedKey) return parsedKey;
  if (trimmed.includes(':')) return { canonicalKey: trimmed };
  if (isValidPlayFabId(trimmed)) return { playFabId: normalizePlayFabId(trimmed) };
  if (isValidDiscordId(trimmed)) return { discordId: trimmed };
  return { discordUsername: trimmed };
}

export interface AdminIdentityQuery {
  discordId?: string;
  playFabId?: string;
  discordUsername?: string;
  displayName?: string;
}

export interface CanonicalAdminIdentity {
  canonicalKey: string;
  playFabId?: string;
  discordId?: string;
  discordUsername?: string;
  displayName: string;
}

export interface EnrichAttributionInput extends AdminIdentityQuery {
  source?: AdminSource;
}

export interface EnrichedAdminAttribution extends AdminIdentity {
  canonicalKey: string;
  discordUsername?: string;
}

export interface AdminHistoryQuery {
  discordId?: string;
  playFabId?: string;
  discordUsername?: string;
  serverId?: string;
  type?: string;
  from?: Date | string;
  to?: Date | string;
  limit?: number;
  cursor?: string;
}

export interface AdminHistoryEntry {
  kind: 'punishment' | 'admin_action';
  id: string;
  date: Date;
  dateKey: string;
  serverId: string;
  serverName?: string;
  /** Exact normalized command/type (e.g. "ban", "unban", "globalban"). */
  type: string;
  /** Alias of `type` for consumers using AdminAction wording. */
  command: string;
  /** Preserved original execution source for this entry. */
  source: AdminSource;
  admin: AdminIdentity;
  canonicalKey: string;
  adminName: string;
  punishmentType?: PunishmentType;
  targetPlayFabId?: string;
  targetPlayerName?: string;
  durationMinutes?: number;
  reason?: string;
  /** Present for aggregated `admin_actions` entries. */
  count?: number;
}

export interface AdminHistoryAliases {
  playFabIds: string[];
  discordIds: string[];
  adminKeys: string[];
}

export interface AdminHistoryResult {
  identity: CanonicalAdminIdentity | null;
  entries: AdminHistoryEntry[];
  total: number;
  hasMore: boolean;
  nextCursor?: string;
  aliases: AdminHistoryAliases;
}

export interface PunishmentRecord {
  id: string;
  playFabId: string;
  playerName?: string;
  platformIds?: PlatformId[];
  serverId: string;
  serverName?: string;
  type: PunishmentType;
  durationMinutes?: number;
  reason?: string;
  admin: AdminIdentity;
  date: Date;
  legacyId?: string;
}

export interface AdminActionMetadata {
  lastCommand?: string;
  lastTimestamp?: Date;
  lastSuccess?: boolean;
  lastError?: string;
}

/** Copy one invocation as a unit; in particular, preserve false and empty values. */
export function copyAdminActionMetadata(record: AdminActionMetadata): AdminActionMetadata {
  return {
    ...(record.lastCommand !== undefined ? { lastCommand: record.lastCommand } : {}),
    ...(record.lastTimestamp !== undefined
      ? { lastTimestamp: new Date(record.lastTimestamp.getTime()) }
      : {}),
    ...(record.lastSuccess !== undefined ? { lastSuccess: record.lastSuccess } : {}),
    ...(record.lastError !== undefined ? { lastError: record.lastError } : {}),
  };
}

export interface AdminActionRecord extends AdminActionMetadata {
  id: string;
  serverId: string;
  adminKey: string;
  adminName: string;
  playFabId?: string;
  discordId?: string;
  source?: AdminSource;
  command: string;
  date: string;
  count: number;
}

export interface AdminActionRecordInput extends AdminActionMetadata {
  serverId: string;
  adminKey: string;
  adminName: string;
  playFabId?: string;
  discordId?: string;
  source?: AdminSource;
  command: string;
  date: string;
  count: number;
}

export interface AdminRecordFilter {
  playFabIds?: readonly string[];
  discordIds?: readonly string[];
  adminKeys?: readonly string[];
  adminSources?: readonly AdminSource[];
  serverId?: string;
  type?: string;
  from?: Date;
  to?: Date;
  limit?: number;
}

export interface AdminAuditStore {
  /** Mongo forbids parallel operations within a transaction's session. */
  inTransaction?: boolean;
  /** Run a whole read/compute/replace cycle on one snapshot; callback may be retried. */
  runInTransaction?<T>(operation: (store: AdminAuditStore) => Promise<T>): Promise<T>;
  findPunishments(filter: AdminRecordFilter): Promise<PunishmentRecord[]>;
  findAdminActions(filter: AdminRecordFilter): Promise<AdminActionRecord[]>;
  replaceAdminActions(input: {
    filter: AdminRecordFilter;
    entries: readonly AdminActionRecordInput[];
  }): Promise<{ deleted: number; inserted: number }>;
}

export type AdminAuditDimension = 'admin' | 'server' | 'command' | 'date';

export type AdminAuditAdminSelector =
  | string
  | {
      canonicalKey?: string;
      playFabId?: string;
      discordId?: string;
      discordUsername?: string;
    };

export interface AdminAuditQuery {
  admin?: AdminAuditAdminSelector;
  /** Server id to filter by. "ALL" / "*" means no server filter; "GLOBAL" is a real bucket. */
  serverId?: string;
  from?: Date | string;
  to?: Date | string;
  groupBy?: AdminAuditDimension | readonly AdminAuditDimension[];
}

export interface AdminAuditBucket {
  admin?: string;
  adminName?: string;
  serverId?: string;
  command?: string;
  date?: string;
  count: number;
}

export interface AdminAuditTotals {
  count: number;
  byAdmin: Record<string, number>;
  byServer: Record<string, number>;
  byCommand: Record<string, number>;
  byDate: Record<string, number>;
}

export interface AdminAuditResult {
  buckets: AdminAuditBucket[];
  totals: AdminAuditTotals;
  identities: Record<string, CanonicalAdminIdentity>;
  from?: string;
  to?: string;
}

export interface RebuildAdminActionsOptions {
  admin?: AdminAuditAdminSelector;
  serverId?: string;
  from?: Date | string;
  to?: Date | string;
  dryRun?: boolean;
}

export interface AdminActionDriftEntry {
  serverId: string;
  adminKey: string;
  adminName: string;
  command: string;
  date: string;
  expected: number;
  actual: number;
  delta: number;
}

export interface AdminActionDriftReport {
  drift: AdminActionDriftEntry[];
  checked: number;
  hasDrift: boolean;
}

export interface RebuildAdminActionsResult {
  buckets: number;
  punishmentRecords: number;
  existingActionRows: number;
  finalActionRows: number;
  deleted: number;
  inserted: number;
  preservedNonPunishment: number;
  dryRun: boolean;
  entries: AdminActionRecordInput[];
}

export interface UnbindAdminInput {
  playFabId?: string;
  discordId?: string;
  discordUsername?: string;
}

export interface AdminLookupResult {
  identities: CanonicalAdminIdentity[];
  links: PlayerLink[];
}

export interface LinkedAdminIdentity extends CanonicalAdminIdentity {
  linkedBy: LinkSource;
  linkedByDiscordId?: string;
  linkedAt: Date;
  updatedAt: Date;
}

export interface ListLinkedIdentitiesOptions {
  limit?: number;
}

export interface AdminIdentityService {
  resolveIdentity(query: AdminIdentityQuery): Promise<CanonicalAdminIdentity | null>;
  enrichAttribution(input: EnrichAttributionInput): Promise<EnrichedAdminAttribution>;
  getAdminHistory(query: AdminHistoryQuery): Promise<AdminHistoryResult>;
  aggregateAdminAudit(query?: AdminAuditQuery): Promise<AdminAuditResult>;
  rebuildAdminActions(options?: RebuildAdminActionsOptions): Promise<RebuildAdminActionsResult>;
  checkAdminActionDrift(options?: RebuildAdminActionsOptions): Promise<AdminActionDriftReport>;
  bindAdmin(input: BindAdminInput): Promise<BindAdminResult>;
  unbindAdmin(input: UnbindAdminInput): Promise<UnlinkResult>;
  /** Alias of {@link AdminIdentityService.unbindAdmin}. */
  unbind(input: UnbindAdminInput): Promise<UnlinkResult>;
  lookupAdmin(query: AdminIdentityQuery): Promise<AdminLookupResult>;
  /** Alias of {@link AdminIdentityService.lookupAdmin}. */
  lookup(query: AdminIdentityQuery): Promise<AdminLookupResult>;
  listLinkedIdentities(options?: ListLinkedIdentitiesOptions): Promise<LinkedAdminIdentity[]>;
}

export interface ResolvedAdminSelector {
  aliases: AdminHistoryAliases;
  identities: CanonicalAdminIdentity[];
  matched: boolean;
  fallbackCanonicalKey?: string;
}

export function normalizeServerFilter(serverId: string | undefined): string | undefined {
  if (serverId === undefined) return undefined;
  const trimmed = serverId.trim();
  if (trimmed.length === 0 || trimmed === 'ALL' || trimmed === '*') return undefined;
  return trimmed;
}

// Re-exported from db/index for convenience inside this feature and its tests.
export type { AdminIdentity, AdminSource, LinkSource, PlayerLink, PlatformId, PunishmentType };
