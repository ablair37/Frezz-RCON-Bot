import type { Logger } from 'pino';
import type { ServerManager } from '../../servers/index.js';

/** Minimal `ServerManager` surface consumed by the activity feed (eases test doubles). */
export type ActivityManager = Pick<ServerManager, 'on' | 'off'>;

/** One past ban shown in a join post. */
export interface BanHistoryEntry {
  type: 'ban' | 'globalban';
  date: Date;
  /** Minutes; 0 means permanent; `null` when unknown. */
  durationMinutes: number | null;
  reason: string | null;
  serverName: string | null;
}

/** Ban history summary for one player. */
export interface BanHistory {
  /** Count of `ban` + `globalban` records. */
  totalBans: number;
  /** Most recent bans, newest first (at most a few). */
  recent: readonly BanHistoryEntry[];
}

/** Looks up a player's ban history. Rejections are treated as "history unavailable". */
export type BanHistoryProvider = (playFabId: string) => Promise<BanHistory>;

export type ActivityFeedName = 'activity' | 'wanted';
export type ActivityPostKind = 'join' | 'leave';

/** A message the feed wants posted to a Discord channel. */
export interface ActivityPost {
  feed: ActivityFeedName;
  kind: ActivityPostKind;
  channelId: string;
  serverId: string;
  serverName: string;
  playFabId: string;
  playerName: string;
  /** Ban count when known, otherwise `null` (lookup failed). */
  totalBans: number | null;
  /** Ready-to-send message text; user text is already escaped. Send with mentions disabled. */
  content: string;
}

/** Delivers a post (for example to a Discord channel or webhook). Errors are logged, never thrown. */
export type ActivitySink = (post: ActivityPost) => void | Promise<void>;

export interface ActivityServerConfig {
  id: string;
  name: string;
  logChannels?: {
    activity?: string;
    wanted?: string;
  };
}

export interface ActivityConfig {
  servers: readonly ActivityServerConfig[];
}

export interface ActivityTimers {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimeout: (handle: NodeJS.Timeout) => void;
}

export interface ActivityFeedOptions {
  config: ActivityConfig;
  manager: ActivityManager;
  banHistory: BanHistoryProvider;
  sink: ActivitySink;
  logger?: Logger;
  timers?: ActivityTimers;
  /** Bans at or above this count make a player "wanted". Default 3. */
  wantedThreshold?: number;
  /**
   * After a `leaving_map` match state, leaves are held this long (ms). A player who logs back
   * in within the window is treated as carried over: neither the leave nor the re-join is
   * posted. Default 120 000.
   */
  mapChangeGraceMs?: number;
}
