import type { Logger } from 'pino';
import type { PlayerLink } from '../../db/index.js';
import {
  LinkServiceError,
  defaultPlayerLinkService,
  type PlayerLinkService,
} from '../identity/index.js';
import { AdminActivityTracker, type RecoveryResult, type StopResult } from './activity.js';
import type { PlaytimeReport, PlaytimeReportOptions } from './report.js';
import { AdminPlaytimeReporter } from './reporter.js';
import { createMongoAdminActivityStore, createMongoAdminRosterStore } from './stores.js';
import type {
  AdminActivityStore,
  AdminIdentityLinkOutcome,
  AdminManagerPort,
  AdminMutationAction,
  AdminMutationInput,
  AdminRosterStore,
  AdminServerConnectionLike,
  GlobalAdminInput,
  GlobalAdminResult,
  ServerAdminResult,
} from './types.js';
import {
  AdminFeatureError,
  optionalDiscordId,
  optionalTrimmed,
  requirePlayFabId,
  requireServerId,
  requireValidDate,
} from './validation.js';

/** RCON responses that explicitly report failure/rejection. */
const ADMIN_FAILURE_RE =
  /\b(unknown\s+command|invalid|failed|failure|error|denied|not\s+permitted|not\s+processed|permission|cannot|can't|could\s+not|not\s+found|no\s+such|not\s+an?\s+admin|unable|refused|rejected)\b/i;

const ADD_SUCCESS_RE = /\b(add(?:ed)?|grant(?:ed)?|success(?:fully)?|ok|done)\b/i;
const REMOVE_SUCCESS_RE =
  /\b(remov(?:e|ed)|revok(?:e|ed)|delet(?:e|ed)|success(?:fully)?|ok|done)\b/i;

/**
 * Verifies an `addadmin`/`removeadmin` RCON response. Empty responses, explicit failures, and
 * error words are rejected; success words or an echoed admin ID count as confirmation.
 */
export function isAdminCommandSuccessResponse(
  action: AdminMutationAction,
  response: string,
  playFabId?: string,
): boolean {
  const trimmed = response.replace(/\0+$/g, '').trim();
  if (!trimmed) return false;
  if (ADMIN_FAILURE_RE.test(trimmed)) return false;
  const successRe = action === 'add' ? ADD_SUCCESS_RE : REMOVE_SUCCESS_RE;
  if (successRe.test(trimmed)) return true;
  if (playFabId !== undefined && trimmed.toUpperCase().includes(playFabId.toUpperCase())) {
    return true;
  }
  return false;
}

/**
 * True only when an `addadmin`/`removeadmin` RCON response explicitly reports that the game
 * rejected the command. Empty or unrecognized responses are not rejections: the outcome is
 * unknown, so the change may still have applied.
 */
export function isAdminCommandRejectedResponse(response: string): boolean {
  const trimmed = response.replace(/\0+$/g, '').trim();
  return trimmed !== '' && ADMIN_FAILURE_RE.test(trimmed);
}

export interface AdminServiceOptions {
  manager: AdminManagerPort;
  rosterStore?: AdminRosterStore;
  activityStore?: AdminActivityStore;
  tracker?: AdminActivityTracker;
  /** Canonical PlayFab <-> Discord link service for optional onboarding identities. */
  linkService?: PlayerLinkService;
  now?: () => Date;
  logger?: Logger;
  /** Concurrency for global admin fan-out. Default: 5. */
  concurrency?: number;
  /** Maximum wait per roster, identity-link or activity operation. Default: 5 seconds. */
  persistenceTimeoutMs?: number;
}

interface NormalizedMutation {
  playFabId: string;
  adminName?: string;
  discordId?: string;
  discordUsername?: string;
  actor?: AdminMutationInput['actor'];
  now: Date;
}

function normalizeMutationInput(input: AdminMutationInput, defaultNow: Date): NormalizedMutation {
  return {
    playFabId: requirePlayFabId(input.playFabId),
    adminName: optionalTrimmed(input.adminName),
    discordId: optionalDiscordId(input.discordId),
    discordUsername: optionalTrimmed(input.discordUsername),
    actor: input.actor,
    now: input.now ? requireValidDate(input.now, 'now') : defaultNow,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface MutateServerOptions {
  binder?: OnboardingBinder;
  attachIdentity?: boolean;
}

interface RosterReconciliationState {
  pending: number;
  revision: number;
  desired: (() => Promise<void>) | undefined;
}

interface OnboardingBinder {
  resolve(): Promise<AdminIdentityLinkOutcome>;
  readonly outcome: AdminIdentityLinkOutcome | undefined;
}

function rosterDiscordFields(
  action: AdminMutationAction,
  normalized: NormalizedMutation,
  identityLink: AdminIdentityLinkOutcome | undefined,
): { discordId?: string; discordUsername?: string } {
  if (action === 'remove') return {};
  if (normalized.discordId !== undefined) {
    if (identityLink?.ok !== true) return {};
    return {
      discordId: identityLink.discordId,
      ...(identityLink.discordUsername !== undefined
        ? { discordUsername: identityLink.discordUsername }
        : {}),
    };
  }
  return normalized.discordUsername !== undefined
    ? { discordUsername: normalized.discordUsername }
    : {};
}

function withPersistenceDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
  operation = 'Admin roster write',
  onTimeout?: (error: Error) => void,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `${operation} timed out after ${timeoutMs}ms; its database outcome is unknown`,
      );
      error.name = 'AdminPersistenceTimeoutError';
      onTimeout?.(error);
      reject(error);
    }, timeoutMs);
  });
  // Promise.race keeps observing the store promise even after the deadline, so a late rejection
  // is handled. Only this bounded result may proceed to a cache update or compensation.
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Admin management and playtime service.
 *
 * - Adds/removes admins per server or globally through ServerManager RCON.
 * - Updates the live admin cache only after RCON success; a failed server never touches the
 *   cache or affects another server's result.
 * - Persists the durable roster only when RCON succeeded (attempting an inverse RCON command
 *   if the roster write fails), and keeps Discord/PlayFab identity fields separate.
 * - Binds optional onboarding Discord identities through the canonical link service and reports
 *   conflicts without force-replacing existing links.
 */
