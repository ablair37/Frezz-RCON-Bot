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

function setup() {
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
      return runtime;
    }),
  };
  const app = createApplication(config, logger, deps);
  apps.push(app);
  return { app, config, deps, order, discordStart };
}

describe('production composition with external I/O stubbed', () => {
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
