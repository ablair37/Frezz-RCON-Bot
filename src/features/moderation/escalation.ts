import { EscalationDelivery } from './escalation-delivery.js';
import { DELIVERY_LEASE_MS } from './escalation-store.js';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/index.js';
import { canUseCommand } from '../../discord/permissions.js';
import type { AdminIdentityService } from '../identity/index.js';
import { matchesPolicyGrant } from './policy.js';
import type { EscalationRequest, EscalationStore, MessageLocation } from './escalation-store.js';
import type { PersistedPunishment } from './types.js';

export interface EscalationActor {
  id: string;
  name: string;
}
export class EscalationError extends Error {}
export interface EscalationOutcome {
  status: 'approved' | 'failed' | 'unknown';
  detail: string;
}
export interface EscalationAttempt {
  signal: AbortSignal;
  /** Called immediately before handing the ban command to the transport. */
  onDispatch(): void;
}
export interface EscalationOptions {
  config: AppConfig;
  store: EscalationStore;
  identities: Pick<AdminIdentityService, 'resolveIdentity'>;
  getRoleIds(id: string): Promise<readonly string[]>;
  apply(
    request: EscalationRequest,
    reviewer: EscalationActor,
    attempt?: EscalationAttempt,
  ): Promise<EscalationOutcome>;
  post(request: EscalationRequest, channelId: string, roleIds: string[]): Promise<MessageLocation>;
  update(request: EscalationRequest): Promise<void>;
  now?: () => number;
}
export async function escalationBound<T>(work: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new EscalationError('Operation timed out; check the saved request before retrying.'),
            ),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export class EscalationService {
  private readonly now: () => number;
  private readonly delivery: EscalationDelivery;
  constructor(private readonly options: EscalationOptions) {
    this.now = options.now ?? Date.now;
    this.delivery = new EscalationDelivery(options.store, (row) => options.update(row), this.now);
  }

  /** Safe after restart; also runs before replacement submissions. No RCON. */
  async recoverDelivery(banId?: string): Promise<EscalationRequest[]> {
    return this.delivery.recover(banId);
  }

  private async ban(id: string): Promise<PersistedPunishment> {
    const ban = await escalationBound(this.options.store.loadBan(id));
    const server = this.options.config.servers.find((s) => s.id === ban?.serverId);
    if (
      !ban ||
      ban.type !== 'ban' ||
      !server?.logChannels.escalation ||
      !Number.isSafeInteger(ban.durationMinutes) ||
      !ban.durationMinutes ||
      ban.date.getTime() + ban.durationMinutes * 60000 <= this.now() ||
      (await escalationBound(this.options.store.latestAction(ban.serverId, ban.playFabId))) !== id
    )
      throw new EscalationError(
        'This ban is permanent, expired, superseded, or escalation is unavailable.',
      );
    return ban;
  }
  async prepare(
    id: string,
    actor: EscalationActor,
    source: MessageLocation,
  ): Promise<PersistedPunishment> {
    const ban = await this.ban(id);
    const server = this.options.config.servers.find((s) => s.id === ban.serverId)!;
    if (server.logChannels.punishments !== source.channelId)
      throw new EscalationError('Wrong report channel.');
    const held = await escalationBound(this.options.getRoleIds(actor.id));
    if (
      !canUseCommand({
        roles: this.options.config.discord.roles,
        memberRoleIds: held,
        access: 'restricted',
        command: 'ban',
        serverId: ban.serverId,
      })
    )
      throw new EscalationError('You do not have ban permission on this server.');
    return ban;
  }
  async submit(
    id: string,
    actor: EscalationActor,
    source: MessageLocation,
    duration: string,
    reason: string,
  ): Promise<EscalationRequest> {
    const ban = await this.prepare(id, actor, source);
    const minutes = /^\d{1,10}$/.test(duration.trim()) ? Number(duration) : NaN;
    if (
      !Number.isSafeInteger(minutes) ||
      minutes > 2_147_483_647 ||
      (minutes !== 0 && minutes <= ban.durationMinutes!)
    )
      throw new EscalationError('Request a longer whole-minute duration, or 0 for permanent.');
    reason = reason.trim();
    if (!reason || reason.length > 1000)
      throw new EscalationError('Provide a reason of 1–1000 characters.');
    await this.recoverDelivery(id);
    await this.expireRequests(id);
    const now = this.now();
    const request: EscalationRequest = {
      id: randomUUID(),
      banId: id,
      serverId: ban.serverId,
      playerId: ban.playFabId,
      playerName: ban.playerName ?? ban.playFabId,
      originalMinutes: ban.durationMinutes!,
      requestedMinutes: minutes,
      requesterId: actor.id,
      requesterName: actor.name,
      reason,
      date: new Date(now),
      expiresAt: new Date(
        Math.min(now + 86400000, ban.date.getTime() + ban.durationMinutes! * 60000),
      ),
      status: 'delivering',
      deliveryDeadline: new Date(now + DELIVERY_LEASE_MS),
      active: true,
      source,
    };
    const creation = Promise.resolve().then(() => this.options.store.create(request));
    try {
      await escalationBound(creation);
    } catch {
      // Timeouts do not cancel writes. Observe a late commit and retire only our
      // undelivered UUID; the durable scan covers a crash before this callback.
      void creation.then(() => this.delivery.fail(request.id)).catch(() => undefined);
      await this.delivery.fail(request.id);
      throw new EscalationError(
        `Could not confirm request ${request.id}. A request may already exist for this ban. Check /escalationdelivery before retrying.`,
      );
    }
    const channelId = this.options.config.servers.find((s) => s.id === ban.serverId)!.logChannels
      .escalation!;
    const roleNames = new Set(
      this.options.config.banLimits.overrides
        .filter(
          (g) =>
            (!g.servers || g.servers.includes(ban.serverId)) &&
            (g.durationCap || g.permanent || g.bypassBanLimits),
        )
        .map((g) => g.role),
    );
    const roles = [
      ...new Set(
        this.options.config.discord.roles
          .filter((r) => roleNames.has(r.name) && (!r.servers || r.servers.includes(ban.serverId)))
          .flatMap((r) => r.ids),
      ),
    ].slice(0, 25);
    let notification: MessageLocation | undefined;
    const posting = Promise.resolve().then(() => this.options.post(request, channelId, roles));
    try {
      notification = await escalationBound(posting);
      const saved = await escalationBound(
        this.options.store.transition(request.id, 'delivering', {
          status: 'pending',
          notification,
        }),
      );
      if (!saved) throw new EscalationError('Request changed during delivery.');
      return saved;
    } catch {
      // Read before reporting a failed save: its acknowledgement may be lost,
      // and a reviewer may already have claimed the successfully stored message.
      const current = await escalationBound(this.options.store.get(request.id)).catch(() => null);
      if (current?.notification && current.status !== 'delivering' && !current.deliveryFailed)
        return current;
      void posting
        .then((location) => this.delivery.fail(request.id, location))
        .catch(() => undefined);
      const reconciled = await this.delivery.fail(request.id, notification);
      if (
        reconciled?.notification &&
        !reconciled.deliveryFailed &&
        reconciled.status !== 'delivering'
      )
        return reconciled;
      throw new EscalationError(
        `Could not publish request ${request.id}. Check /escalationdelivery for its saved state before retrying.`,
      );
    }
  }
  private async publishOutcome(result: EscalationRequest): Promise<string> {
    try {
      await escalationBound(this.options.update(result));
    } catch {
      return `${result.outcome} Message update failed; the saved decision remains authoritative.`;
    }
    return result.outcome ?? 'Request handled.';
  }

  private async expireRequests(banId: string): Promise<Map<string, string>> {
    const expired = await escalationBound(this.options.store.expire(banId, new Date(this.now())));
    const outcomes = new Map<string, string>();
    for (const request of expired) outcomes.set(request.id, await this.publishOutcome(request));
    return outcomes;
  }

  /** Check message binding and current grants before opening or submitting a decision modal. */
  async prepareReview(
    id: string,
    actor: EscalationActor,
    location: MessageLocation,
    approve: boolean,
  ): Promise<EscalationRequest | string> {
    const request = await escalationBound(this.options.store.get(id));
    if (!request) return 'Request already handled, in progress, or unavailable.';
    if (!request.notification) {
      const channel = this.options.config.servers.find((s) => s.id === request.serverId)
        ?.logChannels.escalation;
      if (location.channelId !== channel) throw new EscalationError('Wrong escalation message.');
      const stale =
        (request.deliveryDeadline?.getTime() ?? request.date.getTime() + DELIVERY_LEASE_MS) <=
        this.now();
      if (request.deliveryFailed || (stale && ['delivering', 'pending'].includes(request.status))) {
        await this.requireReviewGrant(request, actor, approve);
        const retired = await this.delivery.fail(request.id, location);
        return retired?.deliveryFailed
          ? `Request ${request.id}: ${retired.outcome}`
          : `Request ${request.id} changed during recovery; re-read its saved state.`;
      }
      if (request.status === 'delivering' || request.status === 'pending')
        return `Request ${request.id} delivery is still being saved; retry shortly.`;
    }

    if (
      request.notification?.channelId !== location.channelId ||
      request.notification.messageId !== location.messageId
    )
      throw new EscalationError('Wrong escalation message.');
    if (request.status === 'failed' && request.deliveryFailed && request.deliveryNeedsUpdate) {
      await this.requireReviewGrant(request, actor, approve);
      await this.delivery.flush(request);
      return `Request ${request.id}: ${request.outcome}`;
    }
    if (request.status === 'expired') return this.publishOutcome(request);
    if (request.status !== 'pending')
      return 'Request already handled, in progress, or unavailable.';
    await this.requireReviewGrant(request, actor, approve);
    if (request.expiresAt.getTime() <= this.now()) {
      const outcomes = await this.expireRequests(request.banId);
      return outcomes.get(id) ?? 'Another reviewer already handled this request.';
    }
    return request;
  }

  private async requireReviewGrant(
    request: EscalationRequest,
    actor: EscalationActor,
    approve: boolean,
  ): Promise<void> {
    const [roles, identity] = await Promise.all([
      escalationBound(this.options.getRoleIds(actor.id)),
      escalationBound(this.options.identities.resolveIdentity({ discordId: actor.id })),
    ]);
    if (identity?.discordId && identity.discordId !== actor.id)
      throw new EscalationError('Identity mismatch.');
    const admin = {
      canonicalKey: `discord:${actor.id}`,
      discordId: actor.id,
      ...(identity?.playFabId ? { playFabId: identity.playFabId } : {}),
      displayName: actor.name,
    };
    const granted = this.options.config.banLimits.overrides.some(
      (g) =>
        matchesPolicyGrant(g, request.serverId, admin, roles, this.options.config.discord.roles) &&
        (g.bypassBanLimits ||
          (!approve
            ? g.durationCap || g.permanent
            : request.requestedMinutes === 0
              ? g.permanent
              : g.durationCap)),
    );
    if (!granted)
      throw new EscalationError('A current duration/permanent override grant is required.');
  }

  async review(
    id: string,
    actor: EscalationActor,
    location: MessageLocation,
    approve: boolean,
    denialReason = '',
  ): Promise<string> {
    const request = await this.prepareReview(id, actor, location, approve);
    if (typeof request === 'string') return request;
    denialReason = denialReason.trim();
    if (!approve && denialReason.length > 1000)
      throw new EscalationError('Denial reason must be at most 1000 characters.');
    const claimed = await escalationBound(
      this.options.store.transition(id, 'pending', {
        status: approve ? 'processing' : 'denied',
        active: approve,
        ...(approve ? { processingAt: new Date(this.now()) } : {}),
        reviewerId: actor.id,
        reviewerName: actor.name,
        ...(!approve ? { outcome: 'Denied; existing ban unchanged.', denialReason } : {}),
      }),
    );
    if (!claimed) return 'Another reviewer already handled this request.';
    let result = claimed;
    if (approve) {
      let outcome: EscalationOutcome;
      let dispatchStarted = false;
      const controller = new AbortController();
      try {
        await this.ban(request.banId);
        outcome = await escalationBound(
          this.options.apply(claimed, actor, {
            signal: controller.signal,
            onDispatch: () => {
              controller.signal.throwIfAborted();
              dispatchStarted = true;
            },
          }),
          60000,
        );
      } catch {
        outcome = {
          status: dispatchStarted ? 'unknown' : 'failed',
          detail: dispatchStarted
            ? 'Could not confirm the result. Do not retry; inspect the saved request and server.'
            : 'Pre-dispatch checks failed or timed out; no action was sent.',
        };
      }
      // Promise timeouts alone do not cancel work. Cooperating executors must
      // check this signal after every preflight await and immediately before send.
      controller.abort();
      const saved = await escalationBound(
        this.options.store.transition(id, 'processing', {
          status: outcome.status,
          active: outcome.status === 'unknown',
          outcome: outcome.detail,
        }),
      );
      if (!saved) {
        // A recovery decision may have won the conditional write. Do not overwrite
        // its message with the stale processing snapshot or claim persistence failed.
        const current = await escalationBound(this.options.store.get(id)).catch(() => null);
        if (current && current.status !== 'processing')
          return `The saved request is now ${current.status}; its recorded result remains authoritative.`;
      }
      result = saved ?? {
        ...claimed,
        outcome: 'Result persistence failed; manual reconciliation required.',
      };
    }
    return this.publishOutcome(result);
  }
}
