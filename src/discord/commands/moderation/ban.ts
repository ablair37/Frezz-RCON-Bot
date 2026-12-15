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

/** `/ban server player duration [reason]`: 0 minutes is permanent; offline ids allowed. */
export function createBanCommand(deps: ModerationDeps = {}): SlashCommand {
  const builder = targetedBuilder('ban', 'Ban a player on a server');
  addDurationOption(builder, 'Minutes; 0 = permanent');
  addReasonOption(builder);
  return {
    data: builder.toJSON(),
    serverOption: true,
    autocomplete: playerAutocomplete(deps),
    execute: (ctx) =>
      runTargetedAction(ctx, deps, {
        type: 'ban',
        allowOffline: true,
        echoes: true,
        validate: (c) => (readDuration(c) === null ? DURATION_ERROR : null),
        buildCommand: (player, c) => {
          const reason = readReason(c);
          const base = `ban ${player.id} ${readDuration(c) ?? 0}`;
          return reason ? `${base} ${reason}` : base;
        },
        durationMinutes: (c) => readDuration(c) ?? 0,
        reason: readReason,
        describe: (player, server, c) =>
          `banned ${playerDisplay(player)} on ${safeText(server.name)} ${formatMinutes(readDuration(c) ?? 0)}`,
      }),
  };
}

export const banCommand: SlashCommand = createBanCommand();
