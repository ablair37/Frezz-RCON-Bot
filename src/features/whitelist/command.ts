import { escapeMarkdown, SlashCommandBuilder } from 'discord.js';
import { addServerOption } from '../../discord/commands/registry.js';
import type { CommandContext, SlashCommand } from '../../discord/commands/types.js';
import { confirm } from '../../discord/components/prompt.js';
import type { WhitelistService } from './service.js';
import {
  WhitelistError,
  type EnableResult,
  type EnforcementResult,
  type ServerWhitelist,
  type WhitelistEntryRecord,
} from './types.js';

export const WHITELIST_COMMAND_NAME = 'whitelist';
export const WHITELIST_ACTION_OPTION = 'action';
export const WHITELIST_PLAYER_OPTION = 'player';
export const WHITELIST_KICK_ONLINE_OPTION = 'kick_online';

const ACTIONS = [
  { name: 'Enable', value: 'on' },
  { name: 'Disable', value: 'off' },
  { name: 'Toggle', value: 'toggle' },
  { name: 'List players', value: 'list' },
  { name: 'Add PlayFab ID', value: 'add' },
  { name: 'Remove PlayFab ID', value: 'remove' },
  { name: 'Clear all players', value: 'clear' },
] as const;

export type WhitelistAction = (typeof ACTIONS)[number]['value'];

let defaultService: WhitelistService | undefined;
/** Set by application composition, using the same service that handles login enforcement. */
export function setDefaultWhitelistService(service: WhitelistService | undefined): void {
  defaultService = service;
}

function serverLabel(ctx: CommandContext): string {
  return ctx.server ? escapeMarkdown(ctx.server.name) : 'unknown server';
}

function formatEnforcement(result: EnforcementResult): string {
  const parts = [
    `Checked ${result.checked} online player${result.checked === 1 ? '' : 's'}`,
    `kicked ${result.kicked.length}`,
    `${result.checked - result.kicked.length - result.failed.length} skipped`,
  ];
  if (result.failed.length > 0) {
    parts.push(`${result.failed.length} failed (see logs)`);
  }
  return `${parts.join('; ')}.`;
}

function formatEnableReply(ctx: CommandContext, result: EnableResult): string {
  const base = `Whitelist enabled for ${serverLabel(ctx)}.`;
  return result.enforcement
    ? `${base} ${formatEnforcement(result.enforcement)}`
    : `${base} Online players were not kicked.`;
}

function formatEntryLine(entry: WhitelistEntryRecord): string {
  const added = entry.addedAt.toISOString().slice(0, 10);
  const by = entry.addedBy ? ` by ${escapeMarkdown(entry.addedBy.name)}` : '';
  return `- ${entry.playFabId} (added ${added}${by})`;
}

function buildListReply(ctx: CommandContext, view: ServerWhitelist): string {
  const header = `Whitelist for ${serverLabel(ctx)}: **${view.enabled ? 'enabled' : 'disabled'}** (${view.players.length} player${view.players.length === 1 ? '' : 's'}).`;
  if (view.players.length === 0) {
    return `${header}\nNo players are whitelisted.`;
  }
  const sorted = [...view.players].sort((a, b) => a.playFabId.localeCompare(b.playFabId));
  let body = '';
  let shown = 0;
  for (const entry of sorted) {
    const line = `\n${formatEntryLine(entry)}`;
    if (header.length + body.length + line.length + 40 > 1900) break;
    body += line;
    shown += 1;
  }
  const remaining = sorted.length - shown;
  const suffix = remaining > 0 ? `\n...and ${remaining} more` : '';
  return `${header.slice(0, 400)}${body}${suffix}`;
}

