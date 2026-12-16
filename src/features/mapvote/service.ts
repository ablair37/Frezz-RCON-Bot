import type { Logger } from 'pino';
import { ThrottledSay } from '../../ingame/say.js';
import {
  normalizePlayerId,
  type ServerLogoutEvent,
  type ServerMatchStateEvent,
  type ServerStateChangeEvent,
} from '../../servers/index.js';
import type {
  CancelVoteResult,
  MapVoteAnnouncer,
  MapVoteEventSource,
  MapVoteManager,
  MapVotePhase,
  MapVoteServerConfig,
  MapVoteServerSnapshot,
  MapVoteServiceOptions,
  MapVoteTallyEntry,
  MapVoteTieBreaker,
  MapVoteTimerScheduler,
  VoteActionResult,
  VoteCommandInput,
} from './types.js';

const DEFAULT_TIMERS: MapVoteTimerScheduler = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
};

const CHANGELEVEL_FAILURE_RE =
  /\b(unknown\s+command|invalid|failed|error|not\s+connected|not\s+found|unable)\b/i;

export type ResolvedMapChoice =
  { kind: 'empty' } | { kind: 'invalid' } | { kind: 'match'; index: number; map: string };

interface ServerVoteState {
  readonly config: MapVoteServerConfig;
  readonly maps: string[];
  phase: MapVotePhase;
  epoch: number;
  pendingChangeLevel: boolean;
  phaseEndsAt: number | null;
  initialDelayTimer: NodeJS.Timeout | null;
  voteTimer: NodeJS.Timeout | null;
  cooldownTimer: NodeJS.Timeout | null;
  readonly rtvRequests: Set<string>;
  readonly ballots: Map<string, number>;
}

/** Strips control characters and collapses whitespace for RCON commands and in-game chat. */
export function sanitizeMapVoteText(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001F\u007F]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/** Returns true if an RCON `changelevel` reply indicates failure. */
export function isChangeLevelFailureResponse(response: string): boolean {
  const trimmed = response.trim();
  if (!trimmed) {
    return false;
  }
  return CHANGELEVEL_FAILURE_RE.test(trimmed);
}

/** Formats numbered map choices, e.g. `1) Contraband, 2) Camp, 3) Grad`. */
export function formatMapChoices(maps: readonly string[]): string {
  return maps.map((map, index) => `${index + 1}) ${map}`).join(', ');
}

/** Resolves a 1-based numeric index or map name (exact, prefix, or unique substring). */
export function resolveMapChoice(
  maps: readonly string[],
  rawChoice: string | undefined,
): ResolvedMapChoice {
  const trimmed = rawChoice ? sanitizeMapVoteText(rawChoice) : '';
  if (!trimmed) {
    return { kind: 'empty' };
  }

  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num) && num >= 1 && num <= maps.length) {
      return { kind: 'match', index: num - 1, map: maps[num - 1]! };
    }
    return { kind: 'invalid' };
  }

  const lower = trimmed.toLowerCase();
  const exactIndex = maps.findIndex((map) => map.trim().toLowerCase() === lower);
  if (exactIndex !== -1) {
    return { kind: 'match', index: exactIndex, map: maps[exactIndex]! };
  }

  const prefixMatches: number[] = [];
  for (let i = 0; i < maps.length; i++) {
    if (maps[i]!.trim().toLowerCase().startsWith(lower)) {
      prefixMatches.push(i);
    }
  }
  if (prefixMatches.length === 1) {
    const idx = prefixMatches[0]!;
    return { kind: 'match', index: idx, map: maps[idx]! };
  }
  if (prefixMatches.length > 1) {
    return { kind: 'invalid' };
  }

  const substringMatches: number[] = [];
  for (let i = 0; i < maps.length; i++) {
    if (maps[i]!.trim().toLowerCase().includes(lower)) {
      substringMatches.push(i);
    }
  }
  if (substringMatches.length === 1) {
    const idx = substringMatches[0]!;
    return { kind: 'match', index: idx, map: maps[idx]! };
  }

  return { kind: 'invalid' };
}

