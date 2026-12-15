import type { Logger } from 'pino';
import type { ServerChatEvent } from '../../servers/index.js';

/**
 * Minimal `ServerManager` surface consumed by the chat relay.
 * `isLiveAdmin` is optional to ease test doubles; when absent, throwing, or returning
 * `null` (adminlist unknown/disconnected on the current connection), only the
 * parser-provided `ADMIN` channel marks a message as admin chat.
 */
export interface ChatRelayManager {
  on(event: 'chat', listener: (payload: ServerChatEvent) => void): unknown;
  off(event: 'chat', listener: (payload: ServerChatEvent) => void): unknown;
  isLiveAdmin?(serverId: string, playFabId: string): boolean | null;
}

/** Per-server chat relay configuration derived from the app's `ServerConfig`. */
export interface ChatRelayServerConfig {
  id: string;
  name: string;
  /** `logChannels.chat` Discord channel snowflake; resolved to a webhook when needed. */
  logChannels?: { chat?: string | null };
  /** Optional pre-resolved webhook URL. Takes precedence over channel resolution. */
  chatWebhookUrl?: string | null;
  /** Explicit per-server disable flag. Default: true. */
  enabled?: boolean;
}

export interface ChatRelayConfig {
  servers: readonly ChatRelayServerConfig[];
}

/** Resolves a configured Discord channel (or other per-server settings) to a webhook URL. */
export type ChatWebhookUrlResolver = (
  server: ChatRelayServerConfig,
) => string | null | undefined | Promise<string | null | undefined>;

export type ChatRelayDisabledReason =
  'disabled' | 'missing_channel' | 'missing_webhook' | 'invalid_webhook' | 'resolve_failed';

export interface ChatRelayCounters {
  /** Messages accepted into the per-server queue (including later dropped items). */
  enqueued: number;
  sent: number;
  failed: number;
  /** Queued messages dropped because the bounded queue was full (drop-oldest). */
  dropped: number;
  /** Queued or in-flight messages cancelled by `stop({ drain: false })`. */
  cancelled: number;
  retried: number;
  /** Chat events ignored because the server is disabled/unconfigured. */
  ignored: number;
}

export interface ChatRelayServerStatus {
  serverId: string;
  serverName: string;
  enabled: boolean;
  disabledReason: ChatRelayDisabledReason | null;
  /** Whether a usable webhook URL was resolved. The URL itself is never exposed. */
  webhookResolved: boolean;
  /** Messages waiting in the queue (the in-flight message is not included). */
  pending: number;
  inFlight: boolean;
  counters: ChatRelayCounters;
  lastError: string | null;
  lastErrorAt: number | null;
  lastSentAt: number | null;
}

export interface ChatRelaySnapshot {
  running: boolean;
  servers: ChatRelayServerStatus[];
  totals: ChatRelayCounters;
}

export interface ChatRelayOptions {
  config: ChatRelayConfig;
  manager: ChatRelayManager;
  /** Injectable fetch implementation. Default: global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Optional resolver mapping `logChannels.chat` to a Discord webhook URL. */
  resolveWebhookUrl?: ChatWebhookUrlResolver;
  logger?: Logger;
  /** Injectable clock in milliseconds. Default: `Date.now`. */
  now?: () => number;
  /** Per-server bounded queue capacity (queued, excluding in-flight). Default: 200. */
  maxQueueSize?: number;
  /** Per-request timeout in ms used with `AbortSignal.timeout`. Default: 5000. */
  requestTimeoutMs?: number;
  /** Max delivery attempts per message (including the first). Default: 2. */
  maxAttempts?: number;
  /** Base retry backoff in ms (exponential per retry). Default: 500. */
  retryBackoffMs?: number;
  /** Max formatted Discord message content length. Default: 2000. */
  maxContentLength?: number;
  /** Override timeout signal creation (tests). Default: `AbortSignal.timeout`. */
  createTimeoutSignal?: (ms: number) => AbortSignal;
  /** Override retry sleep (tests). Default: abortable `setTimeout`. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ChatRelayStopOptions {
  /**
   * When true (default), existing queued/in-flight messages are drained before resolving.
   * When false, pending messages are cancelled and in-flight requests are aborted immediately.
   */
  drain?: boolean;
}
