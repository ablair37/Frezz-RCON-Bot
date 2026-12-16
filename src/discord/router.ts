import {
  MessageFlags,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type InteractionEditReplyOptions,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { Logger } from 'pino';
import type { AppConfig, ServerConfig } from '../config/index.js';
import { SERVER_OPTION, type CommandRegistry } from './commands/registry.js';
import type { CommandRejectionContext, SlashCommand } from './commands/types.js';
import { isExpiredPrompt, isPromptComponent } from './components/prompt.js';
import { canUseCommand, memberRoleIds, serversAllowed } from './permissions.js';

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
  expired: 'These controls have expired. Run the command again.',
} as const;

export interface RouterDeps {
  componentHandler?: (interaction: Interaction) => Promise<boolean>;
  registry: CommandRegistry;
  config: AppConfig;
  logger: Logger;
}

export function createInteractionHandler(
  deps: RouterDeps,
): (interaction: Interaction) => Promise<void> {
  return async (interaction) => {
    try {
      if (
        deps.componentHandler &&
        (interaction.isMessageComponent() || interaction.isModalSubmit()) &&
        (await deps.componentHandler(interaction))
      )
        return;
      if (interaction.isChatInputCommand()) await handleCommand(interaction, deps);
      else if (interaction.isAutocomplete()) await handleAutocomplete(interaction, deps);
      else if (interaction.isMessageComponent()) await handleComponent(interaction);
      else if (interaction.isModalSubmit()) await ephemeral(interaction, MESSAGES.expired);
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
  interaction: ChatInputCommandInteraction | MessageComponentInteraction | ModalSubmitInteraction,
  content: string,
): Promise<void> {
  await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
}

function readRequestedServerId(
  interaction: ChatInputCommandInteraction,
  command: SlashCommand | undefined,
): string | undefined {
  if (!command?.serverOption) return undefined;
  try {
    return interaction.options.getString(SERVER_OPTION) ?? undefined;
  } catch {
    return undefined;
  }
}

function notifyCommandRejected(
  command: SlashCommand | undefined,
  context: CommandRejectionContext,
  logger: Logger,
): void {
  const hook = command?.onRejected;
  if (!hook) return;
  try {
    const result = hook(context);
    if (result && typeof result.then === 'function') {
      void Promise.resolve(result).catch((error: unknown) => {
        logger.warn({ err: error, command: command?.data.name }, 'Command rejection hook failed');
      });
    }
  } catch (error) {
    logger.warn({ err: error, command: command?.data.name }, 'Command rejection hook failed');
  }
}

async function rejectWithHook(
  interaction: ChatInputCommandInteraction,
  content: string,
  command: SlashCommand | undefined,
  details: {
    config: AppConfig;
    logger: Logger;
    reason: CommandRejectionContext['reason'];
    server?: ServerConfig;
    requestedServerId?: string;
  },
): Promise<void> {
  try {
    await ephemeral(interaction, content);
  } finally {
    notifyCommandRejected(
      command,
      {
        interaction,
        config: details.config,
        logger: details.logger,
        reason: details.reason,
        message: content,
        ...(details.server ? { server: details.server } : {}),
        ...(details.requestedServerId !== undefined
          ? { requestedServerId: details.requestedServerId }
          : {}),
      },
      details.logger,
    );
  }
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

  const command = registry.get(interaction.commandName);
  if (!interaction.inGuild() || interaction.guildId !== config.discord.guildId) {
    await rejectWithHook(interaction, MESSAGES.wrongGuild, command, {
      config,
      logger,
      reason: 'wrong_guild',
      requestedServerId: readRequestedServerId(interaction, command),
    });
    return;
  }
  if (!command) {
    await ephemeral(interaction, MESSAGES.unknownCommand);
    return;
  }

  let server: ServerConfig | undefined;
  if (command.serverOption) {
    const serverId = interaction.options.getString(SERVER_OPTION);
    if (serverId !== null) {
      server = config.servers.find((s) => s.id === serverId);
      if (!server) {
        await rejectWithHook(interaction, MESSAGES.unknownServer, command, {
          config,
          logger,
          reason: 'unknown_server',
          requestedServerId: serverId,
        });
        return;
      }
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
    await rejectWithHook(
      interaction,
      server ? MESSAGES.forbiddenServer : MESSAGES.forbidden,
      command,
      {
        config,
        logger,
        reason: 'forbidden',
        ...(server ? { server } : {}),
        requestedServerId: server?.id ?? readRequestedServerId(interaction, command),
      },
    );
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
  // Suggestions (player names, ids) and the lookups behind them follow the command's own rules.
  const servers =
    command?.autocomplete && interaction.guildId === deps.config.discord.guildId
      ? autocompleteServers(interaction, command, deps.config)
      : [];
  if (command?.autocomplete && servers.length > 0) {
    try {
      choices = (
        await command.autocomplete({
          interaction,
          config: deps.config,
          logger: deps.logger,
          servers,
        })
      ).slice(0, 25);
    } catch (error) {
      deps.logger.warn({ err: error, command: interaction.commandName }, 'Autocomplete failed');
    }
  }
  if (!interaction.responded) await interaction.respond(choices);
}

/**
 * The servers the member may get suggestions for; empty means refuse. Same rules as
 * handleCommand: a selected server must exist and be allowed. With no server selected yet, the
 * member gets suggestions only from servers they could run the command on.
 */
function autocompleteServers(
  interaction: AutocompleteInteraction,
  command: SlashCommand,
  config: AppConfig,
): ServerConfig[] {
  const check = {
    roles: config.discord.roles,
    memberRoleIds: memberRoleIds(interaction.member),
    command: command.data.name,
    access: command.access ?? 'restricted',
  };
  if (!command.serverOption) {
    return canUseCommand(check) ? [...config.servers] : [];
  }
  const selected = interaction.options.getString(SERVER_OPTION);
  if (selected) {
    const server = config.servers.find((s) => s.id === selected);
    return server && canUseCommand({ ...check, serverId: server.id }) ? [server] : [];
  }
  const allowed = new Set(
    serversAllowed(
      check,
      config.servers.map((s) => s.id),
    ),
  );
  return config.servers.filter((s) => allowed.has(s.id));
}

async function handleComponent(interaction: MessageComponentInteraction): Promise<void> {
  // Live prompts are answered by their own collector; answering here too would fail.
  if (isPromptComponent(interaction.customId) && !isExpiredPrompt(interaction.customId)) return;
  await ephemeral(interaction, MESSAGES.expired);
}