/** Builds the `/whitelist` slash command backed by an injected service. */
export function createWhitelistCommand(service?: WhitelistService): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName(WHITELIST_COMMAND_NAME)
    .setDescription('Manage the per-server whitelist')
    .addStringOption((option) =>
      option
        .setName(WHITELIST_ACTION_OPTION)
        .setDescription('Action to perform')
        .setRequired(true)
        .addChoices(...ACTIONS),
    )
    .addStringOption((option) =>
      option
        .setName(WHITELIST_PLAYER_OPTION)
        .setDescription('PlayFab ID (14-16 hex) for add/remove')
        .setRequired(false),
    )
    .addBooleanOption((option) =>
      option
        .setName(WHITELIST_KICK_ONLINE_OPTION)
        .setDescription('Kick online non-whitelisted players now (on/toggle)')
        .setRequired(false),
    );
  addServerOption(builder);

  return {
    data: builder.toJSON(),
    serverOption: true,
    visibility: 'ephemeral',
    async execute(ctx) {
      const activeService = service ?? defaultService;
      if (!activeService) {
        await ctx.reply('Whitelist management is not available.');
        return;
      }
      if (!ctx.server) {
        await ctx.reply('A server is required.');
        return;
      }
      const rawAction = ctx.interaction.options.getString(WHITELIST_ACTION_OPTION, true);
      const action = ACTIONS.find((candidate) => candidate.value === rawAction)?.value;
      if (!action) {
        await ctx.reply('Unknown whitelist action.');
        return;
      }
      const serverId = ctx.server.id;
      const kickOnline =
        ctx.interaction.options.getBoolean(WHITELIST_KICK_ONLINE_OPTION) ?? undefined;

      try {
        await runAction(ctx, activeService, serverId, action, kickOnline);
      } catch (error) {
        if (error instanceof WhitelistError) {
          await ctx.reply(escapeMarkdown(error.message));
          return;
        }
        throw error;
      }
    },
  };
}

async function runAction(
  ctx: CommandContext,
  service: WhitelistService,
  serverId: string,
  action: WhitelistAction,
  kickOnline: boolean | undefined,
): Promise<void> {
  const label = serverLabel(ctx);
  switch (action) {
    case 'on': {
      const result = await service.enableServer(serverId, { kickOnline });
      await ctx.reply(formatEnableReply(ctx, result));
      return;
    }
    case 'off': {
      await service.disableServer(serverId);
      await ctx.reply(`Whitelist disabled for ${label}.`);
      return;
    }
    case 'toggle': {
      const result = await service.toggleServer(serverId, { kickOnline });
      if (!result.enabled) {
        await ctx.reply(`Whitelist disabled for ${label}.`);
        return;
      }
      await ctx.reply(formatEnableReply(ctx, result));
      return;
    }
    case 'list': {
      const view = await service.getWhitelist(serverId);
      await ctx.reply(buildListReply(ctx, view));
      return;
    }
    case 'add': {
      const input = ctx.interaction.options.getString(WHITELIST_PLAYER_OPTION);
      if (!input?.trim()) {
        await ctx.reply('Give a PlayFab ID with the player option.');
        return;
      }
      const result = await service.addPlayerFromDiscord(serverId, input, {
        id: ctx.interaction.user.id,
        username: ctx.interaction.user.username,
      });
      const idText = `\`${result.playFabId}\``;
      await ctx.reply(
        result.added
          ? `Added ${idText} to the whitelist for ${label}.`
          : `${idText} is already on the whitelist for ${label}.`,
      );
      return;
    }
    case 'remove': {
      const input = ctx.interaction.options.getString(WHITELIST_PLAYER_OPTION);
      if (!input?.trim()) {
        await ctx.reply('Give a PlayFab ID with the player option.');
        return;
      }
      const result = await service.removePlayer(serverId, input);
      const idText = `\`${result.playFabId}\``;
      await ctx.reply(
        result.removed
          ? `Removed ${idText} from the whitelist for ${label}.`
          : `${idText} is not on the whitelist for ${label}.`,
      );
      return;
    }
    case 'clear': {
      const view = await service.getWhitelist(serverId);
      if (view.players.length === 0) {
        await ctx.reply(`The whitelist for ${label} has no players to clear.`);
        return;
      }
      const answer = await confirm(ctx.interaction, {
        prompt: `Clear ${view.players.length} player${view.players.length === 1 ? '' : 's'} from the whitelist for ${label}?`,
        confirmLabel: 'Clear',
        danger: true,
      });
      if (answer !== 'confirmed') return;
      const result = await service.clearPlayers(serverId);
      await ctx.reply(
        `Cleared ${result.removed} player${result.removed === 1 ? '' : 's'} from the whitelist for ${label}.`,
      );
      return;
    }
  }
}

/** Returns the whitelist slash commands for registration with an injected service. */
export function createWhitelistCommands(service: WhitelistService): readonly SlashCommand[] {
  return [createWhitelistCommand(service)];
}

export const whitelistCommand = createWhitelistCommand();
