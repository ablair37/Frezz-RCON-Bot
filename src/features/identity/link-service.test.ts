import { describe, expect, it } from 'vitest';
import {
  createInMemoryPlayerLinkStore,
  type InMemoryPlayerLinkStore,
} from './fixtures/in-memory-store.js';
import {
  DEFAULT_LINK_CODE_TTL_MS,
  LinkServiceError,
  createPlayerLinkService,
  generateVerificationCode,
} from './link-service.js';

const PLAYFAB_A = '8DB047B901A3A6D0';
const PLAYFAB_B = '909275ECE8FEDDB';
const PLAYFAB_14 = 'A1B2C3D4E5F607';
const DISCORD_A = '100000000000000001';
const DISCORD_B = '100000000000000002';
const OWNER_ID = '100000000000000099';

async function fixtureWithTwoLinks() {
  const store = createInMemoryPlayerLinkStore();
  const now = new Date('2026-12-14T15:00:00Z');
  const service = createPlayerLinkService({ store, now: () => now });
  await service.bindAdmin({
    playFabId: PLAYFAB_A,
    discordId: DISCORD_A,
    discordUsername: 'AdminA',
    linkedBy: 'onboarding',
    linkedByDiscordId: OWNER_ID,
  });
  await service.bindAdmin({
    playFabId: PLAYFAB_B,
    discordId: DISCORD_B,
    discordUsername: 'AdminB',
    linkedBy: 'onboarding',
    linkedByDiscordId: OWNER_ID,
  });
  const pending = await service.createVerificationCode({ playFabId: PLAYFAB_A });
  return { store, service, pending };
}

async function expectTwoOriginalLinks(store: InMemoryPlayerLinkStore) {
  expect(await store.listLinks()).toHaveLength(2);
  expect(await store.findLinkByPlayFab(PLAYFAB_A)).toMatchObject({ discordId: DISCORD_A });
  expect(await store.findLinkByPlayFab(PLAYFAB_B)).toMatchObject({ discordId: DISCORD_B });
  expect(await store.findLinkByDiscord(DISCORD_A)).toMatchObject({ playFabId: PLAYFAB_A });
  expect(await store.findLinkByDiscord(DISCORD_B)).toMatchObject({ playFabId: PLAYFAB_B });
}

describe('generateVerificationCode', () => {
  it('generates formatted XXXX-XXXX uppercase codes from the unambiguous alphabet', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const code = generateVerificationCode();
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      expect(code).not.toMatch(/[ILOU]/);
      seen.add(code);
    }
    expect(seen.size).toBe(50);
  });
});

