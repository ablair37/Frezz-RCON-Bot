/* eslint-disable @typescript-eslint/unbound-method -- Methods are inspected as spies, never invoked unbound. */
import { EventEmitter } from 'node:events';
import { Client, type Interaction, type ModalBuilder } from 'discord.js';
import mongoose from 'mongoose';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createApplication,
  createRuntimeServices,
  type ApplicationDependencies,
} from './bootstrap.js';
import { parseConfig } from './config/index.js';
import { createDiscordBot } from './discord/client.js';
import * as commandHooks from './discord/commands/index.js';
import * as whitelistHooks from './features/whitelist/index.js';
import { createAutoModCommand } from './features/automod/commands.js';
import * as activity from './features/activity/index.js';
import * as adminStores from './features/admins/stores.js';
import { createInMemoryAdminActivityStore } from './features/admins/fixtures/in-memory-stores.js';
import { defaultAdminIdentityService } from './features/identity/index.js';
import { MongoWordListStore, MongoInfractionStore } from './features/automod/index.js';
import { MongoWarnStore } from './features/warns/index.js';
import {
  MongoAnnouncementStore,
  createAnnouncementsCommand,
} from './features/announcements/index.js';
import {
  AppealModel,
  AppealService,
  MongoAppealStore,
  type Appeal,
} from './features/appeals/index.js';
import {
  EscalationModel,
  MongoEscalationStore,
  type EscalationRequest,
} from './features/moderation/escalation-store.js';
import {
  GlobalPunishmentService,
  MongoActivePunishmentLookup,
  MongoGlobalRetryStore,
  MongoModerationStore,
  PunishmentService,
  type ClaimedRetryEntry,
  type GlobalResult,
} from './features/moderation/index.js';
import * as moderationServices from './features/moderation/index.js';
import { destinationState } from './features/moderation/destination-state.js';
import { PunishmentModel } from './db/models/index.js';
import type { AppConfig } from './config/index.js';
import type { CommandContext } from './discord/commands/types.js';
import { InGameCommandRouter } from './ingame/router.js';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import {
  PacketDecoder,
  PacketType,
  RconClient,
  RconQueueFullError,
  RconTimeoutError,
  encodePacket,
} from './rcon/index.js';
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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(configure?: (runtime: ReturnType<typeof createRuntimeServices>) => void) {
  vi.spyOn(MongoWordListStore.prototype, 'list').mockResolvedValue([]);
  vi.spyOn(MongoAnnouncementStore.prototype, 'getAll').mockResolvedValue(new Map());
  vi.spyOn(MongoAnnouncementStore.prototype, 'getRotationPositions').mockResolvedValue(new Map());
  vi.spyOn(MongoAnnouncementStore.prototype, 'saveRotationPosition').mockResolvedValue();
  vi.spyOn(MongoGlobalRetryStore.prototype, 'initialize').mockResolvedValue();
  vi.spyOn(MongoGlobalRetryStore.prototype, 'claimExpired').mockResolvedValue(null);
  vi.spyOn(MongoGlobalRetryStore.prototype, 'claimDue').mockResolvedValue(null);
  vi.spyOn(MongoGlobalRetryStore.prototype, 'makeDue').mockResolvedValue();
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
      vi.spyOn(runtime.teleportStore, 'initialize').mockResolvedValue();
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
      vi.spyOn(runtime.automod, 'start');
      vi.spyOn(runtime.announcements, 'start');
      configure?.(runtime);
      return runtime;
    }),
  };
  const app = createApplication(config, logger, deps);
  apps.push(app);
  return { app, config, deps, order, discordStart };
}

function killstreakEvent(serverId = 'eu_1', reverse = false) {
  return {
    serverId,
    serverName: serverId,
    event: {
      type: 'killfeed' as const,
      suicide: false,
      killerId: reverse ? '7443E1C34D59DDEC' : '8DB047B901A3A6D0',
      killerName: reverse ? 'Bob' : 'Alice',
      victimId: reverse ? '8DB047B901A3A6D0' : '7443E1C34D59DDEC',
      victimName: reverse ? 'Alice' : 'Bob',
      timestamp: null,
      raw: 'Killfeed: synthetic',
    },
  };
}
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
async function killstreakRuntime(configure?: (config: ReturnType<typeof parseConfig>) => void) {
  const h = setup((runtime) => {
    vi.spyOn(runtime.manager, 'send').mockResolvedValue('OK');
  });
  h.config.servers[0]!.killstreaks.enabled = true;
  h.config.servers[0]!.logChannels.killstreak = '100000000000000088';
  h.config.killstreaks.messages = { '3': 'Rampage {player}: {streak}' };
  configure?.(h.config);
  await h.app.start();
  const runtime = h.app.services!;
  const send = vi
    .fn<(payload: { content: string; allowedMentions: { parse: [] } }) => Promise<void>>()
    .mockResolvedValue(undefined);
  const fetch = vi.spyOn(runtime.discord.client.channels, 'fetch').mockResolvedValue({
    isSendable: () => true,
    send,
  } as never);
  return { ...h, runtime, send, fetch, rcon: vi.mocked(runtime.manager.send) };
}

describe('killstreak Discord runtime reports', () => {
  it('routes first blood, custom milestones and ended streaks only to an enabled configured channel', async () => {
    const h = await killstreakRuntime((config) => {
      const source = config.servers[0]!;
      config.servers.push(
        {
          ...structuredClone(source),
          id: 'na_1',
          name: 'NA 1',
          logChannels: { killstreak: '100000000000000089' },
        },
        {
          ...structuredClone(source),
          id: 'disabled',
          killstreaks: { ...source.killstreaks, enabled: false },
        },
        { ...structuredClone(source), id: 'unconfigured', logChannels: {} },
      );
    });
    for (let i = 0; i < 5; i++) {
      h.runtime.manager.emit('killfeed', killstreakEvent());
      await nextTurn();
      await h.runtime.drain();
    }
    h.runtime.manager.emit('killfeed', killstreakEvent('eu_1', true));
    h.runtime.manager.emit('killfeed', killstreakEvent('disabled'));
    h.runtime.manager.emit('killfeed', killstreakEvent('unconfigured'));
    await nextTurn();
    await h.runtime.drain();
    h.runtime.manager.emit('killfeed', killstreakEvent('na_1'));
    await nextTurn();
    await h.runtime.drain();
    expect(h.send.mock.calls.map(([payload]) => payload.content)).toEqual([
      'EU 1: First blood: Alice!',
      'EU 1: Rampage Alice: 3',
      "EU 1: Bob ended Alice's 5 kill streak!",
      'NA 1: First blood: Alice!',
    ]);
    expect(h.fetch.mock.calls.map(([id]) => id)).toEqual([
      ...Array<string>(3).fill('100000000000000088'),
      '100000000000000089',
    ]);
    for (const [payload] of h.send.mock.calls)
      expect(payload.allowedMentions).toEqual({ parse: [] });
    expect(
      h.rcon.mock.calls.filter(([id, command]) => id === 'eu_1' && command.startsWith('say ')),
    ).toHaveLength(3);
  });

  it.each(['Discord', 'RCON'])(
    'keeps the other announcement path when %s fails',
    async (failed) => {
      const h = await killstreakRuntime();
      const error = new Error(`${failed} unavailable`);
      const logged = vi.spyOn(logger, 'error');
      if (failed === 'Discord') h.send.mockRejectedValue(error);
      else h.rcon.mockRejectedValue(error);
      h.runtime.manager.emit('killfeed', killstreakEvent());
      await nextTurn();
      await h.runtime.drain();
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.rcon).toHaveBeenCalledWith('eu_1', 'say First blood: Alice!');
      expect(logged).toHaveBeenCalledOnce();
      if (failed === 'Discord')
        expect(logged).toHaveBeenCalledWith(
          { err: error, service: 'killstreak report' },
          'Runtime event handler failed',
        );
      await expect(h.app.stop()).resolves.toBeUndefined();
    },
  );

  it('sends the next in-game announcement from the same kill while Discord is held', async () => {
    const h = await killstreakRuntime((config) => {
      config.killstreaks.messages = { '1': 'Kill {player}' };
    });
    for (let i = 0; i < 5; i++) {
      h.runtime.manager.emit('killfeed', killstreakEvent());
      await nextTurn();
      await h.runtime.drain();
    }
    let release!: () => void;
    h.send.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    try {
      h.runtime.manager.emit('killfeed', killstreakEvent('eu_1', true));
      await nextTurn();
      // Bob's milestone report is still pending. His next in-game line must not wait.
      expect(h.rcon.mock.calls.filter(([, command]) => command.startsWith('say '))).toEqual([
        ['eu_1', 'say Kill Alice'],
        ['eu_1', 'say Kill Bob'],
        ['eu_1', "say Bob ended Alice's 5 kill streak!"],
      ]);
      expect(h.send).toHaveBeenCalledWith({
        content: 'EU 1: Kill Bob',
        allowedMentions: { parse: [] },
      });
    } finally {
      release();
      await h.runtime.drain();
    }
  });

  it('escapes hostile player names and disables mentions through the runtime transport', async () => {
    const h = await killstreakRuntime();
    const event = killstreakEvent();
    event.event.killerName = '@everyone **x** <@123456789012345678>';
    h.runtime.manager.emit('killfeed', event);
    await nextTurn();
    await h.runtime.drain();
    expect(h.fetch).toHaveBeenCalledWith('100000000000000088');
    expect(h.send).toHaveBeenCalledExactlyOnceWith({
      content: 'EU 1: First blood: @\u200beveryone \\*\\*x\\*\\* <@\u200b123456789012345678>!',
      allowedMentions: { parse: [] },
    });
  });

  it('drains an accepted report before stopping Discord and stops new killfeed intake', async () => {
    const h = await killstreakRuntime((config) => {
      config.killstreaks.messages = { '2': 'Double {player}' };
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.send.mockReturnValue(held);
    try {
      h.runtime.manager.emit('killfeed', killstreakEvent());
      await nextTurn();
      expect(h.send).toHaveBeenCalledOnce();
      const stopping = h.app.stop();
      await nextTurn();
      h.runtime.manager.emit('killfeed', killstreakEvent());
      expect(h.runtime.manager.stop).not.toHaveBeenCalled();
      expect(h.runtime.killstreaks.findPlayer('eu_1', 'Alice')?.streak).toBe(1);
      release();
      await stopping;
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.order.indexOf('discord:stop')).toBeGreaterThan(h.order.indexOf('rcon:stop'));
    } finally {
      release();
    }
  });

  it('does not start a later report when an accepted event resumes during shutdown', async () => {
    const h = await killstreakRuntime((config) => {
      config.killstreaks.messages = { '1': 'Kill {player}' };
    });
    for (let i = 0; i < 5; i++) {
      h.runtime.manager.emit('killfeed', killstreakEvent());
      await nextTurn();
      await h.runtime.drain();
    }
    expect(h.send).toHaveBeenCalledOnce();
    let release!: () => void;
    h.rcon.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        release = () => resolve('OK');
      }),
    );
    try {
      // Hold the in-game milestone so the ended-streak continuation resumes after stop.
      h.runtime.manager.emit('killfeed', killstreakEvent('eu_1', true));
      await nextTurn();
      expect(h.send).toHaveBeenCalledTimes(2);
      const stopping = h.app.stop();
      await nextTurn();
      release();
      await stopping;
      await nextTurn();
      expect(h.send.mock.calls.map(([payload]) => payload.content)).toEqual([
        'EU 1: Kill Alice',
        'EU 1: Kill Bob',
      ]);
    } finally {
      release();
    }
  });

  it('honors the shutdown deadline for a hung report and rejects later killfeed work', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = await killstreakRuntime((config) => {
      config.killstreaks.messages = { '2': 'Double {player}' };
    });
    let release!: () => void;
    h.send.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    try {
      h.runtime.manager.emit('killfeed', killstreakEvent());
      await nextTurn();
      expect(h.send).toHaveBeenCalledOnce();
      const stopped = h.app.stop().then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(8001);
      expect(await stopped).toBeInstanceOf(AggregateError);
      expect(h.order).toContain('discord:stop');
      expect(h.order).toContain('db:stop');
      h.runtime.manager.emit('killfeed', killstreakEvent());
      release();
      await nextTurn();
      expect(h.send).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  });
});

