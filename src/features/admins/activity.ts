import type { Logger } from 'pino';
import type {
  ServerAdminListDiffEvent,
  ServerAdminListRecoveredEvent,
  ServerLoginEvent,
  ServerLogoutEvent,
  ServerManager,
  ServerStateChangeEvent,
} from '../../servers/index.js';
import type {
  AdminActivityRecord,
  AdminActivityStore,
  AdminServerConnectionLike,
} from './types.js';
import {
  optionalTrimmed,
  requirePlayFabId,
  requireServerId,
  requireValidDate,
} from './validation.js';

/** YYYY-MM-DD UTC date key used by AdminActivityModel. */
export function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Midnight UTC at the start of `date`'s UTC day. */
export function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Next midnight UTC after `date`'s UTC day. */
export function nextUtcMidnight(date: Date): Date {
  const start = startOfUtcDay(date);
  return new Date(start.getTime() + 24 * 60 * 60 * 1000);
}

export interface ActivitySegment {
  date: string;
  startedAt: Date;
  endedAt: Date;
  durationSeconds: number;
}

/**
 * Splits a [startedAt, endedAt] interval across UTC day boundaries so a session crossing
 * midnight becomes one row per day and never loses time. A zero-length interval returns
 * one zero-duration segment.
 */
export function splitSessionAtUtcMidnight(startedAt: Date, endedAt: Date): ActivitySegment[] {
  const startMs = startedAt.getTime();
  const endMs = Math.max(startMs, endedAt.getTime());
  if (endMs === startMs) {
    return [
      {
        date: utcDateKey(startedAt),
        startedAt: new Date(startMs),
        endedAt: new Date(endMs),
        durationSeconds: 0,
      },
    ];
  }

  const segments: ActivitySegment[] = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const cursorDate = new Date(cursor);
    const midnight = nextUtcMidnight(cursorDate).getTime();
    const segmentEnd = Math.min(endMs, midnight);
    const segmentStartDate = new Date(cursor);
    segments.push({
      date: utcDateKey(segmentStartDate),
      startedAt: segmentStartDate,
      endedAt: new Date(segmentEnd),
      durationSeconds: Math.floor((segmentEnd - cursor) / 1000),
    });
    cursor = segmentEnd;
  }
  return segments;
}

export interface ActiveAdminSession {
  serverId: string;
  playFabId: string;
  adminName: string;
  startedAt: Date;
}

interface ActiveSessionState extends ActiveAdminSession {
  opening?: Promise<void>;
}

export interface StartSessionInput {
  serverId: string;
  playFabId: string;
  adminName?: string;
  startedAt?: Date;
}

export interface StartSessionResult {
  created: boolean;
  session: ActiveAdminSession;
}

export interface EndSessionInput {
  serverId: string;
  playFabId: string;
  endedAt?: Date;
}

export interface EndSessionResult {
  closed: boolean;
  seconds: number;
}

export interface RecoveryOptions {
  now?: Date;
  /** Decide whether a persisted open session still belongs to a live admin on that server. */
  isAdminOnline?: (serverId: string, playFabId: string) => boolean;
}

export interface RecoveryResult {
  closed: number;
  continued: number;
  closedSeconds: number;
}

export interface StopResult {
  closed: number;
  seconds: number;
}

export interface AdminActivityTrackerOptions {
  store: AdminActivityStore;
  now?: () => Date;
  logger?: Logger;
}

export type AdminEventManager = Pick<ServerManager, 'on' | 'off' | 'isLiveAdmin' | 'getServer'>;

function sessionKey(serverId: string, playFabId: string): string {
  return `${serverId}\u0000${playFabId}`;
}

function hasActivityEnabled(server: AdminServerConnectionLike | undefined): boolean {
  return server === undefined || server.config.saveAdminActivity !== false;
}

/**
 * Persisted admin playtime sessions.
 *
 * - Starting a session writes an open row immediately so a crash/restart can recover it.
 * - Ending/rolling over splits at UTC midnight into one row per day (AdminActivityModel bucket).
 * - Restart recovery either closes stale open rows at `now` or continues them when the admin
 *   is still online, never dropping elapsed time.
 */
