import { EventEmitter } from 'node:events';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PunishmentModel, type PunishmentType } from '../../db/models/index.js';
import { GlobalPunishmentService } from './global.js';
import { startGlobalPunishmentRetry, type RetryNotice } from './global-retry.js';
import {
  GlobalRetryModel,
  MongoGlobalRetryStore,
  type GlobalRetryEntry,
  type NewRetryEntry,
} from './global-retry-store.js';
import type { AdminInput } from './types.js';

const NOW = new Date('2026-12-16T12:00:00Z');
const PLAYER = 'AABBCCDDEEFF0011';
const KEY = '6f1c2a52-8d0e-4c1b-9a43-0b7d2f9e5a10';
const OK = 'Command processed successfully';
const LEASE = 60_000;
const ADMIN: AdminInput = { source: 'discord', discordId: '123456789012345678', name: 'Mod' };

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
    await mongoose.model('PunishmentDestination').deleteMany({});
  });
  afterEach(() => vi.restoreAllMocks());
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
    expect(await store.resolve(stale, { resolution: 'applied', ...done })).toBe(false);
    expect(await GlobalRetryModel.findOne().lean()).toMatchObject({ status: 'pending' });
    expect(await store.resolve(current!, { resolution: 'refused', ...done })).toBe(true);
    expect(await GlobalRetryModel.findOne().lean()).toMatchObject({
      status: 'resolved',
      resolution: 'refused',
    });
    expect(await store.claimDue(['eu2'], later, LEASE)).toBeNull();
  });

  it('stores a dispatch marker only for the lease holder, once, and clears it only on request', async () => {
    await store.enqueue([queued()]);
    const stale = (await store.claimDue(['eu2'], NOW, LEASE))!;
    const later = new Date(NOW.getTime() + LEASE);
    const current = (await store.claimDue(['eu2'], later, LEASE))!;
    expect(await store.markDispatching(stale, later)).toBe(false);
    expect(await store.markDispatching(current, later)).toBe(true);
    expect(await store.markDispatching(current, later)).toBe(false);
    const next = { attempts: 1, nextAttemptAt: later };
    expect(await store.defer(stale, { ...next, clearDispatch: true })).toBe(false);
    // Without clearDispatch the marker survives the defer, and the next claim carries it.
    expect(await store.defer(current, next)).toBe(true);
    const reclaimed = (await store.claimDue(['eu2'], later, LEASE))!;
    expect(reclaimed.dispatchingAt).toEqual(later);
    expect(await store.isDispatchMarked(stale)).toBe(true);
    expect(await store.defer(reclaimed, { ...next, clearDispatch: true })).toBe(true);
    expect((await GlobalRetryModel.findOne().lean())?.dispatchingAt).toBeUndefined();
    // It reads what is stored now, not the snapshot a claim carries.
    expect(await store.isDispatchMarked(reclaimed)).toBe(false);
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

  describe('redelivery through GlobalPunishmentService (receipts and queue in Mongo)', () => {
    const BACKOFF = 1000;

    /** One bot process: its own service, worker and RCON fake over the shared database. */
    function botProcess(reply: (serverId: string) => Promise<string> = () => Promise.resolve(OK)) {
      const clock = { now: NOW.getTime() };
      const sent: string[] = [];
      const notices: RetryNotice[] = [];
      const disconnected = new Set(['eu2']);
      const config = {
        servers: [
          { id: 'eu1', name: 'EU 1' },
          { id: 'eu2', name: 'EU 2' },
        ],
        globalPunishments: {
          perServerTimeoutMs: 30_000,
          retryQueue: { maxAttempts: 3, backoffMs: BACKOFF, ttlHours: 24 },
        },
      };
      const manager = Object.assign(new EventEmitter(), {
        send: (serverId: string, command: string, options?: { onDispatched?: () => void }) => {
          options?.onDispatched?.();
          sent.push(`${serverId}: ${command}`);
          return reply(serverId);
        },
        getServerState: (serverId: string) => ({ connected: !disconnected.has(serverId) }),
      });
      const service = new GlobalPunishmentService({
        config,
        manager,
        recorder: {
          recordPunishment: async (input) => {
            await PunishmentModel.collection.insertOne({
              playFabId: input.playerId,
              serverId: input.serverId,
              type: input.type,
              admin: input.admin,
              date: input.date,
              idempotencyKey: input.idempotencyKey,
              appliedServerIds: [...(input.appliedServerIds ?? [])],
            });
            return { duplicate: false, adminActionRecorded: true, punishment: {} as never };
          },
          registerExpectedEcho: () => undefined,
        },
        now: () => clock.now,
        retryQueue: store,
      });
      return {
        clock,
        sent,
        notices,
        service,
        connect(serverId: string) {
          disconnected.delete(serverId);
          manager.emit('stateChange', { serverId, connected: true });
        },
        start: () =>
          startGlobalPunishmentRetry({
            config,
            manager,
            service,
            store,
            notify: (notice) => void notices.push(notice),
            now: () => clock.now,
            leaseMs: LEASE,
            intervalMs: 0,
          }),
      };
    }

    const actions = [{ type: 'globalban', durationMinutes: 60 }, { type: 'globalunban' }] as const;

    it.each(actions)(
      '$type: a redelivery whose resolve failed is reconciled on reclaim, not sent again',
      async ({ type, ...duration }) => {
        const bot = botProcess();
        await bot.service.apply({
          type,
          idempotencyKey: KEY,
          playFabId: PLAYER,
          admin: ADMIN,
          ...duration,
        });
        vi.spyOn(store, 'resolve').mockRejectedValueOnce(new Error('mongo hiccup'));
        const worker = bot.start();
        bot.clock.now += BACKOFF;
        bot.connect('eu2');
        await worker.sweep();
        expect(await GlobalRetryModel.findOne().lean()).toMatchObject({ status: 'pending' });

        bot.clock.now += LEASE;
        await worker.sweep();
        await worker.stop();
        expect(bot.sent.filter((line) => line.startsWith('eu2:'))).toHaveLength(1);
        expect(await GlobalRetryModel.findOne().lean()).toMatchObject({
          status: 'resolved',
          resolution: 'applied',
        });
        expect(bot.notices).toMatchObject([{ resolution: 'applied', recorded: true }]);
        const row = await PunishmentModel.findOne({ idempotencyKey: KEY }).lean();
        expect([...(row?.appliedServerIds ?? [])].sort()).toEqual(['eu1', 'eu2']);
      },
    );

    it.each(actions)(
      '$type: a crash after the socket write, before any receipt, is never resent',
      async ({ type, ...duration }) => {
        let hang: ((error: Error) => void) | undefined;
        const crashed = botProcess((serverId) =>
          serverId === 'eu2'
            ? new Promise<string>((_resolve, reject) => {
                hang = reject;
              })
            : Promise.resolve(OK),
        );
        await crashed.service.apply({
          type,
          idempotencyKey: KEY,
          playFabId: PLAYER,
          admin: ADMIN,
          ...duration,
        });
        crashed.clock.now += BACKOFF;
        crashed.connect('eu2');
        const claimed = await store.claimDue(['eu2'], new Date(crashed.clock.now), LEASE);
        const inFlight = crashed.service.redeliver(claimed!);
        await vi.waitFor(() => expect(hang).toBeTypeOf('function'));
        expect((await GlobalRetryModel.findOne().lean())?.dispatchingAt).toEqual(
          new Date(crashed.clock.now),
        );

        // That process dies here; a restarted one claims the entry once the lease ends.
        const restarted = botProcess();
        restarted.clock.now = crashed.clock.now + LEASE;
        restarted.connect('eu2');
        const worker = restarted.start();
        await worker.sweep();
        await worker.stop();
        expect(restarted.sent).toEqual([]);
        expect(await GlobalRetryModel.findOne().lean()).toMatchObject({
          status: 'resolved',
          resolution: 'uncertain',
        });
        expect(restarted.notices).toMatchObject([{ resolution: 'uncertain' }]);

        hang?.(new Error('connection lost'));
        await inFlight;
      },
    );
  });
});
