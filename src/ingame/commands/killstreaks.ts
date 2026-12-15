import type { KillstreakTracker } from '../../features/killstreaks/index.js';
import type { InGameCommandContext, InGameCommandRouter } from '../router.js';

/** Subset of `InGameCommandRouter` needed to register the commands. */
export type KillstreakCommandRegistrar = Pick<InGameCommandRouter, 'register'>;

async function handleKillstreak(
  ctx: InGameCommandContext,
  tracker: KillstreakTracker,
): Promise<void> {
  const snapshot = tracker.getServerSnapshot(ctx.serverId);
  if (!snapshot || !snapshot.enabled) {
    await ctx.reply('Killstreaks are disabled on this server.');
    return;
  }

  const query = ctx.parsed.positional.join(' ').trim();
  if (query) {
    const entry = tracker.findPlayer(ctx.serverId, query);
    if (!entry || entry.streak <= 0) {
      await ctx.reply(`No active kill streak for ${query}.`);
      return;
    }
    await ctx.reply(`${entry.name} is on a ${entry.streak} kill streak!`);
    return;
  }

  let entry = tracker.findPlayer(ctx.serverId, ctx.playFabId);
  if (!entry && ctx.playerName) {
    entry = tracker.findPlayer(ctx.serverId, ctx.playerName);
  }
  if (!entry || entry.streak <= 0) {
    await ctx.reply('You are not on a kill streak.');
    return;
  }
  await ctx.reply(`${entry.name} is on a ${entry.streak} kill streak!`);
}

async function handleTopKillstreak(
  ctx: InGameCommandContext,
  tracker: KillstreakTracker,
): Promise<void> {
  const snapshot = tracker.getServerSnapshot(ctx.serverId);
  if (!snapshot || !snapshot.enabled) {
    await ctx.reply('Killstreaks are disabled on this server.');
    return;
  }

  const top = tracker.getTopStreak(ctx.serverId);
  if (!top || top.streak <= 0) {
    await ctx.reply('No killstreaks have been recorded this match.');
    return;
  }
  const kills = top.streak === 1 ? 'kill' : 'kills';
  await ctx.reply(`${top.name} holds the top killstreak with ${top.streak} ${kills} this match!`);
}

/** Registers the public in-game `killstreak` and `topkillstreak` commands. */
export function registerKillstreakCommands(
  router: KillstreakCommandRegistrar,
  tracker: KillstreakTracker,
): void {
  router.register({
    name: 'killstreak',
    handler: async (ctx) => handleKillstreak(ctx, tracker),
  });
  router.register({
    name: 'topkillstreak',
    handler: async (ctx) => handleTopKillstreak(ctx, tracker),
  });
}
