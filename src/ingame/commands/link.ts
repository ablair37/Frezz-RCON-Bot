import { handleInGameLinkCommand, type InGameLinkCommandOptions } from '../link-command.js';
import type { InGameCommandDefinition } from '../router.js';

export interface InGameLinkOptions extends InGameLinkCommandOptions {
  /** Must deliver only to this verified game identity. Never implement this with server-wide say. */
  sendPrivate?: (serverId: string, playFabId: string, message: string) => Promise<void>;
}

/** The caller identity comes from the authenticated chat event, never a typed target ID. */
export function createInGameLinkCommand(options: InGameLinkOptions = {}): InGameCommandDefinition {
  return {
    name: 'link',
    adminOnly: true,
    throttle: { refillIntervalMs: 30_000, scope: 'player' },
    async handler(ctx) {
      if (!ctx.isAdmin) {
        await ctx.reply('You must be an admin to link your account in-game.');
        return;
      }
      if (ctx.args.length) {
        await ctx.reply('Use link with no arguments to link your own account.');
        return;
      }
      if (!options.sendPrivate) {
        await ctx.reply(
          'Private link-code delivery is unavailable. Ask a senior admin to link your account.',
        );
        return;
      }
      try {
        const result = await handleInGameLinkCommand(
          {
            playFabId: ctx.playFabId,
            playerName: ctx.playerName,
            serverId: ctx.serverId,
          },
          options,
        );
        await options.sendPrivate(ctx.serverId, ctx.playFabId, result.message);
      } catch {
        // Delivery and DB errors must not reveal a code or transport details in public chat/logs.
        await ctx.reply(
          'Could not deliver your link instructions privately. Please try again later.',
        );
      }
    },
  };
}
