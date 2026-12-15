import { describe, expect, it } from 'vitest';
import type { AdminIdentity, PunishmentType } from '../../db/index.js';
import { createAdminIdentityService } from './admin-identity-service.js';
import {
  AdminIdentityError,
  parseUtcDateKey,
  toUtcDateKey,
  type AdminActionRecord,
  type AdminIdentityService,
  type PunishmentRecord,
} from './admin-identity-types.js';
import {
  createInMemoryAdminAuditStore,
  type InMemoryAdminAuditStore,
} from './fixtures/in-memory-admin-audit-store.js';
import {
  createInMemoryPlayerLinkStore,
  type InMemoryPlayerLinkStore,
} from './fixtures/in-memory-store.js';
import { createPlayerLinkService, type PlayerLinkService } from './link-service.js';

const PLAYFAB_ADMIN = '8DB047B901A3A6D0';
const PLAYFAB_ADMIN_2 = 'A1B2C3D4E5F60718';
const PLAYFAB_PLAYER = '909275ECE8FEDDB';
const DISCORD_ADMIN = '100000000000000001';
const DISCORD_ADMIN_2 = '100000000000000002';
const OWNER_DISCORD = '100000000000000099';
const DAY1 = new Date('2026-12-14T10:00:00.000Z');
const DAY1_KEY = '2026-12-14';
const DAY2 = new Date('2026-12-15T10:00:00.000Z');
const DAY2_KEY = '2026-12-15';

interface Harness {
  service: AdminIdentityService;
  linkService: PlayerLinkService;
  linkStore: InMemoryPlayerLinkStore;
  auditStore: InMemoryAdminAuditStore;
}

function createHarness(initial?: {
  punishments?: readonly PunishmentRecord[];
  adminActions?: readonly AdminActionRecord[];
}): Harness {
  const clock = new Date('2026-12-14T12:00:00.000Z');
  const linkStore = createInMemoryPlayerLinkStore();
  const linkService = createPlayerLinkService({
    store: linkStore,
    now: () => new Date(clock.getTime()),
    generateCode: () => 'ABCD-EFGH',
  });
  const auditStore = createInMemoryAdminAuditStore(initial);
  const service = createAdminIdentityService({ linkService, auditStore });
  return { service, linkService, linkStore, auditStore };
}

function makePunishment(
  input: Pick<PunishmentRecord, 'id' | 'serverId' | 'type' | 'admin' | 'date'> &
    Partial<PunishmentRecord>,
): PunishmentRecord {
  return {
    playFabId: PLAYFAB_PLAYER,
    ...input,
  };
}

function makeAction(
  input: Pick<
    AdminActionRecord,
    'id' | 'serverId' | 'adminKey' | 'adminName' | 'command' | 'date'
  > &
    Partial<AdminActionRecord>,
): AdminActionRecord {
  return {
    count: 1,
    ...input,
  };
}

async function expectIdentityError(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(AdminIdentityError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe('AdminIdentityService resolution', () => {
  it('resolves linked and unlinked identities by Discord ID, PlayFab ID, and cached username', async () => {
    const { service, linkService } = createHarness();
    await linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN.toLowerCase(),
      discordId: DISCORD_ADMIN,
      discordUsername: 'Chezz#0001',
      linkedBy: 'onboarding',
      linkedByDiscordId: OWNER_DISCORD,
    });

    const byDiscord = await service.resolveIdentity({ discordId: DISCORD_ADMIN });
    expect(byDiscord).toEqual({
      canonicalKey: `playfab:${PLAYFAB_ADMIN}`,
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'Chezz#0001',
      displayName: 'Chezz#0001',
    });

    const byPlayFab = await service.resolveIdentity({
      playFabId: PLAYFAB_ADMIN.toLowerCase(),
    });
    expect(byPlayFab).toEqual(byDiscord);

    const byUsername = await service.resolveIdentity({ discordUsername: '@CHEZZ#0001' });
    expect(byUsername).toEqual(byDiscord);

    const unlinkedDiscord = await service.resolveIdentity({ discordId: DISCORD_ADMIN_2 });
    expect(unlinkedDiscord).toEqual({
      canonicalKey: `discord:${DISCORD_ADMIN_2}`,
      discordId: DISCORD_ADMIN_2,
      displayName: DISCORD_ADMIN_2,
    });

    const unlinkedPlayFab = await service.resolveIdentity({
      playFabId: PLAYFAB_ADMIN_2.toLowerCase(),
    });
    expect(unlinkedPlayFab).toEqual({
      canonicalKey: `playfab:${PLAYFAB_ADMIN_2}`,
      playFabId: PLAYFAB_ADMIN_2,
      displayName: PLAYFAB_ADMIN_2,
    });

    await expect(service.resolveIdentity({ discordUsername: 'Nobody#0001' })).resolves.toBeNull();
  });

  it('rejects snowflakes in PlayFab fields, invalid IDs, conflicts, and ambiguous usernames', async () => {
    const { service, linkService } = createHarness();
    await linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'Shared#0001',
      linkedBy: 'self-verify',
    });
    await linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN_2,
      discordId: DISCORD_ADMIN_2,
      discordUsername: 'Shared#0001',
      linkedBy: 'self-verify',
    });

    await expectIdentityError(
      service.resolveIdentity({ playFabId: DISCORD_ADMIN }),
      'INVALID_PLAYFAB_ID',
    );
    await expectIdentityError(
      service.resolveIdentity({ discordId: 'not-a-snowflake' }),
      'INVALID_DISCORD_ID',
    );
    await expectIdentityError(
      service.resolveIdentity({ discordId: DISCORD_ADMIN_2, playFabId: PLAYFAB_ADMIN }),
      'IDENTITY_CONFLICT',
    );
    await expectIdentityError(
      service.resolveIdentity({ discordUsername: 'shared#0001' }),
      'AMBIGUOUS_DISCORD_USERNAME',
    );
  });

  it('rejects explicit IDs paired with a mismatched cached Discord username', async () => {
    const { service, linkService } = createHarness();
    await linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'Alpha#0001',
      linkedBy: 'onboarding',
    });
    await linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN_2,
      discordId: DISCORD_ADMIN_2,
      discordUsername: 'Beta#0001',
      linkedBy: 'onboarding',
    });

    await expectIdentityError(
      service.resolveIdentity({ discordId: DISCORD_ADMIN, discordUsername: 'Beta#0001' }),
      'IDENTITY_CONFLICT',
    );
    await expectIdentityError(
      service.resolveIdentity({
        playFabId: PLAYFAB_ADMIN_2,
        discordUsername: 'Alpha#0001',
      }),
      'IDENTITY_CONFLICT',
    );
  });

  it('rejects impossible UTC calendar date keys', () => {
    expect(toUtcDateKey(parseUtcDateKey('2026-02-28'))).toBe('2026-02-28');
    expect(parseUtcDateKey('2024-02-29').toISOString()).toBe('2024-02-29T00:00:00.000Z');
    expect(() => parseUtcDateKey('2026-02-31')).toThrow(AdminIdentityError);
    expect(() => parseUtcDateKey('2026-02-31')).toThrow(/Invalid UTC date key/);
  });
});

