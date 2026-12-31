import { sanitizeRconFreeText } from '../../../rcon/text.js';
import { escapeDiscordText } from '../../../features/moderation/report.js';
import { SlashCommandBuilder } from 'discord.js';
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { ServerConfig } from '../../../config/index.js';
import { isValidPlayFabId, type PunishmentType } from '../../../db/models/index.js';
import type {
  ExpectedEchoInput,
  RecordPunishmentInput,
  RecordPunishmentResult,
} from '../../../features/moderation/index.js';
import type { SendOptions } from '../../../rcon/index.js';
import type { OnlinePlayer } from '../../../servers/index.js';
import { playerChoices, pickPlayer, type PlayerRef } from '../../players.js';
import { addServerOption } from '../registry.js';
import type { AutocompleteContext, CommandContext } from '../types.js';

/** The `ServerManager` surface these commands use; `ServerManager` satisfies it. */
export interface ModerationManagerLike {
  getOnlinePlayers(serverId: string): OnlinePlayer[];
  send(serverId: string, command: string, options?: SendOptions): Promise<string>;
}

/** The `PunishmentService` surface these commands use; `PunishmentService` satisfies it. */
export interface PunishmentRecorderLike {
  recordPunishment(input: RecordPunishmentInput): Promise<RecordPunishmentResult>;
  /** Returns an idempotent cancel for this one registration. */
  registerExpectedEcho(input: ExpectedEchoInput): () => void;
}

/** Audit record for actions with no target player (`/say`). */
export interface ModerationAuditEntry {
  action: 'say';
  serverId: string;
  serverName: string;
  /** `logChannels.audit` of the server, when set. */
  channelId: string | null;
  adminDiscordId: string;
  adminName: string;
  text: string;
  date: Date;
}

export type ModerationAuditSink = (entry: ModerationAuditEntry) => void | Promise<void>;

export interface ModerationDeps {
  checkLimits?: (
    input: RecordPunishmentInput,
  ) => Promise<{ allowed: true } | { allowed: false; message: string }>;
  getEchoAdmin?: (serverId: string) => ExpectedEchoInput['admin'];
  manager?: ModerationManagerLike;
  punishments?: PunishmentRecorderLike;
  auditSink?: ModerationAuditSink;
  /** RCON timeout in ms; defaults to the server's `rcon.commandTimeoutMs`. */
  timeoutMs?: number;
  /** How long a reply waits for the audit sink, in ms. Default `DEFAULT_AUDIT_TIMEOUT_MS`. */
  auditTimeoutMs?: number;
  now?: () => Date;
}

/** Keeps a stalled audit destination well inside Discord's 15-minute deferred-reply window. */
export const DEFAULT_AUDIT_TIMEOUT_MS = 3000;

let defaults: ModerationDeps = {};
let defaultAuditSink: ModerationAuditSink | undefined;

/** Composition-root hook: the live manager, punishment service and audit sink. */
export function setDefaultModerationDeps(deps: ModerationDeps): void {
  defaults = { ...deps };
}

/**
 * Composition-root hook for the audit sink alone, so the Discord client can wire it (like the
 * RCON audit sink) before the manager and punishment service exist. A sink passed through
 * `setDefaultModerationDeps` or to a command factory takes precedence.
 */
export function setDefaultModerationAuditSink(sink: ModerationAuditSink | undefined): void {
  defaultAuditSink = sink;
}

export function getDefaultModerationAuditSink(): ModerationAuditSink | undefined {
  return defaultAuditSink;
}

export function resolveDeps(options: ModerationDeps): ModerationDeps {
  const resolved = { ...defaults, ...options };
  resolved.auditSink ??= defaultAuditSink;
  return resolved;
}

export type AuditDelivery = 'ok' | 'failed' | 'timeout';

/**
 * Posts one audit entry, waiting at most `timeoutMs`. The entry is always written to the bot's
 * own log first, so it survives a failed or stalled sink. Never throws; a sink that settles
 * after the timeout is still logged if it fails.
 */
