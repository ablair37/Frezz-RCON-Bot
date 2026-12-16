import { escapeDiscordText } from '../moderation/report.js';
import type { Appeal } from './types.js';

const safe = (value: string, max = 150) => escapeDiscordText(value).slice(0, max);

/** Summary line per appeal for `/history`, and the full entries for its attachment. */
export function formatAppealHistory(appeals: readonly Appeal[]): {
  summary: string[];
  detail: string[];
} {
  const summary = appeals.map(
    (appeal) =>
      `Appeal ${appeal.id.slice(0, 8)} | ${appeal.status} | ban ${appeal.banId} (${safe(appeal.banServerId, 40)}) | ${new Date(appeal.date).toISOString()}`,
  );
  const detail = appeals.map((appeal) =>
    [
      `Appeal: ${appeal.id} | ${appeal.status} | opened ${new Date(appeal.date).toISOString()}`,
      `Ban: ${appeal.banId} | ${appeal.banType} | ${safe(appeal.banServerId, 40)}`,
      `Opened by Discord ${appeal.openerId} (${safe(appeal.openerName)}) | linked to player: ${appeal.openerLinked ? 'yes' : 'no'}`,
      `Reason: ${safe(appeal.reason, 1000)}`,
      `Reviewer: ${appeal.reviewerName ? `${safe(appeal.reviewerName)} (${appeal.reviewerId ?? '-'})` : '-'} | Outcome: ${safe(appeal.outcome ?? '-', 300)}`,
      ...(appeal.denialReason ? [`Denial reason: ${safe(appeal.denialReason, 1000)}`] : []),
      `History: ${appeal.history
        .map(
          (entry) =>
            `${new Date(entry.at).toISOString()} ${entry.status}${entry.actorId ? ` by ${entry.actorId}` : ''}`,
        )
        .join('; ')}`,
    ].join('\n'),
  );
  return { summary, detail };
}
