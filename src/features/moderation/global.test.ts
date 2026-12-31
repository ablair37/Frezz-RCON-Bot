import { EventEmitter } from 'node:events';
import { destinationState, type DestinationReceipt } from './destination-state.js';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { PunishmentModel } from '../../db/models/index.js';
import { configSchema } from '../../config/index.js';
import { ServerManager } from '../../servers/index.js';
import {
  GlobalPunishmentService,
  MongoActivePunishmentLookup,
  activeUntilFromRow,
  buildServerCommand,
  formatGlobalResult,
  isPunishmentFailureResponse,
  isPunishmentSuccessResponse,
  outlasts,
  type ActivePunishmentLookup,
  type GlobalPunishmentConfig,
  type GlobalPunishmentRecorder,
  type GlobalPunishmentInput,
  type GlobalServerManagerLike,
  type SyncInput,
} from './global.js';
import { RconTimeoutError, type RconClientEvents, type SendOptions } from '../../rcon/index.js';
import { ModerationPolicy } from './policy.js';
import type { ModerationPolicyStore, PolicyAuditEvent } from './policy-types.js';
import { PUNISHMENT_FIXTURES, PLAYFAB_ID_B } from '../../rcon/fixtures/mordhau-lines.js';
import { parsePunishmentBroadcast } from '../../rcon/index.js';
import { PunishmentService } from './service.js';
import type {
  ModerationStore,
  PersistPunishmentInput,
  PersistedPunishment,
  RecordPunishmentInput,
} from './types.js';

// Replace only storage I/O. The service still selects confirmed vs uncertain protection.
beforeEach(() => {
  const receipts: DestinationReceipt[] = [];
  vi.spyOn(destinationState, 'save').mockImplementation((batch) => {
    receipts.push(...batch);
    return Promise.resolve();
  });
  vi.spyOn(PunishmentModel, 'updateOne').mockReturnValue({
    exec: () => Promise.resolve({ matchedCount: 1 }),
  } as never);
  vi.spyOn(destinationState, 'settle').mockImplementation((receipt, confirmed) => {
    for (let i = receipts.length - 1; i >= 0; i--) {
      const r = receipts[i]!;
      if (
        r.operationId === receipt.operationId &&
        r.serverId === receipt.serverId &&
        r.uncertain &&
        r.date <= receipt.date
      )
        receipts.splice(i, 1);
    }
    if (confirmed) receipts.push({ ...receipt, uncertain: false });
    return Promise.resolve();
  });
  vi.spyOn(destinationState, 'latestConfirmed').mockImplementation((id, server, kind) =>
    Promise.resolve(
      receipts
        .filter(
          (r) => r.serverId === server && r.playFabId === id && r.kind === kind && !r.uncertain,
        )
        .sort((a, b) => b.date.getTime() - a.date.getTime())[0] ?? null,
    ),
  );
  vi.spyOn(destinationState, 'latestEventAt').mockImplementation((id, server, kind) =>
    Promise.resolve(
      receipts
        .filter((r) => r.serverId === server && r.playFabId === id && r.kind === kind)
        .map((r) => r.eventAt ?? r.date)
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null,
    ),
  );
  vi.spyOn(destinationState, 'longestPossibleEnd').mockImplementation(
    (id, server, kind, since, now) => {
      const candidates = receipts.filter(
        (r) =>
          r.serverId === server &&
          r.playFabId === id &&
          r.action === kind &&
          r.uncertain &&
          (!since || r.date >= since) &&
          (!r.endsAt || r.endsAt > now),
      );
      if (candidates.some((r) => !r.endsAt)) return Promise.resolve('permanent');
      return Promise.resolve(
        candidates.map((r) => r.endsAt!).sort((a, b) => b.getTime() - a.getTime())[0] ?? null,
      );
    },
  );
});
afterEach(() => vi.restoreAllMocks());

const PLAYER = 'aabbccddeeff0011';
const ID = PLAYER.toUpperCase();
const NOW = Date.parse('2026-12-15T12:00:00Z');
const OK = 'Command processed successfully';
const KEY = '6f1c2a52-8d0e-4c1b-9a43-0b7d2f9e5a10';
const ADMIN = { source: 'discord' as const, discordId: '123456789012345678', name: 'Mod' };

const config: GlobalPunishmentConfig = {
  servers: [
    { id: 'eu1', name: 'EU 1' },
    { id: 'eu2', name: 'EU 2' },
    { id: 'na1', name: 'NA 1', ignoreGlobalPunishments: true },
    { id: 'na2', name: 'NA 2' },
  ],
  syncServerPunishments: true,
  globalPunishments: { perServerTimeoutMs: 50, maxConcurrency: 2 },
};

function setup(
  opts: {
    reply?: (serverId: string, command: string) => Promise<string>;
    disconnected?: string[];
    onQueue?: (options: SendOptions) => void;
    now?: () => number;
    /** 'default' leaves the option unset so the service uses MongoActivePunishmentLookup. */
    activeLookup?: ActivePunishmentLookup | 'default';
    recordFails?: boolean;
    recordHangs?: boolean;
    cfg?: GlobalPunishmentConfig;
    persistenceTimeoutMs?: number;
  } = {},
) {
  const sent: { serverId: string; command: string; options?: SendOptions }[] = [];
  const records: RecordPunishmentInput[] = [];
  const echoes: unknown[] = [];
  const manager: GlobalServerManagerLike = {
    send: (serverId, command, options) => {
      if (opts.onQueue) opts.onQueue(options!);
      else options?.onDispatched?.();
      sent.push({ serverId, command, ...(options ? { options } : {}) });
      return opts.reply ? opts.reply(serverId, command) : Promise.resolve(OK);
    },
    getServerState: (serverId) => ({ connected: !(opts.disconnected ?? []).includes(serverId) }),
  };
  const recorder: GlobalPunishmentRecorder = {
    recordPunishment: (input) => {
      if (opts.recordFails) return Promise.reject(new Error('db down'));
      if (opts.recordHangs) return new Promise(() => undefined);
      records.push(input);
      return Promise.resolve({
        duplicate: false,
        adminActionRecorded: true,
        punishment: {} as never,
      });
    },
    registerExpectedEcho: (input) => {
      echoes.push(input);
    },
  };
  const service = new GlobalPunishmentService({
    config: opts.cfg ?? config,
    manager,
    recorder,
    ...(opts.activeLookup === 'default'
      ? {}
      : { activeLookup: opts.activeLookup ?? { activeUntil: () => Promise.resolve(null) } }),
    now: opts.now ?? (() => NOW),
    ...(opts.persistenceTimeoutMs ? { persistenceTimeoutMs: opts.persistenceTimeoutMs } : {}),
  });
  return { service, sent, records, echoes };
}

