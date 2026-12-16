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

  it('refuses more servers than Discord allows as choices', () => {
    const many = Array.from({ length: 26 }, (_, i) => ({ id: `s${i}`, name: `Server ${i}` }));
    expect(() => new CommandRegistry([command('kick', true)]).toJSON(many)).toThrow(/25/);
  });
});

describe('default command registry', () => {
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
