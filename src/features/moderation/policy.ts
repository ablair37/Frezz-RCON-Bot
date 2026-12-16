import { randomUUID } from 'node:crypto';
import type { BanLimitOverrideConfig } from '../../config/index.js';
import {
  requireDiscordId,
  requirePlayFabId,
  type CanonicalAdminIdentity,
} from '../identity/index.js';
import { sanitizeChatText } from '../chatlog/format.js';
import { BanLimitChecker, type BanLimitExemptions } from './ban-limits.js';
import type {
  ModerationPolicyOptions,
  ModerationPolicyRequest,
  PolicyAuditEvent,
  PolicyAuditPayload,
  PolicyBarrier,
  PolicyDecision,
  PolicyTransaction,
} from './policy-types.js';

type Grant = 'durationCap' | 'permanent' | 'perTargetWindow' | 'perAdminWindow';
const GRANTS: readonly Grant[] = ['durationCap', 'permanent', 'perTargetWindow', 'perAdminWindow'];
const LIMIT_GRANT: Record<string, Grant | undefined> = {
  duration_cap: 'durationCap',
  permanent_not_allowed: 'permanent',
  target_window: 'perTargetWindow',
};

function text(value: string, length: number): string {
  return Array.from(sanitizeChatText(value)).slice(0, length).join('');
}

export function matchesPolicyGrant(
  entry: BanLimitOverrideConfig,
  serverId: string,
  admin: CanonicalAdminIdentity,
  held: readonly string[],
  roles: ModerationPolicyOptions['roles'],
): boolean {
  if (entry.servers && !entry.servers.includes(serverId)) return false;
  // Multiple selectors in one entry are conjunctive, never an accidental broader grant.
  if (entry.discordUserId && entry.discordUserId !== admin.discordId) return false;
  if (entry.playfabId && entry.playfabId.toUpperCase() !== admin.playFabId) return false;
  if (
    entry.role &&
    !roles.some(
      (role) =>
        role.name === entry.role &&
        (!role.servers || role.servers.includes(serverId)) &&
        role.ids.some((id) => held.includes(id)),
    )
  )
    return false;
  return Boolean(entry.role || entry.discordUserId || entry.playfabId);
}