describe('GlobalPunishmentService.apply', () => {
  it('bans on every eligible server, skips ignoring ones, and records one GLOBAL row', async () => {
    const t = setup();
    const result = await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 1440,
      reason: 'cheating\nfor real',
      admin: ADMIN,
    });
    expect(t.sent.map((s) => s.serverId).sort()).toEqual(['eu1', 'eu2', 'na2']);
    expect(t.sent[0]?.command).toBe(`ban ${ID} 1440 cheating for real`);
    expect(result).toMatchObject({ succeeded: 3, failed: 0, skipped: 1, recorded: true });
    expect(result.results.find((r) => r.serverId === 'na1')).toMatchObject({
      outcome: 'skipped',
      skipReason: 'ignores_global',
    });
    expect(t.records).toHaveLength(1);
    expect(t.records[0]).toMatchObject({
      playerId: ID,
      serverId: 'GLOBAL',
      type: 'globalban',
      durationMinutes: 1440,
      reason: 'cheating for real',
    });
    expect(t.echoes).toHaveLength(3);
  });

  it('reports each server separately: failures, timeouts and disconnected servers', async () => {
    const t = setup({
      disconnected: ['na2'],
      reply: (serverId) =>
        serverId === 'eu1'
          ? Promise.resolve('Player not found')
          : new Promise<string>(() => undefined), // eu2 never answers
    });
    const result = await t.service.apply({
      type: 'globalmute',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 0,
      admin: ADMIN,
    });
    const byId = Object.fromEntries(result.results.map((r) => [r.serverId, r]));
    expect(byId.eu1).toMatchObject({ outcome: 'failed', detail: 'Player not found' });
    // eu2 was sent the command but never answered: it may have applied.
    expect(byId.eu2).toMatchObject({ outcome: 'timeout', uncertain: true });
    expect(byId.na2).toMatchObject({ outcome: 'skipped', skipReason: 'disconnected' });
    expect(result).toMatchObject({ succeeded: 0, failed: 2, uncertain: 1, skipped: 2 });
    // The echo for eu2 was registered, so the audit row is still written for the uncertain send.
    expect(result.recorded).toBe(true);
    expect(t.records).toHaveLength(1);
  });

  it('runs servers in parallel up to maxConcurrency', async () => {
    let active = 0;
    let peak = 0;
    const t = setup({
      cfg: {
        ...config,
        servers: config.servers.map((s) => ({ ...s, ignoreGlobalPunishments: false })),
      },
      reply: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return OK;
      },
    });
    await t.service.apply({
      type: 'globalunban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      admin: ADMIN,
    });
    expect(peak).toBe(2);
    expect(t.sent).toHaveLength(4);
    expect(t.sent[0]?.command).toBe(`unban ${ID}`);
  });

  it('never replaces a longer ban that is already active, and never lifts one first', async () => {
    const lookup: ActivePunishmentLookup = {
      activeUntil: (_id, serverId) =>
        Promise.resolve(
          serverId === 'eu1' ? 'permanent' : serverId === 'eu2' ? new Date(NOW + 60_000) : null,
        ),
    };
    const t = setup({ activeLookup: lookup });
    const result = await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 60,
      admin: ADMIN,
    });
    expect(result.results.find((r) => r.serverId === 'eu1')).toMatchObject({
      outcome: 'skipped',
      skipReason: 'longer_existing',
    });
    expect(t.sent.map((s) => s.serverId).sort()).toEqual(['eu2', 'na2']);
    expect(t.sent.every((s) => s.command.startsWith('ban '))).toBe(true);
  });

  it('isolates a throwing lookup or send to its own server', async () => {
    const lookup: ActivePunishmentLookup = {
      activeUntil: (_id, serverId) =>
        serverId === 'eu1' ? Promise.reject(new Error('db down')) : Promise.resolve(null),
    };
    const t = setup({
      activeLookup: lookup,
      reply: (serverId) =>
        serverId === 'eu2'
          ? Promise.reject(new Error('Server "eu2" is not started'))
          : Promise.resolve(OK),
    });
    const result = await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    const byId = Object.fromEntries(result.results.map((r) => [r.serverId, r]));
    expect(byId.eu1).toMatchObject({ outcome: 'failed', detail: 'db down' });
    expect(byId.eu2).toMatchObject({ outcome: 'failed' });
    expect(byId.na2).toMatchObject({ outcome: 'ok' });
    expect(result.recorded).toBe(true);
    // A failed lookup fails closed: nothing is sent to that server.
    expect(t.sent.map((s) => s.serverId)).not.toContain('eu1');
  });

  it('rejects bad durations and ids before sending anything', async () => {
    const t = setup();
    await expect(
      t.service.apply({
        type: 'globalban',
        idempotencyKey: KEY,
        playFabId: PLAYER,
        durationMinutes: -1,
        admin: ADMIN,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      t.service.apply({
        type: 'globalban',
        idempotencyKey: KEY,
        playFabId: 'nope',
        durationMinutes: 1,
        admin: ADMIN,
      }),
    ).rejects.toThrow();
    expect(t.sent).toEqual([]);
  });

  it('rejects a missing ban/mute duration instead of sending a permanent one', async () => {
    const t = setup();
    await expect(
      t.service.apply({ type: 'globalban', idempotencyKey: KEY, playFabId: PLAYER, admin: ADMIN }),
    ).rejects.toThrow(/durationMinutes/);
    await expect(
      t.service.apply({ type: 'globalmute', idempotencyKey: KEY, playFabId: PLAYER, admin: ADMIN }),
    ).rejects.toThrow(/durationMinutes/);
    await expect(
      t.service.syncFromServer({
        sourceServerId: 'eu1',
        occurredAt: new Date(NOW),
        action: 'ban',
        idempotencyKey: KEY,
        playFabId: PLAYER,
        admin: ADMIN,
      }),
    ).rejects.toThrow(/durationMinutes/);
    expect(t.sent).toEqual([]);
    expect(t.echoes).toEqual([]);
  });

  it('validates the admin identity before any RCON fan-out', async () => {
    const t = setup();
    for (const admin of [
      { source: 'discord' as const },
      { source: 'ingame' as const, name: 'x' },
      {},
    ]) {
      await expect(
        t.service.apply({
          type: 'globalban',
          idempotencyKey: KEY,
          playFabId: PLAYER,
          durationMinutes: 5,
          admin,
        }),
      ).rejects.toThrow();
      await expect(
        t.service.syncFromServer({
          sourceServerId: 'eu1',
          occurredAt: new Date(NOW),
          action: 'ban',
          idempotencyKey: KEY,
          playFabId: PLAYER,
          durationMinutes: 5,
          admin,
        }),
      ).rejects.toThrow();
    }
    expect(t.sent).toEqual([]);
    expect(t.records).toEqual([]);
  });

  it('does not overwrite an active punishment of unknown length, and does not call it permanent', async () => {
    const lookup: ActivePunishmentLookup = {
      activeUntil: (_id, serverId) => Promise.resolve(serverId === 'eu1' ? 'unknown' : null),
    };
    const t = setup({ activeLookup: lookup });
    const result = await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 60,
      admin: ADMIN,
    });
    expect(result.results.find((r) => r.serverId === 'eu1')).toMatchObject({
      outcome: 'skipped',
      skipReason: 'unknown_existing',
    });
    expect(t.sent.map((s) => s.serverId).sort()).toEqual(['eu2', 'na2']);
  });

  it('maps an RCON command timeout to timeout (uncertain), not failed', async () => {
    const t = setup({
      reply: (serverId, command) =>
        serverId === 'eu1'
          ? Promise.reject(new RconTimeoutError(`Command "${command}" timed out after 10ms`))
          : Promise.resolve(OK),
    });
    const result = await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    expect(result.results.find((r) => r.serverId === 'eu1')).toMatchObject({
      outcome: 'timeout',
      uncertain: true,
    });
  });

  it.each(['client', 'fan-out'])(
    'excludes a queued command when its %s deadline expires',
    async (deadline) => {
      let queued: SendOptions | undefined;
      const t = setup({
        cfg: { ...config, servers: [config.servers[0]!] },
        onQueue: (options) => {
          queued = options;
        },
        reply: () =>
          deadline === 'client'
            ? Promise.reject(new RconTimeoutError('queued'))
            : new Promise<string>(() => {}),
      });
      const result = await t.service.apply({
        type: 'globalban',
        idempotencyKey: KEY,
        playFabId: ID,
        durationMinutes: 60,
        admin: ADMIN,
      });
      expect(result).toMatchObject({
        uncertain: 0,
        recorded: false,
        results: [{ outcome: 'timeout' }],
      });
      expect(t.echoes).toEqual([]);
      expect(t.records).toEqual([]);
      expect(destinationState.save).toHaveBeenCalledWith([]);
      if (deadline === 'fan-out') expect(queued?.signal?.aborted).toBe(true);
    },
  );

  it('never overrides the RCON client command timeout (that would drop the connection)', async () => {
    // A real ServerConfig carries its own RCON command timeout; it must be left alone.
    const server = { id: 'eu1', name: 'EU 1', rcon: { commandTimeoutMs: 10_000 } };
    const t = setup({
      cfg: {
        ...config,
        servers: [server],
        globalPunishments: { perServerTimeoutMs: 50 },
      },
    });
    await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]?.options?.timeoutMs).toBeUndefined();
  });

  it('never dispatches after the per-server deadline when preflight was slow', async () => {
    let resolveLookup!: (value: null) => void;
    const lookup: ActivePunishmentLookup = {
      activeUntil: () =>
        new Promise((resolve) => {
          resolveLookup = resolve;
        }),
    };
    const t = setup({
      activeLookup: lookup,
      cfg: { ...config, servers: [{ id: 'eu1', name: 'EU 1' }] },
    });
    const result = await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    expect(result.results[0]).toMatchObject({ outcome: 'timeout' });
    expect(result.results[0]?.uncertain).toBeUndefined();
    expect(result).toMatchObject({ succeeded: 0, uncertain: 0, recorded: false });
    resolveLookup(null);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(t.sent).toEqual([]);
    expect(t.echoes).toEqual([]);
  });

  it('treats empty, rejected and unconfirmed replies as failures and records nothing', async () => {
    const replies: Record<string, string> = {
      eu1: '',
      eu2: 'Could not ban player',
      na2: 'Player banned', // no explicit "processed successfully" confirmation
    };
    const t = setup({ reply: (serverId) => Promise.resolve(replies[serverId] ?? OK) });
    const result = await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    expect(result.results.filter((r) => r.outcome === 'failed').map((r) => r.serverId)).toEqual([
      'eu1',
      'eu2',
      'na2',
    ]);
    expect(result).toMatchObject({ succeeded: 0, failed: 3, recorded: false });
    expect(t.records).toEqual([]);
  });

  it('records the GLOBAL row with the caller-supplied idempotency key (policy admission id)', async () => {
    const t = setup();
    const input = {
      type: 'globalban' as const,
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    };
    await t.service.apply(input);
    await t.service.apply(input); // a retry of the same logical operation
    expect(t.records.map((r) => r.idempotencyKey)).toEqual([KEY, KEY]);
  });

  it('lists every policy destination before fan-out (one admission per logical operation)', () => {
    const t = setup();
    expect(t.service.policyServerIds()).toEqual(['eu1', 'eu2', 'na2']);
    // A sync includes its source, even one that ignores global punishments.
    expect(t.service.policyServerIds('eu1')).toEqual(['eu1', 'eu2', 'na2']);
    expect(t.service.policyServerIds('na1')).toEqual(['eu1', 'eu2', 'na1', 'na2']);
  });

  it('runs inside one ModerationPolicy admission and records with admission.id', async () => {
    const events: PolicyAuditEvent[] = [];
    const store: ModerationPolicyStore = {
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
      recordDelivery: () => Promise.resolve(),
    };
    const policy = new ModerationPolicy({
      limits: {
        enabled: true,
        allowPermanent: false,
        maxBanDurationMinutes: 1440,
        maxMuteDurationMinutes: 1440,
        perTargetWindow: { windowHours: 24 },
        perAdminWindow: { maxActions: 5, windowMinutes: 10, autoLockout: true, alertOnTrip: true },
        overrides: [],
      },
      roles: [],
      servers: config.servers.map((s) => ({ id: s.id })),
      identities: {
        resolveIdentity: () =>
          Promise.resolve({
            canonicalKey: `discord:${ADMIN.discordId}`,
            discordId: ADMIN.discordId,
            displayName: 'Mod',
          }),
      },
      getRoleIds: () => Promise.resolve([]),
      postAudit: () => Promise.resolve(),
      store,
      now: () => NOW,
    });
    const t = setup();
    const outcome = await policy.execute(
      {
        serverIds: t.service.policyServerIds(),
        type: 'globalban',
        playFabId: ID,
        durationMinutes: 60,
        actor: { source: 'discord', discordId: ADMIN.discordId, name: 'Mod' },
      },
      (admission) =>
        t.service.apply({
          type: 'globalban',
          idempotencyKey: admission.id,
          playFabId: PLAYER,
          durationMinutes: 60,
          admin: ADMIN,
        }),
    );
    expect(outcome.allowed).toBe(true);
    if (!outcome.allowed) return;
    expect(events).toHaveLength(1); // one admission for the whole fan-out
    expect(t.sent).toHaveLength(3);
    expect(t.records).toHaveLength(1);
    expect(t.records[0]?.idempotencyKey).toBe(outcome.admission.id);
  });

  it('rejects a missing or blank idempotency key before sending anything', async () => {
    const t = setup();
    for (const idempotencyKey of [undefined, '', '   ']) {
      await expect(
        t.service.apply({
          type: 'globalban',
          playFabId: PLAYER,
          durationMinutes: 5,
          admin: ADMIN,
          idempotencyKey,
        } as unknown as GlobalPunishmentInput),
      ).rejects.toThrow(/idempotencyKey/);
      await expect(
        t.service.syncFromServer({
          sourceServerId: 'eu1',
          occurredAt: new Date(NOW),
          action: 'ban',
          playFabId: PLAYER,
          durationMinutes: 5,
          admin: ADMIN,
          idempotencyKey,
        } as unknown as SyncInput),
      ).rejects.toThrow(/idempotencyKey/);
    }
    expect(t.sent).toEqual([]);
  });

  it('reports a destination write failure without replaying the fan-out', async () => {
    vi.mocked(destinationState.save).mockRejectedValueOnce(new Error('db down'));
    const t = setup();
    const result = await t.service.syncFromServer({
      sourceServerId: 'eu1',
      occurredAt: new Date(NOW),
      action: 'unban',
      playFabId: ID,
      idempotencyKey: KEY,
      admin: ADMIN,
    });
    expect(result).toMatchObject({ succeeded: 2, statePersisted: false });
    expect(formatGlobalResult(result!)).toContain('destination state could not be saved');
    expect(t.sent).toHaveLength(2);
    expect(t.records).toEqual([]);
  });

  it('reports applied-but-not-recorded', async () => {
    const t = setup({ recordFails: true });
    const result = await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    expect(result).toMatchObject({ succeeded: 3, recorded: false });
    expect(formatGlobalResult(result)).toMatch(/could not be written/);
  });
});

