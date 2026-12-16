import { AdminActionModel } from '../../db/index.js';
import { escapeWarnText as escapeDiscordText } from './text.js';
import type { PunishmentService } from '../moderation/service.js';
import { adminKeyFor, utcDateKey } from '../moderation/validation.js';
import { formatWarnResult } from './service.js';
import type { WarnEvent } from './types.js';

export interface WarnReportPayload {
  content: string;
  allowed_mentions: { parse: [] };
}
export interface WarnReporterOptions {
  punishments: Pick<PunishmentService, 'recordPunishment'>;
  /** Deliver once to the originating server's configured warns channel/webhook. */
  post: (serverId: string, payload: WarnReportPayload) => Promise<void>;
  /** Optional persistence override for tests; defaults to the AdminAction Mongo model. */
  recordAdjustment?: (event: WarnEvent) => Promise<void>;
}

async function recordAdjustment(event: WarnEvent): Promise<void> {
  const { admin, result } = event;
  await AdminActionModel.updateOne(
    {
      serverId: event.serverId,
      adminKey: adminKeyFor(admin),
      command: result.operation,
      date: utcDateKey(event.date),
    },
    {
      $inc: { count: 1 },
      $set: {
        adminName: admin.name,
        source: admin.source,
        ...(admin.playFabId ? { playFabId: admin.playFabId } : {}),
        ...(admin.discordId ? { discordId: admin.discordId } : {}),
        lastTimestamp: event.date,
        lastSuccess: true,
        lastCommand: `${result.operation} ${event.playerId}: ${result.previousCount} -> ${result.count}`,
      },
    },
    { upsert: true, runValidators: true },
  );
}

/** Preserve warn history across counter resets and report each change exactly once. */
export function createWarnReporter(
  options: WarnReporterOptions,
): (event: WarnEvent) => Promise<void> {
  return async (event) => {
    if (event.result.operation === 'unwarn' && event.result.previousCount === event.result.count)
      return;
    if (event.result.operation === 'warn') {
      await options.punishments.recordPunishment({
        playerId: event.playerId,
        playerName: event.playerName,
        serverId: event.serverId,
        type: 'warn',
        admin: event.admin,
        reason: event.reason,
        date: event.date,
        idempotencyKey: `warn-history:${event.eventId}`,
        suppressReport: true,
      });
    } else await (options.recordAdjustment ?? recordAdjustment)(event);
    const content = [
      `${escapeDiscordText(event.admin.name)}: ${event.result.operation} ${escapeDiscordText(event.playerName)} (${event.playerId})`,
      formatWarnResult(event.result),
      ...(event.reason ? [`Reason: ${escapeDiscordText(event.reason)}`] : []),
    ]
      .join('\n')
      .slice(0, 1900)
      .replace(/\\+$/, '');
    await options.post(event.serverId, { content, allowed_mentions: { parse: [] } });
  };
}
