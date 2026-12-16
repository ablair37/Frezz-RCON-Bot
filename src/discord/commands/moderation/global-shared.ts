import { createHash } from 'node:crypto';
import { SlashCommandBuilder } from 'discord.js';
import { isValidPlayFabId } from '../../../db/models/index.js';
import {
  formatGlobalResult,
  type GlobalPunishmentInput,
  type GlobalPunishmentType,
  type GlobalResult,
} from '../../../features/moderation/global.js';
import type { ModerationPolicy } from '../../../features/moderation/policy.js';
import { PunishmentValidationError } from '../../../features/moderation/validation.js';
import { confirm } from '../../components/prompt.js';
import type { CommandContext } from '../types.js';
import {
  DURATION_ERROR,
  MESSAGES,
  addDurationOption,
  addPlayerOption,
  addReasonOption,
  formatMinutes,
  onlinePlayerAutocomplete,
  onlinePlayersOn,
  playerDisplay,
  readAdmin,
  readDuration,
  readReason,
  resolvePlayerInput,
  safeText,
  type ModerationManagerLike,
} from './shared.js';

/** The `GlobalPunishmentService` surface these commands use; the service satisfies it. */
export interface GlobalPunishmentServiceLike {
  apply(input: GlobalPunishmentInput): Promise<GlobalResult>;
  policyServerIds(): string[];
}

export interface GlobalModerationDeps {
  service?: GlobalPunishmentServiceLike;
  /** The shared `ModerationPolicy`; required for /globalban and /globalmute. */
  policy?: Pick<ModerationPolicy, 'execute'>;
  /** Online players for the `player` option and its autocomplete. */
  manager?: Pick<ModerationManagerLike, 'getOnlinePlayers'>;
}

let globalDefaults: GlobalModerationDeps = {};

/** Composition-root hook: the live global punishment service, shared policy and manager. */
export function setDefaultGlobalModerationDeps(deps: GlobalModerationDeps | undefined): void {
  globalDefaults = { ...deps };
}

function resolveGlobalDeps(options: GlobalModerationDeps): GlobalModerationDeps {
  return { ...globalDefaults, ...options };
}

export const GLOBAL_MESSAGES = {
  notConfigured:
    'Global moderation is not set up on this bot yet (no global punishment service or moderation policy). Nothing was done.',
  noDestinations: 'Every server ignores global punishments, so nothing was done.',
  inProgress: 'This request is already running. Wait for its result instead of retrying.',
} as const;

const VERB: Record<GlobalPunishmentType, string> = {
  globalban: 'Ban',
  globalmute: 'Mute',
  globalunban: 'Unban',
  globalunmute: 'Unmute',
};

const NAME: Record<GlobalPunishmentType, string> = {
  globalban: 'global ban',
  globalmute: 'global mute',
  globalunban: 'global unban',
  globalunmute: 'global unmute',
};

/**
 * The idempotency key of one command run: a UUID derived from the Discord interaction, so a
 * repeated execution of the same interaction reuses its policy admission (which the policy
 * store refuses twice) and its GLOBAL row key (which is never written twice).
 */
