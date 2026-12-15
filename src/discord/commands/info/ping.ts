import { SlashCommandBuilder } from 'discord.js';
import { isAliveFailureResponse } from '../../../servers/index.js';
import type { CommandContext, SlashCommand } from '../types.js';
import {
  escapeDiscordText,
  findServerHandle,
  fitDiscordMessage,
  formatError,
  getDefaultInfoServerManager,
  isServerOnline,
  readTargetState,
  resolveServerTargets,
  sendCommandWithTimeout,
  serverStatusLabel,
  type InfoCommandOptions,
} from './shared.js';

export const DEFAULT_PING_TIMEOUT_MS = 3000;

export type PingCommandOptions = InfoCommandOptions;

function gatewayPing(ctx: CommandContext): string {
  try {
    const client = (ctx.interaction as { client?: { ws?: { ping?: number } } }).client;
    const ping = client?.ws?.ping;
    if (typeof ping === 'number' && Number.isFinite(ping) && ping >= 0) {
      return `${Math.round(ping)} ms`;
    }
  } catch {
    // Fall through to unavailable.
  }
  return 'unavailable';
}

/**
 * `/ping` — Discord gateway latency plus one live RCON latency probe (`alive`) per server.
 * Offline or failing servers are reported individually and never break other servers.
 */
export function createPingCommand(options: PingCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Show bot and server RCON latency');
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.rconTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;

  return {
    data: builder.toJSON(),
    access: 'public',
    async execute(ctx: CommandContext) {
      const lines = ['**Pong**', `Discord gateway: ${gatewayPing(ctx)}`];
      const manager = options.manager ?? getDefaultInfoServerManager();
      if (!manager) {
        lines.push('Server manager is not configured.');
        await ctx.reply(fitDiscordMessage(lines.join('\n')));
        return;
      }

      const targets = resolveServerTargets(ctx, manager, undefined) ?? [];
      if (targets.length === 0) {
        lines.push('No servers are configured.');
        await ctx.reply(fitDiscordMessage(lines.join('\n')));
        return;
      }

      lines.push(
        ...(await Promise.all(
          targets.map(async (target) => {
            const label = `• **${escapeDiscordText(target.name)}**`;
            try {
              const state = readTargetState(manager, target);
              if (!state) return `${label}: offline (no live state available)`;
              if (!isServerOnline(state)) return `${label}: ${serverStatusLabel(state)}`;

              const handle = findServerHandle(manager, target.id);
              if (!handle?.send && !manager.send) {
                return `${label}: online (latency unavailable — RCON send unavailable)`;
              }
              const started = now();
              const reply = await sendCommandWithTimeout(
                manager,
                handle ?? { id: target.id },
                'alive',
                timeoutMs,
              );
              const elapsed = Math.max(0, Math.round(now() - started));
              if (isAliveFailureResponse(reply)) {
                const detail = escapeDiscordText(reply.trim(), 'not connected');
                return `${label}: unreachable — server replied "${detail}"`;
              }
              return `${label}: ${elapsed} ms (online)`;
            } catch (error) {
              return `${label}: latency error — ${formatError(error)}`;
            }
          }),
        )),
      );

      await ctx.reply(fitDiscordMessage(lines.join('\n')));
    },
  };
}

export const pingCommand: SlashCommand = createPingCommand();
