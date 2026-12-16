import { MessageFlags, SlashCommandBuilder, type Interaction } from 'discord.js';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/index.js';
import { addOptionalServerOption, addServerOption, CommandRegistry } from './commands/registry.js';
import type { CommandContext, SlashCommand } from './commands/types.js';
import { createInteractionHandler, MESSAGES } from './router.js';

const GUILD = '100000000000000001';
const MOD = '100000000000000003';
const EU_MOD = '100000000000000004';

const config = {
  discord: {
    guildId: GUILD,
    roles: [
      { name: 'Moderator', ids: [MOD], commands: ['kick', 'info'], receiveMentions: false },
      {
        name: 'EU mod',
        ids: [EU_MOD],
        commands: ['kick'],
        receiveMentions: false,
        servers: ['eu_1'],
      },
    ],
  },
  servers: [
    { id: 'eu_1', name: 'EU #1' },
    { id: 'na_1', name: 'NA #1' },
  ],
} as unknown as AppConfig;

const logger = pino({ level: 'silent' });

function makeCommand(
  name: string,
  execute: (ctx: CommandContext) => Promise<void>,
  extra: Partial<SlashCommand> = {},
): SlashCommand {
  const builder = new SlashCommandBuilder().setName(name).setDescription(name);
  if (extra.serverOption) addServerOption(builder);
  return { data: builder.toJSON(), execute, ...extra };
}

interface FakeOptions {
  commandName?: string;
  guildId?: string | null;
  roles?: string[];
  server?: string;
}

function chatInput(options: FakeOptions = {}) {
  const fake = {
    id: 'i1',
    commandName: options.commandName ?? 'kick',
    guildId: options.guildId === undefined ? GUILD : options.guildId,
    user: { id: '300000000000000001' },
    member: { roles: options.roles ?? [MOD] },
    deferred: false,
    replied: false,
    options: { getString: () => options.server ?? 'eu_1' },
    isChatInputCommand: () => true,
    isAutocomplete: () => false,
    isMessageComponent: () => false,
    inGuild: () => fake.guildId !== null,
    reply: vi.fn(() => {
      fake.replied = true;
      return Promise.resolve();
    }),
    deferReply: vi.fn(() => {
      fake.deferred = true;
      return Promise.resolve();
    }),
    editReply: vi.fn(() => {
      fake.replied = true;
      return Promise.resolve();
    }),
  };
  return fake;
}

function run(commands: SlashCommand[], interaction: object) {
  const handle = createInteractionHandler({
    registry: new CommandRegistry(commands),
    config,
    logger,
  });
  return handle(interaction as unknown as Interaction);
}

const ok = async (ctx: CommandContext) => ctx.reply('kicked');

