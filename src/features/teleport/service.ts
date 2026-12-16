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
  private readonly mapRevisions = new Map<string, number>();
  private readonly refreshInFlight = new Map<
    string,
    { revision: number; promise: Promise<string | null> }
  >();
  private disabled = false;

  private invalidateMap(serverId: string): number {
    const revision = (this.mapRevisions.get(serverId) ?? 0) + 1;
    this.mapRevisions.set(serverId, revision);
    this.trackedMaps.delete(serverId);
    this.staleServers.add(serverId);
    this.refreshInFlight.delete(serverId);
    return revision;
  }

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

  /** Disables teleport execution when startup initialization fails so the rest of the bot can run. */
  disable(): void {
    this.disabled = true;
    for (const serverId of this.mapRevisions.keys()) {
      this.invalidateMap(serverId);
    }
  }

  /** Whether this service has been disabled (e.g. due to failed DB initialization). */
  isDisabled(): boolean {
    return this.disabled;
  }

  /** Returns true when `serverId` is configured with `teleportSystem: true` and the service is active. */
  isEnabledOnServer(serverId: string): boolean {
    if (this.disabled) {
      return false;
    }
    return this.serverFlags.get(serverId) === true;
  }

  /** Current map-cache revision for `serverId`; increments on every invalidation/refresh. */
  getMapRevision(serverId: string): number {
    return this.mapRevisions.get(serverId) ?? 0;
  }

  /** Currently cached fresh map for `serverId`, or `null` if unknown/stale. */
  getCachedMap(serverId: string): string | null {
    if (this.staleServers.has(serverId)) {
      return null;
    }
    return this.trackedMaps.get(serverId) ?? null;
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
        this.invalidateMap(serverId);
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
      // A connection event may carry the previous connection's cached map.
      this.invalidateMap(serverId);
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
      for (const serverId of this.mapRevisions.keys()) this.invalidateMap(serverId);
    };
  }

  /**
   * Refreshes the current map directly from a successful RCON `info` response.
   * Never caches failures: on error or missing map, clears the cached map and returns `null`.
   */
  refreshCurrentMap(
    serverId: string,
    manager: TeleportServerManager | undefined = this.manager,
  ): Promise<string | null> {
    const revision = this.invalidateMap(serverId);
    if (!manager || manager.getServerState(serverId)?.connected === false) {
      return Promise.resolve(null);
    }

    const promise = (async (): Promise<string | null> => {
      try {
        // refreshServer absorbs query failures and can retain an old map. Only a
        // successful info response from this connection establishes freshness.
        const infoRaw = await manager.send(serverId, 'info');
        if (
          this.mapRevisions.get(serverId) !== revision ||
          manager.getServerState(serverId)?.connected === false
        ) {
          return null;
        }
        const map = parseServerInfo(infoRaw).map?.trim();
        if (map) {
          this.trackedMaps.set(serverId, map);
          this.staleServers.delete(serverId);
          return map;
        }
      } catch (error) {
        this.logger?.warn({ err: error, serverId }, 'Failed to query current map via RCON');
      } finally {
        if (this.refreshInFlight.get(serverId)?.revision === revision) {
          this.refreshInFlight.delete(serverId);
        }
      }
      return null;
    })();

    this.refreshInFlight.set(serverId, { revision, promise });
    return promise;
  }

  /**
   * Returns the server's current map, refreshing on demand if stale or unknown.
   * Concurrent lookups share one in-flight refresh per server.
   * Returns `null` when disconnected or when the map cannot be determined.
   */
  async getCurrentMap(serverId: string): Promise<string | null> {
    if (!this.manager) {
      return null;
    }

    const state = this.manager.getServerState(serverId);
    if (state && !state.connected) {
      this.invalidateMap(serverId);
      return null;
    }

    if (!this.staleServers.has(serverId)) {
      const cached = this.trackedMaps.get(serverId);
      if (cached) {
        return cached;
      }
    }

    const inFlight = this.refreshInFlight.get(serverId);
    if (inFlight && inFlight.revision === this.mapRevisions.get(serverId)) {
      return inFlight.promise;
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
    if (this.disabled) {
      throw new TeleportDisabledError('Teleport system is currently unavailable.');
    }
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
