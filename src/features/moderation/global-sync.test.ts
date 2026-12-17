import { describe, expect, it, vi } from 'vitest';
import type { PunishmentAction } from '../../rcon/index.js';
import type { ServerPunishmentEvent } from '../../servers/types.js';
import type { GlobalResult, SyncInput } from './global.js';
import { createPunishmentSyncHandler, type PunishmentSyncConfig } from './global-sync.js';
import type { ModerationPolicyRequest } from './policy-types.js';
import type { HandleBroadcastResult } from './types.js';

const TARGET = 'AABBCCDDEEFF0011';
const ADMIN = '1122334455667788';
const BOT_ACTOR = '0102030405060708';
const KEY = '6f1c2a52-8d0e-4c1b-9a43-0b7d2f9e5a10';
const DATE = new Date('2026-12-15T11:59:00Z');

const config: PunishmentSyncConfig = {
  syncServerPunishments: true,
  servers: [
    { id: 'eu1', rcon: { punishmentActor: { playFabId: BOT_ACTOR } } },
    { id: 'eu2' },
    { id: 'na1', ignoreGlobalPunishments: true },
  ],
};

function event(
  action: PunishmentAction,
  overrides: Partial<ServerPunishmentEvent['event']> = {},
  serverId = 'eu1',
): ServerPunishmentEvent {
  return {
    serverId,
    serverName: serverId.toUpperCase(),
    event: {
      type: 'punishment',
      action,
      adminName: 'Fred',
      adminId: ADMIN,
      targetId: TARGET,
      targetName: 'Bob',
      durationMinutes: action === 'ban' || action === 'mute' ? 60 : null,
      reason: 'griefing',
      raw: '',
      ...overrides,
    },
  };
}

function recorded(
  overrides: { duplicate?: boolean; durationMinutes?: number; idempotencyKey?: string } = {},
): HandleBroadcastResult {
  return {
    suppressed: false,
    record: {
      duplicate: overrides.duplicate ?? false,
      adminActionRecorded: true,
      punishment: {
        playFabId: TARGET,
        platformIds: [],
        serverId: 'eu1',
        type: 'ban',
        admin: { name: 'Fred' },
        date: DATE,
        idempotencyKey: 'idempotencyKey' in overrides ? overrides.idempotencyKey : KEY,
        ...('durationMinutes' in overrides
          ? { durationMinutes: overrides.durationMinutes }
          : { durationMinutes: 60 }),
      } as never,
    },
  };
}

function setup(cfg: PunishmentSyncConfig = config) {
  const result = { kind: 'sync', failed: 0, results: [] } as unknown as GlobalResult;
  const syncFromServer = vi.fn<(input: SyncInput) => Promise<GlobalResult | null>>(() =>
    Promise.resolve(result),
  );
  const policyServerIds = vi.fn<(source?: string) => string[]>(() => ['eu1', 'eu2']);
  // Admission ids are unique, like the Mongo policy store's unique index.
  const admitted = new Set<string>();
  const requests: ModerationPolicyRequest[] = [];
  const execute = vi.fn(
    async (request: ModerationPolicyRequest, dispatch: (admission: never) => Promise<unknown>) => {
      requests.push(request);
      if (request.idempotencyKey && admitted.has(request.idempotencyKey))
        return { allowed: false as const, message: 'duplicate admission', barriers: [] };
      if (request.durationMinutes > 1440)
        return { allowed: false as const, message: 'over the ban limit', barriers: [] };
      if (request.idempotencyKey) admitted.add(request.idempotencyKey);
      const value = await dispatch({ id: request.idempotencyKey } as never);
      return { allowed: true as const, value, admission: {} as never };
    },
  );
  const handle = createPunishmentSyncHandler({
    config: cfg,
    service: { syncFromServer, policyServerIds },
    policy: { execute } as never,
  });
  return { handle, syncFromServer, policyServerIds, execute, requests, result };
}

