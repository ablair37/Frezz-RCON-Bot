import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose, { type ClientSession } from 'mongoose';
import { randomUUID } from 'node:crypto';
import type { BanLimitsConfig, BanLimitOverrideConfig } from '../../config/index.js';
import type { CanonicalAdminIdentity } from '../identity/index.js';
import { ModerationPolicy, buildPolicyAuditPayload } from './policy.js';
import {
  PolicyAuditModel,
  MongoModerationPolicyStore,
  adminCountPipelines,
} from './policy-store.js';
import { createPunishmentPolicyCheck } from './policy-adapter.js';
import { createPolicyWebhookPoster } from './policy-webhook.js';
import type {
  ModerationPolicyOptions,
  ModerationPolicyRequest,
  ModerationPolicyStore,
  PolicyAuditEvent,
  PolicyTransaction,
} from './policy-types.js';

const PLAYER = 'AABBCCDDEEFF0011';
const ADMIN = '1122334455667788';
const DISCORD = '123456789012345678';
const ROLE = '223456789012345678';
const NOW = Date.parse('2026-12-15T12:00:00Z');

function limits(extra: Partial<BanLimitsConfig> = {}): BanLimitsConfig {
  return {
    enabled: true,
    allowPermanent: false,
    maxBanDurationMinutes: 60,
    maxMuteDurationMinutes: 60,
    perTargetWindow: { windowHours: 24 },
    perAdminWindow: { maxActions: 2, windowMinutes: 10, autoLockout: true, alertOnTrip: true },
    overrides: [],
    ...extra,
  };
}
function grant(extra: Partial<BanLimitOverrideConfig> = {}): BanLimitOverrideConfig {
  return {
    role: 'Head Admin',
    bypassBanLimits: false,
    durationCap: false,
    permanent: false,
    perTargetWindow: false,
    perAdminWindow: false,
    ...extra,
  };
}
function request(extra: Partial<ModerationPolicyRequest> = {}): ModerationPolicyRequest {
  return {
    serverIds: ['eu'],
    type: 'ban',
    playFabId: PLAYER,
    durationMinutes: 15,
    actor: { source: 'discord', discordId: DISCORD, name: 'Admin' },
    ...extra,
  };
}

