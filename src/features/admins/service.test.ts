import { describe, expect, it } from 'vitest';
import { AdminService, isAdminCommandSuccessResponse } from './index.js';
import {
  createInMemoryAdminActivityStore,
  createInMemoryAdminRosterStore,
} from './fixtures/in-memory-stores.js';
import type { AdminManagerPort, AdminRosterStore, AdminServerConnectionLike } from './types.js';

const PLAYFAB = '8DB047B901A3A6D0';
const PLAYFAB_LOWER = '8db047b901a3a6d0';
const OTHER_PLAYFAB = 'A1B2C3D4E5F60718';
const DISCORD_ID = '100000000000000001';
const DISCORD_USERNAME = 'mod_guy';

class FakeServer implements AdminServerConnectionLike {
  readonly id: string;
  readonly name: string;
  isConnected = true;
  readonly config = { saveAdminActivity: true, ignoreGlobalPunishments: false };
  readonly online = new Map<string, { name: string }>();
  handler: (command: string) => string | Promise<string>;

  constructor(id: string, name: string, handler?: (command: string) => string | Promise<string>) {
    this.id = id;
    this.name = name;
    this.handler =
      handler ??
      ((command) =>
        command.startsWith('addadmin')
          ? `Added admin ${command.slice('addadmin '.length)}`
          : `Removed admin ${command.slice('removeadmin '.length)}`);
  }

  getOnlinePlayer(playFabId: string): { name: string } | undefined {
    return this.online.get(playFabId.toUpperCase());
  }
}

class FakeManager implements AdminManagerPort {
  readonly servers = new Map<string, FakeServer>();
  readonly live = new Map<string, Set<string>>();
  readonly events: string[] = [];

  addServer(server: FakeServer): FakeServer {
    this.servers.set(server.id, server);
    this.live.set(server.id, new Set());
    return server;
  }

  async send(serverId: string, command: string): Promise<string> {
    this.events.push(`send:${serverId}:${command}`);
    const server = this.servers.get(serverId);
    if (!server) throw new Error(`Unknown server "${serverId}"`);
    return await server.handler(command);
  }

  getServer(serverId: string): FakeServer | undefined {
    return this.servers.get(serverId);
  }

  getAllServers(): FakeServer[] {
    return [...this.servers.values()];
  }

  setLiveAdmin(serverId: string, playFabId: string, isAdmin: boolean): boolean {
    this.events.push(`cache:${serverId}:${playFabId.toUpperCase()}:${isAdmin}`);
    const server = this.servers.get(serverId);
    if (!server) return false;
    const admins = this.live.get(serverId) ?? new Set<string>();
    if (isAdmin) admins.add(playFabId.toUpperCase());
    else admins.delete(playFabId.toUpperCase());
    this.live.set(serverId, admins);
    return true;
  }

  isLiveAdmin(serverId: string, playFabId: string): boolean {
    return this.live.get(serverId)?.has(playFabId.toUpperCase()) ?? false;
  }
}

function setup(options?: { now?: () => Date }) {
  const manager = new FakeManager();
  manager.addServer(new FakeServer('eu_1', 'EU #1'));
  manager.addServer(new FakeServer('na_1', 'NA #1'));
  const rosterStore = createInMemoryAdminRosterStore();
  const activityStore = createInMemoryAdminActivityStore();
  const service = new AdminService({
    manager,
    rosterStore,
    activityStore,
    ...(options?.now ? { now: options.now } : {}),
  });
  return { manager, rosterStore, activityStore, service };
}

describe('isAdminCommandSuccessResponse', () => {
  it('accepts explicit success responses and rejects empty/failure responses', () => {
    expect(isAdminCommandSuccessResponse('add', `Added admin ${PLAYFAB}`, PLAYFAB)).toBe(true);
    expect(isAdminCommandSuccessResponse('add', 'OK', PLAYFAB)).toBe(true);
    expect(isAdminCommandSuccessResponse('remove', 'Admin removed successfully', PLAYFAB)).toBe(
      true,
    );
    expect(isAdminCommandSuccessResponse('remove', PLAYFAB, PLAYFAB)).toBe(true);
    expect(isAdminCommandSuccessResponse('add', '', PLAYFAB)).toBe(false);
    expect(isAdminCommandSuccessResponse('add', 'Unknown command', PLAYFAB)).toBe(false);
    expect(isAdminCommandSuccessResponse('remove', 'Invalid admin', PLAYFAB)).toBe(false);
    expect(isAdminCommandSuccessResponse('add', 'Added admin failed', PLAYFAB)).toBe(false);
  });
});

