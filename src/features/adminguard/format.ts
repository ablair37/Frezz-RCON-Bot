import type { AdminGuardAlert } from './types.js';

const SNOWFLAKE_RE = /^\d{17,20}$/;

/** Escapes Discord markdown and neutralises `@` so player-supplied names/reasons cannot ping or format. */
export function escapeDiscordText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/([`*_~|>])/g, '\\$1')
    .replace(/@/g, '@\u200B');
}

/** Builds safe role mention tokens from validated Discord snowflakes. */
export function buildRoleMentions(roleIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const mentions: string[] = [];
  for (const id of roleIds) {
    if (!SNOWFLAKE_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    mentions.push(`<@&${id}>`);
  }
  return mentions;
}

function describeRollback(alert: AdminGuardAlert): string {
  const rollback = alert.rollback;
  if (rollback.succeeded) {
    return `Rollback succeeded: ${rollback.commands.join(', ')}`;
  }
  if (rollback.errors.length > 0) {
    return `Rollback failed: ${rollback.errors.map(escapeDiscordText).join('; ')}`;
  }
  if (rollback.skippedReason) {
    return `Rollback skipped (${rollback.skippedReason})`;
  }
  return rollback.enabled ? 'Rollback not attempted' : 'Rollback disabled';
}

/** Formats an alert as a Discord-safe message with role pings and escaped user text. */
export function formatAdminGuardAlert(alert: AdminGuardAlert): string {
  const lines: string[] = [];
  if (alert.mentions.length > 0) {
    lines.push(alert.mentions.join(' '));
  }

  const server = escapeDiscordText(alert.serverName);
  if (alert.kind === 'admin_list_stale') {
    lines.push(
      `[Admin guard] Admin list is stale/untrusted on ${server}: admin-dependent protections (AdminGuard, whitelist kicks, AutoMod bypass, in-game admin commands) are degraded until adminlist recovers.`,
    );
    if (alert.reason) {
      lines.push(`Details: ${escapeDiscordText(alert.reason)}`);
    }
    lines.push(`At ${alert.timestamp}.`);
    return lines.join('\n');
  }
  if (alert.kind === 'admin_list_recovered') {
    lines.push(
      `[Admin guard] Admin list recovered on ${server}: live admin checks are active again.`,
    );
    if (alert.reason) {
      lines.push(`Details: ${escapeDiscordText(alert.reason)}`);
    }
    lines.push(`At ${alert.timestamp}.`);
    return lines.join('\n');
  }

  const admin = alert.adminName
    ? `${escapeDiscordText(alert.adminName)} (${escapeDiscordText(alert.adminId)})`
    : escapeDiscordText(alert.adminId);

  if (alert.kind === 'unauthorized_admin_add') {
    lines.push(`[Admin guard] Unauthorized admin ADD on ${server}: ${admin}`);
  } else if (alert.kind === 'unauthorized_admin_remove') {
    lines.push(`[Admin guard] Undue admin REMOVE on ${server}: ${admin}`);
  } else {
    const target = alert.targetName
      ? `${escapeDiscordText(alert.targetId ?? '')} (${escapeDiscordText(alert.targetName)})`
      : escapeDiscordText(alert.targetId ?? '');
    const details: string[] = [];
    if (alert.durationMinutes !== null) {
      details.push(alert.durationMinutes === 0 ? 'permanent' : `${alert.durationMinutes}m`);
    }
    if (alert.reason) {
      details.push(`reason "${escapeDiscordText(alert.reason)}"`);
    }
    lines.push(
      `[Admin guard] Unauthorized punishment on ${server}: non-admin ${admin} issued ${alert.action} on ${target}` +
        (details.length > 0 ? ` (${details.join(', ')})` : ''),
    );
  }

  lines.push(`At ${alert.timestamp}. ${describeRollback(alert)}`);
  return lines.join('\n');
}
