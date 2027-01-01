import { randomUUID } from 'node:crypto';
import { MapVoteService } from './features/mapvote/index.js';
import {
  AnnouncementService,
  MongoAnnouncementStore,
  setDefaultAnnouncementsService,
} from './features/announcements/index.js';
import {
  MongoTeleportStore,
  TeleportService,
  setDefaultTeleportService,
} from './features/teleport/index.js';
import { escapeDiscordText } from './features/moderation/report.js';
import { escapeMarkdown, MessageFlags } from 'discord.js';
import {
  createAppealHandler,
  createAppealTransport,
  createEscalationHandler,
  createEscalationTransport,
} from './discord/components/index.js';
import {
  AppealModel,
  AppealService,
  MongoAppealStore,
  createAppealUnbanExecutor,
} from './features/appeals/index.js';
import { EscalationModel } from './features/moderation/escalation-store.js';
import type { Logger } from 'pino';
import type { AppConfig } from './config/index.js';
import { connectDatabase, disconnectDatabase, PlayerCacheModel } from './db/index.js';
import { createDiscordBot } from './discord/client.js';
import {
  commands,
  setDefaultAdminService,
  setDefaultInfoServerManager,
  setDefaultRconServerManager,
  setDefaultRconAuditSink,
  setDefaultKillstreaksSource,
  setDefaultModerationDeps,
  setDefaultGlobalModerationDeps,
  setDefaultModerationAuditSink,
  setDefaultLookupPlayerService,
  createDiscordModerationAuditSink,
} from './discord/commands/index.js';
import {
  AutoModService,
  setDefaultAutoModService,
  MongoWordListStore,
  MongoInfractionStore,
} from './features/automod/index.js';
import {
  WarnService,
  MongoWarnStore,
  createRconWarnExecutor,
  createWarnReporter,
  setDefaultWarnCommandOptions,
} from './features/warns/index.js';
import { ActivityFeed, createMongoBanHistoryProvider } from './features/activity/index.js';
import {
  AdminGuard,
  createGuardedEchoRegistrar,
  formatAdminGuardAlert,
} from './features/adminguard/index.js';
import { AdminService, isAdminCommandRejectedResponse } from './features/admins/index.js';
import { createPolicyNotifications } from './policy-notifications.js';
import { ChatRelay } from './features/chatlog/index.js';
import { defaultAdminIdentityService } from './features/identity/index.js';
import { createKillstreakChannelSender, KillstreakTracker } from './features/killstreaks/index.js';
import {
  buildModWatchTargets,
  formatModWatchAlert,
  ModWatchService,
} from './features/modwatch/index.js';
import {
  createEscalationExecutor,
  EscalationService,
  MongoEscalationStore,
  MongoModerationStore,
  PunishmentService,
  ModerationPolicy,
  MongoModerationPolicyStore,
  createPunishmentPolicyCheck,
  createPolicyWebhookPoster,
  createPunishmentSyncHandler,
  GlobalPunishmentService,
  MongoGlobalRetryStore,
  startGlobalPunishmentRetry,
  type GlobalRetryWorker,
} from './features/moderation/index.js';
import {
  createDiscordStatusApi,
  MongoStatusMessageStore,
  StatusUpdater,
} from './features/status/index.js';
import {
  MongoWhitelistStore,
  WhitelistService,
  setDefaultWhitelistService,
} from './features/whitelist/index.js';
import { InGameCommandRouter } from './ingame/router.js';
import {
  registerDefaultInGameCommands,
  type DefaultInGameCommandOptions,
} from './ingame/commands/index.js';
import { createPlayFabService } from './services/index.js';
import {
  ServerManager,
  type ServerDownEvent,
  type ServerUpEvent,
  type ServerPunishmentEvent,
  type ServerChatEvent,
} from './servers/index.js';
import {
  createGlobalRetryNotifier,
  createPunishmentReportSink,
  createWebhookResolver,
  sendChannelMessage,
} from './bootstrap-discord.js';
import { createAppealGlobalUnban } from './bootstrap-global.js';

/**
 * Appeal panel and ticket reconciliation run after login and before RCON, AdminGuard and AutoMod
 * start; reconciling the 50-ticket category cap against a degraded Discord or MongoDB could
 * otherwise hold them back for minutes (#180).
 */
const APPEAL_HOUSEKEEPING_DEADLINE_MS = 30_000;

