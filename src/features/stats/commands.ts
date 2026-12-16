import { SlashCommandBuilder, type InteractionEditReplyOptions } from 'discord.js';
import { confirm } from '../../discord/components/prompt.js';
import { resolveOwnerDiscordId } from '../../discord/commands/owner/shared.js';
import type { CommandContext, SlashCommand } from '../../discord/commands/types.js';
import {
  defaultAdminIdentityService,
  type AdminAuditDimension,
  type AdminAuditQuery,
  type AdminIdentityService,
} from '../identity/index.js';
import { escapeDiscordText } from '../moderation/report.js';
import { renderStatsChart } from './chart.js';
import { normalizeStatsCommand, queryStats, StatsInputError } from './dataset.js';

export interface StatsCommandOptions {
  identities?: Pick<
    AdminIdentityService,
    'aggregateAdminAudit' | 'checkAdminActionDrift' | 'rebuildAdminActions'
  >;
  now?: () => Date;
  confirm?: typeof confirm;
}
function reply(content: string): InteractionEditReplyOptions {
  return { content, allowedMentions: { parse: [] }, components: [], attachments: [], embeds: [] };
}
function readQuery(ctx: CommandContext, now: Date): AdminAuditQuery {
  const selected = ctx.interaction.options.getString('server', true).trim();
  const serverId = ['ALL', 'GLOBAL'].includes(selected.toUpperCase())
    ? selected.toUpperCase()
    : selected;
  if (
    !['ALL', 'GLOBAL'].includes(serverId) &&
    !ctx.config.servers.some((server) => server.id === serverId)
  )
    throw new StatsInputError('Unknown server. Choose a configured ID, ALL or GLOBAL.');
  const days = ctx.interaction.options.getInteger('pastdays') ?? 14;
  if (!Number.isInteger(days) || days < 1 || days > 366 || !Number.isFinite(now.getTime()))
    throw new StatsInputError('Choose 1-366 UTC calendar days.');
  const to = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59, 999),
  );
  const from = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (days - 1) * 86_400_000,
  );
  const admin = ctx.interaction.options.getString('admin')?.trim();
  return {
    serverId,
    from,
    to,
    ...(admin ? { admin: /^<@!?(\d{17,20})>$/.exec(admin)?.[1] ?? admin } : {}),
  };
}

