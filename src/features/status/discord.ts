import type {
  Client,
  MessageCreateOptions,
  MessageEditOptions,
  TextBasedChannel,
} from 'discord.js';
import { statusMarker, type StatusMessagePayload } from './embed.js';

export interface StatusMessageRef {
  id: string;
}

/**
 * Minimal Discord surface needed by the status updater. Kept narrow so the updater is fully
 * isolated per server and testable without a gateway connection.
 */
export interface StatusDiscordApi {
  sendMessage(channelId: string, payload: StatusMessagePayload): Promise<StatusMessageRef>;
  editMessage(channelId: string, messageId: string, payload: StatusMessagePayload): Promise<void>;
  /**
   * Finds an existing own status message for `serverId` in `channelId` (used once on startup
   * when a persisted message ID is missing). Returns null when none is found.
   */
  findOwnMessage?(channelId: string, serverId: string): Promise<StatusMessageRef | null>;
}

type SendableTextChannel = TextBasedChannel & {
  send(options: MessageCreateOptions): Promise<{ id: string }>;
};

async function resolveTextChannel(client: Client, channelId: string): Promise<SendableTextChannel> {
  const channel = await client.channels.fetch(channelId);
  if (!channel || !channel.isTextBased() || !('send' in channel)) {
    throw new Error(`Status channel ${channelId} is missing or is not text-based`);
  }
  return channel;
}

function toSendOptions(payload: StatusMessagePayload): MessageCreateOptions {
  return {
    embeds: [...payload.embeds],
    allowedMentions: { parse: [] },
  };
}

function toEditOptions(payload: StatusMessagePayload): MessageEditOptions {
  return {
    embeds: [...payload.embeds],
    allowedMentions: { parse: [] },
  };
}

/** Production adapter backed by a logged-in discord.js `Client`. */
export function createDiscordStatusApi(client: Client): StatusDiscordApi {
  return {
    async sendMessage(channelId, payload) {
      const channel = await resolveTextChannel(client, channelId);
      const message = await channel.send(toSendOptions(payload));
      return { id: message.id };
    },

    async editMessage(channelId, messageId, payload) {
      const channel = await resolveTextChannel(client, channelId);
      const message = await channel.messages.fetch(messageId);
      await message.edit(toEditOptions(payload));
    },

    async findOwnMessage(channelId, serverId) {
      const ownUserId = client.user?.id;
      if (!ownUserId) {
        return null;
      }
      const channel = await resolveTextChannel(client, channelId);
      const messages = await channel.messages.fetch({ limit: 100 });
      const marker = statusMarker(serverId);
      for (const message of messages.values()) {
        if (message.author.id !== ownUserId) {
          continue;
        }
        if (message.embeds.some((embed) => embed.footer?.text === marker)) {
          return { id: message.id };
        }
      }
      return null;
    },
  };
}
