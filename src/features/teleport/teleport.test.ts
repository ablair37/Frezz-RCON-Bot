import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeleportModel } from '../../db/index.js';
import type {
  OnlinePlayer,
  ServerLiveState,
  ServerMatchStateEvent,
  ServerStateChangeEvent,
} from '../../servers/index.js';
import {
  MemoryTeleportStore,
  MongoTeleportStore,
  TeleportConflictError,
  TeleportDisabledError,
  TeleportNotFoundError,
  TeleportService,
  TeleportValidationError,
  buildTeleportCommand,
  escapeDiscordText,
  formatCoordinates,
  isTeleportFailureResponse,
  normalizePlayFabId,
  parseAliasesInput,
  parseCoordinateToken,
  sanitizeRconText,
  validateAliasesAgainstName,
  validateCoordinates,
  validateLocationName,
  validateMapName,
  type TeleportServerConfig,
  type TeleportServerManager,
} from './index.js';

const PF_ADMIN = 'A1B2C3D4E5F60718';
const PF_PLAYER = '8DB047B901A3A6D0';
const PF_OTHER = '909275ECE8FEDDB';
const FIXED_NOW = new Date('2026-12-14T18:00:00.000Z');

class FakeTeleportManager extends EventEmitter implements TeleportServerManager {
  readonly sent: { serverId: string; command: string }[] = [];
  readonly states = new Map<string, Pick<ServerLiveState, 'connected' | 'map' | 'players'>>();
  readonly players = new Map<string, OnlinePlayer[]>();
  readonly admins = new Map<string, Set<string>>();
  sendHandler: (serverId: string, command: string) => Promise<string> = (serverId, command) =>
    Promise.resolve(command === 'info' ? `Map: ${this.states.get(serverId)?.map ?? ''}` : 'OK');
  refreshHandler?: (serverId: string) => Promise<void>;

  send(serverId: string, command: string): Promise<string> {
    this.sent.push({ serverId, command });
    return this.sendHandler(serverId, command);
  }

  getServerState(
    serverId: string,
  ): Pick<ServerLiveState, 'connected' | 'map' | 'players'> | undefined {
    return this.states.get(serverId);
  }

  getOnlinePlayers(serverId: string): OnlinePlayer[] {
    return this.players.get(serverId) ?? [];
  }

  isLiveAdmin(serverId: string, playFabId: string): boolean | null {
    return this.admins.get(serverId)?.has(playFabId.toUpperCase()) ?? false;
  }

  refreshServer(serverId: string): Promise<void> {
    if (this.refreshHandler) {
      return this.refreshHandler(serverId);
    }
    return Promise.resolve();
  }
}

function makeOnlinePlayer(playFabId: string, name: string): OnlinePlayer {
  return {
    playFabId,
    name,
    ping: 30,
    team: null,
    joinedAt: FIXED_NOW,
  };
}

