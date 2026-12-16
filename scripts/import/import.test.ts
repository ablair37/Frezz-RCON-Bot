import type { Connection } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import {
  AdminActionModel,
  AdminActivityModel,
  InfractionModel,
  PunishmentModel,
  TeleportModel,
  WarnModel,
  WhitelistModel,
  type AdminAction,
  type AdminActivity,
  type Infraction,
  type Punishment,
  type TeleportLocation,
  type Warn,
  type Whitelist,
} from '../../src/db/models/index.js';
import {
  CliError,
  formatSummary,
  parseImportArgs,
  redactMongoUri,
  redactText,
  runCli,
  type CliIo,
} from './cli.js';
import {
  mapAdminActivityJson,
  mapBannedWordsJson,
  mapLegacyInfraction,
  mapLegacyLog,
  mapLegacyWarn,
  mapStatsJson,
  mapTeleportLocationsJson,
  mapWhitelistJson,
  normalizeServerId,
  parseLegacyAdmin,
  parseLegacyDate,
} from './legacy.js';
import {
  runImport,
  type Filter,
  type ImportSource,
  type ImportTarget,
  type JsonReadResult,
  type LegacyCollectionName,
  type LegacyJsonFile,
  type TargetCollection,
} from './importer.js';
import { createMongoTarget, targetConnectionOptions } from './mongo.js';

