import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AnnouncementModel, AnnouncementRotationModel, MongoAnnouncementStore } from './index.js';

describe('MongoAnnouncementStore rotation positions', () => {
  let database: MongoMemoryServer | undefined;
  const store = new MongoAnnouncementStore();
  beforeAll(async () => {
    database = await MongoMemoryServer.create({ binary: { version: '7.0.14' } });
    await mongoose.connect(database.getUri('announcement_rotation_test'));
    await AnnouncementRotationModel.createIndexes();
  });
  beforeEach(async () => {
    await AnnouncementModel.deleteMany({});
    await AnnouncementRotationModel.deleteMany({});
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await database?.stop();
  });

  it('upserts one position per server without creating a saved message list', async () => {
    await store.saveRotationPosition('eu_1', 2);
    await store.saveRotationPosition('eu_1', 0);
    await store.saveRotationPosition('na_1', 1);

    expect(await store.getRotationPositions(['eu_1', 'na_1', 'us_1'])).toEqual(
      new Map([
        ['eu_1', 0],
        ['na_1', 1],
      ]),
    );
    expect(await AnnouncementRotationModel.countDocuments({ serverId: 'eu_1' })).toBe(1);
    // config.json seeds must keep applying until an admin edits the list.
    expect(await store.getAll(['eu_1', 'na_1'])).toEqual(new Map());
  });

  it('ignores a stored position that is not a non-negative whole number', async () => {
    await AnnouncementRotationModel.collection.insertOne({
      serverId: 'eu_1',
      nextIndex: -3,
      updatedAt: new Date(),
    });
    expect(await store.getRotationPositions(['eu_1'])).toEqual(new Map());
  });
});
