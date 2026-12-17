import type { SlashCommand } from '../types.js';
import {
  globalAutocomplete,
  globalBuilder,
  runGlobalAction,
  type GlobalModerationDeps,
} from './global-shared.js';

/** `/globalunban player [reason]`: on every server that takes global punishments; bot-wide roles only. */
export function createGlobalUnbanCommand(deps: GlobalModerationDeps = {}): SlashCommand {
  return {
    data: globalBuilder('globalunban', 'Unban a player on every server', false).toJSON(),
    autocomplete: globalAutocomplete(deps),
    execute: (ctx) => runGlobalAction(ctx, deps, 'globalunban'),
  };
}

export const globalUnbanCommand: SlashCommand = createGlobalUnbanCommand();
