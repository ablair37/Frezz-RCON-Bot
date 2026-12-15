import type { Logger } from 'pino';
import { parseChatBroadcast } from '../rcon/index.js';
import type { ServerChatEvent } from '../servers/index.js';
import { ArgumentParseError, parseCommandArguments, type ParsedArguments } from './parser.js';
import { ThrottledSay, type SayResult } from './say.js';
import { TokenBucket, resolveTokenBucketOptions } from './throttle.js';

export const NON_ADMIN_REPLY = 'You must be an admin to use that command.';

export interface InGameRouterServer {
  id: string;
  name?: string;
  ingameCommands: readonly string[];
}

export interface InGameRouterConfig {
  /** Global in-game command prefix (e.g. `!`). */
  ingamePrefix: string;
  servers: readonly InGameRouterServer[];
}

/** Subset of `ServerManager` used by the router. */
export interface InGameCommandManager {
  send(serverId: string, command: string): Promise<string>;
  /** `null` means the live adminlist is unknown (disconnected/not refreshed yet). */
  isLiveAdmin(serverId: string, playFabId: string): boolean | null;
}

/** Event source emitting `chat` events, satisfied by `ServerManager`. */
export interface InGameChatSource {
  on(event: 'chat', listener: (payload: ServerChatEvent) => void): unknown;
  off?(event: 'chat', listener: (payload: ServerChatEvent) => void): unknown;
}

export interface InGameCommandThrottleOptions {
  /** Token bucket capacity. Default: 1. */
  burst?: number;
  /** Milliseconds to refill one token. Default: 1000. */
  refillIntervalMs?: number;
  /** Counter scope; default `server` (shared by all players on that server). */
  scope?: 'server' | 'player';
}

export interface InGameCommandContext {
  serverId: string;
  playFabId: string;
  playerName: string;
  channel: string;
  /** All parsed argument tokens (same order as `parsed.tokens`). */
  args: string[];
  /** Tokenized arguments with positional values and `-x`/`--name` options separated. */
  parsed: ParsedArguments;
  /** Throttled server-wide reply (`say`). */
  reply: (message: string) => Promise<SayResult>;
  /** Live admin status from `ServerManager.isLiveAdmin` at dispatch time (`null` is false). */
  isAdmin: boolean;
  /** Raw Mordhau `Chat:` broadcast line. */
  rawLine: string;
  /** Canonical registered command name. */
  command: string;
}

export type InGameCommandHandler = (context: InGameCommandContext) => void | Promise<void>;

export interface InGameCommandDefinition {
  name: string;
  aliases?: readonly string[];
  /** Free-form text: skip shell tokenization and expose the literal message as parsed.raw. */
  rawArgs?: boolean;
  /** Require the caller to be in the live adminlist. Default: false. */
  adminOnly?: boolean;
  /** Optional per-server allow-list; when omitted, config `ingameCommands` alone decides. */
  servers?: readonly string[];
  /** Optional invocation rate limit per server (or per player with `scope: 'player'`). */
  throttle?: InGameCommandThrottleOptions;
  handler: InGameCommandHandler;
}

export interface InGameCommandRouterOptions {
  config: InGameRouterConfig;
  manager: InGameCommandManager;
  logger?: Logger;
  now?: () => number;
  /** Injection point for an existing throttled say helper (tests or shared wiring). */
  say?: ThrottledSay;
  sayOptions?: {
    burst?: number;
    refillIntervalMs?: number;
    maxLength?: number;
  };
}

export type InGameDispatchStatus =
  | 'ignored'
  | 'no_command'
  | 'unknown_command'
  | 'disabled'
  | 'not_admin'
  | 'invalid_arguments'
  | 'throttled'
  | 'handled'
  | 'command_error';

export interface InGameDispatchResult {
  status: InGameDispatchStatus;
  serverId: string;
  command?: string;
  error?: string;
}

interface ServerEntry {
  name: string;
  enabled: ReadonlySet<string>;
}

const COMMAND_LINE_RE = /^(\S+)(?:\s+([\s\S]*))?$/;

