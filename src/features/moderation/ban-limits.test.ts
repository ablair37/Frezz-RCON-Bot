import { describe, expect, it, vi } from 'vitest';
import type { BanLimitsConfig, ServerBanLimitsConfig } from '../../config/index.js';
import {
  BanLimitChecker,
  limitedActionFor,
  resolveBanLimits,
  type PunishmentCounter,
} from './ban-limits.js';

const PLAYER = 'aabbccddeeff0011';
const NOW = Date.parse('2026-12-15T12:00:00Z');

function limits(overrides: Partial<BanLimitsConfig> = {}): BanLimitsConfig {
  return {
    enabled: true,
    maxBanDurationMinutes: 20160,
    maxMuteDurationMinutes: 20160,
    banDurationCapsMinutes: [15, 60, 1440],
    muteDurationCapsMinutes: [60, 1440],
    allowPermanent: false,
    perTargetWindow: { maxBans: 3, maxMutes: 5, windowHours: 168 },
    perAdminWindow: { maxActions: 5, windowMinutes: 10, autoLockout: true, alertOnTrip: true },
    overrides: [],
    ...overrides,
  };
}

/** Counter returning `allTime` without `since` and `inWindow` with it. */
function counter(allTime: number, inWindow = 0) {
  const countPunishments = vi.fn<PunishmentCounter['countPunishments']>((query) =>
    Promise.resolve(query.since ? inWindow : allTime),
  );
  return { countPunishments };
}

function checker(
  global: BanLimitsConfig,
  c: PunishmentCounter,
  serverLimits: Record<string, ServerBanLimitsConfig> = {},
) {
  return new BanLimitChecker({ limits: global, serverLimits, counter: c, now: () => NOW });
}

const ban = (durationMinutes: number, extra: object = {}) => ({
  serverId: 'eu1',
  type: 'ban',
  playFabId: PLAYER,
  durationMinutes,
  ...extra,
});