describe('production composition with external I/O stubbed', () => {
  function setupAnnouncements() {
    let connected = false;
    const fixture = setup((runtime) => {
      const state = runtime.manager.getServerState('eu_1')!;
      vi.spyOn(runtime.manager, 'getServerState').mockImplementation((serverId) => ({
        ...state,
        serverId,
        connected,
      }));
      vi.spyOn(runtime.manager, 'send').mockResolvedValue('OK');
      vi.mocked(runtime.manager.start).mockImplementation(() => {
        fixture.order.push('rcon:start');
        setConnected(true);
        return Promise.resolve();
      });
    });
    function setConnected(value: boolean) {
      connected = value;
      const manager = fixture.app.services!.manager;
      manager.emit('stateChange', {
        serverId: 'eu_1',
        serverName: 'EU 1',
        connected: value,
        reconnected: value,
        reason: 'test',
        state: manager.getServerState('eu_1')!,
      });
    }
    fixture.config.servers[0]!.announcements = {
      enabled: true,
      intervalMinutes: 1,
      order: 'sequential',
      messages: ['config seed'],
      sendWhenEmpty: true,
      onJoin: 'Welcome {player}',
      onMatchStart: 'Match started',
    };
    fixture.config.servers[0]!.adminListSaving = false;
    return { ...fixture, setConnected };
  }

  it('loads announcements before connecting and shares live command edits with the scheduler', async () => {
    vi.useFakeTimers();
    const { app, config, setConnected } = setupAnnouncements();
    vi.mocked(MongoAnnouncementStore.prototype.getAll).mockResolvedValue(
      new Map([['eu_1', { serverId: 'eu_1', messages: ['saved message'], updatedAt: new Date() }]]),
    );
    const save = vi
      .spyOn(MongoAnnouncementStore.prototype, 'save')
      .mockImplementation((serverId, messages, updatedBy) =>
        Promise.resolve({ serverId, messages: [...messages], updatedBy, updatedAt: new Date() }),
      );
    await app.start();
    const runtime = app.services!;
    expect(MongoAnnouncementStore.prototype.getAll).toHaveBeenCalledWith(['eu_1']);
    expect(
      vi.mocked(MongoAnnouncementStore.prototype.getAll).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(runtime.manager.start).mock.invocationCallOrder[0]!);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runtime.manager.send).toHaveBeenLastCalledWith('eu_1', 'say saved message');
    const reply = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      reply,
      logger,
      server: config.servers[0],
      interaction: {
        user: { id: '100000000000000003' },
        options: { getString: (key: string) => (key === 'action' ? 'add' : 'live message') },
      },
    } as unknown as CommandContext;
    await runtime.discord.registry.get('announcements')!.execute(ctx);
    expect(save).toHaveBeenCalledWith(
      'eu_1',
      ['saved message', 'live message'],
      '100000000000000003',
    );
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runtime.manager.send).toHaveBeenLastCalledWith('eu_1', 'say live message');
    const sends = vi.mocked(runtime.manager.send).mock.calls.length;
    setConnected(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runtime.manager.send).toHaveBeenCalledTimes(sends);
    setConnected(true);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(runtime.manager.send).toHaveBeenCalledTimes(sends);
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.manager.send).toHaveBeenCalledTimes(sends + 1);
    await app.stop();
    await createAnnouncementsCommand().execute(ctx);
    expect(reply).toHaveBeenLastCalledWith('Announcements management is not available.');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('routes announcement join and match events only for enabled servers', async () => {
    vi.useFakeTimers();
    const { app, config } = setupAnnouncements();
    config.servers.push(
      {
        ...config.servers[0]!,
        id: 'disabled',
        announcements: { ...config.servers[0]!.announcements!, enabled: false },
      },
      { ...config.servers[0]!, id: 'unconfigured', announcements: undefined },
    );
    await app.start();
    const manager = app.services!.manager;
    for (const serverId of ['eu_1', 'disabled', 'unconfigured']) {
      manager.emit('login', {
        serverId,
        serverName: serverId,
        event: {
          type: 'login',
          action: 'in',
          playFabId: 'AABBCCDDEEFF0011',
          name: 'Player',
          timestamp: null,
          raw: '',
        },
        player: {
          playFabId: 'AABBCCDDEEFF0011',
          name: 'Player',
          ping: 10,
          team: 'Team 1',
          joinedAt: new Date(),
        },
      });
      manager.emit('matchstate', {
        serverId,
        serverName: serverId,
        previousState: 'waiting_to_start',
        event: { type: 'match_state', state: 'in_progress', rawState: 'InProgress', raw: '' },
      });
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(
      vi.mocked(manager.send).mock.calls.filter(([, command]) => command.startsWith('say ')),
    ).toEqual([
      ['eu_1', 'say Welcome Player'],
      ['eu_1', 'say Match started'],
      ['eu_1', 'say config seed'],
    ]);
    await app.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])(
    'drains announcement sends before dependencies close, bounded=%s',
    async (bounded) => {
      vi.useFakeTimers();
      const { app, deps, setConnected } = setupAnnouncements();
      await app.start();
      const manager = app.services!.manager;
      let release!: (value: string) => void;
      vi.mocked(manager.send).mockReturnValue(
        new Promise<string>((resolve) => {
          release = resolve;
        }),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(manager.send).toHaveBeenCalledOnce();
      const stopping = app.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(manager.stop).not.toHaveBeenCalled();
      expect(deps.disconnect).not.toHaveBeenCalled();
      setConnected(false);
      setConnected(true);
      if (bounded) {
        await vi.advanceTimersByTimeAsync(2999);
        expect(manager.stop).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      } else {
        release('OK');
      }
      await stopping;
      expect(manager.stop).toHaveBeenCalledOnce();
      expect(deps.disconnect).toHaveBeenCalledOnce();
      if (bounded) release('OK');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(manager.send).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('cleans announcement hooks and avoids RCON startup when the persisted list cannot load', async () => {
    const { app, deps } = setupAnnouncements();
    vi.mocked(MongoAnnouncementStore.prototype.getAll).mockRejectedValue(
      new Error('store unavailable'),
    );
    await expect(app.start()).rejects.toThrow('store unavailable');
    expect(app.services!.manager.start).not.toHaveBeenCalled();
    expect(deps.disconnect).toHaveBeenCalledOnce();
    const reply = vi.fn().mockResolvedValue(undefined);
    await createAnnouncementsCommand().execute({ reply } as unknown as CommandContext);
    expect(reply).toHaveBeenCalledWith('Announcements management is not available.');
  });

  it('skips the announcement startup read when all servers are off but loads saved lists for commands', async () => {
    const { app, config } = setup();
    config.servers.push({
      ...config.servers[0]!,
      id: 'disabled',
      announcements: {
        enabled: false,
        intervalMinutes: 1,
        order: 'sequential',
        messages: ['config seed'],
        sendWhenEmpty: false,
      },
    });
    vi.mocked(MongoAnnouncementStore.prototype.getAll).mockRejectedValue(
      new Error('bulk read unavailable'),
    );
    const get = vi.spyOn(MongoAnnouncementStore.prototype, 'get').mockResolvedValue({
      serverId: 'disabled',
      messages: ['saved message'],
      updatedAt: new Date(),
    });
    const save = vi
      .spyOn(MongoAnnouncementStore.prototype, 'save')
      .mockImplementation((serverId, messages, updatedBy) =>
        Promise.resolve({ serverId, messages: [...messages], updatedBy, updatedAt: new Date() }),
      );
    await app.start();
    expect(MongoAnnouncementStore.prototype.getAll).not.toHaveBeenCalled();
    expect(app.services!.announcements.start).not.toHaveBeenCalled();
    const reply = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      reply,
      logger,
      server: config.servers[1],
      interaction: {
        user: { id: '100000000000000003' },
        options: { getString: (key: string) => (key === 'action' ? 'add' : 'new message') },
      },
    } as unknown as CommandContext;
    await app.services!.discord.registry.get('announcements')!.execute(ctx);
    expect(get).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith('disabled');
    expect(save).toHaveBeenCalledWith(
      'disabled',
      ['saved message', 'new message'],
      '100000000000000003',
    );
    await app.stop();
    await createAnnouncementsCommand().execute(ctx);
    expect(reply).toHaveBeenLastCalledWith('Announcements management is not available.');
  });

  it('shares live AutoMod word edits and clears the command hook on shutdown', async () => {
    const words = new Set<string>();
    const { app } = setup();
    vi.mocked(MongoWordListStore.prototype.list).mockImplementation(() =>
      Promise.resolve([...words]),
    );
    vi.spyOn(MongoWordListStore.prototype, 'add').mockImplementation((word) => {
      const had = words.has(word);
      words.add(word);
      return Promise.resolve(!had);
    });
    vi.spyOn(MongoWordListStore.prototype, 'remove').mockImplementation((word) =>
      Promise.resolve(words.delete(word)),
    );
    await app.start();
    const runtime = app.services!;
    const reply = vi.fn().mockResolvedValue(undefined);
    let action = 'add';
    const ctx = {
      reply,
      logger,
      interaction: {
        user: { id: '100000000000000003' },
        options: {
          getSubcommand: () => action,
          getString: () => 'badword',
        },
      },
    } as unknown as CommandContext;
    const command = runtime.discord.registry.get('automod')!;
    expect(runtime.automod.check('badword')).toEqual([]);
    await command.execute(ctx);
    expect(runtime.automod.check('badword')).toEqual(['badword']);
    action = 'remove';
    await command.execute(ctx);
    expect(runtime.automod.check('badword')).toEqual([]);
    await app.stop();
    await createAutoModCommand().execute(ctx);
    expect(reply).toHaveBeenLastCalledWith('AutoMod management is not available.');
  });

  it('escapes masked links in AutoMod alert names and failure details', async () => {
    vi.spyOn(MongoInfractionStore.prototype, 'countActive').mockResolvedValue(0);
    vi.spyOn(MongoInfractionStore.prototype, 'record').mockResolvedValue();
    const { app, config } = setup();
    config.servers[0]!.automod = true;
    config.servers[0]!.logChannels.automod = '100000000000000004';
    config.automod.adminsBypass = false;
    config.automod.thresholds = [{ at: 1, action: 'message' }];
    vi.mocked(MongoWordListStore.prototype.list).mockResolvedValue(['badword']);
    await app.start();
    const runtime = app.services!;
    const send = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(runtime.discord.client.channels, 'fetch').mockResolvedValue({
      isSendable: () => true,
      send,
    } as never);
    const link = '[Free Nitro](https://evil.example)';
    vi.spyOn(runtime.manager, 'send').mockRejectedValue(new Error(link));
    runtime.manager.emit('chat', {
      serverId: 'eu_1',
      serverName: 'EU 1',
      event: {
        type: 'chat',
        playFabId: 'AABBCCDDEEFF0011',
        name: link,
        message: 'badword',
        channel: 'ALL',
        raw: '',
      },
    });
    await runtime.automod.flush();
    expect(send).toHaveBeenCalledOnce();
    const payload = send.mock.calls[0]![0] as { content: string; allowedMentions: object };
    expect(payload.content.match(/Free Nitro/g)).toHaveLength(2);
    expect(payload.content).not.toContain(link);
    expect(payload.content).not.toContain('](');
    expect(payload.allowedMentions).toEqual({ parse: [] });
  });

  it('drains an in-flight warning before closing RCON and MongoDB', async () => {
    vi.spyOn(PunishmentService.prototype, 'recordPunishment').mockResolvedValue({} as never);
    vi.spyOn(MongoWarnStore.prototype, 'countActive').mockResolvedValue(0);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(MongoWarnStore.prototype, 'add').mockReturnValue(pending);
    const { app, config, deps } = setup();
    config.warns.thresholds = [];
    await app.start();
    const warning = app.services!.warns.warn({
      serverId: 'eu_1',
      playerId: 'AABBCCDDEEFF0011',
      playerName: 'Player',
      admin: { source: 'discord', name: 'Admin', discordId: '100000000000000003' },
    });
    const stopping = app.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(deps.disconnect).not.toHaveBeenCalled();
    expect(app.services!.manager.stop).not.toHaveBeenCalled();
    const reply = vi.fn().mockResolvedValue(undefined);
    await app
      .services!.discord.registry.get('warn')!
      .execute({ reply } as unknown as CommandContext);
    expect(reply).toHaveBeenCalledWith('The bot is stopping; try again after it restarts.');
    expect(MongoWarnStore.prototype.add).toHaveBeenCalledOnce();
    release();
    await Promise.all([warning, stopping]);
    expect(deps.disconnect).toHaveBeenCalledOnce();
  });
  it('lets a pending Discord RCON command finish and audit before stopping its connection', async () => {
    const { app, config, order } = setup();
    config.servers[0]!.logChannels.audit = '100000000000000004';
    await app.start();
    const runtime = app.services!;
    let release!: (reply: string) => void;
    const sent = new Promise<string>((resolve) => {
      release = resolve;
    });
    vi.spyOn(runtime.manager, 'send').mockReturnValue(sent);
    vi.spyOn(runtime.discord.client.rest, 'post').mockImplementation(() => {
      order.push('audit');
      return Promise.resolve({});
    });
    const reply = vi.fn().mockResolvedValue(undefined);
    const command = runtime.discord.registry.get('say')!.execute({
      server: config.servers[0],
      config,
      logger,
      reply,
      interaction: {
        user: { id: '100000000000000003', username: 'Admin' },
        options: { getString: () => 'Hello' },
      },
    } as unknown as CommandContext);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const stopping = app.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.manager.stop).not.toHaveBeenCalled();
    expect(runtime.manager.listenerCount('punishment')).toBeGreaterThan(0);
    release('OK');
    await Promise.all([command, stopping]);
    expect(order.indexOf('audit')).toBeLessThan(order.indexOf('rcon:stop'));
    expect(reply).toHaveBeenCalledWith(expect.stringContaining('Done: said'));
  });

  it('tracks in-game work and rejects new command intake during shutdown', async () => {
    const { app } = setup();
    await app.start();
    const runtime = app.services!;
    const stopMapVote = vi.spyOn(runtime.mapvote, 'stop');
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handle = vi.spyOn(runtime.router, 'handleChatEvent').mockImplementation(async () => {
      await pending;
      return { status: 'handled', serverId: 'eu_1' };
    });
    const chat = {
      serverId: 'eu_1',
      serverName: 'EU 1',
      event: {
        type: 'chat' as const,
        playFabId: 'AABBCCDDEEFF0011',
        name: 'Player',
        channel: 'ALL',
        message: '!timeleft',
        raw: '',
      },
    };
    runtime.manager.emit('chat', chat);
    const stopping = app.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopMapVote).toHaveBeenCalledOnce();
    runtime.manager.emit('chat', chat);
    expect(handle).toHaveBeenCalledOnce();
    expect(runtime.manager.stop).not.toHaveBeenCalled();
    release();
    await stopping;
  });

  it('continues cleanup after a command never settles', async () => {
    const { app, deps } = setup();
    await app.start();
    const runtime = app.services!;
    vi.useFakeTimers();
    vi.spyOn(runtime.automod, 'listWords').mockReturnValue(new Promise(() => {}));
    void runtime.discord.registry.get('automod')!.execute({
      logger,
      reply: vi.fn().mockResolvedValue(undefined),
      interaction: { options: { getSubcommand: () => 'list', getInteger: () => null } },
    } as unknown as CommandContext);
    const stopped = expect(app.stop()).rejects.toThrow('Application cleanup failed');
    await vi.advanceTimersByTimeAsync(4001);
    await stopped;
    expect(runtime.manager.stop).toHaveBeenCalledOnce();
    expect(runtime.policy.flushNotifications).toHaveBeenCalled();
    expect(deps.disconnect).toHaveBeenCalledOnce();
    expect(getDefaultInfoServerManager()).toBeUndefined();
  });

  it('bounds the remaining cleanup when a service stop never settles', async () => {
    const { app, deps } = setup();
    await app.start();
    const runtime = app.services!;
    vi.useFakeTimers();
    vi.spyOn(runtime.status, 'stop').mockReturnValue(new Promise(() => {}));
    const stopped = expect(app.stop()).rejects.toThrow('Application cleanup failed');
    await vi.advanceTimersByTimeAsync(8001);
    await stopped;
    expect(runtime.manager.stop).toHaveBeenCalledOnce();
    expect(deps.disconnect).toHaveBeenCalledOnce();
    expect(getDefaultInfoServerManager()).toBeUndefined();
  });

  it('finishes a punishment broadcast received during RCON teardown before closing MongoDB', async () => {
    const { app, deps } = setup();
    await app.start();
    const runtime = app.services!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(runtime.punishments.handlePunishmentBroadcast).mockImplementation(async () => {
      await pending;
      return { suppressed: true };
    });
    vi.mocked(runtime.manager.stop).mockImplementation(() => {
      runtime.manager.emit('punishment', {
        serverId: 'eu_1',
        serverName: 'EU 1',
        event: {
          type: 'punishment',
          action: 'kick',
          adminId: 'RCON',
          adminName: 'RCON',
          targetId: 'AABBCCDDEEFF0011',
          targetName: 'Player',
          durationMinutes: null,
          reason: null,
          raw: 'test',
        },
      });
      return Promise.resolve();
    });
    const stopping = app.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.punishments.handlePunishmentBroadcast).toHaveBeenCalledOnce();
    expect(deps.disconnect).not.toHaveBeenCalled();
    release();
    await stopping;
    expect(deps.disconnect).toHaveBeenCalledOnce();
  });

  it('drains an AutoMod punishment while preventing new AutoMod work during shutdown', async () => {
    vi.spyOn(MongoInfractionStore.prototype, 'countActive').mockResolvedValue(0);
    vi.spyOn(MongoInfractionStore.prototype, 'record').mockResolvedValue();
    const record = vi
      .spyOn(PunishmentService.prototype, 'recordPunishment')
      .mockResolvedValue({} as never);
    const { app, config } = setup();
    config.servers[0]!.automod = true;
    config.servers[0]!.rcon.punishmentActor = { name: 'RCON' };
    config.automod.adminsBypass = false;
    config.automod.thresholds = [{ at: 1, action: 'kick' }];
    vi.mocked(MongoWordListStore.prototype.list).mockResolvedValue(['badword']);
    await app.start();
    const runtime = app.services!;
    let release!: (reply: string) => void;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const send = vi.spyOn(runtime.manager, 'send').mockReturnValue(pending);
    const chat = {
      serverId: 'eu_1',
      serverName: 'EU 1',
      event: {
        type: 'chat' as const,
        playFabId: 'AABBCCDDEEFF0011',
        name: 'Player',
        channel: 'ALL',
        message: 'badword',
        raw: '',
      },
    };
    runtime.manager.emit('chat', chat);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(send).toHaveBeenCalledOnce();
    const stopping = app.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    runtime.manager.emit('chat', chat);
    expect(runtime.manager.stop).not.toHaveBeenCalled();
    release('Command processed successfully.');
    await stopping;
    expect(send).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledOnce();
  });
  it('dispatches registered warnings and AutoMod through the shared punishment service', async () => {
    const record = vi
      .spyOn(PunishmentService.prototype, 'recordPunishment')
      .mockResolvedValue({} as never);
    vi.spyOn(MongoWarnStore.prototype, 'countActive').mockResolvedValue(0);
    vi.spyOn(MongoWarnStore.prototype, 'add').mockResolvedValue();
    vi.spyOn(MongoInfractionStore.prototype, 'countActive').mockResolvedValue(0);
    vi.spyOn(MongoInfractionStore.prototype, 'record').mockResolvedValue();
    const { app, config } = setup();
    config.warns.thresholds = [];
    config.servers[0]!.automod = true;
    config.servers[0]!.rcon.punishmentActor = { name: 'Verified RCON' };
    config.automod.thresholds = [{ at: 1, action: 'kick' }];
    config.automod.adminsBypass = false;
    vi.mocked(MongoWordListStore.prototype.list).mockResolvedValue(['badword']);
    await app.start();
    const runtime = app.services!;
    const id = 'AABBCCDDEEFF0011';
    const reply = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      server: config.servers[0],
      config,
      logger,
      reply,
      interaction: {
        user: { id: '100000000000000003', username: 'Admin' },
        options: { getString: (name: string) => (name === 'player' ? id : null) },
      },
    } as unknown as CommandContext;
    await runtime.discord.registry.get('warn')!.execute(ctx);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warn', suppressReport: true }),
    );
    vi.spyOn(runtime.manager, 'isLiveAdmin').mockReturnValue(false);
    const send = vi
      .spyOn(runtime.manager, 'send')
      .mockResolvedValue('Command processed successfully.');
    const echo = vi.spyOn(runtime.punishments, 'registerExpectedEcho');
    runtime.manager.emit('chat', {
      serverId: 'eu_1',
      serverName: 'EU 1',
      event: {
        type: 'chat',
        playFabId: id,
        name: 'Player',
        channel: 'ALL',
        message: 'badword',
        raw: 'test',
      },
    });
    await runtime.automod.flush();
    expect(send).toHaveBeenCalledWith('eu_1', expect.stringContaining(`kick ${id}`), undefined);
    expect(echo).toHaveBeenCalledWith(
      expect.objectContaining({ admin: { source: 'console', name: 'Verified RCON' } }),
    );
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'kick', admin: { source: 'automod', name: 'AutoMod' } }),
    );
    expect(runtime.discord.registry.get('adminactions')).toBeDefined();
    await app.stop();
    const count = record.mock.calls.length;
    await runtime.discord.registry.get('warn')!.execute(ctx);
    expect(reply).toHaveBeenLastCalledWith('The bot is stopping; try again after it restarts.');
    expect(record).toHaveBeenCalledTimes(count);
  });

  it('cancels the admin-guard bot note with the echo when a dispatch fails (#149)', async () => {
    vi.spyOn(MongoInfractionStore.prototype, 'countActive').mockResolvedValue(0);
    vi.spyOn(MongoInfractionStore.prototype, 'record').mockResolvedValue();
    const { app, config } = setup();
    config.servers[0]!.automod = true;
    config.servers[0]!.rcon.punishmentActor = { name: 'Verified RCON' };
    config.automod.thresholds = [{ at: 1, action: 'kick' }];
    config.automod.adminsBypass = false;
    vi.mocked(MongoWordListStore.prototype.list).mockResolvedValue(['badword']);
    await app.start();
    const runtime = app.services!;
    const id = 'AABBCCDDEEFF0011';
    vi.spyOn(runtime.manager, 'isLiveAdmin').mockReturnValue(false);
    vi.spyOn(runtime.manager, 'send').mockRejectedValue(new Error('connection reset'));
    const cancelEcho = vi.fn();
    vi.spyOn(runtime.punishments, 'registerExpectedEcho').mockReturnValue(cancelEcho);
    const cancelNote = vi.fn();
    const note = vi.spyOn(runtime.guard, 'noteBotPunishment').mockReturnValue(cancelNote);
    runtime.manager.emit('chat', {
      serverId: 'eu_1',
      serverName: 'EU 1',
      event: {
        type: 'chat',
        playFabId: id,
        name: 'Player',
        channel: 'ALL',
        message: 'badword',
        raw: 'test',
      },
    });
    await runtime.automod.flush();
    expect(note).toHaveBeenCalledWith('eu_1', { action: 'kick', targetId: id });
    expect(cancelEcho).toHaveBeenCalledOnce();
    expect(cancelNote).toHaveBeenCalledOnce();
    await app.stop();
  });

  it('connects the registered Discord ban command to the shared policy before sending', async () => {
    const { app, config } = setup();
    await app.start();
    const runtime = app.services!;
    const policy = vi
      .spyOn(runtime.policy, 'authorize')
      .mockResolvedValue({ allowed: false, message: 'Limit reached', barriers: [] });
    const send = vi.spyOn(runtime.manager, 'send');
    const reply = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      server: config.servers[0],
      config,
      logger,
      reply,
      interaction: {
        user: { id: '100000000000000003', username: 'Admin' },
        options: {
          getString: (name: string) => (name === 'player' ? 'AABBCCDDEEFF0011' : null),
          getInteger: () => 60,
        },
      },
    } as unknown as CommandContext;
    await runtime.discord.registry.get('ban')!.execute(ctx);
    expect(policy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'ban',
        durationMinutes: 60,
        serverIds: ['eu_1'],
        idempotencyKey: expect.any(String) as unknown,
      }),
    );
    expect(send).not.toHaveBeenCalled();
    expect(reply).toHaveBeenLastCalledWith({ content: 'Limit reached', components: [] });
  });
  it('serves /lookupplayer from the runtime PlayFab service and clears it on shutdown', async () => {
    const { app, config } = setup();
    await app.start();
    const runtime = app.services!;
    const lookupPlayer = vi.spyOn(runtime.playfab, 'lookupPlayer').mockResolvedValue(null);
    const reply = vi.fn().mockResolvedValue(undefined);
    const role = '100000000000000009';
    const ctx = {
      config: {
        ...config,
        discord: {
          ...config.discord,
          roles: [{ name: 'Owner', ids: [role], commands: ['*'], receiveMentions: false }],
        },
      },
      logger,
      reply,
      interaction: {
        user: { id: '100000000000000003' },
        member: { roles: [role] },
        options: { getString: (name: string) => (name === 'player' ? 'AABBCCDDEEFF0011' : null) },
      },
    } as unknown as CommandContext;
    await runtime.discord.registry.get('lookupplayer')!.execute(ctx);
    expect(lookupPlayer).toHaveBeenCalledWith('AABBCCDDEEFF0011');
    expect(reply).toHaveBeenLastCalledWith('Player not found in PlayFab.');
    await app.stop();
    await commandHooks.lookupPlayerCommand.execute(ctx);
    expect(reply).toHaveBeenLastCalledWith('Player lookup is not available.');
    expect(lookupPlayer).toHaveBeenCalledOnce();
  });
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

  describe('admin activity events during startup recovery (#125)', () => {
    const onlineId = '1122334455667788';
    const offlineId = 'AABBCCDDEEFF0011';
    // Recovery splits rows at UTC midnight, so these cases must not depend on the real clock (#195).
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
    });

    function openRow(playFabId: string, startedAt: Date) {
      return {
        playFabId,
        adminName: playFabId === onlineId ? 'Admin' : 'Gone',
        serverId: 'eu_1',
        startedAt,
        date: startedAt.toISOString().slice(0, 10),
        durationSeconds: 0,
      };
    }

    type LiveEvents = Record<
      'disconnect' | 'reconnect' | 'login' | 'logout' | 'adminAdded',
      () => void
    >;

    /**
     * Real tracker and an in-memory store. `onFirstWrite` runs inside the first store write
     * recovery makes, i.e. while `recoverOpenSessions()` is still in progress; recovery
     * resumes only after the event's handler has finished.
     */
    function setupRecovery(
      rows: ReturnType<typeof openRow>[],
      onFirstWrite: (live: LiveEvents) => void,
      initial: { connected?: boolean; online?: boolean; admin?: boolean } = {},
    ) {
      const store = createInMemoryAdminActivityStore(rows);
      vi.spyOn(adminStores, 'createMongoAdminActivityStore').mockReturnValue(store);
      const disconnectedAt = new Date();
      let connected = initial.connected ?? true;
      let online = initial.online ?? true;
      let admin = initial.admin ?? true;
      const player = {
        playFabId: onlineId,
        name: 'Admin',
        ping: null,
        team: null,
        joinedAt: rows[0]!.startedAt,
      };
      const { app } = setup((runtime) => {
        vi.mocked(runtime.admins.recoverOpenSessions).mockRestore();
        vi.mocked(runtime.admins.activity.reconcileServer).mockRestore();
        vi.mocked(runtime.admins.stop).mockRestore();
        const { manager } = runtime;
        const server = manager.getServer('eu_1')!;
        vi.spyOn(server, 'isConnected', 'get').mockImplementation(() => connected);
        vi.spyOn(server, 'refreshState').mockResolvedValue(undefined);
        vi.spyOn(server, 'getOnlinePlayer').mockImplementation((id) =>
          connected && online && id.toUpperCase() === onlineId ? player : undefined,
        );
        vi.spyOn(server, 'getOnlinePlayers').mockImplementation(() =>
          connected && online ? [player] : [],
        );
        vi.spyOn(manager, 'isLiveAdmin').mockImplementation((_, id) =>
          connected ? admin && id.toUpperCase() === onlineId : null,
        );
        vi.spyOn(manager, 'refreshServer').mockResolvedValue(undefined);
        vi.spyOn(manager, 'getServerState').mockImplementation(() => ({
          ...server.getState(),
          lastDisconnectedAt: connected ? null : disconnectedAt,
        }));
        const base = { serverId: 'eu_1', serverName: 'EU 1' };
        const loginEvent = (action: 'in' | 'out') => ({
          type: 'login' as const,
          action,
          playFabId: onlineId,
          name: 'Admin',
          timestamp: null,
          raw: `Login: Admin (${onlineId}) logged ${action}`,
        });
        const live: LiveEvents = {
          disconnect() {
            connected = false;
            manager.emit('stateChange', {
              ...base,
              connected: false,
              reason: 'socket closed',
              reconnected: false,
              state: { ...server.getState(), lastDisconnectedAt: disconnectedAt },
            });
          },
          reconnect() {
            connected = true;
            manager.emit('stateChange', {
              ...base,
              connected: true,
              reconnected: true,
              state: server.getState(),
            });
          },
          login() {
            online = true;
            manager.emit('login', { ...base, event: loginEvent('in'), player });
          },
          logout() {
            online = false;
            manager.emit('logout', { ...base, event: loginEvent('out'), player });
          },
          adminAdded() {
            admin = true;
            manager.emit('adminListDiff', {
              ...base,
              added: [onlineId],
              removed: [],
              current: new Set([onlineId]),
              previous: new Set(),
            });
          },
        };
        const save = store.saveActivitySegment.bind(store);
        let fired = false;
        vi.spyOn(store, 'saveActivitySegment').mockImplementation(async (record) => {
          if (!fired) {
            fired = true;
            onFirstWrite(live);
            // Let the event handler's own store writes finish before recovery continues.
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          await save(record);
        });
      });
      return { app, store, disconnectedAt };
    }

    /** The admin's persisted rows, in time order, must not overlap (no double-counted time). */
    async function expectNoOverlap(store: ReturnType<typeof createInMemoryAdminActivityStore>) {
      const rows = (await store.findActivityInRange('0000-00-00', '9999-99-99', 'eu_1'))
        .filter((row) => row.playFabId === onlineId)
        .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
      for (let i = 1; i < rows.length; i += 1) {
        expect(rows[i - 1]!.endedAt!.getTime()).toBeLessThanOrEqual(rows[i]!.startedAt.getTime());
      }
      return rows;
    }

    it.each([
      [
        'at midday',
        '2026-12-18T12:00:00Z',
        [['2026-12-18T11:59:00.000Z', '2026-12-18T12:00:00.000Z']],
      ],
      // The session started at 23:59:16, so recovery splits it at midnight (#195).
      [
        '16 s after UTC midnight',
        '2026-12-18T00:00:16Z',
        [
          ['2026-12-17T23:59:16.000Z', '2026-12-18T00:00:00.000Z'],
          ['2026-12-18T00:00:00.000Z', '2026-12-18T00:00:16.000Z'],
        ],
      ],
    ])(
      'closes a recovered session when its server disconnects mid-recovery %s',
      async (_, now, segments) => {
        vi.setSystemTime(new Date(now));
        const startedAt = new Date(Date.now() - 60_000);
        const { app, store, disconnectedAt } = setupRecovery(
          // The online admin is recovered first; closing the stale row gives the disconnect a window.
          [openRow(onlineId, startedAt), openRow(offlineId, startedAt)],
          (live) => live.disconnect(),
        );
        // Move past the disconnect so a session stamped with "now" instead of it fails.
        vi.setSystemTime(disconnectedAt.getTime() + 5_000);
        await app.start();
        const tracker = app.services!.admins.activity;
        expect(tracker.getActiveSessions()).toEqual([]);
        expect(await store.findOpenActivity()).toEqual([]);
        const rows = await expectNoOverlap(store);
        expect(rows.at(-1)!.endedAt).toEqual(disconnectedAt);
        expect(
          rows.map((row) => [row.startedAt.toISOString(), row.endedAt!.toISOString()]),
        ).toEqual(segments);
      },
    );

    it('closes a recovered session when the admin logs out mid-recovery', async () => {
      const startedAt = new Date(Date.now() - 60_000);
      const { app, store } = setupRecovery(
        [openRow(onlineId, startedAt), openRow(offlineId, startedAt)],
        (live) => live.logout(),
      );
      await app.start();
      expect(app.services!.admins.activity.getActiveSessions()).toEqual([]);
      expect(await store.findOpenActivity()).toEqual([]);
    });

    it('does not let a midnight rollover reopen a session closed by a mid-recovery disconnect', async () => {
      // Started before the previous UTC midnight, so recovery splits the row before continuing it.
      const startedAt = new Date(Date.now() - 26 * 60 * 60 * 1000);
      const { app, store, disconnectedAt } = setupRecovery([openRow(onlineId, startedAt)], (live) =>
        live.disconnect(),
      );
      // Move past the disconnect so a session stamped with "now" instead of it fails.
      vi.setSystemTime(disconnectedAt.getTime() + 5_000);
      await app.start();
      expect(app.services!.admins.activity.getActiveSessions()).toEqual([]);
      expect(await store.findOpenActivity()).toEqual([]);
      // Recorded time is exactly startedAt -> disconnect, split at midnight, never counted twice.
      const rows = await expectNoOverlap(store);
      expect(rows[0]!.startedAt).toEqual(startedAt);
      expect(rows.at(-1)!.endedAt).toEqual(disconnectedAt);
      for (let i = 1; i < rows.length; i += 1) {
        expect(rows[i]!.startedAt).toEqual(rows[i - 1]!.endedAt);
      }
      const total = rows.reduce((sum, row) => sum + row.durationSeconds, 0);
      const expected = Math.floor((disconnectedAt.getTime() - startedAt.getTime()) / 1000);
      expect(total).toBeLessThanOrEqual(expected);
      expect(total).toBeGreaterThanOrEqual(expected - rows.length);
    });

    it.each([
      ['a login', 'login', { online: false }],
      ['an admin-list addition', 'adminAdded', { admin: false }],
      ['a reconnect', 'reconnect', { connected: false }],
    ] as const)(
      'leaves no persisted row open when %s starts a live session mid-recovery',
      async (_, event, initial) => {
        const { app, store } = setupRecovery(
          // Closing the stale row first gives the live event a window before the admin's row.
          [
            openRow(offlineId, new Date(Date.now() - 60_000)),
            openRow(onlineId, new Date(Date.now() - 3 * 60 * 60 * 1000)),
          ],
          (live) => live[event](),
          initial,
        );
        await app.start();
        const tracker = app.services!.admins.activity;
        expect(tracker.getActiveSessions()).toMatchObject([{ playFabId: onlineId }]);
        await tracker.endSession({ serverId: 'eu_1', playFabId: onlineId });
        await app.stop();
        expect(await store.findOpenActivity()).toEqual([]);
        await expectNoOverlap(store);
      },
    );
  });

  it('detaches the admin-activity listeners when startup recovery fails', async () => {
    const names = ['login', 'logout', 'adminListDiff', 'stateChange'] as const;
    let attachedBeforeRecovery = false;
    const { app } = setup((runtime) => {
      const attach = vi.spyOn(runtime.admins.activity, 'attachServerManager');
      vi.mocked(runtime.admins.recoverOpenSessions).mockImplementation(() => {
        attachedBeforeRecovery = attach.mock.calls.length === 1;
        return Promise.reject(new Error('recovery failed'));
      });
    });
    await expect(app.start()).rejects.toThrow('recovery failed');
    expect(attachedBeforeRecovery).toBe(true);
    const { manager } = app.services!;
    for (const name of names) expect(manager.listenerCount(name)).toBe(0);
  });

  it('keeps startup working and disables teleport when teleport store initialization fails on bad legacy data', async () => {
    const { app, discordStart, deps } = setup((runtime) => {
      vi.mocked(runtime.teleportStore.initialize).mockRejectedValue(
        Object.assign(new Error('E11000 duplicate key on lookupKeys'), { code: 11000 }),
      );
    });
    await expect(app.start()).resolves.toBeUndefined();
    const runtime = app.services!;
    expect(discordStart).toHaveBeenCalledOnce();
    expect(runtime.manager.start).toHaveBeenCalledOnce();
    expect(deps.disconnect).not.toHaveBeenCalled();
    expect(runtime.teleport.isDisabled()).toBe(true);
    expect(runtime.teleport.isEnabledOnServer('eu_1')).toBe(false);
    await app.stop();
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

  it('cancels a reservation when the game explicitly rejects admin dispatch', async () => {
    const { app } = setup();
    await app.start();
    const { guard, admins, manager } = app.services!;
    const id = 'AABBCCDDEEFF0011';
    guard.setExpectedAdminList('eu_1', []);
    vi.spyOn(manager, 'send').mockResolvedValue('permission denied');
    await admins.manager.send('eu_1', `addadmin ${id}`);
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
  });

  // #184: once the packet reached the socket, a lost or empty/unrecognized reply is an unknown
  // outcome. The game may have applied the change, so the approval must survive until a poll
  // settles it.
  it.each([
    ['throws after dispatch', () => Promise.reject(new Error('RCON command timed out'))],
    ['returns an empty reply', () => Promise.resolve('')],
    ['returns an unrecognized reply', () => Promise.resolve('Processing')],
  ] as const)('keeps a reservation when admin dispatch %s', async (_label, reply) => {
    const { app } = setup();
    await app.start();
    const { guard, admins, manager } = app.services!;
    const id = 'AABBCCDDEEFF0011';
    guard.setExpectedAdminList('eu_1', []);
    vi.spyOn(manager, 'send').mockImplementation((_serverId, _command, options) => {
      options?.onDispatched?.();
      return reply();
    });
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
    expect(guard.getExpectedAdminList('eu_1')).toEqual(new Set([id]));
  });

  it.each(['remove', 'add'] as const)(
    'does not roll back a timed-out %s that applied in game (#184)',
    async (action) => {
      const { app, config } = setup();
      config.adminListSaving.rollbackAdmins = true;
      await app.start();
      const { guard, admins, manager } = app.services!;
      const id = 'AABBCCDDEEFF0011';
      const before = new Set<string>(action === 'remove' ? [id] : []);
      const after = new Set<string>(action === 'remove' ? [] : [id]);
      guard.setExpectedAdminList('eu_1', before);
      vi.spyOn(manager.getServer('eu_1')!, 'isConnected', 'get').mockReturnValue(true);
      const sent: string[] = [];
      vi.spyOn(manager, 'send').mockImplementation((_serverId, command, options) => {
        sent.push(command);
        options?.onDispatched?.();
        // The game applies the change but the RCON reply is lost (transport timeout).
        if (/^(addadmin|removeadmin) /.test(command)) {
          return Promise.reject(new RconTimeoutError('RCON command timed out'));
        }
        return Promise.resolve('OK');
      });
      const state = { connected: true, adminsKnown: true, admins: new Set(before) };
      vi.spyOn(manager, 'getServerState').mockImplementation(
        () => state as unknown as ReturnType<typeof manager.getServerState>,
      );
      const alerts = vi.spyOn(app.services!.discord.client.channels, 'fetch');
      const command = `${action === 'add' ? 'addadmin' : 'removeadmin'} ${id}`;
      const result =
        action === 'remove'
          ? await admins.removeAdmin('eu_1', { playFabId: id })
          : await admins.addAdmin('eu_1', { playFabId: id });
      expect(result.ok).toBe(false);
      state.admins = new Set(after); // the change really applied in game
      // The next authoritative adminlist poll shows the applied change.
      manager.emit('adminListDiff', {
        serverId: 'eu_1',
        serverName: 'EU 1',
        previous: before,
        current: after,
        added: action === 'add' ? [id] : [],
        removed: action === 'remove' ? [id] : [],
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      expect(sent).toEqual([command]); // no AdminGuard inverse rollback
      expect(alerts).not.toHaveBeenCalled(); // no false "unauthorized" alert
      expect(guard.getExpectedAdminList('eu_1')).toEqual(after);
    },
  );

  // #184 review: a send that provably never reached the socket cannot have applied, so its
  // approval must be withdrawn and must not authorize a later unrelated change to that admin.
  describe('withdraws the approval when an admin command is never dispatched', () => {
    const id = 'AABBCCDDEEFF0011';

    async function startHoldingRcon(options: { commandTimeoutMs: number; maxQueue: number }) {
      const received: string[] = [];
      const sockets = new Set<Socket>();
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        const decoder = new PacketDecoder();
        socket.on('data', (chunk: Buffer) => {
          for (const packet of decoder.push(chunk)) {
            if (packet.type === PacketType.Auth) {
              socket.write(encodePacket(packet.id, PacketType.AuthResponse, ''));
            } else if (packet.type === PacketType.ExecCommand) {
              received.push(packet.body.toString('utf8')); // never replies: holds the queue
            }
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const client = new RconClient({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        password: 'secret',
        commandTimeoutMs: options.commandTimeoutMs,
        authTimeoutMs: 500,
        connectTimeoutMs: 500,
        reconnect: false,
        maxQueue: options.maxQueue,
      });
      await client.connect();
      const held = client.send('held', { timeoutMs: 5_000 }).catch(() => undefined);
      await vi.waitFor(() => expect(received).toEqual(['held']));
      return {
        received,
        client,
        async close() {
          await client.disconnect();
          await held;
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    }

    async function expectUnrelatedChangeUnauthorized(
      app: ReturnType<typeof setup>['app'],
      action: 'add' | 'remove',
      before: Set<string>,
    ) {
      const { manager, guard } = app.services!;
      const after = new Set<string>(action === 'add' ? [id] : []);
      manager.emit('adminListDiff', {
        serverId: 'eu_1',
        serverName: 'EU 1',
        previous: before,
        current: after,
        added: action === 'add' ? [id] : [],
        removed: action === 'remove' ? [id] : [],
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(guard.getExpectedAdminList('eu_1')).toEqual(before);
    }

    it.each(['add', 'remove'] as const)('when the server is not started (%s)', async (action) => {
      const { app } = setup(); // manager.start is stubbed, so the real connection is stopped
      await app.start();
      const { guard, admins } = app.services!;
      const before = new Set<string>(action === 'remove' ? [id] : []);
      guard.setExpectedAdminList('eu_1', before);
      await expect(
        admins.manager.send('eu_1', `${action === 'add' ? 'addadmin' : 'removeadmin'} ${id}`),
      ).rejects.toThrow('is not started');
      await expectUnrelatedChangeUnauthorized(app, action, before);
    });

    it.each([
      ['the command queue is full', { commandTimeoutMs: 1_000, maxQueue: 0 }, RconQueueFullError],
      ['it times out while still queued', { commandTimeoutMs: 50, maxQueue: 1 }, RconTimeoutError],
    ] as const)('when %s (real RconClient)', async (_label, rconOptions, expectedError) => {
      for (const action of ['add', 'remove'] as const) {
        const { app } = setup();
        await app.start();
        const { guard, admins, manager } = app.services!;
        const before = new Set<string>(action === 'remove' ? [id] : []);
        guard.setExpectedAdminList('eu_1', before);
        const rcon = await startHoldingRcon(rconOptions);
        try {
          vi.spyOn(manager, 'send').mockImplementation((_serverId, command, options) =>
            rcon.client.send(command, options),
          );
          const command = `${action === 'add' ? 'addadmin' : 'removeadmin'} ${id}`;
          await expect(admins.manager.send('eu_1', command)).rejects.toBeInstanceOf(expectedError);
          expect(rcon.received).toEqual(['held']); // the admin command never reached the socket
          await expectUnrelatedChangeUnauthorized(app, action, before);
        } finally {
          await rcon.close();
        }
      }
    });
  });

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
      'cancelmapvote',
      'kick',
      'kill',
      'killstreak',
      'link',
      'mute',
      'requestadmin',
      'timeleft',
      'topkillstreak',
      'tp',
      'tpwith',
      'unban',
      'unmute',
      'unwarn',
      'votemap',
      'warn',
    ]);
    for (const service of [
      runtime.guard,
      runtime.whitelist,
      runtime.status,
      runtime.relay,
      runtime.automod,
    ]) {
      expect(service.start).toHaveBeenCalledOnce();
    }
    expect(runtime.manager.listenerCount('chat')).toBeGreaterThanOrEqual(3);
    expect(runtime.manager.listenerCount('killfeed')).toBe(1);
    expect(runtime.manager.listenerCount('login')).toBe(3);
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
      idempotencyKey: expect.any(String) as unknown,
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
      'stateChange',
      'matchstate',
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

describe('ban appeals startup', () => {
  const panel = '100000000000000030';
  const category = '100000000000000031';
  const role = '100000000000000032';
  const opener = '100000000000000033';
  const reviewer = '100000000000000034';
  const ticket = { channelId: '100000000000000035', messageId: '100000000000000036' };
  const playerId = 'AABBCCDDEEFF0011';
  const id = '11111111-1111-4111-8111-111111111111';
  const banId = '123456789012345678901234';

  function configure(enabled = true) {
    const indexes = vi.spyOn(AppealModel, 'createIndexes').mockResolvedValue(undefined);
    const get = vi
      .fn()
      .mockImplementation((route: string) =>
        Promise.resolve(
          route.includes('/pins')
            ? { items: [] }
            : route.includes('/messages/')
              ? { embeds: [{}] }
              : [],
        ),
      );
    const post = vi.fn().mockResolvedValue({ id: '100000000000000037' });
    const put = vi.fn().mockResolvedValue(undefined);
    const patch = vi.fn().mockResolvedValue({});
    const remove = vi.fn().mockResolvedValue(undefined);
    const fetchMember = vi.fn().mockResolvedValue({ roles: { cache: new Map([[role, {}]]) } });
    const appSetup = setup((runtime) => {
      const client = runtime.discord.client;
      Object.defineProperty(client, 'user', {
        configurable: true,
        value: { id: '100000000000000002' },
      });
      vi.spyOn(client.rest, 'get').mockImplementation(get);
      vi.spyOn(client.rest, 'post').mockImplementation(post);
      vi.spyOn(client.rest, 'put').mockImplementation(put);
      vi.spyOn(client.rest, 'patch').mockImplementation(patch);
      vi.spyOn(client.rest, 'delete').mockImplementation(remove);
      vi.spyOn(client.guilds, 'fetch').mockResolvedValue({
        members: { fetch: fetchMember },
      } as never);
    });
    appSetup.config.appeals = { enabled, channel: panel, category, cooldownHours: 72 };
    appSetup.config.discord.roles = [
      { name: 'Appeals', ids: [role], commands: ['appeals', 'unban'], receiveMentions: false },
    ];
    appSetup.config.servers[0]!.rcon.punishmentActor = { name: 'Verified RCON' };
    return { ...appSetup, indexes, get, post, put, patch, remove, fetchMember };
  }

  function handler() {
    return vi.mocked(createDiscordBot).mock.calls.at(-1)![0].componentHandler!;
  }

  function button(customId = 'xapl:open') {
    return {
      guildId: '100000000000000001',
      channelId: panel,
      message: { id: ticket.messageId },
      user: { id: reviewer, username: 'Reviewer' },
      customId,
      isButton: () => true,
      isModalSubmit: () => false,
      showModal: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
    };
  }

  it('fails closed before Discord login when the appeals lock index cannot be built', async () => {
    const { app, indexes, discordStart, deps } = configure();
    indexes.mockRejectedValue(new Error('appeal index failed'));
    await expect(app.start()).rejects.toThrow('appeal index failed');
    expect(discordStart).not.toHaveBeenCalled();
    expect(deps.disconnect).toHaveBeenCalledOnce();
  });

  it('answers disabled appeal buttons and modals without index or Discord setup', async () => {
    const { app, indexes, get, post } = configure(false);
    await app.start();
    for (const modal of [false, true]) {
      const interaction = { ...button(), isButton: () => !modal, isModalSubmit: () => modal };
      expect(await handler()(interaction as unknown as Interaction)).toBe(true);
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'Ban appeals are not available here.' }),
      );
    }
    expect(indexes).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('builds indexes before login, pins the panel and reconciles tickets before admitting controls', async () => {
    const { app, indexes, discordStart, post, put, get, remove } = configure();
    let release!: (result: { id: string }) => void;
    post.mockImplementationOnce(
      () =>
        new Promise<{ id: string }>((resolve) => {
          release = resolve;
        }),
    );
    get.mockImplementation((route: string) =>
      Promise.resolve(
        route.includes('/pins')
          ? { items: [] }
          : [{ id: ticket.channelId, parent_id: category, topic: `Ban appeal ${id}` }],
      ),
    );
    vi.spyOn(MongoAppealStore.prototype, 'get').mockResolvedValue(null);
    const starting = app.start();
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    const early = button();
    await handler()(early as unknown as Interaction);
    expect(early.showModal).not.toHaveBeenCalled();
    expect(early.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('starting or stopping') as unknown,
      }),
    );
    release({ id: '100000000000000037' });
    await starting;
    expect(indexes).toHaveBeenCalledBefore(discordStart);
    expect(discordStart).toHaveBeenCalledBefore(post);
    expect(put).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith('/channels/' + ticket.channelId);
    const ready = button();
    await handler()(ready as unknown as Interaction);
    expect(ready.showModal).toHaveBeenCalledOnce();
    expect(
      await handler()({
        ...button('unrelated'),
        isModalSubmit: () => false,
      } as unknown as Interaction),
    ).toBe(false);
  });

  it('continues startup and orphan reconciliation when panel delivery fails', async () => {
    const { app, post, get } = configure();
    post.mockRejectedValueOnce(new Error('panel denied'));
    await app.start();
    expect(post).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith('/guilds/100000000000000001/channels');
  });

  it('keeps controls usable after an orphan-reconciliation failure', async () => {
    const { app } = configure();
    vi.spyOn(AppealService.prototype, 'reconcileTickets').mockRejectedValue(
      new Error('Discord unavailable'),
    );
    await app.start();
    const interaction = button();
    await handler()(interaction as unknown as Interaction);
    expect(interaction.showModal).toHaveBeenCalledOnce();
  });

  it('routes the actor-bound appeal form to the constructed service', async () => {
    const { app } = configure();
    const open = vi.spyOn(AppealService.prototype, 'open').mockResolvedValue({ ticket } as Appeal);
    await app.start();
    const interaction = {
      ...button('xapl:form:' + reviewer),
      isButton: () => false,
      isModalSubmit: () => true,
      isFromMessage: () => true,
      deferred: true,
      fields: {
        getTextInputValue: (name: string) =>
          ({ player: playerId, ban: 'eu_1', reason: 'Please review' })[name],
      },
    };
    await handler()(interaction as unknown as Interaction);
    expect(open).toHaveBeenCalledWith(
      { id: reviewer, name: 'Reviewer' },
      { player: playerId, ban: 'eu_1', reason: 'Please review' },
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining(ticket.channelId) as unknown }),
    );
  });

  it('uses fresh staff roles, the shared policy and verified echo for approval, then drains before RCON stops', async () => {
    const createCheck = moderationServices.createPunishmentPolicyCheck;
    const checkLimits = vi.fn<ReturnType<typeof createCheck>>();
    vi.spyOn(moderationServices, 'createPunishmentPolicyCheck').mockImplementation((policy) => {
      checkLimits.mockImplementation(createCheck(policy));
      return checkLimits;
    });
    const { app, fetchMember, patch } = configure();
    const date = new Date();
    let saved: Appeal = {
      id,
      banId,
      banServerId: 'eu_1',
      banType: 'ban',
      banDate: date,
      playFabId: playerId,
      playerName: 'Player',
      openerId: opener,
      openerName: 'Player',
      openerLinked: false,
      reason: 'Please review',
      status: 'open',
      active: true,
      date,
      ticket,
      history: [],
    };
    const store = MongoAppealStore.prototype;
    vi.spyOn(store, 'get').mockImplementation(() => Promise.resolve(saved));
    vi.spyOn(store, 'transition').mockImplementation((_id, from, changes, entry) => {
      if (saved.status !== from) return Promise.resolve(null);
      saved = { ...saved, ...changes, history: [...saved.history, entry] };
      return Promise.resolve(saved);
    });
    vi.spyOn(store, 'latestAction').mockResolvedValue({
      id: banId,
      type: 'ban',
      playFabId: playerId,
      playerName: 'Player',
      platformIds: [],
      serverId: 'eu_1',
      durationMinutes: 0,
      date,
      admin: { source: 'console', name: 'Console' },
    });
    vi.spyOn(defaultAdminIdentityService, 'resolveIdentity').mockResolvedValue(null);
    await app.start();
    const { manager, punishments, playfab } = app.services!;
    vi.spyOn(manager, 'getServerState').mockReturnValue({
      connected: true,
      serverName: 'EU 1',
    } as never);
    const send = vi.spyOn(manager, 'send');
    const echo = vi.spyOn(punishments, 'registerExpectedEcho');
    vi.spyOn(playfab, 'lookupPlayer').mockResolvedValue(null);
    const record = vi
      .spyOn(MongoModerationStore.prototype, 'persistPunishment')
      .mockImplementation((input) =>
        Promise.resolve({ inserted: true, punishment: { ...input, id: banId } }),
      );
    vi.spyOn(MongoModerationStore.prototype, 'recordAdminAction').mockResolvedValue();
    vi.spyOn(MongoModerationStore.prototype, 'claimReport').mockResolvedValue(true);
    vi.spyOn(MongoModerationStore.prototype, 'queryPunishments').mockResolvedValue({
      items: [],
      total: 0,
    });
    const approval = { ...button('xapl:yes:' + id), channelId: ticket.channelId, deferred: true };
    fetchMember.mockResolvedValueOnce({ roles: { cache: new Map() } });
    await handler()(approval as unknown as Interaction);
    expect(send).not.toHaveBeenCalled();
    expect(saved.status).toBe('open');
    let release!: (value: string) => void;
    send
      .mockResolvedValueOnce(playerId + ', 0')
      .mockResolvedValueOnce('Command processed successfully')
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            release = resolve;
          }),
      );
    const decision = handler()(approval as unknown as Interaction);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    const stopping = app.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(manager.stop).not.toHaveBeenCalled();
    await handler()(approval as unknown as Interaction);
    expect(send).toHaveBeenCalledTimes(3);
    release('');
    await Promise.all([decision, stopping]);
    expect(saved.status).toBe('approved');
    expect(fetchMember).toHaveBeenLastCalledWith({ user: reviewer, force: true });
    expect(checkLimits).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'unban', idempotencyKey: id }),
    );
    expect(echo).toHaveBeenCalledWith(
      expect.objectContaining({ admin: { source: 'console', name: 'Verified RCON' } }),
    );
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'unban',
        idempotencyKey: id,
        admin: { source: 'discord', discordId: reviewer, name: 'Reviewer' },
      }),
    );
    expect(patch).toHaveBeenCalledOnce();
    expect(manager.stop).toHaveBeenCalledOnce();
  });

  it('bounds a held appeal handler with the existing command-drain deadline', async () => {
    const { app, deps } = configure();
    await app.start();
    let release!: (value: string) => void;
    const review = vi.spyOn(AppealService.prototype, 'review').mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const interaction = {
      ...button('xapl:yes:' + id),
      channelId: ticket.channelId,
      deferred: true,
    };
    const decision = handler()(interaction as unknown as Interaction);
    await vi.waitFor(() => expect(review).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    const stopping = app.stop();
    const rejected = expect(stopping).rejects.toThrow('Application cleanup failed');
    await vi.advanceTimersByTimeAsync(4001);
    await rejected;
    expect(app.services!.manager.stop).toHaveBeenCalledOnce();
    expect(deps.disconnect).toHaveBeenCalledOnce();
    await handler()(interaction as unknown as Interaction);
    expect(review).toHaveBeenCalledOnce();
    release('Decision completed');
    await decision;
  });

  /** 50 orphan tickets (the category cap); each Mongo read and Discord delete takes 4 s. */
  function slowTickets(h: ReturnType<typeof configure>) {
    const channels = Array.from({ length: 50 }, (_, index) => {
      const suffix = String(index).padStart(2, '0');
      return {
        id: `1000000000000001${suffix}`,
        parent_id: category,
        topic: `Ban appeal ${id.slice(0, -2)}${suffix}`,
      };
    });
    h.get.mockImplementation((route: string) =>
      Promise.resolve(route.includes('/pins') ? { items: [] } : channels),
    );
    const read = vi
      .spyOn(MongoAppealStore.prototype, 'get')
      .mockImplementation(
        () => new Promise<Appeal | null>((resolve) => setTimeout(() => resolve(null), 4000)),
      );
    h.remove.mockImplementation(
      () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            h.order.push('appeal:delete');
            resolve();
          }, 4000),
        ),
    );
    return read;
  }

  it('bounds slow ticket reconciliation with an aggregate startup deadline', async () => {
    const h = configure();
    const read = slowTickets(h);
    const warn = vi.spyOn(logger, 'warn');
    vi.useFakeTimers();
    let started = false;
    const starting = h.app.start().then(() => {
      started = true;
    });
    // Serially, 50 tickets would hold RCON, AdminGuard and AutoMod back for ~400 s.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(started).toBe(true);
    await starting;
    const runtime = h.app.services!;
    expect(runtime.manager.start).toHaveBeenCalledOnce();
    expect(runtime.status.start).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ deadlineMs: 30_000 }),
      expect.stringContaining('deadline'),
    );
    const ready = button();
    await handler()(ready as unknown as Interaction);
    expect(ready.showModal).toHaveBeenCalledOnce();
    // Reads at 0/8/16/24 s and deletes at 4/12/20/28 s; the delete in flight at 30 s may land,
    // but nothing new is read or deleted after the deadline.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(h.remove).toHaveBeenCalledTimes(4);
  });

  it('stops housekeeping on a stop request: controls never open and dependencies close within the bound', async () => {
    const h = configure();
    const read = slowTickets(h);
    vi.useFakeTimers();
    const starting = h.app.start();
    const failed = expect(starting).rejects.toThrow('Application stopped during startup');
    // At 6 s the first read is done and its delete is in flight until 8 s.
    await vi.advanceTimersByTimeAsync(6_000);
    let stopped = false;
    const stopping = h.app.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stopped).toBe(true);
    await Promise.all([failed, stopping]);
    const runtime = h.app.services!;
    expect(runtime.relay.start).not.toHaveBeenCalled();
    expect(runtime.manager.start).not.toHaveBeenCalled();
    expect(runtime.status.start).not.toHaveBeenCalled();
    const late = button();
    await handler()(late as unknown as Interaction);
    expect(late.showModal).not.toHaveBeenCalled();
    expect(late.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('starting or stopping') as unknown,
      }),
    );
    // The in-flight delete settles before Discord and MongoDB close; nothing starts after.
    expect(h.order.indexOf('appeal:delete')).toBeLessThan(h.order.indexOf('discord:stop'));
    expect(h.order.indexOf('discord:stop')).toBeLessThan(h.order.indexOf('db:stop'));
    expect(h.deps.disconnect).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(read).toHaveBeenCalledOnce();
    expect(h.remove).toHaveBeenCalledOnce();
  });

  it('posts no panel when a stop request lands during the pins read (#198)', async () => {
    const h = configure();
    let release!: (pins: { items: unknown[] }) => void;
    h.get.mockImplementationOnce(
      () =>
        new Promise<{ items: unknown[] }>((resolve) => {
          release = resolve;
        }),
    );
    const failed = expect(h.app.start()).rejects.toThrow('Application stopped during startup');
    await vi.waitFor(() => expect(h.get).toHaveBeenCalledOnce());
    const stopping = h.app.stop();
    release({ items: [] });
    await Promise.all([failed, stopping]);
    expect(h.post).not.toHaveBeenCalled();
    expect(h.put).not.toHaveBeenCalled();
  });

  describe('global ban approval through the shared global unban path (#117 slice c)', () => {
    const ok = () => Promise.resolve('Command processed successfully');
    /** Starts the runtime with a GLOBAL ban appeal; eu_2's reply (or offline state) varies. */
    async function startGlobal(eu2: () => Promise<string>, eu2Connected = true) {
      stubGlobalStorage();
      const createCheck = moderationServices.createPunishmentPolicyCheck;
      const checkLimits = vi.fn<ReturnType<typeof createCheck>>();
      vi.spyOn(moderationServices, 'createPunishmentPolicyCheck').mockImplementation((policy) => {
        checkLimits.mockImplementation(createCheck(policy));
        return checkLimits;
      });
      const { app, config, patch } = configure();
      config.discord.roles = [
        {
          name: 'Appeals',
          ids: [role],
          commands: ['appeals', 'globalunban'],
          receiveMentions: false,
        },
      ];
      config.servers.push({ ...config.servers[0]!, id: 'eu_2', name: 'EU 2' });
      const date = new Date();
      let saved: Appeal = {
        id,
        banId,
        banServerId: 'GLOBAL',
        banType: 'globalban',
        banDate: date,
        playFabId: playerId,
        playerName: 'Player',
        openerId: opener,
        openerName: 'Player',
        openerLinked: false,
        reason: 'Please review',
        status: 'open',
        active: true,
        date,
        ticket,
        history: [],
      };
      const store = MongoAppealStore.prototype;
      vi.spyOn(store, 'get').mockImplementation(() => Promise.resolve(saved));
      vi.spyOn(store, 'transition').mockImplementation((_id, from, changes, entry) => {
        if (saved.status !== from) return Promise.resolve(null);
        saved = { ...saved, ...changes, history: [...saved.history, entry] };
        return Promise.resolve(saved);
      });
      const ban = {
        id: banId,
        type: 'globalban' as const,
        playFabId: playerId,
        playerName: 'Player',
        platformIds: [],
        serverId: 'GLOBAL',
        durationMinutes: 0,
        date,
        admin: { source: 'console' as const, name: 'Console' },
      };
      const latestAction = vi.spyOn(store, 'latestAction').mockResolvedValue(ban);
      vi.spyOn(defaultAdminIdentityService, 'resolveIdentity').mockResolvedValue(null);
      const enqueue = vi.spyOn(MongoGlobalRetryStore.prototype, 'enqueue').mockResolvedValue();
      await app.start();
      const { manager, punishments, playfab } = app.services!;
      const state = manager.getServerState('eu_1')!;
      vi.spyOn(manager, 'getServerState').mockImplementation((serverId) => ({
        ...state,
        serverId,
        connected: serverId !== 'eu_2' || eu2Connected,
      }));
      // Like the real manager, a reply only follows the socket write.
      const send = vi.spyOn(manager, 'send').mockImplementation((serverId, _command, options) => {
        options?.onDispatched?.();
        return serverId === 'eu_2' ? eu2() : ok();
      });
      const echo = vi.spyOn(punishments, 'registerExpectedEcho');
      vi.spyOn(playfab, 'lookupPlayer').mockResolvedValue(null);
      const record = vi
        .spyOn(MongoModerationStore.prototype, 'persistPunishment')
        .mockImplementation((input) =>
          Promise.resolve({ inserted: true, punishment: { ...input, id: 'global-row' } }),
        );
      vi.spyOn(MongoModerationStore.prototype, 'recordAdminAction').mockResolvedValue();
      vi.spyOn(MongoModerationStore.prototype, 'claimReport').mockResolvedValue(false);
      const approve = () =>
        handler()({
          ...button('xapl:yes:' + id),
          channelId: ticket.channelId,
          deferred: true,
        } as unknown as Interaction);
      return {
        approve,
        service: app.services!.globalPunishments,
        appeal: () => saved,
        ban,
        latestAction,
        enqueue,
        send,
        checkLimits,
        echo,
        record,
        patch,
      };
    }

    it.each([
      {
        name: 'approves once every server confirms',
        eu2: ok,
        connected: true,
        status: 'approved',
        outcome: 'eu_1, eu_2',
        sent: ['eu_1', 'eu_2'],
      },
      {
        name: 'keeps a partial outcome unknown when one server refuses',
        eu2: () => Promise.resolve('Command not processed'),
        connected: true,
        status: 'unknown',
        outcome: 'not confirmed: eu_2)',
        sent: ['eu_1', 'eu_2'],
      },
      {
        name: 'keeps an uncertain send unknown when its reply is lost after dispatch',
        eu2: () => Promise.reject(new Error('connection closed')),
        connected: true,
        status: 'unknown',
        outcome: 'not confirmed: eu_2)',
        sent: ['eu_1', 'eu_2'],
      },
      {
        name: 'keeps a partly queued unban unknown until the queued server takes it',
        eu2: ok,
        connected: false,
        status: 'unknown',
        outcome: 'not confirmed: eu_2; 1 queued for redelivery',
        sent: ['eu_1'],
      },
    ])('$name', async ({ eu2, connected, status, outcome, sent }) => {
      const run = await startGlobal(eu2, connected);
      await run.approve();
      expect(run.appeal().status).toBe(status);
      expect(run.appeal().outcome).toContain(outcome);
      expect(run.send.mock.calls.map(([serverId, command]) => [serverId, command]).sort()).toEqual(
        sent.map((serverId) => [serverId, 'unban ' + playerId]),
      );
      expect(run.enqueue).toHaveBeenCalledTimes(connected ? 0 : 1);
      expect(run.checkLimits).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'globalunban', serverId: 'GLOBAL', idempotencyKey: id }),
      );
      expect(run.echo).toHaveBeenCalledWith(
        expect.objectContaining({
          serverId: 'eu_1',
          type: 'globalunban',
          admin: { source: 'console', name: 'Verified RCON' },
        }),
      );
      expect(run.record).toHaveBeenCalledOnce();
      expect(run.record).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'globalunban',
          serverId: 'GLOBAL',
          idempotencyKey: id,
          admin: { source: 'discord', discordId: reviewer, name: 'Reviewer' },
        }),
      );
      expect(run.patch).toHaveBeenCalledOnce();
    });

    it('keeps the appeal open without sending when the ban cannot be re-read before dispatch', async () => {
      const run = await startGlobal(ok);
      // The service's own ban check reads it; the adapter's pre-dispatch re-read fails.
      run.latestAction
        .mockResolvedValueOnce(run.ban)
        .mockRejectedValueOnce(new Error('MongoServerSelectionError'));
      await run.approve();
      expect(run.latestAction).toHaveBeenCalledTimes(2);
      expect(run.appeal().status).toBe('open');
      expect(run.appeal().outcome).toBe('Could not verify the global ban; no unban was sent.');
      expect(run.send).not.toHaveBeenCalled();
      expect(run.record).not.toHaveBeenCalled();
    });

    it('refuses the unban, sending nothing, when a global ban queued ahead of it replaces the appealed ban', async () => {
      const run = await startGlobal(ok);
      const apply = vi.spyOn(run.service, 'apply');
      // The store sees the new GLOBAL row once the queued /globalban records it.
      const newBan = { ...run.ban, id: 'new-ban-row' };
      run.latestAction.mockImplementation(() =>
        Promise.resolve(
          run.record.mock.calls.some(([input]) => input.type === 'globalban') ? newBan : run.ban,
        ),
      );
      let release!: () => void;
      const held = new Promise<string>((resolve) => {
        release = () => resolve('Command processed successfully');
      });
      run.send.mockImplementation((_serverId, command, options) => {
        options?.onDispatched?.();
        return command.startsWith('ban ') ? held : ok();
      });
      const banning = run.service.apply({
        type: 'globalban',
        playFabId: playerId,
        durationMinutes: 0,
        reason: 'Ban evasion',
        admin: { source: 'discord', discordId: reviewer, name: 'Reviewer' },
        idempotencyKey: '33333333-3333-4333-8333-333333333333',
      });
      await vi.waitFor(() => expect(run.send).toHaveBeenCalledTimes(2));
      // The appeal is approved while the ban is still being sent: it queues behind it.
      const approving = run.approve();
      await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
      release();
      await Promise.all([banning, approving]);

      expect(run.send.mock.calls.map(([, command]) => command)).toEqual([
        `ban ${playerId} 0 Ban evasion`,
        `ban ${playerId} 0 Ban evasion`,
      ]);
      expect(run.echo).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'globalunban' }));
      expect(run.record.mock.calls.map(([input]) => input.type)).toEqual(['globalban']);
      // The changed ban is refused before the policy check, so no admission is taken.
      expect(run.checkLimits).not.toHaveBeenCalled();
      expect(run.appeal().status).toBe('failed');
      expect(run.appeal().outcome).toBe(
        'The global ban changed before dispatch; no unban was sent.',
      );
    });
  });
});

