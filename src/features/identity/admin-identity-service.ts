import {
  ADMIN_SOURCES,
  PUNISHMENT_TYPES,
  isValidDiscordId,
  isValidPlayFabId,
  normalizeDiscordUsernameKey,
  normalizePlayFabId,
  type AdminIdentity,
  type AdminSource,
  type PlayerLink,
} from '../../db/index.js';
import { createMongooseAdminAuditStore } from './admin-identity-store.js';
import {
  AdminIdentityError,
  canonicalKeyFromIds,
  cleanText,
  copyAdminActionMetadata,
  fallbackCanonicalKey,
  normalizeCommand,
  normalizeDateValue,
  normalizeServerFilter,
  parseAdminSelectorText,
  parseCanonicalKey,
  parseUtcDateKey,
  requireDiscordId,
  requirePlayFabId,
  toUtcDateKey,
  validateDateRange,
  validateGroupBy,
  type AdminActionDriftEntry,
  type AdminActionDriftReport,
  type AdminActionRecord,
  type AdminActionRecordInput,
  type AdminAuditBucket,
  type AdminAuditQuery,
  type AdminAuditResult,
  type AdminAuditStore,
  type AdminHistoryAliases,
  type AdminHistoryEntry,
  type AdminHistoryQuery,
  type AdminHistoryResult,
  type AdminIdentityQuery,
  type AdminIdentityService,
  type AdminLookupResult,
  type AdminRecordFilter,
  type AdminAuditAdminSelector,
  type CanonicalAdminIdentity,
  type EnrichAttributionInput,
  type EnrichedAdminAttribution,
  type LinkedAdminIdentity,
  type ListLinkedIdentitiesOptions,
  type PunishmentRecord,
  type RebuildAdminActionsOptions,
  type RebuildAdminActionsResult,
  type ResolvedAdminSelector,
  type UnbindAdminInput,
} from './admin-identity-types.js';
import {
  defaultPlayerLinkService,
  type BindAdminInput,
  type BindAdminResult,
  type PlayerLinkService,
  type UnlinkResult,
} from './link-service.js';

/**
 * kill/rename/say are audited non-punishment actions in admin_actions even though they are
 * part of the canonical punishment type union. Other PUNISHMENT_TYPES mirror punishments.
 */
const AUDITED_NON_PUNISHMENT_COMMANDS: Readonly<Record<string, true>> = {
  kill: true,
  rename: true,
  say: true,
};
const DEFAULT_HISTORY_LIMIT = 50;

function isMirroredPunishmentCommand(command: string): boolean {
  return (
    (PUNISHMENT_TYPES as readonly string[]).includes(command) &&
    AUDITED_NON_PUNISHMENT_COMMANDS[command] !== true
  );
}

export interface AdminIdentityServiceOptions {
  linkService?: PlayerLinkService;
  auditStore?: AdminAuditStore;
}

interface LinkCache {
  lookupByPlayFab(playFabId: string): Promise<PlayerLink | null>;
  lookupByDiscord(discordId: string): Promise<PlayerLink | null>;
  lookupByUsernameKey(usernameKey: string): Promise<PlayerLink[]>;
}

function createLinkCache(linkService: PlayerLinkService): LinkCache {
  const byPlayFab = new Map<string, Promise<PlayerLink | null>>();
  const byDiscord = new Map<string, Promise<PlayerLink | null>>();
  const byUsername = new Map<string, Promise<PlayerLink[]>>();

  return {
    lookupByPlayFab(playFabId: string): Promise<PlayerLink | null> {
      const cached = byPlayFab.get(playFabId);
      if (cached) return cached;
      const promise = linkService.findByPlayFab(playFabId);
      byPlayFab.set(playFabId, promise);
      return promise;
    },
    lookupByDiscord(discordId: string): Promise<PlayerLink | null> {
      const cached = byDiscord.get(discordId);
      if (cached) return cached;
      const promise = linkService.findByDiscord(discordId);
      byDiscord.set(discordId, promise);
      return promise;
    },
    lookupByUsernameKey(usernameKey: string): Promise<PlayerLink[]> {
      const cached = byUsername.get(usernameKey);
      if (cached) return cached;
      const promise = linkService.findByDiscordUsername(usernameKey);
      byUsername.set(usernameKey, promise);
      return promise;
    },
  };
}

function canonicalFromLink(link: PlayerLink, displayNameOverride?: string): CanonicalAdminIdentity {
  const playFabId = normalizePlayFabId(link.playFabId);
  return {
    canonicalKey: `playfab:${playFabId}`,
    playFabId,
    discordId: link.discordId,
    ...(link.discordUsername !== undefined ? { discordUsername: link.discordUsername } : {}),
    displayName: cleanText(displayNameOverride) ?? link.discordUsername ?? playFabId,
  };
}

