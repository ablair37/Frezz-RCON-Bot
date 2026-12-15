import { REST, Routes, escapeCodeBlock, escapeInlineCode, escapeMarkdown } from 'discord.js';
import type { Logger } from 'pino';
import type { AppConfig, ServerConfig } from '../../../config/index.js';
import { AdminActionModel, isDatabaseConnected, isValidDiscordId } from '../../../db/index.js';
import type { SendOptions } from '../../../rcon/index.js';
import type { CommandContext } from '../types.js';

/** Hard cap on `/rcon` command text. Discord option limits are bypassable in tests/custom clients. */
export const MAX_RCON_COMMAND_LENGTH = 1000;
/** Fallback per-command timeout when the server config does not specify one. */
export const DEFAULT_RCON_TIMEOUT_MS = 5000;
/** Discord chat message limit (safe margin below 2000 for code fences). */
export const RCON_REPLY_LIMIT = 2000;
/** Discord audit-channel message limit. */
export const RCON_AUDIT_MESSAGE_LIMIT = 2000;
/** Audit sink/store fields are bounded so a huge RCON reply cannot bloat the audit trail. */
export const RCON_AUDIT_TEXT_LIMIT = 1000;

/** Minimal Discord REST surface used to post an audit message to a configured channel. */
export interface DiscordRestLike {
  post(route: string, options: { body: unknown }): Promise<unknown>;
}

/** Minimal `ServerManager` surface consumed by `/rcon` (easy to fake in tests). */
export interface RconServerManagerLike {
  send(serverId: string, command: string, options?: SendOptions): Promise<string>;
}

export type RconAuditOutcome = 'success' | 'error' | 'denied' | 'invalid';

export interface RconAuditEntry {
  /** Audit category for this invocation. */
  type: 'rcon';
  /** Execution source using the existing `AdminSource` enum value. */
  source: 'discord';
  serverId: string;
  serverName: string | null;
  /** Configured audit channel/webhook target (`server.logChannels.audit`), or null. */
  channelId: string | null;
  adminKey: string;
  adminDiscordId: string;
  adminName: string;
  /** Sanitized (secret-redacted, bounded) command text intended for the audit trail. */
  command: string;
  /** ISO-8601 timestamp from the injected clock. */
  timestamp: string;
  /** UTC day bucket (YYYY-MM-DD) matching `AdminActionModel.date`. */
  date: string;
  outcome: RconAuditOutcome;
  success: boolean;
  error: string | null;
  response: string | null;
}

export type RconAuditSink = (entry: RconAuditEntry) => void | Promise<void>;

export interface RconAuditStore {
  record(entry: RconAuditEntry): void | Promise<void>;
}

export interface RconCommandOptions {
  manager?: RconServerManagerLike;
  auditSink?: RconAuditSink;
  auditStore?: RconAuditStore;
  /** Clock for audit timestamps and UTC date buckets. Default: `() => new Date()`. */
  now?: () => Date;
  /** Per-command timeout override in ms. Default: server `rcon.commandTimeoutMs`. */
  timeoutMs?: number;
  /** Override command length cap (tests/custom deployments). */
  maxCommandLength?: number;
  /** Explicit owner Discord ID override; otherwise `discord.ownerId` then env `OWNER_DISCORD_ID`. */
  ownerDiscordId?: string;
}

let defaultServerManager: RconServerManagerLike | undefined;
let defaultAuditSink: RconAuditSink | undefined;
let defaultAuditStore: RconAuditStore | undefined;
let mongoAuditStore: RconAuditStore | undefined;
let fallbackDiscordSink: { token: string; sink: RconAuditSink } | undefined;

/** Composition-root hook: shared live `ServerManager` used by commands created without `manager`. */
export function setDefaultRconServerManager(manager: RconServerManagerLike | undefined): void {
  defaultServerManager = manager;
}

export function getDefaultRconServerManager(): RconServerManagerLike | undefined {
  return defaultServerManager;
}

/** Composition-root hook: shared audit webhook/channel sink used by commands without `auditSink`. */
export function setDefaultRconAuditSink(sink: RconAuditSink | undefined): void {
  defaultAuditSink = sink;
}

export function getDefaultRconAuditSink(): RconAuditSink | undefined {
  return defaultAuditSink;
}

/**
 * Production fallback audit sink: posts to each server's configured `logChannels.audit`
 * channel through Discord REST. Cached per bot token; when no token is available the command
 * logs the audit entry through the command logger (never silently drops it).
 */
