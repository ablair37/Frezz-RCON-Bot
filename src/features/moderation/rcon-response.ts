/**
 * Shared classifier for RCON replies to moderation commands (ban/mute/unban/unmute).
 *
 * The rule is "explicit success only": the audited old bot checked each punishment reply for
 * "processed successfully" (docs/audit/03-core-systems-data-config.md, ban and mute flow).
 * Empty replies, error/rejection wording (a superset of the admin and admin-guard checks in
 * `src/features/admins/service.ts` and `src/features/adminguard/admin-guard.ts`), and any reply
 * without that confirmation are treated as "not applied", so a rejected command can never be
 * reported as applied or produce an audit row.
 */

const PUNISHMENT_FAILURE_RE =
  /\b(unknown\s+command|invalid|failed|failure|error|denied|not\s+permitted|permission|forbidden|unauthori[sz]ed|not\s+authori[sz]ed|not\s+connected|not\s+authenticated|cannot|can't|could\s+not|unable|refused|rejected|not\s+found|no\s+such|no\s+player|not\s+an?\s+admin|not\s+banned|not\s+muted|already)\b/i;

const PUNISHMENT_SUCCESS_RE = /\bprocessed\s+successfully\b/i;

function clean(response: string): string {
  return response.replace(/\0+$/g, '').trim();
}

/** True only for a non-empty reply that explicitly confirms success and reports no error. */
export function isPunishmentSuccessResponse(response: string): boolean {
  const trimmed = clean(response);
  if (!trimmed) return false;
  if (PUNISHMENT_FAILURE_RE.test(trimmed)) return false;
  return PUNISHMENT_SUCCESS_RE.test(trimmed);
}

/** True when a reply does not confirm the punishment (empty, rejected or unconfirmed). */
export function isPunishmentFailureResponse(response: string): boolean {
  return !isPunishmentSuccessResponse(response);
}
