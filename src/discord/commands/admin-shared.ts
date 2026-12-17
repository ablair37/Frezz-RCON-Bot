import { escapeMarkdown, type SlashCommandBuilder, type User } from 'discord.js';
import { isValidPlayFabId } from '../../db/index.js';
import type {
  AdminIdentityLinkOutcome,
  AdminMutationInput,
  GlobalAdminInput,
  GlobalAdminResult,
  PlaytimeReport,
  PlaytimeReportOptions,
  ServerAdminResult,
} from '../../features/admins/index.js';
import {
  confirm as promptConfirm,
  type ConfirmOptions,
  type ConfirmResult,
  type PromptOwner,
} from '../components/prompt.js';
import { canUseCommand, memberRoleIds } from '../permissions.js';
import type { CommandContext } from './types.js';

export interface AdminMutationServiceLike {
  addAdmin(serverId: string, input: AdminMutationInput): Promise<ServerAdminResult>;
  removeAdmin(serverId: string, input: AdminMutationInput): Promise<ServerAdminResult>;
  addGlobalAdmin(input: GlobalAdminInput): Promise<GlobalAdminResult>;
  removeGlobalAdmin(input: GlobalAdminInput): Promise<GlobalAdminResult>;
}

export interface AdminReportServiceLike {
  getPlaytimeReport(options: PlaytimeReportOptions): Promise<PlaytimeReport>;
}

export interface AdminServiceLike extends AdminMutationServiceLike, AdminReportServiceLike {}

export type AdminConfirmFn = (
  owner: PromptOwner,
  options: ConfirmOptions,
) => Promise<ConfirmResult>;

export interface AdminCommandOptions {
  service?: AdminMutationServiceLike;
  confirm?: AdminConfirmFn;
}

let defaultAdminService: AdminServiceLike | undefined;

/**
 * Composition root hook: configure the shared AdminService so the slash commands and `/admins`
 * share the same live tracker/store instance.
 */
export function setDefaultAdminService(service: AdminServiceLike | undefined): void {
  defaultAdminService = service;
}

export function getDefaultAdminService(): AdminServiceLike | undefined {
  return defaultAdminService;
}

export function adminCommandAllowed(ctx: CommandContext, commandName: string): boolean {
  return canUseCommand({
    roles: ctx.config.discord.roles,
    memberRoleIds: memberRoleIds(ctx.interaction.member),
    command: commandName,
    access: 'restricted',
    ...(ctx.server !== undefined ? { serverId: ctx.server.id } : {}),
  });
}

export function adminDeniedMessage(): string {
  return 'You do not have permission to manage admins. Only owners may use this command.';
}

export function addPlayFabOption<T extends Pick<SlashCommandBuilder, 'addStringOption'>>(
  builder: T,
): T {
  builder.addStringOption((option) =>
    option
      .setName('player')
      .setDescription('PlayFab ID (14-16 hex characters; never a Discord ID)')
      .setRequired(true),
  );
  return builder;
}

export function addDiscordUserOption<T extends Pick<SlashCommandBuilder, 'addUserOption'>>(
  builder: T,
): T {
  builder.addUserOption((option) =>
    option
      .setName('discord_user')
      .setDescription('Optional Discord user to link with this admin')
      .setRequired(false),
  );
  return builder;
}

export type PlayFabInput = { ok: true; playFabId: string } | { ok: false; message: string };

/** Reads the required PlayFab target, tolerating older option aliases in tests/commands. */
export function readPlayFabInput(ctx: CommandContext): PlayFabInput {
  const options = ctx.interaction.options;
  const raw =
    options.getString('player') ?? options.getString('playfab') ?? options.getString('playfab_id');
  if (typeof raw !== 'string' || !isValidPlayFabId(raw.trim())) {
    return {
      ok: false,
      message:
        'Invalid PlayFab ID. Provide a 14-16 character hexadecimal PlayFab ID (never a Discord ID).',
    };
  }
  return { ok: true, playFabId: raw.trim().toUpperCase() };
}

export function formatDiscordUserHandle(user: Pick<User, 'username' | 'discriminator'>): string {
  if (user.discriminator && user.discriminator !== '0') {
    return `${user.username}#${user.discriminator}`;
  }
  return user.username;
}

export interface DiscordIdentityFields {
  discordId?: string;
  discordUsername?: string;
}

export function readDiscordUserIdentity(ctx: CommandContext): DiscordIdentityFields {
  const user = ctx.interaction.options.getUser('discord_user');
  if (!user) return {};
  return {
    discordId: user.id,
    discordUsername: formatDiscordUserHandle(user),
  };
}

