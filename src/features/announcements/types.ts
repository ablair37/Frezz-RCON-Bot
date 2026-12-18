import type { Logger } from 'pino';
import {
  MAX_ANNOUNCEMENT_INTERVAL_MINUTES,
  MAX_ANNOUNCEMENT_LENGTH,
  MAX_ANNOUNCEMENT_MESSAGES,
  type ServerAnnouncementsConfig,
} from '../../config/index.js';
import type { SendOptions } from '../../rcon/index.js';
import { sanitizeRconFreeText } from '../../rcon/text.js';
import type { OnlinePlayer, ServerLiveState, ServerManagerEvents } from '../../servers/index.js';

export { MAX_ANNOUNCEMENT_INTERVAL_MINUTES, MAX_ANNOUNCEMENT_LENGTH, MAX_ANNOUNCEMENT_MESSAGES };

export type AnnouncementRotationOrder = ServerAnnouncementsConfig['order'];

export interface AnnouncementServerConfig {
  id: string;
  name: string;
  announcements?: ServerAnnouncementsConfig;
}

export const DEFAULT_SERVER_ANNOUNCEMENTS: Readonly<ServerAnnouncementsConfig> = {
  enabled: false,
  intervalMinutes: 15,
  order: 'sequential',
  messages: [],
  sendWhenEmpty: false,
};

/** Returns server announcements settings with schema defaults applied when omitted. */
export function resolveAnnouncementsConfig(
  config?: ServerAnnouncementsConfig,
): ServerAnnouncementsConfig {
  return config
    ? { ...config, messages: [...config.messages] }
    : { ...DEFAULT_SERVER_ANNOUNCEMENTS, messages: [] };
}

export interface AnnouncementRecord {
  serverId: string;
  messages: string[];
  updatedAt: Date;
  updatedBy?: string;
}

export interface AnnouncementStore {
  get(serverId: string): Promise<AnnouncementRecord | null>;
  getAll(serverIds: readonly string[]): Promise<Map<string, AnnouncementRecord>>;
  save(
    serverId: string,
    messages: readonly string[],
    updatedBy?: string,
  ): Promise<AnnouncementRecord>;
  /** Saved sequential rotation positions (next 0-based index); servers without one are absent. */
  getRotationPositions(serverIds: readonly string[]): Promise<Map<string, number>>;
  /** Saves one server's rotation position. Never creates or changes its saved message list. */
  saveRotationPosition(serverId: string, nextIndex: number): Promise<void>;
}

/** Minimal `ServerManager` surface required by `AnnouncementService`. */
export interface AnnouncementsManagerLike {
  getServerState(serverId: string): ServerLiveState | undefined;
  getOnlinePlayers(serverId: string): OnlinePlayer[];
  send(serverId: string, command: string, options?: SendOptions): Promise<string>;
  on<K extends keyof ServerManagerEvents>(
    event: K,
    listener: (...args: ServerManagerEvents[K]) => void,
  ): unknown;
  off<K extends keyof ServerManagerEvents>(
    event: K,
    listener: (...args: ServerManagerEvents[K]) => void,
  ): unknown;
}

export interface AnnouncementServiceOptions {
  servers: readonly AnnouncementServerConfig[];
  manager: AnnouncementsManagerLike;
  store: AnnouncementStore;
  logger?: Logger;
  random?: () => number;
  /**
   * Minimum ms between `onJoin` welcomes for the same PlayFab ID (default `60_000`; `0` disables).
   * Kept in memory only: a player who rejoins within this window right after a bot restart can be
   * welcomed once more.
   */
  joinCooldownMs?: number;
}

export interface AnnouncementsServiceLike {
  getServerConfig(serverId: string): ServerAnnouncementsConfig | undefined;
  listMessages(serverId: string): Promise<string[]>;
  addMessage(
    serverId: string,
    rawMessage: string,
    actorId?: string,
  ): Promise<{ messages: string[]; message: string }>;
  removeMessage(serverId: string, oneBasedIndex: number, actorId?: string): Promise<string>;
  reorderMessage(
    serverId: string,
    fromOneBased: number,
    toOneBased: number,
    actorId?: string,
  ): Promise<string[]>;
}

/** Expected domain/validation failure safe to show directly to Discord admins. */
export class AnnouncementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnnouncementError';
  }
}

export type MessageValidationResult = { ok: true; message: string } | { ok: false; error: string };

/**
 * Normalizes and validates one announcement message for RCON `say` delivery.
 * Rejects messages whose sanitized code-point length is 0 or exceeds `MAX_ANNOUNCEMENT_LENGTH`.
 */
export function validateAnnouncementMessage(raw: string): MessageValidationResult {
  const cleaned = sanitizeRconFreeText(raw, MAX_ANNOUNCEMENT_LENGTH + 1);
  if (cleaned.length === 0) {
    return {
      ok: false,
      error: 'Message cannot be empty after removing unsupported RCON characters.',
    };
  }
  if (Array.from(cleaned).length > MAX_ANNOUNCEMENT_LENGTH) {
    return {
      ok: false,
      error: `Message is too long (maximum ${MAX_ANNOUNCEMENT_LENGTH} characters after RCON sanitization).`,
    };
  }
  return { ok: true, message: cleaned };
}
