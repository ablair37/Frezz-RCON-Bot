import type { Logger } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPlayerLinkService } from '../identity/index.js';
import { createInMemoryPlayerLinkStore } from '../identity/fixtures/in-memory-store.js';
import {
  AdminService,
  isAdminCommandRejectedResponse,
  isAdminCommandSuccessResponse,
} from './index.js';
import {
  createInMemoryAdminActivityStore,
  createInMemoryAdminRosterStore,
} from './fixtures/in-memory-stores.js';
import type {
  AdminManagerPort,
  AdminRosterStore,
  AdminServerConnectionLike,
  GlobalAdminResult,
  ServerAdminResult,
} from './types.js';

const PLAYFAB = '8DB047B901A3A6D0';
const PLAYFAB_LOWER = '8db047b901a3a6d0';
const OTHER_PLAYFAB = 'A1B2C3D4E5F60718';
const DISCORD_ID = '100000000000000001';
const DISCORD_ID_2 = '100000000000000002';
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

function setup(options?: { now?: () => Date; persistenceTimeoutMs?: number; logger?: Logger }) {
  const manager = new FakeManager();
  manager.addServer(new FakeServer('eu_1', 'EU #1'));
  manager.addServer(new FakeServer('na_1', 'NA #1'));
  const rosterStore = createInMemoryAdminRosterStore();
  const activityStore = createInMemoryAdminActivityStore();
  const linkStore = createInMemoryPlayerLinkStore();
  const linkService = createPlayerLinkService({ store: linkStore });
  const service = new AdminService({
    manager,
    rosterStore,
    activityStore,
    linkService,
    ...(options?.now ? { now: options.now } : {}),
    ...(options?.persistenceTimeoutMs !== undefined
      ? { persistenceTimeoutMs: options.persistenceTimeoutMs }
      : {}),
    ...(options?.logger ? { logger: options.logger } : {}),
  });
  return { manager, rosterStore, activityStore, linkStore, linkService, service };
}

