import type { Logger } from 'pino';
import type {
  OnlinePlayer,
  ServerLiveState,
  ServerLogoutEvent,
  ServerMatchStateEvent,
  ServerStateChangeEvent,
} from '../../servers/index.js';

export interface MapVoteConfig {
  enabled: boolean;
  voteDurationSeconds: number;
  cooldownSeconds: number;
  initialDelaySeconds: number;
  threshold: number;
  maps: readonly string[];
}

export interface MapVoteServerConfig {
  id: string;
  name: string;
  mapVote: MapVoteConfig;
}

export type MapVotePhase =
  'disabled' | 'initial_delay' | 'idle' | 'voting' | 'cooldown' | 'match_ending';

export interface MapVoteManager {
  send(serverId: string, command: string): Promise<string>;
  getOnlinePlayers(serverId: string): readonly Pick<OnlinePlayer, 'playFabId' | 'name'>[];
  getServerState?(
    serverId: string,
  ): Pick<ServerLiveState, 'connected' | 'map' | 'matchState'> | undefined;
}

/** Event source shape satisfied by `ServerManager`. */
export interface MapVoteEventSource {
  on(event: 'matchstate', listener: (payload: ServerMatchStateEvent) => void): unknown;
  on(event: 'logout', listener: (payload: ServerLogoutEvent) => void): unknown;
  on(event: 'stateChange', listener: (payload: ServerStateChangeEvent) => void): unknown;
  off?(event: 'matchstate', listener: (payload: ServerMatchStateEvent) => void): unknown;
  off?(event: 'logout', listener: (payload: ServerLogoutEvent) => void): unknown;
  off?(event: 'stateChange', listener: (payload: ServerStateChangeEvent) => void): unknown;
}

export interface MapVoteTimerScheduler {
  now(): number;
  setTimeout(fn: () => void, ms: number): NodeJS.Timeout;
  clearTimeout(handle: NodeJS.Timeout): void;
}

export type MapVoteAnnouncer = (serverId: string, message: string) => void | Promise<unknown>;

export interface MapVoteTallyEntry {
  index: number;
  map: string;
  votes: number;
}

export type MapVoteTieBreaker = (tied: readonly MapVoteTallyEntry[]) => number;

export interface MapVoteServiceOptions {
  servers: readonly MapVoteServerConfig[];
  manager: MapVoteManager;
  announcer?: MapVoteAnnouncer;
  timers?: MapVoteTimerScheduler;
  tieBreaker?: MapVoteTieBreaker;
  logger?: Logger;
}

export interface VoteCommandInput {
  playFabId: string;
  playerName: string;
  choice?: string;
}

export type VoteActionStatus =
  | 'disabled'
  | 'unknown_server'
  | 'match_ending'
  | 'initial_delay'
  | 'cooldown'
  | 'no_players'
  | 'already_requested'
  | 'requested'
  | 'vote_started'
  | 'invalid_choice'
  | 'ballot_cast'
  | 'ballot_updated'
  | 'prompt_choices';

export interface VoteActionResult {
  status: VoteActionStatus;
  message: string;
  requests?: number;
  required?: number;
  map?: string;
  votes?: number;
  remainingSeconds?: number;
}

export type CancelVoteStatus = 'disabled' | 'unknown_server' | 'nothing_to_cancel' | 'cancelled';

export interface CancelVoteResult {
  status: CancelVoteStatus;
  message: string;
  wasVoting: boolean;
  clearedRequests: number;
  clearedBallots: number;
}

export interface MapVoteServerSnapshot {
  serverId: string;
  serverName: string;
  enabled: boolean;
  phase: MapVotePhase;
  maps: string[];
  requestsCount: number;
  requiredRequests: number | null;
  onlinePlayersCount: number;
  ballotsCount: number;
  tally: MapVoteTallyEntry[];
  phaseEndsAt: number | null;
  remainingSeconds: number | null;
}
