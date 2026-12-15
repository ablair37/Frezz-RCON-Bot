import type { PunishmentType } from '../../db/models/index.js';
import { PunishmentModel } from '../../db/models/index.js';
import { RconTimeoutError, type SendOptions } from '../../rcon/index.js';
import type {
  AdminInput,
  ExpectedEchoInput,
  ModerationLogger,
  RecordPunishmentInput,
  RecordPunishmentResult,
} from './types.js';
import { isPunishmentFailureResponse } from './rcon-response.js';
import { escapeDiscordText } from './report.js';
import {
  PunishmentValidationError,
  normalizePlayFabId,
  parseAdminIdentifiers,
} from './validation.js';

export { isPunishmentFailureResponse, isPunishmentSuccessResponse } from './rcon-response.js';

/** Server id used for punishment rows that apply to every server. */
export const GLOBAL_SERVER_ID = 'GLOBAL';

export type GlobalPunishmentType = 'globalban' | 'globalmute' | 'globalunban' | 'globalunmute';
export type ServerAction = 'ban' | 'mute' | 'unban' | 'unmute';

const SERVER_ACTION: Record<GlobalPunishmentType, ServerAction> = {
  globalban: 'ban',
  globalmute: 'mute',
  globalunban: 'unban',
  globalunmute: 'unmute',
};

const GLOBAL_TYPE: Record<ServerAction, GlobalPunishmentType> = {
  ban: 'globalban',
  mute: 'globalmute',
  unban: 'globalunban',
  unmute: 'globalunmute',
};

/** The per-server config this feature reads (a `ServerConfig` satisfies it). */
export interface GlobalServerConfig {
  id: string;
  name: string;
  ignoreGlobalPunishments?: boolean;
}

export interface GlobalPunishmentConfig {
  servers: readonly GlobalServerConfig[];
  syncServerPunishments?: boolean;
  globalPunishments?: { perServerTimeoutMs?: number; maxConcurrency?: number };
}

/** The `ServerManager` surface used here; `ServerManager` satisfies it. */
export interface GlobalServerManagerLike {
  send(serverId: string, command: string, options?: SendOptions): Promise<string>;
  getServerState?(serverId: string): { connected: boolean } | undefined;
}

/** The `PunishmentService` surface used here; `PunishmentService` satisfies it. */
export interface GlobalPunishmentRecorder {
  recordPunishment(input: RecordPunishmentInput): Promise<RecordPunishmentResult>;
  /** Returns an idempotent cancel function (as `PunishmentService` does). */
  registerExpectedEcho(input: ExpectedEchoInput): (() => void) | void;
}

/**
 * When the player's current ban/mute on a server ends: a date, `'permanent'` (an explicit 0
 * duration), `'unknown'` (active row with no recorded duration; never treated as permanent,
 * see #78), or null (none).
 */
export type ActiveUntil = Date | 'permanent' | 'unknown' | null;

/** Finds the player's current ban or mute on a server (counting GLOBAL rows). */
export interface ActivePunishmentLookup {
  activeUntil(playFabId: string, serverId: string, kind: 'ban' | 'mute'): Promise<ActiveUntil>;
}

export type ServerOutcome = 'ok' | 'failed' | 'timeout' | 'skipped';
export type SkipReason =
  'ignores_global' | 'disconnected' | 'longer_existing' | 'unknown_existing' | 'source_server';

export interface ServerResult {
  serverId: string;
  serverName: string;
  outcome: ServerOutcome;
  skipReason?: SkipReason;
  /** Server reply or error text (trimmed, at most 300 characters). */
  detail?: string;
  /**
   * Set on a `timeout` when the command was already sent but no reply arrived in time: the
   * punishment may have applied. Absent when the deadline passed before anything was sent.
   */
  uncertain?: true;
}

export interface GlobalResult {
  /** `global` from `apply` (writes the GLOBAL row); `sync` from `syncFromServer` (records nothing). */
  kind: 'global' | 'sync';
  type: GlobalPunishmentType;
  playFabId: string;
  results: ServerResult[];
  succeeded: number;
  /** Failures and timeouts (including uncertain ones). */
  failed: number;
  /** Timeouts after the command was sent (may have applied); a subset of `failed`. */
  uncertain: number;
  skipped: number;
  /**
   * Whether the single GLOBAL punishment row was written. It is written when at least one
   * server confirmed, or when a command was sent with an uncertain outcome (its echo was
   * already registered, so the server broadcast would otherwise go unlogged).
   */
  recorded: boolean;
}

