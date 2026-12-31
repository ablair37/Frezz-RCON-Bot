import type { Logger } from 'pino';
import type { PunishmentAction } from '../../rcon/index.js';
import {
  normalizePlayerId,
  type ServerAdminListDiffEvent,
  type ServerAdminListRecoveredEvent,
  type ServerAdminListStaleEvent,
  type ServerLiveState,
  type ServerPunishmentEvent,
  type ServerStateChangeEvent,
} from '../../servers/index.js';
import { buildRoleMentions } from './format.js';
import type {
  AdminGuardAlert,
  AdminGuardConfig,
  AdminGuardManager,
  AdminGuardOptions,
  AdminGuardRollbackReport,
  AdminGuardRollbackSkipReason,
  AdminGuardServerConfig,
  AuthorizedAdminChange,
  BotPunishment,
} from './types.js';

const DEFAULT_PUNISHMENT_DEBOUNCE_MS = 5_000;
const DEFAULT_PUNISHMENT_GRACE_MS = 2_000;
const DEFAULT_ROLLBACK_COOLDOWN_MS = 5_000;
const DEFAULT_PENDING_TTL_MS = 60_000;
const DEFAULT_UNKNOWN_ADMIN_RETRY_MS = 250;
const DEFAULT_UNKNOWN_ADMIN_TIMEOUT_MS = 30_000;
const DEFAULT_IGNORED_PUNISHMENT_ADMINS = ['RCON'];

const PLAYFAB_ID_RE = /^[0-9A-F]{14,16}$/;
const STEAM_ID64_MIN = 76561197960265728n;
const STEAM_ID64_MAX = 76561202255233023n;

/** Detects error replies from RCON commands used for rollback. */
const RCON_FAILURE_RE =
  /\b(unknown\s+command|invalid|failed|failure|error|not\s+connected|not\s+authenticated|permission\s+denied|access\s+denied|denied|not\s+found|no\s+such|no\s+player|not\s+an?\s+admin|not\s+banned|not\s+muted|forbidden|unauthorized)\b/i;

export function isAdminGuardCommandFailureResponse(response: string): boolean {
  const trimmed = response.replace(/\0+$/g, '').trim();
  return trimmed.length === 0 || RCON_FAILURE_RE.test(trimmed);
}

/**
 * Validates a PlayFab/Steam identifier before it is interpolated into an RCON command.
 * Accepts the same ID forms as `parseAdminList` and rejects whitespace/control characters.
 */
export function isValidAdminGuardId(id: string): boolean {
  const normalized = normalizePlayerId(id);
  if (PLAYFAB_ID_RE.test(normalized)) {
    return true;
  }
  if (/^7656\d{13}$/.test(normalized)) {
    const value = BigInt(normalized);
    return value >= STEAM_ID64_MIN && value <= STEAM_ID64_MAX;
  }
  return false;
}

interface ResolvedServer {
  config: AdminGuardServerConfig;
  enabled: boolean;
  rollbackEnabled: boolean;
  pingRoleIds: readonly string[];
  channelId: string | null;
  staleAlertChannelId: string | null;
  debounceMs: number;
  graceMs: number;
  ignoredAdmins: ReadonlySet<string>;
  rollbackCooldownMs: number;
}

interface PendingMutation {
  action: 'add' | 'remove';
  adminId: string;
  expiresAt: number;
  /** Monotonic order so a pending note only suppresses events emitted after it. */
  seq: number;
}

interface PendingPunishment {
  action: PunishmentAction;
  targetId: string;
  expiresAt: number;
  seq: number;
}

interface ServerState {
  resolved: ResolvedServer;
  /** Changes on every disconnect/auth event, even when timestamps and admin IDs are identical. */
  connectionGeneration: number;
  adminDiffSequence: number;
  connectedAtMs: number | null;
  /** Authoritative admin list expected on the server; null until a baseline is known. */
  expected: Set<string> | null;
  pendingMutations: PendingMutation[];
  pendingPunishments: PendingPunishment[];
  lastPunishmentAlerts: Map<string, number>;
  lastRollbackAtMs: number | null;
}

function skippedReport(
  enabled: boolean,
  skippedReason: AdminGuardRollbackSkipReason,
  errors: readonly string[] = [],
): AdminGuardRollbackReport {
  return {
    enabled,
    attempted: false,
    succeeded: false,
    skippedReason,
    commands: [],
    errors,
  };
}

function normalizeIdSet(ids: Iterable<string>): Set<string> {
  const normalized = new Set<string>();
  for (const id of ids) {
    normalized.add(normalizePlayerId(id));
  }
  return normalized;
}

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function derivePingRoleIds(
  serverId: string,
  config: AdminGuardConfig,
  override: Readonly<Record<string, readonly string[]>> | undefined,
): string[] {
  const explicit = override?.[serverId];
  if (explicit !== undefined) {
    return [...explicit];
  }
  const serverSettings = config.servers.find((s) => s.id === serverId)?.adminGuard;
  if (serverSettings?.pingRoles && serverSettings.pingRoles.length > 0) {
    return [...serverSettings.pingRoles];
  }
  const roleIds = new Set<string>();
  for (const role of config.discord?.roles ?? []) {
    if (!role.receiveMentions) continue;
    if (role.servers && !role.servers.includes(serverId)) continue;
    for (const id of role.ids) roleIds.add(id);
  }
  return [...roleIds];
}

/**
 * Watches a `ServerManager` for unauthorized admin-list mutations and punishment broadcasts
 * issued by non-admins. Alerts are delivered through an injected sink; optional rollback
 * re-applies the expected admin list or lifts unauthorized bans/mutes via RCON.
 *
 * Isolation: all state, queues, rate limits, and rollback failures are scoped per server and
 * caught so a failure on one server never affects another or crashes the event loop.
 */