export class AdminService {
  readonly manager: AdminManagerPort;
  readonly roster: AdminRosterStore;
  readonly activity: AdminActivityTracker;
  readonly reporter: AdminPlaytimeReporter;
  private readonly linkService: PlayerLinkService;
  private readonly nowFn: () => Date;
  private readonly logger: Logger | undefined;
  private readonly concurrency: number;
  private readonly mutationTails = new Map<string, Promise<void>>();
  private readonly rosterReconciliations = new Map<string, RosterReconciliationState>();
  private readonly persistenceTimeoutMs: number;

  constructor(options: AdminServiceOptions) {
    this.manager = options.manager;
    this.roster = options.rosterStore ?? createMongoAdminRosterStore();
    this.linkService = options.linkService ?? defaultPlayerLinkService;
    this.nowFn = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.concurrency = options.concurrency ?? 5;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1) {
      throw new RangeError('AdminService concurrency must be a positive integer');
    }
    this.persistenceTimeoutMs = options.persistenceTimeoutMs ?? 5000;
    if (
      !Number.isInteger(this.persistenceTimeoutMs) ||
      this.persistenceTimeoutMs < 1 ||
      this.persistenceTimeoutMs > 2_147_483_647
    ) {
      throw new RangeError('AdminService persistenceTimeoutMs must be a positive timer interval');
    }
    this.activity =
      options.tracker ??
      new AdminActivityTracker({
        store: options.activityStore ?? createMongoAdminActivityStore(),
        now: this.nowFn,
        logger: options.logger,
      });
    this.reporter = new AdminPlaytimeReporter({
      tracker: this.activity,
      rosterStore: this.roster,
      now: this.nowFn,
      logger: options.logger,
    });
  }

  async addAdmin(serverIdInput: string, input: AdminMutationInput): Promise<ServerAdminResult> {
    const serverId = requireServerId(serverIdInput);
    const normalized = normalizeMutationInput(input, this.nowFn());
    const binder = this.createOnboardingBinder(normalized);
    return await this.mutateServer('add', serverId, normalized, {
      ...(binder !== undefined ? { binder } : {}),
      attachIdentity: true,
    });
  }

  async removeAdmin(serverIdInput: string, input: AdminMutationInput): Promise<ServerAdminResult> {
    const serverId = requireServerId(serverIdInput);
    const normalized = normalizeMutationInput(input, this.nowFn());
    return await this.mutateServer('remove', serverId, normalized);
  }

  async addGlobalAdmin(input: GlobalAdminInput): Promise<GlobalAdminResult> {
    return await this.mutateGlobal('add', input);
  }

  async removeGlobalAdmin(input: GlobalAdminInput): Promise<GlobalAdminResult> {
    return await this.mutateGlobal('remove', input);
  }

  /** Startup recovery for persisted open activity rows (continues online admins, closes stale). */
  async recoverOpenSessions(nowInput?: Date): Promise<RecoveryResult> {
    const now = nowInput ? new Date(nowInput.getTime()) : this.nowFn();
    return await this.activity.recoverOpenSessions({
      now,
      isAdminOnline: (serverId, playFabId) => {
        const server = this.manager.getServer(serverId);
        if (!server?.isConnected) return false;
        return server.getOnlinePlayer?.(playFabId) !== undefined;
      },
    });
  }

  /** Graceful shutdown: closes active admin activity sessions. */
  async stop(endedAt?: Date): Promise<StopResult> {
    return await this.activity.stop(endedAt);
  }

  /** Aggregates persisted playtime for an inclusive UTC date range, after rolling over live sessions. */
  async getPlaytimeReport(options: PlaytimeReportOptions): Promise<PlaytimeReport> {
    return await this.reporter.getPlaytimeReport(options);
  }

  private async mutateGlobal(
    action: AdminMutationAction,
    input: GlobalAdminInput,
  ): Promise<GlobalAdminResult> {
    const normalized = normalizeMutationInput(input, this.nowFn());
    const binder = action === 'add' ? this.createOnboardingBinder(normalized) : undefined;
    let serverIds: string[];
    if (input.serverIds !== undefined) {
      const seen = new Set<string>();
      serverIds = [];
      for (const serverId of input.serverIds) {
        const trimmed = serverId.trim();
        if (trimmed.length === 0 || seen.has(trimmed)) continue;
        seen.add(trimmed);
        serverIds.push(trimmed);
      }
    } else {
      serverIds = this.manager.getAllServers().map((server) => server.id);
    }

    const results = await mapWithConcurrency(
      serverIds,
      this.concurrency,
      async (serverId): Promise<ServerAdminResult> => {
        try {
          return await this.mutateServer(action, serverId, normalized, {
            ...(binder !== undefined ? { binder } : {}),
            attachIdentity: false,
          });
        } catch (error) {
          return this.failureResult(
            action,
            normalized.playFabId,
            serverId,
            this.manager.getServer(serverId)?.name ?? '',
            errorMessage(error),
          );
        }
      },
    );
    const succeeded = results.filter((result) => result.ok);
    const failed = results.filter((result) => !result.ok);
    const identityLink = binder?.outcome;
    return {
      action,
      playFabId: normalized.playFabId,
      ok: failed.length === 0,
      results,
      succeeded,
      failed,
      ...(identityLink !== undefined ? { identityLink } : {}),
    };
  }

  private createOnboardingBinder(normalized: NormalizedMutation): OnboardingBinder | undefined {
    const { playFabId, discordId, discordUsername } = normalized;
    if (discordId === undefined) return undefined;
    let outcome: AdminIdentityLinkOutcome | undefined;
    let pending: Promise<AdminIdentityLinkOutcome> | undefined;
    const linked = (link: PlayerLink, created: boolean): AdminIdentityLinkOutcome => ({
      ok: true,
      playFabId: link.playFabId,
      discordId: link.discordId,
      ...(link.discordUsername !== undefined ? { discordUsername: link.discordUsername } : {}),
      created,
    });
    const bind = async (signal: AbortSignal): Promise<AdminIdentityLinkOutcome> => {
      try {
        const bound = await this.linkService.bindAdmin({
          playFabId,
          discordId,
          ...(discordUsername !== undefined ? { discordUsername } : {}),
          linkedBy: 'onboarding',
          ...(normalized.actor?.discordId !== undefined
            ? { linkedByDiscordId: normalized.actor.discordId }
            : {}),
          signal,
        });
        return linked(bound.link, bound.created);
      } catch (error) {
        if (error instanceof LinkServiceError && error.code === 'PLAYFAB_CONFLICT') {
          return {
            ok: false,
            playFabId,
            discordId,
            code: 'PLAYFAB_CONFLICT',
            error: `PlayFab ID ${playFabId} is already linked to another Discord user; existing link preserved`,
          };
        }
        if (error instanceof LinkServiceError && error.code === 'DISCORD_CONFLICT') {
          return {
            ok: false,
            playFabId,
            discordId,
            code: 'DISCORD_CONFLICT',
            error: `Discord user ${discordId} is already linked to another PlayFab ID; existing link preserved`,
          };
        }
        // The deadline has already reported this bind and logs its late settlement.
        if (signal.aborted) throw error;
        this.logger?.warn({ err: error, playFabId, discordId }, 'Onboarding identity link failed');
        return { ok: false, playFabId, discordId, code: 'LINK_FAILED', error: errorMessage(error) };
      }
    };
    // The bind runs inside serialized admin turns (every server's turn for a global add), so it
    // gets the same bound as a roster write. On timeout the bind is cancelled before it starts
    // writing; a write already in flight may still commit, so the outcome is reported as unknown.
    const run = async (): Promise<AdminIdentityLinkOutcome> => {
      const controller = new AbortController();
      const work = bind(controller.signal);
      try {
        outcome = await withPersistenceDeadline(
          work,
          this.persistenceTimeoutMs,
          'Identity link',
          (error) => controller.abort(error),
        );
      } catch (error) {
        this.logger?.warn(
          { err: error, playFabId, discordId },
          'Onboarding identity link timed out',
        );
        void work.then(
          (late) =>
            this.logger?.warn(
              { playFabId, discordId, identityLink: late },
              'Onboarding identity link finished after its deadline',
            ),
          (lateError: unknown) =>
            this.logger?.warn(
              { err: lateError, playFabId, discordId },
              'Onboarding identity link stopped after its deadline',
            ),
        );
        outcome = {
          ok: false,
          playFabId,
          discordId,
          code: 'LINK_TIMEOUT',
          error: `${errorMessage(error)}; check the player's link before retrying`,
        };
      }
      return outcome;
    };
    return {
      resolve: () => {
        pending ??= run();
        return pending;
      },
      get outcome() {
        return outcome;
      },
    };
  }

  private async mutateServer(
    action: AdminMutationAction,
    serverId: string,
    normalized: NormalizedMutation,
    options: MutateServerOptions = {},
  ): Promise<ServerAdminResult> {
    // Single-server and global requests share this queue. Keep persistence, compensation,
    // cache updates and bounded activity waits in the same turn as RCON. Late roster
    // settlements re-enter this queue for reconciliation against the latest decision.
    const key = JSON.stringify([serverId, normalized.playFabId]);
    return await this.enqueueMutation(key, () =>
      this.mutateServerNow(action, serverId, normalized, options),
    );
  }

  private async enqueueMutation<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.mutationTails.get(key) ?? Promise.resolve();
    const task = previous.then(work);
    // A rejected mutation must still release the next request, without hiding its own error.
    const tail = task.then(
      () => {},
      () => {},
    );
    this.mutationTails.set(key, tail);
    try {
      return await task;
    } finally {
      if (this.mutationTails.get(key) === tail) this.mutationTails.delete(key);
      this.releaseRosterState(key);
    }
  }

  private releaseRosterState(key: string): void {
    if (!this.mutationTails.has(key) && this.rosterReconciliations.get(key)?.pending === 0) {
      this.rosterReconciliations.delete(key);
    }
  }

  private async writeRoster(
    key: string,
    state: RosterReconciliationState,
    write: () => Promise<void>,
    repair = false,
  ): Promise<void> {
    const revision = state.revision;
    let timedOut = false;
    state.pending += 1;
    const work = Promise.resolve().then(write);
    const settled = (error?: unknown): void => {
      state.pending -= 1;
      if (timedOut) {
        this.logger?.warn(
          { event: 'admin_roster_late_settlement', key, repair, err: error },
          'Admin roster write settled after its deadline',
        );
        // A repair that eventually succeeds is sufficient unless a newer command changed
        // the desired state. Never retry an unchanged failed repair indefinitely.
        if (!repair || state.revision !== revision) {
          void this.enqueueMutation(key, async () => {
            if (!state.desired) {
              throw new Error(
                'Latest game outcome is unknown; reconcile the admin roster manually',
              );
            }
            await this.writeRoster(key, state, state.desired, true);
          }).catch((err: unknown) => {
            this.logger?.error(
              { event: 'admin_roster_reconciliation_failed', key, err },
              'Could not confirm roster reconciliation; inspect the database and game',
            );
          });
        }
      }
      this.releaseRosterState(key);
    };
    void work.then(() => settled(), settled);
    await withPersistenceDeadline(work, this.persistenceTimeoutMs, 'Admin roster write', () => {
      timedOut = true;
    });
  }

  private async mutateServerNow(
    action: AdminMutationAction,
    serverId: string,
    normalized: NormalizedMutation,
    options: MutateServerOptions,
  ): Promise<ServerAdminResult> {
    const server = this.manager.getServer(serverId);
    if (!server) {
      return this.failureResult(
        action,
        normalized.playFabId,
        serverId,
        '',
        `Unknown server "${serverId}"`,
      );
    }
    if (!server.isConnected) {
      return this.failureResult(
        action,
        normalized.playFabId,
        serverId,
        server.name,
        `Server "${serverId}" is disconnected`,
      );
    }

    const command = `${action === 'add' ? 'addadmin' : 'removeadmin'} ${normalized.playFabId}`;
    const inverseAction: AdminMutationAction = action === 'add' ? 'remove' : 'add';
    const inverseCommand = `${inverseAction === 'add' ? 'addadmin' : 'removeadmin'} ${normalized.playFabId}`;
    const priorAdmin = this.manager.isLiveAdmin(serverId, normalized.playFabId);
    const key = JSON.stringify([serverId, normalized.playFabId]);
    const rosterState = this.rosterReconciliations.get(key) ?? {
      pending: 0,
      revision: 0,
      desired: undefined,
    };
    this.rosterReconciliations.set(key, rosterState);
    rosterState.revision += 1;

    let response: string;
    try {
      response = await this.manager.send(serverId, command);
    } catch (error) {
      rosterState.desired = undefined;
      return this.failureResult(
        action,
        normalized.playFabId,
        serverId,
        server.name,
        `${errorMessage(error)}; ${action === 'remove' ? 'removal' : 'addition'} is unconfirmed; verify the game admin list before retrying`,
      );
    }

    if (!isAdminCommandSuccessResponse(action, response, normalized.playFabId)) {
      const trimmed = response.trim();
      if (!ADMIN_FAILURE_RE.test(trimmed)) rosterState.desired = undefined;
      return this.failureResult(
        action,
        normalized.playFabId,
        serverId,
        server.name,
        `RCON rejected "${command}"${trimmed ? `: ${trimmed}` : ': empty response'}`,
        trimmed,
      );
    }

    let identityLink: AdminIdentityLinkOutcome | undefined;
    if (action === 'add' && options.binder !== undefined) {
      identityLink = await options.binder.resolve();
    }

    // The confirmed game removal wins immediately; a slow database or failed rollback must
    // never keep granting cached permissions to an admin who has already been removed.
    if (action === 'remove') this.manager.setLiveAdmin(serverId, normalized.playFabId, false);

    rosterState.desired = () =>
      this.persistRoster(action, serverId, server, normalized, identityLink);

    try {
      await this.writeRoster(key, rosterState, rosterState.desired);
    } catch (error) {
      let rolledBack: boolean | undefined;
      let rollbackNote = '';
      if (priorAdmin === null) {
        rollbackNote = '; rollback skipped because prior admin membership is unknown';
      } else if (priorAdmin === (action === 'add')) {
        // Repeating an existing state did not grant/revoke membership. An inverse would
        // destroy the state we are supposed to preserve.
        // Do not write the old snapshot back: a poll may have refreshed it during the wait.
        rollbackNote = '; existing admin membership preserved without an inverse command';
      } else {
        rolledBack = false;
        try {
          const inverseResponse = await this.manager.send(serverId, inverseCommand);
          rolledBack = isAdminCommandSuccessResponse(
            inverseAction,
            inverseResponse,
            normalized.playFabId,
          );
          if (!rolledBack && !ADMIN_FAILURE_RE.test(inverseResponse))
            rosterState.desired = undefined;
        } catch {
          rosterState.desired = undefined;
        }
      }
      if (rolledBack) {
        this.manager.setLiveAdmin(serverId, normalized.playFabId, inverseAction === 'add');
        rosterState.desired = () =>
          this.persistRoster(inverseAction, serverId, server, normalized, undefined);
      }
      rosterState.revision += 1;
      const mismatch =
        'Database and game may disagree; reconcile the admin roster' +
        (action === 'remove' && !rolledBack ? '; cached admin access remains revoked' : '');
      this.logger?.error(
        {
          event: 'admin_roster_persistence_failed',
          err: error,
          action,
          serverId,
          playFabId: normalized.playFabId,
          rolledBack,
        },
        mismatch,
      );
      return {
        ...this.failureResult(
          action,
          normalized.playFabId,
          serverId,
          server.name,
          `Admin roster persistence failed after RCON success: ${errorMessage(error).replace(/[.!]+$/, '')}. ${mismatch}${rollbackNote}`,
          response.trim(),
        ),
        ...(rolledBack !== undefined ? { rolledBack } : {}),
        ...(options.attachIdentity === true && identityLink !== undefined ? { identityLink } : {}),
      };
    }

    if (action === 'add') this.manager.setLiveAdmin(serverId, normalized.playFabId, true);
    await this.updateActivitySession(action, serverId, server, normalized);

    return {
      serverId,
      serverName: server.name,
      action,
      playFabId: normalized.playFabId,
      ok: true,
      response: response.trim(),
      ...(options.attachIdentity === true && identityLink !== undefined ? { identityLink } : {}),
    };
  }

  private async persistRoster(
    action: AdminMutationAction,
    serverId: string,
    server: AdminServerConnectionLike,
    normalized: NormalizedMutation,
    identityLink: AdminIdentityLinkOutcome | undefined,
  ): Promise<void> {
    if (action === 'remove') {
      await this.roster.remove(serverId, normalized.playFabId);
      return;
    }
    const onlineName = server.getOnlinePlayer?.(normalized.playFabId)?.name;
    const adminName = normalized.adminName ?? optionalTrimmed(onlineName);
    const discordFields = rosterDiscordFields(action, normalized, identityLink);
    await this.roster.upsert({
      playFabId: normalized.playFabId,
      serverId,
      ...(adminName !== undefined ? { adminName } : {}),
      ...discordFields,
      ...(normalized.actor !== undefined ? { addedBy: normalized.actor } : {}),
      addedAt: normalized.now,
      updatedAt: normalized.now,
    });
  }

  private async updateActivitySession(
    action: AdminMutationAction,
    serverId: string,
    server: AdminServerConnectionLike,
    normalized: NormalizedMutation,
  ): Promise<void> {
    try {
      if (action === 'remove') {
        await withPersistenceDeadline(
          this.activity.endSession({
            serverId,
            playFabId: normalized.playFabId,
            endedAt: normalized.now,
          }),
          this.persistenceTimeoutMs,
          'Admin activity close',
        );
        return;
      }
      if (server.config.saveAdminActivity === false) return;
      const online = server.getOnlinePlayer?.(normalized.playFabId);
      if (!online) return;
      await withPersistenceDeadline(
        this.activity.startSession({
          serverId,
          playFabId: normalized.playFabId,
          adminName: normalized.adminName ?? optionalTrimmed(online.name),
          startedAt: normalized.now,
        }),
        this.persistenceTimeoutMs,
        'Admin activity open',
      );
    } catch (error) {
      this.logger?.error(
        { err: error, serverId, playFabId: normalized.playFabId },
        'Failed to update admin activity session after admin mutation',
      );
    }
  }

  private failureResult(
    action: AdminMutationAction,
    playFabId: string,
    serverId: string,
    serverName: string,
    error: string,
    response?: string,
  ): ServerAdminResult {
    return {
      serverId,
      serverName,
      action,
      playFabId,
      ok: false,
      error,
      ...(response !== undefined ? { response } : {}),
    };
  }
}

export { AdminFeatureError };
