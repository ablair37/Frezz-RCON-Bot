import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { resolvePlayer } from '../../discord/players.js';
import {
  normalizePlayFabId,
  type AdminInput,
  type PunishmentService,
  type RecordPunishmentInput,
} from '../../features/moderation/index.js';
import { RconTimeoutError, type SendOptions } from '../../rcon/index.js';
import { parseDuration } from '../parser.js';
import {
  NON_ADMIN_REPLY,
  type InGameCommandContext,
  type InGameCommandDefinition,
  type InGameCommandRouter,
} from '../router.js';

export type InGameModerationAction = 'ban' | 'kick' | 'mute' | 'unban' | 'unmute' | 'kill';
const ACTIONS: readonly InGameModerationAction[] = [
  'ban',
  'kick',
  'mute',
  'unban',
  'unmute',
  'kill',
];
const TIMED = new Set<InGameModerationAction>(['ban', 'mute']);
const ONLINE_ONLY = new Set<InGameModerationAction>(['kick', 'kill']);

export interface InGameModerationManager {
  send(serverId: string, command: string, options?: SendOptions): Promise<string>;
  getOnlinePlayers(serverId: string): readonly { playFabId: string; name: string }[];
  getServerState(serverId: string): { connected: boolean } | undefined;
  isLiveAdmin(serverId: string, playFabId: string): boolean | null;
}

export interface InGameModerationServer {
  id: string;
  name: string;
  banLimits?: { enabled?: boolean };
}

export interface InGameModerationRequest extends RecordPunishmentInput {
  type: InGameModerationAction;
}

export type InGameLimitDecision = { allowed: true } | { allowed: false; message: string };

/** Structural boundary matching BanLimitChecker from #37; no dependency on an unmerged module. */
export interface InGameBanLimitChecker {
  check(input: {
    serverId: string;
    type: string;
    playFabId: string;
    durationMinutes: number;
  }): Promise<{ ok: true } | { ok: false; message: string }>;
}

export function createInGameBanLimitCheck(
  checker: InGameBanLimitChecker,
): NonNullable<InGameModerationOptions['checkLimits']> {
  return async (request) => {
    if (typeof request.durationMinutes !== 'number')
      return { allowed: false, message: 'A duration is required for ban/mute limits.' };
    const result = await checker.check({
      serverId: request.serverId,
      type: request.type,
      playFabId: request.playerId,
      durationMinutes: request.durationMinutes,
    });
    return result.ok ? { allowed: true } : { allowed: false, message: result.message };
  };
}

export interface InGameModerationOptions {
  manager: InGameModerationManager;
  punishments: Pick<PunishmentService, 'recordPunishment' | 'registerExpectedEcho'>;
  config: {
    servers: readonly InGameModerationServer[];
    banLimits?: { enabled?: boolean };
  };
  /** Actual actor in the server's bot-issued Punishment broadcasts, not the human requesting it. */
  getEchoAdmin: (serverId: string) => AdminInput;
  /** Adapter for the shared ban-limit checker (#37/#45), before ban/mute RCON dispatch. */
  checkLimits?: (
    request: InGameModerationRequest,
  ) => InGameLimitDecision | Promise<InGameLimitDecision>;
  logger?: Logger;
  timeoutMs?: number;
}

class InputError extends Error {}

function supportedIdentity(id: string, role: 'target' | 'admin'): string {
  try {
    return normalizePlayFabId(id);
  } catch {
    throw new InputError(
      `Unsupported ${role} identity: these commands require a PlayFab ID; SteamID64 conversion is unavailable. No action was sent.`,
    );
  }
}

function cleanText(value: string, maxLength = 200): string {
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf};|]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, maxLength).join('');
}

interface ParsedAction {
  target: string;
  durationMinutes?: number;
  reason?: string;
}