export function getFallbackRconAuditSink(token: string | undefined): RconAuditSink | undefined {
  const trimmed = token?.trim();
  if (!trimmed) return undefined;
  if (fallbackDiscordSink?.token !== trimmed) {
    fallbackDiscordSink = { token: trimmed, sink: createDiscordRconAuditSink(trimmed) };
  }
  return fallbackDiscordSink.sink;
}

/** Composition-root hook: shared audit store used by commands without `auditStore`. */
export function setDefaultRconAuditStore(store: RconAuditStore | undefined): void {
  defaultAuditStore = store;
}

export function getDefaultRconAuditStore(): RconAuditStore {
  if (defaultAuditStore) return defaultAuditStore;
  mongoAuditStore ??= createAdminActionRconAuditStore();
  return mongoAuditStore;
}

/** Owner identity config surface: `discord.ownerId` or env `OWNER_DISCORD_ID` (fail closed if unset). */
export type OwnerConfigLike = {
  discord?: { ownerId?: string };
  env?: { OWNER_DISCORD_ID?: string };
};

export function resolveOwnerDiscordId(
  config: OwnerConfigLike | undefined,
  override?: string,
): string | undefined {
  const candidates = [override, config?.discord?.ownerId, config?.env?.OWNER_DISCORD_ID];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

export function ownerDeniedMessage(): string {
  return 'You do not have permission to use this command. Only the bot owner may run /rcon.';
}

export function readOptionString(
  ctx: Pick<CommandContext, 'interaction'>,
  name: string,
): string | undefined {
  try {
    const value = ctx.interaction.options.getString(name);
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Resolves the selected server from the router context or the `server` option. */
export function resolveRconServer(
  ctx: Pick<CommandContext, 'interaction' | 'config'> & { server?: ServerConfig },
): ServerConfig | undefined {
  if (ctx.server) return ctx.server;
  const selected = readOptionString(ctx, 'server')?.trim();
  if (!selected) return undefined;
  const servers = Array.isArray(ctx.config?.servers) ? ctx.config.servers : [];
  return servers.find((server) => server.id === selected);
}

export type RconCommandValidation = { ok: true; command: string } | { ok: false; error: string };

/** Validates `/rcon` command text: non-empty, bounded, no NUL or control/newline injection. */
export function validateRconCommand(
  raw: unknown,
  maxLength: number = MAX_RCON_COMMAND_LENGTH,
): RconCommandValidation {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Command is required.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Command cannot be empty.' };
  }
  if (trimmed.includes('\0')) {
    return { ok: false, error: 'Command cannot contain NUL characters.' };
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code === 0x0a || code === 0x0d || (code !== 0x09 && (code < 0x20 || code === 0x7f))) {
      return { ok: false, error: 'Command must be a single line without control characters.' };
    }
  }
  if (trimmed.length > maxLength) {
    return { ok: false, error: `Command is too long (maximum ${maxLength} characters).` };
  }
  return { ok: true, command: trimmed };
}

/** Collects configured secrets so RCON output/errors and audits can redact them. */
export function collectSecrets(config: Partial<AppConfig> | undefined): string[] {
  const secrets = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length > 0) secrets.add(trimmed);
  };
  for (const server of config?.servers ?? []) {
    add(server?.rcon?.password);
  }
  add(config?.env?.DISCORD_TOKEN);
  add(config?.env?.MONGODB_URI);
  add(config?.env?.PLAYFAB_CUSTOM_ID);
  add(config?.env?.STEAM_API_KEY);
  return [...secrets].sort((a, b) => b.length - a.length);
}

/** Removes configured secrets and common `password=...` forms from text. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let output = text;
  for (const secret of secrets) {
    if (!secret) continue;
    output = output.split(secret).join('[redacted]');
  }
  return output.replace(
    /((?:password|passwd|pwd|token|secret|api[_-]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
    '$1[redacted]',
  );
}

export function neutralizeMentions(text: string): string {
  return text.replace(/@(everyone|here)\b/gi, '@\u200b$1').replace(/<(@[!&]?\d+)>/g, '<\u200b$1>');
}

/** Discord-safe text: markdown escaped and @everyone/@here/user mentions neutralized. */
export function escapeDiscordText(text: string): string {
  return neutralizeMentions(escapeMarkdown(text).replace(/~/g, '\\~').replace(/\|\|/g, '\\|\\|'));
}

