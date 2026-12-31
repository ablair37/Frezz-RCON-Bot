import { EventEmitter } from 'node:events';
import type { Logger } from 'pino';
import type { ServerConfig } from '../config/index.js';
import {
  RconAuthError,
  RconClient,
  RconDisconnectedError,
  RconPunishmentUnconfirmedError,
  parseActorlessPunishment,
  parseBroadcast,
  type ActorlessPunishment,
  parsePlayerList,
  parseServerInfo,
  type NormalizedMatchState,
  type RconClientOptions,
  type RconClientState,
  type SendOptions,
} from '../rcon/index.js';
import { isActorlessPunishmentAcknowledged } from '../rcon/punishment-response.js';
import {
  DEFAULT_ADMIN_LIST_MAX_SINGLE_PACKET_BYTES,
  isAliveFailureResponse,
  isListenFailureResponse,
  normalizePlayerId,
  parseAdminListResponse,
} from './parsers.js';
import {
  LISTEN_CHANNELS,
  type ListenChannel,
  type OnlinePlayer,
  type RconClientFactory,
  type RconClientLike,
  type ServerConnectionOptions,
  type ServerLiveState,
  type ServerManagerEvents,
  type TimerScheduler,
} from './types.js';

export const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
export const DEFAULT_ADMIN_REFRESH_RETRY_MS = 5_000;
export const DEFAULT_ADMIN_STALE_ALERT_FAILURES = 3;
export const DEFAULT_ADMIN_STALE_ALERT_AFTER_MS = 60_000;
export const DEFAULT_ADMIN_ERROR_LOG_INTERVAL_MS = 60_000;

const ACTORLESS_ECHO_WINDOW_MS = 30_000;
const MAX_ACTORLESS_ECHOES = 128;
const ACTORLESS_ACTION_RE = /^(ban|mute|unban|unmute|kick)(?:[ \t]+|$)/i;
const ACTORLESS_TARGET_RE = /^([0-9a-f]{14,16})(?:[ \t]+(\d+)(?=[ \t]|$))?(?=[ \t]|$)/i;

// Only return refusal wording recognized by both Discord moderation and whitelist callers.
// Empty, unrecognized, or contradictory replies must still be treated as unconfirmed.
const ACTORLESS_REFUSAL_RE =
  /\b(unknown\s+command|invalid|failed|error|not\s+connected|not\s+found|no\s+such|no\s+player)\b/i;
const ACTORLESS_SUCCESS_WORDING_RE = /\b(processed\s+successfully|succeeded)\b/i;

type ActorlessExpectation = Pick<ActorlessPunishment, 'action' | 'targetId' | 'durationMinutes'> & {
  expiresAt: number;
  generation: number;
};

const DEFAULT_TIMERS: TimerScheduler = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle),
};

function defaultClientFactory(options: RconClientOptions): RconClientLike {
  return new RconClient(options);
}

/**
 * Manages one isolated RCON connection to a single Mordhau server, including:
 * - Re-issuing `listen` subscriptions on every auth / reconnect
 * - Parsing incoming broadcast lines into typed events
 * - Tracking live state (players, admins, map, gamemode, match state, connection status)
 * - Periodic keepalive + state refresh (with concurrency guard and admin-list diff emission)
 * - Configurable server-down alert timer and recovery notification
 */
export class ServerConnection extends EventEmitter<ServerManagerEvents> {
  readonly config: ServerConfig;

  private readonly logger: Logger | undefined;
  private readonly timers: TimerScheduler;
  private readonly client: RconClientLike;
  private readonly refreshIntervalMs: number;
  private readonly adminRefreshRetryMs: number;
  private readonly adminListMultiPacket: boolean;
  private readonly adminListMaxSinglePacketBytes: number | null;
  private readonly adminStaleAlertFailures: number;
  private readonly adminStaleAlertAfterMs: number;
  private readonly adminErrorLogIntervalMs: number;
  private readonly keepaliveEnabled: boolean;
  private readonly pingRoleIds: readonly string[];

  private started = false;
  private stopping = false;
  private hasConnectedOnce = false;
  private connected = false;
  private authGeneration = 0;
  private actorlessEchoes: ActorlessExpectation[] = [];

  private map: string | null = null;
  private gamemode: string | null = null;
  private hostname: string | null = null;
  private maxPlayers: number | null = null;
  private matchState: NormalizedMatchState | null = null;
  private rawMatchState: string | null = null;
  private players = new Map<string, OnlinePlayer>();
  private admins = new Set<string>();
  private adminsInitialized = false;
  private adminsKnown = false;
  private adminsRefreshedAt: Date | null = null;
  private pendingEmptyAdminConfirmation = false;
  private adminListFailureCount = 0;
  private adminListStaleSince: Date | null = null;
  private adminListStaleAlertSent = false;
  /** Disconnected time inside the current stale episode; it does not count toward the alert. */
  private adminListStaleDowntimeMs = 0;
  private adminListStaleDownSinceMs: number | null = null;
  private lastAdminErrorMessage: string | null = null;
  private lastAdminErrorLogAtMs: number | null = null;
  private suppressedAdminErrorLogs = 0;
  private subscribedChannels = new Set<ListenChannel>();

