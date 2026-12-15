import { SlashCommandBuilder } from 'discord.js';
import {
  formatAllKillstreaks,
  formatServerKillstreaks,
  type KillstreakServerSnapshot,
} from '../../features/killstreaks/index.js';
import { addOptionalServerOption } from './registry.js';
import type { SlashCommand } from './types.js';

/** Subset of `KillstreakTracker` needed by `/killstreaks`. */
export interface KillstreaksCommandSource {
  getServerSnapshot(serverId: string): KillstreakServerSnapshot | null;
  getAllSnapshots(): KillstreakServerSnapshot[];
}

let defaultSource: KillstreaksCommandSource | undefined;
/** Composition supplies the running tracker; clearing it makes the registered command fail closed. */
export function setDefaultKillstreaksSource(source: KillstreaksCommandSource | undefined): void {
  defaultSource = source;
}

/** Builds `/killstreaks [server]`: public, showing top and current streaks. */
export function createKillstreaksCommand(source?: KillstreaksCommandSource): SlashCommand {
  const builder = addOptionalServerOption(
    new SlashCommandBuilder()
      .setName('killstreaks')
      .setDescription('Show current and top killstreaks'),
  );

  return {
    data: builder.toJSON(),
    access: 'public',
    serverOption: true,
    execute: async (ctx) => {
      const tracker = source ?? defaultSource;
      if (!tracker) {
        await ctx.reply('Killstreak tracking is not available.');
        return;
      }
      if (ctx.server) {
        const snapshot = tracker.getServerSnapshot(ctx.server.id);
        if (!snapshot) {
          await ctx.reply('Killstreak tracking is not available for that server.');
          return;
        }
        await ctx.reply(formatServerKillstreaks(snapshot));
        return;
      }
      await ctx.reply(formatAllKillstreaks(tracker.getAllSnapshots()));
    },
  };
}

export const killstreaksCommand = createKillstreaksCommand();
