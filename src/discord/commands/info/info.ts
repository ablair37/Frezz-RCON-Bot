import { SlashCommandBuilder } from 'discord.js';
import type { ServerLiveState } from '../../../servers/index.js';
import type { CommandContext, SlashCommand } from '../types.js';
import {
  addOptionalServerOption,
  escapeDiscordText,
  fitDiscordMessage,
  focusedValue,
  formatConnectInfo,
  formatError,
  formatUtcDate,
  getDefaultInfoServerManager,
  getSelectedServerId,
  playersFromState,
  readTargetState,
  resolveServerTargets,
  serverAutocomplete,
  serverStatusLabel,
  type InfoCommandOptions as SharedInfoCommandOptions,
} from './shared.js';

export type InfoCommandOptions = SharedInfoCommandOptions;

const MATCH_STATE_LABELS: Record<NonNullable<ServerLiveState['matchState']>, string> = {
  waiting_to_start: 'Waiting to start',
  in_progress: 'In progress',
  waiting_post_match: 'Waiting post match',
  leaving_map: 'Leaving map',
  other: 'Other',
};

function formatMatchState(state: ServerLiveState): string {
  if (state.rawMatchState) return escapeDiscordText(state.rawMatchState, 'unknown');
  if (state.matchState) return MATCH_STATE_LABELS[state.matchState] ?? 'Other';
  return 'unknown';
}

function serverInfoLines(state: ServerLiveState, connect: string): string[] {
  const playerCount = playersFromState(state).length;
  const players =
    typeof state.maxPlayers === 'number' ? `${playerCount}/${state.maxPlayers}` : `${playerCount}`;
  const lines = [
    `RCON: ${escapeDiscordText(state.clientState)}`,
    `Hostname: ${escapeDiscordText(state.hostname, 'unknown')}`,
    `Map: ${escapeDiscordText(state.map, 'unknown')}`,
    `Mode: ${escapeDiscordText(state.gamemode, 'unknown')}`,
    `Players: ${players}`,
    `Match: ${formatMatchState(state)}`,
    `Connect: ${connect}`,
  ];
  const connectedAt = formatUtcDate(state.lastConnectedAt);
  if (connectedAt) lines.push(`Last connected: ${connectedAt}`);
  const disconnectedAt = formatUtcDate(state.lastDisconnectedAt);
  if (disconnectedAt) lines.push(`Last disconnected: ${disconnectedAt}`);
  const downSince = formatUtcDate(state.downSince);
  if (downSince) lines.push(`Down since: ${downSince}`);
  return lines;
}

/**
 * `/info [server]` — map, server info and connection details from ServerManager's live state.
 * No RCON round trip is needed, so a disconnected server can never hang the command.
 */
export function createInfoCommand(options: InfoCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('info')
    .setDescription('Show map, server info and connection details');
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
          const connect = formatConnectInfo(target.config);
          if (!state) {
            blocks.push(
              [
                `**${escapeDiscordText(target.name)}** — offline (no live state available)`,
                `Connect: ${connect}`,
              ].join('\n'),
            );
            continue;
          }
          blocks.push(
            [
              `**${escapeDiscordText(target.name)}** — ${serverStatusLabel(state)}`,
              ...serverInfoLines(state, connect),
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

export const infoCommand: SlashCommand = createInfoCommand();