  private lastConnectedAt: Date | null = null;
  private lastDisconnectedAt: Date | null = null;
  private downSince: Date | null = null;
  private downReason: string | null = null;
  private downAlertSent = false;

  private downTimer: NodeJS.Timeout | null = null;
  private refreshInterval: NodeJS.Timeout | null = null;
  private adminRetryTimer: NodeJS.Timeout | null = null;
  private refreshInFlight: { gen: number; promise: Promise<void> } | null = null;
  private refreshQueued = false;
  private periodicTickInFlight = false;

  private readonly onAuthenticatedBound: () => void;
  private readonly onDisconnectBound: (reason: string) => void;
  private readonly onBroadcastBound: (raw: string) => void;
  private readonly onReconnectingBound: (attempt: number, delayMs: number) => void;
  private readonly onErrorBound: (err: Error) => void;

  constructor(options: ServerConnectionOptions) {
    super();
    this.config = options.config;
    this.logger = options.logger?.child({ serverId: options.config.id });
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    this.adminRefreshRetryMs =
      options.adminRefreshRetryMs ??
      (this.refreshIntervalMs > 0
        ? Math.min(DEFAULT_ADMIN_REFRESH_RETRY_MS, this.refreshIntervalMs)
        : 0);
    this.adminListMultiPacket = options.adminListMultiPacket ?? false;
    this.adminListMaxSinglePacketBytes =
      options.adminListMaxSinglePacketBytes === undefined
        ? DEFAULT_ADMIN_LIST_MAX_SINGLE_PACKET_BYTES
        : options.adminListMaxSinglePacketBytes;
    this.adminStaleAlertFailures =
      options.adminStaleAlertFailures ?? DEFAULT_ADMIN_STALE_ALERT_FAILURES;
    this.adminStaleAlertAfterMs =
      options.adminStaleAlertAfterMs ?? DEFAULT_ADMIN_STALE_ALERT_AFTER_MS;
    this.adminErrorLogIntervalMs =
      options.adminErrorLogIntervalMs ?? DEFAULT_ADMIN_ERROR_LOG_INTERVAL_MS;
    this.keepaliveEnabled = options.keepaliveEnabled ?? true;

    const configuredPings = options.config.serverDown.pingRoles;
    this.pingRoleIds =
      configuredPings.length > 0 ? [...configuredPings] : [...(options.fallbackPingRoleIds ?? [])];

    const factory: RconClientFactory = options.clientFactory ?? defaultClientFactory;
    const clientOptions: RconClientOptions = {
      ...options.rconOptions,
      host: options.config.rcon.host,
      port: options.config.rcon.port,
      password: options.config.rcon.password,
      commandTimeoutMs: options.config.rcon.commandTimeoutMs,
    };
    this.client = factory(clientOptions, options.config);

    this.onAuthenticatedBound = () => {
      void this.handleAuthenticated();
    };
    this.onDisconnectBound = (reason: string) => {
      this.handleDisconnect(reason);
    };
    this.onBroadcastBound = (raw: string) => {
      this.handleBroadcast(raw);
    };
    this.onReconnectingBound = (attempt: number, delayMs: number) => {
      this.logger?.info({ attempt, delayMs }, 'Reconnecting to RCON server');
    };
    this.onErrorBound = (err: Error) => {
      if (err instanceof RconAuthError) {
        this.logger?.error(
          'RCON authentication failed: wrong password is terminal and requires fixing credentials and restarting the bot',
        );
      }
      this.reportError(err, 'rcon');
    };
  }

  get id(): string {
    return this.config.id;
  }

  get name(): string {
    return this.config.name;
  }

  get isConnected(): boolean {
    return this.connected && this.client.isConnected;
  }

  get clientState(): RconClientState {
    return this.client.state;
  }

  /** Returns a point-in-time snapshot of this server's live state. */
  getState(): ServerLiveState {
    return {
      serverId: this.config.id,
      serverName: this.config.name,
      connected: this.connected,
      clientState: this.client.state,
      map: this.map,
      gamemode: this.gamemode,
      hostname: this.hostname,
      maxPlayers: this.maxPlayers,
      matchState: this.matchState,
      rawMatchState: this.rawMatchState,
      players: new Map(this.players),
      admins: new Set(this.admins),
      adminsKnown: this.adminsKnown,
      adminsRefreshedAt: this.adminsRefreshedAt,
      lastConnectedAt: this.lastConnectedAt,
      lastDisconnectedAt: this.lastDisconnectedAt,
      downSince: this.downSince,
      downAlertSent: this.downAlertSent,
      subscribedChannels: new Set(this.subscribedChannels),
    };
  }

