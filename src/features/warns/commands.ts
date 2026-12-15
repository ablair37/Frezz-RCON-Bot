import { SlashCommandBuilder } from 'discord.js';
import { confirm } from '../../discord/components/prompt.js';
import { pickPlayer, playerChoices, resolvePlayer, type PlayerRef } from '../../discord/players.js';
import { addServerOption } from '../../discord/commands/registry.js';
import { resolveOwnerDiscordId } from '../../discord/commands/owner/shared.js';
import type { SlashCommand } from '../../discord/commands/types.js';
import type { InGameCommandDefinition, InGameCommandRouter } from '../../ingame/router.js';
import { escapeWarnText as escapeDiscordText } from './text.js';
import { formatWarnResult, WarnService } from './service.js';
import type { WarnInput, WarnOperation } from './types.js';

export interface WarnCommandOptions {
  service: Pick<WarnService, 'warn' | 'unwarn' | 'reset'>;
  players: (serverId: string) => readonly PlayerRef[];
  pick?: typeof pickPlayer;
  confirm?: typeof confirm;
}

let defaultOptions: WarnCommandOptions | undefined;
/** Install the shared runtime service and player source after command registration. */
export function setDefaultWarnCommandOptions(options: WarnCommandOptions | undefined): void {
  defaultOptions = options;
}

function execute(options: WarnCommandOptions, operation: WarnOperation, input: WarnInput) {
  return operation === 'warn'
    ? options.service.warn(input)
    : operation === 'unwarn'
      ? options.service.unwarn(input)
      : options.service.reset(input);
}

/** The existing Discord router supplies guild, role, server and ephemeral-defer checks. */
export function createWarnCommands(injected?: WarnCommandOptions): SlashCommand[] {
  return (['warn', 'unwarn', 'resetwarnings'] as const).map((operation) => {
    const builder = new SlashCommandBuilder()
      .setName(operation)
      .setDescription(
        operation === 'warn'
          ? 'Warn a player with configurable escalation'
          : operation === 'unwarn'
            ? 'Remove one active warning'
            : 'Reset all warnings for a player (owner only)',
      )
      .addStringOption((option) =>
        option
          .setName('player')
          .setDescription('Player name or exact PlayFab ID')
          .setRequired(true)
          .setAutocomplete(true),
      );
    addServerOption(builder);
    if (operation === 'warn')
      builder.addStringOption((option) =>
        option.setName('reason').setDescription('Reason for this warning').setMaxLength(500),
      );
    return {
      data: builder.toJSON(),
      access: 'restricted',
      visibility: 'ephemeral',
      serverOption: true,
      async execute(ctx) {
        try {
          const options = injected ?? defaultOptions;
          if (!options) {
            await ctx.reply('Warning management is not available.');
            return;
          }
          if (!ctx.server) {
            await ctx.reply('Select a valid server.');
            return;
          }
          if (
            operation === 'resetwarnings' &&
            ctx.interaction.user.id !== resolveOwnerDiscordId(ctx.config)
          ) {
            await ctx.reply('Only the bot owner may reset warnings.');
            return;
          }
          const target = await (options.pick ?? pickPlayer)(
            ctx.interaction,
            ctx.interaction.options.getString('player', true),
            options.players(ctx.server.id),
          );
          if (target.kind !== 'player' && target.kind !== 'id') {
            await ctx.reply(
              target.kind === 'notFound'
                ? 'No matching player.'
                : 'Cancelled or timed out. No warnings changed.',
            );
            return;
          }
          const player =
            target.kind === 'player' ? target.player : { id: target.id, name: target.id };
          if (operation !== 'warn') {
            const answer = await (options.confirm ?? confirm)(ctx.interaction, {
              prompt: `${operation === 'unwarn' ? 'Remove one warning from' : 'Reset all warnings for'} ${escapeDiscordText(player.name)} (${player.id})?`,
            });
            if (answer !== 'confirmed') {
              await ctx.reply('Cancelled or timed out. No warnings changed.');
              return;
            }
          }
          const result = await execute(options, operation, {
            playerId: player.id,
            playerName: player.name,
            serverId: ctx.server.id,
            admin: {
              source: 'discord',
              discordId: ctx.interaction.user.id,
              name: ctx.interaction.user.username,
            },
            reason:
              operation === 'warn'
                ? (ctx.interaction.options.getString('reason') ?? undefined)
                : undefined,
          });
          await ctx.reply({
            content: `${escapeDiscordText(player.name)}: ${formatWarnResult(result)}`,
            components: [],
            allowedMentions: { parse: [] },
          });
        } catch {
          await ctx.reply({
            content:
              'Unable to complete the warning operation. Check the warning history before retrying.',
            components: [],
            allowedMentions: { parse: [] },
          });
        }
      },
      autocomplete: (ctx) =>
        playerChoices(
          String(ctx.interaction.options.getFocused()),
          ctx.servers.flatMap((server) => [
            ...((injected ?? defaultOptions)?.players(server.id) ?? []),
          ]),
        ),
    };
  });
}

/** In-game targets must resolve exactly; ambiguous/fuzzy names require an exact ID. */
export function createInGameWarnCommands(injected?: WarnCommandOptions): InGameCommandDefinition[] {
  return (['warn', 'unwarn'] as const).map((operation) => ({
    name: operation,
    adminOnly: true,
    async handler(ctx) {
      if (!ctx.isAdmin) {
        await ctx.reply('You must be an admin to use that command.');
        return;
      }
      try {
        const options = injected ?? defaultOptions;
        if (!options) {
          await ctx.reply('Warning management is not available.');
          return;
        }
        const query = ctx.parsed.positional.join(' ').trim();
        const reason = ctx.parsed.options.reason ?? ctx.parsed.options.r;
        if (!query || reason === true) {
          await ctx.reply(
            `Usage: ${operation} <player name/id>${operation === 'warn' ? ' --reason "reason"' : ''}`,
          );
          return;
        }
        const target = resolvePlayer(query, options.players(ctx.serverId));
        if (target.kind !== 'exact' && target.kind !== 'id') {
          await ctx.reply('No exact player match. Use the full name or PlayFab ID.');
          return;
        }
        const player = target.kind === 'exact' ? target.player : { id: target.id, name: target.id };
        const result = await execute(options, operation, {
          playerId: player.id,
          playerName: player.name,
          serverId: ctx.serverId,
          admin: { source: 'ingame', playFabId: ctx.playFabId, name: ctx.playerName },
          reason: typeof reason === 'string' ? reason : undefined,
        });
        await ctx.reply(`${player.name}: ${formatWarnResult(result)}`);
      } catch {
        await ctx.reply(
          'Unable to complete the warning operation. Check warning history before retrying.',
        );
      }
    },
  }));
}

export function registerInGameWarnCommands(
  router: Pick<InGameCommandRouter, 'register'>,
  options?: WarnCommandOptions,
): void {
  for (const command of createInGameWarnCommands(options)) router.register(command);
}
