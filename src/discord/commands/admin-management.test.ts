import {
  ApplicationCommandOptionType,
  type ChatInputCommandInteraction,
  type InteractionEditReplyOptions,
  type User,
} from 'discord.js';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, ServerConfig } from '../../config/index.js';
import {
  AdminService,
  type AdminManagerPort,
  type AdminServerConnectionLike,
  type GlobalAdminResult,
  type PlaytimeReport,
  type ServerAdminResult,
} from '../../features/admins/index.js';
import {
  createInMemoryAdminActivityStore,
  createInMemoryAdminRosterStore,
} from '../../features/admins/fixtures/in-memory-stores.js';
import {
  createAdminIdentityService,
  createPlayerLinkService,
} from '../../features/identity/index.js';
import {
  createInMemoryAdminAuditStore,
  type InMemoryAdminAuditStore,
} from '../../features/identity/fixtures/in-memory-admin-audit-store.js';
import { createInMemoryPlayerLinkStore } from '../../features/identity/fixtures/in-memory-store.js';
import {
  CommandRegistry,
  commands,
  createAddAdminCommand,
  createGlobalAddAdminCommand,
  createGlobalRemoveAdminCommand,
  createRemoveAdminCommand,
  setDefaultAdminService,
  type AdminConfirmFn,
  type AdminReportServiceLike,
  type AdminServiceLike,
} from './index.js';
import type { CommandContext } from './types.js';

const OWNER_ROLE = '100000000000000010';
const MOD_ROLE = '100000000000000011';
const OWNER_USER = '100000000000000001';
const TARGET_USER = '100000000000000003';
const OTHER_PLAYFAB = 'A1B2C3D4E5F60718';
const PLAYFAB = '8DB047B901A3A6D0';
const DISCORD_SNOWFLAKE = '100000000000000099';

const serverEu = {
  id: 'eu_1',
  name: 'EU #1',
  rcon: { host: '127.0.0.1', port: 27020, commandTimeoutMs: 5000, password: 'secret' },
  ignoreGlobalPunishments: false,
  adminListSaving: false,
  saveAdminActivity: true,
  teleportSystem: false,
  automod: false,
  killstreaks: { enabled: false, countBotKills: false },
  status: { updateIntervalSeconds: 60, showPlayerList: true, hideIpPort: false },
  mapVote: {
    enabled: false,
    voteDurationSeconds: 60,
    cooldownSeconds: 600,
    initialDelaySeconds: 120,
    threshold: 0.5,
    maps: [],
  },
  serverDown: { afterMinutes: 5, pingRoles: [] },
  logChannels: {},
  ingameCommands: [],
} as unknown as ServerConfig;

const serverNa = { ...serverEu, id: 'na_1', name: 'NA #1' } as ServerConfig;

const config = {
  discord: {
    guildId: '100000000000000000',
    roles: [
      { name: 'Owner', ids: [OWNER_ROLE], commands: ['*'], receiveMentions: true },
      { name: 'Moderator', ids: [MOD_ROLE], commands: ['kick'], receiveMentions: false },
    ],
  },
  servers: [serverEu, serverNa],
} as unknown as AppConfig;

const logger = pino({ level: 'silent' });

interface MockOptions {
  roles?: string[];
  serverId?: string;
  playfab?: string | null;
  altPlayfab?: string | null;
  discordUser?: { id: string; username: string; discriminator?: string } | null;
}

function makeContext(opts: MockOptions = {}): {
  ctx: CommandContext;
  replies: (string | InteractionEditReplyOptions)[];
} {
  const replies: (string | InteractionEditReplyOptions)[] = [];
  const interaction = {
    user: { id: OWNER_USER, username: 'owner' },
    member: { roles: opts.roles ?? [OWNER_ROLE] },
    options: {
      getString: (name: string) => {
        if (name === 'player') return opts.playfab ?? null;
        if (name === 'playfab') return opts.altPlayfab ?? null;
        return null;
      },
      getUser: (name: string) => {
        if (name !== 'discord_user' || !opts.discordUser) return null;
        return {
          id: opts.discordUser.id,
          username: opts.discordUser.username,
          discriminator: opts.discordUser.discriminator ?? '0',
        } as User;
      },
    },
  } as unknown as ChatInputCommandInteraction;
  const ctx: CommandContext = {
    interaction,
    config,
    logger,
    server: opts.serverId ? [serverEu, serverNa].find((s) => s.id === opts.serverId) : undefined,
    reply: vi.fn((payload: string | InteractionEditReplyOptions) => {
      replies.push(payload);
      return Promise.resolve();
    }),
  };
  return { ctx, replies };
}

