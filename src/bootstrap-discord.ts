import type { Client, MessageCreateOptions } from 'discord.js';
import type { AppConfig } from './config/index.js';
import {
  formatRetryNotice,
  isPermanentBan,
  type DiscordReportPayload,
  type PersistedPunishment,
  type RetryNotice,
} from './features/moderation/index.js';

/** Reuse only this bot's webhooks; failed lookups are never cached. */
export function createWebhookResolver(client: Client) {
  const urls = new Map<string, Promise<string | null>>();
  return (channelId: string | null | undefined): Promise<string | null> => {
    if (!channelId) return Promise.resolve(null);
    const cached = urls.get(channelId);
    if (cached) return cached;
    const result = (async () => {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !('fetchWebhooks' in channel) || !('createWebhook' in channel)) return null;
      const hooks = await channel.fetchWebhooks();
      const existing = hooks.find(
        (hook) => hook.owner?.id === client.user?.id && hook.token !== null,
      );
      const hook =
        existing ??
        (await channel.createWebhook({ name: 'Frezz', reason: 'Configured Frezz log channel' }));
      return hook.url;
    })();
    urls.set(channelId, result);
    void result.then(
      (url) => {
        if (!url) urls.delete(channelId);
      },
      () => {
        urls.delete(channelId);
      },
    );
    return result;
  };
}

export async function sendChannelMessage(
  client: Client,
  channelId: string | null | undefined,
  payload: MessageCreateOptions,
): Promise<boolean> {
  if (!channelId) return false;
  const channel = await client.channels.fetch(channelId);
  if (!channel?.isSendable()) throw new Error('Configured Discord channel is not sendable');
  await channel.send({ ...payload, allowedMentions: payload.allowedMentions ?? { parse: [] } });
  return true;
}

/**
 * The redelivery worker's required `notify`: a resolved queued destination is posted to that
 * server's punishments channel. Without one the notice cannot reach staff, so it throws and the
 * worker logs the failure.
 */
export function createGlobalRetryNotifier(config: AppConfig, client: Client) {
  return async (notice: RetryNotice): Promise<void> => {
    const channelId = config.servers.find((server) => server.id === notice.entry.serverId)
      ?.logChannels.punishments;
    if (!channelId)
      throw new Error(`No punishments channel is configured for ${notice.entry.serverId}`);
    await sendChannelMessage(client, channelId, {
      content: formatRetryNotice(notice).slice(0, 2000),
      allowedMentions: { parse: [] },
    });
  };
}

export function createPunishmentReportSink(config: AppConfig, client: Client) {
  return async (
    punishment: PersistedPunishment,
    report: DiscordReportPayload,
  ): Promise<boolean> => {
    const server = config.servers.find((entry) => entry.id === punishment.serverId);
    if (!server) return false;
    const payload: MessageCreateOptions = {
      embeds: report.embeds,
      allowedMentions: { parse: [] },
      files: report.files?.map((file) => ({ attachment: file.data, name: file.name })),
    };
    const targets = [server.logChannels.punishments];
    if (isPermanentBan(punishment)) targets.push(server.logChannels.permanent);
    const results = await Promise.allSettled(
      [...new Set(targets.filter((id): id is string => Boolean(id)))].map((id) =>
        sendChannelMessage(client, id, payload),
      ),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    return Boolean(server.logChannels.punishments);
  };
}
