import type { BanLimitsConfig, ServerBanLimitsConfig } from '../../config/index.js';
import type { AdminIdentityService, CanonicalAdminIdentity } from '../identity/index.js';
import type { PunishmentCounter } from './ban-limits.js';

export type PolicyActor =
  | { source: 'discord'; discordId: string; name: string }
  | { source: 'ingame' | 'console'; playFabId: string; name: string };

export interface ModerationPolicyRequest {
  /** All destinations, including the source when used for synchronized moderation. */
  serverIds: readonly string[];
  type: 'ban' | 'mute' | 'globalban' | 'globalmute';
  playFabId: string;
  durationMinutes: number;
  actor: PolicyActor;
  /** Trusted command-generated UUID, shared with the resulting punishment row. */
  idempotencyKey?: string;
  /** An explicit trusted interaction/command confirmation; grants alone never bypass limits. */
  override?: { confirmed: boolean; reason?: string };
}

export interface PolicyBarrier {
  serverId: string;
  limit: string;
  message: string;
  overridden: boolean;
  /** False for configured alert-only admin windows; this is not an authorized override. */
  enforced?: boolean;
  count?: number;
  max?: number;
  maxMinutes?: number;
  windowMinutes?: number;
}

export interface PolicyAuditEvent {
  id: string;
  date: Date;
  admin: CanonicalAdminIdentity;
  source: PolicyActor['source'];
  serverIds: string[];
  type: ModerationPolicyRequest['type'];
  playFabId: string;
  durationMinutes: number;
  admitted: boolean;
  overrideRequested: boolean;
  overrideReason?: string;
  barriers: PolicyBarrier[];
  notifyChannels: string[];
  deliveredChannels: string[];
  pending: boolean;
  attempts: number;
  nextAttemptAt: Date;
}

export interface PolicyTransaction extends PunishmentCounter {
  /** Across every server/channel, including admitted requests not yet in punishment history. */
  countAdminActions(admin: CanonicalAdminIdentity, since: Date): Promise<number>;
  append(event: PolicyAuditEvent): Promise<void>;
}

export interface ModerationPolicyStore {
  /** Serialize admission checks + append across processes. Never put RCON/webhooks in here. */
  transact<T>(work: (transaction: PolicyTransaction) => Promise<T>): Promise<T>;
  pendingNotifications(now: Date, limit: number): Promise<PolicyAuditEvent[]>;
  recordDelivery(id: string, channels: string[], nextAttemptAt: Date): Promise<void>;
}

export type PolicyDecision =
  | { allowed: true; admission: PolicyAuditEvent }
  | { allowed: false; message: string; barriers: PolicyBarrier[] };

export interface PolicyAuditPayload {
  embeds: { title: string; description: string; timestamp: string }[];
  allowed_mentions: { parse: [] };
}

export interface ModerationPolicyOptions {
  limits: BanLimitsConfig;
  servers: readonly {
    id: string;
    banLimits?: ServerBanLimitsConfig;
    logChannels?: { audit?: string; overrides?: string; punishments?: string };
  }[];
  roles: readonly { name: string; ids: readonly string[]; servers?: readonly string[] }[];
  identities: Pick<AdminIdentityService, 'resolveIdentity'>;
  /** Fetch current guild membership; never use role names supplied by the caller. */
  getRoleIds: (discordId: string) => Promise<readonly string[]>;
  store: ModerationPolicyStore;
  /** Resolve a configured channel to its webhook, then post. Must honor signal. */
  postAudit: (channelId: string, payload: PolicyAuditPayload, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  notificationTimeoutMs?: number;
  admissionTimeoutMs?: number;
  logger?: { warn(data: object, message: string): void };
}