async function resolveIdentityWithCache(
  query: AdminIdentityQuery,
  cache: LinkCache,
): Promise<CanonicalAdminIdentity | null> {
  const discordId = query.discordId !== undefined ? requireDiscordId(query.discordId) : undefined;
  const playFabId = query.playFabId !== undefined ? requirePlayFabId(query.playFabId) : undefined;
  const username = cleanText(query.discordUsername);
  const usernameKey = username ? normalizeDiscordUsernameKey(username) : undefined;

  if (discordId === undefined && playFabId === undefined && usernameKey === undefined) {
    throw new AdminIdentityError(
      'INVALID_IDENTITY_QUERY',
      'Provide at least one of discordId, playFabId, or discordUsername',
    );
  }

  const [byPlayFab, byDiscord, usernameMatches] = await Promise.all([
    playFabId !== undefined ? cache.lookupByPlayFab(playFabId) : Promise.resolve(null),
    discordId !== undefined ? cache.lookupByDiscord(discordId) : Promise.resolve(null),
    usernameKey !== undefined ? cache.lookupByUsernameKey(usernameKey) : Promise.resolve([]),
  ]);

  if (
    byPlayFab &&
    byDiscord &&
    (byPlayFab.playFabId !== byDiscord.playFabId || byPlayFab.discordId !== byDiscord.discordId)
  ) {
    throw new AdminIdentityError(
      'IDENTITY_CONFLICT',
      'Provided Discord ID and PlayFab ID are linked to different accounts',
    );
  }

  let link: PlayerLink | null = byPlayFab ?? byDiscord ?? null;
  if (link) {
    if (playFabId !== undefined && link.playFabId !== playFabId) {
      throw new AdminIdentityError(
        'IDENTITY_CONFLICT',
        `PlayFab ID ${playFabId} conflicts with linked PlayFab ID ${link.playFabId}`,
      );
    }
    if (discordId !== undefined && link.discordId !== discordId) {
      throw new AdminIdentityError(
        'IDENTITY_CONFLICT',
        `Discord ID ${discordId} conflicts with linked Discord ID ${link.discordId}`,
      );
    }
    if (usernameKey !== undefined && usernameMatches.length > 0) {
      const linkedPlayFabId = link.playFabId;
      const linkedDiscordId = link.discordId;
      const usernameMatchesLink = usernameMatches.some(
        (candidate) =>
          candidate.playFabId === linkedPlayFabId && candidate.discordId === linkedDiscordId,
      );
      if (!usernameMatchesLink) {
        throw new AdminIdentityError(
          'IDENTITY_CONFLICT',
          `Discord username "${username}" conflicts with the linked account`,
        );
      }
    }
  } else if (discordId === undefined && playFabId === undefined && usernameKey !== undefined) {
    if (usernameMatches.length === 0) return null;
    if (usernameMatches.length > 1) {
      throw new AdminIdentityError(
        'AMBIGUOUS_DISCORD_USERNAME',
        `Discord username "${username}" matches multiple linked accounts`,
      );
    }
    link = usernameMatches[0] ?? null;
  } else if (usernameKey !== undefined && usernameMatches.length > 0) {
    const consistent = usernameMatches.filter(
      (candidate) =>
        (discordId === undefined || candidate.discordId === discordId) &&
        (playFabId === undefined || candidate.playFabId === playFabId),
    );
    if (consistent.length === 1) link = consistent[0] ?? null;
  }

  if (link) {
    return canonicalFromLink(link, query.displayName);
  }

  const resolvedPlayFabId = playFabId !== undefined ? playFabId : undefined;
  const resolvedDiscordId = discordId !== undefined ? discordId : undefined;
  const displayName =
    cleanText(query.displayName) ?? resolvedPlayFabId ?? resolvedDiscordId ?? username ?? 'unknown';
  const canonicalKey =
    canonicalKeyFromIds(resolvedPlayFabId, resolvedDiscordId) ??
    fallbackCanonicalKey('unknown', displayName);
  return {
    canonicalKey,
    ...(resolvedPlayFabId !== undefined ? { playFabId: resolvedPlayFabId } : {}),
    ...(resolvedDiscordId !== undefined ? { discordId: resolvedDiscordId } : {}),
    displayName,
  };
}

function aliasesFrom(
  identity: CanonicalAdminIdentity | null,
  extraPlayFabIds: readonly string[] = [],
  extraDiscordIds: readonly string[] = [],
): AdminHistoryAliases {
  const playFabIds = new Set<string>();
  const discordIds = new Set<string>();
  const adminKeys = new Set<string>();

  for (const id of extraPlayFabIds) playFabIds.add(id);
  for (const id of extraDiscordIds) discordIds.add(id);
  if (identity?.playFabId !== undefined) playFabIds.add(identity.playFabId);
  if (identity?.discordId !== undefined) discordIds.add(identity.discordId);

  for (const id of playFabIds) adminKeys.add(`playfab:${id}`);
  for (const id of discordIds) adminKeys.add(`discord:${id}`);
  if (identity) adminKeys.add(identity.canonicalKey);

  return {
    playFabIds: [...playFabIds],
    discordIds: [...discordIds],
    adminKeys: [...adminKeys],
  };
}

function filterFromAliases(aliases: AdminHistoryAliases): AdminRecordFilter {
  const filter: AdminRecordFilter = {};
  if (aliases.playFabIds.length > 0) filter.playFabIds = aliases.playFabIds;
  if (aliases.discordIds.length > 0) filter.discordIds = aliases.discordIds;
  if (aliases.adminKeys.length > 0) filter.adminKeys = aliases.adminKeys;
  return filter;
}

function inferActionSource(record: AdminActionRecord): AdminSource {
  if (record.source !== undefined) return record.source;
  if (record.adminKey.startsWith('discord:')) return 'discord';
  if (record.adminKey.startsWith('automod:')) return 'automod';
  if (record.adminKey.startsWith('system:')) return 'system';
  return 'unknown';
}

interface CanonicalRecordAdmin {
  identity: CanonicalAdminIdentity;
  link: PlayerLink | null;
}

async function canonicalizeRecordAdmin(
  input: {
    playFabId?: string;
    discordId?: string;
    adminKey?: string;
    adminName?: string;
    source?: AdminSource;
  },
  cache: LinkCache,
): Promise<CanonicalRecordAdmin> {
  let playFabId = input.playFabId?.trim() ? input.playFabId.trim().toUpperCase() : undefined;
  let discordId = input.discordId?.trim() || undefined;
  if (playFabId !== undefined && !isValidPlayFabId(playFabId)) playFabId = undefined;
  if (discordId !== undefined && !isValidDiscordId(discordId)) discordId = undefined;

  if (playFabId === undefined && discordId === undefined && input.adminKey !== undefined) {
    const parsed = parseCanonicalKey(input.adminKey);
    if (parsed?.playFabId !== undefined) playFabId = parsed.playFabId;
    if (parsed?.discordId !== undefined) discordId = parsed.discordId;
  }

  let link: PlayerLink | null = null;
  if (playFabId !== undefined) {
    link = await cache.lookupByPlayFab(playFabId);
  } else if (discordId !== undefined) {
    link = await cache.lookupByDiscord(discordId);
  }
  if (link) {
    playFabId = normalizePlayFabId(link.playFabId);
    discordId = link.discordId;
  }

  const baseName =
    cleanText(input.adminName) ?? link?.discordUsername ?? playFabId ?? discordId ?? 'unknown';
  const canonicalKey =
    canonicalKeyFromIds(playFabId, discordId) ??
    cleanText(input.adminKey) ??
    fallbackCanonicalKey(input.source, baseName);
  const identity: CanonicalAdminIdentity = {
    canonicalKey,
    displayName: baseName,
    ...(playFabId !== undefined ? { playFabId } : {}),
    ...(discordId !== undefined ? { discordId } : {}),
    ...(link?.discordUsername !== undefined ? { discordUsername: link.discordUsername } : {}),
  };
  return { identity, link };
}

