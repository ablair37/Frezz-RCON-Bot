import { describe, expect, it, vi } from 'vitest';
import { configSchema } from '../../config/index.js';
import { createKillstreakChannelSender, type KillstreakChannelPost } from './discord.js';

function servers() {
  return configSchema.parse({
    discord: { guildId: '100000000000000001' },
    servers: [
      {
        id: 'eu',
        name: 'EU',
        rcon: { host: '127.0.0.1', port: 27020 },
        killstreaks: { enabled: true },
        logChannels: { killstreak: '100000000000000002' },
      },
      {
        id: 'na',
        name: 'NA',
        rcon: { host: '127.0.0.1', port: 27021 },
        killstreaks: { enabled: false },
        logChannels: { killstreak: '100000000000000003' },
      },
      {
        id: 'au',
        name: 'AU',
        rcon: { host: '127.0.0.1', port: 27022 },
        killstreaks: { enabled: true },
      },
    ],
  }).servers;
}
describe('killstreak channel reports', () => {
  it('uses the configured channel and escapes player-controlled text without mentions', async () => {
    const post = vi.fn<KillstreakChannelPost>().mockResolvedValue(undefined);
    const send = createKillstreakChannelSender(servers(), post);
    await send('eu', 'First blood: **Player** @everyone <@123456789012345678>!');
    expect(post).toHaveBeenCalledWith(
      '100000000000000002',
      expect.objectContaining({ allowedMentions: { parse: [] } }),
    );
    const content = post.mock.calls[0]?.[1].content as string;
    expect(content).toContain('EU: First blood:');
    expect(content).not.toContain('**Player**');
    expect(content).not.toContain('@everyone');
    expect(content).not.toContain('<@123456789012345678>');
  });
  it.each(['na', 'au', 'missing'])(
    'does not post for disabled, unconfigured or unknown server %s',
    async (id) => {
      const post = vi.fn<KillstreakChannelPost>().mockResolvedValue(undefined);
      await createKillstreakChannelSender(servers(), post)(id, 'First blood!');
      expect(post).not.toHaveBeenCalled();
    },
  );
  it('bounds Discord content without leaving a dangling surrogate', async () => {
    const post = vi.fn<KillstreakChannelPost>().mockResolvedValue(undefined);
    await createKillstreakChannelSender(servers(), post)('eu', 'x'.repeat(1994) + '😀'.repeat(10));
    const content = post.mock.calls[0]?.[1].content as string;
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content).not.toMatch(/[\uD800-\uDBFF]…$/);
  });
  it('propagates a channel failure to the tracker without changing other destinations', async () => {
    const post = vi.fn<KillstreakChannelPost>().mockRejectedValue(new Error('not sendable'));
    await expect(createKillstreakChannelSender(servers(), post)('eu', 'message')).rejects.toThrow(
      'not sendable',
    );
    expect(post).toHaveBeenCalledTimes(1);
  });
});
