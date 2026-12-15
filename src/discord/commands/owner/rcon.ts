import { setTimeout as delay } from 'node:timers/promises';
import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { Logger } from 'pino';
import type { AppConfig, ServerConfig } from '../../../config/index.js';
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
  getFallbackRconAuditSink,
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

interface RconAuditor {
  secrets: string[];
  emitAudit: (
    outcome: RconAuditOutcome,
    success: boolean,
    error: string | null,
    response?: string | null,
  ) => void;
  replyAndAudit: (
    reply: (message: string) => Promise<void>,
    message: string,
    outcome: RconAuditOutcome,
    success: boolean,
    error: string | null,
    response?: string | null,
  ) => Promise<void>;
}

interface AuditorInput {
  config: AppConfig;
  interaction: ChatInputCommandInteraction;
  rawCommand: string | undefined;
  requestedServerId: string;
  server: ServerConfig | undefined;
  options: RconCommandOptions;
  logger: Logger;
  allowAuditPost: (entry: RconAuditEntry) => boolean;
}

function readAdminActor(interaction: ChatInputCommandInteraction): AdminActor {
  const user = interaction.user;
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
  const raw = err.message || err.name;
  if (error instanceof RconDisconnectedError) {
    return `Server "${serverName}" is disconnected; the command may still have run on the server.`;
  }
  if (error instanceof RconTimeoutError) {
    return `RCON command timed out after ${timeoutMs}ms. The command may still have run on the server; check before retrying.`;
  }
  const safe = sanitizeAuditText(raw, secrets, 500);
  return `RCON command failed: ${safe || 'unknown error'}`;
}

function createRconAuditor(input: AuditorInput): RconAuditor {
  const now = normalizeClockDate(input.options.now);
  const timestamp = now.toISOString();
  const date = timestamp.slice(0, 10);
  const secrets = collectSecrets(input.config);
  const admin = readAdminActor(input.interaction);
  const adminName = sanitizeAuditText(admin.adminName, secrets, 100) || admin.adminKey;
  const commandAudit = sanitizeAuditText(input.rawCommand ?? '', secrets);

  const emitAudit = (
    outcome: RconAuditOutcome,
    success: boolean,
    error: string | null,
    response: string | null = null,
  ): void => {
    const entry: RconAuditEntry = {
      type: 'rcon',
      source: 'discord',
      serverId:
        input.server?.id ??
        (input.requestedServerId.length > 0 ? input.requestedServerId : 'unknown'),
      serverName: input.server?.name ?? null,
      channelId: input.server?.logChannels?.audit ?? null,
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
      sink: input.allowAuditPost(entry)
        ? (input.options.auditSink ??
          getDefaultRconAuditSink() ??
          getFallbackRconAuditSink(input.config.env?.DISCORD_TOKEN))
        : undefined,
      store: input.options.auditStore ?? getDefaultRconAuditStore(),
      logger: input.logger,
    });
  };

  const replyAndAudit = async (
    reply: (message: string) => Promise<void>,
    message: string,
    outcome: RconAuditOutcome,
    success: boolean,
    error: string | null,
    response: string | null = null,
  ): Promise<void> => {
    // The user-visible reply completes first; audit delivery is never awaited.
    try {
      await reply(message);
    } finally {
      emitAudit(outcome, success, error, response);
    }
  };

  return { secrets, emitAudit, replyAndAudit };
}

/**
 * `/rcon server:<id> command:<text>` — owner-only, ephemeral arbitrary RCON.
 *
 * Security/audit invariants:
 * - Reachable so execute/router hooks can audit every invocation; strict Discord user ID
 *   equality against `discord.ownerId` / env `OWNER_DISCORD_ID` (fail closed) still denies all
 *   non-owners with a leak-free ephemeral reply.
 * - Selected server (and its configured audit channel) is resolved for the internal audit record
 *   before permission/validation returns, without leaking it in denial replies.
 * - Command text is trimmed, NUL/control/newline-free, bounded and sent through `ServerManager.send`
 *   with an explicit `timeoutMs` plus an outer timeout guard.
 * - Replies are always sanitized/redacted (never leak configured RCON/env secrets) and bounded to
 *   Discord's message limit.
 * - Every invocation is logged. Denied/invalid channel posts are limited per user to one per
 *   minute, and only owner success/error outcomes count in admin statistics. Audit delivery
 *   never blocks the reply.
 */
