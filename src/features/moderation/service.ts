import { randomUUID } from 'node:crypto';
import type { AdminIdentity, AdminSource, PlatformId, Punishment } from '../../db/models/index.js';
import type { PunishmentAction, PunishmentBroadcastEvent } from '../../rcon/index.js';
import { buildPunishmentReport } from './report.js';
import type {
  AdminActionIncrement,
  AdminHistoryQueryTarget,
  AdminIdentityResolver,
  AdminInput,
  AdminResolution,
  AdminResolutionQuery,
  DiscordReportPayload,
  ExpectedEchoInput,
  HandleBroadcastOptions,
  HandleBroadcastResult,
  HistoryPage,
  HistoryQuery,
  HistoryQueryOptions,
  HistoryStoreQuery,
  ModerationClock,
  ModerationLogger,
  ModerationStore,
  PersistedPunishment,
  PlayerLookup,
  PlayerProfile,
  PunishmentServiceOptions,
  RecordPunishmentInput,
  RecordPunishmentResult,
  WebhookKind,
  WebhookOptions,
  WebhookSender,
} from './types.js';
import {
  PunishmentValidationError,
  adminKeyFor,
  adminQueryFromParsed,
  isPermanentBan,
  isValidDiscordId,
  isValidPlayFabId,
  isValidSteamId64,
  normalizeDate,
  normalizeDiscordId,
  normalizeBroadcastDuration,
  normalizeDuration,
  normalizeOptionalText,
  normalizePlatformIds,
  normalizePlayFabId,
  normalizePunishmentType,
  normalizeRequiredText,
  parseAdminIdentifiers,
  toBroadcastAction,
  utcDateKey,
  validateAdminSourceRequirements,
  type ParsedAdminInput,
} from './validation.js';

export const DEFAULT_ECHO_WINDOW_MS = 30_000;
export const DEFAULT_ECHO_RESOLUTION_TIMEOUT_MS = 2_000;
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;
export const DEFAULT_HISTORY_PAGE_LIMIT = 25;
const REPORT_HISTORY_PAGE_SIZE = 500;

interface ExpectedEcho {
  onConfirmed?: () => void;
  serverId: string;
  action: PunishmentAction;
  targetId: string;
  adminIdKeys: Set<string>;
  adminNameKeys: Set<string>;
  adminQuery: AdminResolutionQuery;
  expiresAt: number;
  pendingLookup?: Promise<boolean>;
}

const systemClock: ModerationClock = { now: () => Date.now() };
const noopLogger: ModerationLogger = { warn: () => undefined, error: () => undefined };

const defaultWebhookSender: WebhookSender = {
  async send({ url, payload, signal }) {
    const body: Record<string, unknown> = {
      embeds: payload.embeds,
      allowed_mentions: payload.allowed_mentions,
    };
    const response =
      payload.files && payload.files.length > 0
        ? await (() => {
            const form = new FormData();
            form.append('payload_json', JSON.stringify(body));
            payload.files?.forEach((file, index) => {
              form.append(
                `files[${index}]`,
                new Blob([new Uint8Array(file.data)], { type: file.contentType }),
                file.name,
              );
            });
            return fetch(url, { method: 'POST', body: form, signal });
          })()
        : await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal,
          });
    if (!response.ok) {
      await response.text().catch(() => undefined);
      throw new Error(`Discord webhook returned HTTP ${response.status}`);
    }
    await response.text().catch(() => undefined);
  },
};

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function adminCorrelationKeys(parsed: ParsedAdminInput): {
  adminIdKeys: Set<string>;
  adminNameKeys: Set<string>;
} {
  const adminIdKeys = new Set<string>();
  const adminNameKeys = new Set<string>();
  if (parsed.playFabId) adminIdKeys.add(`playfab:${parsed.playFabId}`);
  if (parsed.discordId) adminIdKeys.add(`discord:${parsed.discordId}`);
  if (parsed.name) adminNameKeys.add(`name:${parsed.name.trim().toUpperCase()}`);
  return { adminIdKeys, adminNameKeys };
}

