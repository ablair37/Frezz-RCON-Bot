import { SlashCommandBuilder } from 'discord.js';
import type { CommandContext, SlashCommand } from '../types.js';
import {
  addOptionalServerOption,
  escapeDiscordText,
  fitDiscordMessage,
  focusedValue,
  formatConnectInfo,
  formatError,
  getDefaultInfoServerManager,
  getSelectedServerId,
  playersFromState,
  readTargetState,
  resolveServerTargets,
  serverAutocomplete,
  serverStatusLabel,
  type InfoCommandOptions,
} from './shared.js';

export type ServerCommandOptions = InfoCommandOptions;

/**
 * `/server [server]` — per-server live status summary. One server's dead connection or state
 * read failure is reported in its own block and never breaks the other servers.
 */
export function createServerCommand(options: ServerCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('server')
    .setDescription('Show live status for one or all servers');
  addOptionalServerOption(builder);

  return {
    data: builder.toJSON(),
    access: 'public',
    async execute(ctx: CommandContext) {
      const manager = options.manager ?? getDefaultInfoServerManager();
      if (!manager) {
        await ctx.reply('Server manager is not configured.');
        return;
      }

      const selectedId = getSelectedServerId(ctx);
      const targets = resolveServerTargets(ctx, manager, selectedId);
      if (targets === null) {
        await ctx.reply('Unknown server. Pick one from the list.');
        return;
      }
      if (targets.length === 0) {
        await ctx.reply('No servers are configured.');
        return;
      }

      const blocks: string[] = [];
      for (const target of targets) {
        try {
          const state = readTargetState(manager, target);
          if (!state) {
            blocks.push(
              [
                `**${escapeDiscordText(target.name)}** — offline (no live state available)`,
                `Connect: ${formatConnectInfo(target.config)}`,
              ].join('\n'),
            );
            continue;
          }
          const playerCount = playersFromState(state).length;
          const countText =
            typeof state.maxPlayers === 'number'
              ? `${playerCount}/${state.maxPlayers}`
              : `${playerCount}`;
          blocks.push(
            [
              `**${escapeDiscordText(target.name)}** — ${serverStatusLabel(state)}`,
              `Map: ${escapeDiscordText(state.map, 'unknown')} | Mode: ${escapeDiscordText(state.gamemode, 'unknown')}`,
              `Players: ${countText}`,
              `Connect: ${formatConnectInfo(target.config)}`,
            ].join('\n'),
          );
        } catch (error) {
          blocks.push(`**${escapeDiscordText(target.name)}** — error (${formatError(error)})`);
        }
      }

      await ctx.reply(fitDiscordMessage(blocks.join('\n\n')));
    },
    autocomplete: (ctx) => serverAutocomplete(ctx.servers, focusedValue(ctx.interaction)),
  };
}

export const serverCommand: SlashCommand = createServerCommand();
