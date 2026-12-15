import { afterEach, describe, expect, it, vi } from 'vitest';
import { WarnModel } from '../../db/index.js';
import { MongoWarnStore } from './store.js';

const id = '8DB047B901A3A6D0';
const now = new Date('2026-12-14T12:00:00Z');
const writeResult = {
  acknowledged: true,
  matchedCount: 1,
  modifiedCount: 1,
  upsertedCount: 0,
  upsertedId: null,
};
afterEach(() => vi.restoreAllMocks());
describe('Mongo warning store', () => {
  it('counts weighted rows with explicit expiry filtering rather than waiting for TTL', async () => {
    const aggregate = vi.spyOn(WarnModel, 'aggregate').mockResolvedValue([{ total: 5 }]);
    expect(await new MongoWarnStore().countActive(id, now)).toBe(5);
    expect(aggregate).toHaveBeenCalledWith([
      { $match: { playFabId: id, expiresAt: { $gt: now } } },
      { $group: { _id: null, total: { $sum: '$count' } } },
    ]);
  });
  it('decrements an imported aggregate atomically instead of deleting all its warnings', async () => {
    const query = {
      sort: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue({ _id: 'row', count: 3 }),
    };
    vi.spyOn(WarnModel, 'findOne').mockReturnValue(query as never);
    const update = vi.spyOn(WarnModel, 'updateOne').mockResolvedValue(writeResult);
    const remove = vi.spyOn(WarnModel, 'deleteOne');
    expect(await new MongoWarnStore().removeOne(id, now)).toBe(true);
    expect(update).toHaveBeenCalledWith(
      { _id: 'row', count: 3, expiresAt: { $gt: now } },
      { $inc: { count: -1 } },
    );
    expect(remove).not.toHaveBeenCalled();
  });
  it('deletes only a matched count-one row and retries a concurrent change', async () => {
    const lean = vi
      .fn()
      .mockResolvedValueOnce({ _id: 'row', count: 1 })
      .mockResolvedValueOnce(null);
    vi.spyOn(WarnModel, 'findOne').mockReturnValue({
      sort: vi.fn().mockReturnThis(),
      lean,
    } as never);
    const remove = vi
      .spyOn(WarnModel, 'deleteOne')
      .mockResolvedValue({ acknowledged: true, deletedCount: 0 });
    expect(await new MongoWarnStore().removeOne(id, now)).toBe(false);
    expect(remove).toHaveBeenCalledWith({ _id: 'row', count: 1, expiresAt: { $gt: now } });
    expect(lean).toHaveBeenCalledTimes(2);
  });
  it('refreshes only active warning expiries and inserts reason and attribution', async () => {
    const update = vi.spyOn(WarnModel, 'updateMany').mockResolvedValue(writeResult);
    const create = vi.spyOn(WarnModel, 'create').mockResolvedValue({} as never);
    const warn = {
      playFabId: id,
      playerName: 'Player',
      serverId: 'eu_1',
      count: 1,
      legacy: false,
      admin: { source: 'discord' as const, name: 'Admin', discordId: '100000000000000001' },
      reason: 'spam',
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    };
    await new MongoWarnStore().add(warn);
    expect(update).toHaveBeenCalledWith(
      { playFabId: id, expiresAt: { $gt: now } },
      { $set: { expiresAt: warn.expiresAt } },
    );
    expect(create).toHaveBeenCalledWith(warn);
  });
});
