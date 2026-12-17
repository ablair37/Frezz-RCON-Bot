import type { SlashCommand } from '../types.js';
import {
  globalAutocomplete,
  globalBuilder,
  runGlobalAction,
  type GlobalModerationDeps,
} from './global-shared.js';

/** `/globalunmute player [reason]`: on every server that takes global punishments; bot-wide roles only. */
export function createGlobalUnmuteCommand(deps: GlobalModerationDeps = {}): SlashCommand {
  return {
    data: globalBuilder('globalunmute', 'Unmute a player on every server', false).toJSON(),
    autocomplete: globalAutocomplete(deps),
    execute: (ctx) => runGlobalAction(ctx, deps, 'globalunmute'),
  };
}

export const globalUnmuteCommand: SlashCommand = createGlobalUnmuteCommand();
