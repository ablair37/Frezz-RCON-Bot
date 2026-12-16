/* eslint-disable @typescript-eslint/unbound-method -- Methods are inspected as spies, never invoked unbound. */
import { Client } from 'discord.js';
import mongoose from 'mongoose';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createApplication,
  createRuntimeServices,
  type ApplicationDependencies,
} from './bootstrap.js';
import { parseConfig } from './config/index.js';
import { createDiscordBot } from './discord/client.js';
import * as commandHooks from './discord/commands/index.js';
import * as whitelistHooks from './features/whitelist/index.js';
import * as activity from './features/activity/index.js';
import * as adminStores from './features/admins/stores.js';
import { createInMemoryAdminActivityStore } from './features/admins/fixtures/in-memory-stores.js';
import { defaultAdminIdentityService } from './features/identity/index.js';
import { InGameCommandRouter } from './ingame/router.js';
import {
  CommandRegistry,
  getDefaultAdminService,
  getDefaultInfoServerManager,
  getDefaultRconServerManager,
} from './discord/commands/index.js';

vi.mock('./discord/client.js', () => ({ createDiscordBot: vi.fn() }));
const logger = pino({ level: 'silent' });
const apps: ReturnType<typeof createApplication>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => undefined);
  vi.restoreAllMocks();
});

function setup(configure?: (runtime: ReturnType<typeof createRuntimeServices>) => void) {
  const config = parseConfig(
    {
      discord: { guildId: '100000000000000001' },
      servers: [
        {
          id: 'eu_1',
          name: 'EU 1',
          rcon: { host: '127.0.0.1', port: 27020 },
          adminListSaving: true,
          ingameCommands: ['timeleft'],
        },
      ],
    },
    {
      DISCORD_TOKEN: 'test-token',
      DISCORD_APP_ID: '100000000000000002',
      MONGODB_URI: 'mongodb://localhost/test',
      PLAYFAB_CUSTOM_ID: 'test-id',
      RCON_PASSWORD_EU_1: 'test-password',
    },
  );
  const order: string[] = [];
  const client = new Client({ intents: [] });
  const discordStart = vi.fn(() => {
    order.push('discord:start');
    return Promise.resolve();
  });
  vi.mocked(createDiscordBot).mockImplementation((options) => ({
    client,
    registry: new CommandRegistry(options.commands),
    start: discordStart,
    stop: async () => {
      order.push('discord:stop');
      await client.destroy();
    },
  }));
  const deps: ApplicationDependencies = {
    connect: vi.fn(() => {
      order.push('db:start');
      return Promise.resolve(mongoose);
    }),
    disconnect: vi.fn(() => {
      order.push('db:stop');
      return Promise.resolve();
    }),
    createServices: vi.fn<typeof createRuntimeServices>((appConfig, appLogger) => {
      const runtime = createRuntimeServices(appConfig, appLogger);
      vi.spyOn(runtime.policyStore, 'initialize').mockResolvedValue();
      vi.spyOn(runtime.policy, 'flushNotifications').mockResolvedValue();
      vi.spyOn(runtime.manager, 'start').mockImplementation(() => {
        order.push('rcon:start');
        return Promise.resolve();
      });
      vi.spyOn(runtime.manager, 'stop').mockImplementation(() => {
        order.push('rcon:stop');
        return Promise.resolve();
      });
      vi.spyOn(runtime.admins, 'recoverOpenSessions').mockResolvedValue({
        closed: 0,
        continued: 0,
        closedSeconds: 0,
      });
      vi.spyOn(runtime.admins, 'stop').mockResolvedValue({ closed: 0, seconds: 0 });
      vi.spyOn(runtime.admins.activity, 'reconcileServer').mockResolvedValue({
        started: 0,
        ended: 0,
      });
      vi.spyOn(runtime.punishments, 'handlePunishmentBroadcast').mockResolvedValue({
        suppressed: true,
      });
      vi.spyOn(runtime.status, 'start');
      vi.spyOn(runtime.guard, 'start');
      vi.spyOn(runtime.whitelist, 'start');
      vi.spyOn(runtime.relay, 'start');
      configure?.(runtime);
      return runtime;
    }),
  };
  const app = createApplication(config, logger, deps);
  apps.push(app);
  return { app, config, deps, order, discordStart };
}