/** Bot-wide grant required by the router; scoped roles cannot request ALL/GLOBAL reports. */
export function createAdminActionsCommand(options: StatsCommandOptions = {}): SlashCommand {
  const identities = options.identities ?? defaultAdminIdentityService;
  let rebuilding = false;
  const data = new SlashCommandBuilder()
    .setName('adminactions')
    .setDescription('Chart canonical admin activity or verify its aggregate counts')
    .addStringOption((option) =>
      option
        .setName('server')
        .setDescription('Configured server ID, ALL or GLOBAL')
        .setRequired(true)
        .setAutocomplete(true),
    )
    .addStringOption((option) =>
      option
        .setName('command')
        .setDescription('Exact command name, or all (default)')
        .setMaxLength(64),
    )
    .addIntegerOption((option) =>
      option
        .setName('pastdays')
        .setDescription('UTC calendar days including today (default 14)')
        .setMinValue(1)
        .setMaxValue(366),
    )
    .addStringOption((option) =>
      option
        .setName('admin')
        .setDescription('Optional PlayFab ID, Discord ID/mention or linked username')
        .setMaxLength(100),
    )
    .addStringOption((option) =>
      option
        .setName('group')
        .setDescription('Chart grouping')
        .addChoices(
          ...(['admin', 'server', 'command', 'date'] as const).map((value) => ({
            name: value,
            value,
          })),
        ),
    )
    .addStringOption((option) =>
      option
        .setName('action')
        .setDescription('Chart, check aggregates, or rebuild (owner only)')
        .addChoices(
          { name: 'Chart', value: 'chart' },
          { name: 'Check counts', value: 'check' },
          { name: 'Rebuild counts', value: 'rebuild' },
        ),
    )
    .toJSON();
  return {
    data,
    access: 'restricted',
    visibility: 'ephemeral',
    autocomplete: (ctx) => {
      const query = String(ctx.interaction.options.getFocused()).toLowerCase();
      return [
        { name: 'All servers', value: 'ALL' },
        { name: 'Global actions', value: 'GLOBAL' },
        ...ctx.servers.map((server) => ({ name: server.name, value: server.id })),
      ]
        .filter((choice) => `${choice.name} ${choice.value}`.toLowerCase().includes(query))
        .slice(0, 25);
    },
    async execute(ctx) {
      let ownsRebuild = false;
      try {
        const action = ctx.interaction.options.getString('action') ?? 'chart';
        if (!['chart', 'check', 'rebuild'].includes(action))
          throw new StatsInputError('Unknown statistics action.');
        if (action === 'rebuild') {
          if (ctx.interaction.user.id !== resolveOwnerDiscordId(ctx.config)) {
            await ctx.reply(reply('Only the bot owner may rebuild admin action counts.'));
            return;
          }
          if (rebuilding) {
            await ctx.reply(
              reply('A rebuild is already being reviewed or running. Try again after it finishes.'),
            );
            return;
          }
          rebuilding = true;
          ownsRebuild = true;
        }
        const query = readQuery(ctx, options.now?.() ?? new Date());
        const command = normalizeStatsCommand(
          ctx.interaction.options.getString('command') ?? 'all',
        );
        if (action !== 'chart' && command !== 'all')
          throw new StatsInputError(
            'Check/rebuild reconciles all commands in the selected scope. Set command to all.',
          );
        if (action === 'check') {
          const drift = await identities.checkAdminActionDrift(query);
          await ctx.reply({
            ...reply(
              `Checked ${drift.checked} aggregate bucket(s). ${drift.drift.length} differ from canonical records. No data changed.`,
            ),
            files: [
              {
                attachment: Buffer.from(JSON.stringify(drift, null, 2)),
                name: 'admin-action-drift.json',
              },
            ],
          });
          return;
        }
        if (action === 'rebuild') {
          const preview = await identities.rebuildAdminActions({ ...query, dryRun: true });
          const scope = `${escapeDiscordText(query.serverId ?? 'ALL')}, ${String(query.from instanceof Date ? query.from.toISOString().slice(0, 10) : query.from)} to ${String(query.to instanceof Date ? query.to.toISOString().slice(0, 10) : query.to)}`;
          await ctx.reply({
            ...reply(
              `Rebuild preview for ${scope}: ${preview.existingActionRows} existing row(s), ${preview.finalActionRows} expected row(s), ${preview.preservedNonPunishment} non-punishment bucket(s) preserved.`,
            ),
            files: [
              {
                attachment: Buffer.from(JSON.stringify(preview, null, 2)),
                name: 'admin-action-rebuild-preview.json',
              },
            ],
          });
          const answer = await (options.confirm ?? confirm)(ctx.interaction, {
            prompt: `Rebuild admin action counts for ${scope}? This reconciles all commands in the displayed scope from current records. Review the attached preview.`,
            confirmLabel: 'Rebuild counts',
          });
          if (answer !== 'confirmed') {
            await ctx.reply(reply('Cancelled or timed out. No counts rebuilt.'));
            return;
          }
          const result = await identities.rebuildAdminActions({ ...query, dryRun: false });
          ctx.logger.info(
            {
              discordId: ctx.interaction.user.id,
              query,
              deleted: result.deleted,
              inserted: result.inserted,
            },
            'Admin action counts rebuilt',
          );
          await ctx.reply(
            reply(
              `Rebuilt ${result.finalActionRows} row(s) from ${result.punishmentRecords} punishment record(s); preserved ${result.preservedNonPunishment} non-punishment bucket(s).`,
            ),
          );
          return;
        }
        const dimension = (ctx.interaction.options.getString('group') ??
          'admin') as AdminAuditDimension;
        const dataset = await queryStats(identities, query, command, dimension);
        if (dataset.total === 0) {
          await ctx.reply(reply('No matching admin actions in this scope and date range.'));
          return;
        }
        const png = await renderStatsChart(dataset);
        const legend = dataset.chartRows
          .map(
            (row, index) =>
              `${index + 1}. ${escapeDiscordText(row.label).slice(0, 80)} — ${row.count}`,
          )
          .join('\n');
        await ctx.reply({
          ...reply(
            `${dataset.total} canonical action(s). Exact command: ${command}. Server: ${escapeDiscordText(query.serverId ?? 'ALL')}.\nUTC: ${(query.from as Date).toISOString().slice(0, 10)} to ${(query.to as Date).toISOString().slice(0, 10)}. Full dataset attached.`,
          ),
          embeds: [
            {
              title: `Admin actions by ${dimension}`,
              description: legend,
              image: { url: 'attachment://admin-actions.png' },
            },
          ],
          files: [
            { attachment: png, name: 'admin-actions.png' },
            {
              attachment: Buffer.from(JSON.stringify(dataset, null, 2)),
              name: 'admin-actions.json',
            },
          ],
        });
      } catch (error) {
        ctx.logger.error({ err: error }, 'Admin statistics command failed');
        await ctx.reply(
          reply(
            error instanceof StatsInputError
              ? error.message
              : 'Unable to complete the statistics operation. Details were logged; check the counts before retrying a rebuild.',
          ),
        );
      } finally {
        if (ownsRebuild) rebuilding = false;
      }
    },
  };
}

export const adminActionsCommand = createAdminActionsCommand();
