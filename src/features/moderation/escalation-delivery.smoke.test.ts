import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { EscalationDelivery } from './escalation-delivery.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EscalationModel,
  MongoEscalationStore,
  type EscalationRequest,
} from './escalation-store.js';

const NOW = new Date('2026-12-16T00:00:00Z');
const NOTICE = { channelId: '100000000000000001', messageId: '100000000000000002' };
function row(id: string, patch: Partial<EscalationRequest> = {}): EscalationRequest {
  return {
    id,
    banId: id,
    serverId: 'eu',
    playerId: 'AABBCCDDEEFF0011',
    playerName: 'Player',
    originalMinutes: 60,
    requestedMinutes: 120,
    requesterId: '100000000000000003',
    requesterName: 'Mod',
    reason: 'Test',
    date: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 3600_000),
    status: 'delivering',
    active: true,
    source: NOTICE,
    deliveryDeadline: new Date(NOW.getTime() - 1),
    ...patch,
  };
}
describe('escalation delivery Mongo compare-and-set', () => {
  let database: MongoMemoryReplSet | undefined;
  const store = new MongoEscalationStore();
  beforeAll(async () => {
    database = await MongoMemoryReplSet.create({
      binary: { version: '7.0.14' },
      replSet: { count: 1 },
    });
    await mongoose.connect(database.getUri('escalation_delivery_test'));
    await EscalationModel.createIndexes();
  });
  beforeEach(async () => {
    await EscalationModel.deleteMany({});
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await database?.stop();
  });

  it('retires a stale delivery and prevents a late notification write from resurrecting it', async () => {
    await store.create(row('late'));
    expect(await store.failDelivery('late', NOW)).toMatchObject({
      status: 'failed',
      active: false,
    });
    expect(
      await store.transition('late', 'delivering', { status: 'pending', notification: NOTICE }),
    ).toBeNull();
    await store.create(row('replacement', { banId: 'late' }));
    expect(await EscalationModel.countDocuments({ banId: 'late', active: true })).toBe(1);
  });
  it('never retires a delivered request while approval claims it', async () => {
    await store.create(row('claimed', { status: 'pending', notification: NOTICE }));
    const [cleanup, claimed] = await Promise.all([
      store.failDelivery('claimed', NOW, true),
      store.transition('claimed', 'pending', { status: 'processing' }),
    ]);
    expect(cleanup).toBeNull();
    expect(claimed?.status).toBe('processing');
  });
  it('has exactly one winner in 300 concurrent notification-save versus retirement races', async () => {
    for (let batch = 0; batch < 10; batch++) {
      await Promise.all(
        Array.from({ length: 30 }, async (_, index) => {
          const id = `race-${batch}-${index}`;
          await store.create(row(id));
          const save = () =>
            store.transition(id, 'delivering', { status: 'pending', notification: NOTICE });
          const retire = () => store.failDelivery(id, NOW);
          const [saved, retired] =
            index % 2 === 0
              ? await Promise.all([save(), retire()])
              : await Promise.all([retire(), save()]).then(
                  ([retired, saved]) => [saved, retired] as const,
                );
          expect(Number(saved !== null) + Number(retired !== null)).toBe(1);
          expect(await store.get(id)).toMatchObject(
            saved
              ? {
                  status: 'pending',
                  active: true,
                  notification: NOTICE,
                }
              : { status: 'failed', active: false, deliveryFailed: true },
          );
        }),
      );
    }
  });
  it('protects fresh deliveries and finds legacy pending orphans after restart', async () => {
    await store.create(row('fresh', { deliveryDeadline: new Date(NOW.getTime() + 10_000) }));
    await store.create(row('legacy', { status: 'pending' }));
    await store.create(row('known', { status: 'pending', notification: NOTICE }));
    const restarted = new MongoEscalationStore();
    expect((await restarted.deliveryCandidates(NOW)).map((item) => item.id)).toEqual(['legacy']);
    expect(await restarted.failDelivery('legacy', NOW)).toMatchObject({
      deliveryFailed: true,
      active: false,
    });
    expect(await restarted.failDelivery('fresh', NOW)).toBeNull();
  });
  it('does not clear a new cleanup obligation with an old message acknowledgement', async () => {
    const later = { ...NOTICE, messageId: '100000000000000099' };
    await store.create(
      row('edits', {
        status: 'failed',
        active: false,
        deliveryFailed: true,
        deliveryNeedsUpdate: true,
        notification: later,
      }),
    );
    await store.deliveryUpdated('edits', NOTICE);
    expect((await store.get('edits'))?.deliveryNeedsUpdate).toBe(true);
    await store.deliveryUpdated('edits', later);
    expect((await store.get('edits'))?.deliveryNeedsUpdate).toBe(false);
  });
  it('limits the oldest-first scan and handles a legacy null notification', async () => {
    for (let i = 0; i < 22; i++)
      await store.create(row(`orphan-${i}`, { date: new Date(NOW.getTime() - 60_000 + i) }));
    expect((await store.deliveryCandidates(NOW)).map((item) => item.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `orphan-${i}`),
    );
    await EscalationModel.updateOne(
      { id: 'orphan-0' },
      { $set: { status: 'pending', notification: null } },
    );
    await store.failDelivery('orphan-0', NOW);
    await store.deliveryUpdated('orphan-0');
    expect((await store.get('orphan-0'))?.deliveryNeedsUpdate).toBe(false);
  });

  it('recovers newer active deliveries despite a full backlog of failed Discord edits', async () => {
    for (let i = 0; i < 20; i++)
      await store.create(
        row(`stuck-${i}`, {
          status: 'failed',
          active: false,
          deliveryFailed: true,
          deliveryNeedsUpdate: true,
          notification: NOTICE,
        }),
      );
    const recovery = new EscalationDelivery(
      store,
      () => Promise.reject(new Error('no permission')),
      () => NOW.getTime(),
    );
    for (const id of ['newer-1', 'newer-2']) {
      await store.create(row(id, { date: new Date(NOW.getTime() - 31_000) }));
      await recovery.recover();
      expect(await store.get(id)).toMatchObject({ status: 'failed', active: false });
    }
    expect(await EscalationModel.countDocuments({ deliveryNeedsUpdate: true })).toBe(20);
  });
});
