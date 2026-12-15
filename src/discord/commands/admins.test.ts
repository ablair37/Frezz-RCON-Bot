import type { ChatInputCommandInteraction, InteractionEditReplyOptions } from 'discord.js';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig, ServerConfig } from '../../config/index.js';
import {
  AdminPlaytimeReporter,
  type PlaytimeReport,
  type PlaytimeReportOptions,
} from '../../features/admins/index.js';
import {
  createInMemoryAdminActivityStore,
  createInMemoryAdminRosterStore,
} from '../../features/admins/fixtures/in-memory-stores.js';
import { createAdminsCommand, formatPlaytime } from './admins.js';
import type { CommandContext } from './types.js';

const PLAYFAB = '8DB047B901A3A6D0';
const DISCORD_ID = '100000000000000001';
const NOW = new Date('2026-01-02T12:00:00Z');

const server = {
  id: 'eu_1',
  name: 'EU #1',
  rcon: { host: '127.0.0.1', port: 27020, commandTimeoutMs: 5000, password: 'secret' },
  ignoreGlobalPunishments: false,
  adminListSaving: false,
  saveAdminActivity: true,
  teleportSystem: false,
  automod: false,
  punishments: { save: true },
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
  stats: {},
  logChannels: {},
  ingameCommands: [],
} as unknown as ServerConfig;

const config = {
  discord: {
    guildId: '100000000000000000',
    roles: [{ name: 'Owner', ids: ['100000000000000005'], commands: ['*'], receiveMentions: true }],
  },
  servers: [server],
} as unknown as AppConfig;

const logger = pino({ level: 'silent' });

function makeContext(pastdays: number | null): {
  ctx: CommandContext;
  replies: (string | InteractionEditReplyOptions)[];
} {
  const replies: (string | InteractionEditReplyOptions)[] = [];
  const interaction = {
    options: {
      getInteger: (name: string) => (name === 'pastdays' ? pastdays : null),
    },
  } as unknown as ChatInputCommandInteraction;
  const ctx: CommandContext = {
    interaction,
    config,
    logger,
    server,
    reply: vi.fn((payload: string | InteractionEditReplyOptions) => {
      replies.push(payload);
      return Promise.resolve();
    }),
  };
  return { ctx, replies };
}

async function makeSeededReporter() {
  const activityStore = createInMemoryAdminActivityStore();
  const rosterStore = createInMemoryAdminRosterStore();
  await rosterStore.upsert({
    playFabId: PLAYFAB,
    serverId: 'eu_1',
    adminName: 'ModGuy',
    discordId: DISCORD_ID,
    discordUsername: 'mod_guy',
    addedAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  });
  await activityStore.saveActivitySegment({
    playFabId: PLAYFAB,
    adminName: 'ModGuy',
    serverId: 'eu_1',
    date: '2026-01-01',
    startedAt: new Date('2026-01-01T10:00:00Z'),
    endedAt: new Date('2026-01-01T11:00:00Z'),
    durationSeconds: 3600,
  });
  return new AdminPlaytimeReporter({
    activityStore,
    rosterStore,
    now: () => NOW,
  });
}

describe('/admins command', () => {
  it('defines the server and pastdays options', () => {
    const command = createAdminsCommand();
    expect(command.data.name).toBe('admins');
    expect(command.serverOption).toBe(true);
    const options = command.data.options ?? [];
    expect(options.some((option) => option.name === 'server')).toBe(true);
    expect(options.some((option) => option.name === 'pastdays')).toBe(true);
  });

  it('renders playtime with PlayFab ID, linked Discord user, and server total', async () => {
    const reporter = await makeSeededReporter();
    const command = createAdminsCommand({ reporter, now: () => NOW });
    const { ctx, replies } = makeContext(7);
    await command.execute(ctx);

    const content = replies[0];
    expect(typeof content).toBe('string');
    const text = content as string;
    expect(text).toContain('Admin playtime — EU #1');
    expect(text).toContain('Period: 2025-12-27 to 2026-01-02 UTC');
    expect(text).toContain(PLAYFAB);
    expect(text).toContain(`<@${DISCORD_ID}>`);
    expect(text).toContain('mod\\_guy');
    expect(text).toContain('1h 0m (60 min)');
    expect(text).toContain('**Server total:** 1h 0m (60 min, 1 h)');
  });

  it('defaults to 30 days and reports an empty period cleanly', async () => {
    const activityStore = createInMemoryAdminActivityStore();
    const rosterStore = createInMemoryAdminRosterStore();
    const reporter = new AdminPlaytimeReporter({
      activityStore,
      rosterStore,
      now: () => NOW,
    });
    const spy = vi.spyOn(reporter, 'getPlaytimeReport');
    const command = createAdminsCommand({ reporter, now: () => NOW });
    const { ctx, replies } = makeContext(null);
    await command.execute(ctx);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ fromDate: '2025-12-04', toDate: '2026-01-02', serverId: 'eu_1' }),
    );
    expect(replies[0]).toEqual(expect.stringContaining('No admin playtime recorded'));
  });

  it('rejects out-of-range pastdays before querying playtime', async () => {
    const reporter = await makeSeededReporter();
    const spy = vi.spyOn(reporter, 'getPlaytimeReport');
    const command = createAdminsCommand({ reporter, now: () => NOW });
    const { ctx, replies } = makeContext(0);
    await command.execute(ctx);
    expect(spy).not.toHaveBeenCalled();
    expect(replies[0]).toEqual(expect.stringContaining('pastdays must be between 1 and 365'));
  });

  it('formats durations in hours/minutes/seconds', () => {
    expect(formatPlaytime(45)).toBe('45s');
    expect(formatPlaytime(125)).toBe('2m');
    expect(formatPlaytime(3660)).toBe('1h 1m');
  });

  it('uses the injected reporter without needing a live manager', async () => {
    const options = {
      getPlaytimeReport: (query: PlaytimeReportOptions): Promise<PlaytimeReport> =>
        Promise.resolve({
          fromDate: query.fromDate,
          toDate: query.toDate,
          serverId: query.serverId,
          totalSeconds: 0,
          totalMinutes: 0,
          totalHours: 0,
          admins: [],
          byServer: [],
        }),
    };
    const command = createAdminsCommand({ reporter: options, now: () => NOW });
    const { ctx, replies } = makeContext(1);
    await command.execute(ctx);
    expect(replies[0]).toEqual(expect.stringContaining('Period: 2026-01-02 to 2026-01-02 UTC'));
  });
});