function compareNewestFirst(a: PersistedPunishment, b: PersistedPunishment): number {
  const timeDifference = new Date(b.date).getTime() - new Date(a.date).getTime();
  if (timeDifference !== 0) return timeDifference;
  const aKey = a.id ?? a.idempotencyKey ?? '';
  const bKey = b.id ?? b.idempotencyKey ?? '';
  return bKey.localeCompare(aKey);
}

function mergePlatformIds(
  input: readonly PlatformId[],
  profilePlatforms: readonly PlatformId[],
): PlatformId[] {
  const seen = new Set<string>();
  const merged: PlatformId[] = [];
  for (const entry of [...input, ...profilePlatforms]) {
    const key = `${entry.platform}:${entry.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

export class PunishmentService {
  private readonly reportSink: PunishmentServiceOptions['reportSink'];
  private readonly store: ModerationStore;
  private readonly identityResolver?: AdminIdentityResolver;
  private readonly playerLookup?: PlayerLookup;
  private readonly webhooks: WebhookOptions;
  private readonly logger: ModerationLogger;
  private readonly clock: ModerationClock;
  private readonly echoWindowMs: number;
  private readonly echoResolutionTimeoutMs: number;
  private readonly webhookTimeoutMs: number;
  private readonly webhookSender: WebhookSender;
  private readonly expectedEchoes: ExpectedEcho[] = [];
  private readonly pendingWebhooks = new Set<Promise<void>>();

  constructor(options: PunishmentServiceOptions) {
    this.reportSink = options.reportSink;
    this.store = options.store;
    this.identityResolver = options.identityResolver;
    this.playerLookup = options.playerLookup;
    this.webhooks = options.webhooks ?? {};
    this.logger = options.logger ?? noopLogger;
    this.clock = options.clock ?? systemClock;
    this.echoWindowMs = options.echoWindowMs ?? DEFAULT_ECHO_WINDOW_MS;
    this.echoResolutionTimeoutMs =
      options.echoResolutionTimeoutMs ?? DEFAULT_ECHO_RESOLUTION_TIMEOUT_MS;
    this.webhookTimeoutMs =
      options.webhookTimeoutMs ?? options.webhooks?.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    if (!Number.isFinite(this.echoWindowMs) || this.echoWindowMs <= 0) {
      throw new PunishmentValidationError('echoWindowMs must be positive');
    }
    if (!Number.isFinite(this.echoResolutionTimeoutMs) || this.echoResolutionTimeoutMs <= 0) {
      throw new PunishmentValidationError('echoResolutionTimeoutMs must be positive');
    }
    if (!Number.isFinite(this.webhookTimeoutMs) || this.webhookTimeoutMs <= 0) {
      throw new PunishmentValidationError('webhook timeout must be positive');
    }
    this.webhookSender = this.webhooks.sender ?? defaultWebhookSender;
  }

  /**
   * Records a punishment (from Discord, in-game, console, AutoMod or system), enriches player
   * and admin attribution, persists Punishment + AdminAction rows idempotently, and schedules
   * report webhooks without blocking the caller. Use `flush()` to await webhook delivery in tests.
   */
  async recordPunishment(input: RecordPunishmentInput): Promise<RecordPunishmentResult> {
    const type = normalizePunishmentType(input.type);
    const durationMinutes = normalizeDuration(input.durationMinutes);
    const playFabId = normalizePlayFabId(input.playerId, 'playerId');
    const serverId = normalizeRequiredText(input.serverId, 'serverId');
    const serverName = normalizeOptionalText(input.serverName);
    const reason = normalizeOptionalText(input.reason);
    const date = input.date
      ? normalizeDate(input.date)
      : normalizeDate(new Date(this.clock.now()), 'clock date');
    const inputPlatforms = normalizePlatformIds(input.platformIds);

    const [admin, enrichment] = await Promise.all([
      this.resolveAdmin(input.admin),
      this.enrichPlayer(playFabId, input.playerName, inputPlatforms),
    ]);

    const record: Punishment = {
      playFabId,
      ...(enrichment.playerName ? { playerName: enrichment.playerName } : {}),
      platformIds: enrichment.platformIds,
      serverId,
      ...(serverName ? { serverName } : {}),
      type,
      ...(durationMinutes !== undefined ? { durationMinutes } : {}),
      ...(reason ? { reason } : {}),
      admin,
      date,
      ...(input.appliedServerIds ? { appliedServerIds: [...input.appliedServerIds] } : {}),
    };

    const idempotencyKey = input.idempotencyKey?.trim() || randomUUID();
    const persisted = await this.store.persistPunishment({ ...record, idempotencyKey });
    const duplicate = !persisted.inserted;
    // A retry may resolve different identities or cross midnight. The saved occurrence is
    // authoritative for both the count bucket and the report.
    const saved = persisted.punishment;
    const adminAction: AdminActionIncrement = {
      serverId: saved.serverId,
      adminKey: adminKeyFor(saved.admin),
      adminName: saved.admin.name,
      ...(saved.admin.playFabId ? { playFabId: saved.admin.playFabId } : {}),
      ...(saved.admin.discordId ? { discordId: saved.admin.discordId } : {}),
      command: saved.type,
      date: utcDateKey(saved.date),
      count: 1,
    };
    // The count and its completion marker commit together. No compensating release write
    // is needed on failure, and a lost commit acknowledgement cannot cause a second count.
    await this.store.recordAdminAction(idempotencyKey, adminAction);
    if (!(await this.store.claimReport(idempotencyKey))) {
      return { duplicate, punishment: saved, adminActionRecorded: false };
    }
    if (!input.suppressReport) this.scheduleReport(persisted.punishment);
    return {
      duplicate,
      punishment: persisted.punishment,
      adminActionRecorded: true,
    };
  }

  /**
   * Registers an expected RCON `Punishment:` broadcast echo for a punishment the bot itself
   * issued. Correlation uses server + action + target + admin inside a short bounded window;
   * matching is one-shot so a real independent action by the same admin/target is still logged.
   * Returns an idempotent cancellation function for failed/abandoned RCON operations.
   */
  registerExpectedEcho(input: ExpectedEchoInput): () => void {
    return this.registerCancellableExpectedEcho(input);
  }

  /** Cancel only this expectation if its command is rejected before a broadcast arrives. */
  registerCancellableExpectedEcho(input: ExpectedEchoInput): () => void {
    const serverId = normalizeRequiredText(input.serverId, 'serverId');
    const type = normalizePunishmentType(input.type);
    const action = toBroadcastAction(type);
    const targetId = normalizePlayFabId(input.targetId, 'targetId');
    const ttlMs = input.ttlMs ?? this.echoWindowMs;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new PunishmentValidationError('ttlMs must be positive');
    }
    const parsed = parseAdminIdentifiers(input.admin);
    const correlation = adminCorrelationKeys(parsed);
    if (correlation.adminIdKeys.size === 0 && correlation.adminNameKeys.size === 0) {
      throw new PunishmentValidationError('Expected echo requires admin identity');
    }
    const now = this.clock.now();
    this.pruneExpiredEchoes(now);
    const entry: ExpectedEcho = {
      serverId,
      action,
      targetId,
      ...correlation,
      adminQuery: adminQueryFromParsed(parsed),
      expiresAt: now + ttlMs,
      ...(input.onConfirmed ? { onConfirmed: input.onConfirmed } : {}),
    };
    this.expectedEchoes.push(entry);
    return () => {
      this.removeExpectedEcho(entry);
    };
  }

  /**
   * Handles an RCON `Punishment:` broadcast. A registered expected echo is consumed and
   * suppressed; any other broadcast is recorded as an independent punishment.
   */
  async handlePunishmentBroadcast(
    serverId: string,
    event: PunishmentBroadcastEvent,
    options: HandleBroadcastOptions = {},
  ): Promise<HandleBroadcastResult> {
    const normalizedServerId = normalizeRequiredText(serverId, 'serverId');
    const targetId = event.targetId.trim().toUpperCase();
    const broadcastAdmin = this.broadcastAdminCorrelation(event);
    if (
      await this.consumeExpectedEcho(
        normalizedServerId,
        event.action,
        targetId,
        broadcastAdmin.adminIdKeys,
        broadcastAdmin.adminNameKeys,
      )
    ) {
      return { suppressed: true };
    }

    const source = options.source ?? this.inferBroadcastSource(event);
    const admin: AdminInput = {
      source,
      name: event.adminName.trim() || event.adminId.trim() || 'Unknown admin',
      ...(isValidPlayFabId(event.adminId)
        ? { playFabId: normalizePlayFabId(event.adminId, 'broadcast admin ID') }
        : {}),
      ...(isValidDiscordId(event.adminId)
        ? { discordId: normalizeDiscordId(event.adminId, 'broadcast admin ID') }
        : {}),
    };
    const record = await this.recordPunishment({
      playerId: event.targetId,
      playerName: event.targetName,
      serverId: normalizedServerId,
      serverName: options.serverName,
      type: event.action,
      durationMinutes: normalizeBroadcastDuration(event.durationMinutes),
      reason: event.reason,
      admin,
      idempotencyKey: options.idempotencyKey ?? randomUUID(),
    });
    return { suppressed: false, record };
  }

  async getPlayerHistory(
    playerId: string,
    options: HistoryQueryOptions = {},
  ): Promise<HistoryPage> {
    const normalizedPlayerId = normalizePlayFabId(playerId, 'playerId');
    return this.queryHistory({ ...options, playerId: normalizedPlayerId });
  }

  async getAdminHistory(
    admin: AdminHistoryQueryTarget,
    options: HistoryQueryOptions = {},
  ): Promise<HistoryPage> {
    const parsed = parseAdminIdentifiers(admin);
    let playFabId = parsed.playFabId;
    let discordId = parsed.discordId;

    if (this.identityResolver) {
      try {
        const resolved = await this.identityResolver.resolveAdmin(adminQueryFromParsed(parsed));
        if (resolved) {
          if (!playFabId && resolved.playFabId) {
            try {
              playFabId = normalizePlayFabId(resolved.playFabId, 'resolved admin playFabId');
            } catch {
              this.logger.warn(
                { event: 'admin_history_enrichment_invalid', field: 'playFabId' },
                'Identity resolver returned an invalid PlayFab ID; ignoring it',
              );
            }
          }
          if (!discordId && resolved.discordId) {
            try {
              discordId = normalizeDiscordId(resolved.discordId, 'resolved admin discordId');
            } catch {
              this.logger.warn(
                { event: 'admin_history_enrichment_invalid', field: 'discordId' },
                'Identity resolver returned an invalid Discord ID; ignoring it',
              );
            }
          }
        }
      } catch (error) {
        this.logger.warn(
          { event: 'admin_identity_resolve_failed', errorName: errorName(error) },
          'Admin identity resolution failed; using provided identifiers',
        );
      }
    }

    if (!playFabId && !discordId) {
      throw new PunishmentValidationError(
        'Admin history requires a PlayFab ID or Discord ID (or a resolver link)',
      );
    }
    return this.queryHistory({
      ...options,
      admin: {
        ...(playFabId ? { playFabId } : {}),
        ...(discordId ? { discordId } : {}),
      },
    });
  }

  async queryHistory(query: HistoryQuery): Promise<HistoryPage> {
    const limit =
      query.limit === undefined ? DEFAULT_HISTORY_PAGE_LIMIT : this.normalizeLimit(query.limit);
    const offset = query.offset === undefined ? 0 : this.normalizeOffset(query.offset);
    const playerId =
      query.playerId !== undefined ? normalizePlayFabId(query.playerId, 'playerId') : undefined;
    const serverId =
      query.serverId !== undefined ? normalizeRequiredText(query.serverId, 'serverId') : undefined;
    const type = query.type !== undefined ? normalizePunishmentType(query.type) : undefined;
    const from = query.from !== undefined ? normalizeDate(query.from, 'from') : undefined;
    const to = query.to !== undefined ? normalizeDate(query.to, 'to') : undefined;
    if (from && to && from.getTime() > to.getTime()) {
      throw new PunishmentValidationError('"from" cannot be after "to"');
    }

    let admin: HistoryStoreQuery['admin'];
    if (query.admin !== undefined) {
      const normalizedAdmin: NonNullable<HistoryStoreQuery['admin']> = {};
      if (query.admin.playFabId !== undefined) {
        normalizedAdmin.playFabId = normalizePlayFabId(query.admin.playFabId, 'admin.playFabId');
      }
      if (query.admin.discordId !== undefined) {
        normalizedAdmin.discordId = normalizeDiscordId(query.admin.discordId, 'admin.discordId');
      }
      if (!normalizedAdmin.playFabId && !normalizedAdmin.discordId) {
        throw new PunishmentValidationError('Admin history query requires an admin identifier');
      }
      admin = normalizedAdmin;
    }

    const storeQuery: HistoryStoreQuery = {
      limit,
      offset,
      ...(playerId !== undefined ? { playerId } : {}),
      ...(admin !== undefined ? { admin } : {}),
      ...(serverId !== undefined ? { serverId } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    };
    const result = await this.store.queryPunishments(storeQuery);
    const entries = [...result.items].sort(compareNewestFirst);
    return {
      entries,
      total: result.total,
      limit,
      offset,
      hasMore: offset + entries.length < result.total,
    };
  }

  /** Waits for all scheduled webhook deliveries (including timeouts) to settle. */
  async flush(): Promise<void> {
    while (this.pendingWebhooks.size > 0) {
      await Promise.all([...this.pendingWebhooks]);
    }
  }

  private normalizeLimit(value: number): number {
    if (!Number.isInteger(value) || value <= 0) {
      throw new PunishmentValidationError('History limit must be a positive integer');
    }
    return value;
  }

  private normalizeOffset(value: number): number {
    if (!Number.isInteger(value) || value < 0) {
      throw new PunishmentValidationError('History offset must be a non-negative integer');
    }
    return value;
  }

  private async resolveAdmin(input: AdminInput): Promise<AdminIdentity> {
    const parsed = parseAdminIdentifiers(input);
    let resolved: AdminResolution | null = null;
    if (this.identityResolver) {
      const query: AdminResolutionQuery = adminQueryFromParsed(parsed);
      try {
        resolved = await this.identityResolver.resolveAdmin(query);
      } catch (error) {
        this.logger.warn(
          { event: 'admin_identity_resolve_failed', errorName: errorName(error) },
          'Admin identity resolution failed; using provided attribution',
        );
      }
    }

    let playFabId = parsed.playFabId;
    if (!playFabId && resolved?.playFabId) {
      try {
        playFabId = normalizePlayFabId(resolved.playFabId, 'resolved playFabId');
      } catch {
        this.logger.warn(
          { event: 'admin_identity_invalid', field: 'playFabId' },
          'Identity resolver returned an invalid PlayFab ID; ignoring it',
        );
      }
    }
    let discordId = parsed.discordId;
    if (!discordId && resolved?.discordId) {
      try {
        discordId = normalizeDiscordId(resolved.discordId, 'resolved discordId');
      } catch {
        this.logger.warn(
          { event: 'admin_identity_invalid', field: 'discordId' },
          'Identity resolver returned an invalid Discord ID; ignoring it',
        );
      }
    }

    const resolvedName =
      typeof resolved?.name === 'string' ? normalizeOptionalText(resolved.name) : undefined;
    const source =
      parsed.source ??
      (discordId !== undefined ? 'discord' : playFabId !== undefined ? 'ingame' : undefined);
    if (!source) {
      throw new PunishmentValidationError(
        'Admin source is required when no PlayFab ID or Discord ID is supplied',
      );
    }
    const name = parsed.name ?? resolvedName ?? discordId ?? playFabId ?? source;
    const admin: AdminIdentity = {
      source,
      name,
      ...(playFabId !== undefined ? { playFabId } : {}),
      ...(discordId !== undefined ? { discordId } : {}),
    };
    validateAdminSourceRequirements(admin);
    return admin;
  }

  private async enrichPlayer(
    playFabId: string,
    inputName: string | null | undefined,
    inputPlatforms: readonly PlatformId[],
  ): Promise<{ playerName?: string; platformIds: PlatformId[] }> {
    let profile: PlayerProfile | null = null;
    if (this.playerLookup) {
      try {
        profile = await this.playerLookup.lookupPlayer(playFabId);
      } catch (error) {
        this.logger.warn(
          { event: 'player_lookup_failed', playFabId, errorName: errorName(error) },
          'Player lookup failed; continuing without profile enrichment',
        );
      }
    }

    const profilePlatforms: PlatformId[] = [];
    if (profile?.platformIds) {
      try {
        profilePlatforms.push(...normalizePlatformIds(profile.platformIds));
      } catch {
        this.logger.warn(
          { event: 'player_lookup_invalid_platform_ids', playFabId },
          'Player lookup returned invalid platform IDs; ignoring them',
        );
      }
    }
    if (profile?.steamId && isValidSteamId64(profile.steamId)) {
      profilePlatforms.push({ platform: 'steam', id: profile.steamId.trim() });
    }

    const playerName =
      normalizeOptionalText(inputName) ??
      (typeof profile?.name === 'string' ? normalizeOptionalText(profile.name) : undefined);
    return {
      ...(playerName !== undefined ? { playerName } : {}),
      platformIds: normalizePlatformIds(mergePlatformIds(inputPlatforms, profilePlatforms)),
    };
  }

  private scheduleReport(punishment: PersistedPunishment): void {
    if (this.webhookTargetsFor(punishment).length === 0 && !this.reportSink) return;
    const task = (async () => {
      let history: PersistedPunishment[] = [];
      let historyTotal = 0;
      try {
        const loaded = await this.loadHistoryForReport(punishment.playFabId);
        // History is prior offences: leave out the punishment this report is about.
        const isSelf = (entry: PersistedPunishment): boolean =>
          (punishment.id !== undefined && entry.id === punishment.id) ||
          (punishment.idempotencyKey !== undefined &&
            entry.idempotencyKey === punishment.idempotencyKey);
        history = loaded.entries.filter((entry) => !isSelf(entry));
        historyTotal = Math.max(0, loaded.total - (loaded.entries.length - history.length));
      } catch (error) {
        this.logger.warn(
          { event: 'history_query_failed', errorName: errorName(error) },
          'Could not load history for punishment report',
        );
      }
      const payload = buildPunishmentReport({ punishment, history, historyTotal });
      let delivered = false;
      if (this.reportSink) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          delivered = await Promise.race([
            this.reportSink(punishment, payload),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error('Bot report delivery timed out')),
                this.webhookTimeoutMs,
              );
            }),
          ]);
        } catch (error) {
          this.logger.warn(
            { errorName: errorName(error) },
            'Bot report transport failed; trying webhook',
          );
        } finally {
          clearTimeout(timer);
        }
      }
      await Promise.all(
        this.webhookTargetsFor(punishment)
          .filter((target) => !delivered || target.kind !== 'report')
          .map((target) => this.sendWebhook(target.kind, target.url, payload)),
      );
    })().catch((error: unknown) => {
      this.logger.error(
        { event: 'report_dispatch_failed', errorName: errorName(error) },
        'Punishment report dispatch failed',
      );
    });
    const tracked = task.finally(() => {
      this.pendingWebhooks.delete(tracked);
    });
    this.pendingWebhooks.add(tracked);
  }

  private async loadHistoryForReport(
    playFabId: string,
  ): Promise<{ entries: PersistedPunishment[]; total: number }> {
    const entries: PersistedPunishment[] = [];
    let offset = 0;
    let page = await this.getPlayerHistory(playFabId, {
      limit: REPORT_HISTORY_PAGE_SIZE,
      offset,
    });
    let total = page.total;
    for (;;) {
      entries.push(...page.entries);
      if (!page.hasMore || page.entries.length === 0) break;
      offset += page.entries.length;
      page = await this.getPlayerHistory(playFabId, {
        limit: REPORT_HISTORY_PAGE_SIZE,
        offset,
      });
      total = page.total;
    }
    return { entries, total };
  }

  private webhookTargetsFor(punishment: PersistedPunishment): { kind: WebhookKind; url: string }[] {
    const targets: { kind: WebhookKind; url: string }[] = [];
    const reportUrl = this.webhooks.reportUrl?.trim();
    if (reportUrl) targets.push({ kind: 'report', url: reportUrl });
    const permanentUrl = this.webhooks.permanentBanUrl?.trim();
    if (permanentUrl && isPermanentBan(punishment)) {
      targets.push({ kind: 'permanentBan', url: permanentUrl });
    }
    return targets;
  }

  private async sendWebhook(
    kind: WebhookKind,
    url: string,
    payload: DiscordReportPayload,
  ): Promise<void> {
    const controller = new AbortController();
    let rejectTimeout!: (reason?: unknown) => void;
    const timeoutPromise = new Promise<never>((_, reject) => {
      rejectTimeout = reject;
    });
    const timer = setTimeout(() => {
      controller.abort();
      rejectTimeout(new Error('Webhook delivery timed out'));
    }, this.webhookTimeoutMs);
    try {
      await Promise.race([
        Promise.resolve().then(() =>
          this.webhookSender.send({ kind, url, payload, signal: controller.signal }),
        ),
        timeoutPromise,
      ]);
    } catch (error) {
      // Never log the webhook URL or raw error message: either may contain a secret.
      this.logger.warn(
        { event: 'webhook_delivery_failed', kind, errorName: errorName(error) },
        'Punishment webhook delivery failed; punishment was still recorded',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private pruneExpiredEchoes(now: number): void {
    for (let index = this.expectedEchoes.length - 1; index >= 0; index -= 1) {
      const entry = this.expectedEchoes[index];
      if (entry && entry.expiresAt <= now) {
        this.expectedEchoes.splice(index, 1);
      }
    }
  }

  private async consumeExpectedEcho(
    serverId: string,
    action: PunishmentAction,
    targetId: string,
    broadcastAdminIdKeys: Set<string>,
    broadcastAdminNameKeys: Set<string>,
  ): Promise<boolean> {
    const now = this.clock.now();
    this.pruneExpiredEchoes(now);
    const snapshot = [...this.expectedEchoes];
    for (const entry of snapshot) {
      if (entry.expiresAt <= now) continue;
      if (entry.serverId !== serverId) continue;
      if (entry.action !== action) continue;
      if (entry.targetId !== targetId) continue;
      // Only broadcasts targeting the same echo wait on its in-flight link lookup.
      while (entry.pendingLookup) {
        await entry.pendingLookup;
      }
      if (!this.expectedEchoes.includes(entry)) continue;
      if (this.clock.now() >= entry.expiresAt) continue;

      let directMatched = false;
      for (const key of entry.adminIdKeys) {
        if (broadcastAdminIdKeys.has(key)) {
          directMatched = true;
          break;
        }
      }
      if (directMatched) {
        if (this.confirmExpectedEcho(entry)) return true;
        continue;
      }

      if (entry.adminIdKeys.size > 0 && broadcastAdminIdKeys.size > 0) {
        if (!this.identityResolver) continue;
        const pending = this.adminLinkMatches(entry.adminQuery, broadcastAdminIdKeys);
        entry.pendingLookup = pending;
        const matched = await pending.finally(() => {
          if (entry.pendingLookup === pending) entry.pendingLookup = undefined;
        });
        if (matched && this.confirmExpectedEcho(entry)) return true;
        continue;
      }

      let nameMatched = false;
      for (const key of entry.adminNameKeys) {
        if (broadcastAdminNameKeys.has(key)) {
          nameMatched = true;
          break;
        }
      }
      if (nameMatched && this.confirmExpectedEcho(entry)) return true;
    }
    return false;
  }

  private confirmExpectedEcho(entry: ExpectedEcho): boolean {
    if (!this.removeExpectedEcho(entry)) return false;
    try {
      entry.onConfirmed?.();
    } catch (error) {
      this.logger.error({ error }, 'Expected echo confirmation callback failed');
    }
    return true;
  }

  private removeExpectedEcho(entry: ExpectedEcho): boolean {
    const index = this.expectedEchoes.indexOf(entry);
    if (index === -1) return false;
    this.expectedEchoes.splice(index, 1);
    return true;
  }

  private async adminLinkMatches(
    query: AdminResolutionQuery,
    broadcastAdminIdKeys: Set<string>,
  ): Promise<boolean> {
    if (!this.identityResolver) return false;
    let rejectTimeout!: (reason?: unknown) => void;
    const timeoutPromise = new Promise<never>((_, reject) => {
      rejectTimeout = reject;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      rejectTimeout(new Error('Echo admin resolution timed out'));
    }, this.echoResolutionTimeoutMs);
    try {
      const resolved = await Promise.race([
        Promise.resolve().then(() => this.identityResolver?.resolveAdmin(query)),
        timeoutPromise,
      ]);
      if (!resolved) return false;
      if (
        resolved.playFabId &&
        isValidPlayFabId(resolved.playFabId) &&
        broadcastAdminIdKeys.has(`playfab:${resolved.playFabId.trim().toUpperCase()}`)
      ) {
        return true;
      }
      if (
        resolved.discordId &&
        isValidDiscordId(resolved.discordId) &&
        broadcastAdminIdKeys.has(`discord:${resolved.discordId.trim()}`)
      ) {
        return true;
      }
    } catch (error) {
      this.logger.warn(
        {
          event: timedOut ? 'echo_admin_resolve_timeout' : 'echo_admin_resolve_failed',
          errorName: errorName(error),
        },
        'Admin identity resolution failed while checking expected echo',
      );
    } finally {
      clearTimeout(timer);
    }
    return false;
  }

  private broadcastAdminCorrelation(event: PunishmentBroadcastEvent): {
    adminIdKeys: Set<string>;
    adminNameKeys: Set<string>;
  } {
    const adminIdKeys = new Set<string>();
    const adminNameKeys = new Set<string>();
    const rawId = event.adminId.trim();
    const rawName = event.adminName.trim();
    if (isValidPlayFabId(rawId)) {
      adminIdKeys.add(`playfab:${rawId.toUpperCase()}`);
    }
    if (isValidDiscordId(rawId)) {
      adminIdKeys.add(`discord:${rawId}`);
    }
    if (rawId && adminIdKeys.size === 0) {
      adminNameKeys.add(`name:${rawId.toUpperCase()}`);
    }
    if (rawName) {
      adminNameKeys.add(`name:${rawName.toUpperCase()}`);
    }
    return { adminIdKeys, adminNameKeys };
  }

  private inferBroadcastSource(event: PunishmentBroadcastEvent): AdminSource {
    const adminId = event.adminId.trim();
    const adminName = event.adminName.trim();
    if (isValidPlayFabId(adminId)) return 'ingame';
    if (isValidDiscordId(adminId)) return 'discord';
    if (/^automod/i.test(adminName) || /^automod/i.test(adminId)) return 'automod';
    return 'system';
  }
}