/** Computes the number of RTV requests needed to open a vote; null when 0 players are online. */
export function computeRequiredRequests(threshold: number, onlineCount: number): number | null {
  if (onlineCount <= 0) {
    return null;
  }
  return Math.max(1, Math.ceil(threshold * onlineCount));
}

function defaultTieBreaker(tied: readonly MapVoteTallyEntry[]): number {
  return tied[0]!.index;
}

/**
 * Per-server rock-the-vote (RTV) map voting service.
 *
 * Fixes all legacy MapVote bugs:
 * - Threshold compares request count consistently against `Math.ceil(threshold * onlinePlayers)`
 * - 0-player guard prevents empty servers from auto-starting or solo-starting votes
 * - Admin cancellation clears both pending requests/ballots and tracked timers
 * - All timers are tracked per server with epoch guards and cleared on disconnect/stop/match end
 * - MatchState transitions (`leaving_map` / `waiting_post_match` / `in_progress`) re-arm every match
 */
export class MapVoteService {
  private readonly servers = new Map<string, ServerVoteState>();
  private readonly manager: MapVoteManager;
  private readonly announcer: MapVoteAnnouncer;
  private readonly timers: MapVoteTimerScheduler;
  private readonly tieBreaker: MapVoteTieBreaker;
  private readonly logger: Logger | undefined;
  private detachSource: (() => void) | null = null;
  private stopped = false;

  constructor(options: MapVoteServiceOptions) {
    this.manager = options.manager;
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.tieBreaker = options.tieBreaker ?? defaultTieBreaker;
    this.logger = options.logger;

    if (options.announcer) {
      this.announcer = options.announcer;
    } else {
      const throttledSay = new ThrottledSay(options.manager, {
        now: () => this.timers.now(),
        logger: options.logger,
      });
      this.announcer = (serverId, message) => throttledSay.say(serverId, message);
    }

    for (const server of options.servers) {
      if (this.servers.has(server.id)) {
        throw new Error(`Duplicate server id "${server.id}" in MapVoteService`);
      }
      const maps = server.mapVote.maps.map((m) => sanitizeMapVoteText(m)).filter(Boolean);
      const state: ServerVoteState = {
        config: server,
        maps,
        phase: 'disabled',
        epoch: 0,
        pendingChangeLevel: false,
        phaseEndsAt: null,
        initialDelayTimer: null,
        voteTimer: null,
        cooldownTimer: null,
        rtvRequests: new Set<string>(),
        ballots: new Map<string, number>(),
      };
      this.servers.set(server.id, state);

      if (!server.mapVote.enabled || maps.length === 0) {
        state.phase = 'disabled';
        continue;
      }

      const liveState = this.manager.getServerState?.(server.id);
      if (
        liveState?.matchState === 'leaving_map' ||
        liveState?.matchState === 'waiting_post_match'
      ) {
        state.phase = 'match_ending';
      } else {
        this.armForMatch(state);
      }
    }
  }

  /** Attaches to a `ServerManager`-style event emitter and returns an idempotent detach function. */
  attach(source: MapVoteEventSource): () => void {
    if (this.detachSource) {
      this.detachSource();
      this.detachSource = null;
    }
    this.stopped = false;

    const onMatchState = (payload: ServerMatchStateEvent): void => {
      this.handleMatchState(payload);
    };
    const onLogout = (payload: ServerLogoutEvent): void => {
      this.handleLogout(payload);
    };
    const onStateChange = (payload: ServerStateChangeEvent): void => {
      this.handleStateChange(payload);
    };

    source.on('matchstate', onMatchState);
    source.on('logout', onLogout);
    source.on('stateChange', onStateChange);

    let attached = true;
    const detach = (): void => {
      if (!attached) {
        return;
      }
      attached = false;
      source.off?.('matchstate', onMatchState);
      source.off?.('logout', onLogout);
      source.off?.('stateChange', onStateChange);
      if (this.detachSource === detach) {
        this.detachSource = null;
      }
    };

    this.detachSource = detach;
    return detach;
  }

