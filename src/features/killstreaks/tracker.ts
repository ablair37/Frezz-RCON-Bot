import type { Logger } from 'pino';
import { ThrottledSay } from '../../ingame/say.js';
import type { KillfeedBroadcastEvent } from '../../rcon/index.js';
import type {
  ServerKillfeedEvent,
  ServerLogoutEvent,
  ServerMatchStateEvent,
  ServerStateChangeEvent,
} from '../../servers/index.js';

export const DEFAULT_ENDED_STREAK_THRESHOLD = 5;
export const DEFAULT_FIRST_BLOOD_MESSAGE = 'First blood: {player}!';
export const DEFAULT_ENDED_STREAK_MESSAGE = "{killer} ended {victim}'s {streak} kill streak!";

export interface KillstreakServerConfig {
  id: string;
  name: string;
  killstreaks: {
    enabled: boolean;
    countBotKills: boolean;
  };
}

/** Sends an announcement for one server. Errors are logged and never affect other servers. */
export type KillstreakSender = (serverId: string, message: string) => void | Promise<void>;

/** Minimal sender needed to build the default throttled in-game `say` announcer. */
export interface KillstreakSaySender {
  send(serverId: string, command: string): Promise<string>;
}

/** Event source shape satisfied by `ServerManager`. */
export interface KillstreakEventSource {
  on(event: 'killfeed', listener: (payload: ServerKillfeedEvent) => void): unknown;
  on(event: 'matchstate', listener: (payload: ServerMatchStateEvent) => void): unknown;
  on(event: 'logout', listener: (payload: ServerLogoutEvent) => void): unknown;
  on(event: 'stateChange', listener: (payload: ServerStateChangeEvent) => void): unknown;
  off?(event: 'killfeed', listener: (payload: ServerKillfeedEvent) => void): unknown;
  off?(event: 'matchstate', listener: (payload: ServerMatchStateEvent) => void): unknown;
  off?(event: 'logout', listener: (payload: ServerLogoutEvent) => void): unknown;
  off?(event: 'stateChange', listener: (payload: ServerStateChangeEvent) => void): unknown;
}

export interface KillstreakTrackerOptions {
  servers: readonly KillstreakServerConfig[];
  /** Global `killstreaks.messages` config: kill count key -> template. */
  messages?: Readonly<Record<string, string>>;
  sender?: KillstreakSender;
  /** Independent report sink, e.g. the configured Discord killstreak channel. */
  report?: KillstreakSender;
  /** Fallback sender: sends announcements in-game via throttled `say`. */
  manager?: KillstreakSaySender;
  logger?: Logger;
  now?: () => number;
  /** Minimum victim streak that gets an "ended X's streak" announcement. Default: 5. */
  endedStreakThreshold?: number;
  firstBloodMessage?: string;
  endedStreakMessage?: string;
}

export interface KillstreakEntry {
  playFabId: string;
  name: string;
  /** Current streak in the active match. */
  streak: number;
  /** Highest streak this player reached in the active match. */
  bestStreak: number;
  updatedAt: number;
}

export interface KillstreakTopEntry {
  playFabId: string;
  name: string;
  streak: number;
  achievedAt: number;
}

export interface KillstreakServerSnapshot {
  serverId: string;
  serverName: string;
  enabled: boolean;
  countBotKills: boolean;
  /** Players with an active streak, highest first. */
  players: KillstreakEntry[];
  /** Highest streak reached by anyone in the active match. */
  top: KillstreakTopEntry | null;
  matchKills: number;
}

interface PlayerRecord {
  playFabId: string;
  name: string;
  current: number;
  best: number;
  updatedAt: number;
}

interface ServerState {
  readonly config: KillstreakServerConfig;
  readonly players: Map<string, PlayerRecord>;
  top: KillstreakTopEntry | null;
  firstBlood: boolean;
  matchKills: number;
}

function normalizeId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed.toUpperCase() : null;
}

