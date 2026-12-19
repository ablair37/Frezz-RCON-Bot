import { EventEmitter } from 'node:events';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApplication } from '../../bootstrap.js';
import { parseConfig } from '../../config/index.js';
import { InfractionModel, PunishmentModel } from '../../db/index.js';
import { commands } from '../../discord/commands/index.js';
import { AutomodWordModel } from '../../features/automod/index.js';
import { installProcessHandlers } from '../../index.js';
import { InGameCommandRouter } from '../../ingame/router.js';
import {
  CHAT_FIXTURES,
  LOGIN_FIXTURES,
  PLAYFAB_ID_15,
  PLAYFAB_ID_A,
  PLAYFAB_ID_B,
} from '../../rcon/fixtures/mordhau-lines.js';
import type { ServerActorlessPunishmentEvent, ServerPunishmentEvent } from '../../servers/index.js';
import { FakeDiscordBoundary } from './fake-discord.js';
import { FakeMordhauRconServer } from './fake-rcon-server.js';

const APP_ID = '100000000000000099';
const GUILD_ID = '100000000000000001';
const MOD_ROLE_ID = '100000000000000003';
const MOD_USER_ID = '100000000000000050';

const CHANNELS = {
  euStatus: '100000000000000010',
  euChat: '100000000000000012',
  euPunishments: '100000000000000013',
  euActivity: '100000000000000014',
  euWanted: '100000000000000015',
  euAutomod: '100000000000000017',
  euAdminCalls: '100000000000000019',
  euWarns: '100000000000000020',
  euAudit: '100000000000000021',
  euEscalation: '100000000000000023',
  naChat: '100000000000000032',
  naPunishments: '100000000000000033',
  naActivity: '100000000000000034',
} as const;

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function payloadText(payload: unknown): string {
  return JSON.stringify(payload);
}

