import { escapeMarkdown } from 'discord.js';
import type { KillstreakServerSnapshot } from './tracker.js';

export const DEFAULT_DISCORD_STREAK_LIMIT = 10;

/** Formats one server's top and current killstreaks for a Discord reply. */
export function formatServerKillstreaks(
  snapshot: KillstreakServerSnapshot,
  limit = DEFAULT_DISCORD_STREAK_LIMIT,
): string {
  const serverName = escapeMarkdown(snapshot.serverName);
  if (!snapshot.enabled) {
    return `Killstreaks are disabled on ${serverName}.`;
  }

  const lines: string[] = [`**${serverName}**`];
  if (snapshot.top) {
    const unit = snapshot.top.streak === 1 ? 'kill' : 'kills';
    lines.push(`Top streak: ${escapeMarkdown(snapshot.top.name)} — ${snapshot.top.streak} ${unit}`);
  } else {
    lines.push('Top streak: none this match.');
  }

  const active = snapshot.players
    .filter((player) => player.streak > 0)
    .slice(0, Math.max(0, limit));
  if (active.length === 0) {
    lines.push('No active killstreaks.');
  } else {
    lines.push('Current streaks:');
    active.forEach((player, index) => {
      const unit = player.streak === 1 ? 'kill' : 'kills';
      lines.push(`${index + 1}. ${escapeMarkdown(player.name)} — ${player.streak} ${unit}`);
    });
  }
  return lines.join('\n');
}

/** Formats every configured server for a Discord reply. */
export function formatAllKillstreaks(
  snapshots: readonly KillstreakServerSnapshot[],
  limit = DEFAULT_DISCORD_STREAK_LIMIT,
): string {
  if (snapshots.length === 0) {
    return 'No servers are configured for killstreaks.';
  }
  return snapshots.map((snapshot) => formatServerKillstreaks(snapshot, limit)).join('\n\n');
}