export interface GlobalPunishmentInput {
  type: GlobalPunishmentType;
  playFabId: string;
  playerName?: string | null;
  /** Minutes; 0 = permanent. Required for bans and mutes (a missing value is rejected). */
  durationMinutes?: number;
  reason?: string | null;
  admin: AdminInput;
  /**
   * Stable key for this one logical global operation; it becomes the GLOBAL row's
   * `idempotencyKey`, so a retry never writes a second row. For globalban/globalmute pass the
   * `admission.id` from the single `ModerationPolicy.execute` that wraps this call (POLICY.md);
   * for globalunban/globalunmute pass a command-generated UUID. Never take it from user text.
   */
  idempotencyKey: string;
}

export interface SyncInput {
  /** The server where the punishment already happened (and was already recorded). */
  sourceServerId: string;
  action: ServerAction;
  playFabId: string;
  durationMinutes?: number;
  reason?: string | null;
  admin: AdminInput;
  /**
   * The key of the one policy admission (or command-generated UUID for unban/unmute) covering
   * the whole replication. Nothing new is recorded by a sync; the key ties the fan-out to its
   * admission in logs and is required so no caller can skip the policy boundary by accident.
   */
  idempotencyKey: string;
}

export interface GlobalPunishmentServiceOptions {
  config: GlobalPunishmentConfig;
  manager: GlobalServerManagerLike;
  recorder: GlobalPunishmentRecorder;
  /**
   * Bans and mutes never replace a longer one already active on a server. Defaults to
   * MongoActivePunishmentLookup; there is no way to turn the safeguard off. A lookup that
   * throws fails closed for that server (nothing is sent there).
   */
  activeLookup?: ActivePunishmentLookup;
  logger?: ModerationLogger;
  now?: () => number;
}

export const DEFAULT_PER_SERVER_TIMEOUT_MS = 5000;
export const DEFAULT_MAX_CONCURRENCY = 5;
const MAX_REASON_LENGTH = 200;
const MAX_DETAIL_LENGTH = 300;

/** One-line RCON-safe text. */
export function sanitizeRconText(value: string | null | undefined, maxLength: number): string {
  let cleaned = '';
  for (const char of value ?? '') {
    const code = char.codePointAt(0) ?? 0;
    cleaned += code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f) ? ' ' : char;
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, maxLength).trim();
}

/** Builds the per-server RCON command. Duration must already be validated. */
export function buildServerCommand(
  action: ServerAction,
  playFabId: string,
  durationMinutes: number | undefined,
  reason: string,
): string {
  switch (action) {
    case 'ban': {
      const base = `ban ${playFabId} ${durationMinutes ?? 0}`;
      return reason ? `${base} ${reason}` : base;
    }
    case 'mute':
      return `mute ${playFabId} ${durationMinutes ?? 0}`;
    case 'unban':
      return `unban ${playFabId}`;
    case 'unmute':
      return `unmute ${playFabId}`;
  }
}

/**
 * True when `existing` lasts (or may last) longer than a new punishment ending at `newEnd`. An
 * active punishment of unknown length is kept unless the new one is permanent.
 */
export function outlasts(existing: ActiveUntil, newEnd: ActiveUntil): boolean {
  if (existing === null) return false;
  if (existing === 'permanent' || existing === 'unknown') return newEnd !== 'permanent';
  if (newEnd === 'permanent' || newEnd === 'unknown' || newEnd === null) return false;
  return existing.getTime() > newEnd.getTime();
}

class TimeoutError extends Error {
  constructor(
    ms: number,
    readonly dispatched: boolean,
  ) {
    super(
      dispatched
        ? `no reply within ${ms}ms (sent; it may have applied)`
        : `timed out after ${ms}ms before sending`,
    );
    this.name = 'TimeoutError';
  }
}

/**
 * Per-server attempt state shared between the outer deadline and the work. Once `expired` is
 * set the work must not dispatch; `dispatched` tells a timeout whether the command already left.
 */
interface Attempt {
  expired: boolean;
  dispatched: boolean;
}

/**
 * Stops waiting after `ms` and marks the attempt expired. It never cancels an RCON command that
 * is already in flight (that is the RCON client's own `commandTimeoutMs`, and an in-flight
 * timeout there drops the connection), it only stops waiting for it.
 */
