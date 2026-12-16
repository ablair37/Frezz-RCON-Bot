import type { PunishmentType } from '../../db/models/index.js';
import type { PersistedPunishment } from '../moderation/types.js';

/**
 * opening -> open -> (processing -> approved | failed | unknown) | denied.
 * `opening` claims the one-active-appeal-per-ban index before a ticket exists; a failed ticket
 * creation moves it to `failed`. `unknown` stays active: the unban may have happened.
 */
export type AppealStatus =
  'opening' | 'open' | 'processing' | 'approved' | 'denied' | 'failed' | 'unknown';

export interface MessageLocation {
  channelId: string;
  messageId: string;
}

export interface AppealActor {
  id: string;
  name: string;
}

/** One state change. Appended atomically with the transition it describes. */
export interface AppealHistoryEntry {
  at: Date;
  status: AppealStatus;
  actorId?: string;
  actorName?: string;
  note?: string;
}

export interface Appeal {
  /** Random UUID; also the punishment idempotency key of the approval's unban. */
  id: string;
  /** Punishment row id (24 hex) of the appealed ban. */
  banId: string;
  /** Configured server id, or `GLOBAL` for a global ban. */
  banServerId: string;
  banType: 'ban' | 'globalban';
  banDurationMinutes?: number;
  banDate: Date;
  banReason?: string;
  playFabId: string;
  playerName: string;
  openerId: string;
  openerName: string;
  /** True when the opener's Discord account is linked to this PlayFab ID. */
  openerLinked: boolean;
  reason: string;
  status: AppealStatus;
  /** Unique per ban while true: one open appeal per ban. */
  active: boolean;
  date: Date;
  ticket?: MessageLocation;
  reviewerId?: string;
  reviewerName?: string;
  denialReason?: string;
  outcome?: string;
  decidedAt?: Date;
  history: AppealHistoryEntry[];
}

export interface AppealStore {
  get(id: string): Promise<Appeal | null>;
  /** Rejects when an active appeal already exists for the ban. */
  create(appeal: Appeal): Promise<void>;
  /** Conditional on `from`; appends `entry` to history in the same write. */
  transition(
    id: string,
    from: AppealStatus,
    patch: Partial<Omit<Appeal, 'id' | 'history'>>,
    entry: AppealHistoryEntry,
  ): Promise<Appeal | null>;
  /** The active appeal for this ban, if any. */
  activeForBan(banId: string): Promise<Appeal | null>;
  /** The most recently decided denial for this ban, if any. */
  lastDenial(banId: string): Promise<Appeal | null>;
  countActiveByOpener(openerId: string): Promise<number>;
  listForPlayer(playFabId: string, limit: number): Promise<Appeal[]>;
  /** Distinct players whose punishment rows carry exactly this name (case-insensitive). */
  findPlayersByName(name: string, limit: number): Promise<{ playFabId: string; name: string }[]>;
  /** Newest punishment row for the player on these scopes with one of these types. */
  latestAction(
    playFabId: string,
    serverIds: readonly string[],
    types: readonly PunishmentType[],
  ): Promise<PersistedPunishment | null>;
}

export interface AppealOutcome {
  status: 'approved' | 'failed' | 'unknown';
  detail: string;
  /** Failed before anything was sent and may work later (server offline): keep the appeal open. */
  retry?: boolean;
}

export interface AppealForm {
  /** PlayFab ID or in-game name. */
  player: string;
  /** Which ban: a server id or name, or "global". Optional when only one ban is active. */
  ban: string;
  reason: string;
}