function replyText(payload: string | InteractionEditReplyOptions | undefined): string {
  if (typeof payload === 'string') return payload;
  return payload?.content ?? '';
}

function serverResult(
  action: 'add' | 'remove',
  serverId: string,
  serverName: string,
  ok: boolean,
  extra: Partial<ServerAdminResult> = {},
): ServerAdminResult {
  return {
    serverId,
    serverName,
    action,
    playFabId: PLAYFAB,
    ok,
    ...extra,
  };
}

function emptyReport(): PlaytimeReport {
  return {
    fromDate: '2026-01-01',
    toDate: '2026-01-01',
    totalSeconds: 0,
    totalMinutes: 0,
    totalHours: 0,
    admins: [],
    byServer: [],
  };
}

function makeService() {
  const addAdmin = vi.fn(() => Promise.resolve(serverResult('add', 'eu_1', 'EU #1', true)));
  const removeAdmin = vi.fn(() => Promise.resolve(serverResult('remove', 'eu_1', 'EU #1', true)));
  const addGlobalAdmin = vi.fn((): Promise<GlobalAdminResult> =>
    Promise.resolve({
      action: 'add',
      playFabId: PLAYFAB,
      ok: true,
      results: [],
      succeeded: [],
      failed: [],
    }),
  );
  const removeGlobalAdmin = vi.fn((): Promise<GlobalAdminResult> =>
    Promise.resolve({
      action: 'remove',
      playFabId: PLAYFAB,
      ok: true,
      results: [],
      succeeded: [],
      failed: [],
    }),
  );
  const getPlaytimeReport = vi.fn<AdminReportServiceLike['getPlaytimeReport']>(() =>
    Promise.resolve(emptyReport()),
  );
  const service: AdminServiceLike = {
    addAdmin,
    removeAdmin,
    addGlobalAdmin,
    removeGlobalAdmin,
    getPlaytimeReport,
  };
  return {
    service,
    addAdmin,
    removeAdmin,
    addGlobalAdmin,
    removeGlobalAdmin,
    getPlaytimeReport,
  };
}

afterEach(() => {
  setDefaultAdminService(undefined);
  vi.restoreAllMocks();
});

describe('admin management slash command registration', () => {
  it('registers /admins, /addadmin, /removeadmin, /globaladdadmin, and /globalremoveadmin', () => {
    const registry = new CommandRegistry(commands);
    expect(commands.map((command) => command.data.name).sort()).toEqual([
      'addadmin',
      'adminactions',
      'admins',
      'announcements',
      'automod',
      'ban',
      'banned',
      'chatlog',
      'deletehistory',
      'deletepunishment',
      'escalationdelivery',
      'escalationresolve',
      'globaladdadmin',
      'globalban',
      'globalmute',
      'globalremoveadmin',
      'globalunban',
      'globalunmute',
      'history',
      'info',
      'kick',
      'kill',
      'killstreaks',
      'link',
      'lookupplayer',
      'mute',
      'ping',
      'players',
      'profile',
      'rcon',
      'removeadmin',
      'rename',
      'resetwarnings',
      'say',
      'server',
      'stats',
      'teleportadd',
      'teleportedit',
      'teleportlocations',
      'teleportremove',
      'unban',
      'unmute',
      'unwarn',
      'warn',
      'whitelist',
    ]);
    expect(registry.get('addadmin')?.serverOption).toBe(true);
    expect(registry.get('removeadmin')?.serverOption).toBe(true);
    expect(registry.get('globaladdadmin')?.serverOption).toBeUndefined();
    expect(registry.get('globalremoveadmin')?.serverOption).toBeUndefined();
  });

  it('defines the expected options and discord_user identity option', () => {
    const optionsFor = (name: string) => {
      const data = commands.find((command) => command.data.name === name)?.data;
      return new Map((data?.options ?? []).map((option) => [option.name, option]));
    };

    const addOptions = optionsFor('addadmin');
    expect(addOptions.get('server')?.type).toBe(ApplicationCommandOptionType.String);
    expect(addOptions.get('server')?.required).toBe(true);
    expect(addOptions.get('player')?.type).toBe(ApplicationCommandOptionType.String);
    expect(addOptions.get('player')?.required).toBe(true);
    expect(addOptions.get('discord_user')?.type).toBe(ApplicationCommandOptionType.User);
    expect(addOptions.get('discord_user')?.required).toBe(false);

    const globalAddOptions = optionsFor('globaladdadmin');
    expect(globalAddOptions.has('server')).toBe(false);
    expect(globalAddOptions.has('discord_user')).toBe(true);

    const removeOptions = optionsFor('removeadmin');
    expect(removeOptions.has('server')).toBe(true);
    expect(removeOptions.has('discord_user')).toBe(false);

    const globalRemoveOptions = optionsFor('globalremoveadmin');
    expect(globalRemoveOptions.has('server')).toBe(false);
    expect(globalRemoveOptions.has('discord_user')).toBe(false);
  });
});

