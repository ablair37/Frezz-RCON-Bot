import type { SlashCommand } from '../types.js';
import {
  globalAutocomplete,
  globalBuilder,
  runGlobalAction,
  type GlobalModerationDeps,
} from './global-shared.js';

/** `/globalmute player duration [reason]`: on every server that takes global punishments; bot-wide roles only. */
export function createGlobalMuteCommand(deps: GlobalModerationDeps = {}): SlashCommand {
  return {
    data: globalBuilder('globalmute', 'Mute a player on every server', true).toJSON(),
    autocomplete: globalAutocomplete(deps),
    execute: (ctx) => runGlobalAction(ctx, deps, 'globalmute'),
  };
}

export const globalMuteCommand: SlashCommand = createGlobalMuteCommand();