/** Construct the production graph without opening connections. */
export function createRuntimeServices(config: AppConfig, logger: Logger) {
  const pending = new Set<Promise<unknown>>();
  const pendingEvents = new Set<Promise<unknown>>();
  let acceptingCommands = false;
  let teleportReady = false;
  let intakeStopped = false;
  let detachKillstreaks: (() => void) | undefined;
  for (const server of config.servers) {
    if (
      !server.rcon.punishmentActor &&
      !server.rcon.actorlessPunishments &&
      (server.automod || config.warns.thresholds.some((step) => step.action !== 'message'))
    ) {
      logger.warn(
        { serverId: server.id },
        'Missing punishmentActor or actorlessPunishments: automated punishments will fail closed on this server',
      );
    }
  }
  const manager = new ServerManager({
    servers: config.servers,
    discordRoles: config.discord.roles,
    logger,
  });
  const announcements = new AnnouncementService({
    servers: config.servers,
    manager,
    store: new MongoAnnouncementStore(),
    logger,
  });
  const escalationConfig = {
    ...config,
    servers: config.servers.filter(
      (server) =>
        server.logChannels.escalation &&
        server.logChannels.punishments &&
        (server.rcon.punishmentActor || server.rcon.actorlessPunishments),
    ),
  };
  const pendingEscalations = new Set<Promise<boolean>>();
  const pendingAppeals = new Set<Promise<boolean>>();
  let acceptingAppeals = false;
  let handleAppeal: ReturnType<typeof createAppealHandler> | undefined;
  let handleEscalation: ReturnType<typeof createEscalationHandler> | undefined;
  const discord = createDiscordBot({
    async componentHandler(interaction) {
      if (
        (interaction.isButton() || interaction.isModalSubmit()) &&
        interaction.customId.startsWith('xapl:')
      ) {
        if (!acceptingCommands || (config.appeals.enabled && !acceptingAppeals)) {
          await interaction.reply({
            content: 'The bot is starting or stopping; try again once it is ready.',
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
          return true;
        }
        if (!handleAppeal) {
          await interaction.reply({
            content: 'Ban appeals are not available here.',
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
          return true;
        }
        const task = handleAppeal(interaction);
        pendingAppeals.add(task);
        try {
          return await task;
        } finally {
          pendingAppeals.delete(task);
        }
      }
      if (
        (!interaction.isButton() && !interaction.isModalSubmit()) ||
        !interaction.customId.startsWith('xesc:')
      )
        return false;
      if (!acceptingCommands || !handleEscalation) {
        await interaction.reply({
          content: 'Ban escalation is currently unavailable.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return true;
      }
      const task = handleEscalation(interaction);
      pendingEscalations.add(task);
      try {
        return await task;
      } finally {
        pendingEscalations.delete(task);
      }
    },
    config,
    logger,
    commands: commands.map((command) => ({
      ...command,
      execute(ctx) {
        if (!acceptingCommands)
          return ctx.reply('The bot is stopping; try again after it restarts.');
        const task = Promise.resolve().then(() => command.execute(ctx));
        track(task, 'Discord command', false, false);
        return task;
      },
    })),
  });
  const resolveWebhook = createWebhookResolver(discord.client);
  const playfab = createPlayFabService({
    playFabCustomId: config.env.PLAYFAB_CUSTOM_ID,
    steamApiKey: config.env.STEAM_API_KEY,
    cacheModel: PlayerCacheModel,
    logger,
  });
  const modWatch = new ModWatchService({
    targets: buildModWatchTargets(config.servers),
    listServers: () => playfab.listGameServers(),
    async notify(alert) {
      const sent = await sendChannelMessage(discord.client, alert.channelId, {
        content: formatModWatchAlert(alert, escapeMarkdown),
        allowedMentions: { parse: [], roles: [...alert.pingRoleIds] },
      });
      // Not posted means not delivered: reject so the watch retries instead of going quiet.
      if (!sent) throw new Error(`Mod watch alert for ${alert.serverId} was not posted`);
    },
    logger,
  });
  const transport = createEscalationTransport(escalationConfig, discord.client.rest);
  const plainReport = createPunishmentReportSink(config, discord.client);
  const punishments = new PunishmentService({
    store: new MongoModerationStore(),
    playerLookup: playfab,
    identityResolver: {
      async resolveAdmin(input) {
        if (!input.playFabId && !input.discordId) return null;
        const identity = await defaultAdminIdentityService.resolveIdentity({
          playFabId: input.playFabId,
          discordId: input.discordId,
        });
        return identity
          ? {
              name: identity.displayName,
              playFabId: identity.playFabId,
              discordId: identity.discordId,
            }
          : null;
      },
    },
    async reportSink(punishment, payload) {
      try {
        if (await transport.report(punishment, payload)) return true;
      } catch (error) {
        logger.warn(
          { err: error, serverId: punishment.serverId },
          'Escalation report failed; sending plain report',
        );
      }
      return plainReport(punishment, payload);
    },
    logger,
  });
  const guard = new AdminGuard({
    config,
    manager,
    logger,
    alertSink: async (alert) => {
      await sendChannelMessage(discord.client, alert.channelId, {
        content: formatAdminGuardAlert(alert).slice(0, 2000),
        allowedMentions: { parse: [], roles: [...alert.pingRoleIds] },
      });
    },
  });
  const admins = new AdminService({
    logger,
    manager: {
      async send(serverId, command) {
        const mutation = /^(addadmin|removeadmin) ([0-9A-F]{14,16})$/i.exec(command);
        if (!mutation) return manager.send(serverId, command);
        const action = mutation[1]!.toLowerCase() === 'addadmin' ? 'add' : 'remove';
        const adminId = mutation[2]!.toUpperCase();
        const cancel = guard.authorizeAdminChange(serverId, { action, adminId });
        // Keep the approval only while the outcome is unknown: the packet reached the socket
        // but the reply was lost (throw after dispatch) or is empty/unrecognized. The change
        // may have applied, and cancelling would make AdminGuard roll it back (#184). A send
        // that never dispatched (not started, queue full, timed out or aborted while queued)
        // or an explicit game rejection cannot have applied, so the approval is withdrawn and
        // cannot authorize a later unrelated change. An unused approval expires on its TTL.
        let dispatched = false;
        let response: string;
        try {
          response = await manager.send(serverId, command, {
            onDispatched: () => {
              dispatched = true;
            },
          });
        } catch (error) {
          if (!dispatched) cancel();
          throw error;
        }
        if (isAdminCommandRejectedResponse(response)) cancel();
        return response;
      },
      getServer: manager.getServer.bind(manager),
      getAllServers: manager.getAllServers.bind(manager),
      isLiveAdmin: manager.isLiveAdmin.bind(manager),
      setLiveAdmin(serverId, id, present) {
        const updated = manager.setLiveAdmin(serverId, id, present);
        if (updated) {
          // AdminService calls this only after a successful command. Preserve all other
          // expected entries, including unresolved unauthorized changes in the live cache.
          const expected = guard.getExpectedAdminList(serverId);
          if (expected) {
            const next = new Set(expected);
            if (present) next.add(id.toUpperCase());
            else next.delete(id.toUpperCase());
            guard.setExpectedAdminList(serverId, next);
          } else {
            guard.authorizeAdminChange(serverId, {
              action: present ? 'add' : 'remove',
              adminId: id,
            });
          }
        }
        return updated;
      },
    },
  });
  const whitelist = new WhitelistService({
    store: new MongoWhitelistStore(),
    manager,
    servers: config.servers,
    logger,
  });
  const reportKillstreak = createKillstreakChannelSender(
    config.servers,
    async (channelId, payload) => {
      await sendChannelMessage(discord.client, channelId, payload);
    },
  );
  const killstreaks = new KillstreakTracker({
    servers: config.servers,
    messages: config.killstreaks.messages,
    manager,
    report: (serverId, message) => {
      // Also gates continuations of an event whose earlier announcement was still pending.
      if (!acceptingCommands) return;
      const task = Promise.resolve(reportKillstreak(serverId, message));
      // Track and log Discord delivery for shutdown without delaying later in-game lines.
      track(task, 'killstreak report');
    },
    logger,
  });
  const feedServers = config.servers.filter(
    (server) => server.logChannels.activity || server.logChannels.wanted,
  );
  const activityFeed = feedServers.length
    ? new ActivityFeed({
        config: { servers: feedServers },
        manager,
        logger,
        banHistory: createMongoBanHistoryProvider(),
        sink: async (post) => {
          await sendChannelMessage(discord.client, post.channelId, {
            content: post.content.slice(0, 2000),
          });
        },
      })
    : undefined;
  const relay = new ChatRelay({
    config,
    manager,
    logger,
    resolveWebhookUrl: (server) => resolveWebhook(server.logChannels?.chat),
  });
  const status = new StatusUpdater({
    servers: config.servers,
    manager,
    discord: createDiscordStatusApi(discord.client),
    store: new MongoStatusMessageStore(),
    logger,
  });
  const teleportStore = new MongoTeleportStore();
  const teleport = new TeleportService({
    store: teleportStore,
    manager,
    servers: config.servers,
    logger,
  });
  const router = new InGameCommandRouter({ config, manager, logger });
  const policyStore = new MongoModerationPolicyStore();
  async function getRoleIds(discordId: string) {
    const guild = await discord.client.guilds.fetch(config.discord.guildId);
    const member = await guild.members.fetch({ user: discordId, force: true });
    return [...member.roles.cache.keys()];
  }
  const policy = new ModerationPolicy({
    limits: config.banLimits,
    servers: config.servers,
    roles: config.discord.roles,
    identities: defaultAdminIdentityService,
    store: policyStore,
    logger,
    getRoleIds,
    postAudit: createPolicyWebhookPoster((channelId) => resolveWebhook(channelId)),
  });
  const policyNotifications = createPolicyNotifications(policy, logger);
  const isActorless = (serverId: string) =>
    config.servers.find((server) => server.id === serverId)?.rcon.actorlessPunishments === true;
  const getEchoAdmin = (serverId: string) => {
    // Satisfy the caller interface without inventing an actor. The registrar below never stores this.
    if (isActorless(serverId)) return { source: 'unknown' as const };
    const actor = config.servers.find((server) => server.id === serverId)?.rcon.punishmentActor;
    if (!actor)
      throw new Error('Configure the verified RCON punishment actor before enabling moderation');
    return { source: 'console' as const, ...actor };
  };
  const registerNamedEcho = createGuardedEchoRegistrar({
    registerExpectedEcho: (input) => punishments.registerExpectedEcho(input),
    guard,
    getEchoAdmin,
  });
  const commandPunishments: DefaultInGameCommandOptions['moderation']['punishments'] = {
    recordPunishment: punishments.recordPunishment.bind(punishments),
    // Cancelling a rejected dispatch must clear the guard's note too (#149).
    registerExpectedEcho: (input) =>
      isActorless(input.serverId) ? () => undefined : registerNamedEcho(input),
  };
  if (escalationConfig.servers.length) {
    const store = new MongoEscalationStore();
    const service = new EscalationService({
      config: escalationConfig,
      store,
      identities: defaultAdminIdentityService,
      getRoleIds,
      apply: createEscalationExecutor({
        manager,
        policy,
        store,
        punishments: {
          recordPunishment: commandPunishments.recordPunishment,
          registerCancellableExpectedEcho: commandPunishments.registerExpectedEcho,
        },
      }),
      post: transport.post,
      update: transport.update,
    });
    handleEscalation = createEscalationHandler(escalationConfig, service);
  }
  const checkLimits = createPunishmentPolicyCheck(policy);
  // One service for the /global commands, syncServerPunishments, appeals and redelivery, so all
  // global operations on a player share its queue and the verified RCON echo.
  const globalRetryStore = config.globalPunishments.retryQueue.enabled
    ? new MongoGlobalRetryStore()
    : undefined;
  const globalPunishments = new GlobalPunishmentService({
    config,
    manager,
    recorder: commandPunishments,
    logger,
    ...(globalRetryStore ? { retryQueue: globalRetryStore } : {}),
  });
  const syncPunishment = config.syncServerPunishments
    ? createPunishmentSyncHandler({ config, service: globalPunishments, policy, logger })
    : undefined;
  let globalRetry: GlobalRetryWorker | undefined;
  const appealTransport = config.appeals.enabled
    ? createAppealTransport(config, discord.client.rest, () => discord.client.user?.id)
    : undefined;
  let appeals: AppealService | undefined;
  if (appealTransport) {
    const store = new MongoAppealStore();
    appeals = new AppealService({
      config,
      store,
      identities: defaultAdminIdentityService,
      getRoleIds,
      createTicket: appealTransport.createTicket,
      update: appealTransport.update,
      deleteTicket: appealTransport.deleteTicket,
      listTickets: appealTransport.listTickets,
      apply: createAppealUnbanExecutor({
        manager,
        checkLimits,
        store,
        punishments: {
          recordPunishment: commandPunishments.recordPunishment,
          registerCancellableExpectedEcho: commandPunishments.registerExpectedEcho,
        },
        globalUnban: createAppealGlobalUnban({ service: globalPunishments, checkLimits, store }),
      }),
      // Set together with `globalUnban` above: a global ban is approvable only through it.
      globalUnbanAvailable: true,
    });
    handleAppeal = createAppealHandler(config, appeals);
  }
  const moderation: DefaultInGameCommandOptions['moderation'] = {
    config,
    logger,
    punishments: commandPunishments,
    getEchoAdmin,
    checkLimits,
  };
  const warns = new WarnService({
    settings: config.warns,
    store: new MongoWarnStore(),
    execute: createRconWarnExecutor({
      servers: config.servers,
      manager,
      punishments: commandPunishments,
    }),
    report: createWarnReporter({
      punishments,
      post: async (serverId, payload) => {
        await sendChannelMessage(
          discord.client,
          config.servers.find((server) => server.id === serverId)?.logChannels.warns,
          { content: payload.content, allowedMentions: { parse: [] } },
        );
      },
    }),
  });
  const warnOptions = {
    service: warns,
    players: (serverId: string) =>
      manager
        .getOnlinePlayers(serverId)
        .map((player) => ({ id: player.playFabId, name: player.name })),
  };
  const automod = new AutoModService({
    config,
    manager: {
      on: manager.on.bind(manager),
      off: manager.off.bind(manager),
      isLiveAdmin: manager.isLiveAdmin.bind(manager),
      send(serverId, command, options) {
        if (/^(kick|ban|mute)\s/i.test(command)) getEchoAdmin(serverId);
        return manager.send(serverId, command, options);
      },
    },
    words: new MongoWordListStore(),
    infractions: new MongoInfractionStore(),
    punishments: commandPunishments,
    logger,
    alertSink: async (alert) => {
      await sendChannelMessage(discord.client, alert.channelId, {
        content:
          `AutoMod ${alert.kind} on ${escapeDiscordText(alert.serverName)}: ${escapeDiscordText(alert.playerName)} (${alert.playFabId})\n${alert.action ?? 'No action'}: ${alert.outcome}; count: ${alert.count ?? 'unknown'}; duration: ${alert.durationMinutes ?? 'n/a'} minutes\n${escapeDiscordText(alert.detail ?? alert.matchedWords.join(', '))}${alert.text ? `\nText: ${escapeDiscordText(alert.text)}` : ''}`.slice(
            0,
            2000,
          ),
        allowedMentions: { parse: [] },
      });
    },
  });
  const mapvote = new MapVoteService({ servers: config.servers, manager, logger });
  registerDefaultInGameCommands(router, {
    mapvote,
    manager,
    killstreaks,
    moderation,
    teleport,
    warns: warnOptions,
    requestAdmin: {
      config,
      logger,
      resolveWebhookUrl: (server) => resolveWebhook(server.logChannels?.adminCalls),
    },
  });

  function track(
    operation: Promise<unknown>,
    label: string,
    events = false,
    logError = true,
  ): void {
    const tasks = events ? pendingEvents : pending;
    const task = operation
      .catch((error: unknown) => {
        if (logError) logger.error({ err: error, service: label }, 'Runtime event handler failed');
      })
      .finally(() => {
        tasks.delete(task);
      });
    tasks.add(task);
  }
  // One key per broadcast: a re-delivered broadcast reuses it, so it is recorded once and the
  // sync handler sees `record.duplicate` instead of copying it again. Keyed by the event object:
  // the RCON client emits each broadcast packet once and never replays, and a punishment line
  // carries no id or timestamp, so a second identical line is a new punishment, not a re-delivery.
  const broadcastKeys = new WeakMap<ServerPunishmentEvent['event'], string>();
  const onPunishment = (event: ServerPunishmentEvent): void => {
    const idempotencyKey = broadcastKeys.get(event.event) ?? randomUUID();
    broadcastKeys.set(event.event, idempotencyKey);
    track(
      (async () => {
        const handled = await punishments.handlePunishmentBroadcast(event.serverId, event.event, {
          serverName: event.serverName,
          idempotencyKey,
        });
        if (syncPunishment) await syncPunishment(event, handled);
      })(),
      'punishments',
      true,
    );
  };
  const onChatCommand = (event: ServerChatEvent): void => {
    if (acceptingCommands) track(router.handleChatEvent(event), 'in-game command');
  };
  const onDown = (event: ServerDownEvent): void => {
    track(
      sendChannelMessage(discord.client, event.channelId, {
        content: `${event.pingRoleIds.map((id) => `<@&${id}>`).join(' ')}\n${escapeMarkdown(event.serverName)} has been offline for ${event.afterMinutes} minutes.`,
        allowedMentions: { parse: [], roles: [...event.pingRoleIds] },
      }),
      'serverDown',
      true,
    );
  };
  const onUp = (event: ServerUpEvent): void => {
    track(
      sendChannelMessage(discord.client, event.channelId, {
        content: `${escapeMarkdown(event.serverName)} is back online.`,
      }),
      'serverUp',
      true,
    );
  };
  return {
    manager,
    discord,
    guard,
    admins,
    whitelist,
    activityFeed,
    killstreaks,
    mapvote,
    relay,
    status,
    router,
    punishments,
    playfab,
    modWatch,
    policy,
    policyStore,
    policyNotifications,
    teleportStore,
    teleport,
    warns,
    automod,
    appeals,
    announcements,
    globalPunishments,
    async initializeTeleport() {
      try {
        await teleportStore.initialize();
        teleportReady = true;
        setDefaultTeleportService(teleport);
      } catch (error) {
        teleportReady = false;
        teleport.disable();
        setDefaultTeleportService(undefined);
        logger.error(
          { err: error },
          'Teleport store initialization failed; disabling teleport features so startup can continue',
        );
      }
    },
    async initializeEscalations() {
      if (handleEscalation) await EscalationModel.createIndexes();
    },
    async initializeAppeals() {
      if (appeals) await AppealModel.createIndexes();
    },
    /**
     * Pin the panel and delete orphaned tickets, within one aggregate startup deadline. At the
     * deadline or a stop request, startup moves on; reconciliation starts no further read or
     * delete, and its in-flight step is tracked so shutdown drains it before Discord and MongoDB
     * close.
     */
    async startAppeals(stop: AbortSignal) {
      if (!appealTransport || !appeals || stop.aborted) return;
      const transport = appealTransport;
      const service = appeals;
      const cutShort = new AbortController();
      const housekeeping = (async () => {
        try {
          await transport.ensurePanel(cutShort.signal);
        } catch (error) {
          logger.warn({ err: error }, 'Appeal panel setup failed; startup will continue');
        }
        if (cutShort.signal.aborted) return;
        try {
          const removed = await service.reconcileTickets(cutShort.signal);
          logger.info(
            { removed, complete: !cutShort.signal.aborted },
            cutShort.signal.aborted
              ? 'Appeal ticket reconciliation stopped early; the next startup checks the remaining tickets'
              : 'Appeal ticket reconciliation finished',
          );
        } catch (error) {
          logger.warn({ err: error }, 'Appeal ticket reconciliation failed; startup will continue');
        }
      })();
      const onStop = () => cutShort.abort('stop');
      stop.addEventListener('abort', onStop, { once: true });
      const deadline = setTimeout(
        () => cutShort.abort('deadline'),
        APPEAL_HOUSEKEEPING_DEADLINE_MS,
      );
      try {
        await Promise.race([
          housekeeping,
          new Promise<void>((resolve) =>
            cutShort.signal.addEventListener('abort', () => resolve(), { once: true }),
          ),
        ]);
      } finally {
        clearTimeout(deadline);
        stop.removeEventListener('abort', onStop);
      }
      if (!cutShort.signal.aborted) return;
      track(housekeeping, 'appeal housekeeping');
      if (cutShort.signal.reason === 'deadline') {
        logger.warn(
          { deadlineMs: APPEAL_HOUSEKEEPING_DEADLINE_MS },
          'Appeal housekeeping passed its startup deadline; startup continues and ticket reconciliation stops after its current step',
        );
      } else {
        logger.info('Appeal housekeeping stopped by shutdown');
      }
    },
    enableAppeals() {
      if (!intakeStopped) acceptingAppeals = true;
    },
    async initializeGlobalRetry() {
      await globalRetryStore?.initialize();
    },
    startGlobalRetry() {
      if (!globalRetryStore || intakeStopped || globalRetry) return;
      for (const server of config.servers)
        if (!server.ignoreGlobalPunishments && !server.logChannels.punishments)
          logger.warn(
            { event: 'global_retry_no_punishments_channel', serverId: server.id },
            'No punishments channel for this server: its global retry notices are only logged',
          );
      globalRetry = startGlobalPunishmentRetry({
        config,
        manager,
        service: globalPunishments,
        store: globalRetryStore,
        notify: createGlobalRetryNotifier(config, discord.client),
        logger,
      });
    },
    async stopGlobalRetry() {
      await globalRetry?.stop();
    },
    stopCommandIntake() {
      acceptingCommands = false;
      detachKillstreaks?.();
      acceptingAppeals = false;
      mapvote.stop();
      if (!intakeStopped) {
        intakeStopped = true;
        // Detaches synchronously; queued AutoMod work drains with RCON still connected.
        track(automod.stop(), 'AutoMod shutdown');
        // Detach timers/listeners now; drain accepted sends before RCON closes.
        track(announcements.stop({ timeoutMs: 3000 }), 'announcements shutdown');
        // Stops its triggers now; a running sweep drains with RCON still connected.
        if (globalRetry) track(globalRetry.stop(), 'global punishment retry shutdown');
        track(Promise.allSettled([...pendingEscalations]), 'escalation shutdown');
        track(Promise.allSettled([...pendingAppeals]), 'appeal shutdown');
      }
    },
    installHooks() {
      acceptingCommands = true;
      if (teleportReady) setDefaultTeleportService(teleport);
      setDefaultInfoServerManager(manager);
      setDefaultRconServerManager(manager);
      setDefaultAdminService(admins);
      setDefaultKillstreaksSource(killstreaks);
      setDefaultWhitelistService(whitelist);
      setDefaultLookupPlayerService(playfab);
      setDefaultWarnCommandOptions(warnOptions);
      setDefaultAutoModService(automod);
      setDefaultAnnouncementsService(announcements);
      setDefaultModerationDeps({
        manager,
        punishments: commandPunishments,
        checkLimits,
        getEchoAdmin,
        auditSink: createDiscordModerationAuditSink(discord.client.rest),
      });
      setDefaultGlobalModerationDeps({ service: globalPunishments, policy, manager });
      return () => {
        setDefaultGlobalModerationDeps(undefined);
        setDefaultTeleportService(undefined);
        mapvote.stop();
        setDefaultWarnCommandOptions(undefined);
        setDefaultAutoModService(undefined);
        setDefaultAnnouncementsService(undefined);
        setDefaultModerationDeps({});
        setDefaultModerationAuditSink(undefined);
        setDefaultWhitelistService(undefined);
        setDefaultLookupPlayerService(undefined);
        setDefaultKillstreaksSource(undefined);
        setDefaultAdminService(undefined);
        setDefaultRconAuditSink(undefined);
        setDefaultRconServerManager(undefined);
        setDefaultInfoServerManager(undefined);
      };
    },
    attach() {
      const detachTeleport = teleportReady ? teleport.attach(manager) : () => undefined;
      mapvote.attach(manager);
      manager.on('chat', onChatCommand);
      detachKillstreaks = killstreaks.attach(manager);
      manager.on('punishment', onPunishment);
      manager.on('serverDown', onDown);
      manager.on('serverUp', onUp);
      return () => {
        detachTeleport();
        mapvote.stop();
        manager.off('chat', onChatCommand);
        detachKillstreaks?.();
        manager.off('punishment', onPunishment);
        manager.off('serverDown', onDown);
        manager.off('serverUp', onUp);
      };
    },
    async drain() {
      do {
        await Promise.allSettled([...pending, ...pendingEvents]);
        await warns.flush();
        await punishments.flush();
        await globalPunishments.flush();
      } while (pending.size || pendingEvents.size);
    },
    async drainReports() {
      // RCON is closed and listeners detached. Do not rejoin timed-out commands,
      // but finish any punishment broadcasts received during connection teardown.
      await Promise.allSettled([...pendingEvents]);
      await punishments.flush();
      await globalPunishments.flush();
    },
  };
}

export interface ApplicationDependencies {
  connect: typeof connectDatabase;
  disconnect: typeof disconnectDatabase;
  createServices: typeof createRuntimeServices;
}

const productionDependencies: ApplicationDependencies = {
  connect: connectDatabase,
  disconnect: disconnectDatabase,
  createServices: createRuntimeServices,
};

/** A single-use application. Cleanup runs in dependency order, including after partial startup. */
export function createApplication(
  config: AppConfig,
  logger: Logger,
  deps: ApplicationDependencies = productionDependencies,
) {
  const cleanup: { name: string; stop: () => unknown }[] = [];
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let stopRequested = false;
  // Ends startup housekeeping early so a stop request does not wait out its deadline.
  const stopSignal = new AbortController();
  let services: ReturnType<typeof createRuntimeServices> | undefined;
  function checkRunning() {
    if (stopRequested) throw new Error('Application stopped during startup');
  }
  async function clean() {
    services?.stopCommandIntake();
    const failures: unknown[] = [];
    // Leave room for the process handler's 10-second emergency deadline. A stalled
    // command must not prevent sockets, hooks and the database from being closed.
    const deadline = Date.now() + 8000;
    async function stopEntry(entry: { name: string; stop: () => unknown }, limitMs = Infinity) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(entry.stop),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Shutdown timed out while draining ${entry.name}`)),
              Math.max(1, Math.min(limitMs, deadline - Date.now())),
            );
          }),
        ]);
      } catch (error) {
        failures.push(error);
        logger.error({ err: error, service: entry.name }, 'Service cleanup failed');
      } finally {
        clearTimeout(timer);
      }
    }
    // Keep punishment listeners, Discord, RCON and Mongo alive while commands finish.
    if (services) await stopEntry({ name: 'command drain', stop: () => services!.drain() }, 4000);
    while (cleanup.length) {
      const entry = cleanup.pop()!;
      await stopEntry(entry);
    }
    if (failures.length) throw new AggregateError(failures, 'Application cleanup failed');
  }
  async function launch() {
    try {
      cleanup.push({ name: 'database', stop: deps.disconnect });
      await deps.connect(config.env.MONGODB_URI, { logger });
      checkRunning();
      const runtime = (services = deps.createServices(config, logger));
      cleanup.push({ name: 'discord', stop: () => runtime.discord.stop() });
      cleanup.push({ name: 'command hooks', stop: runtime.installHooks() });
      await runtime.policyStore.initialize();
      await runtime.initializeTeleport();
      checkRunning();
      await runtime.initializeEscalations();
      checkRunning();
      await runtime.initializeAppeals();
      checkRunning();
      await runtime.initializeGlobalRetry();
      checkRunning();
      await runtime.discord.start();
      checkRunning();
      await runtime.startAppeals(stopSignal.signal);
      checkRunning();
      cleanup.push({
        name: 'policy notifications',
        stop: () => runtime.policyNotifications.stop(),
      });
      runtime.policyNotifications.start();
      cleanup.push({ name: 'report drain', stop: () => runtime.drainReports() });
      cleanup.push({ name: 'admin activity', stop: () => runtime.admins.stop() });
      cleanup.push({ name: 'chat relay', stop: () => runtime.relay.stop() });
      await runtime.relay.start();
      checkRunning();
      cleanup.push({ name: 'admin guard', stop: () => runtime.guard.stop() });
      runtime.guard.start();
      cleanup.push({ name: 'automod', stop: () => runtime.automod.stop() });
      await runtime.automod.start();
      checkRunning();
      cleanup.push({ name: 'whitelist', stop: () => runtime.whitelist.stop() });
      runtime.whitelist.start();
      if (runtime.activityFeed) {
        const feed = runtime.activityFeed;
        cleanup.push({ name: 'activity feed', stop: () => feed.stop() });
        feed.start();
      }
      cleanup.push({ name: 'event listeners', stop: runtime.attach() });
      if (config.servers.some((server) => server.announcements?.enabled)) {
        await runtime.announcements.start();
      }
      checkRunning();
      cleanup.push({ name: 'RCON', stop: () => runtime.manager.stop() });
      await runtime.manager.start();
      checkRunning();
      // connect() resolves at authentication; listen subscriptions and the first state
      // refresh may still be running. Join/trigger those refreshes before deciding who is offline.
      await Promise.all(config.servers.map((server) => runtime.manager.refreshServer(server.id)));
      checkRunning();
      // Stops before RCON (cleanup runs in reverse); its first sweep sees the refreshed state.
      cleanup.push({ name: 'global punishment retry', stop: () => runtime.stopGlobalRetry() });
      runtime.startGlobalRetry();
      // Attach before recovery so a logout or disconnect during it is not missed (#125).
      cleanup.push({
        name: 'admin activity listeners',
        stop: runtime.admins.activity.attachServerManager(runtime.manager),
      });
      await runtime.admins.recoverOpenSessions();
      checkRunning();
      const activity = runtime.admins.activity;
      await Promise.all(
        config.servers.map(async (server) => {
          if (runtime.manager.getServer(server.id)?.isConnected) {
            await activity.reconcileServer(server.id, runtime.manager);
            return;
          }
          // reconcileServer skips disconnected servers, and a midnight split in recovery can
          // reopen a session the disconnect handler already closed.
          if (!activity.getActiveSessions().some((session) => session.serverId === server.id))
            return;
          const endedAt = runtime.manager.getServerState(server.id)?.lastDisconnectedAt;
          await activity.endSessionsForServer(server.id, endedAt ?? undefined);
        }),
      );
      checkRunning();
      cleanup.push({ name: 'status', stop: () => runtime.status.stop() });
      await runtime.status.start();
      checkRunning();
      // Reads the PlayFab server listing only: no RCON, so it can start last and stop first.
      cleanup.push({ name: 'mod watch', stop: () => runtime.modWatch.stop() });
      runtime.modWatch.start();
      runtime.enableAppeals();
      logger.info({ servers: config.servers.map((server) => server.id) }, 'Frezz started');
    } catch (error) {
      try {
        await clean();
      } catch (cleanupError) {
        logger.error({ err: cleanupError }, 'Startup cleanup failed');
      }
      throw error;
    }
  }
  return {
    get services() {
      return services;
    },
    start(): Promise<void> {
      if (stopRequested) return Promise.reject(new Error('Application has been stopped'));
      return (starting ??= launch());
    },
    stop(): Promise<void> {
      stopRequested = true;
      stopSignal.abort();
      return (stopping ??= (async () => {
        await starting?.catch(() => undefined);
        await clean();
      })());
    },
  };
}