function validateCommandToken(value: string, kind: string): void {
  if (!value || /\s/.test(value)) {
    throw new Error(`In-game ${kind} must be a non-empty string without whitespace`);
  }
}

/**
 * Routes in-game chat commands by prefix, command name/aliases, and each server's
 * `ingameCommands` allow-list. Admin checks always query the manager's live adminlist.
 */
export class InGameCommandRouter {
  private readonly prefix: string;
  private readonly manager: InGameCommandManager;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly servers = new Map<string, ServerEntry>();
  private readonly commands = new Map<string, InGameCommandDefinition>();
  private readonly commandThrottles = new Map<string, TokenBucket>();
  private readonly throttledSay: ThrottledSay;

  constructor(options: InGameCommandRouterOptions) {
    if (!options.config.ingamePrefix) {
      throw new Error('In-game prefix must not be empty');
    }

    this.prefix = options.config.ingamePrefix;
    this.manager = options.manager;
    this.logger = options.logger;
    this.now = options.now ?? (() => performance.now());

    for (const server of options.config.servers) {
      this.servers.set(server.id, {
        name: server.name ?? server.id,
        enabled: new Set(server.ingameCommands.map((command) => command.trim().toLowerCase())),
      });
    }

    this.throttledSay =
      options.say ??
      new ThrottledSay(options.manager, {
        ...options.sayOptions,
        now: this.now,
        logger: options.logger,
      });
  }

  /**
   * Registers a command and its aliases. Names/aliases are case-insensitive and may not collide
   * with a previously registered command or alias.
   */
  register(definition: InGameCommandDefinition): void {
    validateCommandToken(definition.name, 'command name');
    const aliases = definition.aliases ?? [];
    for (const alias of aliases) {
      validateCommandToken(alias, 'command alias');
    }
    const names = [definition.name, ...aliases].map((name) => name.toLowerCase());
    if (new Set(names).size !== names.length) {
      throw new Error(`Duplicate name or alias in in-game command "${definition.name}"`);
    }
    for (const name of names) {
      if (this.commands.has(name)) {
        throw new Error(`In-game command or alias "${name}" is already registered`);
      }
    }
    if (definition.servers !== undefined) {
      for (const serverId of definition.servers) {
        if (!serverId) {
          throw new Error(`In-game command "${definition.name}" has an empty server scope`);
        }
      }
    }
    if (definition.throttle) {
      resolveTokenBucketOptions({
        burst: definition.throttle.burst,
        refillIntervalMs: definition.throttle.refillIntervalMs,
      });
      if (
        definition.throttle.scope !== undefined &&
        definition.throttle.scope !== 'server' &&
        definition.throttle.scope !== 'player'
      ) {
        throw new RangeError('In-game command throttle scope must be "server" or "player"');
      }
    }

    for (const name of names) {
      this.commands.set(name, definition);
    }
  }