function makeServers(): TeleportServerConfig[] {
  return [
    { id: 'eu_1', name: 'EU #1', teleportSystem: true },
    { id: 'na_1', name: 'NA #1', teleportSystem: false },
  ];
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('teleport validation', () => {
  it('supports spaces, dots, and mixed casing in map, location, and aliases', () => {
    expect(validateMapName('  Map.v1 Test  ')).toBe('Map.v1 Test');
    expect(validateLocationName("  St. George's Tower v2.5  ")).toBe("St. George's Tower v2.5");
    expect(parseAliasesInput(' Tower 1.0 | tower 1.0 |  Mid.Roof  | ')).toEqual([
      'Tower 1.0',
      'Mid.Roof',
    ]);
    expect(validateAliasesAgainstName('Spawn', ['S1', 'Mid.Pt'])).toEqual(['S1', 'Mid.Pt']);
  });

  it('rejects empty strings, control chars, and self-aliasing', () => {
    expect(() => validateMapName('   ')).toThrow(TeleportValidationError);
    expect(() => validateLocationName('Bad\nName')).toThrow(TeleportValidationError);
    expect(() => parseAliasesInput('ok|bad\u0000alias')).toThrow(TeleportValidationError);
    expect(() => validateAliasesAgainstName('Top Tower', ['top tower'])).toThrow(
      TeleportValidationError,
    );
  });

  it('preserves finite floating-point coordinates and normalizes -0', () => {
    expect(validateCoordinates({ x: -12.5, y: -0, z: 450.75 })).toEqual({
      x: -12.5,
      y: 0,
      z: 450.75,
    });
    expect(parseCoordinateToken('-12.5')).toBe(-12.5);
    expect(parseCoordinateToken('.25')).toBe(0.25);
    expect(parseCoordinateToken('-0')).toBe(0);
    expect(parseCoordinateToken('12px')).toBeNull();
    expect(parseCoordinateToken('NaN')).toBeNull();
    expect(() => validateCoordinates({ x: Number.NaN, y: 0, z: 0 })).toThrow(
      TeleportValidationError,
    );
    expect(() => validateCoordinates({ x: Number.POSITIVE_INFINITY, y: 0, z: 0 })).toThrow(
      TeleportValidationError,
    );
    expect(formatCoordinates({ x: -12.5, y: 0, z: 450.75 })).toBe('X=-12.5, Y=0, Z=450.75');
  });

  it('validates PlayFab IDs, builds teleportplayer RCON commands, and detects RCON errors', () => {
    expect(normalizePlayFabId(` ${PF_PLAYER.toLowerCase()} `)).toBe(PF_PLAYER);
    expect(() => normalizePlayFabId('100000000000000001')).toThrow(TeleportValidationError);
    expect(() => normalizePlayFabId('not-hex')).toThrow(TeleportValidationError);

    expect(buildTeleportCommand(PF_PLAYER.toLowerCase(), { x: -12.5, y: 0.25, z: 450.75 })).toBe(
      `teleportplayer ${PF_PLAYER} x=-12.5,y=0.25,z=450.75`,
    );

    expect(isTeleportFailureResponse('')).toBe(false);
    expect(isTeleportFailureResponse('Teleported player')).toBe(false);
    expect(isTeleportFailureResponse('Player not found')).toBe(true);
    expect(isTeleportFailureResponse('Invalid coordinates')).toBe(true);
    expect(isTeleportFailureResponse('Not connected')).toBe(true);
  });

  it('sanitizes RCON replies and escapes Discord markdown and mentions', () => {
    expect(sanitizeRconText('Tower\r\n\tOne\u0000')).toBe('Tower One');
    const escaped = escapeDiscordText('@everyone **bold** <@123456789012345678>');
    expect(escaped).not.toContain('@everyone');
    expect(escaped).toContain('@\u200beveryone');
    expect(escaped).toContain('\\*\\*bold\\*\\*');
    expect(escaped).toContain('<@\u200b123456789012345678>');
  });
});

describe('MemoryTeleportStore', () => {
  it('stores and queries case-insensitively with spaces, dots, and float coordinates', async () => {
    const store = new MemoryTeleportStore();
    await store.create(
      {
        map: 'Map.v1 Test',
        name: "St. George's Tower v2.5",
        aliases: ['Tower.1', 'George Spot'],
        coordinates: { x: -12.5, y: 0.25, z: 450.75 },
      },
      FIXED_NOW,
    );
    await store.create(
      {
        map: 'Contraband',
        name: "St. George's Tower v2.5",
        coordinates: { x: 1.5, y: 2.5, z: 3.5 },
      },
      FIXED_NOW,
    );

    expect(await store.listMaps()).toEqual(['Contraband', 'Map.v1 Test']);
    const byName = await store.findByName('map.v1 test', "st. george's tower v2.5");
    expect(byName?.coordinates).toEqual({ x: -12.5, y: 0.25, z: 450.75 });

    const byAlias = await store.findByNameOrAlias('MAP.V1 TEST', 'george spot');
    expect(byAlias?.name).toBe("St. George's Tower v2.5");
  });

  it('prevents duplicate names/aliases on the same map, but allows editing self without self-collision', async () => {
    const store = new MemoryTeleportStore();
    await store.create(
      {
        map: 'Contraband',
        name: 'Tower',
        aliases: ['Roof'],
        coordinates: { x: 1.2, y: 2.3, z: 3.4 },
      },
      FIXED_NOW,
    );
    await store.create(
      {
        map: 'Contraband',
        name: 'Arena',
        aliases: ['Pit'],
        coordinates: { x: 10, y: 20, z: 30 },
      },
      FIXED_NOW,
    );

    await expect(
      store.create(
        { map: 'contraband', name: 'roof', coordinates: { x: 0, y: 0, z: 0 } },
        FIXED_NOW,
      ),
    ).rejects.toThrow(TeleportConflictError);

    // Editing coordinates or aliases on Tower must NOT collide with Tower itself.
    const edited = await store.update(
      'Contraband',
      'tower',
      { coordinates: { x: 5.5, y: 6.5, z: 7.5 }, aliases: ['Roof', 'Top'] },
      new Date('2026-12-14T19:00:00.000Z'),
    );
    expect(edited.coordinates).toEqual({ x: 5.5, y: 6.5, z: 7.5 });
    expect(edited.aliases).toEqual(['Roof', 'Top']);

    // Editing Tower to collide with Arena's name/alias MUST fail.
    await expect(
      store.update('Contraband', 'Tower', { aliases: ['pit'] }, FIXED_NOW),
    ).rejects.toThrow(TeleportConflictError);

    // Renaming updates keys and frees the old name.
    const renamed = await store.update('Contraband', 'Tower', { newName: 'High Tower' }, FIXED_NOW);
    expect(renamed.name).toBe('High Tower');
    expect(await store.findByName('Contraband', 'Tower')).toBeNull();
    expect(await store.findByName('Contraband', 'High Tower')).not.toBeNull();
  });

  it('throws TeleportNotFoundError on missing update and returns null on missing remove', async () => {
    const store = new MemoryTeleportStore();
    await expect(
      store.update('Contraband', 'Missing', { coordinates: { x: 1, y: 2, z: 3 } }, FIXED_NOW),
    ).rejects.toThrow(TeleportNotFoundError);
    expect(await store.remove('Contraband', 'Missing')).toBeNull();
  });
});

describe('MongoTeleportStore', () => {
  function queryChain<T>(result: T) {
    const chain = {
      lean: vi.fn(() => chain),
      exec: vi.fn(() => Promise.resolve(result)),
    };
    return chain;
  }

  it('queries normalized keys with exact equality (no $regex) and excludes _id on update', async () => {
    const store = new MongoTeleportStore();
    const docId = '507f1f77bcf86cd799439011';
    const existingDoc = {
      _id: docId,
      map: 'Map.v1 Test',
      mapKey: 'map.v1 test',
      name: 'Dot.Name Space',
      nameKey: 'dot.name space',
      aliases: ['Old.Alias'],
      aliasKeys: ['old.alias'],
      coordinates: { x: 1.5, y: 2.5, z: 3.5 },
      updatedAt: FIXED_NOW,
      save: vi.fn(() => Promise.resolve()),
    };

    const findOneSpy = vi
      .spyOn(TeleportModel, 'findOne')
      .mockImplementationOnce(() => queryChain(existingDoc) as never)
      .mockImplementationOnce(() => queryChain(null) as never);

    const updated = await store.update(
      'MAP.V1 TEST',
      'dot.name space',
      { coordinates: { x: -4.25, y: 9.75, z: 100.5 } },
      new Date('2026-12-14T19:00:00.000Z'),
    );

    expect(findOneSpy).toHaveBeenNthCalledWith(1, {
      mapKey: 'map.v1 test',
      nameKey: 'dot.name space',
    });
    expect(findOneSpy).toHaveBeenNthCalledWith(2, {
      _id: { $ne: docId },
      mapKey: 'map.v1 test',
      $or: [
        { nameKey: { $in: ['dot.name space', 'old.alias'] } },
        { aliasKeys: { $in: ['dot.name space', 'old.alias'] } },
      ],
    });
    expect(existingDoc.save).toHaveBeenCalledTimes(1);
    expect(updated.coordinates).toEqual({ x: -4.25, y: 9.75, z: 100.5 });
  });

  it('converts Mongo duplicate key errors on create to TeleportConflictError', async () => {
    const store = new MongoTeleportStore();
    vi.spyOn(TeleportModel, 'findOne').mockImplementation(() => queryChain(null) as never);
    vi.spyOn(TeleportModel, 'create').mockRejectedValueOnce({ code: 11000 });

    await expect(
      store.create(
        {
          map: 'Contraband',
          name: 'Spawn',
          coordinates: { x: 0, y: 0, z: 0 },
        },
        FIXED_NOW,
      ),
    ).rejects.toThrow(TeleportConflictError);
  });
});

describe('TeleportService', () => {
  it('tracks map changes across matchstate and disconnect events and never caches failures', async () => {
    const store = new MemoryTeleportStore();
    const manager = new FakeTeleportManager();
    manager.states.set('eu_1', {
      connected: true,
      map: 'Contraband',
      players: new Map(),
    });

    const service = new TeleportService({
      store,
      manager,
      servers: makeServers(),
      logger: pino({ level: 'silent' }),
      now: () => FIXED_NOW,
    });
    const detach = service.attach();

    expect(await service.getCurrentMap('eu_1')).toBe('Contraband');

    // leaving_map invalidates current map.
    const leaving: ServerMatchStateEvent = {
      serverId: 'eu_1',
      serverName: 'EU #1',
      event: {
        type: 'match_state',
        raw: 'MatchState: Leaving map',
        rawState: 'Leaving map',
        state: 'leaving_map',
      },
      previousState: 'in_progress',
    };
    manager.emit('matchstate', leaving);

    // Simulate failed refresh (RCON error): must return null and NOT cache a stale map.
    manager.states.set('eu_1', { connected: true, map: null, players: new Map() });
    manager.sendHandler = () => Promise.reject(new Error('timeout'));
    expect(await service.getCurrentMap('eu_1')).toBeNull();

    // Subsequent match start updates live state -> picks up the new map cleanly.
    manager.sendHandler = () => Promise.resolve('Map: Grad');
    const inProgress: ServerMatchStateEvent = {
      serverId: 'eu_1',
      serverName: 'EU #1',
      event: {
        type: 'match_state',
        raw: 'MatchState: In progress',
        rawState: 'In progress',
        state: 'in_progress',
      },
      previousState: 'waiting_to_start',
    };
    manager.emit('matchstate', inProgress);
    await flush();

    expect(await service.getCurrentMap('eu_1')).toBe('Grad');

    // Disconnect clears tracked map.
    const disconnected: ServerStateChangeEvent = {
      serverId: 'eu_1',
      serverName: 'EU #1',
      connected: false,
      reconnected: false,
      state: {
        serverId: 'eu_1',
        serverName: 'EU #1',
        connected: false,
        clientState: 'disconnected',
        map: null,
        gamemode: null,
        hostname: null,
        maxPlayers: null,
        matchState: null,
        rawMatchState: null,
        players: new Map(),
        admins: new Set(),
        adminsKnown: false,
        adminsRefreshedAt: null,
        lastConnectedAt: null,
        lastDisconnectedAt: FIXED_NOW,
        downSince: FIXED_NOW,
        downAlertSent: false,
        subscribedChannels: new Set(),
      },
    };
    manager.states.set('eu_1', { connected: false, map: null, players: new Map() });
    manager.emit('stateChange', disconnected);
    expect(await service.getCurrentMap('eu_1')).toBeNull();

    detach();
  });

  it('enforces teleportSystem flag, validates RCON replies, and awaits both teleports in teleportWith', async () => {
    const store = new MemoryTeleportStore();
    const manager = new FakeTeleportManager();
    manager.players.set('eu_1', [
      makeOnlinePlayer(PF_ADMIN, 'AdminBob'),
      makeOnlinePlayer(PF_PLAYER, 'Alice'),
      makeOnlinePlayer(PF_OTHER, 'Alice Two'),
    ]);

    const service = new TeleportService({
      store,
      manager,
      servers: makeServers(),
      logger: pino({ level: 'silent' }),
    });

    await expect(service.teleportPlayer('na_1', PF_PLAYER, { x: 1, y: 2, z: 3 })).rejects.toThrow(
      TeleportDisabledError,
    );

    expect(service.resolveOnlinePlayer('eu_1', 'alice')).toMatchObject({
      kind: 'found',
      player: { playFabId: PF_PLAYER },
    });
    expect(service.resolveOnlinePlayer('eu_1', 'ali')).toMatchObject({
      kind: 'ambiguous',
    });

    await expect(
      service.teleportWith('eu_1', PF_ADMIN, PF_ADMIN, { x: 1, y: 2, z: 3 }),
    ).rejects.toThrow(TeleportValidationError);

    manager.sendHandler = (_srv, cmd) =>
      cmd.includes(PF_PLAYER) ? Promise.resolve('Player not found') : Promise.resolve('Teleported');

    const withResult = await service.teleportWith('eu_1', PF_ADMIN, PF_PLAYER, {
      x: 10.5,
      y: -20.25,
      z: 300.125,
    });
    expect(withResult.ok).toBe(false);
    expect(withResult.admin.ok).toBe(true);
    expect(withResult.target.ok).toBe(false);
    expect(manager.sent).toEqual([
      { serverId: 'eu_1', command: `teleportplayer ${PF_ADMIN} x=10.5,y=-20.25,z=300.125` },
      { serverId: 'eu_1', command: `teleportplayer ${PF_PLAYER} x=10.5,y=-20.25,z=300.125` },
    ]);
  });
});

describe('teleport review regressions', () => {
  it('rejects stale cached maps after a swallowed refresh failure and reconnect', async () => {
    const manager = new FakeTeleportManager();
    manager.states.set('eu_1', { connected: true, map: 'Contraband', players: new Map() });
    manager.refreshHandler = () => Promise.resolve();
    manager.sendHandler = () => Promise.reject(new Error('info timed out'));
    const service = new TeleportService({
      store: new MemoryTeleportStore(),
      manager,
      servers: makeServers(),
    });
    service.attach();
    expect(await service.getCurrentMap('eu_1')).toBeNull();
    manager.sendHandler = () => Promise.resolve('Map: Grad');
    expect(await service.getCurrentMap('eu_1')).toBe('Grad');
    manager.emit('stateChange', {
      serverId: 'eu_1',
      connected: true,
      state: manager.getServerState('eu_1'),
    });
    manager.sendHandler = () => Promise.reject(new Error('info timed out'));
    expect(await service.getCurrentMap('eu_1')).toBeNull();
  });
  it('does not publish a map response from an older connection', async () => {
    const manager = new FakeTeleportManager();
    manager.states.set('eu_1', { connected: true, map: 'Contraband', players: new Map() });
    let release!: (value: string) => void;
    manager.sendHandler = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const service = new TeleportService({ store: new MemoryTeleportStore(), manager });
    service.attach();
    const old = service.getCurrentMap('eu_1');
    manager.emit('stateChange', {
      serverId: 'eu_1',
      connected: true,
      state: manager.getServerState('eu_1'),
    });
    manager.sendHandler = () => Promise.resolve('Map: Grad');
    expect(await service.getCurrentMap('eu_1')).toBe('Grad');
    release('Map: Contraband');
    expect(await old).toBeNull();
    expect(await service.getCurrentMap('eu_1')).toBe('Grad');
  });
  it('escapes masked links in teleport display text', () => {
    const text = escapeDiscordText('[Official](https://example.com) @everyone');
    expect(text).not.toContain('](https');
    expect(text).not.toContain('@everyone');
  });
  it.each([
    [
      { name: 'Tower', aliases: ['Shared'] },
      { name: 'Arena', aliases: ['shared'] },
    ],
    [
      { name: 'Tower', aliases: ['Shared'] },
      { name: 'Shared', aliases: [] },
    ],
  ])('maps a concurrent namespace collision to a conflict', async (a, b) => {
    // Both preflight lookups miss. The collection/index boundary decides the winner.
    vi.spyOn(TeleportModel, 'findOne').mockImplementation(
      () =>
        ({
          lean() {
            return this;
          },
          exec: () => Promise.resolve(null),
        }) as never,
    );
    const claimed = new Set<string>();
    vi.spyOn(TeleportModel, 'create').mockImplementation((input: unknown) => {
      const doc = input as { mapKey: string; lookupKeys: string[] };
      const keys = doc.lookupKeys.map((key) => `${doc.mapKey}:${key}`);
      if (keys.some((key) => claimed.has(key)))
        return Promise.reject(Object.assign(new Error('duplicate'), { code: 11000 }));
      keys.forEach((key) => claimed.add(key));
      return Promise.resolve(input) as never;
    });
    const store = new MongoTeleportStore();
    const results = await Promise.allSettled(
      [a, b].map((input) =>
        store.create({ map: 'Contraband', ...input, coordinates: { x: 1, y: 2, z: 3 } }, FIXED_NOW),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(TeleportConflictError);
    expect(TeleportModel.schema.indexes()).toContainEqual([
      { mapKey: 1, lookupKeys: 1 },
      expect.objectContaining({ unique: true }),
    ]);
  });
  it('backfills namespace keys before building indexes and propagates legacy collisions', async () => {
    const backfill = vi.spyOn(TeleportModel.collection, 'updateMany').mockResolvedValue({
      acknowledged: true,
      matchedCount: 2,
      modifiedCount: 2,
      upsertedCount: 0,
      upsertedId: null,
    });
    const indexes = vi
      .spyOn(TeleportModel, 'createIndexes')
      .mockRejectedValue(new Error('duplicate legacy alias'));
    await expect(new MongoTeleportStore().initialize()).rejects.toThrow('duplicate legacy alias');
    expect(backfill).toHaveBeenCalledWith({}, [
      { $set: { lookupKeys: { $setUnion: [['$nameKey'], { $ifNull: ['$aliasKeys', []] }] } } },
    ]);
    expect(backfill.mock.invocationCallOrder[0]).toBeLessThan(indexes.mock.invocationCallOrder[0]!);
  });
  it('normalizes the shared namespace and rejects partial query updates', async () => {
    const doc = new TeleportModel({
      map: ' Contraband ',
      name: ' Tower ',
      aliases: [' Roof '],
      coordinates: { x: 0, y: 0, z: 0 },
    });
    await doc.validate();
    expect(doc.lookupKeys).toEqual(['tower', 'roof']);
    await expect(
      TeleportModel.updateOne({ nameKey: 'tower' }, { $set: { aliases: ['Arena'] } }),
    ).rejects.toThrow('both name and aliases');
  });

  it('shares one in-flight map refresh across concurrent getCurrentMap callers', async () => {
    const manager = new FakeTeleportManager();
    manager.states.set('eu_1', { connected: true, map: null, players: new Map() });
    let infoCalls = 0;
    let release!: (value: string) => void;
    manager.sendHandler = () => {
      infoCalls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    const service = new TeleportService({ store: new MemoryTeleportStore(), manager });
    const first = service.getCurrentMap('eu_1');
    const second = service.getCurrentMap('eu_1');
    expect(infoCalls).toBe(1);
    release('Map: Grad');
    expect(await Promise.all([first, second])).toEqual(['Grad', 'Grad']);
  });

  it('rejects 17-digit Discord snowflakes and out-of-range SteamID64s in normalizePlayFabId', () => {
    expect(normalizePlayFabId('76561198012345678')).toBe('76561198012345678');
    for (const invalid of ['10000000000000001', '76560000000000000', '76569999999999999']) {
      expect(() => normalizePlayFabId(invalid)).toThrow(TeleportValidationError);
    }
  });
});
