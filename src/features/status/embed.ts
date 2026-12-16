import type { APIEmbed, APIEmbedField } from 'discord.js';
import type { ServerConfig } from '../../config/index.js';
import type { ServerLiveState } from '../../servers/index.js';
import { countryFlag } from './country.js';

export const UNKNOWN_FALLBACK = 'Unknown';
export const STATUS_ONLINE_COLOR = 0x2ecc71;
export const STATUS_OFFLINE_COLOR = 0xe74c3c;

const MAX_TITLE_LENGTH = 256;
const MAX_FIELD_NAME_LENGTH = 256;
const MAX_FIELD_VALUE_LENGTH = 1024;
const MAX_TEXT_FIELD_LENGTH = 256;
const MAX_PLAYER_NAME_LENGTH = 200;
const MAX_PLAYER_LIST_FIELDS = 4;
// Leave headroom under Discord's 6000-character embed total while chunking names safely.
const MAX_EMBED_FIELD_CHARS = 4096;

export interface StatusEmbedOptions {
  /** Injectable clock (ms since epoch) for the embed timestamp. Default: Date.now(). */
  now?: number;
}

export interface StatusMessagePayload {
  embeds: readonly APIEmbed[];
  allowedMentions: { parse: [] };
}

/** Footer marker used to recognize our own status message when a persisted message ID is missing. */
export function statusMarker(serverId: string): string {
  return `Frezz status • ${serverId}`;
}

/**
 * Escapes untrusted server/player text for Discord markdown and mention safety.
 * `allowedMentions: { parse: [] }` is still always set on the message payload as defense in depth.
 */
export function escapeDiscordText(text: string): string {
  const normalized = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();
  const markdownEscaped = normalized.replace(/([\\`*_~|>[\]()])/g, '\\$1').replace(/^#/, '\\#');
  // Break @everyone / @here / <@id> mention syntax while keeping the text readable.
  return markdownEscaped.replace(/@/g, '@\u200b');
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  if (maxLength <= 1) {
    return text.slice(0, maxLength);
  }
  return `${text.slice(0, maxLength - 1)}…`;
}

function chunkPlayerLines(lines: readonly string[]): string[] {
  const chunks: string[] = [];
  let index = 0;

  while (index < lines.length && chunks.length < MAX_PLAYER_LIST_FIELDS) {
    let chunk = '';
    while (index < lines.length) {
      const line = lines[index]!;
      if (chunk.length === 0) {
        chunk = line;
        index += 1;
      } else if (chunk.length + 1 + line.length <= MAX_FIELD_VALUE_LENGTH) {
        chunk = `${chunk}\n${line}`;
        index += 1;
      } else {
        break;
      }
    }
    chunks.push(chunk);
  }

  if (index < lines.length && chunks.length > 0) {
    const remaining = lines.length - index;
    const note = `… and ${remaining} more`;
    const lastIndex = chunks.length - 1;
    const last = chunks[lastIndex]!;
    const budget = Math.max(0, MAX_FIELD_VALUE_LENGTH - note.length - 1);
    chunks[lastIndex] = `${truncate(last, budget)}\n${note}`;
  }

  return chunks;
}

function buildPlayerListFields(
  state: ServerLiveState | undefined,
  online: boolean,
): APIEmbedField[] {
  if (!online || !state || state.players.size === 0) {
    return [];
  }

  const lines: string[] = [];
  for (const player of state.players.values()) {
    const rawName = player.name.trim().length > 0 ? player.name : 'Unknown player';
    const escaped = truncate(escapeDiscordText(rawName), MAX_PLAYER_NAME_LENGTH);
    lines.push(`• ${escaped}`);
  }

  const chunks = chunkPlayerLines(lines);
  return chunks.map((value, index) => ({
    name: truncate(
      chunks.length > 1 ? `Player list (${index + 1}/${chunks.length})` : 'Player list',
      MAX_FIELD_NAME_LENGTH,
    ),
    value,
  }));
}

/**
 * Builds the live status embed for one server.
 * Escapes all server/player-provided text; `allowedMentions` is set by `buildStatusPayload`.
 */
export function buildStatusEmbed(
  server: ServerConfig,
  state: ServerLiveState | undefined,
  options: StatusEmbedOptions = {},
): APIEmbed {
  const online = state?.connected === true;
  const playerCount = online && state ? state.players.size : 0;
  const maxPlayers = state?.maxPlayers ?? null;
  const playersValue = maxPlayers !== null ? `${playerCount}/${maxPlayers}` : String(playerCount);

  const fields: APIEmbedField[] = [
    { name: 'Status', value: online ? 'Online' : 'Offline', inline: true },
    { name: 'Players', value: playersValue, inline: true },
    {
      name: 'Map',
      value: truncate(
        escapeDiscordText(state?.map?.trim() || UNKNOWN_FALLBACK),
        MAX_TEXT_FIELD_LENGTH,
      ),
      inline: true,
    },
    {
      name: 'Mode',
      value: truncate(
        escapeDiscordText(state?.gamemode?.trim() || UNKNOWN_FALLBACK),
        MAX_TEXT_FIELD_LENGTH,
      ),
      inline: true,
    },
  ];

  const flag = countryFlag(server.status.country);
  if (flag) {
    fields.push({ name: 'Country', value: `${flag.emoji} ${flag.code}`, inline: true });
  }

  if (!server.status.hideIpPort) {
    const host = server.rcon.host.trim();
    const connectLink = truncate(
      `steam://connect/${host}:${server.rcon.port}`,
      MAX_TEXT_FIELD_LENGTH,
    );
    fields.push({ name: 'Connect', value: connectLink, inline: false });
  }

  if (server.status.showPlayerList) {
    fields.push(...buildPlayerListFields(state, online));
  }

  const now = options.now ?? Date.now();
  const embed: APIEmbed = {
    title: truncate(escapeDiscordText(server.name), MAX_TITLE_LENGTH),
    color: online ? STATUS_ONLINE_COLOR : STATUS_OFFLINE_COLOR,
    fields,
    footer: { text: truncate(statusMarker(server.id), 2048) },
    timestamp: new Date(now).toISOString(),
  };
  return embed;
}

/** Message send/edit payload for a server's status embed. Always disables mentions. */
export function buildStatusPayload(
  server: ServerConfig,
  state: ServerLiveState | undefined,
  options: StatusEmbedOptions = {},
): StatusMessagePayload {
  return {
    embeds: [buildStatusEmbed(server, state, options)],
    allowedMentions: { parse: [] },
  };
}

/** Exposed for tests: maximum characters of embed fields we allow ourselves to emit. */
export const STATUS_EMBED_LIMITS = {
  maxFieldValue: MAX_FIELD_VALUE_LENGTH,
  maxPlayerListFields: MAX_PLAYER_LIST_FIELDS,
  maxEmbedFieldChars: MAX_EMBED_FIELD_CHARS,
} as const;

export function statusEmbedCharCount(embed: APIEmbed): number {
  let total = 0;
  total += embed.title?.length ?? 0;
  total += embed.description?.length ?? 0;
  total += embed.footer?.text.length ?? 0;
  for (const field of embed.fields ?? []) {
    total += field.name.length + field.value.length;
  }
  return total;
}
