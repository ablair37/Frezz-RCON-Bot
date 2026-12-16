import { registerMapVoteCommands, type MapVoteService } from '../../features/mapvote/index.js';
import {
  createTeleportInGameCommands,
  type TeleportService,
} from '../../features/teleport/index.js';
import type { KillstreakTracker } from '../../features/killstreaks/index.js';
import {
  registerInGameWarnCommands,
  type WarnCommandOptions,
} from '../../features/warns/commands.js';
import type { InGameCommandRouter } from '../router.js';
import { registerKillstreakCommands } from './killstreaks.js';
import { createInGameLinkCommand, type InGameLinkOptions } from './link.js';
import { createRequestAdminCommand, type RequestAdminOptions } from './requestadmin.js';
import { createTimeleftCommand } from './timeleft.js';
import {
  registerInGameModerationCommands,
  type InGameModerationManager,
  type InGameModerationOptions,
} from './moderation.js';

export interface DefaultInGameCommandOptions {
  manager: InGameModerationManager;
  killstreaks: KillstreakTracker;
  requestAdmin: RequestAdminOptions;
  moderation: Omit<InGameModerationOptions, 'manager'>;
  link?: InGameLinkOptions;
  teleport?: TeleportService;
  mapvote?: MapVoteService;
  warns?: WarnCommandOptions;
}

/** Register once before attaching the router. Server allow-lists and live admin checks still apply. */
export function registerDefaultInGameCommands(
  router: Pick<InGameCommandRouter, 'register'>,
  options: DefaultInGameCommandOptions,
): void {
  for (const command of createTeleportInGameCommands(options.teleport)) router.register(command);
  registerMapVoteCommands(router, options.mapvote);
  router.register(createTimeleftCommand(options.manager));
  router.register(createRequestAdminCommand(options.requestAdmin));
  router.register(createInGameLinkCommand(options.link));
  registerKillstreakCommands(router, options.killstreaks);
  registerInGameModerationCommands(router, { ...options.moderation, manager: options.manager });
  registerInGameWarnCommands(router, options.warns);
}
