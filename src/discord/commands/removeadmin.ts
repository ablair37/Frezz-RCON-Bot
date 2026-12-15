import { escapeMarkdown, SlashCommandBuilder } from 'discord.js';
import {
  addPlayFabOption,
  adminCommandAllowed,
  adminDeniedMessage,
  confirmAdminAction,
  formatServerAdminResult,
  getDefaultAdminService,
  readPlayFabInput,
  replyMissingService,
  type AdminCommandOptions,
} from './admin-shared.js';
import { addServerOption } from './registry.js';
import type { SlashCommand } from './types.js';

/** `/removeadmin server:<id> player:<playfab>` — owner-restricted, confirmed. */
export function createRemoveAdminCommand(options: AdminCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('removeadmin')
    .setDescription('Remove an admin from one server');
  addPlayFabOption(builder);
  addServerOption(builder);

  return {
    data: builder.toJSON(),
    access: 'restricted',
    serverOption: true,
    async execute(ctx) {
      if (!adminCommandAllowed(ctx, 'removeadmin')) {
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
      const service = options.service ?? getDefaultAdminService();
      if (!service) {
        await replyMissingService(ctx);
        return;
      }
      const prompt = `Remove admin \`${target.playFabId}\` from ${escapeMarkdown(server.name)}?`;
      if (!(await confirmAdminAction(ctx, options, prompt, 'Remove admin', true))) {
        return;
      }
      const result = await service.removeAdmin(server.id, {
        playFabId: target.playFabId,
      });
      await ctx.reply(formatServerAdminResult(result));
    },
  };
}

export const removeAdminCommand: SlashCommand = createRemoveAdminCommand();
