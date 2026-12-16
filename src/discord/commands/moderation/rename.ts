import type { CommandContext, SlashCommand } from '../types.js';
import {
  MAX_NAME_LENGTH,
  playerAutocomplete,
  playerDisplay,
  readRequiredText,
  runTargetedAction,
  safeText,
  targetedBuilder,
  type ModerationDeps,
} from './shared.js';

const NAME_OPTION = 'name';

function newName(ctx: CommandContext): string {
  return readRequiredText(ctx, NAME_OPTION, MAX_NAME_LENGTH);
}

/** `/rename server player name`: online players only; audited with the new name. */
export function createRenameCommand(deps: ModerationDeps = {}): SlashCommand {
  const builder = targetedBuilder('rename', 'Rename an online player');
  builder.addStringOption((option) =>
    option
      .setName(NAME_OPTION)
      .setDescription('New name')
      .setRequired(true)
      .setMaxLength(MAX_NAME_LENGTH),
  );
  return {
    data: builder.toJSON(),
    serverOption: true,
    autocomplete: playerAutocomplete(deps),
    execute: (ctx) =>
      runTargetedAction(ctx, deps, {
        type: 'rename',
        allowOffline: false,
        echoes: false,
        validate: (c) => (newName(c) ? null : 'The new name cannot be empty.'),
        buildCommand: (player, c) => `renameplayer ${player.id} ${newName(c)}`,
        reason: (c) => `Renamed to ${newName(c)}`,
        describe: (player, server, c) =>
          `renamed ${playerDisplay(player)} to ${safeText(newName(c))} on ${safeText(server.name)}`,
      }),
  };
}

export const renameCommand: SlashCommand = createRenameCommand();
