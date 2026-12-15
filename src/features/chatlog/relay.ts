import type { Logger } from 'pino';
import type { ServerChatEvent } from '../../servers/index.js';
import {
  buildChatWebhookPayload,
  formatChatMessage,
  DISCORD_WEBHOOK_CONTENT_LIMIT,
} from './format.js';
import type {
  ChatRelayCounters,
  ChatRelayDisabledReason,
  ChatRelayManager,
  ChatRelayOptions,
  ChatRelayServerConfig,
  ChatRelayServerStatus,
  ChatRelaySnapshot,
  ChatRelayStopOptions,
  ChatWebhookUrlResolver,
} from './types.js';

const DEFAULT_MAX_QUEUE_SIZE = 200;
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_RETRY_BACKOFF_MS = 500;
const MAX_RETRY_DELAY_MS = 30_000;

interface QueuedChatMessage {
  body: string;
  enqueuedAt: number;
}

interface ServerRuntime {
  config: ChatRelayServerConfig;
  webhookUrl: string | null;
  disabledReason: ChatRelayDisabledReason | null;
  queue: QueuedChatMessage[];
  drainPromise: Promise<void> | null;
  inFlight: boolean;
  stopController: AbortController;
  counters: ChatRelayCounters;
  lastError: string | null;
  lastErrorAt: number | null;
  lastSentAt: number | null;
  warnedFailure: boolean;
}

function emptyCounters(): ChatRelayCounters {
  return {
    enqueued: 0,
    sent: 0,
    failed: 0,
    dropped: 0,
    cancelled: 0,
    retried: 0,
    ignored: 0,
  };
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return Math.floor(value);
}