describe('application startup smoke test', () => {
  const cleanupTasks: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const task of cleanupTasks.splice(0).reverse()) {
      await Promise.resolve(task()).catch(() => undefined);
    }
  });

  it.each([false, true])('startup (actorless=%s)', async (actorlessPunishments) => {
    const logger = pino({ level: 'silent' });
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanupTasks.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    // 1. Real in-memory MongoDB replica set (required for punishment transaction counts).
    const replSet = await MongoMemoryReplSet.create({
      binary: { version: process.env.MONGOMS_VERSION ?? '7.0.14' },
      replSet: { count: 1 },
    });
    cleanupTasks.push(async () => {
      await replSet.stop();
    });
    const mongoUri = replSet.getUri('frezz_smoke');

    // Seed a banned word so AutoModService.start() loads an active matcher from MongoDB.
    const seedConn = await mongoose.createConnection(mongoUri).asPromise();
    try {
      const WordModel =
        seedConn.models.AutomodWord ??
        seedConn.model(AutomodWordModel.modelName, AutomodWordModel.schema);
      await WordModel.create({ word: 'badword', createdAt: new Date() });
    } finally {
      await seedConn.close();
    }

    // 2. Two local TCP fake Mordhau RCON servers speaking the real wire protocol.
    const eu1 = new FakeMordhauRconServer({
      actorlessPunishments,
      password: 'eu-smoke-password',
      initialPlayers: [{ playFabId: PLAYFAB_ID_B, name: 'Bob', ping: 42, team: 'Team 1' }],
      initialAdmins: [PLAYFAB_ID_15],
    });
    const na1 = new FakeMordhauRconServer({
      password: 'na-smoke-password',
      initialPlayers: [],
      initialAdmins: [PLAYFAB_ID_15],
    });
    await Promise.all([eu1.start(), na1.start()]);
    cleanupTasks.push(async () => {
      await eu1.stop();
      await na1.stop();
    });

    // 3. Fake Discord gateway / REST / webhook / PlayFab boundary (zero external network).
    const fakeDiscord = new FakeDiscordBoundary({
      appId: APP_ID,
      guildId: GUILD_ID,
      memberRoles: { [MOD_USER_ID]: [MOD_ROLE_ID] },
      playFabProfiles: {
        [PLAYFAB_ID_A]: { displayName: 'Rebus34' },
        [PLAYFAB_ID_B]: { displayName: 'Bob' },
      },
    });
    fakeDiscord.install();
    cleanupTasks.push(() => fakeDiscord.restore());

    // Spy on real in-game command registration without modifying src/bootstrap.ts.
    const registeredInGameNames: string[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalRegister = InGameCommandRouter.prototype.register;
    vi.spyOn(InGameCommandRouter.prototype, 'register').mockImplementation(function (
      this: InGameCommandRouter,
      definition,
    ) {
      registeredInGameNames.push(definition.name.toLowerCase());
      for (const alias of definition.aliases ?? []) {
        registeredInGameNames.push(alias.toLowerCase());
      }
      return originalRegister.call(this, definition);
    });

    // 4. Full validated config with every feature enabled on at least one server.
    const config = parseConfig(
      {
        discord: {
          guildId: GUILD_ID,
          roles: [
            {
              name: 'Moderator',
              ids: [MOD_ROLE_ID],
              commands: ['*'],
              receiveMentions: true,
            },
          ],
        },
        killstreaks: {
          messages: {
            '5': '{player} is on a 5 kill streak!',
          },
        },
        automod: {
          adminsBypass: true,
          infiniteDurationScaling: false,
          infractionDecayDays: 30,
          thresholds: [{ at: 1, action: 'message', message: 'Watch your language.' }],
        },
        warns: {
          infiniteDurationScaling: false,
          resetAfterDays: 30,
          thresholds: [{ at: 1, action: 'message', message: 'Warned.' }],
        },
        banLimits: {
          enabled: true,
          maxBanDurationMinutes: 20160,
          maxMuteDurationMinutes: 20160,
          allowPermanent: false,
        },
        servers: [
          {
            id: 'eu_1',
            name: 'Smoke EU #1',
            rcon: {
              host: '127.0.0.1',
              port: eu1.port,
              ...(actorlessPunishments
                ? { actorlessPunishments: true }
                : { punishmentActor: { name: 'RCON' } }),
            },
            adminListSaving: true,
            saveAdminActivity: true,
            teleportSystem: true,
            automod: true,
            whitelist: { enabled: false, kickOnlineOnEnable: false },
            killstreaks: { enabled: true, countBotKills: false },
            status: { channel: CHANNELS.euStatus, updateIntervalSeconds: 60 },
            mapVote: {
              enabled: true,
              voteDurationSeconds: 60,
              cooldownSeconds: 600,
              initialDelaySeconds: 0,
              threshold: 0.5,
              maps: ['Contraband', 'Camp', 'Grad'],
            },
            logChannels: {
              chat: CHANNELS.euChat,
              punishments: CHANNELS.euPunishments,
              activity: CHANNELS.euActivity,
              wanted: CHANNELS.euWanted,
              automod: CHANNELS.euAutomod,
              adminCalls: CHANNELS.euAdminCalls,
              warns: CHANNELS.euWarns,
              audit: CHANNELS.euAudit,
              escalation: CHANNELS.euEscalation,
            },
            ingameCommands: [
              'timeleft',
              'votemap',
              'cancelmapvote',
              'killstreak',
              'topkillstreak',
              'requestadmin',
              'ban',
              'kick',
              'mute',
              'unban',
              'unmute',
              'kill',
              'warn',
              'unwarn',
            ],
          },
          {
            id: 'na_1',
            name: 'Smoke NA #1',
            rcon: {
              host: '127.0.0.1',
              port: na1.port,
              punishmentActor: { name: 'RCON' },
            },
            adminListSaving: true,
            whitelist: { enabled: true, kickOnlineOnEnable: false },
            logChannels: {
              chat: CHANNELS.naChat,
              punishments: CHANNELS.naPunishments,
              activity: CHANNELS.naActivity,
            },
          },
        ],
      },
      {
        DISCORD_TOKEN: 'fake-smoke-discord-token',
        DISCORD_APP_ID: APP_ID,
        MONGODB_URI: mongoUri,
        PLAYFAB_CUSTOM_ID: 'fake-playfab-custom-id',
        RCON_PASSWORD_EU_1: 'eu-smoke-password',
        RCON_PASSWORD_NA_1: 'na-smoke-password',
      },
    );

    // Boot using the REAL productionDependencies (connectDatabase + createRuntimeServices).
    const app = createApplication(config, logger);
    cleanupTasks.push(() => app.stop());

    await app.start();

    const runtime = app.services;
    expect(runtime).toBeDefined();
    if (!runtime) {
      throw new Error('Expected runtime services after startup');
    }

    // Assertion 1: startup completes, each feature service reports started with listeners attached.
    expect(eu1.authCount).toBeGreaterThanOrEqual(1);
    expect(na1.authCount).toBeGreaterThanOrEqual(1);
    expect([...eu1.subscribedChannels].sort()).toEqual([
      'chat',
      'killfeed',
      'login',
      'matchstate',
      'punishment',
    ]);
    expect([...na1.subscribedChannels].sort()).toEqual([
      'chat',
      'killfeed',
      'login',
      'matchstate',
      'punishment',
    ]);
    expect(eu1.receivedCommands).toEqual(
      expect.arrayContaining(['info', 'playerlist', 'adminlist']),
    );
    expect(na1.receivedCommands).toEqual(
      expect.arrayContaining(['info', 'playerlist', 'adminlist']),
    );

    expect(runtime.manager.getServerState('eu_1')?.connected).toBe(true);
    expect(runtime.manager.getServerState('na_1')?.connected).toBe(true);
    expect(runtime.relay.getSnapshot().running).toBe(true);
    expect(runtime.manager.listenerCount('chat')).toBeGreaterThanOrEqual(3); // ChatRelay, AutoMod, InGameCommandRouter
    expect(runtime.manager.listenerCount('login')).toBeGreaterThanOrEqual(3); // ActivityFeed, AutoMod, Whitelist
    expect(runtime.manager.listenerCount('logout')).toBeGreaterThanOrEqual(3); // ActivityFeed, Killstreaks, MapVote
    expect(runtime.manager.listenerCount('punishment')).toBeGreaterThanOrEqual(2); // AdminGuard, PunishmentService
    expect(runtime.manager.listenerCount('matchstate')).toBeGreaterThanOrEqual(3); // ActivityFeed, Killstreaks, MapVote
    expect(runtime.manager.listenerCount('killfeed')).toBeGreaterThanOrEqual(1); // Killstreaks
    expect(runtime.manager.listenerCount('adminListDiff')).toBeGreaterThanOrEqual(2); // AdminGuard, AdminActivity
    expect(runtime.manager.listenerCount('stateChange')).toBeGreaterThanOrEqual(5);
    expect(runtime.manager.listenerCount('serverDown')).toBeGreaterThanOrEqual(1);
    expect(runtime.manager.listenerCount('serverUp')).toBeGreaterThanOrEqual(1);

    await waitFor(
      () => fakeDiscord.channelMessages.some((m) => m.channelId === CHANNELS.euStatus),
      'initial status embed posted',
    );

    // Assertion 2: Discord commands registered and in-game registry has no duplicates.
    expect(fakeDiscord.registeredCommands).toHaveLength(commands.length);
    const discordNames = fakeDiscord.registeredCommands.map((cmd) => cmd.name);
    expect(new Set(discordNames).size).toBe(discordNames.length);
    expect(discordNames).toEqual(
      expect.arrayContaining([
        'kick',
        'ban',
        'history',
        'automod',
        'whitelist',
        'killstreaks',
        'rcon',
        'players',
        'server',
      ]),
    );

    expect(registeredInGameNames.length).toBeGreaterThan(0);
    expect(new Set(registeredInGameNames).size).toBe(registeredInGameNames.length);
    expect(registeredInGameNames).toEqual(
      expect.arrayContaining([
        'timeleft',
        'votemap',
        'cancelmapvote',
        'kick',
        'ban',
        'warn',
        'killstreak',
        'requestadmin',
        'link',
      ]),
    );

    // Assertion 3: player join on fake server produces the activity-feed post.
    eu1.addPlayer(PLAYFAB_ID_A, 'Rebus34');
    eu1.broadcast(LOGIN_FIXTURES.joinDocumented);
    await waitFor(
      () =>
        fakeDiscord.channelMessages.some(
          (m) =>
            m.channelId === CHANNELS.euActivity &&
            payloadText(m.payload).includes('Rebus34') &&
            payloadText(m.payload).includes(PLAYFAB_ID_A),
        ),
      'activity-feed join post',
    );

    // Assertion 4: chat line reaches chat relay, and banned word reaches AutoMod.
    eu1.broadcast(CHAT_FIXTURES.allSimple);
    await waitFor(
      () =>
        fakeDiscord.webhookPosts.some(
          (p) =>
            p.channelId === CHANNELS.euChat &&
            payloadText(p.body).includes('Alice') &&
            payloadText(p.body).includes('hello everyone'),
        ),
      'chat relay webhook post',
    );

    eu1.broadcast(`Chat: ${PLAYFAB_ID_B}, Bob, (ALL) you are a badword`);
    await waitFor(
      async () =>
        (await InfractionModel.countDocuments({ playFabId: PLAYFAB_ID_B })) === 1 &&
        eu1.sayMessages.some((msg) => msg.includes('Watch your language.')) &&
        fakeDiscord.channelMessages.some(
          (m) =>
            m.channelId === CHANNELS.euAutomod &&
            payloadText(m.payload).includes('Bob') &&
            payloadText(m.payload).includes('badword'),
        ),
      'AutoMod infraction + alert + in-game message',
    );

    // Assertion 5: in-game `!timeleft` round-trips to the fake server.
    eu1.broadcast(`Chat: ${PLAYFAB_ID_A}, Rebus34, (ALL) !timeleft`);
    await waitFor(
      () =>
        eu1.receivedCommands.includes('getmatchduration') &&
        eu1.sayMessages.some((msg) => msg.includes('Time remaining: 12m 34s.')),
      'in-game !timeleft round-trip',
    );

    // Assertion 6: Discord `/kick` round-trips -> RCON command sent, echo received & suppressed (recorded once), report posted.
    let sawKickEcho = false;
    const onPunishmentEcho = (payload: ServerPunishmentEvent): void => {
      if (
        payload.serverId === 'eu_1' &&
        payload.event.action === 'kick' &&
        payload.event.targetId.toUpperCase() === PLAYFAB_ID_A.toUpperCase()
      ) {
        sawKickEcho = true;
      }
    };
    const onActorlessEcho = (payload: ServerActorlessPunishmentEvent): void => {
      if (payload.serverId === 'eu_1' && payload.event.action === 'kick') {
        expect(payload.event.targetId).toBe(PLAYFAB_ID_A);
        expect(payload.correlation).toBe('possible_bot_echo');
        sawKickEcho = true;
      }
    };
    if (actorlessPunishments) runtime.manager.on('actorlessPunishment', onActorlessEcho);
    else runtime.manager.on('punishment', onPunishmentEcho);
    try {
      const kickReply = await fakeDiscord.dispatchSlashCommand({
        commandName: 'kick',
        userId: MOD_USER_ID,
        username: 'ModAdam',
        roleIds: [MOD_ROLE_ID],
        stringOptions: {
          server: 'eu_1',
          player: PLAYFAB_ID_A,
          reason: 'Smoke test kick',
        },
      });
      expect(kickReply.replies.length).toBeGreaterThanOrEqual(1);
      expect(eu1.receivedCommands).toContain(`kick ${PLAYFAB_ID_A} Smoke test kick`);

      await waitFor(
        () =>
          fakeDiscord.channelMessages.some(
            (m) =>
              m.channelId === CHANNELS.euPunishments &&
              payloadText(m.payload).includes('KICK') &&
              payloadText(m.payload).includes(PLAYFAB_ID_A),
          ),
        'Discord kick punishment report posted',
      );
      await waitFor(() => sawKickEcho, 'RCON Punishment kick echo received by ServerManager');
    } finally {
      runtime.manager.off('punishment', onPunishmentEcho);
      runtime.manager.off('actorlessPunishment', onActorlessEcho);
    }

    await runtime.drain();
    const kickDocs = await PunishmentModel.find({ playFabId: PLAYFAB_ID_A, type: 'kick' }).lean();
    expect(kickDocs).toHaveLength(1);
    expect(kickDocs[0]?.admin.source).toBe('discord');
    expect(kickDocs[0]?.admin.discordId).toBe(MOD_USER_ID);

    // Assertion 7: SIGTERM-style stop finishes within 10s with zero unhandled rejections and zero listeners.
    const fakeHost = new EventEmitter() as EventEmitter & { exit: (code: number) => void };
    let exitCode: number | undefined;
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    fakeHost.exit = (code: number) => {
      exitCode = code;
      resolveExit();
    };

    const handlers = installProcessHandlers({
      logger,
      closeLogger: () => Promise.resolve(),
      shutdownHandlers: [{ name: 'application', stop: () => app.stop() }],
      timeoutMs: 10_000,
      host: fakeHost,
      emergency: () => undefined,
    });
    cleanupTasks.push(() => handlers.dispose());

    const stopStart = Date.now();
    fakeHost.emit('SIGTERM');
    await exited;
    const stopElapsedMs = Date.now() - stopStart;

    expect(exitCode).toBe(0);
    expect(stopElapsedMs).toBeLessThan(10_000);
    expect(unhandledRejections).toEqual([]);

    const remainingManagerListeners = runtime.manager
      .eventNames()
      .reduce((sum, eventName) => sum + runtime.manager.listenerCount(eventName), 0);
    expect(remainingManagerListeners).toBe(0);
    expect(runtime.discord.client.eventNames()).toEqual([]);
    expect(fakeDiscord.destroyed).toBe(true);
    expect(mongoose.connection.readyState).toBe(0);
    expect(eu1.activeSocketCount).toBe(0);
    expect(na1.activeSocketCount).toBe(0);
  });
});
