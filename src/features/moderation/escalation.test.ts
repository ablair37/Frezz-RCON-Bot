import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema, type AppConfig } from '../../config/index.js';
import type { ServerLiveState } from '../../servers/index.js';
import { EscalationService, type EscalationOptions } from './escalation.js';
import {
  MongoEscalationStore,
  EscalationModel,
  type EscalationStore,
  type EscalationRequest,
  type EscalationStatus,
} from './escalation-store.js';
import { createEscalationExecutor } from './escalation-executor.js';
import { ModerationPolicy } from './policy.js';
import type { PolicyAuditEvent, ModerationPolicyStore } from './policy-types.js';
import { PunishmentService } from './service.js';
import type { ModerationStore, PersistedPunishment } from './types.js';

const BAN = '123456789012345678901234';
const PLAYER = 'AABBCCDDEEFF0011';
const MOD = { id: '100000000000000001', name: 'Moderator' };
const HEAD = { id: '100000000000000002', name: 'Head Admin' };
const ROLE = '100000000000000003';
const HEAD_ROLE = '100000000000000004';
const SOURCE = { channelId: '100000000000000005', messageId: '100000000000000006' };
const NOTICE = { channelId: '100000000000000007', messageId: '100000000000000008' };
const NOW = Date.parse('2026-12-15T00:00:00Z');
function config(): AppConfig {
  return configSchema.parse({
    discord: {
      guildId: '100000000000000009',
      roles: [
        { name: 'Mods', ids: [ROLE], commands: ['ban'] },
        { name: 'Heads', ids: [HEAD_ROLE], commands: ['ban'] },
      ],
    },
    servers: [
      {
        id: 'eu',
        name: 'EU',
        rcon: { host: '127.0.0.1', port: 27020 },
        logChannels: { punishments: SOURCE.channelId, escalation: NOTICE.channelId },
      },
    ],
    banLimits: {
      enabled: true,
      maxBanDurationMinutes: 60,
      allowPermanent: false,
      overrides: [{ role: 'Heads', durationCap: true, permanent: true }],
    },
  }) as AppConfig;
}
class MemoryStore implements EscalationStore {
  rows = new Map<string, EscalationRequest>();
  ban: PersistedPunishment = {
    id: BAN,
    playFabId: PLAYER,
    playerName: 'Player',
    serverId: 'eu',
    platformIds: [],
    type: 'ban',
    durationMinutes: 60,
    date: new Date(NOW),
    admin: { source: 'discord', name: MOD.name, discordId: MOD.id },
  };
  latestAction = vi.fn<EscalationStore['latestAction']>().mockResolvedValue(BAN);
  loadBan(id: string) {
    return Promise.resolve(id === BAN ? structuredClone(this.ban) : null);
  }
  get(id: string) {
    return Promise.resolve(structuredClone(this.rows.get(id) ?? null));
  }
  create(row: EscalationRequest) {
    if ([...this.rows.values()].some((r) => r.banId === row.banId && r.active))
      return Promise.reject(new Error('Duplicate'));
    this.rows.set(row.id, structuredClone(row));
    return Promise.resolve();
  }
  transition(
    id: string,
    from: EscalationStatus,
    patch: Partial<EscalationRequest>,
  ): Promise<EscalationRequest | null> {
    const row = this.rows.get(id);
    if (!row || row.status !== from) return Promise.resolve(null);
    Object.assign(row, structuredClone(patch));
    return Promise.resolve(structuredClone(row));
  }
  failUndelivered(match: { id: string } | { banId: string; before: Date }) {
    const row = [...this.rows.values()].find(
      (r) =>
        r.status === 'pending' &&
        !r.notification &&
        ('id' in match ? r.id === match.id : r.banId === match.banId && r.date <= match.before),
    );
    if (!row) return Promise.resolve(null);
    Object.assign(row, {
      status: 'failed',
      active: false,
      outcome: 'Request was not delivered; no punishment was sent.',
    });
    return Promise.resolve(structuredClone(row));
  }
  expire(banId: string, now: Date) {
    const expired: EscalationRequest[] = [];
    for (const row of this.rows.values())
      if (row.banId === banId && row.status === 'pending' && row.expiresAt <= now) {
        Object.assign(row, {
          status: 'expired',
          active: false,
          outcome: 'Request expired; no action sent.',
        });
        expired.push(structuredClone(row));
      }
    return Promise.resolve(expired);
  }
}
function harness() {
  const store = new MemoryStore();
  let now = NOW;
  const cfg = config();
  const apply = vi
    .fn<EscalationOptions['apply']>()
    .mockResolvedValue({ status: 'approved', detail: 'Applied and audited.' });
  const post = vi.fn<EscalationOptions['post']>().mockResolvedValue(NOTICE);
  const update = vi.fn<EscalationOptions['update']>().mockResolvedValue(undefined);
  const getRoleIds = vi
    .fn<EscalationOptions['getRoleIds']>()
    .mockImplementation((id) => Promise.resolve(id === HEAD.id ? [HEAD_ROLE] : [ROLE]));
  const identities = {
    resolveIdentity: vi
      .fn<EscalationOptions['identities']['resolveIdentity']>()
      .mockResolvedValue(null),
  };
  const service = new EscalationService({
    config: cfg,
    store,
    identities,
    getRoleIds,
    apply,
    post,
    update,
    now: () => now,
  });
  const submit = (minutes = '120', reason = 'Repeated offense') =>
    service.submit(BAN, MOD, SOURCE, minutes, reason);
  return {
    service,
    store,
    cfg,
    apply,
    post,
    update,
    getRoleIds,
    identities,
    submit,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ban escalation decisions', () => {
  it('persists requests with original attribution and configured Head Admin pings', async () => {
    const h = harness();
    const row = await h.submit('0');
    expect(row).toMatchObject({
      banId: BAN,
      requestedMinutes: 0,
      requesterId: MOD.id,
      status: 'pending',
      notification: NOTICE,
    });
    expect(h.post.mock.calls[0]?.slice(1)).toEqual([NOTICE.channelId, [HEAD_ROLE]]);
    expect(h.apply).not.toHaveBeenCalled();
  });
  it.each(['-1', '1.5', '60', '5', '2147483648', 'abc'])(
    'rejects invalid/lower duration %s',
    async (minutes) => {
      const h = harness();
      await expect(h.submit(minutes)).rejects.toThrow('longer whole-minute');
      expect(h.store.rows.size).toBe(0);
    },
  );
  it('rejects empty reasons, wrong channels and missing scoped permissions', async () => {
    const h = harness();
    await expect(h.submit('120', ' ')).rejects.toThrow('reason');
    await expect(h.service.prepare(BAN, MOD, NOTICE)).rejects.toThrow('channel');
    h.cfg.discord.roles[0]!.servers = ['na'];
    await expect(h.submit()).rejects.toThrow('permission');
  });
  it('rejects stale, expired, permanent and global report targets', async () => {
    const h = harness();
    h.store.latestAction.mockResolvedValueOnce('other');
    await expect(h.submit()).rejects.toThrow('superseded');
    h.advance(3600001);
    await expect(h.submit()).rejects.toThrow('expired');
    h.store.ban.durationMinutes = 0;
    await expect(h.submit()).rejects.toThrow('permanent');
    h.store.ban.type = 'globalban';
    await expect(h.submit()).rejects.toThrow('unavailable');
  });
  it('deduplicates concurrent submissions for one ban', async () => {
    const h = harness();
    const results = await Promise.allSettled([h.submit(), h.submit()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(h.post).toHaveBeenCalledTimes(1);
  });
  it('records failed notification without dispatching a punishment', async () => {
    const h = harness();
    h.post.mockRejectedValue(new Error('offline'));
    await expect(h.submit()).rejects.toThrow('publish');
    expect([...h.store.rows.values()][0]).toMatchObject({ status: 'failed', active: false });
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('checks fresh granular grants and message binding before approving', async () => {
    const h = harness();
    const row = await h.submit('0');
    await expect(h.service.review(row.id, HEAD, SOURCE, true)).rejects.toThrow('message');
    await expect(h.service.review(row.id, MOD, NOTICE, true)).rejects.toThrow('override');
    h.cfg.banLimits.overrides[0]!.permanent = false;
    await expect(h.service.review(row.id, HEAD, NOTICE, true)).rejects.toThrow('override');
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('approves at most once and retains the approving identity', async () => {
    const h = harness();
    const row = await h.submit();
    await Promise.all([
      h.service.review(row.id, HEAD, NOTICE, true),
      h.service.review(row.id, HEAD, NOTICE, true),
    ]);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.apply.mock.calls[0]?.[1]).toEqual(HEAD);
    expect(await h.store.get(row.id)).toMatchObject({
      status: 'approved',
      reviewerId: HEAD.id,
      active: false,
    });
    expect(h.update).toHaveBeenCalledTimes(1);
  });
  it('denies without RCON and preserves the decision if Discord editing fails', async () => {
    const h = harness();
    const row = await h.submit();
    h.update.mockRejectedValue(new Error('deleted message'));
    expect(await h.service.review(row.id, HEAD, NOTICE, false)).toContain('saved decision');
    expect(await h.store.get(row.id)).toMatchObject({ status: 'denied', reviewerId: HEAD.id });
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('allows a duration-only reviewer to deny a permanent request', async () => {
    const h = harness();
    const row = await h.submit('0');
    h.cfg.banLimits.overrides[0]!.permanent = false;
    await h.service.review(row.id, HEAD, NOTICE, false);
    expect(await h.store.get(row.id)).toMatchObject({ status: 'denied', active: false });
    expect(h.apply).not.toHaveBeenCalled();
  });
  it.each(['  Insufficient evidence  ', ''])(
    'persists an optional denial reason %j with reviewer attribution',
    async (reason) => {
      const h = harness();
      const row = await h.submit();
      await h.service.review(row.id, HEAD, NOTICE, false, reason);
      expect(await h.store.get(row.id)).toMatchObject({
        status: 'denied',
        active: false,
        reviewerId: HEAD.id,
        reviewerName: HEAD.name,
        denialReason: reason.trim(),
      });
      expect(h.update).toHaveBeenCalledWith(
        expect.objectContaining({ denialReason: reason.trim(), status: 'denied' }),
      );
      expect(h.apply).not.toHaveBeenCalled();
    },
  );
  it('rechecks grants at denial submission and rejects oversized reasons before claiming', async () => {
    const h = harness();
    const row = await h.submit();
    expect(await h.service.prepareReview(row.id, HEAD, NOTICE, false)).toMatchObject({
      id: row.id,
    });
    await expect(h.service.review(row.id, HEAD, NOTICE, false, 'x'.repeat(1001))).rejects.toThrow(
      '1000',
    );
    h.getRoleIds.mockResolvedValue([ROLE]);
    await expect(h.service.review(row.id, HEAD, NOTICE, false, 'No evidence')).rejects.toThrow(
      'override',
    );
    expect(await h.store.get(row.id)).toMatchObject({ status: 'pending', active: true });
    expect(h.update).not.toHaveBeenCalled();
  });
  it('stops approval if the canonical ban changed after submission', async () => {
    const h = harness();
    const row = await h.submit();
    h.store.latestAction.mockResolvedValue('newer-unban');
    await h.service.review(row.id, HEAD, NOTICE, true);
    expect(await h.store.get(row.id)).toMatchObject({ status: 'failed', active: false });
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('never replays uncertain dispatches, even after expiry', async () => {
    const h = harness();
    const row = await h.submit();
    h.apply.mockRejectedValue(new Error('ambiguous timeout'));
    await h.service.review(row.id, HEAD, NOTICE, true);
    expect(await h.store.get(row.id)).toMatchObject({ status: 'unknown', active: true });
    h.advance(86400000);
    await h.store.expire(BAN, new Date(NOW + 86400000));
    await h.service.review(row.id, HEAD, NOTICE, true);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect((await h.store.get(row.id))?.active).toBe(true);
  });
  it('expires unreviewed requests without applying anything', async () => {
    const h = harness();
    const row = await h.submit();
    h.advance(3600001);
    expect(await h.service.review(row.id, HEAD, NOTICE, true)).toContain('expired');
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: row.id, status: 'expired', active: false }),
    );
  });
  it('refreshes already-expired messages and retries a failed edit without changing the decision', async () => {
    const h = harness();
    const row = await h.submit();
    h.advance(3600001);
    await h.store.expire(BAN, new Date(NOW + 3600001));
    h.update.mockRejectedValueOnce(new Error('Discord offline'));
    expect(await h.service.review(row.id, HEAD, NOTICE, false)).toContain('Message update failed');
    expect(await h.service.review(row.id, HEAD, NOTICE, true)).toContain('expired');
    expect(h.update).toHaveBeenCalledTimes(2);
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('publishes expiry before creating a replacement request for a still-active ban', async () => {
    const h = harness();
    h.store.ban.durationMinutes = 2880;
    const old = await h.submit('5000');
    h.advance(86400001);
    const replacement = await h.submit('5000');
    expect(replacement.id).not.toBe(old.id);
    expect(await h.store.get(old.id)).toMatchObject({ status: 'expired', active: false });
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: old.id, status: 'expired' }),
    );
    expect(h.update.mock.invocationCallOrder[0]).toBeLessThan(h.post.mock.invocationCallOrder[1]!);
    expect(h.apply).not.toHaveBeenCalled();
  });
  it('returns atomically expired Mongo rows for message updates without claiming decisions in progress', async () => {
    const now = new Date(NOW);
    const row = { id: 'expired', status: 'expired', active: false };
    const lean = vi.fn().mockResolvedValueOnce(row).mockResolvedValue(null);
    const update = vi.spyOn(EscalationModel, 'findOneAndUpdate').mockReturnValue({ lean } as never);
    expect(await new MongoEscalationStore().expire(BAN, now)).toEqual([row]);
    expect(update).toHaveBeenCalledWith(
      { banId: BAN, status: 'pending', expiresAt: { $lte: now } },
      { $set: { status: 'expired', active: false, outcome: 'Request expired; no action sent.' } },
      { new: true },
    );
  });
  it('uses conditional Mongo transitions and a unique active-ban index', async () => {
    const lean = vi.fn().mockResolvedValue(null);
    const update = vi.spyOn(EscalationModel, 'findOneAndUpdate').mockReturnValue({ lean } as never);
    await new MongoEscalationStore().transition('request', 'pending', { status: 'processing' });
    expect(update).toHaveBeenCalledWith(
      { id: 'request', status: 'pending' },
      { $set: { status: 'processing' } },
      { new: true },
    );
    expect(EscalationModel.schema.indexes()).toContainEqual([
      { banId: 1 },
      { unique: true, partialFilterExpression: { active: true } },
    ]);
  });
});

describe('escalation delivery orphans', () => {
  function gate() {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { wait, release };
  }
  const only = (h: ReturnType<typeof harness>) => [...h.store.rows.values()][0]!;
  /** Hold the notification write, either before it commits or after it commits but before the ack. */
  function holdNotificationSave(h: ReturnType<typeof harness>, when: 'before' | 'after') {
    const held = gate();
    const transition = h.store.transition.bind(h.store);
    vi.spyOn(h.store, 'transition').mockImplementation(async (id, from, patch) => {
      if (!patch.notification) return transition(id, from, patch);
      if (when === 'before') await held.wait;
      const row = await transition(id, from, patch);
      if (when === 'after') await held.wait;
      return row;
    });
    return held;
  }
  /** Durable state left by a process that died between create and the notification save. */
  async function crashedDelivery(h: ReturnType<typeof harness>) {
    const template = await h.submit();
    h.store.rows.clear();
    h.post.mockClear();
    const orphan: EscalationRequest = { ...template };
    delete orphan.notification;
    await h.store.create(orphan);
    const restarted = new EscalationService({
      config: h.cfg,
      store: h.store,
      identities: h.identities,
      getRoleIds: h.getRoleIds,
      apply: h.apply,
      post: h.post,
      update: h.update,
      now: () => NOW + elapsed,
    });
    let elapsed = 0;
    return {
      orphan,
      restarted,
      advance: (ms: number) => {
        elapsed += ms;
      },
    };
  }

  describe('create', () => {
    it('fails a create that commits after its deadline, without posting', async () => {
      vi.useFakeTimers();
      const h = harness();
      const create = h.store.create.bind(h.store);
      const held = gate();
      vi.spyOn(h.store, 'create').mockImplementation(async (row) => {
        await held.wait;
        await create(row);
      });
      const submit = h.submit().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5001);
      expect(await submit).toBeInstanceOf(Error);
      held.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(only(h)).toMatchObject({ status: 'failed', active: false });
      expect(h.post).not.toHaveBeenCalled();
    });
    it('names the request UUID when persistence is uncertain', async () => {
      vi.useFakeTimers();
      const h = harness();
      let id = '';
      vi.spyOn(h.store, 'create').mockImplementation((row) => {
        id = row.id;
        return new Promise(() => {});
      });
      const submit = h.submit().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5001);
      expect(id).not.toBe('');
      expect(String(await submit)).toContain(id);
    });
    it('cleans up a create that commits and then loses its connection', async () => {
      vi.useFakeTimers();
      const h = harness();
      const create = h.store.create.bind(h.store);
      const held = gate();
      vi.spyOn(h.store, 'create').mockImplementation(async (row) => {
        await held.wait;
        await create(row);
        throw new Error('connection reset');
      });
      const submit = h.submit().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5001);
      await submit;
      held.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(only(h)).toMatchObject({ status: 'failed', active: false });
    });
    it('re-reads a timed-out create that had committed and continues delivery', async () => {
      vi.useFakeTimers();
      const h = harness();
      const create = h.store.create.bind(h.store);
      vi.spyOn(h.store, 'create').mockImplementation(async (row) => {
        await create(row);
        await new Promise(() => {});
      });
      const submit = h.submit().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5001);
      expect(await submit).toMatchObject({ status: 'pending', notification: NOTICE });
      expect(h.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('Discord delivery', () => {
    it('retires only the review message when Discord delivers after the deadline', async () => {
      vi.useFakeTimers();
      const h = harness();
      const held = gate();
      h.post.mockImplementation(async () => {
        await held.wait;
        return NOTICE;
      });
      const submit = h.submit().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5001);
      expect(await submit).toBeInstanceOf(Error);
      expect(only(h)).toMatchObject({ status: 'failed', active: false });
      expect(h.update).not.toHaveBeenCalled();
      held.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.update).toHaveBeenCalledTimes(1);
      expect(h.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: only(h).id, status: 'failed' }),
        [NOTICE],
      );
      expect(only(h).notification).toBeUndefined();
    });
  });

  describe('notification persistence', () => {
    it('retires the message when the held write loses to cleanup', async () => {
      vi.useFakeTimers();
      const h = harness();
      const held = holdNotificationSave(h, 'before');
      const submit = h.submit().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5001);
      expect(String(await submit)).toContain('Could not publish');
      expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }), [
        NOTICE,
      ]);
      held.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(only(h)).toMatchObject({ status: 'failed', active: false });
      expect(only(h).notification).toBeUndefined();
    });
    it('keeps a request whose write committed but whose acknowledgement timed out', async () => {
      vi.useFakeTimers();
      const h = harness();
      holdNotificationSave(h, 'after');
      const submit = h.submit().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5001);
      expect(await submit).toMatchObject({ status: 'pending', notification: NOTICE });
      expect(only(h)).toMatchObject({ status: 'pending', active: true, notification: NOTICE });
      expect(h.update).not.toHaveBeenCalled();
    });
  });

  describe('cleanup failure', () => {
    function breakCleanup(h: ReturnType<typeof harness>) {
      const down = () => Promise.reject(new Error('database offline'));
      const transition = vi.spyOn(h.store, 'transition').mockImplementation(down);
      const fail = vi.spyOn(h.store, 'failUndelivered').mockImplementation(down);
      return () => {
        transition.mockRestore();
        fail.mockRestore();
      };
    }
    it('reports the request UUID instead of the database error', async () => {
      const h = harness();
      h.post.mockRejectedValue(new Error('offline'));
      breakCleanup(h);
      const error = await h.submit().catch((e: unknown) => e);
      expect(String(error)).toContain(only(h).id);
      expect(String(error)).not.toContain('database offline');
    });
    it('unblocks the ban on a later submission once the database is back', async () => {
      const h = harness();
      h.post.mockRejectedValueOnce(new Error('offline'));
      const restore = breakCleanup(h);
      await h.submit().catch(() => undefined);
      const orphan = only(h).id;
      expect(only(h)).toMatchObject({ status: 'pending', active: true });
      restore();
      h.advance(5 * 60_000);
      const replacement = await h.submit();
      expect(replacement).toMatchObject({ status: 'pending', notification: NOTICE });
      expect(h.store.rows.get(orphan)).toMatchObject({ status: 'failed', active: false });
    });
    it('leaves a posted message usable if the held write wins after all', async () => {
      vi.useFakeTimers();
      const h = harness();
      const held = holdNotificationSave(h, 'before');
      vi.spyOn(h.store, 'failUndelivered').mockRejectedValue(new Error('database offline'));
      const submit = h.submit().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5001);
      expect(String(await submit)).toContain(only(h).id);
      expect(h.update).not.toHaveBeenCalled();
      held.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(only(h)).toMatchObject({ status: 'pending', notification: NOTICE });
      expect(h.update).not.toHaveBeenCalled();
    });
  });

  describe('process restart', () => {
    it('does not touch an undelivered request that may still be in flight', async () => {
      const h = harness();
      const { orphan, restarted, advance } = await crashedDelivery(h);
      advance(10_000);
      await expect(restarted.submit(BAN, MOD, SOURCE, '120', 'Again')).rejects.toThrow(
        'may already exist',
      );
      expect(await h.store.get(orphan.id)).toMatchObject({ status: 'pending', active: true });
      expect(h.post).not.toHaveBeenCalled();
    });
    it('closes a stale undelivered request and accepts a replacement', async () => {
      const h = harness();
      const { orphan, restarted, advance } = await crashedDelivery(h);
      advance(5 * 60_000);
      const replacement = await restarted.submit(BAN, MOD, SOURCE, '120', 'Again');
      expect(replacement.id).not.toBe(orphan.id);
      expect(await h.store.get(orphan.id)).toMatchObject({ status: 'failed', active: false });
      expect(h.update).not.toHaveBeenCalled();
      expect(h.apply).not.toHaveBeenCalled();
    });
    it('closes an orphan past its expiry without stripping the report button', async () => {
      const h = harness();
      const { orphan, restarted, advance } = await crashedDelivery(h);
      h.store.ban.durationMinutes = 2880;
      orphan.expiresAt = new Date(NOW + 1000);
      h.store.rows.set(orphan.id, orphan);
      advance(5 * 60_000);
      await restarted.submit(BAN, MOD, SOURCE, '5000', 'Again');
      expect(await h.store.get(orphan.id)).toMatchObject({ status: 'failed', active: false });
      expect(h.update).not.toHaveBeenCalled();
    });
    it.each([true, false])(
      'asks a reviewer to wait while delivery may be in flight (approve=%s)',
      async (approve) => {
        const h = harness();
        const { orphan, restarted } = await crashedDelivery(h);
        await expect(restarted.review(orphan.id, HEAD, NOTICE, approve)).rejects.toThrow(
          'still being delivered',
        );
        expect(await h.store.get(orphan.id)).toMatchObject({ status: 'pending', active: true });
        expect(h.update).not.toHaveBeenCalled();
      },
    );
    it.each([true, false])(
      'closes a stale posted-but-unbound request when clicked (approve=%s)',
      async (approve) => {
        const h = harness();
        const { orphan, restarted, advance } = await crashedDelivery(h);
        advance(5 * 60_000);
        expect(await restarted.review(orphan.id, HEAD, NOTICE, approve)).toContain('not delivered');
        expect(await h.store.get(orphan.id)).toMatchObject({ status: 'failed', active: false });
        expect(h.update).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: orphan.id, status: 'failed' }),
          [NOTICE],
        );
        expect(h.apply).not.toHaveBeenCalled();
      },
    );
    it('retries retiring the message of a request that already failed', async () => {
      const h = harness();
      const { orphan, restarted } = await crashedDelivery(h);
      await h.store.failUndelivered({ id: orphan.id });
      h.update.mockRejectedValueOnce(new Error('Discord offline'));
      expect(await restarted.review(orphan.id, HEAD, NOTICE, true)).toContain(
        'Message update failed',
      );
      expect(await restarted.review(orphan.id, HEAD, NOTICE, true)).toContain('not delivered');
      expect(h.update).toHaveBeenCalledTimes(2);
    });
    it('refuses an unbound request clicked outside the escalation channel', async () => {
      const h = harness();
      const { orphan, restarted, advance } = await crashedDelivery(h);
      advance(5 * 60_000);
      await expect(restarted.review(orphan.id, HEAD, SOURCE, true)).rejects.toThrow(
        'Wrong escalation message',
      );
      expect(await h.store.get(orphan.id)).toMatchObject({ status: 'pending' });
      expect(h.update).not.toHaveBeenCalled();
    });
    it.each(['pending', 'processing', 'unknown'] as const)(
      'never closes a delivered %s request, however old',
      async (status) => {
        const h = harness();
        const row = await h.submit();
        h.store.rows.get(row.id)!.status = status;
        expect(
          await h.store.failUndelivered({ banId: BAN, before: new Date(NOW + 999_999_999) }),
        ).toBeNull();
        expect(await h.store.failUndelivered({ id: row.id })).toBeNull();
      },
    );
    it.each([
      [{ id: 'request' }, { id: 'request' }],
      [
        { banId: BAN, before: new Date(NOW) },
        { banId: BAN, date: { $lte: new Date(NOW) } },
      ],
    ])('closes undelivered Mongo rows conditionally: %j', async (match, selector) => {
      const lean = vi.fn().mockResolvedValue(null);
      const update = vi.spyOn(EscalationModel, 'findOneAndUpdate').mockReturnValue({
        lean,
      } as never);
      expect(await new MongoEscalationStore().failUndelivered(match)).toBeNull();
      expect(update).toHaveBeenCalledWith(
        { ...selector, status: 'pending', notification: { $exists: false } },
        {
          $set: {
            status: 'failed',
            active: false,
            outcome: 'Request was not delivered; no punishment was sent.',
          },
        },
        { new: true },
      );
    });
  });

  describe('concurrent approval', () => {
    it('reports the saved decision and never replays when approval beats a held acknowledgement', async () => {
      vi.useFakeTimers();
      const h = harness();
      const held = holdNotificationSave(h, 'after');
      const submit = h.submit().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1);
      const id = only(h).id;
      expect(await h.service.review(id, HEAD, NOTICE, true)).toContain('Applied');
      h.update.mockClear();
      await vi.advanceTimersByTimeAsync(5001);
      expect(await submit).toMatchObject({ id, status: 'approved', notification: NOTICE });
      held.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(only(h)).toMatchObject({ status: 'approved', active: false });
      expect(h.update).not.toHaveBeenCalled();
      expect(h.apply).toHaveBeenCalledTimes(1);
    });
    it('cannot approve a request after cleanup has closed it', async () => {
      const h = harness();
      const { orphan, restarted, advance } = await crashedDelivery(h);
      advance(5 * 60_000);
      await Promise.all([
        restarted.review(orphan.id, HEAD, NOTICE, true),
        restarted.review(orphan.id, HEAD, NOTICE, true),
      ]);
      expect(await h.store.transition(orphan.id, 'pending', { status: 'processing' })).toBeNull();
      expect(h.apply).not.toHaveBeenCalled();
    });
  });
});

