import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Warn } from '../../db/index.js';
import { formatWarnResult, WarnService, WarnValidationError } from './service.js';
import { InMemoryWarnStore } from './store.js';
import type { WarnExecutor, WarnInput, WarnServiceOptions, WarnSettings } from './types.js';

const now = new Date('2026-12-14T12:00:00Z');
const input: WarnInput = {
  playerId: '8DB047B901A3A6D0',
  playerName: 'Test Player',
  serverId: 'eu_1',
  admin: { source: 'discord', name: 'Test Admin', discordId: '100000000000000001' },
  reason: 'Repeated spam',
};
function row(overrides: Partial<Warn> = {}): Warn {
  return {
    playFabId: input.playerId,
    serverId: 'GLOBAL',
    legacy: true,
    count: 3,
    createdAt: new Date(now.getTime() - 1000),
    expiresAt: new Date(now.getTime() + 1000),
    ...overrides,
  };
}
function harness(
  settings: Partial<WarnSettings> = {},
  rows: Warn[] = [],
  extra: Partial<WarnServiceOptions> = {},
) {
  const store = new InMemoryWarnStore(rows);
  const execute = vi.fn<WarnExecutor>().mockResolvedValue({ success: true });
  const report = vi.fn<NonNullable<WarnServiceOptions['report']>>().mockResolvedValue();
  const service = new WarnService({
    settings: { thresholds: [], resetAfterDays: 30, infiniteDurationScaling: false, ...settings },
    store,
    execute,
    report,
    now: () => new Date(now),
    ...extra,
  });
  return { service, store, execute, report };
}
afterEach(() => vi.useRealTimers());