describe('production composition with external I/O stubbed', () => {
  it('routes joins and leaves to the configured activity and wanted channels', async () => {
    const history = vi
      .fn<activity.BanHistoryProvider>()
      .mockResolvedValue({ totalBans: 3, recent: [] });
    vi.spyOn(activity, 'createMongoBanHistoryProvider').mockReturnValue(history);
    const { app, config } = setup();
    const activityId = '100000000000000010';
    const wantedId = '100000000000000011';
    config.servers[0]!.logChannels = { activity: activityId, wanted: wantedId };
    config.servers.push({ ...config.servers[0]!, id: 'silent', logChannels: {} });
    await app.start();
    const { manager, discord, activityFeed } = app.services!;
    const send = vi.fn<(message: unknown) => Promise<void>>().mockResolvedValue(undefined);
    const fetch = vi
      .spyOn(discord.client.channels, 'fetch')
      .mockResolvedValue({ isSendable: () => true, send } as never);
    const id = 'AABBCCDDEEFF0011';
    const player = { playFabId: id, name: 'Player', ping: null, team: null, joinedAt: new Date() };
    const payload = {
      serverId: 'eu_1',
      serverName: 'EU 1',
      player,
      event: {
        type: 'login' as const,
        action: 'in' as const,
        playFabId: id,
        name: player.name,
        timestamp: null,
        raw: '',
      },
    };
    manager.emit('login', { ...payload, serverId: 'silent' });
    manager.emit('login', payload);
    manager.emit('logout', { ...payload, event: { ...payload.event, action: 'out' } });
    await activityFeed!.flush();
    expect(history.mock.calls).toEqual([[id]]);
    expect(fetch.mock.calls.map(([channel]) => channel)).toEqual([
      activityId,
      wantedId,
      activityId,
      wantedId,
    ]);
    for (const [message] of send.mock.calls)
      expect(message).toMatchObject({
        content: expect.stringContaining('Player') as unknown,
        allowedMentions: { parse: [] },
      });
    await app.stop();
    manager.emit('login', payload);
    await activityFeed!.flush();
    expect(history).toHaveBeenCalledTimes(1);
  });

  it('waits for initial RCON state before recovering a persisted online admin session', async () => {
    const id = '1122334455667788';
    const startedAt = new Date();
    const store = createInMemoryAdminActivityStore([
      {
        playFabId: id,
        adminName: 'Admin',
        serverId: 'eu_1',
        startedAt,
        date: startedAt.toISOString().slice(0, 10),
        durationSeconds: 0,
      },
    ]);
    vi.spyOn(adminStores, 'createMongoAdminActivityStore').mockReturnValue(store);
    let release!: () => void;
    const refresh = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready = false;
    const player = { playFabId: id, name: 'Admin', ping: null, team: null, joinedAt: startedAt };
    const { app } = setup((runtime) => {
      vi.mocked(runtime.admins.recoverOpenSessions).mockRestore();
      vi.mocked(runtime.admins.activity.reconcileServer).mockRestore();
      vi.mocked(runtime.admins.stop).mockRestore();
      const server = runtime.manager.getServer('eu_1')!;
      vi.spyOn(server, 'isConnected', 'get').mockReturnValue(true);
      vi.spyOn(server, 'getOnlinePlayer').mockImplementation(() => (ready ? player : undefined));
      vi.spyOn(server, 'getOnlinePlayers').mockImplementation(() => (ready ? [player] : []));
      vi.spyOn(runtime.manager, 'isLiveAdmin').mockImplementation(() => (ready ? true : null));
      vi.spyOn(runtime.manager, 'refreshServer').mockImplementation(async () => {
        await refresh;
        ready = true;
      });
    });
    const start = app.start();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await store.findOpenActivity()).toHaveLength(1);
    expect(app.services!.admins.activity.getActiveSessions()).toEqual([]);
    release();
    await start;
    expect(app.services!.admins.activity.getActiveSessions()).toMatchObject([
      { playFabId: id, startedAt },
    ]);
    expect(await store.findOpenActivity()).toHaveLength(1);
  });

  it('fails startup before Discord login when policy store initialization fails', async () => {
    const { app, discordStart, deps } = setup((runtime) => {
      vi.mocked(runtime.policyStore.initialize).mockRejectedValue(new Error('policy init failed'));
    });
    await expect(app.start()).rejects.toThrow('policy init failed');
    expect(discordStart).not.toHaveBeenCalled();
    expect(app.services!.manager.start).not.toHaveBeenCalled();
    expect(deps.disconnect).toHaveBeenCalledOnce();
  });

  it.each(['add', 'remove'] as const)(
    'authorizes %s before a dispatch-time admin diff',
    async (action) => {
      const { app, config } = setup();
      config.adminListSaving.rollbackAdmins = true;
      await app.start();
      const { guard, admins, manager } = app.services!;
      const id = 'AABBCCDDEEFF0011';
      const previous = new Set(action === 'add' ? [] : [id]);
      const current = new Set(action === 'add' ? [id] : []);
      guard.setExpectedAdminList('eu_1', previous);
      const send = vi.spyOn(manager, 'send').mockImplementation(async () => {
        manager.emit('adminListDiff', {
          serverId: 'eu_1',
          serverName: 'EU 1',
          previous,
          current,
          added: action === 'add' ? [id] : [],
          removed: action === 'remove' ? [id] : [],
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        return 'OK';
      });
      const alerts = vi.spyOn(app.services!.discord.client.channels, 'fetch');
      await admins.manager.send('eu_1', `${action === 'add' ? 'addadmin' : 'removeadmin'} ${id}`);
      expect(send).toHaveBeenCalledOnce();
      expect(alerts).not.toHaveBeenCalled();
      expect(guard.getExpectedAdminList('eu_1')).toEqual(current);
    },
  );

  it.each(['rejected', 'throws'] as const)(
    'cancels a reservation when admin dispatch %s',
    async (failure) => {
      const { app } = setup();
      await app.start();
      const { guard, admins, manager } = app.services!;
      const id = 'AABBCCDDEEFF0011';
      guard.setExpectedAdminList('eu_1', []);
      vi.spyOn(manager, 'send').mockImplementation(() =>
        failure === 'throws'
          ? Promise.reject(new Error('offline'))
          : Promise.resolve('permission denied'),
      );
      await admins.manager.send('eu_1', `addadmin ${id}`).catch(() => undefined);
      manager.emit('adminListDiff', {
        serverId: 'eu_1',
        serverName: 'EU 1',
        previous: new Set(),
        current: new Set([id]),
        added: [id],
        removed: [],
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(guard.getExpectedAdminList('eu_1')).toEqual(new Set());
    },
  );

  it('keeps an approved mutation authorized while roster persistence is pending', async () => {
    const { app } = setup();
    await app.start();
    const { guard, admins, manager } = app.services!;
    const id = 'AABBCCDDEEFF0011';
    guard.setExpectedAdminList('eu_1', []);
    vi.spyOn(manager.getServer('eu_1')!, 'isConnected', 'get').mockReturnValue(true);
    vi.spyOn(manager, 'send').mockResolvedValue('OK');
    vi.spyOn(admins.roster, 'upsert').mockImplementation(async (entry) => {
      manager.emit('adminListDiff', {
        serverId: 'eu_1',
        serverName: 'EU 1',
        previous: new Set(),
        current: new Set([id]),
        added: [id],
        removed: [],
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(guard.getExpectedAdminList('eu_1')).toEqual(new Set([id]));
      return entry;
    });
    expect(await admins.addAdmin('eu_1', { playFabId: id })).toMatchObject({ ok: true });
  });

  it('does not resolve an identity for identifier-free console attribution', async () => {
    const { app } = setup();
    await app.start();
    const lookup = vi.spyOn(defaultAdminIdentityService, 'resolveIdentity');
    // This public path uses the same resolver adapter as punishment attribution.
    await expect(app.services!.punishments.getAdminHistory({ name: 'RCON' })).rejects.toThrow(
      'Admin history requires',
    );
    expect(lookup).not.toHaveBeenCalled();
  });

  it('starts the real service graph, wires shared hooks and events, and shuts down once', async () => {
    const { app, order, deps } = setup();
    const register = vi.spyOn(InGameCommandRouter.prototype, 'register');
    const killstreakHook = vi.spyOn(commandHooks, 'setDefaultKillstreaksSource');
    const whitelistHook = vi.spyOn(whitelistHooks, 'setDefaultWhitelistService');
    await Promise.all([app.start(), app.start()]);
    const runtime = app.services!;
    expect(deps.connect).toHaveBeenCalledOnce();
    expect(order).toEqual(['db:start', 'discord:start', 'rcon:start']);
    expect(getDefaultInfoServerManager()).toBe(runtime.manager);
    expect(getDefaultRconServerManager()).toBe(runtime.manager);
    expect(getDefaultAdminService()).toBe(runtime.admins);
    expect(killstreakHook).toHaveBeenLastCalledWith(runtime.killstreaks);
    expect(whitelistHook).toHaveBeenLastCalledWith(runtime.whitelist);
    expect(register.mock.calls.map(([command]) => command.name).sort()).toEqual([
      'ban',
      'kick',
      'kill',
      'killstreak',
      'link',
      'mute',
      'requestadmin',
      'timeleft',
      'topkillstreak',
      'unban',
      'unmute',
    ]);
    for (const service of [runtime.guard, runtime.whitelist, runtime.status, runtime.relay]) {
      expect(service.start).toHaveBeenCalledOnce();
    }
    expect(runtime.manager.listenerCount('chat')).toBeGreaterThanOrEqual(3);
    expect(runtime.manager.listenerCount('killfeed')).toBe(1);
    expect(runtime.manager.listenerCount('login')).toBe(2);
    expect(runtime.manager.listenerCount('adminListDiff')).toBe(2);
    const event = {
      type: 'punishment' as const,
      action: 'kick' as const,
      adminId: 'RCON',
      adminName: 'RCON',
      targetId: '1122334455667788',
      targetName: 'Player',
      durationMinutes: null,
      reason: null,
      raw: 'test',
    };
    runtime.manager.emit('punishment', { serverId: 'eu_1', serverName: 'EU 1', event });
    expect(runtime.punishments.handlePunishmentBroadcast).toHaveBeenCalledWith('eu_1', event, {
      serverName: 'EU 1',
    });
    await Promise.all([app.stop(), app.stop()]);
    expect(order).toEqual([
      'db:start',
      'discord:start',
      'rcon:start',
      'rcon:stop',
      'discord:stop',
      'db:stop',
    ]);
    expect(getDefaultInfoServerManager()).toBeUndefined();
    expect(getDefaultRconServerManager()).toBeUndefined();
    expect(getDefaultAdminService()).toBeUndefined();
    expect(killstreakHook).toHaveBeenLastCalledWith(undefined);
    expect(whitelistHook).toHaveBeenLastCalledWith(undefined);
    for (const name of [
      'chat',
      'login',
      'logout',
      'adminListDiff',
      'punishment',
      'killfeed',
      'serverDown',
      'serverUp',
    ]) {
      expect(runtime.manager.listenerCount(name)).toBe(0);
    }
  });

  it('cleans up a failed Discord login without starting RCON or features', async () => {
    const { app, order, discordStart } = setup();
    discordStart.mockRejectedValueOnce(new Error('login failed'));
    await expect(app.start()).rejects.toThrow('login failed');
    expect(order).toEqual(['db:start', 'discord:stop', 'db:stop']);
    expect(app.services!.manager.start).not.toHaveBeenCalled();
    expect(app.services!.guard.start).not.toHaveBeenCalled();
    expect(getDefaultInfoServerManager()).toBeUndefined();
  });

  it('honors shutdown while database connection is pending', async () => {
    const { app, deps } = setup();
    let release!: (value: typeof mongoose) => void;
    vi.mocked(deps.connect).mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const start = app.start();
    const failed = expect(start).rejects.toThrow('stopped during startup');
    const stop = app.stop();
    release(mongoose);
    await failed;
    await stop;
    expect(deps.createServices).not.toHaveBeenCalled();
    expect(deps.disconnect).toHaveBeenCalledOnce();
  });

  it('continues cleanup when RCON shutdown fails', async () => {
    const { app, deps } = setup();
    await app.start();
    vi.mocked(app.services!.manager.stop).mockRejectedValueOnce(new Error('stop failed'));
    await expect(app.stop()).rejects.toThrow('Application cleanup failed');
    expect(deps.disconnect).toHaveBeenCalledOnce();
    expect(getDefaultInfoServerManager()).toBeUndefined();
    expect(app.services!.manager.listenerCount('punishment')).toBe(0);
  });

  it('confirms only a successfully applied approved admin delta in the guard baseline', async () => {
    const { app } = setup();
    await app.start();
    const { guard, admins, manager } = app.services!;
    guard.setExpectedAdminList('eu_1', ['1122334455667788']);
    const update = vi.spyOn(manager, 'setLiveAdmin').mockReturnValue(false);
    admins.manager.setLiveAdmin('eu_1', 'AABBCCDDEEFF0011', true);
    expect([...guard.getExpectedAdminList('eu_1')!]).toEqual(['1122334455667788']);
    update.mockReturnValue(true);
    admins.manager.setLiveAdmin('eu_1', 'AABBCCDDEEFF0011', true);
    expect([...guard.getExpectedAdminList('eu_1')!]).toEqual([
      '1122334455667788',
      'AABBCCDDEEFF0011',
    ]);
  });
});