function withDeadline<T>(work: (attempt: Attempt) => Promise<T>, ms: number): Promise<T> {
  const attempt: Attempt = { expired: false, dispatched: false };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      attempt.expired = true;
      reject(new TimeoutError(ms, attempt.dispatched));
    }, ms);
  });
  return Promise.race([work(attempt), timeout]).finally(() => clearTimeout(timer));
}

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function detailOf(text: string): string {
  return text.replace(/\0+$/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_DETAIL_LENGTH);
}

/** How the game server attributes a punishment issued over RCON in its `Punishment:` broadcast. */
const RCON_ECHO_ADMIN: AdminInput = { source: 'system', name: 'RCON' };

const noopLogger: ModerationLogger = { warn: () => undefined, error: () => undefined };

/**
 * Global bans/mutes/unbans/unmutes and `syncServerPunishments` propagation.
 *
 * - Fans out to every server in parallel (at most `maxConcurrency` at once), each bounded by
 *   `perServerTimeoutMs`, so one hung server never stalls the rest.
 * - Skips servers with `ignoreGlobalPunishments` and servers that are not connected (reported as
 *   skipped, so a retry queue can pick them up later).
 * - Never lifts an existing punishment first, so a failed apply can't lose a temporary ban; with
 *   the active-punishment lookup, a ban or mute is not sent where a longer one is already active.
 * - Checks every RCON reply (explicit success only) and reports a result per server. One GLOBAL
 *   row is recorded when at least one server confirmed it or a sent command timed out.
 * - The per-server deadline stops waiting but never shortens the RCON client's own command
 *   timeout; work that misses the deadline before sending never sends afterwards.
 */
export class GlobalPunishmentService {
  private readonly config: GlobalPunishmentConfig;
  private readonly manager: GlobalServerManagerLike;
  private readonly recorder: GlobalPunishmentRecorder;
  private readonly activeLookup: ActivePunishmentLookup;
  private readonly logger: ModerationLogger;
  private readonly now: () => number;
  private readonly perServerTimeoutMs: number;
  private readonly maxConcurrency: number;

  constructor(options: GlobalPunishmentServiceOptions) {
    this.config = options.config;
    this.manager = options.manager;
    this.recorder = options.recorder;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? (() => Date.now());
    this.activeLookup = options.activeLookup ?? new MongoActivePunishmentLookup(this.now);
    this.perServerTimeoutMs =
      options.config.globalPunishments?.perServerTimeoutMs ?? DEFAULT_PER_SERVER_TIMEOUT_MS;
    this.maxConcurrency =
      options.config.globalPunishments?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  }

  /**
   * Every destination of a global (or, with `sourceServerId`, synchronized) operation, for the
   * single `ModerationPolicy` admission that must wrap the whole fan-out (`serverIds`). Includes
   * the source server for a sync, as POLICY.md requires; excludes servers that ignore global
   * punishments. Connection state is not considered: a disconnected server is still a target.
   */
  policyServerIds(sourceServerId?: string): string[] {
    const ids = this.config.servers
      .filter((server) => !server.ignoreGlobalPunishments || server.id === sourceServerId)
      .map((server) => server.id);
    if (sourceServerId && !ids.includes(sourceServerId)) ids.unshift(sourceServerId);
    return ids;
  }

  /**
   * Applies a global punishment on every eligible server and records it once as GLOBAL.
   *
   * Policy boundary: for globalban/globalmute, call this inside ONE
   * `policy.execute({ serverIds: service.policyServerIds(), type, ... }, (admission) =>
   * service.apply({ ..., idempotencyKey: admission.id }))`. One admission covers the whole
   * logical operation; never admit each destination separately.
   */
  async apply(input: GlobalPunishmentInput): Promise<GlobalResult> {
    const action = SERVER_ACTION[input.type];
    const playFabId = normalizePlayFabId(input.playFabId, 'playFabId');
    const duration = this.validateDuration(action, input.durationMinutes);
    validateAdmin(input.admin);
    const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
    const reason = sanitizeRconText(input.reason, MAX_REASON_LENGTH);

    const results = await this.fanOut({
      action,
      echoType: input.type,
      playFabId,
      durationMinutes: duration,
      reason,
      exclude: null,
    });
    const summary = summarize('global', input.type, playFabId, results);

    // An uncertain send counts: its echo is registered, so its broadcast would not be logged.
    if (summary.succeeded > 0 || summary.uncertain > 0) {
      try {
        await this.recorder.recordPunishment({
          playerId: playFabId,
          playerName: input.playerName ?? null,
          serverId: GLOBAL_SERVER_ID,
          serverName: 'All servers',
          type: input.type,
          ...(duration !== undefined ? { durationMinutes: duration } : {}),
          ...(reason ? { reason } : {}),
          admin: input.admin,
          date: new Date(this.now()),
          idempotencyKey,
          // Only confirmed servers: the lookup must not treat this row as active elsewhere.
          appliedServerIds: results.filter((r) => r.outcome === 'ok').map((r) => r.serverId),
        });
        summary.recorded = true;
      } catch (error) {
        this.logger.error(
          { event: 'global_punishment_record_failed', type: input.type, errorName: nameOf(error) },
          'Global punishment applied but could not be recorded',
        );
      }
    }
    return summary;
  }