describe('AdminIdentityService attribution enrichment', () => {
  it('enriches Discord, in-game, and console attribution with both IDs while preserving source', async () => {
    const { service, linkService } = createHarness();
    await linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'ModUser',
      linkedBy: 'onboarding',
    });

    const discordAction = await service.enrichAttribution({
      discordId: DISCORD_ADMIN,
      source: 'discord',
      displayName: 'Discord Mod',
    });
    expect(discordAction).toEqual({
      source: 'discord',
      name: 'Discord Mod',
      discordId: DISCORD_ADMIN,
      playFabId: PLAYFAB_ADMIN,
      canonicalKey: `playfab:${PLAYFAB_ADMIN}`,
      discordUsername: 'ModUser',
    });

    const ingameAction = await service.enrichAttribution({
      playFabId: PLAYFAB_ADMIN.toLowerCase(),
      source: 'ingame',
      displayName: 'In-game Mod',
    });
    expect(ingameAction).toEqual({
      source: 'ingame',
      name: 'In-game Mod',
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      canonicalKey: `playfab:${PLAYFAB_ADMIN}`,
      discordUsername: 'ModUser',
    });

    const consoleAction = await service.enrichAttribution({
      playFabId: PLAYFAB_ADMIN.toLowerCase(),
      source: 'console',
    });
    expect(consoleAction).toMatchObject({
      source: 'console',
      name: 'ModUser',
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      canonicalKey: `playfab:${PLAYFAB_ADMIN}`,
    });

    const unlinkedDiscord = await service.enrichAttribution({
      discordId: DISCORD_ADMIN_2,
      source: 'discord',
      displayName: 'Unlinked Discord',
    });
    expect(unlinkedDiscord).toEqual({
      source: 'discord',
      name: 'Unlinked Discord',
      discordId: DISCORD_ADMIN_2,
      canonicalKey: `discord:${DISCORD_ADMIN_2}`,
    });
    expect('playFabId' in unlinkedDiscord).toBe(false);

    const unlinkedPlayFab = await service.enrichAttribution({
      playFabId: PLAYFAB_ADMIN_2.toLowerCase(),
      source: 'ingame',
      displayName: 'Unlinked Console',
    });
    expect(unlinkedPlayFab).toEqual({
      source: 'ingame',
      name: 'Unlinked Console',
      playFabId: PLAYFAB_ADMIN_2,
      canonicalKey: `playfab:${PLAYFAB_ADMIN_2}`,
    });
    expect('discordId' in unlinkedPlayFab).toBe(false);
  });

  it('enforces source identifier requirements and system/automod attribution without IDs', async () => {
    const { service } = createHarness();

    const automod = await service.enrichAttribution({ source: 'automod' });
    expect(automod).toEqual({
      source: 'automod',
      name: 'AutoMod',
      canonicalKey: 'automod:automod',
    });

    const system = await service.enrichAttribution({ source: 'system' });
    expect(system).toEqual({
      source: 'system',
      name: 'system',
      canonicalKey: 'system:system',
    });

    await expectIdentityError(
      service.enrichAttribution({ source: 'discord', playFabId: PLAYFAB_ADMIN_2 }),
      'MISSING_DISCORD_ID',
    );
    await expectIdentityError(
      service.enrichAttribution({ source: 'ingame', discordId: DISCORD_ADMIN_2 }),
      'MISSING_PLAYFAB_ID',
    );
    await expectIdentityError(
      service.enrichAttribution({ source: 'console', playFabId: DISCORD_ADMIN }),
      'INVALID_PLAYFAB_ID',
    );
  });
});

