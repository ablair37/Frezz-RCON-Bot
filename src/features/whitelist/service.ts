import type { Logger } from 'pino';
import type { AdminIdentity } from '../../db/index.js';
import type { OnlinePlayer, ServerLoginEvent } from '../../servers/index.js';
import { cloneWhitelistEntry, type WhitelistStore } from './store.js';
import {
  WhitelistServerNotFoundError,
  type AddPlayerResult,
  type ClearPlayersResult,
  type EnableResult,
  type EnableWhitelistOptions,
  type EnforcementResult,
  type LoginCheckResult,
  type RemovePlayerResult,
  type ServerWhitelist,
  type ToggleResult,
  type WhitelistEntryRecord,
  type WhitelistRecord,
} from './types.js';
import {
  adminIdentityFromDiscordUser,
  buildKickCommand,
  isKickFailureResponse,
  validateAdminIdentity,
  validatePlayFabId,
} from './validation.js';

export interface WhitelistServerConfig {
  id: string;
  name?: string;
  whitelist?: {
    enabled?: boolean;
    kickOnlineOnEnable?: boolean;
  };
}

/**
 * Minimal ServerManager surface used by the whitelist feature. `refreshServer` is optional so
 * tests and older adapters can omit it; when present it refreshes the live `playerlist`.
 */
export interface WhitelistManager {
  getOnlinePlayers(serverId: string): readonly OnlinePlayer[];
  /** `null` means the live admin list is unknown; callers must not kick on `null`. */
  isLiveAdmin(serverId: string, playFabId: string): boolean | null;
  send(serverId: string, command: string): Promise<string>;
  refreshServer?(serverId: string): Promise<void>;
  on(event: 'login', listener: (payload: ServerLoginEvent) => void): unknown;
  off(event: 'login', listener: (payload: ServerLoginEvent) => void): unknown;
}

export interface WhitelistServiceOptions {
  store: WhitelistStore;
  manager: WhitelistManager;
  servers: readonly WhitelistServerConfig[];
  logger?: Logger;
  clock?: () => Date;
  kickReason?: string;
}

interface ServerDefaults {
  enabled: boolean;
  kickOnlineOnEnable: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Per-server whitelist management and login enforcement.
 *
 * - Storage keys are server **ids**, never server names.
 * - Effective enabled state comes from the stored record when present, else the server config
 *   default (`servers[].whitelist.enabled`, false when absent).
 * - Login handlers catch every failure so one server's DB/RCON error never affects another.
 */
export class WhitelistService {
  private readonly store: WhitelistStore;
  private readonly manager: WhitelistManager;
  private readonly logger: Logger | undefined;
  private readonly clock: () => Date;
  private readonly kickReason: string | undefined;
  private readonly defaultsByServer = new Map<string, ServerDefaults>();
  private started = false;
  private generation = 0;
  private readonly revisions = new Map<string, number>();
  private readonly pendingWrites = new Map<string, Set<Promise<unknown>>>();
  private readonly onLogin: (payload: ServerLoginEvent) => void;

  constructor(options: WhitelistServiceOptions) {
    this.store = options.store;
    this.manager = options.manager;
    this.logger = options.logger?.child({ component: 'WhitelistService' });
    this.clock = options.clock ?? (() => new Date());
    this.kickReason = options.kickReason;

    for (const server of options.servers) {
      this.defaultsByServer.set(server.id, {
        enabled: server.whitelist?.enabled ?? false,
        kickOnlineOnEnable: server.whitelist?.kickOnlineOnEnable ?? true,
      });
    }

    this.onLogin = (payload) => {
      void this.handleLogin(payload).catch((error: unknown) => {
        this.logger?.error(
          { err: error, serverId: payload.serverId },
          'Unexpected whitelist login handler failure',
        );
      });
    };
  }

  /** Subscribes to ServerManager login events. Idempotent. */
  start(): void {
    if (this.started) return;
    this.generation += 1;
    this.started = true;
    this.manager.on('login', this.onLogin);
  }

  /** Unsubscribes from ServerManager login events. */
  stop(): void {
    this.generation += 1;
    if (!this.started) return;
    this.started = false;
    this.manager.off('login', this.onLogin);
  }

