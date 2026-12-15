import type { AdminSource, PlatformId, Punishment, PunishmentType } from '../../db/models/index.js';
import type { PunishmentAction } from '../../rcon/index.js';

/** Injectable time source for deterministic timestamps and echo-window expiry. */
export interface ModerationClock {
  /** Unix epoch milliseconds. */
  now(): number;
}

/** Minimal logger surface used by the moderation service; pino's Logger satisfies it. */
export interface ModerationLogger {
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

/** Minimal player profile returned by the injectable PlayFab/Steam lookup. */
export interface PlayerProfile {
  playFabId?: string;
  name?: string;
  platformIds?: readonly PlatformId[];
  steamId?: string;
}

/**
 * Injectable player lookup. Wired to the PlayFab service (#52) in a follow-up PR.
 * It resolves a player's display name/profile from a canonical PlayFab ID.
 */
export interface PlayerLookup {
  lookupPlayer(playFabId: string): Promise<PlayerProfile | null> | PlayerProfile | null;
}

/** Query passed to the injectable unified admin identity resolver (#54/#58 follow-up). */
export interface AdminResolutionQuery {
  source?: AdminSource;
  name?: string;
  discordId?: string;
  playFabId?: string;
}

/** Enrichment returned by the admin identity resolver. Missing fields are left untouched. */
export interface AdminResolution {
  name?: string;
  discordId?: string;
  playFabId?: string;
}

/**
 * Injectable admin identity resolver. Wired to the unified identity service (#54/#58) later.
 * Given any known Discord/PlayFab identifier it may return the linked counterpart(s) and name.
 */
export interface AdminIdentityResolver {
  resolveAdmin(
    input: AdminResolutionQuery,
  ): Promise<AdminResolution | null> | AdminResolution | null;
}

/** Structured admin attribution accepted at the service boundary. */
export interface AdminAttributionInput {
  source?: AdminSource;
  name?: string;
  discordId?: string;
  playFabId?: string;
}

/** Either a structured admin attribution or a legacy `"Name (ID)"` / bare identifier string. */
export type AdminInput = string | AdminAttributionInput;

export interface RecordPunishmentInput {
  /** Target player's canonical PlayFab ID (14–16 hex characters; normalized uppercase). */
  playerId: string;
  playerName?: string | null;
  platformIds?: readonly PlatformId[];
  serverId: string;
  serverName?: string | null;
  type: string;
  /**
   * Minutes; 0 = permanent; omitted/null for untimed or unknown. Negative/fractional rejected
   * (RCON broadcasts are normalized leniently first, see `normalizeBroadcastDuration`).
   */
  durationMinutes?: number | null;
  reason?: string | null;
  admin: AdminInput;
  date?: Date;
  /**
   * Optional explicit idempotency key. When omitted, a fresh unique occurrence key is generated
   * so distinct identical punishments are recorded separately; pass the same explicit key to
   * deduplicate retries of one event.
   */
  idempotencyKey?: string;
}

export interface PersistPunishmentInput extends Punishment {
  idempotencyKey: string;
}

export interface PersistedPunishment extends Punishment {
  id?: string;
  idempotencyKey?: string;
}

export interface PersistPunishmentResult {
  /** False when an existing row with the same idempotencyKey was found. */
  inserted: boolean;
  punishment: PersistedPunishment;
}

export interface AdminActionIncrement {
  serverId: string;
  adminKey: string;
  adminName: string;
  playFabId?: string;
  discordId?: string;
  command: string;
  /** UTC day bucket YYYY-MM-DD. */
  date: string;
  count: number;
}

export interface HistoryStoreQuery {
  playerId?: string;
  admin?: {
    playFabId?: string;
    discordId?: string;
  };
  serverId?: string;
  type?: PunishmentType;
  from?: Date;
  to?: Date;
  limit: number;
  offset: number;
}

export interface HistoryStoreResult {
  items: PersistedPunishment[];
  total: number;
}

/**
 * Injectable persistence boundary. `persistPunishment` must be idempotent per `idempotencyKey`;
 * `queryPunishments` must return newest-first deterministic rows before applying limit/offset.
 */
export interface ModerationStore {
  /** Inserts with `adminActionPending: true`; never returns that internal flag. */
  persistPunishment(input: PersistPunishmentInput): Promise<PersistPunishmentResult>;
  /**
   * Atomically records the count and changes `adminActionPending` from true to false.
   * Repeated calls for the same key must not increment again, including after an ambiguous
   * commit failure. False retains eligibility for a report; absent means already handled.
   */
  recordAdminAction(idempotencyKey: string, input: AdminActionIncrement): Promise<void>;
  /** Atomically consumes report eligibility after the count commits. Webhooks are best effort. */
  claimReport(idempotencyKey: string): Promise<boolean>;
  queryPunishments(query: HistoryStoreQuery): Promise<HistoryStoreResult>;
}

export interface RecordPunishmentResult {
  duplicate: boolean;
  punishment: PersistedPunishment;
  adminActionRecorded: boolean;
}

export interface HistoryQueryOptions {
  limit?: number;
  offset?: number;
  type?: PunishmentType;
  serverId?: string;
  from?: Date;
  to?: Date;
}

export interface HistoryQuery extends HistoryQueryOptions {
  playerId?: string;
  admin?: {
    playFabId?: string;
    discordId?: string;
  };
}

export interface HistoryPage {
  entries: PersistedPunishment[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface AdminHistoryTarget {
  source?: AdminSource;
  name?: string;
  playFabId?: string;
  discordId?: string;
}

export type AdminHistoryQueryTarget = string | AdminHistoryTarget;

export type WebhookKind = 'report' | 'permanentBan';

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields: DiscordEmbedField[];
  footer?: { text: string };
  timestamp?: string;
}

export interface DiscordReportAttachment {
  name: string;
  data: Buffer;
  contentType: string;
}

export interface DiscordReportPayload {
  embeds: DiscordEmbed[];
  allowed_mentions: { parse: [] };
  files?: DiscordReportAttachment[];
}

export interface WebhookSendRequest {
  kind: WebhookKind;
  url: string;
  payload: DiscordReportPayload;
  signal: AbortSignal;
}

/** Injectable webhook transport; failures are isolated by the service. */
export interface WebhookSender {
  send(request: WebhookSendRequest): Promise<void>;
}

export interface WebhookOptions {
  /** Normal punishment report webhook target. */
  reportUrl?: string | null;
  /** Extra webhook target used for permanent bans (0/null duration). */
  permanentBanUrl?: string | null;
  /** Defaults to a fetch-based Discord webhook sender. */
  sender?: WebhookSender;
  /** Per-request timeout in ms. Defaults to 5000. */
  timeoutMs?: number;
}

export interface ExpectedEchoInput {
  serverId: string;
  /** Punishment type issued by the bot; global* variants correlate to their server action. */
  type: PunishmentType | PunishmentAction;
  targetId: string;
  /** Admin attribution used for correlation (explicit identifiers or legacy `Name (ID)`). */
  admin: AdminInput;
  /** Override the service's echo window for this entry. */
  ttlMs?: number;
}

/** Handle for one `registerExpectedEcho` call. */
export interface ExpectedEchoRegistration {
  /**
   * Withdraws this registration only (not another one with the same key). Call it when the
   * command is known not to have run, so a later real broadcast is not suppressed. Returns
   * false when the echo was already consumed or expired.
   */
  cancel(): boolean;
  /**
   * True once a matching broadcast consumed (suppressed) this echo, i.e. the server reported
   * doing the action. Lets a caller whose RCON reply timed out tell that the action happened.
   */
  readonly consumed: boolean;
}

export interface HandleBroadcastOptions {
  serverName?: string | null;
  /** Explicit admin source when the caller knows the origin (e.g. console vs in-game). */
  source?: AdminSource;
  idempotencyKey?: string;
}

export type HandleBroadcastResult =
  { suppressed: true } | { suppressed: false; record: RecordPunishmentResult };

export interface PunishmentServiceOptions {
  store: ModerationStore;
  identityResolver?: AdminIdentityResolver;
  playerLookup?: PlayerLookup;
  webhooks?: WebhookOptions;
  logger?: ModerationLogger;
  clock?: ModerationClock;
  /** Echo correlation window in ms. Defaults to 30000. */
  echoWindowMs?: number;
  /** Bound on an echo admin identity lookup before falling back. Defaults to 2000. */
  echoResolutionTimeoutMs?: number;
  /** Per-webhook timeout in ms. Defaults to 5000. */
  webhookTimeoutMs?: number;
}
