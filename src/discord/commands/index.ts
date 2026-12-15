import {
  chatlogCommand,
  infoCommand,
  pingCommand,
  playersCommand,
  serverCommand,
} from './info/index.js';
import { linkCommand } from './link.js';
import { rconCommand } from './owner/index.js';
import type { SlashCommand } from './types.js';

export {
  canManageAdminLinks,
  createLinkCommand,
  formatDiscordUserHandle,
  linkCommand,
  type LinkCommandOptions,
} from './link.js';
export {
  addOptionalServerOption,
  addServerOption,
  CommandRegistry,
  registerGuildCommands,
  SERVER_OPTION,
} from './registry.js';
export { createKillstreaksCommand, type KillstreaksCommandSource } from './killstreaks.js';
export * from './info/index.js';
export * from './owner/index.js';
export type {
  AutocompleteContext,
  CommandContext,
  CommandRejectionContext,
  CommandRejectionReason,
  SlashCommand,
} from './types.js';

/** Every slash command. Feature issues add theirs here (each command in its own file). */
export const commands: readonly SlashCommand[] = [
  linkCommand,
  playersCommand,
  serverCommand,
  chatlogCommand,
  infoCommand,
  pingCommand,
  rconCommand,
];