  private getDefaults(serverId: string): ServerDefaults {
    const defaults = this.defaultsByServer.get(serverId);
    if (!defaults) {
      throw new WhitelistServerNotFoundError(serverId);
    }
    return defaults;
  }

  /** Invalidate decisions both when a write starts and when its result becomes visible. */
  private async change<T>(serverId: string, operation: () => Promise<T>): Promise<T> {
    const invalidate = () => this.revisions.set(serverId, (this.revisions.get(serverId) ?? 0) + 1);
    invalidate();
    let pending = this.pendingWrites.get(serverId);
    if (!pending) {
      pending = new Set();
      this.pendingWrites.set(serverId, pending);
    }
    const task = (async () => operation())();
    pending.add(task);
    try {
      return await task;
    } finally {
      invalidate();
      pending.delete(task);
    }
  }

  private hasPendingWrites(serverId: string): boolean {
    return (this.pendingWrites.get(serverId)?.size ?? 0) > 0;
  }

  /** Resolves once every write pending on the server right now has settled (success or failure). */
  private async settlePendingWrites(serverId: string): Promise<void> {
    const pending = this.pendingWrites.get(serverId);
    if (pending && pending.size > 0) await Promise.allSettled([...pending]);
  }

  private toView(serverId: string, record: WhitelistRecord | null): ServerWhitelist {
    if (!record) {
      return {
        serverId,
        enabled: this.getDefaults(serverId).enabled,
        players: [],
        updatedAt: null,
      };
    }
    return {
      serverId,
      enabled: record.enabled,
      players: record.players.map(cloneWhitelistEntry),
      updatedAt: new Date(record.updatedAt.getTime()),
    };
  }

  /** Effective enabled state for a server: stored record if present, else config default. */
  async isEnabled(serverId: string): Promise<boolean> {
    const defaults = this.getDefaults(serverId);
    const record = await this.store.get(serverId);
    return record ? record.enabled : defaults.enabled;
  }

  /** Returns the server whitelist view, including config defaults when no record exists yet. */
  async getWhitelist(serverId: string): Promise<ServerWhitelist> {
    this.getDefaults(serverId);
    const record = await this.store.get(serverId);
    return this.toView(serverId, record);
  }

  async addPlayer(
    serverId: string,
    playFabId: string,
    addedBy?: AdminIdentity,
  ): Promise<AddPlayerResult> {
    const defaults = this.getDefaults(serverId);
    const id = validatePlayFabId(playFabId);
    const actor = addedBy ? validateAdminIdentity(addedBy) : undefined;
    const now = this.clock();
    const entry: WhitelistEntryRecord = {
      playFabId: id,
      addedAt: now,
      ...(actor ? { addedBy: actor } : {}),
    };
    const { record, added } = await this.change(serverId, () =>
      this.store.add(serverId, entry, {
        now,
        initialEnabled: defaults.enabled,
      }),
    );
    this.logger?.info({ serverId, playFabId: id, added }, 'Whitelist add');
    return { added, playFabId: id, whitelist: this.toView(serverId, record) };
  }

  /** Convenience wrapper for Discord command actors; stores the snowflake only in `discordId`. */
  async addPlayerFromDiscord(
    serverId: string,
    playFabId: string,
    user: { id: string; username?: string | null },
  ): Promise<AddPlayerResult> {
    return this.addPlayer(serverId, playFabId, adminIdentityFromDiscordUser(user));
  }

  async removePlayer(serverId: string, playFabId: string): Promise<RemovePlayerResult> {
    this.getDefaults(serverId);
    const id = validatePlayFabId(playFabId);
    const now = this.clock();
    const { record, removed } = await this.change(serverId, () =>
      this.store.remove(serverId, id, now),
    );
    this.logger?.info({ serverId, playFabId: id, removed }, 'Whitelist remove');
    return { removed, playFabId: id, whitelist: this.toView(serverId, record) };
  }

