import { PunishmentModel } from '../../db/index.js';
import type { BanHistory, BanHistoryEntry, BanHistoryProvider } from './types.js';

const BAN_TYPES = ['ban', 'globalban'] as const;
const DEFAULT_RECENT_LIMIT = 3;

interface BanRow {
  type: string;
  date: Date;
  durationMinutes?: number | null;
  reason?: string | null;
  serverName?: string | null;
}

/** The slice of a mongoose model the provider needs (lets tests pass a fake). */
export interface BanQueryModel {
  countDocuments(filter: Record<string, unknown>): { exec(): Promise<number> };
  find(filter: Record<string, unknown>): {
    sort(sort: Record<string, 1 | -1>): {
      limit(n: number): { lean(): { exec(): Promise<BanRow[]> } };
    };
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toEntry(row: BanRow): BanHistoryEntry {
  return {
    type: row.type === 'globalban' ? 'globalban' : 'ban',
    date: row.date,
    durationMinutes: typeof row.durationMinutes === 'number' ? row.durationMinutes : null,
    reason: row.reason ?? null,
    serverName: row.serverName ?? null,
  };
}

/**
 * Ban history from the `punishments` collection: count of `ban` + `globalban` records and the
 * newest few. Uses the `{ playFabId, type, date }` index. Nothing is cached, so a failed lookup
 * is simply retried on the player's next join.
 */
export function createMongoBanHistoryProvider(
  model: BanQueryModel = PunishmentModel,
  recentLimit = DEFAULT_RECENT_LIMIT,
): BanHistoryProvider {
  return async (playFabId: string): Promise<BanHistory> => {
    // Case-insensitive: legacy imported rows keep their original PlayFab ID casing.
    const filter = {
      playFabId: { $regex: `^${escapeRegex(playFabId.trim())}$`, $options: 'i' },
      type: { $in: BAN_TYPES },
    };
    const [totalBans, rows] = await Promise.all([
      model.countDocuments(filter).exec(),
      model.find(filter).sort({ date: -1 }).limit(recentLimit).lean().exec(),
    ]);
    return { totalBans, recent: rows.map(toEntry) };
  };
}
