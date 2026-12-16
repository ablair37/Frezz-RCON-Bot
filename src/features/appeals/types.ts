import type { PunishmentType } from '../../db/models/index.js';
import type { PersistedPunishment } from '../moderation/types.js';

/**
 * opening -> open -> (processing -> approved | failed | unknown) | denied.
 * `opening` claims its locks before a ticket exists; a failed ticket creation moves it to
 * `failed`. `unknown` stays active: the unban may have happened.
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
  /** Undecided, or the unban result is unknown. Display only: `locks` enforce the guards. */
  active: boolean;
  /**
   * Database-unique keys this row holds (see `locks.ts`). Every guard that must hold across
   * concurrent requests and bot instances is one of these: one appeal per ban, the denial
   * cooldown and the per-account cap. Absent when the row holds nothing.
   */
  locks?: string[];
  /** When a denial's cooldown locks may be released. */
  holdUntil?: Date;
  /** When approval claimed the appeal (`processing`); used to detect a crashed approval. */
  claimedAt?: Date;
  date: Date;
  ticket?: MessageLocation;
  ticketClosedAt?: Date;
  reviewerId?: string;
  reviewerName?: string;
  denialReason?: string;
  outcome?: string;
  decidedAt?: Date;
  history: AppealHistoryEntry[];
}

export interface AppealStore {
  get(id: string): Promise<Appeal | null>;
  /** Rejects with `DuplicateLockError` when another row holds one of `appeal.locks`. */
  create(appeal: Appeal): Promise<void>;
  /**
   * Conditional on `from`; appends `entry` to history in the same write. A `locks` patch
   * replaces the held locks (an empty list releases them all).
   */
  transition(
    id: string,
    from: AppealStatus,
    patch: Partial<Omit<Appeal, 'id' | 'history'>>,
    entry: AppealHistoryEntry,
  ): Promise<Appeal | null>;
  /** The row holding this lock, if any. */
  holderOf(lock: string): Promise<Appeal | null>;
  /** Set `ticketClosedAt` once, only on an inactive appeal; null when that did not happen. */
  markTicketClosed(id: string, at: Date, entry: AppealHistoryEntry): Promise<Appeal | null>;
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
