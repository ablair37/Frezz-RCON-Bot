import type { Logger } from 'pino';
import type {
  ServerLoginEvent,
  ServerLogoutEvent,
  ServerMatchStateEvent,
  ServerStateChangeEvent,
} from '../../servers/index.js';
import {
  formatJoin,
  formatLeave,
  formatWantedJoin,
  formatWantedLeave,
  type JoinFormatInput,
  type LeaveFormatInput,
} from './format.js';
import type {
  ActivityFeedName,
  ActivityFeedOptions,
  ActivityManager,
  ActivityPost,
  ActivityPostKind,
  ActivityServerConfig,
  ActivitySink,
  ActivityTimers,
  BanHistory,
  BanHistoryProvider,
} from './types.js';

export const DEFAULT_WANTED_THRESHOLD = 3;
export const DEFAULT_MAP_CHANGE_GRACE_MS = 120_000;
// Leave headroom after the application's initial four-second command drain.
const SHUTDOWN_FLUSH_TIMEOUT_MS = 3000;

const DEFAULT_TIMERS: ActivityTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
};

interface PresentPlayer {
  name: string;
  /** Epoch ms the player joined, or `null` when unknown. */
  joinedAt: number | null;
  /** Ban count from the join lookup; `null` until it resolves or when it failed. */
  totalBans: number | null;
}

interface PendingLeave {
  entry: PresentPlayer;
  leftAt: number;
  timer: NodeJS.Timeout;
}

interface ServerRuntime {
  config: ActivityServerConfig;
  present: Map<string, PresentPlayer>;
  pendingLeaves: Map<string, PendingLeave>;
  /** Leaves before this epoch ms are held as possible map-change carryovers. */
  transitionUntil: number;
  /** Serializes this server's posts so a leave never overtakes its join. */
  chain: Promise<void>;
}

function normalizeId(id: string): string {
  return id.trim().toUpperCase();
}