const PLAYFAB = '8DB047B901A3A6D0';
const PLAYFAB_2 = '909275ECE8FEDDB';
const PLAYFAB_ADMIN = 'A1B2C3D4E5F60718';
const DISCORD_ADMIN = '100000000000000001';
const DISCORD_OTHER = '100000000000000099';
const OID_LOG = '507f1f77bcf86cd799439011';
const OID_WARN = '507f1f77bcf86cd799439022';
const OID_INFRACTION = '507f1f77bcf86cd799439033';
const FIXED_DATE = new Date('2026-12-14T12:00:00.000Z');

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stableKey(value: unknown): string {
  if (value instanceof Date) {
    return `Date:${value.toISOString()}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableKey).join(',')}]`;
  }
  if (isPlainRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableKey(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

class MemoryCollection<T> implements TargetCollection<T> {
  readonly docs = new Map<string, T>();
  writes = 0;

  exists(filter: Filter): Promise<boolean> {
    return Promise.resolve(this.docs.has(stableKey(filter)));
  }

  upsert(filter: Filter, doc: T): Promise<'inserted' | 'updated'> {
    this.writes += 1;
    const key = stableKey(filter);
    const existed = this.docs.has(key);
    this.docs.set(key, doc);
    return Promise.resolve(existed ? 'updated' : 'inserted');
  }
}

class MemoryTarget implements ImportTarget {
  readonly punishments = new MemoryCollection<Punishment>();
  readonly warns = new MemoryCollection<Warn>();
  readonly infractions = new MemoryCollection<Infraction>();
  readonly whitelists = new MemoryCollection<Whitelist>();
  readonly teleports = new MemoryCollection<TeleportLocation>();
  readonly adminActivities = new MemoryCollection<AdminActivity>();
  readonly adminActions = new MemoryCollection<AdminAction>();

  get writes(): number {
    return (
      this.punishments.writes +
      this.warns.writes +
      this.infractions.writes +
      this.whitelists.writes +
      this.teleports.writes +
      this.adminActivities.writes +
      this.adminActions.writes
    );
  }
}

class FakeSource implements ImportSource {
  constructor(
    private readonly collections: Partial<Record<LegacyCollectionName, unknown[]>> = {},
    private readonly jsonFiles: Partial<Record<LegacyJsonFile, JsonReadResult>> = {},
  ) {}

  readCollection(name: LegacyCollectionName): AsyncIterable<unknown> {
    const records = this.collections[name] ?? [];
    return {
      [Symbol.asyncIterator](): AsyncIterator<unknown> {
        let index = 0;
        return {
          next(): Promise<IteratorResult<unknown>> {
            if (index >= records.length) {
              return Promise.resolve({ done: true, value: undefined });
            }
            const value = records[index];
            index += 1;
            return Promise.resolve({ done: false, value });
          },
        };
      },
    };
  }

  readJsonFile(file: LegacyJsonFile): Promise<JsonReadResult> {
    return Promise.resolve(this.jsonFiles[file] ?? { found: false });
  }
}

function jsonData(data: unknown): JsonReadResult {
  return { found: true, ok: true, data };
}

function legacyLog(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _id: OID_LOG,
    id: PLAYFAB,
    ids: [{ platform: 'steam', id: '76561198000000001' }],
    player: 'Griefer',
    server: 'EU 1',
    type: 'BAN',
    date: new Date('2025-01-02T03:04:05.000Z'),
    admin: `Mod (${DISCORD_ADMIN})`,
    reason: 'RDM',
    duration: { toNumber: () => 60 },
    ...overrides,
  };
}

describe('legacy logs mapping', () => {
  it('maps a Discord-admin log and preserves a stable legacyId', async () => {
    const result = mapLegacyLog(legacyLog());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value).toMatchObject({
      playFabId: PLAYFAB,
      playerName: 'Griefer',
      serverId: 'eu_1',
      serverName: 'EU 1',
      type: 'ban',
      durationMinutes: 60,
      reason: 'RDM',
      legacyId: OID_LOG,
      platformIds: [{ platform: 'steam', id: '76561198000000001' }],
      admin: { source: 'discord', name: 'Mod', discordId: DISCORD_ADMIN },
    });
    expect(result.value.admin.playFabId).toBeUndefined();
    await expect(new PunishmentModel(result.value).validate()).resolves.toBeUndefined();
  });

  it('maps a PlayFab admin without putting it in discordId, and preserves malformed admins as unknown', () => {
    const playFabAdmin = mapLegacyLog(
      legacyLog({ admin: `Console (${PLAYFAB_ADMIN})`, type: 'mute', duration: 15 }),
    );
    expect(playFabAdmin.ok).toBe(true);
    if (playFabAdmin.ok) {
      expect(playFabAdmin.value.admin).toEqual({
        source: 'ingame',
        name: 'Console',
        playFabId: PLAYFAB_ADMIN,
      });
      expect(playFabAdmin.value.admin.discordId).toBeUndefined();
      expect(playFabAdmin.value.type).toBe('mute');
      expect(playFabAdmin.value.durationMinutes).toBe(15);
    }

    const malformed = mapLegacyLog(legacyLog({ admin: 'AutoMod (1337)' }));
    expect(malformed.ok).toBe(true);
    if (malformed.ok) {
      expect(malformed.value.admin).toEqual({ source: 'unknown', name: 'AutoMod (1337)' });
    }

    const missing = mapLegacyLog(legacyLog({ admin: undefined }));
    expect(missing.ok).toBe(true);
    if (missing.ok) {
      expect(missing.value.admin).toEqual({ source: 'unknown', name: 'Unknown' });
    }

    expect(parseLegacyAdmin(`Admin (${DISCORD_OTHER})`)).toEqual({
      source: 'discord',
      name: 'Admin',
      discordId: DISCORD_OTHER,
    });
  });

  it('handles BSON/number/string/null durations without crashing', () => {
    const permanentNull = mapLegacyLog(legacyLog({ duration: null }));
    expect(permanentNull.ok && permanentNull.value.durationMinutes).toBe(0);

    const permanentZero = mapLegacyLog(legacyLog({ duration: 0 }));
    expect(permanentZero.ok && permanentZero.value.durationMinutes).toBe(0);

    const decimalLike = mapLegacyLog(legacyLog({ duration: { toString: () => '30' } }));
    expect(decimalLike.ok && decimalLike.value.durationMinutes).toBe(30);

    const numericString = mapLegacyLog(legacyLog({ duration: '45' }));
    expect(numericString.ok && numericString.value.durationMinutes).toBe(45);

    const untimed = mapLegacyLog(legacyLog({ type: 'kick', duration: null }));
    expect(untimed.ok).toBe(true);
    if (untimed.ok) {
      expect(untimed.value.durationMinutes).toBeUndefined();
    }

    const negative = mapLegacyLog(legacyLog({ duration: -1 }));
    expect(negative).toEqual({ ok: false, reason: 'invalid_duration' });

    const fractional = mapLegacyLog(legacyLog({ duration: 12.5 }));
    expect(fractional).toEqual({ ok: false, reason: 'invalid_duration' });
  });

  it('rejects malformed player IDs, types, dates, and missing legacy ids', () => {
    expect(mapLegacyLog('not-a-record')).toEqual({ ok: false, reason: 'invalid_record' });
    expect(mapLegacyLog(legacyLog({ _id: undefined }))).toEqual({
      ok: false,
      reason: 'missing_legacy_id',
    });
    expect(mapLegacyLog(legacyLog({ id: '1234' }))).toEqual({
      ok: false,
      reason: 'invalid_player_id',
    });
    // A Discord ID in the player id field is rejected rather than stored as a PlayFab ID.
    expect(mapLegacyLog(legacyLog({ id: DISCORD_ADMIN }))).toEqual({
      ok: false,
      reason: 'invalid_player_id',
    });
    expect(mapLegacyLog(legacyLog({ type: 'teleport' }))).toEqual({
      ok: false,
      reason: 'invalid_type',
    });
    expect(mapLegacyLog(legacyLog({ date: 'not-a-date' }))).toEqual({
      ok: false,
      reason: 'invalid_date',
    });
  });

  it('keeps the canonical GLOBAL server id and normalizes normal server names', () => {
    const globalUpper = mapLegacyLog(legacyLog({ server: 'GLOBAL' }));
    expect(globalUpper.ok && globalUpper.value.serverId).toBe('GLOBAL');
    const globalLower = mapLegacyLog(legacyLog({ server: 'global' }));
    expect(globalLower.ok && globalLower.value.serverId).toBe('GLOBAL');
    expect(normalizeServerId('GLOBAL')).toBe('GLOBAL');
    expect(normalizeServerId('EU 1')).toBe('eu_1');
  });

  it('accepts epoch seconds/milliseconds and string dates, and normalizes platform ids', () => {
    const seconds = mapLegacyLog(legacyLog({ date: 1_700_000_000 }));
    expect(seconds.ok && seconds.value.date.toISOString()).toBe('2023-11-14T22:13:20.000Z');

    const milliseconds = mapLegacyLog(legacyLog({ date: 1_700_000_000_000 }));
    expect(milliseconds.ok && milliseconds.value.date.toISOString()).toBe(
      '2023-11-14T22:13:20.000Z',
    );

    const parsedString = parseLegacyDate('2025-02-03T04:05:06.000Z');
    expect(parsedString?.toISOString()).toBe('2025-02-03T04:05:06.000Z');

    const platforms = mapLegacyLog(
      legacyLog({
        ids: [
          { platform: 'Steam', id: '76561198000000001' },
          { platform: 'steam', id: '76561198000000001' },
          { platform: 'discord', id: DISCORD_ADMIN },
          { platform: 'unknown_platform', id: 'abc' },
          { platform: 'epic', id: '' },
        ],
      }),
    );
    expect(platforms.ok).toBe(true);
    if (platforms.ok) {
      expect(platforms.value.platformIds).toEqual([
        { platform: 'steam', id: '76561198000000001' },
        { platform: 'unknown', id: DISCORD_ADMIN },
        { platform: 'unknown', id: 'abc' },
      ]);
    }
  });
});

describe('legacy warns and infractions mapping', () => {
  it('maps legacy warns ({ id, infractions, expirationDate }) with deterministic createdAt', async () => {
    const expirationDate = new Date('2025-02-01T00:00:00.000Z');
    const result = mapLegacyWarn({
      _id: OID_WARN,
      id: PLAYFAB_2,
      infractions: 3,
      expirationDate,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value).toMatchObject({
      playFabId: PLAYFAB_2,
      serverId: 'GLOBAL',
      count: 3,
      legacy: true,
      legacyId: OID_WARN,
      expiresAt: expirationDate,
    });
    expect(result.value.createdAt).toBeInstanceOf(Date);
    expect(result.value.playerName).toBeUndefined();
    expect(result.value.admin).toBeUndefined();
    await expect(new WarnModel(result.value).validate()).resolves.toBeUndefined();

    expect(mapLegacyWarn({ _id: OID_WARN, id: 'bad', infractions: 1, expirationDate })).toEqual({
      ok: false,
      reason: 'invalid_player_id',
    });
    expect(mapLegacyWarn({ _id: OID_WARN, id: PLAYFAB, infractions: 0, expirationDate })).toEqual({
      ok: false,
      reason: 'invalid_count',
    });
    expect(mapLegacyWarn({ _id: OID_WARN, id: PLAYFAB, infractions: 1 })).toEqual({
      ok: false,
      reason: 'invalid_expiration_date',
    });
  });

  it('maps legacy infractions ({ id, infractions, words }) and flattens nested words', async () => {
    const result = mapLegacyInfraction({
      _id: OID_INFRACTION,
      id: PLAYFAB,
      infractions: 4,
      words: [['slur1', ' slur2 '], 'slur1', 'slur3', 7, ''],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value).toMatchObject({
      playFabId: PLAYFAB,
      serverId: 'GLOBAL',
      source: 'legacy',
      count: 4,
      matchedWords: ['slur1', 'slur2', 'slur3'],
      legacy: true,
      legacyId: OID_INFRACTION,
    });
    expect(result.value.expiresAt).toBeUndefined();
    await expect(new InfractionModel(result.value).validate()).resolves.toBeUndefined();

    const emptyWords = mapLegacyInfraction({ _id: OID_INFRACTION, id: PLAYFAB, infractions: 2 });
    expect(emptyWords.ok).toBe(true);
    if (emptyWords.ok) {
      expect(emptyWords.value.matchedWords).toEqual([]);
    }

    expect(mapLegacyInfraction({ _id: OID_INFRACTION, id: 'bad', infractions: 1 })).toEqual({
      ok: false,
      reason: 'invalid_player_id',
    });
    expect(mapLegacyInfraction({ _id: OID_INFRACTION, id: PLAYFAB, infractions: 1.5 })).toEqual({
      ok: false,
      reason: 'invalid_count',
    });
  });
});

describe('legacy JSON importers', () => {
  it('maps whitelist servers/players, normalizes server ids, and skips invalid entries', async () => {
    const mapped = mapWhitelistJson(
      {
        servers: [
          { name: 'EU 1', enabled: true },
          { name: 'NA 2', enabled: false },
          { name: '', enabled: true },
          null,
        ],
        players: [
          { id: PLAYFAB, server: 'EU 1' },
          { id: PLAYFAB, server: 'EU 1' },
          { id: PLAYFAB_2, server: 'NA 2' },
          { id: 'bad', server: 'EU 1' },
          { id: PLAYFAB, server: '' },
        ],
      },
      FIXED_DATE,
    );

    expect(mapped.scanned).toBe(9);
    expect(mapped.invalid).toBe(4);
    expect(mapped.reasons).toEqual({
      invalid_player_id: 1,
      invalid_server: 2,
      invalid_server_name: 1,
    });
    expect(mapped.records).toEqual([
      {
        serverId: 'eu_1',
        enabled: true,
        players: [{ playFabId: PLAYFAB, addedAt: FIXED_DATE }],
        updatedAt: FIXED_DATE,
      },
      {
        serverId: 'na_2',
        enabled: false,
        players: [{ playFabId: PLAYFAB_2, addedAt: FIXED_DATE }],
        updatedAt: FIXED_DATE,
      },
    ]);
    for (const doc of mapped.records) {
      await expect(new WhitelistModel(doc).validate()).resolves.toBeUndefined();
    }
  });

  it('maps teleport locations in both legacy shapes, normalizes keys, and skips bad coordinates', async () => {
    const mapped = mapTeleportLocationsJson(
      {
        maps: {
          Contraband: {
            locations: {
              'Tower.Top': {
                aliases: [' Top.1 ', 'TOP.1', '  ', 7],
                coordinates: { x: 1.5, y: '2.5', z: -3 },
              },
              BadCoords: { coordinates: { x: 'nope', y: 1, z: 2 } },
              MissingCoords: {},
            },
          },
        },
      },
      FIXED_DATE,
    );
    expect(mapped.scanned).toBe(3);
    expect(mapped.invalid).toBe(2);
    expect(mapped.reasons).toEqual({ invalid_coordinates: 2 });
    expect(mapped.records).toEqual([
      {
        map: 'Contraband',
        mapKey: 'contraband',
        name: 'Tower.Top',
        nameKey: 'tower.top',
        aliases: ['Top.1', 'TOP.1'],
        aliasKeys: ['top.1'],
        lookupKeys: ['tower.top', 'top.1'],
        coordinates: { x: 1.5, y: 2.5, z: -3 },
        updatedAt: FIXED_DATE,
      },
    ]);
    await expect(new TeleportModel(mapped.records[0]).validate()).resolves.toBeUndefined();

    const directShape = mapTeleportLocationsJson(
      {
        Contraband: {
          Tower: { aliases: [], x: 1, y: 2, z: 3 },
        },
      },
      FIXED_DATE,
    );
    expect(directShape.records).toHaveLength(1);
    expect(directShape.records[0]?.mapKey).toBe('contraband');
    expect(directShape.records[0]?.coordinates).toEqual({ x: 1, y: 2, z: 3 });
  });

  it('catches and reports duplicate teleport names and aliases on the same map during import', async () => {
    const mapped = mapTeleportLocationsJson(
      {
        maps: {
          Contraband: {
            locations: {
              Gate: { aliases: ['Main'], coordinates: { x: 1, y: 2, z: 3 } },
              ' gate ': { aliases: [], coordinates: { x: 9, y: 9, z: 9 } },
              Spawn: { aliases: ['gate'], coordinates: { x: 4, y: 5, z: 6 } },
              Bridge: { aliases: ['MAIN'], coordinates: { x: 7, y: 8, z: 9 } },
              Arena: { aliases: ['Pit'], coordinates: { x: 10, y: 11, z: 12 } },
            },
          },
          contraband: {
            locations: {
              GATE: { aliases: [], coordinates: { x: 99, y: 99, z: 99 } },
              Tower: { aliases: ['pit'], coordinates: { x: 88, y: 88, z: 88 } },
            },
          },
          Grad: {
            locations: {
              Gate: { aliases: ['Main'], coordinates: { x: 20, y: 21, z: 22 } },
            },
          },
        },
      },
      FIXED_DATE,
    );

    expect(mapped.scanned).toBe(8);
    expect(mapped.invalid).toBe(5);
    expect(mapped.reasons).toEqual({
      duplicate_location_alias: 3,
      duplicate_location_name: 2,
    });
    expect(mapped.records.map((r) => `${r.mapKey}:${r.nameKey}`)).toEqual([
      'contraband:gate',
      'contraband:arena',
      'grad:gate',
    ]);

    // Also verify runImport catches target DB duplicate-key conflicts without aborting.
    const source: ImportSource = {
      async *readCollection() {
        /* unused */
      },
      readJsonFile(file) {
        if (file !== 'teleportLocations.json') return Promise.resolve({ found: false });
        return Promise.resolve({
          found: true,
          ok: true,
          data: {
            maps: {
              Contraband: {
                locations: {
                  Gate: { aliases: ['Main'], coordinates: { x: 1, y: 2, z: 3 } },
                  Spawn: { aliases: ['gate'], coordinates: { x: 4, y: 5, z: 6 } },
                  Arena: { aliases: ['ExistingAlias'], coordinates: { x: 7, y: 8, z: 9 } },
                },
              },
            },
          },
        });
      },
    };
    const target = new MemoryTarget();
    const origUpsert = target.teleports.upsert.bind(target.teleports);
    target.teleports.upsert = (filter, doc) => {
      if (doc.nameKey === 'arena') {
        return Promise.reject(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
      }
      return origUpsert(filter, doc);
    };

    const summary = await runImport(source, target, {
      dryRun: false,
      includeMongo: false,
      includeJson: true,
      now: FIXED_DATE,
    });
    const tpSummary = summary.sources.find((s) => s.source === 'teleportLocations.json');
    expect(tpSummary).toEqual({
      source: 'teleportLocations.json',
      scanned: 3,
      inserted: 1,
      updated: 0,
      skipped: 0,
      invalid: 2,
      reasons: {
        duplicate_key_conflict: 1,
        duplicate_location_alias: 1,
      },
    });
  });

  it('maps admin activity sessions and safely skips malformed entries', async () => {
    const mapped = mapAdminActivityJson({
      admins: {
        [PLAYFAB]: {
          name: 'Admin One',
          servers: {
            'EU 1': {
              activity: {
                '2025-01-02': {
                  start: '2025-01-02T10:00:00.000Z',
                  end: '2025-01-02T10:05:00.000Z',
                  duration: 999_999,
                },
                '2025-01-03': {
                  start: 1_735_898_400_000,
                  duration: 120,
                },
                'not-a-date': {
                  start: '2025-01-02T10:00:00.000Z',
                },
                '2025-01-04': {
                  duration: 5,
                },
                '2025-01-05': {
                  start: '2025-01-05T00:00:00.000Z',
                  duration: -1,
                },
              },
            },
          },
        },
        [PLAYFAB_2]: {
          servers: {
            'NA 2': {
              activity: {
                '2025-01-02': {
                  start: '2025-01-02T10:00:00.000Z',
                  end: '2025-01-02T09:00:00.000Z',
                },
              },
            },
          },
        },
        badadmin: {
          servers: {
            'EU 1': {
              activity: {
                '2025-01-02': { start: '2025-01-02T10:00:00.000Z' },
              },
            },
          },
        },
        nulladmin: null,
      },
    });

    expect(mapped.scanned).toBe(8);
    expect(mapped.invalid).toBe(6);
    expect(mapped.reasons).toEqual({
      invalid_admin: 1,
      invalid_admin_id: 1,
      invalid_date: 1,
      invalid_duration: 1,
      invalid_end: 1,
      invalid_start: 1,
    });
    expect(mapped.records).toHaveLength(2);
    expect(mapped.records[0]).toMatchObject({
      playFabId: PLAYFAB,
      adminName: 'Admin One',
      serverId: 'eu_1',
      date: '2025-01-02',
      startedAt: new Date('2025-01-02T10:00:00.000Z'),
      endedAt: new Date('2025-01-02T10:05:00.000Z'),
      durationSeconds: 300,
    });
    expect(mapped.records[1]).toMatchObject({
      playFabId: PLAYFAB,
      adminName: 'Admin One',
      serverId: 'eu_1',
      date: '2025-01-03',
      startedAt: new Date(1_735_898_400_000),
      durationSeconds: 120,
    });
    expect(mapped.records[1]?.endedAt).toBeUndefined();
    for (const doc of mapped.records) {
      await expect(new AdminActivityModel(doc).validate()).resolves.toBeUndefined();
    }
  });

  it('maps stats command counts into deterministic aggregate admin actions', async () => {
    const mapped = mapStatsJson({
      admins: {
        [PLAYFAB]: {
          name: 'Admin One',
          servers: {
            'EU 1': {
              adminActions: {
                '2025-01-02': {
                  Ban: 2,
                  'slay.player': 1,
                  '': 3,
                  bad: -1,
                },
                'bad-date': { kick: 1 },
              },
            },
          },
        },
        [DISCORD_ADMIN]: {
          servers: {
            'NA 2': {
              adminActions: {
                '2025-01-02': { kick: 1 },
              },
            },
          },
        },
        badadmin: {
          servers: {
            'EU 1': {
              adminActions: {
                '2025-01-02': { ban: 1 },
              },
            },
          },
        },
        nulladmin: null,
      },
    });

    expect(mapped.scanned).toBe(8);
    expect(mapped.invalid).toBe(5);
    expect(mapped.reasons).toEqual({
      invalid_admin: 1,
      invalid_admin_id: 1,
      invalid_command: 1,
      invalid_count: 1,
      invalid_date: 1,
    });
    expect(mapped.records).toHaveLength(3);
    expect(mapped.records[0]).toEqual({
      serverId: 'eu_1',
      adminKey: `playfab:${PLAYFAB}`,
      adminName: 'Admin One',
      playFabId: PLAYFAB,
      command: 'ban',
      date: '2025-01-02',
      count: 2,
    });
    expect(mapped.records[1]).toEqual({
      serverId: 'eu_1',
      adminKey: `playfab:${PLAYFAB}`,
      adminName: 'Admin One',
      playFabId: PLAYFAB,
      command: 'slay.player',
      date: '2025-01-02',
      count: 1,
    });
    expect(mapped.records[2]).toEqual({
      serverId: 'na_2',
      adminKey: `discord:${DISCORD_ADMIN}`,
      adminName: DISCORD_ADMIN,
      discordId: DISCORD_ADMIN,
      command: 'kick',
      date: '2025-01-02',
      count: 1,
    });
    for (const doc of mapped.records) {
      await expect(new AdminActionModel(doc).validate()).resolves.toBeUndefined();
    }
  });

  it('counts banned words as unmapped without inventing a target model', () => {
    expect(mapBannedWordsJson({ words: ['bad', ' worse ', 5, ''] })).toEqual({
      scanned: 4,
      unmapped: 2,
      invalid: 2,
      reasons: { invalid_word: 2 },
    });
    expect(mapBannedWordsJson(['one', 'two'])).toMatchObject({
      scanned: 2,
      unmapped: 2,
      invalid: 0,
    });
    expect(mapBannedWordsJson(null)).toEqual({
      scanned: 1,
      unmapped: 0,
      invalid: 1,
      reasons: { invalid_root: 1 },
    });
  });
});

function buildFullSource(): FakeSource {
  return new FakeSource(
    {
      logs: [
        legacyLog(),
        legacyLog({
          _id: '507f1f77bcf86cd799439012',
          admin: `Console (${PLAYFAB_ADMIN})`,
          type: 'mute',
          duration: { toNumber: () => 15 },
        }),
        legacyLog({ _id: '507f1f77bcf86cd799439013', id: 'bad' }),
        legacyLog({ _id: '507f1f77bcf86cd799439014', duration: -5 }),
      ],
      warns: [
        {
          _id: OID_WARN,
          id: PLAYFAB_2,
          infractions: 3,
          expirationDate: new Date('2025-02-01T00:00:00.000Z'),
        },
        {
          _id: '507f1f77bcf86cd799439023',
          id: PLAYFAB,
          infractions: 1,
        },
      ],
      infractions: [
        { _id: OID_INFRACTION, id: PLAYFAB, infractions: 4, words: [['slur1', 'slur2']] },
        { _id: '507f1f77bcf86cd799439034', id: 'bad', infractions: 1, words: [] },
      ],
    },
    {
      'whitelist.json': jsonData({
        servers: [{ name: 'EU 1', enabled: true }],
        players: [{ id: PLAYFAB, server: 'EU 1' }],
      }),
      'teleportLocations.json': jsonData({
        maps: {
          Contraband: {
            locations: {
              Tower: { aliases: ['top'], coordinates: { x: 1, y: 2, z: 3 } },
              Bad: { coordinates: { x: 'nope', y: 1, z: 2 } },
            },
          },
        },
      }),
      'adminActivity.json': jsonData({
        admins: {
          [PLAYFAB]: {
            name: 'Admin One',
            servers: {
              'EU 1': {
                activity: {
                  '2025-01-02': {
                    start: '2025-01-02T10:00:00.000Z',
                    end: '2025-01-02T10:01:00.000Z',
                  },
                  'bad-date': { start: '2025-01-02T10:00:00.000Z' },
                },
              },
            },
          },
        },
      }),
      'stats.json': jsonData({
        admins: {
          [PLAYFAB]: {
            name: 'Admin One',
            servers: {
              'EU 1': {
                adminActions: {
                  '2025-01-02': { ban: 2 },
                },
              },
            },
          },
          badadmin: {
            servers: {
              'EU 1': { adminActions: { '2025-01-02': { ban: 1 } } },
            },
          },
        },
      }),
      'bannedWords.json': jsonData({ words: ['bad', 'worse', 3] }),
    },
  );
}

describe('runImport orchestration, idempotency, and dry-run', () => {
  it('reports accurate dry-run counts without writing, then inserts once and updates on re-run', async () => {
    const source = buildFullSource();
    const target = new MemoryTarget();

    const dryRun = await runImport(source, target, {
      dryRun: true,
      includeMongo: true,
      includeJson: true,
      now: FIXED_DATE,
    });
    expect(dryRun.dryRun).toBe(true);
    expect(target.writes).toBe(0);
    expect(target.punishments.docs.size).toBe(0);
    expect(dryRun.sources).toEqual([
      {
        source: 'mongo.logs',
        scanned: 4,
        inserted: 2,
        updated: 0,
        skipped: 0,
        invalid: 2,
        reasons: { invalid_duration: 1, invalid_player_id: 1 },
      },
      {
        source: 'mongo.warns',
        scanned: 2,
        inserted: 1,
        updated: 0,
        skipped: 0,
        invalid: 1,
        reasons: { invalid_expiration_date: 1 },
      },
      {
        source: 'mongo.infractions',
        scanned: 2,
        inserted: 1,
        updated: 0,
        skipped: 0,
        invalid: 1,
        reasons: { invalid_player_id: 1 },
      },
      {
        source: 'whitelist.json',
        scanned: 2,
        inserted: 1,
        updated: 0,
        skipped: 0,
        invalid: 0,
        reasons: {},
      },
      {
        source: 'teleportLocations.json',
        scanned: 2,
        inserted: 1,
        updated: 0,
        skipped: 0,
        invalid: 1,
        reasons: { invalid_coordinates: 1 },
      },
      {
        source: 'adminActivity.json',
        scanned: 2,
        inserted: 1,
        updated: 0,
        skipped: 0,
        invalid: 1,
        reasons: { invalid_date: 1 },
      },
      {
        source: 'stats.json',
        scanned: 2,
        inserted: 1,
        updated: 0,
        skipped: 0,
        invalid: 1,
        reasons: { invalid_admin_id: 1 },
      },
      {
        source: 'bannedWords.json',
        scanned: 3,
        inserted: 0,
        updated: 0,
        skipped: 2,
        invalid: 1,
        reasons: { invalid_word: 1, unmapped_no_target_model: 2 },
      },
    ]);

    const firstRun = await runImport(source, target, {
      dryRun: false,
      includeMongo: true,
      includeJson: true,
      now: FIXED_DATE,
    });
    expect(firstRun.dryRun).toBe(false);
    expect(target.writes).toBe(8);
    expect(target.punishments.docs.size).toBe(2);
    expect(target.warns.docs.size).toBe(1);
    expect(target.infractions.docs.size).toBe(1);
    expect(target.whitelists.docs.size).toBe(1);
    expect(target.teleports.docs.size).toBe(1);
    expect(target.adminActivities.docs.size).toBe(1);
    expect(target.adminActions.docs.size).toBe(1);
    expect(firstRun.sources).toEqual(dryRun.sources);

    const secondRun = await runImport(source, target, {
      dryRun: false,
      includeMongo: true,
      includeJson: true,
      now: FIXED_DATE,
    });
    expect(target.punishments.docs.size).toBe(2);
    expect(target.warns.docs.size).toBe(1);
    expect(target.infractions.docs.size).toBe(1);
    expect(target.whitelists.docs.size).toBe(1);
    expect(target.teleports.docs.size).toBe(1);
    expect(target.adminActivities.docs.size).toBe(1);
    expect(target.adminActions.docs.size).toBe(1);
    expect(secondRun.sources.map((entry) => entry.inserted)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(secondRun.sources.map((entry) => entry.updated)).toEqual([2, 1, 1, 1, 1, 1, 1, 0]);
    expect(secondRun.sources.map((entry) => entry.scanned)).toEqual(
      firstRun.sources.map((entry) => entry.scanned),
    );
    expect(secondRun.sources.map((entry) => entry.invalid)).toEqual(
      firstRun.sources.map((entry) => entry.invalid),
    );

    const dryRunAfter = await runImport(source, target, {
      dryRun: true,
      includeMongo: true,
      includeJson: true,
      now: FIXED_DATE,
    });
    expect(target.writes).toBe(16);
    expect(dryRunAfter.sources.map((entry) => entry.inserted)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(dryRunAfter.sources.map((entry) => entry.updated)).toEqual([2, 1, 1, 1, 1, 1, 1, 0]);
  });

  it('reports missing and malformed JSON files cleanly without writing', async () => {
    const source = new FakeSource(
      {},
      {
        'whitelist.json': { found: true, ok: false, error: 'invalid json' },
        'stats.json': jsonData({ admins: null }),
      },
    );
    const target = new MemoryTarget();
    const summary = await runImport(source, target, {
      dryRun: false,
      includeMongo: false,
      includeJson: true,
      now: FIXED_DATE,
    });
    expect(target.writes).toBe(0);
    expect(summary.sources).toHaveLength(5);
    expect(summary.sources[0]).toMatchObject({
      source: 'whitelist.json',
      scanned: 0,
      invalid: 1,
      reasons: { parse_error: 1 },
    });
    expect(summary.sources[1]).toMatchObject({
      source: 'teleportLocations.json',
      skipped: 1,
      reasons: { missing_file: 1 },
    });
    expect(summary.sources[3]).toMatchObject({
      source: 'stats.json',
      scanned: 1,
      invalid: 1,
      reasons: { invalid_admins: 1 },
    });
  });
});

describe('Mongo target dry-run safety', () => {
  it('disables autoCreate/autoIndex for dry-run connections and enables them live', () => {
    expect(targetConnectionOptions(true)).toEqual({ autoCreate: false, autoIndex: false });
    expect(targetConnectionOptions(false)).toEqual({ autoCreate: true, autoIndex: true });
  });

  it('uses read-only raw collections in dry-run without compiling models or running DDL', async () => {
    const findOne = vi.fn().mockResolvedValue(null);
    const collection = vi.fn(() => ({ findOne }));
    const model = vi.fn(() => {
      throw new Error('model compilation must not run in dry-run');
    });
    // Minimal structural fake: dry-run must touch collection() only, never model()/init().
    const fakeConnection = { collection, model } as unknown as Connection;

    const target = await createMongoTarget(fakeConnection, { dryRun: true });
    expect(model).not.toHaveBeenCalled();
    expect(collection).toHaveBeenCalledTimes(7);
    await expect(target.punishments.exists({ legacyId: 'x' })).resolves.toBe(false);
    expect(findOne).toHaveBeenCalledWith({ legacyId: 'x' }, { projection: { _id: 1 } });
    await expect(target.punishments.upsert({ legacyId: 'x' }, {} as Punishment)).rejects.toThrow(
      /read-only/,
    );
  });

  it('initializes all live models so unique indexes exist before upserts', async () => {
    const init = vi.fn().mockResolvedValue(undefined);
    const createIndexes = vi.fn().mockResolvedValue(undefined);
    const model = vi.fn(() => ({
      init,
      createIndexes,
      exists: vi.fn(),
      updateOne: vi.fn(),
    }));
    // Minimal structural fake: live target compilation must await init() for every model
    // and createIndexes() for TeleportModel (autoIndex: false).
    const fakeConnection = { models: {}, model } as unknown as Connection;

    await createMongoTarget(fakeConnection, { dryRun: false });
    expect(model).toHaveBeenCalledTimes(7);
    expect(init).toHaveBeenCalledTimes(7);
    expect(createIndexes).toHaveBeenCalledTimes(1);
  });
});

describe('CLI parsing, redaction, and formatting', () => {
  it('parses all flags, equals-form values, and environment fallbacks', () => {
    const fromFlags = parseImportArgs(
      [
        '--source-mongo',
        'mongodb://user:secret@src:27017/old',
        '--source-db=olddb',
        '--source-dir',
        '/tmp/legacy',
        '--target-mongo=mongodb+srv://user:secret@cluster.example.net/frezz',
        '--target-db',
        'newdb',
        '--dry-run',
        '--json',
      ],
      {},
    );
    expect(fromFlags).toEqual({
      help: false,
      options: {
        sourceMongoUri: 'mongodb://user:secret@src:27017/old',
        sourceDb: 'olddb',
        sourceDir: '/tmp/legacy',
        targetMongoUri: 'mongodb+srv://user:secret@cluster.example.net/frezz',
        targetDb: 'newdb',
        dryRun: true,
        json: true,
      },
    });

    const fromEnv = parseImportArgs([], {
      SOURCE_MONGODB_URI: 'mongodb://src:27017/old',
      SOURCE_MONGODB_DB: 'olddb',
      SOURCE_JSON_DIR: '/tmp/json',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/frezz',
    });
    expect(fromEnv).toEqual({
      help: false,
      options: {
        sourceMongoUri: 'mongodb://src:27017/old',
        sourceDb: 'olddb',
        sourceDir: '/tmp/json',
        targetMongoUri: 'mongodb://127.0.0.1:27017/frezz',
        targetDb: undefined,
        dryRun: false,
        json: false,
      },
    });

    const flagsOverrideEnv = parseImportArgs(['--target-mongo', 'mongodb://flag:27017/new'], {
      SOURCE_JSON_DIR: '/tmp/json',
      MONGODB_URI: 'mongodb://env:27017/old',
      TARGET_MONGODB_URI: 'mongodb://env2:27017/old2',
    });
    expect(flagsOverrideEnv.help).toBe(false);
    if (!flagsOverrideEnv.help) {
      expect(flagsOverrideEnv.options.targetMongoUri).toBe('mongodb://flag:27017/new');
      expect(flagsOverrideEnv.options.sourceDir).toBe('/tmp/json');
    }

    expect(parseImportArgs(['--help'], {})).toEqual({ help: true });
  });

  it('rejects malformed CLI input without leaking URI credentials', () => {
    expect(() => parseImportArgs(['--source-dir', '/tmp/json'], {})).toThrow(CliError);
    expect(() => parseImportArgs(['--source-mongo'], {})).toThrow(/requires a value/);
    expect(() => parseImportArgs(['--bogus'], {})).toThrow(/Unknown option/);
    expect(() =>
      parseImportArgs(
        ['--source-dir', '/tmp/json', '--target-mongo', 'http://user:secret@host/db'],
        {},
      ),
    ).toThrow(/must start with/);
    try {
      parseImportArgs(
        ['--source-dir', '/tmp/json', '--target-mongo', 'http://user:secret@host/db'],
        {},
      );
      expect.unreachable();
    } catch (err) {
      expect(err instanceof Error ? err.message : String(err)).not.toContain('secret');
    }
  });

  it('redacts MongoDB credentials and query strings in URIs and error text', () => {
    expect(redactMongoUri('mongodb://user:secret@host:27017/old?retryWrites=true')).toBe(
      'mongodb://***:***@host:27017/old',
    );
    expect(redactMongoUri('mongodb+srv://user:secret@cluster.example.net/frezz?x=1')).toBe(
      'mongodb+srv://***:***@cluster.example.net/frezz',
    );
    expect(redactMongoUri('mongodb://127.0.0.1:27017/frezz')).toBe(
      'mongodb://127.0.0.1:27017/frezz',
    );
    expect(redactMongoUri('')).toBe('');

    const redacted = redactText('failed to connect to mongodb://user:secret@host:27017/old');
    expect(redacted).not.toContain('secret');
    expect(redacted).toContain('mongodb://***:***@host:27017/old');
  });

  it('formats dry-run/live tables and JSON-compatible summaries', () => {
    const summary = {
      dryRun: true,
      sources: [
        {
          source: 'mongo.logs',
          scanned: 4,
          inserted: 2,
          updated: 1,
          skipped: 0,
          invalid: 1,
          reasons: { invalid_duration: 1 },
        },
      ],
    };
    const table = formatSummary(summary);
    expect(table).toContain('DRY RUN');
    expect(table).toContain('would-insert/would-update');
    expect(table).toContain('mongo.logs');
    expect(table).toContain('invalid_duration=1');
    expect(table).toMatch(/mongo\.logs\s+4\s+2\s+1\s+0\s+1\s+invalid_duration=1/);

    expect(formatSummary({ ...summary, dryRun: false })).toContain('LIVE RUN');
  });

  it('handles help and parse errors through runCli without touching MongoDB', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = {
      stdout: (message) => stdout.push(message),
      stderr: (message) => stderr.push(message),
    };

    await expect(runCli(['--help'], {}, io)).resolves.toBe(0);
    expect(stdout.join('')).toContain('Usage: tsx scripts/import/index.ts');

    await expect(runCli(['--bogus'], {}, io)).resolves.toBe(2);
    expect(stderr.join('')).toContain('Unknown option');

    stdout.length = 0;
    stderr.length = 0;
    await expect(
      runCli(['--source-dir', '/tmp/json', '--target-mongo', 'http://user:secret@host/db'], {}, io),
    ).resolves.toBe(2);
    expect(stderr.join('')).not.toContain('secret');
  });
});
