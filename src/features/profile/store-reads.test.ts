import { afterEach, describe, expect, it, vi } from 'vitest';
import { InfractionModel, WarnModel, type PlayerCache } from '../../db/index.js';
import { createPlayFabService } from '../../services/index.js';
import { MongoInfractionStore } from '../automod/store.js';
import { MongoWarnStore } from '../warns/store.js';

const ID = '8DB047B901A3A6D0';
const STEAM = '76561198000000001';
const now = new Date('2026-12-16T12:00:00Z');

afterEach(() => vi.restoreAllMocks());

/** The read-only queries `/profile` adds to the owning features' stores. */
describe('profile store reads', () => {
  it('splits warns into active and expired and returns the newest rows', async () => {
    const aggregate = vi.spyOn(WarnModel, 'aggregate').mockResolvedValue([
      { _id: true, total: 2 },
      { _id: false, total: 3 },
    ]);
    const query = {
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([{ playFabId: ID, count: 1 }]),
    };
    const find = vi.spyOn(WarnModel, 'find').mockReturnValue(query as never);
    const summary = await new MongoWarnStore().summarizeForPlayer(ID, now, 3);
    expect(summary).toEqual({ active: 2, expired: 3, latest: [{ playFabId: ID, count: 1 }] });
    expect(aggregate).toHaveBeenCalledWith([
      { $match: { playFabId: ID } },
      { $group: { _id: { $gt: ['$expiresAt', now] }, total: { $sum: '$count' } } },
    ]);
    expect(find).toHaveBeenCalledWith({ playFabId: ID }, { _id: 0 });
    expect(query.limit).toHaveBeenCalledWith(3);
  });

  it('totals AutoMod infractions case-insensitively, including legacy rows', async () => {
    const aggregate = vi
      .spyOn(InfractionModel, 'aggregate')
      .mockReturnValue({ exec: vi.fn().mockResolvedValue([{ total: 7 }]) } as never);
    const query = {
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      lean: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([{ source: 'chat' }]),
    };
    vi.spyOn(InfractionModel, 'find').mockReturnValue(query as never);
    const summary = await new MongoInfractionStore().summarizeForPlayer(ID, 3);
    expect(summary).toEqual({ total: 7, latest: [{ source: 'chat' }] });
    expect(aggregate).toHaveBeenCalledWith([
      { $match: { playFabId: { $regex: `^${ID}$`, $options: 'i' } } },
      { $group: { _id: null, total: { $sum: '$count' } } },
    ]);
  });

  it('reads cached profiles sharing a Steam ID, and surfaces read failures', async () => {
    const doc: PlayerCache = {
      playFabId: ID,
      steamId: STEAM,
      name: 'Knight',
      previousNames: [],
      platformIds: [],
      updatedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
    };
    const find = vi.fn().mockReturnValue({ lean: () => Promise.resolve([doc]) });
    const service = createPlayFabService({
      cacheModel: { find, updateOne: vi.fn() },
      now: () => now.getTime(),
    });
    const found = await service.findCachedBySteamId(STEAM);
    expect(found.map((p) => [p.playFabId, p.steamId, p.name])).toEqual([[ID, STEAM, 'Knight']]);
    expect(find).toHaveBeenCalledWith({ steamId: STEAM, expiresAt: { $gt: now } });

    find.mockReturnValue({ lean: () => Promise.reject(new Error('db down')) });
    await expect(service.findCachedBySteamId(STEAM)).rejects.toThrow('db down');
    await expect(service.findCachedBySteamId('not-a-steam-id')).rejects.toThrow();
  });
});