type Row = Record<string, unknown> & { date: Date };

/** Minimal evaluator for the filters MongoActivePunishmentLookup sends ($in, $or, $exists, array contains). */
function matches(row: Row, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$or') return (cond as Record<string, unknown>[]).some((sub) => matches(row, sub));
    const value = row[key];
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      const c = cond as { $in?: unknown[]; $exists?: boolean };
      if (c.$in) return c.$in.includes(value);
      if (c.$exists !== undefined) return (value !== undefined) === c.$exists;
    }
    return Array.isArray(value) ? value.includes(cond) : value === cond;
  });
}

/** Fakes PunishmentModel.findOne(...).sort({date:-1}).lean().exec() over in-memory rows. */
function fakePunishments(rows: Row[]) {
  return vi.spyOn(PunishmentModel, 'findOne').mockImplementation(((
    filter: Record<string, unknown>,
  ) => ({
    sort: () => ({
      lean: () => ({
        exec: () =>
          Promise.resolve(
            rows
              .filter((row) => matches(row, filter))
              .sort((a, b) => b.date.getTime() - a.date.getTime())[0] ?? null,
          ),
      }),
    }),
  })) as never);
}

describe('per-server applied outcomes and the default active-punishment lookup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stores which servers confirmed the punishment on the GLOBAL row', async () => {
    const t = setup({
      reply: (serverId) => Promise.resolve(serverId === 'eu2' ? 'Could not ban player' : OK),
    });
    await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    expect(t.records[0]?.appliedServerIds).toEqual(['eu1', 'na2']);
  });

  it('does not record a refused actorless global ban or block a subsequent shorter ban', async () => {
    fakePunishments([]);
    const cfg = configSchema.parse({
      discord: { guildId: '100000000000000001' },
      servers: [
        {
          id: 'eu1',
          name: 'EU 1',
          rcon: { host: '127.0.0.1', port: 27020, actorlessPunishments: true },
        },
      ],
    });
    const server = cfg.servers[0]!;
    const emitter = new EventEmitter<RconClientEvents>();
    const sent: string[] = [];
    const refusal = 'Ban failed: invalid player';
    const client = Object.assign(emitter, {
      state: 'authenticated' as const,
      isConnected: true,
      connect: () => {
        emitter.emit('authenticated');
        return Promise.resolve();
      },
      disconnect: () => Promise.resolve(),
      send: (command: string, options?: SendOptions) => {
        if (command.startsWith('ban ')) {
          options?.onDispatched?.();
          sent.push(command);
          return Promise.resolve(sent.length === 1 ? refusal : 'Ban processed successfully');
        }
        if (command === 'adminlist' || command === 'playerlist') return Promise.resolve('');
        if (command === 'info') return Promise.resolve('Map: Grad\nGameMode: Duel');
        return Promise.resolve('Listening');
      },
    });
    const manager = new ServerManager({
      servers: [{ ...server, rcon: { ...server.rcon, password: 'fixture' } }],
      refreshIntervalMs: 0,
      clientFactory: () => client,
    });
    const recordPunishment = vi.fn().mockResolvedValue({
      duplicate: false,
      adminActionRecorded: true,
      punishment: {},
    });
    const service = new GlobalPunishmentService({
      config: {
        ...config,
        servers: [server],
        globalPunishments: { perServerTimeoutMs: 500, maxConcurrency: 1 },
      },
      manager,
      recorder: { recordPunishment, registerExpectedEcho: vi.fn() },
      now: () => NOW,
    });
    const ban = {
      type: 'globalban' as const,
      idempotencyKey: KEY,
      playFabId: ID,
      durationMinutes: 0,
      admin: ADMIN,
    };
    try {
      await manager.start();
      const refused = await service.apply(ban);
      expect(refused).toMatchObject({ succeeded: 0, failed: 1, uncertain: 0, recorded: false });
      expect(refused.results[0]).toMatchObject({ outcome: 'failed', detail: refusal });
      expect(refused.results[0]?.uncertain).toBeUndefined();
      expect(recordPunishment).not.toHaveBeenCalled();
      expect(
        await new MongoActivePunishmentLookup(() => NOW).activeUntil(ID, server.id, 'ban'),
      ).toBeNull();

      const shorter = await service.apply({
        ...ban,
        idempotencyKey: 'shorter',
        durationMinutes: 60,
      });
      expect(shorter).toMatchObject({ succeeded: 1, failed: 0, uncertain: 0, recorded: true });
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatch(new RegExp('^ban ' + ID + ' 60(?: |$)'));
      expect(recordPunishment).toHaveBeenCalledTimes(1);
    } finally {
      await service.flush();
      await manager.stop();
    }
  });

  it('uses MongoActivePunishmentLookup by default and fails closed when it throws', async () => {
    const spy = vi.spyOn(PunishmentModel, 'findOne').mockImplementation((() => ({
      sort: () => ({ lean: () => ({ exec: () => Promise.reject(new Error('db down')) }) }),
    })) as never);
    const t = setup({ activeLookup: 'default' });
    const result = await t.service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(t.sent).toEqual([]);
    expect(result).toMatchObject({ succeeded: 0, failed: 3, recorded: false });
  });

  it('a partial GLOBAL row does not hide a longer ban on a server it skipped', async () => {
    const rows: Row[] = [
      {
        playFabId: ID,
        serverId: 'eu1',
        type: 'ban',
        durationMinutes: 0,
        date: new Date(NOW - 600_000),
      },
    ];
    fakePunishments(rows);
    let clock = NOW;
    const t = setup({ activeLookup: 'default' });
    const persist = () => {
      const r = t.records.at(-1)!;
      rows.push({
        playFabId: r.playerId,
        serverId: r.serverId,
        type: r.type,
        durationMinutes: r.durationMinutes ?? undefined,
        appliedServerIds: r.appliedServerIds,
        date: new Date((clock += 1000)),
      });
    };
    const first = await t.service.apply({
      type: 'globalban',
      idempotencyKey: 'k1',
      playFabId: PLAYER,
      durationMinutes: 60,
      admin: ADMIN,
    });
    expect(first.results.find((r) => r.serverId === 'eu1')?.skipReason).toBe('longer_existing');
    persist();
    const second = await t.service.apply({
      type: 'globalban',
      idempotencyKey: 'k2',
      playFabId: PLAYER,
      durationMinutes: 120,
      admin: ADMIN,
    });
    // Before: the newer 60-minute GLOBAL row looked like EU1's active ban, so 120 overwrote permanent.
    expect(second.results.find((r) => r.serverId === 'eu1')).toMatchObject({
      outcome: 'skipped',
      skipReason: 'longer_existing',
    });
    expect(t.sent.filter((s) => s.serverId === 'eu1')).toEqual([]);
  });

  it('a GLOBAL unban that failed on a server does not hide its still-active ban', async () => {
    const rows: Row[] = [
      {
        playFabId: ID,
        serverId: 'eu1',
        type: 'ban',
        durationMinutes: 0,
        date: new Date(NOW - 600_000),
      },
    ];
    fakePunishments(rows);
    const t = setup({
      activeLookup: 'default',
      reply: (serverId, command) =>
        Promise.resolve(serverId === 'eu1' && command.startsWith('unban') ? 'Error: failed' : OK),
    });
    await t.service.apply({
      type: 'globalunban',
      idempotencyKey: 'u1',
      playFabId: PLAYER,
      admin: ADMIN,
    });
    const r = t.records.at(-1)!;
    expect(r.appliedServerIds).toEqual(['eu2', 'na2']);
    rows.push({
      playFabId: ID,
      serverId: 'GLOBAL',
      type: 'globalunban',
      appliedServerIds: r.appliedServerIds,
      date: new Date(NOW - 1000),
    });
    const ban = await t.service.apply({
      type: 'globalban',
      idempotencyKey: 'b1',
      playFabId: PLAYER,
      durationMinutes: 30,
      admin: ADMIN,
    });
    expect(ban.results.find((x) => x.serverId === 'eu1')?.skipReason).toBe('longer_existing');
    expect(ban.results.find((x) => x.serverId === 'eu2')?.outcome).toBe('ok');
  });

  it.each(['ban', 'mute'] as const)(
    'keeps a synced %s on its destination until a confirmed release',
    async (action) => {
      fakePunishments([]);
      let now = NOW;
      const t = setup({ activeLookup: 'default', now: () => now });
      const sync = {
        action,
        sourceServerId: 'eu1',
        occurredAt: new Date(NOW),
        playFabId: ID,
        idempotencyKey: KEY,
        durationMinutes: 30,
        admin: ADMIN,
      };
      await t.service.syncFromServer(sync);
      const short = {
        type: action === 'ban' ? ('globalban' as const) : ('globalmute' as const),
        playFabId: ID,
        idempotencyKey: 'short',
        durationMinutes: 10,
        admin: ADMIN,
      };
      now += 1000;
      const first = await t.service.apply(short);
      expect(first.results.find((r) => r.serverId === 'eu2')?.skipReason).toBe('longer_existing');
      now += 1000;
      await t.service.syncFromServer({
        ...sync,
        action: action === 'ban' ? 'unban' : 'unmute',
        idempotencyKey: 'release',
        occurredAt: new Date(now),
      });
      now += 1000;
      const afterRelease = await t.service.apply({ ...short, idempotencyKey: 'new' });
      expect(afterRelease.results.find((r) => r.serverId === 'eu2')?.outcome).toBe('ok');
    },
  );

  it('protects a possibly applied ban and does not clear it on an uncertain unban', async () => {
    fakePunishments([]);
    let now = NOW;
    const t = setup({
      cfg: { ...config, servers: [config.servers[0]!] },
      activeLookup: 'default',
      now: () => now,
      reply: () => Promise.reject(new RconTimeoutError('no acknowledgement')),
    });
    const ban = {
      type: 'globalban' as const,
      idempotencyKey: KEY,
      playFabId: ID,
      durationMinutes: 60,
      admin: ADMIN,
    };
    const first = await t.service.apply(ban);
    expect(first).toMatchObject({ succeeded: 0, uncertain: 1 });
    expect(t.records[0]?.appliedServerIds).toEqual([]);
    now += 1000;
    await t.service.apply({ ...ban, type: 'globalunban', idempotencyKey: 'release' });
    const short = await t.service.apply({ ...ban, durationMinutes: 10, idempotencyKey: 'short' });
    expect(short.results[0]?.skipReason).toBe('longer_existing');
    expect(t.sent).toHaveLength(2);
    now += 61 * 60_000;
    expect(
      (await t.service.apply({ ...ban, durationMinutes: 10, idempotencyKey: 'later' })).uncertain,
    ).toBe(1);
  });

  it('still treats legacy GLOBAL rows (no per-server outcomes) as applying everywhere', async () => {
    fakePunishments([
      {
        playFabId: ID,
        serverId: 'GLOBAL',
        type: 'globalban',
        durationMinutes: 0,
        date: new Date(NOW - 1000),
      },
    ]);
    await expect(
      new MongoActivePunishmentLookup(() => NOW).activeUntil(ID, 'eu1', 'ban'),
    ).resolves.toBe('permanent');
  });
});

