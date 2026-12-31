import type { Logger } from 'pino';
import type { ServerConfig } from '../config/index.js';
import type {
  ActorlessPunishment,
  ChatBroadcastEvent,
  KillfeedBroadcastEvent,
  LoginBroadcastEvent,
  MatchStateBroadcastEvent,
  NormalizedMatchState,
  PunishmentBroadcastEvent,
  RconClientEvents,
  RconClientOptions,
  RconClientState,
  SendOptions,
  UnknownBroadcastEvent,
} from '../rcon/index.js';

/** Mordhau broadcast channels subscribed via `listen <channel>` after every auth. */
export const LISTEN_CHANNELS = ['chat', 'login', 'punishment', 'matchstate', 'killfeed'] as const;

export type ListenChannel = (typeof LISTEN_CHANNELS)[number];

/** Minimal RCON client interface required by `ServerConnection` (allows test doubles). */
export interface RconClientLike {
  readonly state: RconClientState;
  readonly isConnected: boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(command: string, options?: SendOptions): Promise<string>;
  on<K extends keyof RconClientEvents>(
    event: K,
    listener: (...args: RconClientEvents[K]) => void,
  ): this;
  off<K extends keyof RconClientEvents>(
    event: K,
    listener: (...args: RconClientEvents[K]) => void,
  ): this;
}

export type RconClientFactory = (
  options: RconClientOptions,
  serverConfig: ServerConfig,
) => RconClientLike;

/** Injectable clock/timer functions for deterministic testing. */
export interface TimerScheduler {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimeout: (handle: NodeJS.Timeout) => void;
  setInterval: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearInterval: (handle: NodeJS.Timeout) => void;
}

/** Live online player entry tracked per server. */
export interface OnlinePlayer {
  playFabId: string;
  name: string;
  ping: number | null;
  team: string | null;
  joinedAt: Date;
}

/** Live server info snapshot derived from RCON `info`. */
export interface LiveServerInfo {
  serverName: string | null;
  map: string | null;
  gamemode: string | null;
  players: number | null;
  maxPlayers: number | null;
}

/** Read-only snapshot of a server's current live state. */
export interface ServerLiveState {
  readonly serverId: string;
  readonly serverName: string;
  readonly connected: boolean;
  readonly clientState: RconClientState;
  readonly map: string | null;
  readonly gamemode: string | null;
  readonly hostname: string | null;
  readonly maxPlayers: number | null;
  readonly matchState: NormalizedMatchState | null;
  readonly rawMatchState: string | null;
  readonly players: ReadonlyMap<string, OnlinePlayer>;
  readonly admins: ReadonlySet<string>;
  /**
   * True once an `adminlist` refresh has succeeded on the current connection.
   * False on disconnect and after auth until the first adminlist refresh completes.
   * Consumers such as the admin guard should wait/re-check when false (or when
   * `isLiveAdmin()` returns `null`) instead of acting on an unknown list.
   */
  readonly adminsKnown: boolean;
  /** Timestamp of the last successful `adminlist` refresh on this server, or null if unknown. */
  readonly adminsRefreshedAt: Date | null;
  readonly lastConnectedAt: Date | null;
  readonly lastDisconnectedAt: Date | null;
  readonly downSince: Date | null;
  readonly downAlertSent: boolean;
  readonly subscribedChannels: ReadonlySet<ListenChannel>;
}

/** Cross-server player lookup result. */
export interface FoundOnlinePlayer {
  serverId: string;
  serverName: string;
  player: OnlinePlayer;
}

/** Event envelope attached to every server-scoped event emitted by `ServerConnection` / `ServerManager`. */
export interface ServerEventBase {
  serverId: string;
  serverName: string;
}

export interface ServerChatEvent extends ServerEventBase {
  event: ChatBroadcastEvent;
}

export interface ServerLoginEvent extends ServerEventBase {
  event: LoginBroadcastEvent;
  player: OnlinePlayer;
}

export interface ServerLogoutEvent extends ServerEventBase {
  event: LoginBroadcastEvent;
  player: OnlinePlayer | null;
}

export interface ServerPunishmentEvent extends ServerEventBase {
  event: PunishmentBroadcastEvent;
}

export interface ServerActorlessPunishmentEvent extends ServerEventBase {
  event: ActorlessPunishment;
  correlation: 'possible_bot_echo' | 'unknown';
}

export interface ServerMatchStateEvent extends ServerEventBase {
  event: MatchStateBroadcastEvent;
  previousState: NormalizedMatchState | null;
}

export interface ServerKillfeedEvent extends ServerEventBase {
  event: KillfeedBroadcastEvent;
}

export interface ServerRawBroadcastEvent extends ServerEventBase {
  raw: string;
  unknown?: UnknownBroadcastEvent;
}

export interface ServerStateChangeEvent extends ServerEventBase {
  connected: boolean;
  reason?: string;
  reconnected: boolean;
  state: ServerLiveState;
}

export interface ServerAdminListDiffEvent extends ServerEventBase {
  added: string[];
  removed: string[];
  current: ReadonlySet<string>;
  previous: ReadonlySet<string>;
}

export interface ServerAdminListStaleEvent extends ServerEventBase {
  staleSince: Date;
  consecutiveFailures: number;
  lastError: string;
  channelId: string | null;
  pingRoleIds: readonly string[];
}

export interface ServerAdminListRecoveredEvent extends ServerEventBase {
  /** True when a stale-admin operator alert had already been emitted before recovery. */
  wasAlerted: boolean;
  /** Timestamp when admin state became stale/unknown, or null for an initial healthy load. */
  staleSince: Date | null;
  /** Current trusted admin set after recovery. */
  admins: ReadonlySet<string>;
}

