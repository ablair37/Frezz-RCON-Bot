import { SlashCommandBuilder } from 'discord.js';
import { addServerOption } from '../registry.js';
import type { SlashCommand } from '../types.js';
import {
  MAX_SAY_LENGTH,
  MESSAGES,
  readAdmin,
  readRequiredText,
  resolveDeps,
  safeText,
  sanitizeRconText,
  sendChecked,
  type ModerationDeps,
} from './shared.js';

const MESSAGE_OPTION = 'message';

/** `/say server message`: broadcasts as `AdminName: message` and posts an audit record. */
export function createSayCommand(deps: ModerationDeps = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('say')
    .setDescription('Send a message to everyone on a server');
  addServerOption(builder);
  builder.addStringOption((option) =>
    option
      .setName(MESSAGE_OPTION)
      .setDescription('Message')
      .setRequired(true)
      .setMaxLength(MAX_SAY_LENGTH),
  );
  return {
    data: builder.toJSON(),
    serverOption: true,
    async execute(ctx) {
      const resolved = resolveDeps(deps);
      const { manager } = resolved;
      if (!manager) {
        await ctx.reply(MESSAGES.notConfigured);
        return;
      }
      const server = ctx.server;
      if (!server) {
        await ctx.reply(MESSAGES.noServer);
        return;
      }
      const message = readRequiredText(ctx, MESSAGE_OPTION, MAX_SAY_LENGTH);
      if (!message) {
        await ctx.reply('The message cannot be empty.');
        return;
      }
      const admin = readAdmin(ctx);
      const speaker = sanitizeRconText(admin.name, 32) || 'Admin';
      const sent = await sendChecked(resolved, manager, server, `say ${speaker}: ${message}`);
      if (!sent.ok) {
        await ctx.reply(sent.message);
        return;
      }
      if (resolved.auditSink) {
        try {
          await resolved.auditSink({
            action: 'say',
            serverId: server.id,
            serverName: server.name,
            channelId: server.logChannels.audit ?? null,
            adminDiscordId: admin.discordId,
            adminName: admin.name,
            text: message,
            date: resolved.now?.() ?? new Date(),
          });
        } catch (error) {
          ctx.logger.warn({ err: error, serverId: server.id }, 'Could not audit /say');
        }
      } else {
        ctx.logger.warn({ serverId: server.id }, 'No moderation audit sink: /say was not audited');
      }
      await ctx.reply(`Done: said on ${safeText(server.name)}: ${safeText(message)}`);
    },
  };
}

export const sayCommand: SlashCommand = createSayCommand();