  /** Returns a snapshot list of currently online players on this server (empty while disconnected). */
  getOnlinePlayers(): OnlinePlayer[] {
    if (!this.isConnected) {
      return [];
    }
    return [...this.players.values()];
  }

  /**
   * Returns an online player by PlayFab/Steam ID (case-insensitive) if present on this server.
   * Returns `undefined` when the server is disconnected or the player is not tracked.
   */
  getOnlinePlayer(playFabId: string): OnlinePlayer | undefined {
    if (!this.isConnected) {
      return undefined;
    }
    return this.players.get(normalizePlayerId(playFabId));
  }

  /**
   * Returns a copy of the live cached admin PlayFab/Steam IDs.
   * On disconnect the last-known set is retained for diffing on reconnect; check
   * `getState().adminsKnown` before treating it as live.
   */
  getAdmins(): Set<string> {
    return new Set(this.admins);
  }

  /**
   * Checks whether a PlayFab/Steam ID (case-insensitive) is present in the live admin list.
   * Returns `null` when the server is disconnected or the admin list has not been refreshed
   * on the current connection yet, so callers can wait/re-check instead of acting on an
   * unknown list.
   */
  isLiveAdmin(playFabId: string): boolean | null {
    if (!this.isConnected || !this.adminsKnown) {
      return null;
    }
    return this.admins.has(normalizePlayerId(playFabId));
  }

  /**
   * Applies a verified RCON `addadmin`/`removeadmin` result to the live admin cache.
   * Callers must invoke this only after the RCON response confirms success; a failed
   * command must leave the cache untouched.
   */
  setLiveAdmin(playFabId: string, isAdmin: boolean): void {
    const normalized = normalizePlayerId(playFabId);
    if (isAdmin) {
      this.admins.add(normalized);
    } else {
      this.admins.delete(normalized);
    }
  }

  /** Sends an RCON command directly to this server's client. */
  send(command: string, options?: SendOptions): Promise<string> {
    if (this.stopping || !this.started) {
      return Promise.reject(new RconDisconnectedError(`Server "${this.config.id}" is not started`));
    }
    const actionMatch = this.config.rcon.actorlessPunishments
      ? ACTORLESS_ACTION_RE.exec(command.trimStart())
      : null;
    if (!actionMatch) return this.client.send(command, options);

    const action = actionMatch[1]!.toLowerCase() as ActorlessPunishment['action'];
    const target = ACTORLESS_TARGET_RE.exec(command.trimStart().slice(actionMatch[0].length));
    const durationMinutes = action === 'ban' || action === 'mute' ? Number(target?.[2]) : null;
    let expectation: ActorlessExpectation | undefined;
    return this.client
      .send(command, {
        ...options,
        onDispatched: () => {
          this.pruneActorlessEchoes();
          if (target?.[1] && (durationMinutes === null || Number.isSafeInteger(durationMinutes))) {
            expectation = {
              action,
              targetId: target[1].toUpperCase(),
              durationMinutes,
              expiresAt: this.timers.now() + ACTORLESS_ECHO_WINDOW_MS,
              generation: this.authGeneration,
            };
            if (this.actorlessEchoes.length >= MAX_ACTORLESS_ECHOES) this.actorlessEchoes.shift();
            this.actorlessEchoes.push(expectation);
          }
          options?.onDispatched?.();
        },
      })
      .then((reply) => {
        if (!isActorlessPunishmentAcknowledged(action, reply)) {
          if (ACTORLESS_REFUSAL_RE.test(reply) && !ACTORLESS_SUCCESS_WORDING_RE.test(reply)) {
            if (expectation)
              this.actorlessEchoes = this.actorlessEchoes.filter((e) => e !== expectation);
            return reply;
          }
          throw new RconPunishmentUnconfirmedError();
        }
        return reply;
      })
      .catch((error: unknown) => {
        if (expectation)
          this.actorlessEchoes = this.actorlessEchoes.filter((e) => e !== expectation);
        throw error;
      });
  }

  private pruneActorlessEchoes(): void {
    const now = this.timers.now();
    this.actorlessEchoes = this.actorlessEchoes.filter(
      (e) => e.generation === this.authGeneration && e.expiresAt > now,
    );
  }

  private observeActorlessPunishment(event: ActorlessPunishment): void {
    this.pruneActorlessEchoes();
    const { action, targetId, durationMinutes } = event;
    const possible = this.actorlessEchoes.filter(
      (e) =>
        e.action === action && e.targetId === targetId && e.durationMinutes === durationMinutes,
    );
    const match = possible.length === 1 ? possible[0] : undefined;
    if (match) this.actorlessEchoes = this.actorlessEchoes.filter((e) => e !== match);

    // A matching line is only an observation, never attribution or proof of delivery.
    const correlation = match ? 'possible_bot_echo' : 'unknown';
    this.logger?.info(
      { action, targetId, durationMinutes, correlation },
      'Observed actorless RCON punishment',
    );
    this.emitSafe('actorlessPunishment', {
      serverId: this.config.id,
      serverName: this.config.name,
      event,
      correlation,
    });
  }

