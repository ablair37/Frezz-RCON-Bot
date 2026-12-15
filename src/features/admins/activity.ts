import type { Logger } from 'pino';
import type {
  ServerAdminListDiffEvent,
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
  private readonly active = new Map<string, ActiveAdminSession>();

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
      ...session,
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
        session: { ...existing, startedAt: new Date(existing.startedAt) },
      };
    }

    await this.store.createOpenActivity({
      playFabId,
      adminName,
      serverId,
      date: utcDateKey(startedAt),
      startedAt,
      durationSeconds: 0,
    });
    const session: ActiveAdminSession = { serverId, playFabId, adminName, startedAt };
    this.active.set(key, session);
    return { created: true, session: { ...session, startedAt: new Date(startedAt) } };
  }

  async endSession(input: EndSessionInput): Promise<EndSessionResult> {
    const serverId = requireServerId(input.serverId);
    const playFabId = requirePlayFabId(input.playFabId);
    const endedAt = requireValidDate(input.endedAt ?? this.nowFn(), 'endedAt');
    const key = sessionKey(serverId, playFabId);
    const session = this.active.get(key);
    this.active.delete(key);

    if (session) {
      const seconds = await this.closeIntoStore(session, endedAt);
      return { closed: true, seconds };
    }

    // No in-memory session (e.g. after restart recovery kept the row open): close persisted rows.
    const openRows = (await this.store.findOpenActivity()).filter(
      (row) => row.serverId === serverId && row.playFabId.toUpperCase() === playFabId,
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
   * Persists UTC-day boundaries crossed by currently active sessions, keeping sessions open
   * on the current UTC day. Safe to call at any time.
   */
  async rollover(nowInput: Date = this.nowFn()): Promise<number> {
    const now = requireValidDate(nowInput, 'now');
    let segmentsClosed = 0;
    for (const key of [...this.active.keys()]) {
      segmentsClosed += await this.rolloverSession(key, now);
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
      if (online) {
        const key = sessionKey(row.serverId, playFabId);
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
      if (!manager.isLiveAdmin(payload.serverId, payload.player.playFabId)) return;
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
      if (payload.connected) return;
      const endedAt = payload.state.lastDisconnectedAt ?? this.nowFn();
      void this.endSessionsForServer(payload.serverId, endedAt).catch((error: unknown) => {
        this.logger?.error(
          { err: error, serverId: payload.serverId },
          'Failed to close admin activity sessions on disconnect',
        );
      });
    };

    manager.on('login', onLogin);
    manager.on('logout', onLogout);
    manager.on('adminListDiff', onAdminListDiff);
    manager.on('stateChange', onStateChange);

    return () => {
      manager.off('login', onLogin);
      manager.off('logout', onLogout);
      manager.off('adminListDiff', onAdminListDiff);
      manager.off('stateChange', onStateChange);
    };
  }

  private async rolloverSession(key: string, now: Date): Promise<number> {
    const session = this.active.get(key);
    if (!session) return 0;

    const currentDayStart = startOfUtcDay(now);
    if (session.startedAt.getTime() >= currentDayStart.getTime()) {
      return 0;
    }

    let cursor = new Date(session.startedAt.getTime());
    let segmentsClosed = 0;
    while (cursor.getTime() < currentDayStart.getTime()) {
      const midnight = nextUtcMidnight(cursor);
      const segmentEnd =
        midnight.getTime() <= currentDayStart.getTime() ? midnight : currentDayStart;
      await this.store.saveActivitySegment({
        playFabId: session.playFabId,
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

    const updated: ActiveAdminSession = { ...session, startedAt: cursor };
    await this.store.createOpenActivity({
      playFabId: updated.playFabId,
      adminName: updated.adminName,
      serverId: updated.serverId,
      date: utcDateKey(cursor),
      startedAt: cursor,
      durationSeconds: 0,
    });
    this.active.set(key, updated);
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