export class AdminActivityTracker {
  readonly store: AdminActivityStore;
  private readonly nowFn: () => Date;
  private readonly logger: Logger | undefined;
  private readonly active = new Map<string, ActiveSessionState>();

  constructor(options: AdminActivityTrackerOptions) {
    this.store = options.store;
    this.nowFn = options.now ?? (() => new Date());
    this.logger = options.logger;
  }

  now(): Date {
    return this.nowFn();
  }

  getActiveSessions(): ActiveAdminSession[] {
    return [...this.active.values()].map((session) => ({
      serverId: session.serverId,
      playFabId: session.playFabId,
      adminName: session.adminName,
      startedAt: new Date(session.startedAt),
    }));
  }

  async startSession(input: StartSessionInput): Promise<StartSessionResult> {
    const serverId = requireServerId(input.serverId);
    const playFabId = requirePlayFabId(input.playFabId);
    const startedAt = requireValidDate(input.startedAt ?? this.nowFn(), 'startedAt');
    const adminName = optionalTrimmed(input.adminName) ?? playFabId;
    const key = sessionKey(serverId, playFabId);
    const existing = this.active.get(key);
    if (existing) {
      return {
        created: false,
        session: {
          serverId: existing.serverId,
          playFabId: existing.playFabId,
          adminName: existing.adminName,
          startedAt: new Date(existing.startedAt),
        },
      };
    }

    const session: ActiveSessionState = { serverId, playFabId, adminName, startedAt };
    this.active.set(key, session);
    const opening = this.store.createOpenActivity({
      playFabId,
      adminName,
      serverId,
      date: utcDateKey(startedAt),
      startedAt,
      durationSeconds: 0,
    });
    session.opening = opening;
    try {
      await opening;
    } catch (error) {
      if (this.active.get(key) === session) this.active.delete(key);
      throw error;
    } finally {
      if (session.opening === opening) delete session.opening;
    }
    return {
      created: true,
      session: {
        serverId,
        playFabId,
        adminName,
        startedAt: new Date(startedAt),
      },
    };
  }

  async endSession(input: EndSessionInput): Promise<EndSessionResult> {
    const serverId = requireServerId(input.serverId);
    const playFabId = requirePlayFabId(input.playFabId);
    const endedAt = requireValidDate(input.endedAt ?? this.nowFn(), 'endedAt');
    const key = sessionKey(serverId, playFabId);
    const session = this.active.get(key);

    if (session && session.startedAt <= endedAt) {
      // Detach before waiting on storage. A later add/login must be able to start a new
      // session, and this older close must never delete that replacement.
      this.active.delete(key);
      let openingSucceeded = true;
      if (session.opening) {
        openingSucceeded = await session.opening.then(
          () => true,
          () => false,
        );
      }
      if (!openingSucceeded) {
        return { closed: false, seconds: 0 };
      }
      const seconds = await this.closeIntoStore(session, endedAt);
      return { closed: true, seconds };
    }

    // No in-memory session (e.g. after restart recovery kept the row open): close persisted rows.
    const openRows = (await this.store.findOpenActivity()).filter(
      (row) =>
        row.serverId === serverId &&
        row.playFabId.toUpperCase() === playFabId &&
        row.startedAt <= endedAt,
    );
    if (openRows.length === 0) {
      return { closed: false, seconds: 0 };
    }
    let seconds = 0;
    for (const row of openRows) {
      seconds += await this.closeRecord(row, endedAt);
    }
    return { closed: true, seconds };
  }

