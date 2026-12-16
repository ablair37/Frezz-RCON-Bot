import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LinkCodeModel, PlayerLinkModel } from '../../db/index.js';
import { createMongoosePlayerLinkStore, createPlayerLinkService } from './link-service.js';

// Opt-in live integration test. MongoDB transactions require a replica set (CI provides no
// MongoDB service), so this suite is skipped unless MONGODB_TRANSACTION_TEST_URI points at a
// disposable replica-set database. It only touches synthetic records it creates and removes.
const uri = process.env.MONGODB_TRANSACTION_TEST_URI;

function syntheticPlayFabId(): string {
  return randomBytes(8).toString('hex').toUpperCase();
}

function syntheticDiscordId(): string {
  const digits = randomBytes(9).readBigUInt64BE().toString();
  return digits.padStart(19, '1').slice(0, 19);
}

describe.skipIf(!uri)('identity link transactions against a live replica set', () => {
  const createdPlayFabIds: string[] = [];
  const createdDiscordIds: string[] = [];

  beforeAll(async () => {
    await mongoose.connect(uri!, { serverSelectionTimeoutMS: 10_000 });
    await Promise.all([PlayerLinkModel.init(), LinkCodeModel.init()]);
  });

  afterEach(async () => {
    await Promise.all([
      PlayerLinkModel.deleteMany({ playFabId: { $in: createdPlayFabIds } }),
      PlayerLinkModel.deleteMany({ discordId: { $in: createdDiscordIds } }),
      LinkCodeModel.deleteMany({ playFabId: { $in: createdPlayFabIds } }),
    ]);
    createdPlayFabIds.length = 0;
    createdDiscordIds.length = 0;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it('rolls back both deletions when code cleanup fails inside the transaction', async () => {
    const playFabA = syntheticPlayFabId();
    const playFabB = syntheticPlayFabId();
    const discordA = syntheticDiscordId();
    const discordB = syntheticDiscordId();
    createdPlayFabIds.push(playFabA, playFabB);
    createdDiscordIds.push(discordA, discordB);

    const service = createPlayerLinkService({
      store: createMongoosePlayerLinkStore(),
      now: () => new Date('2026-12-14T15:00:00Z'),
    });
    await service.bindAdmin({ playFabId: playFabA, discordId: discordA, linkedBy: 'onboarding' });
    await service.bindAdmin({ playFabId: playFabB, discordId: discordB, linkedBy: 'onboarding' });
    await service.createVerificationCode({ playFabId: playFabA });

    const deleteCodes = LinkCodeModel.deleteMany.bind(LinkCodeModel);
    vi.spyOn(LinkCodeModel, 'deleteMany').mockImplementation((...args) => {
      const result = deleteCodes(...args);
      return result.then(() => {
        throw new Error('injected code cleanup failure');
      }) as never;
    });

    await expect(
      service.bindAdmin({
        playFabId: playFabA,
        discordId: discordB,
        linkedBy: 'admin',
        force: true,
      }),
    ).rejects.toThrow('injected code cleanup failure');

    vi.restoreAllMocks();
    expect(await service.findByPlayFab(playFabA)).toMatchObject({ discordId: discordA });
    expect(await service.findByPlayFab(playFabB)).toMatchObject({ discordId: discordB });
    expect(await service.findByDiscord(discordB)).toMatchObject({ playFabId: playFabB });
  });
});