describe('ban escalation startup', () => {
  const reports = '100000000000000010';
  const reviews = '100000000000000011';
  const role = '100000000000000012';
  const moderator = '100000000000000013';
  const reviewer = '100000000000000014';
  const message = '100000000000000015';
  const notification = '100000000000000016';
  const banId = '123456789012345678901234';
  const playerId = 'AABBCCDDEEFF0011';

  function configure() {
    const appSetup = setup();
    const { config } = appSetup;
    config.servers[0]!.logChannels = { punishments: reports, escalation: reviews };
    config.servers[0]!.rcon.punishmentActor = { name: 'Verified RCON' };
    config.discord.roles = [
      { name: 'Heads', ids: [role], commands: ['ban'], receiveMentions: false },
    ];
    config.banLimits.overrides = [
      {
        role: 'Heads',
        durationCap: true,
        permanent: false,
        bypassBanLimits: false,
        perTargetWindow: false,
        perAdminWindow: false,
      },
    ];
    const indexes = vi.spyOn(EscalationModel, 'createIndexes').mockResolvedValue(undefined);
    return { ...appSetup, indexes };
  }

  it('fails before Discord login if the escalation uniqueness index is unavailable', async () => {
    const { app, indexes, discordStart } = configure();
    indexes.mockRejectedValue(new Error('index failed'));
    await expect(app.start()).rejects.toThrow('index failed');
    expect(discordStart).not.toHaveBeenCalled();
  });

  it('disables escalation when the verified RCON actor is missing', async () => {
    const { app, config, indexes } = configure();
    delete config.servers[0]!.rcon.punishmentActor;
    await app.start();
    expect(indexes).not.toHaveBeenCalled();
    const handler = vi.mocked(createDiscordBot).mock.calls.at(-1)![0].componentHandler!;
    const reply = vi.fn().mockResolvedValue(undefined);
    await handler({
      isButton: () => true,
      customId: 'xesc:req:' + banId,
      reply,
    } as unknown as Interaction);
    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Ban escalation is currently unavailable.' }),
    );
  });

  it('delivers an interactive report, checks fresh grants, and drains an approval before stopping RCON', async () => {
    const { app, indexes, discordStart, config } = configure();
    await app.start();
    expect(indexes).toHaveBeenCalledBefore(discordStart);
    const { discord, manager, policy, playfab, punishments } = app.services!;
    const handler = vi.mocked(createDiscordBot).mock.calls.at(-1)![0].componentHandler!;
    const post = vi.spyOn(discord.client.rest, 'post').mockResolvedValue({ id: notification });
    vi.spyOn(discord.client.rest, 'get').mockResolvedValue({ embeds: [{}] });
    const patch = vi.spyOn(discord.client.rest, 'patch').mockResolvedValue({});
    const fetchMember = vi.fn().mockResolvedValue({ roles: { cache: new Map([[role, {}]]) } });
    vi.spyOn(discord.client.guilds, 'fetch').mockResolvedValue({
      members: { fetch: fetchMember },
    } as never);
    vi.spyOn(defaultAdminIdentityService, 'resolveIdentity').mockResolvedValue(null);
    vi.spyOn(playfab, 'lookupPlayer').mockResolvedValue(null);
    const moderationStore = MongoModerationStore.prototype;
    vi.spyOn(moderationStore, 'persistPunishment').mockImplementation((input) =>
      Promise.resolve({
        inserted: true,
        punishment: { ...input, id: banId },
      }),
    );
    vi.spyOn(moderationStore, 'recordAdminAction').mockResolvedValue();
    vi.spyOn(moderationStore, 'claimReport').mockResolvedValue(true);
    vi.spyOn(moderationStore, 'queryPunishments').mockResolvedValue({ items: [], total: 0 });
    const input = {
      type: 'ban' as const,
      serverId: 'eu_1',
      durationMinutes: 30,
      playerId,
      playerName: 'Player',
      admin: { source: 'discord' as const, name: 'Mod', discordId: moderator },
    };
    const plain = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(discord.client.channels, 'fetch').mockResolvedValue({
      isSendable: () => true,
      send: plain,
    } as never);
    post.mockRejectedValueOnce(new Error('Discord rejected interactive report'));
    await punishments.recordPunishment(input);
    await punishments.flush();
    expect(plain).toHaveBeenCalledOnce();
    const { punishment } = await punishments.recordPunishment(input);
    await punishments.flush();
    expect(plain).toHaveBeenCalledOnce();
    const buttonId = 'xesc:req:' + banId;
    expect(post).toHaveBeenCalledWith(
      '/channels/' + reports + '/messages',
      expect.objectContaining({
        body: expect.objectContaining({
          components: [{ type: 1, components: [expect.objectContaining({ custom_id: buttonId })] }],
        }) as unknown,
      }),
    );
    const store = MongoEscalationStore.prototype;
    vi.spyOn(store, 'deliveryCandidates').mockResolvedValue([]);
    vi.spyOn(store, 'loadBan').mockResolvedValue(punishment);
    vi.spyOn(store, 'latestAction').mockResolvedValue(banId);
    vi.spyOn(store, 'expire').mockResolvedValue([]);
    let saved: EscalationRequest | undefined;
    vi.spyOn(store, 'create').mockImplementation((request) => {
      saved = request;
      return Promise.resolve();
    });
    vi.spyOn(store, 'get').mockImplementation(() => Promise.resolve(saved ?? null));
    vi.spyOn(store, 'transition').mockImplementation((_id, from, changes) => {
      if (!saved || saved.status !== from) return Promise.resolve(null);
      saved = { ...saved, ...changes };
      return Promise.resolve(saved);
    });
    const showModal = vi.fn<(modal: ModalBuilder) => Promise<void>>().mockResolvedValue(undefined);
    const base = {
      guildId: config.discord.guildId,
      channelId: reports,
      message: { id: message, components: [{ components: [{ customId: buttonId }] }] },
      user: { id: moderator, username: 'Moderator' },
      customId: buttonId,
      isButton: () => true,
      isModalSubmit: () => false,
      showModal,
      reply: vi.fn().mockResolvedValue(undefined),
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
    };
    await handler(base as unknown as Interaction);
    expect(fetchMember).toHaveBeenCalledWith({ user: moderator, force: true });
    const form = showModal.mock.calls[0]![0].toJSON().custom_id;
    await handler({
      ...base,
      isButton: () => false,
      isModalSubmit: () => true,
      customId: form,
      isFromMessage: () => true,
      deferred: true,
      fields: {
        getTextInputValue: (field: string) => (field === 'minutes' ? '120' : 'Repeated FFA'),
      },
    } as unknown as Interaction);
    expect(saved?.notification).toEqual({ channelId: reviews, messageId: notification });
    const approval = {
      ...base,
      channelId: reviews,
      message: { id: notification },
      user: { id: reviewer, username: 'Reviewer' },
      customId: 'xesc:yes:' + saved!.id,
      deferred: true,
    } as unknown as Interaction;
    const send = vi.spyOn(manager, 'send');
    fetchMember.mockResolvedValueOnce({ roles: { cache: new Map() } });
    await handler(approval);
    expect(fetchMember).toHaveBeenLastCalledWith({ user: reviewer, force: true });
    expect(send).not.toHaveBeenCalled();
    expect(saved?.status).toBe('pending');
    vi.spyOn(manager, 'getServerState').mockReturnValue({
      connected: true,
      serverName: 'EU 1',
    } as never);
    const authorize = vi.spyOn(policy, 'authorize').mockResolvedValue({ allowed: true } as never);
    const echo = vi.spyOn(punishments, 'registerExpectedEcho');
    let release!: (reply: string) => void;
    const readback = new Promise<string>((resolve) => {
      release = resolve;
    });
    send
      .mockResolvedValueOnce(playerId + ', 30')
      .mockResolvedValueOnce('Command processed successfully')
      .mockReturnValueOnce(readback);
    const decision = handler(approval);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    const stop = app.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(manager.stop).not.toHaveBeenCalled();
    release(playerId + ', 120');
    await Promise.all([decision, stop]);
    expect(saved?.status).toBe('approved');
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: saved!.id, durationMinutes: 120 }),
    );
    expect(echo).toHaveBeenCalledWith(
      expect.objectContaining({ admin: { source: 'console', name: 'Verified RCON' } }),
    );
    expect(moderationStore.persistPunishment).toHaveBeenLastCalledWith(
      expect.objectContaining({
        idempotencyKey: saved!.id,
        durationMinutes: 120,
        playFabId: playerId,
        admin: { source: 'discord', discordId: reviewer, name: 'Reviewer' },
      }),
    );
    expect(patch).toHaveBeenCalledTimes(2);
    expect(manager.stop).toHaveBeenCalledOnce();
    await handler(approval);
    expect(send).toHaveBeenCalledTimes(3);
    expect(base.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: 'Ban escalation is currently unavailable.' }),
    );
  });
});

