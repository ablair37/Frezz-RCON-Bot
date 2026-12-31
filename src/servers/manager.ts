import { EventEmitter } from 'node:events';
import type { Logger } from 'pino';
import type { SendOptions } from '../rcon/index.js';
import { ServerConnection } from './connection.js';
import type {
  FoundOnlinePlayer,
  OnlinePlayer,
  ServerLiveState,
  ServerManagerEvents,
  ServerManagerOptions,
} from './types.js';

function deriveFallbackPingRoles(
  serverId: string,
  discordRoles: ServerManagerOptions['discordRoles'],
): string[] {
  if (!discordRoles || discordRoles.length === 0) {
    return [];
  }
  const roleIds = new Set<string>();
  for (const role of discordRoles) {
    if (!role.receiveMentions) continue;
    if (role.servers && !role.servers.includes(serverId)) continue;
    for (const id of role.ids) {
      roleIds.add(id);
    }
  }
  return [...roleIds];
}

/**
 * Coordinates one isolated `ServerConnection` per configured Mordhau server.
 *
 * - Each server owns its own RCON client, queue, live state, refresh loop, and down-alert timer.
 * - One server's connection or command failure never affects any other server.
 * - Re-emits strongly typed per-server events across all managed servers.
 */
export class ServerManager extends EventEmitter<ServerManagerEvents> {
  private readonly servers = new Map<string, ServerConnection>();
  private readonly logger: Logger | undefined;
  private started = false;

  constructor(options: ServerManagerOptions) {
    super();
    this.logger = options.logger?.child({ component: 'ServerManager' });

    for (const serverConfig of options.servers) {
      if (this.servers.has(serverConfig.id)) {
        throw new Error(`Duplicate server id "${serverConfig.id}" in ServerManager`);
      }

      const fallbackPingRoleIds = deriveFallbackPingRoles(serverConfig.id, options.discordRoles);
      const connection = new ServerConnection({
        config: serverConfig,
        fallbackPingRoleIds,
        logger: options.logger,
        clientFactory: options.clientFactory,
        timers: options.timers,
        refreshIntervalMs: options.refreshIntervalMs,
        adminRefreshRetryMs: options.adminRefreshRetryMs,
        adminListMultiPacket: options.adminListMultiPacket,
        adminListMaxSinglePacketBytes: options.adminListMaxSinglePacketBytes,
        adminStaleAlertFailures: options.adminStaleAlertFailures,
        adminStaleAlertAfterMs: options.adminStaleAlertAfterMs,
        adminErrorLogIntervalMs: options.adminErrorLogIntervalMs,
        keepaliveEnabled: options.keepaliveEnabled,
        rconOptions: options.rconOptions,
      });

      this.wireForwarding(connection);
      this.servers.set(serverConfig.id, connection);
    }
  }

