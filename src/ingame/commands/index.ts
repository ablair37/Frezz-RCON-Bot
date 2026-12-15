import type { InGameCommandManager, InGameCommandRouter } from '../router.js';
import { createRequestAdminCommand, type RequestAdminOptions } from './requestadmin.js';
import { createTimeleftCommand } from './timeleft.js';

export { registerKillstreakCommands, type KillstreakCommandRegistrar } from './killstreaks.js';
export {
  createInGameBanLimitCheck,
  createInGameModerationCommands,
  registerInGameModerationCommands,
  type InGameBanLimitChecker,
  type InGameLimitDecision,
  type InGameModerationAction,
  type InGameModerationManager,
  type InGameModerationOptions,
  type InGameModerationRequest,
  type InGameModerationServer,
} from './moderation.js';
export { createTimeleftCommand } from './timeleft.js';
export {
  createRequestAdminCommand,
  type AdminCallPayload,
  type AdminCallServer,
  type RequestAdminConfig,
  type RequestAdminOptions,
} from './requestadmin.js';

/** Call once per router; preserves cooldown state across all requests and aliases. */
export function registerUtilityCommands(
  router: Pick<InGameCommandRouter, 'register'>,
  manager: Pick<InGameCommandManager, 'send'>,
  options: RequestAdminOptions,
): void {
  router.register(createTimeleftCommand(manager));
  router.register(createRequestAdminCommand(options));
}
