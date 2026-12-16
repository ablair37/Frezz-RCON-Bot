import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { InGameCommandRouter } from '../../ingame/index.js';
import type { OnlinePlayer, ServerLiveState, ServerMatchStateEvent } from '../../servers/index.js';
import {
  MemoryTeleportStore,
  TeleportService,
  createTeleportInGameCommands,
  type TeleportServerConfig,
  type TeleportServerManager,
} from './index.js';

const PF_ADMIN = 'A1B2C3D4E5F60718';
const PF_PLAYER = '8DB047B901A3A6D0';
const PF_PLAYER_2 = '909275ECE8FEDDB';
const PF_PLAYER_3 = '0123456789ABCDEF';
const FIXED_NOW = new Date('2026-12-14T18:00:00.000Z');

class FakeInGameManager extends EventEmitter implements TeleportServerManager {
  readonly sent: { serverId: string; command: string }[] = [];
  readonly states = new Map<string, Pick<ServerLiveState, 'connected' | 'map' | 'players'>>();
  readonly players = new Map<string, OnlinePlayer[]>();
  readonly admins = new Map<string, Set<string>>();
  sendHandler: (serverId: string, command: string) => Promise<string> = (serverId, command) =>
    Promise.resolve(command === 'info' ? `Map: ${this.states.get(serverId)?.map ?? ''}` : 'OK');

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

  refreshServer(): Promise<void> {
    return Promise.resolve();
  }
}

function makeOnlinePlayer(playFabId: string, name: string): OnlinePlayer {
  return { playFabId, name, ping: 25, team: null, joinedAt: FIXED_NOW };
}

function setupHarness(options: { servers?: TeleportServerConfig[] } = {}) {
  const store = new MemoryTeleportStore();
  const manager = new FakeInGameManager();
  manager.states.set('eu_1', {
    connected: true,
    map: 'Contraband',
    players: new Map(),
  });
  manager.states.set('na_1', {
    connected: true,
    map: 'Contraband',
    players: new Map(),
  });
  manager.admins.set('eu_1', new Set([PF_ADMIN]));
  manager.players.set('eu_1', [
    makeOnlinePlayer(PF_ADMIN, 'AdminBob'),
    makeOnlinePlayer(PF_PLAYER, 'Sir Knight'),
    makeOnlinePlayer(PF_PLAYER_2, 'Archer One'),
    makeOnlinePlayer(PF_PLAYER_3, 'Archer Two'),
  ]);

  const servers: TeleportServerConfig[] = options.servers ?? [
    { id: 'eu_1', name: 'EU #1', teleportSystem: true },
    { id: 'na_1', name: 'NA #1', teleportSystem: false },
  ];

  const service = new TeleportService({
    store,
    manager,
    servers,
    logger: pino({ level: 'silent' }),
    now: () => FIXED_NOW,
  });
  service.attach();

  const router = new InGameCommandRouter({
    config: {
      ingamePrefix: '!',
      servers: [
        { id: 'eu_1', name: 'EU #1', ingameCommands: ['tp', 'tpwith'] },
        { id: 'na_1', name: 'NA #1', ingameCommands: ['tp', 'tpwith'] },
      ],
    },
    manager,
    logger: pino({ level: 'silent' }),
    sayOptions: { burst: 20, refillIntervalMs: 1 },
  });
  for (const cmd of createTeleportInGameCommands(service)) {
    router.register(cmd);
  }

  return { store, manager, service, router };
}

function chatLine(playFabId: string, name: string, message: string): string {
  return `Chat: ${playFabId}, ${name}, (ALL) ${message}`;
}

function saysFrom(manager: FakeInGameManager, serverId = 'eu_1'): string[] {
  return manager.sent
    .filter((entry) => entry.serverId === serverId && entry.command.startsWith('say '))
    .map((entry) => entry.command.slice(4));
}

function teleportsFrom(manager: FakeInGameManager, serverId = 'eu_1'): string[] {
  return manager.sent
    .filter((entry) => entry.serverId === serverId && entry.command.startsWith('teleportplayer '))
    .map((entry) => entry.command);
}

