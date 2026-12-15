import type { Logger } from 'pino';
import type { Coordinates } from '../../db/index.js';
import { parseServerInfo } from '../../rcon/index.js';
import type {
  OnlinePlayer,
  ServerLiveState,
  ServerMatchStateEvent,
  ServerStateChangeEvent,
} from '../../servers/index.js';
import type { TeleportStore } from './store.js';
import {
  TeleportDisabledError,
  TeleportValidationError,
  type CreateTeleportInput,
  type TeleportExecutionResult,
  type TeleportLocationRecord,
  type TeleportPlayerResolution,
  type TeleportWithResult,
  type UpdateTeleportInput,
} from './types.js';
import {
  buildTeleportCommand,
  isTeleportFailureResponse,
  normalizePlayFabId,
} from './validation.js';

export interface TeleportServerConfig {
  id: string;
  name?: string;
  teleportSystem: boolean;
}

export interface TeleportServerManager {
  send(serverId: string, command: string): Promise<string>;
  getServerState(
    serverId: string,
  ): Pick<ServerLiveState, 'connected' | 'map' | 'players'> | undefined;
  getOnlinePlayers(serverId: string): OnlinePlayer[];
  isLiveAdmin(serverId: string, playFabId: string): boolean | null;
  refreshServer?(serverId: string): Promise<void>;
  on?(event: 'matchstate', listener: (payload: ServerMatchStateEvent) => void): unknown;
  on?(event: 'stateChange', listener: (payload: ServerStateChangeEvent) => void): unknown;
  off?(event: 'matchstate', listener: (payload: ServerMatchStateEvent) => void): unknown;
  off?(event: 'stateChange', listener: (payload: ServerStateChangeEvent) => void): unknown;
}

export interface TeleportServiceOptions {
  store: TeleportStore;
  manager?: TeleportServerManager;
  servers?: readonly TeleportServerConfig[];
  logger?: Logger;
  now?: () => Date;
}

enum PlayerMatchRank {
  ExactId = 0,
  ExactName = 1,
  NamePrefix = 2,
  IdPrefix = 3,
  NameContains = 4,
}

/**
 * Coordinates teleport location storage, live per-server current-map tracking,
 * online player resolution, and RCON teleport execution.
 */
export class TeleportService {
  private readonly store: TeleportStore;
  private readonly manager: TeleportServerManager | undefined;
  private readonly logger: Logger | undefined;
  private readonly now: () => Date;
  private readonly serverFlags = new Map<string, boolean>();
  private readonly serversConfigured: boolean;
  private readonly trackedMaps = new Map<string, string>();
  private readonly staleServers = new Set<string>();

  constructor(options: TeleportServiceOptions) {
    this.store = options.store;
    this.manager = options.manager;
    this.logger = options.logger?.child({ component: 'TeleportService' });
    this.now = options.now ?? (() => new Date());
    this.serversConfigured = options.servers !== undefined;

    if (options.servers) {
      for (const server of options.servers) {
        this.serverFlags.set(server.id, server.teleportSystem);
      }
    }
  }

  /** Whether an explicit server configuration list was supplied to this service. */
  hasConfiguredServers(): boolean {
    return this.serversConfigured;
  }

  /** Returns true when `serverId` is configured with `teleportSystem: true`. */
  isEnabledOnServer(serverId: string): boolean {
    return this.serverFlags.get(serverId) === true;
  }

  /** Server IDs with `teleportSystem: true`. */
  getEnabledServerIds(): string[] {
    const enabled: string[] = [];
    for (const [serverId, isEnabled] of this.serverFlags) {
      if (isEnabled) {
        enabled.push(serverId);
      }
    }
    return enabled;
  }

