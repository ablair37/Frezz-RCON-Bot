import type { SlashCommand } from './types.js';

export {
  addOptionalServerOption,
  addServerOption,
  CommandRegistry,
  registerGuildCommands,
  SERVER_OPTION,
} from './registry.js';
export { createKillstreaksCommand, type KillstreaksCommandSource } from './killstreaks.js';
export type { AutocompleteContext, CommandContext, SlashCommand } from './types.js';

/** Every slash command. Feature issues add theirs here (each command in its own file). */
export const commands: readonly SlashCommand[] = [];