  async clearPlayers(serverId: string): Promise<ClearPlayersResult> {
    this.getDefaults(serverId);
    const now = this.clock();
    const { record, removed } = await this.change(serverId, () => this.store.clear(serverId, now));
    this.logger?.info({ serverId, removed }, 'Whitelist clear');
    return { removed, whitelist: this.toView(serverId, record) };
  }

  /** Enables the whitelist, optionally kicking currently online non-whitelisted players. */
  async enableServer(
    serverId: string,
    options: EnableWhitelistOptions = {},
  ): Promise<EnableResult> {
    return this.enableAtGeneration(serverId, options, this.generation);
  }

  private async enableAtGeneration(
    serverId: string,
    options: EnableWhitelistOptions,
    generation: number,
  ): Promise<EnableResult> {
    const defaults = this.getDefaults(serverId);
    const record = await this.change(serverId, () =>
      this.store.setEnabled(serverId, true, this.clock()),
    );
    const whitelist = this.toView(serverId, record);
    const shouldKick = options.kickOnline ?? defaults.kickOnlineOnEnable;
    let enforcement: EnforcementResult | null = null;
    if (shouldKick) {
      try {
        enforcement = await this.enforceAtGeneration(serverId, generation);
      } catch (error) {
        this.logger?.error(
          { err: error, serverId },
          'Whitelist enable-time enforcement failed; whitelist remains enabled',
        );
      }
    }
    this.logger?.info({ serverId, kickOnline: shouldKick }, 'Whitelist enabled');
    return { whitelist, enforcement };
  }

  /** Disables the whitelist for one server. */
  async disableServer(serverId: string): Promise<ServerWhitelist> {
    this.getDefaults(serverId);
    const record = await this.change(serverId, () =>
      this.store.setEnabled(serverId, false, this.clock()),
    );
    this.logger?.info({ serverId }, 'Whitelist disabled');
    return this.toView(serverId, record);
  }

  async setEnabled(
    serverId: string,
    enabled: boolean,
    options: EnableWhitelistOptions = {},
  ): Promise<EnableResult> {
    if (enabled) {
      return this.enableServer(serverId, options);
    }
    return { whitelist: await this.disableServer(serverId), enforcement: null };
  }

  async toggleServer(
    serverId: string,
    options: EnableWhitelistOptions = {},
  ): Promise<ToggleResult> {
    const generation = this.generation;
    const next = !(await this.isEnabled(serverId));
    if (next) {
      const result = await this.enableAtGeneration(serverId, options, generation);
      return { enabled: true, ...result };
    }
    const whitelist = await this.disableServer(serverId);
    return { enabled: false, whitelist, enforcement: null };
  }

  /**
   * Queries the live playerlist and kicks every online non-whitelisted, non-admin player.
   * Does nothing when the whitelist is disabled. Each player kick is isolated: one failure is
   * recorded and never stops the rest.
   */
  async enforceOnline(serverId: string): Promise<EnforcementResult> {
    return this.enforceAtGeneration(serverId, this.generation);
  }

  private async enforceAtGeneration(
    serverId: string,
    generation: number,
  ): Promise<EnforcementResult> {
    this.getDefaults(serverId);
    if (generation !== this.generation) return { serverId, checked: 0, kicked: [], failed: [] };
    const state = await this.getWhitelist(serverId);
    if (!state.enabled) {
      return { serverId, checked: 0, kicked: [], failed: [] };
    }

    if (this.manager.refreshServer) {
      try {
        await this.manager.refreshServer(serverId);
      } catch (error) {
        this.logger?.warn(
          { err: error, serverId },
          'Failed to refresh live playerlist before whitelist enforcement',
        );
      }
    }

    const online = this.manager.getOnlinePlayers(serverId).map((player) => ({
      ...player,
      joinedAt: new Date(player.joinedAt),
    }));
    const kicked: string[] = [];
    const failed: EnforcementResult['failed'] = [];
    let checked = 0;

    for (const player of online) {
      if (generation !== this.generation) break;
      const result = await this.checkPlayer(serverId, player, generation);
      checked += 1;
      if (result.action === 'kicked') kicked.push(result.playFabId);
      else if (result.action === 'failed')
        failed.push({ playFabId: result.playFabId, error: result.error });
      else if (result.action === 'admin-unknown')
        failed.push({ playFabId: result.playFabId, error: 'admin status unknown' });
    }

    this.logger?.info(
      { serverId, checked, kicked: kicked.length, failed: failed.length },
      'Whitelist online enforcement complete',
    );
    return { serverId, checked, kicked, failed };
  }

