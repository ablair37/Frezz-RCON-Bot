import type { ServerChatEvent } from '../../../servers/index.js';

/** One buffered chat line, independent of how it was captured. */
export interface ChatLogEntry {
  serverId: string;
  timestamp?: Date | number | string;
  playerName: string;
  playFabId?: string;
  channel?: string;
  message: string;
}

/** Read-only view of recent chat used by `/chatlog`. */
export interface ChatLogStoreLike {
  recent(
    serverId: string,
    limit: number,
  ): readonly ChatLogEntry[] | Promise<readonly ChatLogEntry[]>;
  /** Optional: when present, default ServerManager chat events are captured automatically. */
  record?(entry: ChatLogEntry): void;
}

/** Minimal EventEmitter shape needed to capture ServerManager `chat` events. */
export interface ChatEventSourceLike {
  on(event: 'chat', listener: (payload: ServerChatEvent) => void): unknown;
  off?(event: 'chat', listener: (payload: ServerChatEvent) => void): unknown;
}

export const DEFAULT_CHAT_LOG_CAPACITY = 200;

/** Bounded per-server ring buffer; keeps the newest `capacity` entries per server. */
export class InMemoryChatLogStore implements ChatLogStoreLike {
  private readonly byServer = new Map<string, ChatLogEntry[]>();
  private readonly capacity: number;

  constructor(capacity = DEFAULT_CHAT_LOG_CAPACITY) {
    this.capacity =
      Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : DEFAULT_CHAT_LOG_CAPACITY;
  }

  record(entry: ChatLogEntry): void {
    const entries = this.byServer.get(entry.serverId) ?? [];
    entries.push(entry);
    if (entries.length > this.capacity) {
      entries.splice(0, entries.length - this.capacity);
    }
    this.byServer.set(entry.serverId, entries);
  }

  recent(serverId: string, limit: number): ChatLogEntry[] {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const entries = this.byServer.get(serverId) ?? [];
    return entries.slice(-Math.floor(limit));
  }

  clear(serverId?: string): void {
    if (serverId === undefined) this.byServer.clear();
    else this.byServer.delete(serverId);
  }

  attach(source: ChatEventSourceLike, now: () => Date = () => new Date()): () => void {
    return captureChatEvents(source, this, now);
  }
}

/**
 * Subscribes to a ServerManager-like event emitter's `chat` events and records them.
 * Returns a detach function.
 */
export function captureChatEvents(
  source: ChatEventSourceLike,
  store: ChatLogStoreLike,
  now: () => Date = () => new Date(),
): () => void {
  const listener = (payload: ServerChatEvent): void => {
    if (!store.record) return;
    store.record({
      serverId: payload.serverId,
      timestamp: now(),
      playFabId: payload.event.playFabId,
      playerName: payload.event.name,
      channel: payload.event.channel,
      message: payload.event.message,
    });
  };
  source.on('chat', listener);
  return () => {
    source.off?.('chat', listener);
  };
}