describe('AdminService per-server mutations', () => {
  it('updates the live cache and roster only after addadmin RCON success', async () => {
    const { manager, rosterStore, service } = setup();
    const result = await service.addAdmin('eu_1', {
      playFabId: PLAYFAB_LOWER,
      adminName: 'ModGuy',
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });

    expect(result.ok).toBe(true);
    expect(result.playFabId).toBe(PLAYFAB);
    expect(result.serverName).toBe('EU #1');
    expect(manager.events).toEqual([`send:eu_1:addadmin ${PLAYFAB}`, `cache:eu_1:${PLAYFAB}:true`]);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
    const roster = await rosterStore.findAll();
    expect(roster).toHaveLength(1);
    expect(roster[0]).toMatchObject({
      playFabId: PLAYFAB,
      serverId: 'eu_1',
      adminName: 'ModGuy',
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });
    expect(roster[0]?.playFabId).not.toBe(DISCORD_ID);
  });

  it('does not mutate cache or roster when addadmin is rejected or fails transport', async () => {
    const { manager, rosterStore, service } = setup();
    const eu = manager.getServer('eu_1');
    if (!eu) throw new Error('missing test server');
    eu.handler = () => 'Unknown command';

    const rejected = await service.addAdmin('eu_1', { playFabId: PLAYFAB });
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain('RCON rejected');
    expect(manager.events).toEqual([`send:eu_1:addadmin ${PLAYFAB}`]);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
    expect(await rosterStore.findAll()).toEqual([]);

    manager.events.length = 0;
    eu.handler = () => {
      throw new Error('RCON timeout');
    };
    const thrown = await service.addAdmin('eu_1', { playFabId: PLAYFAB });
    expect(thrown.ok).toBe(false);
    expect(thrown.error).toContain('RCON timeout');
    expect(manager.events).toEqual([`send:eu_1:addadmin ${PLAYFAB}`]);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
    expect(await rosterStore.findAll()).toEqual([]);
  });

  it('does not mutate cache or roster when removeadmin fails, and clears after success', async () => {
    const { manager, rosterStore, service } = setup();
    const eu = manager.getServer('eu_1');
    if (!eu) throw new Error('missing test server');
    await service.addAdmin('eu_1', { playFabId: PLAYFAB, adminName: 'ModGuy' });
    manager.events.length = 0;

    eu.handler = () => 'Error: player not found';
    const failed = await service.removeAdmin('eu_1', { playFabId: PLAYFAB });
    expect(failed.ok).toBe(false);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
    expect(await rosterStore.findByServer('eu_1')).toHaveLength(1);
    expect(manager.events).toEqual([`send:eu_1:removeadmin ${PLAYFAB}`]);

    manager.events.length = 0;
    eu.handler = () => 'Removed admin';
    const ok = await service.removeAdmin('eu_1', { playFabId: PLAYFAB });
    expect(ok.ok).toBe(true);
    expect(manager.events).toEqual([
      `send:eu_1:removeadmin ${PLAYFAB}`,
      `cache:eu_1:${PLAYFAB}:false`,
    ]);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
    expect(await rosterStore.findByServer('eu_1')).toEqual([]);
  });

  it('refuses disconnected and unknown servers before sending any RCON command', async () => {
    const { manager, service } = setup();
    const eu = manager.getServer('eu_1');
    if (!eu) throw new Error('missing test server');
    eu.isConnected = false;

    const disconnected = await service.addAdmin('eu_1', { playFabId: PLAYFAB });
    expect(disconnected.ok).toBe(false);
    expect(disconnected.error).toContain('disconnected');
    expect(manager.events).toEqual([]);

    const unknown = await service.addAdmin('nope', { playFabId: PLAYFAB });
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain('Unknown server');
    expect(manager.events).toEqual([]);
  });

  it('rejects Discord snowflakes in playFabId and invalid discordId without touching RCON', async () => {
    const { manager, service, rosterStore } = setup();
    await expect(service.addAdmin('eu_1', { playFabId: DISCORD_ID })).rejects.toMatchObject({
      code: 'INVALID_PLAYFAB_ID',
    });
    await expect(
      service.addAdmin('eu_1', { playFabId: PLAYFAB, discordId: 'not-a-snowflake' }),
    ).rejects.toMatchObject({ code: 'INVALID_DISCORD_ID' });
    expect(manager.events).toEqual([]);
    expect(await rosterStore.findAll()).toEqual([]);
  });

  it('rolls back the RCON mutation and keeps cache unchanged if roster persistence fails', async () => {
    const { manager } = setup();
    const eu = manager.getServer('eu_1');
    if (!eu) throw new Error('missing test server');
    const failingRoster: AdminRosterStore = {
      upsert: () => Promise.reject(new Error('Mongo write failed')),
      remove: () => Promise.resolve(false),
      findByServer: () => Promise.resolve([]),
      findAll: () => Promise.resolve([]),
    };
    const failingService = new AdminService({
      manager,
      rosterStore: failingRoster,
      activityStore: createInMemoryAdminActivityStore(),
    });

    const result = await failingService.addAdmin('eu_1', { playFabId: PLAYFAB });
    expect(result.ok).toBe(false);
    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain('Mongo write failed');
    expect(manager.events).toEqual([
      `send:eu_1:addadmin ${PLAYFAB}`,
      `send:eu_1:removeadmin ${PLAYFAB}`,
    ]);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);

    // If the inverse command also fails, report it without updating the cache.
    eu.handler = (command) => {
      if (command.startsWith('addadmin')) return `Added admin ${PLAYFAB}`;
      throw new Error('rollback failed');
    };
    manager.events.length = 0;
    const unrolled = await failingService.addAdmin('eu_1', { playFabId: OTHER_PLAYFAB });
    expect(unrolled.ok).toBe(false);
    expect(unrolled.rolledBack).toBe(false);
    expect(manager.events).toEqual([
      `send:eu_1:addadmin ${OTHER_PLAYFAB}`,
      `send:eu_1:removeadmin ${OTHER_PLAYFAB}`,
    ]);
    expect(manager.isLiveAdmin('eu_1', OTHER_PLAYFAB)).toBe(false);
  });

  it('recovers open sessions only for admins actually online on a connected server', async () => {
    const now = new Date('2026-01-02T00:20:00Z');
    const activityStore = createInMemoryAdminActivityStore([
      {
        playFabId: PLAYFAB,
        adminName: 'OnlineAdmin',
        serverId: 'eu_1',
        date: '2026-01-01',
        startedAt: new Date('2026-01-01T23:50:00Z'),
        durationSeconds: 0,
      },
      {
        playFabId: OTHER_PLAYFAB,
        adminName: 'OfflineAdmin',
        serverId: 'eu_1',
        date: '2026-01-01',
        startedAt: new Date('2026-01-01T23:50:00Z'),
        durationSeconds: 0,
      },
    ]);
    const manager = new FakeManager();
    const eu = manager.addServer(new FakeServer('eu_1', 'EU #1'));
    // Both admins are in the cached admin list, but only PLAYFAB is in the online playerlist.
    manager.setLiveAdmin('eu_1', PLAYFAB, true);
    manager.setLiveAdmin('eu_1', OTHER_PLAYFAB, true);
    eu.online.set(PLAYFAB, { name: 'OnlineAdmin' });

    const service = new AdminService({
      manager,
      activityStore,
      rosterStore: createInMemoryAdminRosterStore(),
      now: () => now,
    });
    const recovered = await service.recoverOpenSessions(now);

    expect(recovered).toEqual({ closed: 1, continued: 1, closedSeconds: 1800 });
    expect(service.activity.getActiveSessions()).toEqual([
      expect.objectContaining({ playFabId: PLAYFAB, serverId: 'eu_1' }),
    ]);
    const open = await activityStore.findOpenActivity();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ playFabId: PLAYFAB, date: '2026-01-02' });
    const offlineDay1 = (
      await activityStore.findActivityInRange('2026-01-01', '2026-01-01', 'eu_1')
    ).filter((row) => row.playFabId === OTHER_PLAYFAB);
    const offlineDay2 = (
      await activityStore.findActivityInRange('2026-01-02', '2026-01-02', 'eu_1')
    ).filter((row) => row.playFabId === OTHER_PLAYFAB);
    expect(offlineDay1[0]).toMatchObject({ durationSeconds: 600 });
    expect(offlineDay2[0]).toMatchObject({ durationSeconds: 1200 });
  });

  it('does not continue an open session on a disconnected server even if the player map has entries', async () => {
    const now = new Date('2026-01-02T00:20:00Z');
    const activityStore = createInMemoryAdminActivityStore([
      {
        playFabId: PLAYFAB,
        adminName: 'OnlineAdmin',
        serverId: 'eu_1',
        date: '2026-01-01',
        startedAt: new Date('2026-01-01T23:50:00Z'),
        durationSeconds: 0,
      },
    ]);
    const manager = new FakeManager();
    const eu = manager.addServer(new FakeServer('eu_1', 'EU #1'));
    eu.isConnected = false;
    eu.online.set(PLAYFAB, { name: 'OnlineAdmin' });
    manager.setLiveAdmin('eu_1', PLAYFAB, true);

    const service = new AdminService({
      manager,
      activityStore,
      rosterStore: createInMemoryAdminRosterStore(),
      now: () => now,
    });
    const recovered = await service.recoverOpenSessions(now);
    expect(recovered).toEqual({ closed: 1, continued: 0, closedSeconds: 1800 });
    expect(await activityStore.findOpenActivity()).toEqual([]);
  });

  it('starts and ends admin playtime sessions for online admins on add/remove', async () => {
    let now = new Date('2026-01-01T10:00:00Z');
    const { manager, service, activityStore, rosterStore } = setup({ now: () => now });
    const eu = manager.getServer('eu_1');
    if (!eu) throw new Error('missing test server');
    eu.online.set(PLAYFAB, { name: 'ModGuy' });

    const added = await service.addAdmin('eu_1', { playFabId: PLAYFAB });
    expect(added.ok).toBe(true);
    expect(await rosterStore.findByServer('eu_1')).toHaveLength(1);
    expect((await activityStore.findOpenActivity()).length).toBe(1);
    expect(service.activity.getActiveSessions()).toHaveLength(1);

    now = new Date('2026-01-01T10:30:00Z');
    const removed = await service.removeAdmin('eu_1', { playFabId: PLAYFAB });
    expect(removed.ok).toBe(true);
    expect(service.activity.getActiveSessions()).toHaveLength(0);
    expect(await activityStore.findOpenActivity()).toEqual([]);
    const rows = await activityStore.findActivityInRange('2026-01-01', '2026-01-01', 'eu_1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ durationSeconds: 1800, adminName: 'ModGuy' });
    expect(rows[0]?.endedAt?.toISOString()).toBe('2026-01-01T10:30:00.000Z');
  });
});