describe('escalation moderation pipeline', () => {
  async function executorHarness() {
    const h = harness();
    const row = await h.submit();
    const events: PolicyAuditEvent[] = [];
    const policyStore: ModerationPolicyStore = {
      transact: (work) =>
        work({
          countPunishments: () => Promise.resolve(0),
          countAdminActions: () => Promise.resolve(0),
          append: (event) => {
            events.push(event);
            return Promise.resolve();
          },
        }),
      pendingNotifications: () => Promise.resolve([]),
      recordDelivery: async () => {},
    };
    const policy = new ModerationPolicy({
      limits: h.cfg.banLimits,
      servers: h.cfg.servers,
      roles: h.cfg.discord.roles,
      identities: h.identities,
      getRoleIds: h.getRoleIds,
      store: policyStore,
      postAudit: async () => {},
      now: () => NOW,
    });
    const persisted: PersistedPunishment[] = [];
    const pendingReports = new Set<string>();
    const moderationStore: ModerationStore = {
      persistPunishment: (record) => {
        persisted.push(record);
        pendingReports.add(record.idempotencyKey);
        return Promise.resolve({ inserted: true, punishment: record });
      },
      recordAdminAction: async () => {},
      claimReport: (key) => Promise.resolve(pendingReports.delete(key)),
      queryPunishments: () => Promise.resolve({ items: [], total: 0 }),
    };
    const punishments = new PunishmentService({
      store: moderationStore,
      clock: { now: () => NOW },
    });
    const send = vi
      .fn<Parameters<typeof createEscalationExecutor>[0]['manager']['send']>()
      .mockResolvedValueOnce(`${PLAYER}, 30`)
      .mockResolvedValueOnce('OK')
      .mockResolvedValue(`${PLAYER}, 120`);
    const state = { connected: true, serverName: 'EU' } as ServerLiveState;
    const apply = createEscalationExecutor({
      manager: { send, getServerState: () => state },
      policy,
      punishments,
      store: h.store,
    });
    return { ...h, row, events, persisted, moderationStore, punishments, send, state, apply };
  }
  it('uses real policy overrides and punishment attribution, with no unban command', async () => {
    const h = await executorHarness();
    expect((await h.apply(h.row, HEAD)).status).toBe('approved');
    expect(h.events[0]).toMatchObject({
      admitted: true,
      overrideRequested: true,
      admin: { discordId: HEAD.id },
    });
    expect(h.persisted[0]).toMatchObject({
      type: 'ban',
      durationMinutes: 120,
      admin: { discordId: HEAD.id },
      idempotencyKey: h.row.id,
    });
    expect(h.send.mock.calls.map((c) => c[1])).toEqual([
      'banlist',
      `ban ${PLAYER} 120 Repeated offense`,
      'banlist',
    ]);
  });
  it.each([
    ['a\u202Eb\u200Bc\u0085d\u2028e|f', 'a b c d e f'],
    ['a'.repeat(249) + '😀z', 'a'.repeat(249) + '😀'],
  ])(
    'sanitizes escalation wire reasons without splitting Unicode: %j',
    async (reason, expected) => {
      const h = await executorHarness();
      expect((await h.apply({ ...h.row, reason }, HEAD)).status).toBe('approved');
      expect(h.send.mock.calls[1]?.[1]).toBe(`ban ${PLAYER} 120 ${expected}`);
      expect(h.persisted[0]?.reason).toBe(reason);
    },
  );
  it('does not dispatch when the server is offline or the ban ended', async () => {
    const h = await executorHarness();
    const offline = createEscalationExecutor({
      manager: { send: h.send, getServerState: () => undefined },
      policy: { authorize: vi.fn() },
      punishments: h.punishments,
      store: h.store,
    });
    expect((await offline(h.row, HEAD)).status).toBe('failed');
    expect(h.send).not.toHaveBeenCalled();
    h.send.mockReset().mockResolvedValue('');
    expect((await h.apply(h.row, HEAD)).status).toBe('failed');
    expect(h.send).toHaveBeenCalledTimes(1);
  });
  it('verifies permanent extensions and records the permanent override', async () => {
    const h = await executorHarness();
    h.send
      .mockReset()
      .mockResolvedValueOnce(`${PLAYER}, 30`)
      .mockResolvedValueOnce('OK')
      .mockResolvedValue(`${PLAYER}, 0`);
    expect((await h.apply({ ...h.row, requestedMinutes: 0 }, HEAD)).status).toBe('approved');
    expect(h.persisted[0]).toMatchObject({ durationMinutes: 0, admin: { discordId: HEAD.id } });
    expect(h.events[0]).toMatchObject({ admitted: true, overrideRequested: true });
  });
  it('rechecks revoked policy grants before sending the ban', async () => {
    const h = await executorHarness();
    h.getRoleIds.mockResolvedValue([ROLE]);
    expect((await h.apply(h.row, HEAD)).status).toBe('failed');
    expect(h.send.mock.calls.map((c) => c[1])).toEqual(['banlist']);
    expect(h.persisted).toEqual([]);
  });
  it('does not treat rejected or unverified updates as successful', async () => {
    const h = await executorHarness();
    h.send.mockReset().mockResolvedValueOnce(`${PLAYER}, 30`).mockResolvedValue('Already banned');
    expect((await h.apply(h.row, HEAD)).status).toBe('failed');
    expect(h.persisted).toEqual([]);
    h.send
      .mockReset()
      .mockResolvedValueOnce(`${PLAYER}, 30`)
      .mockResolvedValueOnce('OK')
      .mockResolvedValue(`${PLAYER}, 30`);
    expect(
      (await h.apply({ ...h.row, id: '00000000-0000-4000-8000-000000000001' }, HEAD)).status,
    ).toBe('unknown');
    expect(h.persisted).toEqual([]);
  });
  it('distinguishes applied-but-unaudited bans from dispatch failure', async () => {
    const h = await executorHarness();
    vi.spyOn(h.moderationStore, 'persistPunishment').mockRejectedValue(new Error('DB down'));
    const result = await h.apply(h.row, HEAD);
    expect(result.status).toBe('unknown');
    expect(result.detail).toContain('Ban applied');
    expect(h.send).toHaveBeenCalledTimes(3);
  });
  it.each(['dispatch', 'readback'] as const)(
    'keeps the expected echo after uncertain %s',
    async (failure) => {
      const h = await executorHarness();
      h.send.mockReset().mockResolvedValueOnce(`${PLAYER}, 30`);
      if (failure === 'readback') h.send.mockResolvedValueOnce('OK');
      h.send.mockRejectedValueOnce(new Error('RCON timeout'));
      expect((await h.apply(h.row, HEAD)).status).toBe('unknown');
      const event = {
        type: 'punishment' as const,
        action: 'ban' as const,
        adminId: 'RCON',
        adminName: 'RCON',
        targetId: PLAYER,
        targetName: 'Player',
        durationMinutes: 120,
        reason: null,
        raw: 'test',
      };
      expect(await h.punishments.handlePunishmentBroadcast('eu', event)).toEqual({
        suppressed: true,
      });
      expect(h.persisted).toEqual([]);
      expect((await h.punishments.handlePunishmentBroadcast('eu', event)).suppressed).toBe(false);
      expect(h.persisted).toHaveLength(1);
    },
  );
  it('cancels its expectation only when the extension is explicitly rejected', async () => {
    const h = await executorHarness();
    h.send
      .mockReset()
      .mockResolvedValueOnce(`${PLAYER}, 30`)
      .mockResolvedValueOnce('Error: denied');
    expect((await h.apply(h.row, HEAD)).status).toBe('failed');
    expect(
      (
        await h.punishments.handlePunishmentBroadcast('eu', {
          type: 'punishment',
          action: 'ban',
          adminId: 'RCON',
          adminName: 'RCON',
          targetId: PLAYER,
          targetName: 'Player',
          durationMinutes: 60,
          reason: null,
          raw: 'independent action',
        })
      ).suppressed,
    ).toBe(false);
  });
  it('cancels only its own expected echo after a rejected dispatch', async () => {
    const h = await executorHarness();
    const input = {
      serverId: 'eu',
      type: 'ban' as const,
      targetId: PLAYER,
      admin: { source: 'unknown' as const, name: 'RCON' },
    };
    const cancel = h.punishments.registerCancellableExpectedEcho(input);
    h.punishments.registerExpectedEcho(input);
    cancel();
    cancel();
    const event = {
      type: 'punishment' as const,
      action: 'ban' as const,
      adminId: 'RCON',
      adminName: 'RCON',
      targetId: PLAYER,
      targetName: 'Player',
      durationMinutes: 60,
      reason: null,
      raw: 'test',
    };
    expect(await h.punishments.handlePunishmentBroadcast('eu', event)).toEqual({
      suppressed: true,
    });
    expect((await h.punishments.handlePunishmentBroadcast('eu', event)).suppressed).toBe(false);
  });
});
