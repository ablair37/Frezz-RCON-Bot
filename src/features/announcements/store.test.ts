import { describe, expect, it, vi } from 'vitest';
import {
  AnnouncementModel,
  AnnouncementRotationModel,
  InMemoryAnnouncementStore,
  MongoAnnouncementStore,
} from './index.js';

describe('announcement stores', () => {
  it('stores and returns independent message copies in InMemoryAnnouncementStore', async () => {
    const store = new InMemoryAnnouncementStore();
    expect(await store.get('eu_1')).toBeNull();

    const saved = await store.save('eu_1', ['Hello', 'World'], '100000000000000099');
    saved.messages.push('Mutated');

    const loaded = await store.get('eu_1');
    expect(loaded?.messages).toEqual(['Hello', 'World']);
    expect(loaded?.updatedBy).toBe('100000000000000099');

    const all = await store.getAll(['eu_1', 'na_1']);
    expect(all.get('eu_1')?.messages).toEqual(['Hello', 'World']);
    expect(all.has('na_1')).toBe(false);
  });

  it('keeps rotation positions separate from saved message lists in InMemoryAnnouncementStore', async () => {
    const store = new InMemoryAnnouncementStore();
    expect(await store.getRotationPositions(['eu_1'])).toEqual(new Map());

    await store.saveRotationPosition('eu_1', 2);
    await store.saveRotationPosition('eu_1', 1);

    expect(await store.getRotationPositions(['eu_1', 'na_1'])).toEqual(new Map([['eu_1', 1]]));
    // A saved position must not look like an admin-edited (empty) message list.
    expect(await store.get('eu_1')).toBeNull();
  });

  it('defines server_announcement_rotations Mongoose collection with unique serverId index', () => {
    expect(AnnouncementRotationModel.collection.name).toBe('server_announcement_rotations');
    expect(AnnouncementRotationModel.schema.indexes()).toEqual(
      expect.arrayContaining([[{ serverId: 1 }, expect.objectContaining({ unique: true })]]),
    );
  });

  it('defines server_announcements Mongoose collection with unique serverId index', () => {
    expect(AnnouncementModel.collection.name).toBe('server_announcements');
    expect(AnnouncementModel.schema.indexes()).toEqual(
      expect.arrayContaining([[{ serverId: 1 }, expect.objectContaining({ unique: true })]]),
    );
  });

  it('reads and upserts through MongoAnnouncementStore', async () => {
    const execFindOne = vi.fn().mockResolvedValue({
      serverId: 'eu_1',
      messages: ['Saved msg'],
      updatedAt: new Date('2026-12-16T00:00:00.000Z'),
      updatedBy: '100000000000000099',
    });
    const findOneSpy = vi.spyOn(AnnouncementModel, 'findOne').mockReturnValue({
      lean: () => ({ exec: execFindOne }),
    } as never);

    const execUpsert = vi.fn().mockResolvedValue({
      serverId: 'eu_1',
      messages: ['New msg'],
      updatedAt: new Date('2026-12-16T01:00:00.000Z'),
      updatedBy: '100000000000000099',
    });
    const upsertSpy = vi.spyOn(AnnouncementModel, 'findOneAndUpdate').mockReturnValue({
      lean: () => ({ exec: execUpsert }),
    } as never);

    try {
      const store = new MongoAnnouncementStore();
      const loaded = await store.get('eu_1');
      expect(loaded?.messages).toEqual(['Saved msg']);

      const saved = await store.save('eu_1', ['New msg'], '100000000000000099');
      expect(saved.messages).toEqual(['New msg']);
      expect(upsertSpy).toHaveBeenCalledTimes(1);
      const [filter, updateArg, options] = upsertSpy.mock.calls[0] ?? [];
      expect(filter).toEqual({ serverId: 'eu_1' });
      expect(
        (updateArg as { $set?: { messages?: string[]; updatedBy?: string } }).$set,
      ).toMatchObject({
        messages: ['New msg'],
        updatedBy: '100000000000000099',
      });
      expect(options).toMatchObject({ upsert: true, new: true });
    } finally {
      findOneSpy.mockRestore();
      upsertSpy.mockRestore();
    }
  });
});