function cleanControlChars(
  text: string,
  options: { keepNewlines?: boolean; replacement?: string } = {},
): string {
  const replacement = options.replacement ?? ' ';
  let output = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code === 0) continue;
    if (code === 0x09 || (options.keepNewlines === true && code === 0x0a)) {
      output += char;
      continue;
    }
    if (code < 0x20 || code === 0x7f) {
      output += replacement;
      continue;
    }
    output += char;
  }
  return output;
}

/** Strips control bytes and normalizes newlines from raw RCON output for Discord display. */
export function sanitizeRconOutput(raw: string, secrets: readonly string[] = []): string {
  const text = typeof raw === 'string' ? raw : '';
  const redacted = redactSecrets(text, secrets).replace(/\r\n?/g, '\n');
  return cleanControlChars(redacted, { keepNewlines: true });
}

/** Redacted, single-line, bounded plain text for audit records/logs. */
export function sanitizeAuditText(
  raw: unknown,
  secrets: readonly string[] = [],
  limit = RCON_AUDIT_TEXT_LIMIT,
): string {
  const text =
    typeof raw === 'string'
      ? raw
      : typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint'
        ? String(raw)
        : '';
  const cleaned = neutralizeMentions(
    cleanControlChars(redactSecrets(text, secrets)).replace(/\s+/g, ' ').trim(),
  );
  return cleaned.length > limit ? `${cleaned.slice(0, Math.max(0, limit - 1))}…` : cleaned;
}

/** Discord-safe one-line error text: markdown escaped and mentions/mentions neutralized. */
export function sanitizeDiscordError(message: string, secrets: readonly string[] = []): string {
  const text = cleanControlChars(redactSecrets(message, secrets)).replace(/\s+/g, ' ').trim();
  const bounded = text.length > 500 ? `${text.slice(0, 499)}…` : text;
  return escapeDiscordText(bounded || 'unknown error');
}

/** Formats a successful sanitized RCON reply within Discord's message limit. */
export function formatRconSuccessReply(
  serverName: string,
  command: string,
  rawOutput: string,
  secrets: readonly string[] = [],
  limit = RCON_REPLY_LIMIT,
): string {
  const header = `**RCON on ${escapeDiscordText(serverName)}**\nCommand: \`${escapeInlineCode(
    neutralizeMentions(redactSecrets(command, secrets)),
  )}\``;
  const sanitized = stripAnsiSequences(sanitizeRconOutput(rawOutput, secrets));
  const output =
    sanitized.trim().length === 0
      ? '(empty response)'
      : escapeCodeBlock(neutralizeMentions(sanitized));
  const open = '\n```\n';
  const close = '\n```';
  const available = Math.max(0, limit - header.length - open.length - close.length);
  const bounded =
    output.length > available ? `${output.slice(0, Math.max(0, available - 1))}…` : output;
  return `${header}${open}${bounded}${close}`;
}

function stripAnsiSequences(text: string): string {
  // Strip ANSI escape sequences so terminal color codes cannot corrupt the reply.
  let output = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0x1b && text.charCodeAt(i + 1) === 0x5b) {
      // ESC '[' CSI sequence: skip until a final byte in the 0x40-0x7e range.
      let j = i + 2;
      while (j < text.length) {
        const code = text.charCodeAt(j);
        j += 1;
        if (code >= 0x40 && code <= 0x7e) break;
      }
      i = j - 1;
      continue;
    }
    output += text[i];
  }
  return output;
}

export function formatRconErrorReply(
  errorMessage: string,
  secrets: readonly string[] = [],
): string {
  return `**RCON failed:** ${sanitizeDiscordError(errorMessage, secrets)}`;
}

/** Discord-safe audit-channel message for one RCON invocation (bounded to 2000 chars). */
export function formatRconAuditMessage(
  entry: RconAuditEntry,
  limit = RCON_AUDIT_MESSAGE_LIMIT,
): string {
  const serverLabel = entry.serverName
    ? `${escapeDiscordText(entry.serverName)} (${escapeInlineCode(entry.serverId)})`
    : escapeInlineCode(entry.serverId);
  const lines = [
    `**RCON audit (${entry.outcome})**`,
    `Server: ${serverLabel}`,
    `Admin: ${escapeDiscordText(entry.adminName)} (\`${escapeInlineCode(entry.adminDiscordId)}\`)`,
    `Command: \`${escapeInlineCode(neutralizeMentions(entry.command || '(empty)'))}\``,
    `Time: ${escapeDiscordText(entry.timestamp)}`,
  ];
  if (entry.error) lines.push(`Error: ${escapeDiscordText(entry.error)}`);
  const header = lines.join('\n');
  if (!entry.response) {
    return header.length > limit ? `${header.slice(0, Math.max(0, limit - 1))}…` : header;
  }
  const prefix = `${header}\nResponse:\n\`\`\`\n`;
  const suffix = '\n```';
  const response = escapeCodeBlock(neutralizeMentions(entry.response));
  const available = Math.max(0, limit - prefix.length - suffix.length);
  const bounded =
    response.length > available ? `${response.slice(0, Math.max(0, available - 1))}…` : response;
  const composed = `${prefix}${bounded}${suffix}`;
  return composed.length > limit ? `${composed.slice(0, Math.max(0, limit - 1))}…` : composed;
}