describe('AdminService mutation follow-ups (#163)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function held() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  it.each(['add', 'remove'] as const)(
    'preserves prior state after a redundant %s fails persistence',
    async (action) => {
      const h = setup();
      if (action === 'add') await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
      h.manager.events.length = 0;
      vi.spyOn(h.rosterStore, action === 'add' ? 'upsert' : 'remove').mockRejectedValueOnce(
        new Error('DB rejected.'),
      );
      const result =
        action === 'add'
          ? await h.service.addAdmin('eu_1', { playFabId: PLAYFAB })
          : await h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
      expect(result.ok).toBe(false);
      expect(h.manager.events.filter((event) => event.startsWith('send:'))).toEqual([
        `send:eu_1:${action === 'add' ? 'addadmin' : 'removeadmin'} ${PLAYFAB}`,
      ]);
      expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(action === 'add');
    },
  );

  it('revokes a cache refreshed during add when inverse removal is confirmed', async () => {
    const h = setup();
    vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(() => {
      h.manager.setLiveAdmin('eu_1', PLAYFAB, true); // adminlist observed the successful add
      return Promise.reject(new Error('DB rejected'));
    });
    expect(await h.service.addAdmin('eu_1', { playFabId: PLAYFAB })).toMatchObject({
      rolledBack: true,
    });
    expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
  });

  it.each(['add', 'remove'] as const)(
    'does not guess an inverse %s when prior membership is unknown',
    async (action) => {
      const h = setup();
      const manager: AdminManagerPort = {
        ...h.manager,
        send: h.manager.send.bind(h.manager),
        getServer: h.manager.getServer.bind(h.manager),
        getAllServers: h.manager.getAllServers.bind(h.manager),
        setLiveAdmin: h.manager.setLiveAdmin.bind(h.manager),
        isLiveAdmin: () => null,
      };
      const service = new AdminService({
        manager,
        rosterStore: h.rosterStore,
        activityStore: h.activityStore,
      });
      vi.spyOn(h.rosterStore, action === 'add' ? 'upsert' : 'remove').mockRejectedValueOnce(
        new Error('DB rejected'),
      );
      const result =
        action === 'add'
          ? await service.addAdmin('eu_1', { playFabId: PLAYFAB })
          : await service.removeAdmin('eu_1', { playFabId: PLAYFAB });
      expect(result.error).toMatch(/prior.*unknown/i);
      expect(h.manager.events.filter((event) => event.startsWith('send:'))).toHaveLength(1);
    },
  );

  it.each(['mutation', 'login'] as const)(
    'releases the queue while a %s activity opening is stalled and closes only that session later',
    async (source) => {
      vi.useFakeTimers();
      const h = setup({ persistenceTimeoutMs: 25 });
      const server = h.manager.getServer('eu_1')!;
      server.online.set(PLAYFAB, { name: 'Mod' });
      const gate = held();
      const create = h.activityStore.createOpenActivity.bind(h.activityStore);
      vi.spyOn(h.activityStore, 'createOpenActivity').mockImplementationOnce(async (row) => {
        await gate.promise;
        await create(row);
      });
      const first =
        source === 'mutation'
          ? h.service.addAdmin('eu_1', {
              playFabId: PLAYFAB,
              now: new Date('2026-01-01T10:00:00Z'),
            })
          : h.service.activity.startSession({
              serverId: 'eu_1',
              playFabId: PLAYFAB,
              startedAt: new Date('2026-01-01T10:00:00Z'),
            });
      await vi.advanceTimersByTimeAsync(26);
      let removed: ServerAdminResult | undefined;
      const removing = h.service
        .removeAdmin('eu_1', { playFabId: PLAYFAB, now: new Date('2026-01-01T10:01:00Z') })
        .then((value) => {
          removed = value;
        });
      await vi.advanceTimersByTimeAsync(26);
      expect(removed?.ok).toBe(true);
      expect(
        await h.service.addAdmin('eu_1', {
          playFabId: PLAYFAB,
          now: new Date('2026-01-01T10:02:00Z'),
        }),
      ).toMatchObject({ ok: true });
      gate.release();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all([first, removing]);
      expect(h.service.activity.getActiveSessions()).toEqual([
        expect.objectContaining({ startedAt: new Date('2026-01-01T10:02:00Z') }),
      ]);
      expect(await h.activityStore.findOpenActivity()).toEqual([
        expect.objectContaining({ startedAt: new Date('2026-01-01T10:02:00Z') }),
      ]);
    },
  );

  it('bounds activity closing without letting its late completion close a newer session', async () => {
    vi.useFakeTimers();
    const h = setup({ persistenceTimeoutMs: 25 });
    h.manager.getServer('eu_1')!.online.set(PLAYFAB, { name: 'Mod' });
    await h.service.addAdmin('eu_1', { playFabId: PLAYFAB, now: new Date('2026-01-01T10:00:00Z') });
    const gate = held();
    const save = h.activityStore.saveActivitySegment.bind(h.activityStore);
    vi.spyOn(h.activityStore, 'saveActivitySegment').mockImplementationOnce(async (row) => {
      await gate.promise;
      await save(row);
    });
    let removed: ServerAdminResult | undefined;
    const removing = h.service
      .removeAdmin('eu_1', { playFabId: PLAYFAB, now: new Date('2026-01-01T10:01:00Z') })
      .then((value) => {
        removed = value;
      });
    await vi.advanceTimersByTimeAsync(26);
    expect(removed?.ok).toBe(true);
    await h.service.addAdmin('eu_1', { playFabId: PLAYFAB, now: new Date('2026-01-01T10:02:00Z') });
    gate.release();
    await vi.advanceTimersByTimeAsync(0);
    await removing;
    expect(await h.activityStore.findOpenActivity()).toEqual([
      expect.objectContaining({ startedAt: new Date('2026-01-01T10:02:00Z') }),
    ]);
  });

  it.each(['add', 'remove'] as const)(
    'repairs a late %s write after newer opposite decisions',
    async (firstAction) => {
      vi.useFakeTimers();
      const warn = vi.fn();
      const error = vi.fn();
      const h = setup({ persistenceTimeoutMs: 25, logger: { warn, error } as unknown as Logger });
      if (firstAction === 'remove') await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
      const gate = held();
      if (firstAction === 'add') {
        const write = h.rosterStore.upsert.bind(h.rosterStore);
        vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(async (row) => {
          await gate.promise;
          return write(row);
        });
      } else {
        const write = h.rosterStore.remove.bind(h.rosterStore);
        vi.spyOn(h.rosterStore, 'remove').mockImplementationOnce(async (server, player) => {
          await gate.promise;
          return write(server, player);
        });
      }
      const first =
        firstAction === 'add'
          ? h.service.addAdmin('eu_1', { playFabId: PLAYFAB })
          : h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
      await vi.advanceTimersByTimeAsync(26);
      expect((await first).ok).toBe(false);
      if (firstAction === 'add') {
        await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
        await h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
      } else {
        await h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
        await h.service.addAdmin('eu_1', { playFabId: PLAYFAB, adminName: 'Latest name' });
      }
      const sends = h.manager.events.filter((event) => event.startsWith('send:')).length;
      gate.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(await h.rosterStore.findAll()).toHaveLength(firstAction === 'add' ? 0 : 1);
      if (firstAction === 'remove')
        expect((await h.rosterStore.findAll())[0]?.adminName).toBe('Latest name');
      expect(h.manager.events.filter((event) => event.startsWith('send:'))).toHaveLength(sends);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'admin_roster_late_settlement' }),
        expect.any(String),
      );
    },
  );

  it('does not close a newer session returned by an older stalled activity read', async () => {
    vi.useFakeTimers();
    const h = setup({ persistenceTimeoutMs: 25 });
    const gate = held();
    const find = h.activityStore.findOpenActivity.bind(h.activityStore);
    vi.spyOn(h.activityStore, 'findOpenActivity').mockImplementationOnce(async () => {
      await gate.promise;
      return find();
    });
    let result: ServerAdminResult | undefined;
    const removing = h.service
      .removeAdmin('eu_1', {
        playFabId: PLAYFAB,
        now: new Date('2026-01-01T10:00:00Z'),
      })
      .then((value) => {
        result = value;
      });
    await vi.advanceTimersByTimeAsync(26);
    expect(result?.ok).toBe(true);
    h.manager.getServer('eu_1')!.online.set(PLAYFAB, { name: 'Mod' });
    await h.service.addAdmin('eu_1', {
      playFabId: PLAYFAB,
      now: new Date('2026-01-01T10:01:00Z'),
    });
    gate.release();
    await vi.advanceTimersByTimeAsync(0);
    await removing;
    expect(await h.activityStore.findOpenActivity()).toEqual([
      expect.objectContaining({ startedAt: new Date('2026-01-01T10:01:00Z') }),
    ]);
  });

  it('preserves a newer login session that starts while removal persistence is pending', async () => {
    const h = setup();
    await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    const gate = held();
    const entered = held();
    const remove = h.rosterStore.remove.bind(h.rosterStore);
    vi.spyOn(h.rosterStore, 'remove').mockImplementationOnce(async (server, player) => {
      entered.release();
      await gate.promise;
      return remove(server, player);
    });
    const removing = h.service.removeAdmin('eu_1', {
      playFabId: PLAYFAB,
      now: new Date('2026-01-01T10:00:00Z'),
    });
    await entered.promise;
    // An external grant/poll followed by login opens a new session before this close begins.
    h.manager.setLiveAdmin('eu_1', PLAYFAB, true);
    await h.service.activity.startSession({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
      startedAt: new Date('2026-01-01T10:01:00Z'),
    });
    gate.release();
    await removing;
    expect(h.service.activity.getActiveSessions()).toEqual([
      expect.objectContaining({ startedAt: new Date('2026-01-01T10:01:00Z') }),
    ]);
    expect(await h.activityStore.findOpenActivity()).toHaveLength(1);
  });

  it('preserves a poll update during failed persistence of a redundant add', async () => {
    const h = setup();
    await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(() => {
      h.manager.setLiveAdmin('eu_1', PLAYFAB, false);
      return Promise.reject(new Error('DB rejected'));
    });
    expect((await h.service.addAdmin('eu_1', { playFabId: PLAYFAB })).ok).toBe(false);
    expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
  });

  it('reconciles again when a timed-out repair lands after a newer add', async () => {
    vi.useFakeTimers();
    const h = setup({ persistenceTimeoutMs: 25 });
    const staleAdd = held();
    const staleRepair = held();
    const upsert = h.rosterStore.upsert.bind(h.rosterStore);
    const remove = h.rosterStore.remove.bind(h.rosterStore);
    vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(async (row) => {
      await staleAdd.promise;
      return upsert(row);
    });
    const adding = h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    await vi.advanceTimersByTimeAsync(26);
    await adding;
    vi.spyOn(h.rosterStore, 'remove').mockImplementationOnce(async (server, player) => {
      await staleRepair.promise;
      return remove(server, player);
    });
    staleAdd.release();
    await vi.advanceTimersByTimeAsync(26);
    expect(
      await h.service.addAdmin('eu_1', { playFabId: PLAYFAB, adminName: 'Latest' }),
    ).toMatchObject({ ok: true });
    staleRepair.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await h.rosterStore.findAll()).toEqual([
      expect.objectContaining({ adminName: 'Latest' }),
    ]);
    expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
  });

  it('logs a failed repair without replaying RCON or retrying forever', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const error = vi.fn();
    const h = setup({ persistenceTimeoutMs: 25, logger: { warn, error } as unknown as Logger });
    const gate = held();
    const upsert = h.rosterStore.upsert.bind(h.rosterStore);
    vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(async (row) => {
      await gate.promise;
      return upsert(row);
    });
    const adding = h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    await vi.advanceTimersByTimeAsync(26);
    await adding;
    const remove = vi
      .spyOn(h.rosterStore, 'remove')
      .mockRejectedValue(new Error('Repair unavailable'));
    const sends = h.manager.events.length;
    gate.release();
    await vi.advanceTimersByTimeAsync(100);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(h.manager.events).toHaveLength(sends);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'admin_roster_reconciliation_failed' }),
      expect.any(String),
    );
  });

  it('does not repair a stale roster write using an uncertain newer game decision', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const error = vi.fn();
    const h = setup({ persistenceTimeoutMs: 25, logger: { warn, error } as unknown as Logger });
    const gate = held();
    const upsert = h.rosterStore.upsert.bind(h.rosterStore);
    vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(async (row) => {
      await gate.promise;
      return upsert(row);
    });
    const adding = h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    await vi.advanceTimersByTimeAsync(26);
    await adding;
    h.manager.getServer('eu_1')!.handler = () => {
      throw new Error('RCON timeout');
    };
    await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    const remove = vi.spyOn(h.rosterStore, 'remove');
    gate.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(remove).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'admin_roster_reconciliation_failed' }),
      expect.any(String),
    );
  });

  it.each([true, false])(
    'reports uncertain removal without changing the trusted cache (applied=%s)',
    async (applied) => {
      const h = setup();
      await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
      let actualAdmin = true;
      h.manager.getServer('eu_1')!.handler = () => {
        if (applied) actualAdmin = false;
        throw new Error('RCON timeout');
      };
      const result = await h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
      expect(result.error).toMatch(/removal.*unconfirmed.*verify/i);
      expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
      expect(actualAdmin).toBe(!applied);
      expect(await h.rosterStore.findAll()).toHaveLength(1);
    },
  );
});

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