  /** Detaches listeners and cancels all active timers and votes across every server. */
  stop(): void {
    this.stopped = true;
    this.detachSource?.();
    this.detachSource = null;
    for (const state of this.servers.values()) {
      state.epoch += 1;
      this.clearTimers(state);
      state.rtvRequests.clear();
      state.ballots.clear();
      if (state.phase !== 'disabled') {
        state.phase = 'idle';
      }
    }
  }

  /** Handles an in-game `!votemap` / `!rtv` action for a single server. */
  vote(serverId: string, input: VoteCommandInput): VoteActionResult {
    const state = this.servers.get(serverId);
    if (!state) {
      return { status: 'unknown_server', message: 'Unknown server.' };
    }
    if (state.phase === 'disabled') {
      return { status: 'disabled', message: 'Map voting is disabled on this server.' };
    }
    if (state.phase === 'match_ending') {
      return {
        status: 'match_ending',
        message: 'Cannot vote for a map while the match is ending.',
      };
    }
    if (state.phase === 'initial_delay') {
      const remainingSeconds = this.remainingSeconds(state);
      return {
        status: 'initial_delay',
        remainingSeconds,
        message: `Map voting opens in ${remainingSeconds}s.`,
      };
    }
    if (state.phase === 'cooldown') {
      const remainingSeconds = this.remainingSeconds(state);
      return {
        status: 'cooldown',
        remainingSeconds,
        message: `Map voting is on cooldown for ${remainingSeconds}s.`,
      };
    }

    const voterId = normalizePlayerId(input.playFabId);
    const voterName = sanitizeMapVoteText(input.playerName) || voterId;
    const choice = resolveMapChoice(state.maps, input.choice);

    if (state.phase === 'idle') {
      if (choice.kind === 'invalid') {
        return {
          status: 'invalid_choice',
          message: `Invalid map choice. Available maps: ${formatMapChoices(state.maps)}`,
        };
      }

      const onlineCount = this.getEffectiveOnlineCount(serverId, voterId);
      const required = computeRequiredRequests(state.config.mapVote.threshold, onlineCount);
      if (required === null) {
        return {
          status: 'no_players',
          message: 'Cannot start a map vote right now (no online players tracked).',
        };
      }

      if (state.rtvRequests.has(voterId)) {
        return {
          status: 'already_requested',
          requests: state.rtvRequests.size,
          required,
          message: `You already requested a map vote (${state.rtvRequests.size}/${required} needed).`,
        };
      }

      state.rtvRequests.add(voterId);
      if (state.rtvRequests.size < required) {
        return {
          status: 'requested',
          requests: state.rtvRequests.size,
          required,
          message: `${voterName} requested a map vote (${state.rtvRequests.size}/${required} needed).`,
        };
      }

      const requests = state.rtvRequests.size;
      this.startTimedVote(state);
      const duration = state.config.mapVote.voteDurationSeconds;
      if (choice.kind === 'match') {
        state.ballots.set(voterId, choice.index);
        return {
          status: 'vote_started',
          requests,
          required,
          remainingSeconds: duration,
          map: choice.map,
          votes: 1,
          message: `Map vote started (${duration}s)! (${voterName} voted for ${choice.map}) Vote with !votemap <1-${state.maps.length}>: ${formatMapChoices(state.maps)}`,
        };
      }

      return {
        status: 'vote_started',
        requests,
        required,
        remainingSeconds: duration,
        message: `Map vote started (${duration}s)! Vote with !votemap <1-${state.maps.length}>: ${formatMapChoices(state.maps)}`,
      };
    }

    // Active voting phase
    const remainingSeconds = this.remainingSeconds(state);
    if (choice.kind === 'empty') {
      return {
        status: 'prompt_choices',
        remainingSeconds,
        message: `Map vote in progress (${remainingSeconds}s left). Vote with !votemap <1-${state.maps.length}>: ${formatMapChoices(state.maps)}`,
      };
    }
    if (choice.kind === 'invalid') {
      return {
        status: 'invalid_choice',
        remainingSeconds,
        message: `Invalid map choice. Pick 1-${state.maps.length}: ${formatMapChoices(state.maps)}`,
      };
    }

    const previous = state.ballots.get(voterId);
    state.ballots.set(voterId, choice.index);
    const votes = this.countBallotsForIndex(state, choice.index);
    const status =
      previous !== undefined && previous !== choice.index ? 'ballot_updated' : 'ballot_cast';

    return {
      status,
      map: choice.map,
      votes,
      remainingSeconds,
      message: `${voterName} voted for ${choice.map} (${votes} ${votes === 1 ? 'vote' : 'votes'}).`,
    };
  }

