import { escapeMarkdown, SlashCommandBuilder } from 'discord.js';
import {
  AdminPlaytimeReporter,
  startOfUtcDay,
  utcDateKey,
  type PlaytimeReport,
} from '../../features/admins/index.js';
import { getDefaultAdminService, type AdminReportServiceLike } from './admin-shared.js';
import { addServerOption } from './registry.js';
import type { CommandContext, SlashCommand } from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PAST_DAYS = 30;
const MIN_PAST_DAYS = 1;
const MAX_PAST_DAYS = 365;

export interface AdminsCommandOptions {
  reporter?: AdminReportServiceLike;
  /** Optional report service; falls back to the configured shared AdminService. */
  service?: AdminReportServiceLike;
  now?: () => Date;
}

export function formatPlaytime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${safe}s`;
}

function formatReport(serverName: string, report: PlaytimeReport): string {
  const header = `**Admin playtime — ${escapeMarkdown(serverName)}**\nPeriod: ${report.fromDate} to ${report.toDate} UTC`;
  if (report.admins.length === 0) {
    return `${header}\nNo admin playtime recorded in this period.`;
  }
  const lines = report.admins.map((admin) => {
    const parts = [`• ${escapeMarkdown(admin.adminName)} — \`${admin.playFabId}\``];
    if (admin.discordId !== undefined) {
      const handle =
        admin.discordUsername !== undefined
          ? `<@${admin.discordId}> (${escapeMarkdown(admin.discordUsername)})`
          : `<@${admin.discordId}>`;
      parts.push(handle);
    } else if (admin.discordUsername !== undefined) {
      parts.push(escapeMarkdown(admin.discordUsername));
    }
    parts.push(`${formatPlaytime(admin.totalSeconds)} (${admin.totalMinutes} min)`);
    return parts.join(' • ');
  });
  lines.push(
    `**Server total:** ${formatPlaytime(report.totalSeconds)} (${report.totalMinutes} min, ${report.totalHours} h)`,
  );
  const content = `${header}\n${lines.join('\n')}`;
  return content.length > 1950 ? `${content.slice(0, 1949)}…` : content;
}

/**
 * `/admins server:<id> [pastdays:<n>]` — playtime report for one server over the last N UTC days.
 * Ephemeral by default; requires a configured role that grants the `admins` command.
 */
export function createAdminsCommand(options: AdminsCommandOptions = {}): SlashCommand {
  const nowFn = options.now ?? (() => new Date());
  let fallbackReporter: AdminReportServiceLike | undefined;

  const builder = new SlashCommandBuilder()
    .setName('admins')
    .setDescription('Show admin roster playtime for a server')
    .addIntegerOption((option) =>
      option
        .setName('pastdays')
        .setDescription('Days to include (1-365, default 30)')
        .setMinValue(MIN_PAST_DAYS)
        .setMaxValue(MAX_PAST_DAYS)
        .setRequired(false),
    );
  addServerOption(builder);

  return {
    data: builder.toJSON(),
    access: 'restricted',
    serverOption: true,
    async execute(ctx: CommandContext) {
      const server = ctx.server;
      if (!server) {
        await ctx.reply('Unknown server. Pick one from the list.');
        return;
      }
      const pastDays = ctx.interaction.options.getInteger('pastdays') ?? DEFAULT_PAST_DAYS;
      if (!Number.isInteger(pastDays) || pastDays < MIN_PAST_DAYS || pastDays > MAX_PAST_DAYS) {
        await ctx.reply(`pastdays must be between ${MIN_PAST_DAYS} and ${MAX_PAST_DAYS}.`);
        return;
      }

      const now = nowFn();
      const todayStart = startOfUtcDay(now);
      const fromDate = utcDateKey(new Date(todayStart.getTime() - (pastDays - 1) * DAY_MS));
      const toDate = utcDateKey(now);

      const reportService: AdminReportServiceLike =
        options.reporter ??
        options.service ??
        getDefaultAdminService() ??
        (fallbackReporter ??= new AdminPlaytimeReporter({ now: nowFn }));
      const report = await reportService.getPlaytimeReport({
        fromDate,
        toDate,
        serverId: server.id,
        now,
      });
      await ctx.reply(formatReport(server.name, report));
    },
  };
}

export const adminsCommand: SlashCommand = createAdminsCommand();
