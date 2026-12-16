import { SlashCommandBuilder } from 'discord.js';
import { addServerOption } from '../../discord/commands/registry.js';
import type { CommandContext, SlashCommand } from '../../discord/commands/types.js';
import { escapeDiscordText } from '../moderation/report.js';
import {
  AnnouncementError,
  MAX_ANNOUNCEMENT_LENGTH,
  type AnnouncementsServiceLike,
} from './types.js';

export const ANNOUNCEMENTS_COMMAND_NAME = 'announcements';
export const ANNOUNCEMENTS_ACTION_OPTION = 'action';
export const ANNOUNCEMENTS_MESSAGE_OPTION = 'message';
export const ANNOUNCEMENTS_INDEX_OPTION = 'index';
export const ANNOUNCEMENTS_TO_OPTION = 'to';

const ACTIONS = [
  { name: 'List messages', value: 'list' },
  { name: 'Add message', value: 'add' },
  { name: 'Remove message', value: 'remove' },
  { name: 'Reorder message', value: 'reorder' },
] as const;

export type AnnouncementsAction = (typeof ACTIONS)[number]['value'];

let defaultService: AnnouncementsServiceLike | undefined;

/** Sets the shared announcements service wired at application startup. */
export function setDefaultAnnouncementsService(
  service: AnnouncementsServiceLike | undefined,
): void {
  defaultService = service;
}

function serverLabel(ctx: CommandContext): string {
  return ctx.server ? escapeDiscordText(ctx.server.name) : 'unknown server';
}

function buildListReply(
  ctx: CommandContext,
  messages: readonly string[],
  service: AnnouncementsServiceLike,
): string {
  const cfg = ctx.server ? service.getServerConfig(ctx.server.id) : undefined;
  const status = cfg
    ? `**${cfg.enabled ? 'enabled' : 'disabled'}** (every ${cfg.intervalMinutes}m, ${cfg.order})`
    : 'configured';
  const header = `Announcements for ${serverLabel(ctx)} — ${status} (${messages.length} message${messages.length === 1 ? '' : 's'}).`;
  if (messages.length === 0) {
    return `${header}\nNo announcement messages configured.`;
  }

  let body = '';
  let shown = 0;
  for (let i = 0; i < messages.length; i++) {
    const line = `\n${i + 1}. ${escapeDiscordText(messages[i]!)}`;
    if (header.length + body.length + line.length + 40 > 1900) {
      break;
    }
    body += line;
    shown += 1;
  }
  const remaining = messages.length - shown;
  const suffix = remaining > 0 ? `\n...and ${remaining} more` : '';
  return `${header.slice(0, 400)}${body}${suffix}`;
}

/** Builds the `/announcements` slash command for managing per-server rotating announcements. */
export function createAnnouncementsCommand(service?: AnnouncementsServiceLike): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName(ANNOUNCEMENTS_COMMAND_NAME)
    .setDescription('List, add, remove, or reorder scheduled announcements for a server')
    .addStringOption((option) =>
      option
        .setName(ANNOUNCEMENTS_ACTION_OPTION)
        .setDescription('Action to perform')
        .setRequired(true)
        .addChoices(...ACTIONS),
    )
    .addStringOption((option) =>
      option
        .setName(ANNOUNCEMENTS_MESSAGE_OPTION)
        .setDescription(`Announcement message (for add, max ${MAX_ANNOUNCEMENT_LENGTH} chars)`)
        .setRequired(false)
        .setMaxLength(MAX_ANNOUNCEMENT_LENGTH),
    )
    .addIntegerOption((option) =>
      option
        .setName(ANNOUNCEMENTS_INDEX_OPTION)
        .setDescription('1-based message number (for remove or reorder)')
        .setRequired(false)
        .setMinValue(1),
    )
    .addIntegerOption((option) =>
      option
        .setName(ANNOUNCEMENTS_TO_OPTION)
        .setDescription('Target 1-based position (for reorder)')
        .setRequired(false)
        .setMinValue(1),
    );
  addServerOption(builder);

  return {
    data: builder.toJSON(),
    access: 'restricted',
    serverOption: true,
    visibility: 'ephemeral',
    async execute(ctx) {
      const activeService = service ?? defaultService;
      if (!activeService) {
        await ctx.reply('Announcements management is not available.');
        return;
      }
      if (!ctx.server) {
        await ctx.reply('A server is required.');
        return;
      }

      const rawAction = ctx.interaction.options.getString(ANNOUNCEMENTS_ACTION_OPTION, true);
      const action = ACTIONS.find((candidate) => candidate.value === rawAction)?.value;
      if (!action) {
        await ctx.reply('Unknown announcements action.');
        return;
      }

      const serverId = ctx.server.id;
      const actorId = ctx.interaction.user.id;

      try {
        if (action === 'list') {
          const messages = await activeService.listMessages(serverId);
          await ctx.reply({
            content: buildListReply(ctx, messages, activeService),
            allowedMentions: { parse: [] },
          });
          return;
        }

        if (action === 'add') {
          const rawMessage = ctx.interaction.options.getString(ANNOUNCEMENTS_MESSAGE_OPTION);
          if (rawMessage === null) {
            await ctx.reply('Provide `message` when adding an announcement.');
            return;
          }
          const result = await activeService.addMessage(serverId, rawMessage, actorId);
          await ctx.reply({
            content: `Added announcement #${result.messages.length} for ${serverLabel(ctx)}: ${escapeDiscordText(result.message)}`,
            allowedMentions: { parse: [] },
          });
          return;
        }

        if (action === 'remove') {
          const index = ctx.interaction.options.getInteger(ANNOUNCEMENTS_INDEX_OPTION);
          if (index === null) {
            await ctx.reply(
              'Provide `index` (1-based message number) when removing an announcement.',
            );
            return;
          }
          const removed = await activeService.removeMessage(serverId, index, actorId);
          await ctx.reply({
            content: `Removed announcement #${index} from ${serverLabel(ctx)}: ${escapeDiscordText(removed)}`,
            allowedMentions: { parse: [] },
          });
          return;
        }

        const index = ctx.interaction.options.getInteger(ANNOUNCEMENTS_INDEX_OPTION);
        const to = ctx.interaction.options.getInteger(ANNOUNCEMENTS_TO_OPTION);
        if (index === null || to === null) {
          await ctx.reply('Both `index` and `to` (1-based positions) are required for reorder.');
          return;
        }
        const reordered = await activeService.reorderMessage(serverId, index, to, actorId);
        await ctx.reply({
          content: `Moved announcement #${index} to #${to} on ${serverLabel(ctx)} (${reordered.length} total).`,
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        if (error instanceof AnnouncementError) {
          await ctx.reply({
            content: escapeDiscordText(error.message),
            allowedMentions: { parse: [] },
          });
          return;
        }
        ctx.logger.warn({ err: error, serverId, action }, 'Announcements command failed');
        await ctx.reply('Could not update announcements because of an internal error.');
      }
    },
  };
}

export const announcementsCommand: SlashCommand = createAnnouncementsCommand();
