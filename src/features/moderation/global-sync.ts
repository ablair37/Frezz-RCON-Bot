import { isValidPlayFabId } from '../../db/models/index.js';
import type { PunishmentAction } from '../../rcon/index.js';
import type { ServerPunishmentEvent } from '../../servers/types.js';
import type { GlobalPunishmentService, GlobalResult, ServerAction } from './global.js';
import type { ModerationPolicy } from './policy.js';
import type { HandleBroadcastResult, ModerationLogger } from './types.js';

export interface PunishmentSyncConfig {
  syncServerPunishments?: boolean;
  servers: readonly {
    id: string;
    ignoreGlobalPunishments?: boolean;
    rcon?: { punishmentActor?: { playFabId?: string } };
  }[];
}

export interface PunishmentSyncOptions {
  config: PunishmentSyncConfig;
  service: Pick<GlobalPunishmentService, 'syncFromServer' | 'policyServerIds'>;
  /** The shared `ModerationPolicy`: one admission covers a synced ban or mute. */
  policy: Pick<ModerationPolicy, 'execute'>;
  logger?: ModerationLogger;
}

export type PunishmentSyncOutcome =
  | { status: 'ignored'; reason: string }
  | { status: 'denied'; message: string }
  | { status: 'synced'; result: GlobalResult };

const SYNCED: Record<PunishmentAction, boolean> = {
  ban: true,
  mute: true,
  unban: true,
  unmute: true,
  kick: false,
};

/**
 * `syncServerPunishments`: copies a punishment an in-game admin made on one server to every
 * other server that takes global punishments. Call it with each `punishment` event and the
 * `PunishmentService.handlePunishmentBroadcast` result for that event (the source row is already
 * recorded; nothing new is recorded here).
 *
 * Only a recorded, first-seen ban/mute/unban/unmute by a human admin with a PlayFab id is
 * copied. The bot's own commands (suppressed echoes, or the configured RCON punishment actor)
 * are never copied, so a fan-out cannot replicate itself. Nothing happens, not even a policy
 * admission, while the config flag is off.
 *
 * A ban or mute runs inside one policy admission that covers every destination and reuses the
 * source row's idempotency key, so the admin's slot is the one the source punishment already
 * took and a repeated event cannot be admitted twice. The policy can stop the copy, never the
 * source punishment, which already happened.
 */
export function createPunishmentSyncHandler(
  options: PunishmentSyncOptions,
): (
  event: ServerPunishmentEvent,
  handled: HandleBroadcastResult,
) => Promise<PunishmentSyncOutcome> {
  const { config, service, policy, logger } = options;
  const botActors = new Set(
    config.servers.flatMap((server) => {
      const id = server.rcon?.punishmentActor?.playFabId;
      return id ? [id.toUpperCase()] : [];
    }),
  );
  const ignored = (reason: string): PunishmentSyncOutcome => ({ status: 'ignored', reason });

  return async (event, handled) => {
    if (!config.syncServerPunishments) return ignored('sync is off');
    const broadcast = event.event;
    const action = broadcast.action;
    if (!SYNCED[action]) return ignored('not a ban, mute, unban or unmute');
    if (handled.suppressed) return ignored('issued by the bot');
    if (handled.record.duplicate) return ignored('already handled');
    const adminId = broadcast.adminId.trim().toUpperCase();
    if (!isValidPlayFabId(adminId) || botActors.has(adminId))
      return ignored('not issued by an in-game admin');
    const source = config.servers.find((server) => server.id === event.serverId);
    // A server that opts out of global punishments neither receives nor sends them.
    if (!source || source.ignoreGlobalPunishments)
      return ignored('source server does not take part in global punishments');

    const punishment = handled.record.punishment;
    const key = punishment.idempotencyKey;
    if (!key) return ignored('source punishment has no idempotency key');
    let durationMinutes: number | undefined;
    if (action === 'ban' || action === 'mute') {
      const duration = punishment.durationMinutes;
      if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 0) {
        // An unknown length must never be copied as a permanent punishment.
        logger?.warn(
          { event: 'punishment_sync_skipped', serverId: event.serverId, action },
          'Punishment not synced: its duration is unknown',
        );
        return ignored('duration is unknown');
      }
      durationMinutes = duration;
    }
    const name = broadcast.adminName.trim() || adminId;
    const input = {
      occurredAt: new Date(punishment.date),
      sourceServerId: event.serverId,
      action: action as ServerAction,
      playFabId: punishment.playFabId,
      ...(durationMinutes !== undefined ? { durationMinutes } : {}),
      reason: broadcast.reason,
      admin: { source: 'ingame' as const, playFabId: adminId, name },
      idempotencyKey: key,
    };

    let result: GlobalResult | null;
    if (durationMinutes !== undefined) {
      const outcome = await policy.execute(
        {
          serverIds: service.policyServerIds(event.serverId),
          type: action === 'ban' ? 'globalban' : 'globalmute',
          playFabId: punishment.playFabId,
          durationMinutes,
          actor: { source: 'ingame', playFabId: adminId, name },
          idempotencyKey: key,
        },
        () => service.syncFromServer(input),
      );
      if (!outcome.allowed) {
        logger?.warn(
          { event: 'punishment_sync_denied', serverId: event.serverId, action },
          'Punishment not synced: the moderation policy denied it',
        );
        return { status: 'denied', message: outcome.message };
      }
      result = outcome.value;
    } else {
      result = await service.syncFromServer(input);
    }
    // The service re-checks the flag; a null result means it was switched off meanwhile.
    if (!result) return ignored('sync is off');
    if (result.failed > 0 || result.statePersisted === false) {
      logger?.warn(
        {
          event: 'punishment_sync_incomplete',
          serverId: event.serverId,
          action,
          failed: result.results
            .filter((r) => r.outcome === 'failed' || r.outcome === 'timeout')
            .map((r) => r.serverId),
          statePersisted: result.statePersisted !== false,
        },
        'Punishment sync did not reach every server',
      );
    }
    return { status: 'synced', result };
  };
}
