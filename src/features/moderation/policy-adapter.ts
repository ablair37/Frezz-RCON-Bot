import { limitedActionFor } from './ban-limits.js';
import { parseAdminIdentifiers } from './validation.js';
import type { RecordPunishmentInput } from './types.js';
import type { ModerationPolicy } from './policy.js';
import type { ModerationPolicyRequest, PolicyActor } from './policy-types.js';

export interface PunishmentPolicyContext {
  /** Required for GLOBAL or synchronized fan-out; include every destination. */
  serverIds?: readonly string[];
  override?: ModerationPolicyRequest['override'];
}

/** Compatible with the #18 in-game checkLimits hook and a shared Discord pre-send hook. */
export function createPunishmentPolicyCheck(
  policy: ModerationPolicy,
  context: (request: RecordPunishmentInput) => PunishmentPolicyContext = () => ({}),
): (
  request: RecordPunishmentInput,
) => Promise<{ allowed: true } | { allowed: false; message: string }> {
  return async (request) => {
    const type = request.type.trim().toLowerCase();
    if (!limitedActionFor(type)) return { allowed: true };
    try {
      if (!request.idempotencyKey || typeof request.durationMinutes !== 'number')
        return {
          allowed: false,
          message:
            'Moderation admission requires a duration and command-generated idempotency key.',
        };
      const admin = parseAdminIdentifiers(request.admin);
      let actor: PolicyActor;
      if (admin.source === 'discord' && admin.discordId)
        actor = {
          source: 'discord',
          discordId: admin.discordId,
          name: admin.name ?? admin.discordId,
        };
      else if ((admin.source === 'ingame' || admin.source === 'console') && admin.playFabId)
        actor = {
          source: admin.source,
          playFabId: admin.playFabId,
          name: admin.name ?? admin.playFabId,
        };
      else
        return {
          allowed: false,
          message: 'A verified human admin identity is required for this policy.',
        };
      const resolved = context(request);
      if ((request.serverId === 'GLOBAL' || type.startsWith('global')) && !resolved.serverIds)
        return {
          allowed: false,
          message: 'Global moderation requires all destination servers before dispatch.',
        };
      const decision = await policy.authorize({
        serverIds: resolved.serverIds ?? [request.serverId],
        type: type as ModerationPolicyRequest['type'],
        playFabId: request.playerId,
        durationMinutes: request.durationMinutes,
        actor,
        idempotencyKey: request.idempotencyKey,
        override: resolved.override,
      });
      return decision.allowed ? { allowed: true } : { allowed: false, message: decision.message };
    } catch {
      return {
        allowed: false,
        message: 'Could not validate moderation policy context; no action was sent.',
      };
    }
  };
}