  /**
   * Persists UTC-day boundaries crossed by active sessions AND persisted open rows (including
   * rows loaded by a fresh reporter after a restart), keeping sessions open on the current
   * UTC day. Safe to call at any time; report generation calls it before querying.
   */
  async rollover(nowInput: Date = this.nowFn()): Promise<number> {
    const now = requireValidDate(nowInput, 'now');
    const currentDayStart = startOfUtcDay(now);
    let segmentsClosed = 0;
    for (const key of [...this.active.keys()]) {
      segmentsClosed += await this.rolloverSession(key, now);
    }
    const openRows = await this.store.findOpenActivity();
    for (const row of openRows) {
      if (row.startedAt.getTime() >= currentDayStart.getTime()) continue;
      segmentsClosed += await this.splitOpenIntoCurrentDay(row, currentDayStart);
    }
    return segmentsClosed;
  }

  /**
   * Startup recovery: finds persisted open rows. Rows for admins still live on their server
   * continue (splitting past midnights); all others are closed at `now`, preserving time.
   */
  async recoverOpenSessions(options: RecoveryOptions = {}): Promise<RecoveryResult> {
    const now = requireValidDate(options.now ?? this.nowFn(), 'now');
    const openRows = await this.store.findOpenActivity();
    let closed = 0;
    let continued = 0;
    let closedSeconds = 0;

    for (const row of openRows) {
      const playFabId = requirePlayFabId(row.playFabId);
      const online = options.isAdminOnline?.(row.serverId, playFabId) === true;
      const key = sessionKey(row.serverId, playFabId);
      const live = this.active.get(key);
      if (online && live && live.startedAt.getTime() !== row.startedAt.getTime()) {
        // A live event (login, admin added, reconnect) started a newer session while recovery
        // ran. Close this persisted row where the live one begins, without overlapping it,
        // so it is not stranded open (#125).
        const endedAt = Math.max(
          row.startedAt.getTime(),
          Math.min(now.getTime(), live.startedAt.getTime()),
        );
        closedSeconds += await this.closeRecord(row, new Date(endedAt));
        closed += 1;
      } else if (online) {
        if (!this.active.has(key)) {
          this.active.set(key, {
            serverId: row.serverId,
            playFabId,
            adminName: row.adminName,
            startedAt: new Date(row.startedAt),
          });
        }
        await this.rolloverSession(key, now);
        continued += 1;
      } else {
        closedSeconds += await this.closeRecord(row, now);
        closed += 1;
      }
    }
    return { closed, continued, closedSeconds };
  }

  /**
   * Reconciles in-memory sessions with the server's actual online player list and admin list
   * (e.g. after reconnect). Ends sessions for offline/removed admins and starts sessions for
   * online admins that were missed while disconnected.
   */
  async reconcileServer(
    serverIdInput: string,
    manager: AdminEventManager,
    endedAtInput: Date = this.nowFn(),
  ): Promise<{ started: number; ended: number }> {
    const serverId = requireServerId(serverIdInput);
    const endedAt = requireValidDate(endedAtInput, 'endedAt');
    const server = manager.getServer(serverId);
    if (!server?.isConnected) return { started: 0, ended: 0 };

    let started = 0;
    let ended = 0;
    for (const session of [...this.active.values()]) {
      if (session.serverId !== serverId) continue;
      const online = server.getOnlinePlayer(session.playFabId) !== undefined;
      const stillAdmin = manager.isLiveAdmin(serverId, session.playFabId);
      // `null` means the admin list is unknown (e.g. reconnect refresh in flight):
      // do not end an online admin's session on an unknown list.
      if (!online || stillAdmin === false) {
        const result = await this.endSession({
          serverId,
          playFabId: session.playFabId,
          endedAt,
        });
        if (result.closed) ended += 1;
      }
    }

    if (server.config.saveAdminActivity !== false) {
      for (const player of server.getOnlinePlayers()) {
        const playFabId = requirePlayFabId(player.playFabId);
        if (manager.isLiveAdmin(serverId, playFabId) !== true) continue;
        if (this.active.has(sessionKey(serverId, playFabId))) continue;
        const result = await this.startSession({
          serverId,
          playFabId,
          adminName: player.name || undefined,
          startedAt: endedAt,
        });
        if (result.created) started += 1;
      }
    }
    return { started, ended };
  }

