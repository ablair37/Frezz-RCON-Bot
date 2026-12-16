import type { ChatInputCommandInteraction, InteractionEditReplyOptions } from 'discord.js';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../config/index.js';
import type { ServerLiveState } from '../../../servers/index.js';
import { commands as allCommands } from '../index.js';
import { CommandRegistry } from '../registry.js';
import type { CommandContext } from '../types.js';
import { getDefaultInfoServerManager, setDefaultInfoServerManager } from './shared.js';
import {
  computeCpuPercent,
  createStatsCommand,
  DEFAULT_CPU_SAMPLE_MS,
  formatStatsReply,
  sampleCpuPercent,
  statsCommand,
} from './stats.js';

const GUILD = '100000000000000001';
const SECRET_PASSWORD = 'RCON_SECRET_CANARY_123';
const SECRET_TOKEN = 'DISCORD_TOKEN_CANARY_456';
const SECRET_HOST = '203.0.113.77';
const SECRET_PORT = 27999;
const SECRET_PATH = '/home/chezz/private/config.json';

const CONFIG = {
  discord: { guildId: GUILD, roles: [] },
  env: {
    DISCORD_TOKEN: SECRET_TOKEN,
    MONGODB_URI: 'mongodb://user:pass@db.example/frezz',
  },
  servers: [
    {
      id: 'eu_1',
      name: 'EU #1',
      rcon: {
        host: SECRET_HOST,
        port: SECRET_PORT,
        password: SECRET_PASSWORD,
        commandTimeoutMs: 5000,
      },
      status: { hideIpPort: false },
    },
    {
      id: 'na_1',
      name: 'NA #1',
      rcon: {
        host: '203.0.113.78',
        port: 27021,
        password: SECRET_PASSWORD,
        commandTimeoutMs: 5000,
      },
      status: { hideIpPort: true },
    },
  ],
} as unknown as AppConfig;

function state(
  serverId: string,
  serverName: string,
  overrides: Partial<ServerLiveState> = {},
): ServerLiveState {
  return {
    serverId,
    serverName,
    connected: true,
    clientState: 'authenticated',
    map: null,
    gamemode: null,
    hostname: null,
    maxPlayers: null,
    matchState: null,
    rawMatchState: null,
    players: new Map(),
    admins: new Set(),
    adminsKnown: true,
    adminsRefreshedAt: null,
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    downSince: null,
    downAlertSent: false,
    subscribedChannels: new Set(),
    ...overrides,
  };
}

function makeContext(options: { wsPing?: number | null } = {}) {
  const replies: (string | InteractionEditReplyOptions)[] = [];
  const interaction = {
    id: 'i1',
    commandName: 'stats',
    guildId: GUILD,
    user: { id: '300000000000000001' },
    member: { roles: [] },
    options: { getString: () => null },
    client: options.wsPing === null ? undefined : { ws: { ping: options.wsPing ?? 42 } },
  } as unknown as ChatInputCommandInteraction;
  const ctx: CommandContext = {
    interaction,
    config: CONFIG,
    logger: pino({ level: 'silent' }),
    reply: (payload) => {
      replies.push(payload);
      return Promise.resolve();
    },
  };
  const text = () =>
    replies
      .map((payload) => (typeof payload === 'string' ? payload : (payload.content ?? '')))
      .join('\n');
  return { ctx, text };
}

afterEach(() => {
  setDefaultInfoServerManager(undefined);
});

describe('stats command registration', () => {
  it('is registered in the default registry as a public ephemeral command', () => {
    expect(allCommands).toContain(statsCommand);
    const registry = new CommandRegistry(allCommands);
    expect(registry.get('stats')?.data.name).toBe('stats');
    expect(statsCommand.access).toBe('public');
    expect(statsCommand.visibility).toBe('ephemeral');
  });
});

describe('stats formatting', () => {
  it('formats uptime, memory, CPU method, versions, ping and server states', () => {
    const output = formatStatsReply({
      uptimeSeconds: 90_061,
      rssBytes: 128 * 1024 * 1024,
      heapUsedBytes: 32 * 1024 * 1024,
      cpuPercent: 12.34,
      cpuSampleMs: 100,
      nodeVersion: 'v22.13.0',
      botVersion: '0.1.0',
      gitHash: 'abc1234',
      gatewayPingMs: 42.4,
      servers: [
        { name: 'EU *1*', status: 'connected' },
        { name: 'NA #1', status: 'reconnecting' },
      ],
    });

    expect(output).toContain('**Bot stats**');
    expect(output).toContain('Uptime: 1d 1h 1m 1s');
    expect(output).toContain('Memory: 128.0 MiB RSS, 32.0 MiB heap used');
    expect(output).toContain('CPU: 12.3% (sampled via process.cpuUsage() over 100 ms)');
    expect(output).toContain('Node: v22.13.0');
    expect(output).toContain('Bot: 0.1.0 (abc1234)');
    expect(output).toContain('Discord gateway: 42 ms');
    expect(output).toContain('EU \\*1\\*');
    expect(output).toContain('**: connected');
    expect(output).toContain('NA #1**: reconnecting');
  });

  it('omits the git hash when unavailable and handles missing manager and gateway ping', () => {
    const output = formatStatsReply({
      uptimeSeconds: 0,
      rssBytes: 0,
      heapUsedBytes: 0,
      cpuPercent: 0,
      cpuSampleMs: DEFAULT_CPU_SAMPLE_MS,
      nodeVersion: 'v22.13.0',
      botVersion: 'dev',
      gitHash: null,
      gatewayPingMs: null,
      servers: null,
    });

    expect(output).toContain('Uptime: 0s');
    expect(output).toContain('Memory: 0.0 MiB RSS, 0.0 MiB heap used');
    expect(output).toContain('CPU: 0.0%');
    expect(output).toContain('Bot: dev');
    expect(output).not.toContain('(null)');
    expect(output).toContain('Discord gateway: unavailable');
    expect(output).toContain('Server manager is not configured.');
  });
});

