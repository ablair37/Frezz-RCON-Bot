import { describe, expect, it, vi } from 'vitest';
import { createPlayerLinkService } from '../../features/identity/index.js';
import { createInMemoryPlayerLinkStore } from '../../features/identity/fixtures/in-memory-store.js';
import { KillstreakTracker } from '../../features/killstreaks/index.js';
import { InGameCommandRouter } from '../router.js';
import { registerDefaultInGameCommands } from './defaults.js';
import type { InGameLinkOptions } from './link.js';

const PLAYER = 'AABBCCDDEEFF0011';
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
      Promise.resolve(command === 'getmatchduration' ? '45' : 'OK'),
    );
  const manager = { send, isLiveAdmin: () => options.admin ?? true };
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
  return { dispatch, send, sendPrivate, service, issue };
}

describe('default in-game command registration', () => {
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
