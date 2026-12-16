import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as sleepTimer } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SlashCommandBuilder } from 'discord.js';
import type { ServerLiveState } from '../../../servers/index.js';
import type { CommandContext, SlashCommand } from '../types.js';
import {
  escapeDiscordText,
  fitDiscordMessage,
  getDefaultInfoServerManager,
  isServerOnline,
  readTargetState,
  resolveServerTargets,
  type InfoServerManagerLike,
} from './shared.js';

export const DEFAULT_CPU_SAMPLE_MS = 100;

export interface CpuSample {
  user: number;
  system: number;
}

export interface StatsServerEntry {
  name: string;
  status: 'connected' | 'reconnecting';
}

export interface StatsSnapshot {
  uptimeSeconds: number;
  rssBytes: number;
  heapUsedBytes: number;
  cpuPercent: number;
  cpuSampleMs: number;
  nodeVersion: string;
  botVersion: string;
  gitHash?: string | null;
  gatewayPingMs: number | null;
  /** `null` when no shared ServerManager is configured. */
  servers: readonly StatsServerEntry[] | null;
}

export interface StatsCommandOptions {
  manager?: InfoServerManagerLike;
  cpuUsage?: () => CpuSample;
  /** Monotonic clock in ms, used only to measure the CPU sample interval. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  cpuSampleMs?: number;
  uptime?: () => number;
  memoryUsage?: () => Pick<NodeJS.MemoryUsage, 'rss' | 'heapUsed'>;
  nodeVersion?: string;
  botVersion?: string;
  /** `null` omits the hash; `undefined` uses the value captured at startup. */
  gitHash?: string | null;
}

export interface CpuSampleOptions {
  cpuUsage?: () => CpuSample;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
}

const PACKAGE_JSON_URL = new URL('../../../../package.json', import.meta.url);
const REPO_ROOT_URL = new URL('../../../../', import.meta.url);

function readBotVersion(): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(PACKAGE_JSON_URL, 'utf8'));
    if (raw && typeof raw === 'object' && 'version' in raw) {
      const version = raw.version;
      if (typeof version === 'string' && version.trim()) return version.trim();
    }
  } catch {
    // Version metadata is optional.
  }
  return 'unknown';
}

/** Captured once at startup so `/stats` never shells out while handling an interaction. */
function readGitHash(): string | undefined {
  const fromEnv = process.env.FREZZ_GIT_HASH ?? process.env.GIT_COMMIT ?? process.env.GITHUB_SHA;
  if (fromEnv?.trim()) return fromEnv.trim();
  try {
    const output = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: fileURLToPath(REPO_ROOT_URL),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
    });
    const hash = output.trim();
    if (/^[0-9a-f]{4,40}$/i.test(hash)) return hash;
  } catch {
    // Git metadata is unavailable in builds without a checkout.
  }
  return undefined;
}

const DEFAULT_BOT_VERSION = readBotVersion();
const DEFAULT_GIT_HASH = readGitHash();

export function computeCpuPercent(start: CpuSample, end: CpuSample, elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  const deltaMicros = end.user - start.user + (end.system - start.system);
  if (!Number.isFinite(deltaMicros) || deltaMicros <= 0) return 0;
  return (deltaMicros / 1000 / elapsedMs) * 100;
}

export async function sampleCpuPercent(options: CpuSampleOptions = {}): Promise<number> {
  const cpuUsage = options.cpuUsage ?? (() => process.cpuUsage());
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? sleepTimer;
  const intervalMs = options.intervalMs ?? DEFAULT_CPU_SAMPLE_MS;
  const start = cpuUsage();
  const startedAt = now();
  await sleep(intervalMs);
  return computeCpuPercent(start, cpuUsage(), now() - startedAt);
}