  /**
   * Subscribes to `matchstate` and `stateChange` events so current-map caches stay fresh across
   * match transitions and disconnects. Returns an idempotent detach function.
   */
  attach(manager: TeleportServerManager | undefined = this.manager): () => void {
    if (!manager?.on) {
      return () => undefined;
    }

    const onMatchState = (payload: ServerMatchStateEvent): void => {
      const { serverId } = payload;
      const state = payload.event.state;
      if (state === 'leaving_map') {
        this.trackedMaps.delete(serverId);
        this.staleServers.add(serverId);
        return;
      }
      if (state === 'in_progress' || state === 'waiting_to_start') {
        this.staleServers.add(serverId);
        void this.refreshCurrentMap(serverId, manager).catch((error: unknown) => {
          this.logger?.warn(
            { err: error instanceof Error ? error : new Error(String(error)), serverId },
            'Failed to refresh map on matchstate change',
          );
        });
      }
    };

    const onStateChange = (payload: ServerStateChangeEvent): void => {
      const { serverId } = payload;
      if (!payload.connected) {
        this.trackedMaps.delete(serverId);
        this.staleServers.add(serverId);
        return;
      }
      const map = payload.state.map?.trim();
      if (map) {
        this.trackedMaps.set(serverId, map);
        this.staleServers.delete(serverId);
      } else {
        this.staleServers.add(serverId);
      }
    };

    manager.on('matchstate', onMatchState);
    manager.on('stateChange', onStateChange);

    let detached = false;
    return () => {
      if (detached) {
        return;
      }
      detached = true;
      manager.off?.('matchstate', onMatchState);
      manager.off?.('stateChange', onStateChange);
    };
  }

  /**
   * Refreshes the current map from the server manager (`refreshServer` or RCON `info`).
   * Never caches failures: on error or missing map, clears the cached map and returns `null`.
   */
  async refreshCurrentMap(
    serverId: string,
    manager: TeleportServerManager | undefined = this.manager,
  ): Promise<string | null> {
    if (!manager) {
      this.trackedMaps.delete(serverId);
      return null;
    }

    const initialState = manager.getServerState(serverId);
    if (initialState && !initialState.connected) {
      this.trackedMaps.delete(serverId);
      this.staleServers.add(serverId);
      return null;
    }

    try {
      if (manager.refreshServer) {
        await manager.refreshServer(serverId);
        const refreshedMap = manager.getServerState(serverId)?.map?.trim();
        if (refreshedMap) {
          this.trackedMaps.set(serverId, refreshedMap);
          this.staleServers.delete(serverId);
          return refreshedMap;
        }
      }

      const infoRaw = await manager.send(serverId, 'info');
      const parsed = parseServerInfo(infoRaw);
      const map = parsed.map?.trim();
      if (map) {
        this.trackedMaps.set(serverId, map);
        this.staleServers.delete(serverId);
        return map;
      }
    } catch (error) {
      this.logger?.warn(
        { err: error instanceof Error ? error : new Error(String(error)), serverId },
        'Failed to query current map via RCON',
      );
    }

    this.trackedMaps.delete(serverId);
    this.staleServers.add(serverId);
    return null;
  }

  /**
   * Returns the server's current map, refreshing on demand if stale or unknown.
   * Returns `null` when disconnected or when the map cannot be determined.
   */
  async getCurrentMap(serverId: string): Promise<string | null> {
    if (!this.manager) {
      return null;
    }

    const state = this.manager.getServerState(serverId);
    if (state && !state.connected) {
      this.trackedMaps.delete(serverId);
      this.staleServers.add(serverId);
      return null;
    }

    if (!this.staleServers.has(serverId)) {
      const liveMap = state?.map?.trim();
      if (liveMap) {
        this.trackedMaps.set(serverId, liveMap);
        return liveMap;
      }
      const cached = this.trackedMaps.get(serverId);
      if (cached) {
        return cached;
      }
    }

    return this.refreshCurrentMap(serverId);
  }

