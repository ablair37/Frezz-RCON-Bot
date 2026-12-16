import type { SlashCommand } from '../types.js';
import {
  addReasonOption,
  playerAutocomplete,
  playerDisplay,
  readReason,
  runTargetedAction,
  safeText,
  targetedBuilder,
  type ModerationDeps,
} from './shared.js';

/** `/unban server player [reason]`: takes a PlayFab id for players who are offline. */
export function createUnbanCommand(deps: ModerationDeps = {}): SlashCommand {
  const builder = targetedBuilder('unban', 'Unban a player on a server');
  addReasonOption(builder);
  return {
    data: builder.toJSON(),
    serverOption: true,
    autocomplete: playerAutocomplete(deps),
    execute: (ctx) =>
      runTargetedAction(ctx, deps, {
        type: 'unban',
        allowOffline: true,
        echoes: true,
        buildCommand: (player) => `unban ${player.id}`,
        reason: readReason,
        describe: (player, server) =>
          `unbanned ${playerDisplay(player)} on ${safeText(server.name)}`,
      }),
  };
}

export const unbanCommand: SlashCommand = createUnbanCommand();