export interface ServerDownEvent extends ServerEventBase {
  downSince: Date;
  afterMinutes: number;
  channelId: string | null;
  pingRoleIds: readonly string[];
  reason: string | null;
}

export interface ServerUpEvent extends ServerEventBase {
  downSince: Date;
  recoveredAt: Date;
  downtimeMs: number;
  channelId: string | null;
  pingRoleIds: readonly string[];
}

export interface ServerErrorEvent extends ServerEventBase {
  error: Error;
  context: string;
}

export interface ServerManagerEvents {
  chat: [payload: ServerChatEvent];
  login: [payload: ServerLoginEvent];
  logout: [payload: ServerLogoutEvent];
  punishment: [payload: ServerPunishmentEvent];
  actorlessPunishment: [payload: ServerActorlessPunishmentEvent];
  matchstate: [payload: ServerMatchStateEvent];
  killfeed: [payload: ServerKillfeedEvent];
  rawBroadcast: [payload: ServerRawBroadcastEvent];
  stateChange: [payload: ServerStateChangeEvent];
  adminListDiff: [payload: ServerAdminListDiffEvent];
  adminListStale: [payload: ServerAdminListStaleEvent];
  adminListRecovered: [payload: ServerAdminListRecoveredEvent];
  serverDown: [payload: ServerDownEvent];
  serverUp: [payload: ServerUpEvent];
  error: [payload: ServerErrorEvent];
}

export interface ServerConnectionOptions {
  config: ServerConfig;
  /** Default role IDs to ping for down alerts if server config doesn't specify explicit pingRoles. */
  fallbackPingRoleIds?: readonly string[];
  logger?: Logger;
  clientFactory?: RconClientFactory;
  timers?: TimerScheduler;
  /** Interval for periodic keepalive + adminlist/playerlist/info refresh in ms. Default: 30_000. 0 disables. */
  refreshIntervalMs?: number;
  /** Retry delay in ms after a failed/rejected or unconfirmed-empty `adminlist` refresh. Default: min(5_000, refreshIntervalMs) when periodic refresh is enabled, else 0. */
  adminRefreshRetryMs?: number;
  /** Use multi-packet RCON collection for `adminlist`. Default: false (verify terminator echo on live Mordhau before enabling). */
  adminListMultiPacket?: boolean;
  /** Single-packet UTF-8 byte-length cutoff above which an `adminlist` reply is rejected as potentially truncated (ignored when `adminListMultiPacket` is true). Default: 3900. */
  adminListMaxSinglePacketBytes?: number | null;
  /** Consecutive failed `adminlist` refreshes before emitting `adminListStale`. Default: 3. 0 disables count trigger. */
  adminStaleAlertFailures?: number;
  /** Elapsed ms continuously stale/failing before emitting `adminListStale`. Default: 60_000. 0 disables time trigger. */
  adminStaleAlertAfterMs?: number;
  /** Minimum interval in ms between repeated identical `refresh:adminlist` error logs. Default: 60_000. 0 disables rate-limiting. */
  adminErrorLogIntervalMs?: number;
  /** Whether to send `alive` keepalive ping on each periodic refresh. Default: true. */
  keepaliveEnabled?: boolean;
  /** Extra options passed through to `RconClient` (timeouts, backoff, etc.). */
  rconOptions?: Partial<Omit<RconClientOptions, 'host' | 'port' | 'password' | 'commandTimeoutMs'>>;
}

export interface ServerManagerOptions {
  servers: readonly ServerConfig[];
  /** Optional global Discord role config used to derive fallback down-alert ping roles (`receiveMentions`). */
  discordRoles?: readonly {
    ids: readonly string[];
    receiveMentions: boolean;
    servers?: readonly string[];
  }[];
  logger?: Logger;
  clientFactory?: RconClientFactory;
  timers?: TimerScheduler;
  /** Interval for periodic keepalive + state refresh in ms. Default: 30_000. 0 disables. */
  refreshIntervalMs?: number;
  /** Retry delay in ms after a failed/rejected or unconfirmed-empty `adminlist` refresh. Default: min(5_000, refreshIntervalMs) when periodic refresh is enabled, else 0. */
  adminRefreshRetryMs?: number;
  /** Use multi-packet RCON collection for `adminlist`. Default: false. */
  adminListMultiPacket?: boolean;
  /** Single-packet UTF-8 byte-length cutoff above which an `adminlist` reply is rejected as potentially truncated. Default: 3900. */
  adminListMaxSinglePacketBytes?: number | null;
  /** Consecutive failed `adminlist` refreshes before emitting `adminListStale`. Default: 3. 0 disables count trigger. */
  adminStaleAlertFailures?: number;
  /** Elapsed ms continuously stale/failing before emitting `adminListStale`. Default: 60_000. 0 disables time trigger. */
  adminStaleAlertAfterMs?: number;
  /** Minimum interval in ms between repeated identical `refresh:adminlist` error logs. Default: 60_000. 0 disables rate-limiting. */
  adminErrorLogIntervalMs?: number;
  /** Whether to send `alive` keepalive ping on periodic refresh. Default: true. */
  keepaliveEnabled?: boolean;
  /** Extra options forwarded to every `RconClient`. */
  rconOptions?: Partial<Omit<RconClientOptions, 'host' | 'port' | 'password' | 'commandTimeoutMs'>>;
}