  /**
   * `syncServerPunishments`: copies a punishment made on one server to the others. The source
   * punishment is already recorded, so nothing new is recorded here. Does nothing (returns null)
   * when sync is off.
   *
   * Policy boundary: one admission for the whole replication, using the originating human
   * identity and `serverIds: service.policyServerIds(sourceServerId)`; pass its id as
   * `idempotencyKey`. Do not re-admit each destination.
   */
  async syncFromServer(input: SyncInput): Promise<GlobalResult | null> {
    if (!this.config.syncServerPunishments) return null;
    const playFabId = normalizePlayFabId(input.playFabId, 'playFabId');
    const duration = this.validateDuration(input.action, input.durationMinutes);
    validateAdmin(input.admin);
    requireIdempotencyKey(input.idempotencyKey);
    const results = await this.fanOut({
      action: input.action,
      echoType: GLOBAL_TYPE[input.action],
      playFabId,
      durationMinutes: duration,
      reason: sanitizeRconText(input.reason, MAX_REASON_LENGTH),
      exclude: input.sourceServerId,
    });
    return summarize('sync', GLOBAL_TYPE[input.action], playFabId, results);
  }

  private validateDuration(action: ServerAction, value: number | undefined): number | undefined {
    if (action === 'unban' || action === 'unmute') return undefined;
    // A missing duration must never silently become a permanent global punishment.
    if (value === undefined || !Number.isInteger(value) || value < 0) {
      throw new RangeError(
        'durationMinutes is required: a whole number of minutes, 0 (permanent) or more',
      );
    }
    return value;
  }

  private async fanOut(job: {
    action: ServerAction;
    echoType: GlobalPunishmentType;
    playFabId: string;
    durationMinutes: number | undefined;
    reason: string;
    exclude: string | null;
  }): Promise<ServerResult[]> {
    const command = buildServerCommand(job.action, job.playFabId, job.durationMinutes, job.reason);
    const newEnd: ActiveUntil =
      job.durationMinutes === undefined
        ? null
        : job.durationMinutes === 0
          ? 'permanent'
          : new Date(this.now() + job.durationMinutes * 60_000);

    return mapLimited(this.config.servers, this.maxConcurrency, async (server) => {
      const base = { serverId: server.id, serverName: server.name };
      if (server.id === job.exclude) {
        return { ...base, outcome: 'skipped', skipReason: 'source_server' } as const;
      }
      if (server.ignoreGlobalPunishments) {
        return { ...base, outcome: 'skipped', skipReason: 'ignores_global' } as const;
      }
      if (this.manager.getServerState?.(server.id)?.connected === false) {
        return { ...base, outcome: 'skipped', skipReason: 'disconnected' } as const;
      }
      try {
        return await withDeadline(
          (attempt) => this.applyOnServer(server, job, command, newEnd, attempt),
          this.perServerTimeoutMs,
        );
      } catch (error) {
        if (error instanceof TimeoutError) {
          return {
            ...base,
            outcome: 'timeout',
            detail: error.message,
            ...(error.dispatched ? { uncertain: true } : {}),
          } as const;
        }
        if (error instanceof RconTimeoutError) {
          // The RCON client's own command timeout: the command was sent, the reply never came.
          return {
            ...base,
            outcome: 'timeout',
            detail: detailOf(messageOf(error)),
            uncertain: true,
          } as const;
        }
        return { ...base, outcome: 'failed', detail: detailOf(messageOf(error)) } as const;
      }
    });
  }

