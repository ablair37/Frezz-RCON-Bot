import { SlashCommandBuilder } from 'discord.js';
import type { CommandContext, SlashCommand } from '../types.js';
import {
  addOptionalServerOption,
  commandAllowed,
  escapeDiscordText,
  fitDiscordMessage,
  focusedValue,
  formatError,
  getDefaultInfoServerManager,
  getSelectedServerId,
  inlineCode,
  isServerOnline,
  playersFromState,
  readTargetState,
  resolveServerTargets,
  serverAutocomplete,
  serverStatusLabel,
  type InfoCommandOptions,
} from './shared.js';

export type PlayersCommandOptions = InfoCommandOptions;

/**
 * `/players [server]` — online players with their PlayFab IDs.
 * Admin-only: the live player list is sensitive, so access is role-gated both by the router
 * (`access: 'restricted'`) and inside execute for direct callers. A dead server is reported
 * without failing the other servers.
 */
export function createPlayersCommand(options: PlayersCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('players')
    .setDescription('List online players and their PlayFab IDs');
  addOptionalServerOption(builder);

  return {
    data: builder.toJSON(),
    access: 'restricted',
    async execute(ctx: CommandContext) {
      const selectedId = getSelectedServerId(ctx);
      if (!commandAllowed(ctx, 'players', 'restricted', selectedId)) {
        await ctx.reply(
          'You do not have permission to use `/players`. Only administrators may view player IDs.',
        );
        return;
      }

      const manager = options.manager ?? getDefaultInfoServerManager();
      if (!manager) {
        await ctx.reply('Server manager is not configured.');
        return;
      }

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
              `**${escapeDiscordText(target.name)}** — offline (no live state available)`,
            );
            continue;
          }
          const lines = [`**${escapeDiscordText(target.name)}** — ${serverStatusLabel(state)}`];
          if (!isServerOnline(state)) {
            lines.push('Server is disconnected; no live player list.');
          } else {
            const players = playersFromState(state).sort((a, b) => a.name.localeCompare(b.name));
            if (players.length === 0) {
              lines.push('No players online.');
            } else {
              for (const player of players) {
                const name = escapeDiscordText(player.name, 'Unknown player');
                lines.push(`• ${name} — ${inlineCode(player.playFabId)}`);
              }
            }
          }
          blocks.push(lines.join('\n'));
        } catch (error) {
          blocks.push(`**${escapeDiscordText(target.name)}** — error (${formatError(error)})`);
        }
      }

      await ctx.reply(fitDiscordMessage(blocks.join('\n\n')));
    },
    autocomplete: (ctx) => serverAutocomplete(ctx.servers, focusedValue(ctx.interaction)),
  };
}

export const playersCommand: SlashCommand = createPlayersCommand();
