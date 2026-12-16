import type { AdminIdentity } from '../../db/index.js';
import type { ServerConfig } from '../../config/index.js';

export type AdminMutationAction = 'add' | 'remove';

/** Durable per-server admin roster row. Discord IDs never occupy `playFabId`. */
export interface AdminRosterRecord {
  playFabId: string;
  serverId: string;
  adminName?: string;
  discordId?: string;
  discordUsername?: string;
  addedBy?: AdminIdentity;
  addedAt: Date;
  updatedAt: Date;
}

export interface AdminRosterStore {
  upsert(entry: AdminRosterRecord): Promise<AdminRosterRecord>;
  remove(serverId: string, playFabId: string): Promise<boolean>;
  findByServer(serverId: string): Promise<AdminRosterRecord[]>;
  findAll(): Promise<AdminRosterRecord[]>;
}

/**
 * One UTC-day activity row. An open session has no `endedAt`; its `date` is the UTC day of
 * `startedAt` and `durationSeconds` is the finalized duration (0 while open). Closing a
 * midnight-crossing session writes one closed row per UTC day it spans.
 */
export interface AdminActivityRecord {
  playFabId: string;
  adminName: string;
  serverId: string;
  date: string;
  startedAt: Date;
  endedAt?: Date;
  durationSeconds: number;
}

export interface AdminActivityStore {
  /** Persists an open row without overwriting an existing row with the same unique key. */
  createOpenActivity(record: AdminActivityRecord): Promise<void>;
  /** Upserts a closed or newly opened UTC-day segment keyed by playFabId/serverId/date/startedAt. */
  saveActivitySegment(record: AdminActivityRecord): Promise<void>;
  findOpenActivity(): Promise<AdminActivityRecord[]>;
  findActivityInRange(
    fromDate: string,
    toDate: string,
    serverId?: string,
  ): Promise<AdminActivityRecord[]>;
  /** Optional read-only lookup of one admin's rows, for player profiles. */
  findActivityForPlayer?(playFabId: string): Promise<AdminActivityRecord[]>;
}

/** Structural subset of `ServerConnection` used by the admin service (keeps it unit-testable). */
export interface AdminServerConnectionLike {
  readonly id: string;
  readonly name: string;
  readonly isConnected: boolean;
  readonly config: Pick<ServerConfig, 'saveAdminActivity' | 'ignoreGlobalPunishments'>;
  getOnlinePlayer?(playFabId: string): { name: string } | undefined;
}

/** Structural subset of `ServerManager` required for admin management. */
export interface AdminManagerPort {
  send(serverId: string, command: string): Promise<string>;
  getServer(serverId: string): AdminServerConnectionLike | undefined;
  getAllServers(): readonly AdminServerConnectionLike[];
  setLiveAdmin(serverId: string, playFabId: string, isAdmin: boolean): boolean;
  /** `null` means the server is unknown, disconnected, or its admin list is not yet known. */
  isLiveAdmin(serverId: string, playFabId: string): boolean | null;
}

export interface AdminMutationInput {
  /** 14-16 hex PlayFab ID. Discord snowflakes are rejected here and belong in `discordId`. */
  playFabId: string;
  adminName?: string;
  discordId?: string;
  discordUsername?: string;
  actor?: AdminIdentity;
  now?: Date;
}

/** `LINK_TIMEOUT` means the link did not finish in time and may still be stored. */
export type AdminIdentityLinkErrorCode =
  'PLAYFAB_CONFLICT' | 'DISCORD_CONFLICT' | 'LINK_FAILED' | 'LINK_TIMEOUT';

export interface AdminIdentityLinkSuccess {
  ok: true;
  playFabId: string;
  discordId: string;
  discordUsername?: string;
  /** True when onboarding created the canonical link; false when the same link already existed. */
  created: boolean;
}

export interface AdminIdentityLinkFailure {
  ok: false;
  playFabId: string;
  discordId: string;
  code: AdminIdentityLinkErrorCode;
  error: string;
}

export type AdminIdentityLinkOutcome = AdminIdentityLinkSuccess | AdminIdentityLinkFailure;

export interface ServerAdminResult {
  serverId: string;
  serverName: string;
  action: AdminMutationAction;
  playFabId: string;
  ok: boolean;
  error?: string;
  response?: string;
  /** Set when a post-RCON roster write failed and the inverse RCON command was attempted. */
  rolledBack?: boolean;
  /** Outcome of the optional onboarding Discord identity link for this mutation. */
  identityLink?: AdminIdentityLinkOutcome;
}

export interface GlobalAdminInput extends AdminMutationInput {
  /** Optional subset of servers; defaults to every managed server. */
  serverIds?: readonly string[];
}

export interface GlobalAdminResult {
  action: AdminMutationAction;
  playFabId: string;
  ok: boolean;
  results: ServerAdminResult[];
  succeeded: ServerAdminResult[];
  failed: ServerAdminResult[];
  /** Single onboarding identity-link outcome for the whole global operation. */
  identityLink?: AdminIdentityLinkOutcome;
}