/** In-memory ModerationStore with the same idempotency semantics as the Mongo store. */
class MemoryModerationStore implements ModerationStore {
  rows: PersistedPunishment[] = [];
  private pending = new Set<string>();
  persistPunishment(input: PersistPunishmentInput) {
    const existing = this.rows.find((r) => r.idempotencyKey === input.idempotencyKey);
    if (existing) return Promise.resolve({ inserted: false, punishment: existing });
    const row = { ...input, id: `id-${this.rows.length + 1}` };
    this.rows.push(row);
    this.pending.add(input.idempotencyKey);
    return Promise.resolve({ inserted: true, punishment: row });
  }
  recordAdminAction(key: string) {
    this.pending.delete(key);
    return Promise.resolve();
  }
  claimReport() {
    return Promise.resolve(false);
  }
  queryPunishments() {
    return Promise.resolve({ items: [], total: 0 });
  }
}

describe('echo suppression against real RCON broadcasts', () => {
  /** A real broadcast for an RCON-issued ban, in the fixture's "Admin RCON (RCON)" form. */
  function rconBroadcast(action: 'banned' | 'unbanned') {
    const line = PUNISHMENT_FIXTURES.rconAdmin
      .replace(PLAYFAB_ID_B, ID)
      .replace('kicked player', `${action} player`);
    const event = parsePunishmentBroadcast(
      action === 'banned'
        ? line.replace('(Reason: AutoMod)', '(Duration: 5, Reason: cheating)')
        : line.replace(' (Reason: AutoMod)', ''),
    );
    expect(event).toMatchObject({ adminId: 'RCON', adminName: 'RCON', targetId: ID });
    return event!;
  }

  it('suppresses each server echo of a global ban, logging it once as GLOBAL', async () => {
    const store = new MemoryModerationStore();
    const recorder = new PunishmentService({ store, clock: { now: () => NOW } });
    const sent: string[] = [];
    const service = new GlobalPunishmentService({
      config,
      manager: {
        send: (serverId, _command, options) => {
          options?.onDispatched?.();
          sent.push(serverId);
          return Promise.resolve(OK);
        },
      },
      recorder,
      activeLookup: { activeUntil: () => Promise.resolve(null) },
      now: () => NOW,
    });
    const input = {
      type: 'globalban' as const,
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      reason: 'cheating',
      admin: ADMIN,
    };
    await service.apply(input);
    await service.apply(input); // retry of the same operation: still one row
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({
      serverId: 'GLOBAL',
      type: 'globalban',
      idempotencyKey: KEY,
      appliedServerIds: ['eu1', 'eu2', 'na2'],
    });

    for (const serverId of ['eu1', 'eu2', 'na2']) {
      await expect(
        recorder.handlePunishmentBroadcast(serverId, rconBroadcast('banned')),
      ).resolves.toEqual({ suppressed: true });
    }
    // Second apply registered a second echo per server; consume those too.
    for (const serverId of ['eu1', 'eu2', 'na2']) {
      await recorder.handlePunishmentBroadcast(serverId, rconBroadcast('banned'));
    }
    expect(store.rows).toHaveLength(1);

    // An unrelated later RCON ban is not swallowed (echoes are one-shot).
    const independent = await recorder.handlePunishmentBroadcast('eu1', rconBroadcast('banned'));
    expect(independent.suppressed).toBe(false);
    expect(store.rows).toHaveLength(2);
  });

  it('cancels the expected echo when a server definitely rejected the command', async () => {
    const store = new MemoryModerationStore();
    const recorder = new PunishmentService({ store, clock: { now: () => NOW } });
    const service = new GlobalPunishmentService({
      config,
      manager: {
        send: (serverId, _command, options) => {
          if (serverId === 'na2') return Promise.reject(new Error('Server "na2" is not started'));
          options?.onDispatched?.();
          return Promise.resolve(serverId === 'eu2' ? 'Could not ban player' : OK);
        },
      },
      recorder,
      activeLookup: { activeUntil: () => Promise.resolve(null) },
      now: () => NOW,
    });
    await service.apply({
      type: 'globalban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    await expect(
      recorder.handlePunishmentBroadcast('eu1', rconBroadcast('banned')),
    ).resolves.toEqual({
      suppressed: true,
    });
    // A later, unrelated RCON ban on a server that rejected ours must still be logged.
    for (const serverId of ['eu2', 'na2']) {
      const result = await recorder.handlePunishmentBroadcast(serverId, rconBroadcast('banned'));
      expect(result.suppressed, serverId).toBe(false);
    }
  });

  it('suppresses the RCON echo of a synced unban on the other servers', async () => {
    const store = new MemoryModerationStore();
    const recorder = new PunishmentService({ store, clock: { now: () => NOW } });
    const service = new GlobalPunishmentService({
      config,
      manager: {
        send: (_id, _command, options) => {
          options?.onDispatched?.();
          return Promise.resolve(OK);
        },
      },
      recorder,
      now: () => NOW,
    });
    await service.syncFromServer({
      sourceServerId: 'eu1',
      occurredAt: new Date(NOW),
      action: 'unban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      admin: ADMIN,
    });
    await expect(
      recorder.handlePunishmentBroadcast('eu2', rconBroadcast('unbanned')),
    ).resolves.toEqual({ suppressed: true });
    expect(store.rows).toHaveLength(0);
  });
});

describe('GlobalPunishmentService.syncFromServer', () => {
  it('copies a local ban to the other servers without recording again', async () => {
    const t = setup();
    const result = await t.service.syncFromServer({
      sourceServerId: 'eu1',
      occurredAt: new Date(NOW),
      action: 'ban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 30,
      reason: 'spam',
      admin: { source: 'ingame', playFabId: '0123456789ABCDEF', name: 'Admin' },
    });
    expect(t.sent.map((s) => s.serverId).sort()).toEqual(['eu2', 'na2']);
    expect(result?.results.find((r) => r.serverId === 'eu1')).toMatchObject({
      skipReason: 'source_server',
    });
    expect(t.records).toEqual([]);
    expect(t.echoes).toHaveLength(2);
  });

  it('does nothing when syncServerPunishments is off', async () => {
    const t = setup({ cfg: { ...config, syncServerPunishments: false } });
    expect(
      await t.service.syncFromServer({
        sourceServerId: 'eu1',
        occurredAt: new Date(NOW),
        action: 'mute',
        idempotencyKey: KEY,
        playFabId: PLAYER,
        durationMinutes: 5,
        admin: ADMIN,
      }),
    ).toBeNull();
    expect(t.sent).toEqual([]);
  });
});

describe('helpers', () => {
  it('builds server commands', () => {
    expect(buildServerCommand('ban', ID, 0, '')).toBe(`ban ${ID} 0`);
    expect(buildServerCommand('mute', ID, 10, 'ignored')).toBe(`mute ${ID} 10`);
    expect(buildServerCommand('unmute', ID, undefined, '')).toBe(`unmute ${ID}`);
  });

  it('reads RCON replies', () => {
    expect(isPunishmentSuccessResponse('Ban processed successfully')).toBe(true);
    expect(isPunishmentSuccessResponse('Command processed successfully\0')).toBe(true);
    for (const reply of [
      '',
      '   \0',
      'Player is already banned',
      'Unknown command',
      'Could not ban player',
      'Cannot ban player',
      'Not authorized',
      'Unauthorized to ban',
      'Command rejected',
      'Permission denied',
      'Error: processed successfully?',
      'Player banned',
    ]) {
      expect(isPunishmentSuccessResponse(reply), reply).toBe(false);
      expect(isPunishmentFailureResponse(reply), reply).toBe(true);
    }
  });

  it('compares punishment ends', () => {
    const later = new Date(NOW + 2000);
    const sooner = new Date(NOW + 1000);
    expect(outlasts(null, 'permanent')).toBe(false);
    expect(outlasts('permanent', later)).toBe(true);
    expect(outlasts('permanent', 'permanent')).toBe(false);
    expect(outlasts(later, sooner)).toBe(true);
    expect(outlasts(sooner, later)).toBe(false);
    expect(outlasts(later, 'permanent')).toBe(false);
    expect(outlasts('unknown', later)).toBe(true);
    expect(outlasts('unknown', 'permanent')).toBe(false);
  });

  it('works out what a newest row means', () => {
    const date = new Date(NOW - 30 * 60_000);
    expect(activeUntilFromRow(null, NOW)).toBeNull();
    expect(activeUntilFromRow({ type: 'unban', date }, NOW)).toBeNull();
    expect(activeUntilFromRow({ type: 'globalunmute', date }, NOW)).toBeNull();
    expect(activeUntilFromRow({ type: 'ban', date, durationMinutes: 0 }, NOW)).toBe('permanent');
    // #78: a missing duration is unknown, not permanent.
    expect(activeUntilFromRow({ type: 'globalban', date }, NOW)).toBe('unknown');
    expect(activeUntilFromRow({ type: 'mute', date, durationMinutes: 10 }, NOW)).toBeNull();
    expect(activeUntilFromRow({ type: 'mute', date, durationMinutes: 60 }, NOW)).toEqual(
      new Date(NOW + 30 * 60_000),
    );
  });

  it('formats a per-server report', () => {
    const text = formatGlobalResult({
      kind: 'global',
      type: 'globalban',
      playFabId: ID,
      succeeded: 1,
      failed: 1,
      uncertain: 0,
      skipped: 1,
      recorded: true,
      results: [
        { serverId: 'a', serverName: 'A', outcome: 'ok' },
        { serverId: 'b', serverName: 'B', outcome: 'failed', detail: 'Unknown command' },
        { serverId: 'c', serverName: 'C', outcome: 'skipped', skipReason: 'ignores_global' },
      ],
    });
    expect(text).toContain('1 applied, 1 failed, 1 skipped');
    expect(text).toContain('- B: failed: Unknown command');
    expect(text).toContain('ignores global punishments');
    vi.restoreAllMocks();
  });

  it('does not warn about the punishment log for a successful sync', async () => {
    const t = setup();
    const result = await t.service.syncFromServer({
      sourceServerId: 'eu1',
      occurredAt: new Date(NOW),
      action: 'ban',
      idempotencyKey: KEY,
      playFabId: PLAYER,
      durationMinutes: 30,
      admin: ADMIN,
    });
    expect(result).toMatchObject({ kind: 'sync', succeeded: 2 });
    const text = formatGlobalResult(result!);
    expect(text).not.toMatch(/could not be written/);
    expect(text).toContain('Sync of ban');
  });

  it('escapes server names and RCON details and stays under the Discord limit', () => {
    const results = Array.from({ length: 60 }, (_, i) => ({
      serverId: `s${i}`,
      serverName: `**EU ${i}** @everyone <@123456789012345678>`,
      outcome: 'failed' as const,
      detail: `ban ${ID} 5 [click](https://evil.example) @here `.padEnd(300, 'x'),
    }));
    const text = formatGlobalResult({
      kind: 'global',
      type: 'globalban',
      playFabId: ID,
      succeeded: 0,
      failed: 60,
      uncertain: 0,
      skipped: 0,
      recorded: false,
      results,
    });
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).not.toMatch(/(^|[^\u200b])@(everyone|here)/);
    expect(text).not.toContain('<@123456789012345678>');
    expect(text).not.toContain('](https://');
    expect(text).not.toContain('**EU');
    expect(text).toMatch(/more server/);
  });
});