function channelFor(config: ActivityServerConfig, feed: ActivityFeedName): string | null {
  const id = config.logChannels?.[feed];
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

/**
 * Posts player joins (with a ban-history summary) and leaves to each server's `activity`
 * channel, and joins/leaves of players with `wantedThreshold`+ bans to its `wanted` channel.
 *
 * - Map changes: after `leaving_map`, a leave is held for `mapChangeGraceMs`; if the player
 *   logs back in within that window, neither the leave nor the re-join is posted.
 * - A login for a player already present is ignored, so duplicate logins don't re-announce.
 * - Each server keeps its own state and post queue; a failing lookup or sink never affects
 *   another server, and failed lookups are not cached.
 */
export class ActivityFeed {
  private readonly manager: ActivityManager;
  private readonly banHistory: BanHistoryProvider;
  private readonly sink: ActivitySink;
  private readonly logger: Logger | undefined;
  private readonly timers: ActivityTimers;
  private readonly wantedThreshold: number;
  private readonly graceMs: number;
  private readonly servers = new Map<string, ServerRuntime>();
  private running = false;
  private generation = 0;
  private stopping: Promise<void> | undefined;

  private readonly onLogin = (payload: ServerLoginEvent): void => {
    this.guard(payload.serverId, 'login', () => this.handleLogin(payload));
  };
  private readonly onLogout = (payload: ServerLogoutEvent): void => {
    this.guard(payload.serverId, 'logout', () => this.handleLogout(payload));
  };
  private readonly onMatchState = (payload: ServerMatchStateEvent): void => {
    this.guard(payload.serverId, 'matchstate', () => this.handleMatchState(payload));
  };
  private readonly onStateChange = (payload: ServerStateChangeEvent): void => {
    this.guard(payload.serverId, 'stateChange', () => this.handleStateChange(payload));
  };

  constructor(options: ActivityFeedOptions) {
    this.manager = options.manager;
    this.banHistory = options.banHistory;
    this.sink = options.sink;
    this.logger = options.logger?.child({ component: 'ActivityFeed' });
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.wantedThreshold = options.wantedThreshold ?? DEFAULT_WANTED_THRESHOLD;
    this.graceMs = options.mapChangeGraceMs ?? DEFAULT_MAP_CHANGE_GRACE_MS;
    if (!Number.isInteger(this.wantedThreshold) || this.wantedThreshold < 1) {
      throw new RangeError('wantedThreshold must be a positive integer');
    }
    if (!Number.isFinite(this.graceMs) || this.graceMs < 0) {
      throw new RangeError('mapChangeGraceMs must be a non-negative number');
    }

    for (const config of options.config.servers) {
      if (this.servers.has(config.id)) {
        throw new Error(`Duplicate server id "${config.id}" in activity feed config`);
      }
      this.servers.set(config.id, {
        config,
        present: new Map(),
        pendingLeaves: new Map(),
        transitionUntil: 0,
        chain: Promise.resolve(),
      });
    }
  }

  /** Attaches listeners; idempotent while running. Throws until an in-flight stop completes. */
  start(): void {
    if (this.running) return;
    if (this.stopping) throw new Error('Activity feed is still stopping');
    this.running = true;
    this.manager.on('login', this.onLogin);
    this.manager.on('logout', this.onLogout);
    this.manager.on('matchstate', this.onMatchState);
    this.manager.on('stateChange', this.onStateChange);
  }

  /**
   * Detaches listeners and drains for at most three seconds. A timeout abandons queued
   * work; a sink call already in flight cannot be cancelled by this interface.
   */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.running) {
      this.running = false;
      this.manager.off('login', this.onLogin);
      this.manager.off('logout', this.onLogout);
      this.manager.off('matchstate', this.onMatchState);
      this.manager.off('stateChange', this.onStateChange);
    }
    for (const state of this.servers.values()) {
      this.dropPendingLeaves(state);
    }
    this.stopping = this.drainForShutdown().finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  private async drainForShutdown(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timedOut = await Promise.race([
        this.flush().then(() => false),
        new Promise<boolean>((resolve) => {
          timer = this.timers.setTimeout(() => {
            // Invalidate synchronously: a lookup may settle before the race resumes.
            this.generation += 1;
            resolve(true);
          }, SHUTDOWN_FLUSH_TIMEOUT_MS);
        }),
      ]);
      if (timedOut) {
        this.logger?.warn(
          { timeoutMs: SHUTDOWN_FLUSH_TIMEOUT_MS },
          'Activity feed shutdown timed out; abandoning queued posts',
        );
      }
    } finally {
      if (timer !== undefined) this.timers.clearTimeout(timer);
      // Invalidate late continuations before allowing a new lifecycle to start.
      this.generation += 1;
      for (const state of this.servers.values()) {
        state.chain = Promise.resolve();
        // Events missed while stopped make the previous presence snapshot unreliable.
        state.present.clear();
        state.transitionUntil = 0;
      }
    }
  }

  /** Resolves once every queued post has been delivered (or has failed). */
  async flush(): Promise<void> {
    for (;;) {
      const chains = [...this.servers.values()].map((state) => state.chain);
      await Promise.all(chains);
      const settled = [...this.servers.values()].every((state, i) => state.chain === chains[i]);
      if (settled) return;
    }
  }

  /** Number of leaves currently held as possible map-change carryovers on a server. */
  pendingLeaveCount(serverId: string): number {
    return this.servers.get(serverId)?.pendingLeaves.size ?? 0;
  }

  private guard(serverId: string, context: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.logger?.error({ err: error, serverId, context }, 'Activity feed handler failed');
    }
  }

  private handleLogin(payload: ServerLoginEvent): void {
    const state = this.servers.get(payload.serverId);
    if (!state) return;

    const id = normalizeId(payload.player.playFabId || payload.event.playFabId);
    const pending = state.pendingLeaves.get(id);
    if (pending) {
      // Map-change carryover: the player came straight back. Post neither the leave nor the join.
      this.timers.clearTimeout(pending.timer);
      state.pendingLeaves.delete(id);
      // Restore the same object: a still-pending join lookup writes totalBans onto it.
      const name = payload.player.name || payload.event.name;
      if (name) pending.entry.name = name;
      state.present.set(id, pending.entry);
      return;
    }
    if (state.present.has(id)) {
      return;
    }

    const entry: PresentPlayer = {
      name: payload.player.name || payload.event.name,
      joinedAt: payload.player.joinedAt.getTime(),
      totalBans: null,
    };
    state.present.set(id, entry);
    const serverName = payload.serverName || state.config.name;

    this.enqueue(state, async (generation) => {
      let history: BanHistory | null;
      try {
        history = await this.banHistory(id);
        entry.totalBans = history.totalBans;
      } catch (error) {
        history = null;
        this.logger?.warn(
          { err: error, serverId: state.config.id, playFabId: id },
          'Ban history lookup failed',
        );
      }
      const input: JoinFormatInput = {
        serverName,
        playerName: entry.name,
        playFabId: id,
        history,
      };
      await this.post(state, 'activity', 'join', id, entry, formatJoin(input), generation);
      if (this.isWanted(entry)) {
        await this.post(state, 'wanted', 'join', id, entry, formatWantedJoin(input), generation);
      }
    });
  }

  private handleLogout(payload: ServerLogoutEvent): void {
    const state = this.servers.get(payload.serverId);
    if (!state) return;

    const id = normalizeId(payload.player?.playFabId ?? payload.event.playFabId);
    if (state.pendingLeaves.has(id)) {
      return;
    }
    const known = state.present.get(id);
    // A player the feed never saw join (online before the bot connected) has no known session
    // start: ServerConnection's joinedAt is only when its first playerlist refresh saw them.
    const entry: PresentPlayer = known ?? {
      name: payload.player?.name || payload.event.name,
      joinedAt: null,
      totalBans: null,
    };
    state.present.delete(id);

    const leftAt = this.timers.now();
    const serverName = payload.serverName || state.config.name;

    if (leftAt < state.transitionUntil && this.graceMs > 0) {
      const timer = this.timers.setTimeout(() => {
        const held = state.pendingLeaves.get(id);
        if (!held || held.timer !== timer) return;
        state.pendingLeaves.delete(id);
        this.enqueueLeave(state, id, held.entry, held.leftAt, serverName);
      }, this.graceMs);
      state.pendingLeaves.set(id, { entry, leftAt, timer });
      return;
    }

    this.enqueueLeave(state, id, entry, leftAt, serverName);
  }

  private handleMatchState(payload: ServerMatchStateEvent): void {
    const state = this.servers.get(payload.serverId);
    if (!state) return;
    if (payload.event.state === 'leaving_map') {
      state.transitionUntil = this.timers.now() + this.graceMs;
    }
  }

  private handleStateChange(payload: ServerStateChangeEvent): void {
    const state = this.servers.get(payload.serverId);
    if (!state || payload.connected) return;
    // The RCON link dropped: we can't see who is still online, so forget everyone without
    // posting leaves. Players already online when it comes back are not re-announced.
    this.dropPendingLeaves(state);
    state.present.clear();
    state.transitionUntil = 0;
  }

  private enqueueLeave(
    state: ServerRuntime,
    id: string,
    entry: PresentPlayer,
    leftAt: number,
    serverName: string,
  ): void {
    this.enqueue(state, async (generation) => {
      const input: LeaveFormatInput = {
        serverName,
        playerName: entry.name,
        playFabId: id,
        sessionMs: entry.joinedAt === null ? null : leftAt - entry.joinedAt,
      };
      await this.post(state, 'activity', 'leave', id, entry, formatLeave(input), generation);
      if (this.isWanted(entry)) {
        await this.post(state, 'wanted', 'leave', id, entry, formatWantedLeave(input), generation);
      }
    });
  }

  private isWanted(entry: PresentPlayer): boolean {
    return entry.totalBans !== null && entry.totalBans >= this.wantedThreshold;
  }

  private dropPendingLeaves(state: ServerRuntime): void {
    for (const pending of state.pendingLeaves.values()) {
      this.timers.clearTimeout(pending.timer);
    }
    state.pendingLeaves.clear();
  }

  private enqueue(state: ServerRuntime, task: (generation: number) => Promise<void>): void {
    const generation = this.generation;
    state.chain = state.chain
      .then(() => {
        if (generation === this.generation) return task(generation);
      })
      .catch((error: unknown) => {
        this.logger?.error({ err: error, serverId: state.config.id }, 'Activity feed task failed');
      });
  }

  private async post(
    state: ServerRuntime,
    feed: ActivityFeedName,
    kind: ActivityPostKind,
    playFabId: string,
    entry: PresentPlayer,
    content: string,
    generation: number,
  ): Promise<void> {
    if (generation !== this.generation) return;
    const channelId = channelFor(state.config, feed);
    if (channelId === null) return;
    const post: ActivityPost = {
      feed,
      kind,
      channelId,
      serverId: state.config.id,
      serverName: state.config.name,
      playFabId,
      playerName: entry.name,
      totalBans: entry.totalBans,
      content,
    };
    try {
      await this.sink(post);
    } catch (error) {
      this.logger?.warn(
        { err: error, serverId: state.config.id, feed, kind },
        'Activity post delivery failed',
      );
    }
  }
}
