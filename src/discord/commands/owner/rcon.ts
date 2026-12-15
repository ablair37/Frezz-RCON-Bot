import { setTimeout as delay } from 'node:timers/promises';
import { SlashCommandBuilder } from 'discord.js';
import type { ServerConfig } from '../../../config/index.js';
import { RconDisconnectedError, RconTimeoutError } from '../../../rcon/index.js';
import { addServerOption } from '../registry.js';
import type { CommandContext, SlashCommand } from '../types.js';
import {
  DEFAULT_RCON_TIMEOUT_MS,
  MAX_RCON_COMMAND_LENGTH,
  RCON_AUDIT_TEXT_LIMIT,
  collectSecrets,
  dispatchRconAudit,
  formatRconErrorReply,
  formatRconSuccessReply,
  getDefaultRconAuditSink,
  getDefaultRconAuditStore,
  getDefaultRconServerManager,
  ownerDeniedMessage,
  readOptionString,
  resolveOwnerDiscordId,
  resolveRconServer,
  sanitizeAuditText,
  validateRconCommand,
  type RconAuditEntry,
  type RconAuditOutcome,
  type RconCommandOptions,
  type RconServerManagerLike,
} from './shared.js';

const COMMAND_OPTION = 'command';

interface AdminActor {
  discordId: string;
  adminName: string;
  adminKey: string;
}

function readAdminActor(ctx: CommandContext): AdminActor {
  const user = ctx.interaction.user;
  const discordId =
    typeof user?.id === 'string' && user.id.trim().length > 0 ? user.id.trim() : 'unknown';
  const username =
    typeof user?.username === 'string'
      ? user.username.trim()
      : typeof user?.globalName === 'string'
        ? user.globalName.trim()
        : '';
  const adminName = username.length > 0 ? username : discordId;
  return { discordId, adminName, adminKey: `discord:${discordId}` };
}

function normalizeClockDate(nowFn: (() => Date) | undefined): Date {
  const value = nowFn ? nowFn() : new Date();
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value : new Date();
}