function nonNegativeNumber(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative number`);
  }
  return value;
}

function normalizeWebhookUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(errorMessage(error)));
      },
    );
  });
}

function defaultCreateTimeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return signal?.aborted ? Promise.reject(abortError(signal)) : Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal as AbortSignal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function retryAfterMs(response: Response): number | null {
  const header = response.headers.get('retry-after');
  if (header === null) return null;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(MAX_RETRY_DELAY_MS, Math.round(seconds * 1000));
}

function cancelResponseBody(response: Response): void {
  const body = response.body;
  if (!body || typeof body.cancel !== 'function') return;
  try {
    void body.cancel().catch(() => undefined);
  } catch {
    // Ignore stream cancellation failures; the response is already unusable.
  }
}

/**
 * Per-server, non-blocking in-game chat relay to Discord webhooks.
 *
 * - `ServerManager` `chat` events are handled synchronously: formatting + enqueue only.
 * - Each server owns an isolated bounded queue (drop-oldest) and single worker.
 * - Webhook requests time out via `AbortSignal.timeout`; retries are bounded and abortable.
 * - Servers with missing/invalid chat channel/webhook configuration are disabled cleanly.
 */
export class ChatRelay {
  private readonly manager: ChatRelayManager;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly resolver: ChatWebhookUrlResolver | undefined;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly maxQueueSize: number;
  private readonly requestTimeoutMs: number;
  private readonly maxAttempts: number;
  private readonly retryBackoffMs: number;
  private readonly maxContentLength: number;
  private readonly createTimeoutSignal: (ms: number) => AbortSignal;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  private readonly servers = new Map<string, ServerRuntime>();
  private running = false;
  private startPromise: Promise<void> | null = null;
  private unknownIgnored = 0;

  private readonly onChatBound = (payload: ServerChatEvent): void => {
    this.handleChat(payload);
  };

  constructor(options: ChatRelayOptions) {
    this.manager = options.manager;
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.resolver = options.resolveWebhookUrl;
    this.logger = options.logger?.child({ component: 'ChatRelay' });
    this.now = options.now ?? (() => Date.now());
    this.maxQueueSize = positiveInteger(
      options.maxQueueSize,
      DEFAULT_MAX_QUEUE_SIZE,
      'maxQueueSize',
    );
    this.requestTimeoutMs = positiveInteger(
      options.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
      'requestTimeoutMs',
    );
    this.maxAttempts = positiveInteger(options.maxAttempts, DEFAULT_MAX_ATTEMPTS, 'maxAttempts');
    this.retryBackoffMs = nonNegativeNumber(
      options.retryBackoffMs,
      DEFAULT_RETRY_BACKOFF_MS,
      'retryBackoffMs',
    );
    this.maxContentLength = positiveInteger(
      options.maxContentLength,
      DISCORD_WEBHOOK_CONTENT_LIMIT,
      'maxContentLength',
    );
    this.createTimeoutSignal = options.createTimeoutSignal ?? defaultCreateTimeoutSignal;
    this.sleepFn = options.sleep ?? defaultSleep;

    for (const serverConfig of options.config.servers) {
      if (this.servers.has(serverConfig.id)) {
        throw new Error(`Duplicate server id "${serverConfig.id}" in chat relay config`);
      }
      this.servers.set(serverConfig.id, {
        config: serverConfig,
        webhookUrl: null,
        disabledReason: null,
        queue: [],
        drainPromise: null,
        inFlight: false,
        stopController: new AbortController(),
        counters: emptyCounters(),
        lastError: null,
        lastErrorAt: null,
        lastSentAt: null,
        warnedFailure: false,
      });
    }
  }

  /** Resolves per-server webhooks and attaches the `ServerManager` chat listener. Idempotent. */
  async start(): Promise<void> {
    if (this.running) return;
    if (this.startPromise) return this.startPromise;

    const promise = this.startInternal();
    this.startPromise = promise;
    try {
      await promise;
    } finally {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    }
  }

  private async startInternal(): Promise<void> {
    await Promise.all([...this.servers.values()].map((state) => this.resolveServer(state)));
    this.manager.on('chat', this.onChatBound);
    this.running = true;

    let enabled = 0;
    for (const state of this.servers.values()) {
      if (state.webhookUrl !== null && state.disabledReason === null) {
        enabled += 1;
      }
    }
    this.logger?.info(
      { servers: this.servers.size, enabled, disabled: this.servers.size - enabled },
      'Chat relay started',
    );
  }

  /**
   * Detaches listeners and stops processing new chat events. By default drains pending
   * messages; `stop({ drain: false })` cancels queues and aborts in-flight requests immediately.
   */
  async stop(options: ChatRelayStopOptions = {}): Promise<void> {
    if (this.startPromise) {
      try {
        await this.startPromise;
      } catch {
        // A failed start leaves nothing to stop except any resolved state.
      }
    }

    if (this.running) {
      this.running = false;
      this.manager.off('chat', this.onChatBound);
    }

    if (options.drain === false) {
      for (const state of this.servers.values()) {
        if (state.queue.length > 0) {
          state.counters.cancelled += state.queue.length;
          state.queue.length = 0;
        }
        state.stopController.abort();
      }
      return;
    }

    await this.flush();
  }

  /** Resolves once every currently queued or in-flight message has finished processing. */
  async flush(): Promise<void> {
    for (;;) {
      const waits: Promise<void>[] = [];
      for (const state of this.servers.values()) {
        if (state.drainPromise === null && state.queue.length > 0) {
          this.ensureWorker(state);
        }
        if (state.drainPromise !== null) {
          waits.push(state.drainPromise);
        }
      }
      if (waits.length === 0) {
        return;
      }
      await Promise.all(waits);

      let stillPending = false;
      for (const state of this.servers.values()) {
        if (state.queue.length > 0 || state.drainPromise !== null) {
          stillPending = true;
          break;
        }
      }
      if (!stillPending) {
        return;
      }
    }
  }

  /** Returns a copy of one server's relay status/counters, or `undefined` if unconfigured. */
  getServerStatus(serverId: string): ChatRelayServerStatus | undefined {
    const state = this.servers.get(serverId);
    return state ? this.toStatus(state) : undefined;
  }

  /** Returns a stable snapshot of all server statuses and aggregate counters. */
  getSnapshot(): ChatRelaySnapshot {
    const servers = [...this.servers.values()].map((state) => this.toStatus(state));
    const totals = emptyCounters();
    for (const status of servers) {
      totals.enqueued += status.counters.enqueued;
      totals.sent += status.counters.sent;
      totals.failed += status.counters.failed;
      totals.dropped += status.counters.dropped;
      totals.cancelled += status.counters.cancelled;
      totals.retried += status.counters.retried;
      totals.ignored += status.counters.ignored;
    }
    totals.ignored += this.unknownIgnored;
    return { running: this.running, servers, totals };
  }

  private toStatus(state: ServerRuntime): ChatRelayServerStatus {
    const enabled = state.webhookUrl !== null && state.disabledReason === null;
    return {
      serverId: state.config.id,
      serverName: state.config.name,
      enabled,
      disabledReason: state.disabledReason,
      webhookResolved: state.webhookUrl !== null,
      pending: state.queue.length,
      inFlight: state.inFlight,
      counters: { ...state.counters },
      lastError: state.lastError,
      lastErrorAt: state.lastErrorAt,
      lastSentAt: state.lastSentAt,
    };
  }

  private async resolveServer(state: ServerRuntime): Promise<void> {
    state.stopController = new AbortController();
    state.inFlight = false;
    state.warnedFailure = false;

    const config = state.config;
    if (config.enabled === false) {
      this.disableServer(state, 'disabled', false);
      return;
    }

    const directUrl = typeof config.chatWebhookUrl === 'string' ? config.chatWebhookUrl.trim() : '';
    if (directUrl) {
      const normalized = normalizeWebhookUrl(directUrl);
      if (normalized === null) {
        this.disableServer(state, 'invalid_webhook', true);
        return;
      }
      state.webhookUrl = normalized;
      state.disabledReason = null;
      return;
    }

    const channelId =
      typeof config.logChannels?.chat === 'string' ? config.logChannels.chat.trim() : '';
    if (!channelId) {
      this.disableServer(state, 'missing_channel', false);
      return;
    }
    if (!this.resolver) {
      this.disableServer(state, 'missing_webhook', false);
      return;
    }

    let resolved: string | null | undefined;
    try {
      resolved = await this.resolver(config);
    } catch (error) {
      this.disableServer(state, 'resolve_failed', true, errorMessage(error));
      return;
    }

    const trimmed = typeof resolved === 'string' ? resolved.trim() : '';
    if (!trimmed) {
      this.disableServer(state, 'missing_webhook', false);
      return;
    }
    const normalized = normalizeWebhookUrl(trimmed);
    if (normalized === null) {
      this.disableServer(state, 'invalid_webhook', true);
      return;
    }
    state.webhookUrl = normalized;
    state.disabledReason = null;
  }

  private disableServer(
    state: ServerRuntime,
    reason: ChatRelayDisabledReason,
    warn: boolean,
    detail?: string,
  ): void {
    state.webhookUrl = null;
    state.disabledReason = reason;
    const meta =
      detail === undefined
        ? { serverId: state.config.id, reason }
        : { serverId: state.config.id, reason, detail };
    if (warn) {
      this.logger?.warn(meta, 'Chat relay disabled for server');
    } else {
      this.logger?.info(meta, 'Chat relay disabled for server');
    }
  }

  private handleChat(payload: ServerChatEvent): void {
    const state = this.servers.get(payload.serverId);
    if (!state) {
      this.unknownIgnored += 1;
      return;
    }
    if (state.disabledReason !== null || state.webhookUrl === null) {
      state.counters.ignored += 1;
      return;
    }

    const event = payload.event;
    const isAdmin = this.isAdminAtReceipt(payload);
    const content = formatChatMessage(event, {
      serverId: payload.serverId,
      serverName: payload.serverName || state.config.name,
      isAdmin,
      maxLength: this.maxContentLength,
    });
    const item: QueuedChatMessage = {
      body: JSON.stringify(buildChatWebhookPayload(content)),
      enqueuedAt: this.now(),
    };

    if (state.queue.length >= this.maxQueueSize) {
      const overflow = state.queue.length - this.maxQueueSize + 1;
      state.queue.splice(0, overflow);
      state.counters.dropped += overflow;
    }
    state.queue.push(item);
    state.counters.enqueued += 1;
    this.ensureWorker(state);
  }

  private isAdminAtReceipt(payload: ServerChatEvent): boolean {
    if (payload.event.channel.trim().toUpperCase() === 'ADMIN') {
      return true;
    }
    try {
      return this.manager.isLiveAdmin?.(payload.serverId, payload.event.playFabId) === true;
    } catch {
      return false;
    }
  }

  private ensureWorker(state: ServerRuntime): void {
    if (state.drainPromise !== null) {
      return;
    }
    const promise = this.drainServer(state)
      .catch((error: unknown) => {
        this.logger?.error(
          { serverId: state.config.id, error: errorMessage(error) },
          'Chat relay worker failed',
        );
      })
      .finally(() => {
        if (state.drainPromise === promise) {
          state.drainPromise = null;
        }
        if (state.queue.length > 0 && !state.stopController.signal.aborted) {
          this.ensureWorker(state);
        }
      });
    state.drainPromise = promise;
  }

  private async drainServer(state: ServerRuntime): Promise<void> {
    while (state.queue.length > 0) {
      if (state.stopController.signal.aborted) {
        state.counters.cancelled += state.queue.length;
        state.queue.length = 0;
        return;
      }
      const item = state.queue.shift();
      if (!item) {
        return;
      }
      await this.deliver(state, item);
    }
  }

  private async deliver(state: ServerRuntime, item: QueuedChatMessage): Promise<void> {
    const url = state.webhookUrl;
    if (!url) {
      state.counters.cancelled += 1;
      return;
    }

    state.inFlight = true;
    try {
      for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
        if (state.stopController.signal.aborted) {
          state.counters.cancelled += 1;
          return;
        }

        const timeoutSignal = this.createTimeoutSignal(this.requestTimeoutMs);
        const signal = AbortSignal.any([timeoutSignal, state.stopController.signal]);

        let response: Response;
        try {
          const request = Promise.resolve().then(() =>
            this.fetchFn(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: item.body,
              signal,
            }),
          );
          response = await raceWithAbort(request, signal);
        } catch (error) {
          if (state.stopController.signal.aborted) {
            state.counters.cancelled += 1;
            return;
          }
          const timedOut = timeoutSignal.aborted;
          const message = timedOut
            ? `timeout after ${this.requestTimeoutMs}ms`
            : errorMessage(error);
          if (attempt < this.maxAttempts) {
            const proceed = await this.waitForRetry(state, this.retryDelayMs(attempt));
            if (!proceed) {
              state.counters.cancelled += 1;
              return;
            }
            state.counters.retried += 1;
            continue;
          }
          this.recordFailure(state, message);
          return;
        }

        if (response.ok) {
          state.counters.sent += 1;
          state.lastSentAt = this.now();
          state.warnedFailure = false;
          return;
        }

        const statusSuffix = response.statusText ? ` ${response.statusText}` : '';
        const statusMessage = `HTTP ${response.status}${statusSuffix}`;
        const retryable = response.status === 429 || response.status >= 500;
        const delayForStatus =
          response.status === 429
            ? (retryAfterMs(response) ?? this.retryDelayMs(attempt))
            : this.retryDelayMs(attempt);
        cancelResponseBody(response);

        if (retryable && attempt < this.maxAttempts) {
          const proceed = await this.waitForRetry(state, delayForStatus);
          if (!proceed) {
            state.counters.cancelled += 1;
            return;
          }
          state.counters.retried += 1;
          continue;
        }
        this.recordFailure(state, statusMessage);
        return;
      }
    } finally {
      state.inFlight = false;
    }
  }

  private retryDelayMs(attempt: number): number {
    const exponential = this.retryBackoffMs * 2 ** (attempt - 1);
    return Math.min(MAX_RETRY_DELAY_MS, exponential);
  }

  private async waitForRetry(state: ServerRuntime, delayMs: number): Promise<boolean> {
    if (state.stopController.signal.aborted) {
      return false;
    }
    if (delayMs <= 0) {
      return !state.stopController.signal.aborted;
    }
    try {
      await this.sleepFn(delayMs, state.stopController.signal);
    } catch {
      return !state.stopController.signal.aborted;
    }
    return !state.stopController.signal.aborted;
  }

  private recordFailure(state: ServerRuntime, message: string): void {
    state.counters.failed += 1;
    state.lastError = message;
    state.lastErrorAt = this.now();
    if (!state.warnedFailure) {
      state.warnedFailure = true;
      this.logger?.warn(
        { serverId: state.config.id, error: message },
        'Chat webhook delivery failed',
      );
    } else {
      this.logger?.debug(
        { serverId: state.config.id, error: message },
        'Chat webhook delivery failed',
      );
    }
  }
}