  /** Attaches to a `ServerManager`-style chat event source. Returns an idempotent detach function. */
  attach(source: InGameChatSource): () => void {
    const listener = (payload: ServerChatEvent): void => {
      void this.handleChatEvent(payload).catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        this.logger?.error(
          { err: error, serverId: payload.serverId },
          'Unhandled error dispatching in-game chat event',
        );
      });
    };
    source.on('chat', listener);
    let attached = true;
    return () => {
      if (!attached) {
        return;
      }
      attached = false;
      source.off?.('chat', listener);
    };
  }

  /** Parses a raw Mordhau `Chat:` broadcast line and dispatches it. */
  async handleChat(serverId: string, line: string): Promise<InGameDispatchResult> {
    const event = parseChatBroadcast(line);
    if (!event) {
      return { status: 'ignored', serverId };
    }
    return this.handleChatEvent({
      serverId,
      serverName: this.servers.get(serverId)?.name ?? serverId,
      event,
    });
  }

  /** Dispatches an already-parsed `ServerManager` chat event. */
  async handleChatEvent(payload: ServerChatEvent): Promise<InGameDispatchResult> {
    const { serverId } = payload;
    const { event } = payload;
    const message = event.message.trim();
    if (!message.startsWith(this.prefix)) {
      return { status: 'ignored', serverId };
    }

    const body = message.slice(this.prefix.length).trimStart();
    if (!body) {
      return { status: 'no_command', serverId };
    }
    const lineMatch = COMMAND_LINE_RE.exec(body);
    if (!lineMatch) {
      return { status: 'no_command', serverId };
    }

    const requested = lineMatch[1]!;
    const rawArgs = lineMatch[2] ?? '';
    const definition = this.commands.get(requested.toLowerCase());
    if (!definition) {
      return { status: 'unknown_command', serverId };
    }
    if (!this.isEnabledOnServer(definition, serverId)) {
      return { status: 'disabled', serverId, command: definition.name };
    }

    // Live admin check on every dispatch; never read from config or a cached set.
    // An unknown adminlist (`null`) is treated as not admin and denies admin-gated commands.
    const isAdmin = this.manager.isLiveAdmin(serverId, event.playFabId) === true;
    const reply = (text: string): Promise<SayResult> => this.throttledSay.say(serverId, text);

    if (definition.adminOnly === true && !isAdmin) {
      await reply(NON_ADMIN_REPLY);
      return { status: 'not_admin', serverId, command: definition.name };
    }

    let parsed: ParsedArguments;
    try {
      parsed = definition.rawArgs
        ? {
            raw: rawArgs,
            tokens: rawArgs ? [rawArgs] : [],
            positional: rawArgs ? [rawArgs] : [],
            options: {},
          }
        : parseCommandArguments(rawArgs);
    } catch (err) {
      if (err instanceof ArgumentParseError) {
        await reply(`Invalid arguments: ${err.message}`);
        return {
          status: 'invalid_arguments',
          serverId,
          command: definition.name,
          error: err.message,
        };
      }
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger?.error(
        { err: error, serverId, command: definition.name },
        'Unexpected error parsing in-game command arguments',
      );
      return { status: 'command_error', serverId, command: definition.name, error: error.message };
    }

    if (
      definition.throttle !== undefined &&
      !this.consumeCommandThrottle(definition, serverId, event.playFabId)
    ) {
      return { status: 'throttled', serverId, command: definition.name };
    }

    const context: InGameCommandContext = {
      serverId,
      playFabId: event.playFabId,
      playerName: event.name,
      channel: event.channel,
      args: [...parsed.tokens],
      parsed,
      reply,
      isAdmin,
      rawLine: event.raw,
      command: definition.name,
    };

    try {
      await definition.handler(context);
      return { status: 'handled', serverId, command: definition.name };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger?.error(
        {
          err: error,
          serverId,
          command: definition.name,
          playFabId: event.playFabId,
        },
        'In-game command handler failed',
      );
      return { status: 'command_error', serverId, command: definition.name, error: error.message };
    }
  }

  private isEnabledOnServer(definition: InGameCommandDefinition, serverId: string): boolean {
    if (definition.servers !== undefined && !definition.servers.includes(serverId)) {
      return false;
    }
    const server = this.servers.get(serverId);
    if (!server) {
      return false;
    }
    if (server.enabled.has(definition.name.toLowerCase())) {
      return true;
    }
    return (definition.aliases ?? []).some((alias) => server.enabled.has(alias.toLowerCase()));
  }

  private consumeCommandThrottle(
    definition: InGameCommandDefinition,
    serverId: string,
    playFabId: string,
  ): boolean {
    const throttle = definition.throttle;
    if (!throttle) {
      return true;
    }
    const scope = throttle.scope ?? 'server';
    const key =
      scope === 'player'
        ? `${definition.name}\u0000${serverId}\u0000${playFabId}`
        : `${definition.name}\u0000${serverId}`;
    let bucket = this.commandThrottles.get(key);
    if (!bucket) {
      bucket = new TokenBucket({
        burst: throttle.burst,
        refillIntervalMs: throttle.refillIntervalMs,
        now: this.now,
      });
      this.commandThrottles.set(key, bucket);
    }
    return bucket.tryConsume();
  }
}
