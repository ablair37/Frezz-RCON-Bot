import { describe, expect, it, vi } from 'vitest';
import type { AdminSource } from '../../db/models/index.js';
import type { PunishmentBroadcastEvent } from '../../rcon/index.js';
import {
  PunishmentService,
  PunishmentValidationError,
  type AdminActionIncrement,
  type AdminIdentityResolver,
  type AdminResolutionQuery,
  type DiscordReportPayload,
  type HistoryStoreQuery,
  type ModerationStore,
  type PersistPunishmentInput,
  type PersistedPunishment,
  type PlayerLookup,
  type PlayerProfile,
  type PunishmentServiceOptions,
  type RecordPunishmentInput,
  type WebhookSender,
  type WebhookSendRequest,
} from './index.js';

const PLAYER_ID = '8DB047B901A3A6D0';
const PLAYER_ID_B = '909275ECE8FEDDB';
const PLAYFAB_ADMIN = 'A1B2C3D4E5F60718';
const PLAYFAB_ADMIN_B = 'B1B2C3D4E5F60718';
const DISCORD_ADMIN = '100000000000000001';
const DISCORD_ADMIN_B = '100000000000000002';
const STEAM_ID = '76561198000000001';
const INVALID_STEAM_ID = '76569999999999999';

const BASE_TIME = Date.parse('2026-12-14T12:00:00.000Z');

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class MemoryStore implements ModerationStore {
  punishments: PersistedPunishment[] = [];
  adminActions = new Map<string, AdminActionIncrement>();
  queries: HistoryStoreQuery[] = [];
  persistCalls: number[] = [];
  failNextIncrement = false;
  private nextId = 1;

  persistPunishment(
    input: PersistPunishmentInput,
  ): Promise<{ inserted: boolean; punishment: PersistedPunishment }> {
    this.persistCalls.push(this.persistCalls.length + 1);
    const existing = this.punishments.find((p) => p.idempotencyKey === input.idempotencyKey);
    if (existing) return Promise.resolve({ inserted: false, punishment: existing });
    const { idempotencyKey, ...rest } = input;
    const stored: PersistedPunishment = {
      ...rest,
      idempotencyKey,
      id: `id-${String(this.nextId).padStart(4, '0')}`,
    };
    this.nextId += 1;
    this.punishments.push(stored);
    this.pending.add(idempotencyKey);
    return Promise.resolve({ inserted: true, punishment: stored });
  }

  /** Keys whose AdminAction count is still pending (mirrors `adminActionPending`). */
  pending = new Set<string>();
  reportsPending = new Set<string>();
  commitThenThrow = false;

  claimReport(idempotencyKey: string): Promise<boolean> {
    return Promise.resolve(this.reportsPending.delete(idempotencyKey));
  }

  recordAdminAction(idempotencyKey: string, input: AdminActionIncrement): Promise<void> {
    if (!this.pending.has(idempotencyKey)) return Promise.resolve();
    if (this.failNextIncrement) {
      this.failNextIncrement = false;
      return Promise.reject(new Error('admin action write failed'));
    }
    const key = `${input.serverId}:${input.adminKey}:${input.command}:${input.date}`;
    const existing = this.adminActions.get(key);
    if (existing) {
      existing.count += input.count;
      existing.adminName = input.adminName;
    } else {
      this.adminActions.set(key, { ...input });
    }
    this.pending.delete(idempotencyKey);
    this.reportsPending.add(idempotencyKey);
    if (this.commitThenThrow) {
      this.commitThenThrow = false;
      return Promise.reject(new Error('commit acknowledgement lost'));
    }
    return Promise.resolve();
  }

  queryPunishments(
    query: HistoryStoreQuery,
  ): Promise<{ items: PersistedPunishment[]; total: number }> {
    this.queries.push(query);
    let items = this.punishments.filter((entry) => {
      if (query.playerId !== undefined && entry.playFabId !== query.playerId) return false;
      if (query.serverId !== undefined && entry.serverId !== query.serverId) return false;
      if (query.type !== undefined && entry.type !== query.type) return false;
      if (query.from !== undefined && entry.date.getTime() < query.from.getTime()) return false;
      if (query.to !== undefined && entry.date.getTime() > query.to.getTime()) return false;
      if (query.admin !== undefined) {
        const matchesPlayFab =
          query.admin.playFabId !== undefined && entry.admin.playFabId === query.admin.playFabId;
        const matchesDiscord =
          query.admin.discordId !== undefined && entry.admin.discordId === query.admin.discordId;
        if (!matchesPlayFab && !matchesDiscord) return false;
      }
      return true;
    });
    items = [...items].sort((a, b) => {
      const diff = b.date.getTime() - a.date.getTime();
      if (diff !== 0) return diff;
      return (b.id ?? '').localeCompare(a.id ?? '');
    });
    const total = items.length;
    return Promise.resolve({
      items: items.slice(query.offset, query.offset + query.limit),
      total,
    });
  }
}

interface CapturedWebhook extends WebhookSendRequest {
  completed: boolean;
}

function createHarness(options: Partial<PunishmentServiceOptions> = {}) {
  const store = new MemoryStore();
  const webhookCalls: CapturedWebhook[] = [];
  const defaultSender: WebhookSender = {
    send: vi.fn((request: WebhookSendRequest) => {
      webhookCalls.push({ ...request, completed: true });
      return Promise.resolve();
    }),
  };
  const warnings: Array<{ obj: unknown; msg?: string }> = [];
  const errors: Array<{ obj: unknown; msg?: string }> = [];
  const logger = {
    warn: (obj: unknown, msg?: string) => {
      warnings.push({ obj, ...(msg !== undefined ? { msg } : {}) });
    },
    error: (obj: unknown, msg?: string) => {
      errors.push({ obj, ...(msg !== undefined ? { msg } : {}) });
    },
  };
  const clock = { now: () => options.clock?.now() ?? BASE_TIME };
  const service = new PunishmentService({
    store,
    logger,
    clock,
    ...options,
    webhooks: {
      reportUrl: 'https://discord.test/api/webhooks/1/report-secret-token',
      permanentBanUrl: 'https://discord.test/api/webhooks/2/permanent-secret-token',
      sender: defaultSender,
      ...options.webhooks,
    },
  });
  return { service, store, webhookCalls, warnings, errors, defaultSender, clock };
}

function baseInput(overrides: Partial<RecordPunishmentInput> = {}): RecordPunishmentInput {
  return {
    playerId: PLAYER_ID,
    playerName: 'Bob',
    serverId: 'eu_1',
    serverName: 'EU #1',
    type: 'ban',
    durationMinutes: 60,
    reason: 'RDM',
    admin: { source: 'discord', name: 'Alice', discordId: DISCORD_ADMIN },
    ...overrides,
  };
}

