import { Routes } from 'discord.js';
import type { DiscordRestLike } from '../owner/index.js';
import { safeText, type ModerationAuditEntry, type ModerationAuditSink } from './shared.js';

/** Discord's message length limit. */
const MESSAGE_LIMIT = 2000;

/** Discord-safe audit-channel message for one moderation action without a target (`/say`). */
export function formatModerationAuditMessage(entry: ModerationAuditEntry): string {
  const content = [
    `**/${entry.action}** on ${safeText(entry.serverName)} (\`${entry.serverId}\`)`,
    `Admin: ${safeText(entry.adminName)} (\`${entry.adminDiscordId}\`)`,
    `Text: ${safeText(entry.text)}`,
    `Time: ${entry.date.toISOString()}`,
  ].join('\n');
  return content.length > MESSAGE_LIMIT ? `${content.slice(0, MESSAGE_LIMIT - 1)}…` : content;
}

/**
 * Production sink: posts each entry to the server's `logChannels.audit` channel through Discord
 * REST. Throws when the server has no audit channel, so the command can say it was not posted.
 */
export function createDiscordModerationAuditSink(rest: DiscordRestLike): ModerationAuditSink {
  return async (entry) => {
    if (!entry.channelId) {
      throw new Error(`No audit channel configured for server ${entry.serverId}`);
    }
    await rest.post(Routes.channelMessages(entry.channelId), {
      body: { content: formatModerationAuditMessage(entry), allowed_mentions: { parse: [] } },
    });
  };
}
