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
  servers: readonly (Pick<ServerConfig, 'id' | 'ignoreGlobalPunishments'> & {
    rcon?: Pick<ServerConfig['rcon'], 'commandTimeoutMs'>;
  })[];
  manager: {
    send(serverId: string, command: string): Promise<string>;
    getServerState?(serverId: string): { connected: boolean; authenticated?: boolean } | undefined;
  };
  punishments: Pick<PunishmentService, 'recordPunishment' | 'registerExpectedEcho'>;
  timeoutMs?: number;
}

/** Checked, bounded dispatch for warning-policy escalation (not human ban-limit overrides). */
export function createRconWarnExecutor(options: WarnExecutorOptions): WarnExecutor {
  const timeoutFor = (server: WarnExecutorOptions['servers'][number]) =>
    options.timeoutMs ?? server.rcon?.commandTimeoutMs ?? 4000;
  for (const server of options.servers)
    if (!Number.isFinite(timeoutFor(server)) || timeoutFor(server) <= 0)
      throw new WarnValidationError('Invalid server timeout.');
  // Mordhau may acknowledge say with an empty response or echoed text. Reject error prefixes.
  const sayFailed = (reply: string) =>
    /^(?:unknown\s+command|invalid\s+command|not\s+connected|not\s+authenticated|permission\s+denied|access\s+denied|error|failed|failure|unauthorized|forbidden)\b/i.test(
      reply.replace(/\0+$/g, '').trim(),
    );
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
    const configured = options.servers.filter((server) =>
      global ? !server.ignoreGlobalPunishments : server.id === action.serverId,
    );
    const skipped: string[] = [];
    const targets = configured.filter((server) => {
      if (!options.manager.getServerState) return true;
      const state = options.manager.getServerState(server.id);
      if (state?.connected && state.authenticated !== false) return true;
      skipped.push(server.id);
      return false;
    });
    if (targets.length === 0)
      return {
        success: false,
        applied: [],
        failed: [],
        skipped,
        detail: 'No eligible connected server; no action was sent.',
      };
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
        let cancelEcho: (() => void) | undefined;
        try {
          if (kind !== 'message')
            cancelEcho = options.punishments.registerExpectedEcho({
              serverId: server.id,
              type: kind,
              targetId: action.playerId,
              admin: { source: 'unknown', name: 'RCON' },
            });
          const reply = await bounded(options.manager.send(server.id, command), timeoutFor(server));
          if (
            kind === 'message'
              ? sayFailed(reply)
              : /\b(error|failed|failure|denied|invalid|unknown command)\b/i.test(reply) ||
                !/processed successfully|succeeded|^ok\b/i.test(reply.trim())
          )
            throw new Error('RCON rejected escalation');
          return true;
        } catch {
          cancelEcho?.();
          return false;
        }
      }),
    );
    const applied = targets.filter((_server, index) => results[index]);
    const failed = targets.filter((_server, index) => !results[index]).map((server) => server.id);
    let auditFailed = false;
    const messageFailed: string[] = [];
    if (applied.length && kind !== 'message') {
      const scope = global ? 'GLOBAL' : action.serverId;
      const type = global ? action.action : kind;
      await Promise.all([
        bounded(
          options.punishments.recordPunishment({
            playerId: action.playerId,
            playerName: action.playerName,
            serverId: scope,
            type,
            durationMinutes: action.durationMinutes,
            reason: action.reason,
            admin: action.admin,
            idempotencyKey: `warn:${action.eventId}:${scope}:${type}`,
          }),
          Math.max(...applied.map(timeoutFor)),
        ).catch(() => {
          auditFailed = true;
        }),
        ...applied.map(async (server) => {
          try {
            const reply = await bounded(
              options.manager.send(server.id, `say ${safeWarnRconText(action.message)}`),
              timeoutFor(server),
            );
            if (sayFailed(reply)) messageFailed.push(server.id);
          } catch {
            messageFailed.push(server.id);
          }
        }),
      ]);
    }
    return {
      success: applied.length > 0 && failed.length === 0,
      applied: applied.map((server) => server.id),
      failed,
      skipped,
      auditFailed,
      messageFailed,
      detail: [
        `Applied on ${applied.length} server(s); failed on ${failed.length}; skipped offline ${skipped.length}.`,
        ...(auditFailed ? ['The action was applied, but its punishment audit failed.'] : []),
        ...(messageFailed.length
          ? [
              `The action was applied, but its player message failed on ${messageFailed.length} server(s).`,
            ]
          : []),
      ].join(' '),
    };
  };
}