export function formatUptime(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (days > 0 || hours > 0) parts.push(`${hours}h`);
  if (days > 0 || hours > 0 || minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${secs}s`);
  return parts.join(' ');
}

export function formatBytes(bytes: number): string {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatCpuPercent(percent: number): string {
  const value = Number.isFinite(percent) && percent > 0 ? percent : 0;
  return value.toFixed(1);
}

function formatBotVersion(version: string, gitHash: string | null | undefined): string {
  const label = escapeDiscordText(version, 'unknown');
  const hash = typeof gitHash === 'string' ? gitHash.trim().slice(0, 40) : '';
  return hash ? `${label} (${escapeDiscordText(hash)})` : label;
}

function formatGatewayPing(pingMs: number | null): string {
  if (typeof pingMs !== 'number' || !Number.isFinite(pingMs) || pingMs < 0) return 'unavailable';
  return `${Math.round(pingMs)} ms`;
}

export function formatStatsReply(snapshot: StatsSnapshot): string {
  const lines = [
    '**Bot stats**',
    `Uptime: ${formatUptime(snapshot.uptimeSeconds)}`,
    `Memory: ${formatBytes(snapshot.rssBytes)} RSS, ${formatBytes(snapshot.heapUsedBytes)} heap used`,
    `CPU: ${formatCpuPercent(snapshot.cpuPercent)}% (sampled via process.cpuUsage() over ${snapshot.cpuSampleMs} ms)`,
    `Node: ${escapeDiscordText(snapshot.nodeVersion, 'unknown')}`,
    `Bot: ${formatBotVersion(snapshot.botVersion, snapshot.gitHash)}`,
    `Discord gateway: ${formatGatewayPing(snapshot.gatewayPingMs)}`,
    'Servers:',
  ];
  if (snapshot.servers === null) {
    lines.push('Server manager is not configured.');
  } else if (snapshot.servers.length === 0) {
    lines.push('No servers are configured.');
  } else {
    for (const server of snapshot.servers) {
      lines.push(`• **${escapeDiscordText(server.name, 'unknown server')}**: ${server.status}`);
    }
  }
  return fitDiscordMessage(lines.join('\n'));
}

function readGatewayPing(ctx: CommandContext): number | null {
  try {
    const ping: unknown = ctx.interaction.client?.ws?.ping;
    if (typeof ping === 'number' && Number.isFinite(ping) && ping >= 0) return ping;
  } catch {
    // Gateway ping is unavailable.
  }
  return null;
}

function collectServerStates(
  ctx: CommandContext,
  manager: InfoServerManagerLike | undefined,
): StatsServerEntry[] | null {
  if (!manager) return null;
  const targets = resolveServerTargets(ctx, manager, undefined) ?? [];
  return targets.map((target) => {
    let state: ServerLiveState | undefined;
    try {
      state = readTargetState(manager, target);
    } catch (error) {
      ctx.logger.warn(
        { err: error, serverId: target.id },
        'Failed to read server state for /stats',
      );
    }
    return {
      name: target.name,
      status: state && isServerOnline(state) ? 'connected' : 'reconnecting',
    };
  });
}

/**
 * `/stats` — ephemeral bot telemetry: uptime, memory, a sampled CPU percentage, versions,
 * gateway ping and each game server's connection state. Never reads or prints server
 * endpoints, credentials or filesystem paths.
 */
export function createStatsCommand(options: StatsCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('stats')
    .setDescription('Show bot uptime, memory, CPU, versions and server connection state');

  return {
    data: builder.toJSON(),
    access: 'public',
    visibility: 'ephemeral',
    async execute(ctx: CommandContext) {
      const sampleMs = options.cpuSampleMs ?? DEFAULT_CPU_SAMPLE_MS;
      const cpuUsage = options.cpuUsage ?? (() => process.cpuUsage());
      const now = options.now ?? (() => performance.now());
      const sleep = options.sleep ?? sleepTimer;
      const startCpu = cpuUsage();
      const startedAt = now();
      await sleep(sampleMs);
      const cpuPercent = computeCpuPercent(startCpu, cpuUsage(), now() - startedAt);
      const memory = (options.memoryUsage ?? (() => process.memoryUsage()))();
      const uptime = options.uptime ?? (() => process.uptime());
      const manager = options.manager ?? getDefaultInfoServerManager();

      const reply = formatStatsReply({
        uptimeSeconds: uptime(),
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        cpuPercent,
        cpuSampleMs: sampleMs,
        nodeVersion: options.nodeVersion ?? process.version,
        botVersion: options.botVersion ?? DEFAULT_BOT_VERSION,
        gitHash: options.gitHash === undefined ? DEFAULT_GIT_HASH : options.gitHash,
        gatewayPingMs: readGatewayPing(ctx),
        servers: collectServerStates(ctx, manager),
      });
      await ctx.reply(reply);
    },
  };
}

export const statsCommand: SlashCommand = createStatsCommand();