export function discordIdentityNote(fields: DiscordIdentityFields): string {
  if (!fields.discordId) return '';
  const name = fields.discordUsername ? ` (${escapeMarkdown(fields.discordUsername)})` : '';
  return ` and link <@${fields.discordId}>${name}`;
}

export async function confirmAdminAction(
  ctx: CommandContext,
  options: AdminCommandOptions,
  prompt: string,
  confirmLabel: string,
  danger: boolean,
): Promise<boolean> {
  const confirmFn = options.confirm ?? promptConfirm;
  const answer = await confirmFn(ctx.interaction, {
    prompt,
    confirmLabel,
    danger,
  });
  if (answer === 'confirmed') return true;
  const content =
    answer === 'timeout' ? 'Timed out: nothing was done.' : 'Cancelled: nothing was done.';
  await ctx.reply({ content, components: [] });
  return false;
}

function formatIdentityLinkOutcome(link: AdminIdentityLinkOutcome): string {
  if (link.ok) {
    const username = link.discordUsername ? ` (${escapeMarkdown(link.discordUsername)})` : '';
    if (link.created) {
      return `Linked PlayFab ID \`${link.playFabId}\` to <@${link.discordId}>${username}.`;
    }
    return `PlayFab ID \`${link.playFabId}\` is linked to <@${link.discordId}>${username}; existing link confirmed.`;
  }
  const error = escapeMarkdown(link.error);
  const prefix =
    link.code === 'LINK_TIMEOUT' ? 'Identity link not confirmed' : 'Identity link failed';
  return `${prefix}: ${error}${error.endsWith('.') ? '' : '.'}`;
}

function boundedReply(text: string): string {
  if (text.length <= 2000) return text;
  const suffix = '\nDetails shortened; see logs for full errors.';
  return text.slice(0, 2000 - suffix.length - 1) + '…' + suffix;
}

function reconciliationWarning(results: readonly ServerAdminResult[]): string {
  return results.some((result) => result.error?.includes('Admin roster persistence failed'))
    ? 'Database and game may disagree; reconcile the admin roster.\n'
    : '';
}

export function formatServerAdminResult(result: ServerAdminResult): string {
  const serverName = escapeMarkdown(result.serverName || result.serverId);
  const scope = result.action === 'add' ? 'on' : 'from';
  const linkNote =
    result.identityLink !== undefined ? ` ${formatIdentityLinkOutcome(result.identityLink)}` : '';
  if (result.ok) {
    const verb = result.action === 'add' ? 'Added' : 'Removed';
    return boundedReply(`${verb} admin \`${result.playFabId}\` ${scope} ${serverName}.${linkNote}`);
  }
  const rollback =
    result.rolledBack === true
      ? ' RCON change was rolled back.'
      : result.rolledBack === false
        ? ' RCON rollback failed; server state may still be changed.'
        : '';
  const error = escapeMarkdown(result.error ?? 'unknown error');
  const message = `Failed to ${result.action} admin \`${result.playFabId}\` ${scope} ${serverName}: ${error}${error.endsWith('.') ? '' : '.'}${rollback}${linkNote}`;
  return boundedReply((message.length > 2000 ? reconciliationWarning([result]) : '') + message);
}

export function formatGlobalAdminResult(result: GlobalAdminResult): string {
  const total = result.results.length;
  const succeeded = result.succeeded.length;
  const failed = result.failed.length;
  const headline = `Global ${result.action === 'add' ? 'add' : 'remove'} for \`${result.playFabId}\`: ${succeeded}/${total} server${total === 1 ? '' : 's'} succeeded${failed > 0 ? `, ${failed} failed` : ''}.`;
  const lines = result.results.map((serverResult) => {
    const serverName = escapeMarkdown(serverResult.serverName || serverResult.serverId);
    if (serverResult.ok) {
      return `• ${serverName}: ${serverResult.action === 'add' ? 'added' : 'removed'}`;
    }
    const rollback =
      serverResult.rolledBack === true
        ? ' (rolled back)'
        : serverResult.rolledBack === false
          ? ' (rollback failed)'
          : '';
    return `• ${serverName}: failed — ${escapeMarkdown(serverResult.error ?? 'unknown error')}${rollback}`;
  });
  if (result.identityLink !== undefined) {
    lines.unshift(formatIdentityLinkOutcome(result.identityLink));
  }
  return boundedReply(
    [headline, reconciliationWarning(result.results).trim(), ...lines].filter(Boolean).join('\n'),
  );
}

export function replyMissingService(ctx: CommandContext): Promise<void> {
  return ctx.reply('Admin service is not configured.');
}