describe('CPU computation', () => {
  it('computes CPU percentage from process.cpuUsage() deltas over elapsed time', () => {
    expect(computeCpuPercent({ user: 0, system: 0 }, { user: 30_000, system: 20_000 }, 100)).toBe(
      50,
    );
    expect(computeCpuPercent({ user: 0, system: 0 }, { user: 0, system: 0 }, 100)).toBe(0);
    expect(computeCpuPercent({ user: 100, system: 0 }, { user: 0, system: 0 }, 100)).toBe(0);
    expect(computeCpuPercent({ user: 0, system: 0 }, { user: 20_000, system: 0 }, 0)).toBe(0);
  });

  it('samples CPU over a short interval using the injected clock', async () => {
    let clock = 100;
    const samples = [
      { user: 1_000_000, system: 500_000 },
      { user: 1_025_000, system: 500_000 },
    ];
    const cpuUsage = vi.fn(() => samples.shift()!);
    const sleep = vi.fn((ms: number) => {
      clock += ms;
      return Promise.resolve();
    });

    const percent = await sampleCpuPercent({
      cpuUsage,
      now: () => clock,
      sleep,
      intervalMs: 50,
    });

    expect(percent).toBe(50);
    expect(cpuUsage).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(50);
  });
});

describe('/stats execution', () => {
  it('replies ephemerally with metrics and connected/reconnecting server states', async () => {
    const states: Record<string, ServerLiveState> = {
      eu_1: state('eu_1', 'EU #1'),
      na_1: state('na_1', 'NA #1', { connected: false, clientState: 'connecting' }),
    };
    const handles = Object.values(states).map((live) => ({
      id: live.serverId,
      name: live.serverName,
      getState: () => live,
    }));
    setDefaultInfoServerManager({
      getAllServers: () => handles,
      getServer: (id) => handles.find((handle) => handle.id === id),
      getServerState: (id) => states[id],
    });
    let clock = 1000;
    const samples = [
      { user: 0, system: 0 },
      { user: 50_000, system: 0 },
    ];
    const command = createStatsCommand({
      cpuUsage: () => samples.shift()!,
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      cpuSampleMs: 100,
      uptime: () => 90_061,
      memoryUsage: () => ({
        rss: 128 * 1024 * 1024,
        heapUsed: 32 * 1024 * 1024,
      }),
      nodeVersion: 'v22.13.0',
      botVersion: '0.1.0',
      gitHash: 'abc1234',
    });
    const { ctx, text } = makeContext({ wsPing: 42 });

    await command.execute(ctx);

    const output = text();
    expect(output).toContain('Uptime: 1d 1h 1m 1s');
    expect(output).toContain('Memory: 128.0 MiB RSS, 32.0 MiB heap used');
    expect(output).toContain('CPU: 50.0% (sampled via process.cpuUsage() over 100 ms)');
    expect(output).toContain('Node: v22.13.0');
    expect(output).toContain('Bot: 0.1.0 (abc1234)');
    expect(output).toContain('Discord gateway: 42 ms');
    expect(output).toContain('EU #1**: connected');
    expect(output).toContain('NA #1**: reconnecting');
  });

  it('never leaks secrets, file paths, hosts or ports, and isolates state read errors', async () => {
    setDefaultInfoServerManager({
      getAllServers: () => [
        {
          id: 'eu_1',
          name: 'EU #1',
          getState: () => state('eu_1', 'EU #1'),
        },
        {
          id: 'na_1',
          name: 'NA #1',
          getState: () => {
            throw new Error(`${SECRET_PASSWORD} ${SECRET_HOST}:${SECRET_PORT} ${SECRET_PATH}`);
          },
        },
      ],
    });
    const command = createStatsCommand({
      cpuUsage: (() => {
        const samples = [
          { user: 0, system: 0 },
          { user: 0, system: 0 },
        ];
        return () => samples.shift()!;
      })(),
      now: () => 0,
      sleep: () => Promise.resolve(),
      uptime: () => 1,
      memoryUsage: () => ({ rss: 0, heapUsed: 0 }),
      nodeVersion: 'v22.13.0',
      botVersion: '0.1.0',
      gitHash: null,
    });
    const { ctx, text } = makeContext({ wsPing: null });

    await command.execute(ctx);

    const output = text();
    expect(getDefaultInfoServerManager()).toBeDefined();
    expect(output).toContain('EU #1**: connected');
    expect(output).toContain('NA #1**: reconnecting');
    for (const secret of [
      SECRET_PASSWORD,
      SECRET_TOKEN,
      SECRET_HOST,
      `${SECRET_PORT}`,
      SECRET_PATH,
      'mongodb://',
      '203.0.113.78',
      '27021',
    ]) {
      expect(output).not.toContain(secret);
    }
  });
});
