import { describe, expect, it } from 'vitest';
import { createPlayerLinkService } from '../features/identity/index.js';
import { createInMemoryPlayerLinkStore } from '../features/identity/fixtures/in-memory-store.js';
import { handleInGameLinkCommand } from './link-command.js';

const PLAYFAB_A = '8DB047B901A3A6D0';
const DISCORD_A = '100000000000000001';

describe('handleInGameLinkCommand', () => {
  it('issues a single-use verification code, sanitizes player name, and completes end-to-end bind', async () => {
    const service = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });

    const reply = await handleInGameLinkCommand(
      {
        playFabId: PLAYFAB_A.toLowerCase(),
        playerName: 'Fred\r\nAdmin\tOne',
        serverId: 'eu_1',
      },
      { service },
    );

    expect(reply.ok).toBe(true);
    expect(reply.playFabId).toBe(PLAYFAB_A);
    expect(reply.code).toBeDefined();
    expect(reply.expiresAt).toBeInstanceOf(Date);
    expect(reply.message).toContain(reply.code!);
    expect(reply.message).toContain('Fred Admin One');
    expect(reply.message).not.toMatch(/[\r\n\t]/);

    // Code issued in-game redeems cleanly via the service.
    const redeemed = await service.redeemVerificationCode({
      code: reply.code!,
      discordId: DISCORD_A,
      discordUsername: 'fred_admin',
    });
    expect(redeemed.link.playFabId).toBe(PLAYFAB_A);
    expect(redeemed.link.discordId).toBe(DISCORD_A);
    expect(redeemed.serverId).toBe('eu_1');
  });

  it('rejects Discord snowflakes passed as PlayFab IDs with a clean in-game error reply', async () => {
    const service = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });

    const reply = await handleInGameLinkCommand(
      {
        playFabId: DISCORD_A,
        playerName: 'Spoofed',
      },
      { service },
    );

    expect(reply.ok).toBe(false);
    expect(reply.errorCode).toBe('INVALID_PLAYFAB_ID');
    expect(reply.code).toBeUndefined();
    expect(reply.message).toContain('Could not generate a link code');
  });
});