describe('isAdminCommandRejectedResponse', () => {
  it('reports only explicit game rejections, not unknown outcomes', () => {
    expect(isAdminCommandRejectedResponse('permission denied')).toBe(true);
    expect(isAdminCommandRejectedResponse('Unknown command')).toBe(true);
    expect(isAdminCommandRejectedResponse('Invalid admin\0')).toBe(true);
    expect(isAdminCommandRejectedResponse('')).toBe(false);
    expect(isAdminCommandRejectedResponse(' \0')).toBe(false);
    expect(isAdminCommandRejectedResponse('Processing')).toBe(false);
    expect(isAdminCommandRejectedResponse('OK')).toBe(false);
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
      `cache:eu_1:${PLAYFAB}:false`,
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

describe('AdminService onboarding identity linking', () => {
  it('binds Discord onboarding through PlayerLinkService and writes the linked fields to the roster', async () => {
    const { manager, rosterStore, linkService, service } = setup();
    const result = await service.addAdmin('eu_1', {
      playFabId: PLAYFAB_LOWER,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });

    expect(result.ok).toBe(true);
    expect(result.identityLink).toEqual({
      ok: true,
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
      created: true,
    });
    expect(await linkService.findByPlayFab(PLAYFAB)).toMatchObject({
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });
    expect(await linkService.findByDiscord(DISCORD_ID)).toMatchObject({
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
    });
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
    expect(await rosterStore.findByServer('eu_1')).toEqual([
      expect.objectContaining({
        playFabId: PLAYFAB,
        serverId: 'eu_1',
        discordId: DISCORD_ID,
        discordUsername: DISCORD_USERNAME,
      }),
    ]);
  });

  it('preserves an existing Discord link on DISCORD_CONFLICT and omits Discord roster fields', async () => {
    const { rosterStore, linkService, service } = setup();
    await linkService.bindAdmin({
      playFabId: OTHER_PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: 'existing_admin',
      linkedBy: 'onboarding',
    });

    const result = await service.addAdmin('eu_1', {
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });

    expect(result.ok).toBe(true);
    expect(result.identityLink).toMatchObject({
      ok: false,
      code: 'DISCORD_CONFLICT',
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
    });
    if (!result.identityLink || result.identityLink.ok) {
      throw new Error('expected DISCORD_CONFLICT link outcome');
    }
    expect(result.identityLink.error).toContain('already linked to another PlayFab ID');
    expect(result.identityLink.error).toContain('existing link preserved');
    const roster = await rosterStore.findByServer('eu_1');
    expect(roster).toHaveLength(1);
    expect(roster[0]?.discordId).toBeUndefined();
    expect(roster[0]?.discordUsername).toBeUndefined();
    expect(await linkService.findByPlayFab(PLAYFAB)).toBeNull();
    expect(await linkService.findByPlayFab(OTHER_PLAYFAB)).toMatchObject({
      playFabId: OTHER_PLAYFAB,
      discordId: DISCORD_ID,
    });
    expect(await linkService.findByDiscord(DISCORD_ID)).toMatchObject({
      playFabId: OTHER_PLAYFAB,
    });
  });

  it('preserves an existing PlayFab link on PLAYFAB_CONFLICT and omits Discord roster fields', async () => {
    const { rosterStore, linkService, service } = setup();
    await linkService.bindAdmin({
      playFabId: PLAYFAB,
      discordId: DISCORD_ID_2,
      discordUsername: 'existing_owner',
      linkedBy: 'onboarding',
    });

    const result = await service.addAdmin('na_1', {
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });

    expect(result.ok).toBe(true);
    expect(result.identityLink).toMatchObject({
      ok: false,
      code: 'PLAYFAB_CONFLICT',
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
    });
    if (!result.identityLink || result.identityLink.ok) {
      throw new Error('expected PLAYFAB_CONFLICT link outcome');
    }
    expect(result.identityLink.error).toContain('already linked to another Discord user');
    expect(result.identityLink.error).toContain('existing link preserved');
    const roster = await rosterStore.findByServer('na_1');
    expect(roster).toHaveLength(1);
    expect(roster[0]?.discordId).toBeUndefined();
    expect(roster[0]?.discordUsername).toBeUndefined();
    expect(await linkService.findByPlayFab(PLAYFAB)).toMatchObject({
      playFabId: PLAYFAB,
      discordId: DISCORD_ID_2,
    });
    expect(await linkService.findByDiscord(DISCORD_ID)).toBeNull();
  });

  it('reports link database failures while still adding the admin without Discord roster fields', async () => {
    const { manager, rosterStore, activityStore } = setup();
    const baseStore = createInMemoryPlayerLinkStore();
    baseStore.failNext('findLinkByPlayFab', new Error('link store offline'));
    const failingLinkService = createPlayerLinkService({ store: baseStore });
    const warn = vi.fn<(payload: unknown, message: string) => void>();
    const service = new AdminService({
      manager,
      rosterStore,
      activityStore,
      linkService: failingLinkService,
      logger: { warn } as unknown as Logger,
    });

    const result = await service.addAdmin('eu_1', {
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });

    expect(result.ok).toBe(true);
    expect(result.identityLink).toMatchObject({
      ok: false,
      code: 'LINK_FAILED',
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
    });
    if (!result.identityLink || result.identityLink.ok) {
      throw new Error('expected LINK_FAILED outcome');
    }
    expect(result.identityLink.error).toContain('link store offline');
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ playFabId: PLAYFAB, discordId: DISCORD_ID }),
      'Onboarding identity link failed',
    );
    const payload = warn.mock.calls[0]?.[0];
    if (typeof payload !== 'object' || payload === null || !('err' in payload)) {
      throw new Error('expected logger payload with err');
    }
    expect(payload.err).toBeInstanceOf(Error);
    const roster = await rosterStore.findByServer('eu_1');
    expect(roster).toHaveLength(1);
    expect(roster[0]?.discordId).toBeUndefined();
    expect(roster[0]?.discordUsername).toBeUndefined();
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
  });

  it('does not attempt a link when RCON rejects the addadmin command', async () => {
    const { manager, rosterStore, linkService, service } = setup();
    const eu = manager.getServer('eu_1');
    if (!eu) throw new Error('missing test server');
    eu.handler = () => 'Unknown command';
    const bindSpy = vi.spyOn(linkService, 'bindAdmin');

    const result = await service.addAdmin('eu_1', {
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });

    expect(result.ok).toBe(false);
    expect(result.identityLink).toBeUndefined();
    expect(bindSpy).not.toHaveBeenCalled();
    expect(await rosterStore.findAll()).toEqual([]);
    expect(await linkService.findByPlayFab(PLAYFAB)).toBeNull();
    bindSpy.mockRestore();
  });

  it('reports the link outcome when roster persistence fails and RCON is rolled back', async () => {
    const { manager, linkService } = setup();
    const failingRoster: AdminRosterStore = {
      upsert: () => Promise.reject(new Error('Mongo write failed')),
      remove: () => Promise.resolve(false),
      findByServer: () => Promise.resolve([]),
      findAll: () => Promise.resolve([]),
    };
    const service = new AdminService({
      manager,
      rosterStore: failingRoster,
      activityStore: createInMemoryAdminActivityStore(),
      linkService,
    });

    const result = await service.addAdmin('eu_1', {
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });

    expect(result.ok).toBe(false);
    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain('Mongo write failed');
    expect(result.identityLink).toMatchObject({
      ok: true,
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
    });
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
  });

  it('binds global onboarding once and keeps identity claims off per-server results', async () => {
    const { manager, rosterStore, linkService, service } = setup();
    const eu = manager.getServer('eu_1');
    if (!eu) throw new Error('missing test server');
    eu.handler = () => 'Unknown command';
    const bindSpy = vi.spyOn(linkService, 'bindAdmin');

    const result = await service.addGlobalAdmin({
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });

    expect(bindSpy).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(result.succeeded.map((entry) => entry.serverId)).toEqual(['na_1']);
    expect(result.failed.map((entry) => entry.serverId)).toEqual(['eu_1']);
    expect(result.results.every((entry) => entry.identityLink === undefined)).toBe(true);
    expect(result.identityLink).toEqual({
      ok: true,
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
      created: true,
    });
    expect(await rosterStore.findAll()).toEqual([
      expect.objectContaining({
        serverId: 'na_1',
        playFabId: PLAYFAB,
        discordId: DISCORD_ID,
        discordUsername: DISCORD_USERNAME,
      }),
    ]);
    bindSpy.mockRestore();
  });

  it('reports a single global link conflict while preserving the existing mapping', async () => {
    const { manager, rosterStore, linkService, service } = setup();
    await linkService.bindAdmin({
      playFabId: OTHER_PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: 'existing_admin',
      linkedBy: 'onboarding',
    });
    const bindSpy = vi.spyOn(linkService, 'bindAdmin');

    const result = await service.addGlobalAdmin({
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });

    expect(bindSpy).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    expect(result.results.every((entry) => entry.identityLink === undefined)).toBe(true);
    expect(result.identityLink).toMatchObject({
      ok: false,
      code: 'DISCORD_CONFLICT',
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
    });
    const roster = await rosterStore.findAll();
    expect(roster).toHaveLength(2);
    expect(roster.every((entry) => entry.discordId === undefined)).toBe(true);
    expect(roster.every((entry) => entry.discordUsername === undefined)).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
    expect(manager.isLiveAdmin('na_1', PLAYFAB)).toBe(true);
    expect(await linkService.findByPlayFab(OTHER_PLAYFAB)).toMatchObject({
      playFabId: OTHER_PLAYFAB,
      discordId: DISCORD_ID,
    });
    expect(await linkService.findByPlayFab(PLAYFAB)).toBeNull();
    bindSpy.mockRestore();
  });

  it('never binds an identity on remove mutations even when a discordId is supplied', async () => {
    const { linkService, service } = setup();
    const bindSpy = vi.spyOn(linkService, 'bindAdmin');
    await service.removeAdmin('eu_1', {
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });
    await service.removeGlobalAdmin({
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });
    expect(bindSpy).not.toHaveBeenCalled();
  });

  it('does not bind a global identity when every server rejects the admin', async () => {
    const { manager, linkService, service } = setup();
    for (const server of manager.getAllServers()) {
      server.handler = () => 'Unknown command';
    }
    const bindSpy = vi.spyOn(linkService, 'bindAdmin');

    const result = await service.addGlobalAdmin({
      playFabId: PLAYFAB,
      discordId: DISCORD_ID,
      discordUsername: DISCORD_USERNAME,
    });

    expect(result.ok).toBe(false);
    expect(result.identityLink).toBeUndefined();
    expect(bindSpy).not.toHaveBeenCalled();
    expect(await linkService.findByPlayFab(PLAYFAB)).toBeNull();
    bindSpy.mockRestore();
  });
});

describe('AdminService onboarding link deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const onboarding = {
    playFabId: PLAYFAB,
    discordId: DISCORD_ID,
    discordUsername: DISCORD_USERNAME,
  };

  it('bounds a hung link store so the add finishes and a later remove still runs', async () => {
    vi.useFakeTimers();
    const h = setup({ persistenceTimeoutMs: 25 });
    h.linkStore.findLinkByPlayFab = () => new Promise(() => {});
    let added: ServerAdminResult | undefined;
    let removed: ServerAdminResult | undefined;
    const adding = h.service.addAdmin('eu_1', onboarding).then((value) => {
      added = value;
    });
    const removing = h.service.removeAdmin('eu_1', { playFabId: PLAYFAB }).then((value) => {
      removed = value;
    });

    await vi.advanceTimersByTimeAsync(26);

    expect(added).toMatchObject({
      ok: true,
      identityLink: { ok: false, code: 'LINK_TIMEOUT', playFabId: PLAYFAB, discordId: DISCORD_ID },
    });
    if (added?.identityLink?.ok !== false) throw new Error('expected LINK_TIMEOUT outcome');
    expect(added.identityLink.error).toMatch(/timed out.*outcome.*unknown/i);
    expect(removed).toMatchObject({ ok: true, action: 'remove' });
    await Promise.all([adding, removing]);
    expect(h.manager.events).toEqual([
      `send:eu_1:addadmin ${PLAYFAB}`,
      `cache:eu_1:${PLAYFAB}:true`,
      `send:eu_1:removeadmin ${PLAYFAB}`,
      `cache:eu_1:${PLAYFAB}:false`,
    ]);
    expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
    expect(await h.rosterStore.findAll()).toEqual([]);
  });

  it('bounds a hung link store for a global add so a later global remove still runs', async () => {
    vi.useFakeTimers();
    const h = setup({ persistenceTimeoutMs: 25 });
    h.linkStore.findLinkByPlayFab = () => new Promise(() => {});
    let added: GlobalAdminResult | undefined;
    let removed: GlobalAdminResult | undefined;
    const adding = h.service.addGlobalAdmin(onboarding).then((value) => {
      added = value;
    });
    const removing = h.service.removeGlobalAdmin({ playFabId: PLAYFAB }).then((value) => {
      removed = value;
    });

    await vi.advanceTimersByTimeAsync(26);

    expect(added).toMatchObject({
      ok: true,
      identityLink: { ok: false, code: 'LINK_TIMEOUT', playFabId: PLAYFAB, discordId: DISCORD_ID },
    });
    expect(added?.succeeded.map((entry) => entry.serverId)).toEqual(['eu_1', 'na_1']);
    expect(removed).toMatchObject({ ok: true });
    expect(removed?.succeeded.map((entry) => entry.serverId)).toEqual(['eu_1', 'na_1']);
    await Promise.all([adding, removing]);
    expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
    expect(h.manager.isLiveAdmin('na_1', PLAYFAB)).toBe(false);
    expect(await h.rosterStore.findAll()).toEqual([]);
  });

  it('cancels a timed-out link before it writes, even when the stalled read returns later', async () => {
    vi.useFakeTimers();
    const warn = vi.fn<(payload: unknown, message: string) => void>();
    const h = setup({ persistenceTimeoutMs: 25, logger: { warn } as unknown as Logger });
    let finishRead!: () => void;
    const read = new Promise<null>((resolve) => {
      finishRead = () => resolve(null);
    });
    vi.spyOn(h.linkStore, 'findLinkByPlayFab').mockImplementationOnce(() => read);
    const upsertLink = vi.spyOn(h.linkStore, 'upsertLink');

    const adding = h.service.addAdmin('eu_1', onboarding);
    await vi.advanceTimersByTimeAsync(26);
    expect(await adding).toMatchObject({ ok: true, identityLink: { code: 'LINK_TIMEOUT' } });
    finishRead();
    await vi.advanceTimersByTimeAsync(0);

    expect(upsertLink).not.toHaveBeenCalled();
    expect(await h.linkService.findByPlayFab(PLAYFAB)).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ playFabId: PLAYFAB, discordId: DISCORD_ID }),
      'Onboarding identity link stopped after its deadline',
    );
    const roster = await h.rosterStore.findByServer('eu_1');
    expect(roster).toHaveLength(1);
    expect(roster[0]?.discordId).toBeUndefined();
  });

  it('reports LINK_FAILED and keeps no link when the bind transaction rolls back', async () => {
    const h = setup();
    h.linkStore.failNext('deleteUnusedCodesForPlayFab', new Error('code cleanup failed'));

    const result = await h.service.addAdmin('eu_1', onboarding);

    expect(result).toMatchObject({
      ok: true,
      identityLink: { ok: false, code: 'LINK_FAILED', playFabId: PLAYFAB, discordId: DISCORD_ID },
    });
    expect(await h.linkService.findByPlayFab(PLAYFAB)).toBeNull();
    const roster = await h.rosterStore.findByServer('eu_1');
    expect(roster).toHaveLength(1);
    expect(roster[0]?.discordId).toBeUndefined();
    expect(roster[0]?.discordUsername).toBeUndefined();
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

describe('AdminService concurrent mutations', () => {
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

  function concurrentSetup() {
    let now = Date.parse('2026-01-01T10:00:00Z');
    const h = setup({ now: () => new Date((now += 1000)) });
    const actual = new Map<string, Set<string>>();
    for (const server of h.manager.getAllServers()) {
      const admins = new Set<string>();
      actual.set(server.id, admins);
      server.online.set(PLAYFAB, { name: 'ModGuy' });
      server.handler = (command) => {
        const [action, id] = command.split(' ');
        if (action === 'addadmin') admins.add(id!);
        else admins.delete(id!);
        return 'OK';
      };
    }
    return { ...h, actual };
  }

  it.each([
    ['single', 'single'],
    ['global', 'single'],
    ['single', 'global'],
    ['global', 'global'],
  ] as const)(
    'serializes %s add then %s remove through a held roster write',
    async (addScope, removeScope) => {
      const h = concurrentSetup();
      const entered = gate();
      const write = gate();
      const original = h.rosterStore.upsert.bind(h.rosterStore);
      vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(async (record) => {
        entered.resolve();
        await write.promise;
        return original(record);
      });
      const adding =
        addScope === 'single'
          ? h.service.addAdmin('eu_1', { playFabId: PLAYFAB_LOWER })
          : h.service.addGlobalAdmin({ playFabId: PLAYFAB_LOWER, serverIds: ['eu_1'] });
      await entered.promise;
      const removing =
        removeScope === 'single'
          ? h.service.removeAdmin('eu_1', { playFabId: PLAYFAB })
          : h.service.removeGlobalAdmin({ playFabId: PLAYFAB, serverIds: ['eu_1'] });
      await turn();
      const beforeRelease = [...h.manager.events];
      write.resolve();
      expect((await adding).ok).toBe(true);
      expect((await removing).ok).toBe(true);
      expect(h.actual.get('eu_1')?.has(PLAYFAB)).toBe(false);
      expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
      expect(await h.rosterStore.findAll()).toEqual([]);
      expect(await h.activityStore.findOpenActivity()).toEqual([]);
      expect(beforeRelease).toEqual([`send:eu_1:addadmin ${PLAYFAB}`]);
    },
  );

  it('serializes remove then add through a held roster deletion', async () => {
    const h = concurrentSetup();
    await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    h.manager.events.length = 0;
    const entered = gate();
    const write = gate();
    const original = h.rosterStore.remove.bind(h.rosterStore);
    vi.spyOn(h.rosterStore, 'remove').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await write.promise;
      return original(...args);
    });
    const removing = h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
    await entered.promise;
    const adding = h.service.addAdmin('eu_1', { playFabId: PLAYFAB_LOWER });
    await turn();
    const beforeRelease = [...h.manager.events];
    write.resolve();
    expect((await removing).ok).toBe(true);
    expect((await adding).ok).toBe(true);
    expect(h.actual.get('eu_1')?.has(PLAYFAB)).toBe(true);
    expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
    expect(await h.rosterStore.findAll()).toHaveLength(1);
    expect(await h.activityStore.findOpenActivity()).toHaveLength(1);
    expect(beforeRelease).toEqual([
      `send:eu_1:removeadmin ${PLAYFAB}`,
      `cache:eu_1:${PLAYFAB}:false`,
    ]);
  });

  it.each(['persistence', 'compensation'] as const)(
    'keeps a newer add behind failed %s',
    async (heldStage) => {
      const h = concurrentSetup();
      const entered = gate();
      const release = gate();
      vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(async () => {
        if (heldStage === 'persistence') {
          entered.resolve();
          await release.promise;
        }
        throw new Error('DB unavailable');
      });
      const server = h.manager.getServer('eu_1')!;
      const original = server.handler;
      server.handler = async (command) => {
        if (heldStage === 'compensation' && command.startsWith('removeadmin')) {
          entered.resolve();
          await release.promise;
        }
        return original(command);
      };
      const failed = h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
      await entered.promise;
      const adding = h.service.addAdmin('eu_1', { playFabId: PLAYFAB_LOWER });
      await turn();
      release.resolve();
      expect(await failed).toMatchObject({ ok: false, rolledBack: true });
      expect((await adding).ok).toBe(true);
      expect(h.actual.get('eu_1')?.has(PLAYFAB)).toBe(true);
      expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
      expect(await h.rosterStore.findAll()).toHaveLength(1);
      expect(h.manager.events.filter((event) => event.startsWith('send:'))).toEqual([
        `send:eu_1:addadmin ${PLAYFAB}`,
        `send:eu_1:removeadmin ${PLAYFAB}`,
        `send:eu_1:addadmin ${PLAYFAB}`,
      ]);
    },
  );

  it('keeps activity completion inside the mutation turn', async () => {
    const h = concurrentSetup();
    const entered = gate();
    const activity = gate();
    const original = h.service.activity.startSession.bind(h.service.activity);
    vi.spyOn(h.service.activity, 'startSession').mockImplementationOnce(async (input) => {
      entered.resolve();
      await activity.promise;
      return original(input);
    });
    const adding = h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    await entered.promise;
    const removing = h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
    await turn();
    activity.resolve();
    await Promise.all([adding, removing]);
    expect(await h.activityStore.findOpenActivity()).toEqual([]);
    expect(h.service.activity.getActiveSessions()).toEqual([]);
  });

  it('lets other players and servers finish while one target is blocked', async () => {
    const h = concurrentSetup();
    const entered = gate();
    const write = gate();
    const original = h.rosterStore.upsert.bind(h.rosterStore);
    vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(async (record) => {
      entered.resolve();
      await write.promise;
      return original(record);
    });
    const adding = h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    await entered.promise;
    try {
      expect((await h.service.addAdmin('eu_1', { playFabId: OTHER_PLAYFAB })).ok).toBe(true);
      expect((await h.service.addAdmin('na_1', { playFabId: PLAYFAB })).ok).toBe(true);
      expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
    } finally {
      write.resolve();
      await adding;
    }
  });

  it('continues queued work after an unexpected rejection', async () => {
    const h = concurrentSetup();
    const entered = gate();
    const write = gate();
    const original = h.rosterStore.upsert.bind(h.rosterStore);
    vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(async (record) => {
      entered.resolve();
      await write.promise;
      return original(record);
    });
    const setLiveAdmin = h.manager.setLiveAdmin.bind(h.manager);
    vi.spyOn(h.manager, 'setLiveAdmin').mockImplementation((serverId, id, isAdmin) => {
      if (isAdmin) throw new Error('Unexpected cache error');
      return setLiveAdmin(serverId, id, isAdmin);
    });
    const failed = expect(h.service.addAdmin('eu_1', { playFabId: PLAYFAB })).rejects.toThrow(
      'Unexpected cache error',
    );
    await entered.promise;
    const removing = h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
    write.resolve();
    await failed;
    expect((await removing).ok).toBe(true);
    expect(h.actual.get('eu_1')?.has(PLAYFAB)).toBe(false);
    expect(await h.rosterStore.findAll()).toEqual([]);
  });

  it('keeps the next mutation queued when an earlier turn finishes', async () => {
    const h = concurrentSetup();
    const firstEntered = gate();
    const firstWrite = gate();
    const secondEntered = gate();
    const secondWrite = gate();
    const upsert = h.rosterStore.upsert.bind(h.rosterStore);
    const remove = h.rosterStore.remove.bind(h.rosterStore);
    vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(async (record) => {
      firstEntered.resolve();
      await firstWrite.promise;
      return upsert(record);
    });
    vi.spyOn(h.rosterStore, 'remove').mockImplementationOnce(async (...args) => {
      secondEntered.resolve();
      await secondWrite.promise;
      return remove(...args);
    });
    const first = h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    await firstEntered.promise;
    const second = h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
    firstWrite.resolve();
    await first;
    await secondEntered.promise;
    const third = h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    await turn();
    const beforeRelease = [...h.manager.events];
    secondWrite.resolve();
    expect((await second).ok).toBe(true);
    expect((await third).ok).toBe(true);
    expect(beforeRelease.filter((event) => event.startsWith('send:'))).toEqual([
      `send:eu_1:addadmin ${PLAYFAB}`,
      `send:eu_1:removeadmin ${PLAYFAB}`,
    ]);
    expect(h.actual.get('eu_1')?.has(PLAYFAB)).toBe(true);
    expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
    expect(await h.rosterStore.findAll()).toHaveLength(1);
  });
});

