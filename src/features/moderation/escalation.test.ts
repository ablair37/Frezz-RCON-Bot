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
  deliveryCandidates(now: Date, banId?: string) {
    return Promise.resolve(
      [...this.rows.values()]
        .filter(
          (row) =>
            (!banId || row.banId === banId) &&
            ((row.status === 'failed' && row.deliveryFailed && row.deliveryNeedsUpdate) ||
              (row.active &&
                ((row.status === 'delivering' &&
                  (row.deliveryDeadline?.getTime() ?? row.date.getTime() + 30_000) <=
                    now.getTime()) ||
                  (row.status === 'pending' &&
                    !row.notification?.messageId &&
                    row.date.getTime() + 30_000 <= now.getTime())))),
        )
        .sort((a, b) => Number(b.active) - Number(a.active) || a.date.getTime() - b.date.getTime())
        .slice(0, 20)
        .map((row) => structuredClone(row)),
    );
  }
  async failDelivery(id: string, now: Date, immediate = false) {
    const row = this.rows.get(id);
    const eligible =
      row?.active &&
      ((row.status === 'delivering' &&
        (immediate ||
          (row.deliveryDeadline?.getTime() ?? row.date.getTime() + 30_000) <= now.getTime())) ||
        (row.status === 'pending' &&
          !row.notification?.messageId &&
          row.date.getTime() + 30_000 <= now.getTime()));
    if (!row || !eligible) return null;
    return this.transition(id, row.status, {
      status: 'failed',
      active: false,
      deliveryFailed: true,
      deliveryNeedsUpdate: true,
      outcome: 'Delivery did not finish; this request cannot send a punishment.',
    });
  }
  deliveryUpdated(id: string, notification?: { channelId: string; messageId: string }) {
    const row = this.rows.get(id);
    if (
      row?.status === 'failed' &&
      row.deliveryFailed &&
      row.notification?.messageId === notification?.messageId &&
      row.notification?.channelId === notification?.channelId
    )
      row.deliveryNeedsUpdate = false;
    return Promise.resolve();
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
      processingAt: new Date(NOW),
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
    h.apply.mockImplementation((_request, _reviewer, attempt) => {
      attempt?.onDispatch();
      return Promise.reject(new Error('ambiguous timeout'));
    });
    await h.service.review(row.id, HEAD, NOTICE, true);
    expect(await h.store.get(row.id)).toMatchObject({ status: 'unknown', active: true });
    h.advance(86400000);
    await h.store.expire(BAN, new Date(NOW + 86400000));
    await h.service.review(row.id, HEAD, NOTICE, true);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect((await h.store.get(row.id))?.active).toBe(true);
  });
  it('records a pre-dispatch exception as failed and releases the active request', async () => {
    const h = harness();
    const row = await h.submit();
    h.apply.mockRejectedValue(new Error('policy unavailable'));
    await h.service.review(row.id, HEAD, NOTICE, true);
    expect(await h.store.get(row.id)).toMatchObject({ status: 'failed', active: false });
    await expect(h.submit()).resolves.toMatchObject({ status: 'pending' });
  });
  it('preserves an owner resolution when the final result loses the race', async () => {
    const h = harness();
    const row = await h.submit();
    h.apply.mockImplementation(async () => {
      await h.store.transition(row.id, 'processing', { status: 'resolved', active: false });
      return { status: 'approved', detail: 'Applied' };
    });
    expect(await h.service.review(row.id, HEAD, NOTICE, true)).toContain('resolved');
    expect(await h.store.get(row.id)).toMatchObject({ status: 'resolved', active: false });
    expect(h.update).not.toHaveBeenCalled();
  });
  it('aborts an executor that outlives the outer deadline before dispatch', async () => {
    vi.useFakeTimers();
    const h = harness();
    const row = await h.submit();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dispatch = vi.fn();
    h.apply.mockImplementation(async (_request, _reviewer, attempt) => {
      await gate;
      attempt?.signal.throwIfAborted();
      attempt?.onDispatch();
      dispatch();
      return { status: 'approved', detail: 'sent' };
    });
    const review = h.service.review(row.id, HEAD, NOTICE, true);
    await vi.advanceTimersByTimeAsync(60001);
    await review;
    expect(await h.store.get(row.id)).toMatchObject({ status: 'failed', active: false });
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(h.apply.mock.calls[0]?.[2]?.signal.aborted).toBe(true);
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
      .mockResolvedValueOnce('Command processed successfully.')
      .mockResolvedValue(`${PLAYER}, 120`);
    const state = { connected: true, serverName: 'EU' } as ServerLiveState;
    const apply = createEscalationExecutor({
      manager: { send, getServerState: () => state },
      policy,
      punishments,
      store: h.store,
    });
    return {
      ...h,
      row,
      events,
      persisted,
      moderationStore,
      punishments,
      send,
      state,
      apply,
      policy,
    };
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
  it('classifies the acknowledgement line without treating echoed reason text as rejection', async () => {
    const h = await executorHarness();
    h.send
      .mockReset()
      .mockResolvedValueOnce(`${PLAYER}, 30`)
      .mockResolvedValueOnce('Command processed successfully.\nReason: invalid behavior')
      .mockResolvedValue(`${PLAYER}, 120`);
    expect((await h.apply(h.row, HEAD)).status).toBe('approved');
  });
  it('verifies permanent extensions and records the permanent override', async () => {
    const h = await executorHarness();
    h.send
      .mockReset()
      .mockResolvedValueOnce(`${PLAYER}, 30`)
      .mockResolvedValueOnce('Command processed successfully.')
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
      .mockResolvedValueOnce('Command processed successfully.')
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
      if (failure === 'readback') h.send.mockResolvedValueOnce('Command processed successfully.');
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
  it.each(['Error: denied', 'Command not processed successfully'])(
    'cancels its expectation after explicit rejection %s',
    async (reply) => {
      const h = await executorHarness();
      h.send.mockReset().mockResolvedValueOnce(`${PLAYER}, 30`).mockResolvedValueOnce(reply);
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
    },
  );
  it.each(['OK', '', 'unrecognized reply'])(
    'keeps an unrecognized acknowledgement %j unknown even if readback would match',
    async (reply) => {
      const h = await executorHarness();
      h.send
        .mockReset()
        .mockResolvedValueOnce(`${PLAYER}, 30`)
        .mockResolvedValueOnce(reply)
        .mockResolvedValue(`${PLAYER}, 120`);
      expect((await h.apply(h.row, HEAD)).status).toBe('unknown');
      expect(h.send).toHaveBeenCalledTimes(2);
      expect(h.persisted).toEqual([]);
    },
  );
  it.each(['authorize', 'latestAction', 'echo'] as const)(
    'returns failed for a pre-dispatch %s exception',
    async (stage) => {
      const h = await executorHarness();
      if (stage === 'authorize')
        vi.spyOn(h.policy, 'authorize').mockRejectedValue(new Error('down'));
      if (stage === 'latestAction') h.store.latestAction.mockRejectedValue(new Error('down'));
      if (stage === 'echo')
        vi.spyOn(h.punishments, 'registerCancellableExpectedEcho').mockImplementation(() => {
          throw new Error('down');
        });
      expect((await h.apply(h.row, HEAD)).status).toBe('failed');
      expect(h.send.mock.calls.map((call) => call[1])).toEqual(['banlist']);
      expect(h.persisted).toEqual([]);
    },
  );
  it('allows admission within the policy deadline even when it exceeds five seconds', async () => {
    vi.useFakeTimers();
    const h = await executorHarness();
    h.getRoleIds.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 8000));
      return [HEAD_ROLE];
    });
    const apply = h.apply(h.row, HEAD);
    await vi.advanceTimersByTimeAsync(8001);
    expect((await apply).status).toBe('approved');
    expect(h.events).toHaveLength(1);
    expect(h.persisted).toHaveLength(1);
  });
  it('uses the policy admission deadline and never sends after late admission completes', async () => {
    vi.useFakeTimers();
    const h = await executorHarness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.getRoleIds.mockImplementation(async () => {
      await gate;
      return [HEAD_ROLE];
    });
    const apply = h.apply(h.row, HEAD);
    await vi.advanceTimersByTimeAsync(15001);
    expect((await apply).status).toBe('failed');
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.send.mock.calls.map((call) => call[1])).toEqual(['banlist']);
  });
  it('checks cancellation again after authorization and before registering an echo', async () => {
    const h = await executorHarness();
    const abort = new AbortController();
    const authorize = h.policy.authorize.bind(h.policy);
    vi.spyOn(h.policy, 'authorize').mockImplementation(async (input) => {
      const result = await authorize(input);
      abort.abort();
      return result;
    });
    const register = vi.spyOn(h.punishments, 'registerCancellableExpectedEcho');
    const onDispatch = vi.fn();
    expect((await h.apply(h.row, HEAD, { signal: abort.signal, onDispatch })).status).toBe(
      'failed',
    );
    expect(register).not.toHaveBeenCalled();
    expect(onDispatch).not.toHaveBeenCalled();
    expect(h.send.mock.calls.map((call) => call[1])).toEqual(['banlist']);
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

describe('durable escalation delivery', () => {
  it('requires a current grant for Deny cleanup and accepts a duration-only reviewer', async () => {
    const h = harness();
    const row = await h.submit();
    h.cfg.banLimits.overrides[0]!.permanent = false;
    Object.assign(h.store.rows.get(row.id)!, {
      status: 'failed',
      active: false,
      requestedMinutes: 0,
      deliveryFailed: true,
      deliveryNeedsUpdate: true,
    });
    const before = await h.store.get(row.id);
    await expect(h.service.prepareReview(row.id, MOD, NOTICE, false)).rejects.toThrow(
      'override grant is required',
    );
    await expect(h.service.prepareReview(row.id, HEAD, NOTICE, true)).rejects.toThrow(
      'override grant is required',
    );
    expect(await h.store.get(row.id)).toEqual(before);
    expect(h.update).not.toHaveBeenCalled();
    await h.service.prepareReview(row.id, HEAD, NOTICE, false);
    expect(await h.store.get(row.id)).toMatchObject({
      status: 'failed',
      active: false,
      deliveryNeedsUpdate: false,
    });
    expect(h.update).toHaveBeenCalledOnce();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('requires a current grant before a button expires a pending request', async () => {
    const h = harness();
    const row = await h.submit();
    h.advance(24 * 60 * 60 * 1000);
    await expect(h.service.review(row.id, MOD, NOTICE, true)).rejects.toThrow(
      'override grant is required',
    );
    expect(await h.store.get(row.id)).toMatchObject({ status: 'pending', active: true });
    expect(h.update).not.toHaveBeenCalled();
    await h.service.review(row.id, HEAD, NOTICE, true);
    expect(await h.store.get(row.id)).toMatchObject({ status: 'expired', active: false });
    expect(h.apply).not.toHaveBeenCalled();
  });

  it.each(['orphan', 'queued'] as const)(
    'requires a current review grant before %s button cleanup',
    async (kind) => {
      const h = harness();
      const row = await h.submit();
      Object.assign(
        h.store.rows.get(row.id)!,
        kind === 'orphan'
          ? {
              status: 'delivering',
              notification: undefined,
            }
          : {
              status: 'failed',
              active: false,
              deliveryFailed: true,
              deliveryNeedsUpdate: true,
            },
      );
      h.advance(31_000);
      const before = await h.store.get(row.id);
      await expect(h.service.review(row.id, MOD, NOTICE, true)).rejects.toThrow(
        'override grant is required',
      );
      expect(await h.store.get(row.id)).toEqual(before);
      expect(h.update).not.toHaveBeenCalled();
      expect(h.apply).not.toHaveBeenCalled();
      await h.service.review(row.id, HEAD, NOTICE, true);
      expect(await h.store.get(row.id)).toMatchObject({
        status: 'failed',
        active: false,
        deliveryNeedsUpdate: false,
      });
      expect(h.update).toHaveBeenCalledTimes(1);
      expect(h.apply).not.toHaveBeenCalled();
    },
  );

  it('retries queued cleanup when the saved failed notification is clicked', async () => {
    const h = harness();
    const row = await h.submit();
    Object.assign(h.store.rows.get(row.id)!, {
      status: 'failed',
      active: false,
      deliveryFailed: true,
      deliveryNeedsUpdate: true,
      outcome: 'Delivery did not finish; this request cannot send a punishment.',
    });
    await expect(
      h.service.review(row.id, HEAD, { ...NOTICE, messageId: 'wrong' }, true),
    ).rejects.toThrow('Wrong escalation message');
    expect(h.update).not.toHaveBeenCalled();
    h.update.mockRejectedValueOnce(new Error('Discord unavailable'));
    await h.service.review(row.id, HEAD, NOTICE, true);
    expect(h.update).toHaveBeenCalledTimes(1);
    expect((await h.store.get(row.id))?.deliveryNeedsUpdate).toBe(true);
    await h.service.review(row.id, HEAD, NOTICE, true);
    expect(h.update).toHaveBeenCalledTimes(2);
    expect(await h.store.get(row.id)).toMatchObject({
      status: 'failed',
      active: false,
      deliveryNeedsUpdate: false,
    });
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('asks a fresh legacy pending control to retry while delivery is being saved', async () => {
    const h = harness();
    const row = await h.submit();
    h.store.rows.get(row.id)!.notification = undefined;
    await expect(h.service.review(row.id, HEAD, NOTICE, true)).resolves.toContain(
      'delivery is still being saved; retry shortly',
    );
    expect(await h.store.get(row.id)).toMatchObject({ status: 'pending', active: true });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('retires and disables a late orphan notification clicked after restart', async () => {
    const h = harness();
    const row = await h.submit();
    Object.assign(h.store.rows.get(row.id)!, { status: 'delivering', notification: undefined });
    h.advance(31_000);
    expect(await h.service.review(row.id, HEAD, NOTICE, true)).toContain('cannot send');
    expect(await h.store.get(row.id)).toMatchObject({
      status: 'failed',
      active: false,
      notification: NOTICE,
    });
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({ notification: NOTICE, deliveryFailed: true }),
    );
  });

  it('does not resurrect delivery when a held notification save commits after retirement', async () => {
    vi.useFakeTimers();
    const h = harness();
    const transition = h.store.transition.bind(h.store);
    let release!: () => void;
    vi.spyOn(h.store, 'transition').mockImplementation(async (id, from, patch) => {
      if (from === 'delivering' && patch.notification)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return transition(id, from, patch);
    });
    const submit = h.submit().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await submit).toBeInstanceOf(Error);
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect([...h.store.rows.values()][0]).toMatchObject({ status: 'failed', active: false });
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('recovers after a cleanup write fails and the original process is gone', async () => {
    const h = harness();
    h.post.mockRejectedValue(new Error('Discord unavailable'));
    const cleanup = vi
      .spyOn(h.store, 'failDelivery')
      .mockRejectedValue(new Error('database unavailable'));
    const failure = await h.submit().catch((error: Error) => error);
    const row = [...h.store.rows.values()][0]!;
    expect((failure as Error).message).toContain(row.id);
    expect(row.status).toBe('delivering');
    cleanup.mockRestore();
    const restarted = new EscalationService({
      config: h.cfg,
      store: h.store,
      identities: h.identities,
      getRoleIds: h.getRoleIds,
      apply: h.apply,
      post: h.post,
      update: h.update,
      now: () => NOW + 31_000,
    });
    await restarted.recoverDelivery();
    expect(await h.store.get(row.id)).toMatchObject({ status: 'failed', active: false });
  });

  it('retires a create that commits after its deadline and reports its UUID', async () => {
    vi.useFakeTimers();
    const h = harness();
    const create = h.store.create.bind(h.store);
    let release!: () => void;
    let id = '';
    vi.spyOn(h.store, 'create').mockImplementation(async (row) => {
      id = row.id;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await create(row);
    });
    const submit = h.submit().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(5001);
    expect(((await submit) as Error).message).toContain(id);
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(await h.store.get(id)).toMatchObject({ status: 'failed', active: false });
    expect(h.post).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('cleans up a late Discord message and keeps the failed row inactive', async () => {
    vi.useFakeTimers();
    const h = harness();
    let release!: () => void;
    h.post.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(NOTICE);
        }),
    );
    const submit = h.submit().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await submit).toBeInstanceOf(Error);
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect([...h.store.rows.values()][0]).toMatchObject({
      status: 'failed',
      active: false,
      notification: NOTICE,
    });
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', notification: NOTICE }),
    );
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('reads back a notification save that committed despite a lost acknowledgement', async () => {
    vi.useFakeTimers();
    const h = harness();
    const transition = h.store.transition.bind(h.store);
    vi.spyOn(h.store, 'transition').mockImplementation(async (id, from, patch) => {
      const saved = await transition(id, from, patch);
      if (patch.notification) await new Promise(() => undefined);
      return saved;
    });
    const submit = h.submit().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await submit).toMatchObject({ status: 'pending', active: true, notification: NOTICE });
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('recovers persisted undelivered rows using a fresh service after restart', async () => {
    const h = harness();
    const row = await h.submit();
    Object.assign(h.store.rows.get(row.id)!, { status: 'pending', notification: undefined });
    h.advance(31_000);
    // New instance, same durable store: no promise callback from the old instance.
    const restarted = new EscalationService({
      config: h.cfg,
      store: h.store,
      identities: h.identities,
      getRoleIds: h.getRoleIds,
      apply: h.apply,
      post: h.post,
      update: h.update,
      now: () => NOW + 31_000,
    });
    await restarted.recoverDelivery(BAN);
    expect(await h.store.get(row.id)).toMatchObject({ status: 'failed', active: false });
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('retains cleanup work durably when editing the message fails', async () => {
    vi.useFakeTimers();
    const h = harness();
    let release!: () => void;
    h.post.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(NOTICE);
        }),
    );
    h.update.mockRejectedValue(new Error('Discord unavailable'));
    const submit = h.submit().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(5001);
    await submit;
    release();
    await vi.advanceTimersByTimeAsync(1);
    const row = [...h.store.rows.values()][0]!;
    expect(row).toMatchObject({ status: 'failed', deliveryNeedsUpdate: true });
    h.update.mockResolvedValue(undefined);
    await h.service.recoverDelivery(BAN);
    expect(await h.store.get(row.id)).toMatchObject({ deliveryNeedsUpdate: false });
  });

  it('never retires a notification that was claimed while its acknowledgement was delayed', async () => {
    vi.useFakeTimers();
    const h = harness();
    const transition = h.store.transition.bind(h.store);
    vi.spyOn(h.store, 'transition').mockImplementation(async (id, from, patch) => {
      const saved = await transition(id, from, patch);
      if (patch.notification) {
        await transition(id, 'pending', { status: 'processing', reviewerId: HEAD.id });
        await new Promise(() => undefined);
      }
      return saved;
    });
    const submit = h.submit().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(5001);
    const result = await submit;
    expect(result).toMatchObject({ status: 'processing', active: true, notification: NOTICE });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
  });
});