function cleanName(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function formatTemplate(
  template: string,
  values: { player?: string; killer?: string; victim?: string; streak?: number },
): string {
  let result = template;
  if (values.player !== undefined) result = result.replaceAll('{player}', values.player);
  if (values.killer !== undefined) result = result.replaceAll('{killer}', values.killer);
  if (values.victim !== undefined) result = result.replaceAll('{victim}', values.victim);
  if (values.streak !== undefined) result = result.replaceAll('{streak}', String(values.streak));
  return result;
}

/**
 * Per-server killstreak tracker driven by `ServerManager` events.
 *
 * - State is isolated per server and reset on match transitions, map changes and disconnects.
 * - Creates no timers, so there is nothing to leak on stop/detach.
 * - Announcements never depend on `NODE_ENV`; they use the injected sender or throttled `say`.
 * - Bot kills follow `killstreaks.countBotKills`, and null killer/victim fields are safe.
 */
export class KillstreakTracker {
  private readonly states = new Map<string, ServerState>();
  private readonly messages: Readonly<Record<string, string>>;
  private readonly sender: KillstreakSender | undefined;
  private readonly report: KillstreakSender | undefined;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly endedThreshold: number;
  private readonly firstBloodMessage: string;
  private readonly endedMessage: string;

  constructor(options: KillstreakTrackerOptions) {
    const threshold = options.endedStreakThreshold ?? DEFAULT_ENDED_STREAK_THRESHOLD;
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new RangeError('endedStreakThreshold must be a positive integer');
    }

    this.messages = options.messages ?? {};
    this.report = options.report;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.endedThreshold = threshold;
    this.firstBloodMessage = options.firstBloodMessage ?? DEFAULT_FIRST_BLOOD_MESSAGE;
    this.endedMessage = options.endedStreakMessage ?? DEFAULT_ENDED_STREAK_MESSAGE;

    if (options.sender) {
      this.sender = options.sender;
    } else if (options.manager) {
      const say = new ThrottledSay(options.manager, {
        logger: options.logger,
        now: options.now,
      });
      this.sender = async (serverId, message) => {
        await say.say(serverId, message);
      };
    } else {
      this.sender = undefined;
    }

    for (const server of options.servers) {
      if (this.states.has(server.id)) {
        throw new Error(`Duplicate server id "${server.id}" in KillstreakTracker`);
      }
      this.states.set(server.id, {
        config: server,
        players: new Map(),
        top: null,
        firstBlood: false,
        matchKills: 0,
      });
    }
  }

  /** Subscribes to `ServerManager` events. Returns an idempotent detach function. */
  attach(source: KillstreakEventSource): () => void {
    const onKillfeed = (payload: ServerKillfeedEvent): void => {
      void this.handleKillfeed(payload).catch((err: unknown) => {
        this.logError(payload.serverId, err, 'killfeed');
      });
    };
    const onMatchstate = (payload: ServerMatchStateEvent): void => {
      this.runSafely(payload.serverId, 'matchstate', () => this.handleMatchState(payload));
    };
    const onLogout = (payload: ServerLogoutEvent): void => {
      this.runSafely(payload.serverId, 'logout', () => this.handleLogout(payload));
    };
    const onStateChange = (payload: ServerStateChangeEvent): void => {
      this.runSafely(payload.serverId, 'stateChange', () => this.handleStateChange(payload));
    };

    source.on('killfeed', onKillfeed);
    source.on('matchstate', onMatchstate);
    source.on('logout', onLogout);
    source.on('stateChange', onStateChange);

    let attached = true;
    return () => {
      if (!attached) return;
      attached = false;
      source.off?.('killfeed', onKillfeed);
      source.off?.('matchstate', onMatchstate);
      source.off?.('logout', onLogout);
      source.off?.('stateChange', onStateChange);
    };
  }

  /** Processes one killfeed event. Safe for null killer/victim IDs and names. */
  async handleKillfeed(payload: ServerKillfeedEvent): Promise<void> {
    const state = this.states.get(payload.serverId);
    if (!state || !state.config.killstreaks.enabled) {
      return;
    }

    try {
      const event = payload.event;
      if (event.suicide) {
        this.handleSuicide(state, event.victimId);
        return;
      }
      await this.handleKill(state, event);
    } catch (err) {
      this.logError(payload.serverId, err, 'killfeed');
    }
  }

  /** Resets a server when a new match starts, the map changes, or the match is torn down. */
  handleMatchState(payload: ServerMatchStateEvent): void {
    const state = this.states.get(payload.serverId);
    if (!state) {
      return;
    }
    const next = payload.event.state;
    const previous = payload.previousState;
    const newMatch = next === 'in_progress' && previous !== 'in_progress';
    const mapChange = next === 'leaving_map';
    const newLobby =
      next === 'waiting_to_start' && previous !== null && previous !== 'waiting_to_start';
    if (newMatch || mapChange || newLobby) {
      this.resetState(state);
    }
  }

  /** Clears the leaving player's current streak without wiping the match top streak. */
  handleLogout(payload: ServerLogoutEvent): void {
    const state = this.states.get(payload.serverId);
    if (!state) {
      return;
    }
    const id = normalizeId(payload.event.playFabId);
    if (!id) {
      return;
    }
    const record = state.players.get(id);
    if (record) {
      record.current = 0;
      record.updatedAt = this.now();
    }
  }

  /** Resets server state on disconnect and reconnect so stale match streaks never survive. */
  handleStateChange(payload: ServerStateChangeEvent): void {
    if (payload.connected && !payload.reconnected) {
      return;
    }
    const state = this.states.get(payload.serverId);
    if (state) {
      this.resetState(state);
    }
  }

  /** Clears all tracked streaks and match state for one server. */
  resetServer(serverId: string): void {
    const state = this.states.get(serverId);
    if (state) {
      this.resetState(state);
    }
  }

  getServerSnapshot(serverId: string): KillstreakServerSnapshot | null {
    const state = this.states.get(serverId);
    if (!state) {
      return null;
    }
    const players = [...state.players.values()]
      .filter((record) => record.current > 0)
      .sort((a, b) => b.current - a.current || a.name.localeCompare(b.name))
      .map((record) => ({
        playFabId: record.playFabId,
        name: record.name,
        streak: record.current,
        bestStreak: record.best,
        updatedAt: record.updatedAt,
      }));
    return {
      serverId: state.config.id,
      serverName: state.config.name,
      enabled: state.config.killstreaks.enabled,
      countBotKills: state.config.killstreaks.countBotKills,
      players,
      top: state.top ? { ...state.top } : null,
      matchKills: state.matchKills,
    };
  }

  getAllSnapshots(): KillstreakServerSnapshot[] {
    const snapshots: KillstreakServerSnapshot[] = [];
    for (const serverId of this.states.keys()) {
      const snapshot = this.getServerSnapshot(serverId);
      if (snapshot) {
        snapshots.push(snapshot);
      }
    }
    return snapshots;
  }

  getTopStreak(serverId: string): KillstreakTopEntry | null {
    const top = this.states.get(serverId)?.top;
    return top ? { ...top } : null;
  }

  /** Finds a player's current streak by PlayFab/Steam ID or exact case-insensitive name. */
  findPlayer(serverId: string, query: string): KillstreakEntry | null {
    const state = this.states.get(serverId);
    if (!state) {
      return null;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      return null;
    }

    const byId = state.players.get(trimmed.toUpperCase());
    if (byId) {
      return {
        playFabId: byId.playFabId,
        name: byId.name,
        streak: byId.current,
        bestStreak: byId.best,
        updatedAt: byId.updatedAt,
      };
    }

    const wantedName = trimmed.toLowerCase();
    let match: PlayerRecord | null = null;
    for (const record of state.players.values()) {
      if (record.name.toLowerCase() !== wantedName) {
        continue;
      }
      if (!match || record.current > match.current) {
        match = record;
      }
    }
    return match
      ? {
          playFabId: match.playFabId,
          name: match.name,
          streak: match.current,
          bestStreak: match.best,
          updatedAt: match.updatedAt,
        }
      : null;
  }

  private async handleKill(state: ServerState, event: KillfeedBroadcastEvent): Promise<void> {
    const killerId = normalizeId(event.killerId);
    const victimId = normalizeId(event.victimId);
    const killerName = cleanName(event.killerName) ?? killerId;
    const victimName = cleanName(event.victimName) ?? victimId;
    const countBotKills = state.config.killstreaks.countBotKills;

    // Without countBotKills, ignore any kill involving a bot/unidentified participant.
    if (!countBotKills && (killerId === null || victimId === null)) {
      return;
    }

    // Same player on both sides (self-kill) resets the streak and never increments it.
    if (killerId !== null && victimId !== null && killerId === victimId) {
      this.resetPlayerCurrent(state, victimId);
      return;
    }

    let endedStreak = 0;
    let endedName = victimName ?? victimId ?? 'Unknown';
    if (victimId !== null) {
      const victimRecord = state.players.get(victimId);
      if (victimRecord) {
        endedStreak = victimRecord.current;
        endedName = victimRecord.name || endedName;
        victimRecord.current = 0;
        victimRecord.updatedAt = this.now();
      }
    }

    // Bot killer (or an event with a null killer): the victim's streak may end, but bots
    // are never added to the player leaderboard.
    if (killerId === null) {
      if (endedStreak >= this.endedThreshold) {
        const killerLabel = killerName ?? 'A bot';
        await this.announce(
          state.config.id,
          formatTemplate(this.endedMessage, {
            killer: killerLabel,
            victim: endedName,
            streak: endedStreak,
          }),
        );
      }
      return;
    }

    const now = this.now();
    let killerRecord = state.players.get(killerId);
    if (!killerRecord) {
      killerRecord = {
        playFabId: killerId,
        name: killerName ?? killerId,
        current: 0,
        best: 0,
        updatedAt: now,
      };
      state.players.set(killerId, killerRecord);
    } else if (killerName) {
      killerRecord.name = killerName;
    }

    killerRecord.current += 1;
    killerRecord.best = Math.max(killerRecord.best, killerRecord.current);
    killerRecord.updatedAt = now;
    state.matchKills += 1;

    if (!state.top || killerRecord.current > state.top.streak) {
      state.top = {
        playFabId: killerId,
        name: killerRecord.name,
        streak: killerRecord.current,
        achievedAt: now,
      };
    } else if (state.top.playFabId === killerId) {
      state.top.name = killerRecord.name;
    }

    const streak = killerRecord.current;
    let firstBloodSent = false;
    if (!state.firstBlood) {
      state.firstBlood = true;
      const template = this.messages['1'] ?? this.firstBloodMessage;
      await this.announce(
        state.config.id,
        formatTemplate(template, { player: killerRecord.name, streak }),
      );
      firstBloodSent = true;
    }

    const milestone = this.messages[String(streak)];
    if (milestone && !(streak === 1 && firstBloodSent)) {
      await this.announce(
        state.config.id,
        formatTemplate(milestone, { player: killerRecord.name, streak }),
      );
    }

    if (endedStreak >= this.endedThreshold) {
      await this.announce(
        state.config.id,
        formatTemplate(this.endedMessage, {
          killer: killerName ?? killerRecord.name,
          victim: endedName,
          streak: endedStreak,
        }),
      );
    }
  }

  private handleSuicide(state: ServerState, victimId: string | null): void {
    const id = normalizeId(victimId);
    if (!id) {
      return;
    }
    this.resetPlayerCurrent(state, id);
  }

  private resetPlayerCurrent(state: ServerState, id: string): void {
    const record = state.players.get(id);
    if (!record) {
      return;
    }
    record.current = 0;
    record.updatedAt = this.now();
  }

  private resetState(state: ServerState): void {
    state.players.clear();
    state.top = null;
    state.firstBlood = false;
    state.matchKills = 0;
  }

  private async announce(serverId: string, message: string): Promise<void> {
    await Promise.all(
      [this.sender, this.report].map(async (send) => {
        if (!send) return;
        try {
          await send(serverId, message);
        } catch (err) {
          this.logError(serverId, err, 'announce');
        }
      }),
    );
  }

  private runSafely(serverId: string, context: string, action: () => void): void {
    try {
      action();
    } catch (err) {
      this.logError(serverId, err, context);
    }
  }

  private logError(serverId: string, err: unknown, context: string): void {
    const error = err instanceof Error ? err : new Error(String(err));
    this.logger?.error({ err: error, serverId, context }, 'Killstreak handler failed');
  }
}