describe('warning service', () => {
  it('records reason and attribution and returns a result without a matching threshold', async () => {
    const { service, store, execute, report } = harness({
      thresholds: [{ at: 2, action: 'kick' }],
    });
    const result = await service.warn(input);
    expect(result).toMatchObject({ previousCount: 0, reachedCount: 1, count: 1 });
    expect(store.rows[0]).toMatchObject({ reason: input.reason, admin: input.admin, count: 1 });
    expect(execute).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
    expect(formatWarnResult(result)).toContain('Warning recorded');
    expect(formatWarnResult(result)).not.toContain('NaN');
  });

  it.each(['message', 'kick', 'mute', 'ban', 'globalmute', 'globalban'] as const)(
    'handles %s escalation with only applicable duration',
    async (action) => {
      const timed = !['message', 'kick'].includes(action);
      const { service, execute, store } = harness({
        thresholds: [
          {
            at: 1,
            action,
            ...(timed ? { durationMinutes: 0 } : {}),
            message: '{name}: {currentWarns}/{maxWarns} - {reason}',
          },
        ],
      });
      const result = await service.warn(input);
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({
          action,
          durationMinutes: timed ? 0 : undefined,
          message: 'Test Player: 1/1 - Repeated spam',
        }),
      );
      expect(result.count).toBe(0);
      expect(store.rows).toHaveLength(0);
      expect(formatWarnResult(result)).not.toContain('NaN');
      expect(formatWarnResult(result).includes('permanent')).toBe(timed);
    },
  );

  it('uses integer cycles for infinite scaling while keeping permanent zero', async () => {
    const { service, execute } = harness({
      infiniteDurationScaling: true,
      thresholds: [
        { at: 1, action: 'mute', durationMinutes: 10 },
        { at: 2, action: 'ban', durationMinutes: 0 },
      ],
    });
    for (let count = 1; count <= 4; count += 1)
      expect((await service.warn(input)).count).toBe(count);
    expect(execute.mock.calls.map(([action]) => action.durationMinutes)).toEqual([10, 0, 20, 0]);
  });

  it('excludes expired rows immediately, refreshes active expiry, and counts across servers', async () => {
    const expired = row({ count: 50, expiresAt: now });
    const { service, store } = harness({}, [expired, row({ serverId: 'na_1', count: 2 })]);
    const result = await service.warn(input);
    expect(result).toMatchObject({ previousCount: 2, count: 3 });
    expect(store.rows[0]?.expiresAt).toEqual(now);
    expect(store.rows[1]?.expiresAt).toEqual(new Date(now.getTime() + 30 * 86_400_000));
    expect(store.rows[2]?.expiresAt).toEqual(store.rows[1]?.expiresAt);
  });

  it('decrements legacy aggregate warnings one at a time, reports zero, and resets exact counts', async () => {
    const { service, report } = harness({}, [row()]);
    expect(await service.unwarn(input)).toMatchObject({ previousCount: 3, count: 2 });
    const reset = await service.reset(input);
    expect(reset).toMatchObject({ previousCount: 2, count: 0 });
    expect(formatWarnResult(reset)).toContain('Previous warnings: 2');
    expect(formatWarnResult(await service.unwarn(input))).toBe('No active warnings to remove.');
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('serializes concurrent mutations of one player without skipping thresholds', async () => {
    const { service, execute } = harness({
      infiniteDurationScaling: true,
      thresholds: [{ at: 2, action: 'mute', durationMinutes: 5 }],
    });
    const results = await Promise.all([
      service.warn(input),
      service.warn({ ...input, serverId: 'na_1' }),
      service.warn(input),
    ]);
    expect(results.map((result) => result.count)).toEqual([1, 2, 3]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('keeps warnings if escalation fails, and isolates report failures', async () => {
    const execute = vi.fn<WarnExecutor>().mockResolvedValue({ success: false });
    const report = vi
      .fn<NonNullable<WarnServiceOptions['report']>>()
      .mockRejectedValue(new Error('private network detail'));
    const { service, store } = harness({ thresholds: [{ at: 1, action: 'kick' }] }, [], {
      execute,
      report,
    });
    const result = await service.warn(input);
    expect(result).toMatchObject({
      count: 1,
      actionResult: { success: false },
      reportFailed: true,
    });
    expect(store.rows).toHaveLength(1);
    expect(formatWarnResult(result)).not.toContain('private network detail');
  });

  it('bounds a stalled effect while allowing another player to proceed', async () => {
    vi.useFakeTimers();
    const execute = vi.fn<WarnExecutor>((action) =>
      action.playerId === input.playerId
        ? new Promise(() => {})
        : Promise.resolve({ success: true }),
    );
    const { service } = harness({ thresholds: [{ at: 1, action: 'kick' }] }, [], {
      execute,
      effectTimeoutMs: 20,
    });
    const stalled = service.warn(input);
    expect(
      (await service.warn({ ...input, playerId: 'AABBCCDDEEFF0011', serverId: 'na_1' }))
        .actionResult?.success,
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(20);
    expect(await stalled).toMatchObject({ count: 1, actionResult: { success: false } });
  });

  it('rejects invalid durations and duplicate thresholds before writing or dispatching', () => {
    expect(() => harness({ thresholds: [{ at: 1, action: 'ban', durationMinutes: -1 }] })).toThrow(
      WarnValidationError,
    );
    expect(() =>
      harness({ thresholds: [{ at: 1, action: 'message', durationMinutes: 3 }] }),
    ).toThrow(WarnValidationError);
    expect(() =>
      harness({
        thresholds: [
          { at: 1, action: 'kick' },
          { at: 1, action: 'message' },
        ],
      }),
    ).toThrow(WarnValidationError);
    const { service, store } = harness();
    expect(() => service.warn({ ...input, playerId: 'invalid' })).toThrow();
    expect(store.rows).toHaveLength(0);
  });

  it('recovers the player queue after a store failure', async () => {
    const { service, store } = harness();
    vi.spyOn(store, 'add').mockRejectedValueOnce(new Error('db unavailable'));
    await expect(service.warn(input)).rejects.toThrow('db unavailable');
    expect((await service.warn(input)).count).toBe(1);
  });

  it('does not risk skipping escalation and reporting with a second count read after saving', async () => {
    const { service, store, execute, report } = harness({
      thresholds: [{ at: 1, action: 'kick' }],
    });
    const count = vi
      .spyOn(store, 'countActive')
      .mockResolvedValueOnce(0)
      .mockRejectedValue(new Error('read failed'));
    expect(await service.warn(input)).toMatchObject({ reachedCount: 1, count: 0 });
    expect(count).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('consumes a finite cycle after a partially applied global action and reports the partial result', async () => {
    const { service, execute, report } = harness({
      thresholds: [{ at: 1, action: 'globalban', durationMinutes: 0 }],
    });
    execute.mockResolvedValue({ success: false, applied: ['eu_1'], failed: ['na_1'] });
    const result = await service.warn(input);
    expect(result.count).toBe(0);
    expect(formatWarnResult(result)).toContain('partially applied');
    expect(formatWarnResult(result)).not.toContain('warning remains recorded');
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('still reports applied escalation if resetting the finite cycle fails', async () => {
    const { service, store, report } = harness({ thresholds: [{ at: 1, action: 'kick' }] });
    vi.spyOn(store, 'reset').mockRejectedValue(new Error('database offline'));
    const result = await service.warn(input);
    expect(result).toMatchObject({ count: 1, resetFailed: true, actionResult: { success: true } });
    expect(formatWarnResult(result)).toContain('warning cycle reset failed');
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ result }));
  });
});
