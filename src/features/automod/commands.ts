import { compileWordList } from './matcher.js';
import { normalizeWordEntry } from './store.js';
import { SlashCommandBuilder } from 'discord.js';
import type { SlashCommand } from '../../discord/commands/types.js';
import { escapeDiscordText } from '../moderation/report.js';
import { AutoModRefreshError, type AutoModService } from './service.js';

type WordService = Pick<AutoModService, 'listWords' | 'addWord' | 'removeWord'>;
let defaultService: WordService | undefined;

/** Use the same service and live matcher as chat enforcement. */
export function setDefaultAutoModService(service: WordService | undefined): void {
  defaultService = service;
}

export function createAutoModCommand(service?: WordService): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('automod')
    .setDescription('Manage the shared AutoMod word list')
    .addSubcommand((command) =>
      command
        .setName('list')
        .setDescription('List banned words')
        .addIntegerOption((option) =>
          option.setName('page').setDescription('Page number').setMinValue(1),
        ),
    );
  for (const action of ['add', 'remove'] as const) {
    builder.addSubcommand((command) =>
      command
        .setName(action)
        .setDescription(`${action === 'add' ? 'Add' : 'Remove'} a banned word`)
        .addStringOption((option) =>
          option
            .setName('word')
            .setDescription('Word or prefix ending in *')
            .setRequired(true)
            .setMinLength(1)
            .setMaxLength(64),
        ),
    );
  }
  return {
    data: builder.toJSON(),
    // This list applies to every server: the router requires a bot-wide role grant.
    access: 'restricted',
    visibility: 'ephemeral',
    async execute(ctx) {
      const activeService = service ?? defaultService;
      if (!activeService) {
        await ctx.reply('AutoMod management is not available.');
        return;
      }
      try {
        const action = ctx.interaction.options.getSubcommand();
        if (action === 'list') {
          const words = [...(await activeService.listWords())].sort();
          const page = ctx.interaction.options.getInteger('page') ?? 1;
          const pages = Math.max(1, Math.ceil(words.length / 10));
          if (!Number.isSafeInteger(page) || page < 1 || page > pages) {
            await ctx.reply(`Choose a page from 1 to ${pages}.`);
            return;
          }
          const lines = words
            .slice((page - 1) * 10, page * 10)
            .map((word) => `- ${escapeDiscordText(word.slice(0, 64))}`);
          await ctx.reply({
            content: `AutoMod word list (${words.length} entries, page ${page}/${pages})\n${lines.join('\n') || 'No banned words.'}`,
            allowedMentions: { parse: [] },
          });
          return;
        }
        if (action !== 'add' && action !== 'remove') {
          await ctx.reply('Unknown AutoMod action.');
          return;
        }
        const raw = ctx.interaction.options.getString('word', true);
        const word = normalizeWordEntry(raw);
        if (!word || word.length > 64 || /[\p{Cc}\p{Cf}]/u.test(raw)) {
          await ctx.reply('Enter a word of 1–64 characters without control characters.');
          return;
        }
        const entry = compileWordList([word])[0];
        if (action === 'add' && (!entry || (entry.prefix && Array.from(entry.stem).length < 3))) {
          await ctx.reply(
            'Enter matchable text; a prefix ending in * needs at least three characters.',
          );
          return;
        }
        const changed =
          action === 'add'
            ? await activeService.addWord(word, ctx.interaction.user.id)
            : await activeService.removeWord(word);
        await ctx.reply(
          action === 'add'
            ? changed
              ? 'Word added to AutoMod.'
              : 'That word is already in AutoMod.'
            : changed
              ? 'Word removed from AutoMod.'
              : 'That word is not in AutoMod.',
        );
      } catch (error) {
        ctx.logger.warn({ err: error }, 'AutoMod word-list request failed');
        await ctx.reply(
          error instanceof AutoModRefreshError
            ? error.message
            : 'AutoMod could not complete that request. Check the word list before retrying.',
        );
      }
    },
  };
}

export const automodCommand = createAutoModCommand();
