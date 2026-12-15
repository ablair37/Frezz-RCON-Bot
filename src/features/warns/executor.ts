import type { ServerConfig } from '../../config/index.js';
import type { PunishmentService } from '../moderation/service.js';
import { bounded, WarnValidationError } from './service.js';
import type { WarnExecutor } from './types.js';

/** Mordhau accepts trailing free text; remove command delimiters before interpolation. */
export function safeWarnRconText(value: string): string {
  return value
    .replace(/[\p{Cc};"\\]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

export interface WarnExecutorOptions {
  servers: readonly Pick<ServerConfig, 'id' | 'ignoreGlobalPunishments'>[];
  manager: { send(serverId: string, command: string): Promise<string> };
  punishments: Pick<PunishmentService, 'recordPunishment' | 'registerExpectedEcho'>;
  timeoutMs?: number;
}

/** Checked, bounded dispatch for warning-policy escalation (not human ban-limit overrides). */
export function createRconWarnExecutor(options: WarnExecutorOptions): WarnExecutor {
  const timeout = options.timeoutMs ?? 4000;
  return async (action) => {
    if (!/^[A-F0-9]{14,16}$/.test(action.playerId))
      throw new WarnValidationError('Invalid target ID.');
    const global = action.action.startsWith('global');
    const kind =
      action.action === 'globalban'
        ? 'ban'
        : action.action === 'globalmute'
          ? 'mute'
          : action.action;
    if (!['message', 'kick', 'ban', 'mute'].includes(kind))
      throw new WarnValidationError('Invalid escalation action.');
    if (
      ['ban', 'mute'].includes(kind) &&
      (!Number.isSafeInteger(action.durationMinutes) || action.durationMinutes! < 0)
    ) {
      throw new WarnValidationError('Invalid escalation duration.');
    }
    const targets = options.servers.filter((server) =>
      global ? !server.ignoreGlobalPunishments : server.id === action.serverId,
    );
    if (targets.length === 0) return { success: false, detail: 'No eligible server.' };
    const reason = safeWarnRconText(action.reason || `Warning threshold ${action.count}`);
    const command =
      kind === 'message'
        ? `say ${safeWarnRconText(action.message)}`
        : kind === 'kick'
          ? `kick ${action.playerId} ${reason}`
          : kind === 'mute'
            ? `mute ${action.playerId} ${action.durationMinutes}`
            : `ban ${action.playerId} ${action.durationMinutes} ${reason}`;
    const results = await Promise.all(
      targets.map(async (server) => {
        try {
          if (kind !== 'message')
            options.punishments.registerExpectedEcho({
              serverId: server.id,
              type: kind,
              targetId: action.playerId,
              admin: 'RCON',
            });
          const reply = await bounded(options.manager.send(server.id, command), timeout);
          if (
            /\b(error|failed|failure|denied|invalid|unknown command)\b/i.test(reply) ||
            !/processed successfully|succeeded|^ok\b/i.test(reply.trim())
          )
            return false;
          if (kind !== 'message')
            await bounded(
              options.punishments.recordPunishment({
                playerId: action.playerId,
                playerName: action.playerName,
                serverId: server.id,
                type: kind,
                durationMinutes: action.durationMinutes,
                reason: action.reason,
                admin: action.admin,
                idempotencyKey: `warn:${action.eventId}:${server.id}:${kind}`,
              }),
              timeout,
            );
          return true;
        } catch {
          return false;
        }
      }),
    );
    const failed = results.filter((success) => !success).length;
    return {
      success: failed === 0,
      ...(failed ? { detail: `${failed} server action(s) failed or could not be audited.` } : {}),
    };
  };
}
