import { UTC_DATE_KEY_REGEX } from '../../db/index.js';
import { nextUtcMidnight } from './activity.js';
import type { AdminActivityRecord, AdminRosterRecord } from './types.js';
import { AdminFeatureError } from './validation.js';

export interface PlaytimeReportOptions {
  fromDate: string;
  toDate: string;
  serverId?: string;
  /** Used to count currently open sessions up to `now` within their UTC day. */
  now?: Date;
  /** Optional roster enrichment so admins show their separately stored Discord identity. */
  roster?: readonly AdminRosterRecord[];
}

export interface PlaytimeTotals {
  totalSeconds: number;
  totalMinutes: number;
  totalHours: number;
}

export interface PlaytimeServerBreakdown extends PlaytimeTotals {
  serverId: string;
}

export interface PlaytimeAdminSummary extends PlaytimeTotals {
  playFabId: string;
  adminName: string;
  discordId?: string;
  discordUsername?: string;
  perServer: PlaytimeServerBreakdown[];
}

export interface PlaytimeReport extends PlaytimeTotals {
  fromDate: string;
  toDate: string;
  serverId?: string;
  admins: PlaytimeAdminSummary[];
  byServer: PlaytimeServerBreakdown[];
}

function totalsFromSeconds(totalSeconds: number): PlaytimeTotals {
  return {
    totalSeconds,
    totalMinutes: Math.round((totalSeconds / 60) * 100) / 100,
    totalHours: Math.round((totalSeconds / 3600) * 100) / 100,
  };
}

function effectiveDurationSeconds(record: AdminActivityRecord, nowMs: number | undefined): number {
  if (record.endedAt !== undefined || nowMs === undefined) {
    return Math.max(0, record.durationSeconds);
  }
  const dayEnd = nextUtcMidnight(record.startedAt).getTime();
  const cappedEnd = Math.min(nowMs, dayEnd);
  const elapsed = Math.floor(Math.max(0, cappedEnd - record.startedAt.getTime()) / 1000);
  return Math.max(0, record.durationSeconds, elapsed);
}

interface AdminAccumulator {
  playFabId: string;
  adminName: string;
  latestStartedAt: number;
  totalSeconds: number;
  perServer: Map<string, number>;
}

/**
 * Aggregates AdminActivity day buckets into per-admin, per-server and overall totals.
 * Dates are inclusive UTC YYYY-MM-DD keys; open sessions count up to `now`.
 */
export function aggregatePlaytime(
  records: readonly AdminActivityRecord[],
  options: PlaytimeReportOptions,
): PlaytimeReport {
  if (
    !UTC_DATE_KEY_REGEX.test(options.fromDate) ||
    !UTC_DATE_KEY_REGEX.test(options.toDate) ||
    options.fromDate > options.toDate
  ) {
    throw new AdminFeatureError(
      'INVALID_DATE_RANGE',
      'fromDate/toDate must be YYYY-MM-DD UTC keys with fromDate <= toDate',
    );
  }

  const nowMs = options.now?.getTime();
  const admins = new Map<string, AdminAccumulator>();
  const serverTotals = new Map<string, number>();
  let totalSeconds = 0;

  for (const record of records) {
    if (record.date < options.fromDate || record.date > options.toDate) continue;
    if (options.serverId !== undefined && record.serverId !== options.serverId) continue;
    const playFabId = record.playFabId.toUpperCase();
    const seconds = effectiveDurationSeconds(record, nowMs);
    totalSeconds += seconds;
    serverTotals.set(record.serverId, (serverTotals.get(record.serverId) ?? 0) + seconds);

    let acc = admins.get(playFabId);
    if (!acc) {
      acc = {
        playFabId,
        adminName: record.adminName,
        latestStartedAt: record.startedAt.getTime(),
        totalSeconds: 0,
        perServer: new Map(),
      };
      admins.set(playFabId, acc);
    }
    if (record.startedAt.getTime() >= acc.latestStartedAt) {
      acc.adminName = record.adminName;
      acc.latestStartedAt = record.startedAt.getTime();
    }
    acc.totalSeconds += seconds;
    acc.perServer.set(record.serverId, (acc.perServer.get(record.serverId) ?? 0) + seconds);
  }

  const rosterByPlayFab = new Map<string, AdminRosterRecord[]>();
  for (const entry of options.roster ?? []) {
    const key = entry.playFabId.toUpperCase();
    const list = rosterByPlayFab.get(key) ?? [];
    list.push(entry);
    rosterByPlayFab.set(key, list);
  }

  const adminSummaries: PlaytimeAdminSummary[] = [...admins.values()]
    .map((acc) => {
      const rosterEntries = [...(rosterByPlayFab.get(acc.playFabId) ?? [])].sort((a, b) => {
        const aMatches = a.serverId === options.serverId ? 1 : 0;
        const bMatches = b.serverId === options.serverId ? 1 : 0;
        if (aMatches !== bMatches) return bMatches - aMatches;
        if (a.updatedAt.getTime() !== b.updatedAt.getTime()) {
          return b.updatedAt.getTime() - a.updatedAt.getTime();
        }
        return a.serverId.localeCompare(b.serverId);
      });
      const discordEntry = rosterEntries.find((entry) => entry.discordId !== undefined);
      const displayEntry =
        discordEntry ?? rosterEntries.find((entry) => entry.discordUsername !== undefined);
      const adminName = rosterEntries.find((entry) => entry.adminName)?.adminName ?? acc.adminName;
      return {
        playFabId: acc.playFabId,
        adminName,
        ...(displayEntry?.discordId !== undefined ? { discordId: displayEntry.discordId } : {}),
        ...(displayEntry?.discordUsername !== undefined
          ? { discordUsername: displayEntry.discordUsername }
          : {}),
        ...totalsFromSeconds(acc.totalSeconds),
        perServer: [...acc.perServer.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([serverId, seconds]) => ({ serverId, ...totalsFromSeconds(seconds) })),
      };
    })
    .sort((a, b) => b.totalSeconds - a.totalSeconds || a.playFabId.localeCompare(b.playFabId));

  const byServer: PlaytimeServerBreakdown[] = [...serverTotals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([serverId, seconds]) => ({ serverId, ...totalsFromSeconds(seconds) }));

  return {
    fromDate: options.fromDate,
    toDate: options.toDate,
    ...(options.serverId !== undefined ? { serverId: options.serverId } : {}),
    ...totalsFromSeconds(totalSeconds),
    admins: adminSummaries,
    byServer,
  };
}