describe('createPunishmentSyncHandler', () => {
  it('does nothing, not even a policy admission, while syncServerPunishments is off', async () => {
    const t = setup({ ...config, syncServerPunishments: false });
    expect(await t.handle(event('ban'), recorded())).toEqual({
      status: 'ignored',
      reason: 'sync is off',
    });
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.syncFromServer).not.toHaveBeenCalled();
  });

  it('copies an in-game ban under one admission keyed by the source row', async () => {
    const t = setup();
    const outcome = await t.handle(event('ban'), recorded());
    expect(outcome).toEqual({ status: 'synced', result: t.result });
    expect(t.policyServerIds).toHaveBeenCalledWith('eu1');
    expect(t.requests).toEqual([
      {
        serverIds: ['eu1', 'eu2'],
        type: 'globalban',
        playFabId: TARGET,
        durationMinutes: 60,
        actor: { source: 'ingame', playFabId: ADMIN, name: 'Fred' },
        idempotencyKey: KEY,
      },
    ]);
    expect(t.syncFromServer).toHaveBeenCalledWith({
      occurredAt: DATE,
      sourceServerId: 'eu1',
      action: 'ban',
      playFabId: TARGET,
      durationMinutes: 60,
      reason: 'griefing',
      admin: { source: 'ingame', playFabId: ADMIN, name: 'Fred' },
      idempotencyKey: KEY,
    });
  });

  it('copies nothing when the policy denies it', async () => {
    const t = setup();
    const outcome = await t.handle(event('mute'), recorded({ durationMinutes: 99_999 }));
    expect(outcome).toEqual({ status: 'denied', message: 'over the ban limit' });
    expect(t.syncFromServer).not.toHaveBeenCalled();
  });

  it('copies a repeated source event only once (duplicate-safe)', async () => {
    const t = setup();
    await t.handle(event('ban'), recorded());
    const again = await t.handle(event('ban'), recorded());
    expect(again.status).toBe('denied');
    const duplicate = await t.handle(event('ban'), recorded({ duplicate: true }));
    expect(duplicate).toEqual({ status: 'ignored', reason: 'already handled' });
    expect(t.syncFromServer).toHaveBeenCalledTimes(1);
  });

  it('copies unbans and unmutes without a policy admission', async () => {
    const t = setup();
    for (const action of ['unban', 'unmute'] as const) {
      const outcome = await t.handle(event(action), recorded());
      expect(outcome.status).toBe('synced');
    }
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.syncFromServer.mock.calls.map(([input]) => input.action)).toEqual(['unban', 'unmute']);
    expect(t.syncFromServer.mock.calls[0]![0]).not.toHaveProperty('durationMinutes');
  });

  it.each([
    ['a kick', event('kick'), recorded(), 'not a ban, mute, unban or unmute'],
    ['a bot command echo', event('ban'), { suppressed: true } as const, 'issued by the bot'],
    [
      'the bot RCON actor',
      event('ban', { adminId: BOT_ACTOR }),
      recorded(),
      'not issued by an in-game admin',
    ],
    [
      'a non-PlayFab admin',
      event('ban', { adminId: 'RCON' }),
      recorded(),
      'not issued by an in-game admin',
    ],
    [
      'a server that ignores global punishments',
      event('ban', {}, 'na1'),
      recorded(),
      'source server does not take part in global punishments',
    ],
    [
      'an unconfigured server',
      event('ban', {}, 'xx9'),
      recorded(),
      'source server does not take part in global punishments',
    ],
    [
      'an unknown duration',
      event('ban'),
      recorded({ durationMinutes: undefined }),
      'duration is unknown',
    ],
    [
      'a row without a key',
      event('ban'),
      recorded({ idempotencyKey: undefined }),
      'source punishment has no idempotency key',
    ],
  ])('ignores %s', async (_label, input, handled, reason) => {
    const t = setup();
    expect(await t.handle(input, handled)).toEqual({ status: 'ignored', reason });
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.syncFromServer).not.toHaveBeenCalled();
  });
});