describe('AdminService global mutations', () => {
  it('isolates partial failures: failed/disconnected servers never affect successful ones', async () => {
    const { manager, service, rosterStore } = setup();
    manager.servers.clear();
    manager.live.clear();
    const good = manager.addServer(new FakeServer('good', 'Good'));
    const broken = manager.addServer(new FakeServer('broken', 'Broken'));
    const rejected = manager.addServer(new FakeServer('rejected', 'Rejected'));
    const offline = manager.addServer(new FakeServer('offline', 'Offline'));
    good.handler = (command) => `Added admin ${command.slice('addadmin '.length)}`;
    broken.handler = () => {
      throw new Error('connection reset');
    };
    rejected.handler = () => 'Unknown command';
    offline.isConnected = false;

    const result = await service.addGlobalAdmin({ playFabId: PLAYFAB });
    expect(result.ok).toBe(false);
    expect(result.results.map((r) => r.serverId)).toEqual([
      'good',
      'broken',
      'rejected',
      'offline',
    ]);
    expect(result.succeeded.map((r) => r.serverId)).toEqual(['good']);
    expect(result.failed.map((r) => r.serverId)).toEqual(['broken', 'rejected', 'offline']);
    expect(manager.isLiveAdmin('good', PLAYFAB)).toBe(true);
    expect(manager.isLiveAdmin('broken', PLAYFAB)).toBe(false);
    expect(manager.isLiveAdmin('rejected', PLAYFAB)).toBe(false);
    expect(manager.isLiveAdmin('offline', PLAYFAB)).toBe(false);
    expect(manager.events.some((event) => event.startsWith('send:offline:'))).toBe(false);
    expect(await rosterStore.findAll()).toEqual([
      expect.objectContaining({ serverId: 'good', playFabId: PLAYFAB }),
    ]);
  });

  it('applies global add/remove to every server when all succeed', async () => {
    const { manager, service, rosterStore } = setup();
    const added = await service.addGlobalAdmin({
      playFabId: PLAYFAB,
      serverIds: ['eu_1', 'na_1', 'eu_1'],
    });
    expect(added.ok).toBe(true);
    expect(added.results).toHaveLength(2);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
    expect(manager.isLiveAdmin('na_1', PLAYFAB)).toBe(true);
    expect((await rosterStore.findAll()).map((r) => r.serverId).sort()).toEqual(['eu_1', 'na_1']);

    const removed = await service.removeGlobalAdmin({ playFabId: PLAYFAB });
    expect(removed.ok).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
    expect(manager.isLiveAdmin('na_1', PLAYFAB)).toBe(false);
    expect(await rosterStore.findAll()).toEqual([]);
  });
});
