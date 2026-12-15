import { EmbedBuilder, SlashCommandBuilder, escapeMarkdown, type User } from 'discord.js';
import {
  isValidDiscordId,
  isValidPlayFabId,
  normalizePlayFabId,
  type PlayerLink,
} from '../../db/index.js';
import {
  LinkServiceError,
  defaultPlayerLinkService,
  type PlayerLinkService,
} from '../../features/identity/index.js';
import { canUseCommand, memberRoleIds } from '../permissions.js';
import type { CommandContext, SlashCommand } from './types.js';

const ADMIN_LINK_COMMANDS = ['adminlink', 'addadmin', 'link-admin'] as const;
const DEFAULT_LIST_LIMIT = 25;
const MAX_LIST_LIMIT = 50;

export interface LinkCommandOptions {
  service?: PlayerLinkService;
}

/**
 * Formats a Discord user's handle consistently (modern username or legacy tag without `#0`).
 */
export function formatDiscordUserHandle(user: Pick<User, 'username' | 'discriminator'>): string {
  if (user.discriminator && user.discriminator !== '0') {
    return `${user.username}#${user.discriminator}`;
  }
  return user.username;
}

/**
 * Determines whether the caller has owner/senior-admin privileges for managing other admins' links.
 * Accepts any configured role granting `*`, `adminlink`, `addadmin`, or `link-admin`.
 */
export function canManageAdminLinks(ctx: CommandContext): boolean {
  const roles = ctx.config.discord.roles;
  const held = memberRoleIds(ctx.interaction.member);
  return ADMIN_LINK_COMMANDS.some((command) =>
    canUseCommand({
      roles,
      memberRoleIds: held,
      command,
      access: 'restricted',
    }),
  );
}

function formatLinkRow(link: PlayerLink): string {
  const usernamePart = link.discordUsername ? ` (${escapeMarkdown(link.discordUsername)})` : '';
  const sourcePart = link.linkedByDiscordId
    ? `${link.linkedBy} by <@${link.linkedByDiscordId}>`
    : link.linkedBy;
  const linkedUnix = Math.floor(link.linkedAt.getTime() / 1000);
  return `• \`${link.playFabId}\` ↔ <@${link.discordId}>${usernamePart} — *${sourcePart}*, linked <t:${linkedUnix}:R>`;
}

function buildAuditEmbed(title: string, links: readonly PlayerLink[]): EmbedBuilder {
  const description =
    links.length === 0
      ? 'No linked PlayFab ↔ Discord identities found.'
      : links.map(formatLinkRow).join('\n').slice(0, 4000);

  return new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setFooter({ text: `${links.length} link${links.length === 1 ? '' : 's'}` })
    .setTimestamp();
}

async function handleVerify(ctx: CommandContext, service: PlayerLinkService): Promise<void> {
  const code = ctx.interaction.options.getString('code', true);
  const discordId = ctx.interaction.user.id;
  const discordUsername = formatDiscordUserHandle(ctx.interaction.user);

  const result = await service.redeemVerificationCode({
    code,
    discordId,
    discordUsername,
  });

  const action = result.created ? 'Linked' : 'Updated link for';
  const nameNote = result.playerName ? ` (${escapeMarkdown(result.playerName)})` : '';
  await ctx.reply(
    `${action} your Discord account <@${result.link.discordId}> (${escapeMarkdown(discordUsername)}) to PlayFab ID \`${result.link.playFabId}\`${nameNote}.`,
  );
}

async function handleBind(ctx: CommandContext, service: PlayerLinkService): Promise<void> {
  if (!canManageAdminLinks(ctx)) {
    await ctx.reply(
      'You do not have permission to bind another user. Only senior admins or owners may use `/link bind`.',
    );
    return;
  }

  const targetUser = ctx.interaction.options.getUser('user', true);
  const playFabInput = ctx.interaction.options.getString('playfab', true);
  const force = ctx.interaction.options.getBoolean('force') ?? false;
  const discordUsername = formatDiscordUserHandle(targetUser);

  const result = await service.bindAdmin({
    playFabId: playFabInput,
    discordId: targetUser.id,
    discordUsername,
    linkedBy: 'admin',
    linkedByDiscordId: ctx.interaction.user.id,
    force,
  });

  const verb = result.created ? 'Bound' : 'Updated binding for';
  const replacedNote =
    result.replacedLinks.length > 0
      ? ` Replaced ${result.replacedLinks.length} prior link${result.replacedLinks.length === 1 ? '' : 's'}.`
      : '';
  await ctx.reply(
    `${verb} PlayFab ID \`${result.link.playFabId}\` to <@${result.link.discordId}> (${escapeMarkdown(discordUsername)}).${replacedNote}`,
  );
}

