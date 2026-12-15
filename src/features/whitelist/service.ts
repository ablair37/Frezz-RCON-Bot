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
    this.started = true;
    this.manager.on('login', this.onLogin);
  }

  /** Unsubscribes from ServerManager login events. */
  stop(): void {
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
    const { record, added } = await this.store.add(serverId, entry, {
      now,
      initialEnabled: defaults.enabled,
    });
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
    const { record, removed } = await this.store.remove(serverId, id, now);
    this.logger?.info({ serverId, playFabId: id, removed }, 'Whitelist remove');
    return { removed, playFabId: id, whitelist: this.toView(serverId, record) };
  }

  async clearPlayers(serverId: string): Promise<ClearPlayersResult> {
    this.getDefaults(serverId);
    const now = this.clock();
    const { record, removed } = await this.store.clear(serverId, now);
    this.logger?.info({ serverId, removed }, 'Whitelist clear');
    return { removed, whitelist: this.toView(serverId, record) };
  }

  /** Enables the whitelist, optionally kicking currently online non-whitelisted players. */
  async enableServer(
    serverId: string,
    options: EnableWhitelistOptions = {},
  ): Promise<EnableResult> {
    const defaults = this.getDefaults(serverId);
    const record = await this.store.setEnabled(serverId, true, this.clock());
    const whitelist = this.toView(serverId, record);
    const shouldKick = options.kickOnline ?? defaults.kickOnlineOnEnable;
    let enforcement: EnforcementResult | null = null;
    if (shouldKick) {
      try {
        enforcement = await this.enforceOnline(serverId);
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
    const record = await this.store.setEnabled(serverId, false, this.clock());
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
    const next = !(await this.isEnabled(serverId));
    if (next) {
      const result = await this.enableServer(serverId, options);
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
    this.getDefaults(serverId);
    const state = await this.getWhitelist(serverId);
    if (!state.enabled) {
      return { serverId, checked: 0, kicked: [], failed: [] };
    }

    const whitelisted = new Set(state.players.map((entry) => entry.playFabId));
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

    const online = [...this.manager.getOnlinePlayers(serverId)];
    const kicked: string[] = [];
    const failed: EnforcementResult['failed'] = [];

    for (const player of online) {
      let id: string;
      try {
        id = validatePlayFabId(player.playFabId);
      } catch (error) {
        failed.push({ playFabId: player.playFabId, error: errorMessage(error) });
        continue;
      }
      if (whitelisted.has(id)) continue;
      const adminStatus = this.manager.isLiveAdmin(serverId, id);
      if (adminStatus === true) continue;
      if (adminStatus === null) {
        this.logger?.warn(
          { serverId, playFabId: id },
          'Skipped whitelist kick because live admin status is unknown',
        );
        failed.push({ playFabId: id, error: 'admin status unknown' });
        continue;
      }
      try {
        await this.sendKick(serverId, id);
        kicked.push(id);
      } catch (error) {
        const message = errorMessage(error);
        this.logger?.error(
          { err: error, serverId, playFabId: id },
          'Failed to kick non-whitelisted online player',
        );
        failed.push({ playFabId: id, error: message });
      }
    }

    this.logger?.info(
      { serverId, checked: online.length, kicked: kicked.length, failed: failed.length },
      'Whitelist online enforcement complete',
    );
    return { serverId, checked: online.length, kicked, failed };
  }

  /** Handles a ServerManager `login` event. Never throws: failures allow the player (fail open). */
  async handleLogin(payload: ServerLoginEvent): Promise<LoginCheckResult> {
    if (payload.event.action !== 'in') {
      return { action: 'ignored' };
    }
    const { serverId } = payload;
    const rawId = payload.player.playFabId;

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
