import type { Logger } from 'pino';
import type { ServerAnnouncementsConfig } from '../../config/index.js';
import { sanitizeRconFreeText } from '../../rcon/text.js';
import type {
  ServerLoginEvent,
  ServerMatchStateEvent,
  ServerStateChangeEvent,
} from '../../servers/index.js';
import {
  AnnouncementError,
  MAX_ANNOUNCEMENT_INTERVAL_MINUTES,
  MAX_ANNOUNCEMENT_LENGTH,
  MAX_ANNOUNCEMENT_MESSAGES,
  resolveAnnouncementsConfig,
  validateAnnouncementMessage,
  type AnnouncementServerConfig,
  type AnnouncementServiceOptions,
  type AnnouncementStore,
  type AnnouncementsManagerLike,
  type AnnouncementsServiceLike,
} from './types.js';

const MINUTE_MS = 60_000;
const DEFAULT_STOP_TIMEOUT_MS = 3_000;
const DEFAULT_JOIN_COOLDOWN_MS = 60_000;
const MAX_JOIN_PLAYER_NAME = 32;

interface ServerRuntimeState {
  serverId: string;
  serverName: string;
  config: ServerAnnouncementsConfig;
  messages: string[];
  loadedFromStore: boolean;
  nextIndex: number;
  /** Last `nextIndex` known to be stored; `null` when nothing was loaded or saved yet. */
  persistedIndex: number | null;
  rotationSaving: boolean;
  lastRandomIndex: number | null;
  timer: NodeJS.Timeout | null;
  mutationTail: Promise<unknown>;
  lastJoinWelcomeAt: Map<string, number>;
}

/**
 * Per-server scheduled announcements, rotating MOTD, join welcomes, and match-start messages.
 *
 * - Timers run only while the target server is connected, clear on disconnect, and resume
 *   without catch-up bursts.
 * - Live edits persist through `AnnouncementStore` before updating in-memory rotation state.
 * - The sequential rotation position is saved best-effort so a restart resumes where it left
 *   off; if it cannot be loaded or saved, the rotation keeps running in memory.
 * - The `onJoin` cooldown is in memory only, so a restart can repeat one welcome.
 * - Shutdown stops all timers, detaches listeners, and awaits in-flight RCON sends with a bound.
 */
export class AnnouncementService implements AnnouncementsServiceLike {
  private readonly servers = new Map<string, ServerRuntimeState>();
  private readonly manager: AnnouncementsManagerLike;
  private readonly store: AnnouncementStore;
  private readonly logger: Logger | undefined;
  private readonly random: () => number;
  private readonly joinCooldownMs: number;
  private readonly inFlight = new Set<Promise<void>>();

  private started = false;
  private stopped = false;
  private listenersAttached = false;
  private stopPromise: Promise<void> | undefined;

  private readonly onStateChange = (payload: ServerStateChangeEvent): void => {
    this.handleStateChange(payload);
  };
  private readonly onLogin = (payload: ServerLoginEvent): void => {
    this.handleLogin(payload);
  };
  private readonly onMatchState = (payload: ServerMatchStateEvent): void => {
    this.handleMatchState(payload);
  };

  constructor(options: AnnouncementServiceOptions) {
    this.manager = options.manager;
    this.store = options.store;
    this.logger = options.logger?.child({ component: 'AnnouncementService' });
    this.random = options.random ?? Math.random;
    this.joinCooldownMs =
      options.joinCooldownMs !== undefined &&
      Number.isFinite(options.joinCooldownMs) &&
      options.joinCooldownMs >= 0
        ? options.joinCooldownMs
        : DEFAULT_JOIN_COOLDOWN_MS;

    for (const server of options.servers) {
      if (this.servers.has(server.id)) {
        throw new Error(`Duplicate server id "${server.id}" in AnnouncementService`);
      }
      const resolved = resolveAnnouncementsConfig(server.announcements);
      this.servers.set(server.id, {
        serverId: server.id,
        serverName: server.name,
        config: resolved,
        messages: [...resolved.messages],
        loadedFromStore: false,
        nextIndex: 0,
        persistedIndex: null,
        rotationSaving: false,
        lastRandomIndex: null,
        timer: null,
        mutationTail: Promise.resolve(),
        lastJoinWelcomeAt: new Map(),
      });
    }
  }