describe('slash commands', () => {
  it('allows an omitted optional server without firing the rejection audit hook', async () => {
    const execute = vi.fn(ok);
    const onRejected = vi.fn(async () => {});
    const interaction = {
      ...chatInput(),
      options: {
        getString: (_name: string, required?: boolean) => {
          if (required) throw new Error('Optional server was requested as required');
          return null;
        },
      },
    };
    const data = addOptionalServerOption(
      new SlashCommandBuilder().setName('kick').setDescription('Optional server test'),
    ).toJSON();
    await run([{ data, serverOption: true, execute, onRejected }], interaction);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[0].server).toBeUndefined();
    expect(onRejected).not.toHaveBeenCalled();
  });

  it('audits an invalid selection even when the server option is optional', async () => {
    const execute = vi.fn(ok);
    const onRejected = vi.fn(async () => {});
    const interaction = chatInput({ server: 'missing_server' });
    const data = addOptionalServerOption(
      new SlashCommandBuilder().setName('kick').setDescription('Optional server test'),
    ).toJSON();
    await run([{ data, serverOption: true, execute, onRejected }], interaction);
    expect(execute).not.toHaveBeenCalled();
    expect(onRejected).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'unknown_server', requestedServerId: 'missing_server' }),
    );
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: MESSAGES.unknownServer }),
    );
  });

  it('defers ephemerally, runs the command and passes the server', async () => {
    const execute = vi.fn(ok);
    const interaction = chatInput({ server: 'eu_1' });
    await run([makeCommand('kick', execute, { serverOption: true })], interaction);
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(execute.mock.calls[0]?.[0].server?.id).toBe('eu_1');
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: 'kicked',
      allowedMentions: { parse: [] },
    });
  });

  it('defers publicly when the command asks for it', async () => {
    const interaction = chatInput();
    await run([makeCommand('kick', ok, { visibility: 'public' })], interaction);
    expect(interaction.deferReply).toHaveBeenCalledWith({});
  });

  it('refuses members without permission, without running the command', async () => {
    const execute = vi.fn(ok);
    const interaction = chatInput({ roles: [] });
    await run([makeCommand('kick', execute)], interaction);
    expect(execute).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: MESSAGES.forbidden, flags: MessageFlags.Ephemeral }),
    );
  });

  it('applies server-scoped roles to the chosen server', async () => {
    const execute = vi.fn(ok);
    const interaction = chatInput({ roles: [EU_MOD], server: 'na_1' });
    await run([makeCommand('kick', execute, { serverOption: true })], interaction);
    expect(execute).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: MESSAGES.forbiddenServer }),
    );
  });

  it('treats commands as restricted unless they opt into public', async () => {
    const interaction = chatInput({ commandName: 'ping', roles: [] });
    await run([makeCommand('ping', ok)], interaction);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: MESSAGES.forbidden }),
    );

    const open = chatInput({ commandName: 'ping', roles: [] });
    await run([makeCommand('ping', ok, { access: 'public' })], open);
    expect(open.editReply).toHaveBeenCalled();
  });

  it('rejects unknown servers', async () => {
    const interaction = chatInput({ server: 'xx_9' });
    await run([makeCommand('kick', ok, { serverOption: true })], interaction);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: MESSAGES.unknownServer }),
    );
  });

  it('answers DMs and other guilds without running anything', async () => {
    const execute = vi.fn(ok);
    for (const guildId of [null, '999999999999999999']) {
      const interaction = chatInput({ guildId });
      await run([makeCommand('kick', execute)], interaction);
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: MESSAGES.wrongGuild }),
      );
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('answers unknown commands', async () => {
    const interaction = chatInput({ commandName: 'gone' });
    await run([], interaction);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: MESSAGES.unknownCommand }),
    );
  });

  it('replies with an error when the command throws', async () => {
    const interaction = chatInput();
    await run(
      [makeCommand('kick', () => Promise.reject(new Error('RCON timed out')))],
      interaction,
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: MESSAGES.failed, components: [] }),
    );
  });

  it('sends a default reply when the command forgets to', async () => {
    const interaction = chatInput();
    await run([makeCommand('kick', () => Promise.resolve())], interaction);
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: MESSAGES.noReply }),
    );
  });

  it('never throws, even when replying fails', async () => {
    const interaction = chatInput({ roles: [] });
    interaction.reply.mockRejectedValueOnce(new Error('Unknown interaction'));
    await expect(run([makeCommand('kick', ok)], interaction)).resolves.toBeUndefined();
  });
});

function autocomplete(guildId = GUILD, roles: string[] = [MOD], server: string | null = null) {
  return {
    id: 'a1',
    commandName: 'kick',
    guildId,
    member: { roles },
    options: { getString: () => server },
    responded: false,
    isChatInputCommand: () => false,
    isAutocomplete: () => true,
    isMessageComponent: () => false,
    respond: vi.fn<(choices: unknown[]) => Promise<void>>(() => Promise.resolve()),
  };
}