/** Injectable/real sink: posts the formatted audit entry to its configured Discord channel. */
export function createDiscordChannelAuditSink(rest: DiscordRestLike): RconAuditSink {
  return async (entry) => {
    if (!entry.channelId) {
      throw new Error(`No audit channel configured for server ${entry.serverId}`);
    }
    const content = formatRconAuditMessage(entry);
    await rest.post(Routes.channelMessages(entry.channelId), {
      body: {
        content,
        // Discord REST field spelling; also neutralized in content by formatRconAuditMessage.
        allowed_mentions: { parse: [] },
      },
    });
  };
}

/** Builds the production REST audit sink for a bot token. */
export function createDiscordRconAuditSink(token: string): RconAuditSink {
  return createDiscordChannelAuditSink(new REST().setToken(token));
}

export interface AdminActionAuditUpdate {
  filter: Record<string, unknown>;
  update: Record<string, unknown>;
}

/** Maps an audit entry onto the existing aggregate `AdminActionModel` row shape. */
export function buildAdminActionAuditUpdate(entry: RconAuditEntry): AdminActionAuditUpdate {
  const filter = {
    serverId: entry.serverId,
    adminKey: entry.adminKey,
    command: 'rcon',
    date: entry.date,
  };
  const set: Record<string, unknown> = {
    serverId: entry.serverId,
    adminKey: entry.adminKey,
    adminName: entry.adminName,
    source: entry.source,
    command: 'rcon',
    date: entry.date,
    lastCommand: entry.command,
    lastTimestamp: new Date(entry.timestamp),
    lastSuccess: entry.success,
  };
  if (isValidDiscordId(entry.adminDiscordId)) set.discordId = entry.adminDiscordId;
  if (entry.error !== null) set.lastError = entry.error;
  const update: Record<string, unknown> = { $set: set, $inc: { count: 1 } };
  if (entry.error === null) update.$unset = { lastError: 1 };
  return { filter, update };
}

/**
 * Default audit store: atomically increments/updates an `AdminActionModel` row keyed by
 * server/admin/command(`rcon`)/UTC day and records the latest command, timestamp and outcome.
 */
export function createAdminActionRconAuditStore(): RconAuditStore {
  return {
    async record(entry) {
      if (entry.outcome !== 'success' && entry.outcome !== 'error') return;
      if (!isDatabaseConnected()) {
        throw new Error('Database is not connected');
      }
      const { filter, update } = buildAdminActionAuditUpdate(entry);
      await AdminActionModel.updateOne(filter, update, {
        upsert: true,
        runValidators: true,
      }).exec();
    },
  };
}

export interface RconAuditDispatcherDeps {
  sink: RconAuditSink | undefined;
  store: RconAuditStore | undefined;
  logger: Logger;
}

/** Starts sink and store delivery without awaiting; failures are logged, never thrown. */
export function dispatchRconAudit(entry: RconAuditEntry, deps: RconAuditDispatcherDeps): void {
  const { sink, store, logger } = deps;
  // Retain every attempt locally even when channel delivery is rate-limited or fails.
  logger.info({ audit: entry }, 'RCON command audited');
  if (sink) {
    invokeAudit(() => sink(entry), logger, 'RCON audit sink');
  }
  if (store && (entry.outcome === 'success' || entry.outcome === 'error')) {
    invokeAudit(() => store.record(entry), logger, 'RCON audit store');
  }
}

function invokeAudit(invoke: () => void | Promise<void>, logger: Logger, label: string): void {
  try {
    const result = invoke();
    if (result && typeof result.then === 'function') {
      void Promise.resolve(result).catch((error: unknown) => {
        logger.warn({ err: error }, `${label} failed`);
      });
    }
  } catch (error) {
    logger.warn({ err: error }, `${label} failed`);
  }
}