/** Serialize transactions and roll back appends on errors, like the production Mongo gate. */
function memoryStore() {
  const events: PolicyAuditEvent[] = [];
  const history: { id: string; date: Date; admin: CanonicalAdminIdentity }[] = [];
  let queue = Promise.resolve();
  const countPunishments = vi.fn<PolicyTransaction['countPunishments']>().mockResolvedValue(0);
  const store: ModerationPolicyStore = {
    async transact(work) {
      let unlock!: () => void;
      const prior = queue;
      queue = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      await prior;
      const additions: PolicyAuditEvent[] = [];
      try {
        const result = await work({
          countPunishments,
          countAdminActions(admin, since) {
            const same = (a: CanonicalAdminIdentity) =>
              (admin.playFabId !== undefined && admin.playFabId === a.playFabId) ||
              (admin.discordId !== undefined && admin.discordId === a.discordId);
            const rows = history.filter((r) => same(r.admin) && r.date >= since);
            const admissions = events.filter(
              (e) =>
                e.admitted &&
                same(e.admin) &&
                e.date >= since &&
                !history.some((r) => r.id === e.id),
            );
            return Promise.resolve(new Set(rows.map((r) => r.id)).size + admissions.length);
          },
          append(event) {
            additions.push(structuredClone(event));
            return Promise.resolve();
          },
        });
        events.push(...additions);
        return result;
      } finally {
        unlock();
      }
    },
    pendingNotifications(now, max) {
      return Promise.resolve(
        structuredClone(events.filter((e) => e.pending && e.nextAttemptAt <= now).slice(0, max)),
      );
    },
    recordDelivery(id, channels, nextAttemptAt) {
      const event = events.find((e) => e.id === id)!;
      event.deliveredChannels = [...new Set([...event.deliveredChannels, ...channels])];
      event.pending = event.notifyChannels.some((c) => !event.deliveredChannels.includes(c));
      event.nextAttemptAt = nextAttemptAt;
      event.attempts++;
      return Promise.resolve();
    },
  };
  return { store, events, history, countPunishments };
}
function harness(extra: Partial<ModerationPolicyOptions> = {}) {
  const memory = memoryStore();
  let now = NOW;
  const admin: CanonicalAdminIdentity = {
    canonicalKey: `playfab:${ADMIN}`,
    playFabId: ADMIN,
    discordId: DISCORD,
    displayName: 'Admin',
  };
  const identities = { resolveIdentity: vi.fn().mockResolvedValue(admin) };
  const getRoleIds = vi.fn().mockResolvedValue([ROLE]);
  const postAudit = vi.fn<ModerationPolicyOptions['postAudit']>().mockResolvedValue(undefined);
  const options: ModerationPolicyOptions = {
    limits: limits(),
    roles: [{ name: 'Head Admin', ids: [ROLE] }],
    servers: [
      { id: 'eu', logChannels: { audit: 'audit-eu' } },
      { id: 'na', logChannels: { punishments: 'punish-na' } },
    ],
    identities,
    getRoleIds,
    postAudit,
    store: memory.store,
    now: () => now,
    ...extra,
  };
  const policy = new ModerationPolicy(options);
  const dispatch = vi.fn().mockResolvedValue('sent');
  return {
    ...memory,
    options,
    policy,
    dispatch,
    identities,
    getRoleIds,
    postAudit,
    admin,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('moderation admission', () => {
  it('counts Discord + linked in-game/console actions across servers with an exact rolling boundary', async () => {
    const h = harness();
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(true);
    expect(
      (
        await h.policy.execute(
          request({
            serverIds: ['na'],
            type: 'mute',
            actor: { source: 'ingame', playFabId: ADMIN.toLowerCase(), name: 'Same admin' },
          }),
          h.dispatch,
        )
      ).allowed,
    ).toBe(true);
    const third = await h.policy.execute(
      request({ actor: { source: 'console', playFabId: ADMIN, name: 'Admin' } }),
      h.dispatch,
    );
    expect(third).toMatchObject({
      allowed: false,
      barriers: [{ limit: 'admin_window', count: 2, max: 2, overridden: false }],
    });
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    h.advance(600_000);
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(false); // inclusive cutoff
    h.advance(1);
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(true);
    expect(h.events.filter((e) => e.admitted)).toHaveLength(3);
  });

  it('reserves before dispatch so concurrent cross-channel requests cannot take the same last slot', async () => {
    const h = harness({
      limits: limits({
        perAdminWindow: { maxActions: 1, windowMinutes: 10, autoLockout: true, alertOnTrip: true },
      }),
    });
    let finish!: () => void;
    const hold = new Promise<void>((resolve) => {
      finish = resolve;
    });
    h.dispatch.mockImplementation(() => hold);
    const first = h.policy.execute(request(), h.dispatch);
    await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledOnce());
    const second = await h.policy.execute(
      request({ serverIds: ['na'], actor: { source: 'ingame', playFabId: ADMIN, name: 'Admin' } }),
      h.dispatch,
    );
    expect(second.allowed).toBe(false);
    finish();
    await first;
    expect(h.dispatch).toHaveBeenCalledOnce();
  });

  it('counts existing punishment history and does not double-count a matching admission', async () => {
    const h = harness();
    const first = await h.policy.execute(request(), h.dispatch);
    if (!first.allowed) throw new Error('fixture');
    h.history.push({ id: first.admission.id, date: new Date(NOW), admin: h.admin });
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(true);
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(false);
  });

  it('includes prior Discord-only actions after the identity becomes linked', async () => {
    const h = harness();
    h.history.push({
      id: 'old',
      date: new Date(NOW),
      admin: { canonicalKey: `discord:${DISCORD}`, discordId: DISCORD, displayName: 'Before link' },
    });
    await h.policy.execute(
      request({ actor: { source: 'ingame', playFabId: ADMIN, name: 'Admin' } }),
      h.dispatch,
    );
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(false);
  });

  it('checks every global/sync destination before one fan-out callback and counts one logical admission', async () => {
    const h = harness({
      servers: [{ id: 'eu' }, { id: 'na', banLimits: { maxBanDurationMinutes: 10 } }],
    });
    const result = await h.policy.execute(
      request({ serverIds: ['eu', 'na'], type: 'globalban' }),
      h.dispatch,
    );
    expect(result).toMatchObject({
      allowed: false,
      barriers: [{ serverId: 'na', limit: 'duration_cap' }],
    });
    expect(h.dispatch).not.toHaveBeenCalled();
    await h.policy.execute(
      request({ serverIds: ['eu', 'na', 'eu'], type: 'globalmute', durationMinutes: 5 }),
      h.dispatch,
    );
    await h.policy.execute(
      request({ serverIds: ['eu', 'na'], type: 'ban', durationMinutes: 5 }),
      h.dispatch,
    );
    expect((await h.policy.execute(request({ durationMinutes: 5 }), h.dispatch)).allowed).toBe(
      false,
    );
    expect(h.events.filter((e) => e.admitted)).toHaveLength(2);
  });

  it('keeps unsuccessful/unknown dispatch attempts in the window and never retries RCON', async () => {
    const h = harness({
      limits: limits({
        perAdminWindow: { maxActions: 1, windowMinutes: 10, autoLockout: true, alertOnTrip: true },
      }),
    });
    h.dispatch.mockRejectedValue(new Error('unknown outcome'));
    await expect(h.policy.execute(request(), h.dispatch)).rejects.toThrow('unknown outcome');
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(false);
    expect(h.dispatch).toHaveBeenCalledOnce();
  });

  it('fails closed on identity, history, and audit storage errors', async () => {
    const h = harness();
    h.identities.resolveIdentity.mockRejectedValueOnce(new Error('unavailable'));
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(false);
    h.options.limits.banDurationCapsMinutes = [15];
    h.countPunishments.mockRejectedValueOnce(new Error('unavailable'));
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(false);
    vi.spyOn(h.store, 'transact').mockRejectedValueOnce(new Error('audit unavailable'));
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(false);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each([-1, 0.1, NaN, Infinity, 2_147_483_648])(
    'rejects duration %s even with limits disabled',
    async (durationMinutes) => {
      const h = harness({ limits: limits({ enabled: false }) });
      expect((await h.policy.execute(request({ durationMinutes }), h.dispatch)).allowed).toBe(
        false,
      );
      expect(h.dispatch).not.toHaveBeenCalled();
    },
  );

  it('rejects unconfigured destinations and conflicting identity enrichment', async () => {
    const h = harness();
    expect((await h.policy.execute(request({ serverIds: ['missing'] }), h.dispatch)).allowed).toBe(
      false,
    );
    h.identities.resolveIdentity.mockResolvedValueOnce({ ...h.admin, discordId: ROLE });
    expect((await h.policy.execute(request(), h.dispatch)).allowed).toBe(false);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('keeps alert-only admin windows distinct from an authorized override', async () => {
    const h = harness({
      limits: limits({
        perAdminWindow: { maxActions: 1, windowMinutes: 10, autoLockout: false, alertOnTrip: true },
      }),
    });
    await h.policy.execute(request(), h.dispatch);
    const next = await h.policy.execute(request(), h.dispatch);
    expect(next).toMatchObject({
      allowed: true,
      admission: { barriers: [{ limit: 'admin_window', enforced: false, overridden: false }] },
    });
    await h.policy.flushNotifications();
    expect(h.postAudit).toHaveBeenCalledOnce();
  });
});

describe('explicit scoped overrides', () => {
  it('does not bypass limits merely because the admin holds a grant', async () => {
    const h = harness({ limits: limits({ overrides: [grant({ bypassBanLimits: true })] }) });
    expect((await h.policy.execute(request({ durationMinutes: 0 }), h.dispatch)).allowed).toBe(
      false,
    );
    expect(h.getRoleIds).not.toHaveBeenCalled();
    const result = await h.policy.execute(
      request({ durationMinutes: 0, override: { confirmed: true, reason: 'Reviewed appeal' } }),
      h.dispatch,
    );
    expect(result).toMatchObject({
      allowed: true,
      admission: {
        overrideReason: 'Reviewed appeal',
        barriers: [{ limit: 'permanent_not_allowed', overridden: true }],
      },
    });
    expect(h.getRoleIds).toHaveBeenCalledWith(DISCORD);
  });

  it('requires a matching grant for every barrier and names an unauthorized barrier', async () => {
    const h = harness({
      limits: limits({
        overrides: [grant({ durationCap: true })],
        perTargetWindow: { maxBans: 1, windowHours: 24 },
      }),
    });
    h.countPunishments.mockResolvedValue(1);
    const result = await h.policy.execute(
      request({ durationMinutes: 100, override: { confirmed: true } }),
      h.dispatch,
    );
    expect(result).toMatchObject({
      allowed: false,
      barriers: [
        { limit: 'duration_cap', overridden: true },
        { limit: 'target_window', overridden: false },
      ],
    });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('supports explicit Discord and PlayFab grants across linked channels', async () => {
    for (const entry of [
      grant({ role: undefined, discordUserId: DISCORD, permanent: true }),
      grant({ role: undefined, playfabId: ADMIN.toLowerCase(), permanent: true }),
    ]) {
      const h = harness({ limits: limits({ overrides: [entry] }) });
      expect(
        (
          await h.policy.execute(
            request({
              actor: { source: 'ingame', playFabId: ADMIN, name: 'Admin' },
              durationMinutes: 0,
              override: { confirmed: true },
            }),
            h.dispatch,
          )
        ).allowed,
      ).toBe(true);
      expect(h.getRoleIds).not.toHaveBeenCalled();
    }
  });

  it('limits both role scopes and grant scopes on global fan-out', async () => {
    for (const scopedRole of [true, false]) {
      const h = harness({
        roles: [{ name: 'Head Admin', ids: [ROLE], ...(scopedRole ? { servers: ['eu'] } : {}) }],
        limits: limits({
          overrides: [grant({ permanent: true, ...(!scopedRole ? { servers: ['eu'] } : {}) })],
        }),
      });
      const result = await h.policy.execute(
        request({
          serverIds: ['eu', 'na'],
          type: 'globalban',
          durationMinutes: 0,
          override: { confirmed: true },
        }),
        h.dispatch,
      );
      expect(result.allowed).toBe(false);
      expect(h.dispatch).not.toHaveBeenCalled();
      expect(h.events[0]?.barriers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ serverId: 'na', limit: 'unauthorized_override' }),
        ]),
      );
    }
  });

  it('treats multiple identity selectors as AND and refuses missing current roles', async () => {
    const h = harness({
      limits: limits({ overrides: [grant({ discordUserId: ROLE, permanent: true })] }),
    });
    expect(
      (
        await h.policy.execute(
          request({ durationMinutes: 0, override: { confirmed: true } }),
          h.dispatch,
        )
      ).allowed,
    ).toBe(false);
    h.getRoleIds.mockRejectedValueOnce(new Error('guild unavailable'));
    expect(
      (
        await h.policy.execute(
          request({ durationMinutes: 0, override: { confirmed: true } }),
          h.dispatch,
        )
      ).allowed,
    ).toBe(false);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('audits explicit per-admin-window overrides and preserves configured server limits', async () => {
    const h = harness({
      limits: limits({ overrides: [grant({ perAdminWindow: true })] }),
      servers: [
        {
          id: 'eu',
          banLimits: { perAdminWindow: { maxActions: 1 } },
          logChannels: { overrides: 'overrides' },
        },
        { id: 'na' },
      ],
    });
    await h.policy.execute(request(), h.dispatch);
    const result = await h.policy.execute(request({ override: { confirmed: true } }), h.dispatch);
    expect(result).toMatchObject({
      allowed: true,
      admission: {
        barriers: [{ limit: 'admin_window', count: 1, overridden: true }],
        notifyChannels: ['overrides'],
      },
    });
    expect((await h.policy.execute(request({ serverIds: ['na'] }), h.dispatch)).allowed).toBe(
      false,
    );
  });
});

describe('durable audit delivery', () => {
  it('stores denial details and retries failures without blocking dispatch or duplicating completed channels', async () => {
    const h = harness();
    h.postAudit.mockImplementation((channel: string) => {
      if (channel === 'punish-na') return Promise.reject(new Error('secret webhook token'));
      return Promise.resolve();
    });
    await h.policy.execute(request({ serverIds: ['eu', 'na'], durationMinutes: 0 }), h.dispatch);
    await h.policy.flushNotifications();
    expect(h.events[0]).toMatchObject({
      admitted: false,
      pending: true,
      deliveredChannels: ['audit-eu'],
      attempts: 1,
    });
    h.advance(1001);
    h.postAudit.mockResolvedValue(undefined);
    await h.policy.flushNotifications();
    expect(h.events[0]).toMatchObject({ pending: false, attempts: 2 });
    expect(h.postAudit.mock.calls.map((c) => c[0])).toEqual(['audit-eu', 'punish-na', 'punish-na']);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('bounds a hung webhook without delaying an authorized override', async () => {
    vi.useFakeTimers();
    const h = harness({
      limits: limits({ overrides: [grant({ permanent: true })] }),
      notificationTimeoutMs: 50,
    });
    h.postAudit.mockImplementation(() => new Promise(() => {}));
    const result = await h.policy.execute(
      request({ durationMinutes: 0, override: { confirmed: true } }),
      h.dispatch,
    );
    expect(result.allowed).toBe(true);
    expect(h.dispatch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(51);
    await h.policy.flushNotifications();
    expect(h.events[0]?.pending).toBe(true);
    expect((h.postAudit.mock.calls[0]?.[2] as AbortSignal).aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('escapes names, links, mentions and multiline reasons and bounds the audit payload', async () => {
    const h = harness({ limits: limits({ overrides: [grant({ permanent: true })] }) });
    h.identities.resolveIdentity.mockResolvedValueOnce({
      ...h.admin,
      displayName: '[Admin](https://evil.test) @everyone',
    });
    await h.policy.execute(
      request({
        durationMinutes: 0,
        override: {
          confirmed: true,
          reason: '\n@here [click](https://evil.test) ' + 'x'.repeat(5000),
        },
      }),
      h.dispatch,
    );
    const payload = buildPolicyAuditPayload(h.events[0]!);
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.embeds[0]?.description).toContain(
      '\\[Admin\\]\\(https://evil.test\\) @\u200beveryone',
    );
    expect(payload.embeds[0]?.description.length).toBeLessThanOrEqual(4000);
    expect(h.events[0]?.overrideReason?.length).toBeLessThanOrEqual(400);
  });
});

describe('Mongo policy persistence', () => {
  it('queries both identity aliases across servers and joins admissions by exact idempotency key', () => {
    const admin = {
      canonicalKey: `playfab:${ADMIN}`,
      playFabId: ADMIN,
      discordId: DISCORD,
      displayName: 'Admin',
    };
    const pipelines = adminCountPipelines(admin, new Date(NOW));
    expect(pipelines.history[0]).toEqual({
      $match: {
        $or: [{ 'admin.playFabId': ADMIN }, { 'admin.discordId': DISCORD }],
        date: { $gte: new Date(NOW) },
        type: { $in: ['ban', 'mute', 'globalban', 'globalmute'] },
      },
    });
    expect(pipelines.admissions[1]).toEqual({
      $lookup: {
        from: 'punishments',
        localField: 'id',
        foreignField: 'idempotencyKey',
        as: 'recorded',
      },
    });
    expect(JSON.stringify(pipelines)).not.toContain('$regex');
  });

  it('declares durable event identity, rolling-window and retry indexes without a TTL on audits', () => {
    const indexes = PolicyAuditModel.schema.indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([
        [{ id: 1 }, { unique: true }],
        [{ 'admin.playFabId': 1, admitted: 1, date: -1 }, {}],
        [{ 'admin.discordId': 1, admitted: 1, date: -1 }, {}],
        [{ pending: 1, nextAttemptAt: 1 }, {}],
      ]),
    );
    expect(indexes.some(([, options]) => options.expireAfterSeconds !== undefined)).toBe(false);
  });
});

describe('admission integration and retry boundaries', () => {
  it('maps the in-game pre-send hook to admission with the same punishment idempotency key', async () => {
    const h = harness();
    const check = createPunishmentPolicyCheck(h.policy);
    const idempotencyKey = randomUUID();
    const result = await check({
      serverId: 'eu',
      playerId: PLAYER,
      type: 'ban',
      durationMinutes: 15,
      admin: { source: 'ingame', playFabId: ADMIN, name: 'Admin' },
      idempotencyKey,
    });
    expect(result).toEqual({ allowed: true });
    expect(h.events[0]).toMatchObject({
      id: idempotencyKey,
      source: 'ingame',
      admin: { discordId: DISCORD, playFabId: ADMIN },
    });
  });

  it('requires an explicit global destination set and rejects fake system actors', async () => {
    const h = harness();
    const input = {
      serverId: 'GLOBAL',
      playerId: PLAYER,
      type: 'globalban',
      durationMinutes: 15,
      admin: { source: 'discord' as const, discordId: DISCORD },
      idempotencyKey: randomUUID(),
    };
    expect(await createPunishmentPolicyCheck(h.policy)(input)).toMatchObject({ allowed: false });
    expect(
      await createPunishmentPolicyCheck(h.policy, () => ({ serverIds: ['eu', 'na'] }))(input),
    ).toEqual({ allowed: true });
    expect(
      await createPunishmentPolicyCheck(h.policy)({
        ...input,
        serverId: 'eu',
        type: 'ban',
        admin: { source: 'system', name: 'Bot' },
      }),
    ).toMatchObject({ allowed: false });
  });

  it('does not repeat dispatch when Mongo retries a transaction callback', async () => {
    const h = harness();
    const append = vi.fn<PolicyTransaction['append']>().mockResolvedValue(undefined);
    const tx: PolicyTransaction = {
      countPunishments: h.countPunishments,
      countAdminActions: () => Promise.resolve(0),
      append,
    };
    vi.spyOn(h.store, 'transact').mockImplementation(async (work) => {
      await work(tx); // simulated aborted snapshot
      return work(tx); // committed retry
    });
    await h.policy.execute(request(), h.dispatch);
    expect(append).toHaveBeenCalledTimes(2);
    expect(append.mock.calls[0]?.[0].id).toBe(append.mock.calls[1]?.[0].id);
    expect(h.dispatch).toHaveBeenCalledOnce();
  });

  it('bounds unresolved identity and does not dispatch after late database completion', async () => {
    vi.useFakeTimers();
    const h = harness({ admissionTimeoutMs: 50 });
    h.identities.resolveIdentity.mockImplementationOnce(() => new Promise(() => {}));
    const first = h.policy.execute(request(), h.dispatch);
    await vi.advanceTimersByTimeAsync(51);
    expect((await first).allowed).toBe(false);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const transact = h.store.transact.bind(h.store);
    vi.spyOn(h.store, 'transact').mockImplementationOnce(async (work) => {
      await pending;
      return transact(work);
    });
    const second = h.policy.execute(request(), h.dispatch);
    await vi.advanceTimersByTimeAsync(51);
    expect((await second).allowed).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('uses a shared Mongo write gate and always ends the transaction session', async () => {
    const store = new MongoModerationPolicyStore();
    vi.spyOn(store, 'initialize').mockResolvedValue(undefined);
    const session = {
      withTransaction: vi.fn(async (work: () => Promise<string>) => work()),
      endSession: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(mongoose, 'startSession').mockResolvedValue(session as unknown as ClientSession);
    const gate = mongoose.model('ModerationPolicyGate');
    const update = vi
      .spyOn(gate, 'updateOne')
      .mockReturnValue({ exec: () => Promise.resolve({ matchedCount: 1 }) } as never);
    const result = await store.transact(() => Promise.resolve('committed'));
    expect(result).toBe('committed');
    expect(update).toHaveBeenCalledWith(
      { _id: 'admission' },
      { $inc: { revision: 1 } },
      { session },
    );
    expect(session.withTransaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
      }),
    );
    expect(session.endSession).toHaveBeenCalledOnce();
    update.mockReturnValueOnce({ exec: () => Promise.resolve({ matchedCount: 0 }) } as never);
    const work = vi.fn();
    await expect(store.transact(work)).rejects.toThrow('Policy gate unavailable');
    expect(work).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(2);
  });

  it('executes the Mongoose 9 delivery update as a pipeline and preserves previous deliveries', async () => {
    const update = vi.spyOn(PolicyAuditModel.collection, 'updateOne').mockResolvedValue({
      acknowledged: true,
      matchedCount: 1,
      modifiedCount: 1,
      upsertedCount: 0,
      upsertedId: null,
    });
    const store = new MongoModerationPolicyStore();
    await store.recordDelivery('audit-id', ['channel'], new Date(NOW));
    expect(update).toHaveBeenCalledWith(
      { id: 'audit-id' },
      expect.arrayContaining([
        {
          $set: {
            deliveredChannels: { $setUnion: ['$deliveredChannels', { $literal: ['channel'] }] },
            nextAttemptAt: new Date(NOW),
            attempts: { $add: ['$attempts', 1] },
          },
        },
      ]),
      expect.anything(),
    );
  });
});

describe('policy webhook transport', () => {
  const payload = {
    embeds: [{ title: 'Audit', description: 'Details', timestamp: new Date(NOW).toISOString() }],
    allowed_mentions: { parse: [] as [] },
  };
  it('waits for Discord acceptance without propagating response-body cleanup errors', async () => {
    const response = new Response('{}');
    const reader = response.body!.getReader();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
    const post = createPolicyWebhookPoster(
      () => Promise.resolve('https://discord.com/api/webhooks/123/test-token?thread_id=999'),
      fetcher,
    );
    const controller = new AbortController();
    await post('channel', payload, controller.signal);
    expect(fetcher.mock.calls[0]?.[0]).toEqual(
      new URL('https://discord.com/api/webhooks/123/test-token?wait=true'),
    );
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
    });
    reader.releaseLock();
  });
  it.each([
    'https://example.com/api/webhooks/123/token',
    'http://discord.com/api/webhooks/123/token',
    'https://discord.com@evil.test/api/webhooks/123/token',
  ])('rejects an invalid destination without sending: %s', async (url) => {
    const fetcher = vi.fn<typeof fetch>();
    const post = createPolicyWebhookPoster(() => Promise.resolve(url), fetcher);
    await expect(post('channel', payload, new AbortController().signal)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('keeps rejected and aborted deliveries eligible for retry', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 429 }));
    const post = createPolicyWebhookPoster(
      () => Promise.resolve('https://discord.com/api/webhooks/123/token'),
      fetcher,
    );
    await expect(post('channel', payload, new AbortController().signal)).rejects.toThrow(
      'rejected',
    );
    const controller = new AbortController();
    controller.abort();
    await expect(post('channel', payload, controller.signal)).rejects.toThrow('unavailable');
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
