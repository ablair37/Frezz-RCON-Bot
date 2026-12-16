import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PunishmentModel, type PunishmentType } from '../../db/models/index.js';
import {
  GlobalRetryModel,
  MongoGlobalRetryStore,
  type GlobalRetryEntry,
  type NewRetryEntry,
} from './global-retry-store.js';

const NOW = new Date('2026-12-16T12:00:00Z');
const PLAYER = 'AABBCCDDEEFF0011';
const KEY = '6f1c2a52-8d0e-4c1b-9a43-0b7d2f9e5a10';
const LEASE = 60_000;

function queued(patch: Partial<NewRetryEntry> = {}): NewRetryEntry {
  return {
    operationId: KEY,
    serverId: 'eu2',
    origin: 'global',
    type: 'globalban',
    action: 'ban',
    kind: 'ban',
    playFabId: PLAYER,
    durationMinutes: 60,
    reason: 'cheating',
    admin: { source: 'discord', discordId: '123456789012345678', name: 'Mod' },
    eventAt: NOW,
    recordDate: NOW,
    endsAt: new Date(NOW.getTime() + 3_600_000),
    nextAttemptAt: NOW,
    expiresAt: new Date(NOW.getTime() + 86_400_000),
    purgeAt: new Date(NOW.getTime() + 2 * 86_400_000),
    ...patch,
  };
}

function punishment(type: PunishmentType, serverId: string, at: number, key?: string) {
  return {
    playFabId: PLAYER,
    serverId,
    type,
    admin: { source: 'discord', discordId: '123456789012345678', name: 'Mod' },
    date: new Date(NOW.getTime() + at),
    ...(key ? { idempotencyKey: key } : {}),
  };
}

describe('MongoGlobalRetryStore', () => {
  let database: MongoMemoryServer | undefined;
  const store = new MongoGlobalRetryStore();
  beforeAll(async () => {
    database = await MongoMemoryServer.create({ binary: { version: '7.0.14' } });
    await mongoose.connect(database.getUri('global_retry_test'));
    await store.initialize();
    await PunishmentModel.createIndexes();
  });
  beforeEach(async () => {
    await GlobalRetryModel.deleteMany({});
    await PunishmentModel.deleteMany({});
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await database?.stop();
  });

  it('builds the unique destination key and the TTL purge index', async () => {
    const indexes = await GlobalRetryModel.collection.indexes();
    expect(indexes).toContainEqual(
      expect.objectContaining({ key: { operationId: 1, serverId: 1 }, unique: true }),
    );
    expect(indexes).toContainEqual(
      expect.objectContaining({ key: { purgeAt: 1 }, expireAfterSeconds: 0 }),
    );
  });

  it('queues a destination once and keeps its progress when it is queued again', async () => {
    await store.enqueue([queued()]);
    const claimed = await store.claimDue(['eu2'], NOW, LEASE);
    await store.defer(claimed!, { attempts: 2, nextAttemptAt: NOW });
    await store.enqueue([queued({ reason: 'replay' })]);
    const rows = await GlobalRetryModel.find().lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempts: 2, reason: 'cheating', status: 'pending' });
  });

  it('leases an entry to one claimer; a stale lease holder cannot resolve it', async () => {
    await store.enqueue([queued()]);
    const [first, second] = await Promise.all([
      store.claimDue(['eu2'], NOW, LEASE),
      store.claimDue(['eu2'], NOW, LEASE),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const stale = (first ?? second)!;

    const later = new Date(NOW.getTime() + LEASE);
    const current = await store.claimDue(['eu2'], later, LEASE);
    expect(current?.leaseId).not.toBe(stale.leaseId);
    const done = { resolvedAt: later, purgeAt: later };
    await store.resolve(stale, { resolution: 'applied', ...done });
    expect(await GlobalRetryModel.findOne().lean()).toMatchObject({ status: 'pending' });
    await store.resolve(current!, { resolution: 'refused', ...done });
    expect(await GlobalRetryModel.findOne().lean()).toMatchObject({
      status: 'resolved',
      resolution: 'refused',
    });
    expect(await store.claimDue(['eu2'], later, LEASE)).toBeNull();
  });

  it('claims only due entries for connected servers; reconnect and expiry override that', async () => {
    const future = new Date(NOW.getTime() + 60_000);
    await store.enqueue([
      queued({ nextAttemptAt: future }),
      queued({ serverId: 'eu3', expiresAt: NOW }),
    ]);
    expect(await store.claimDue(['eu2', 'eu3'], NOW, LEASE)).toBeNull();
    await store.makeDue('eu2', NOW);
    expect(await store.claimDue(['eu2', 'eu3'], NOW, LEASE)).toMatchObject({ serverId: 'eu2' });
    expect(await store.claimExpired(NOW, LEASE)).toMatchObject({ serverId: 'eu3' });
    expect(await store.claimExpired(NOW, LEASE)).toBeNull();
  });

  it.each([
    {
      label: 'a newer local unban on that server',
      rows: [punishment('unban', 'eu2', 1)],
      superseded: true,
    },
    {
      label: 'a newer GLOBAL ban',
      rows: [punishment('globalban', 'GLOBAL', 1, 'other-key')],
      superseded: true,
    },
    {
      label: 'its own GLOBAL row',
      rows: [punishment('globalban', 'GLOBAL', 1, KEY)],
      superseded: false,
    },
    {
      label: 'a newer ban on another server',
      rows: [punishment('ban', 'eu1', 1)],
      superseded: false,
    },
    {
      label: 'an older unban on that server',
      rows: [punishment('unban', 'eu2', -1)],
      superseded: false,
    },
    {
      label: 'a newer mute on that server',
      rows: [punishment('mute', 'eu2', 1)],
      superseded: false,
    },
  ])('supersession: $label', async ({ rows, superseded }) => {
    await PunishmentModel.insertMany(rows);
    expect(await store.isSuperseded(queued() as GlobalRetryEntry)).toBe(superseded);
  });

  it('a newer queued decision for the same server supersedes an older one', async () => {
    const newer = queued({ operationId: 'newer-key', action: 'unban', type: 'globalunban' });
    await store.enqueue([queued(), { ...newer, eventAt: new Date(NOW.getTime() + 1) }]);
    const older = { ...queued(), status: 'pending', attempts: 0 } as GlobalRetryEntry;
    expect(await store.isSuperseded(older)).toBe(true);
    expect(
      await store.isSuperseded({
        ...older,
        operationId: 'newer-key',
        eventAt: new Date(NOW.getTime() + 1),
      }),
    ).toBe(false);
  });
});