describe('PlayerLinkService', () => {
  it('creates a short-lived code, invalidates prior unused codes for the same PlayFab ID, and redeems it once', async () => {
    let clock = new Date('2026-12-14T12:00:00Z').getTime();
    const store = createInMemoryPlayerLinkStore();
    const service = createPlayerLinkService({
      store,
      now: () => new Date(clock),
    });

    const first = await service.createVerificationCode({
      playFabId: PLAYFAB_A.toLowerCase(),
      playerName: 'Chezz',
      serverId: 'eu_1',
    });
    expect(first.playFabId).toBe(PLAYFAB_A);
    expect(first.ttlMs).toBe(DEFAULT_LINK_CODE_TTL_MS);
    expect(first.expiresAt.getTime()).toBe(clock + DEFAULT_LINK_CODE_TTL_MS);

    // Generating a second code invalidates the first unused code.
    clock += 5_000;
    const second = await service.createVerificationCode({
      playFabId: PLAYFAB_A,
      playerName: 'Chezz',
      serverId: 'eu_1',
    });
    expect(second.code).not.toBe(first.code);
    await expect(
      service.redeemVerificationCode({ code: first.code, discordId: DISCORD_A }),
    ).rejects.toMatchObject({ code: 'CODE_NOT_FOUND' });

    // Lowercase / whitespace code input redeems cleanly.
    clock += 5_000;
    const redeemed = await service.redeemVerificationCode({
      code: `  ${second.code.toLowerCase()} `,
      discordId: DISCORD_A,
      discordUsername: 'Chezz#0001',
    });
    expect(redeemed.created).toBe(true);
    expect(redeemed.link.playFabId).toBe(PLAYFAB_A);
    expect(redeemed.link.discordId).toBe(DISCORD_A);
    expect(redeemed.link.discordUsername).toBe('Chezz#0001');
    expect(redeemed.link.discordUsernameKey).toBe('chezz#0001');
    expect(redeemed.link.linkedBy).toBe('self-verify');

    // Second redemption of the same code is rejected (single-use).
    await expect(
      service.redeemVerificationCode({ code: second.code, discordId: DISCORD_A }),
    ).rejects.toMatchObject({ code: 'CODE_ALREADY_USED' });
  });

  it('rejects expired verification codes and enforces atomic single-use under concurrent redemptions', async () => {
    let clock = new Date('2026-12-14T12:00:00Z').getTime();
    const store = createInMemoryPlayerLinkStore();
    const service = createPlayerLinkService({
      store,
      now: () => new Date(clock),
    });

    const expiring = await service.createVerificationCode({
      playFabId: PLAYFAB_14,
      ttlMs: 60_000,
    });
    clock += 60_000; // exact expiry boundary is expired
    await expect(
      service.redeemVerificationCode({ code: expiring.code, discordId: DISCORD_A }),
    ).rejects.toMatchObject({ code: 'CODE_EXPIRED' });

    // Concurrent race on a fresh code: exactly one caller succeeds, the other gets CODE_ALREADY_USED.
    const fresh = await service.createVerificationCode({ playFabId: PLAYFAB_B });
    const [r1, r2] = await Promise.allSettled([
      service.redeemVerificationCode({
        code: fresh.code,
        discordId: DISCORD_A,
        discordUsername: 'AdminOne',
      }),
      service.redeemVerificationCode({
        code: fresh.code,
        discordId: DISCORD_B,
        discordUsername: 'AdminTwo',
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(LinkServiceError);
    expect(((rejected[0] as PromiseRejectedResult).reason as LinkServiceError).code).toBe(
      'CODE_ALREADY_USED',
    );
  });

  it('retries code generation on unique code collision and fails after max retries', async () => {
    const store = createInMemoryPlayerLinkStore();
    let calls = 0;
    const service = createPlayerLinkService({
      store,
      generateCode: () => {
        calls += 1;
        return calls <= 2 ? 'AAAA-BBBB' : 'CCCC-DDDD';
      },
    });

    await service.createVerificationCode({ playFabId: PLAYFAB_A });
    const second = await service.createVerificationCode({ playFabId: PLAYFAB_B });
    expect(second.code).toBe('CCCC-DDDD');

    const alwaysColliding = createPlayerLinkService({
      store,
      generateCode: () => 'AAAA-BBBB',
    });
    await expect(
      alwaysColliding.createVerificationCode({ playFabId: PLAYFAB_14 }),
    ).rejects.toMatchObject({ code: 'CODE_GENERATION_FAILED' });
  });

  it('rejects Discord snowflakes in playFabId and malformed IDs/TTLs across all methods', async () => {
    const service = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });

    await expect(service.createVerificationCode({ playFabId: DISCORD_A })).rejects.toMatchObject({
      code: 'INVALID_PLAYFAB_ID',
    });

    await expect(
      service.createVerificationCode({ playFabId: PLAYFAB_A, ttlMs: 1_000 }),
    ).rejects.toMatchObject({ code: 'INVALID_TTL' });

    await expect(
      service.bindAdmin({ playFabId: DISCORD_A, discordId: DISCORD_B }),
    ).rejects.toMatchObject({ code: 'INVALID_PLAYFAB_ID' });

    await expect(
      service.bindAdmin({ playFabId: PLAYFAB_A, discordId: PLAYFAB_A }),
    ).rejects.toMatchObject({ code: 'INVALID_DISCORD_ID' });

    await expect(
      service.redeemVerificationCode({ code: 'short', discordId: DISCORD_A }),
    ).rejects.toMatchObject({ code: 'INVALID_CODE' });
  });

  it('detects PlayFab and Discord conflicts on self-verify and restores code usability on conflict', async () => {
    const store = createInMemoryPlayerLinkStore();
    const service = createPlayerLinkService({ store });

    await service.bindAdmin({
      playFabId: PLAYFAB_A,
      discordId: DISCORD_A,
      discordUsername: 'AdminA',
      linkedBy: 'onboarding',
      linkedByDiscordId: OWNER_ID,
    });

    // Someone else tries to redeem a code for PLAYFAB_A using DISCORD_B -> PLAYFAB_CONFLICT
    // without leaking the existing owner's Discord ID.
    const codeA = await service.createVerificationCode({ playFabId: PLAYFAB_A });
    const conflictErr = await service
      .redeemVerificationCode({ code: codeA.code, discordId: DISCORD_B })
      .catch((err: unknown) => err);
    expect(conflictErr).toBeInstanceOf(LinkServiceError);
    expect((conflictErr as LinkServiceError).code).toBe('PLAYFAB_CONFLICT');
    expect((conflictErr as LinkServiceError).message).not.toContain(DISCORD_A);

    // Code was unconsumed on conflict, so DISCORD_A (owner of PLAYFAB_A) can still redeem/refresh it.
    const refreshed = await service.redeemVerificationCode({
      code: codeA.code,
      discordId: DISCORD_A,
      discordUsername: 'AdminARenamed',
    });
    expect(refreshed.created).toBe(false);
    expect(refreshed.link.discordUsername).toBe('AdminARenamed');

    // DISCORD_A tries to redeem a code for PLAYFAB_B -> DISCORD_CONFLICT.
    const codeB = await service.createVerificationCode({ playFabId: PLAYFAB_B });
    await expect(
      service.redeemVerificationCode({ code: codeB.code, discordId: DISCORD_A }),
    ).rejects.toMatchObject({ code: 'DISCORD_CONFLICT' });
  });

  it('supports owner/senior-admin onboarding bind, force-rebind, unlink, username lookup, list, and refresh', async () => {
    let clock = new Date('2026-12-14T15:00:00Z').getTime();
    const store = createInMemoryPlayerLinkStore();
    const service = createPlayerLinkService({
      store,
      now: () => new Date(clock),
    });

    // Create a pending self-verify code that should be cleaned up when direct onboarding bind runs.
    const pending = await service.createVerificationCode({ playFabId: PLAYFAB_A });

    const boundA = await service.bindAdmin({
      playFabId: PLAYFAB_A.toLowerCase(),
      discordId: DISCORD_A,
      discordUsername: 'AdamAdmin',
      linkedBy: 'onboarding',
      linkedByDiscordId: OWNER_ID,
    });
    expect(boundA.created).toBe(true);
    expect(boundA.replacedLinks).toEqual([]);
    expect(boundA.link.playFabId).toBe(PLAYFAB_A);
    expect(boundA.link.linkedBy).toBe('onboarding');
    expect(boundA.link.linkedByDiscordId).toBe(OWNER_ID);
    expect(await store.findCode(pending.code)).toBeNull();

    // Case-insensitive & leading-@ username lookup.
    expect(await service.findByDiscordUsername('  @adamadmin ')).toHaveLength(1);
    expect((await service.findByPlayFab(PLAYFAB_A.toLowerCase()))?.discordId).toBe(DISCORD_A);
    expect((await service.findByDiscord(DISCORD_A))?.playFabId).toBe(PLAYFAB_A);

    // Refresh cached Discord username.
    clock += 10_000;
    const updated = await service.refreshDiscordUsername(DISCORD_A, 'AdamNewHandle');
    expect(updated?.discordUsername).toBe('AdamNewHandle');
    expect(updated?.discordUsernameKey).toBe('adamnewhandle');
    expect(await service.findByDiscordUsername('AdamAdmin')).toEqual([]);
    expect(await service.findByDiscordUsername('adamnewhandle')).toHaveLength(1);

    // Conflict without force fails.
    await expect(
      service.bindAdmin({
        playFabId: PLAYFAB_A,
        discordId: DISCORD_B,
        linkedBy: 'admin',
        linkedByDiscordId: OWNER_ID,
      }),
    ).rejects.toMatchObject({ code: 'PLAYFAB_CONFLICT' });

    // Bind B separately, then force-rebind PLAYFAB_A <-> DISCORD_B replacing both prior links.
    clock += 10_000;
    await service.bindAdmin({
      playFabId: PLAYFAB_B,
      discordId: DISCORD_B,
      discordUsername: 'ChezzMod',
      linkedBy: 'onboarding',
      linkedByDiscordId: OWNER_ID,
    });
    expect(await service.listLinks()).toHaveLength(2);

    clock += 10_000;
    const forced = await service.bindAdmin({
      playFabId: PLAYFAB_A,
      discordId: DISCORD_B,
      discordUsername: 'ChezzMod',
      linkedBy: 'admin',
      linkedByDiscordId: OWNER_ID,
      force: true,
    });
    expect(forced.created).toBe(true);
    expect(forced.replacedLinks).toHaveLength(2);
    expect(forced.replacedLinks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ playFabId: PLAYFAB_A, discordId: DISCORD_A }),
        expect.objectContaining({ playFabId: PLAYFAB_B, discordId: DISCORD_B }),
      ]),
    );
    expect(await service.findByDiscord(DISCORD_A)).toBeNull();
    expect(await service.findByPlayFab(PLAYFAB_B)).toBeNull();
    expect((await service.findByPlayFab(PLAYFAB_A))?.discordId).toBe(DISCORD_B);

    // Unlink by PlayFab and by Discord (including idempotent miss).
    const unlinked = await service.unlinkByPlayFab(PLAYFAB_A);
    expect(unlinked.unlinked).toBe(true);
    expect(unlinked.link?.discordId).toBe(DISCORD_B);
    expect(await service.unlinkByPlayFab(PLAYFAB_A)).toEqual({ unlinked: false });
    expect(await service.unlinkByDiscord(DISCORD_B)).toEqual({ unlinked: false });
  });

  const failureStages: {
    stage: string;
    inject: (store: InMemoryPlayerLinkStore) => void;
    message: string;
  }[] = [
    {
      stage: 'a conflict read',
      inject: (store) => store.failNext('findLinkByDiscord', new Error('read failed')),
      message: 'read failed',
    },
    {
      stage: 'the first deletion',
      inject: (store) => store.failNext('deleteExactLink', new Error('first delete failed')),
      message: 'first delete failed',
    },
    {
      stage: 'the second deletion',
      inject: (store) => store.failAfter('deleteExactLink', 1, new Error('second delete failed')),
      message: 'second delete failed',
    },
    {
      stage: 'the replacement upsert',
      inject: (store) => store.failNext('upsertLink', new Error('upsert failed')),
      message: 'upsert failed',
    },
    {
      stage: 'unused code cleanup',
      inject: (store) => store.failNext('deleteUnusedCodesForPlayFab', new Error('cleanup failed')),
      message: 'cleanup failed',
    },
  ];

  it.each(failureStages)(
    'rolls back the forced replacement when $stage fails',
    async ({ inject, message }) => {
      const { store, service, pending } = await fixtureWithTwoLinks();
      inject(store);

      await expect(
        service.bindAdmin({
          playFabId: PLAYFAB_A,
          discordId: DISCORD_B,
          linkedBy: 'admin',
          force: true,
        }),
      ).rejects.toThrow(message);

      await expectTwoOriginalLinks(store);
      expect(await store.findCode(pending.code)).not.toBeNull();
    },
  );

  it('serializes concurrent force and self-verify attempts without losing uniqueness', async () => {
    const { store, service } = await fixtureWithTwoLinks();
    const codeForB = await service.createVerificationCode({ playFabId: PLAYFAB_B });

    const [forced, verified] = await Promise.allSettled([
      service.bindAdmin({
        playFabId: PLAYFAB_A,
        discordId: DISCORD_B,
        linkedBy: 'admin',
        force: true,
      }),
      service.redeemVerificationCode({
        code: codeForB.code,
        discordId: DISCORD_A,
        discordUsername: 'AdminA',
      }),
    ]);

    expect(forced.status).toBe('fulfilled');
    expect(verified.status).toBe('fulfilled');
    const links = await store.listLinks();
    expect(links).toHaveLength(2);
    expect(new Set(links.map((link) => link.playFabId)).size).toBe(2);
    expect(new Set(links.map((link) => link.discordId)).size).toBe(2);
    expect(links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ playFabId: PLAYFAB_A, discordId: DISCORD_B }),
        expect.objectContaining({ playFabId: PLAYFAB_B, discordId: DISCORD_A }),
      ]),
    );
  });

  it('serializes concurrent forced replacements and keeps both mappings unique', async () => {
    const { store, service } = await fixtureWithTwoLinks();

    const results = await Promise.allSettled([
      service.bindAdmin({
        playFabId: PLAYFAB_A,
        discordId: DISCORD_B,
        linkedBy: 'admin',
        force: true,
      }),
      service.bindAdmin({
        playFabId: PLAYFAB_B,
        discordId: DISCORD_A,
        linkedBy: 'admin',
        force: true,
      }),
    ]);

    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    const links = await store.listLinks();
    expect(links).toHaveLength(2);
    expect(new Set(links.map((link) => link.playFabId)).size).toBe(2);
    expect(new Set(links.map((link) => link.discordId)).size).toBe(2);
    expect(links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ playFabId: PLAYFAB_A, discordId: DISCORD_B }),
        expect.objectContaining({ playFabId: PLAYFAB_B, discordId: DISCORD_A }),
      ]),
    );
  });
});