function resolveTimeoutMs(explicit: number | undefined, server: ServerConfig | undefined): number {
  const candidate = explicit ?? server?.rcon?.commandTimeoutMs ?? DEFAULT_RCON_TIMEOUT_MS;
  return Number.isFinite(candidate) && candidate > 0
    ? Math.floor(candidate)
    : DEFAULT_RCON_TIMEOUT_MS;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  const timeout = delay(timeoutMs, undefined, { signal: controller.signal }).then(() => {
    throw new RconTimeoutError(`RCON command timed out after ${timeoutMs}ms`);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    controller.abort();
  }
}

function describeSendError(
  error: unknown,
  serverName: string,
  timeoutMs: number,
  secrets: readonly string[],
): string {
  const err = error instanceof Error ? error : new Error(String(error));
  const name = err.name;
  const raw = err.message || name;
  if (
    error instanceof RconDisconnectedError ||
    name === 'RconDisconnectedError' ||
    /not connected|disconnected|not started|not authenticated/i.test(raw)
  ) {
    return `Server "${serverName}" is disconnected; the command was not sent.`;
  }
  if (
    error instanceof RconTimeoutError ||
    name === 'RconTimeoutError' ||
    /timeout|timed out/i.test(raw)
  ) {
    return `RCON command timed out after ${timeoutMs}ms.`;
  }
  if (/unknown server/i.test(raw)) {
    return `Server "${serverName}" is not managed by the RCON manager.`;
  }
  const safe = sanitizeAuditText(raw, secrets, 500);
  return `RCON command failed: ${safe || 'unknown error'}`;
}

/**
 * `/rcon server:<id> command:<text>` — owner-only, ephemeral arbitrary RCON.
 *
 * Security/audit invariants:
 * - Strict Discord user ID equality against `discord.ownerId` / env `OWNER_DISCORD_ID` (fail closed).
 * - Command text is trimmed, NUL/control/newline-free, bounded and sent through `ServerManager.send`
 *   with an explicit `timeoutMs` plus an outer timeout guard.
 * - Replies are always sanitized/redacted (never leak configured RCON/env secrets) and bounded to
 *   Discord's message limit.
 * - Every invocation (allowed success/error and denied/invalid) is dispatched to the injectable
 *   audit sink and store without awaiting them, so auditing never blocks the reply.
 */
export function createRconCommand(options: RconCommandOptions = {}): SlashCommand {
  const maxCommandLength = options.maxCommandLength ?? MAX_RCON_COMMAND_LENGTH;
  const builder = new SlashCommandBuilder()
    .setName('rcon')
    .setDescription('Run an RCON command on a server (owner only)');
  addServerOption(builder);
  builder.addStringOption((option) =>
    option
      .setName(COMMAND_OPTION)
      .setDescription('RCON command to send')
      .setRequired(true)
      .setMaxLength(maxCommandLength),
  );

  return {
    data: builder.toJSON(),
    access: 'restricted',
    serverOption: true,
    visibility: 'ephemeral',
    async execute(ctx: CommandContext) {
      const now = normalizeClockDate(options.now);
      const timestamp = now.toISOString();
      const date = timestamp.slice(0, 10);
      const secrets = collectSecrets(ctx.config);
      const admin = readAdminActor(ctx);
      const rawCommand = readOptionString(ctx, COMMAND_OPTION);
      const requestedServerId = (ctx.server?.id ?? readOptionString(ctx, 'server') ?? '').trim();
      const commandAudit = sanitizeAuditText(rawCommand ?? '', secrets);
      const adminName = sanitizeAuditText(admin.adminName, secrets, 100) || admin.adminKey;

      const auditTarget: { server?: ServerConfig } = {};
      const emitAudit = (
        outcome: RconAuditOutcome,
        success: boolean,
        error: string | null,
        response: string | null = null,
      ): void => {
        const targetServer = auditTarget.server;
        const entry: RconAuditEntry = {
          type: 'rcon',
          source: 'discord',
          serverId:
            targetServer?.id ?? (requestedServerId.length > 0 ? requestedServerId : 'unknown'),
          serverName: targetServer?.name ?? null,
          channelId: targetServer?.logChannels?.audit ?? null,
          adminKey: admin.adminKey,
          adminDiscordId: admin.discordId,
          adminName,
          command: commandAudit,
          timestamp,
          date,
          outcome,
          success,
          error: error === null ? null : sanitizeAuditText(error, secrets, 500) || null,
          response,
        };
        dispatchRconAudit(entry, {
          sink: options.auditSink ?? getDefaultRconAuditSink(),
          store: options.auditStore ?? getDefaultRconAuditStore(),
          logger: ctx.logger,
        });
      };
      const replyAndAudit = async (
        message: string,
        outcome: RconAuditOutcome,
        success: boolean,
        error: string | null,
        response: string | null = null,
      ): Promise<void> => {
        // The user-visible reply completes first; audit delivery is never awaited.
        try {
          await ctx.reply(message);
        } finally {
          emitAudit(outcome, success, error, response);
        }
      };

      // Strict owner-only check before resolving/validating anything else (no data leak to others).
      const ownerId = resolveOwnerDiscordId(ctx.config, options.ownerDiscordId);
      const actorId = ctx.interaction.user?.id;
      if (!ownerId) {
        await replyAndAudit(
          ownerDeniedMessage(),
          'denied',
          false,
          'Owner Discord ID is not configured.',
        );
        return;
      }
      if (typeof actorId !== 'string' || actorId !== ownerId) {
        await replyAndAudit(
          ownerDeniedMessage(),
          'denied',
          false,
          'Only the bot owner may run /rcon.',
        );
        return;
      }

      const server = resolveRconServer(ctx);
      if (!server) {
        const message = 'Unknown server. Pick one from the list.';
        await replyAndAudit(message, 'invalid', false, message);
        return;
      }
      auditTarget.server = server;

      const manager: RconServerManagerLike | undefined =
        options.manager ?? getDefaultRconServerManager();
      if (!manager) {
        const message = 'RCON manager is not configured.';
        await replyAndAudit(formatRconErrorReply(message, secrets), 'error', false, message);
        return;
      }

      const validation = validateRconCommand(rawCommand, maxCommandLength);
      if (!validation.ok) {
        await replyAndAudit(
          formatRconErrorReply(validation.error, secrets),
          'invalid',
          false,
          validation.error,
        );
        return;
      }
      const command = validation.command;
      const timeoutMs = resolveTimeoutMs(options.timeoutMs, server);

      let result: string;
      try {
        const sendPromise = Promise.resolve().then(() =>
          manager.send(server.id, command, { timeoutMs }),
        );
        result = await withTimeout(sendPromise, timeoutMs);
      } catch (error) {
        const message = describeSendError(error, server.name, timeoutMs, secrets);
        await replyAndAudit(formatRconErrorReply(message, secrets), 'error', false, message);
        return;
      }

      const safeResult = typeof result === 'string' ? result : '';
      const auditResponse = sanitizeAuditText(safeResult, secrets, RCON_AUDIT_TEXT_LIMIT) || null;
      await replyAndAudit(
        formatRconSuccessReply(server.name, command, safeResult, secrets),
        'success',
        true,
        null,
        auditResponse,
      );
    },
  };
}

export const rconCommand: SlashCommand = createRconCommand();