  /** Resolves an online player by exact ID, exact name, prefix, or substring without guessing. */
  resolveOnlinePlayer(serverId: string, query: string): TeleportPlayerResolution {
    if (!this.manager) {
      return { kind: 'not_found' };
    }
    const trimmed = query.trim();
    if (!trimmed) {
      return { kind: 'not_found' };
    }
    const q = trimmed.toLowerCase();
    const players = this.manager.getOnlinePlayers(serverId);
    if (players.length === 0) {
      return { kind: 'not_found' };
    }

    const exactId = players.find((p) => p.playFabId.toLowerCase() === q);
    if (exactId) {
      return { kind: 'found', player: exactId };
    }

    const exactNames = players.filter((p) => p.name.toLowerCase() === q);
    if (exactNames.length === 1 && exactNames[0]) {
      return { kind: 'found', player: exactNames[0] };
    }
    if (exactNames.length > 1) {
      return { kind: 'ambiguous', candidates: sortPlayers(exactNames) };
    }

    const buckets = new Map<PlayerMatchRank, OnlinePlayer[]>();
    for (const player of players) {
      const nameLower = player.name.toLowerCase();
      const idLower = player.playFabId.toLowerCase();
      let rank: PlayerMatchRank | undefined;
      if (nameLower.startsWith(q)) {
        rank = PlayerMatchRank.NamePrefix;
      } else if (idLower.startsWith(q)) {
        rank = PlayerMatchRank.IdPrefix;
      } else if (nameLower.includes(q)) {
        rank = PlayerMatchRank.NameContains;
      }
      if (rank !== undefined) {
        const list = buckets.get(rank) ?? [];
        list.push(player);
        buckets.set(rank, list);
      }
    }

    for (const rank of [
      PlayerMatchRank.NamePrefix,
      PlayerMatchRank.IdPrefix,
      PlayerMatchRank.NameContains,
    ]) {
      const matches = buckets.get(rank);
      if (!matches || matches.length === 0) {
        continue;
      }
      if (matches.length === 1 && matches[0]) {
        return { kind: 'found', player: matches[0] };
      }
      return { kind: 'ambiguous', candidates: sortPlayers(matches) };
    }

    return { kind: 'not_found' };
  }

  /** Sends a validated `teleportplayer` RCON command to `serverId` and checks the reply. */
  async teleportPlayer(
    serverId: string,
    playFabId: string,
    coords: Coordinates,
  ): Promise<TeleportExecutionResult> {
    if (!this.isEnabledOnServer(serverId)) {
      throw new TeleportDisabledError(`Teleport system is disabled on server "${serverId}".`);
    }
    if (!this.manager) {
      throw new TeleportDisabledError('Server manager is not configured.');
    }

    const command = buildTeleportCommand(playFabId, coords);
    try {
      const response = await this.manager.send(serverId, command);
      if (isTeleportFailureResponse(response)) {
        const reason = response.trim() || 'RCON reported teleport failure.';
        return { ok: false, command, error: reason, response };
      }
      return { ok: true, command, response };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, command, error: message };
    }
  }

  /**
   * Teleports both the admin and target player sequentially to `coords`, awaiting both RCON calls
   * and reporting exact per-player outcomes.
   */
  async teleportWith(
    serverId: string,
    adminPlayFabId: string,
    targetPlayFabId: string,
    coords: Coordinates,
  ): Promise<TeleportWithResult> {
    const cleanAdminId = normalizePlayFabId(adminPlayFabId);
    const cleanTargetId = normalizePlayFabId(targetPlayFabId);
    if (cleanAdminId === cleanTargetId) {
      throw new TeleportValidationError('Cannot teleport yourself with yourself.');
    }

    const admin = await this.teleportPlayer(serverId, cleanAdminId, coords);
    const target = await this.teleportPlayer(serverId, cleanTargetId, coords);
    return {
      ok: admin.ok && target.ok,
      admin,
      target,
    };
  }

  listMaps(): Promise<string[]> {
    return this.store.listMaps();
  }

  listLocations(map: string): Promise<TeleportLocationRecord[]> {
    return this.store.listByMap(map);
  }

  getLocation(map: string, name: string): Promise<TeleportLocationRecord | null> {
    return this.store.findByName(map, name);
  }

  findLocation(map: string, query: string): Promise<TeleportLocationRecord | null> {
    return this.store.findByNameOrAlias(map, query);
  }

  addLocation(input: CreateTeleportInput): Promise<TeleportLocationRecord> {
    return this.store.create(input, this.now());
  }

  editLocation(
    map: string,
    currentName: string,
    patch: UpdateTeleportInput,
  ): Promise<TeleportLocationRecord> {
    return this.store.update(map, currentName, patch, this.now());
  }

  removeLocation(map: string, name: string): Promise<TeleportLocationRecord | null> {
    return this.store.remove(map, name);
  }
}

function sortPlayers(players: readonly OnlinePlayer[]): OnlinePlayer[] {
  return [...players].sort(
    (a, b) => a.name.localeCompare(b.name) || a.playFabId.localeCompare(b.playFabId),
  );
}