  /** Cancels an active map vote or clears pending RTV requests on one server. */
  cancelVote(serverId: string, adminName?: string): CancelVoteResult {
    const state = this.servers.get(serverId);
    if (!state) {
      return {
        status: 'unknown_server',
        message: 'Unknown server.',
        wasVoting: false,
        clearedRequests: 0,
        clearedBallots: 0,
      };
    }
    if (state.phase === 'disabled') {
      return {
        status: 'disabled',
        message: 'Map voting is disabled on this server.',
        wasVoting: false,
        clearedRequests: 0,
        clearedBallots: 0,
      };
    }

    if (state.phase !== 'voting' && !state.pendingChangeLevel && state.rtvRequests.size === 0) {
      return {
        status: 'nothing_to_cancel',
        message: 'No map vote is currently active.',
        wasVoting: false,
        clearedRequests: 0,
        clearedBallots: 0,
      };
    }

    const wasVoting = state.phase === 'voting' || state.pendingChangeLevel;
    const clearedRequests = state.rtvRequests.size;
    const clearedBallots = state.ballots.size;
    state.rtvRequests.clear();
    state.ballots.clear();

    if (wasVoting) {
      state.epoch += 1;
      this.clearTimers(state);
      state.phase = 'idle';
    }

    const cleanAdmin = adminName ? sanitizeMapVoteText(adminName) : '';
    const message = cleanAdmin
      ? `Map vote cancelled by ${cleanAdmin}.`
      : 'Map vote cancelled by an admin.';

    return {
      status: 'cancelled',
      message,
      wasVoting,
      clearedRequests,
      clearedBallots,
    };
  }

  /** Returns a read-only state snapshot for one server (used by tests and status views). */
  getServerSnapshot(serverId: string): MapVoteServerSnapshot | undefined {
    const state = this.servers.get(serverId);
    if (!state) {
      return undefined;
    }

    const onlineCount = this.getEffectiveOnlineCount(serverId);
    const requiredRequests =
      state.phase === 'disabled'
        ? null
        : computeRequiredRequests(state.config.mapVote.threshold, onlineCount);
    const remainingSeconds =
      state.phaseEndsAt !== null &&
      (state.phase === 'initial_delay' || state.phase === 'voting' || state.phase === 'cooldown')
        ? this.remainingSeconds(state)
        : null;

    return {
      serverId: state.config.id,
      serverName: state.config.name,
      enabled: state.phase !== 'disabled',
      phase: state.phase,
      maps: [...state.maps],
      requestsCount: state.rtvRequests.size,
      requiredRequests,
      onlinePlayersCount: onlineCount,
      ballotsCount: state.ballots.size,
      tally: this.buildTally(state),
      phaseEndsAt: state.phaseEndsAt,
      remainingSeconds,
    };
  }

  private handleMatchState(payload: ServerMatchStateEvent): void {
    const state = this.servers.get(payload.serverId);
    if (!state || state.phase === 'disabled') {
      return;
    }

    const next = payload.event.state;
    if (next === 'leaving_map' || next === 'waiting_post_match') {
      state.epoch += 1;
      this.clearTimers(state);
      state.rtvRequests.clear();
      state.ballots.clear();
      state.phase = 'match_ending';
      return;
    }

    if (next === 'in_progress') {
      if (payload.previousState !== 'in_progress' || state.phase === 'match_ending') {
        this.armForMatch(state);
      }
      return;
    }

    if (next === 'waiting_to_start' && payload.previousState !== 'waiting_to_start') {
      this.armForMatch(state);
    }
  }