  /** Graceful shutdown: closes every active session at `endedAt`. */
  async stop(endedAtInput: Date = this.nowFn()): Promise<StopResult> {
    const endedAt = requireValidDate(endedAtInput, 'endedAt');
    let seconds = 0;
    let closed = 0;
    for (const [key, session] of [...this.active.entries()]) {
      this.active.delete(key);
      seconds += await this.closeIntoStore(session, endedAt);
      closed += 1;
    }
    return { closed, seconds };
  }

  /** Closes active (and persisted open) sessions for one server, e.g. on disconnect. */
  async endSessionsForServer(
    serverIdInput: string,
    endedAtInput: Date = this.nowFn(),
  ): Promise<StopResult> {
    const serverId = requireServerId(serverIdInput);
    const endedAt = requireValidDate(endedAtInput, 'endedAt');
    let seconds = 0;
    let closed = 0;

    for (const [key, session] of [...this.active.entries()]) {
      if (session.serverId !== serverId) continue;
      this.active.delete(key);
      seconds += await this.closeIntoStore(session, endedAt);
      closed += 1;
    }

    const openRows = (await this.store.findOpenActivity()).filter(
      (row) => row.serverId === serverId,
    );
    for (const row of openRows) {
      seconds += await this.closeRecord(row, endedAt);
      closed += 1;
    }
    return { closed, seconds };
  }

  /**
   * Wires login/logout/adminlist/state events so admin playtime starts when an admin joins
   * and ends on logout, admin removal, or server disconnect. Returns an unsubscribe function.
   */
  attachServerManager(manager: AdminEventManager): () => void {
    const onLogin = (payload: ServerLoginEvent): void => {
      const server = manager.getServer(payload.serverId);
      if (!server || !hasActivityEnabled(server)) return;
      if (manager.isLiveAdmin(payload.serverId, payload.player.playFabId) !== true) return;
      const adminName = payload.player.name || payload.event.name || undefined;
      void this.startSession({
        serverId: payload.serverId,
        playFabId: payload.player.playFabId,
        ...(adminName ? { adminName } : {}),
      }).catch((error: unknown) => {
        this.logger?.error(
          { err: error, serverId: payload.serverId },
          'Failed to start admin activity session',
        );
      });
    };

    const onLogout = (payload: ServerLogoutEvent): void => {
      void this.endSession({
        serverId: payload.serverId,
        playFabId: payload.event.playFabId,
      }).catch((error: unknown) => {
        this.logger?.error(
          { err: error, serverId: payload.serverId },
          'Failed to end admin activity session',
        );
      });
    };

    const onAdminListDiff = (payload: ServerAdminListDiffEvent): void => {
      const server = manager.getServer(payload.serverId);
      if (server && hasActivityEnabled(server)) {
        for (const id of payload.added) {
          const player = server.getOnlinePlayer?.(id);
          if (!player) continue;
          void this.startSession({
            serverId: payload.serverId,
            playFabId: id,
            adminName: player.name || undefined,
          }).catch((error: unknown) => {
            this.logger?.error(
              { err: error, serverId: payload.serverId },
              'Failed to start admin activity session',
            );
          });
        }
      }
      for (const id of payload.removed) {
        void this.endSession({ serverId: payload.serverId, playFabId: id }).catch(
          (error: unknown) => {
            this.logger?.error(
              { err: error, serverId: payload.serverId },
              'Failed to end admin activity session',
            );
          },
        );
      }
    };

    const onStateChange = (payload: ServerStateChangeEvent): void => {
      if (payload.connected) {
        const server = manager.getServer(payload.serverId);
        if (!server) return;
        void server
          .refreshState()
          .then(() => this.reconcileServer(payload.serverId, manager))
          .catch((error: unknown) => {
            this.logger?.error(
              { err: error, serverId: payload.serverId },
              'Failed to reconcile admin activity sessions after connect',
            );
          });
        return;
      }
      const endedAt = payload.state.lastDisconnectedAt ?? this.nowFn();
      void this.endSessionsForServer(payload.serverId, endedAt).catch((error: unknown) => {
        this.logger?.error(
          { err: error, serverId: payload.serverId },
          'Failed to close admin activity sessions on disconnect',
        );
      });
    };

    const onAdminListRecovered = (payload: ServerAdminListRecoveredEvent): void => {
      void this.reconcileServer(payload.serverId, manager).catch((error: unknown) => {
        this.logger?.error(
          { err: error, serverId: payload.serverId },
          'Failed to reconcile admin activity sessions after admin list recovery',
        );
      });
    };

    manager.on('login', onLogin);
    manager.on('logout', onLogout);
    manager.on('adminListDiff', onAdminListDiff);
    manager.on('adminListRecovered', onAdminListRecovered);
    manager.on('stateChange', onStateChange);

    return () => {
      manager.off('login', onLogin);
      manager.off('logout', onLogout);
      manager.off('adminListDiff', onAdminListDiff);
      manager.off('adminListRecovered', onAdminListRecovered);
      manager.off('stateChange', onStateChange);
    };
  }

