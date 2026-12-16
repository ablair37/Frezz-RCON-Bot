import { WarnModel, type Warn } from '../../db/index.js';
import type { WarnStore } from './types.js';

export class MongoWarnStore implements WarnStore {
  async countActive(playerId: string, now: Date): Promise<number> {
    const rows = await WarnModel.aggregate<{ total: number }>([
      { $match: { playFabId: playerId, expiresAt: { $gt: now } } },
      { $group: { _id: null, total: { $sum: '$count' } } },
    ]);
    return rows[0]?.total ?? 0;
  }
  async add(warn: Warn): Promise<void> {
    await WarnModel.updateMany(
      { playFabId: warn.playFabId, expiresAt: { $gt: warn.createdAt } },
      { $set: { expiresAt: warn.expiresAt } },
    );
    await WarnModel.create(warn);
  }
  async removeOne(playerId: string, now: Date): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const row = await WarnModel.findOne({ playFabId: playerId, expiresAt: { $gt: now } })
        .sort({ createdAt: -1, _id: -1 })
        .lean();
      if (!row) return false;
      const filter = { _id: row._id, count: row.count, expiresAt: { $gt: now } };
      if (row.count > 1) {
        if ((await WarnModel.updateOne(filter, { $inc: { count: -1 } })).modifiedCount === 1)
          return true;
      } else if ((await WarnModel.deleteOne(filter)).deletedCount === 1) return true;
    }
    throw new Error('Warnings changed concurrently; try again.');
  }
  async reset(playerId: string): Promise<void> {
    await WarnModel.deleteMany({ playFabId: playerId });
  }
  /**
   * Read-only summary for player profiles. Expired rows still waiting for the TTL purge count
   * as expired; rows MongoDB already purged are gone and cannot be counted.
   */
  async summarizeForPlayer(playerId: string, now: Date, limit: number): Promise<WarnSummary> {
    const [totals, latest] = await Promise.all([
      WarnModel.aggregate<{ _id: boolean; total: number }>([
        { $match: { playFabId: playerId } },
        { $group: { _id: { $gt: ['$expiresAt', now] }, total: { $sum: '$count' } } },
      ]),
      WarnModel.find({ playFabId: playerId }, { _id: 0 })
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit)
        .lean(),
    ]);
    return {
      active: totals.find((row) => row._id === true)?.total ?? 0,
      expired: totals.find((row) => row._id === false)?.total ?? 0,
      latest,
    };
  }
}

export interface WarnSummary {
  active: number;
  expired: number;
  latest: Warn[];
}

export class InMemoryWarnStore implements WarnStore {
  readonly rows: Warn[];
  constructor(rows: Warn[] = []) {
    this.rows = structuredClone(rows);
  }
  countActive(playerId: string, now: Date): Promise<number> {
    return Promise.resolve(
      this.rows
        .filter((row) => row.playFabId === playerId && row.expiresAt > now)
        .reduce((sum, row) => sum + row.count, 0),
    );
  }
  add(warn: Warn): Promise<void> {
    for (const row of this.rows)
      if (row.playFabId === warn.playFabId && row.expiresAt > warn.createdAt)
        row.expiresAt = new Date(warn.expiresAt);
    this.rows.push(structuredClone(warn));
    return Promise.resolve();
  }
  removeOne(playerId: string, now: Date): Promise<boolean> {
    const row = this.rows
      .filter((entry) => entry.playFabId === playerId && entry.expiresAt > now)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .at(0);
    if (!row) return Promise.resolve(false);
    if (row.count > 1) row.count -= 1;
    else this.rows.splice(this.rows.indexOf(row), 1);
    return Promise.resolve(true);
  }
  reset(playerId: string): Promise<void> {
    for (let index = this.rows.length - 1; index >= 0; index -= 1)
      if (this.rows[index]?.playFabId === playerId) this.rows.splice(index, 1);
    return Promise.resolve();
  }
}