async function handleUnlink(ctx: CommandContext, service: PlayerLinkService): Promise<void> {
  const targetUser = ctx.interaction.options.getUser('user');
  const playFabInput = ctx.interaction.options.getString('playfab');

  if (targetUser && playFabInput) {
    await ctx.reply('Specify either `user` or `playfab`, not both.');
    return;
  }

  const isAdmin = canManageAdminLinks(ctx);

  // Self-unlink when no target option is supplied (or caller specified themselves).
  if (!targetUser && !playFabInput) {
    const result = await service.unlinkByDiscord(ctx.interaction.user.id);
    if (!result.unlinked || !result.link) {
      await ctx.reply('Your Discord account is not currently linked to any PlayFab ID.');
      return;
    }
    await ctx.reply(`Unlinked your Discord account from PlayFab ID \`${result.link.playFabId}\`.`);
    return;
  }

  if (targetUser) {
    if (targetUser.id !== ctx.interaction.user.id && !isAdmin) {
      await ctx.reply(
        'You can only unlink your own account unless you have senior admin permissions.',
      );
      return;
    }
    const result = await service.unlinkByDiscord(targetUser.id);
    if (!result.unlinked || !result.link) {
      await ctx.reply(`No PlayFab link found for <@${targetUser.id}>.`);
      return;
    }
    await ctx.reply(
      `Unlinked <@${result.link.discordId}> from PlayFab ID \`${result.link.playFabId}\`.`,
    );
    return;
  }

  // playFabInput is present
  const normalizedPlayFab = isValidPlayFabId(playFabInput!)
    ? normalizePlayFabId(playFabInput!)
    : undefined;
  if (!normalizedPlayFab) {
    await ctx.reply(
      'Invalid PlayFab ID. Provide a 14-16 character hexadecimal PlayFab ID (never a Discord ID).',
    );
    return;
  }

  if (!isAdmin) {
    const existing = await service.findByPlayFab(normalizedPlayFab);
    if (!existing) {
      await ctx.reply(`No Discord link found for PlayFab ID \`${normalizedPlayFab}\`.`);
      return;
    }
    if (existing.discordId !== ctx.interaction.user.id) {
      await ctx.reply(
        'You can only unlink your own PlayFab ID unless you have senior admin permissions.',
      );
      return;
    }
  }

  const result = await service.unlinkByPlayFab(normalizedPlayFab);
  if (!result.unlinked || !result.link) {
    await ctx.reply(`No Discord link found for PlayFab ID \`${normalizedPlayFab}\`.`);
    return;
  }
  await ctx.reply(
    `Unlinked PlayFab ID \`${result.link.playFabId}\` from <@${result.link.discordId}>.`,
  );
}

async function handleList(ctx: CommandContext, service: PlayerLinkService): Promise<void> {
  if (!canManageAdminLinks(ctx)) {
    await ctx.reply(
      'You do not have permission to view the admin link audit list. Use `/link lookup` to check your own link.',
    );
    return;
  }

  const requestedLimit = ctx.interaction.options.getInteger('limit') ?? DEFAULT_LIST_LIMIT;
  const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, requestedLimit));
  const links = await service.listLinks({ limit });

  await ctx.reply({
    embeds: [buildAuditEmbed('Linked PlayFab ↔ Discord Identities', links)],
  });
}

async function handleLookup(ctx: CommandContext, service: PlayerLinkService): Promise<void> {
  const targetUser = ctx.interaction.options.getUser('user');
  const query = ctx.interaction.options.getString('query')?.trim();
  const isAdmin = canManageAdminLinks(ctx);

  // If neither user nor query is given, look up the caller's own link and refresh their cached handle.
  if (!targetUser && !query) {
    const handle = formatDiscordUserHandle(ctx.interaction.user);
    const refreshed = await service.refreshDiscordUsername(ctx.interaction.user.id, handle);
    const link = refreshed ?? (await service.findByDiscord(ctx.interaction.user.id));
    if (!link) {
      await ctx.reply(
        'Your Discord account is not linked to a PlayFab ID yet. Run `!link` in-game to get a verification code, then submit it with `/link verify`.',
      );
      return;
    }
    await ctx.reply({
      embeds: [buildAuditEmbed('Your Linked Identity', [link])],
    });
    return;
  }

  // Non-admins may only inspect themselves.
  if (!isAdmin && (!targetUser || targetUser.id !== ctx.interaction.user.id || query)) {
    await ctx.reply(
      'You do not have permission to look up other users. Run `/link lookup` with no arguments to view your own link.',
    );
    return;
  }

  if (targetUser) {
    const handle = formatDiscordUserHandle(targetUser);
    const refreshed = await service.refreshDiscordUsername(targetUser.id, handle);
    const link = refreshed ?? (await service.findByDiscord(targetUser.id));
    await ctx.reply({
      embeds: [buildAuditEmbed('Identity Lookup', link ? [link] : [])],
    });
    return;
  }

  // Query string: detect PlayFab ID vs Discord snowflake vs cached Discord username.
  if (isValidPlayFabId(query!)) {
    const link = await service.findByPlayFab(query!);
    await ctx.reply({
      embeds: [buildAuditEmbed('Identity Lookup', link ? [link] : [])],
    });
    return;
  }

  if (isValidDiscordId(query!)) {
    const link = await service.findByDiscord(query!);
    await ctx.reply({
      embeds: [buildAuditEmbed('Identity Lookup', link ? [link] : [])],
    });
    return;
  }

  const links = await service.findByDiscordUsername(query!);
  await ctx.reply({
    embeds: [buildAuditEmbed(`Identity Lookup: ${escapeMarkdown(query!)}`, links)],
  });
}

