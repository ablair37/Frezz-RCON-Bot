import type { SlashCommand } from '../types.js';
import {
  globalAutocomplete,
  globalBuilder,
  runGlobalAction,
  type GlobalModerationDeps,
} from './global-shared.js';

/** `/globalban player duration [reason]`: on every server that takes global punishments; bot-wide roles only. */
export function createGlobalBanCommand(deps: GlobalModerationDeps = {}): SlashCommand {
  return {
    data: globalBuilder('globalban', 'Ban a player on every server', true).toJSON(),
    autocomplete: globalAutocomplete(deps),
    execute: (ctx) => runGlobalAction(ctx, deps, 'globalban'),
  };
}

export const globalBanCommand: SlashCommand = createGlobalBanCommand();
