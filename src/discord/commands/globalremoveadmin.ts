import { SlashCommandBuilder } from 'discord.js';
import {
  addPlayFabOption,
  adminCommandAllowed,
  adminDeniedMessage,
  confirmAdminAction,
  formatGlobalAdminResult,
  getDefaultAdminService,
  readPlayFabInput,
  replyMissingService,
  type AdminCommandOptions,
} from './admin-shared.js';
import type { SlashCommand } from './types.js';

/** `/globalremoveadmin player:<playfab>` — owner-restricted, confirmed. */
export function createGlobalRemoveAdminCommand(options: AdminCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('globalremoveadmin')
    .setDescription('Remove an admin from every server');
  addPlayFabOption(builder);

  return {
    data: builder.toJSON(),
    access: 'restricted',
    async execute(ctx) {
      if (!adminCommandAllowed(ctx, 'globalremoveadmin')) {
        await ctx.reply(adminDeniedMessage());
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
      const prompt = `Remove admin \`${target.playFabId}\` from every server?`;
      if (!(await confirmAdminAction(ctx, options, prompt, 'Remove admin', true))) {
        return;
      }
      const result = await service.removeGlobalAdmin({
        playFabId: target.playFabId,
      });
      await ctx.reply(formatGlobalAdminResult(result));
    },
  };
}

export const globalRemoveAdminCommand: SlashCommand = createGlobalRemoveAdminCommand();