describe('/addadmin and /removeadmin commands', () => {
  it('confirms then adds an admin and links discord_user in separate identity fields', async () => {
    const { service, addAdmin } = makeService();
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createAddAdminCommand({ service, confirm });
    const { ctx, replies } = makeContext({
      serverId: 'eu_1',
      playfab: PLAYFAB.toLowerCase(),
      discordUser: { id: TARGET_USER, username: 'new_admin' },
    });

    await command.execute(ctx);

    expect(confirm).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ confirmLabel: 'Add admin', danger: false }),
    );
    const prompt = confirm.mock.calls[0]?.[1].prompt ?? '';
    expect(prompt).toContain(`Add admin \`${PLAYFAB}\` on EU #1`);
    expect(prompt).toContain(`<@${TARGET_USER}>`);
    expect(prompt).toContain('new\\_admin');
    expect(addAdmin).toHaveBeenCalledWith('eu_1', {
      playFabId: PLAYFAB,
      discordId: TARGET_USER,
      discordUsername: 'new_admin',
      actor: { source: 'discord', name: 'owner', discordId: OWNER_USER },
    });
    expect(replyText(replies[0])).toContain(`Added admin \`${PLAYFAB}\` on EU #1.`);
  });

  it('does nothing when confirmation is cancelled or times out', async () => {
    for (const result of ['cancelled', 'timeout'] as const) {
      const { service, removeAdmin } = makeService();
      const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve(result));
      const command = createRemoveAdminCommand({ service, confirm });
      const { ctx, replies } = makeContext({ serverId: 'eu_1', playfab: PLAYFAB });

      await command.execute(ctx);

      expect(confirm).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ confirmLabel: 'Remove admin', danger: true }),
      );
      expect(removeAdmin).not.toHaveBeenCalled();
      expect(replyText(replies[0])).toContain(
        result === 'timeout' ? 'Timed out: nothing was done.' : 'Cancelled: nothing was done.',
      );
    }
  });

  it('reports remove failure details and rollback state', async () => {
    const { service, removeAdmin } = makeService();
    removeAdmin.mockResolvedValueOnce(
      serverResult('remove', 'eu_1', 'EU #1', false, {
        error: 'RCON rejected removeadmin',
        rolledBack: false,
      }),
    );
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createRemoveAdminCommand({ service, confirm });
    const { ctx, replies } = makeContext({ serverId: 'eu_1', playfab: PLAYFAB });

    await command.execute(ctx);

    const text = replyText(replies[0]);
    expect(text).toContain(`Failed to remove admin \`${PLAYFAB}\` from EU #1`);
    expect(text).toContain('RCON rejected removeadmin');
    expect(text).toContain('RCON rollback failed');
  });

  it('refuses non-owner roles, invalid PlayFab/Discord IDs, and missing service before confirming', async () => {
    const { service, addAdmin } = makeService();
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createAddAdminCommand({ service, confirm });

    const denied = makeContext({
      roles: [MOD_ROLE],
      serverId: 'eu_1',
      playfab: PLAYFAB,
    });
    await command.execute(denied.ctx);
    expect(replyText(denied.replies[0])).toContain('do not have permission');

    const snowflake = makeContext({
      serverId: 'eu_1',
      playfab: DISCORD_SNOWFLAKE,
    });
    await command.execute(snowflake.ctx);
    expect(replyText(snowflake.replies[0])).toContain('Invalid PlayFab ID');

    const missing = makeContext({ serverId: 'eu_1', playfab: null });
    await command.execute(missing.ctx);
    expect(replyText(missing.replies[0])).toContain('Invalid PlayFab ID');

    expect(confirm).not.toHaveBeenCalled();
    expect(addAdmin).not.toHaveBeenCalled();

    setDefaultAdminService(undefined);
    const noService = createAddAdminCommand({ confirm });
    const noServiceCtx = makeContext({ serverId: 'eu_1', playfab: PLAYFAB });
    await noService.execute(noServiceCtx.ctx);
    expect(replyText(noServiceCtx.replies[0])).toContain('Admin service is not configured');
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('/globaladdadmin and /globalremoveadmin commands', () => {
  it('sends discord_user identity and reports partial server failures', async () => {
    const { service, addGlobalAdmin } = makeService();
    const eu = serverResult('add', 'eu_1', 'EU #1', true);
    const na = serverResult('add', 'na_1', 'NA #1', false, {
      error: 'connection reset',
    });
    addGlobalAdmin.mockResolvedValueOnce({
      action: 'add',
      playFabId: PLAYFAB,
      ok: false,
      results: [eu, na],
      succeeded: [eu],
      failed: [na],
    });
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createGlobalAddAdminCommand({ service, confirm });
    const { ctx, replies } = makeContext({
      playfab: PLAYFAB,
      discordUser: { id: TARGET_USER, username: 'new_admin' },
    });

    await command.execute(ctx);

    expect(addGlobalAdmin).toHaveBeenCalledWith({
      playFabId: PLAYFAB,
      discordId: TARGET_USER,
      discordUsername: 'new_admin',
      actor: { source: 'discord', name: 'owner', discordId: OWNER_USER },
    });
    const prompt = confirm.mock.calls[0]?.[1].prompt ?? '';
    expect(prompt).toContain('on every server');
    expect(prompt).toContain(`<@${TARGET_USER}>`);
    const text = replyText(replies[0]);
    expect(text).toContain(`Global add for \`${PLAYFAB}\`: 1/2 servers succeeded, 1 failed.`);
    expect(text).toContain('EU #1: added');
    expect(text).toContain('NA #1: failed — connection reset');
  });

  it('confirms removes globally and refuses non-owner roles', async () => {
    const { service, removeGlobalAdmin } = makeService();
    const eu = serverResult('remove', 'eu_1', 'EU #1', true);
    const na = serverResult('remove', 'na_1', 'NA #1', true);
    removeGlobalAdmin.mockResolvedValueOnce({
      action: 'remove',
      playFabId: PLAYFAB,
      ok: true,
      results: [eu, na],
      succeeded: [eu, na],
      failed: [],
    });
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createGlobalRemoveAdminCommand({ service, confirm });

    const denied = makeContext({ roles: [MOD_ROLE], playfab: PLAYFAB });
    await command.execute(denied.ctx);
    expect(replyText(denied.replies[0])).toContain('do not have permission');
    expect(confirm).not.toHaveBeenCalled();

    const { ctx, replies } = makeContext({ playfab: PLAYFAB });
    await command.execute(ctx);
    expect(confirm).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ confirmLabel: 'Remove admin', danger: true }),
    );
    expect(removeGlobalAdmin).toHaveBeenCalledWith({ playFabId: PLAYFAB });
    expect(replyText(replies[0])).toContain('2/2 servers succeeded');
  });

  it('uses the configured shared default AdminService', async () => {
    const { service, addAdmin } = makeService();
    setDefaultAdminService(service);
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createAddAdminCommand({ confirm });
    const { ctx, replies } = makeContext({ serverId: 'eu_1', playfab: PLAYFAB });

    await command.execute(ctx);
    expect(addAdmin).toHaveBeenCalled();
    expect(replyText(replies[0])).toContain('Added admin');
  });
});