  /** Starts all configured servers concurrently. Failures on one server never block others. */
  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    this.logger?.info({ count: this.servers.size }, 'Starting ServerManager');
    await Promise.allSettled([...this.servers.values()].map((conn) => conn.start()));
  }

  /** Stops all managed servers concurrently, clearing all timers and closing every RCON client. */
  async stop(): Promise<void> {
    this.started = false;
    this.logger?.info({ count: this.servers.size }, 'Stopping ServerManager');
    await Promise.allSettled([...this.servers.values()].map((conn) => conn.stop()));
  }

  /** Returns the `ServerConnection` for a server ID, or `undefined` if unknown. */
  getServer(serverId: string): ServerConnection | undefined {
    return this.servers.get(serverId);
  }

  /** Returns all managed `ServerConnection` instances in config order. */
  getAllServers(): ServerConnection[] {
    return [...this.servers.values()];
  }

  /** Returns the live state snapshot for a server ID, or `undefined` if unknown. */
  getServerState(serverId: string): ServerLiveState | undefined {
    return this.servers.get(serverId)?.getState();
  }

  /** Returns online players on a specific server (empty array if server unknown). */
  getOnlinePlayers(serverId: string): OnlinePlayer[] {
    return this.servers.get(serverId)?.getOnlinePlayers() ?? [];
  }

  /**
   * Refreshes live state (`info`, `playerlist`, `adminlist`) for one server.
   * Resolves without doing anything for an unknown or disconnected server.
   */
  async refreshServer(serverId: string): Promise<void> {
    await this.servers.get(serverId)?.refreshState();
  }

  /** Finds a player by PlayFab ID across all managed servers. Returns the first match or `null`. */
  findOnlinePlayer(playFabId: string): FoundOnlinePlayer | null {
    for (const server of this.servers.values()) {
      const player = server.getOnlinePlayer(playFabId);
      if (player) {
        return {
          serverId: server.id,
          serverName: server.name,
          player,
        };
      }
    }
    return null;
  }

  /** Finds every server where a player with `playFabId` is currently tracked as online. */
  findOnlinePlayerAll(playFabId: string): FoundOnlinePlayer[] {
    const matches: FoundOnlinePlayer[] = [];
    for (const server of this.servers.values()) {
      const player = server.getOnlinePlayer(playFabId);
      if (player) {
        matches.push({
          serverId: server.id,
          serverName: server.name,
          player,
        });
      }
    }
    return matches;
  }

  /**
   * Checks whether `playFabId` is in the live admin list of `serverId`.
   * Returns `null` when the server is unknown, disconnected, or its admin list has not
   * yet been refreshed on the current connection.
   */
  isLiveAdmin(serverId: string, playFabId: string): boolean | null {
    const server = this.servers.get(serverId);
    return server ? server.isLiveAdmin(playFabId) : null;
  }

  /**
   * Applies a verified RCON admin mutation to `serverId`'s live admin cache.
   * Returns false when the server id is unknown.
   */
  setLiveAdmin(serverId: string, playFabId: string, isAdmin: boolean): boolean {
    const server = this.servers.get(serverId);
    if (!server) {
      return false;
    }
    server.setLiveAdmin(playFabId, isAdmin);
    return true;
  }

  /** Sends an RCON command to a specific server. Rejects if the server ID is unknown. */
  send(serverId: string, command: string, options?: SendOptions): Promise<string> {
    const server = this.servers.get(serverId);
    if (!server) {
      return Promise.reject(new Error(`Unknown server "${serverId}"`));
    }
    return server.send(command, options);
  }

  private wireForwarding(connection: ServerConnection): void {
    connection.on('chat', (payload) => this.emitSafe('chat', payload));
    connection.on('login', (payload) => this.emitSafe('login', payload));
    connection.on('logout', (payload) => this.emitSafe('logout', payload));
    connection.on('punishment', (payload) => this.emitSafe('punishment', payload));
    connection.on('actorlessPunishment', (payload) =>
      this.emitSafe('actorlessPunishment', payload),
    );
    connection.on('matchstate', (payload) => this.emitSafe('matchstate', payload));
    connection.on('killfeed', (payload) => this.emitSafe('killfeed', payload));
    connection.on('rawBroadcast', (payload) => this.emitSafe('rawBroadcast', payload));
    connection.on('stateChange', (payload) => this.emitSafe('stateChange', payload));
    connection.on('adminListDiff', (payload) => this.emitSafe('adminListDiff', payload));
    connection.on('adminListStale', (payload) => this.emitSafe('adminListStale', payload));
    connection.on('adminListRecovered', (payload) => this.emitSafe('adminListRecovered', payload));
    connection.on('serverDown', (payload) => this.emitSafe('serverDown', payload));
    connection.on('serverUp', (payload) => this.emitSafe('serverUp', payload));
    connection.on('error', (payload) => this.emitErrorSafe(payload));
  }

  private emitSafe<K extends Exclude<keyof ServerManagerEvents, 'error'>>(
    event: K,
    ...args: ServerManagerEvents[K]
  ): void {
    const listeners = this.rawListeners(event);
    for (const listener of listeners) {
      try {
        (listener as (...a: ServerManagerEvents[K]) => void).apply(this, args);
      } catch (err) {
        const first = args[0] as { serverId?: string; serverName?: string } | undefined;
        this.emitErrorSafe({
          serverId: first?.serverId ?? 'unknown',
          serverName: first?.serverName ?? 'unknown',
          error: err instanceof Error ? err : new Error(String(err)),
          context: `managerListener:${event}`,
        });
      }
    }
  }

  private emitErrorSafe(payload: ServerManagerEvents['error'][0]): void {
    const listeners = this.rawListeners('error');
    for (const listener of listeners) {
      try {
        listener.call(this, payload);
      } catch {
        // Never allow a throwing error listener to crash dispatch.
      }
    }
  }
}
