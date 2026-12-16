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

/** `/unmute server player [reason]`: takes a PlayFab id for players who are offline. */
export function createUnmuteCommand(deps: ModerationDeps = {}): SlashCommand {
  const builder = targetedBuilder('unmute', 'Unmute a player on a server');
  addReasonOption(builder);
  return {
    data: builder.toJSON(),
    serverOption: true,
    autocomplete: playerAutocomplete(deps),
    execute: (ctx) =>
      runTargetedAction(ctx, deps, {
        type: 'unmute',
        allowOffline: true,
        echoes: true,
        buildCommand: (player) => `unmute ${player.id}`,
        reason: readReason,
        describe: (player, server) =>
          `unmuted ${playerDisplay(player)} on ${safeText(server.name)}`,
      }),
  };
}

export const unmuteCommand: SlashCommand = createUnmuteCommand();