interface IntegrationServer extends AdminServerConnectionLike {
  handler: (command: string) => string | Promise<string>;
  online: Map<string, { name: string }>;
}

function createIntegrationHarness(
  auditStore: InMemoryAdminAuditStore = createInMemoryAdminAuditStore(),
) {
  const servers = new Map<string, IntegrationServer>();
  const live = new Map<string, Set<string>>();
  for (const [id, name] of [
    ['eu_1', 'EU #1'],
    ['na_1', 'NA #1'],
  ] as const) {
    const online = new Map<string, { name: string }>();
    const server: IntegrationServer = {
      id,
      name,
      isConnected: true,
      config: { saveAdminActivity: true, ignoreGlobalPunishments: false },
      online,
      handler: (command) =>
        command.startsWith('addadmin')
          ? `Added admin ${command.slice('addadmin '.length)}`
          : `Removed admin ${command.slice('removeadmin '.length)}`,
      getOnlinePlayer: (playFabId) => online.get(playFabId.toUpperCase()),
    };
    servers.set(id, server);
    live.set(id, new Set());
  }
  const manager: AdminManagerPort = {
    async send(serverId, command) {
      const server = servers.get(serverId);
      if (!server) throw new Error(`Unknown server "${serverId}"`);
      return await server.handler(command);
    },
    getServer: (serverId) => servers.get(serverId),
    getAllServers: () => [...servers.values()],
    setLiveAdmin(serverId, playFabId, isAdmin) {
      const admins = live.get(serverId);
      if (!admins) return false;
      if (isAdmin) admins.add(playFabId.toUpperCase());
      else admins.delete(playFabId.toUpperCase());
      return true;
    },
    isLiveAdmin: (serverId, playFabId) => live.get(serverId)?.has(playFabId.toUpperCase()) ?? false,
  };
  const linkStore = createInMemoryPlayerLinkStore();
  const linkService = createPlayerLinkService({ store: linkStore });
  const identities = createAdminIdentityService({ linkService, auditStore });
  const rosterStore = createInMemoryAdminRosterStore();
  const activityStore = createInMemoryAdminActivityStore();
  const service = new AdminService({
    manager,
    rosterStore,
    activityStore,
    linkService,
  });
  return { manager, linkStore, linkService, identities, rosterStore, service };
}