  private async applyOnServer(
    server: GlobalServerConfig,
    job: {
      action: ServerAction;
      echoType: GlobalPunishmentType;
      playFabId: string;
    },
    command: string,
    newEnd: ActiveUntil,
    attempt: Attempt,
  ): Promise<ServerResult> {
    const base = { serverId: server.id, serverName: server.name };
    if (job.action === 'ban' || job.action === 'mute') {
      const existing = await this.activeLookup.activeUntil(job.playFabId, server.id, job.action);
      if (outlasts(existing, newEnd)) {
        const skipReason = existing === 'unknown' ? 'unknown_existing' : 'longer_existing';
        return { ...base, outcome: 'skipped', skipReason };
      }
    }
    // The caller already reported a timeout for this server: never send a late, unaudited command.
    if (attempt.expired) throw new TimeoutError(this.perServerTimeoutMs, false);
    let cancelEcho: (() => void) | undefined;
    try {
      const cancel = this.recorder.registerExpectedEcho({
        serverId: server.id,
        type: job.echoType,
        targetId: job.playFabId,
        // RCON commands carry no admin identity: Mordhau broadcasts them as `Admin RCON (RCON)`
        // (src/rcon/fixtures/mordhau-lines.ts), so the echo must match that, not the issuer.
        admin: RCON_ECHO_ADMIN,
      });
      if (typeof cancel === 'function') cancelEcho = cancel;
    } catch (error) {
      this.logger.warn(
        { event: 'global_echo_register_failed', serverId: server.id, errorName: nameOf(error) },
        'Could not register expected echo; the server broadcast may be logged separately',
      );
    }
    attempt.dispatched = true;
    // No `timeoutMs` override: the per-server deadline only stops waiting (see `withDeadline`).
    let reply: string;
    try {
      reply = await this.manager.send(server.id, command);
    } catch (error) {
      // A command timeout is uncertain (it may still apply), so its echo stays registered;
      // any other send error means nothing was applied, so a later real broadcast is logged.
      if (!(error instanceof RconTimeoutError)) cancelEcho?.();
      throw error;
    }
    const text = typeof reply === 'string' ? reply : '';
    if (isPunishmentFailureResponse(text)) {
      cancelEcho?.();
      return {
        ...base,
        outcome: 'failed',
        detail: detailOf(text) || 'empty reply (not confirmed)',
      };
    }
    const detail = detailOf(text);
    return { ...base, outcome: 'ok', ...(detail ? { detail } : {}) };
  }
}

/**
 * Rejects an admin identity that `recordPunishment` would refuse, before anything is sent, so a
 * punishment is never applied and then left unlogged.
 */
function validateAdmin(admin: AdminInput): void {
  const parsed = parseAdminIdentifiers(admin);
  const source =
    parsed.source ??
    (parsed.discordId !== undefined
      ? 'discord'
      : parsed.playFabId !== undefined
        ? 'ingame'
        : undefined);
  if (!source) {
    throw new PunishmentValidationError('Admin source or a PlayFab/Discord ID is required');
  }
  if (source === 'discord' && !parsed.discordId) {
    throw new PunishmentValidationError('Discord-sourced admin identity requires discordId');
  }
  if ((source === 'ingame' || source === 'console') && !parsed.playFabId) {
    throw new PunishmentValidationError(`${source}-sourced admin identity requires playFabId`);
  }
}

function requireIdempotencyKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key) {
    throw new PunishmentValidationError(
      'idempotencyKey is required (the policy admission id for this global operation)',
    );
  }
  return key;
}