const GLOBAL_PLAYER = 'AABBCCDDEEFF0011';

/** Storage behind the real GlobalPunishmentService; its RCON outcomes stay real. */
function stubGlobalStorage() {
  vi.spyOn(destinationState, 'save').mockResolvedValue(undefined);
  vi.spyOn(destinationState, 'settle').mockResolvedValue(undefined);
  vi.spyOn(destinationState, 'latestEventAt').mockResolvedValue(null);
  vi.spyOn(MongoActivePunishmentLookup.prototype, 'activeUntil').mockResolvedValue(null);
  vi.spyOn(PunishmentModel, 'updateOne').mockReturnValue({
    exec: () => Promise.resolve({ matchedCount: 1 }),
  } as never);
}

/** A slash-command context whose confirmation prompt is clicked "yes" by the same user. */
function globalCommandContext(config: AppConfig, values: Record<string, string | number>) {
  const reply = vi.fn().mockResolvedValue(undefined);
  const user = { id: '100000000000000003', username: 'Admin', globalName: null };
  const interaction = {
    id: '900000000000000001',
    user,
    options: {
      getString: (name: string) => (typeof values[name] === 'string' ? values[name] : null),
      getInteger: (name: string) => (typeof values[name] === 'number' ? values[name] : null),
    },
    editReply: (payload: { components?: unknown[] }) => {
      const rows = JSON.parse(JSON.stringify(payload.components ?? [])) as {
        components: { custom_id: string }[];
      }[];
      const nonce = rows[0]?.components[0]?.custom_id.split(':')[1] ?? '';
      const collector = Object.assign(new EventEmitter(), {
        stop: () => {
          collector.emit('end');
        },
      });
      setImmediate(() =>
        collector.emit('collect', {
          customId: `prompt:${nonce}:yes`,
          user,
          reply: () => Promise.resolve(),
          update: () => Promise.resolve(),
        }),
      );
      return Promise.resolve({ createMessageComponentCollector: () => collector });
    },
  };
  const ctx = { config, logger, reply, interaction } as unknown as CommandContext;
  return { ctx, reply };
}