  /** Handles a ServerManager `login` event. Never throws: failures allow the player (fail open). */
  async handleLogin(payload: ServerLoginEvent): Promise<LoginCheckResult> {
    if (payload.event.action !== 'in') {
      return { action: 'ignored' };
    }
    return this.checkPlayer(
      payload.serverId,
      { ...payload.player, joinedAt: new Date(payload.player.joinedAt) },
      this.generation,
      { waitForWrites: true },
    );
  }

  /**
   * `waitForWrites` (login checks) makes a retry wait for the server's pending writes to settle,
   * so a slow write cannot use up the retries and skip the check. Batch enforcement keeps
   * immediate retries so an admin command never blocks on a held write.
   */
  private async checkPlayer(
    serverId: string,
    player: OnlinePlayer,
    generation: number,
    { waitForWrites = false }: { waitForWrites?: boolean } = {},
    retries = 2,
  ): Promise<LoginCheckResult> {
    const rawId = player.playFabId;
    const revision = this.revisions.get(serverId) ?? 0;

    let state: ServerWhitelist;
    try {
      state = await this.getWhitelist(serverId);
    } catch (error) {
      const message = errorMessage(error);
      this.logger?.error(
        { err: error, serverId },
        'Whitelist enabled check failed; allowing login',
      );
      return { action: 'failed', playFabId: rawId, error: message };
    }
    if (generation !== this.generation) return { action: 'ignored' };
    if (revision !== (this.revisions.get(serverId) ?? 0) || this.hasPendingWrites(serverId)) {
      if (retries <= 0) return { action: 'ignored' };
      if (waitForWrites) {
        await this.settlePendingWrites(serverId);
        if (generation !== this.generation) return { action: 'ignored' };
      }
      return this.checkPlayer(serverId, player, generation, { waitForWrites }, retries - 1);
    }
    if (!state.enabled) {
      return { action: 'disabled' };
    }

    let playFabId: string;
    try {
      playFabId = validatePlayFabId(rawId);
    } catch (error) {
      const message = errorMessage(error);
      this.logger?.warn({ serverId, playFabId: rawId }, 'Whitelist skipped invalid player ID');
      return { action: 'failed', playFabId: rawId, error: message };
    }

    try {
      if (state.players.some((entry) => entry.playFabId === playFabId)) {
        return { action: 'whitelisted', playFabId };
      }
      const adminStatus = this.manager.isLiveAdmin(serverId, playFabId);
      if (adminStatus === true) {
        return { action: 'admin', playFabId };
      }
      if (adminStatus === null) {
        this.logger?.warn(
          { serverId, playFabId },
          'Whitelist skipped login kick because live admin status is unknown',
        );
        return { action: 'admin-unknown', playFabId };
      }
      const current = this.manager
        .getOnlinePlayers(serverId)
        .find((entry) => entry.playFabId.toUpperCase() === playFabId);
      if (!current || current.joinedAt.getTime() !== player.joinedAt.getTime())
        return { action: 'ignored' };
      // No asynchronous gap between the last state/session check and dispatch.
      await this.sendKick(serverId, playFabId);
      this.logger?.info({ serverId, playFabId }, 'Kicked non-whitelisted player on login');
      return { action: 'kicked', playFabId };
    } catch (error) {
      const message = errorMessage(error);
      this.logger?.error(
        { err: error, serverId, playFabId },
        'Whitelist login enforcement failed; allowing player',
      );
      return { action: 'failed', playFabId, error: message };
    }
  }

  private async sendKick(serverId: string, playFabId: string): Promise<void> {
    const command = buildKickCommand(playFabId, this.kickReason);
    const response = await this.manager.send(serverId, command);
    if (isKickFailureResponse(response)) {
      throw new Error(`kick command failed: ${response.trim()}`);
    }
  }
}