describe('BanLimitChecker', () => {
  it('rejects negative and fractional durations even when limits are off', async () => {
    const c = checker(limits({ enabled: false }), counter(0));
    expect(await c.check(ban(-1))).toMatchObject({ ok: false, limit: 'invalid_duration' });
    expect(await c.check(ban(1.5))).toMatchObject({ ok: false, limit: 'invalid_duration' });
  });

  it('allows anything valid when limits are disabled', async () => {
    const c = checker(limits({ enabled: false }), counter(10, 10));
    expect(await c.check(ban(0))).toEqual({ ok: true });
    expect(await c.check(ban(999999))).toEqual({ ok: true });
  });

  it('does not limit other punishment types', async () => {
    const c = checker(limits(), counter(10, 10));
    expect(await c.check({ ...ban(999999), type: 'kick' })).toEqual({ ok: true });
    expect(limitedActionFor('GlobalBan')).toBe('ban');
    expect(limitedActionFor('globalmute')).toBe('mute');
    expect(limitedActionFor('kill')).toBeNull();
  });

  it('refuses permanent unless allowed or exempt', async () => {
    expect(await checker(limits(), counter(0)).check(ban(0))).toMatchObject({
      ok: false,
      limit: 'permanent_not_allowed',
    });
    expect(await checker(limits({ allowPermanent: true }), counter(0)).check(ban(0))).toEqual({
      ok: true,
    });
    expect(
      await checker(limits(), counter(0)).check(ban(0, { exemptions: { permanent: true } })),
    ).toEqual({ ok: true });
  });

  it('applies the step cap for the offense number', async () => {
    const first = await checker(limits(), counter(0)).check(ban(16));
    expect(first).toMatchObject({ ok: false, limit: 'duration_cap', maxMinutes: 15, offense: 1 });
    if (!first.ok) expect(first.message).toContain('1st ban');

    expect(await checker(limits(), counter(1)).check(ban(60))).toEqual({ ok: true });
    // Beyond the last step, the last step applies.
    const fifth = await checker(limits(), counter(4)).check(ban(1441));
    expect(fifth).toMatchObject({ limit: 'duration_cap', maxMinutes: 1440, offense: 5 });
  });

  it('applies the flat max when it is lower than the step, or with no steps', async () => {
    const result = await checker(
      limits({ banDurationCapsMinutes: undefined, maxBanDurationMinutes: 100 }),
      counter(0),
    ).check(ban(101));
    expect(result).toMatchObject({ limit: 'duration_cap', maxMinutes: 100 });
    if (!result.ok) expect(result.message).not.toContain('1st');
  });

  it('skips caps when exempt or when no caps are set', async () => {
    expect(
      await checker(limits(), counter(0)).check(ban(5000, { exemptions: { durationCap: true } })),
    ).toEqual({ ok: true });
    expect(
      await checker(
        limits({ banDurationCapsMinutes: undefined, maxBanDurationMinutes: null }),
        counter(0),
      ).check(ban(999999)),
    ).toEqual({ ok: true });
  });

  it('enforces the rolling per-player window', async () => {
    const c = counter(0, 3);
    const result = await checker(limits(), c).check(ban(10));
    expect(result).toMatchObject({
      ok: false,
      limit: 'target_window',
      count: 3,
      max: 3,
      windowHours: 168,
    });
    const windowCall = c.countPunishments.mock.calls.find(([q]) => q.since);
    expect(windowCall?.[0]).toEqual({
      playFabId: PLAYER.toUpperCase(),
      types: ['ban', 'globalban'],
      since: new Date(NOW - 168 * 3_600_000),
    });
    expect(await checker(limits(), counter(0, 2)).check(ban(10))).toEqual({ ok: true });
    expect(
      await checker(limits(), counter(0, 3)).check(
        ban(10, { exemptions: { perTargetWindow: true } }),
      ),
    ).toEqual({ ok: true });
  });

  it('uses mute settings for mutes', async () => {
    const mute = { ...ban(61), type: 'mute' };
    expect(await checker(limits(), counter(0)).check(mute)).toMatchObject({
      limit: 'duration_cap',
      maxMinutes: 60,
    });
    expect(
      await checker(limits(), counter(1, 5)).check({ ...mute, durationMinutes: 30 }),
    ).toMatchObject({ limit: 'target_window', max: 5 });
  });

  it('fails closed when a lookup fails', async () => {
    const failing: PunishmentCounter = {
      countPunishments: () => Promise.reject(new Error('db down')),
    };
    expect(await checker(limits(), failing).check(ban(10))).toMatchObject({
      ok: false,
      limit: 'lookup_failed',
    });
  });

  it('exempts everything with all, except an invalid duration', async () => {
    const c = checker(limits(), counter(9, 9));
    expect(await c.check(ban(0, { exemptions: { all: true } }))).toEqual({ ok: true });
    expect(await c.check(ban(-3, { exemptions: { all: true } }))).toMatchObject({
      limit: 'invalid_duration',
    });
  });

  it('uses per-server overrides, isolated per server', async () => {
    const c = checker(limits(), counter(0, 0), {
      eu1: { enabled: false },
      eu2: { allowPermanent: true, perTargetWindow: { maxBans: 1 } },
    });
    expect(await c.check(ban(0))).toEqual({ ok: true });
    expect(await c.check({ ...ban(0), serverId: 'eu2' })).toEqual({ ok: true });
    expect(await c.check({ ...ban(0), serverId: 'na1' })).toMatchObject({
      limit: 'permanent_not_allowed',
    });
  });
});

describe('resolveBanLimits', () => {
  it('overlays server values field by field, including null to lift a limit', () => {
    const effective = resolveBanLimits(limits(), {
      maxBanDurationMinutes: null,
      perTargetWindow: { windowHours: 24 },
    });
    expect(effective.maxBanDurationMinutes).toBeNull();
    expect(effective.maxMuteDurationMinutes).toBe(20160);
    expect(effective.perTargetWindow).toEqual({ maxBans: 3, maxMutes: 5, windowHours: 24 });
  });
});