export function globalOperationKey(interactionId: string, type: GlobalPunishmentType): string {
  const hex = createHash('sha256').update(`frezz:${type}:${interactionId}`).digest('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Operations of this process that have not finished yet, by idempotency key. */
const running = new Set<string>();

/**
 * First line of the reply. Anything short of every destination confirming, being logged and
 * having its destination state saved is never called a success: a failed or unconfirmed server
 * makes it a (partial) failure, and a missing log row or unsaved state gets its own warning.
 */
export function globalStatusLine(result: GlobalResult): string {
  if (result.failed > 0) {
    return result.succeeded === 0 && result.uncertain === 0
      ? 'Failed: it was not applied on any server.'
      : 'Partial failure: it was not confirmed on every server. Check the servers below before retrying.';
  }
  if (result.succeeded === 0) return 'Not applied: every server was skipped.';
  // The service refuses further actions on this player until someone checks the servers.
  if (result.statePersisted === false)
    return "Applied, but destination state wasn't saved: verify the servers below before another action on this player.";
  if (!result.recorded)
    return 'Applied, but not logged: the punishment log could not be written, so it has no attribution and does not count toward ban limits.';
  return result.skipped > 0
    ? 'Done on the servers marked applied. Skipped servers were not changed.'
    : 'Done on every server.';
}

const DISCORD_LIMIT = 2000;

/** The full reply: status, reason, then the escaped per-server report, within Discord's limit. */
export function formatGlobalReply(result: GlobalResult, reason: string): string {
  const head = [globalStatusLine(result), ...(reason ? [`Reason: ${safeText(reason)}`] : [])].join(
    '\n',
  );
  return `${head}\n${formatGlobalResult(result, DISCORD_LIMIT - head.length - 1)}`;
}

/** A global command builder: `player`, then `duration` for timed ones, then `reason`. */
export function globalBuilder(
  type: GlobalPunishmentType,
  description: string,
  timed: boolean,
): SlashCommandBuilder {
  const builder = new SlashCommandBuilder().setName(type).setDescription(description);
  addPlayerOption(builder);
  if (timed) addDurationOption(builder, 'Minutes; 0 = permanent');
  addReasonOption(builder);
  return builder;
}

export function globalAutocomplete(deps: GlobalModerationDeps) {
  return onlinePlayerAutocomplete(() => resolveGlobalDeps(deps).manager);
}

/**
 * Runs a global punishment: resolve the player (online on any server, or a PlayFab id),
 * confirm, then one `ModerationPolicy` admission for the whole fan-out (bans and mutes) around
 * `GlobalPunishmentService.apply`, and report every server's result. Every path replies.
 *
 * There is no `server` option, so the router only lets bot-wide role grants run these: a role
 * scoped to some servers can never punish on all of them.
 */
export async function runGlobalAction(
  ctx: CommandContext,
  options: GlobalModerationDeps,
  type: GlobalPunishmentType,
): Promise<void> {
  const timed = type === 'globalban' || type === 'globalmute';
  const { service, policy, manager } = resolveGlobalDeps(options);
  if (!service || !manager || (timed && !policy)) {
    await ctx.reply(GLOBAL_MESSAGES.notConfigured);
    return;
  }
  const durationMinutes = timed ? readDuration(ctx) : null;
  if (timed && durationMinutes === null) {
    await ctx.reply(DURATION_ERROR);
    return;
  }
  const reason = readReason(ctx);
  const destinations = service.policyServerIds();
  if (!destinations.length) {
    await ctx.reply(GLOBAL_MESSAGES.noDestinations);
    return;
  }

  const target = await resolvePlayerInput(ctx, onlinePlayersOn(manager, ctx.config.servers), true);
  if (!target.ok) {
    await ctx.reply({ content: target.message, components: [] });
    return;
  }
  const player = target.player;
  // The punishment log only takes PlayFab ids; refuse before anything is sent.
  if (!isValidPlayFabId(player.id)) {
    await ctx.reply({ content: MESSAGES.unsupportedId, components: [] });
    return;
  }

  const prompt =
    `${VERB[type]} ${playerDisplay(player)} on every server that takes global punishments (${destinations.length})` +
    `${durationMinutes !== null ? ` ${formatMinutes(durationMinutes)}` : ''}?` +
    `${reason ? `\nReason: ${safeText(reason)}` : ''}`;
  const answer = await confirm(ctx.interaction, {
    prompt,
    confirmLabel: `${VERB[type]} everywhere`,
    danger: timed,
  });
  if (answer !== 'confirmed') {
    await ctx.reply({
      content: answer === 'timeout' ? MESSAGES.timeout : MESSAGES.cancelled,
      components: [],
    });
    return;
  }

  const key = globalOperationKey(ctx.interaction.id, type);
  if (running.has(key)) {
    await ctx.reply({ content: GLOBAL_MESSAGES.inProgress, components: [] });
    return;
  }
  running.add(key);
  const admin = readAdmin(ctx);
  const input = {
    type,
    playFabId: player.id,
    playerName: player.name || null,
    reason: reason || null,
    admin: { source: 'discord' as const, discordId: admin.discordId, name: admin.name },
    ...(durationMinutes !== null ? { durationMinutes } : {}),
  };
  try {
    let result: GlobalResult;
    if (timed && durationMinutes !== null) {
      const outcome = await policy!.execute(
        {
          serverIds: destinations,
          type,
          playFabId: player.id,
          durationMinutes,
          actor: { source: 'discord', discordId: admin.discordId, name: admin.name },
          idempotencyKey: key,
        },
        (admission) => service.apply({ ...input, idempotencyKey: admission.id }),
      );
      if (!outcome.allowed) {
        await ctx.reply({
          content: `Blocked by the moderation policy, so nothing was sent: ${safeText(outcome.message || 'denied')}`,
          components: [],
          allowedMentions: { parse: [] },
        });
        return;
      }
      result = outcome.value;
    } else {
      result = await service.apply({ ...input, idempotencyKey: key });
    }
    await ctx.reply({
      content: formatGlobalReply(result, reason),
      components: [],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    ctx.logger.error({ err: error, type, playFabId: player.id }, 'Global moderation failed');
    // The service validates (and refuses a player with unsaved destination state) before
    // anything is sent; any other error leaves the outcome unknown.
    const content =
      error instanceof PunishmentValidationError || error instanceof RangeError
        ? `Nothing was sent: ${safeText(error.message)}`
        : `The ${NAME[type]} failed before reporting a result. Check the servers before retrying.`;
    await ctx.reply({ content, components: [], allowedMentions: { parse: [] } });
  } finally {
    running.delete(key);
  }
}