function adminIdentityForEntry(
  source: AdminSource,
  name: string,
  identity: CanonicalAdminIdentity,
): AdminIdentity {
  return {
    source,
    name: cleanText(name) ?? identity.displayName,
    ...(identity.playFabId !== undefined ? { playFabId: identity.playFabId } : {}),
    ...(identity.discordId !== undefined ? { discordId: identity.discordId } : {}),
  };
}

interface HistoryCursorPayload {
  date: string;
  kind: AdminHistoryEntry['kind'];
  id: string;
}

function encodeHistoryCursor(entry: AdminHistoryEntry): string {
  const payload: HistoryCursorPayload = {
    date: entry.date.toISOString(),
    kind: entry.kind,
    id: entry.id,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeHistoryCursor(cursor: string): HistoryCursorPayload {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('cursor is not an object');
    }
    const record = parsed as Record<string, unknown>;
    const date = record.date;
    const kind = record.kind;
    const id = record.id;
    if (
      typeof date !== 'string' ||
      Number.isNaN(new Date(date).getTime()) ||
      (kind !== 'punishment' && kind !== 'admin_action') ||
      typeof id !== 'string' ||
      id.length === 0
    ) {
      throw new Error('cursor shape is invalid');
    }
    return { date, kind, id };
  } catch {
    throw new AdminIdentityError('INVALID_CURSOR', 'History cursor is invalid');
  }
}

function compareHistoryKeysDesc(
  a: { date: Date; kind: string; id: string },
  b: { date: Date; kind: string; id: string },
): number {
  const dateDifference = b.date.getTime() - a.date.getTime();
  if (dateDifference !== 0) return dateDifference;
  if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
  return a.id.localeCompare(b.id);
}

interface InternalAuditBucket {
  adminKey: string;
  adminName: string;
  serverId: string;
  command: string;
  date: string;
  count: number;
  sources: Set<AdminSource>;
  latestAction?: AdminActionRecord;
}

function latestInvocation(
  current: AdminActionRecord | undefined,
  candidate: AdminActionRecord,
): AdminActionRecord | undefined {
  if (
    candidate.lastCommand === undefined &&
    candidate.lastTimestamp === undefined &&
    candidate.lastSuccess === undefined &&
    candidate.lastError === undefined
  )
    return current;
  if (!current) return candidate;
  const timestamp = (record: AdminActionRecord): number => {
    const value = record.lastTimestamp?.getTime();
    return value !== undefined && Number.isFinite(value) ? value : -Infinity;
  };
  const candidateTime = timestamp(candidate);
  const currentTime = timestamp(current);
  // Unknown timestamps sort before known invocations. Stable IDs break ties so query
  // ordering cannot change the result. Keep one whole invocation, never mix old errors
  // with a newer command or success flag.
  return candidateTime > currentTime || (candidateTime === currentTime && candidate.id > current.id)
    ? candidate
    : current;
}

function auditBucketKey(adminKey: string, serverId: string, command: string, date: string): string {
  return `${adminKey}\u0000${serverId}\u0000${command}\u0000${date}`;
}

function sortAuditBuckets(a: AdminAuditBucket, b: AdminAuditBucket): number {
  return (
    (a.date ?? '').localeCompare(b.date ?? '') ||
    (a.serverId ?? '').localeCompare(b.serverId ?? '') ||
    (a.admin ?? '').localeCompare(b.admin ?? '') ||
    (a.command ?? '').localeCompare(b.command ?? '')
  );
}

function addToCounter(target: Record<string, number>, key: string, amount: number): void {
  target[key] = (target[key] ?? 0) + amount;
}

function validateHistoryLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_HISTORY_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new AdminIdentityError('INVALID_LIMIT', 'limit must be a positive integer');
  }
  return limit;
}

