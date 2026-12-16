import { NON_ADMIN_REPLY, type InGameCommandRouter } from '../../ingame/router.js';
import type { MapVoteService } from './service.js';

/** Subset of `InGameCommandRouter` needed to register map vote commands. */
export type MapVoteCommandRegistrar = Pick<InGameCommandRouter, 'register'>;

/**
 * Registers public `!votemap` (with `!rtv` and `!mapvote` aliases) and admin-only
 * `!cancelmapvote` in-game commands. Also supports `!votemap cancel` for live admins.
 */
export function registerMapVoteCommands(
  router: MapVoteCommandRegistrar,
  service?: MapVoteService,
): void {
  router.register({
    name: 'votemap',
    aliases: ['rtv', 'mapvote'],
    handler: async (ctx) => {
      if (!service) {
        await ctx.reply('Map voting is not available.');
        return;
      }
      if (Object.keys(ctx.parsed.options).length > 0) {
        await ctx.reply('Invalid arguments: option flags are not supported.');
        return;
      }

      if (
        ctx.parsed.positional.length === 1 &&
        ctx.parsed.positional[0]?.toLowerCase() === 'cancel'
      ) {
        if (!ctx.isAdmin) {
          await ctx.reply(NON_ADMIN_REPLY);
          return;
        }
        const cancelResult = service.cancelVote(ctx.serverId, ctx.playerName);
        await ctx.reply(cancelResult.message);
        return;
      }

      const choice = ctx.parsed.positional.join(' ').trim();
      const result = service.vote(ctx.serverId, {
        playFabId: ctx.playFabId,
        playerName: ctx.playerName,
        ...(choice ? { choice } : {}),
      });
      await ctx.reply(result.message);
    },
  });

  router.register({
    name: 'cancelmapvote',
    adminOnly: true,
    handler: async (ctx) => {
      if (!service) {
        await ctx.reply('Map voting is not available.');
        return;
      }
      if (Object.keys(ctx.parsed.options).length > 0) {
        await ctx.reply('Invalid arguments: option flags are not supported.');
        return;
      }

      const result = service.cancelVote(ctx.serverId, ctx.playerName);
      await ctx.reply(result.message);
    },
  });
}
