import { describe, expect, it, vi } from 'vitest';
import { PunishmentService } from '../moderation/service.js';
import type { ModerationStore, PersistedPunishment, WebhookSender } from '../moderation/types.js';
import type { PunishmentBroadcastEvent } from '../../rcon/index.js';
import { createRconWarnExecutor } from './executor.js';
import { createWarnReporter, type WarnReporterOptions } from './reporter.js';
import { formatWarnResult, WarnService } from './service.js';
import { InMemoryWarnStore } from './store.js';
import type { WarnAction, WarnEvent } from './types.js';

const action: WarnAction = {
  eventId: 'integration',
  playerId: '8DB047B901A3A6D0',
  playerName: 'Player',
  serverId: 'eu_1',
  admin: { source: 'discord', name: 'Admin', discordId: '100000000000000001' },
  count: 1,
  action: 'ban',
  durationMinutes: 5,
  message: 'Warning threshold reached',
  reason: 'spam',
};
function echo(kind: PunishmentBroadcastEvent['action']): PunishmentBroadcastEvent {
  return {
    type: 'punishment',
    action: kind,
    adminId: 'RCON',
    adminName: 'RCON',
    targetId: action.playerId,
    targetName: action.playerName,
    durationMinutes: kind === 'kick' ? null : 5,
    reason: 'spam',
    raw: 'Punishment: test',
  };
}
function harness() {
  const rows: PersistedPunishment[] = [];
  const pending = new Set<string>();
  const reports = new Set<string>();
  const store = {
    persistPunishment: vi.fn<ModerationStore['persistPunishment']>((input) => {
      const existing = rows.find((row) => row.idempotencyKey === input.idempotencyKey);
      if (existing) return Promise.resolve({ inserted: false, punishment: existing });
      const punishment: PersistedPunishment = { ...input, id: String(rows.length + 1) };
      rows.push(punishment);
      pending.add(input.idempotencyKey);
      return Promise.resolve({ inserted: true, punishment });
    }),
    recordAdminAction: vi.fn<ModerationStore['recordAdminAction']>((key) => {
      if (pending.delete(key)) reports.add(key);
      return Promise.resolve();
    }),
    claimReport: vi.fn<ModerationStore['claimReport']>((key) =>
      Promise.resolve(reports.delete(key)),
    ),
    queryPunishments: vi
      .fn<ModerationStore['queryPunishments']>()
      .mockResolvedValue({ items: [], total: 0 }),
  } satisfies ModerationStore;
  const webhook = vi.fn<WebhookSender['send']>().mockResolvedValue();
  const punishments = new PunishmentService({
    store,
    webhooks: {
      reportUrl: 'https://example.test/punishments',
      sender: { send: webhook },
    },
  });
  const send = vi
    .fn<(serverId: string, command: string) => Promise<string>>()
    .mockResolvedValue('Command processed successfully');
  const getServerState = vi
    .fn<(id: string) => { connected: boolean; authenticated: boolean }>()
    .mockReturnValue({ connected: true, authenticated: true });
  const execute = createRconWarnExecutor({
    servers: [
      { id: 'eu_1', ignoreGlobalPunishments: false },
      { id: 'na_1', ignoreGlobalPunishments: false },
    ],
    manager: { send, getServerState },
    punishments,
  });
  return { store, rows, webhook, punishments, send, getServerState, execute };
}

