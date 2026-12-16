import type { Logger } from 'pino';
import type { PunishmentAction } from '../../rcon/index.js';
import type { ServerManager } from '../../servers/index.js';

/** Minimal `ServerManager` surface consumed by AdminGuard (eases test doubles). */
export type AdminGuardManager = Pick<
  ServerManager,
  'on' | 'off' | 'getServerState' | 'isLiveAdmin' | 'send' | 'refreshServer'
>;

/** Why an automatic rollback was not attempted. */
export type AdminGuardRollbackSkipReason =
  | 'disabled'
  | 'not_connected'
  | 'ambiguous_state'
  | 'rate_limited'
  | 'unsupported_action'
  | 'cancelled';

export interface AdminGuardRollbackReport {
  /** Whether rollback is enabled by config for this server. */
  enabled: boolean;
  attempted: boolean;
  succeeded: boolean;
  skippedReason: AdminGuardRollbackSkipReason | null;
  /** RCON commands sent (never includes raw user text; only validated IDs). */
  commands: readonly string[];
  errors: readonly string[];
}

export type AdminGuardAlertKind =
  | 'unauthorized_admin_add'
  | 'unauthorized_admin_remove'
  | 'unauthorized_punishment'
  | 'admin_list_stale'
  | 'admin_list_recovered';

export type AdminGuardAlertAction =
  'admin_add' | 'admin_remove' | 'admin_list_stale' | 'admin_list_recovered' | PunishmentAction;

export interface AdminGuardAlert {
  kind: AdminGuardAlertKind;
  serverId: string;
  serverName: string;
  /** Offending admin or changed admin-list ID (PlayFab/Steam, normalized uppercase). */
  adminId: string;
  adminName: string | null;
  action: AdminGuardAlertAction;
  /** ISO-8601 timestamp from the injected clock. */
  timestamp: string;
  targetId: string | null;
  targetName: string | null;
  durationMinutes: number | null;
  reason: string | null;
  raw: string | null;
  /** Role IDs to ping, resolved from config. */
  pingRoleIds: readonly string[];
  /** Pre-formatted `<@&id>` mention tokens for valid Discord role snowflakes. */
  mentions: readonly string[];
  channelId: string | null;
  rollback: AdminGuardRollbackReport;
}

export type AdminGuardAlertSink = (alert: AdminGuardAlert) => void | Promise<void>;

export interface AdminGuardServerSettings {
  /** Explicit role IDs to ping; falls back to `discord.roles[].receiveMentions`. */
  pingRoles?: readonly string[];
  /** Suppress duplicate non-admin punishment alerts within this window (ms). */
  punishmentDebounceMs?: number;
  /** Grace window after a server connects before flagging non-admin punishments (ms). */
  punishmentGraceMs?: number;
  /** Trusted actor IDs, including console IDs such as RCON (case-insensitive). Never display names. */
  ignoredPunishmentAdmins?: readonly string[];
  /** Minimum interval between rollback attempts per server (ms). */
  rollbackCooldownMs?: number;
}

export interface AdminGuardServerConfig {
  id: string;
  name: string;
  /** Per-server feature flag: when false (or absent), the admin guard stays inactive. */
  adminListSaving?: boolean;
  logChannels?: {
    audit?: string;
    punishments?: string;
  };
  serverDown?: {
    channel?: string;
  };
  adminGuard?: AdminGuardServerSettings;
}

export interface AdminGuardRoleConfig {
  ids: readonly string[];
  receiveMentions: boolean;
  servers?: readonly string[];
}

export interface AdminGuardConfig {
  adminListSaving?: { rollbackAdmins?: boolean };
  discord?: { roles?: readonly AdminGuardRoleConfig[] };
  servers: readonly AdminGuardServerConfig[];
}

export interface AdminGuardTimers {
  now: () => number;
  setTimeout?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimeout?: (handle: NodeJS.Timeout) => void;
}

export interface AdminGuardOptions {
  config: AdminGuardConfig;
  manager: AdminGuardManager;
  alertSink: AdminGuardAlertSink;
  logger?: Logger;
  timers?: AdminGuardTimers;
  /** Override role ping IDs per server id. */
  pingRoleIds?: Readonly<Record<string, readonly string[]>>;
  /** TTL (ms) for bot-issued admin/punishment suppressions before they expire. Default 60s. */
  pendingTtlMs?: number;
  /** Retry interval (ms) while a punishment waits for the admin list to become known. Default 250ms. */
  unknownAdminListRetryMs?: number;
  /** Max wait (ms) for the admin list to become known before dropping a deferred check. Default 30s. */
  unknownAdminListTimeoutMs?: number;
}

export interface AuthorizedAdminChange {
  action: 'add' | 'remove';
  adminId: string;
}

export interface BotPunishment {
  action: PunishmentAction;
  targetId: string;
}