describe('in-game !tp and !tpwith commands', () => {
  it('lists locations on !tp and teleports self by case-insensitive name, alias, and spaces/dots', async () => {
    const { store, manager, router } = setupHarness();
    await store.create(
      {
        map: 'Contraband',
        name: 'St. George Tower v2.5',
        aliases: ['Tower Roof', 'Mid.Pt', "King's Perch"],
        coordinates: { x: 10.5, y: 20.25, z: 30.75 },
      },
      FIXED_NOW,
    );

    const listResult = await router.handleChat('eu_1', chatLine(PF_PLAYER, 'Sir Knight', '!tp'));
    expect(listResult.status).toBe('handled');
    expect(saysFrom(manager)[0]).toContain('Contraband: St. George Tower v2.5');

    // Unquoted location name with spaces and dots + mixed casing
    await router.handleChat('eu_1', chatLine(PF_PLAYER, 'Sir Knight', '!tp st. george tower v2.5'));
    // Double-quoted alias containing an apostrophe
    await router.handleChat('eu_1', chatLine(PF_PLAYER, 'Sir Knight', '!tp "king\'s perch"'));
    // Quoted alias
    await router.handleChat('eu_1', chatLine(PF_PLAYER, 'Sir Knight', '!tp "tower roof"'));
    // Dotted alias
    await router.handleChat('eu_1', chatLine(PF_PLAYER, 'Sir Knight', '!tp MID.PT'));

    expect(teleportsFrom(manager)).toEqual([
      `teleportplayer ${PF_PLAYER} x=10.5,y=20.25,z=30.75`,
      `teleportplayer ${PF_PLAYER} x=10.5,y=20.25,z=30.75`,
      `teleportplayer ${PF_PLAYER} x=10.5,y=20.25,z=30.75`,
      `teleportplayer ${PF_PLAYER} x=10.5,y=20.25,z=30.75`,
    ]);
  });

  it('supports floating-point coordinates (including negative floats) and admin player targeting', async () => {
    const { manager, router } = setupHarness();

    await router.handleChat('eu_1', chatLine(PF_PLAYER, 'Sir Knight', '!tp -12.5 0.25 450.75'));
    expect(teleportsFrom(manager)).toEqual([`teleportplayer ${PF_PLAYER} x=-12.5,y=0.25,z=450.75`]);

    // Non-admin cannot teleport another player
    await router.handleChat('eu_1', chatLine(PF_PLAYER, 'Sir Knight', '!tp AdminBob 1.5 2.5 3.5'));
    expect(saysFrom(manager).at(-1)).toContain('must be an admin');
    expect(teleportsFrom(manager)).toHaveLength(1);

    // Admin can teleport another multi-word player to float coordinates
    await router.handleChat(
      'eu_1',
      chatLine(PF_ADMIN, 'AdminBob', '!tp Sir Knight 100.125 -50.5 200'),
    );
    expect(teleportsFrom(manager)).toHaveLength(2);
    expect(teleportsFrom(manager)[1]).toBe(`teleportplayer ${PF_PLAYER} x=100.125,y=-50.5,z=200`);
  });

  it('handles unquoted multi-word player + multi-word dotted location, and reports ambiguity/not-found', async () => {
    const { store, manager, router } = setupHarness();
    await store.create(
      {
        map: 'Contraband',
        name: 'North Gate v1.2',
        coordinates: { x: 12, y: 34.5, z: 56 },
      },
      FIXED_NOW,
    );

    await router.handleChat(
      'eu_1',
      chatLine(PF_ADMIN, 'AdminBob', '!tp Sir Knight north gate v1.2'),
    );
    expect(teleportsFrom(manager)).toEqual([`teleportplayer ${PF_PLAYER} x=12,y=34.5,z=56`]);

    await router.handleChat('eu_1', chatLine(PF_ADMIN, 'AdminBob', '!tp Archer North Gate v1.2'));
    expect(saysFrom(manager).at(-1)).toContain('Multiple players match');
    expect(teleportsFrom(manager)).toHaveLength(1);

    await router.handleChat(
      'eu_1',
      chatLine(PF_ADMIN, 'AdminBob', '!tp GhostPlayer North Gate v1.2'),
    );
    expect(saysFrom(manager).at(-1)).toContain('not found');
    expect(teleportsFrom(manager)).toHaveLength(1);
  });

  it('re-queries current map after matchstate map change so !tp uses the new map', async () => {
    const { store, manager, router } = setupHarness();
    await store.create(
      { map: 'Contraband', name: 'Spawn', coordinates: { x: 1, y: 1, z: 1 } },
      FIXED_NOW,
    );
    await store.create(
      { map: 'Grad', name: 'Spawn', coordinates: { x: 99.5, y: 88.5, z: 77.5 } },
      FIXED_NOW,
    );

    await router.handleChat('eu_1', chatLine(PF_PLAYER, 'Sir Knight', '!tp spawn'));

    manager.states.set('eu_1', { connected: true, map: 'Grad', players: new Map() });
    const event: ServerMatchStateEvent = {
      serverId: 'eu_1',
      serverName: 'EU #1',
      event: {
        type: 'match_state',
        raw: 'MatchState: In progress',
        rawState: 'In progress',
        state: 'in_progress',
      },
      previousState: 'leaving_map',
    };
    manager.emit('matchstate', event);

    await router.handleChat('eu_1', chatLine(PF_PLAYER, 'Sir Knight', '!tp spawn'));

    expect(teleportsFrom(manager)).toEqual([
      `teleportplayer ${PF_PLAYER} x=1,y=1,z=1`,
      `teleportplayer ${PF_PLAYER} x=99.5,y=88.5,z=77.5`,
    ]);
  });

  it('enforces adminOnly and teleportSystem flags and supports float coords + locations in !tpwith', async () => {
    const { store, manager, router } = setupHarness();
    await store.create(
      {
        map: 'Contraband',
        name: 'Arena.Pit Top',
        coordinates: { x: 5.5, y: 6.5, z: 7.5 },
      },
      FIXED_NOW,
    );

    // Non-admin blocked by router
    const nonAdmin = await router.handleChat(
      'eu_1',
      chatLine(PF_PLAYER, 'Sir Knight', '!tpwith AdminBob 1 2 3'),
    );
    expect(nonAdmin.status).toBe('not_admin');

    // Disabled on na_1 (teleportSystem: false)
    manager.admins.set('na_1', new Set([PF_ADMIN]));
    const disabledResult = await router.handleChat(
      'na_1',
      chatLine(PF_ADMIN, 'AdminBob', '!tp 1 2 3'),
    );
    expect(disabledResult.status).toBe('disabled');
    expect(teleportsFrom(manager, 'na_1')).toHaveLength(0);

    // Self-teleport refused in !tpwith
    await router.handleChat('eu_1', chatLine(PF_ADMIN, 'AdminBob', '!tpwith AdminBob 1 2 3'));
    expect(saysFrom(manager).at(-1)).toContain('cannot teleport with yourself');

    // Coordinate mode with negative float coords
    await router.handleChat(
      'eu_1',
      chatLine(PF_ADMIN, 'AdminBob', '!tpwith Sir Knight -10.5 20.25 30.75'),
    );
    // Location mode with spaces + dots
    await router.handleChat(
      'eu_1',
      chatLine(PF_ADMIN, 'AdminBob', '!tpwith Sir Knight arena.pit top'),
    );

    expect(teleportsFrom(manager)).toEqual([
      `teleportplayer ${PF_ADMIN} x=-10.5,y=20.25,z=30.75`,
      `teleportplayer ${PF_PLAYER} x=-10.5,y=20.25,z=30.75`,
      `teleportplayer ${PF_ADMIN} x=5.5,y=6.5,z=7.5`,
      `teleportplayer ${PF_PLAYER} x=5.5,y=6.5,z=7.5`,
    ]);

    // Partial failure reporting
    manager.sendHandler = (_srv, cmd) =>
      cmd.includes(PF_PLAYER) ? Promise.resolve('Player not found') : Promise.resolve('OK');
    await router.handleChat('eu_1', chatLine(PF_ADMIN, 'AdminBob', '!tpwith Sir Knight 1 2 3'));
    expect(saysFrom(manager).at(-1)).toContain('failed to teleport Sir Knight');
  });
});

