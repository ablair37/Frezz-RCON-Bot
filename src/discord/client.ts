import { Client, Events, GatewayIntentBits, REST, type Interaction } from 'discord.js';
import type { Logger } from 'pino';
import type { AppConfig } from '../config/index.js';
import { CommandRegistry, registerGuildCommands } from './commands/registry.js';
import {
  createDiscordModerationAuditSink,
  setDefaultModerationAuditSink,
} from './commands/moderation/index.js';
import { createDiscordChannelAuditSink, setDefaultRconAuditSink } from './commands/owner/index.js';
import type { SlashCommand } from './commands/types.js';
import { createInteractionHandler } from './router.js';

export interface DiscordBotOptions {
  componentHandler?: (interaction: Interaction) => Promise<boolean>;
  config: AppConfig;
  logger: Logger;
  commands: readonly SlashCommand[];
}

export interface DiscordBot {
  client: Client;
  registry: CommandRegistry;
  /** Registers guild commands, then logs in. Resolves once the client is ready. */
  start(): Promise<void>;
  /** For the process shutdown handlers. */
  stop(): Promise<void>;
}

export function createDiscordBot(options: DiscordBotOptions): DiscordBot {
  const { config } = options;
  const logger = options.logger.child({ service: 'discord' });
  const registry = new CommandRegistry(options.commands);
  const rest = new REST().setToken(config.env.DISCORD_TOKEN);
  // Production composition wiring: audit entries from owner commands (e.g. /rcon) post to each
  // server's configured `logChannels.audit` channel through the Discord REST API.
  setDefaultRconAuditSink(createDiscordChannelAuditSink(rest));
  // Same for moderation actions without a punishment record (/say). The manager and punishment
  // service for the moderation commands come from the startup composition root.
  setDefaultModerationAuditSink(createDiscordModerationAuditSink(rest));
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
    // No @everyone, role or user pings unless a message opts in explicitly.
    allowedMentions: { parse: [] },
  });

  const handle = createInteractionHandler({
    registry,
    config,
    logger,
    componentHandler: options.componentHandler,
  });
  client.on(Events.InteractionCreate, (interaction) => {
    void handle(interaction);
  });
  client.on(Events.Error, (error) => logger.error({ err: error }, 'Discord client error'));
  client.on(Events.Warn, (message) => logger.warn({ detail: message }, 'Discord client warning'));
  client.on(Events.ShardDisconnect, (event, shardId) =>
    logger.warn({ code: event.code, shardId }, 'Discord gateway disconnected'),
  );
  client.on(Events.ShardResume, (shardId) => logger.info({ shardId }, 'Discord gateway resumed'));

  return {
    client,
    registry,
    async start() {
      const count = await registerGuildCommands(
        rest,
        config.env.DISCORD_APP_ID,
        config.discord.guildId,
        registry,
        config.servers,
      );
      logger.info({ count }, 'Registered guild slash commands');
      const ready = new Promise<void>((resolve) =>
        client.once(Events.ClientReady, () => resolve()),
      );
      await client.login(config.env.DISCORD_TOKEN);
      await ready;
      logger.info({ user: client.user?.tag }, 'Discord client ready');
    },
    async stop() {
      await client.destroy();
    },
  };
}
