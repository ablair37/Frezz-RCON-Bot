import type { SlashCommand } from '../types.js';
import {
  DURATION_ERROR,
  addDurationOption,
  addReasonOption,
  formatMinutes,
  playerAutocomplete,
  playerDisplay,
  readDuration,
  readReason,
  runTargetedAction,
  safeText,
  targetedBuilder,
  type ModerationDeps,
} from './shared.js';

/** `/mute server player duration [reason]`: 0 minutes is permanent; offline ids allowed. */
export function createMuteCommand(deps: ModerationDeps = {}): SlashCommand {
  const builder = targetedBuilder('mute', 'Mute a player on a server');
  addDurationOption(builder, 'Minutes; 0 = permanent');
  addReasonOption(builder);
  return {
    data: builder.toJSON(),
    serverOption: true,
    autocomplete: playerAutocomplete(deps),
    execute: (ctx) =>
      runTargetedAction(ctx, deps, {
        type: 'mute',
        allowOffline: true,
        echoes: true,
        validate: (c) => (readDuration(c) === null ? DURATION_ERROR : null),
        buildCommand: (player, c) => `mute ${player.id} ${readDuration(c) ?? 0}`,
        durationMinutes: (c) => readDuration(c) ?? 0,
        reason: readReason,
        describe: (player, server, c) =>
          `muted ${playerDisplay(player)} on ${safeText(server.name)} ${formatMinutes(readDuration(c) ?? 0)}`,
      }),
  };
}

export const muteCommand: SlashCommand = createMuteCommand();