describe('bot report transport', () => {
  it('bounds a hung bot sink so report draining can finish', async () => {
    vi.useFakeTimers();
    try {
      const sink = vi
        .fn<NonNullable<PunishmentServiceOptions['reportSink']>>()
        .mockImplementation(() => new Promise<boolean>(() => {}));
      const h = createHarness({ reportSink: sink, webhookTimeoutMs: 25 });
      await h.service.recordPunishment(baseInput());
      await vi.advanceTimersByTimeAsync(25);
      await h.service.flush();
      expect(h.webhookCalls.map((call) => call.kind)).toEqual(['report']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('delivers filtered history through the sink without duplicating the normal webhook', async () => {
    const sink = vi
      .fn<NonNullable<PunishmentServiceOptions['reportSink']>>()
      .mockResolvedValue(true);
    const h = createHarness({ reportSink: sink });
    const result = await h.service.recordPunishment(baseInput({ durationMinutes: 0 }));
    await h.service.flush();
    expect(sink).toHaveBeenCalledOnce();
    expect(sink.mock.calls[0]![0]).toEqual(result.punishment);
    expect(JSON.stringify(sink.mock.calls[0]![1])).toContain('No prior history.');
    expect(h.webhookCalls.map((call) => call.kind)).toEqual(['permanentBan']);
  });

  it('supports a sink without webhook configuration and falls back after a sink failure', async () => {
    const sink = vi
      .fn<NonNullable<PunishmentServiceOptions['reportSink']>>()
      .mockResolvedValue(true);
    const h = createHarness({
      reportSink: sink,
      webhooks: { reportUrl: null, permanentBanUrl: null },
    });
    await h.service.recordPunishment(baseInput());
    await h.service.flush();
    expect(sink).toHaveBeenCalledOnce();
    expect(h.webhookCalls).toEqual([]);

    sink.mockRejectedValueOnce(new Error('channel unavailable'));
    const fallback = createHarness({ reportSink: sink });
    await fallback.service.recordPunishment(baseInput());
    await fallback.service.flush();
    expect(fallback.webhookCalls.map((call) => call.kind)).toEqual(['report']);
  });
});

function broadcastEvent(
  overrides: Partial<PunishmentBroadcastEvent> = {},
): PunishmentBroadcastEvent {
  return {
    type: 'punishment',
    action: 'ban',
    adminName: 'Alice',
    adminId: PLAYFAB_ADMIN,
    targetId: PLAYER_ID_B,
    targetName: 'Bob',
    durationMinutes: 60,
    reason: 'RDM',
    raw: `Punishment: Admin Alice (${PLAYFAB_ADMIN}) banned player ${PLAYER_ID_B} (Duration: 60, Reason: RDM)`,
    ...overrides,
  };
}

function linkedResolver(
  links: Record<string, { playFabId?: string; discordId?: string; name?: string }>,
): AdminIdentityResolver {
  const resolveAdmin = vi.fn((query: AdminResolutionQuery) => {
    const key = query.discordId ?? query.playFabId ?? query.name;
    return key ? (links[key] ?? null) : null;
  });
  return { resolveAdmin };
}

describe('PunishmentService bot report delivery', () => {
  it('uses a bot report sink once without duplicating the normal webhook', async () => {
    const reportSink = vi
      .fn<NonNullable<PunishmentServiceOptions['reportSink']>>()
      .mockResolvedValue(true);
    const { service, webhookCalls } = createHarness({ reportSink });
    await service.recordPunishment(baseInput());
    await service.flush();
    expect(reportSink).toHaveBeenCalledTimes(1);
    expect(webhookCalls).toEqual([]);
  });
  it('retains webhook fallback when the bot report sink fails', async () => {
    const reportSink = vi
      .fn<NonNullable<PunishmentServiceOptions['reportSink']>>()
      .mockRejectedValue(new Error('Discord down'));
    const { service, webhookCalls } = createHarness({ reportSink });
    await service.recordPunishment(baseInput());
    await service.flush();
    expect(webhookCalls).toHaveLength(1);
  });
});

describe('PunishmentService attribution', () => {
  it('enriches Discord-only admin with linked PlayFab ID and preserves source discord', async () => {
    const resolver = linkedResolver({
      [DISCORD_ADMIN]: { playFabId: PLAYFAB_ADMIN, name: 'Alice' },
    });
    const { service, store } = createHarness({ identityResolver: resolver });
    const result = await service.recordPunishment(
      baseInput({ admin: { source: 'discord', discordId: DISCORD_ADMIN } }),
    );
    expect(result.punishment.admin).toEqual({
      source: 'discord',
      name: 'Alice',
      discordId: DISCORD_ADMIN,
      playFabId: PLAYFAB_ADMIN,
    });
    expect(result.punishment.admin.source).toBe('discord');
    expect(store.adminActions.size).toBe(1);
    const action = [...store.adminActions.values()][0];
    expect(action).toMatchObject({
      adminKey: `playfab:${PLAYFAB_ADMIN}`,
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      command: 'ban',
      date: '2026-12-14',
      count: 1,
    });
    await service.flush();
  });

  it('enriches PlayFab-only admin with linked Discord ID and preserves source ingame', async () => {
    const resolver = linkedResolver({
      [PLAYFAB_ADMIN]: { discordId: DISCORD_ADMIN, name: 'InGameAlice' },
    });
    const { service, store } = createHarness({ identityResolver: resolver });
    const result = await service.recordPunishment(
      baseInput({ admin: { source: 'ingame', playFabId: PLAYFAB_ADMIN.toLowerCase() } }),
    );
    expect(result.punishment.admin).toEqual({
      source: 'ingame',
      name: 'InGameAlice',
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
    });
    expect(store.adminActions.size).toBe(1);
    await service.flush();
  });

  it('parses legacy "Name (ID)" strings for PlayFab and Discord without mixing fields', async () => {
    const { service } = createHarness();
    const playFab = await service.recordPunishment(
      baseInput({ admin: `Legacy Mod (${PLAYFAB_ADMIN.toLowerCase()})` }),
    );
    expect(playFab.punishment.admin).toEqual({
      source: 'ingame',
      name: 'Legacy Mod',
      playFabId: PLAYFAB_ADMIN,
    });
    expect(playFab.punishment.admin.discordId).toBeUndefined();

    const discord = await service.recordPunishment(
      baseInput({ admin: `Discord Mod (${DISCORD_ADMIN})` }),
    );
    expect(discord.punishment.admin).toEqual({
      source: 'discord',
      name: 'Discord Mod',
      discordId: DISCORD_ADMIN,
    });
    expect(discord.punishment.admin.playFabId).toBeUndefined();
    await service.flush();
  });

  it('preserves every source value: discord, ingame, console, automod, system', async () => {
    const { service, store } = createHarness();
    const admins: Record<string, RecordPunishmentInput['admin']> = {
      discord: { source: 'discord', name: 'D', discordId: DISCORD_ADMIN },
      ingame: { source: 'ingame', name: 'I', playFabId: PLAYFAB_ADMIN },
      console: { source: 'console', name: 'C', playFabId: PLAYFAB_ADMIN_B },
      automod: { source: 'automod', name: 'AutoMod (1337)' },
      system: { source: 'system', name: 'Scheduler' },
    };
    for (const [source, admin] of Object.entries(admins)) {
      const result = await service.recordPunishment(
        baseInput({ admin, reason: `source-${source}` }),
      );
      expect(result.punishment.admin.source).toBe(source);
    }
    expect(store.punishments.map((p) => p.admin.source)).toEqual([
      'discord',
      'ingame',
      'console',
      'automod',
      'system',
    ]);
    await service.flush();
  });

  it('never stores Discord snowflakes in PlayFab fields', async () => {
    const { service } = createHarness();
    await expect(
      service.recordPunishment(
        baseInput({
          admin: { source: 'discord', discordId: DISCORD_ADMIN, playFabId: DISCORD_ADMIN },
        }),
      ),
    ).rejects.toThrow(/never store Discord IDs in PlayFab fields/);
    await expect(
      service.recordPunishment(
        baseInput({ admin: { source: 'ingame', playFabId: DISCORD_ADMIN } }),
      ),
    ).rejects.toThrow(PunishmentValidationError);
    await expect(service.recordPunishment(baseInput({ playerId: DISCORD_ADMIN }))).rejects.toThrow(
      /not a Discord ID/,
    );
  });

  it('falls back to provided attribution when the identity resolver throws and logs no secrets', async () => {
    const resolver: AdminIdentityResolver = {
      resolveAdmin: vi.fn(() => Promise.reject(new Error('lookup failed with secret'))),
    };
    const { service, warnings } = createHarness({ identityResolver: resolver });
    const result = await service.recordPunishment(
      baseInput({
        admin: {
          source: 'console',
          name: 'ConsoleMod',
          playFabId: PLAYFAB_ADMIN,
          discordId: DISCORD_ADMIN,
        },
      }),
    );
    expect(result.punishment.admin).toEqual({
      source: 'console',
      name: 'ConsoleMod',
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
    });
    expect(warnings.some((w) => JSON.stringify(w).includes('admin_identity_resolve_failed'))).toBe(
      true,
    );
    expect(JSON.stringify(warnings)).not.toContain('secret');
    await service.flush();
  });

  it('enriches player name and platform IDs from PlayerLookup and isolates lookup failures', async () => {
    const lookupSpy = vi.fn((): PlayerProfile => ({
      name: 'Canonical Bob',
      platformIds: [
        { platform: 'playfab', id: PLAYER_ID.toLowerCase() },
        { platform: 'steam', id: STEAM_ID },
      ],
      steamId: STEAM_ID,
    }));
    const lookup: PlayerLookup = { lookupPlayer: lookupSpy };
    const { service } = createHarness({ playerLookup: lookup });
    const result = await service.recordPunishment(
      baseInput({ playerId: PLAYER_ID.toLowerCase(), playerName: null }),
    );
    expect(lookupSpy).toHaveBeenCalledWith(PLAYER_ID);
    expect(result.punishment.playFabId).toBe(PLAYER_ID);
    expect(result.punishment.playerName).toBe('Canonical Bob');
    expect(result.punishment.platformIds).toEqual([
      { platform: 'playfab', id: PLAYER_ID },
      { platform: 'steam', id: STEAM_ID },
    ]);

    const failingLookup: PlayerLookup = {
      lookupPlayer: vi.fn(() => Promise.reject(new Error('PlayFab unavailable'))),
    };
    const failing = createHarness({ playerLookup: failingLookup });
    const fallback = await failing.service.recordPunishment(
      baseInput({ playerName: 'Given Name' }),
    );
    expect(fallback.punishment.playerName).toBe('Given Name');
    expect(failing.warnings.some((w) => JSON.stringify(w).includes('player_lookup_failed'))).toBe(
      true,
    );
    await failing.service.flush();
  });
});

describe('PunishmentService validation', () => {
  it('rejects invalid IDs, types, dates, and negative or fractional durations', async () => {
    const { service } = createHarness();
    const badInputs: RecordPunishmentInput[] = [
      baseInput({ playerId: '' }),
      baseInput({ playerId: 'ABC123' }),
      baseInput({ playerId: DISCORD_ADMIN }),
      baseInput({ type: 'explode' }),
      baseInput({ durationMinutes: -1 }),
      baseInput({ durationMinutes: 1.5 }),
      baseInput({ serverId: '   ' }),
      baseInput({ date: new Date('invalid') }),
      baseInput({ platformIds: [{ platform: 'steam', id: INVALID_STEAM_ID }] }),
      baseInput({ admin: { source: 'discord', name: 'NoId' } }),
      baseInput({ admin: { source: 'ingame', name: 'NoId' } }),
      baseInput({ admin: { source: 'console', name: 'NoId' } }),
      baseInput({ admin: { source: 'discord', discordId: 'not-a-snowflake' } }),
      baseInput({ admin: 'Plain Name Only' }),
    ];
    for (const input of badInputs) {
      await expect(service.recordPunishment(input)).rejects.toBeInstanceOf(
        PunishmentValidationError,
      );
    }
  });

  it('accepts duration 0 as permanent and normalizes uppercase PlayFab IDs and Steam platform IDs', async () => {
    const { service } = createHarness();
    const result = await service.recordPunishment(
      baseInput({
        playerId: PLAYER_ID.toLowerCase(),
        durationMinutes: 0,
        platformIds: [
          { platform: 'steam', id: STEAM_ID },
          { platform: 'playfab', id: PLAYER_ID.toLowerCase() },
        ],
      }),
    );
    expect(result.punishment.durationMinutes).toBe(0);
    expect(result.punishment.playFabId).toBe(PLAYER_ID);
    expect(result.punishment.platformIds).toEqual([
      { platform: 'steam', id: STEAM_ID },
      { platform: 'playfab', id: PLAYER_ID },
    ]);
    await service.flush();
  });
});

describe('PunishmentService broadcast durations', () => {
  it.each([
    { label: 'fractional', input: 1.5, stored: 2 },
    { label: 'sub-minute', input: 0.4, stored: 1 },
    { label: 'negative', input: -5, stored: undefined },
    { label: 'unparseable', input: null, stored: undefined },
    { label: 'permanent', input: 0, stored: 0 },
  ])('records a $label broadcast duration instead of dropping it', async ({ input, stored }) => {
    const { service, store, webhookCalls } = createHarness();
    const result = await service.handlePunishmentBroadcast(
      'eu_1',
      broadcastEvent({ durationMinutes: input }),
    );
    await service.flush();
    expect(result.suppressed).toBe(false);
    expect(store.punishments).toHaveLength(1);
    expect(store.punishments[0]?.durationMinutes).toBe(stored);
    const kinds = webhookCalls.map((call) => call.kind);
    expect(kinds.includes('permanentBan')).toBe(stored === 0);
  });
});

describe('PunishmentService echo deduplication', () => {
  it('cancels only the reserved echo, idempotently, so a later real action is recorded', async () => {
    const { service, store } = createHarness();
    const echo = {
      serverId: 'eu_1',
      type: 'ban' as const,
      targetId: PLAYER_ID_B,
      admin: { source: 'ingame' as const, playFabId: PLAYFAB_ADMIN },
    };
    const cancel = service.registerExpectedEcho(echo);
    service.registerExpectedEcho(echo);
    cancel();
    cancel();
    expect(await service.handlePunishmentBroadcast('eu_1', broadcastEvent())).toEqual({
      suppressed: true,
    });
    const independent = await service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    expect(independent.suppressed).toBe(false);
    expect(store.punishments).toHaveLength(1);
    await service.flush();
  });

  it('does not let cancellation after consumption remove a subsequent identical reservation', async () => {
    const { service } = createHarness();
    const echo = {
      serverId: 'eu_1',
      type: 'ban' as const,
      targetId: PLAYER_ID_B,
      admin: { source: 'ingame' as const, playFabId: PLAYFAB_ADMIN },
    };
    const cancel = service.registerExpectedEcho(echo);
    expect(await service.handlePunishmentBroadcast('eu_1', broadcastEvent())).toEqual({
      suppressed: true,
    });
    service.registerExpectedEcho(echo);
    cancel();
    expect(await service.handlePunishmentBroadcast('eu_1', broadcastEvent())).toEqual({
      suppressed: true,
    });
  });

  it('suppresses a registered bot echo once and logs a later independent action', async () => {
    let now = BASE_TIME;
    const resolver = linkedResolver({
      [PLAYFAB_ADMIN]: { discordId: DISCORD_ADMIN, name: 'Alice' },
    });
    const { service, store } = createHarness({
      identityResolver: resolver,
      clock: { now: () => now },
    });
    service.registerExpectedEcho({
      serverId: 'eu_1',
      type: 'ban',
      targetId: PLAYER_ID_B.toLowerCase(),
      admin: { source: 'discord', discordId: DISCORD_ADMIN, playFabId: PLAYFAB_ADMIN },
    });

    const first = await service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    expect(first).toEqual({ suppressed: true });
    expect(store.punishments).toHaveLength(0);

    now += 500;
    const second = await service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    expect(second.suppressed).toBe(false);
    if (!second.suppressed) {
      expect(second.record.punishment.admin).toMatchObject({
        source: 'ingame',
        playFabId: PLAYFAB_ADMIN,
        discordId: DISCORD_ADMIN,
      });
    }
    expect(store.punishments).toHaveLength(1);
    await service.flush();
  });

  it('does not block an unrelated server while an echo resolver lookup is held', async () => {
    const held = createDeferred<{ playFabId: string } | null>();
    let discordQueries = 0;
    const resolver: AdminIdentityResolver = {
      resolveAdmin: vi.fn((query: AdminResolutionQuery) => {
        if (query.discordId === DISCORD_ADMIN) {
          discordQueries += 1;
          return held.promise;
        }
        return Promise.resolve(null);
      }),
    };
    const { service, store } = createHarness({ identityResolver: resolver });
    service.registerExpectedEcho({
      serverId: 'eu_1',
      type: 'ban',
      targetId: PLAYER_ID_B,
      admin: { source: 'discord', discordId: DISCORD_ADMIN },
    });
    const europePromise = service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    for (let attempt = 0; attempt < 20 && discordQueries === 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(discordQueries).toBe(1);

    // The EU resolver is still held; an unrelated NA broadcast must complete immediately.
    const northAmerica = await service.handlePunishmentBroadcast(
      'na_1',
      broadcastEvent({
        adminId: PLAYFAB_ADMIN_B,
        adminName: 'Other',
        targetId: PLAYER_ID,
        reason: 'unrelated server',
      }),
    );
    expect(northAmerica.suppressed).toBe(false);
    if (!northAmerica.suppressed) {
      expect(northAmerica.record.duplicate).toBe(false);
    }
    expect(store.punishments).toHaveLength(1);
    expect(store.punishments[0]?.serverId).toBe('na_1');

    held.resolve({ playFabId: PLAYFAB_ADMIN });
    await expect(europePromise).resolves.toEqual({ suppressed: true });
    await service.flush();
  });

  it('bounds a stalled echo resolver and records the broadcast via safe fallback', async () => {
    const never = new Promise<never>(() => undefined);
    const resolver: AdminIdentityResolver = {
      resolveAdmin: vi.fn((query: AdminResolutionQuery) =>
        query.discordId === DISCORD_ADMIN ? never : Promise.resolve(null),
      ),
    };
    const { service, store, warnings } = createHarness({
      identityResolver: resolver,
      echoResolutionTimeoutMs: 20,
    });
    service.registerExpectedEcho({
      serverId: 'eu_1',
      type: 'ban',
      targetId: PLAYER_ID_B,
      admin: { source: 'discord', discordId: DISCORD_ADMIN },
    });
    const result = await service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    expect(result.suppressed).toBe(false);
    expect(store.punishments).toHaveLength(1);
    expect(
      warnings.some((warning) => JSON.stringify(warning).includes('echo_admin_resolve_timeout')),
    ).toBe(true);
    await service.flush();
  });

  it('suppresses only one of two concurrent matching broadcasts for a single expected echo', async () => {
    const gate = createDeferred<{ playFabId: string } | null>();
    let discordQueries = 0;
    const resolver: AdminIdentityResolver = {
      resolveAdmin: vi.fn((query: AdminResolutionQuery) => {
        if (query.discordId === DISCORD_ADMIN) {
          discordQueries += 1;
          return gate.promise;
        }
        return Promise.resolve(null);
      }),
    };
    const { service, store } = createHarness({ identityResolver: resolver });
    service.registerExpectedEcho({
      serverId: 'eu_1',
      type: 'ban',
      targetId: PLAYER_ID_B,
      admin: { source: 'discord', discordId: DISCORD_ADMIN },
    });
    const first = service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    const second = service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    for (let attempt = 0; attempt < 20 && discordQueries === 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(discordQueries).toBe(1);
    gate.resolve({ playFabId: PLAYFAB_ADMIN });
    const results = await Promise.all([first, second]);
    expect(results.filter((result) => result.suppressed)).toHaveLength(1);
    expect(results.filter((result) => !result.suppressed)).toHaveLength(1);
    expect(store.punishments).toHaveLength(1);
    await service.flush();
  });

  it('does not leave a stale expected echo after concurrent broadcasts consume two echoes', async () => {
    const gate = createDeferred<{ playFabId: string }>();
    let discordQueries = 0;
    const resolver: AdminIdentityResolver = {
      resolveAdmin: vi.fn((query: AdminResolutionQuery) => {
        if (query.discordId === DISCORD_ADMIN) {
          discordQueries += 1;
          return gate.promise;
        }
        return Promise.resolve(null);
      }),
    };
    const { service, store } = createHarness({ identityResolver: resolver });
    service.registerExpectedEcho({
      serverId: 'eu_1',
      type: 'ban',
      targetId: PLAYER_ID_B,
      admin: `Alice (${PLAYFAB_ADMIN})`,
    });
    service.registerExpectedEcho({
      serverId: 'eu_1',
      type: 'ban',
      targetId: PLAYER_ID_B,
      admin: { source: 'discord', discordId: DISCORD_ADMIN },
    });
    const first = service.handlePunishmentBroadcast(
      'eu_1',
      broadcastEvent({ adminId: PLAYFAB_ADMIN_B, adminName: 'Alice' }),
    );
    const second = service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    for (let attempt = 0; attempt < 20 && discordQueries === 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(discordQueries).toBe(1);
    gate.resolve({ playFabId: PLAYFAB_ADMIN_B });
    const results = await Promise.all([first, second]);
    expect(results.every((result) => result.suppressed)).toBe(true);
    expect(store.punishments).toHaveLength(0);

    const independent = await service.handlePunishmentBroadcast(
      'eu_1',
      broadcastEvent({ adminId: PLAYFAB_ADMIN_B, adminName: 'Alice', reason: 'independent' }),
    );
    expect(independent.suppressed).toBe(false);
    expect(store.punishments).toHaveLength(1);
    await service.flush();
  });

  it('matches an expected echo whose Discord-only admin is linked to the broadcast PlayFab ID', async () => {
    const resolver = linkedResolver({
      [DISCORD_ADMIN]: { playFabId: PLAYFAB_ADMIN },
      [PLAYFAB_ADMIN]: { discordId: DISCORD_ADMIN },
    });
    const { service, store } = createHarness({ identityResolver: resolver });
    service.registerExpectedEcho({
      serverId: 'eu_1',
      type: 'ban',
      targetId: PLAYER_ID_B,
      admin: { source: 'discord', discordId: DISCORD_ADMIN },
    });
    const result = await service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    expect(result).toEqual({ suppressed: true });
    expect(store.punishments).toHaveLength(0);

    const independent = await service.handlePunishmentBroadcast(
      'eu_1',
      broadcastEvent({ reason: 'after echo' }),
    );
    expect(independent.suppressed).toBe(false);
    expect(store.punishments).toHaveLength(1);
    await service.flush();
  });

  it('matches global punishment types to their broadcast action and understands legacy admin strings', async () => {
    const { service } = createHarness();
    service.registerExpectedEcho({
      serverId: 'eu_1',
      type: 'globalban',
      targetId: PLAYER_ID_B,
      admin: `Alice (${PLAYFAB_ADMIN})`,
    });
    await expect(
      service.handlePunishmentBroadcast('eu_1', broadcastEvent({ action: 'ban' })),
    ).resolves.toEqual({ suppressed: true });
  });

  it('does not suppress different server, action, target, or admin within the window', async () => {
    const now = BASE_TIME;
    const { service, store } = createHarness({ clock: { now: () => now } });
    service.registerExpectedEcho({
      serverId: 'eu_1',
      type: 'ban',
      targetId: PLAYER_ID_B,
      admin: `Alice (${PLAYFAB_ADMIN})`,
      ttlMs: 1000,
    });
    const different = [
      broadcastEvent({ adminId: PLAYFAB_ADMIN_B, adminName: 'Other' }),
      broadcastEvent({ action: 'mute' }),
      broadcastEvent({ targetId: PLAYER_ID }),
      broadcastEvent({ adminId: 'RCON', adminName: 'RCON' }),
    ];
    for (const event of different) {
      const result = await service.handlePunishmentBroadcast('eu_1', event);
      expect(result.suppressed).toBe(false);
    }
    const otherServer = await service.handlePunishmentBroadcast('na_1', broadcastEvent());
    expect(otherServer.suppressed).toBe(false);

    const matching = await service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    expect(matching).toEqual({ suppressed: true });
    expect(store.punishments).toHaveLength(5);
    await service.flush();
  });

  it('expires expected echoes after the bounded time window', async () => {
    let now = BASE_TIME;
    const { service, store } = createHarness({ clock: { now: () => now } });
    service.registerExpectedEcho({
      serverId: 'eu_1',
      type: 'ban',
      targetId: PLAYER_ID_B,
      admin: `Alice (${PLAYFAB_ADMIN})`,
      ttlMs: 1000,
    });
    now += 1001;
    const result = await service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    expect(result.suppressed).toBe(false);
    expect(store.punishments).toHaveLength(1);
    await service.flush();
  });

  it('records unsuppressed broadcasts with inferred source and explicit console source support', async () => {
    const { service, store } = createHarness();
    const ingame = await service.handlePunishmentBroadcast('eu_1', broadcastEvent());
    expect(ingame.suppressed).toBe(false);
    if (!ingame.suppressed) {
      expect(ingame.record.punishment.admin.source).toBe('ingame');
    }

    const consoleResult = await service.handlePunishmentBroadcast(
      'eu_1',
      broadcastEvent({ adminId: PLAYFAB_ADMIN, adminName: 'ConsoleName' }),
      { source: 'console' },
    );
    expect(consoleResult.suppressed).toBe(false);
    if (!consoleResult.suppressed) {
      expect(consoleResult.record.punishment.admin.source).toBe('console');
    }

    const systemResult = await service.handlePunishmentBroadcast(
      'eu_1',
      broadcastEvent({ adminId: 'RCON', adminName: 'RCON' }),
    );
    expect(systemResult.suppressed).toBe(false);
    if (!systemResult.suppressed) {
      expect(systemResult.record.punishment.admin.source).toBe('system');
      expect(systemResult.record.punishment.admin.name).toBe('RCON');
    }
    expect(store.punishments).toHaveLength(3);
    await service.flush();
  });
});

describe('PunishmentService webhooks and reports', () => {
  it('routes normal reports and permanent bans to separate webhook targets', async () => {
    const { service, webhookCalls, store } = createHarness();
    await service.recordPunishment(baseInput({ durationMinutes: 0 }));
    await service.flush();
    expect(webhookCalls.map((call) => call.kind)).toEqual(['report', 'permanentBan']);
    expect(webhookCalls.map((call) => call.url)).toEqual([
      'https://discord.test/api/webhooks/1/report-secret-token',
      'https://discord.test/api/webhooks/2/permanent-secret-token',
    ]);
    for (const call of webhookCalls) {
      expect(call.payload.allowed_mentions).toEqual({ parse: [] });
      expect(call.payload.embeds[0]?.title).toBe('Punishment BAN (Permanent)');
    }

    const { service: service2, webhookCalls: calls2 } = createHarness();
    await service2.recordPunishment(baseInput({ type: 'kick', durationMinutes: null }));
    await service2.flush();
    expect(calls2.map((call) => call.kind)).toEqual(['report']);

    const { service: service3, webhookCalls: calls3 } = createHarness();
    await service3.recordPunishment(baseInput({ type: 'globalban', durationMinutes: 0 }));
    await service3.flush();
    expect(calls3.map((call) => call.kind)).toEqual(['report', 'permanentBan']);

    // A missing/unknown ban duration is not proof of a permanent ban.
    const { service: service5, webhookCalls: calls5 } = createHarness();
    await service5.recordPunishment(baseInput({ type: 'ban', durationMinutes: null }));
    await service5.flush();
    expect(calls5.map((call) => call.kind)).toEqual(['report']);

    const { service: service4, webhookCalls: calls4 } = createHarness();
    await service4.recordPunishment(baseInput({ type: 'mute', durationMinutes: 0 }));
    await service4.flush();
    expect(calls4.map((call) => call.kind)).toEqual(['report']);
    expect(store.punishments).toHaveLength(1);
  });

  it('attaches a full history file alongside a concise embed for long history', async () => {
    const { service, store, webhookCalls } = createHarness();
    for (let index = 0; index < 12; index += 1) {
      await store.persistPunishment({
        playFabId: PLAYER_ID,
        playerName: 'Bob',
        platformIds: [],
        serverId: 'eu_1',
        serverName: 'EU #1',
        type: 'ban',
        durationMinutes: 60,
        reason: `old-reason-${index}`,
        admin: { source: 'ingame', name: 'OldMod', playFabId: PLAYFAB_ADMIN },
        date: new Date(BASE_TIME - (index + 1) * 60_000),
        idempotencyKey: `old-${index}`,
      });
    }
    await service.recordPunishment(baseInput({ reason: 'new-reason' }));
    await service.flush();
    expect(webhookCalls).toHaveLength(1);
    const payload: DiscordReportPayload = webhookCalls[0]!.payload;
    expect(payload.files).toHaveLength(1);
    const file = payload.files?.[0];
    expect(file?.name).toBe(`history-${PLAYER_ID}.md`);
    expect(file?.contentType).toBe('text/markdown');
    const text = file?.data.toString('utf8') ?? '';
    // History lists prior offences only, not the punishment being reported.
    expect(text).not.toContain('new-reason');
    expect(text).toContain('old-reason-0');
    expect(text).toContain('old-reason-11');
    const historyField =
      payload.embeds[0]?.fields.find((field) => field.name === 'History')?.value ?? '';
    expect(historyField.length).toBeLessThanOrEqual(1024);
    expect(historyField).toContain('12 entries');
    expect(historyField).toContain('Full history attached');
  });

  it('isolates webhook failures and timeouts from recorded punishments without leaking secrets', async () => {
    const reportUrl = 'https://discord.test/api/webhooks/1/report-secret-token?key=topsecret';
    const permanentUrl =
      'https://discord.test/api/webhooks/2/permanent-secret-token?key=topsecret2';
    const calls: string[] = [];
    const sender: WebhookSender = {
      send: vi.fn((request: WebhookSendRequest) => {
        calls.push(request.kind);
        if (request.kind === 'report') {
          return Promise.reject(new Error(`failed posting to ${request.url}`));
        }
        return Promise.resolve();
      }),
    };
    const { service, store, warnings } = createHarness({
      webhooks: { reportUrl, permanentBanUrl: permanentUrl, sender },
    });
    const result = await service.recordPunishment(baseInput({ durationMinutes: 0 }));
    await service.flush();
    expect(result.punishment.durationMinutes).toBe(0);
    expect(store.punishments).toHaveLength(1);
    expect(calls).toEqual(['report', 'permanentBan']);
    expect(warnings.some((w) => JSON.stringify(w).includes('webhook_delivery_failed'))).toBe(true);
    const serializedLogs = JSON.stringify(warnings);
    expect(serializedLogs).not.toContain('report-secret-token');
    expect(serializedLogs).not.toContain('permanent-secret-token');
    expect(serializedLogs).not.toContain('topsecret');
    expect(serializedLogs).not.toContain('failed posting to');

    // A sender that never resolves must time out and must not block recordPunishment/flush.
    vi.useFakeTimers();
    try {
      const hangingSender: WebhookSender = {
        send: vi.fn(() => new Promise<void>(() => undefined)),
      };
      const hanging = createHarness({
        webhookTimeoutMs: 20,
        webhooks: { sender: hangingSender },
      });
      const hangingResult = await hanging.service.recordPunishment(baseInput());
      expect(hangingResult.duplicate).toBe(false);
      const flushPromise = hanging.service.flush();
      await vi.advanceTimersByTimeAsync(25);
      await flushPromise;
      expect(hanging.store.punishments).toHaveLength(1);
      expect(
        hanging.warnings.some((w) => JSON.stringify(w).includes('webhook_delivery_failed')),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not block recordPunishment on webhook delivery and awaits it in flush', async () => {
    const deferred = createDeferred<void>();
    const sendSpy = vi.fn(() => deferred.promise);
    const sender: WebhookSender = { send: sendSpy };
    const { service } = createHarness({ webhooks: { sender } });
    const result = await service.recordPunishment(baseInput());
    expect(result.duplicate).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
    await Promise.resolve();
    deferred.resolve();
    await service.flush();
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });
});

describe('PunishmentService history and idempotency', () => {
  it('queries player history newest-first with deterministic pagination and source preservation', async () => {
    const { service, store } = createHarness();
    const seeds: Array<{ date: string; source: AdminSource; reason: string }> = [
      { date: '2026-12-14T10:00:00.000Z', source: 'discord', reason: 'r1' },
      { date: '2026-12-14T10:00:00.000Z', source: 'ingame', reason: 'r2' },
      { date: '2026-12-14T11:00:00.000Z', source: 'console', reason: 'r3' },
      { date: '2026-12-14T12:00:00.000Z', source: 'system', reason: 'r4' },
    ];
    for (const [index, seed] of seeds.entries()) {
      await store.persistPunishment({
        playFabId: PLAYER_ID,
        platformIds: [],
        serverId: 'eu_1',
        type: 'ban',
        durationMinutes: 60,
        reason: seed.reason,
        admin:
          seed.source === 'discord'
            ? { source: 'discord', name: 'Alice', discordId: DISCORD_ADMIN }
            : seed.source === 'system'
              ? { source: 'system', name: 'Scheduler' }
              : { source: seed.source, name: 'Mod', playFabId: PLAYFAB_ADMIN },
        date: new Date(seed.date),
        idempotencyKey: `seed-${index}`,
      });
    }
    const page1 = await service.getPlayerHistory(PLAYER_ID, { limit: 2, offset: 0 });
    expect(page1.total).toBe(4);
    expect(page1.hasMore).toBe(true);
    expect(page1.entries.map((e) => e.reason)).toEqual(['r4', 'r3']);
    expect(page1.entries.map((e) => e.admin.source)).toEqual(['system', 'console']);

    const page2 = await service.getPlayerHistory(PLAYER_ID, { limit: 2, offset: 2 });
    expect(page2.hasMore).toBe(false);
    expect(page2.entries.map((e) => e.reason)).toEqual(['r2', 'r1']);
    // Same timestamp tie is deterministic: newest inserted id first (id-0002 before id-0001).
    expect(page2.entries.map((e) => e.admin.source)).toEqual(['ingame', 'discord']);

    const filtered = await service.getPlayerHistory(PLAYER_ID, { limit: 10, type: 'ban' });
    expect(filtered.total).toBe(4);
    await expect(service.getPlayerHistory(PLAYER_ID, { limit: 0 })).rejects.toBeInstanceOf(
      PunishmentValidationError,
    );
    await expect(service.getPlayerHistory(PLAYER_ID, { offset: -1 })).rejects.toBeInstanceOf(
      PunishmentValidationError,
    );
  });

  it('queries admin history across linked Discord/PlayFab identifiers preserving sources', async () => {
    const resolver = linkedResolver({
      [DISCORD_ADMIN]: { playFabId: PLAYFAB_ADMIN },
      [PLAYFAB_ADMIN]: { discordId: DISCORD_ADMIN },
    });
    const { service, store } = createHarness({ identityResolver: resolver });
    await store.persistPunishment({
      playFabId: PLAYER_ID,
      platformIds: [],
      serverId: 'eu_1',
      type: 'ban',
      durationMinutes: 60,
      reason: 'via-discord',
      admin: {
        source: 'discord',
        name: 'Alice',
        discordId: DISCORD_ADMIN,
        playFabId: PLAYFAB_ADMIN,
      },
      date: new Date('2026-12-14T10:00:00.000Z'),
      idempotencyKey: 'a-1',
    });
    await store.persistPunishment({
      playFabId: PLAYER_ID_B,
      platformIds: [],
      serverId: 'eu_1',
      type: 'kick',
      reason: 'via-ingame',
      admin: {
        source: 'ingame',
        name: 'Alice',
        playFabId: PLAYFAB_ADMIN,
        discordId: DISCORD_ADMIN,
      },
      date: new Date('2026-12-14T11:00:00.000Z'),
      idempotencyKey: 'a-2',
    });
    await store.persistPunishment({
      playFabId: PLAYER_ID,
      platformIds: [],
      serverId: 'eu_1',
      type: 'mute',
      durationMinutes: 5,
      reason: 'other-admin',
      admin: { source: 'discord', name: 'Other', discordId: DISCORD_ADMIN_B },
      date: new Date('2026-12-14T12:00:00.000Z'),
      idempotencyKey: 'a-3',
    });

    const page = await service.getAdminHistory(
      { source: 'discord', discordId: DISCORD_ADMIN },
      { limit: 10 },
    );
    expect(page.total).toBe(2);
    expect(page.entries.map((e) => e.reason)).toEqual(['via-ingame', 'via-discord']);
    expect(page.entries.map((e) => e.admin.source)).toEqual(['ingame', 'discord']);
    expect(page.entries.every((e) => e.admin.playFabId === PLAYFAB_ADMIN)).toBe(true);
    expect(page.entries.every((e) => e.admin.discordId === DISCORD_ADMIN)).toBe(true);
    expect(store.queries.at(-1)?.admin).toEqual({
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
    });
  });

  it('persists idempotently per key, increments AdminAction once, and skips duplicate webhooks', async () => {
    const { service, store, webhookCalls } = createHarness();
    const input = baseInput({ idempotencyKey: 'punishment-event-1' });
    const first = await service.recordPunishment(input);
    const second = await service.recordPunishment(input);
    await service.flush();
    expect(first.duplicate).toBe(false);
    expect(first.adminActionRecorded).toBe(true);
    expect(second.duplicate).toBe(true);
    expect(second.adminActionRecorded).toBe(false);
    expect(store.persistCalls).toHaveLength(2);
    expect(store.punishments).toHaveLength(1);
    expect(store.adminActions.size).toBe(1);
    expect([...store.adminActions.values()][0]?.count).toBe(1);
    expect(webhookCalls).toHaveLength(1);

    const third = await service.recordPunishment(
      baseInput({ idempotencyKey: 'punishment-event-1' }),
    );
    expect(third.duplicate).toBe(true);
  });

  it('generates unique default occurrence keys for identical calls and dedups explicit-key retries', async () => {
    const { service, store, webhookCalls } = createHarness();
    const first = await service.recordPunishment(baseInput());
    const second = await service.recordPunishment(baseInput());
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(false);
    expect(store.punishments).toHaveLength(2);

    const explicitFirst = await service.recordPunishment(baseInput({ idempotencyKey: 'same-key' }));
    const explicitRetry = await service.recordPunishment(baseInput({ idempotencyKey: 'same-key' }));
    expect(explicitFirst.duplicate).toBe(false);
    expect(explicitRetry.duplicate).toBe(true);
    expect(store.punishments).toHaveLength(3);
    await service.flush();
    expect(webhookCalls.filter((call) => call.kind === 'report')).toHaveLength(3);
  });

  it('records separate identical broadcasts as separate history/action entries and dedups explicit-key retries', async () => {
    let now = BASE_TIME;
    const { service, store, webhookCalls } = createHarness({ clock: { now: () => now } });
    const event = broadcastEvent();

    const first = await service.handlePunishmentBroadcast('eu_1', event);
    now += 24 * 60 * 60 * 1000;
    const second = await service.handlePunishmentBroadcast('eu_1', event);
    await service.flush();
    expect(first.suppressed).toBe(false);
    expect(second.suppressed).toBe(false);
    if (!first.suppressed && !second.suppressed) {
      expect(first.record.duplicate).toBe(false);
      expect(second.record.duplicate).toBe(false);
    }
    expect(store.punishments).toHaveLength(2);
    expect(store.adminActions.size).toBe(2);
    expect([...store.adminActions.values()].reduce((sum, action) => sum + action.count, 0)).toBe(2);
    expect(webhookCalls.filter((call) => call.kind === 'report')).toHaveLength(2);

    const third = await service.handlePunishmentBroadcast('eu_1', event, {
      idempotencyKey: 'broadcast-event-1',
    });
    const retry = await service.handlePunishmentBroadcast('eu_1', event, {
      idempotencyKey: 'broadcast-event-1',
    });
    await service.flush();
    expect(third.suppressed).toBe(false);
    expect(retry.suppressed).toBe(false);
    if (!third.suppressed && !retry.suppressed) {
      expect(third.record.duplicate).toBe(false);
      expect(retry.record.duplicate).toBe(true);
    }
    expect(store.punishments).toHaveLength(3);
    expect([...store.adminActions.values()].reduce((sum, action) => sum + action.count, 0)).toBe(3);
    expect(webhookCalls.filter((call) => call.kind === 'report')).toHaveLength(3);
  });

  it('keeps the punishment when AdminAction fails so a retry finishes the count and report', async () => {
    const { service, store, webhookCalls } = createHarness();
    store.failNextIncrement = true;
    await expect(
      service.recordPunishment(baseInput({ idempotencyKey: 'retry-key' })),
    ).rejects.toThrow('admin action write failed');
    // The ban already happened on the server, so its record is never deleted.
    expect(store.punishments).toHaveLength(1);
    expect(store.adminActions.size).toBe(0);

    const retry = await service.recordPunishment(baseInput({ idempotencyKey: 'retry-key' }));
    expect(retry.duplicate).toBe(true);
    expect(retry.adminActionRecorded).toBe(true);
    await service.flush();
    expect(store.punishments).toHaveLength(1);
    expect([...store.adminActions.values()][0]?.count).toBe(1);
    expect(webhookCalls).toHaveLength(1);

    // Further retries are plain duplicates: no second count or report.
    const again = await service.recordPunishment(baseInput({ idempotencyKey: 'retry-key' }));
    await service.flush();
    expect(again).toMatchObject({ duplicate: true, adminActionRecorded: false });
    expect([...store.adminActions.values()][0]?.count).toBe(1);
    expect(webhookCalls).toHaveLength(1);
  });

  it('never deletes a row a concurrent retry was told exists', async () => {
    const { service, store } = createHarness();
    const gate = createDeferred<void>();
    const original = store.recordAdminAction.bind(store);
    let first = true;
    store.recordAdminAction = async (key, input) => {
      if (first) {
        first = false;
        await gate.promise;
        throw new Error('admin action write failed');
      }
      return original(key, input);
    };
    const a = service.recordPunishment(baseInput({ idempotencyKey: 'race-key' }));
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const b = await service.recordPunishment(baseInput({ idempotencyKey: 'race-key' }));
    expect(b).toMatchObject({ duplicate: true, adminActionRecorded: true });
    gate.resolve();
    await expect(a).rejects.toThrow('admin action write failed');
    expect(store.punishments).toHaveLength(1);

    // The successful contender's count survives the first caller's failure.
    const c = await service.recordPunishment(baseInput({ idempotencyKey: 'race-key' }));
    expect(c.adminActionRecorded).toBe(false);
    expect([...store.adminActions.values()][0]?.count).toBe(1);
  });

  it('recovers on a fresh service after an outage without a compensating release write', async () => {
    const { service, store, defaultSender, webhookCalls } = createHarness();
    store.failNextIncrement = true;
    await expect(
      service.recordPunishment(baseInput({ idempotencyKey: 'double-fail' })),
    ).rejects.toThrow('admin action write failed');
    expect(store.punishments).toHaveLength(1);
    expect(store.pending.has('double-fail')).toBe(true);
    const restarted = createHarness({ store, webhooks: { sender: defaultSender } }).service;
    await expect(
      restarted.recordPunishment(baseInput({ idempotencyKey: 'double-fail' })),
    ).resolves.toMatchObject({ duplicate: true, adminActionRecorded: true });
    await restarted.flush();
    expect([...store.adminActions.values()][0]?.count).toBe(1);
    expect(webhookCalls).toHaveLength(1);
  });

  it('repairs an ambiguous committed count after restart without incrementing twice', async () => {
    const { service, store, defaultSender, webhookCalls } = createHarness();
    store.commitThenThrow = true;
    const input = baseInput({ idempotencyKey: 'ambiguous-commit' });
    await expect(service.recordPunishment(input)).rejects.toThrow('commit acknowledgement lost');
    expect([...store.adminActions.values()][0]?.count).toBe(1);
    expect(webhookCalls).toHaveLength(0);
    const restarted = createHarness({ store, webhooks: { sender: defaultSender } }).service;
    await expect(restarted.recordPunishment(input)).resolves.toMatchObject({
      duplicate: true,
      adminActionRecorded: true,
    });
    await restarted.flush();
    await restarted.recordPunishment(input);
    await restarted.flush();
    expect(store.punishments).toHaveLength(1);
    expect([...store.adminActions.values()][0]?.count).toBe(1);
    expect(webhookCalls).toHaveLength(1);
  });

  it('repairs using the saved UTC day, server, command and resolved admin identity', async () => {
    let now = Date.parse('2026-12-14T23:59:59Z');
    const resolveAdmin = vi.fn().mockResolvedValue({
      name: 'Original admin',
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
    });
    const { service, store, webhookCalls } = createHarness({
      clock: { now: () => now },
      identityResolver: { resolveAdmin },
    });
    store.failNextIncrement = true;
    const input = baseInput({ idempotencyKey: 'midnight' });
    await expect(service.recordPunishment(input)).rejects.toThrow('admin action write failed');
    const saved = store.punishments[0]!;
    now = Date.parse('2026-12-15T00:00:02Z');
    resolveAdmin.mockResolvedValue({
      name: 'Changed admin',
      playFabId: PLAYFAB_ADMIN_B,
      discordId: DISCORD_ADMIN_B,
    });
    await service.recordPunishment({ ...input, serverId: 'eu_2', type: 'mute' });
    await service.flush();
    expect([...store.adminActions.values()]).toEqual([
      {
        serverId: saved.serverId,
        adminKey: `playfab:${saved.admin.playFabId}`,
        adminName: saved.admin.name,
        playFabId: saved.admin.playFabId,
        discordId: saved.admin.discordId,
        command: saved.type,
        date: '2026-12-14',
        count: 1,
      },
    ]);
    expect(store.punishments).toHaveLength(1);
    expect(saved.date.toISOString()).toBe('2026-12-14T23:59:59.000Z');
    expect(webhookCalls).toHaveLength(1);
  });

  it('retains report eligibility if its claim fails before writing, without recounting', async () => {
    const { service, store, defaultSender, webhookCalls } = createHarness();
    vi.spyOn(store, 'claimReport').mockRejectedValueOnce(new Error('report claim unavailable'));
    const input = baseInput({ idempotencyKey: 'report-retry' });
    await expect(service.recordPunishment(input)).rejects.toThrow('report claim unavailable');
    expect([...store.adminActions.values()][0]?.count).toBe(1);
    const restarted = createHarness({ store, webhooks: { sender: defaultSender } }).service;
    await restarted.recordPunishment(input);
    await restarted.flush();
    expect([...store.adminActions.values()][0]?.count).toBe(1);
    expect(webhookCalls).toHaveLength(1);
  });

  it('counts and reports once when fresh services concurrently retry one occurrence', async () => {
    const { service, store, defaultSender, webhookCalls } = createHarness();
    const other = createHarness({ store, webhooks: { sender: defaultSender } }).service;
    const input = baseInput({ idempotencyKey: 'concurrent' });
    const results = await Promise.all([
      service.recordPunishment(input),
      other.recordPunishment(input),
    ]);
    await Promise.all([service.flush(), other.flush()]);
    expect(results.filter((r) => r.adminActionRecorded)).toHaveLength(1);
    expect(store.punishments).toHaveLength(1);
    expect([...store.adminActions.values()][0]?.count).toBe(1);
    expect(webhookCalls).toHaveLength(1);
  });

  it('scopes report history query to the target and preserves stored source data', async () => {
    const { service, store, webhookCalls } = createHarness();
    await store.persistPunishment({
      playFabId: PLAYER_ID,
      platformIds: [],
      serverId: 'eu_1',
      type: 'kick',
      reason: 'prior',
      admin: { source: 'console', name: 'BobAdmin', playFabId: PLAYFAB_ADMIN },
      date: new Date(BASE_TIME - 1000),
      idempotencyKey: 'prior-1',
    });
    await service.recordPunishment(
      baseInput({ admin: { source: 'ingame', name: 'Mod', playFabId: PLAYFAB_ADMIN } }),
    );
    await service.flush();
    const report = webhookCalls[0]?.payload;
    expect(report?.embeds[0]?.fields.find((f) => f.name === 'History')?.value).toContain('prior');
    expect(store.queries.some((q) => q.playerId === PLAYER_ID)).toBe(true);
    expect(store.punishments[0]?.admin).toEqual({
      source: 'console',
      name: 'BobAdmin',
      playFabId: PLAYFAB_ADMIN,
    });
  });
});