  private handleStateChange(payload: ServerStateChangeEvent): void {
    const state = this.servers.get(payload.serverId);
    if (!state || state.phase === 'disabled') {
      return;
    }

    if (!payload.connected) {
      state.epoch += 1;
      this.clearTimers(state);
      state.rtvRequests.clear();
      state.ballots.clear();
      state.phase = 'idle';
      return;
    }

    if (
      payload.state.matchState === 'leaving_map' ||
      payload.state.matchState === 'waiting_post_match'
    ) {
      state.epoch += 1;
      this.clearTimers(state);
      state.rtvRequests.clear();
      state.ballots.clear();
      state.phase = 'match_ending';
    } else {
      this.armForMatch(state);
    }
  }

  private handleLogout(payload: ServerLogoutEvent): void {
    const state = this.servers.get(payload.serverId);
    if (!state || state.phase === 'disabled') {
      return;
    }

    const playerId = normalizePlayerId(payload.event.playFabId);
    state.rtvRequests.delete(playerId);
    state.ballots.delete(playerId);

    const onlineCount = this.getEffectiveOnlineCount(payload.serverId, undefined, playerId);
    if (onlineCount <= 0) {
      state.rtvRequests.clear();
      state.ballots.clear();
      if (state.phase === 'voting' || state.pendingChangeLevel) {
        state.epoch += 1;
        this.clearTimers(state);
        state.phase = 'idle';
        state.pendingChangeLevel = false;
      }
      return;
    }

    if (state.phase !== 'idle' || state.rtvRequests.size === 0) {
      return;
    }

    const required = computeRequiredRequests(state.config.mapVote.threshold, onlineCount);
    if (required === null) {
      state.rtvRequests.clear();
      return;
    }

    if (state.rtvRequests.size >= required) {
      this.startTimedVote(state);
      const duration = state.config.mapVote.voteDurationSeconds;
      void this.announce(
        payload.serverId,
        `Map vote started (${duration}s)! Vote with !votemap <1-${state.maps.length}>: ${formatMapChoices(state.maps)}`,
      );
    }
  }

  private armForMatch(state: ServerVoteState): void {
    state.epoch += 1;
    this.clearTimers(state);
    state.rtvRequests.clear();
    state.ballots.clear();

    if (!state.config.mapVote.enabled || state.maps.length === 0) {
      state.phase = 'disabled';
      return;
    }

    const delaySeconds = state.config.mapVote.initialDelaySeconds;
    if (delaySeconds <= 0) {
      state.phase = 'idle';
      return;
    }

    const delayMs = delaySeconds * 1000;
    const expectedEpoch = state.epoch;
    state.phase = 'initial_delay';
    state.phaseEndsAt = this.timers.now() + delayMs;
    state.initialDelayTimer = this.timers.setTimeout(() => {
      if (this.stopped || state.epoch !== expectedEpoch) {
        return;
      }
      state.initialDelayTimer = null;
      state.phaseEndsAt = null;
      state.phase = 'idle';
    }, delayMs);
  }

  private startTimedVote(state: ServerVoteState): void {
    state.epoch += 1;
    this.clearTimers(state);
    state.rtvRequests.clear();
    state.ballots.clear();

    const durationMs = state.config.mapVote.voteDurationSeconds * 1000;
    const expectedEpoch = state.epoch;
    state.phase = 'voting';
    state.phaseEndsAt = this.timers.now() + durationMs;
    state.voteTimer = this.timers.setTimeout(() => {
      void this.finishTimedVote(state, expectedEpoch);
    }, durationMs);
  }

