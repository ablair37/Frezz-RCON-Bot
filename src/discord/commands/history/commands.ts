import { SlashCommandBuilder, type InteractionEditReplyOptions } from 'discord.js';
import { isValidDiscordId, isValidPlayFabId } from '../../../db/index.js';
import {
  defaultAdminIdentityService,
  type AdminIdentityService,
} from '../../../features/identity/index.js';
import { formatAppealHistory } from '../../../features/appeals/history.js';
import type { AppealStore } from '../../../features/appeals/types.js';
import { escapeDiscordText } from '../../../features/moderation/report.js';
import { confirm } from '../../components/prompt.js';
import { pickPlayer, playerChoices, type PlayerRef } from '../../players.js';
import { resolveOwnerDiscordId } from '../owner/shared.js';
import type { CommandContext, SlashCommand } from '../types.js';
import { lookupBans, type BanLookupOptions } from './banned.js';
import {
  HistoryInputError,
  MAX_DELETE,
  MongoHistoryStore,
  parseRecordIds,
  type HistoryRecord,
  type HistoryStore,
  type HistorySubject,
} from './store.js';

export interface HistoryCommandOptions extends BanLookupOptions {
  players: (serverId: string) => readonly PlayerRef[];
  /** Ban appeals (#146) shown on a player's `/history`. */
  appeals?: Pick<AppealStore, 'listForPlayer'>;
  identities?: Pick<AdminIdentityService, 'resolveIdentity'>;
  store?: HistoryStore;
  pick?: typeof pickPlayer;
  confirm?: typeof confirm;
}

function safe(value: string): string {
  return escapeDiscordText(value).slice(0, 150);
}
function duration(record: HistoryRecord): string {
  if (!['ban', 'mute', 'globalban', 'globalmute'].includes(record.type)) return 'Not applicable';
  return record.durationMinutes === undefined
    ? 'Unknown'
    : record.durationMinutes === 0
      ? 'Permanent'
      : `${record.durationMinutes} minutes`;
}
export function formatHistoryRecord(record: HistoryRecord): string {
  return [
    `ID: ${record.id} | ${record.type} | ${record.date.toISOString()}`,
    `Player: ${safe(record.playerName ?? record.playFabId)} (${record.playFabId})`,
    `Server: ${safe(record.serverName ?? record.serverId)} | Source: ${record.admin.source}`,
    `Admin: ${safe(record.admin.name)} | Discord: ${record.admin.discordId ?? '-'} | PlayFab: ${record.admin.playFabId ?? '-'}`,
    `Duration: ${duration(record)} | Reason: ${safe(record.reason ?? 'None given')}`,
  ].join('\n');
}
function payload(
  content: string,
  records?: readonly HistoryRecord[],
  extra: readonly string[] = [],
): InteractionEditReplyOptions {
  const entries = [...(records ?? []).map(formatHistoryRecord), ...extra];
  return {
    content,
    components: [],
    allowedMentions: { parse: [] },
    attachments: [],
    ...(entries.length
      ? {
          files: [
            {
              attachment: Buffer.from(entries.join('\n\n')),
              name: 'punishment-history.txt',
            },
          ],
        }
      : {}),
  };
}
async function resolveSubject(
  ctx: CommandContext,
  options: HistoryCommandOptions,
  kind: string,
): Promise<HistorySubject | null> {
  const query = ctx.interaction.options.getString('player', true).trim();
  if (kind === 'admin') {
    const discord = /^<@!?(\d{17,20})>$/.exec(query)?.[1] ?? query;
    const identity = await (options.identities ?? defaultAdminIdentityService).resolveIdentity(
      isValidDiscordId(discord)
        ? { discordId: discord }
        : isValidPlayFabId(query)
          ? { playFabId: query.toUpperCase() }
          : { discordUsername: query.replace(/^@/, '') },
    );
    if (!identity || (!identity.playFabId && !identity.discordId)) {
      await ctx.reply(
        'No linked admin matched. Use an exact Discord/PlayFab ID or linked Discord username.',
      );
      return null;
    }
    return {
      kind: 'admin',
      name: identity.displayName,
      playFabId: identity.playFabId,
      discordId: identity.discordId,
    };
  }
  if (kind !== 'player') throw new HistoryInputError('Choose Player or Admin.');
  const players = [
    ...new Map(
      ctx.config.servers
        .flatMap((server) => options.players(server.id))
        .map((player) => [player.id, player]),
    ).values(),
  ];
  const picked = await (options.pick ?? pickPlayer)(ctx.interaction, query, players);
  if (picked.kind !== 'player' && picked.kind !== 'id') {
    await ctx.reply(
      picked.kind === 'notFound'
        ? 'No matching player. Use an exact PlayFab ID for an offline player.'
        : 'Cancelled or timed out. Nothing changed.',
    );
    return null;
  }
  return picked.kind === 'player'
    ? { kind: 'player', playFabId: picked.player.id.toUpperCase(), name: picked.player.name }
    : { kind: 'player', playFabId: picked.id, name: picked.id };
}