/** Reason consumes the remainder so unquoted reason words can never become part of the target. */
function parseAction(action: InGameModerationAction, tokens: readonly string[]): ParsedAction {
  const target: string[] = [];
  let durationMinutes: number | undefined;
  let reason: string | undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === '--') {
      target.push(...tokens.slice(index + 1));
      break;
    }
    const option = /^(?:--(duration|reason)|-(d|r))(?:=(.*))?$/.exec(token);
    if (option) {
      const name = option[1] ?? option[2];
      if (name === 'reason' || name === 'r') {
        reason = cleanText(
          [...(option[3] === undefined ? [] : [option[3]]), ...tokens.slice(index + 1)].join(' '),
        );
        if (!reason) throw new InputError('Provide a reason after -r, or omit the option.');
        break;
      }
      if (!TIMED.has(action)) throw new InputError(`${action} does not take a duration.`);
      if (durationMinutes !== undefined) throw new InputError('Specify the duration only once.');
      const value = option[3] ?? tokens[++index];
      if (!value) throw new InputError('Provide a duration after -d (minutes; 0 is permanent).');
      try {
        durationMinutes = parseDuration(value).minutes;
      } catch {
        throw new InputError('Duration must be non-negative whole minutes; 0 is permanent.');
      }
      if (!Number.isSafeInteger(durationMinutes) || durationMinutes > 2_147_483_647) {
        throw new InputError('Duration must fit a non-negative 32-bit whole number of minutes.');
      }
      continue;
    }
    if (token.startsWith('-'))
      throw new InputError(
        'Unknown option. Use -d duration, then -r reason. Use -- before a name beginning with -.',
      );
    target.push(token);
  }
  const query = target.join(' ').trim();
  if (!query)
    throw new InputError(
      `Usage: ${action} <exact name/id>${TIMED.has(action) ? ' -d <minutes>' : ''} [-r reason]`,
    );
  if (TIMED.has(action) && durationMinutes === undefined) {
    throw new InputError('Provide -d <minutes> before -r. Use 0 for permanent.');
  }
  return {
    target: query,
    ...(durationMinutes !== undefined ? { durationMinutes } : {}),
    ...(reason ? { reason } : {}),
  };
}

function resolveTarget(
  options: InGameModerationOptions,
  serverId: string,
  action: InGameModerationAction,
  query: string,
): { id: string; name: string } {
  // Never reinterpret an unsupported full Steam ID as another player's display name.
  if (/^\d{17}$/.test(query)) supportedIdentity(query, 'target');
  const players = options.manager
    .getOnlinePlayers(serverId)
    .map((player) => ({ id: player.playFabId, name: player.name }));
  const result = resolvePlayer(query, players);
  if (result.kind === 'exact')
    return { id: supportedIdentity(result.player.id, 'target'), name: result.player.name };
  if (result.kind === 'id') {
    if (ONLINE_ONLY.has(action)) throw new InputError('That player is not online on this server.');
    return { id: supportedIdentity(result.id, 'target'), name: '' };
  }
  if (result.kind === 'fuzzy') {
    throw new InputError(
      `No exact match. Retry with ${cleanText(result.player.name, 60)} (${result.player.id}).`,
    );
  }
  if (result.kind === 'ambiguous') {
    throw new InputError(
      `Several players match. Use a full PlayFab ID: ${result.candidates
        .slice(0, 3)
        .map((p) => p.id)
        .join(', ')}.`,
    );
  }
  throw new InputError('Player not found. Use an exact online name or a full PlayFab ID.');
}

function wireCommand(
  action: InGameModerationAction,
  targetId: string,
  parsed: ParsedAction,
): string {
  const command = action === 'kill' ? 'killplayer' : action;
  const duration = TIMED.has(action) ? ` ${parsed.durationMinutes!}` : '';
  // Mordhau mute/unmute/unban/killplayer do not accept a reason; retain it in the audit only.
  const reason =
    (action === 'ban' || action === 'kick') && parsed.reason ? ` ${parsed.reason}` : '';
  return `${command} ${targetId}${duration}${reason}`;
}

/** Legacy Rcon.ts checks these acknowledgements; unknown/empty timed replies never imply success. */
function confirmed(action: InGameModerationAction, response: string): boolean {
  const first = response.replace(/\0+$/g, '').trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (
    /\b(error|failed|failure|invalid|unknown|denied|not|unable|cannot|no\s+(?:such|player)|unsuccessful)\b/i.test(
      first,
    )
  )
    return false;
  if (action === 'kill' && first === '') return true; // killplayer's legacy void acknowledgement.
  if (action === 'kick' || action === 'kill')
    return /\b(?:succeeded|processed successfully)[.!]?$/i.test(first);
  return /\bprocessed successfully[.!]?$/i.test(first);
}

