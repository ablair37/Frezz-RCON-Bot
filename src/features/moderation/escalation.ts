import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/index.js';
import { canUseCommand } from '../../discord/permissions.js';
import type { AdminIdentityService } from '../identity/index.js';
import { matchesPolicyGrant } from './policy.js';
import type {
  EscalationRequest,
  EscalationStore,
  MessageLocation,
  UndeliveredMatch,
} from './escalation-store.js';
import type { PersistedPunishment } from './types.js';

export interface EscalationActor {
  id: string;
  name: string;
}
export class EscalationError extends Error {}
/** How long a pending request may lack a notification before it is treated as orphaned. */
const UNDELIVERED_GRACE_MS = 2 * 60_000;
export interface EscalationOutcome {
  status: 'approved' | 'failed' | 'unknown';
  detail: string;
}
export interface EscalationOptions {
  config: AppConfig;
  store: EscalationStore;
  identities: Pick<AdminIdentityService, 'resolveIdentity'>;
  getRoleIds(id: string): Promise<readonly string[]>;
  apply(request: EscalationRequest, reviewer: EscalationActor): Promise<EscalationOutcome>;
  post(request: EscalationRequest, channelId: string, roleIds: string[]): Promise<MessageLocation>;
  /** Defaults to the report and notification messages; pass locations to edit only those. */
  update(request: EscalationRequest, locations?: MessageLocation[]): Promise<void>;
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
  constructor(private readonly options: EscalationOptions) {
    this.now = options.now ?? Date.now;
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
      status: 'pending',
      active: true,
      source,
    };
    // Before expiry, which would also edit the report and remove its request button.
    await this.failUndelivered({
      banId: id,
      before: new Date(now - UNDELIVERED_GRACE_MS),
    }).catch(() => null);
    await this.expireRequests(id);
    await this.create(request);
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
    return this.deliver(request, channelId, roles);
  }

  private failUndelivered(match: UndeliveredMatch): Promise<EscalationRequest | null> {
    return escalationBound(this.options.store.failUndelivered(match));
  }

  private async create(request: EscalationRequest): Promise<void> {
    let settled = false;
    const write = this.options.store.create(request).finally(() => {
      settled = true;
    });
    try {
      return await escalationBound(write);
    } catch {
      const timedOut = !settled;
      // A lost acknowledgement is not a lost write.
      const saved = await escalationBound(this.options.store.get(request.id)).catch(() => null);
      if (saved?.status === 'pending' && !saved.notification) return;
      // Nothing will be posted for this ID, so close the row whenever the write lands.
      // If this process dies first, a later submission or click closes it instead.
      void write
        .catch(() => undefined)
        .then(() => this.failUndelivered({ id: request.id }))
        .catch(() => undefined);
      throw new EscalationError(
        timedOut
          ? `Could not confirm that request ${request.id} was saved. Nothing was posted and no punishment was sent. Check the escalation channel before retrying.`
          : 'A request may already exist for this ban. Check the escalation channel before retrying.',
      );
    }
  }

  private async deliver(
    request: EscalationRequest,
    channelId: string,
    roles: string[],
  ): Promise<EscalationRequest> {
    const unpublished = `Could not publish request ${request.id}. No punishment was sent.`;
    const post = this.options.post(request, channelId, roles);
    let notification: MessageLocation;
    try {
      notification = await escalationBound(post);
    } catch {
      // Discord may still deliver the message. It will never be bound, so remove its controls.
      void post.then(
        (late) => this.retire(request, late),
        () => undefined,
      );
      await this.failUndelivered({ id: request.id }).catch(() => null);
      throw new EscalationError(unpublished);
    }
    const bound = await escalationBound(
      this.options.store.transition(request.id, 'pending', { notification }),
    ).catch(() => null);
    if (bound) return bound;
    // The write timed out, failed or lost a race. Only the saved row says which.
    const failed = await this.failUndelivered({ id: request.id }).catch(() => null);
    const saved =
      failed ?? (await escalationBound(this.options.store.get(request.id)).catch(() => null));
    if (saved?.notification?.messageId === notification.messageId) return saved;
    if (saved && saved.status !== 'pending') {
      await this.retire(saved, notification);
      throw new EscalationError(unpublished);
    }
    // Still unbound and could not be closed: the write may yet win, so keep the controls.
    throw new EscalationError(
      `Request ${request.id} was posted, but its saved state could not be confirmed. No punishment was sent. Check the escalation channel before retrying.`,
    );
  }

  /** Remove the controls from a review message that is not bound to its request. */
  private async retire(request: EscalationRequest, location: MessageLocation): Promise<boolean> {
    try {
      await escalationBound(
        this.options.update(
          {
            ...request,
            status: 'failed',
            active: false,
            outcome: 'Request was not delivered; no punishment was sent.',
          },
          [location],
        ),
      );
      return true;
    } catch {
      return false;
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

  /** A click on a review message whose request never got its notification saved. */
  private async closeUndelivered(
    request: EscalationRequest,
    location: MessageLocation,
  ): Promise<string> {
    if (request.status === 'pending') {
      if (request.date.getTime() > this.now() - UNDELIVERED_GRACE_MS)
        throw new EscalationError('This request is still being delivered. Try again in a minute.');
      if (!(await this.failUndelivered({ id: request.id })))
        return 'Request changed while it was being checked. Try again.';
    }
    return (await this.retire(request, location))
      ? 'This request was not delivered completely and is closed. No punishment was sent; submit it again from the ban report.'
      : 'This request is closed and no punishment was sent. Message update failed; click again to retry.';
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
    if (
      !request.notification &&
      ['pending', 'failed', 'expired'].includes(request.status) &&
      location.channelId ===
        this.options.config.servers.find((s) => s.id === request.serverId)?.logChannels.escalation
    )
      return this.closeUndelivered(request, location);
    if (
      request.notification?.channelId !== location.channelId ||
      request.notification.messageId !== location.messageId
    )
      throw new EscalationError('Wrong escalation message.');
    if (request.status === 'expired') return this.publishOutcome(request);
    if (request.status !== 'pending')
      return 'Request already handled, in progress, or unavailable.';
    if (request.expiresAt.getTime() <= this.now()) {
      const outcomes = await this.expireRequests(request.banId);
      return outcomes.get(id) ?? 'Another reviewer already handled this request.';
    }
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
    return request;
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
      try {
        await this.ban(request.banId);
        dispatchStarted = true;
        outcome = await escalationBound(this.options.apply(claimed, actor), 60000);
      } catch {
        outcome = {
          status: dispatchStarted ? 'unknown' : 'failed',
          detail: dispatchStarted
            ? 'Could not confirm the result. Do not retry; inspect the saved request and server.'
            : 'Ban verification failed or the ban changed; no action was sent.',
        };
      }
      result = (await escalationBound(
        this.options.store.transition(id, 'processing', {
          status: outcome.status,
          active: outcome.status === 'unknown',
          outcome: outcome.detail,
        }),
      )) ?? { ...claimed, outcome: 'Result persistence failed; manual reconciliation required.' };
    }
    return this.publishOutcome(result);
  }
}
