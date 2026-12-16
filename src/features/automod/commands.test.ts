import { type Interaction, MessageFlags } from 'discord.js';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../config/index.js';
import { CommandRegistry } from '../../discord/commands/registry.js';
import type { CommandContext } from '../../discord/commands/types.js';
import { createInteractionHandler } from '../../discord/router.js';
import { createAutoModCommand, setDefaultAutoModService } from './commands.js';
import { AutoModRefreshError } from './service.js';

const logger = pino({ level: 'silent' });
const service = () => ({
  listWords: vi.fn().mockResolvedValue([]),
  addWord: vi.fn().mockResolvedValue(true),
  removeWord: vi.fn().mockResolvedValue(true),
});
function context(action = 'add', word = ' BadWord* ', page: number | null = null) {
  return {
    logger,
    reply: vi.fn().mockResolvedValue(undefined),
    interaction: {
      user: { id: '100000000000003' },
      options: { getSubcommand: () => action, getString: () => word, getInteger: () => page },
    },
  } as unknown as CommandContext;
}
afterEach(() => setDefaultAutoModService(undefined));

describe('/automod', () => {
  it.each(['*', '!!!', '--', 'a*', 'ab*'])(
    'rejects ineffective or overly broad entry %s',
    async (word) => {
      const words = service();
      await createAutoModCommand(words).execute(context('add', word));
      expect(words.addWord).not.toHaveBeenCalled();
    },
  );
  it('collapses internal whitespace for persisted edits', async () => {
    const words = service();
    await createAutoModCommand(words).execute(context('add', ' bad   word '));
    expect(words.addWord).toHaveBeenCalledWith('bad word', '100000000000003');
  });

  it.each(['add', 'remove'])(
    'reports a saved %s with an unconfirmed live refresh',
    async (action) => {
      const words = service();
      words.addWord.mockRejectedValue(new AutoModRefreshError());
      words.removeWord.mockRejectedValue(new AutoModRefreshError());
      const ctx = context(action);
      await createAutoModCommand(words).execute(ctx);
      expect(ctx.reply).toHaveBeenCalledWith(new AutoModRefreshError().message);
    },
  );
  it('normalizes edits and preserves the author', async () => {
    const words = service();
    const command = createAutoModCommand(words);
    await command.execute(context());
    expect(words.addWord).toHaveBeenCalledWith('badword*', '100000000000003');
    await command.execute(context('remove'));
    expect(words.removeWord).toHaveBeenCalledWith('badword*');
  });
  it.each([' ', 'x'.repeat(65), 'bad\nword', 'bad\0word'])(
    'rejects invalid entry %j',
    async (word) => {
      const words = service();
      await createAutoModCommand(words).execute(context('add', word));
      expect(words.addWord).not.toHaveBeenCalled();
    },
  );
  it('reports duplicates and missing entries accurately', async () => {
    const words = service();
    words.addWord.mockResolvedValue(false);
    words.removeWord.mockResolvedValue(false);
    const ctx = context();
    await createAutoModCommand(words).execute(ctx);
    expect(ctx.reply).toHaveBeenCalledWith('That word is already in AutoMod.');
    const remove = context('remove');
    await createAutoModCommand(words).execute(remove);
    expect(remove.reply).toHaveBeenCalledWith('That word is not in AutoMod.');
  });
  it('paginates and escapes stored text without exceeding Discord limits', async () => {
    const words = service();
    words.listWords.mockResolvedValue([
      '[Free Nitro](https://evil.example) @everyone',
      ...Array.from({ length: 20 }, (_, i) => `word${i}`),
    ]);
    const command = createAutoModCommand(words);
    const first = context('list');
    await command.execute(first);
    const payload = vi.mocked(first.reply).mock.calls[0]![0] as {
      content: string;
      allowedMentions: object;
    };
    expect(payload.content).toContain('page 1/3');
    expect(payload.content).not.toContain('[Free Nitro](https://evil.example)');
    expect(payload.content).not.toContain('@everyone');
    expect(payload.content.length).toBeLessThan(2000);
    expect(payload.allowedMentions).toEqual({ parse: [] });
    const last = context('list', '', 3);
    await command.execute(last);
    expect(last.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('page 3/3') as string }),
    );
    const outside = context('list', '', 4);
    await command.execute(outside);
    expect(outside.reply).toHaveBeenCalledWith('Choose a page from 1 to 3.');
  });
  it('handles unavailable services, empty lists and store failures', async () => {
    const ctx = context('list');
    await createAutoModCommand().execute(ctx);
    expect(ctx.reply).toHaveBeenLastCalledWith('AutoMod management is not available.');
    const words = service();
    setDefaultAutoModService(words);
    await createAutoModCommand().execute(ctx);
    expect(ctx.reply).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: expect.stringContaining('No banned words.') as string }),
    );
    words.listWords.mockRejectedValue(new Error('private database details'));
    await createAutoModCommand().execute(ctx);
    expect(ctx.reply).toHaveBeenLastCalledWith(
      'AutoMod could not complete that request. Check the word list before retrying.',
    );
  });
  it.each([
    ['global', true],
    ['scoped', false],
    ['unknown', false],
  ] as const)('enforces bot-wide grants for %s roles', async (role, allowed) => {
    const words = service();
    const ctx = context();
    const interaction = {
      ...ctx.interaction,
      commandName: 'automod',
      guildId: 'guild',
      member: { roles: [role] },
      isChatInputCommand: () => true,
      isAutocomplete: () => false,
      isMessageComponent: () => false,
      inGuild: () => true,
      deferred: false,
      replied: false,
      reply: vi.fn().mockResolvedValue(undefined),
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
    };
    const config = {
      discord: {
        guildId: 'guild',
        roles: [
          { name: 'Global', ids: ['global'], commands: ['automod'] },
          { name: 'Scoped', ids: ['scoped'], commands: ['automod'], servers: ['eu_1'] },
        ],
      },
      servers: [],
    } as unknown as AppConfig;
    await createInteractionHandler({
      config,
      logger,
      registry: new CommandRegistry([createAutoModCommand(words)]),
    })(interaction as unknown as Interaction);
    expect(words.addWord).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed)
      expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    else expect(interaction.reply).toHaveBeenCalled();
  });
});