export class AdminGuard {
  private readonly manager: AdminGuardManager;
  private readonly alertSink: AdminGuardOptions['alertSink'];
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => NodeJS.Timeout;
  private readonly clearTimer: (handle: NodeJS.Timeout) => void;
  private readonly pendingTtlMs: number;
  private readonly unknownAdminListRetryMs: number;
  private readonly unknownAdminListTimeoutMs: number;
  private readonly servers = new Map<string, ServerState>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly recheckTimers = new Set<NodeJS.Timeout>();
  private readonly adminRecheckTimers = new Map<string, NodeJS.Timeout>();
  private readonly adminRecheckTargets = new Map<string, Set<string>>();
  private readonly reconnectChecks = new Map<string, NodeJS.Timeout>();
  /** Servers whose reconnect reconcile expired while the admin list was unknown. */
  private readonly reconnectReconcilePending = new Set<string>();

  private running = false;
  private runId = 0;
  private eventSeq = 0;

  private readonly onAdminListDiffBound = (payload: ServerAdminListDiffEvent): void => {
    const state = this.servers.get(payload.serverId);
    if (!state || !state.resolved.enabled) return;
    const seq = ++this.eventSeq;
    const connectionGeneration = state.connectionGeneration;
    state.adminDiffSequence += 1;
    // Capture approvals when the event is observed, before queue latency can expire them.
    // Apply only approved deltas, never the entire possibly-compromised snapshot.
    state.expected ??= normalizeIdSet(payload.previous);
    const observedAt = this.now();
    for (const id of payload.added.map(normalizePlayerId)) {
      if (this.consumePendingMutation(state, 'add', id, observedAt, seq)) state.expected.add(id);
    }
    for (const id of payload.removed.map(normalizePlayerId)) {
      if (this.consumePendingMutation(state, 'remove', id, observedAt, seq))
        state.expected.delete(id);
    }
    this.enqueue(payload.serverId, async () => {
      await this.processAdminListDiff(
        payload,
        seq,
        state.connectionGeneration !== connectionGeneration,
      );
    });
  };

  private readonly onPunishmentBound = (payload: ServerPunishmentEvent): void => {
    const state = this.servers.get(payload.serverId);
    if (!state || !state.resolved.enabled) return;
    const seq = ++this.eventSeq;
    this.enqueue(payload.serverId, async () => {
      await this.processPunishment(payload, seq);
    });
  };

  private readonly onStateChangeBound = (payload: ServerStateChangeEvent): void => {
    const state = this.servers.get(payload.serverId);
    if (!state || !state.resolved.enabled) return;
    this.cancelAdminRecheck(payload.serverId);
    // A new connection schedules its own reconnect reconcile.
    this.reconnectReconcilePending.delete(payload.serverId);
    state.connectionGeneration += 1;
    this.cancelReconnectCheck(payload.serverId);
    if (payload.connected) {
      state.connectedAtMs = this.now();
      // Only trust the snapshot as a baseline once an adminlist refresh has succeeded.
      if (state.expected === null && payload.state.adminsKnown && payload.state.admins.size > 0) {
        state.expected = normalizeIdSet(payload.state.admins);
      }
      this.scheduleReconnectCheck(state);
    } else {
      state.connectedAtMs = null;
    }
  };

  private readonly onAdminListStaleBound = (payload: ServerAdminListStaleEvent): void => {
    const state = this.servers.get(payload.serverId);
    if (!state) return;
    const pingRoleIds =
      state.resolved.pingRoleIds.length > 0 ? state.resolved.pingRoleIds : payload.pingRoleIds;
    const channelId = state.resolved.staleAlertChannelId ?? payload.channelId;
    const reason = `${payload.consecutiveFailures} consecutive adminlist failures since ${payload.staleSince.toISOString()}: ${payload.lastError}`;
    this.enqueue(payload.serverId, async () => {
      await this.sendAlert({
        kind: 'admin_list_stale',
        serverId: payload.serverId,
        serverName: state.resolved.config.name,
        adminId: 'SYSTEM',
        adminName: null,
        action: 'admin_list_stale',
        timestamp: new Date(this.now()).toISOString(),
        targetId: null,
        targetName: null,
        durationMinutes: null,
        reason,
        raw: null,
        pingRoleIds,
        mentions: buildRoleMentions(pingRoleIds),
        channelId,
        rollback: skippedReport(false, 'disabled'),
      });
    });
  };

  private readonly onAdminListRecoveredBound = (payload: ServerAdminListRecoveredEvent): void => {
    const state = this.servers.get(payload.serverId);
    if (!state) return;

    if (state.resolved.enabled && this.reconnectReconcilePending.delete(payload.serverId)) {
      // The full expected-vs-live reconcile also covers any skipped rollback targets.
      this.scheduleReconnectCheck(state, 1);
    } else if (state.resolved.enabled && this.adminRecheckTargets.has(payload.serverId)) {
      const handle = this.adminRecheckTimers.get(payload.serverId);
      if (handle !== undefined) {
        this.clearTimer(handle);
        this.adminRecheckTimers.delete(payload.serverId);
      }
      this.scheduleAdminRecheck(state, 1);
    }

    if (payload.wasAlerted) {
      const channelId = state.resolved.staleAlertChannelId;
      const reason = payload.staleSince
        ? `Stale since ${payload.staleSince.toISOString()}; ${payload.admins.size} live admin(s) loaded`
        : `${payload.admins.size} live admin(s) loaded`;
      this.enqueue(payload.serverId, async () => {
        await this.sendAlert({
          kind: 'admin_list_recovered',
          serverId: payload.serverId,
          serverName: state.resolved.config.name,
          adminId: 'SYSTEM',
          adminName: null,
          action: 'admin_list_recovered',
          timestamp: new Date(this.now()).toISOString(),
          targetId: null,
          targetName: null,
          durationMinutes: null,
          reason,
          raw: null,
          pingRoleIds: [],
          mentions: [],
          channelId,
          rollback: skippedReport(false, 'disabled'),
        });
      });
    }
  };

