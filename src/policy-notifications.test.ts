import { afterEach, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { ModerationPolicy } from './features/moderation/policy.js';
import type {
  ModerationPolicyStore,
  PolicyAuditEvent,
} from './features/moderation/policy-types.js';
import { createPolicyNotifications } from './policy-notifications.js';

const logger = pino({ level: 'silent' });
afterEach(() => vi.useRealTimers());

it('drains persisted batches and retries failed delivery without new admissions', async () => {
  vi.useFakeTimers();
  const events: PolicyAuditEvent[] = Array.from({ length: 27 }, (_, i) => ({
    id: String(i),
    date: new Date(),
    admin: { canonicalKey: 'test', displayName: 'Admin' },
    source: 'discord',
    serverIds: ['eu'],
    type: 'ban',
    playFabId: 'AABBCCDDEEFF0011',
    durationMinutes: 1,
    admitted: true,
    overrideRequested: false,
    barriers: [],
    notifyChannels: ['audit'],
    deliveredChannels: [],
    pending: true,
    attempts: 0,
    nextAttemptAt: new Date(),
  }));
  const pendingNotifications = vi.fn<ModerationPolicyStore['pendingNotifications']>((now, limit) =>
    Promise.resolve(
      structuredClone(events.filter((e) => e.pending && e.nextAttemptAt <= now).slice(0, limit)),
    ),
  );
  const store: ModerationPolicyStore = {
    transact: () => {
      throw new Error('No admissions expected');
    },
    pendingNotifications,
    recordDelivery(id, channels, nextAttemptAt) {
      const event = events.find((e) => e.id === id)!;
      event.deliveredChannels.push(...channels);
      event.pending = !event.deliveredChannels.includes('audit');
      event.attempts++;
      event.nextAttemptAt = nextAttemptAt;
      return Promise.resolve();
    },
  };
  const postAudit = vi
    .fn()
    .mockRejectedValueOnce(new Error('transient'))
    .mockResolvedValue(undefined);
  const policy = new ModerationPolicy({
    limits: {
      enabled: false,
      allowPermanent: false,
      maxBanDurationMinutes: 60,
      maxMuteDurationMinutes: 60,
      perTargetWindow: { windowHours: 24 },
      perAdminWindow: { maxActions: 2, windowMinutes: 10, autoLockout: true, alertOnTrip: true },
      overrides: [],
    },
    servers: [],
    roles: [],
    identities: { resolveIdentity: vi.fn() },
    getRoleIds: () => Promise.resolve([]),
    store,
    postAudit,
    logger,
  });
  const worker = createPolicyNotifications(policy, logger);
  worker.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(events.filter((e) => e.pending)).toHaveLength(3);
  expect(postAudit).toHaveBeenCalledTimes(25);
  await vi.advanceTimersByTimeAsync(5000);
  expect(events.every((e) => !e.pending)).toBe(true);
  expect(postAudit).toHaveBeenCalledTimes(28);
  await worker.stop();
  const calls = pendingNotifications.mock.calls.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(pendingNotifications).toHaveBeenCalledTimes(calls);
  expect(vi.getTimerCount()).toBe(0);
});

it('waits for an active sweep before its final drain and stops idempotently', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const active = new Promise<void>((resolve) => {
    release = resolve;
  });
  const flushNotifications = vi.fn().mockReturnValueOnce(active).mockResolvedValue(undefined);
  const worker = createPolicyNotifications({ flushNotifications }, logger);
  worker.start();
  worker.start();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(flushNotifications).toHaveBeenCalledOnce();
  const stopped = worker.stop();
  expect(worker.stop()).toBe(stopped);
  release();
  await stopped;
  expect(flushNotifications).toHaveBeenCalledTimes(2);
  worker.start();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(flushNotifications).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
