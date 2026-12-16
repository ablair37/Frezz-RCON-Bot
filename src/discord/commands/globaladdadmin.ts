import { SlashCommandBuilder } from 'discord.js';
import {
  addDiscordUserOption,
  addPlayFabOption,
  adminCommandAllowed,
  adminDeniedMessage,
  confirmAdminAction,
  discordIdentityNote,
  formatDiscordUserHandle,
  formatGlobalAdminResult,
  getDefaultAdminService,
  readDiscordUserIdentity,
  readPlayFabInput,
  replyMissingService,
  type AdminCommandOptions,
} from './admin-shared.js';
import type { SlashCommand } from './types.js';

/** `/globaladdadmin player:<playfab> [discord_user:<user>]` — owner-restricted, confirmed. */
export function createGlobalAddAdminCommand(options: AdminCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('globaladdadmin')
    .setDescription('Add an admin to every server');
  addPlayFabOption(builder);
  addDiscordUserOption(builder);

  return {
    data: builder.toJSON(),
    access: 'restricted',
    async execute(ctx) {
      if (!adminCommandAllowed(ctx, 'globaladdadmin')) {
        await ctx.reply(adminDeniedMessage());
        return;
      }
      const target = readPlayFabInput(ctx);
      if (!target.ok) {
        await ctx.reply(target.message);
        return;
      }
      const discord = readDiscordUserIdentity(ctx);
      const service = options.service ?? getDefaultAdminService();
      if (!service) {
        await replyMissingService(ctx);
        return;
      }
      const prompt = `Add admin \`${target.playFabId}\` on every server${discordIdentityNote(discord)}?`;
      if (!(await confirmAdminAction(ctx, options, prompt, 'Add admin', false))) {
        return;
      }
      const result = await service.addGlobalAdmin({
        playFabId: target.playFabId,
        ...discord,
        actor: {
          source: 'discord',
          name: formatDiscordUserHandle(ctx.interaction.user),
          discordId: ctx.interaction.user.id,
        },
      });
      await ctx.reply(formatGlobalAdminResult(result));
    },
  };
}

export const globalAddAdminCommand: SlashCommand = createGlobalAddAdminCommand();