describe('AdminIdentityService unified history', () => {
  function historyStore(): InMemoryAdminAuditStore {
    return createInMemoryAdminAuditStore({
      punishments: [
        makePunishment({
          id: 'p1',
          legacyId: 'legacy-1',
          serverId: 'eu_1',
          type: 'ban',
          admin: { source: 'discord', name: 'ModDisc', discordId: DISCORD_ADMIN },
          date: new Date('2026-12-10T10:00:00.000Z'),
        }),
        makePunishment({
          id: 'p1-dup',
          legacyId: 'legacy-1',
          serverId: 'eu_1',
          type: 'ban',
          admin: { source: 'discord', name: 'ModDisc', discordId: DISCORD_ADMIN },
          date: new Date('2026-12-10T10:00:00.000Z'),
        }),
        makePunishment({
          id: 'p2',
          serverId: 'eu_1',
          type: 'unban',
          admin: { source: 'console', name: 'ModConsole', playFabId: PLAYFAB_ADMIN },
          date: new Date('2026-12-11T10:00:00.000Z'),
        }),
        makePunishment({
          id: 'p3',
          serverId: 'eu_2',
          type: 'mute',
          admin: {
            source: 'discord',
            name: 'ModDisc',
            discordId: DISCORD_ADMIN,
            playFabId: PLAYFAB_ADMIN,
          },
          date: new Date('2026-12-12T10:00:00.000Z'),
        }),
        makePunishment({
          id: 'p4',
          serverId: 'eu_1',
          type: 'ban',
          admin: {
            source: 'discord',
            name: 'Other',
            discordId: DISCORD_ADMIN_2,
            playFabId: PLAYFAB_ADMIN_2,
          },
          date: new Date('2026-12-12T11:00:00.000Z'),
        }),
      ],
      adminActions: [
        makeAction({
          id: 'a1',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          command: 'rcon',
          date: '2026-12-12',
          count: 2,
        }),
        makeAction({
          id: 'a1',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          command: 'rcon',
          date: '2026-12-12',
          count: 2,
        }),
        makeAction({
          id: 'a2',
          serverId: 'eu_2',
          adminKey: `playfab:${PLAYFAB_ADMIN}`,
          adminName: 'ModConsole',
          playFabId: PLAYFAB_ADMIN,
          source: 'console',
          command: 'kill',
          date: '2026-12-11',
          count: 1,
        }),
        makeAction({
          id: 'a3',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN_2}`,
          adminName: 'Other',
          discordId: DISCORD_ADMIN_2,
          command: 'rcon',
          date: '2026-12-12',
          count: 1,
        }),
      ],
    });
  }

  it('merges pre-link and post-link Discord + console records across both models without splitting admins', async () => {
    const auditStore = historyStore();
    const linkStore = createInMemoryPlayerLinkStore();
    const linkService = createPlayerLinkService({ store: linkStore });
    const service = createAdminIdentityService({ linkService, auditStore });

    // Before linking, Discord and console identities are separate.
    const beforeDiscord = await service.getAdminHistory({ discordId: DISCORD_ADMIN });
    expect(beforeDiscord.entries.map((entry) => entry.id)).toEqual(['p3', 'a1', 'p1']);
    const beforeConsole = await service.getAdminHistory({ playFabId: PLAYFAB_ADMIN });
    expect(beforeConsole.entries.map((entry) => entry.id)).toEqual(['p3', 'p2', 'a2']);

    await linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'ModDisc',
      linkedBy: 'onboarding',
    });

    const expectedIds = ['p3', 'a1', 'p2', 'a2', 'p1'];
    for (const query of [
      { discordId: DISCORD_ADMIN },
      { playFabId: PLAYFAB_ADMIN.toLowerCase() },
      { discordUsername: 'moddisc' },
    ]) {
      const history = await service.getAdminHistory(query);
      expect(history.identity?.canonicalKey).toBe(`playfab:${PLAYFAB_ADMIN}`);
      expect(history.entries.map((entry) => entry.id)).toEqual(expectedIds);
      expect(history.total).toBe(5);
      expect(history.hasMore).toBe(false);
      expect(history.aliases.playFabIds).toEqual([PLAYFAB_ADMIN]);
      expect(history.aliases.discordIds).toEqual([DISCORD_ADMIN]);

      const byId = new Map(history.entries.map((entry) => [entry.id, entry]));
      expect(byId.get('p1')?.source).toBe('discord');
      expect(byId.get('p2')?.source).toBe('console');
      expect(byId.get('p3')?.source).toBe('discord');
      expect(byId.get('a1')?.source).toBe('discord');
      expect(byId.get('a2')?.source).toBe('console');
      // Historical entries are enriched with the resolved link on both IDs.
      expect(byId.get('p1')?.admin).toEqual({
        source: 'discord',
        name: 'ModDisc',
        discordId: DISCORD_ADMIN,
        playFabId: PLAYFAB_ADMIN,
      });
      expect(byId.get('p2')?.admin).toEqual({
        source: 'console',
        name: 'ModConsole',
        discordId: DISCORD_ADMIN,
        playFabId: PLAYFAB_ADMIN,
      });
      expect(byId.get('a2')?.count).toBe(1);
      expect(byId.get('a2')?.kind).toBe('admin_action');
    }

    const other = await service.getAdminHistory({ discordId: DISCORD_ADMIN_2 });
    expect(other.entries.map((entry) => entry.id)).toEqual(['p4', 'a3']);
  });

  it('filters by exact command type, server, date range, and paginates with cursors', async () => {
    const auditStore = historyStore();
    const linkService = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });
    await linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'ModDisc',
      linkedBy: 'onboarding',
    });
    const service = createAdminIdentityService({ linkService, auditStore });

    const exactBan = await service.getAdminHistory({ discordId: DISCORD_ADMIN, type: 'ban' });
    expect(exactBan.entries.map((entry) => entry.id)).toEqual(['p1']);
    expect(exactBan.entries[0]?.punishmentType).toBe('ban');

    const exactUnban = await service.getAdminHistory({
      discordId: DISCORD_ADMIN,
      type: 'UNBAN',
    });
    expect(exactUnban.entries.map((entry) => entry.id)).toEqual(['p2']);

    const serverFiltered = await service.getAdminHistory({
      discordId: DISCORD_ADMIN,
      serverId: 'eu_2',
    });
    expect(serverFiltered.entries.map((entry) => entry.id)).toEqual(['p3', 'a2']);

    const dateFiltered = await service.getAdminHistory({
      discordId: DISCORD_ADMIN,
      from: new Date('2026-12-11T00:00:00.000Z'),
      to: new Date('2026-12-11T23:59:59.000Z'),
    });
    expect(dateFiltered.entries.map((entry) => entry.id)).toEqual(['p2', 'a2']);

    const full = await service.getAdminHistory({ discordId: DISCORD_ADMIN });
    const allIds = full.entries.map((entry) => entry.id);
    expect(allIds).toEqual(['p3', 'a1', 'p2', 'a2', 'p1']);

    const page1 = await service.getAdminHistory({ discordId: DISCORD_ADMIN, limit: 2 });
    expect(page1.entries.map((entry) => entry.id)).toEqual(['p3', 'a1']);
    expect(page1.hasMore).toBe(true);
    expect(page1.total).toBe(5);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await service.getAdminHistory({
      discordId: DISCORD_ADMIN,
      limit: 2,
      ...(page1.nextCursor !== undefined ? { cursor: page1.nextCursor } : {}),
    });
    expect(page2.entries.map((entry) => entry.id)).toEqual(['p2', 'a2']);
    expect(page2.hasMore).toBe(true);
    expect(page2.nextCursor).toBeDefined();

    const page3 = await service.getAdminHistory({
      discordId: DISCORD_ADMIN,
      limit: 2,
      ...(page2.nextCursor !== undefined ? { cursor: page2.nextCursor } : {}),
    });
    expect(page3.entries.map((entry) => entry.id)).toEqual(['p1']);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextCursor).toBeUndefined();

    await expectIdentityError(
      service.getAdminHistory({ discordId: DISCORD_ADMIN, cursor: 'not-a-cursor' }),
      'INVALID_CURSOR',
    );
    await expectIdentityError(
      service.getAdminHistory({ discordId: DISCORD_ADMIN, limit: 0 }),
      'INVALID_LIMIT',
    );
  });
});

describe('AdminIdentityService audit aggregation', () => {
  function auditFixtures(): {
    punishments: PunishmentRecord[];
    adminActions: AdminActionRecord[];
  } {
    const linkedDiscord: AdminIdentity = {
      source: 'discord',
      name: 'ModDisc',
      discordId: DISCORD_ADMIN,
    };
    const linkedConsole: AdminIdentity = {
      source: 'console',
      name: 'ModConsole',
      playFabId: PLAYFAB_ADMIN,
    };
    const otherAdmin: AdminIdentity = {
      source: 'discord',
      name: 'Other',
      discordId: DISCORD_ADMIN_2,
      playFabId: PLAYFAB_ADMIN_2,
    };
    const punishment = (
      id: string,
      type: PunishmentType,
      admin: AdminIdentity,
      serverId: string,
      date: Date,
    ): PunishmentRecord => makePunishment({ id, type, admin, serverId, date });

    return {
      punishments: [
        punishment('p1', 'ban', linkedDiscord, 'eu_1', DAY1),
        punishment('p2', 'ban', linkedConsole, 'eu_1', DAY1),
        punishment('p3', 'unban', linkedDiscord, 'eu_1', DAY1),
        punishment('p4', 'mute', linkedDiscord, 'eu_1', DAY1),
        punishment('p5', 'unmute', linkedConsole, 'eu_1', DAY1),
        punishment('p6', 'globalban', linkedConsole, 'GLOBAL', DAY2),
        punishment('p7', 'ban', otherAdmin, 'eu_1', DAY1),
      ],
      adminActions: [
        makeAction({
          id: 'mirror-ban-linked',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          command: 'ban',
          date: DAY1_KEY,
          count: 10,
        }),
        makeAction({
          id: 'rcon-discord',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          command: 'rcon',
          date: DAY1_KEY,
          count: 3,
        }),
        makeAction({
          id: 'rcon-playfab',
          serverId: 'eu_1',
          adminKey: `playfab:${PLAYFAB_ADMIN}`,
          adminName: 'ModConsole',
          playFabId: PLAYFAB_ADMIN,
          source: 'console',
          command: 'rcon',
          date: DAY1_KEY,
          count: 1,
        }),
        makeAction({
          id: 'mirror-ban-other',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN_2}`,
          adminName: 'Other',
          discordId: DISCORD_ADMIN_2,
          command: 'ban',
          date: DAY1_KEY,
          count: 5,
        }),
        makeAction({
          id: 'report-console',
          serverId: 'eu_2',
          adminKey: `playfab:${PLAYFAB_ADMIN}`,
          adminName: 'ModConsole',
          playFabId: PLAYFAB_ADMIN,
          source: 'console',
          command: 'report',
          date: DAY2_KEY,
          count: 2,
        }),
      ],
    };
  }

  async function createAuditHarness(): Promise<Harness> {
    const harness = createHarness(auditFixtures());
    await harness.linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'ModName',
      linkedBy: 'onboarding',
    });
    return harness;
  }

  it('counts exact commands from canonical records and groups linked sources under one admin', async () => {
    const { service } = await createAuditHarness();
    const result = await service.aggregateAdminAudit();

    expect(result.totals.count).toBe(13);
    expect(result.totals.byCommand).toEqual({
      ban: 3,
      unban: 1,
      mute: 1,
      unmute: 1,
      globalban: 1,
      rcon: 4,
      report: 2,
    });
    expect(result.totals.byAdmin).toEqual({
      [`playfab:${PLAYFAB_ADMIN}`]: 12,
      [`playfab:${PLAYFAB_ADMIN_2}`]: 1,
    });
    expect(result.totals.byServer).toEqual({
      eu_1: 10,
      GLOBAL: 1,
      eu_2: 2,
    });
    expect(result.totals.byDate).toEqual({
      [DAY1_KEY]: 10,
      [DAY2_KEY]: 3,
    });

    const sumBuckets = result.buckets.reduce((sum, bucket) => sum + bucket.count, 0);
    expect(sumBuckets).toBe(result.totals.count);

    const findBucket = (predicate: (bucket: (typeof result.buckets)[number]) => boolean) =>
      result.buckets.find(predicate);

    expect(
      findBucket(
        (bucket) =>
          bucket.admin === `playfab:${PLAYFAB_ADMIN}` &&
          bucket.serverId === 'eu_1' &&
          bucket.command === 'ban' &&
          bucket.date === DAY1_KEY,
      )?.count,
    ).toBe(2);
    expect(
      findBucket(
        (bucket) =>
          bucket.admin === `playfab:${PLAYFAB_ADMIN}` &&
          bucket.serverId === 'eu_1' &&
          bucket.command === 'rcon' &&
          bucket.date === DAY1_KEY,
      )?.count,
    ).toBe(4);
    expect(
      findBucket(
        (bucket) =>
          bucket.admin === `playfab:${PLAYFAB_ADMIN}` &&
          bucket.serverId === 'GLOBAL' &&
          bucket.command === 'globalban',
      )?.count,
    ).toBe(1);
    // No bucket splits the linked admin into a separate Discord identity.
    expect(result.buckets.some((bucket) => bucket.admin === `discord:${DISCORD_ADMIN}`)).toBe(
      false,
    );
    expect(result.identities[`playfab:${PLAYFAB_ADMIN}`]).toMatchObject({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'ModName',
    });
  });

  it('supports admin, server, date, and groupBy filters deterministically', async () => {
    const { service } = await createAuditHarness();

    for (const admin of [
      { discordId: DISCORD_ADMIN },
      { playFabId: PLAYFAB_ADMIN.toLowerCase() },
      { discordUsername: 'modname' },
      `playfab:${PLAYFAB_ADMIN}`,
    ]) {
      const result = await service.aggregateAdminAudit({ admin });
      expect(result.totals.count).toBe(12);
      expect(Object.keys(result.totals.byAdmin)).toEqual([`playfab:${PLAYFAB_ADMIN}`]);
      expect(result.totals.byCommand).toEqual({
        ban: 2,
        unban: 1,
        mute: 1,
        unmute: 1,
        globalban: 1,
        rcon: 4,
        report: 2,
      });
    }

    const unknown = await service.aggregateAdminAudit({ admin: 'nobody#0001' });
    expect(unknown.totals.count).toBe(0);
    expect(unknown.buckets).toEqual([]);

    const eu1 = await service.aggregateAdminAudit({ serverId: 'eu_1' });
    expect(eu1.totals.count).toBe(10);
    expect(eu1.totals.byCommand.globalban).toBeUndefined();
    expect(eu1.totals.byCommand.report).toBeUndefined();

    const all = await service.aggregateAdminAudit({ serverId: 'ALL' });
    expect(all.totals.count).toBe(13);

    const global = await service.aggregateAdminAudit({ serverId: 'GLOBAL' });
    expect(global.totals).toEqual({
      count: 1,
      byAdmin: { [`playfab:${PLAYFAB_ADMIN}`]: 1 },
      byServer: { GLOBAL: 1 },
      byCommand: { globalban: 1 },
      byDate: { [DAY2_KEY]: 1 },
    });

    const day2 = await service.aggregateAdminAudit({ from: DAY2_KEY, to: DAY2_KEY });
    expect(day2.totals.count).toBe(3);

    const byAdminCommand = await service.aggregateAdminAudit({
      groupBy: ['admin', 'command'],
    });
    expect(
      byAdminCommand.buckets.every(
        (bucket) =>
          bucket.serverId === undefined &&
          bucket.date === undefined &&
          bucket.admin !== undefined &&
          bucket.command !== undefined,
      ),
    ).toBe(true);
    expect(
      byAdminCommand.buckets.find(
        (bucket) => bucket.admin === `playfab:${PLAYFAB_ADMIN}` && bucket.command === 'ban',
      )?.count,
    ).toBe(2);
    expect(byAdminCommand.buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(13);

    const byCommand = await service.aggregateAdminAudit({ groupBy: 'command' });
    expect(
      Object.fromEntries(byCommand.buckets.map((bucket) => [bucket.command, bucket.count])),
    ).toEqual({
      ban: 3,
      unban: 1,
      mute: 1,
      unmute: 1,
      globalban: 1,
      rcon: 4,
      report: 2,
    });

    await expectIdentityError(
      service.aggregateAdminAudit({ groupBy: 'nonsense' as never }),
      'INVALID_GROUP_BY',
    );
  });

  it('counts and preserves audited kill/rename/say admin action rows', async () => {
    const harness = createHarness({
      adminActions: [
        makeAction({
          id: 'audit-kill',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          source: 'discord',
          command: 'kill',
          date: DAY1_KEY,
          count: 2,
        }),
        makeAction({
          id: 'audit-rename',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          source: 'discord',
          command: 'rename',
          date: DAY1_KEY,
          count: 1,
        }),
        makeAction({
          id: 'audit-say',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          source: 'discord',
          command: 'say',
          date: DAY1_KEY,
          count: 3,
        }),
      ],
    });
    await harness.linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'ModName',
      linkedBy: 'onboarding',
    });

    const aggregated = await harness.service.aggregateAdminAudit();
    expect(aggregated.totals).toEqual({
      count: 6,
      byAdmin: { [`playfab:${PLAYFAB_ADMIN}`]: 6 },
      byServer: { eu_1: 6 },
      byCommand: { kill: 2, rename: 1, say: 3 },
      byDate: { [DAY1_KEY]: 6 },
    });

    const drift = await harness.service.checkAdminActionDrift();
    expect(drift).toEqual({ drift: [], checked: 0, hasDrift: false });

    const rebuilt = await harness.service.rebuildAdminActions();
    expect(rebuilt).toMatchObject({
      punishmentRecords: 0,
      existingActionRows: 3,
      finalActionRows: 3,
      preservedNonPunishment: 3,
    });
    expect(rebuilt.entries.map((entry) => [entry.command, entry.count]).sort()).toEqual([
      ['kill', 2],
      ['rename', 1],
      ['say', 3],
    ]);
    expect((await harness.service.aggregateAdminAudit()).totals).toEqual(aggregated.totals);
    expect(
      harness.auditStore.adminActions.every((entry) =>
        ['kill', 'rename', 'say'].includes(entry.command),
      ),
    ).toBe(true);
  });

  it('never leaks punishments when scoping by fallback or unmatched canonical keys', async () => {
    const harness = createHarness({
      punishments: [
        makePunishment({
          id: 'linked-punishment',
          serverId: 'eu_1',
          type: 'ban',
          admin: { source: 'discord', name: 'ModDisc', discordId: DISCORD_ADMIN },
          date: DAY1,
        }),
        makePunishment({
          id: 'automod-punishment',
          serverId: 'eu_1',
          type: 'ban',
          admin: { source: 'automod', name: 'AutoMod' },
          date: DAY1,
        }),
        makePunishment({
          id: 'other-bot-punishment',
          serverId: 'eu_1',
          type: 'ban',
          admin: { source: 'automod', name: 'OtherBot' },
          date: DAY1,
        }),
      ],
      adminActions: [
        makeAction({
          id: 'linked-rcon',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          command: 'rcon',
          date: DAY1_KEY,
          count: 1,
        }),
        makeAction({
          id: 'automod-rcon',
          serverId: 'eu_1',
          adminKey: 'automod:automod',
          adminName: 'AutoMod',
          source: 'automod',
          command: 'rcon',
          date: DAY1_KEY,
          count: 2,
        }),
      ],
    });
    await harness.linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'ModName',
      linkedBy: 'onboarding',
    });

    const bogus = await harness.service.aggregateAdminAudit({ admin: 'playfab:BOGUS' });
    expect(bogus.totals).toEqual({
      count: 0,
      byAdmin: {},
      byServer: {},
      byCommand: {},
      byDate: {},
    });
    expect(bogus.buckets).toEqual([]);

    expect(await harness.service.checkAdminActionDrift({ admin: 'playfab:BOGUS' })).toEqual({
      drift: [],
      checked: 0,
      hasDrift: false,
    });

    const beforeActions = harness.auditStore.adminActions.length;
    const bogusRebuild = await harness.service.rebuildAdminActions({ admin: 'playfab:BOGUS' });
    expect(bogusRebuild).toMatchObject({
      punishmentRecords: 0,
      existingActionRows: 0,
      finalActionRows: 0,
      deleted: 0,
      inserted: 0,
      entries: [],
    });
    expect(harness.auditStore.adminActions).toHaveLength(beforeActions);

    // Valid fallback canonical key scopes only to that canonical key, never to all records.
    const automod = await harness.service.aggregateAdminAudit({ admin: 'automod:automod' });
    expect(automod.totals).toEqual({
      count: 3,
      byAdmin: { 'automod:automod': 3 },
      byServer: { eu_1: 3 },
      byCommand: { ban: 1, rcon: 2 },
      byDate: { [DAY1_KEY]: 3 },
    });
    expect(automod.buckets.every((bucket) => bucket.admin === 'automod:automod')).toBe(true);

    const automodRebuild = await harness.service.rebuildAdminActions({
      admin: 'automod:automod',
    });
    expect(automodRebuild).toMatchObject({
      punishmentRecords: 1,
      existingActionRows: 1,
      finalActionRows: 2,
      deleted: 1,
      inserted: 2,
      preservedNonPunishment: 1,
    });
    expect(automodRebuild.entries.map((entry) => `${entry.command}:${entry.count}`).sort()).toEqual(
      ['ban:1', 'rcon:2'],
    );
    // Unscoped automod action rows for another canonical key are not deleted by scoped rebuild.
    expect(harness.auditStore.adminActions.some((entry) => entry.id === 'linked-rcon')).toBe(true);
  });

  it('normalizes timestamp-bearing date bounds consistently for punishments and actions', async () => {
    const { service } = await createAuditHarness();
    const bounds = {
      from: '2026-12-14T15:30:00.000Z',
      to: '2026-12-14T03:15:00.000Z',
    };

    const aggregated = await service.aggregateAdminAudit(bounds);
    expect(aggregated.totals.count).toBe(10);
    expect(aggregated.totals.byDate).toEqual({ [DAY1_KEY]: 10 });

    const history = await service.getAdminHistory({
      discordId: DISCORD_ADMIN,
      ...bounds,
    });
    expect(history.entries.filter((entry) => entry.kind === 'punishment')).toHaveLength(5);
    expect(
      history.entries.filter((entry) => entry.kind === 'admin_action').map((entry) => entry.id),
    ).toEqual(['rcon-discord', 'rcon-playfab']);
    expect(history.total).toBe(7);
  });
});