describe('teleport review regressions', () => {
  it.each(['tp', 'tpwith'])(
    'rejects ambiguous unquoted splits in !%s and accepts quoting',
    async (command) => {
      const { store, manager, router } = setupHarness();
      manager.players.set('eu_1', [
        makeOnlinePlayer(PF_ADMIN, 'Admin'),
        makeOnlinePlayer(PF_PLAYER, 'Bob'),
        makeOnlinePlayer(PF_PLAYER_2, 'Bob North'),
      ]);
      for (const name of ['North Gate', 'Gate'])
        await store.create(
          { map: 'Contraband', name, coordinates: { x: 1, y: 2, z: 3 } },
          FIXED_NOW,
        );
      await router.handleChat('eu_1', chatLine(PF_ADMIN, 'Admin', `!${command} Bob North Gate`));
      expect(teleportsFrom(manager)).toEqual([]);
      expect(saysFrom(manager).at(-1)).toContain('Ambiguous');
      await router.handleChat('eu_1', chatLine(PF_ADMIN, 'Admin', `!${command} "Bob North" Gate`));
      expect(teleportsFrom(manager).at(-1)).toContain(PF_PLAYER_2);
    },
  );
  it('accepts Steam64 IDs for self, target, and tpwith dispatch', async () => {
    const { manager, router } = setupHarness();
    const steam = '76561198000000001';
    manager.players.set('eu_1', [
      makeOnlinePlayer(PF_ADMIN, 'AdminBob'),
      makeOnlinePlayer(steam, 'Steam User'),
    ]);
    await router.handleChat('eu_1', chatLine(steam, 'Steam User', '!tp 1 2 3'));
    await router.handleChat('eu_1', chatLine(PF_ADMIN, 'AdminBob', `!tp ${steam} 1 2 3`));
    await router.handleChat('eu_1', chatLine(PF_ADMIN, 'AdminBob', `!tpwith ${steam} 1 2 3`));
    expect(teleportsFrom(manager)).toHaveLength(4);
    expect(teleportsFrom(manager).filter((cmd) => cmd.includes(steam))).toHaveLength(3);
  });

  it('rejects invalid 17-digit IDs for self, target, and tpwith', async () => {
    const { manager, router } = setupHarness();
    const invalidIds = ['10000000000000001', '76560000000000000', '76569999999999999'];
    for (const badId of invalidIds) {
      manager.players.set('eu_1', [
        makeOnlinePlayer(PF_ADMIN, 'AdminBob'),
        makeOnlinePlayer(badId, 'BadTarget'),
      ]);
      await router.handleChat('eu_1', chatLine(badId, 'BadSelf', '!tp 1 2 3'));
      await router.handleChat('eu_1', chatLine(PF_ADMIN, 'AdminBob', `!tp BadTarget 1 2 3`));
      await router.handleChat('eu_1', chatLine(PF_ADMIN, 'AdminBob', `!tpwith BadTarget 1 2 3`));
    }
    expect(teleportsFrom(manager)).toHaveLength(0);
  });

  it('aborts teleport without sending stale coordinates if the map changes mid-command', async () => {
    const { store, manager, service, router } = setupHarness();
    await store.create(
      { map: 'Contraband', name: 'Spawn', coordinates: { x: 1, y: 2, z: 3 } },
      FIXED_NOW,
    );
    await store.create(
      { map: 'Grad', name: 'Spawn', coordinates: { x: 99, y: 88, z: 77 } },
      FIXED_NOW,
    );

    const origList = store.listByMap.bind(store);
    let releaseLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      store.listByMap = async (map) => {
        resolve();
        await new Promise<void>((done) => {
          releaseLookup = done;
        });
        return origList(map);
      };
    });

    const pendingTp = router.handleChat('eu_1', chatLine(PF_PLAYER, 'Sir Knight', '!tp Spawn'));
    await lookupStarted;
    manager.states.set('eu_1', { connected: true, map: 'Grad', players: new Map() });
    manager.emit('matchstate', {
      serverId: 'eu_1',
      serverName: 'EU #1',
      event: {
        type: 'match_state',
        raw: 'MatchState: Leaving map',
        rawState: 'Leaving map',
        state: 'leaving_map',
      },
      previousState: 'in_progress',
    });
    releaseLookup();
    await pendingTp;

    expect(teleportsFrom(manager)).toHaveLength(0);
    expect(saysFrom(manager).at(-1)).toContain('Map changed');
    expect(service.getCachedMap('eu_1')).toBeNull();
  });

  it('treats ambiguous player-prefix splits as competing candidates rather than silently picking another split', async () => {
    const { store, manager, router } = setupHarness();
    manager.players.set('eu_1', [
      makeOnlinePlayer(PF_ADMIN, 'AdminBob'),
      makeOnlinePlayer(PF_PLAYER, 'Bob'),
      makeOnlinePlayer(PF_PLAYER_2, 'Bob North1'),
      makeOnlinePlayer(PF_PLAYER_3, 'Bob North2'),
    ]);
    await store.create(
      { map: 'Contraband', name: 'North Gate', coordinates: { x: 1, y: 2, z: 3 } },
      FIXED_NOW,
    );
    await store.create(
      { map: 'Contraband', name: 'Gate', coordinates: { x: 4, y: 5, z: 6 } },
      FIXED_NOW,
    );

    await router.handleChat('eu_1', chatLine(PF_ADMIN, 'AdminBob', '!tp Bob North Gate'));
    expect(teleportsFrom(manager)).toHaveLength(0);
    expect(saysFrom(manager).at(-1)).toContain('Ambiguous player and location');
  });
});