  /** Loads persisted per-server lists, attaches RCON event listeners, and starts connected timers. */
  async start(): Promise<void> {
    if (this.started || this.stopped) {
      return;
    }

    const serverIds = [...this.servers.keys()];
    const [saved, positions] = await Promise.all([
      this.store.getAll(serverIds),
      this.loadRotationPositions(serverIds),
    ]);
    if (this.stopped) {
      return;
    }

    await Promise.all(
      [...this.servers.values()].map((state) =>
        this.enqueueMutation(state, () => {
          if (!state.loadedFromStore) {
            const record = saved.get(state.serverId);
            if (record) {
              state.messages = [...record.messages];
            }
            state.loadedFromStore = true;
            state.lastRandomIndex = null;
          }
          const position = positions.get(state.serverId);
          state.persistedIndex = position ?? null;
          state.nextIndex =
            position !== undefined && state.messages.length > 0
              ? position % state.messages.length
              : 0;
          return Promise.resolve();
        }),
      ),
    );
    if (this.stopped) {
      return;
    }

    this.attachListeners();
    this.started = true;

    for (const state of this.servers.values()) {
      if (state.config.enabled && this.isConnected(state.serverId)) {
        this.scheduleNextTick(state);
      }
    }
  }

  private async loadRotationPositions(serverIds: readonly string[]): Promise<Map<string, number>> {
    try {
      return await this.store.getRotationPositions(serverIds);
    } catch (error) {
      this.logger?.warn(
        { err: error },
        'Failed to load announcement rotation positions; rotations start at the first message',
      );
      return new Map();
    }
  }

  /** Saves the latest position in the background, one write per server at a time. */
  private persistRotation(state: ServerRuntimeState): void {
    if (!this.started || state.rotationSaving || state.nextIndex === state.persistedIndex) {
      return;
    }
    state.rotationSaving = true;
    void this.trackPromise(this.saveRotation(state));
  }

  private async saveRotation(state: ServerRuntimeState): Promise<void> {
    try {
      // Re-check after each write: the rotation may have moved while it was in flight.
      while (state.nextIndex !== state.persistedIndex) {
        const nextIndex = state.nextIndex;
        try {
          await this.store.saveRotationPosition(state.serverId, nextIndex);
        } catch (error) {
          this.logger?.warn(
            { err: error, serverId: state.serverId },
            'Failed to save announcement rotation position; rotation continues in memory',
          );
          return;
        }
        state.persistedIndex = nextIndex;
      }
    } finally {
      state.rotationSaving = false;
    }
  }

  /** Immediately detaches listeners and clears every timer handle without waiting for sends. */
  detach(): void {
    this.stopped = true;
    this.started = false;
    this.detachListeners();
    for (const state of this.servers.values()) {
      this.clearServerTimer(state);
      state.lastJoinWelcomeAt.clear();
    }
  }

