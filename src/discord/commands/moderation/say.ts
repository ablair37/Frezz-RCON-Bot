import { SlashCommandBuilder } from 'discord.js';
import { addServerOption } from '../registry.js';
import type { SlashCommand } from '../types.js';
import {
  deliverAudit,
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
      // Every /say must be audited, so without an audit destination nothing is sent.
      const auditSink = resolved.auditSink;
      if (!auditSink) {
        await ctx.reply(MESSAGES.noAuditSink);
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
      const audited = await deliverAudit(
        auditSink,
        {
          action: 'say',
          serverId: server.id,
          serverName: server.name,
          channelId: server.logChannels.audit ?? null,
          adminDiscordId: admin.discordId,
          adminName: admin.name,
          text: message,
          date: resolved.now?.() ?? new Date(),
        },
        ctx.logger,
        resolved.auditTimeoutMs,
      );
      // The message is already out, so this is still a success; say if the audit post failed.
      const warning =
        audited === 'ok'
          ? ''
          : audited === 'timeout'
            ? '\nWarning: the audit log did not answer in time; the bot logged it instead.'
            : '\nWarning: this could not be posted to the audit log; the bot logged it instead.';
      await ctx.reply(`Done: said on ${safeText(server.name)}: ${safeText(message)}${warning}`);
    },
  };
}

export const sayCommand: SlashCommand = createSayCommand();
