import {
  chatlogCommand,
  infoCommand,
  pingCommand,
  playersCommand,
  serverCommand,
} from './info/index.js';
import type { SlashCommand } from './types.js';

export {
  addServerOption,
  CommandRegistry,
  registerGuildCommands,
  SERVER_OPTION,
} from './registry.js';
export * from './info/index.js';
export type { AutocompleteContext, CommandContext, SlashCommand } from './types.js';

/** Every slash command. Feature issues add theirs here (each command in its own file). */
export const commands: readonly SlashCommand[] = [
  playersCommand,
  serverCommand,
  chatlogCommand,
  infoCommand,
  pingCommand,
];
