import { describe, expect, it, vi } from 'vitest';
import { createWarnReporter, type WarnReporterOptions } from './reporter.js';
import type { WarnEvent } from './types.js';

const event: WarnEvent = {
  eventId: 'event-1',
  date: new Date('2026-12-14T12:00:00Z'),
  playerId: '8DB047B901A3A6D0',
  playerName: '@everyone',
  serverId: 'eu_1',
  admin: { source: 'discord', discordId: '100000000000000001', name: '**Admin**' },
  reason: '@here spam',
  result: { operation: 'warn', previousCount: 0, reachedCount: 1, count: 0 },
};
describe('warning audit reporter', () => {
  it('persists a warn even after the counter resets and posts once without mentions', async () => {
    const recordPunishment = vi
      .fn<WarnReporterOptions['punishments']['recordPunishment']>()
      .mockResolvedValue({} as never);
    const post = vi.fn<WarnReporterOptions['post']>().mockResolvedValue();
    await createWarnReporter({ punishments: { recordPunishment }, post })(event);
    expect(recordPunishment).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warn',
        idempotencyKey: 'warn-history:event-1',
        reason: event.reason,
      }),
    );
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      'eu_1',
      expect.objectContaining({ allowed_mentions: { parse: [] } }),
    );
    expect(post.mock.calls[0]?.[1].content).not.toContain('@everyone');
    expect(post.mock.calls[0]?.[1].content).not.toContain('@here');
  });
  it('audits a reset with the exact prior count and only posts to its originating server', async () => {
    const recordPunishment = vi
      .fn<WarnReporterOptions['punishments']['recordPunishment']>()
      .mockResolvedValue({} as never);
    const post = vi.fn<WarnReporterOptions['post']>().mockResolvedValue();
    const recordAdjustment = vi
      .fn<NonNullable<WarnReporterOptions['recordAdjustment']>>()
      .mockResolvedValue();
    const reset = {
      ...event,
      result: { operation: 'resetwarnings' as const, previousCount: 5, count: 0 },
    };
    await createWarnReporter({ punishments: { recordPunishment }, post, recordAdjustment })(reset);
    expect(recordAdjustment).toHaveBeenCalledWith(reset);
    expect(recordPunishment).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[1].content).toContain('Previous warnings: 5');
  });
});
