import type { ChatBroadcastEvent } from '../../rcon/index.js';

/** Discord webhook `content` hard limit (HTTP 400 above this). */
export const DISCORD_WEBHOOK_CONTENT_LIMIT = 2000;

const MAX_SERVER_NAME_CHARS = 80;
const MAX_SERVER_ID_CHARS = 40;
const MAX_PLAYER_NAME_CHARS = 64;
const ELLIPSIS = '…';

const CHANNEL_LABELS: Readonly<Record<string, string>> = {
  ALL: 'say',
  TEAM: 'team',
  LOCAL: 'local',
  SPECTATOR: 'spectator',
  ADMIN: 'admin',
  GLOBAL: 'global',
};

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-?]*[ -/]*[@-~]`, 'g');
const MARKDOWN_CHAR_RE = /[\\`*_~|>()[\]#]/;

function isWhitespaceOrControlCode(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

function isZeroWidthFormatCode(code: number): boolean {
  return (
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/**
 * Normalizes chat text to a single line: strips ANSI sequences and Unicode format/bidi
 * characters, replaces control characters with spaces, and collapses whitespace.
 */
export function sanitizeChatText(value: string): string {
  const withoutAnsi = value.replace(ANSI_ESCAPE_RE, ' ');
  let cleaned = '';
  let pendingSpace = false;
  for (const ch of withoutAnsi) {
    const code = ch.codePointAt(0) ?? 0;
    if (isWhitespaceOrControlCode(code) || /\s/.test(ch)) {
      pendingSpace = true;
      continue;
    }
    if (isZeroWidthFormatCode(code)) {
      continue;
    }
    if (pendingSpace && cleaned.length > 0) {
      cleaned += ' ';
    }
    pendingSpace = false;
    cleaned += ch;
  }
  return cleaned;
}

function escapePreparedChar(ch: string): string {
  if (ch === '@') return '@\u200B';
  if (MARKDOWN_CHAR_RE.test(ch)) return `\\${ch}`;
  return ch;
}

function prepareForEscaping(sanitized: string): string {
  // Break mention-shaped tokens (`<@...>`, `<@&...>`, `<#...>`) as well as plain `@...`.
  return sanitized.replace(/<(?=[@#&])/g, '<\u200B');
}

function escapeSanitized(sanitized: string): string {
  let escaped = '';
  for (const ch of prepareForEscaping(sanitized)) {
    escaped += escapePreparedChar(ch);
  }
  return escaped;
}

/**
 * Escapes Discord markdown and neutralizes mentions in user-controlled text.
 * Sanitizes control characters first so callers cannot smuggle line breaks or formatting.
 */
export function escapeDiscordText(value: string): string {
  return escapeSanitized(sanitizeChatText(value));
}

function escapeSanitizedWithinBudget(
  sanitized: string,
  budget: number,
): { text: string; truncated: boolean } {
  if (budget <= 0) {
    return { text: '', truncated: sanitized.length > 0 };
  }
  let text = '';
  for (const ch of prepareForEscaping(sanitized)) {
    const token = escapePreparedChar(ch);
    if (text.length + token.length > budget) {
      return { text, truncated: true };
    }
    text += token;
  }
  return { text, truncated: false };
}

function clampRawText(value: string, maxChars: number): string {
  const clean = sanitizeChatText(value);
  const chars = Array.from(clean);
  if (chars.length <= maxChars) {
    return clean;
  }
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}${ELLIPSIS}`;
}

/** Maps Mordhau/parser channel names to readable labels (`say`, `team`, ...). */
export function formatChatChannel(channel: string): string {
  const clean = sanitizeChatText(channel);
  if (!clean) {
    return 'unknown';
  }
  const key = clean.toUpperCase();
  return CHANNEL_LABELS[key] ?? clean.toLowerCase();
}

export interface ChatMessageFormatContext {
  serverId: string;
  serverName: string;
  isAdmin: boolean;
  maxLength?: number;
}

function truncateRendered(content: string, maxLength: number): string {
  if (content.length <= maxLength) {
    return content;
  }
  if (maxLength <= 0) {
    return '';
  }
  if (maxLength === 1) {
    return ELLIPSIS;
  }

  let out = content.slice(0, maxLength - 1);
  // Never split a UTF-16 surrogate pair.
  const lastCode = out.charCodeAt(out.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    out = out.slice(0, -1);
  }
  // Never leave a dangling escape prefix or the start of a neutralized mention.
  while (out.endsWith('\\') || out.endsWith('@') || out.endsWith('<')) {
    out = out.slice(0, -1);
  }
  return `${out}${ELLIPSIS}`;
}

/**
 * Formats a parsed chat line for a Discord webhook:
 * `[Admin|Player] [channel] Server Name (server_id) Name: message`.
 * All user-controlled fields are sanitized/escaped, and output is truncated to fit `maxLength`.
 */
export function formatChatMessage(
  event: Pick<ChatBroadcastEvent, 'name' | 'channel' | 'message'>,
  context: ChatMessageFormatContext,
): string {
  const maxLength = Math.max(1, Math.floor(context.maxLength ?? DISCORD_WEBHOOK_CONTENT_LIMIT));
  const role = context.isAdmin ? 'Admin' : 'Player';
  const channel = escapeDiscordText(formatChatChannel(event.channel)) || 'unknown';
  const serverName =
    escapeDiscordText(clampRawText(context.serverName, MAX_SERVER_NAME_CHARS)) || 'Unknown server';
  // Server IDs are schema-constrained `[a-z0-9_]+`; sanitize/clamp without markdown escaping
  // so the configured id is shown verbatim.
  const serverId = clampRawText(context.serverId, MAX_SERVER_ID_CHARS) || 'unknown';
  const rawPlayerName = clampRawText(event.name, MAX_PLAYER_NAME_CHARS);
  const playerName = rawPlayerName ? escapeDiscordText(rawPlayerName) : 'Unknown';

  const prefix = `[${role}] [${channel}] ${serverName} (${serverId}) ${playerName}: `;
  if (prefix.length >= maxLength) {
    return truncateRendered(`${prefix}${escapeDiscordText(event.message)}`, maxLength);
  }

  const sanitizedMessage = sanitizeChatText(event.message);
  const remaining = maxLength - prefix.length;
  const fullEscaped = escapeSanitized(sanitizedMessage);
  if (fullEscaped.length <= remaining) {
    return `${prefix}${fullEscaped}`;
  }
  if (remaining === 1) {
    return `${prefix}${ELLIPSIS}`;
  }

  const { text } = escapeSanitizedWithinBudget(sanitizedMessage, remaining - 1);
  return `${prefix}${text}${ELLIPSIS}`;
}

export interface ChatWebhookPayload {
  content: string;
  allowed_mentions: { parse: [] };
}

/** Builds a Discord webhook execute payload with all mention parsing disabled. */
export function buildChatWebhookPayload(content: string): ChatWebhookPayload {
  return {
    content,
    allowed_mentions: { parse: [] },
  };
}
