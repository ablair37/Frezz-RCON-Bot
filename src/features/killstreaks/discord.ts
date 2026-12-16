import type { ServerConfig } from '../../config/index.js';
import { escapeDiscordText } from '../moderation/report.js';
import type { KillstreakSender } from './tracker.js';

export interface KillstreakChannelPost {
  (
    channelId: string,
    payload: { content: string; allowedMentions: { parse: [] } },
  ): Promise<unknown>;
}
/** The runtime supplies its authenticated Discord transport; this module never creates a client. */
export function createKillstreakChannelSender(
  servers: readonly Pick<ServerConfig, 'id' | 'name' | 'killstreaks' | 'logChannels'>[],
  post: KillstreakChannelPost,
): KillstreakSender {
  return async (serverId, message) => {
    const server = servers.find((entry) => entry.id === serverId);
    const channel = server?.logChannels.killstreak;
    if (!server?.killstreaks.enabled || !channel) return;
    let content = escapeDiscordText(`${server.name}: ${message}`);
    if (content.length > 2000)
      content = content.slice(0, 1999).replace(/[\uD800-\uDBFF]$/, '') + '…';
    await post(channel, { content, allowedMentions: { parse: [] } });
  };
}