/** Bot-wide commands: router requires a role without a per-server scope. */
export function createHistoryCommands(options: HistoryCommandOptions): SlashCommand[] {
  const store = options.store ?? new MongoHistoryStore();
  return (['history', 'banned', 'deletehistory', 'deletepunishment'] as const).map((name) => {
    const deleting = name.startsWith('delete');
    const builder = new SlashCommandBuilder().setName(name).setDescription(
      {
        history: 'View combined player or admin punishment history',
        banned: 'Check a resolved player against every server ban list',
        deletehistory: 'Preview and delete punishment history (owner only)',
        deletepunishment: 'Preview and delete exact punishment IDs (owner only)',
      }[name],
    );
    if (name !== 'banned')
      builder.addStringOption((option) =>
        option
          .setName('type')
          .setDescription('History subject')
          .setRequired(true)
          .addChoices({ name: 'Player', value: 'player' }, { name: 'Admin', value: 'admin' }),
      );
    builder.addStringOption((option) =>
      option
        .setName('player')
        .setDescription('Player name/ID; admin Discord ID, mention or linked username')
        .setRequired(true)
        .setAutocomplete(true),
    );
    if (name === 'deletepunishment')
      builder.addStringOption((option) =>
        option
          .setName('punishment_ids')
          .setDescription('Exact record IDs separated by spaces, commas or |')
          .setRequired(true)
          .setMaxLength(2600),
      );
    if (name === 'history')
      builder.addIntegerOption((option) =>
        option
          .setName('page')
          .setDescription('Page number (10 records per page)')
          .setMinValue(1)
          .setMaxValue(10000),
      );
    if (deleting) builder.setDefaultMemberPermissions(0);
    return {
      data: builder.toJSON(),
      access: 'restricted',
      visibility: 'ephemeral',
      async execute(ctx) {
        try {
          if (deleting && ctx.interaction.user.id !== resolveOwnerDiscordId(ctx.config)) {
            await ctx.reply('Only the bot owner may delete punishment history.');
            return;
          }
          const requestedIds =
            name === 'deletepunishment'
              ? parseRecordIds(ctx.interaction.options.getString('punishment_ids', true))
              : undefined;
          const subject = await resolveSubject(
            ctx,
            options,
            name === 'banned' ? 'player' : ctx.interaction.options.getString('type', true),
          );
          if (!subject) return;
          if (name === 'banned') {
            const statuses = await lookupBans(
              subject.playFabId!,
              ctx.config.servers.map((server) => server.id),
              options,
            );
            const lines = statuses.map(
              (status) =>
                `${safe(status.serverId)}: ${status.state === 'unavailable' ? 'Unavailable (status unknown)' : status.state === 'not-banned' ? 'Not banned' : status.durationMinutes === 0 ? 'Banned permanently' : `Banned: ${status.durationMinutes} minutes`}`,
            );
            const content = `${safe(subject.name)} (${subject.playFabId})\n${lines.join('\n') || 'No servers configured.'}`;
            await ctx.reply(
              content.length <= 1900
                ? payload(content)
                : {
                    ...payload('Ban status report attached.'),
                    files: [{ attachment: Buffer.from(content), name: 'ban-status.txt' }],
                  },
            );
            return;
          }
          const page = name === 'history' ? (ctx.interaction.options.getInteger('page') ?? 1) : 1;
          if (!Number.isSafeInteger(page) || page < 1 || page > 10000)
            throw new HistoryInputError('Invalid page number.');
          const snapshot = await store.list(
            subject,
            (page - 1) * 10,
            deleting ? MAX_DELETE + 1 : 10,
            requestedIds,
          );
          let appeals: { summary: string[]; detail: string[] } = { summary: [], detail: [] };
          // An appeal needs a ban, so a player with no history has none to show. The lookup is
          // bounded so a slow appeals store never holds up the punishment history.
          if (
            name === 'history' &&
            subject.kind === 'player' &&
            options.appeals &&
            page === 1 &&
            snapshot.records.length
          ) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              appeals = formatAppealHistory(
                await Promise.race([
                  options.appeals.listForPlayer(subject.playFabId, 10),
                  new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Appeal lookup timed out')), 3000);
                  }),
                ]),
              );
            } catch (error) {
              ctx.logger.warn({ err: error }, 'Appeal history lookup failed');
              appeals = { summary: ['Appeals: unavailable right now.'], detail: [] };
            } finally {
              if (timer) clearTimeout(timer);
            }
          }
          const appealLines = appeals.detail.length
            ? `\nAppeals (latest ${appeals.summary.length}):\n${appeals.summary.join('\n')}`
            : appeals.summary.length
              ? `\n${appeals.summary.join('\n')}`
              : '';
          if (!snapshot.records.length) {
            await ctx.reply(payload('No matching punishment records. Nothing changed.'));
            return;
          }
          if (deleting && snapshot.total > MAX_DELETE) {
            await ctx.reply(
              payload(
                `More than ${MAX_DELETE} records match. Use /history and /deletepunishment to select at most ${MAX_DELETE} exact IDs per confirmation.`,
              ),
            );
            return;
          }
          if (requestedIds && snapshot.records.length !== requestedIds.length) {
            await ctx.reply(
              payload(
                'Some IDs do not belong to this resolved player/admin or no longer exist. Nothing deleted.',
              ),
            );
            return;
          }
          const summary = `${safe(subject.name)} — ${subject.kind} punishment history. ${snapshot.total} record(s).`;
          if (!deleting) {
            await ctx.reply(
              payload(
                `${summary} Page ${page} of ${Math.max(1, Math.ceil(snapshot.total / 10))}.\n${snapshot.records.map((record) => `${record.id} | ${record.type} | ${record.admin.source} | ${duration(record)}`).join('\n')}${appealLines}\nFull entries are attached.`.slice(
                  0,
                  1990,
                ),
                snapshot.records,
                appeals.detail,
              ),
            );
            return;
          }
          // Capture the exact preview before awaiting a user. New records cannot enter this set.
          const ids = snapshot.records.map((record) => record.id);
          await ctx.reply(
            payload(
              `${summary}\nReview the attached ${ids.length} records before confirming deletion.`,
              snapshot.records,
            ),
          );
          const answer = await (options.confirm ?? confirm)(ctx.interaction, {
            prompt: `Delete exactly ${ids.length} punishment record(s) for ${safe(subject.name)}? Review the attached preview. Active bans/mutes are not lifted.`,
            confirmLabel: 'Delete records',
          });
          if (answer !== 'confirmed') {
            await ctx.reply(payload('Cancelled or timed out. Nothing deleted.'));
            return;
          }
          const deleted = await store.deleteExact(subject, ids);
          ctx.logger.info(
            { command: name, discordId: ctx.interaction.user.id, subject, recordIds: ids, deleted },
            'Punishment history deletion',
          );
          await ctx.reply(
            payload(
              `Deleted ${deleted} of ${ids.length} previewed record(s).${deleted < ids.length ? ' Some records were already removed or changed.' : ''} Active bans/mutes are unchanged.`,
            ),
          );
        } catch (error) {
          ctx.logger.error({ err: error, command: name }, 'History command failed');
          await ctx.reply(
            payload(
              error instanceof HistoryInputError
                ? error.message
                : 'Unable to complete the history operation. Check history before retrying; details were logged.',
            ),
          );
        }
      },
      autocomplete: (ctx) =>
        ctx.interaction.options.getString('type') === 'admin'
          ? []
          : playerChoices(String(ctx.interaction.options.getFocused()), [
              ...new Map(
                ctx.servers
                  .flatMap((server) => options.players(server.id))
                  .map((player) => [player.id, player]),
              ).values(),
            ]),
    };
  });
}
