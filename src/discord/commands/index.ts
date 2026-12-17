import { escalationDeliveryCommand } from '../../features/moderation/escalation-delivery-command.js';
import { escalationResolveCommand } from '../../features/moderation/escalation-recovery.js';
import { announcementsCommand } from '../../features/announcements/commands.js';
import { createTeleportCommands } from '../../features/teleport/commands.js';
import { automodCommand } from '../../features/automod/commands.js';
import { addAdminCommand } from './addadmin.js';
import { createWarnCommands } from '../../features/warns/commands.js';
import { whitelistCommand } from '../../features/whitelist/command.js';
import { profileCommand } from '../../features/profile/command.js';
import { killstreaksCommand } from './killstreaks.js';
import { adminActionsCommand } from '../../features/stats/index.js';
import { adminsCommand } from './admins.js';
import { globalAddAdminCommand } from './globaladdadmin.js';
import { globalRemoveAdminCommand } from './globalremoveadmin.js';
import { historyCommands } from './history/index.js';
import {
  chatlogCommand,
  infoCommand,
  pingCommand,
  playersCommand,
  serverCommand,
  statsCommand,
} from './info/index.js';
import { linkCommand } from './link.js';
import { lookupPlayerCommand } from './lookupplayer.js';
import {
  banCommand,
  globalBanCommand,
  globalMuteCommand,
  globalUnbanCommand,
  globalUnmuteCommand,
  kickCommand,
  killCommand,
  muteCommand,
  renameCommand,
  sayCommand,
  unbanCommand,
  unmuteCommand,
} from './moderation/index.js';
import { rconCommand } from './owner/index.js';
import { removeAdminCommand } from './removeadmin.js';
import type { SlashCommand } from './types.js';

export { addAdminCommand, createAddAdminCommand } from './addadmin.js';
export {
  addDiscordUserOption,
  addPlayFabOption,
  adminCommandAllowed,
  confirmAdminAction,
  formatGlobalAdminResult,
  formatServerAdminResult,
  getDefaultAdminService,
  setDefaultAdminService,
  type AdminCommandOptions,
  type AdminConfirmFn,
  type AdminMutationServiceLike,
  type AdminReportServiceLike,
  type AdminServiceLike,
} from './admin-shared.js';
export {
  adminsCommand,
  createAdminsCommand,
  formatPlaytime,
  type AdminsCommandOptions,
} from './admins.js';
export { createGlobalAddAdminCommand, globalAddAdminCommand } from './globaladdadmin.js';
export { createGlobalRemoveAdminCommand, globalRemoveAdminCommand } from './globalremoveadmin.js';
export * from './info/index.js';
export * from './history/index.js';
export {
  createLookupPlayerCommand,
  lookupPlayerCommand,
  setDefaultLookupPlayerService,
  type LookupPlayerCommandOptions,
  type LookupPlayerServiceLike,
} from './lookupplayer.js';
export {
  canManageAdminLinks,
  createLinkCommand,
  formatDiscordUserHandle,
  linkCommand,
  type LinkCommandOptions,
} from './link.js';
export * from './owner/index.js';
export {
  addOptionalServerOption,
  addServerOption,
  CommandRegistry,
  registerGuildCommands,
  SERVER_OPTION,
} from './registry.js';
export {
  createKillstreaksCommand,
  killstreaksCommand,
  setDefaultKillstreaksSource,
  type KillstreaksCommandSource,
} from './killstreaks.js';
export { createRemoveAdminCommand, removeAdminCommand } from './removeadmin.js';
export * from './moderation/index.js';
export type {
  AutocompleteContext,
  CommandContext,
  CommandRejectionContext,
  CommandRejectionReason,
  SlashCommand,
} from './types.js';

/** Every slash command. Feature issues add theirs here (each command in its own file). */
export const commands: readonly SlashCommand[] = [
  ...createTeleportCommands(),
  ...createWarnCommands(),
  announcementsCommand,
  automodCommand,
  escalationDeliveryCommand,
  escalationResolveCommand,
  killstreaksCommand,
  whitelistCommand,
  ...historyCommands,
  adminActionsCommand,
  adminsCommand,
  addAdminCommand,
  removeAdminCommand,
  globalAddAdminCommand,
  globalRemoveAdminCommand,
  linkCommand,
  lookupPlayerCommand,
  profileCommand,
  playersCommand,
  serverCommand,
  chatlogCommand,
  infoCommand,
  pingCommand,
  statsCommand,
  rconCommand,
  banCommand,
  kickCommand,
  muteCommand,
  unbanCommand,
  unmuteCommand,
  globalBanCommand,
  globalMuteCommand,
  globalUnbanCommand,
  globalUnmuteCommand,
  killCommand,
  renameCommand,
  sayCommand,
];
