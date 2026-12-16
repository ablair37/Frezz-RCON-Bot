import mongoose, { type IndexDefinition, type IndexOptions, type Model } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADMIN_SOURCES,
  AdminActionModel,
  AdminActivityModel,
  AdminRosterModel,
  InfractionModel,
  LinkCodeModel,
  PlayerCacheModel,
  PlayerLinkModel,
  PunishmentModel,
  TeleportModel,
  WarnModel,
  WhitelistModel,
  connectDatabase,
  disconnectDatabase,
  isDatabaseConnected,
  isValidDiscordId,
  isValidPlayFabId,
  type DatabaseLogger,
} from './index.js';

const PLAYFAB_16 = '8DB047B901A3A6D0';
const PLAYFAB_15 = '909275ECE8FEDDB';
const PLAYFAB_ADMIN = 'A1B2C3D4E5F60718';
const DISCORD_SNOWFLAKE = '100000000000000001';
const DISCORD_SNOWFLAKE_ALT = '100000000000000099';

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
    vi.restoreAllMocks();
    await disconnectDatabase();
  });

  it('rejects non-MongoDB URIs before attempting to connect', async () => {
    const connectSpy = vi.spyOn(mongoose, 'connect');
    await expect(connectDatabase('http://example.com')).rejects.toThrow(
      /must start with "mongodb:\/\/" or "mongodb\+srv:\/\/"/,
    );
    expect(connectSpy).not.toHaveBeenCalled();
    expect(isDatabaseConnected()).toBe(false);
  });

  it('retries initial connect with bounded exponential backoff and succeeds on recovery', async () => {
    const delays: number[] = [];
    const info = vi.fn();
    const warn = vi.fn();
    const error = vi.fn();
    const logger: DatabaseLogger = { info, warn, error };
    const connectSpy = vi
      .spyOn(mongoose, 'connect')
      .mockRejectedValueOnce(new Error('Atlas primary failover #1'))
      .mockRejectedValueOnce(new Error('Atlas primary failover #2'))
      .mockResolvedValueOnce(mongoose);

    const result = await connectDatabase('mongodb+srv://user:secret@cluster.example.net/frezz', {
      maxRetries: 4,
      initialRetryDelayMs: 50,
      maxRetryDelayMs: 75,
      logger,
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    });

    expect(result).toBe(mongoose);
    expect(connectSpy).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([50, 75]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
    // Never leak the URI or credentials into log messages.
    const serialized = JSON.stringify([warn.mock.calls, info.mock.calls]);
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('mongodb+srv://');
  });

  it('exhausts retries and cleans up listeners when all connect attempts fail', async () => {
    const delays: number[] = [];
    const info = vi.fn();
    const warn = vi.fn();
    const error = vi.fn();
    const logger: DatabaseLogger = { info, warn, error };
    const onDisconnected = vi.fn();
    vi.spyOn(mongoose, 'connect').mockRejectedValue(new Error('network unreachable'));

    await expect(
      connectDatabase('mongodb://127.0.0.1:27017/frezz', {
        maxRetries: 3,
        initialRetryDelayMs: 10,
        maxRetryDelayMs: 100,
        logger,
        hooks: { onDisconnected },
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow('network unreachable');

    expect(delays).toEqual([10, 20]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);

    // Listeners should be detached after total failure.
    mongoose.connection.emit('disconnected');
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('forwards disconnected, reconnected, and error lifecycle events to logger and hooks', async () => {
    vi.spyOn(mongoose, 'connect').mockResolvedValueOnce(mongoose);
    const info = vi.fn();
    const warn = vi.fn();
    const error = vi.fn();
    const logger: DatabaseLogger = { info, warn, error };
    const onConnected = vi.fn();
    const onDisconnected = vi.fn();
    const onReconnected = vi.fn();
    const onError = vi.fn();

    await connectDatabase('mongodb://127.0.0.1:27017/frezz', {
      maxRetries: 1,
      logger,
      hooks: { onConnected, onDisconnected, onReconnected, onError },
    });

    const boom = new Error('socket closed');
    mongoose.connection.emit('connected');
    mongoose.connection.emit('disconnected');
    mongoose.connection.emit('reconnected');
    mongoose.connection.emit('error', boom);

    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onReconnected).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
    expect(info).toHaveBeenCalledWith('MongoDB connected');
    expect(warn).toHaveBeenCalledWith('MongoDB disconnected');
    expect(info).toHaveBeenCalledWith('MongoDB reconnected');
    expect(error).toHaveBeenCalledWith({ err: boom }, 'MongoDB connection error');

    await disconnectDatabase();
    mongoose.connection.emit('disconnected');
    expect(onDisconnected).toHaveBeenCalledTimes(1);
  });
});

describe('AdminIdentity and PlayFab ID validation', () => {
  it('accepts 15- and 16-char hex PlayFab IDs and rejects Discord snowflakes and malformed IDs', () => {
    expect(isValidPlayFabId(PLAYFAB_15)).toBe(true);
    expect(isValidPlayFabId(PLAYFAB_16)).toBe(true);
    expect(isValidPlayFabId('1234567890ABCD')).toBe(true); // 14-char hex
    expect(isValidPlayFabId(DISCORD_SNOWFLAKE)).toBe(false); // 18-digit snowflake
    expect(isValidPlayFabId('12345678901234567')).toBe(false); // 17-digit snowflake
    expect(isValidPlayFabId('12345678901234567890')).toBe(false); // 20-digit snowflake
    expect(isValidPlayFabId('PF_SHORT')).toBe(false);
    expect(isValidPlayFabId('ZZZZZZZZZZZZZZZZ')).toBe(false);

    expect(isValidDiscordId(DISCORD_SNOWFLAKE)).toBe(true);
    expect(isValidDiscordId('not-a-snowflake')).toBe(false);
  });

  it('supports console and unknown admin sources alongside discord/ingame/automod/system', () => {
    expect(ADMIN_SOURCES).toContain('console');
    expect(ADMIN_SOURCES).toContain('unknown');
  });

  it('rejects Discord snowflakes in playFabId and missing source-required IDs', async () => {
    const snowflakeInPlayFab = new PunishmentModel({
      playFabId: PLAYFAB_16,
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'ban',
      admin: { source: 'discord', name: 'Admin', playFabId: DISCORD_SNOWFLAKE_ALT },
    });
    const snowflakeErr = await validationErrors(snowflakeInPlayFab);
    expect(snowflakeErr['admin.playFabId']).toBeDefined();
    expect(snowflakeErr['admin.discordId']).toBeDefined();

    const discordMissingId = new PunishmentModel({
      playFabId: PLAYFAB_16,
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'kick',
      admin: { source: 'discord', name: 'Admin' },
    });
    expect((await validationErrors(discordMissingId))['admin.discordId']).toBeDefined();

    const ingameMissingId = new PunishmentModel({
      playFabId: PLAYFAB_16,
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'kick',
      admin: { source: 'ingame', name: 'Admin' },
    });
    expect((await validationErrors(ingameMissingId))['admin.playFabId']).toBeDefined();

    const consoleMissingId = new PunishmentModel({
      playFabId: PLAYFAB_16,
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'kick',
      admin: { source: 'console', name: 'Admin' },
    });
    expect((await validationErrors(consoleMissingId))['admin.playFabId']).toBeDefined();

    // Top-level playFabId also rejects Discord snowflakes.
    const snowflakePlayer = new PunishmentModel({
      playFabId: DISCORD_SNOWFLAKE,
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'kick',
      admin: { source: 'discord', name: 'Admin', discordId: DISCORD_SNOWFLAKE_ALT },
    });
    expect((await validationErrors(snowflakePlayer))['playFabId']).toBeDefined();
  });

  it('accepts console/ingame admins with 15-char PlayFab ID and linked Discord ID', async () => {
    const consoleAction = new PunishmentModel({
      playFabId: PLAYFAB_15,
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'mute',
      durationMinutes: 15,
      admin: {
        source: 'console',
        name: 'ConsoleAdmin',
        playFabId: PLAYFAB_15,
        discordId: DISCORD_SNOWFLAKE,
      },
    });
    await expect(consoleAction.validate()).resolves.toBeUndefined();
    expect(consoleAction.admin.source).toBe('console');
    expect(consoleAction.admin.playFabId).toBe(PLAYFAB_15);
    expect(consoleAction.admin.discordId).toBe(DISCORD_SNOWFLAKE);
  });
});

describe('PunishmentModel', () => {
  it('validates permanent (0) and timed punishments with separate Discord/PlayFab admin fields', async () => {
    const perm = new PunishmentModel({
      playFabId: PLAYFAB_16,
      playerName: 'Griefer',
      platformIds: [{ platform: 'Steam', id: '76561198000000001' }],
      serverId: 'GLOBAL',
      type: 'globalban',
      durationMinutes: 0,
      reason: 'RDM',
      admin: {
        source: 'discord',
        name: 'AdminBob',
        discordId: DISCORD_SNOWFLAKE_ALT,
        playFabId: PLAYFAB_ADMIN,
      },
    });
    await expect(perm.validate()).resolves.toBeUndefined();
    expect(perm.admin.discordId).toBe(DISCORD_SNOWFLAKE_ALT);
    expect(perm.admin.playFabId).toBe(PLAYFAB_ADMIN);
    expect(perm.platformIds[0]?.platform).toBe('steam');
  });

  it('supports legacy M7 imports with uppercase type, omitted playerName, and unknown admin source', async () => {
    const legacy = new PunishmentModel({
      playFabId: PLAYFAB_15,
      serverId: 'eu_1',
      type: 'BAN',
      durationMinutes: 60,
      reason: 'Imported from Schweppes',
      admin: { source: 'unknown', name: 'OldAdmin (legacy)' },
      legacyId: '507f1f77bcf86cd799439011',
    });
    await expect(legacy.validate()).resolves.toBeUndefined();
    expect(legacy.type).toBe('ban');
    expect(legacy.playerName).toBeUndefined();
    expect(legacy.legacyId).toBe('507f1f77bcf86cd799439011');
  });

  it('rejects negative or non-integer durations and malformed discordId', async () => {
    const neg = new PunishmentModel({
      playFabId: PLAYFAB_16,
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'ban',
      durationMinutes: -10,
      admin: { source: 'ingame', name: 'Mod', playFabId: PLAYFAB_ADMIN },
    });
    expect((await validationErrors(neg))['durationMinutes']).toBeDefined();

    const frac = new PunishmentModel({
      playFabId: PLAYFAB_16,
      playerName: 'Griefer',
      serverId: 'eu_1',
      type: 'mute',
      durationMinutes: 12.5,
      admin: { source: 'ingame', name: 'Mod', playFabId: PLAYFAB_ADMIN },
    });
    expect((await validationErrors(frac))['durationMinutes']).toBeDefined();

    const badDiscord = new PunishmentModel({
      playFabId: PLAYFAB_16,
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

describe('WarnModel & InfractionModel (TTL decay & M7 legacy import)', () => {
  it('validates warns, enforces non-legacy required fields, and declares TTL + legacyId indexes', async () => {
    const warn = new WarnModel({
      playFabId: PLAYFAB_16,
      playerName: 'Player1',
      serverId: 'eu_1',
      reason: 'Teamkilling',
      admin: { source: 'ingame', name: 'Mod', playFabId: PLAYFAB_ADMIN },
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await expect(warn.validate()).resolves.toBeUndefined();
    expect(warn.count).toBe(1);
    expect(warn.legacy).toBe(false);

    const incompleteWarn = new WarnModel({
      playFabId: PLAYFAB_16,
      serverId: 'eu_1',
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const incompleteErr = await validationErrors(incompleteWarn);
    expect(incompleteErr['playerName']).toBeDefined();
    expect(incompleteErr['admin']).toBeDefined();

    expect(hasIndex(WarnModel, { playFabId: 1, createdAt: -1 })).toBe(true);
    expect(hasIndex(WarnModel, { serverId: 1, createdAt: -1 })).toBe(true);
    expect(hasIndex(WarnModel, { expiresAt: 1 }, { expireAfterSeconds: 0 })).toBe(true);
    expect(hasIndex(WarnModel, { legacyId: 1 }, { unique: true, sparse: true })).toBe(true);
  });

  it('imports legacy Schweppes warn rows ({ id, infractions, expirationDate }) idempotently', async () => {
    const legacyWarn = new WarnModel({
      playFabId: PLAYFAB_15,
      count: 3,
      legacy: true,
      legacyId: '507f1f77bcf86cd799439022',
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await expect(legacyWarn.validate()).resolves.toBeUndefined();
    expect(legacyWarn.serverId).toBe('GLOBAL');
    expect(legacyWarn.count).toBe(3);
    expect(legacyWarn.playerName).toBeUndefined();
    expect(legacyWarn.admin).toBeUndefined();
  });

  it('validates AutoMod infractions, rejects empty matchedWords on non-legacy rows, and declares TTL + legacyId indexes', async () => {
    const valid = new InfractionModel({
      playFabId: PLAYFAB_16,
      playerName: 'Player1',
      serverId: 'eu_1',
      source: 'chat',
      matchedWords: ['badword'],
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await expect(valid.validate()).resolves.toBeUndefined();
    expect(valid.count).toBe(1);
    expect(valid.legacy).toBe(false);

    const emptyWords = new InfractionModel({
      playFabId: PLAYFAB_16,
      playerName: 'Player1',
      serverId: 'eu_1',
      source: 'name',
      matchedWords: [],
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    expect((await validationErrors(emptyWords))['matchedWords']).toBeDefined();

    const missingExpiry = new InfractionModel({
      playFabId: PLAYFAB_16,
      playerName: 'Player1',
      serverId: 'eu_1',
      source: 'chat',
      matchedWords: ['badword'],
    });
    expect((await validationErrors(missingExpiry))['expiresAt']).toBeDefined();

    expect(hasIndex(InfractionModel, { playFabId: 1, createdAt: -1 })).toBe(true);
    expect(hasIndex(InfractionModel, { serverId: 1, createdAt: -1 })).toBe(true);
    expect(hasIndex(InfractionModel, { expiresAt: 1 }, { expireAfterSeconds: 0 })).toBe(true);
    expect(hasIndex(InfractionModel, { legacyId: 1 }, { unique: true, sparse: true })).toBe(true);
  });

  it('imports legacy Schweppes infraction rows ({ id, infractions, words }) without inventing metadata', async () => {
    const legacyInfraction = new InfractionModel({
      playFabId: PLAYFAB_15,
      count: 4,
      matchedWords: ['slur1', 'slur2'],
      legacy: true,
      legacyId: '507f1f77bcf86cd799439033',
    });
    await expect(legacyInfraction.validate()).resolves.toBeUndefined();
    expect(legacyInfraction.serverId).toBe('GLOBAL');
    expect(legacyInfraction.source).toBe('legacy');
    expect(legacyInfraction.count).toBe(4);
    expect(legacyInfraction.expiresAt).toBeUndefined();

    // Legacy rows with empty words arrays also validate.
    const legacyNoWords = new InfractionModel({
      playFabId: PLAYFAB_16,
      count: 2,
      matchedWords: [],
      legacy: true,
      legacyId: '507f1f77bcf86cd799439034',
    });
    await expect(legacyNoWords.validate()).resolves.toBeUndefined();
  });
});

describe('WhitelistModel & TeleportModel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keys whitelists uniquely by serverId and validates structured adminIdentity addedBy', async () => {
    const wl = new WhitelistModel({
      serverId: 'eu_1',
      enabled: true,
      players: [
        {
          playFabId: PLAYFAB_16,
          addedBy: { source: 'discord', name: 'Owner', discordId: DISCORD_SNOWFLAKE },
        },
      ],
    });
    await expect(wl.validate()).resolves.toBeUndefined();
    expect(hasIndex(WhitelistModel, { serverId: 1 }, { unique: true })).toBe(true);
    expect(hasIndex(WhitelistModel, { 'players.playFabId': 1 })).toBe(true);

    const badAddedBy = new WhitelistModel({
      serverId: 'eu_1',
      enabled: true,
      players: [
        {
          playFabId: PLAYFAB_16,
          addedBy: { source: 'discord', name: 'Owner' },
        },
      ],
    });
    expect((await validationErrors(badAddedBy))['players.0.addedBy.discordId']).toBeDefined();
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

  it('normalizes mapKey, nameKey, and aliasKeys on updateOne, findOneAndUpdate, and updateMany', async () => {
    const capturedUpdateOne: unknown[] = [];
    vi.spyOn(TeleportModel.collection, 'updateOne').mockImplementation((_filter, update) => {
      capturedUpdateOne.push(update);
      return Promise.resolve({
        acknowledged: true,
        matchedCount: 1,
        modifiedCount: 1,
        upsertedCount: 0,
        upsertedId: null,
      });
    });

    // $set update
    await TeleportModel.updateOne(
      { mapKey: 'contraband', nameKey: 'tower' },
      { $set: { map: '  Feitoria ', name: ' Courtyard.North ', aliases: [' Yard ', 'YARD', ' '] } },
      { runValidators: true },
    );

    expect(capturedUpdateOne[0]).toMatchObject({
      $set: {
        map: 'Feitoria',
        mapKey: 'feitoria',
        name: 'Courtyard.North',
        nameKey: 'courtyard.north',
        aliases: ['Yard', 'YARD'],
        aliasKeys: ['yard'],
      },
    });

    // Top-level update fields (Mongoose wraps them in $set when dispatching to the driver)
    await TeleportModel.updateOne(
      { mapKey: 'feitoria', nameKey: 'courtyard.north' },
      { name: ' Main.Gate ', aliases: [' Gate ', 'gate'] },
      { runValidators: true },
    );

    expect(capturedUpdateOne[1]).toMatchObject({
      $set: {
        name: 'Main.Gate',
        nameKey: 'main.gate',
        aliases: ['Gate', 'gate'],
        aliasKeys: ['gate'],
      },
    });

    const capturedFindOneAndUpdate: unknown[] = [];
    vi.spyOn(TeleportModel.collection, 'findOneAndUpdate').mockImplementation((_filter, update) => {
      capturedFindOneAndUpdate.push(update);
      return Promise.resolve(null);
    });

    await TeleportModel.findOneAndUpdate(
      { mapKey: 'contraband', nameKey: 'tower' },
      { $set: { name: ' New.Tower ', aliases: [' NT ', 'nt'] } },
      { runValidators: true },
    );

    expect(capturedFindOneAndUpdate[0]).toMatchObject({
      $set: {
        name: 'New.Tower',
        nameKey: 'new.tower',
        aliases: ['NT', 'nt'],
        aliasKeys: ['nt'],
      },
    });

    const capturedUpdateMany: unknown[] = [];
    vi.spyOn(TeleportModel.collection, 'updateMany').mockImplementation((_filter, update) => {
      capturedUpdateMany.push(update);
      return Promise.resolve({
        acknowledged: true,
        matchedCount: 2,
        modifiedCount: 2,
        upsertedCount: 0,
        upsertedId: null,
      });
    });

    await TeleportModel.updateMany(
      { mapKey: 'contraband' },
      { $set: { map: '  Contraband_V2  ' } },
      { runValidators: true },
    );

    expect(capturedUpdateMany[0]).toMatchObject({
      $set: {
        map: 'Contraband_V2',
        mapKey: 'contraband_v2',
      },
    });
  });
});

describe('AdminActivityModel, AdminActionModel & PlayerCacheModel', () => {
  it('validates admin activity UTC date key, PlayFab ID, and deduplication unique index', async () => {
    const session = new AdminActivityModel({
      playFabId: PLAYFAB_ADMIN,
      adminName: 'Knight',
      serverId: 'eu_1',
      date: '2026-12-14',
      startedAt: new Date('2026-12-14T23:30:00Z'),
      durationSeconds: 1800,
    });
    await expect(session.validate()).resolves.toBeUndefined();

    const badDate = new AdminActivityModel({
      playFabId: PLAYFAB_ADMIN,
      adminName: 'Knight',
      serverId: 'eu_1',
      date: '14/12/2026',
      startedAt: new Date(),
      durationSeconds: 10,
    });
    expect((await validationErrors(badDate))['date']).toBeDefined();

    const badPlayFab = new AdminActivityModel({
      playFabId: DISCORD_SNOWFLAKE,
      adminName: 'Knight',
      serverId: 'eu_1',
      date: '2026-12-14',
      startedAt: new Date(),
      durationSeconds: 10,
    });
    expect((await validationErrors(badPlayFab))['playFabId']).toBeDefined();

    expect(
      hasIndex(
        AdminActivityModel,
        { playFabId: 1, serverId: 1, date: 1, startedAt: 1 },
        { unique: true },
      ),
    ).toBe(true);
    expect(hasIndex(AdminActivityModel, { playFabId: 1, serverId: 1, date: -1 })).toBe(true);
    expect(hasIndex(AdminActivityModel, { serverId: 1, date: -1 })).toBe(true);
  });

  it('keeps roster PlayFab and Discord IDs separate with a unique per-server index', async () => {
    const entry = new AdminRosterModel({
      playFabId: PLAYFAB_ADMIN.toLowerCase(),
      serverId: 'eu_1',
      adminName: 'Mod',
      discordId: DISCORD_SNOWFLAKE,
      discordUsername: 'mod_guy',
    });
    await expect(entry.validate()).resolves.toBeUndefined();
    expect(entry.playFabId).toBe(PLAYFAB_ADMIN);

    const snowflakeAsPlayFab = new AdminRosterModel({
      playFabId: DISCORD_SNOWFLAKE,
      serverId: 'eu_1',
    });
    expect((await validationErrors(snowflakeAsPlayFab))['playFabId']).toBeDefined();

    const playFabAsDiscord = new AdminRosterModel({
      playFabId: PLAYFAB_ADMIN,
      serverId: 'eu_1',
      discordId: PLAYFAB_ADMIN,
    });
    expect((await validationErrors(playFabAsDiscord))['discordId']).toBeDefined();

    expect(hasIndex(AdminRosterModel, { playFabId: 1, serverId: 1 }, { unique: true })).toBe(true);
    expect(hasIndex(AdminRosterModel, { serverId: 1 })).toBe(true);
    expect(hasIndex(AdminRosterModel, { discordId: 1 }, { sparse: true })).toBe(true);
  });

  it('validates admin action daily counter, PlayFab/Discord IDs, and compound unique index', async () => {
    const action = new AdminActionModel({
      serverId: 'eu_1',
      adminKey: `discord:${DISCORD_SNOWFLAKE}`,
      adminName: 'Mod',
      discordId: DISCORD_SNOWFLAKE,
      playFabId: PLAYFAB_15,
      source: 'console',
      command: 'BAN',
      date: '2026-12-14',
      count: 3,
    });
    await expect(action.validate()).resolves.toBeUndefined();
    expect(action.command).toBe('ban');
    expect(action.source).toBe('console');

    const badSource = new AdminActionModel({
      serverId: 'eu_1',
      adminKey: `discord:${DISCORD_SNOWFLAKE}`,
      adminName: 'Mod',
      discordId: DISCORD_SNOWFLAKE,
      source: 'webhook',
      command: 'ban',
      date: '2026-12-14',
      count: 1,
    });
    expect((await validationErrors(badSource))['source']).toBeDefined();

    const badPlayFab = new AdminActionModel({
      serverId: 'eu_1',
      adminKey: `discord:${DISCORD_SNOWFLAKE}`,
      adminName: 'Mod',
      playFabId: DISCORD_SNOWFLAKE,
      command: 'ban',
      date: '2026-12-14',
      count: 1,
    });
    expect((await validationErrors(badPlayFab))['playFabId']).toBeDefined();

    expect(
      hasIndex(
        AdminActionModel,
        { serverId: 1, adminKey: 1, command: 1, date: 1 },
        { unique: true },
      ),
    ).toBe(true);
    expect(hasIndex(AdminActionModel, { serverId: 1, date: -1 })).toBe(true);
    expect(hasIndex(AdminActionModel, { date: -1 })).toBe(true);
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
      playFabId: PLAYFAB_16,
      name: 'ValidPlayer',
      avatarUrl: 'http://steamcdn-a.akamaihd.net/avatar.jpg',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    expect((await validationErrors(insecureAvatar))['avatarUrl']).toBeDefined();

    const snowflakeId = new PlayerCacheModel({
      playFabId: DISCORD_SNOWFLAKE,
      name: 'ValidPlayer',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    expect((await validationErrors(snowflakeId))['playFabId']).toBeDefined();

    const valid = new PlayerCacheModel({
      playFabId: PLAYFAB_15,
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

describe('PlayerLinkModel & LinkCodeModel', () => {
  it('validates PlayFab <-> Discord mappings, normalizes fields, and rejects Discord IDs in playFabId', async () => {
    const valid16 = new PlayerLinkModel({
      playFabId: '  8db047b901a3a6d0 ',
      discordId: DISCORD_SNOWFLAKE,
      discordUsername: '  SeniorAdmin#1234 ',
      linkedBy: 'onboarding',
      linkedByDiscordId: DISCORD_SNOWFLAKE_ALT,
    });
    await expect(valid16.validate()).resolves.toBeUndefined();
    expect(valid16.playFabId).toBe(PLAYFAB_16);
    expect(valid16.discordUsername).toBe('SeniorAdmin#1234');
    expect(valid16.discordUsernameKey).toBe('senioradmin#1234');

    // Accepts 14-char and 15-char hex PlayFab IDs as well as 16-char.
    const valid14 = new PlayerLinkModel({
      playFabId: 'a1b2c3d4e5f607',
      discordId: DISCORD_SNOWFLAKE,
      linkedBy: 'self-verify',
    });
    await expect(valid14.validate()).resolves.toBeUndefined();
    expect(valid14.playFabId).toBe('A1B2C3D4E5F607');

    const valid15 = new PlayerLinkModel({
      playFabId: PLAYFAB_15.toLowerCase(),
      discordId: DISCORD_SNOWFLAKE,
      linkedBy: 'admin',
    });
    await expect(valid15.validate()).resolves.toBeUndefined();
    expect(valid15.playFabId).toBe(PLAYFAB_15);

    // Rejects Discord snowflakes stuffed into playFabId (old Schweppes bug).
    const discordInPlayFab = new PlayerLinkModel({
      playFabId: DISCORD_SNOWFLAKE,
      discordId: DISCORD_SNOWFLAKE,
      linkedBy: 'self-verify',
    });
    expect((await validationErrors(discordInPlayFab))['playFabId']).toBeDefined();

    // Rejects non-snowflake Discord IDs and invalid linkedBy sources.
    const invalidDiscord = new PlayerLinkModel({
      playFabId: PLAYFAB_16,
      discordId: PLAYFAB_16,
      linkedBy: 'invalid-source' as unknown as 'admin',
      linkedByDiscordId: 'not-a-snowflake',
    });
    const err = await validationErrors(invalidDiscord);
    expect(err['discordId']).toBeDefined();
    expect(err['linkedBy']).toBeDefined();
    expect(err['linkedByDiscordId']).toBeDefined();

    expect(PlayerLinkModel.collection.name).toBe('player_links');
    expect(hasIndex(PlayerLinkModel, { playFabId: 1 }, { unique: true })).toBe(true);
    expect(hasIndex(PlayerLinkModel, { discordId: 1 }, { unique: true })).toBe(true);
    expect(hasIndex(PlayerLinkModel, { discordUsernameKey: 1 }, { sparse: true })).toBe(true);
  });

  it('validates LinkCodeModel with TTL index and rejects Discord IDs in playFabId', async () => {
    const valid = new LinkCodeModel({
      code: ' abcd-2345 ',
      playFabId: PLAYFAB_15.toLowerCase(),
      playerName: 'FredAdmin',
      serverId: 'eu_1',
      expiresAt: new Date(Date.now() + 600_000),
    });
    await expect(valid.validate()).resolves.toBeUndefined();
    expect(valid.code).toBe('ABCD-2345');
    expect(valid.playFabId).toBe(PLAYFAB_15);

    const bad = new LinkCodeModel({
      code: 'bad!',
      playFabId: DISCORD_SNOWFLAKE,
      expiresAt: new Date(Date.now() + 600_000),
    });
    const err = await validationErrors(bad);
    expect(err['code']).toBeDefined();
    expect(err['playFabId']).toBeDefined();

    expect(LinkCodeModel.collection.name).toBe('link_codes');
    expect(hasIndex(LinkCodeModel, { code: 1 }, { unique: true })).toBe(true);
    expect(hasIndex(LinkCodeModel, { playFabId: 1, consumedAt: 1 })).toBe(true);
    expect(hasIndex(LinkCodeModel, { expiresAt: 1 }, { expireAfterSeconds: 0 })).toBe(true);
  });
});

it('indexes open admin-activity recovery without omitting missing endedAt values', () => {
  expect(hasIndex(AdminActivityModel, { endedAt: 1 })).toBe(true);
  const index = getIndexes(AdminActivityModel).find(([keys]) => keys.endedAt === 1);
  expect(index?.[1].sparse).not.toBe(true);
});