  private async finishTimedVote(state: ServerVoteState, expectedEpoch: number): Promise<void> {
    if (this.stopped || state.epoch !== expectedEpoch || state.phase !== 'voting') {
      return;
    }

    const tally = this.buildTally(state);
    const totalVotes = state.ballots.size;
    state.rtvRequests.clear();
    state.ballots.clear();
    this.enterCooldown(state);
    const postVoteEpoch = state.epoch;

    if (totalVotes === 0) {
      await this.announce(
        state.config.id,
        'Map vote ended with no votes cast. Staying on the current map.',
      );
      return;
    }

    const maxVotes = Math.max(...tally.map((entry) => entry.votes));
    const tied = tally.filter((entry) => entry.votes === maxVotes);
    const chosenIndex = this.tieBreaker(tied);
    const winner = tied.find((entry) => entry.index === chosenIndex) ?? tied[0]!;
    const safeMap = sanitizeMapVoteText(winner.map);

    state.pendingChangeLevel = true;
    try {
      await this.announce(
        state.config.id,
        `Map vote ended! Winner: ${safeMap} (${winner.votes} ${winner.votes === 1 ? 'vote' : 'votes'}). Changing map...`,
      );

      if (this.stopped || state.epoch !== postVoteEpoch) {
        return;
      }

      try {
        const response = await this.manager.send(state.config.id, `changelevel ${safeMap}`);
        if (isChangeLevelFailureResponse(response)) {
          throw new Error(`RCON rejected changelevel: ${response.trim()}`);
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.logger?.error(
          { err: error, serverId: state.config.id, map: safeMap },
          'Failed to execute map vote changelevel',
        );
        if (!this.stopped && state.epoch === postVoteEpoch) {
          await this.announce(state.config.id, `Failed to change map to ${safeMap}.`);
        }
      }
    } finally {
      if (state.epoch === postVoteEpoch) state.pendingChangeLevel = false;
    }
  }

  private enterCooldown(state: ServerVoteState): void {
    state.epoch += 1;
    this.clearTimers(state);

    const cooldownSeconds = state.config.mapVote.cooldownSeconds;
    if (cooldownSeconds <= 0) {
      state.phase = 'idle';
      return;
    }

    const cooldownMs = cooldownSeconds * 1000;
    const expectedEpoch = state.epoch;
    state.phase = 'cooldown';
    state.phaseEndsAt = this.timers.now() + cooldownMs;
    state.cooldownTimer = this.timers.setTimeout(() => {
      if (this.stopped || state.epoch !== expectedEpoch) {
        return;
      }
      state.cooldownTimer = null;
      state.phaseEndsAt = null;
      state.phase = 'idle';
    }, cooldownMs);
  }

  private clearTimers(state: ServerVoteState): void {
    if (state.initialDelayTimer !== null) {
      this.timers.clearTimeout(state.initialDelayTimer);
      state.initialDelayTimer = null;
    }
    if (state.voteTimer !== null) {
      this.timers.clearTimeout(state.voteTimer);
      state.voteTimer = null;
    }
    if (state.cooldownTimer !== null) {
      this.timers.clearTimeout(state.cooldownTimer);
      state.cooldownTimer = null;
    }
    state.pendingChangeLevel = false;
    state.phaseEndsAt = null;
  }

  private remainingSeconds(state: ServerVoteState): number {
    const endsAt = state.phaseEndsAt ?? this.timers.now();
    return Math.max(1, Math.ceil((endsAt - this.timers.now()) / 1000));
  }

  private getEffectiveOnlineCount(
    serverId: string,
    includeVoterId?: string,
    excludeLogoutId?: string,
  ): number {
    const players = this.manager.getOnlinePlayers(serverId);
    const ids = new Set<string>();
    for (const player of players) {
      ids.add(normalizePlayerId(player.playFabId));
    }
    if (excludeLogoutId !== undefined) {
      ids.delete(normalizePlayerId(excludeLogoutId));
    }
    if (ids.size === 0) {
      return 0;
    }
    if (includeVoterId !== undefined) {
      ids.add(normalizePlayerId(includeVoterId));
    }
    return ids.size;
  }

  private countBallotsForIndex(state: ServerVoteState, index: number): number {
    let count = 0;
    for (const choice of state.ballots.values()) {
      if (choice === index) {
        count += 1;
      }
    }
    return count;
  }

  private buildTally(state: ServerVoteState): MapVoteTallyEntry[] {
    return state.maps.map((map, index) => ({
      index,
      map,
      votes: this.countBallotsForIndex(state, index),
    }));
  }

  private async announce(serverId: string, message: string): Promise<void> {
    try {
      await this.announcer(serverId, message);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger?.error({ err: error, serverId }, 'Failed to send map vote announcement');
    }
  }
}