/**
 * Creates the `/link` slash command definition.
 *
 * Subcommands:
 * - `/link verify <code>` — self-service verification code redemption
 * - `/link bind <user> <playfab> [force]` — senior admin/owner direct onboarding bind
 * - `/link unlink [user] [playfab]` — self or senior admin/owner unlink
 * - `/link list [limit]` — senior admin/owner audit listing
 * - `/link lookup [user] [query]` — identity lookup by Discord user, PlayFab ID, Discord ID, or username
 */
export function createLinkCommand(options: LinkCommandOptions = {}): SlashCommand {
  const service = options.service ?? defaultPlayerLinkService;

  const builder = new SlashCommandBuilder()
    .setName('link')
    .setDescription('Link and audit PlayFab ↔ Discord admin identities')
    .addSubcommand((sub) =>
      sub
        .setName('verify')
        .setDescription('Complete linking by submitting your in-game verification code')
        .addStringOption((opt) =>
          opt
            .setName('code')
            .setDescription('Single-use verification code issued in-game (e.g. ABCD-EFGH)')
            .setRequired(true)
            .setMinLength(6)
            .setMaxLength(32),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('bind')
        .setDescription(
          'Senior admin: directly bind an onboarded admin PlayFab ID to a Discord user',
        )
        .addUserOption((opt) =>
          opt.setName('user').setDescription('Discord user to bind').setRequired(true),
        )
        .addStringOption((opt) =>
          opt
            .setName('playfab')
            .setDescription('14-16 character hexadecimal PlayFab ID')
            .setRequired(true)
            .setMinLength(14)
            .setMaxLength(16),
        )
        .addBooleanOption((opt) =>
          opt
            .setName('force')
            .setDescription('Replace any existing link on this PlayFab ID or Discord user'),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('unlink')
        .setDescription('Unlink your own identity or (senior admin) another user/PlayFab ID')
        .addUserOption((opt) => opt.setName('user').setDescription('Discord user to unlink'))
        .addStringOption((opt) =>
          opt
            .setName('playfab')
            .setDescription('14-16 character hexadecimal PlayFab ID to unlink')
            .setMinLength(14)
            .setMaxLength(16),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('list')
        .setDescription('Senior admin: list linked PlayFab ↔ Discord identities')
        .addIntegerOption((opt) =>
          opt
            .setName('limit')
            .setDescription(`Maximum entries to show (1-${MAX_LIST_LIMIT})`)
            .setMinValue(1)
            .setMaxValue(MAX_LIST_LIMIT),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('lookup')
        .setDescription(
          'Look up a linked identity by Discord user, PlayFab ID, or Discord username',
        )
        .addUserOption((opt) => opt.setName('user').setDescription('Discord user to inspect'))
        .addStringOption((opt) =>
          opt
            .setName('query')
            .setDescription('PlayFab ID, Discord ID, or cached Discord username')
            .setMaxLength(64),
        ),
    );

  return {
    data: builder.toJSON(),
    access: 'restricted',
    visibility: 'ephemeral',
    async execute(ctx) {
      const subcommand = ctx.interaction.options.getSubcommand(true);
      try {
        switch (subcommand) {
          case 'verify':
            await handleVerify(ctx, service);
            return;
          case 'bind':
            await handleBind(ctx, service);
            return;
          case 'unlink':
            await handleUnlink(ctx, service);
            return;
          case 'list':
            await handleList(ctx, service);
            return;
          case 'lookup':
            await handleLookup(ctx, service);
            return;
          default:
            await ctx.reply(`Unknown subcommand "${subcommand}".`);
        }
      } catch (error) {
        if (error instanceof LinkServiceError) {
          await ctx.reply(error.message);
          return;
        }
        throw error;
      }
    },
  };
}

export const linkCommand: SlashCommand = createLinkCommand();