function summarize(
  kind: GlobalResult['kind'],
  type: GlobalPunishmentType,
  playFabId: string,
  results: ServerResult[],
): GlobalResult {
  return {
    kind,
    type,
    playFabId,
    results,
    succeeded: results.filter((r) => r.outcome === 'ok').length,
    failed: results.filter((r) => r.outcome === 'failed' || r.outcome === 'timeout').length,
    uncertain: results.filter((r) => r.uncertain === true).length,
    skipped: results.filter((r) => r.outcome === 'skipped').length,
    recorded: false,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Discord's message content limit. */
const DISCORD_MESSAGE_LIMIT = 2000;
const MAX_REPORT_DETAIL_LENGTH = 150;

function truncateText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * Per-server report for a Discord reply. Server names and RCON/error details are untrusted
 * (a detail can echo the command, including the user-supplied reason), so they are escaped with
 * `escapeDiscordText` (no markdown, masked links or mentions) and the whole text is bounded to
 * `maxLength` (default: Discord's 2000-character limit), summarizing any servers that don't fit.
 */
export function formatGlobalResult(
  result: GlobalResult,
  maxLength: number = DISCORD_MESSAGE_LIMIT,
): string {
  const verb: Record<GlobalPunishmentType, string> = {
    globalban: 'Global ban',
    globalmute: 'Global mute',
    globalunban: 'Global unban',
    globalunmute: 'Global unmute',
  };
  const skip: Record<SkipReason, string> = {
    ignores_global: 'skipped (ignores global punishments)',
    disconnected: 'skipped (not connected)',
    longer_existing: 'skipped (a longer one is already active)',
    unknown_existing: 'skipped (one of unknown length is already active)',
    source_server: 'skipped (source server)',
  };
  const title =
    result.kind === 'sync' ? `Sync of ${SERVER_ACTION[result.type]}` : verb[result.type];
  const header = `${title} of ${escapeDiscordText(result.playFabId)}: ${result.succeeded} applied, ${result.failed} failed, ${result.skipped} skipped.`;
  const footer: string[] = [];
  if (result.uncertain > 0) {
    footer.push(
      `Note: ${result.uncertain} server(s) got the command but did not answer in time; it may have applied there.`,
    );
  }
  // A sync records nothing itself: the source punishment was already logged.
  if (
    result.kind === 'global' &&
    (result.succeeded > 0 || result.uncertain > 0) &&
    !result.recorded
  ) {
    footer.push('Warning: applied, but the punishment log could not be written.');
  }

  const lines = result.results.map((r) => {
    const status =
      r.outcome === 'ok'
        ? 'applied'
        : r.outcome === 'skipped'
          ? skip[r.skipReason ?? 'disconnected']
          : r.outcome === 'timeout'
            ? r.uncertain
              ? 'timed out after sending (may have applied)'
              : 'timed out'
            : `failed${r.detail ? `: ${escapeDiscordText(truncateText(r.detail, MAX_REPORT_DETAIL_LENGTH))}` : ''}`;
    return `- ${escapeDiscordText(truncateText(r.serverName, 100))}: ${status}`;
  });

  const fixed = [header, ...footer].join('\n').length;
  const kept: string[] = [];
  let used = fixed;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const remaining = lines.length - i - 1;
    // Reserve room for the "...and N more" line whenever servers would be left out.
    const reserve = remaining > 0 ? `\n…and ${lines.length} more servers`.length : 0;
    if (used + 1 + line.length + reserve > maxLength) {
      kept.push(`…and ${lines.length - i} more server${lines.length - i === 1 ? '' : 's'}`);
      break;
    }
    kept.push(line);
    used += 1 + line.length;
  }
  const text = [header, ...kept, ...footer].join('\n');
  return truncateText(text, maxLength);
}
type ActiveRow = { type: PunishmentType; date: Date; durationMinutes?: number | null };

/**
 * `ActivePunishmentLookup` backed by the `punishments` collection: the newest ban/unban (or
 * mute/unmute) row for the player that applies to that server decides what is active. A GLOBAL
 * row applies only to the servers in its `appliedServerIds`; legacy GLOBAL rows without that
 * field applied everywhere. So a partial global punishment, or a global unban that failed on a
 * server, never hides what is really active there.
 */
export class MongoActivePunishmentLookup implements ActivePunishmentLookup {
  constructor(private readonly now: () => number = () => Date.now()) {}

  async activeUntil(
    playFabId: string,
    serverId: string,
    kind: 'ban' | 'mute',
  ): Promise<ActiveUntil> {
    const types: PunishmentType[] =
      kind === 'ban'
        ? ['ban', 'globalban', 'unban', 'globalunban']
        : ['mute', 'globalmute', 'unmute', 'globalunmute'];
    const row = (await PunishmentModel.findOne({
      playFabId: playFabId.trim().toUpperCase(),
      type: { $in: types },
      $or: [
        { serverId },
        { serverId: GLOBAL_SERVER_ID, appliedServerIds: { $exists: false } },
        { serverId: GLOBAL_SERVER_ID, appliedServerIds: serverId },
      ],
    })
      .sort({ date: -1 })
      .lean()
      .exec()) as ActiveRow | null;
    return activeUntilFromRow(row, this.now());
  }
}

/** What a newest ban/unban (or mute/unmute) row means at time `now`. */
export function activeUntilFromRow(row: ActiveRow | null, now: number): ActiveUntil {
  if (!row) return null;
  if (row.type.startsWith('un') || row.type.startsWith('globalun')) return null;
  const duration = row.durationMinutes;
  // Only an explicit 0 is permanent (#78); a missing duration is unknown.
  if (duration === 0) return 'permanent';
  if (duration === undefined || duration === null) return 'unknown';
  const end = new Date(new Date(row.date).getTime() + duration * 60_000);
  return end.getTime() > now ? end : null;
}
