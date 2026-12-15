import { escapeMarkdown } from 'discord.js';
import type { AdminIdentity, PunishmentType } from '../../db/models/index.js';
import type {
  DiscordEmbed,
  DiscordEmbedField,
  DiscordReportAttachment,
  DiscordReportPayload,
  PersistedPunishment,
} from './types.js';
import { isPermanentBan } from './validation.js';

export const MAX_EMBED_FIELD_VALUE = 1024;
export const MAX_HISTORY_EMBED_ENTRIES = 10;

/** Escapes Discord markdown and neutralizes mention token rendering. */
export function escapeDiscordText(value: string): string {
  const oneLine = value.replace(/\r?\n/g, ' ');
  // Masked links (`[text](url)`), headings and list markers render in embed fields, so a
  // player-chosen name or reason could otherwise become a clickable phishing link.
  return escapeMarkdown(oneLine, {
    maskedLink: true,
    heading: true,
    bulletedList: true,
    numberedList: true,
  })
    .replace(/\]\(/g, ']\\(')
    .replace(/@(everyone|here)\b/gi, (match) => `@\u200b${match.slice(1)}`)
    .replace(/<([@#][!&]?)(\d+)>/g, '<$1\u200b$2>');
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

export function formatDuration(type: PunishmentType, durationMinutes?: number | null): string {
  if (durationMinutes === 0) return 'Permanent';
  if (durationMinutes == null) {
    // Permanent is always an explicit 0 (the parser and legacy import both map it to 0).
    if (type === 'ban' || type === 'globalban') return 'Unknown';
    return 'Not applicable';
  }
  return `${durationMinutes} minute${durationMinutes === 1 ? '' : 's'}`;
}

export function formatAdminIdentity(admin: AdminIdentity): string {
  const lines = [`${escapeDiscordText(admin.name)} (${admin.source})`];
  if (admin.discordId) lines.push(`Discord ID: ${admin.discordId}`);
  if (admin.playFabId) lines.push(`PlayFab ID: ${admin.playFabId}`);
  return lines.join('\n');
}

function entryDate(entry: PersistedPunishment): Date {
  return entry.date instanceof Date ? entry.date : new Date(entry.date);
}

function formatHistoryEmbedLine(entry: PersistedPunishment): string {
  const date = entryDate(entry).toISOString();
  const duration = formatDuration(entry.type, entry.durationMinutes);
  const admin = `${escapeDiscordText(entry.admin.name)} (${entry.admin.source})`;
  const server = escapeDiscordText(entry.serverName ?? entry.serverId);
  const reason = entry.reason ? ` — ${escapeDiscordText(entry.reason)}` : '';
  return `${date} | **${entry.type.toUpperCase()}** | ${duration} | ${server} | ${admin}${reason}`;
}

function summarizeHistory(entries: readonly PersistedPunishment[]): string {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.type, (counts.get(entry.type) ?? 0) + 1);
  }
  const parts = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([type, count]) => `${count} ${type}`);
  return `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}${parts.length > 0 ? `: ${parts.join(', ')}` : ''}`;
}

function sanitizeFileName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'player';
}