export function buildPolicyAuditPayload(event: PolicyAuditEvent): PolicyAuditPayload {
  const safe = (value: string) =>
    text(value, 300)
      .replace(/([\\`*_~|>()[\]#])/g, '\\$1')
      .replace(/@/g, '@\u200b');
  const details = event.barriers
    .map(
      (b) =>
        `${safe(b.serverId)}: ${safe(b.limit)} — ${b.overridden ? 'overridden' : b.enforced === false ? 'alert only' : 'tripped'}; ${safe(b.message)}`,
    )
    .join('\n');
  return {
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: event.admitted ? 'Moderation override / barrier audit' : 'Moderation blocked',
        timestamp: event.date.toISOString(),
        description: [
          `Admin: ${safe(event.admin.displayName)} (${safe(event.admin.canonicalKey)}), ${event.source}`,
          `Target: ${event.playFabId}; action: ${event.type}; duration: ${event.durationMinutes === 0 ? 'permanent' : `${event.durationMinutes}m`}`,
          `Servers: ${event.serverIds.map(safe).join(', ')}`,
          `Override requested: ${event.overrideRequested ? 'yes' : 'no'}`,
          ...(event.overrideReason ? [`Reason: ${safe(event.overrideReason)}`] : []),
          details,
          `Audit: ${event.id}`,
        ]
          .join('\n')
          .slice(0, 4000),
      },
    ],
  };
}

/** Shared admission boundary for local, global and synchronized human moderation. */
export class ModerationPolicy {
  private readonly now: () => number;
  private readonly timeout: number;
  private readonly admissionTimeout: number;
  private flushing?: Promise<void>;

  constructor(private readonly options: ModerationPolicyOptions) {
    this.now = options.now ?? Date.now;
    this.timeout = options.notificationTimeoutMs ?? 5000;
    this.admissionTimeout = options.admissionTimeoutMs ?? 15_000;
    if (!Number.isSafeInteger(this.timeout) || this.timeout < 1 || this.timeout > 2_147_483_647)
      throw new RangeError('notificationTimeoutMs must be a positive timer-safe integer');
    if (
      !Number.isSafeInteger(this.admissionTimeout) ||
      this.admissionTimeout < 1 ||
      this.admissionTimeout > 2_147_483_647
    )
      throw new RangeError('admissionTimeoutMs must be a positive timer-safe integer');
  }

  /** Dispatch runs once, after commit, never inside a retryable database transaction. */
  async execute<T>(
    request: ModerationPolicyRequest,
    dispatch: (admission: PolicyAuditEvent) => Promise<T>,
  ): Promise<
    | { allowed: true; value: T; admission: PolicyAuditEvent }
    | Extract<PolicyDecision, { allowed: false }>
  > {
    const decision = await this.authorize(request);
    if (!decision.allowed) return decision;
    const value = await dispatch(decision.admission);
    return { allowed: true, value, admission: decision.admission };
  }

  /** Pre-send adapter boundary. An admission is one use, never a reusable authorization token. */
  async authorize(request: ModerationPolicyRequest): Promise<PolicyDecision> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.admit(structuredClone(request)),
        new Promise<PolicyDecision>((resolve) => {
          timer = setTimeout(
            () =>
              resolve({
                allowed: false,
                message: 'Moderation policy timed out; no action was sent.',
                barriers: [],
              }),
            this.admissionTimeout,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async identity(request: ModerationPolicyRequest): Promise<CanonicalAdminIdentity> {
    const query =
      request.actor.source === 'discord'
        ? { discordId: requireDiscordId(request.actor.discordId) }
        : { playFabId: requirePlayFabId(request.actor.playFabId) };
    const linked = await this.options.identities.resolveIdentity(query);
    const playFabId =
      linked?.playFabId === undefined ? query.playFabId : requirePlayFabId(linked.playFabId);
    const discordId =
      linked?.discordId === undefined ? query.discordId : requireDiscordId(linked.discordId);
    if (
      (query.playFabId && query.playFabId !== playFabId) ||
      (query.discordId && query.discordId !== discordId)
    )
      throw new Error('Identity mismatch');
    return {
      canonicalKey: playFabId ? `playfab:${playFabId}` : `discord:${discordId!}`,
      ...(playFabId ? { playFabId } : {}),
      ...(discordId ? { discordId } : {}),
      displayName: text(linked?.displayName || request.actor.name || 'Unknown admin', 100),
    };
  }

  private async admit(request: ModerationPolicyRequest): Promise<PolicyDecision> {
    const deny = (message: string): PolicyDecision => ({ allowed: false, message, barriers: [] });
    const serverIds = [...new Set(request.serverIds)];
    if (
      request.idempotencyKey !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        request.idempotencyKey,
      )
    )
      return deny('A command-generated UUID is required for moderation admission.');
    if (
      !serverIds.length ||
      serverIds.some((id) => !this.options.servers.some((server) => server.id === id))
    )
      return deny('Select configured destination servers; no action was sent.');
    if (!['ban', 'mute', 'globalban', 'globalmute'].includes(request.type))
      return deny('This policy accepts human ban/mute actions only.');
    if (
      !Number.isSafeInteger(request.durationMinutes) ||
      request.durationMinutes < 0 ||
      request.durationMinutes > 2_147_483_647
    )
      return deny('Duration must be whole minutes from 0 to 2147483647; no action was sent.');
    let playFabId: string;
    let admin: CanonicalAdminIdentity;
    let held: readonly string[] = [];
    try {
      playFabId = requirePlayFabId(request.playFabId);
      admin = await this.identity(request);
      if (
        request.override?.confirmed &&
        admin.discordId &&
        this.options.limits.overrides.some((entry) => entry.role)
      )
        held = await this.options.getRoleIds(admin.discordId);
    } catch {
      return deny(
        'Could not verify the admin, target or current override roles; no action was sent.',
      );
    }
    const id = request.idempotencyKey ?? randomUUID();
    try {
      const decision = await this.options.store.transact(async (tx) => {
        // Fresh time for each transaction retry. No external action may occur in this callback.
        const date = new Date(this.now());
        const event: PolicyAuditEvent = {
          id,
          date,
          admin,
          source: request.actor.source,
          serverIds,
          type: request.type,
          playFabId,
          durationMinutes: request.durationMinutes,
          admitted: true,
          overrideRequested: request.override?.confirmed === true,
          ...(request.override?.reason
            ? { overrideReason: text(request.override.reason, 400) }
            : {}),
          barriers: [],
          notifyChannels: [],
          deliveredChannels: [],
          pending: false,
          attempts: 0,
          nextAttemptAt: date,
        };
        for (const serverId of serverIds) await this.checkServer(tx, event, held, serverId);
        event.pending = event.notifyChannels.length > 0;
        await tx.append(event); // A failure here denies dispatch, including overrides.
        return event.admitted
          ? { allowed: true as const, admission: event }
          : {
              allowed: false as const,
              message: event.barriers
                .filter((b) => !b.overridden && b.enforced !== false)
                .map((b) => `${b.serverId}: ${b.message}`)
                .join(' '),
              barriers: event.barriers,
            };
      });
      // Durable outbox, independent from RCON latency; sweep again periodically at composition.
      void this.flushNotifications();
      return decision;
    } catch {
      return deny('Could not check or save the moderation policy audit; no action was sent.');
    }
  }

  private async checkServer(
    tx: PolicyTransaction,
    event: PolicyAuditEvent,
    held: readonly string[],
    serverId: string,
  ): Promise<void> {
    const server = this.options.servers.find((s) => s.id === serverId)!;
    const grants = new Set<Grant>();
    if (event.overrideRequested)
      for (const entry of this.options.limits.overrides) {
        if (matchesPolicyGrant(entry, serverId, event.admin, held, this.options.roles))
          for (const grant of GRANTS) if (entry.bypassBanLimits || entry[grant]) grants.add(grant);
      }
    const checker = new BanLimitChecker({
      limits: this.options.limits,
      serverLimits: { [serverId]: server.banLimits },
      counter: tx,
      now: () => event.date.getTime(),
    });
    const channel =
      server.logChannels?.audit ?? server.logChannels?.overrides ?? server.logChannels?.punishments;
    const add = (barrier: Omit<PolicyBarrier, 'serverId'>, notify = true) => {
      event.barriers.push({ serverId, ...barrier });
      if (!barrier.overridden && barrier.enforced !== false) event.admitted = false;
      if (notify && channel && !event.notifyChannels.includes(channel))
        event.notifyChannels.push(channel);
    };
    if (event.overrideRequested && !grants.size) {
      add({
        limit: 'unauthorized_override',
        message: 'No override grant applies to this admin on this server.',
        overridden: false,
      });
      // Still identify the actual barrier(s) below, for a useful denial and audit.
    }
    const exemptions: BanLimitExemptions = {};
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await checker.check({
        serverId,
        type: event.type,
        playFabId: event.playFabId,
        durationMinutes: event.durationMinutes,
        exemptions,
      });
      if (result.ok) break;
      const grant = LIMIT_GRANT[result.limit];
      const overridden = grant !== undefined && grants.has(grant);
      add({ ...result, overridden });
      if (!overridden || !grant) break;
      exemptions[grant as keyof BanLimitExemptions] = true;
    }
    if (checker.limitsFor(serverId).enabled) {
      const window = { ...this.options.limits.perAdminWindow, ...server.banLimits?.perAdminWindow };
      const count = await tx.countAdminActions(
        event.admin,
        new Date(event.date.getTime() - window.windowMinutes * 60_000),
      );
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid action count');
      if (count >= window.maxActions) {
        const overridden = grants.has('perAdminWindow');
        add(
          {
            limit: 'admin_window',
            count,
            max: window.maxActions,
            windowMinutes: window.windowMinutes,
            message: `Admin action barrier: ${count} ban/mute admissions in ${window.windowMinutes}m (limit ${window.maxActions}).`,
            overridden,
            enforced: window.autoLockout,
          },
          window.alertOnTrip || overridden,
        );
      }
    }
    // Explicit confirmation is itself audited even if no configured limit was exceeded.
    if (event.overrideRequested && channel && !event.notifyChannels.includes(channel))
      event.notifyChannels.push(channel);
  }

  /** Bounded durable-outbox sweep. Failures stay pending; delivery is at-least-once after crashes. */
  flushNotifications(): Promise<void> {
    this.flushing ??= this.flush()
      .catch(() => {
        this.options.logger?.warn({}, 'Moderation policy audit delivery deferred');
      })
      .finally(() => {
        this.flushing = undefined;
      });
    return this.flushing;
  }

  private async flush(): Promise<void> {
    const events = await this.options.store.pendingNotifications(new Date(this.now()), 25);
    for (const event of events) {
      const delivered = [...event.deliveredChannels];
      for (const channel of event.notifyChannels) {
        if (delivered.includes(channel)) continue;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.resolve().then(() =>
              this.options.postAudit(channel, buildPolicyAuditPayload(event), controller.signal),
            ),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller.abort();
                reject(new Error('Audit timeout'));
              }, this.timeout);
            }),
          ]);
          delivered.push(channel);
        } catch {
          /* pending durable outbox retries; never log webhook secrets */
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      await this.options.store.recordDelivery(
        event.id,
        delivered,
        new Date(this.now() + Math.min(300_000, 1000 * 2 ** Math.min(event.attempts, 8))),
      );
    }
  }
}