describe('warning integration with the real punishment service', () => {
  it.each(['kick', 'ban', 'mute', 'globalban', 'globalmute'] as const)(
    'sends %s, suppresses its RCON echo, and records the human attribution once',
    async (kind) => {
      const { rows, store, punishments, send, execute } = harness();
      const localKind = kind === 'globalban' ? 'ban' : kind === 'globalmute' ? 'mute' : kind;
      const global = kind.startsWith('global');
      const echoes: unknown[] = [];
      send.mockImplementation(async (serverId, command) => {
        if (!command.startsWith('say '))
          echoes.push(await punishments.handlePunishmentBroadcast(serverId, echo(localKind)));
        return command.startsWith('say ') ? '' : 'succeeded';
      });
      expect(
        await execute({
          ...action,
          action: kind,
          durationMinutes: kind === 'kick' ? undefined : 5,
        }),
      ).toMatchObject({ success: true, auditFailed: false, messageFailed: [] });
      expect(send).toHaveBeenCalledTimes(global ? 4 : 2);
      expect(echoes).toEqual(
        global ? [{ suppressed: true }, { suppressed: true }] : [{ suppressed: true }],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        type: kind,
        serverId: global ? 'GLOBAL' : 'eu_1',
        admin: action.admin,
      });
      expect(store.recordAdminAction).toHaveBeenCalledTimes(1);
      await punishments.flush();
    },
  );

  it('cancels an expected echo on rejection so a later independent punishment is recorded', async () => {
    const { execute, send, rows, punishments } = harness();
    send.mockResolvedValue('error: rejected');
    expect(await execute(action)).toMatchObject({ success: false });
    expect(rows).toHaveLength(0);
    expect(await punishments.handlePunishmentBroadcast('eu_1', echo('ban'))).toMatchObject({
      suppressed: false,
    });
    expect(rows).toHaveLength(1);
    await punishments.flush();
  });

  it('skips offline global targets without misreporting an applied action as failed', async () => {
    const { execute, getServerState, send, rows, punishments } = harness();
    getServerState.mockImplementation((id) => ({ connected: id === 'na_1', authenticated: true }));
    expect(await execute({ ...action, action: 'globalban' })).toMatchObject({
      success: true,
      applied: ['na_1'],
      failed: [],
      skipped: ['eu_1'],
    });
    expect(send.mock.calls.every(([id]) => id === 'na_1')).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ serverId: 'GLOBAL', type: 'globalban' });
    await punishments.flush();
  });

  it('does not claim success or write a global audit when every target is offline', async () => {
    const { execute, getServerState, send, rows } = harness();
    getServerState.mockReturnValue({ connected: false, authenticated: false });
    expect(await execute({ ...action, action: 'globalmute' })).toMatchObject({
      success: false,
      applied: [],
      skipped: ['eu_1', 'na_1'],
    });
    expect(send).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('keeps the applied outcome, resets the cycle, and reports even when punishment persistence fails', async () => {
    const { execute, store, send } = harness();
    store.persistPunishment.mockRejectedValue(new Error('database offline'));
    const report = vi.fn<(event: WarnEvent) => Promise<void>>().mockResolvedValue();
    const warnings = new InMemoryWarnStore();
    const service = new WarnService({
      settings: {
        resetAfterDays: 30,
        infiniteDurationScaling: false,
        thresholds: [{ at: 1, action: 'ban', durationMinutes: 5 }],
      },
      store: warnings,
      execute,
      report,
    });
    const result = await service.warn(action);
    expect(result).toMatchObject({
      count: 0,
      actionResult: { success: true, applied: ['eu_1'], auditFailed: true },
    });
    expect(formatWarnResult(result)).toContain('punishment audit failed');
    expect(formatWarnResult(result)).not.toContain('Escalation failed');
    expect(report).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[1]?.[1]).toMatch(/^say /);
  });

  it('records warning history and admin stats but sends only the warns report', async () => {
    const { rows, store, webhook, punishments } = harness();
    const post = vi.fn<WarnReporterOptions['post']>().mockResolvedValue();
    await createWarnReporter({ punishments, post })({
      ...action,
      date: new Date(),
      result: { operation: 'warn', previousCount: 0, reachedCount: 1, count: 1 },
    });
    await punishments.flush();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'warn', serverId: 'eu_1' });
    expect(store.recordAdminAction).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(webhook).not.toHaveBeenCalled();
    await punishments.recordPunishment({
      playerId: action.playerId,
      playerName: action.playerName,
      serverId: 'eu_1',
      type: 'kick',
      admin: action.admin,
    });
    await punishments.flush();
    expect(webhook).toHaveBeenCalledTimes(1);
  });
});