export function createRconCommand(options: RconCommandOptions = {}): SlashCommand {
  // Shared by execute and router rejections, across all servers for this command instance.
  // Bound memory without evicting active users (which would let them bypass the cooldown).
  const denialExpiry = new Map<string, number>();
  const allowAuditPost = (entry: RconAuditEntry): boolean => {
    if (entry.outcome === 'success' || entry.outcome === 'error') return true;
    const now = Date.parse(entry.timestamp);
    const expires = denialExpiry.get(entry.adminDiscordId);
    if (expires !== undefined && now < expires) return false;
    if (denialExpiry.size >= 10_000) {
      for (const [userId, expiry] of denialExpiry) {
        if (expiry <= now) denialExpiry.delete(userId);
      }
      if (denialExpiry.size >= 10_000) return false;
    }
    denialExpiry.set(entry.adminDiscordId, now + 60_000);
    return true;
  };
  const maxCommandLength = options.maxCommandLength ?? MAX_RCON_COMMAND_LENGTH;
  const builder = new SlashCommandBuilder()
    .setName('rcon')
    .setDefaultMemberPermissions(0)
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
    // Public at the router so execute handles the strict owner-ID check and audits non-owners.
    // Unknown-server/router rejections are audited by onRejected below.
    access: 'public',
    serverOption: true,
    visibility: 'ephemeral',
    onRejected(rejection) {
      const rawCommand = readOptionString({ interaction: rejection.interaction }, COMMAND_OPTION);
      const server =
        rejection.server ??
        resolveRconServer({ interaction: rejection.interaction, config: rejection.config });
      const requestedServerId = (
        server?.id ??
        rejection.requestedServerId ??
        readOptionString({ interaction: rejection.interaction }, 'server') ??
        ''
      ).trim();
      const auditor = createRconAuditor({
        config: rejection.config,
        interaction: rejection.interaction,
        rawCommand,
        requestedServerId,
        server,
        options,
        logger: rejection.logger,
        allowAuditPost,
      });
      const outcome: RconAuditOutcome =
        rejection.reason === 'unknown_server' ? 'invalid' : 'denied';
      const error =
        rejection.reason === 'forbidden' ? 'Only the bot owner may run /rcon.' : rejection.message;
      auditor.emitAudit(outcome, false, error);
    },
    async execute(ctx: CommandContext) {
      // Resolve the selected server first so denials still carry the configured audit destination
      // in the internal audit record (the user-facing denial reply stays leak-free).
      const server = resolveRconServer(ctx);
      const rawCommand = readOptionString(ctx, COMMAND_OPTION);
      const requestedServerId = (server?.id ?? readOptionString(ctx, 'server') ?? '').trim();
      const auditor = createRconAuditor({
        config: ctx.config,
        interaction: ctx.interaction,
        rawCommand,
        requestedServerId,
        server,
        options,
        logger: ctx.logger,
        allowAuditPost,
      });
      const { secrets, replyAndAudit } = auditor;
      const reply = (message: string) => ctx.reply(message);

      // Strict owner-only check before manager/send/validation (no data leak to others).
      const ownerId = resolveOwnerDiscordId(ctx.config, options.ownerDiscordId);
      const actorId = ctx.interaction.user?.id;
      if (!ownerId) {
        await replyAndAudit(
          reply,
          ownerDeniedMessage(),
          'denied',
          false,
          'Owner Discord ID is not configured.',
        );
        return;
      }
      if (typeof actorId !== 'string' || actorId !== ownerId) {
        await replyAndAudit(
          reply,
          ownerDeniedMessage(),
          'denied',
          false,
          'Only the bot owner may run /rcon.',
        );
        return;
      }

      if (!server) {
        const message = 'Unknown server. Pick one from the list.';
        await replyAndAudit(reply, message, 'invalid', false, message);
        return;
      }

      const validation = validateRconCommand(rawCommand, maxCommandLength);
      if (!validation.ok) {
        await replyAndAudit(
          reply,
          formatRconErrorReply(validation.error, secrets),
          'invalid',
          false,
          validation.error,
        );
        return;
      }
      const command = validation.command;
      const manager: RconServerManagerLike | undefined =
        options.manager ?? getDefaultRconServerManager();
      if (!manager) {
        const message = 'RCON manager is not configured.';
        await replyAndAudit(reply, formatRconErrorReply(message, secrets), 'error', false, message);
        return;
      }
      const timeoutMs = resolveTimeoutMs(options.timeoutMs, server);

      let result: string;
      try {
        const sendPromise = Promise.resolve().then(() =>
          manager.send(server.id, command, { timeoutMs }),
        );
        result = await withTimeout(sendPromise, timeoutMs);
      } catch (error) {
        const message = describeSendError(error, server.name, timeoutMs, secrets);
        await replyAndAudit(reply, formatRconErrorReply(message, secrets), 'error', false, message);
        return;
      }

      const safeResult = typeof result === 'string' ? result : '';
      const auditResponse = sanitizeAuditText(safeResult, secrets, RCON_AUDIT_TEXT_LIMIT) || null;
      await replyAndAudit(
        reply,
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