  private async rolloverSession(key: string, now: Date): Promise<number> {
    const session = this.active.get(key);
    if (!session) return 0;

    const currentDayStart = startOfUtcDay(now);
    const segmentsClosed = await this.splitOpenIntoCurrentDay(session, currentDayStart);
    if (segmentsClosed > 0) {
      this.active.set(key, { ...session, startedAt: new Date(currentDayStart.getTime()) });
    }
    return segmentsClosed;
  }

  /**
   * Closes every UTC-day segment before `currentDayStart` for an open session/row and opens
   * a fresh row at `currentDayStart`, so an in-flight midnight crossing never loses time.
   */
  private async splitOpenIntoCurrentDay(
    session: Pick<ActiveAdminSession, 'serverId' | 'playFabId' | 'adminName' | 'startedAt'>,
    currentDayStart: Date,
  ): Promise<number> {
    if (session.startedAt.getTime() >= currentDayStart.getTime()) {
      return 0;
    }
    const playFabId = requirePlayFabId(session.playFabId);
    let cursor = new Date(session.startedAt.getTime());
    let segmentsClosed = 0;
    while (cursor.getTime() < currentDayStart.getTime()) {
      const midnight = nextUtcMidnight(cursor);
      const segmentEnd =
        midnight.getTime() <= currentDayStart.getTime() ? midnight : currentDayStart;
      await this.store.saveActivitySegment({
        playFabId,
        adminName: session.adminName,
        serverId: session.serverId,
        date: utcDateKey(cursor),
        startedAt: new Date(cursor.getTime()),
        endedAt: new Date(segmentEnd.getTime()),
        durationSeconds: Math.floor((segmentEnd.getTime() - cursor.getTime()) / 1000),
      });
      cursor = new Date(segmentEnd.getTime());
      segmentsClosed += 1;
    }
    await this.store.createOpenActivity({
      playFabId,
      adminName: session.adminName,
      serverId: session.serverId,
      date: utcDateKey(cursor),
      startedAt: cursor,
      durationSeconds: 0,
    });
    return segmentsClosed;
  }

  private async closeRecord(row: AdminActivityRecord, endedAt: Date): Promise<number> {
    const normalized = requirePlayFabId(row.playFabId);
    return await this.closeIntoStore(
      {
        serverId: row.serverId,
        playFabId: normalized,
        adminName: row.adminName,
        startedAt: new Date(row.startedAt),
      },
      endedAt,
    );
  }

  private async closeIntoStore(
    session: Pick<ActiveAdminSession, 'serverId' | 'playFabId' | 'adminName' | 'startedAt'>,
    endedAt: Date,
  ): Promise<number> {
    const segments = splitSessionAtUtcMidnight(session.startedAt, endedAt);
    let total = 0;
    for (const segment of segments) {
      await this.store.saveActivitySegment({
        playFabId: session.playFabId,
        adminName: session.adminName,
        serverId: session.serverId,
        date: segment.date,
        startedAt: segment.startedAt,
        endedAt: segment.endedAt,
        durationSeconds: segment.durationSeconds,
      });
      total += segment.durationSeconds;
    }
    return total;
  }
}
