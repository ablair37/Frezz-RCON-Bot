import type {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  InteractionEditReplyOptions,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import type { Logger } from 'pino';
import type { AppConfig, ServerConfig } from '../../config/index.js';
import type { CommandAccess } from '../permissions.js';

/** Everything a command handler gets. The interaction is always deferred before `execute`. */
export interface CommandContext {
  interaction: ChatInputCommandInteraction;
  config: AppConfig;
  logger: Logger;
  /** The server picked in the `server` option, for commands with `serverOption: true`. */
  server?: ServerConfig;
  /** Edits the deferred reply. Mentions are disabled unless the payload sets allowedMentions. */
  reply: (payload: string | InteractionEditReplyOptions) => Promise<void>;
}

/** Only built after the member passed the same role and server checks as running the command. */
export interface AutocompleteContext {
  interaction: AutocompleteInteraction;
  config: AppConfig;
  logger: Logger;
  /**
   * The servers to suggest from: the selected server, or (none selected yet) every server the
   * member may run this command on. Never suggest from servers outside this list.
   */
  servers: ServerConfig[];
}

export type CommandRejectionReason = 'wrong_guild' | 'unknown_server' | 'forbidden';

/** Router-level rejection before `execute`, passed to a command's optional audit hook. */
export interface CommandRejectionContext {
  interaction: ChatInputCommandInteraction;
  config: AppConfig;
  logger: Logger;
  reason: CommandRejectionReason;
  /** User-facing message the router already decided to send. */
  message: string;
  /** Resolved server when known before the rejection. */
  server?: ServerConfig;
  /** Raw selected server option when available. */
  requestedServerId?: string;
}

export interface SlashCommand {
  /** Slash command JSON, e.g. `new SlashCommandBuilder()...toJSON()`. `name` is the command name. */
  data: RESTPostAPIChatInputApplicationCommandsJSONBody;
  /** Default `restricted`: only configured roles may run it. Public must be opted into. */
  access?: CommandAccess;
  /**
   * When true, the command has a required string option named `server` (see `addServerOption`).
   * Its value is validated against config and checked against role server scopes.
   */
  serverOption?: boolean;
  /** Default `ephemeral`. Sensitive output (RCON, history) must stay ephemeral. */
  visibility?: 'ephemeral' | 'public';
  execute: (ctx: CommandContext) => Promise<void>;
  /**
   * Optional non-blocking hook for router-level rejections before `execute`. Never awaited for
   * the user reply; failures are logged only. Must not send replies itself.
   */
  onRejected?: (ctx: CommandRejectionContext) => void | Promise<void>;
  /** Must return choices (max 25). The router always responds, with [] on error. */
  autocomplete?: (
    ctx: AutocompleteContext,
  ) => Promise<{ name: string; value: string }[]> | { name: string; value: string }[];
}
