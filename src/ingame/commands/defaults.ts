import type { KillstreakTracker } from '../../features/killstreaks/index.js';
import type { InGameCommandManager, InGameCommandRouter } from '../router.js';
import { registerKillstreakCommands } from './killstreaks.js';
import { createInGameLinkCommand, type InGameLinkOptions } from './link.js';
import { createRequestAdminCommand, type RequestAdminOptions } from './requestadmin.js';
import { createTimeleftCommand } from './timeleft.js';

export interface DefaultInGameCommandOptions {
  manager: Pick<InGameCommandManager, 'send'>;
  killstreaks: KillstreakTracker;
  requestAdmin: RequestAdminOptions;
  link?: InGameLinkOptions;
}

/** Register once before attaching the router. Server allow-lists and live admin checks still apply. */
export function registerDefaultInGameCommands(
  router: Pick<InGameCommandRouter, 'register'>,
  options: DefaultInGameCommandOptions,
): void {
  router.register(createTimeleftCommand(options.manager));
  router.register(createRequestAdminCommand(options.requestAdmin));
  router.register(createInGameLinkCommand(options.link));
  registerKillstreakCommands(router, options.killstreaks);
}