/** Shared state spans all six handlers, preventing concurrent actions on the same server/target. */
export function createInGameModerationCommands(
  options: InGameModerationOptions,
): InGameCommandDefinition[] {
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    throw new RangeError('timeoutMs must be a positive timer-safe integer');
  const servers = new Map(options.config.servers.map((server) => [server.id, server]));
  const busy = new Set<string>();

  async function run(action: InGameModerationAction, ctx: InGameCommandContext): Promise<void> {
    const { manager, punishments } = options;
    if (!ctx.isAdmin || manager.isLiveAdmin(ctx.serverId, ctx.playFabId) !== true) {
      await ctx.reply(NON_ADMIN_REPLY);
      return;
    }
    const server = servers.get(ctx.serverId);
    if (!server || !manager.getServerState(ctx.serverId)?.connected) {
      await ctx.reply('This server is unavailable; no action was sent.');
      return;
    }
    let parsed: ParsedAction;
    let target: { id: string; name: string };
    let adminId: string;
    try {
      parsed = parseAction(action, ctx.args);
      adminId = supportedIdentity(ctx.playFabId, 'admin');
      target = resolveTarget(options, server.id, action, parsed.target);
    } catch (error) {
      await ctx.reply(
        error instanceof InputError
          ? error.message
          : 'Could not validate the player or admin identity.',
      );
      return;
    }

    const key = `${server.id}\0${target.id}`;
    if (busy.has(key)) {
      await ctx.reply('Another moderation action for that player is still in progress.');
      return;
    }
    busy.add(key);
    try {
      const request: InGameModerationRequest = {
        playerId: target.id,
        playerName: target.name || null,
        serverId: server.id,
        serverName: server.name,
        type: action,
        ...(parsed.durationMinutes !== undefined
          ? { durationMinutes: parsed.durationMinutes }
          : {}),
        ...(parsed.reason ? { reason: parsed.reason } : {}),
        admin: { source: 'ingame', playFabId: adminId, name: ctx.playerName },
        idempotencyKey: randomUUID(),
      };
      if (TIMED.has(action)) {
        const limitsEnabled =
          server.banLimits?.enabled ?? options.config.banLimits?.enabled ?? false;
        if (limitsEnabled && !options.checkLimits) {
          await ctx.reply(
            'Ban/mute limits are enabled but their checker is unavailable; no action was sent.',
          );
          return;
        }
        if (options.checkLimits) {
          let decision: InGameLimitDecision;
          try {
            decision = await options.checkLimits(request);
          } catch {
            await ctx.reply('Could not check punishment limits; no action was sent.');
            return;
          }
          if (!decision.allowed) {
            await ctx.reply(
              cleanText(decision.message) || 'Punishment limit exceeded; no action was sent.',
            );
            return;
          }
        }
      }
      // Policy/database lookups can await: re-check live permission, connection and target afterward.
      if (manager.isLiveAdmin(server.id, adminId) !== true) {
        await ctx.reply(NON_ADMIN_REPLY);
        return;
      }
      if (!manager.getServerState(server.id)?.connected) {
        await ctx.reply('This server disconnected; no action was sent.');
        return;
      }
      if (
        ONLINE_ONLY.has(action) &&
        !manager.getOnlinePlayers(server.id).some((p) => p.playFabId.toUpperCase() === target.id)
      ) {
        await ctx.reply('That player is no longer online on this server.');
        return;
      }

      let cancelEcho: (() => void) | undefined;
      if (action !== 'kill') {
        try {
          cancelEcho = punishments.registerExpectedEcho({
            serverId: server.id,
            type: action,
            targetId: target.id,
            admin: options.getEchoAdmin(server.id),
          });
        } catch {
          await ctx.reply('Could not prepare punishment logging; no action was sent.');
          return;
        }
      }
      let response: string;
      try {
        response = await manager.send(server.id, wireCommand(action, target.id, parsed), {
          timeoutMs,
        });
      } catch (error) {
        cancelEcho?.();
        options.logger?.warn(
          { serverId: server.id, action, targetId: target.id },
          'In-game moderation RCON send failed',
        );
        await ctx.reply(
          error instanceof RconTimeoutError
            ? 'The server timed out. The action may have run; check before retrying.'
            : 'No confirmed server response. The action may have run; check before retrying.',
        );
        return;
      }
      if (!confirmed(action, response)) {
        cancelEcho?.();
        await ctx.reply(
          'The server did not confirm the action. Check the player/server state before retrying.',
        );
        return;
      }
      try {
        await punishments.recordPunishment(request);
      } catch {
        cancelEcho?.();
        options.logger?.error(
          {
            serverId: server.id,
            action,
            targetId: target.id,
            adminId,
            idempotencyKey: request.idempotencyKey,
          },
          'In-game moderation succeeded but audit persistence failed',
        );
        await ctx.reply(
          'The action ran, but saving its audit failed. Do not repeat it; notify an owner.',
        );
        return;
      }
      const duration =
        parsed.durationMinutes === undefined
          ? ''
          : parsed.durationMinutes === 0
            ? ' permanently'
            : ` for ${parsed.durationMinutes}m`;
      await ctx.reply(
        `${action} confirmed for ${target.id}${target.name ? ` (${cleanText(target.name, 50)})` : ''}${duration}.`,
      );
    } finally {
      busy.delete(key);
    }
  }

  return ACTIONS.map((name) => ({ name, adminOnly: true, handler: (ctx) => run(name, ctx) }));
}

export function registerInGameModerationCommands(
  router: Pick<InGameCommandRouter, 'register'>,
  options: InGameModerationOptions,
): void {
  for (const command of createInGameModerationCommands(options)) router.register(command);
}
