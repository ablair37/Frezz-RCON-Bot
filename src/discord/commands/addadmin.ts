import { escapeMarkdown, SlashCommandBuilder } from 'discord.js';
import {
  addDiscordUserOption,
  addPlayFabOption,
  adminCommandAllowed,
  adminDeniedMessage,
  confirmAdminAction,
  discordIdentityNote,
  formatDiscordUserHandle,
  formatServerAdminResult,
  getDefaultAdminService,
  readDiscordUserIdentity,
  readPlayFabInput,
  replyMissingService,
  type AdminCommandOptions,
} from './admin-shared.js';
import { addServerOption } from './registry.js';
import type { SlashCommand } from './types.js';

/** `/addadmin server:<id> player:<playfab> [discord_user:<user>]` — owner-restricted, confirmed. */
export function createAddAdminCommand(options: AdminCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('addadmin')
    .setDescription('Add an admin to one server');
  addPlayFabOption(builder);
  addDiscordUserOption(builder);
  addServerOption(builder);

  return {
    data: builder.toJSON(),
    access: 'restricted',
    serverOption: true,
    async execute(ctx) {
      if (!adminCommandAllowed(ctx, 'addadmin')) {
        await ctx.reply(adminDeniedMessage());
        return;
      }
      const server = ctx.server;
      if (!server) {
        await ctx.reply('Unknown server. Pick one from the list.');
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
      const prompt = `Add admin \`${target.playFabId}\` on ${escapeMarkdown(server.name)}${discordIdentityNote(discord)}?`;
      if (!(await confirmAdminAction(ctx, options, prompt, 'Add admin', false))) {
        return;
      }
      const result = await service.addAdmin(server.id, {
        playFabId: target.playFabId,
        ...discord,
        actor: {
          source: 'discord',
          name: formatDiscordUserHandle(ctx.interaction.user),
          discordId: ctx.interaction.user.id,
        },
      });
      await ctx.reply(formatServerAdminResult(result));
    },
  };
}

export const addAdminCommand: SlashCommand = createAddAdminCommand();