describe('admin onboarding identity integration', () => {
  it('unifies canonical identity and legacy history after /addadmin onboarding', async () => {
    const auditStore = createInMemoryAdminAuditStore({
      punishments: [
        {
          id: 'p-discord',
          playFabId: '909275ECE8FEDDB',
          serverId: 'eu_1',
          type: 'ban',
          admin: { source: 'discord', name: 'Legacy Discord', discordId: TARGET_USER },
          date: new Date('2026-12-10T10:00:00.000Z'),
        },
        {
          id: 'p-console',
          playFabId: '909275ECE8FEDDB',
          serverId: 'eu_1',
          type: 'kick',
          admin: { source: 'console', name: 'Legacy Console', playFabId: PLAYFAB },
          date: new Date('2026-12-11T10:00:00.000Z'),
        },
      ],
    });
    const harness = createIntegrationHarness(auditStore);
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createAddAdminCommand({ service: harness.service, confirm });
    const { ctx, replies } = makeContext({
      serverId: 'eu_1',
      playfab: PLAYFAB.toLowerCase(),
      discordUser: { id: TARGET_USER, username: 'new_admin' },
    });

    await command.execute(ctx);

    const reply = replyText(replies[0]);
    expect(reply).toContain(`Added admin \`${PLAYFAB}\` on EU #1.`);
    expect(reply).toContain(`Linked PlayFab ID \`${PLAYFAB}\` to <@${TARGET_USER}> (new\\_admin).`);
    expect(await harness.rosterStore.findByServer('eu_1')).toEqual([
      expect.objectContaining({
        playFabId: PLAYFAB,
        discordId: TARGET_USER,
        discordUsername: 'new_admin',
      }),
    ]);
    expect(await harness.linkService.findByPlayFab(PLAYFAB)).toMatchObject({
      linkedBy: 'onboarding',
      linkedByDiscordId: OWNER_USER,
    });

    const byPlayFab = await harness.identities.resolveIdentity({ playFabId: PLAYFAB });
    const byDiscord = await harness.identities.resolveIdentity({ discordId: TARGET_USER });
    expect(byPlayFab).toEqual({
      canonicalKey: `playfab:${PLAYFAB}`,
      playFabId: PLAYFAB,
      discordId: TARGET_USER,
      discordUsername: 'new_admin',
      displayName: 'new_admin',
    });
    expect(byDiscord).toEqual(byPlayFab);

    const historyByPlayFab = await harness.identities.getAdminHistory({ playFabId: PLAYFAB });
    const historyByDiscord = await harness.identities.getAdminHistory({ discordId: TARGET_USER });
    expect(historyByPlayFab.identity?.canonicalKey).toBe(`playfab:${PLAYFAB}`);
    expect(historyByPlayFab.entries.map((entry) => entry.id)).toEqual(['p-console', 'p-discord']);
    expect(historyByDiscord.identity?.canonicalKey).toBe(`playfab:${PLAYFAB}`);
    expect(historyByDiscord.entries.map((entry) => entry.id)).toEqual(['p-console', 'p-discord']);
  });

  it('binds global onboarding once and reports a single link line beside server results', async () => {
    const harness = createIntegrationHarness();
    const bindSpy = vi.spyOn(harness.linkService, 'bindAdmin');
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createGlobalAddAdminCommand({ service: harness.service, confirm });
    const { ctx, replies } = makeContext({
      playfab: PLAYFAB,
      discordUser: { id: TARGET_USER, username: 'global_mod' },
    });

    await command.execute(ctx);

    expect(bindSpy).toHaveBeenCalledTimes(1);
    const reply = replyText(replies[0]);
    expect(reply).toContain(`Global add for \`${PLAYFAB}\`: 2/2 servers succeeded.`);
    expect(reply).toContain('• EU #1: added');
    expect(reply).toContain('• NA #1: added');
    expect(reply).toContain(
      `Linked PlayFab ID \`${PLAYFAB}\` to <@${TARGET_USER}> (global\\_mod).`,
    );
    expect(reply.match(/Linked PlayFab ID/g)).toHaveLength(1);
    const roster = await harness.rosterStore.findAll();
    expect(roster).toHaveLength(2);
    expect(roster.every((entry) => entry.discordId === TARGET_USER)).toBe(true);
    expect(roster.every((entry) => entry.discordUsername === 'global_mod')).toBe(true);
    const byPlayFab = await harness.identities.resolveIdentity({ playFabId: PLAYFAB });
    const byDiscord = await harness.identities.resolveIdentity({ discordId: TARGET_USER });
    expect(byDiscord).toEqual(byPlayFab);
  });

  it('reports a Discord conflict from /addadmin without claiming a link', async () => {
    const harness = createIntegrationHarness();
    await harness.linkService.bindAdmin({
      playFabId: OTHER_PLAYFAB,
      discordId: TARGET_USER,
      discordUsername: 'existing_admin',
      linkedBy: 'onboarding',
    });
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createAddAdminCommand({ service: harness.service, confirm });
    const { ctx, replies } = makeContext({
      serverId: 'eu_1',
      playfab: PLAYFAB,
      discordUser: { id: TARGET_USER, username: 'new_admin' },
    });

    await command.execute(ctx);

    const reply = replyText(replies[0]);
    expect(reply).toContain(`Added admin \`${PLAYFAB}\` on EU #1.`);
    expect(reply).toContain('Identity link failed:');
    expect(reply).toContain('already linked to another PlayFab ID');
    expect(reply).toContain('existing link preserved');
    expect(reply).not.toContain('Linked PlayFab ID');
    const roster = await harness.rosterStore.findByServer('eu_1');
    expect(roster).toHaveLength(1);
    expect(roster[0]?.discordId).toBeUndefined();
    expect(roster[0]?.discordUsername).toBeUndefined();
    const byPlayFab = await harness.identities.resolveIdentity({ playFabId: PLAYFAB });
    expect(byPlayFab?.discordId).toBeUndefined();
    const byDiscord = await harness.identities.resolveIdentity({ discordId: TARGET_USER });
    expect(byDiscord?.playFabId).toBe(OTHER_PLAYFAB);
  });

  it('reports one global conflict line while still reporting per-server results', async () => {
    const harness = createIntegrationHarness();
    await harness.linkService.bindAdmin({
      playFabId: OTHER_PLAYFAB,
      discordId: TARGET_USER,
      discordUsername: 'existing_admin',
      linkedBy: 'onboarding',
    });
    const bindSpy = vi.spyOn(harness.linkService, 'bindAdmin');
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createGlobalAddAdminCommand({ service: harness.service, confirm });
    const { ctx, replies } = makeContext({
      playfab: PLAYFAB,
      discordUser: { id: TARGET_USER, username: 'new_admin' },
    });

    await command.execute(ctx);

    expect(bindSpy).toHaveBeenCalledTimes(1);
    const reply = replyText(replies[0]);
    expect(reply).toContain(`Global add for \`${PLAYFAB}\`: 2/2 servers succeeded.`);
    expect(reply).toContain('• EU #1: added');
    expect(reply).toContain('• NA #1: added');
    expect(reply.match(/Identity link failed:/g)).toHaveLength(1);
    expect(reply).not.toContain('Linked PlayFab ID');
    const roster = await harness.rosterStore.findAll();
    expect(roster).toHaveLength(2);
    expect(roster.every((entry) => entry.discordId === undefined)).toBe(true);
    expect(await harness.linkService.findByPlayFab(OTHER_PLAYFAB)).toMatchObject({
      discordId: TARGET_USER,
    });
    expect(await harness.linkService.findByPlayFab(PLAYFAB)).toBeNull();
  });

  it('reports a link database failure from /addadmin while keeping the admin add', async () => {
    const harness = createIntegrationHarness();
    harness.linkStore.findLinkByPlayFab = () => Promise.reject(new Error('link store offline'));
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createAddAdminCommand({ service: harness.service, confirm });
    const { ctx, replies } = makeContext({
      serverId: 'eu_1',
      playfab: PLAYFAB,
      discordUser: { id: TARGET_USER, username: 'new_admin' },
    });

    await command.execute(ctx);

    const reply = replyText(replies[0]);
    expect(reply).toContain(`Added admin \`${PLAYFAB}\` on EU #1.`);
    expect(reply).toContain('Identity link failed: link store offline.');
    expect(reply).not.toContain('Linked PlayFab ID');
    expect(harness.manager.isLiveAdmin('eu_1', PLAYFAB)).toBe(true);
    const roster = await harness.rosterStore.findByServer('eu_1');
    expect(roster).toHaveLength(1);
    expect(roster[0]?.discordId).toBeUndefined();
    expect(roster[0]?.discordUsername).toBeUndefined();
  });

  it('tells staff a timed-out link is unconfirmed rather than failed', async () => {
    const { service, addAdmin } = makeService();
    addAdmin.mockResolvedValueOnce({
      ...serverResult('add', 'eu_1', 'EU #1', true),
      identityLink: {
        ok: false,
        playFabId: PLAYFAB,
        discordId: TARGET_USER,
        code: 'LINK_TIMEOUT',
        error:
          "Identity link timed out after 5000ms; its database outcome is unknown; check the player's link before retrying",
      },
    });
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createAddAdminCommand({ service, confirm });
    const { ctx, replies } = makeContext({
      serverId: 'eu_1',
      playfab: PLAYFAB,
      discordUser: { id: TARGET_USER, username: 'new_admin' },
    });

    await command.execute(ctx);

    const reply = replyText(replies[0]);
    expect(reply).toContain(`Added admin \`${PLAYFAB}\` on EU #1.`);
    expect(reply).toContain('Identity link not confirmed: Identity link timed out after 5000ms;');
    expect(reply).not.toContain('Identity link failed');
  });

  it('does not double the period when a link failure message already ends with one', async () => {
    const harness = createIntegrationHarness();
    harness.linkStore.findLinkByPlayFab = () => Promise.reject(new Error('link store offline.'));
    const confirm = vi.fn<AdminConfirmFn>(() => Promise.resolve('confirmed'));
    const command = createAddAdminCommand({ service: harness.service, confirm });
    const { ctx, replies } = makeContext({
      serverId: 'eu_1',
      playfab: PLAYFAB,
      discordUser: { id: TARGET_USER, username: 'new_admin' },
    });

    await command.execute(ctx);

    const reply = replyText(replies[0]);
    expect(reply).toContain('Identity link failed: link store offline.');
    expect(reply).not.toContain('link store offline..');
  });
});