describe('global punishment review races', () => {
  const oneServer: GlobalPunishmentConfig = {
    servers: [{ id: 'eu2', name: 'EU 2' }],
    syncServerPunishments: true,
    globalPunishments: { perServerTimeoutMs: 10, maxConcurrency: 1 },
  };
  const ban: GlobalPunishmentInput = {
    type: 'globalban',
    playFabId: ID,
    durationMinutes: 60,
    admin: ADMIN,
    idempotencyKey: 'long',
  };
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  it.each([OK, 'Could not ban player'])('reconciles a late reply: %s', async (reply) => {
    fakePunishments([]);
    let release!: (reply: string) => void;
    const t = setup({
      cfg: oneServer,
      activeLookup: 'default',
      reply: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const initial = await t.service.apply(ban);
    expect(initial.uncertain).toBe(1);
    expect(
      await new MongoActivePunishmentLookup(() => NOW).activeUntil(ID, 'eu2', 'ban'),
    ).not.toBeNull();
    release(reply);
    await turn();
    await t.service.flush();
    expect(destinationState.settle).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'long', uncertain: false }),
      reply === OK,
    );
    const active = await new MongoActivePunishmentLookup(() => NOW).activeUntil(ID, 'eu2', 'ban');
    if (reply === OK) {
      expect(active).toEqual(new Date(NOW + 60 * 60_000));
      expect(vi.spyOn(PunishmentModel, 'updateOne')).toHaveBeenCalledWith(
        { idempotencyKey: 'long', serverId: 'GLOBAL' },
        { $addToSet: { appliedServerIds: 'eu2' } },
      );
    } else {
      expect(active).toBeNull();
    }
  });
  it('reconciles a late successful release and never resurrects it from a later failure reply', async () => {
    fakePunishments([
      {
        playFabId: ID,
        serverId: 'eu2',
        type: 'ban',
        durationMinutes: 0,
        date: new Date(NOW - 1000),
      },
    ]);
    let release!: (reply: string) => void;
    const t = setup({
      cfg: oneServer,
      activeLookup: 'default',
      reply: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    await t.service.apply({ ...ban, type: 'globalunban', idempotencyKey: 'release' });
    const echo = t.echoes[0] as { onConfirmed: () => void };
    echo.onConfirmed();
    await t.service.flush();
    expect(
      await new MongoActivePunishmentLookup(() => NOW).activeUntil(ID, 'eu2', 'ban'),
    ).toBeNull();
    release('Could not unban player');
    await turn();
    await t.service.flush();
    expect(
      await new MongoActivePunishmentLookup(() => NOW).activeUntil(ID, 'eu2', 'ban'),
    ).toBeNull();
  });
  it('settles a late broadcast consumed by the real punishment recorder', async () => {
    fakePunishments([]);
    const recorder = new PunishmentService({
      store: new MemoryModerationStore(),
      clock: { now: () => NOW },
    });
    let reply!: (text: string) => void;
    const service = new GlobalPunishmentService({
      config: oneServer,
      recorder,
      now: () => NOW,
      activeLookup: { activeUntil: () => Promise.resolve(null) },
      manager: {
        send: (_server, _command, options) => {
          options?.onDispatched?.();
          return new Promise((resolve) => {
            reply = resolve;
          });
        },
      },
    });
    const result = await service.apply({ ...ban, playFabId: PLAYFAB_ID_B });
    expect(result.uncertain).toBe(1);
    const broadcast = parsePunishmentBroadcast(
      `Punishment: Admin RCON (RCON) banned player ${PLAYFAB_ID_B} (Duration: 60, Reason: test)`,
    );
    if (!broadcast || broadcast.type !== 'punishment')
      throw new Error('Expected punishment fixture');
    expect(await recorder.handlePunishmentBroadcast('eu2', broadcast)).toEqual({
      suppressed: true,
    });
    await service.flush();
    expect(destinationState.settle).toHaveBeenCalledWith(
      expect.objectContaining({ playFabId: PLAYFAB_ID_B, serverId: 'eu2' }),
      true,
    );
    reply(OK);
    await turn();
    await service.flush();
  });
  it('a late old release cannot clear a newer restriction even within one clock tick', async () => {
    fakePunishments([]);
    let release!: (text: string) => void;
    const t = setup({
      cfg: oneServer,
      activeLookup: 'default',
      reply: (_server, command) =>
        command.startsWith('unban')
          ? new Promise((resolve) => {
              release = resolve;
            })
          : Promise.resolve(OK),
    });
    await t.service.apply({ ...ban, type: 'globalunban', idempotencyKey: 'old-release' });
    await t.service.apply({ ...ban, durationMinutes: 0, idempotencyKey: 'new-ban' });
    release(OK);
    await turn();
    await t.service.flush();
    expect(await new MongoActivePunishmentLookup(() => NOW).activeUntil(ID, 'eu2', 'ban')).toBe(
      'permanent',
    );
  });
  it('blocks subsequent operations if destination evidence could not be saved', async () => {
    vi.mocked(destinationState.save).mockRejectedValue(new Error('state unavailable'));
    const t = setup({ cfg: oneServer });
    expect((await t.service.apply(ban)).statePersisted).toBe(false);
    await expect(
      t.service.apply({ ...ban, durationMinutes: 10, idempotencyKey: 'short' }),
    ).rejects.toThrow('Reconcile this player');
    expect(t.sent).toHaveLength(1);
  });
  it('serializes concurrent long then short bans through receipt persistence', async () => {
    fakePunishments([]);
    let release!: (reply: string) => void;
    const t = setup({
      cfg: { ...oneServer, globalPunishments: { perServerTimeoutMs: 1000 } },
      activeLookup: 'default',
      reply: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const long = t.service.apply(ban);
    await turn();
    const short = t.service.apply({ ...ban, durationMinutes: 10, idempotencyKey: 'short' });
    await turn();
    expect(t.sent).toHaveLength(1);
    release(OK);
    await long;
    const result = await short;
    expect(result.results[0]?.skipReason).toBe('longer_existing');
    expect(t.sent).toHaveLength(1);
  });
  it('drops an older sync queued behind a newer global release', async () => {
    fakePunishments([]);
    const t = setup({ cfg: oneServer, activeLookup: 'default' });
    const release = t.service.apply({ ...ban, type: 'globalunban', idempotencyKey: 'release' });
    const sync = t.service.syncFromServer({
      sourceServerId: 'eu1',
      occurredAt: new Date(NOW - 1000),
      action: 'ban',
      playFabId: ID,
      durationMinutes: 30,
      admin: ADMIN,
      idempotencyKey: 'old-sync',
    });
    await release;
    expect((await sync)?.results[0]?.skipReason).toBe('stale_event');
    expect(t.sent.map((x) => x.command)).toEqual([`unban ${ID}`]);
  });
  it('does not send a sync whose preflight is overtaken by a newer release', async () => {
    let releaseLookup!: () => void;
    const waiting = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const t = setup({
      cfg: { ...oneServer, globalPunishments: { perServerTimeoutMs: 1000 } },
      activeLookup: {
        activeUntil: async () => {
          await waiting;
          return null;
        },
      },
    });
    const sync = t.service.syncFromServer({
      sourceServerId: 'eu1',
      occurredAt: new Date(NOW - 1000),
      action: 'ban',
      playFabId: ID,
      durationMinutes: 30,
      admin: ADMIN,
      idempotencyKey: 'old-sync',
    });
    await turn();
    const release = t.service.apply({ ...ban, type: 'globalunban', idempotencyKey: 'release' });
    releaseLookup();
    expect((await sync)?.results[0]?.skipReason).toBe('stale_event');
    await release;
    expect(t.sent.map((x) => x.command)).toEqual([`unban ${ID}`]);
  });
  it('still sends an older sync when a newer release is refused by its precondition', async () => {
    let releaseLookup!: () => void;
    const waiting = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const t = setup({
      cfg: { ...oneServer, globalPunishments: { perServerTimeoutMs: 1000 } },
      activeLookup: {
        activeUntil: async () => {
          await waiting;
          return null;
        },
      },
    });
    const sync = t.service.syncFromServer({
      sourceServerId: 'eu1',
      occurredAt: new Date(NOW - 1000),
      action: 'ban',
      playFabId: ID,
      durationMinutes: 30,
      admin: ADMIN,
      idempotencyKey: 'old-sync',
    });
    await turn();
    // An appeal whose ban changed before dispatch: refused, nothing sent.
    const appeal = t.service.apply({
      ...ban,
      type: 'globalunban',
      idempotencyKey: 'appeal',
      precondition: () => Promise.reject(new Error('The global ban changed before dispatch')),
    });
    const refused = expect(appeal).rejects.toThrow('changed before dispatch');
    releaseLookup();
    expect((await sync)?.results[0]).toMatchObject({ serverId: 'eu2', outcome: 'ok' });
    await refused;
    expect(t.sent.map((x) => x.command)).toEqual([`ban ${ID} 30`]);
  });
  it('uses persisted event order to reject an old sync after service recreation', async () => {
    fakePunishments([]);
    const t = setup({ cfg: oneServer, activeLookup: 'default' });
    await t.service.apply({ ...ban, type: 'globalunban', idempotencyKey: 'release' });
    const next = setup({ cfg: oneServer, activeLookup: 'default' });
    const result = await next.service.syncFromServer({
      sourceServerId: 'eu1',
      occurredAt: new Date(NOW - 1000),
      action: 'ban',
      playFabId: ID,
      durationMinutes: 30,
      admin: ADMIN,
      idempotencyKey: 'old-sync',
    });
    expect(result?.results[0]?.skipReason).toBe('stale_event');
    expect(next.sent).toEqual([]);
  });
  it('an old sync release after restart cannot clear a newer restriction whose reply timed out', async () => {
    fakePunishments([]);
    const t = setup({
      cfg: oneServer,
      activeLookup: 'default',
      reply: () => new Promise<string>(() => undefined),
    });
    const applied = await t.service.apply(ban);
    expect(applied.uncertain).toBe(1);
    const lookup = new MongoActivePunishmentLookup(() => NOW);
    expect(await lookup.activeUntil(ID, 'eu2', 'ban')).not.toBeNull();

    const next = setup({ cfg: oneServer, activeLookup: 'default' });
    const result = await next.service.syncFromServer({
      sourceServerId: 'eu1',
      occurredAt: new Date(NOW - 1000),
      action: 'unban',
      playFabId: ID,
      admin: ADMIN,
      idempotencyKey: 'old-unban',
    });
    expect(result?.results[0]?.skipReason).toBe('stale_event');
    expect(next.sent).toEqual([]);
    expect(await lookup.activeUntil(ID, 'eu2', 'ban')).not.toBeNull();
  });
});

describe('bounded per-player persistence', () => {
  const oneServer: GlobalPunishmentConfig = {
    servers: [{ id: 'eu2', name: 'EU 2' }],
    syncServerPunishments: true,
    globalPunishments: { perServerTimeoutMs: 50, maxConcurrency: 1 },
  };
  const ban: GlobalPunishmentInput = {
    type: 'globalban',
    playFabId: ID,
    durationMinutes: 60,
    admin: ADMIN,
    idempotencyKey: 'long',
  };
  const never = <T>() => new Promise<T>(() => undefined);

  it('a hung destination write blocks the player instead of stalling the queue', async () => {
    vi.mocked(destinationState.save).mockImplementation(never);
    const t = setup({ cfg: oneServer, persistenceTimeoutMs: 20 });
    expect((await t.service.apply(ban)).statePersisted).toBe(false);
    await expect(
      t.service.apply({ ...ban, durationMinutes: 10, idempotencyKey: 'short' }),
    ).rejects.toThrow('Reconcile this player');
    expect(t.sent).toHaveLength(1);
  });

  it('a hung GLOBAL record is reported as not recorded and later operations still run', async () => {
    const t = setup({ cfg: oneServer, recordHangs: true, persistenceTimeoutMs: 20 });
    const first = await t.service.apply(ban);
    expect(first.succeeded).toBe(1);
    expect(first.recorded).toBe(false);
    await t.service.apply({ ...ban, type: 'globalunban', idempotencyKey: 'release' });
    expect(t.sent.map((x) => x.command)).toEqual([`ban ${ID} 60`, `unban ${ID}`]);
  });

  it('adds a late-confirmed server to a GLOBAL row whose insert landed after its timeout', async () => {
    const rows = new Map<string, { appliedServerIds: string[] }>();
    vi.spyOn(PunishmentModel, 'updateOne').mockImplementation(((
      filter: { idempotencyKey: string },
      update: { $addToSet: { appliedServerIds: string | { $each: string[] } } },
    ) => {
      const row = rows.get(filter.idempotencyKey);
      if (row) {
        const add = update.$addToSet.appliedServerIds;
        for (const id of typeof add === 'string' ? [add] : add.$each)
          if (!row.appliedServerIds.includes(id)) row.appliedServerIds.push(id);
      }
      return { exec: () => Promise.resolve({ matchedCount: row ? 1 : 0 }) };
    }) as never);
    let reply!: (text: string) => void;
    let insert!: () => void;
    let recordCalls = 0;
    const service = new GlobalPunishmentService({
      config: oneServer,
      now: () => NOW,
      persistenceTimeoutMs: 20,
      activeLookup: { activeUntil: () => Promise.resolve(null) },
      manager: {
        send: (_server, _command, options) => {
          options?.onDispatched?.();
          return new Promise((resolve) => {
            reply = resolve;
          });
        },
      },
      recorder: {
        registerExpectedEcho: () => undefined,
        recordPunishment: (input) => {
          recordCalls++;
          return new Promise((resolve) => {
            insert = () => {
              rows.set(input.idempotencyKey!, {
                appliedServerIds: [...(input.appliedServerIds ?? [])],
              });
              resolve({ duplicate: false, adminActionRecorded: true, punishment: {} as never });
            };
          });
        },
      },
    });
    const result = await service.apply(ban);
    expect(result).toMatchObject({ uncertain: 1, recorded: false });
    reply(OK);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await service.flush();
    insert();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await service.flush();
    expect(rows.get('long')?.appliedServerIds).toEqual(['eu2']);
    expect(recordCalls).toBe(1);
  });

  it('flush() returns when a late reconciliation write hangs', async () => {
    vi.mocked(destinationState.settle).mockImplementation(never);
    let reply!: (text: string) => void;
    const t = setup({
      cfg: oneServer,
      persistenceTimeoutMs: 20,
      reply: () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    });
    expect((await t.service.apply(ban)).uncertain).toBe(1);
    reply(OK);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await t.service.flush();
  });

  it('forgets per-player ordering state once nothing for that player is pending', async () => {
    let clock = NOW;
    const t = setup({ cfg: oneServer, now: () => clock });
    for (let i = 0; i < 5; i++) {
      await t.service.apply({
        ...ban,
        playFabId: `${'0'.repeat(15)}${i}`,
        idempotencyKey: `k${i}`,
      });
    }
    clock += 60 * 60_000;
    await t.service.apply(ban);
    const internals = t.service as unknown as {
      latestEvents: Map<string, unknown>;
      dispatchTimes: Map<string, unknown>;
    };
    expect(internals.latestEvents.size).toBeLessThanOrEqual(1);
    expect(internals.dispatchTimes.size).toBeLessThanOrEqual(1);
  });
});
