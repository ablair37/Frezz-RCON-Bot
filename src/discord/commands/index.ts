import { rconCommand } from './owner/index.js';
import type { SlashCommand } from './types.js';

export {
  addServerOption,
  CommandRegistry,
  registerGuildCommands,
  SERVER_OPTION,
} from './registry.js';
export * from './owner/index.js';
export type {
  AutocompleteContext,
  CommandContext,
  CommandRejectionContext,
  CommandRejectionReason,
  SlashCommand,
} from './types.js';

/** Every slash command. Feature issues add theirs here (each command in its own file). */
export const commands: readonly SlashCommand[] = [rconCommand];
