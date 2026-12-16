import { Collection, type Client } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { createPunishmentReportSink, createWebhookResolver } from './bootstrap-discord.js';
import { parseConfig } from './config/index.js';
import type { PersistedPunishment } from './features/moderation/index.js';

describe('runtime Discord adapters', () => {
  it('coalesces webhook lookups and uses only the current bot webhook', async () => {
    const hooks = new Collection([
      [
        'other',
        {
          owner: { id: 'other' },
          token: 'other-token',
          url: 'https://discord.com/api/webhooks/1/other',
        },
      ],
      [
        'own',
        { owner: { id: 'bot' }, token: 'own-token', url: 'https://discord.com/api/webhooks/2/own' },
      ],
    ]);
    const channel = { fetchWebhooks: vi.fn().mockResolvedValue(hooks), createWebhook: vi.fn() };
    const client = { user: { id: 'bot' }, channels: { fetch: vi.fn().mockResolvedValue(channel) } };
    const resolve = createWebhookResolver(client as unknown as Client);
    expect(await Promise.all([resolve('channel'), resolve('channel')])).toEqual([
      'https://discord.com/api/webhooks/2/own',
      'https://discord.com/api/webhooks/2/own',
    ]);
    expect(client.channels.fetch).toHaveBeenCalledOnce();
    expect(channel.createWebhook).not.toHaveBeenCalled();
  });

  it('retries a failed lookup and creates a bot-owned webhook when none exists', async () => {
    const channel = {
      fetchWebhooks: vi.fn().mockResolvedValue(new Collection()),
      createWebhook: vi.fn().mockResolvedValue({ url: 'https://discord.com/api/webhooks/2/new' }),
    };
    const client = {
      user: { id: 'bot' },
      channels: {
        fetch: vi.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValue(channel),
      },
    };
    const resolve = createWebhookResolver(client as unknown as Client);
    await expect(resolve('channel')).rejects.toThrow('temporary');
    expect(await resolve('channel')).toBe('https://discord.com/api/webhooks/2/new');
    expect(client.channels.fetch).toHaveBeenCalledTimes(2);
    expect(channel.createWebhook).toHaveBeenCalledOnce();
  });

  it('routes reports and attachments by server, preserves mention safety, and isolates destinations', async () => {
    const config = parseConfig(
      {
        discord: { guildId: '100000000000000001' },
        servers: [
          {
            id: 'eu_1',
            name: 'EU 1',
            rcon: { host: 'localhost', port: 27020 },
            logChannels: { punishments: '100000000000000003', permanent: '100000000000000004' },
          },
        ],
      },
      {
        DISCORD_TOKEN: 'test',
        DISCORD_APP_ID: '100000000000000002',
        MONGODB_URI: 'mongodb://localhost/test',
        PLAYFAB_CUSTOM_ID: 'test',
        RCON_PASSWORD_EU_1: 'test',
      },
    );
    const send = vi.fn().mockResolvedValue(undefined);
    const client = {
      channels: { fetch: vi.fn().mockResolvedValue({ isSendable: () => true, send }) },
    };
    const sink = createPunishmentReportSink(config, client as unknown as Client);
    const punishment: PersistedPunishment = {
      playFabId: '1122334455667788',
      platformIds: [],
      serverId: 'eu_1',
      type: 'ban',
      durationMinutes: 0,
      admin: { source: 'console', name: 'Console' },
      date: new Date(0),
    };
    const data = Buffer.from('history');
    const report = {
      embeds: [],
      allowed_mentions: { parse: [] as [] },
      files: [{ name: 'history.txt', data, contentType: 'text/plain' }],
    };
    expect(await sink(punishment, report)).toBe(true);
    expect(client.channels.fetch.mock.calls.map(([id]) => String(id))).toEqual([
      '100000000000000003',
      '100000000000000004',
    ]);
    expect(send).toHaveBeenCalledWith({
      embeds: [],
      allowedMentions: { parse: [] },
      files: [{ name: 'history.txt', attachment: data }],
    });
    send.mockRejectedValueOnce(new Error('first channel failed'));
    await expect(sink(punishment, report)).rejects.toThrow('first channel failed');
    expect(send).toHaveBeenCalledTimes(4); // Permanent channel is attempted even when the report channel fails.
    expect(await sink({ ...punishment, serverId: 'unknown' }, report)).toBe(false);
  });
});
