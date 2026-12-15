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
    expect(reply.message).not.toMatch(/\p{Cc}/u);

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

  it('strips NUL, ESC, DEL, and other C0/C1 control characters from player names', async () => {
    const service = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });

    const reply = await handleInGameLinkCommand(
      {
        playFabId: PLAYFAB_A,
        playerName: 'Fred\u0000Admin\u001b[31m\u0007\u007f\u009bTest',
        serverId: 'eu_1',
      },
      { service },
    );

    expect(reply.ok).toBe(true);
    expect(reply.message).not.toContain('\u0000');
    expect(reply.message).not.toContain('\u001b');
    expect(reply.message).not.toMatch(/\p{Cc}/u);
    expect(reply.message).toContain('Fred Admin [31m Test, your Discord link code is ');

    // A name made exclusively of control characters falls back cleanly to "Your Discord link code...".
    const controlOnly = await handleInGameLinkCommand(
      {
        playFabId: PLAYFAB_A,
        playerName: '\u0000\u001b\r\n\t\u007f',
      },
      { service },
    );

    expect(controlOnly.ok).toBe(true);
    expect(controlOnly.message).toMatch(/^Your Discord link code is /);
    expect(controlOnly.message).not.toMatch(/\p{Cc}/u);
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