  /** Detaches listeners, clears all timers, and waits up to `timeoutMs` for active tasks. */
  stop(options?: { timeoutMs?: number }): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopPromise = this.performStop(options);
    return this.stopPromise;
  }

  private async performStop(options?: { timeoutMs?: number }): Promise<void> {
    this.detach();
    if (this.inFlight.size === 0) {
      return;
    }

    const timeoutMs =
      options?.timeoutMs !== undefined &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_STOP_TIMEOUT_MS;

    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.inFlight]),
        new Promise<void>((resolve) => {
          timeoutHandle = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  getServerConfig(serverId: string): ServerAnnouncementsConfig | undefined {
    return this.servers.get(serverId)?.config;
  }

  listMessages(serverId: string): Promise<string[]> {
    const state = this.requireServer(serverId);
    return this.enqueueMutation(state, async () => {
      await this.ensureServerLoaded(state);
      return [...state.messages];
    });
  }

  addMessage(
    serverId: string,
    rawMessage: string,
    actorId?: string,
  ): Promise<{ messages: string[]; message: string }> {
    const state = this.requireServer(serverId);
    const validated = validateAnnouncementMessage(rawMessage);
    if (!validated.ok) {
      return Promise.reject(new AnnouncementError(validated.error));
    }
    return this.enqueueMutation(state, async () => {
      await this.ensureServerLoaded(state);
      if (state.messages.length >= MAX_ANNOUNCEMENT_MESSAGES) {
        throw new AnnouncementError(
          `Cannot store more than ${MAX_ANNOUNCEMENT_MESSAGES} announcements per server.`,
        );
      }
      const next = [...state.messages, validated.message];
      await this.store.save(serverId, next, actorId);
      state.messages = next;
      return { messages: [...next], message: validated.message };
    });
  }

  removeMessage(serverId: string, oneBasedIndex: number, actorId?: string): Promise<string> {
    const state = this.requireServer(serverId);
    return this.enqueueMutation(state, async () => {
      await this.ensureServerLoaded(state);
      if (state.messages.length === 0) {
        throw new AnnouncementError('There are no announcement messages to remove.');
      }
      const zeroIndex = this.validateIndex(oneBasedIndex, state.messages.length, 'index');
      const removed = state.messages[zeroIndex]!;
      const next = state.messages.filter((_, idx) => idx !== zeroIndex);
      await this.store.save(serverId, next, actorId);
      state.messages = next;
      if (next.length === 0) {
        state.nextIndex = 0;
        state.lastRandomIndex = null;
      } else {
        if (zeroIndex < state.nextIndex) {
          state.nextIndex -= 1;
        }
        state.nextIndex %= next.length;
        if (state.lastRandomIndex === zeroIndex) {
          state.lastRandomIndex = null;
        } else if (state.lastRandomIndex !== null && zeroIndex < state.lastRandomIndex) {
          state.lastRandomIndex -= 1;
        }
      }
      this.persistRotation(state);
      return removed;
    });
  }

  reorderMessage(
    serverId: string,
    fromOneBased: number,
    toOneBased: number,
    actorId?: string,
  ): Promise<string[]> {
    const state = this.requireServer(serverId);
    return this.enqueueMutation(state, async () => {
      await this.ensureServerLoaded(state);
      if (state.messages.length === 0) {
        throw new AnnouncementError('There are no announcement messages to reorder.');
      }
      const fromIndex = this.validateIndex(fromOneBased, state.messages.length, 'index');
      const toIndex = this.validateIndex(toOneBased, state.messages.length, 'to');
      if (fromIndex === toIndex) {
        return [...state.messages];
      }
      const next = [...state.messages];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved!);
      await this.store.save(serverId, next, actorId);
      state.messages = next;
      state.nextIndex = Math.min(state.nextIndex, next.length - 1);
      state.lastRandomIndex = null;
      this.persistRotation(state);
      return [...next];
    });
  }

  private requireServer(serverId: string): ServerRuntimeState {
    const state = this.servers.get(serverId);
    if (!state) {
      throw new AnnouncementError(`Unknown server "${serverId}".`);
    }
    return state;
  }

  private validateIndex(oneBased: number, count: number, label: string): number {
    if (!Number.isSafeInteger(oneBased) || oneBased < 1 || oneBased > count) {
      throw new AnnouncementError(`\`${label}\` must be a whole number between 1 and ${count}.`);
    }
    return oneBased - 1;
  }

  private async ensureServerLoaded(state: ServerRuntimeState): Promise<void> {
    if (state.loadedFromStore) {
      return;
    }
    const record = await this.store.get(state.serverId);
    if (record) {
      state.messages = [...record.messages];
    }
    state.loadedFromStore = true;
  }

  private enqueueMutation<T>(state: ServerRuntimeState, work: () => Promise<T>): Promise<T> {
    const run = state.mutationTail.catch(() => undefined).then(work);
    const tracked = this.trackPromise(
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    state.mutationTail = tracked;
    return run;
  }

  private attachListeners(): void {
    if (this.listenersAttached) {
      return;
    }
    this.listenersAttached = true;
    this.manager.on('stateChange', this.onStateChange);
    this.manager.on('login', this.onLogin);
    this.manager.on('matchstate', this.onMatchState);
  }

  private detachListeners(): void {
    if (!this.listenersAttached) {
      return;
    }
    this.listenersAttached = false;
    this.manager.off('stateChange', this.onStateChange);
    this.manager.off('login', this.onLogin);
    this.manager.off('matchstate', this.onMatchState);
  }

  private isConnected(serverId: string): boolean {
    return this.manager.getServerState(serverId)?.connected === true;
  }

  private handleStateChange(payload: ServerStateChangeEvent): void {
    if (!this.started || this.stopped) {
      return;
    }
    const state = this.servers.get(payload.serverId);
    if (!state) {
      return;
    }
    if (!payload.connected) {
      this.clearServerTimer(state);
      return;
    }
    if (state.config.enabled && state.timer === null) {
      this.scheduleNextTick(state);
    }
  }

  private handleLogin(payload: ServerLoginEvent): void {
    if (!this.started || this.stopped) {
      return;
    }
    const state = this.servers.get(payload.serverId);
    if (!state || !state.config.enabled || !state.config.onJoin) {
      return;
    }
    if (!this.isConnected(payload.serverId)) {
      return;
    }
    if (this.joinCooldownMs > 0) {
      const now = Date.now();
      const playerKey = payload.player.playFabId.toUpperCase();
      const lastSent = state.lastJoinWelcomeAt.get(playerKey);
      if (lastSent !== undefined && now - lastSent < this.joinCooldownMs) {
        return;
      }
      state.lastJoinWelcomeAt.set(playerKey, now);
      if (state.lastJoinWelcomeAt.size > 500) {
        for (const [key, timestamp] of state.lastJoinWelcomeAt) {
          if (now - timestamp >= this.joinCooldownMs) {
            state.lastJoinWelcomeAt.delete(key);
          }
        }
      }
    }
    const safePlayer = sanitizeRconFreeText(payload.player.name, MAX_JOIN_PLAYER_NAME) || 'Player';
    const rendered = state.config.onJoin.replaceAll('{player}', safePlayer);
    void this.trackSend(payload.serverId, rendered, 'onJoin');
  }

  private handleMatchState(payload: ServerMatchStateEvent): void {
    if (!this.started || this.stopped) {
      return;
    }
    const state = this.servers.get(payload.serverId);
    if (!state || !state.config.enabled || !state.config.onMatchStart) {
      return;
    }
    if (payload.event.state !== 'in_progress' || payload.previousState === 'in_progress') {
      return;
    }
    if (!this.isConnected(payload.serverId)) {
      return;
    }
    if (
      !state.config.sendWhenEmpty &&
      this.manager.getOnlinePlayers(payload.serverId).length === 0
    ) {
      return;
    }
    void this.trackSend(payload.serverId, state.config.onMatchStart, 'onMatchStart');
  }

  private scheduleNextTick(state: ServerRuntimeState): void {
    if (!this.started || this.stopped || !state.config.enabled || state.timer !== null) {
      return;
    }
    const safeMinutes = Math.min(
      MAX_ANNOUNCEMENT_INTERVAL_MINUTES,
      Math.max(1, Math.floor(state.config.intervalMinutes)),
    );
    const intervalMs = safeMinutes * MINUTE_MS;
    state.timer = setTimeout(() => {
      state.timer = null;
      void this.trackPromise(this.onTimerTick(state));
    }, intervalMs);
  }

  private clearServerTimer(state: ServerRuntimeState): void {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  private async onTimerTick(state: ServerRuntimeState): Promise<void> {
    if (
      !this.started ||
      this.stopped ||
      !state.config.enabled ||
      !this.isConnected(state.serverId)
    ) {
      return;
    }

    const shouldSend =
      state.messages.length > 0 &&
      (state.config.sendWhenEmpty || this.manager.getOnlinePlayers(state.serverId).length > 0);

    if (shouldSend) {
      const selected = this.selectNextMessage(state);
      this.persistRotation(state);
      if (selected !== null) {
        await this.dispatchSay(state.serverId, selected, 'scheduled');
      }
    }

    if (this.started && !this.stopped && state.config.enabled && this.isConnected(state.serverId)) {
      this.scheduleNextTick(state);
    }
  }

  private selectNextMessage(state: ServerRuntimeState): string | null {
    const count = state.messages.length;
    if (count === 0) {
      return null;
    }
    if (state.config.order === 'random') {
      if (count === 1) {
        state.lastRandomIndex = 0;
        return state.messages[0]!;
      }
      const prev = state.lastRandomIndex;
      const poolSize = prev !== null && prev < count ? count - 1 : count;
      const rawPick = Math.min(poolSize - 1, Math.max(0, Math.floor(this.random() * poolSize)));
      const index = prev !== null && prev < count && rawPick >= prev ? rawPick + 1 : rawPick;
      state.lastRandomIndex = index;
      return state.messages[index]!;
    }

    const index = state.nextIndex % count;
    state.nextIndex = (index + 1) % count;
    return state.messages[index]!;
  }

  private trackSend(serverId: string, rawText: string, source: string): Promise<void> {
    return this.trackPromise(this.dispatchSay(serverId, rawText, source));
  }

  private async dispatchSay(serverId: string, rawText: string, source: string): Promise<void> {
    if (this.stopped) {
      return;
    }
    const sanitized = sanitizeRconFreeText(rawText, MAX_ANNOUNCEMENT_LENGTH);
    if (!sanitized) {
      return;
    }
    try {
      await this.manager.send(serverId, `say ${sanitized}`);
    } catch (error) {
      this.logger?.warn({ err: error, serverId, source }, 'Failed to send server announcement');
    }
  }

  private trackPromise(promise: Promise<void>): Promise<void> {
    this.inFlight.add(promise);
    void promise.finally(() => {
      this.inFlight.delete(promise);
    });
    return promise;
  }
}

export type { AnnouncementServerConfig };
