import {
  ApplicationCommandOptionType,
  InteractionContextType,
  SlashCommandBuilder,
} from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { commands } from './index.js';
import { addServerOption, CommandRegistry, registerGuildCommands } from './registry.js';
import type { SlashCommand } from './types.js';

const servers = [
  { id: 'eu_1', name: "Fred's Fights EU #1" },
  { id: 'na_1', name: "Fred's Fights NA #1" },
];

function command(name: string, serverOption = false): SlashCommand {
  const builder = new SlashCommandBuilder().setName(name).setDescription(`${name} command`);
  if (serverOption) addServerOption(builder);
  return { data: builder.toJSON(), serverOption, execute: async () => {} };
}

describe('CommandRegistry', () => {
  it('looks commands up by name', () => {
    const registry = new CommandRegistry([command('kick'), command('ban')]);
    expect(registry.size).toBe(2);
    expect(registry.get('kick')?.data.name).toBe('kick');
    expect(registry.get('nope')).toBeUndefined();
  });

  it('rejects duplicate names', () => {
    expect(() => new CommandRegistry([command('kick'), command('kick')])).toThrow(/Duplicate/);
  });

  it('rejects serverOption without a server option', () => {
    const broken = { ...command('kick'), serverOption: true };
    expect(() => new CommandRegistry([broken])).toThrow(/no "server" option/);
  });

  it('registers guild-only commands with server choices from config', () => {
    const [kick, ping] = new CommandRegistry([command('kick', true), command('ping')]).toJSON(
      servers,
    );
    expect(kick?.contexts).toEqual([InteractionContextType.Guild]);
    expect(ping?.contexts).toEqual([InteractionContextType.Guild]);
    const option = kick?.options?.find((o) => o.name === 'server');
    expect(option?.type).toBe(ApplicationCommandOptionType.String);
    expect(option && 'choices' in option ? option.choices : undefined).toEqual([
      { name: "Fred's Fights EU #1", value: 'eu_1' },
      { name: "Fred's Fights NA #1", value: 'na_1' },
    ]);
  });

  it('does not modify the command definitions', () => {
    const kick = command('kick', true);
    new CommandRegistry([kick]).toJSON(servers);
    expect(kick.data.contexts).toBeUndefined();
  });

  it('registers required options before optional ones, keeping each group in order', () => {
    const builder = new SlashCommandBuilder()
      .setName('admins')
      .setDescription('admins command')
      .addIntegerOption((o) => o.setName('pastdays').setDescription('Days'))
      .addStringOption((o) => o.setName('note').setDescription('Note'));
    addServerOption(builder);
    const data = builder.toJSON();
    const [admins] = new CommandRegistry([
      { data, serverOption: true, execute: async () => {} },
    ]).toJSON(servers);
    expect(admins?.options?.map((o) => o.name)).toEqual(['server', 'pastdays', 'note']);
    expect(data.options?.map((o) => o.name)).toEqual(['pastdays', 'note', 'server']);
  });

  it('orders options inside subcommands and subcommand groups', () => {
    const builder = new SlashCommandBuilder()
      .setName('cfg')
      .setDescription('cfg command')
      .addSubcommand((s) =>
        s
          .setName('set')
          .setDescription('set')
          .addStringOption((o) => o.setName('value').setDescription('Value'))
          .addStringOption((o) => o.setName('key').setDescription('Key').setRequired(true)),
      )
      .addSubcommandGroup((g) =>
        g
          .setName('group')
          .setDescription('group')
          .addSubcommand((s) =>
            s
              .setName('inner')
              .setDescription('inner')
              .addBooleanOption((o) => o.setName('flag').setDescription('Flag'))
              .addUserOption((o) => o.setName('who').setDescription('Who').setRequired(true)),
          ),
      );
    const [cfg] = new CommandRegistry([{ data: builder.toJSON(), execute: async () => {} }]).toJSON(
      servers,
    );
    type Nested = { name: string; options?: Nested[] };
    const [set, group] = (cfg?.options ?? []) as Nested[];
    expect([set?.name, group?.name]).toEqual(['set', 'group']);
    expect(set?.options?.map((o) => o.name)).toEqual(['key', 'value']);
    expect(group?.options?.[0]?.options?.map((o) => o.name)).toEqual(['who', 'flag']);
  });

  it('refuses more servers than Discord allows as choices', () => {
    const many = Array.from({ length: 26 }, (_, i) => ({ id: `s${i}`, name: `Server ${i}` }));
    expect(() => new CommandRegistry([command('kick', true)]).toJSON(many)).toThrow(/25/);
  });
});

describe('default command registry', () => {
  type Option = {
    name: string;
    type: ApplicationCommandOptionType;
    required?: boolean;
    options?: Option[];
  };
  /** Paths where a required option follows an optional one (Discord rejects the whole PUT). */
  function orderViolations(path: string, options: Option[] | undefined): string[] {
    const found: string[] = [];
    let sawOptional = false;
    for (const option of options ?? []) {
      const nested =
        option.type === ApplicationCommandOptionType.Subcommand ||
        option.type === ApplicationCommandOptionType.SubcommandGroup;
      if (nested) {
        found.push(...orderViolations(`${path} ${option.name}`, option.options));
        continue;
      }
      if (option.required) {
        if (sawOptional) found.push(`${path}: ${option.name}`);
      } else sawOptional = true;
    }
    return found;
  }

  it.each([
    ['1 server', servers.slice(0, 1)],
    ['2 servers', servers],
  ])('registers no required option after an optional one, with %s', (_label, configured) => {
    const body = new CommandRegistry(commands).toJSON(configured);
    expect(body.length).toBeGreaterThan(0);
    const violations = body.flatMap((data) => orderViolations(`/${data.name}`, data.options));
    expect(violations).toEqual([]);
  });

  it('registers /lookupplayer as restricted with a required player option', () => {
    const command = new CommandRegistry(commands).get('lookupplayer');
    expect(command).toBeDefined();
    expect(command?.access ?? 'restricted').toBe('restricted');
    const option = command?.data.options?.find((entry) => entry.name === 'player');
    expect(option).toMatchObject({
      name: 'player',
      type: ApplicationCommandOptionType.String,
      required: true,
      autocomplete: true,
    });
  });
});

describe('registerGuildCommands', () => {
  it('bulk-replaces the guild commands', async () => {
    const put = vi.fn().mockResolvedValue([]);
    const count = await registerGuildCommands(
      { put },
      '200000000000000001',
      '100000000000000001',
      new CommandRegistry([command('kick', true)]),
      servers,
    );
    expect(count).toBe(1);
    expect(put).toHaveBeenCalledWith(
      '/applications/200000000000000001/guilds/100000000000000001/commands',
      { body: expect.any(Array) as unknown },
    );
  });
});
