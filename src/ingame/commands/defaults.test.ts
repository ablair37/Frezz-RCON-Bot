import { describe, expect, it, vi } from 'vitest';
import { createPlayerLinkService } from '../../features/identity/index.js';
import { createInMemoryPlayerLinkStore } from '../../features/identity/fixtures/in-memory-store.js';
import { KillstreakTracker } from '../../features/killstreaks/index.js';
import { InGameCommandRouter } from '../router.js';
import { registerDefaultInGameCommands } from './defaults.js';
import type { InGameLinkOptions } from './link.js';
import type { InGameModerationOptions } from './moderation.js';

const PLAYER = 'AABBCCDDEEFF0011';
const TARGET = 'BBBBCCCCDDDDEEEE';
const CODE = '1234-ABCD';
function harness(options: { admin?: boolean; privateDelivery?: boolean; enabled?: string[] } = {}) {
  const service = createPlayerLinkService({
    store: createInMemoryPlayerLinkStore(),
    generateCode: () => CODE,
  });
  const issue = vi.spyOn(service, 'createVerificationCode');
  const sendPrivate = vi.fn<NonNullable<InGameLinkOptions['sendPrivate']>>().mockResolvedValue();
  const send = vi
    .fn<(serverId: string, command: string) => Promise<string>>()
    .mockImplementation((_id, command) =>
      Promise.resolve(command === 'getmatchduration' ? '45' : 'Command processed successfully.'),
    );
  const manager = {
    send,
    isLiveAdmin: () => options.admin ?? true,
    getOnlinePlayers: () => [{ playFabId: TARGET, name: 'Target' }],
    getServerState: () => ({ connected: true }),
  };
  const recordPunishment = vi
    .fn<InGameModerationOptions['punishments']['recordPunishment']>()
    .mockResolvedValue({} as never);
  const router = new InGameCommandRouter({
    manager,
    config: {
      ingamePrefix: '!',
      servers: [
        {
          id: 'eu',
          ingameCommands: options.enabled ?? [
            'timeleft',
            'requestadmin',
            'killstreak',
            'topkillstreak',
            'link',
            'kick',
            'ban',
            'mute',
            'unban',
            'unmute',
            'kill',
          ],
        },
      ],
    },
    sayOptions: { burst: 20 },
  });
  registerDefaultInGameCommands(router, {
    manager,
    killstreaks: new KillstreakTracker({
      servers: [{ id: 'eu', name: 'Europe', killstreaks: { enabled: true, countBotKills: false } }],
    }),
    requestAdmin: {
      config: { servers: [{ id: 'eu', name: 'Europe' }] },
      resolveWebhookUrl: () => Promise.resolve(null),
    },
    link: { service, ...(options.privateDelivery === false ? {} : { sendPrivate }) },
    moderation: {
      config: { servers: [{ id: 'eu', name: 'Europe' }], banLimits: { enabled: false } },
      punishments: { recordPunishment, registerExpectedEcho: () => () => {} },
      getEchoAdmin: () => ({ source: 'unknown', name: 'RCON' }),
    },
  });
  const dispatch = (message: string) =>
    router.handleChatEvent({
      serverId: 'eu',
      serverName: 'Europe',
      event: {
        type: 'chat',
        playFabId: PLAYER,
        name: 'Player',
        channel: 'ALL',
        message,
        raw: `Chat: ${PLAYER}, Player, (ALL) ${message}`,
      },
    });
  return { dispatch, send, sendPrivate, service, issue, recordPunishment };
}

describe('default in-game command registration', () => {
  it.each(['kick', 'ban', 'mute', 'unban', 'unmute', 'kill'])(
    'routes %s through the shared moderation adapter',
    async (action) => {
      const h = harness();
      const duration = ['ban', 'mute'].includes(action) ? ' -d 5' : '';
      expect(await h.dispatch(`!${action} ${TARGET}${duration}`)).toMatchObject({
        status: 'handled',
        command: action,
      });
      expect(h.recordPunishment).toHaveBeenCalledWith(
        expect.objectContaining({ playerId: TARGET, type: action, serverId: 'eu' }),
      );
    },
  );
  it('retains live admin enforcement on registered moderation commands', async () => {
    const h = harness({ admin: false });
    expect(await h.dispatch(`!kick ${TARGET}`)).toMatchObject({ status: 'not_admin' });
    expect(h.recordPunishment).not.toHaveBeenCalled();
    expect(h.send.mock.calls.every(([, command]) => !command.startsWith('kick '))).toBe(true);
  });
  it.each(['timeleft', 'requestadmin', 'killstreak', 'topkillstreak'])(
    'dispatches %s through the real router',
    async (name) => {
      const h = harness();
      expect(await h.dispatch(`!${name}`)).toMatchObject({ status: 'handled', command: name });
      expect(h.send).toHaveBeenCalled();
    },
  );
  it('issues a code for the calling admin, delivers privately and redeems exactly once', async () => {
    const h = harness();
    expect(await h.dispatch('!link')).toMatchObject({ status: 'handled' });
    expect(h.issue).toHaveBeenCalledWith({
      playFabId: PLAYER,
      playerName: 'Player',
      serverId: 'eu',
    });
    expect(h.sendPrivate).toHaveBeenCalledWith('eu', PLAYER, expect.stringContaining(CODE));
    expect(h.send).not.toHaveBeenCalled();
    expect(
      await h.service.redeemVerificationCode({ code: CODE, discordId: '100000000000000001' }),
    ).toMatchObject({ link: { playFabId: PLAYER } });
    await expect(
      h.service.redeemVerificationCode({ code: CODE, discordId: '100000000000000001' }),
    ).rejects.toThrow();
  });
  it('does not create a code for a non-admin', async () => {
    const h = harness({ admin: false });
    expect(await h.dispatch('!link')).toMatchObject({ status: 'not_admin' });
    expect(h.issue).not.toHaveBeenCalled();
  });
  it('honors server allow-lists before creating a code', async () => {
    const h = harness({ enabled: [] });
    expect(await h.dispatch('!link')).toMatchObject({ status: 'disabled' });
    expect(h.issue).not.toHaveBeenCalled();
  });
  it('never issues a code without private delivery configured', async () => {
    const h = harness({ privateDelivery: false });
    await h.dispatch('!link');
    expect(h.issue).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledWith(
      'eu',
      expect.stringContaining('Private link-code delivery is unavailable'),
    );
  });
  it('rejects target arguments and throttles repeated code requests', async () => {
    const h = harness();
    await h.dispatch('!link BBBBCCCCDDDDEEEE');
    expect(h.issue).not.toHaveBeenCalled();
    expect(await h.dispatch('!link')).toMatchObject({ status: 'throttled' });
  });
  it('does not leak a code from private transport errors into public chat', async () => {
    const h = harness();
    h.sendPrivate.mockRejectedValue(new Error(`delivery failed for ${CODE}`));
    await h.dispatch('!link');
    expect(h.send).toHaveBeenCalledWith('eu', expect.stringContaining('Could not deliver'));
    expect(h.send.mock.calls.every(([, message]) => !message.includes(CODE))).toBe(true);
  });
});