describe('AdminIdentityService audit reconciliation', () => {
  function reconcileFixtures(): {
    punishments: PunishmentRecord[];
    adminActions: AdminActionRecord[];
  } {
    return {
      punishments: [
        makePunishment({
          id: 'p1',
          serverId: 'eu_1',
          type: 'ban',
          admin: { source: 'discord', name: 'ModDisc', discordId: DISCORD_ADMIN },
          date: DAY1,
        }),
        makePunishment({
          id: 'p2',
          serverId: 'eu_1',
          type: 'ban',
          admin: { source: 'console', name: 'ModConsole', playFabId: PLAYFAB_ADMIN },
          date: DAY1,
        }),
        makePunishment({
          id: 'p3',
          serverId: 'eu_1',
          type: 'unban',
          admin: { source: 'discord', name: 'ModDisc', discordId: DISCORD_ADMIN },
          date: DAY1,
        }),
        makePunishment({
          id: 'p4',
          serverId: 'eu_2',
          type: 'mute',
          admin: { source: 'discord', name: 'ModDisc', discordId: DISCORD_ADMIN },
          date: DAY2,
        }),
        makePunishment({
          id: 'p5',
          serverId: 'eu_1',
          type: 'ban',
          admin: {
            source: 'discord',
            name: 'Other',
            discordId: DISCORD_ADMIN_2,
            playFabId: PLAYFAB_ADMIN_2,
          },
          date: DAY1,
        }),
      ],
      adminActions: [
        makeAction({
          id: 'drift-ban-discord',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          command: 'ban',
          date: DAY1_KEY,
          count: 5,
        }),
        makeAction({
          id: 'drift-ban-playfab',
          serverId: 'eu_1',
          adminKey: `playfab:${PLAYFAB_ADMIN}`,
          adminName: 'ModConsole',
          playFabId: PLAYFAB_ADMIN,
          command: 'ban',
          date: DAY1_KEY,
          count: 1,
        }),
        makeAction({
          id: 'clean-unban',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          command: 'unban',
          date: DAY1_KEY,
          count: 1,
        }),
        makeAction({
          id: 'orphan-kick',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          command: 'kick',
          date: DAY1_KEY,
          count: 4,
        }),
        makeAction({
          id: 'rcon-discord',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          command: 'rcon',
          date: DAY1_KEY,
          count: 2,
        }),
        makeAction({
          id: 'rcon-console',
          serverId: 'eu_1',
          adminKey: `playfab:${PLAYFAB_ADMIN}`,
          adminName: 'ModConsole',
          playFabId: PLAYFAB_ADMIN,
          command: 'rcon',
          date: DAY1_KEY,
          count: 1,
        }),
      ],
    };
  }

  async function createReconcileHarness(): Promise<Harness> {
    const harness = createHarness(reconcileFixtures());
    await harness.linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'ModName',
      linkedBy: 'onboarding',
    });
    return harness;
  }

  it('detects drift, rebuilds admin_actions canonically, preserves non-punishment rows, and is idempotent', async () => {
    const { service, auditStore } = await createReconcileHarness();

    const beforeAggregate = await service.aggregateAdminAudit();
    expect(beforeAggregate.totals).toEqual({
      count: 8,
      byAdmin: {
        [`playfab:${PLAYFAB_ADMIN}`]: 7,
        [`playfab:${PLAYFAB_ADMIN_2}`]: 1,
      },
      byServer: { eu_1: 7, eu_2: 1 },
      byCommand: { ban: 3, unban: 1, mute: 1, rcon: 3 },
      byDate: { [DAY1_KEY]: 7, [DAY2_KEY]: 1 },
    });

    const drift = await service.checkAdminActionDrift();
    expect(drift.hasDrift).toBe(true);
    expect(drift.checked).toBe(5);
    const findDrift = (predicate: (entry: (typeof drift.drift)[number]) => boolean) =>
      drift.drift.find(predicate);

    expect(
      findDrift(
        (entry) =>
          entry.adminKey === `playfab:${PLAYFAB_ADMIN}` &&
          entry.command === 'ban' &&
          entry.serverId === 'eu_1',
      ),
    ).toMatchObject({ expected: 2, actual: 6, delta: 4 });
    expect(
      findDrift(
        (entry) =>
          entry.adminKey === `playfab:${PLAYFAB_ADMIN}` &&
          entry.command === 'kick' &&
          entry.serverId === 'eu_1',
      ),
    ).toMatchObject({ expected: 0, actual: 4, delta: 4 });
    expect(
      findDrift(
        (entry) =>
          entry.adminKey === `playfab:${PLAYFAB_ADMIN}` &&
          entry.command === 'mute' &&
          entry.serverId === 'eu_2',
      ),
    ).toMatchObject({ expected: 1, actual: 0, delta: -1 });
    expect(
      findDrift(
        (entry) =>
          entry.adminKey === `playfab:${PLAYFAB_ADMIN_2}` &&
          entry.command === 'ban' &&
          entry.serverId === 'eu_1',
      ),
    ).toMatchObject({ expected: 1, actual: 0, delta: -1 });
    expect(
      findDrift(
        (entry) => entry.adminKey === `playfab:${PLAYFAB_ADMIN}` && entry.command === 'unban',
      ),
    ).toBeUndefined();

    const dryRun = await service.rebuildAdminActions({ dryRun: true });
    expect(dryRun).toMatchObject({
      dryRun: true,
      punishmentRecords: 5,
      existingActionRows: 6,
      finalActionRows: 5,
      deleted: 6,
      inserted: 5,
      preservedNonPunishment: 1,
      buckets: 5,
    });
    expect(auditStore.adminActions).toHaveLength(6);
    expect((await service.checkAdminActionDrift()).hasDrift).toBe(true);

    const rebuild = await service.rebuildAdminActions();
    expect(rebuild).toMatchObject({
      dryRun: false,
      punishmentRecords: 5,
      existingActionRows: 6,
      finalActionRows: 5,
      deleted: 6,
      inserted: 5,
      preservedNonPunishment: 1,
    });
    expect(auditStore.adminActions).toHaveLength(5);

    expect(
      rebuild.entries.find(
        (entry) =>
          entry.adminKey === `playfab:${PLAYFAB_ADMIN}` &&
          entry.command === 'ban' &&
          entry.serverId === 'eu_1',
      ),
    ).toMatchObject({
      count: 2,
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      date: DAY1_KEY,
    });
    expect(
      rebuild.entries.find(
        (entry) =>
          entry.adminKey === `playfab:${PLAYFAB_ADMIN}` &&
          entry.command === 'unban' &&
          entry.serverId === 'eu_1',
      ),
    ).toMatchObject({ count: 1, playFabId: PLAYFAB_ADMIN, discordId: DISCORD_ADMIN });
    expect(
      rebuild.entries.find(
        (entry) =>
          entry.adminKey === `playfab:${PLAYFAB_ADMIN}` &&
          entry.command === 'mute' &&
          entry.serverId === 'eu_2',
      ),
    ).toMatchObject({ count: 1, date: DAY2_KEY });
    expect(
      rebuild.entries.find(
        (entry) =>
          entry.adminKey === `playfab:${PLAYFAB_ADMIN_2}` &&
          entry.command === 'ban' &&
          entry.serverId === 'eu_1',
      ),
    ).toMatchObject({
      count: 1,
      playFabId: PLAYFAB_ADMIN_2,
      discordId: DISCORD_ADMIN_2,
    });
    // Non-punishment admin_actions rows survive and are canonicalized/merged across legacy keys.
    expect(
      rebuild.entries.find(
        (entry) =>
          entry.adminKey === `playfab:${PLAYFAB_ADMIN}` &&
          entry.command === 'rcon' &&
          entry.serverId === 'eu_1',
      ),
    ).toMatchObject({
      count: 3,
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      date: DAY1_KEY,
    });
    expect(rebuild.entries.some((entry) => entry.command === 'kick')).toBe(false);

    const storedActions = auditStore.adminActions;
    expect(storedActions.some((entry) => entry.adminKey === `discord:${DISCORD_ADMIN}`)).toBe(
      false,
    );
    expect(
      storedActions.find(
        (entry) =>
          entry.serverId === 'eu_1' &&
          entry.adminKey === `playfab:${PLAYFAB_ADMIN}` &&
          entry.command === 'rcon',
      ),
    ).toMatchObject({ count: 3, playFabId: PLAYFAB_ADMIN, discordId: DISCORD_ADMIN });

    const afterDrift = await service.checkAdminActionDrift();
    expect(afterDrift).toEqual({ drift: [], checked: 4, hasDrift: false });
    expect((await service.aggregateAdminAudit()).totals).toEqual(beforeAggregate.totals);

    const historyAfterRebuild = await service.getAdminHistory({ discordId: DISCORD_ADMIN });
    expect(historyAfterRebuild.entries.filter((entry) => entry.kind === 'punishment')).toHaveLength(
      4,
    );
    expect(
      historyAfterRebuild.entries
        .filter((entry) => entry.kind === 'admin_action')
        .map((entry) => entry.command),
    ).toEqual(['rcon']);

    const idempotent = await service.rebuildAdminActions();
    expect(idempotent).toMatchObject({
      existingActionRows: 5,
      finalActionRows: 5,
      deleted: 5,
      inserted: 5,
      preservedNonPunishment: 1,
    });
    expect((await service.aggregateAdminAudit()).totals).toEqual(beforeAggregate.totals);
  });

  it('scopes rebuilds to a selected admin without touching other admins rows', async () => {
    const harness = createHarness({
      punishments: [
        makePunishment({
          id: 'p1',
          serverId: 'eu_1',
          type: 'ban',
          admin: { source: 'discord', name: 'ModDisc', discordId: DISCORD_ADMIN },
          date: DAY1,
        }),
        makePunishment({
          id: 'p2',
          serverId: 'eu_1',
          type: 'ban',
          admin: {
            source: 'discord',
            name: 'Other',
            discordId: DISCORD_ADMIN_2,
          },
          date: DAY1,
        }),
      ],
      adminActions: [
        makeAction({
          id: 'stale-discord',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN}`,
          adminName: 'ModDisc',
          discordId: DISCORD_ADMIN,
          command: 'ban',
          date: DAY1_KEY,
          count: 9,
        }),
        makeAction({
          id: 'stale-other',
          serverId: 'eu_1',
          adminKey: `discord:${DISCORD_ADMIN_2}`,
          adminName: 'Other',
          discordId: DISCORD_ADMIN_2,
          command: 'ban',
          date: DAY1_KEY,
          count: 7,
        }),
      ],
    });
    await harness.linkService.bindAdmin({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'ModDisc',
      linkedBy: 'onboarding',
    });

    const rebuilt = await harness.service.rebuildAdminActions({
      admin: { discordId: DISCORD_ADMIN },
    });
    expect(rebuilt).toMatchObject({
      punishmentRecords: 1,
      existingActionRows: 1,
      finalActionRows: 1,
      deleted: 1,
      inserted: 1,
    });

    const staleOther = harness.auditStore.adminActions.find((entry) => entry.id === 'stale-other');
    expect(staleOther?.count).toBe(7);
    expect(
      harness.auditStore.adminActions.find(
        (entry) => entry.adminKey === `playfab:${PLAYFAB_ADMIN}` && entry.command === 'ban',
      ),
    ).toMatchObject({ count: 1, playFabId: PLAYFAB_ADMIN, discordId: DISCORD_ADMIN });

    const scopedDrift = await harness.service.checkAdminActionDrift({
      admin: { discordId: DISCORD_ADMIN },
    });
    expect(scopedDrift).toEqual({ drift: [], checked: 1, hasDrift: false });
    const allDrift = await harness.service.checkAdminActionDrift();
    expect(allDrift.hasDrift).toBe(true);
    expect(allDrift.drift).toHaveLength(1);
    expect(allDrift.drift[0]).toMatchObject({
      adminKey: `discord:${DISCORD_ADMIN_2}`,
      expected: 1,
      actual: 7,
      delta: 6,
    });
  });
});

describe('AdminIdentityService onboarding operations', () => {
  it('binds, looks up, lists, and unbinds admin PlayFab <-> Discord links', async () => {
    const { service, linkStore } = createHarness();

    const bound = await service.bindAdmin({
      playFabId: PLAYFAB_ADMIN.toLowerCase(),
      discordId: DISCORD_ADMIN,
      discordUsername: 'AdminUser',
      linkedBy: 'onboarding',
      linkedByDiscordId: OWNER_DISCORD,
    });
    expect(bound.created).toBe(true);
    expect(bound.link).toMatchObject({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      discordUsername: 'AdminUser',
      discordUsernameKey: 'adminuser',
      linkedBy: 'onboarding',
      linkedByDiscordId: OWNER_DISCORD,
    });
    const stored = linkStore.links.get(PLAYFAB_ADMIN);
    expect(stored?.playFabId).toBe(PLAYFAB_ADMIN);
    expect(stored?.playFabId).not.toBe(DISCORD_ADMIN);

    for (const query of [
      { playFabId: PLAYFAB_ADMIN.toLowerCase() },
      { discordId: DISCORD_ADMIN },
      { discordUsername: '@AdminUser' },
    ]) {
      const lookup = await service.lookupAdmin(query);
      expect(lookup.links).toHaveLength(1);
      expect(lookup.identities).toEqual([
        {
          canonicalKey: `playfab:${PLAYFAB_ADMIN}`,
          playFabId: PLAYFAB_ADMIN,
          discordId: DISCORD_ADMIN,
          discordUsername: 'AdminUser',
          displayName: 'AdminUser',
        },
      ]);
    }

    const unlinkedLookup = await service.lookupAdmin({ discordId: DISCORD_ADMIN_2 });
    expect(unlinkedLookup.links).toEqual([]);
    expect(unlinkedLookup.identities).toEqual([
      {
        canonicalKey: `discord:${DISCORD_ADMIN_2}`,
        discordId: DISCORD_ADMIN_2,
        displayName: DISCORD_ADMIN_2,
      },
    ]);

    const listed = await service.listLinkedIdentities();
    expect(listed).toEqual([
      {
        canonicalKey: `playfab:${PLAYFAB_ADMIN}`,
        playFabId: PLAYFAB_ADMIN,
        discordId: DISCORD_ADMIN,
        discordUsername: 'AdminUser',
        displayName: 'AdminUser',
        linkedBy: 'onboarding',
        linkedByDiscordId: OWNER_DISCORD,
        linkedAt: stored?.linkedAt,
        updatedAt: stored?.updatedAt,
      },
    ]);

    // Lookup by a shared username returns every match rather than silently picking one.
    await service.bindAdmin({
      playFabId: PLAYFAB_ADMIN_2,
      discordId: DISCORD_ADMIN_2,
      discordUsername: 'AdminUser',
      linkedBy: 'onboarding',
    });
    const sharedLookup = await service.lookupAdmin({ discordUsername: 'adminuser' });
    expect(sharedLookup.links).toHaveLength(2);
    expect(sharedLookup.identities).toHaveLength(2);
    await expectIdentityError(
      service.unbindAdmin({ discordUsername: 'adminuser' }),
      'AMBIGUOUS_DISCORD_USERNAME',
    );

    // Mismatched dual IDs are rejected rather than unlinking the wrong account.
    await expectIdentityError(
      service.unbindAdmin({ playFabId: PLAYFAB_ADMIN, discordId: DISCORD_ADMIN_2 }),
      'IDENTITY_CONFLICT',
    );
    await expectIdentityError(
      service.lookupAdmin({ playFabId: PLAYFAB_ADMIN, discordId: DISCORD_ADMIN_2 }),
      'IDENTITY_CONFLICT',
    );

    const byPlayFab = await service.unbindAdmin({ playFabId: PLAYFAB_ADMIN.toLowerCase() });
    expect(byPlayFab.unlinked).toBe(true);
    expect(linkStore.links.has(PLAYFAB_ADMIN)).toBe(false);

    const byDiscord = await service.unbindAdmin({ discordId: DISCORD_ADMIN_2 });
    expect(byDiscord.unlinked).toBe(true);

    await service.bindAdmin({
      playFabId: PLAYFAB_ADMIN_2,
      discordId: DISCORD_ADMIN_2,
      discordUsername: 'SoloAdmin',
      linkedBy: 'onboarding',
    });
    const byUsername = await service.unbindAdmin({ discordUsername: 'soloadmin' });
    expect(byUsername.unlinked).toBe(true);
    expect(await service.unbindAdmin({ discordId: DISCORD_ADMIN_2 })).toEqual({ unlinked: false });
  });
});