describe('autocomplete', () => {
  it('responds with the command’s choices, capped at 25', async () => {
    const interaction = autocomplete();
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `p${i}`, value: `${i}` }));
    await run([makeCommand('kick', ok, { autocomplete: () => many })], interaction);
    expect(interaction.respond.mock.calls[0]?.[0]).toHaveLength(25);
  });

  it('responds with nothing when the handler throws', async () => {
    const interaction = autocomplete();
    await run(
      [makeCommand('kick', ok, { autocomplete: () => Promise.reject(new Error('down')) })],
      interaction,
    );
    expect(interaction.respond).toHaveBeenCalledWith([]);
  });

  it('suggests nothing outside the configured guild', async () => {
    const interaction = autocomplete('999999999999999999');
    const handler = vi.fn(() => [{ name: 'Bob', value: 'A' }]);
    await run([makeCommand('kick', ok, { autocomplete: handler })], interaction);
    expect(handler).not.toHaveBeenCalled();
    expect(interaction.respond).toHaveBeenCalledWith([]);
  });

  const suggestions = [{ name: 'Bob (AAAA111122223333)', value: 'AAAA111122223333' }];
  type Server = { id: string };
  const serverIds = (handler: ReturnType<typeof vi.fn>) =>
    (handler.mock.calls[0]?.[0] as { servers: Server[] } | undefined)?.servers.map((s) => s.id);

  it.each([
    ['a member with no roles', [], null, false],
    ['a member with no roles, server selected', [], 'eu_1', false],
    ['an EU-only moderator selecting NA', [EU_MOD], 'na_1', true],
    ['anyone selecting an unknown server', [MOD], 'xx_9', true],
  ] as const)(
    'refuses %s without running the handler',
    async (_label, roles, server, serverOption) => {
      const interaction = autocomplete(GUILD, [...roles], server);
      const handler = vi.fn(() => suggestions);
      await run([makeCommand('kick', ok, { autocomplete: handler, serverOption })], interaction);
      expect(handler).not.toHaveBeenCalled();
      expect(interaction.respond).toHaveBeenCalledWith([]);
    },
  );

  it('limits an EU-only moderator with no server selected to EU', async () => {
    const interaction = autocomplete(GUILD, [EU_MOD], null);
    const handler = vi.fn(() => suggestions);
    await run(
      [makeCommand('kick', ok, { autocomplete: handler, serverOption: true })],
      interaction,
    );
    expect(serverIds(handler)).toEqual(['eu_1']);
    expect(interaction.respond).toHaveBeenCalledWith(suggestions);
  });

  it('passes only the selected server when it is allowed', async () => {
    const interaction = autocomplete(GUILD, [EU_MOD], 'eu_1');
    const handler = vi.fn(() => suggestions);
    await run(
      [makeCommand('kick', ok, { autocomplete: handler, serverOption: true })],
      interaction,
    );
    expect(serverIds(handler)).toEqual(['eu_1']);
  });

  it('gives an unscoped moderator every server', async () => {
    const interaction = autocomplete(GUILD, [MOD], null);
    const handler = vi.fn(() => suggestions);
    await run(
      [makeCommand('kick', ok, { autocomplete: handler, serverOption: true })],
      interaction,
    );
    expect(serverIds(handler)).toEqual(['eu_1', 'na_1']);
  });

  it('refuses a server-scoped role on a command without a server option', async () => {
    const interaction = autocomplete(GUILD, [EU_MOD], null);
    const handler = vi.fn(() => suggestions);
    await run([makeCommand('kick', ok, { autocomplete: handler })], interaction);
    expect(handler).not.toHaveBeenCalled();
    expect(interaction.respond).toHaveBeenCalledWith([]);
  });

  it('lets anyone in the guild use a public command’s autocomplete', async () => {
    const interaction = autocomplete(GUILD, [], null);
    const handler = vi.fn(() => suggestions);
    await run([makeCommand('kick', ok, { autocomplete: handler, access: 'public' })], interaction);
    expect(interaction.respond).toHaveBeenCalledWith(suggestions);
  });
});

function component(customId: string) {
  return {
    id: 'c1',
    customId,
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    isMessageComponent: () => true,
    reply: vi.fn(() => Promise.resolve()),
  };
}

describe('components', () => {
  it('answers clicks nobody is waiting for', async () => {
    for (const id of ['prompt:finished:yes', 'legacy-button']) {
      const interaction = component(id);
      await run([], interaction);
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: MESSAGES.expired, flags: MessageFlags.Ephemeral }),
      );
    }
  });
});

describe('modal fallback', () => {
  it.each([false, true])('answers an unhandled modal (custom handler: %s)', async (custom) => {
    const interaction = {
      ...component('retired-modal'),
      isMessageComponent: () => false,
      isModalSubmit: () => true,
    };
    const handler = createInteractionHandler({
      registry: new CommandRegistry([]),
      config,
      logger,
      ...(custom ? { componentHandler: () => Promise.resolve(false) } : {}),
    });
    await handler(interaction as unknown as Interaction);
    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: MESSAGES.expired, flags: MessageFlags.Ephemeral }),
    );
  });
  it('does not answer a modal already handled by its feature', async () => {
    const interaction = {
      ...component('active-modal'),
      isMessageComponent: () => false,
      isModalSubmit: () => true,
    };
    const handler = createInteractionHandler({
      registry: new CommandRegistry([]),
      config,
      logger,
      componentHandler: () => Promise.resolve(true),
    });
    await handler(interaction as unknown as Interaction);
    expect(interaction.reply).not.toHaveBeenCalled();
  });
});
