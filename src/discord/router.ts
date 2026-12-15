import {
  MessageFlags,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type InteractionEditReplyOptions,
  type MessageComponentInteraction,
} from 'discord.js';
import type { Logger } from 'pino';
import type { AppConfig, ServerConfig } from '../config/index.js';
import { SERVER_OPTION, type CommandRegistry } from './commands/registry.js';
import { isExpiredPrompt, isPromptComponent } from './components/prompt.js';
import { canUseCommand, memberRoleIds } from './permissions.js';

/*
 * One entry point for every interaction. Rule: each interaction gets exactly one answer, even
 * when a command is unknown, forbidden, throws, or forgets to reply.
 */

const NO_MENTIONS = { parse: [] };
export const MESSAGES = {
  wrongGuild: 'This bot only works in its own server.',
  unknownCommand: 'That command is not available. It may have been removed.',
  forbidden: 'You do not have permission to use this command.',
  forbiddenServer: 'You do not have permission to use this command on that server.',
  unknownServer: 'Unknown server. Pick one from the list.',
  failed: 'Something went wrong. Nothing more was done; the error was logged.',
  noReply: 'Done.',
  expired: 'These buttons have expired. Run the command again.',
} as const;

export interface RouterDeps {
  registry: CommandRegistry;
  config: AppConfig;
  logger: Logger;
}

export function createInteractionHandler(
  deps: RouterDeps,
): (interaction: Interaction) => Promise<void> {
  return async (interaction) => {
    try {
      if (interaction.isChatInputCommand()) await handleCommand(interaction, deps);
      else if (interaction.isAutocomplete()) await handleAutocomplete(interaction, deps);
      else if (interaction.isMessageComponent()) await handleComponent(interaction);
    } catch (error) {
      // handleCommand already answers its own errors; this catches failures in answering.
      deps.logger.error(
        { err: error, interactionId: interaction.id },
        'Interaction handling failed',
      );
    }
  };
}

async function ephemeral(
  interaction: ChatInputCommandInteraction | MessageComponentInteraction,
  content: string,
): Promise<void> {
  await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
}

async function handleCommand(
  interaction: ChatInputCommandInteraction,
  deps: RouterDeps,
): Promise<void> {
  const { registry, config } = deps;
  const logger = deps.logger.child({
    command: interaction.commandName,
    userId: interaction.user.id,
    interactionId: interaction.id,
  });

  if (!interaction.inGuild() || interaction.guildId !== config.discord.guildId) {
    await ephemeral(interaction, MESSAGES.wrongGuild);
    return;
  }
  const command = registry.get(interaction.commandName);
  if (!command) {
    await ephemeral(interaction, MESSAGES.unknownCommand);
    return;
  }

  let server: ServerConfig | undefined;
  if (command.serverOption) {
    const serverId = interaction.options.getString(SERVER_OPTION, true);
    server = config.servers.find((s) => s.id === serverId);
    if (!server) {
      await ephemeral(interaction, MESSAGES.unknownServer);
      return;
    }
  }

  const allowed = canUseCommand({
    roles: config.discord.roles,
    memberRoleIds: memberRoleIds(interaction.member),
    command: command.data.name,
    access: command.access ?? 'restricted',
    serverId: server?.id,
  });
  if (!allowed) {
    logger.info({ serverId: server?.id }, 'Command refused: missing permission');
    await ephemeral(interaction, server ? MESSAGES.forbiddenServer : MESSAGES.forbidden);
    return;
  }

  // Defer first: RCON and database work can exceed Discord's 3-second reply window.
  const visibility = command.visibility ?? 'ephemeral';
  await interaction.deferReply(visibility === 'ephemeral' ? { flags: MessageFlags.Ephemeral } : {});

  try {
    await command.execute({
      interaction,
      config,
      logger,
      server,
      reply: async (payload) => {
        const options: InteractionEditReplyOptions =
          typeof payload === 'string' ? { content: payload } : payload;
        await interaction.editReply({ allowedMentions: NO_MENTIONS, ...options });
      },
    });
    if (!interaction.replied) {
      logger.warn('Command finished without replying; sent the default reply');
      await interaction.editReply({ content: MESSAGES.noReply, allowedMentions: NO_MENTIONS });
    }
  } catch (error) {
    logger.error({ err: error, serverId: server?.id }, 'Command failed');
    await interaction.editReply({
      content: MESSAGES.failed,
      components: [],
      allowedMentions: NO_MENTIONS,
    });
  }
}

async function handleAutocomplete(
  interaction: AutocompleteInteraction,
  deps: RouterDeps,
): Promise<void> {
  const command = deps.registry.get(interaction.commandName);
  let choices: { name: string; value: string }[] = [];
  // Autocomplete never runs anything, but still hide suggestions (player names) from outsiders.
  if (command?.autocomplete && interaction.guildId === deps.config.discord.guildId) {
    try {
      choices = (
        await command.autocomplete({ interaction, config: deps.config, logger: deps.logger })
      ).slice(0, 25);
    } catch (error) {
      deps.logger.warn({ err: error, command: interaction.commandName }, 'Autocomplete failed');
    }
  }
  if (!interaction.responded) await interaction.respond(choices);
}

async function handleComponent(interaction: MessageComponentInteraction): Promise<void> {
  // Live prompts are answered by their own collector; answering here too would fail.
  if (isPromptComponent(interaction.customId) && !isExpiredPrompt(interaction.customId)) return;
  await ephemeral(interaction, MESSAGES.expired);
}
