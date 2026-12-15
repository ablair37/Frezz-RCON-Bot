import type { Client } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { createDiscordStatusApi, statusMarker, type StatusMessagePayload } from './index.js';

interface FakeEmbed {
  footer?: { text?: string };
}

interface FakeMessage {
  id: string;
  author: { id: string };
  embeds: FakeEmbed[];
  edit(options: unknown): Promise<void>;
}

interface FakeChannel {
  isTextBased(): boolean;
  send(options: unknown): Promise<{ id: string }>;
  messages: {
    fetch(options: string | { limit?: number }): Promise<FakeMessage | Map<string, FakeMessage>>;
  };
}

const payload: StatusMessagePayload = {
  embeds: [{ title: 'Status' }],
  allowedMentions: { parse: [] },
};

function makeClient(channel: FakeChannel | null): Client {
  const fakeClient = {
    user: { id: 'bot-1' },
    channels: {
      fetch: (channelId: string) => Promise.resolve(channelId === 'chan-1' ? channel : null),
    },
  };
  return fakeClient as unknown as Client;
}

describe('createDiscordStatusApi', () => {
  it('sends and edits embeds with mentions disabled', async () => {
    const sent: unknown[] = [];
    const edited: unknown[] = [];
    const message: FakeMessage = {
      id: 'msg-1',
      author: { id: 'bot-1' },
      embeds: [],
      edit: (options) => {
        edited.push(options);
        return Promise.resolve();
      },
    };
    const channel: FakeChannel = {
      isTextBased: () => true,
      send: (options) => {
        sent.push(options);
        return Promise.resolve({ id: 'msg-new' });
      },
      messages: {
        fetch: (options) => {
          if (options === 'msg-1') {
            return Promise.resolve(message);
          }
          return Promise.resolve(new Map());
        },
      },
    };
    const api = createDiscordStatusApi(makeClient(channel));

    const ref = await api.sendMessage('chan-1', payload);
    expect(ref).toEqual({ id: 'msg-new' });
    expect(sent).toEqual([{ embeds: payload.embeds, allowedMentions: { parse: [] } }]);

    await api.editMessage('chan-1', 'msg-1', payload);
    expect(edited).toEqual([{ embeds: payload.embeds, allowedMentions: { parse: [] } }]);
  });

  it('finds only our own message with the matching server marker', async () => {
    const messages = new Map<string, FakeMessage>([
      [
        'other-bot',
        {
          id: 'other-bot',
          author: { id: 'bot-2' },
          embeds: [{ footer: { text: statusMarker('eu_1') } }],
          edit: () => Promise.resolve(),
        },
      ],
      [
        'wrong-server',
        {
          id: 'wrong-server',
          author: { id: 'bot-1' },
          embeds: [{ footer: { text: statusMarker('eu_2') } }],
          edit: () => Promise.resolve(),
        },
      ],
      [
        'match',
        {
          id: 'match',
          author: { id: 'bot-1' },
          embeds: [{ footer: { text: statusMarker('eu_1') } }],
          edit: () => Promise.resolve(),
        },
      ],
    ]);
    const channel: FakeChannel = {
      isTextBased: () => true,
      send: () => Promise.resolve({ id: 'unused' }),
      messages: {
        fetch: () => Promise.resolve(messages),
      },
    };
    const api = createDiscordStatusApi(makeClient(channel));

    expect(await api.findOwnMessage?.('chan-1', 'eu_1')).toEqual({ id: 'match' });
    expect(await api.findOwnMessage?.('chan-1', 'eu_99')).toBeNull();
  });

  it('fails clearly when the channel is missing or not text-based', async () => {
    const api = createDiscordStatusApi(makeClient(null));

    await expect(api.sendMessage('chan-1', payload)).rejects.toThrow(
      'Status channel chan-1 is missing or is not text-based',
    );

    const nonTextChannel: FakeChannel = {
      isTextBased: () => false,
      send: () => Promise.resolve({ id: 'unused' }),
      messages: { fetch: () => Promise.resolve(new Map()) },
    };
    const nonText = makeClient(nonTextChannel);
    await expect(createDiscordStatusApi(nonText).sendMessage('chan-1', payload)).rejects.toThrow(
      'Status channel chan-1 is missing or is not text-based',
    );
  });
});