  constructor(options: AdminGuardOptions) {
    this.manager = options.manager;
    this.alertSink = options.alertSink;
    this.logger = options.logger?.child({ component: 'AdminGuard' });
    this.now = options.timers?.now ?? (() => Date.now());
    this.setTimer = options.timers?.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.timers?.clearTimeout ?? ((handle) => clearTimeout(handle));
    this.pendingTtlMs = options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
    this.unknownAdminListRetryMs =
      options.unknownAdminListRetryMs ?? DEFAULT_UNKNOWN_ADMIN_RETRY_MS;
    this.unknownAdminListTimeoutMs =
      options.unknownAdminListTimeoutMs ?? DEFAULT_UNKNOWN_ADMIN_TIMEOUT_MS;

    const rollbackEnabled = options.config.adminListSaving?.rollbackAdmins === true;

    for (const server of options.config.servers) {
      const settings = server.adminGuard;
      const ignored = new Set<string>(
        (settings?.ignoredPunishmentAdmins ?? DEFAULT_IGNORED_PUNISHMENT_ADMINS).map((entry) =>
          entry.toLowerCase(),
        ),
      );
      this.servers.set(server.id, {
        resolved: {
          config: server,
          enabled: server.adminListSaving === true,
          rollbackEnabled,
          pingRoleIds: derivePingRoleIds(server.id, options.config, options.pingRoleIds),
          channelId: server.logChannels?.audit ?? server.logChannels?.punishments ?? null,
          staleAlertChannelId:
            server.logChannels?.audit ??
            server.logChannels?.punishments ??
            server.serverDown?.channel ??
            null,
          debounceMs: settings?.punishmentDebounceMs ?? DEFAULT_PUNISHMENT_DEBOUNCE_MS,
          graceMs: settings?.punishmentGraceMs ?? DEFAULT_PUNISHMENT_GRACE_MS,
          ignoredAdmins: ignored,
          rollbackCooldownMs: settings?.rollbackCooldownMs ?? DEFAULT_ROLLBACK_COOLDOWN_MS,
        },
        connectedAtMs: null,
        connectionGeneration: 0,
        adminDiffSequence: 0,
        expected: null,
        pendingMutations: [],
        pendingPunishments: [],
        lastPunishmentAlerts: new Map(),
        lastRollbackAtMs: null,
      });
    }
  }

  /** Attaches event listeners. Idempotent. */
  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.runId += 1;

    const now = this.now();
    for (const [serverId, state] of this.servers) {
      if (!state.resolved.enabled) continue;
      const live = this.manager.getServerState(serverId);
      if (live?.connected) {
        state.connectedAtMs = live.lastConnectedAt?.getTime() ?? now;
        if (state.expected === null && live.adminsKnown) {
          state.expected = normalizeIdSet(live.admins);
        }
      }
    }

