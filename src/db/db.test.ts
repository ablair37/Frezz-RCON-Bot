import mongoose, { type IndexDefinition, type IndexOptions, type Model } from 'mongoose';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdminActionModel,
  AdminActivityModel,
  InfractionModel,
  PlayerCacheModel,
  PunishmentModel,
  TeleportModel,
  WarnModel,
  WhitelistModel,
  connectDatabase,
  disconnectDatabase,
  isDatabaseConnected,
} from './index.js';

function getIndexes<T>(model: Model<T>): [IndexDefinition, IndexOptions][] {
  return model.schema.indexes();
}

function hasIndex<T>(
  model: Model<T>,
  spec: IndexDefinition,
  options?: Partial<IndexOptions>,
): boolean {
  return getIndexes(model).some(([fields, opts]) => {
    const keysMatch = JSON.stringify(fields) === JSON.stringify(spec);
    if (!keysMatch) return false;
    if (!options) return true;
    return Object.entries(options).every(
      ([key, value]) => (opts as Record<string, unknown>)[key] === value,
    );
  });
}

async function validationErrors(doc: mongoose.Document): Promise<Record<string, unknown>> {
  try {
    await doc.validate();
    return {};
  } catch (err) {
    if (err instanceof mongoose.Error.ValidationError) {
      return err.errors;
    }
    throw err;
  }
}

describe('database connection helper', () => {
  afterEach(async () => {
    await disconnectDatabase();
  });

  it('rejects non-MongoDB URIs before attempting to connect', async () => {
    await expect(connectDatabase('http://example.com')).rejects.toThrow(
      /must start with "mongodb:\/\/" or "mongodb\+srv:\/\/"/,
    );
    expect(isDatabaseConnected()).toBe(false);
  });

  it('does not gate database operations on NODE_ENV', async () => {
    const original = process.env.NODE_ENV;
    try {
      delete process.env.NODE_ENV;
      const doc = new PunishmentModel({
        playFabId: 'PF123',
        playerName: 'TestPlayer',
        serverId: 'eu_1',
        type: 'ban',
        durationMinutes: 60,
        admin: { source: 'discord', name: 'Mod', discordId: '100000000000000001' },
      });
      await expect(doc.validate()).resolves.toBeUndefined();
    } finally {
      if (original === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = original;
      }
    }
  });
});

describe('PunishmentModel', () => {
  it('validates permanent (0) and timed punishments with separate Discord/PlayFab admin fields', async () => {
    const perm = new PunishmentModel({
      playFabId: 'ABCD1234',
      playerName: 'Griefer',
      platformIds: [{ platform: 'steam', id: '76561198000000001' }],
      serverId: 'GLOBAL',
      type: 'globalban',
      durationMinutes: 0,
      reason: 'RDM',
      admin: {
        source: 'discord',
        name: 'AdminBob',
        discordId: '100000000000000099',
        playFabId: 'ADMIN_PF_1',
      },
    });
    await expect(perm.validate()).resolves.toBeUndefined();
    expect(perm.admin.discordId).toBe('100000000000000099');
    expect(perm.admin.playFabId).toBe('ADMIN_PF_1');
  });

  it('rejects negative or non-integer durations and malformed discordId', async () => {
    const neg = new PunishmentModel({
      playFabId: 'ABCD1234',
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'ban',
      durationMinutes: -10,
      admin: { source: 'ingame', name: 'Mod', playFabId: 'MOD1' },
    });
    expect((await validationErrors(neg))['durationMinutes']).toBeDefined();

    const frac = new PunishmentModel({
      playFabId: 'ABCD1234',
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'mute',
      durationMinutes: 12.5,
      admin: { source: 'ingame', name: 'Mod', playFabId: 'MOD1' },
    });
    expect((await validationErrors(frac))['durationMinutes']).toBeDefined();

    const badDiscord = new PunishmentModel({
      playFabId: 'ABCD1234',
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'kick',
      admin: { source: 'discord', name: 'Mod', discordId: 'not-a-snowflake' },
    });
    expect((await validationErrors(badDiscord))['admin.discordId']).toBeDefined();
  });

  it('declares player, admin, server, date, and legacyId indexes', () => {
    expect(hasIndex(PunishmentModel, { playFabId: 1, date: -1 })).toBe(true);
    expect(hasIndex(PunishmentModel, { playFabId: 1, type: 1, date: -1 })).toBe(true);
    expect(hasIndex(PunishmentModel, { 'admin.playFabId': 1, date: -1 })).toBe(true);
    expect(hasIndex(PunishmentModel, { 'admin.discordId': 1, date: -1 })).toBe(true);
    expect(hasIndex(PunishmentModel, { serverId: 1, date: -1 })).toBe(true);
    expect(hasIndex(PunishmentModel, { date: -1 })).toBe(true);
    expect(hasIndex(PunishmentModel, { legacyId: 1 }, { unique: true, sparse: true })).toBe(true);
  });
});

