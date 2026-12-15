import { SlashCommandBuilder } from 'discord.js';
import type { CommandContext, SlashCommand } from '../types.js';
import type { ChatLogEntry, ChatLogStoreLike } from './store.js';
import {
  addOptionalServerOption,
  commandAllowed,
  escapeDiscordText,
  fitDiscordMessage,
  focusedValue,
  formatChatTimestamp,
  formatError,
  getDefaultChatLogStore,
  getDefaultInfoServerManager,
  getIntegerOption,
  getSelectedServerId,
  isServerOnline,
  readTargetState,
  resolveServerTargets,
  serverAutocomplete,
  serverStatusLabel,
  type InfoCommandOptions,
} from './shared.js';

export const DEFAULT_CHAT_COUNT = 10;
export const MAX_CHAT_COUNT = 50;

export interface ChatlogCommandOptions extends InfoCommandOptions {
  store?: ChatLogStoreLike;
}

function formatEntry(entry: ChatLogEntry): string {
  const timestamp = formatChatTimestamp(entry.timestamp);
  const prefix = timestamp ? `[${timestamp}] ` : '';
  const channel = entry.channel ? ` (${escapeDiscordText(entry.channel)})` : '';
  const name = escapeDiscordText(entry.playerName, 'Unknown');
  const message = escapeDiscordText(entry.message, '');
  return `• ${prefix}**${name}**${channel}: ${message || '(empty)'}`;
}

/**
 * `/chatlog [server] [count?]` — recent chat lines from the injectable chat store.
 * Role-gated like the old Mods-only command. Dead servers are reported in the header and
 * buffered lines (if any) remain visible; one server's failure never hides the others.
 */
export function createChatlogCommand(options: ChatlogCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('chatlog')
    .setDescription('Show recent in-game chat for one or all servers');
  addOptionalServerOption(builder);
  builder.addIntegerOption((option) =>
    option
      .setName('count')
      .setDescription(
        `Number of recent messages (1-${MAX_CHAT_COUNT}, default ${DEFAULT_CHAT_COUNT})`,
      )
      .setMinValue(1)
      .setMaxValue(MAX_CHAT_COUNT)
      .setRequired(false),
  );

  return {
    data: builder.toJSON(),
    access: 'restricted',
    async execute(ctx: CommandContext) {
      const selectedId = getSelectedServerId(ctx);
      if (!commandAllowed(ctx, 'chatlog', 'restricted', selectedId)) {
        await ctx.reply(
          'You do not have permission to use `/chatlog`. Only administrators may view chat logs.',
        );
        return;
      }

      const requested = getIntegerOption(ctx, 'count') ?? DEFAULT_CHAT_COUNT;
      if (!Number.isInteger(requested) || requested < 1 || requested > MAX_CHAT_COUNT) {
        await ctx.reply(`Count must be between 1 and ${MAX_CHAT_COUNT}.`);
        return;
      }

      const manager = options.manager ?? getDefaultInfoServerManager();
      const store = options.store ?? getDefaultChatLogStore();
      const targets = resolveServerTargets(ctx, manager, selectedId);
      if (targets === null) {
        await ctx.reply('Unknown server. Pick one from the list.');
        return;
      }
      if (targets.length === 0) {
        await ctx.reply('No servers are configured.');
        return;
      }

      const blocks: string[] = [];
      for (const target of targets) {
        let header = `**${escapeDiscordText(target.name)}**`;
        if (manager) {
          try {
            const state = readTargetState(manager, target);
            if (!state) {
              header += ' — offline (no live state available)';
            } else if (!isServerOnline(state)) {
              header += ` — ${serverStatusLabel(state)}`;
            }
          } catch (error) {
            header += ` — status unavailable (${formatError(error)})`;
          }
        }

        let entries: readonly ChatLogEntry[];
        try {
          const recent = await Promise.resolve(store.recent(target.id, requested));
          entries = Array.isArray(recent) ? recent.slice(-requested) : [];
        } catch (error) {
          blocks.push(`${header}\nCould not load chat log: ${formatError(error)}`);
          continue;
        }

        const lines = [header];
        if (entries.length === 0) {
          lines.push('No recent chat messages.');
        } else {
          for (const entry of entries) lines.push(formatEntry(entry));
        }
        blocks.push(lines.join('\n'));
      }

      await ctx.reply(fitDiscordMessage(blocks.join('\n\n')));
    },
    autocomplete: (ctx) => serverAutocomplete(ctx.servers, focusedValue(ctx.interaction)),
  };
}

export const chatlogCommand: SlashCommand = createChatlogCommand();