export function createAdminIdentityService(
  options: AdminIdentityServiceOptions = {},
): AdminIdentityService {
  const linkService = options.linkService ?? defaultPlayerLinkService;
  const auditStore = options.auditStore ?? createMongooseAdminAuditStore();

  async function resolveIdentityWithFreshCache(
    query: AdminIdentityQuery,
  ): Promise<CanonicalAdminIdentity | null> {
    return resolveIdentityWithCache(query, createLinkCache(linkService));
  }

  async function resolveAuditSelector(
    selector: AdminAuditAdminSelector | undefined,
    cache: LinkCache,
  ): Promise<ResolvedAdminSelector | undefined> {
    if (selector === undefined) return undefined;

    const query: AdminIdentityQuery = {};
    let fallbackKey: string | undefined;

    if (typeof selector === 'string') {
      const parsed = parseAdminSelectorText(selector);
      if (parsed.canonicalKey !== undefined) fallbackKey = parsed.canonicalKey;
      if (parsed.playFabId !== undefined) query.playFabId = parsed.playFabId;
      if (parsed.discordId !== undefined) query.discordId = parsed.discordId;
      if (parsed.discordUsername !== undefined) query.discordUsername = parsed.discordUsername;
    } else {
      if (selector.canonicalKey !== undefined) {
        fallbackKey = selector.canonicalKey.trim();
      }
      if (selector.playFabId !== undefined) query.playFabId = selector.playFabId;
      if (selector.discordId !== undefined) query.discordId = selector.discordId;
      if (selector.discordUsername !== undefined) query.discordUsername = selector.discordUsername;
    }

    if (fallbackKey !== undefined) {
      const parsedKey = parseCanonicalKey(fallbackKey);
      if (parsedKey?.playFabId !== undefined && query.playFabId === undefined) {
        query.playFabId = parsedKey.playFabId;
      }
      if (parsedKey?.discordId !== undefined && query.discordId === undefined) {
        query.discordId = parsedKey.discordId;
      }
    }

    const hasLookup =
      query.playFabId !== undefined ||
      query.discordId !== undefined ||
      cleanText(query.discordUsername) !== undefined;

    if (!hasLookup) {
      if (fallbackKey !== undefined) {
        return {
          aliases: { playFabIds: [], discordIds: [], adminKeys: [fallbackKey] },
          identities: [],
          matched: true,
          fallbackCanonicalKey: fallbackKey,
        };
      }
      throw new AdminIdentityError(
        'INVALID_IDENTITY_QUERY',
        'Admin selector must include an identifier or canonical key',
      );
    }

    const identity = await resolveIdentityWithCache(query, cache);
    if (!identity) {
      if (fallbackKey !== undefined) {
        return {
          aliases: { playFabIds: [], discordIds: [], adminKeys: [fallbackKey] },
          identities: [],
          matched: true,
          fallbackCanonicalKey: fallbackKey,
        };
      }
      return {
        aliases: { playFabIds: [], discordIds: [], adminKeys: [] },
        identities: [],
        matched: false,
      };
    }

    const extraPlayFab = query.playFabId !== undefined ? [requirePlayFabId(query.playFabId)] : [];
    const extraDiscord = query.discordId !== undefined ? [requireDiscordId(query.discordId)] : [];
    return {
      aliases: aliasesFrom(identity, extraPlayFab, extraDiscord),
      identities: [identity],
      matched: true,
    };
  }

  async function buildAuditData(input: {
    scope?: ResolvedAdminSelector;
    serverId?: string;
    from?: Date;
    to?: Date;
  }): Promise<{
    filter: AdminRecordFilter;
    punishments: PunishmentRecord[];
    actions: AdminActionRecord[];
    cache: LinkCache;
    punishmentBuckets: Map<string, InternalAuditBucket>;
    actionBuckets: Map<string, InternalAuditBucket>;
    identities: Map<string, CanonicalAdminIdentity>;
  }> {
    const cache = createLinkCache(linkService);
    const filter: AdminRecordFilter = {};
    if (input.scope) {
      const aliasFilter = filterFromAliases(input.scope.aliases);
      Object.assign(filter, aliasFilter);
      if (input.scope.fallbackCanonicalKey !== undefined) {
        const prefix = input.scope.fallbackCanonicalKey.split(':')[0];
        if (prefix !== undefined && (ADMIN_SOURCES as readonly string[]).includes(prefix)) {
          filter.adminSources = [prefix as AdminSource];
        }
      }
    }
    const serverId = normalizeServerFilter(input.serverId);
    if (serverId !== undefined) filter.serverId = serverId;
    if (input.from !== undefined) filter.from = input.from;
    if (input.to !== undefined) filter.to = input.to;

    const [punishments, actions] = auditStore.inTransaction
      ? [await auditStore.findPunishments(filter), await auditStore.findAdminActions(filter)]
      : await Promise.all([
          auditStore.findPunishments(filter),
          auditStore.findAdminActions(filter),
        ]);

    const punishmentBuckets = new Map<string, InternalAuditBucket>();
    const actionBuckets = new Map<string, InternalAuditBucket>();
    const identities = new Map<string, CanonicalAdminIdentity>();
    const matchedPunishments: PunishmentRecord[] = [];
    const matchedActions: AdminActionRecord[] = [];
    const fallbackKey = input.scope?.fallbackCanonicalKey;

    for (const record of punishments) {
      const canonical = await canonicalizeRecordAdmin(
        {
          playFabId: record.admin.playFabId,
          discordId: record.admin.discordId,
          adminName: record.admin.name,
          source: record.admin.source,
        },
        cache,
      );
      if (fallbackKey !== undefined && canonical.identity.canonicalKey !== fallbackKey) continue;
      matchedPunishments.push(record);
      identities.set(canonical.identity.canonicalKey, canonical.identity);
      const command = normalizeCommand(record.type);
      const date = toUtcDateKey(record.date);
      const key = auditBucketKey(canonical.identity.canonicalKey, record.serverId, command, date);
      const existing = punishmentBuckets.get(key);
      if (existing) {
        existing.count += 1;
        existing.sources.add(record.admin.source);
      } else {
        punishmentBuckets.set(key, {
          adminKey: canonical.identity.canonicalKey,
          adminName: cleanText(record.admin.name) ?? canonical.identity.displayName,
          serverId: record.serverId,
          command,
          date,
          count: 1,
          sources: new Set<AdminSource>([record.admin.source]),
        });
      }
    }

    for (const record of actions) {
      const source = inferActionSource(record);
      const canonical = await canonicalizeRecordAdmin(
        {
          playFabId: record.playFabId,
          discordId: record.discordId,
          adminKey: record.adminKey,
          adminName: record.adminName,
          source,
        },
        cache,
      );
      if (fallbackKey !== undefined && canonical.identity.canonicalKey !== fallbackKey) continue;
      matchedActions.push(record);
      identities.set(canonical.identity.canonicalKey, canonical.identity);
      const command = normalizeCommand(record.command);
      const date = record.date;
      const key = auditBucketKey(canonical.identity.canonicalKey, record.serverId, command, date);
      const existing = actionBuckets.get(key);
      if (existing) {
        existing.count += record.count;
        existing.sources.add(source);
        existing.latestAction = latestInvocation(existing.latestAction, record);
      } else {
        actionBuckets.set(key, {
          adminKey: canonical.identity.canonicalKey,
          adminName: cleanText(record.adminName) ?? canonical.identity.displayName,
          serverId: record.serverId,
          command,
          date,
          count: record.count,
          sources: new Set<AdminSource>([source]),
          latestAction: latestInvocation(undefined, record),
        });
      }
    }

    return {
      filter,
      punishments: matchedPunishments,
      actions: matchedActions,
      cache,
      punishmentBuckets,
      actionBuckets,
      identities,
    };
  }

  async function unbindAdmin(input: UnbindAdminInput): Promise<UnlinkResult> {
    const playFabId = input.playFabId !== undefined ? requirePlayFabId(input.playFabId) : undefined;
    const discordId = input.discordId !== undefined ? requireDiscordId(input.discordId) : undefined;
    const username = cleanText(input.discordUsername);

    if (playFabId !== undefined && discordId !== undefined) {
      const link = await linkService.findByPlayFab(playFabId);
      if (!link) return { unlinked: false };
      if (link.discordId !== discordId) {
        throw new AdminIdentityError(
          'IDENTITY_CONFLICT',
          'Provided Discord ID does not match the PlayFab ID link',
        );
      }
      return linkService.unlinkByPlayFab(playFabId);
    }
    if (playFabId !== undefined) {
      return linkService.unlinkByPlayFab(playFabId);
    }
    if (discordId !== undefined) {
      return linkService.unlinkByDiscord(discordId);
    }
    if (username !== undefined) {
      const matches = await linkService.findByDiscordUsername(username);
      if (matches.length === 0) return { unlinked: false };
      if (matches.length > 1) {
        throw new AdminIdentityError(
          'AMBIGUOUS_DISCORD_USERNAME',
          `Discord username "${username}" matches multiple linked accounts`,
        );
      }
      const match = matches[0];
      if (!match) return { unlinked: false };
      return linkService.unlinkByDiscord(match.discordId);
    }
    throw new AdminIdentityError(
      'INVALID_IDENTITY_QUERY',
      'Provide playFabId, discordId, or discordUsername to unbind',
    );
  }

  async function lookupAdmin(query: AdminIdentityQuery): Promise<AdminLookupResult> {
    const discordId = query.discordId !== undefined ? requireDiscordId(query.discordId) : undefined;
    const playFabId = query.playFabId !== undefined ? requirePlayFabId(query.playFabId) : undefined;
    const username = cleanText(query.discordUsername);
    const usernameKey = username ? normalizeDiscordUsernameKey(username) : undefined;
    if (discordId === undefined && playFabId === undefined && usernameKey === undefined) {
      throw new AdminIdentityError(
        'INVALID_IDENTITY_QUERY',
        'Provide at least one of discordId, playFabId, or discordUsername',
      );
    }

    const cache = createLinkCache(linkService);
    const [byPlayFab, byDiscord, byUsername] = await Promise.all([
      playFabId !== undefined ? cache.lookupByPlayFab(playFabId) : Promise.resolve(null),
      discordId !== undefined ? cache.lookupByDiscord(discordId) : Promise.resolve(null),
      usernameKey !== undefined ? cache.lookupByUsernameKey(usernameKey) : Promise.resolve([]),
    ]);

    if (
      byPlayFab &&
      byDiscord &&
      (byPlayFab.playFabId !== byDiscord.playFabId || byPlayFab.discordId !== byDiscord.discordId)
    ) {
      throw new AdminIdentityError(
        'IDENTITY_CONFLICT',
        'Provided Discord ID and PlayFab ID are linked to different accounts',
      );
    }

    const linksByPlayFab = new Map<string, PlayerLink>();
    if (byPlayFab) linksByPlayFab.set(byPlayFab.playFabId, byPlayFab);
    if (byDiscord) linksByPlayFab.set(byDiscord.playFabId, byDiscord);
    for (const link of byUsername) linksByPlayFab.set(link.playFabId, link);

    const links = [...linksByPlayFab.values()];
    const identities = links.map((link) => canonicalFromLink(link, query.displayName));

    if (links.length === 0 && (discordId !== undefined || playFabId !== undefined)) {
      const identity = await resolveIdentityWithCache(
        {
          ...(discordId !== undefined ? { discordId } : {}),
          ...(playFabId !== undefined ? { playFabId } : {}),
          ...(query.displayName !== undefined ? { displayName: query.displayName } : {}),
        },
        cache,
      );
      if (identity) identities.push(identity);
    }

    return { identities, links };
  }

  return {
    async resolveIdentity(query: AdminIdentityQuery): Promise<CanonicalAdminIdentity | null> {
      return resolveIdentityWithFreshCache(query);
    },

    async enrichAttribution(input: EnrichAttributionInput): Promise<EnrichedAdminAttribution> {
      const source: AdminSource =
        input.source ??
        (input.discordId !== undefined
          ? 'discord'
          : input.playFabId !== undefined
            ? 'ingame'
            : 'unknown');
      const hasIdentifier =
        input.discordId !== undefined ||
        input.playFabId !== undefined ||
        cleanText(input.discordUsername) !== undefined;

      if (!hasIdentifier) {
        if (source === 'discord') {
          throw new AdminIdentityError(
            'MISSING_DISCORD_ID',
            'Discord admin source requires discordId',
          );
        }
        if (source === 'ingame' || source === 'console') {
          throw new AdminIdentityError(
            'MISSING_PLAYFAB_ID',
            `${source} admin source requires playFabId`,
          );
        }
        const fallbackName =
          cleanText(input.displayName) ?? (source === 'automod' ? 'AutoMod' : source);
        return {
          source,
          name: fallbackName,
          canonicalKey: fallbackCanonicalKey(source, fallbackName),
        };
      }

      const identity = await resolveIdentityWithFreshCache(input);
      if (!identity) {
        if (source === 'discord') {
          throw new AdminIdentityError(
            'MISSING_DISCORD_ID',
            'Discord admin source requires discordId',
          );
        }
        if (source === 'ingame' || source === 'console') {
          throw new AdminIdentityError(
            'MISSING_PLAYFAB_ID',
            `${source} admin source requires playFabId`,
          );
        }
        const fallbackName =
          cleanText(input.displayName) ?? cleanText(input.discordUsername) ?? source;
        return {
          source,
          name: fallbackName,
          canonicalKey: fallbackCanonicalKey(source, fallbackName),
        };
      }

      if (source === 'discord' && identity.discordId === undefined) {
        throw new AdminIdentityError(
          'MISSING_DISCORD_ID',
          'Discord admin source requires discordId (account is not linked to a Discord user)',
        );
      }
      if ((source === 'ingame' || source === 'console') && identity.playFabId === undefined) {
        throw new AdminIdentityError(
          'MISSING_PLAYFAB_ID',
          `${source} admin source requires playFabId (account is not linked to a PlayFab ID)`,
        );
      }

      const name =
        cleanText(input.displayName) ??
        identity.discordUsername ??
        identity.playFabId ??
        identity.discordId ??
        source;
      return {
        source,
        name,
        ...(identity.playFabId !== undefined ? { playFabId: identity.playFabId } : {}),
        ...(identity.discordId !== undefined ? { discordId: identity.discordId } : {}),
        canonicalKey: identity.canonicalKey,
        ...(identity.discordUsername !== undefined
          ? { discordUsername: identity.discordUsername }
          : {}),
      };
    },

    async getAdminHistory(query: AdminHistoryQuery): Promise<AdminHistoryResult> {
      const limit = validateHistoryLimit(query.limit);
      const from = normalizeDateValue(query.from, 'from');
      const to = normalizeDateValue(query.to, 'to');
      validateDateRange(from, to);

      const cache = createLinkCache(linkService);
      const identity = await resolveIdentityWithCache(
        {
          ...(query.discordId !== undefined ? { discordId: query.discordId } : {}),
          ...(query.playFabId !== undefined ? { playFabId: query.playFabId } : {}),
          ...(query.discordUsername !== undefined
            ? { discordUsername: query.discordUsername }
            : {}),
        },
        cache,
      );

      if (!identity) {
        return {
          identity: null,
          entries: [],
          total: 0,
          hasMore: false,
          aliases: { playFabIds: [], discordIds: [], adminKeys: [] },
        };
      }

      const aliases = aliasesFrom(
        identity,
        query.playFabId !== undefined ? [requirePlayFabId(query.playFabId)] : [],
        query.discordId !== undefined ? [requireDiscordId(query.discordId)] : [],
      );
      const filter = filterFromAliases(aliases);
      const serverId = normalizeServerFilter(query.serverId);
      if (serverId !== undefined) filter.serverId = serverId;
      if (query.type !== undefined) filter.type = normalizeCommand(query.type);
      if (from !== undefined) filter.from = from;
      if (to !== undefined) filter.to = to;

      const [punishments, actions] = await Promise.all([
        auditStore.findPunishments(filter),
        auditStore.findAdminActions(filter),
      ]);

      const entries: AdminHistoryEntry[] = [];
      const seenRecordKeys = new Set<string>();
      const punishmentBucketKeys = new Set<string>();

      for (const record of punishments) {
        const recordKeys = [`punishment:${record.id}`];
        if (record.legacyId !== undefined) recordKeys.push(`punishment:legacy:${record.legacyId}`);
        if (recordKeys.some((key) => seenRecordKeys.has(key))) continue;
        for (const key of recordKeys) seenRecordKeys.add(key);
        const canonical = await canonicalizeRecordAdmin(
          {
            playFabId: record.admin.playFabId,
            discordId: record.admin.discordId,
            adminName: record.admin.name,
            source: record.admin.source,
          },
          cache,
        );
        const command = normalizeCommand(record.type);
        const date = record.date instanceof Date ? record.date : new Date(record.date);
        const dateKey = toUtcDateKey(date);
        const source = record.admin.source;
        punishmentBucketKeys.add(
          `${canonical.identity.canonicalKey}\u0000${record.serverId}\u0000${command}\u0000${dateKey}`,
        );
        entries.push({
          kind: 'punishment',
          id: record.id,
          date,
          dateKey: toUtcDateKey(date),
          serverId: record.serverId,
          ...(record.serverName !== undefined ? { serverName: record.serverName } : {}),
          type: command,
          command,
          source,
          admin: adminIdentityForEntry(source, record.admin.name, canonical.identity),
          canonicalKey: canonical.identity.canonicalKey,
          adminName: cleanText(record.admin.name) ?? canonical.identity.displayName,
          ...(record.type !== undefined ? { punishmentType: record.type } : {}),
          targetPlayFabId: record.playFabId,
          ...(record.playerName !== undefined ? { targetPlayerName: record.playerName } : {}),
          ...(record.durationMinutes !== undefined
            ? { durationMinutes: record.durationMinutes }
            : {}),
          ...(record.reason !== undefined ? { reason: record.reason } : {}),
        });
      }

      for (const record of actions) {
        const recordKey = `admin_action:${record.id}`;
        if (seenRecordKeys.has(recordKey)) continue;
        seenRecordKeys.add(recordKey);
        const source = inferActionSource(record);
        const canonical = await canonicalizeRecordAdmin(
          {
            playFabId: record.playFabId,
            discordId: record.discordId,
            adminKey: record.adminKey,
            adminName: record.adminName,
            source,
          },
          cache,
        );
        const command = normalizeCommand(record.command);
        const date = parseUtcDateKey(record.date);
        const actionBucketKey = `${canonical.identity.canonicalKey}\u0000${record.serverId}\u0000${command}\u0000${record.date}`;
        // rebuildAdminActions mirrors punishment buckets into admin_actions; hide those
        // derived rows when the canonical punishment records are present in this result.
        if (punishmentBucketKeys.has(actionBucketKey)) continue;
        entries.push({
          kind: 'admin_action',
          id: record.id,
          date,
          dateKey: record.date,
          serverId: record.serverId,
          type: command,
          command,
          source,
          admin: adminIdentityForEntry(source, record.adminName, canonical.identity),
          canonicalKey: canonical.identity.canonicalKey,
          adminName: cleanText(record.adminName) ?? canonical.identity.displayName,
          count: record.count,
        });
      }

      entries.sort(compareHistoryKeysDesc);
      let remaining = entries;
      if (query.cursor !== undefined) {
        const cursor = decodeHistoryCursor(query.cursor);
        const marker = {
          date: new Date(cursor.date),
          kind: cursor.kind,
          id: cursor.id,
        };
        remaining = entries.filter((entry) => compareHistoryKeysDesc(entry, marker) > 0);
      }

      const page = remaining.slice(0, limit);
      const hasMore = remaining.length > page.length;
      const lastEntry = page[page.length - 1];
      const nextCursor = hasMore && lastEntry ? encodeHistoryCursor(lastEntry) : undefined;

      return {
        identity,
        entries: page,
        total: entries.length,
        hasMore,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        aliases,
      };
    },

    async aggregateAdminAudit(query: AdminAuditQuery = {}): Promise<AdminAuditResult> {
      const from = normalizeDateValue(query.from, 'from');
      const to = normalizeDateValue(query.to, 'to');
      validateDateRange(from, to);
      const dimensions = validateGroupBy(query.groupBy);
      const scope = await resolveAuditSelector(query.admin, createLinkCache(linkService));
      if (scope && !scope.matched) {
        return {
          buckets: [],
          totals: {
            count: 0,
            byAdmin: {},
            byServer: {},
            byCommand: {},
            byDate: {},
          },
          identities: {},
          ...(from !== undefined ? { from: from.toISOString() } : {}),
          ...(to !== undefined ? { to: to.toISOString() } : {}),
        };
      }

      const data = await buildAuditData({
        ...(scope !== undefined ? { scope } : {}),
        ...(query.serverId !== undefined ? { serverId: query.serverId } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
      });

      const combined = new Map<string, InternalAuditBucket>();
      const includedIdentities = new Map<string, CanonicalAdminIdentity>();

      for (const [key, bucket] of data.punishmentBuckets) {
        combined.set(key, {
          ...bucket,
          sources: new Set(bucket.sources),
        });
        const identity = data.identities.get(bucket.adminKey);
        if (identity) includedIdentities.set(bucket.adminKey, identity);
      }

      for (const [key, bucket] of data.actionBuckets) {
        // True punishment commands are canonical in PunishmentModel; admin_actions rows
        // mirror them. Audited non-punishment actions (kill/rename/say/rcon) are canonical
        // in admin_actions and win over any same-bucket punishment fallback.
        if (isMirroredPunishmentCommand(bucket.command)) continue;
        combined.set(key, {
          ...bucket,
          sources: new Set(bucket.sources),
        });
        const identity = data.identities.get(bucket.adminKey);
        if (identity) includedIdentities.set(bucket.adminKey, identity);
      }

      const projected = new Map<string, AdminAuditBucket>();
      for (const bucket of combined.values()) {
        const output: AdminAuditBucket = { count: bucket.count };
        if (dimensions.includes('admin')) {
          output.admin = bucket.adminKey;
          output.adminName = bucket.adminName;
        }
        if (dimensions.includes('server')) output.serverId = bucket.serverId;
        if (dimensions.includes('command')) output.command = bucket.command;
        if (dimensions.includes('date')) output.date = bucket.date;

        const projectionKey = JSON.stringify([
          output.admin ?? null,
          output.serverId ?? null,
          output.command ?? null,
          output.date ?? null,
        ]);
        const existing = projected.get(projectionKey);
        if (existing) {
          existing.count += bucket.count;
        } else {
          projected.set(projectionKey, output);
        }
      }

      const buckets = [...projected.values()].sort(sortAuditBuckets);
      const totals = {
        count: 0,
        byAdmin: {} as Record<string, number>,
        byServer: {} as Record<string, number>,
        byCommand: {} as Record<string, number>,
        byDate: {} as Record<string, number>,
      };
      for (const bucket of combined.values()) {
        totals.count += bucket.count;
        addToCounter(totals.byAdmin, bucket.adminKey, bucket.count);
        addToCounter(totals.byServer, bucket.serverId, bucket.count);
        addToCounter(totals.byCommand, bucket.command, bucket.count);
        addToCounter(totals.byDate, bucket.date, bucket.count);
      }

      const identities: Record<string, CanonicalAdminIdentity> = {};
      for (const [key, identity] of includedIdentities) identities[key] = identity;

      return {
        buckets,
        totals,
        identities,
        ...(from !== undefined ? { from: from.toISOString() } : {}),
        ...(to !== undefined ? { to: to.toISOString() } : {}),
      };
    },

    async checkAdminActionDrift(
      options: RebuildAdminActionsOptions = {},
    ): Promise<AdminActionDriftReport> {
      const from = normalizeDateValue(options.from, 'from');
      const to = normalizeDateValue(options.to, 'to');
      validateDateRange(from, to);
      const scope = await resolveAuditSelector(options.admin, createLinkCache(linkService));
      if (scope && !scope.matched) {
        return { drift: [], checked: 0, hasDrift: false };
      }

      const data = await buildAuditData({
        ...(scope !== undefined ? { scope } : {}),
        ...(options.serverId !== undefined ? { serverId: options.serverId } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
      });

      const keys = new Set<string>([
        ...data.punishmentBuckets.keys(),
        ...data.actionBuckets.keys(),
      ]);
      const drift: AdminActionDriftEntry[] = [];
      let checked = 0;

      for (const key of keys) {
        const punishmentBucket = data.punishmentBuckets.get(key);
        const actionBucket = data.actionBuckets.get(key);
        const command = punishmentBucket?.command ?? actionBucket?.command;
        if (command === undefined || !isMirroredPunishmentCommand(command)) continue;
        checked += 1;
        const expected = punishmentBucket?.count ?? 0;
        const actual = actionBucket?.count ?? 0;
        if (expected !== actual) {
          const basis = punishmentBucket ?? actionBucket;
          if (!basis) continue;
          drift.push({
            serverId: basis.serverId,
            adminKey: basis.adminKey,
            adminName: basis.adminName,
            command: basis.command,
            date: basis.date,
            expected,
            actual,
            delta: actual - expected,
          });
        }
      }

      drift.sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          a.serverId.localeCompare(b.serverId) ||
          a.adminKey.localeCompare(b.adminKey) ||
          a.command.localeCompare(b.command),
      );
      return { drift, checked, hasDrift: drift.length > 0 };
    },

    async rebuildAdminActions(
      options: RebuildAdminActionsOptions = {},
    ): Promise<RebuildAdminActionsResult> {
      const from = normalizeDateValue(options.from, 'from');
      const to = normalizeDateValue(options.to, 'to');
      validateDateRange(from, to);
      const dryRun = options.dryRun ?? false;
      if (!dryRun && auditStore.runInTransaction) {
        return auditStore.runInTransaction((transactionStore) =>
          createAdminIdentityService({
            linkService,
            auditStore: transactionStore,
          }).rebuildAdminActions(options),
        );
      }
      const scope = await resolveAuditSelector(options.admin, createLinkCache(linkService));
      if (scope && !scope.matched) {
        return {
          buckets: 0,
          punishmentRecords: 0,
          existingActionRows: 0,
          finalActionRows: 0,
          deleted: 0,
          inserted: 0,
          preservedNonPunishment: 0,
          dryRun,
          entries: [],
        };
      }

      const data = await buildAuditData({
        ...(scope !== undefined ? { scope } : {}),
        ...(options.serverId !== undefined ? { serverId: options.serverId } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
      });

      const entryFromBucket = (bucket: InternalAuditBucket): AdminActionRecordInput => {
        const identity = data.identities.get(bucket.adminKey);
        const source = bucket.sources.size === 1 ? [...bucket.sources][0] : undefined;
        const playFabId =
          identity?.playFabId ??
          (bucket.adminKey.startsWith('playfab:')
            ? bucket.adminKey.slice('playfab:'.length)
            : undefined);
        const discordId =
          identity?.discordId ??
          (bucket.adminKey.startsWith('discord:')
            ? bucket.adminKey.slice('discord:'.length)
            : undefined);
        return {
          serverId: bucket.serverId,
          adminKey: bucket.adminKey,
          adminName: bucket.adminName,
          ...(playFabId !== undefined ? { playFabId } : {}),
          ...(discordId !== undefined ? { discordId } : {}),
          ...(source !== undefined ? { source } : {}),
          command: bucket.command,
          date: bucket.date,
          count: bucket.count,
          ...copyAdminActionMetadata(bucket.latestAction ?? {}),
        };
      };

      const finalEntries: AdminActionRecordInput[] = [];
      for (const [key, bucket] of data.punishmentBuckets) {
        // Audited non-punishment actions preserved below take precedence over a same-bucket
        // punishment fallback; mirrored punishment commands always rebuild from punishments.
        if (!isMirroredPunishmentCommand(bucket.command) && data.actionBuckets.has(key)) continue;
        finalEntries.push(entryFromBucket(bucket));
      }

      let preservedNonPunishment = 0;
      for (const bucket of data.actionBuckets.values()) {
        // True punishment mirrors (and orphan rows for them) are rebuilt from PunishmentModel;
        // audited non-punishment actions including kill/rename/say/rcon are preserved.
        if (isMirroredPunishmentCommand(bucket.command)) continue;
        finalEntries.push(entryFromBucket(bucket));
        preservedNonPunishment += 1;
      }

      finalEntries.sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          a.serverId.localeCompare(b.serverId) ||
          a.adminKey.localeCompare(b.adminKey) ||
          a.command.localeCompare(b.command),
      );

      let deleted: number;
      let inserted: number;
      if (dryRun) {
        deleted = data.actions.length;
        inserted = finalEntries.length;
      } else {
        const replaced = await auditStore.replaceAdminActions({
          filter: data.filter,
          entries: finalEntries,
        });
        deleted = replaced.deleted;
        inserted = replaced.inserted;
      }

      return {
        buckets: finalEntries.length,
        punishmentRecords: data.punishments.length,
        existingActionRows: data.actions.length,
        finalActionRows: finalEntries.length,
        deleted,
        inserted,
        preservedNonPunishment,
        dryRun,
        entries: finalEntries,
      };
    },

    async bindAdmin(input: BindAdminInput): Promise<BindAdminResult> {
      return linkService.bindAdmin(input);
    },

    unbindAdmin,
    unbind: unbindAdmin,
    lookupAdmin,
    lookup: lookupAdmin,

    async listLinkedIdentities(
      options: ListLinkedIdentitiesOptions = {},
    ): Promise<LinkedAdminIdentity[]> {
      const links = await linkService.listLinks({ limit: options.limit });
      return links.map((link) => {
        const canonical = canonicalFromLink(link);
        return {
          ...canonical,
          linkedBy: link.linkedBy,
          ...(link.linkedByDiscordId !== undefined
            ? { linkedByDiscordId: link.linkedByDiscordId }
            : {}),
          linkedAt: link.linkedAt,
          updatedAt: link.updatedAt,
        };
      });
    },
  };
}

/** Default singleton service backed by Mongoose models and the default link service. */
export const defaultAdminIdentityService: AdminIdentityService = createAdminIdentityService();
