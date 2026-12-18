import {
  ApplicationCommandOptionType,
  InteractionContextType,
  Routes,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
  type SlashCommandBuilder,
} from 'discord.js';
import type { ServerConfig } from '../../config/index.js';
import type { SlashCommand } from './types.js';

export const SERVER_OPTION = 'server';
const MAX_CHOICES = 25;
const NAME = /^[-_\p{Ll}\p{N}]{1,32}$/u;

/** Adds the required `server` option. Its choices are filled from config at registration. */
export function addServerOption<T extends Pick<SlashCommandBuilder, 'addStringOption'>>(
  builder: T,
): T {
  builder.addStringOption((option) =>
    option.setName(SERVER_OPTION).setDescription('Server').setRequired(true),
  );
  return builder;
}

/** Adds an optional `server` option. Its choices are filled from config at registration. */
export function addOptionalServerOption<T extends Pick<SlashCommandBuilder, 'addStringOption'>>(
  builder: T,
): T {
  builder.addStringOption((option) =>
    option.setName(SERVER_OPTION).setDescription('Server (optional)').setRequired(false),
  );
  return builder;
}

export class CommandRegistry {
  private readonly byName = new Map<string, SlashCommand>();

  constructor(commands: readonly SlashCommand[]) {
    for (const command of commands) {
      const { name } = command.data;
      if (!NAME.test(name)) throw new Error(`Invalid command name "${name}"`);
      if (this.byName.has(name)) throw new Error(`Duplicate command "${name}"`);
      if (command.serverOption && !findServerOption(command.data)) {
        throw new Error(`Command "${name}" sets serverOption but has no "${SERVER_OPTION}" option`);
      }
      this.byName.set(name, command);
    }
  }

  get(name: string): SlashCommand | undefined {
    return this.byName.get(name);
  }

  get size(): number {
    return this.byName.size;
  }

  /**
   * The JSON to register: guild-only (never DMs), with server choices from config. Discord's
   * own permission UI can hide commands further; the bot always checks roles itself.
   */
  toJSON(
    servers: readonly Pick<ServerConfig, 'id' | 'name'>[],
  ): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
    if (servers.length > MAX_CHOICES) {
      throw new Error(`Discord allows ${MAX_CHOICES} server choices; config has ${servers.length}`);
    }
    const choices = servers.map((s) => ({ name: s.name.slice(0, 100), value: s.id }));
    return [...this.byName.values()].map((command) => {
      const data = structuredClone(command.data);
      data.contexts = [InteractionContextType.Guild];
      if (command.serverOption) {
        const option = findServerOption(data);
        if (option) option.choices = choices;
      }
      if (data.options) data.options = requiredFirst(data.options);
      return data;
    });
  }
}

type CommandOption = NonNullable<
  RESTPostAPIChatInputApplicationCommandsJSONBody['options']
>[number];

/**
 * Discord rejects the whole registration if a required option follows an optional one, and
 * `addServerOption` appends its required option last. Handlers read options by name, so order
 * only affects the form: keep each level stable, required first, and recurse into subcommands.
 */
function requiredFirst<T extends CommandOption>(options: T[]): T[] {
  const nested = options.map((option) => {
    if (
      (option.type === ApplicationCommandOptionType.Subcommand ||
        option.type === ApplicationCommandOptionType.SubcommandGroup) &&
      option.options
    ) {
      return { ...option, options: requiredFirst(option.options as CommandOption[]) };
    }
    return option;
  });
  const isRequired = (option: T) => 'required' in option && option.required === true;
  return [...nested.filter(isRequired), ...nested.filter((option) => !isRequired(option))];
}

type StringOption = {
  type: ApplicationCommandOptionType.String;
  name: string;
  choices?: { name: string; value: string }[];
};

function findServerOption(
  data: RESTPostAPIChatInputApplicationCommandsJSONBody,
): StringOption | undefined {
  const option = data.options?.find((o) => o.name === SERVER_OPTION);
  return option?.type === ApplicationCommandOptionType.String ? option : undefined;
}

/** The part of discord.js REST that registration needs. */
export interface RestLike {
  put(route: `/${string}`, options: { body: unknown }): Promise<unknown>;
}

/**
 * Replaces every guild command with `registry`'s commands. Guild commands update instantly,
 * unlike global ones, and stay off other guilds the bot may be in.
 */
export async function registerGuildCommands(
  rest: RestLike,
  appId: string,
  guildId: string,
  registry: CommandRegistry,
  servers: readonly Pick<ServerConfig, 'id' | 'name'>[],
): Promise<number> {
  const body = registry.toJSON(servers);
  await rest.put(Routes.applicationGuildCommands(appId, guildId), { body });
  return body.length;
}
