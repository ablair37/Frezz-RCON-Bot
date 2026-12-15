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

/** `/kill server player [reason]`: online players only, and audited (the old bot never was). */
export function createKillCommand(deps: ModerationDeps = {}): SlashCommand {
  const builder = targetedBuilder('kill', 'Kill an online player');
  addReasonOption(builder);
  return {
    data: builder.toJSON(),
    serverOption: true,
    autocomplete: playerAutocomplete(deps),
    execute: (ctx) =>
      runTargetedAction(ctx, deps, {
        type: 'kill',
        allowOffline: false,
        echoes: false,
        buildCommand: (player) => `killplayer ${player.id}`,
        reason: readReason,
        describe: (player, server) => `killed ${playerDisplay(player)} on ${safeText(server.name)}`,
      }),
  };
}

export const killCommand: SlashCommand = createKillCommand();