describe('global punishments startup (#117 slice c)', () => {
  const connectedState = (runtime: ReturnType<typeof createRuntimeServices>) => {
    const state = runtime.manager.getServerState('eu_1')!;
    vi.spyOn(runtime.manager, 'getServerState').mockImplementation((serverId) => ({
      ...state,
      serverId,
      connected: true,
    }));
  };

  function reconnect(runtime: ReturnType<typeof createRuntimeServices>) {
    runtime.manager.emit('stateChange', {
      serverId: 'eu_1',
      serverName: 'EU 1',
      connected: true,
      reconnected: true,
      reason: 'test',
      state: runtime.manager.getServerState('eu_1')!,
    });
  }

  it('connects the /global commands to the shared service, policy and manager and clears them on shutdown', async () => {
    const { app, config } = setup();
    await app.start();
    const runtime = app.services!;
    const authorize = vi
      .spyOn(runtime.policy, 'authorize')
      .mockResolvedValue({ allowed: false, message: 'Limit reached', barriers: [] });
    const send = vi.spyOn(runtime.manager, 'send');
    vi.spyOn(runtime.manager, 'getOnlinePlayers').mockReturnValue([
      { playFabId: GLOBAL_PLAYER, name: 'Bob', ping: null, team: null, joinedAt: new Date() },
    ]);
    const ban = globalCommandContext(config, { player: 'Bob', duration: 60 });
    await runtime.discord.registry.get('globalban')!.execute(ban.ctx);
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'globalban',
        playFabId: GLOBAL_PLAYER,
        durationMinutes: 60,
        serverIds: ['eu_1'],
      }),
    );
    expect(send).not.toHaveBeenCalled();
    expect(ban.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: 'Blocked by the moderation policy, so nothing was sent: Limit reached',
      }),
    );

    const result: GlobalResult = {
      kind: 'global',
      type: 'globalunban',
      playFabId: GLOBAL_PLAYER,
      results: [{ serverId: 'eu_1', serverName: 'EU 1', outcome: 'ok' }],
      succeeded: 1,
      failed: 0,
      uncertain: 0,
      skipped: 0,
      recorded: true,
    };
    const apply = vi.spyOn(GlobalPunishmentService.prototype, 'apply').mockResolvedValue(result);
    const unban = globalCommandContext(config, { player: 'Bob' });
    await runtime.discord.registry.get('globalunban')!.execute(unban.ctx);
    expect(apply).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'globalunban',
        playFabId: GLOBAL_PLAYER,
        admin: { source: 'discord', discordId: '100000000000000003', name: 'Admin' },
      }),
    );
    expect(apply.mock.contexts[0]).toBe(runtime.globalPunishments);
    expect(unban.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Done on every server.') as unknown,
      }),
    );

    await app.stop();
    const after = globalCommandContext(config, { player: GLOBAL_PLAYER });
    await commandHooks.globalUnbanCommand.execute(after.ctx);
    expect(after.reply).toHaveBeenLastCalledWith(commandHooks.GLOBAL_MESSAGES.notConfigured);
    expect(apply).toHaveBeenCalledOnce();
  });

  describe('syncServerPunishments', () => {
    function syncSetup(sync: boolean) {
      stubGlobalStorage();
      const fixture = setup((runtime) => {
        vi.mocked(runtime.punishments.handlePunishmentBroadcast).mockRestore();
        connectedState(runtime);
        vi.spyOn(runtime.manager, 'send').mockImplementation((_serverId, _command, options) => {
          options?.onDispatched?.();
          return Promise.resolve('Command processed successfully');
        });
        vi.spyOn(runtime.playfab, 'lookupPlayer').mockResolvedValue(null);
      });
      const source = fixture.config.servers[0]!;
      source.rcon.punishmentActor = { name: 'Verified RCON' };
      fixture.config.servers.push({ ...source, id: 'eu_2', name: 'EU 2' });
      fixture.config.syncServerPunishments = sync;
      const keys = new Set<string>();
      const persist = vi
        .spyOn(MongoModerationStore.prototype, 'persistPunishment')
        .mockImplementation((input) => {
          // The punishment collection's unique idempotency key.
          const inserted = !keys.has(input.idempotencyKey);
          keys.add(input.idempotencyKey);
          return Promise.resolve({ inserted, punishment: { ...input, id: 'row' } });
        });
      vi.spyOn(MongoModerationStore.prototype, 'recordAdminAction').mockResolvedValue();
      vi.spyOn(MongoModerationStore.prototype, 'claimReport').mockResolvedValue(false);
      vi.spyOn(defaultAdminIdentityService, 'resolveIdentity').mockResolvedValue(null);
      return { ...fixture, persist };
    }
    const event = {
      type: 'punishment' as const,
      action: 'ban' as const,
      adminId: '1122334455667788',
      adminName: 'Mod',
      targetId: GLOBAL_PLAYER,
      targetName: 'Bob',
      durationMinutes: 60,
      reason: 'griefing',
      raw: 'test',
    };

    it('copies an in-game admin ban once, and a re-delivered broadcast is recorded and synced once', async () => {
      const { app, persist } = syncSetup(true);
      await app.start();
      const runtime = app.services!;
      const authorize = vi
        .spyOn(runtime.policy, 'authorize')
        .mockImplementation((request) =>
          Promise.resolve({ allowed: true, admission: { id: request.idempotencyKey } } as never),
        );
      const handle = vi.spyOn(runtime.punishments, 'handlePunishmentBroadcast');
      const echo = vi.spyOn(runtime.punishments, 'registerExpectedEcho');
      const broadcast = { serverId: 'eu_1', serverName: 'EU 1', event };
      runtime.manager.emit('punishment', broadcast);
      await runtime.drain();
      runtime.manager.emit('punishment', broadcast);
      await runtime.drain();

      expect(handle).toHaveBeenCalledTimes(2);
      const key = handle.mock.calls[0]![2]!.idempotencyKey!;
      expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(handle.mock.calls[1]![2]).toEqual({ serverName: 'EU 1', idempotencyKey: key });
      expect(persist.mock.calls.map(([input]) => input.idempotencyKey)).toEqual([key, key]);
      expect(
        vi.mocked(runtime.manager.send).mock.calls.map(([id, command]) => [id, command]),
      ).toEqual([['eu_2', `ban ${GLOBAL_PLAYER} 60 griefing`]]);
      // The copy's own broadcast on eu_2 is the bot's: matched as the verified actor, not copied back.
      expect(echo).toHaveBeenCalledWith(
        expect.objectContaining({
          serverId: 'eu_2',
          type: 'globalban',
          admin: { source: 'console', name: 'Verified RCON' },
        }),
      );
      expect(authorize).toHaveBeenCalledOnce();
      expect(authorize).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'globalban',
          serverIds: ['eu_1', 'eu_2'],
          playFabId: GLOBAL_PLAYER,
          durationMinutes: 60,
          idempotencyKey: key,
          actor: { source: 'ingame', playFabId: '1122334455667788', name: 'Mod' },
        }),
      );

      // A distinct broadcast with the same text is a new punishment with its own key.
      runtime.manager.emit('punishment', { ...broadcast, event: { ...event } });
      await runtime.drain();
      expect(persist).toHaveBeenCalledTimes(3);
      expect(persist.mock.calls[2]![0].idempotencyKey).not.toBe(key);
    });

    it('records the broadcast but copies nothing and admits nothing while it is off', async () => {
      const { app, persist } = syncSetup(false);
      const sync = vi.spyOn(GlobalPunishmentService.prototype, 'syncFromServer');
      await app.start();
      const runtime = app.services!;
      const authorize = vi.spyOn(runtime.policy, 'authorize');
      runtime.manager.emit('punishment', { serverId: 'eu_1', serverName: 'EU 1', event });
      await runtime.drain();
      expect(persist).toHaveBeenCalledOnce();
      expect(sync).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
      expect(runtime.manager.send).not.toHaveBeenCalled();
    });
  });

  describe('redelivery queue (#183)', () => {
    const entry: ClaimedRetryEntry = {
      operationId: '22222222-2222-4222-8222-222222222222',
      serverId: 'eu_1',
      origin: 'global',
      type: 'globalban',
      action: 'ban',
      kind: 'ban',
      playFabId: GLOBAL_PLAYER,
      playerName: 'Bob',
      durationMinutes: 60,
      reason: '',
      admin: { source: 'discord', discordId: '100000000000000003', name: 'Admin' },
      eventAt: new Date(),
      recordDate: new Date(),
      status: 'pending',
      attempts: 0,
      nextAttemptAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      purgeAt: new Date(Date.now() + 7_200_000),
      leaseId: 'lease',
    };

    it('builds its index before login, starts after RCON and posts dead letters to the punishments channel', async () => {
      const send = vi.fn().mockResolvedValue(undefined);
      const fetch = vi.fn().mockResolvedValue({ isSendable: () => true, send });
      const { app, config, discordStart } = setup((runtime) => {
        connectedState(runtime);
        vi.spyOn(runtime.discord.client.channels, 'fetch').mockImplementation(fetch);
      });
      config.servers[0]!.logChannels.punishments = '100000000000000040';
      const store = MongoGlobalRetryStore.prototype;
      vi.mocked(store.claimDue).mockResolvedValueOnce(entry);
      const resolve = vi.spyOn(store, 'resolve').mockResolvedValue(true);
      const redeliver = vi
        .spyOn(GlobalPunishmentService.prototype, 'redeliver')
        .mockResolvedValue({ status: 'refused', detail: 'Command not processed' });
      await app.start();
      const runtime = app.services!;
      expect(store.initialize).toHaveBeenCalledBefore(discordStart);
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(vi.mocked(store.claimExpired).mock.invocationCallOrder[0]).toBeGreaterThan(
        vi.mocked(runtime.manager.start).mock.invocationCallOrder[0]!,
      );
      expect(redeliver).toHaveBeenCalledWith(entry);
      expect(redeliver.mock.contexts[0]).toBe(runtime.globalPunishments);
      expect(resolve).toHaveBeenCalledWith(
        entry,
        expect.objectContaining({ resolution: 'refused' }),
      );
      expect(fetch).toHaveBeenCalledWith('100000000000000040');
      expect(send).toHaveBeenCalledWith({
        content:
          'EU 1 rejected the queued global ban of Bob (AABBCCDDEEFF0011) (Command not processed). It will not be retried.',
        allowedMentions: { parse: [] },
      });
    });

    it('logs a dead letter it cannot post when the server has no punishments channel, and warns at startup', async () => {
      const fetch = vi.fn();
      const { app } = setup((runtime) => {
        connectedState(runtime);
        vi.spyOn(runtime.discord.client.channels, 'fetch').mockImplementation(fetch);
      });
      const store = MongoGlobalRetryStore.prototype;
      vi.mocked(store.claimDue).mockResolvedValueOnce(entry);
      vi.spyOn(store, 'resolve').mockResolvedValue(true);
      vi.spyOn(GlobalPunishmentService.prototype, 'redeliver').mockResolvedValue({
        status: 'refused',
        detail: 'Command not processed',
      });
      const error = vi.spyOn(logger, 'error');
      const warn = vi.spyOn(logger, 'warn');
      await app.start();
      expect(warn).toHaveBeenCalledWith(
        { event: 'global_retry_no_punishments_channel', serverId: 'eu_1' },
        expect.any(String),
      );
      await vi.waitFor(() =>
        expect(error).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'global_retry_notify_failed',
            operationId: entry.operationId,
            err: expect.objectContaining({
              message: 'No punishments channel is configured for eu_1',
            }) as unknown,
          }),
          'Could not send the retry notification',
        ),
      );
      expect(fetch).not.toHaveBeenCalled();
    });

    it('does not start once command intake has stopped', async () => {
      const { deps, config } = setup();
      const runtime = deps.createServices(config, logger);
      const listeners = runtime.manager.listenerCount('stateChange');
      runtime.stopCommandIntake();
      runtime.startGlobalRetry();
      expect(runtime.manager.listenerCount('stateChange')).toBe(listeners);
      await nextTurn();
      expect(MongoGlobalRetryStore.prototype.claimExpired).not.toHaveBeenCalled();
      await runtime.discord.stop();
    });

    it('waits for late global outcome reconciliation in drain and drainReports', async () => {
      const { app } = setup();
      await app.start();
      const runtime = app.services!;
      for (const drain of [() => runtime.drain(), () => runtime.drainReports()]) {
        let release: (() => void) | undefined;
        vi.spyOn(runtime.globalPunishments, 'flush').mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
        let done = false;
        const draining = drain().then(() => {
          done = true;
        });
        await vi.waitFor(() => expect(release).toBeDefined());
        await nextTurn();
        expect(done).toBe(false);
        release!();
        await draining;
      }
    });

    it('stops with command intake and lets a running sweep finish before RCON closes', async () => {
      const { app } = setup(connectedState);
      await app.start();
      const runtime = app.services!;
      let release!: () => void;
      const makeDue = vi.mocked(MongoGlobalRetryStore.prototype.makeDue).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      reconnect(runtime);
      await vi.waitFor(() => expect(makeDue).toHaveBeenCalledWith('eu_1', expect.any(Date)));
      const claims = vi.mocked(MongoGlobalRetryStore.prototype.claimDue).mock.calls.length;
      const stopping = app.stop();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(runtime.manager.stop).not.toHaveBeenCalled();
      release();
      await stopping;
      expect(runtime.manager.stop).toHaveBeenCalledOnce();
      // The stopped worker neither finishes the held sweep's claims nor reacts to a reconnect.
      expect(MongoGlobalRetryStore.prototype.claimDue).toHaveBeenCalledTimes(claims);
      reconnect(runtime);
      expect(makeDue).toHaveBeenCalledOnce();
      expect(runtime.manager.listenerCount('stateChange')).toBe(0);
    });

    it('fails startup before Discord login when its index cannot be built', async () => {
      const { app, deps, discordStart, config } = setup();
      vi.mocked(MongoGlobalRetryStore.prototype.initialize).mockRejectedValue(
        new Error('retry index failed'),
      );
      await expect(app.start()).rejects.toThrow('retry index failed');
      expect(discordStart).not.toHaveBeenCalled();
      expect(app.services!.manager.start).not.toHaveBeenCalled();
      expect(deps.disconnect).toHaveBeenCalledOnce();
      const after = globalCommandContext(config, { player: GLOBAL_PLAYER });
      await commandHooks.globalUnbanCommand.execute(after.ctx);
      expect(after.reply).toHaveBeenLastCalledWith(commandHooks.GLOBAL_MESSAGES.notConfigured);
    });

    it('is neither built nor started when disabled, and commands still run without queueing', async () => {
      stubGlobalStorage();
      const { app, config } = setup((runtime) => {
        vi.spyOn(runtime.manager, 'send');
      });
      config.globalPunishments.retryQueue.enabled = false;
      config.servers[0]!.rcon.punishmentActor = { name: 'Verified RCON' };
      const store = MongoGlobalRetryStore.prototype;
      const enqueue = vi.spyOn(store, 'enqueue');
      await app.start();
      const runtime = app.services!;
      reconnect(runtime);
      // eu_1 never connected (RCON start is stubbed): the unban is skipped, not queued.
      const unban = globalCommandContext(config, { player: GLOBAL_PLAYER });
      await runtime.discord.registry.get('globalunban')!.execute(unban.ctx);
      expect(unban.reply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('Not applied: every server was skipped.') as unknown,
        }),
      );
      expect(runtime.manager.send).not.toHaveBeenCalled();
      for (const method of [store.initialize, store.claimExpired, store.claimDue, store.makeDue])
        expect(method).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });
  });
});