describe('AdminService persistence failures', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['add', 'remove'] as const)(
    'bounds a stalled roster %s and returns a clear failure',
    async (action) => {
      vi.useFakeTimers();
      const h = setup({ persistenceTimeoutMs: 25 });
      if (action === 'remove') await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
      if (action === 'add')
        vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(() => new Promise(() => {}));
      else vi.spyOn(h.rosterStore, 'remove').mockImplementationOnce(() => new Promise(() => {}));
      let result: ServerAdminResult | undefined;
      const task = (
        action === 'add'
          ? h.service.addAdmin('eu_1', { playFabId: PLAYFAB })
          : h.service.removeAdmin('eu_1', { playFabId: PLAYFAB })
      ).then((value) => {
        result = value;
      });
      await vi.advanceTimersByTimeAsync(26);
      expect(result).toMatchObject({ ok: false, rolledBack: true });
      expect(result?.error).toMatch(/timed out.*outcome.*unknown/i);
      await task;
      expect((await h.service.removeAdmin('eu_1', { playFabId: PLAYFAB })).ok).toBe(true);
      expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
    },
  );

  it.each(['rejected', 'timeout', 'not-processed'] as const)(
    'revokes access and alerts staff when removal persistence and rollback fail (%s)',
    async (failure) => {
      const error = vi.fn();
      const h = setup({ logger: { error } as unknown as Logger });
      await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
      let actualAdmin = true;
      h.manager.getServer('eu_1')!.handler = (command) => {
        if (command.startsWith('removeadmin')) {
          actualAdmin = false;
          return 'Removed admin';
        }
        if (failure === 'timeout') throw new Error('RCON timeout');
        if (failure === 'not-processed') return 'Command not processed successfully';
        return 'Command rejected';
      };
      vi.spyOn(h.rosterStore, 'remove').mockRejectedValueOnce(new Error('DB unavailable'));
      const result = await h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
      expect(result).toMatchObject({ ok: false, rolledBack: false });
      expect(actualAdmin).toBe(false);
      expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
      expect(await h.rosterStore.findByServer('eu_1')).toHaveLength(1);
      expect(result.error).toMatch(/database.*game.*disagree/i);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'admin_roster_persistence_failed',
          serverId: 'eu_1',
          playFabId: PLAYFAB,
          rolledBack: false,
        }),
        expect.stringMatching(/database.*game.*disagree/i),
      );
    },
  );

  it('revokes access before a held roster write and restores it only after confirmed rollback', async () => {
    const h = setup();
    await h.service.addAdmin('eu_1', { playFabId: PLAYFAB });
    let rejectWrite!: (error: Error) => void;
    let enterWrite!: () => void;
    const enteredWrite = new Promise<void>((resolve) => {
      enterWrite = resolve;
    });
    vi.spyOn(h.rosterStore, 'remove').mockImplementationOnce(() => {
      enterWrite();
      return new Promise((_resolve, reject) => {
        rejectWrite = reject;
      });
    });
    let finishRollback!: (reply: string) => void;
    h.manager.getServer('eu_1')!.handler = (command) =>
      command.startsWith('removeadmin')
        ? 'Removed admin'
        : new Promise<string>((resolve) => {
            finishRollback = resolve;
          });
    const removing = h.service.removeAdmin('eu_1', { playFabId: PLAYFAB });
    await enteredWrite;
    const duringWrite = h.manager.isLiveAdmin('eu_1', PLAYFAB);
    rejectWrite(new Error('DB unavailable'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const duringRollback = h.manager.isLiveAdmin('eu_1', PLAYFAB);
    finishRollback('Added admin');
    expect(await removing).toMatchObject({ ok: false, rolledBack: true });
    expect(duringWrite).toBe(false);
    expect(duringRollback).toBe(false);
    expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
  });

  it('never grants cache permissions from a roster write that completes after timeout', async () => {
    vi.useFakeTimers();
    const h = setup({ persistenceTimeoutMs: 25 });
    let finishWrite!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const original = h.rosterStore.upsert.bind(h.rosterStore);
    vi.spyOn(h.rosterStore, 'upsert').mockImplementationOnce(async (record) => {
      await gate;
      return original(record);
    });
    let result: ServerAdminResult | undefined;
    const adding = h.service.addAdmin('eu_1', { playFabId: PLAYFAB }).then((value) => {
      result = value;
    });
    await vi.advanceTimersByTimeAsync(26);
    const timedOut = result;
    finishWrite();
    await vi.advanceTimersByTimeAsync(0);
    await adding;
    expect(timedOut).toMatchObject({ ok: false, rolledBack: true });
    expect(h.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(false);
    // The late write is reconciled to the confirmed inverse removal; the original result
    // remains a failure because a timeout could not establish the database outcome then.
    expect(await h.rosterStore.findByServer('eu_1')).toHaveLength(0);
    expect(timedOut?.error).toMatch(/outcome.*unknown/i);
  });
});
