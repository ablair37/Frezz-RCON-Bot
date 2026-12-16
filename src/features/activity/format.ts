import { escapeDiscordText } from '../chatlog/format.js';
import type { BanHistory, BanHistoryEntry } from './types.js';

const MAX_NAME_CHARS = 64;
const MAX_REASON_CHARS = 120;

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function safeName(name: string): string {
  const escaped = escapeDiscordText(clip(name.trim(), MAX_NAME_CHARS));
  return escaped || '(no name)';
}

function safeId(playFabId: string): string {
  return escapeDiscordText(playFabId);
}

/** Formats a duration in minutes as `permanent`, `45m`, `3h 5m`, `2d 4h`. */
export function formatBanDuration(minutes: number | null): string {
  if (minutes === null) return 'unknown length';
  if (minutes === 0) return 'permanent';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/** Formats elapsed milliseconds as `<1m`, `12m`, `1h 5m`. */
export function formatSession(ms: number): string {
  const totalMinutes = Math.floor(Math.max(0, ms) / 60_000);
  if (totalMinutes < 1) return '<1m';
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function formatEntry(entry: BanHistoryEntry): string {
  const date = entry.date.toISOString().slice(0, 10);
  const scope = entry.type === 'globalban' ? 'global ban' : 'ban';
  const where = entry.serverName ? ` on ${escapeDiscordText(entry.serverName)}` : '';
  const reason = entry.reason ? `: ${escapeDiscordText(clip(entry.reason, MAX_REASON_CHARS))}` : '';
  return `${date} ${scope}, ${formatBanDuration(entry.durationMinutes)}${where}${reason}`;
}

function historyLines(history: BanHistory | null): string[] {
  if (history === null) return ['Ban history: unavailable (lookup failed)'];
  if (history.totalBans === 0) return ['Ban history: none'];
  const noun = history.totalBans === 1 ? 'ban' : 'bans';
  const lines = [`Ban history: ${history.totalBans} ${noun}`];
  for (const entry of history.recent) {
    lines.push(`- ${formatEntry(entry)}`);
  }
  return lines;
}

export interface JoinFormatInput {
  serverName: string;
  playerName: string;
  playFabId: string;
  history: BanHistory | null;
}

export function formatJoin(input: JoinFormatInput): string {
  return [
    `**Joined** ${escapeDiscordText(input.serverName)}: ${safeName(input.playerName)} (\`${safeId(input.playFabId)}\`)`,
    ...historyLines(input.history),
  ].join('\n');
}

export interface LeaveFormatInput {
  serverName: string;
  playerName: string;
  playFabId: string;
  /** Time online in ms, or `null` when the join time is unknown. */
  sessionMs: number | null;
}

export function formatLeave(input: LeaveFormatInput): string {
  const session = input.sessionMs === null ? '' : ` after ${formatSession(input.sessionMs)}`;
  return `**Left** ${escapeDiscordText(input.serverName)}: ${safeName(input.playerName)} (\`${safeId(input.playFabId)}\`)${session}`;
}

export function formatWantedJoin(input: JoinFormatInput): string {
  return [
    `**Wanted player joined** ${escapeDiscordText(input.serverName)}: ${safeName(input.playerName)} (\`${safeId(input.playFabId)}\`)`,
    ...historyLines(input.history),
  ].join('\n');
}

export function formatWantedLeave(input: LeaveFormatInput): string {
  const session = input.sessionMs === null ? '' : ` after ${formatSession(input.sessionMs)}`;
  return `**Wanted player left** ${escapeDiscordText(input.serverName)}: ${safeName(input.playerName)} (\`${safeId(input.playFabId)}\`)${session}`;
}