  /**
   * Starts connecting to the RCON server.
   * Rejects only on misuse; connection failures are logged/emitted and handled by RCON reconnect
   * so one unreachable server never prevents other servers from starting.
   */
  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    this.stopping = false;

    this.client.on('authenticated', this.onAuthenticatedBound);
    this.client.on('disconnect', this.onDisconnectBound);
    this.client.on('broadcast', this.onBroadcastBound);
    this.client.on('reconnecting', this.onReconnectingBound);
    this.client.on('error', this.onErrorBound);

    try {
      await this.client.connect();
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.reportError(error, 'connect');
      // If the client failed before ever firing disconnect (e.g., invalid password or immediate failure),
      // ensure the down timer is armed so operators are alerted if the server stays unreachable.
      if (!this.stopping && !this.connected && this.downSince === null) {
        this.markDown(error.message);
      }
    }
  }

  /** Stops the server connection, clears all timers/intervals, and detaches listeners. */
  async stop(): Promise<void> {
    if (!this.started && this.stopping) {
      return;
    }
    this.stopping = true;
    this.started = false;
    this.authGeneration += 1;

    this.clearDownTimer();
    this.clearRefreshInterval();
    this.clearAdminRetryTimer();

    this.client.off('authenticated', this.onAuthenticatedBound);
    this.client.off('disconnect', this.onDisconnectBound);
    this.client.off('broadcast', this.onBroadcastBound);
    this.client.off('reconnecting', this.onReconnectingBound);
    this.client.off('error', this.onErrorBound);

    this.connected = false;
    this.downSince = null;
    this.downReason = null;
    this.downAlertSent = false;
    this.subscribedChannels.clear();
    this.players.clear();
    this.adminsKnown = false;
    this.adminsRefreshedAt = null;
    this.resetAdminStaleTracking();
    this.refreshQueued = false;

    try {
      await this.client.disconnect();
    } catch (err) {
      this.reportError(err instanceof Error ? err : new Error(String(err)), 'disconnect');
    }
  }

  /**
   * Refreshes server info (`info`), player list (`playerlist`), and admin list (`adminlist`).
   * Concurrent calls coalesce onto the in-flight refresh so overlapping ticks never pile up.
   */
  refreshState(): Promise<void> {
    if (this.stopping || !this.connected) {
      return Promise.resolve();
    }
    const gen = this.authGeneration;
    if (this.refreshInFlight && this.refreshInFlight.gen === gen) {
      return this.refreshInFlight.promise;
    }
    const entry: { gen: number; promise: Promise<void> } = { gen, promise: Promise.resolve() };
    entry.promise = (async () => {
      try {
        do {
          this.refreshQueued = false;
          await this.runRefresh(gen);
        } while (
          this.refreshQueued &&
          !this.stopping &&
          gen === this.authGeneration &&
          this.connected
        );
      } finally {
        if (this.refreshInFlight === entry) {
          this.refreshInFlight = null;
        }
      }
    })();
    this.refreshInFlight = entry;
    return entry.promise;
  }

  /**
   * Requests a state refresh, coalescing ordinary calls on an in-flight refresh but guaranteeing
   * a follow-up refresh when one is already running (e.g., match state changes mid-refresh).
   */
  private queueRefresh(): void {
    if (this.stopping || !this.connected) {
      return;
    }
    if (this.refreshInFlight && this.refreshInFlight.gen === this.authGeneration) {
      this.refreshQueued = true;
      return;
    }
    void this.refreshState();
  }

  private async handleAuthenticated(): Promise<void> {
    if (this.stopping) {
      return;
    }

    const gen = ++this.authGeneration;
    const isReconnect = this.hasConnectedOnce;
    this.hasConnectedOnce = true;
    this.connected = true;
    this.subscribedChannels.clear();
    this.clearAdminRetryTimer();
    this.players.clear();
    this.adminsKnown = false;
    this.adminsRefreshedAt = null;
    this.resetAdminConnectionTracking();
    this.refreshQueued = false;

    const now = new Date(this.timers.now());
    this.lastConnectedAt = now;
    this.resumeAdminStaleClock(now.getTime());

    // Cancel pending down alert and emit serverUp if a down alert was previously dispatched.
    const previousDownSince = this.downSince;
    const wasDownAlertSent = this.downAlertSent;
    this.clearDownTimer();
    this.downSince = null;
    this.downReason = null;
    this.downAlertSent = false;

    this.logger?.info({ reconnected: isReconnect }, 'Authenticated with RCON server');

    this.emitSafe('stateChange', {
      serverId: this.config.id,
      serverName: this.config.name,
      connected: true,
      reconnected: isReconnect,
      state: this.getState(),
    });

    if (wasDownAlertSent && previousDownSince) {
      this.emitSafe('serverUp', {
        serverId: this.config.id,
        serverName: this.config.name,
        downSince: previousDownSince,
        recoveredAt: now,
        downtimeMs: Math.max(0, now.getTime() - previousDownSince.getTime()),
        channelId: this.config.serverDown.channel ?? null,
        pingRoleIds: this.pingRoleIds,
      });
    }

    await this.subscribeListenChannels(gen);
    if (this.stopping || gen !== this.authGeneration || !this.connected) {
      return;
    }

    await this.refreshState();
    if (this.stopping || gen !== this.authGeneration || !this.connected) {
      return;
    }

    this.startRefreshInterval();
  }

  private handleDisconnect(reason: string): void {
    if (this.stopping) {
      return;
    }

    this.authGeneration += 1;
    this.clearRefreshInterval();
    this.clearAdminRetryTimer();
    this.subscribedChannels.clear();

    const wasConnected = this.connected;
    this.connected = false;
    this.lastDisconnectedAt = new Date(this.timers.now());
    this.pauseAdminStaleClock(this.lastDisconnectedAt.getTime());
    // Do not report stale pre-disconnect players as online; emit nothing here and let
    // consumers treat disconnected state / stateChange as everyone having left.
    this.players.clear();
    // Keep the cached admin set for diffing on reconnect, but mark it unknown until
    // the first successful adminlist refresh on the new connection.
    this.adminsKnown = false;
    this.adminsRefreshedAt = null;
    this.resetAdminConnectionTracking();
    this.refreshQueued = false;

    this.logger?.warn({ reason, wasConnected }, 'Disconnected from RCON server');

    if (wasConnected) {
      this.emitSafe('stateChange', {
        serverId: this.config.id,
        serverName: this.config.name,
        connected: false,
        reason,
        reconnected: false,
        state: this.getState(),
      });
    }

    this.markDown(reason);
  }

  private markDown(reason: string): void {
    if (this.stopping) {
      return;
    }
    if (this.downSince === null) {
      this.downSince = new Date(this.timers.now());
      this.downReason = reason;
    }
    if (this.downAlertSent || this.downTimer !== null) {
      return;
    }

    const afterMinutes = this.config.serverDown.afterMinutes;
    const delayMs = afterMinutes * 60_000;

    this.downTimer = this.timers.setTimeout(() => {
      this.downTimer = null;
      if (this.stopping || this.connected || this.downAlertSent || !this.downSince) {
        return;
      }
      this.downAlertSent = true;
      this.logger?.error(
        {
          downSince: this.downSince.toISOString(),
          afterMinutes,
          reason: this.downReason,
        },
        'Server down threshold reached',
      );
      this.emitSafe('serverDown', {
        serverId: this.config.id,
        serverName: this.config.name,
        downSince: this.downSince,
        afterMinutes,
        channelId: this.config.serverDown.channel ?? null,
        pingRoleIds: this.pingRoleIds,
        reason: this.downReason,
      });
    }, delayMs);
  }

  private async subscribeListenChannels(
    gen: number,
    channels: readonly ListenChannel[] = LISTEN_CHANNELS,
  ): Promise<void> {
    for (const channel of channels) {
      if (this.stopping || gen !== this.authGeneration || !this.connected) {
        return;
      }
      try {
        const response = await this.client.send(`listen ${channel}`);
        if (this.stopping || gen !== this.authGeneration) {
          return;
        }
        if (isListenFailureResponse(response)) {
          this.logger?.warn({ channel, response }, 'RCON listen subscription returned error reply');
          this.reportError(
            new Error(`listen ${channel} failed: ${response.trim()}`),
            `listen:${channel}`,
          );
        } else {
          this.subscribedChannels.add(channel);
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.reportError(error, `listen:${channel}`);
        if (error instanceof RconDisconnectedError || !this.connected) {
          return;
        }
      }
    }
  }

  private async resubscribeMissingChannels(gen: number): Promise<void> {
    const missing = LISTEN_CHANNELS.filter((channel) => !this.subscribedChannels.has(channel));
    if (missing.length === 0) {
      return;
    }
    await this.subscribeListenChannels(gen, missing);
  }

  private async runRefresh(gen: number): Promise<void> {
    if (this.stopping || gen !== this.authGeneration || !this.connected) {
      return;
    }

    // 1. Server info (map, gamemode, hostname, maxPlayers)
    try {
      const infoRaw = await this.client.send('info');
      if (this.stopping || gen !== this.authGeneration) return;
      const parsed = parseServerInfo(infoRaw);
      if (parsed.map !== null) this.map = parsed.map;
      if (parsed.gamemode !== null) this.gamemode = parsed.gamemode;
      if (parsed.serverName !== null) this.hostname = parsed.serverName;
      if (parsed.maxPlayers !== null) this.maxPlayers = parsed.maxPlayers;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.reportError(error, 'refresh:info');
      if (error instanceof RconDisconnectedError || !this.connected) return;
    }

    // 2. Player list
    try {
      const playersRaw = await this.client.send('playerlist');
      if (this.stopping || gen !== this.authGeneration) return;
      const parsed = parsePlayerList(playersRaw);
      const nextPlayers = new Map<string, OnlinePlayer>();
      const now = new Date(this.timers.now());
      for (const entry of parsed) {
        const normalizedId = normalizePlayerId(entry.playFabId);
        const existing = this.players.get(normalizedId);
        nextPlayers.set(normalizedId, {
          playFabId: normalizedId,
          name: entry.name || existing?.name || '',
          ping: entry.ping,
          team: entry.team,
          joinedAt: existing?.joinedAt ?? now,
        });
      }
      this.players = nextPlayers;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.reportError(error, 'refresh:playerlist');
      if (error instanceof RconDisconnectedError || !this.connected) return;
    }

    // 3. Admin list (and emit diff for downstream admin-list guard)
    try {
      const adminsRaw = this.adminListMultiPacket
        ? await this.client.send('adminlist', { multiPacket: true })
        : await this.client.send('adminlist');
      if (this.stopping || gen !== this.authGeneration) return;
      const parsedAdmins = parseAdminListResponse(adminsRaw, {
        maxSinglePacketBytes: this.adminListMultiPacket ? null : this.adminListMaxSinglePacketBytes,
      });
      if (!parsedAdmins.ok) {
        throw new Error(parsedAdmins.error);
      }
      const nextAdmins = parsedAdmins.admins;
      const needsEmptyConfirmation =
        nextAdmins.size === 0 && (!this.adminsInitialized || this.admins.size > 0);
      if (needsEmptyConfirmation && !this.pendingEmptyAdminConfirmation) {
        // Never trust a single empty reply to establish the first baseline or wipe a
        // previously populated admin set; require a second consecutive empty reply.
        this.pendingEmptyAdminConfirmation = true;
        this.adminsKnown = false;
        const nowMs = this.timers.now();
        this.adminListStaleSince ??= new Date(nowMs);
        this.logger?.warn(
          { initialized: this.adminsInitialized },
          'Received unconfirmed empty adminlist notice; keeping admin state unknown until confirmed',
        );
        if (this.connected) {
          this.scheduleAdminRefreshRetry(gen);
        }
        return;
      }

      const wasAdminsKnown = this.adminsKnown;
      const wasAlerted = this.adminListStaleAlertSent;
      const previousStaleSince = this.adminListStaleSince;
      const previousAdmins = this.admins;
      this.admins = nextAdmins;
      this.adminsKnown = true;
      this.adminsRefreshedAt = new Date(this.timers.now());
      this.clearAdminRetryTimer();
      this.resetAdminStaleTracking();

      if (this.adminsInitialized) {
        const added: string[] = [];
        const removed: string[] = [];
        for (const id of nextAdmins) {
          if (!previousAdmins.has(id)) added.push(id);
        }
        for (const id of previousAdmins) {
          if (!nextAdmins.has(id)) removed.push(id);
        }
        if (added.length > 0 || removed.length > 0) {
          this.emitSafe('adminListDiff', {
            serverId: this.config.id,
            serverName: this.config.name,
            added,
            removed,
            current: new Set(nextAdmins),
            previous: new Set(previousAdmins),
          });
        }
      } else {
        this.adminsInitialized = true;
      }

      if (!wasAdminsKnown) {
        this.emitSafe('adminListRecovered', {
          serverId: this.config.id,
          serverName: this.config.name,
          wasAlerted,
          staleSince: previousStaleSince,
          admins: new Set(nextAdmins),
        });
      }
    } catch (err) {
      if (this.stopping || gen !== this.authGeneration) return;
      // Preserve last trusted admins for later reconciliation, but mark state unknown/stale
      // without emitting synthetic removals or advancing adminsRefreshedAt.
      this.pendingEmptyAdminConfirmation = false;
      this.adminsKnown = false;
      const error = err instanceof Error ? err : new Error(String(err));
      const nowMs = this.timers.now();
      if (!(error instanceof RconDisconnectedError) && this.connected) {
        this.adminListFailureCount += 1;
        this.adminListStaleSince ??= new Date(nowMs);
        this.reportAdminListError(error, nowMs);
        this.maybeEmitAdminListStale(error.message, nowMs);
        this.scheduleAdminRefreshRetry(gen);
      } else {
        this.reportError(error, 'refresh:adminlist');
      }
    }
  }

  private async runPeriodicTick(): Promise<void> {
    if (this.stopping || !this.connected || this.periodicTickInFlight) {
      return;
    }
    this.periodicTickInFlight = true;
    try {
      const gen = this.authGeneration;

      if (this.keepaliveEnabled) {
        try {
          const reply = await this.client.send('alive');
          if (this.stopping || gen !== this.authGeneration) return;
          if (isAliveFailureResponse(reply)) {
            this.logger?.warn({ reply }, 'Keepalive reported disconnected session; reconnecting');
            await this.forceReconnect();
            return;
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          this.reportError(error, 'keepalive');
          if (error instanceof RconDisconnectedError || !this.connected) return;
        }
      }

      await this.refreshState();
      if (
        !this.stopping &&
        gen === this.authGeneration &&
        this.connected &&
        this.subscribedChannels.size < LISTEN_CHANNELS.length
      ) {
        await this.resubscribeMissingChannels(gen);
      }
    } finally {
      this.periodicTickInFlight = false;
    }
  }

  private async forceReconnect(): Promise<void> {
    if (this.stopping) return;
    try {
      await this.client.disconnect();
    } catch {
      // Ignore disconnect errors during forced recycle.
    }
    if (this.stopping) return;
    this.handleDisconnect('keepalive failed');
    try {
      await this.client.connect();
    } catch (err) {
      this.reportError(err instanceof Error ? err : new Error(String(err)), 'reconnect');
    }
  }

  private handleBroadcast(raw: string): void {
    if (this.stopping) {
      return;
    }

    const parsed = parseBroadcast(raw);

    this.emitSafe('rawBroadcast', {
      serverId: this.config.id,
      serverName: this.config.name,
      raw,
      ...(parsed.type === 'unknown' ? { unknown: parsed } : {}),
    });

    switch (parsed.type) {
      case 'chat':
        this.emitSafe('chat', {
          serverId: this.config.id,
          serverName: this.config.name,
          event: parsed,
        });
        break;

      case 'login': {
        const normalizedId = normalizePlayerId(parsed.playFabId);
        if (parsed.action === 'in') {
          const existing = this.players.get(normalizedId);
          const player: OnlinePlayer = {
            playFabId: normalizedId,
            name: parsed.name || existing?.name || '',
            ping: existing?.ping ?? null,
            team: existing?.team ?? null,
            joinedAt: existing?.joinedAt ?? new Date(this.timers.now()),
          };
          this.players.set(normalizedId, player);
          this.emitSafe('login', {
            serverId: this.config.id,
            serverName: this.config.name,
            event: parsed,
            player,
          });
        } else {
          const existing = this.players.get(normalizedId) ?? null;
          this.players.delete(normalizedId);
          this.emitSafe('logout', {
            serverId: this.config.id,
            serverName: this.config.name,
            event: parsed,
            player: existing,
          });
        }
        break;
      }

      case 'punishment':
        this.emitSafe('punishment', {
          serverId: this.config.id,
          serverName: this.config.name,
          event: parsed,
        });
        break;

      case 'match_state': {
        const previousState = this.matchState;
        this.matchState = parsed.state;
        this.rawMatchState = parsed.rawState;
        this.emitSafe('matchstate', {
          serverId: this.config.id,
          serverName: this.config.name,
          event: parsed,
          previousState,
        });
        // Refresh map/players when a new match enters progress or starts waiting so currentMap stays fresh.
        // If a refresh is already in flight, queue one follow-up so the map doesn't wait for the next tick.
        if (parsed.state === 'in_progress' || parsed.state === 'waiting_to_start') {
          this.queueRefresh();
        }
        break;
      }

      case 'killfeed':
        this.emitSafe('killfeed', {
          serverId: this.config.id,
          serverName: this.config.name,
          event: parsed,
        });
        break;

      case 'unknown': {
        const actorless = this.config.rcon.actorlessPunishments
          ? parseActorlessPunishment(raw)
          : null;
        if (actorless) this.observeActorlessPunishment(actorless);
        break;
      }
    }
  }

  private startRefreshInterval(): void {
    this.clearRefreshInterval();
    if (this.refreshIntervalMs <= 0 || this.stopping) {
      return;
    }
    this.refreshInterval = this.timers.setInterval(() => {
      void this.runPeriodicTick();
    }, this.refreshIntervalMs);
  }

  private clearRefreshInterval(): void {
    if (this.refreshInterval !== null) {
      this.timers.clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
  }

  private clearDownTimer(): void {
    if (this.downTimer !== null) {
      this.timers.clearTimeout(this.downTimer);
      this.downTimer = null;
    }
  }

  private scheduleAdminRefreshRetry(gen: number): void {
    if (this.adminRefreshRetryMs <= 0 || this.stopping || this.adminRetryTimer !== null) {
      return;
    }
    this.adminRetryTimer = this.timers.setTimeout(() => {
      this.adminRetryTimer = null;
      if (this.stopping || gen !== this.authGeneration || !this.connected || this.adminsKnown) {
        return;
      }
      void this.refreshState();
    }, this.adminRefreshRetryMs);
  }

  private clearAdminRetryTimer(): void {
    if (this.adminRetryTimer !== null) {
      this.timers.clearTimeout(this.adminRetryTimer);
      this.adminRetryTimer = null;
    }
  }

  private resetAdminStaleTracking(): void {
    this.resetAdminConnectionTracking();
    this.adminListStaleSince = null;
    this.adminListStaleAlertSent = false;
    this.adminListStaleDowntimeMs = 0;
    this.adminListStaleDownSinceMs = null;
  }

  /**
   * Per-connection reset for disconnect/re-auth. The stale episode (`adminListStaleSince`,
   * `adminListStaleAlertSent`) survives, so the first good refresh on the new connection sends
   * the recovered notice and a flapping server does not ping again for the same episode.
   */
  private resetAdminConnectionTracking(): void {
    this.pendingEmptyAdminConfirmation = false;
    this.adminListFailureCount = 0;
    this.lastAdminErrorMessage = null;
    this.lastAdminErrorLogAtMs = null;
    this.suppressedAdminErrorLogs = 0;
  }

  /** Stops the stale episode's alert clock while disconnected (`serverDown` covers outages). */
  private pauseAdminStaleClock(nowMs: number): void {
    if (this.adminListStaleSince !== null && this.adminListStaleDownSinceMs === null) {
      this.adminListStaleDownSinceMs = nowMs;
    }
  }

  private resumeAdminStaleClock(nowMs: number): void {
    if (this.adminListStaleDownSinceMs === null) return;
    this.adminListStaleDowntimeMs += Math.max(0, nowMs - this.adminListStaleDownSinceMs);
    this.adminListStaleDownSinceMs = null;
  }

  private reportAdminListError(error: Error, nowMs: number): void {
    const shouldLog =
      this.lastAdminErrorLogAtMs === null ||
      error.message !== this.lastAdminErrorMessage ||
      this.adminErrorLogIntervalMs <= 0 ||
      nowMs - this.lastAdminErrorLogAtMs >= this.adminErrorLogIntervalMs;

    if (shouldLog) {
      this.logger?.error(
        {
          err: error,
          context: 'refresh:adminlist',
          consecutiveFailures: this.adminListFailureCount,
          suppressedLogs: this.suppressedAdminErrorLogs,
        },
        'Server connection error',
      );
      this.lastAdminErrorMessage = error.message;
      this.lastAdminErrorLogAtMs = nowMs;
      this.suppressedAdminErrorLogs = 0;
    } else {
      this.suppressedAdminErrorLogs += 1;
    }

    this.emitErrorSafe({
      serverId: this.config.id,
      serverName: this.config.name,
      error,
      context: 'refresh:adminlist',
    });
  }

  private maybeEmitAdminListStale(lastError: string, nowMs: number): void {
    if (this.adminListStaleAlertSent || !this.adminListStaleSince) {
      return;
    }
    const hitCount =
      this.adminStaleAlertFailures > 0 &&
      this.adminListFailureCount >= this.adminStaleAlertFailures;
    const hitElapsed =
      this.adminStaleAlertAfterMs > 0 &&
      nowMs - this.adminListStaleSince.getTime() - this.adminListStaleDowntimeMs >=
        this.adminStaleAlertAfterMs;
    if (!hitCount && !hitElapsed) {
      return;
    }
    this.adminListStaleAlertSent = true;
    this.logger?.error(
      {
        consecutiveFailures: this.adminListFailureCount,
        staleSince: this.adminListStaleSince.toISOString(),
        lastError,
      },
      'Admin list remained stale; emitting operator alert',
    );
    this.emitSafe('adminListStale', {
      serverId: this.config.id,
      serverName: this.config.name,
      staleSince: this.adminListStaleSince,
      consecutiveFailures: this.adminListFailureCount,
      lastError,
      channelId:
        this.config.logChannels.audit ??
        this.config.logChannels.punishments ??
        this.config.serverDown.channel ??
        null,
      pingRoleIds: this.pingRoleIds,
    });
  }

  private reportError(error: Error, context: string): void {
    this.logger?.error({ err: error, context }, 'Server connection error');
    this.emitErrorSafe({
      serverId: this.config.id,
      serverName: this.config.name,
      error,
      context,
    });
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
        this.reportError(err instanceof Error ? err : new Error(String(err)), `listener:${event}`);
      }
    }
  }

  private emitErrorSafe(payload: ServerManagerEvents['error'][0]): void {
    const listeners = this.rawListeners('error');
    for (const listener of listeners) {
      try {
        listener.call(this, payload);
      } catch {
        // Never allow a throwing error listener to crash event dispatch.
      }
    }
  }
}
