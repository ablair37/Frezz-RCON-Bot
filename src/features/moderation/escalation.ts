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
export interface EscalationOptions {
  config: AppConfig;
  store: EscalationStore;
  identities: Pick<AdminIdentityService, 'resolveIdentity'>;
  getRoleIds(id: string): Promise<readonly string[]>;
  apply(request: EscalationRequest, reviewer: EscalationActor): Promise<EscalationOutcome>;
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
    await escalationBound(this.options.store.expire(id, new Date(now)));
    try {
      await escalationBound(this.options.store.create(request));
    } catch {
      throw new EscalationError(
        'A request may already exist for this ban. Check the escalation channel before retrying.',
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
    try {
      const notification = await escalationBound(this.options.post(request, channelId, roles));
      const saved = await escalationBound(
        this.options.store.transition(request.id, 'pending', { notification }),
      );
      if (!saved) throw new EscalationError('Request changed during delivery.');
      return saved;
    } catch {
      await escalationBound(
        this.options.store.transition(request.id, 'pending', {
          status: 'failed',
          active: false,
          outcome: 'Notification failed; no punishment was sent.',
        }),
      );
      throw new EscalationError('Could not publish the request. No punishment was sent.');
    }
  }
  async review(
    id: string,
    actor: EscalationActor,
    location: MessageLocation,
    approve: boolean,
  ): Promise<string> {
    const request = await escalationBound(this.options.store.get(id));
    if (!request || request.status !== 'pending')
      return 'Request already handled, in progress, or unavailable.';
    if (
      request.notification?.channelId !== location.channelId ||
      request.notification.messageId !== location.messageId
    )
      throw new EscalationError('Wrong escalation message.');
    if (request.expiresAt.getTime() <= this.now()) {
      await escalationBound(this.options.store.expire(request.banId, new Date(this.now())));
      return 'Request expired. No action was sent.';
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
    const claimed = await escalationBound(
      this.options.store.transition(id, 'pending', {
        status: approve ? 'processing' : 'denied',
        active: approve,
        reviewerId: actor.id,
        reviewerName: actor.name,
        ...(!approve ? { outcome: 'Denied; existing ban unchanged.' } : {}),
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
    try {
      await escalationBound(this.options.update(result));
    } catch {
      return `${result.outcome} Message update failed; the saved decision remains authoritative.`;
    }
    return result.outcome ?? 'Request handled.';
  }
}