function formatHistoryFile(
  entries: readonly PersistedPunishment[],
  target: PersistedPunishment,
): string {
  const name = target.playerName ?? 'Unknown player';
  const lines = [
    `# Punishment history for ${escapeDiscordText(name)} (${target.playFabId})`,
    '',
    `Total entries: ${entries.length}`,
    '',
  ];
  for (const entry of entries) {
    const date = entryDate(entry).toISOString();
    lines.push(`## ${date} — ${entry.type.toUpperCase()}`);
    lines.push('');
    lines.push(
      `- Player: ${escapeDiscordText(entry.playerName ?? 'Unknown')} (${entry.playFabId})`,
    );
    lines.push(`- Duration: ${formatDuration(entry.type, entry.durationMinutes)}`);
    lines.push(
      `- Server: ${escapeDiscordText(entry.serverName ?? entry.serverId)} (${escapeDiscordText(entry.serverId)})`,
    );
    lines.push(`- Admin: ${escapeDiscordText(entry.admin.name)} (${entry.admin.source})`);
    if (entry.admin.discordId) lines.push(`  - Discord ID: ${entry.admin.discordId}`);
    if (entry.admin.playFabId) lines.push(`  - PlayFab ID: ${entry.admin.playFabId}`);
    lines.push(`- Reason: ${entry.reason ? escapeDiscordText(entry.reason) : 'None'}`);
    if (entry.platformIds.length > 0) {
      lines.push(
        `- Platform IDs: ${entry.platformIds
          .map((platform) => `${platform.platform}:${platform.id}`)
          .join(', ')}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

export interface BuildReportInput {
  punishment: PersistedPunishment;
  history?: readonly PersistedPunishment[];
  /** Total history count if history was truncated by a query limit (shown in summary). */
  historyTotal?: number;
}

export function buildPunishmentReport(input: BuildReportInput): DiscordReportPayload {
  const { punishment } = input;
  const history = input.history ?? [];
  const totalHistory = input.historyTotal ?? history.length;
  const permanent = isPermanentBan(punishment);
  const date = entryDate(punishment).toISOString();

  const historyLines = history.map(formatHistoryEmbedLine);
  const inlineHistory = historyLines.join('\n');
  const tooLong =
    history.length > MAX_HISTORY_EMBED_ENTRIES || inlineHistory.length > MAX_EMBED_FIELD_VALUE;

  let historyFieldValue: string;
  let attachment: DiscordReportAttachment | undefined;
  if (history.length === 0) {
    historyFieldValue = 'No prior history.';
  } else if (tooLong) {
    const fileName = `history-${sanitizeFileName(punishment.playFabId)}.md`;
    historyFieldValue = truncate(
      `${summarizeHistory(history)}${totalHistory > history.length ? ` (of ${totalHistory} total)` : ''}. Full history attached as ${fileName}.`,
      MAX_EMBED_FIELD_VALUE,
    );
    attachment = {
      name: fileName,
      data: Buffer.from(formatHistoryFile(history, punishment), 'utf8'),
      contentType: 'text/markdown',
    };
  } else {
    historyFieldValue = truncate(inlineHistory, MAX_EMBED_FIELD_VALUE);
  }

  const targetName = punishment.playerName
    ? `${escapeDiscordText(punishment.playerName)} (${punishment.playFabId})`
    : punishment.playFabId;
  const reason = punishment.reason ? escapeDiscordText(punishment.reason) : 'No reason provided';
  const serverName = escapeDiscordText(punishment.serverName ?? punishment.serverId);
  const serverId = escapeDiscordText(punishment.serverId);

  const fields: DiscordEmbedField[] = [
    { name: 'Target', value: truncate(targetName, MAX_EMBED_FIELD_VALUE) },
    {
      name: 'Admin',
      value: truncate(formatAdminIdentity(punishment.admin), MAX_EMBED_FIELD_VALUE),
    },
    { name: 'Source', value: punishment.admin.source, inline: true },
    { name: 'Type', value: punishment.type, inline: true },
    {
      name: 'Duration',
      value: formatDuration(punishment.type, punishment.durationMinutes),
      inline: true,
    },
    { name: 'Reason', value: truncate(reason, MAX_EMBED_FIELD_VALUE) },
    {
      name: 'Server',
      value: truncate(
        punishment.serverName ? `${serverName} (${serverId})` : serverName,
        MAX_EMBED_FIELD_VALUE,
      ),
    },
    { name: 'Timestamp', value: date },
    { name: 'History', value: historyFieldValue },
  ];

  const embed: DiscordEmbed = {
    title: `Punishment ${punishment.type.toUpperCase()}${permanent ? ' (Permanent)' : ''}`,
    color: permanent ? 0xed4245 : 0x5865f2,
    fields,
    footer: { text: 'Frezz RCON Bot' },
    timestamp: date,
  };

  return {
    embeds: [embed],
    allowed_mentions: { parse: [] },
    ...(attachment ? { files: [attachment] } : {}),
  };
}
