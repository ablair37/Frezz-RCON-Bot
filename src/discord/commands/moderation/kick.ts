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

/** `/kick server player [reason]`: online players only. */
export function createKickCommand(deps: ModerationDeps = {}): SlashCommand {
  const builder = targetedBuilder('kick', 'Kick an online player from a server');
  addReasonOption(builder);
  return {
    data: builder.toJSON(),
    serverOption: true,
    autocomplete: playerAutocomplete(deps),
    execute: (ctx) =>
      runTargetedAction(ctx, deps, {
        type: 'kick',
        allowOffline: false,
        echoes: true,
        buildCommand: (player, c) => {
          const reason = readReason(c);
          return reason ? `kick ${player.id} ${reason}` : `kick ${player.id}`;
        },
        reason: readReason,
        describe: (player, server) =>
          `kicked ${playerDisplay(player)} from ${safeText(server.name)}`,
      }),
  };
}

export const kickCommand: SlashCommand = createKickCommand();