export async function deliverAudit(
  sink: ModerationAuditSink,
  entry: ModerationAuditEntry,
  logger: Pick<Logger, 'info' | 'warn'>,
  timeoutMs = DEFAULT_AUDIT_TIMEOUT_MS,
): Promise<AuditDelivery> {
  logger.info({ audit: entry }, 'Moderation action audited');
  // An async wrapper turns a synchronous throw from the sink into a rejection.
  const delivery = (async () => {
    await sink(entry);
  })();
  const settled = delivery.then(
    (): AuditDelivery => 'ok',
    (error: unknown): AuditDelivery => {
      logger.warn({ err: error, serverId: entry.serverId }, 'Moderation audit sink failed');
      return 'failed';
    },
  );
  let timer: NodeJS.Timeout | undefined;
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_AUDIT_TIMEOUT_MS;
  const timedOut = new Promise<AuditDelivery>((resolve) => {
    timer = setTimeout(() => {
      logger.warn({ serverId: entry.serverId }, 'Moderation audit sink timed out');
      resolve('timeout');
    }, limit);
  });
  try {
    return await Promise.race([settled, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

export const PLAYER_OPTION = 'player';
export const REASON_OPTION = 'reason';
export const DURATION_OPTION = 'duration';
export const MAX_REASON_LENGTH = 200;
export const MAX_NAME_LENGTH = 32;
export const MAX_SAY_LENGTH = 200;
/** Longest timed punishment accepted: one year, in minutes. 0 means permanent. */
export const MAX_DURATION_MINUTES = 525_600;

export const MESSAGES = {
  notConfigured: 'Moderation is not set up on this bot yet (no server manager or punishment log).',
  noServer: 'Pick a server.',
  noPlayer: 'No player matches that. Pick one from the list, or paste a PlayFab id.',
  notOnline: 'That player is not online on this server.',
  cancelled: 'Cancelled: nothing was done.',
  timeout: 'Timed out: nothing was done.',
  noAuditSink: 'The audit log is not set up on this bot, so /say is disabled. Nothing was sent.',
  unsupportedId:
    'That player has no PlayFab id on this server (for example a Steam id), so the action could not be logged. Nothing was done.',
} as const;

const FAILURE_RE =
  /\b(unknown\s+command|invalid|failed|failure|error|not\s+connected|not\s+authenticated|permission\s+denied|access\s+denied|not\s+found|no\s+such|no\s+player|not\s+banned|not\s+muted|unauthorized)\b/i;

/** True when a Mordhau RCON reply says the command did not happen. An empty reply is success. */
export function isModerationFailureResponse(response: string): boolean {
  const trimmed = response.replace(/\0+$/g, '').trim();
  return trimmed.length > 0 && FAILURE_RE.test(trimmed);
}

/** One-line RCON-safe text: control characters and NULs become spaces, whitespace collapsed. */
export function sanitizeRconText(value: string | null | undefined, maxLength: number): string {
  return sanitizeRconFreeText(value, maxLength);
}

/** Discord-safe one-line text. */
export function safeText(value: string): string {
  return escapeDiscordText(value.replace(/\s+/g, ' ').trim());
}

export function formatMinutes(minutes: number): string {
  if (minutes === 0) return 'permanently';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (mins) parts.push(`${mins}m`);
  return `for ${parts.join(' ')}`;
}

export function playerDisplay(player: PlayerRef): string {
  return `${safeText(player.name || '(unknown name)')} (\`${player.id}\`)`;
}

function readString(ctx: CommandContext, name: string): string | null {
  const value = ctx.interaction.options.getString(name);
  return typeof value === 'string' ? value : null;
}

export function readReason(ctx: CommandContext): string {
  return sanitizeRconText(readString(ctx, REASON_OPTION), MAX_REASON_LENGTH);
}

export function readRequiredText(ctx: CommandContext, name: string, max: number): string {
  return sanitizeRconText(readString(ctx, name), max);
}

export function readDuration(ctx: CommandContext): number | null {
  const value = ctx.interaction.options.getInteger(DURATION_OPTION);
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < 0 || value > MAX_DURATION_MINUTES) return null;
  return value;
}

export function addPlayerOption(builder: Pick<SlashCommandBuilder, 'addStringOption'>): void {
  builder.addStringOption((option) =>
    option
      .setName(PLAYER_OPTION)
      .setDescription('Player name or PlayFab id')
      .setRequired(true)
      .setAutocomplete(true)
      .setMaxLength(100),
  );
}

export function addReasonOption(builder: Pick<SlashCommandBuilder, 'addStringOption'>): void {
  builder.addStringOption((option) =>
    option
      .setName(REASON_OPTION)
      .setDescription('Reason (optional)')
      .setRequired(false)
      .setMaxLength(MAX_REASON_LENGTH),
  );
}

export function addDurationOption(
  builder: Pick<SlashCommandBuilder, 'addIntegerOption'>,
  description: string,
): void {
  builder.addIntegerOption((option) =>
    option
      .setName(DURATION_OPTION)
      .setDescription(description)
      .setRequired(true)
      .setMinValue(0)
      .setMaxValue(MAX_DURATION_MINUTES),
  );
}

export const DURATION_ERROR =
  'Duration must be a whole number of minutes from 0 (permanent) to 525600.';

/** A command builder with the required `server` and `player` options. */
export function targetedBuilder(name: string, description: string): SlashCommandBuilder {
  const builder = new SlashCommandBuilder().setName(name).setDescription(description);
  addServerOption(builder);
  addPlayerOption(builder);
  return builder;
}

function toRefs(players: readonly OnlinePlayer[]): PlayerRef[] {
  return players.map((p) => ({ id: p.playFabId.toUpperCase(), name: p.name }));
}

function onlinePlayers(
  manager: Pick<ModerationManagerLike, 'getOnlinePlayers'>,
  serverId: string,
): PlayerRef[] {
  try {
    return toRefs(manager.getOnlinePlayers(serverId));
  } catch {
    return [];
  }
}

/** Online-player autocomplete across the servers the member may use (or the chosen one). */
export function playerAutocomplete(deps: ModerationDeps) {
  return onlinePlayerAutocomplete(() => resolveDeps(deps).manager);
}

/** Same as `playerAutocomplete`, for commands that resolve their manager another way. */
export function onlinePlayerAutocomplete(
  getManager: () => Pick<ModerationManagerLike, 'getOnlinePlayers'> | undefined,
) {
  return (ctx: AutocompleteContext): { name: string; value: string }[] => {
    const manager = getManager();
    if (!manager) return [];
    const focused = ctx.interaction.options.getFocused(true);
    if (focused.name !== PLAYER_OPTION) return [];
    return playerChoices(String(focused.value), onlinePlayersOn(manager, ctx.servers));
  };
}

export type TargetResult =
  { ok: true; player: PlayerRef; online: boolean } | { ok: false; message: string };

/**
 * Resolves the `player` option to one player on `server`, asking the user to confirm a fuzzy
 * match or pick from several. A full PlayFab id of an offline player is allowed only when
 * `allowOffline` (bans, unbans, mutes).
 */
export async function resolveTarget(
  ctx: CommandContext,
  manager: ModerationManagerLike,
  server: ServerConfig,
  allowOffline: boolean,
): Promise<TargetResult> {
  return resolvePlayerInput(ctx, onlinePlayers(manager, server.id), allowOffline);
}

/** Online players of every listed server, each player once. */
export function onlinePlayersOn(
  manager: Pick<ModerationManagerLike, 'getOnlinePlayers'>,
  servers: readonly Pick<ServerConfig, 'id'>[],
): PlayerRef[] {
  const seen = new Set<string>();
  const players: PlayerRef[] = [];
  for (const server of servers) {
    for (const player of onlinePlayers(manager, server.id)) {
      if (seen.has(player.id)) continue;
      seen.add(player.id);
      players.push(player);
    }
  }
  return players;
}

/** Resolves the `player` option against `players`, with the same prompts as `resolveTarget`. */
export async function resolvePlayerInput(
  ctx: CommandContext,
  players: readonly PlayerRef[],
  allowOffline: boolean,
): Promise<TargetResult> {
  const input = readString(ctx, PLAYER_OPTION) ?? '';
  const picked = await pickPlayer(ctx.interaction, input, players);
  switch (picked.kind) {
    case 'player':
      return { ok: true, player: picked.player, online: true };
    case 'id':
      if (!allowOffline) return { ok: false, message: MESSAGES.notOnline };
      return { ok: true, player: { id: picked.id, name: '' }, online: false };
    case 'notFound':
      return { ok: false, message: MESSAGES.noPlayer };
    case 'cancelled':
      return { ok: false, message: MESSAGES.cancelled };
    case 'timeout':
      return { ok: false, message: MESSAGES.timeout };
  }
}

export interface DiscordAdmin {
  discordId: string;
  name: string;
}

export function readAdmin(ctx: CommandContext): DiscordAdmin {
  const user = ctx.interaction.user;
  const name = user.globalName?.trim() || user.username.trim() || user.id;
  return { discordId: user.id, name };
}

function timeoutFor(deps: ModerationDeps, server: ServerConfig): number {
  const value = deps.timeoutMs ?? server.rcon.commandTimeoutMs;
  return Number.isFinite(value) && value > 0 ? value : 5000;
}

export type SendResult = { ok: true; response: string } | { ok: false; message: string };

/**
 * True when a send error proves the command never reached the server: no connection, unknown
 * server, full queue, or a command the client refused to encode. A socket that drops while a
 * command is in flight is not proof, so the reply says the outcome is unknown.
 */
function sendErrorMeansNotRun(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  switch (error.name) {
    case 'RconQueueFullError':
      return true;
    case 'RconDisconnectedError':
      return /\bnot connected\b|\bis not started\b/i.test(error.message);
    case 'RconProtocolError':
      return /must not contain NUL/i.test(error.message);
    default:
      return /^Unknown server\b/.test(error.message) || /\bis not started\b/.test(error.message);
  }
}

/** Sends one RCON command and checks the reply. Never throws. */
export async function sendChecked(
  deps: ModerationDeps,
  manager: ModerationManagerLike,
  server: ServerConfig,
  command: string,
): Promise<SendResult> {
  let response: string;
  try {
    response = await manager.send(server.id, command, { timeoutMs: timeoutFor(deps, server) });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    const text = error instanceof Error ? error.message : String(error);
    if (name === 'RconTimeoutError' || /timed? ?out/i.test(text)) {
      return {
        ok: false,
        message: `${safeText(server.name)} did not answer in time. Nothing was recorded; check before retrying.`,
      };
    }
    if (name === 'RconPunishmentUnconfirmedError') {
      return {
        ok: false,
        message:
          'The server did not confirm the action. Nothing was recorded; check before retrying.',
      };
    }
    if (sendErrorMeansNotRun(error)) {
      return {
        ok: false,
        message: `${safeText(server.name)} is not connected, so nothing was done.`,
      };
    }
    return {
      ok: false,
      message: `${safeText(server.name)} lost the connection before answering. Nothing was recorded; check before retrying.`,
    };
  }
  const body = typeof response === 'string' ? response.replace(/\0+$/g, '').trim() : '';
  if (isModerationFailureResponse(body)) {
    return {
      ok: false,
      message: `${safeText(server.name)} refused it: ${safeText(body.slice(0, 300))}`,
    };
  }
  return { ok: true, response: body };
}

export interface TargetedActionSpec {
  type: PunishmentType;
  /** Whether a full PlayFab id of a player who is not online is accepted. */
  allowOffline: boolean;
  /** Whether Mordhau broadcasts a `Punishment:` line for it (register an echo first). */
  echoes: boolean;
  buildCommand: (player: PlayerRef, ctx: CommandContext) => string;
  /** Text after "Done:", e.g. `Banned X on EU 1 permanently`. */
  describe: (player: PlayerRef, server: ServerConfig, ctx: CommandContext) => string;
  durationMinutes?: (ctx: CommandContext) => number | undefined;
  reason?: (ctx: CommandContext) => string;
  /** Validates options before any prompt; returns an error message or null. */
  validate?: (ctx: CommandContext) => string | null;
}

/**
 * Runs a targeted moderation action: resolve the player (with confirmation), send the RCON
 * command, check the reply, then record it through the punishment service (DB, admin stats and
 * report webhook). Every path replies.
 */
export async function runTargetedAction(
  ctx: CommandContext,
  options: ModerationDeps,
  spec: TargetedActionSpec,
): Promise<void> {
  const deps = resolveDeps(options);
  const { manager, punishments } = deps;
  if (!manager || !punishments) {
    await ctx.reply(MESSAGES.notConfigured);
    return;
  }
  const server = ctx.server;
  if (!server) {
    await ctx.reply(MESSAGES.noServer);
    return;
  }
  const invalid = spec.validate?.(ctx) ?? null;
  if (invalid) {
    await ctx.reply(invalid);
    return;
  }

  const target = await resolveTarget(ctx, manager, server, spec.allowOffline);
  if (!target.ok) {
    await ctx.reply({ content: target.message, components: [] });
    return;
  }
  const player = target.player;
  // The server can list a player under a SteamID64 (or another non-PlayFab id). The punishment
  // log only accepts PlayFab ids, so acting would run on the server but leave no audit record.
  // Refuse before anything is sent.
  if (!isValidPlayFabId(player.id)) {
    await ctx.reply({ content: MESSAGES.unsupportedId, components: [] });
    return;
  }
  const admin = readAdmin(ctx);
  const reason = spec.reason?.(ctx) ?? '';
  const durationMinutes = spec.durationMinutes?.(ctx);
  const record: RecordPunishmentInput = {
    playerId: player.id,
    playerName: player.name || null,
    serverId: server.id,
    serverName: server.name,
    type: spec.type,
    ...(durationMinutes !== undefined ? { durationMinutes } : {}),
    ...(reason ? { reason } : {}),
    admin: { source: 'discord', discordId: admin.discordId, name: admin.name },
    idempotencyKey: randomUUID(),
    ...(deps.now ? { date: deps.now() } : {}),
  };
  if (deps.checkLimits) {
    try {
      const decision = await deps.checkLimits(record);
      if (!decision.allowed) {
        await ctx.reply({ content: decision.message, components: [] });
        return;
      }
    } catch {
      await ctx.reply('Could not validate moderation limits; no action was sent.');
      return;
    }
  }

  // Registered before sending: the broadcast can arrive before the RCON reply does.
  let cancelEcho: (() => void) | undefined;
  if (spec.echoes) {
    try {
      cancelEcho = punishments.registerExpectedEcho({
        serverId: server.id,
        type: spec.type,
        targetId: player.id,
        admin: deps.getEchoAdmin?.(server.id) ?? {
          source: 'discord',
          discordId: admin.discordId,
          name: admin.name,
        },
      });
    } catch (error) {
      ctx.logger.warn({ err: error, serverId: server.id }, 'Could not register punishment echo');
      await ctx.reply('Could not prepare punishment attribution; no action was sent.');
      return;
    }
  }

  const sent = await sendChecked(deps, manager, server, spec.buildCommand(player, ctx));
  if (!sent.ok) {
    // Nothing is recorded here, so the echo must not outlive the failure: it would suppress
    // (and lose) a later real broadcast of the same action. After an uncertain outcome
    // (timeout, dropped connection) a late broadcast is then recorded through the broadcast
    // path. Same rule as the in-game moderation commands.
    cancelEcho?.();
    await ctx.reply({ content: sent.message, components: [] });
    return;
  }

  let recorded = true;
  try {
    await punishments.recordPunishment(record);
  } catch (error) {
    recorded = false;
    ctx.logger.error(
      { err: error, serverId: server.id, type: spec.type },
      'Moderation action succeeded but could not be recorded',
    );
  }

  const done = `Done: ${spec.describe(player, server, ctx)}.`;
  const reasonLine = reason ? `\nReason: ${safeText(reason)}` : '';
  const warning = recorded
    ? ''
    : '\nWarning: it worked on the server but could not be saved to the punishment log.';
  await ctx.reply({ content: `${done}${reasonLine}${warning}`, components: [] });
}