    this.manager.on('adminListDiff', this.onAdminListDiffBound);
    this.manager.on('adminListStale', this.onAdminListStaleBound);
    this.manager.on('adminListRecovered', this.onAdminListRecoveredBound);
    this.manager.on('punishment', this.onPunishmentBound);
    this.manager.on('stateChange', this.onStateChangeBound);
  }

  /** Detaches listeners and stops processing queued/new events. Idempotent. */
  stop(): void {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.runId += 1;
    this.queues.clear();
    for (const handle of this.recheckTimers) {
      this.clearTimer(handle);
    }
    this.recheckTimers.clear();
    for (const serverId of this.adminRecheckTimers.keys()) {
      this.cancelAdminRecheck(serverId);
    }
    for (const serverId of this.reconnectChecks.keys()) this.cancelReconnectCheck(serverId);
    this.reconnectReconcilePending.clear();
    this.manager.off('adminListDiff', this.onAdminListDiffBound);
    this.manager.off('adminListStale', this.onAdminListStaleBound);
    this.manager.off('adminListRecovered', this.onAdminListRecoveredBound);
    this.manager.off('punishment', this.onPunishmentBound);
    this.manager.off('stateChange', this.onStateChangeBound);
  }

  /**
   * Records an approved/bot-issued admin-list mutation before the corresponding RCON command.
   * The matching observed diff is applied to the expected snapshot without alerting or rollback.
   */
  authorizeAdminChange(serverId: string, change: AuthorizedAdminChange): () => void {
    const state = this.servers.get(serverId);
    if (!state || !state.resolved.enabled) return () => undefined;
    const expiresAt = this.now() + this.pendingTtlMs;
    this.prunePending(state, this.now());
    const mutation: PendingMutation = {
      action: change.action,
      adminId: normalizePlayerId(change.adminId),
      expiresAt,
      seq: ++this.eventSeq,
    };
    state.pendingMutations.push(mutation);
    // A failed command must not leave an approval that could suppress a later real change.
    return () => {
      state.pendingMutations = state.pendingMutations.filter((entry) => entry !== mutation);
    };
  }

  /**
   * Records a bot-issued punishment broadcast so it is not mistaken for a non-admin action.
   * Returns an idempotent handle that removes only this note, for a rejected or failed dispatch.
   */
  noteBotPunishment(serverId: string, punishment: BotPunishment): () => void {
    const state = this.servers.get(serverId);
    if (!state || !state.resolved.enabled) return () => undefined;
    const now = this.now();
    this.prunePending(state, now);
    const note: PendingPunishment = {
      action: punishment.action,
      targetId: normalizePlayerId(punishment.targetId),
      expiresAt: now + this.pendingTtlMs,
      seq: ++this.eventSeq,
    };
    state.pendingPunishments.push(note);
    // A rejected command must not leave a note that could hide a later independent punishment.
    return () => {
      state.pendingPunishments = state.pendingPunishments.filter((entry) => entry !== note);
    };
  }

  /** Explicitly replaces the expected admin-list snapshot (for approved state changes). */
  setExpectedAdminList(serverId: string, admins: Iterable<string>): void {
    const state = this.servers.get(serverId);
    if (!state) return;
    state.expected = normalizeIdSet(admins);
  }

  private cancelReconnectCheck(serverId: string): void {
    const handle = this.reconnectChecks.get(serverId);
    if (handle !== undefined) this.clearTimer(handle);
    this.reconnectChecks.delete(serverId);
  }

  /** Reconcile a fresh connection snapshot even when ServerConnection emits no new diff. */
  private scheduleReconnectCheck(
    state: ServerState,
    delay = Math.max(1, this.unknownAdminListRetryMs),
    deadline = this.now() + this.unknownAdminListTimeoutMs,
  ): void {
    const serverId = state.resolved.config.id;
    // Alert-only mode already preserves queued diffs across reconnect. Rechecking its
    // unchanged baseline would repeatedly ping for the same uncorrected admin change.
    if (!this.running || !state.resolved.rollbackEnabled || this.reconnectChecks.has(serverId))
      return;
    // Fresh reconnect recovery owns this server's unresolved changes until it settles.
    this.cancelAdminRecheck(serverId);
    const generation = state.connectionGeneration;
    const handle = this.setTimer(
      () => {
        this.enqueue(serverId, async () => {
          if (this.reconnectChecks.get(serverId) !== handle) return;
          this.reconnectChecks.delete(serverId);
          if (state.connectionGeneration !== generation) return;
          const live = this.manager.getServerState(serverId);
          if (!live?.connected) return;
          if (!live.adminsKnown) {
            if (this.now() < deadline && this.unknownAdminListRetryMs > 0) {
              this.scheduleReconnectCheck(
                state,
                Math.min(this.unknownAdminListRetryMs, deadline - this.now()),
                deadline,
              );
            } else {
              // Keep the reconcile owed: adminListRecovered runs it once the list is known,
              // even when the recovered list is unchanged and no diff is emitted.
              this.reconnectReconcilePending.add(serverId);
              this.logger?.warn(
                { serverId },
                'Reconnect reconciliation expired while admin list was unknown',
              );
            }
            return;
          }
          const current = normalizeIdSet(live.admins);
          if (state.expected === null) {
            state.expected = current;
            return;
          }
          // Consume observed approved changes now, even if rollback must wait for cooldown.
          this.applyObservedApprovals(state, current);
          const remaining =
            state.lastRollbackAtMs === null
              ? 0
              : state.resolved.rollbackCooldownMs - (this.now() - state.lastRollbackAtMs);
          if (state.resolved.rollbackEnabled && remaining > 0) {
            this.scheduleReconnectCheck(state, remaining, deadline);
            return;
          }
          const runId = this.runId;
          const diffSequence = state.adminDiffSequence;
          const refreshedBefore = live.adminsRefreshedAt?.getTime() ?? -Infinity;
          const refreshStartedAt = this.now();
          try {
            await this.manager.refreshServer(serverId);
          } catch (error) {
            this.logger?.warn({ err: error, serverId }, 'Reconnect admin refresh failed');
          }
          if (!this.running || this.runId !== runId || state.connectionGeneration !== generation)
            return;
          const fresh = this.manager.getServerState(serverId);
          if (!fresh?.connected) return;
          const refreshedAt = fresh.adminsRefreshedAt?.getTime() ?? -Infinity;
          // refreshServer can resolve after a failed adminlist request with its old cache intact.
          // A refresh can also emit a diff: let its queued handler run before reconciling again.
          if (
            !fresh.adminsKnown ||
            refreshedAt <= refreshedBefore ||
            refreshedAt < refreshStartedAt ||
            state.adminDiffSequence !== diffSequence
          ) {
            if (this.now() < deadline && this.unknownAdminListRetryMs > 0) {
              this.scheduleReconnectCheck(
                state,
                Math.min(this.unknownAdminListRetryMs, deadline - this.now()),
                deadline,
              );
            } else {
              this.reconnectReconcilePending.add(serverId);
              this.logger?.warn(
                { serverId },
                'Reconnect reconciliation expired without a fresh settled admin snapshot',
              );
            }
            return;
          }
          const freshCurrent = normalizeIdSet(fresh.admins);
          this.applyObservedApprovals(state, freshCurrent);
          this.cancelAdminRecheck(serverId);
          const previous = new Set(state.expected);
          await this.processAdminListDiff(
            {
              serverId,
              serverName: state.resolved.config.name,
              previous,
              current: freshCurrent,
              added: [...freshCurrent].filter((id) => !previous.has(id)),
              removed: [...previous].filter((id) => !freshCurrent.has(id)),
            },
            ++this.eventSeq,
          );
        });
      },
      Math.max(1, delay),
    );
    this.reconnectChecks.set(serverId, handle);
  }

  private applyObservedApprovals(state: ServerState, current: ReadonlySet<string>): void {
    if (state.expected === null) return;
    const now = this.now();
    state.pendingMutations = state.pendingMutations.filter((entry) => {
      if (entry.expiresAt <= now) return false;
      if (current.has(entry.adminId) !== (entry.action === 'add')) return true;
      if (entry.action === 'add') state.expected!.add(entry.adminId);
      else state.expected!.delete(entry.adminId);
      return false;
    });
  }

  /** Returns a copy of the expected admin-list snapshot, or undefined before a baseline exists. */
  getExpectedAdminList(serverId: string): ReadonlySet<string> | undefined {
    const state = this.servers.get(serverId);
    if (!state || state.expected === null) return undefined;
    return new Set(state.expected);
  }

  private enqueue(serverId: string, task: () => Promise<void>): void {
    if (!this.running) return;
    const id = this.runId;
    const previous = this.queues.get(serverId) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        if (!this.running || this.runId !== id) return;
        try {
          await task();
        } catch (error) {
          this.logger?.error({ err: error, serverId }, 'AdminGuard handler failed');
        }
      })
      .catch((error: unknown) => {
        this.logger?.error({ err: error, serverId }, 'AdminGuard queue failed');
      })
      .finally(() => {
        if (this.queues.get(serverId) === next) {
          this.queues.delete(serverId);
        }
      });
    this.queues.set(serverId, next);
  }

  private prunePending(state: ServerState, now: number): void {
    state.pendingMutations = state.pendingMutations.filter((entry) => entry.expiresAt > now);
    state.pendingPunishments = state.pendingPunishments.filter((entry) => entry.expiresAt > now);
  }

  private consumePendingMutation(
    state: ServerState,
    action: 'add' | 'remove',
    adminId: string,
    now: number,
    eventSeq: number,
  ): boolean {
    const index = state.pendingMutations.findIndex(
      (entry) =>
        entry.action === action &&
        entry.adminId === adminId &&
        entry.expiresAt > now &&
        entry.seq < eventSeq,
    );
    if (index === -1) return false;
    state.pendingMutations.splice(index, 1);
    return true;
  }

  private consumePendingPunishment(
    state: ServerState,
    action: PunishmentAction,
    targetId: string,
    now: number,
    eventSeq: number,
  ): boolean {
    const index = state.pendingPunishments.findIndex(
      (entry) =>
        entry.action === action &&
        entry.targetId === targetId &&
        entry.expiresAt > now &&
        entry.seq < eventSeq,
    );
    if (index === -1) return false;
    state.pendingPunishments.splice(index, 1);
    return true;
  }

  private async processAdminListDiff(
    payload: ServerAdminListDiffEvent,
    eventSeq: number,
    cancelled = false,
  ): Promise<void> {
    const state = this.servers.get(payload.serverId);
    if (!state) return;
    const runId = this.runId;
    const now = this.now();
    this.prunePending(state, now);

    if (state.expected === null) {
      state.expected = normalizeIdSet(payload.previous);
    }
    const expected = state.expected;

    const added = payload.added.map(normalizePlayerId);
    const removed = payload.removed.map(normalizePlayerId);
    const unauthorizedAdded: string[] = [];
    const unauthorizedRemoved: string[] = [];

    for (const id of added) {
      if (expected.has(id)) {
        this.consumePendingMutation(state, 'add', id, now, eventSeq);
        continue;
      }
      if (this.consumePendingMutation(state, 'add', id, now, eventSeq)) {
        expected.add(id);
        continue;
      }
      unauthorizedAdded.push(id);
    }

    for (const id of removed) {
      if (!expected.has(id)) {
        this.consumePendingMutation(state, 'remove', id, now, eventSeq);
        continue;
      }
      if (this.consumePendingMutation(state, 'remove', id, now, eventSeq)) {
        expected.delete(id);
        continue;
      }
      unauthorizedRemoved.push(id);
    }

    if (unauthorizedAdded.length === 0 && unauthorizedRemoved.length === 0) {
      return;
    }

    const rollbacks = await this.attemptAdminListRollback(
      state,
      payload,
      unauthorizedAdded,
      unauthorizedRemoved,
      now,
      cancelled,
    );

    const base = {
      serverId: payload.serverId,
      serverName: state.resolved.config.name,
      timestamp: new Date(now).toISOString(),
      targetId: null,
      targetName: null,
      durationMinutes: null,
      reason: null,
      raw: null,
      pingRoleIds: state.resolved.pingRoleIds,
      mentions: buildRoleMentions(state.resolved.pingRoleIds),
      channelId: state.resolved.channelId,
    };

    for (const id of unauthorizedAdded) {
      const rollback = rollbacks.get(id) ?? skippedReport(false, 'ambiguous_state');
      if ((!this.running || this.runId !== runId) && !rollback.attempted) continue;
      await this.sendAlert(
        {
          ...base,
          kind: 'unauthorized_admin_add',
          adminId: id,
          adminName: null,
          action: 'admin_add',
          rollback,
        },
        rollback.attempted,
      );
    }
    for (const id of unauthorizedRemoved) {
      const rollback = rollbacks.get(id) ?? skippedReport(false, 'ambiguous_state');
      if ((!this.running || this.runId !== runId) && !rollback.attempted) continue;
      await this.sendAlert(
        {
          ...base,
          kind: 'unauthorized_admin_remove',
          adminId: id,
          adminName: null,
          action: 'admin_remove',
          rollback,
        },
        rollback.attempted,
      );
    }
  }

  private cancelAdminRecheck(serverId: string): void {
    this.adminRecheckTargets.delete(serverId);
    const handle = this.adminRecheckTimers.get(serverId);
    if (handle === undefined) return;
    this.clearTimer(handle);
    this.adminRecheckTimers.delete(serverId);
  }

  private queueAdminRecheck(state: ServerState, targetIds: Iterable<string>, delay?: number): void {
    const serverId = state.resolved.config.id;
    const targets = this.adminRecheckTargets.get(serverId) ?? new Set<string>();
    for (const id of targetIds) targets.add(id);
    if (targets.size === 0) return;
    this.adminRecheckTargets.set(serverId, targets);
    this.scheduleAdminRecheck(state, delay ?? Math.max(1, this.unknownAdminListRetryMs));
  }

  /** Coalesce skipped changes, then observe again instead of replaying an old diff. */
  private scheduleAdminRecheck(state: ServerState, delay: number, unknownDeadline?: number): void {
    const serverId = state.resolved.config.id;
    if (this.reconnectChecks.has(serverId)) {
      this.cancelAdminRecheck(serverId);
      return;
    }
    if (!this.running || this.adminRecheckTimers.has(serverId)) return;
    const handle = this.setTimer(
      () => {
        this.enqueue(serverId, async () => {
          // Keep the handle until execution so stop/disconnect also cancels queued checks.
          if (this.adminRecheckTimers.get(serverId) !== handle) return;
          this.adminRecheckTimers.delete(serverId);
          const remaining =
            state.lastRollbackAtMs === null
              ? 0
              : state.resolved.rollbackCooldownMs - (this.now() - state.lastRollbackAtMs);
          // Timers can fire slightly early; wait silently instead of issuing another alert.
          if (remaining > 0) {
            this.scheduleAdminRecheck(state, Math.ceil(remaining) + 1, unknownDeadline);
            return;
          }
          const live = this.manager.getServerState(serverId);
          if (!live?.connected || state.expected === null) return;
          if (!live.adminsKnown) {
            const now = this.now();
            const deadline = unknownDeadline ?? now + this.unknownAdminListTimeoutMs;
            if (now < deadline && this.unknownAdminListRetryMs > 0) {
              this.scheduleAdminRecheck(
                state,
                Math.min(this.unknownAdminListRetryMs, deadline - now),
                deadline,
              );
            } else {
              // Stop polling but keep the targets: adminListRecovered reconciles them later,
              // even when the recovered list is unchanged and no diff is emitted.
              this.logger?.warn(
                { serverId },
                'Admin reconciliation paused until the admin list is known again',
              );
            }
            return;
          }
          const current = normalizeIdSet(live.admins);
          const previous = new Set(state.expected);
          const targets = this.adminRecheckTargets.get(serverId) ?? new Set<string>();
          this.adminRecheckTargets.delete(serverId);
          await this.processAdminListDiff(
            {
              serverId,
              serverName: state.resolved.config.name,
              previous,
              current,
              added: [...targets].filter((id) => current.has(id) && !previous.has(id)),
              removed: [...targets].filter((id) => previous.has(id) && !current.has(id)),
            },
            ++this.eventSeq,
          );
        });
      },
      Math.max(1, delay),
    );
    this.adminRecheckTimers.set(serverId, handle);
  }

  private async attemptAdminListRollback(
    state: ServerState,
    payload: ServerAdminListDiffEvent,
    unauthorizedAdded: readonly string[],
    unauthorizedRemoved: readonly string[],
    now: number,
    cancelled = false,
  ): Promise<Map<string, AdminGuardRollbackReport>> {
    const reports = new Map<string, AdminGuardRollbackReport>();
    const runId = this.runId;
    const connectionGeneration = state.connectionGeneration;
    const enabled = state.resolved.rollbackEnabled;

    const fillSkipped = (report: AdminGuardRollbackReport): void => {
      for (const id of [...unauthorizedAdded, ...unauthorizedRemoved]) {
        reports.set(id, report);
      }
    };

    if (!enabled) {
      fillSkipped(skippedReport(false, 'disabled'));
      return reports;
    }
    if (cancelled) {
      fillSkipped(skippedReport(true, 'cancelled'));
      return reports;
    }

    const live = this.manager.getServerState(payload.serverId);
    if (!live?.connected) {
      fillSkipped(skippedReport(true, 'not_connected'));
      return reports;
    }
    if (!live.adminsKnown) {
      fillSkipped(skippedReport(true, 'ambiguous_state', ['admin list is not known']));
      this.queueAdminRecheck(state, [...unauthorizedAdded, ...unauthorizedRemoved]);
      return reports;
    }

    const liveAdmins = normalizeIdSet(live.admins);
    const observed = normalizeIdSet(payload.current);
    if (!sameIdSet(liveAdmins, observed)) {
      fillSkipped(skippedReport(true, 'ambiguous_state', ['live admin list changed since diff']));
      return reports;
    }

    if (
      state.resolved.rollbackCooldownMs > 0 &&
      state.lastRollbackAtMs !== null &&
      now - state.lastRollbackAtMs < state.resolved.rollbackCooldownMs
    ) {
      fillSkipped(skippedReport(true, 'rate_limited'));
      const targets = this.adminRecheckTargets.get(payload.serverId) ?? new Set<string>();
      for (const id of [...unauthorizedAdded, ...unauthorizedRemoved]) targets.add(id);
      this.adminRecheckTargets.set(payload.serverId, targets);
      this.scheduleAdminRecheck(
        state,
        Math.ceil(state.resolved.rollbackCooldownMs - (now - state.lastRollbackAtMs)) + 1,
      );
      return reports;
    }

    const targets: { id: string; command: string; unauthorized: 'add' | 'remove' }[] = [
      ...unauthorizedAdded.map((id) => ({
        id,
        command: `removeadmin ${id}`,
        unauthorized: 'add' as const,
      })),
      ...unauthorizedRemoved.map((id) => ({
        id,
        command: `addadmin ${id}`,
        unauthorized: 'remove' as const,
      })),
    ];

    let started = false;
    const skippedUnknownTargets: string[] = [];
    for (const target of targets) {
      if (
        !this.running ||
        this.runId !== runId ||
        state.connectionGeneration !== connectionGeneration
      ) {
        reports.set(target.id, skippedReport(true, 'cancelled'));
        continue;
      }
      // Every preceding send yielded. Fetch a fresh snapshot and approved state, not the
      // original diff or a Set captured before a possible setExpectedAdminList() call.
      const current = this.manager.getServerState(payload.serverId);
      if (!current?.connected) {
        reports.set(target.id, skippedReport(true, 'not_connected'));
        continue;
      }
      if (current.lastConnectedAt?.getTime() !== live.lastConnectedAt?.getTime()) {
        reports.set(target.id, skippedReport(true, 'cancelled'));
        continue;
      }
      if (!current.adminsKnown || state.expected === null) {
        reports.set(target.id, skippedReport(true, 'ambiguous_state', ['admin list is not known']));
        if (!current.adminsKnown && state.expected !== null) {
          skippedUnknownTargets.push(target.id);
        }
        continue;
      }
      const currentAdmins = normalizeIdSet(current.admins);
      this.applyObservedApprovals(state, currentAdmins);
      const stillUnauthorized =
        target.unauthorized === 'add'
          ? currentAdmins.has(target.id) && !state.expected.has(target.id)
          : !currentAdmins.has(target.id) && state.expected.has(target.id);
      if (!stillUnauthorized) {
        reports.set(
          target.id,
          skippedReport(true, 'ambiguous_state', [
            'target state or authorization changed since diff',
          ]),
        );
        continue;
      }
      if (!isValidAdminGuardId(target.id)) {
        reports.set(
          target.id,
          skippedReport(true, 'ambiguous_state', [`invalid admin ID "${target.id}"`]),
        );
        continue;
      }
      try {
        if (!started) {
          state.lastRollbackAtMs = this.now();
          started = true;
        }
        const response = await this.manager.send(payload.serverId, target.command);
        if (isAdminGuardCommandFailureResponse(response)) {
          const error = `RCON rejected ${target.command}: ${response.trim() || 'empty response'}`;
          this.logger?.error(
            { serverId: payload.serverId, command: target.command, response },
            'Admin list rollback command failed',
          );
          reports.set(target.id, {
            enabled: true,
            attempted: true,
            succeeded: false,
            skippedReason: null,
            commands: [target.command],
            errors: [error],
          });
        } else {
          reports.set(target.id, {
            enabled: true,
            attempted: true,
            succeeded: true,
            skippedReason: null,
            commands: [target.command],
            errors: [],
          });
        }
      } catch (error) {
        const message = `RCON command failed: ${error instanceof Error ? error.message : String(error)}`;
        this.logger?.error(
          { err: error, serverId: payload.serverId, command: target.command },
          'Admin list rollback command threw',
        );
        reports.set(target.id, {
          enabled: true,
          attempted: true,
          succeeded: false,
          skippedReason: null,
          commands: [target.command],
          errors: [message],
        });
      }
    }

    if (
      skippedUnknownTargets.length > 0 &&
      this.running &&
      this.runId === runId &&
      state.connectionGeneration === connectionGeneration
    ) {
      this.queueAdminRecheck(state, skippedUnknownTargets);
    }

    return reports;
  }

  private async processPunishment(
    payload: ServerPunishmentEvent,
    eventSeq: number,
    deferContext?: { deadline: number },
  ): Promise<void> {
    const state = this.servers.get(payload.serverId);
    if (!state) return;
    const live = this.manager.getServerState(payload.serverId);
    if (!live) return;

    const now = this.now();
    this.prunePending(state, now);

    const event = payload.event;
    const adminId = normalizePlayerId(event.adminId);
    const adminName = event.adminName;
    const targetId = normalizePlayerId(event.targetId);

    if (this.consumePendingPunishment(state, event.action, targetId, now, eventSeq)) {
      return;
    }

    const loweredId = adminId.toLowerCase();
    // Display names are player-controlled and cannot identify a trusted actor.
    if (state.resolved.ignoredAdmins.has(loweredId)) {
      return;
    }

    if (
      state.resolved.graceMs > 0 &&
      state.connectedAtMs !== null &&
      now - state.connectedAtMs < state.resolved.graceMs
    ) {
      return;
    }

    if (!live.adminsKnown) {
      this.deferUnknownPunishment(payload, eventSeq, deferContext);
      return;
    }
    const isLiveAdmin = this.manager.isLiveAdmin(payload.serverId, adminId);
    if (isLiveAdmin === null) {
      this.deferUnknownPunishment(payload, eventSeq, deferContext);
      return;
    }
    if (isLiveAdmin || normalizeIdSet(live.admins).has(adminId)) {
      return;
    }

    const debounceKey = `${adminId}|${event.action}|${targetId}`;
    const lastAlertAt = state.lastPunishmentAlerts.get(debounceKey);
    if (lastAlertAt !== undefined && now - lastAlertAt < state.resolved.debounceMs) {
      return;
    }
    state.lastPunishmentAlerts.set(debounceKey, now);
    if (state.lastPunishmentAlerts.size > 500) {
      for (const [key, at] of state.lastPunishmentAlerts) {
        if (now - at >= state.resolved.debounceMs) {
          state.lastPunishmentAlerts.delete(key);
        }
      }
    }

    // A baseline is required before automatic punishment rollback; lazy-init from the live
    // admin list once it is known and the connect grace window has passed.
    if (state.expected === null && live.connected && live.adminsKnown) {
      state.expected = normalizeIdSet(live.admins);
    }

    const rollback = await this.attemptPunishmentRollback(
      state,
      live,
      adminId,
      targetId,
      event.action,
      now,
    );

    await this.sendAlert({
      kind: 'unauthorized_punishment',
      serverId: payload.serverId,
      serverName: state.resolved.config.name,
      adminId,
      adminName,
      action: event.action,
      timestamp: new Date(now).toISOString(),
      targetId,
      targetName: event.targetName,
      durationMinutes: event.durationMinutes,
      reason: event.reason,
      raw: event.raw,
      pingRoleIds: state.resolved.pingRoleIds,
      mentions: buildRoleMentions(state.resolved.pingRoleIds),
      channelId: state.resolved.channelId,
      rollback,
    });
  }

  private deferUnknownPunishment(
    payload: ServerPunishmentEvent,
    eventSeq: number,
    deferContext: { deadline: number } | undefined,
  ): void {
    if (!this.running) return;
    const now = this.now();
    const deadline = deferContext?.deadline ?? now + this.unknownAdminListTimeoutMs;
    if (now >= deadline || this.unknownAdminListRetryMs <= 0) {
      this.logger?.warn(
        { serverId: payload.serverId, adminId: payload.event.adminId },
        'Dropping punishment check because the admin list remained unknown',
      );
      return;
    }
    const delay = Math.max(1, Math.min(this.unknownAdminListRetryMs, Math.max(1, deadline - now)));
    const handle = this.setTimer(() => {
      this.recheckTimers.delete(handle);
      if (!this.running) return;
      this.enqueue(payload.serverId, async () => {
        await this.processPunishment(payload, eventSeq, { deadline });
      });
    }, delay);
    this.recheckTimers.add(handle);
  }

  private async attemptPunishmentRollback(
    state: ServerState,
    live: ServerLiveState,
    adminId: string,
    targetId: string,
    action: PunishmentAction,
    now: number,
  ): Promise<AdminGuardRollbackReport> {
    const enabled = state.resolved.rollbackEnabled;
    if (!enabled) {
      return skippedReport(false, 'disabled');
    }
    if (action !== 'ban' && action !== 'mute') {
      return skippedReport(true, 'unsupported_action');
    }
    if (!live.connected) {
      return skippedReport(true, 'not_connected');
    }
    if (!live.adminsKnown) {
      return skippedReport(true, 'ambiguous_state', ['admin list is not known']);
    }
    if (state.expected === null) {
      return skippedReport(true, 'ambiguous_state');
    }
    if (!isValidAdminGuardId(targetId)) {
      return skippedReport(true, 'ambiguous_state', [`invalid target ID "${targetId}"`]);
    }
    if (!sameIdSet(normalizeIdSet(live.admins), state.expected)) {
      // Live admin list has diverged from the trusted baseline; do not auto-lift punishments.
      return skippedReport(true, 'ambiguous_state', ['live admin list is out of sync']);
    }
    if (
      state.resolved.rollbackCooldownMs > 0 &&
      state.lastRollbackAtMs !== null &&
      now - state.lastRollbackAtMs < state.resolved.rollbackCooldownMs
    ) {
      return skippedReport(true, 'rate_limited');
    }

    // Re-check right before sending in case the admin list changed while queued.
    const liveAdmins = normalizeIdSet(live.admins);
    const liveAdminLookup = this.manager.isLiveAdmin(live.serverId, adminId);
    if (liveAdminLookup === null) {
      return skippedReport(true, 'ambiguous_state', ['admin list is not known']);
    }
    if (liveAdminLookup || liveAdmins.has(adminId)) {
      return skippedReport(true, 'ambiguous_state', ['offending admin is now an admin']);
    }

    state.lastRollbackAtMs = now;
    const command = action === 'ban' ? `unban ${targetId}` : `unmute ${targetId}`;
    const echoAction: PunishmentAction = action === 'ban' ? 'unban' : 'unmute';
    // Any event captured after this point (including a broadcast that arrives while the
    // rollback command is in flight) gets a higher sequence and is suppressed.
    const pendingEcho: PendingPunishment = {
      action: echoAction,
      targetId,
      expiresAt: now + this.pendingTtlMs,
      seq: this.eventSeq,
    };
    state.pendingPunishments.push(pendingEcho);

    try {
      const response = await this.manager.send(live.serverId, command);
      if (isAdminGuardCommandFailureResponse(response)) {
        this.removePendingEcho(state, pendingEcho);
        const error = `RCON rejected ${command}: ${response.trim() || 'empty response'}`;
        this.logger?.error(
          { serverId: live.serverId, command, response },
          'Punishment rollback command failed',
        );
        return {
          enabled: true,
          attempted: true,
          succeeded: false,
          skippedReason: null,
          commands: [command],
          errors: [error],
        };
      }
      return {
        enabled: true,
        attempted: true,
        succeeded: true,
        skippedReason: null,
        commands: [command],
        errors: [],
      };
    } catch (error) {
      this.removePendingEcho(state, pendingEcho);
      const message = `RCON command failed: ${error instanceof Error ? error.message : String(error)}`;
      this.logger?.error(
        { err: error, serverId: live.serverId, command },
        'Punishment rollback command threw',
      );
      return {
        enabled: true,
        attempted: true,
        succeeded: false,
        skippedReason: null,
        commands: [command],
        errors: [message],
      };
    }
  }

  private removePendingEcho(state: ServerState, entry: PendingPunishment): void {
    const index = state.pendingPunishments.indexOf(entry);
    if (index !== -1) {
      state.pendingPunishments.splice(index, 1);
    }
  }

  private async sendAlert(alert: AdminGuardAlert, attemptedCommand = false): Promise<void> {
    if (!this.running && !attemptedCommand) return;
    try {
      await this.alertSink(alert);
    } catch (error) {
      this.logger?.error(
        { err: error, serverId: alert.serverId, kind: alert.kind },
        'AdminGuard alert sink failed',
      );
    }
  }
}