describe('WarnModel & InfractionModel (TTL decay)', () => {
  it('validates warns and declares TTL + query indexes', async () => {
    const warn = new WarnModel({
      playFabId: 'PF_1',
      playerName: 'Player1',
      serverId: 'eu_1',
      reason: 'Teamkilling',
      admin: { source: 'ingame', name: 'Mod', playFabId: 'PF_MOD' },
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await expect(warn.validate()).resolves.toBeUndefined();
    expect(hasIndex(WarnModel, { playFabId: 1, createdAt: -1 })).toBe(true);
    expect(hasIndex(WarnModel, { serverId: 1, createdAt: -1 })).toBe(true);
    expect(hasIndex(WarnModel, { expiresAt: 1 }, { expireAfterSeconds: 0 })).toBe(true);
  });

  it('validates AutoMod infractions, rejects empty matchedWords, and declares TTL index', async () => {
    const valid = new InfractionModel({
      playFabId: 'PF_1',
      playerName: 'Player1',
      serverId: 'eu_1',
      source: 'chat',
      matchedWords: ['badword'],
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await expect(valid.validate()).resolves.toBeUndefined();

    const emptyWords = new InfractionModel({
      playFabId: 'PF_1',
      playerName: 'Player1',
      serverId: 'eu_1',
      source: 'name',
      matchedWords: [],
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    expect((await validationErrors(emptyWords))['matchedWords']).toBeDefined();

    expect(hasIndex(InfractionModel, { playFabId: 1, createdAt: -1 })).toBe(true);
    expect(hasIndex(InfractionModel, { serverId: 1, createdAt: -1 })).toBe(true);
    expect(hasIndex(InfractionModel, { expiresAt: 1 }, { expireAfterSeconds: 0 })).toBe(true);
  });
});

describe('WhitelistModel & TeleportModel', () => {
  it('keys whitelists uniquely by serverId rather than display name', async () => {
    const wl = new WhitelistModel({
      serverId: 'eu_1',
      enabled: true,
      players: [{ playFabId: 'PF_99', addedBy: 'Owner' }],
    });
    await expect(wl.validate()).resolves.toBeUndefined();
    expect(hasIndex(WhitelistModel, { serverId: 1 }, { unique: true })).toBe(true);
    expect(hasIndex(WhitelistModel, { 'players.playFabId': 1 })).toBe(true);
  });

  it('normalizes teleport map/name/alias keys and safely supports dots, spaces, and float coords', async () => {
    const tp = new TeleportModel({
      map: '  Contraband  ',
      name: ' Tower.Top Floor ',
      aliases: [' Top.1 ', 'TOP.1', '  '],
      coordinates: { x: 123.45, y: -678.9, z: 42.125 },
    });
    await tp.validate();

    expect(tp.mapKey).toBe('contraband');
    expect(tp.nameKey).toBe('tower.top floor');
    expect(tp.aliasKeys).toEqual(['top.1']);
    expect(tp.toObject().coordinates).toEqual({ x: 123.45, y: -678.9, z: 42.125 });
    expect(hasIndex(TeleportModel, { mapKey: 1, nameKey: 1 }, { unique: true })).toBe(true);
    expect(hasIndex(TeleportModel, { mapKey: 1, aliasKeys: 1 })).toBe(true);
  });
});

describe('AdminActivityModel, AdminActionModel & PlayerCacheModel', () => {
  it('validates admin activity UTC date key and indexes', async () => {
    const session = new AdminActivityModel({
      playFabId: 'PF_ADMIN',
      adminName: 'Knight',
      serverId: 'eu_1',
      date: '2026-12-14',
      startedAt: new Date('2026-12-14T23:30:00Z'),
      durationSeconds: 1800,
    });
    await expect(session.validate()).resolves.toBeUndefined();

    const badDate = new AdminActivityModel({
      playFabId: 'PF_ADMIN',
      adminName: 'Knight',
      serverId: 'eu_1',
      date: '14/12/2026',
      startedAt: new Date(),
      durationSeconds: 10,
    });
    expect((await validationErrors(badDate))['date']).toBeDefined();

    expect(hasIndex(AdminActivityModel, { playFabId: 1, serverId: 1, date: -1 })).toBe(true);
    expect(hasIndex(AdminActivityModel, { serverId: 1, date: -1 })).toBe(true);
  });

  it('validates admin action daily counter and compound unique index', async () => {
    const action = new AdminActionModel({
      serverId: 'eu_1',
      adminKey: 'discord:100000000000000001',
      adminName: 'Mod',
      discordId: '100000000000000001',
      command: 'BAN',
      date: '2026-12-14',
      count: 3,
    });
    await expect(action.validate()).resolves.toBeUndefined();
    expect(action.command).toBe('ban');
    expect(
      hasIndex(
        AdminActionModel,
        { serverId: 1, adminKey: 1, command: 1, date: 1 },
        { unique: true },
      ),
    ).toBe(true);
    expect(hasIndex(AdminActionModel, { serverId: 1, date: -1 })).toBe(true);
  });

  it('prevents failed/empty PlayFab lookups from poisoning PlayerCacheModel and enforces HTTPS avatar', async () => {
    const poisoned = new PlayerCacheModel({
      playFabId: '',
      name: '',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const err = await validationErrors(poisoned);
    expect(err['playFabId']).toBeDefined();
    expect(err['name']).toBeDefined();

    const insecureAvatar = new PlayerCacheModel({
      playFabId: 'PF_77',
      name: 'ValidPlayer',
      avatarUrl: 'http://steamcdn-a.akamaihd.net/avatar.jpg',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    expect((await validationErrors(insecureAvatar))['avatarUrl']).toBeDefined();

    const valid = new PlayerCacheModel({
      playFabId: 'PF_77',
      steamId: '76561198000000077',
      name: 'ValidPlayer',
      avatarUrl: 'https://avatars.steamstatic.com/avatar.jpg',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    await expect(valid.validate()).resolves.toBeUndefined();
    expect(hasIndex(PlayerCacheModel, { playFabId: 1 }, { unique: true })).toBe(true);
    expect(hasIndex(PlayerCacheModel, { steamId: 1 }, { sparse: true })).toBe(true);
    expect(hasIndex(PlayerCacheModel, { expiresAt: 1 }, { expireAfterSeconds: 0 })).toBe(true);
  });
});
