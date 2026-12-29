import type { ChatInputCommandInteraction, InteractionEditReplyOptions } from 'discord.js';
import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema, type AppConfig } from '../../config/index.js';
import { PunishmentModel, type PunishmentType } from '../../db/models/index.js';
import { createHistoryCommands } from '../../discord/commands/history/commands.js';
import type { CommandContext } from '../../discord/commands/types.js';
import type { ServerLiveState } from '../../servers/index.js';
import { createPunishmentPolicyCheck } from '../moderation/policy-adapter.js';
import { ModerationPolicy } from '../moderation/policy.js';
import type { ModerationPolicyStore, PolicyAuditEvent } from '../moderation/policy-types.js';
import { PunishmentService } from '../moderation/service.js';
import type { ModerationStore, PersistedPunishment } from '../moderation/types.js';
import { createAppealUnbanExecutor, type AppealUnbanExecutorOptions } from './executor.js';
import { DuplicateLockError } from './locks.js';
import {
  AppealService,
  GLOBAL_SCOPE,
  MAX_ACTIVE_APPEALS_PER_OPENER,
  NO_MATCHING_BAN,
  STALE_OPENING_MS,
  type AppealServiceOptions,
} from './service.js';
import { AppealModel, MongoAppealStore } from './store.js';
import type {
  Appeal,
  AppealHistoryEntry,
  AppealStatus,
  AppealStore,
  MessageLocation,
} from './types.js';

const PLAYER = 'AABBCCDDEEFF0011';
const OTHER_PLAYER = 'AABBCCDDEEFF0022';
const BAN = '123456789012345678901234';
const NA_BAN = '123456789012345678901235';
const GLOBAL_BAN = '123456789012345678901236';
const GUILD = '100000000000000009';
const OPENER = { id: '100000000000000010', name: 'Banned Player' };
const STAFF = { id: '100000000000000011', name: 'Staff' };
const STAFF2 = { id: '100000000000000012', name: 'Staff Two' };
const DENIER = { id: '100000000000000013', name: 'Deny Only' };
const NA_MOD = { id: '100000000000000014', name: 'NA Mod' };
const STRANGER = { id: '100000000000000015', name: 'Stranger' };
/** Longer than the stale opening/processing threshold (10 minutes). */
const LONG_AFTER = 10 * 60_000 + 1;
const APPEALS_ROLE = '100000000000000020';
const DENY_ROLE = '100000000000000021';
const NA_ROLE = '100000000000000022';
const PANEL = '100000000000000030';
const CATEGORY = '100000000000000031';
const TICKET: MessageLocation = {
  channelId: '100000000000000040',
  messageId: '100000000000000041',
};
const NOW = Date.parse('2026-12-15T00:00:00Z');
const HOUR = 3_600_000;

function config() {
  return configSchema.parse({
    discord: {
      guildId: GUILD,
      roles: [
        { name: 'Appeals', ids: [APPEALS_ROLE], commands: ['appeals', 'unban'] },
        { name: 'Deniers', ids: [DENY_ROLE], commands: ['appeals'] },
        { name: 'NA mods', ids: [NA_ROLE], commands: ['appeals', 'unban'], servers: ['na'] },
      ],
    },
    servers: [
      { id: 'eu', name: 'EU 1', rcon: { host: '127.0.0.1', port: 27020 } },
      { id: 'na', name: 'NA 1', rcon: { host: '127.0.0.1', port: 27021 } },
    ],
    banLimits: { enabled: true, maxBanDurationMinutes: 60, allowPermanent: false },
    appeals: { enabled: true, channel: PANEL, category: CATEGORY, cooldownHours: 24 },
  }) as unknown as AppConfig;
}

function punishment(overrides: Partial<PersistedPunishment> = {}): PersistedPunishment {
  return {
    id: BAN,
    playFabId: PLAYER,
    playerName: 'Player',
    platformIds: [],
    serverId: 'eu',
    type: 'ban',
    durationMinutes: 0,
    reason: 'Teamkilling',
    admin: { source: 'discord', name: 'Mod', discordId: STAFF.id },
    date: new Date(NOW - HOUR),
    ...overrides,
  };
}

class MemoryAppealStore implements AppealStore {
  rows = new Map<string, Appeal>();
  punishments: PersistedPunishment[] = [punishment()];
  get(id: string) {
    return Promise.resolve(structuredClone(this.rows.get(id) ?? null));
  }
  /** Like the unique `locks` index: the insert fails on the first lock another row holds. */
  create(appeal: Appeal) {
    for (const lock of appeal.locks ?? [])
      if ([...this.rows.values()].some((row) => row.locks?.includes(lock)))
        return Promise.reject(new DuplicateLockError(lock));
    this.rows.set(appeal.id, structuredClone(appeal));
    return Promise.resolve();
  }
  transition(
    id: string,
    from: AppealStatus,
    patch: Partial<Omit<Appeal, 'id' | 'history'>>,
    entry: AppealHistoryEntry,
  ): Promise<Appeal | null> {
    const row = this.rows.get(id);
    if (!row || row.status !== from) return Promise.resolve(null);
    Object.assign(row, structuredClone(patch));
    if (row.locks?.length === 0) delete row.locks;
    row.history.push(structuredClone(entry));
    return Promise.resolve(structuredClone(row));
  }
  holderOf(lock: string) {
    return Promise.resolve(
      structuredClone([...this.rows.values()].find((row) => row.locks?.includes(lock)) ?? null),
    );
  }
  markTicketClosed(id: string, at: Date, entry: AppealHistoryEntry) {
    const row = this.rows.get(id);
    if (!row || row.active || row.ticketClosedAt) return Promise.resolve(null);
    row.ticketClosedAt = at;
    row.history.push(structuredClone(entry));
    return Promise.resolve(structuredClone(row));
  }
  listForPlayer(playFabId: string, limit: number) {
    return Promise.resolve(
      [...this.rows.values()].filter((r) => r.playFabId === playFabId).slice(0, limit),
    );
  }
  findPlayersByName(name: string) {
    const found = new Map<string, string>();
    for (const row of this.punishments)
      if (row.playerName?.toLowerCase() === name.toLowerCase())
        found.set(row.playFabId, row.playerName);
    return Promise.resolve([...found].map(([playFabId, n]) => ({ playFabId, name: n })));
  }
  latestAction(playFabId: string, serverIds: readonly string[], types: readonly PunishmentType[]) {
    const rows = this.punishments
      .filter(
        (row) =>
          row.playFabId.toUpperCase() === playFabId.toUpperCase() &&
          serverIds.includes(row.serverId) &&
          types.includes(row.type),
      )
      .sort((a, b) => b.date.getTime() - a.date.getTime());
    return Promise.resolve(structuredClone(rows[0] ?? null));
  }
}

function harness(options: Partial<AppealServiceOptions> = {}) {
  const store = new MemoryAppealStore();
  const cfg = config();
  let now = NOW;
  const roles: Record<string, string[]> = {
    [STAFF.id]: [APPEALS_ROLE],
    [STAFF2.id]: [APPEALS_ROLE],
    [DENIER.id]: [DENY_ROLE],
    [NA_MOD.id]: [NA_ROLE],
  };
  const getRoleIds = vi
    .fn<AppealServiceOptions['getRoleIds']>()
    .mockImplementation((id) => Promise.resolve(roles[id] ?? []));
  const apply = vi.fn<AppealServiceOptions['apply']>().mockResolvedValue({
    status: 'approved',
    detail: 'Approved; the ban on server eu was lifted.',
  });
  const createTicket = vi.fn<AppealServiceOptions['createTicket']>().mockResolvedValue(TICKET);
  const update = vi.fn<AppealServiceOptions['update']>().mockResolvedValue(undefined);
  const deleteTicket = vi
    .fn<NonNullable<AppealServiceOptions['deleteTicket']>>()
    .mockResolvedValue(undefined);
  const listTickets = vi
    .fn<NonNullable<AppealServiceOptions['listTickets']>>()
    .mockResolvedValue([]);
  const identities = {
    resolveIdentity: vi
      .fn<AppealServiceOptions['identities']['resolveIdentity']>()
      .mockResolvedValue(null),
  };
  const service = new AppealService({
    config: cfg,
    store,
    identities,
    getRoleIds,
    apply,
    createTicket,
    update,
    deleteTicket,
    listTickets,
    now: () => now,
    ...options,
  });
  const open = (form: Partial<{ player: string; ban: string; reason: string }> = {}) =>
    service.open(OPENER, { player: PLAYER, ban: '', reason: 'I was lagging, sorry', ...form });
  return {
    store,
    cfg,
    roles,
    getRoleIds,
    apply,
    createTicket,
    update,
    deleteTicket,
    listTickets,
    identities,
    service,
    open,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('opening an appeal', () => {
  it('opens a private ticket for a matching active ban, visible to scoped appeals staff', async () => {
    const h = harness();
    const appeal = await h.open();
    expect(appeal).toMatchObject({
      banId: BAN,
      banServerId: 'eu',
      playFabId: PLAYER,
      openerId: OPENER.id,
      status: 'open',
      active: true,
      ticket: TICKET,
      openerLinked: false,
    });
    expect(appeal.history.map((entry) => entry.status)).toEqual(['opening', 'open']);
    expect(h.createTicket).toHaveBeenCalledTimes(1);
    // EU ban: the unscoped appeals roles, never the NA-only role.
    expect(h.createTicket.mock.calls[0]![1]).toEqual([APPEALS_ROLE, DENY_ROLE]);
  });

  it('finds the player by in-game name, but refuses an ambiguous name', async () => {
    const h = harness();
    expect((await h.open({ player: 'player' })).playFabId).toBe(PLAYER);
    h.store.punishments.push(punishment({ id: NA_BAN, playFabId: OTHER_PLAYER, serverId: 'na' }));
    const second = harness();
    second.store.punishments = h.store.punishments;
    await expect(second.open({ player: 'Player' })).rejects.toThrow('Several players');
  });

  it.each([
    ['no punishment history', (store: MemoryAppealStore) => (store.punishments = [])],
    [
      'a later unban',
      (store: MemoryAppealStore) =>
        store.punishments.push(punishment({ id: 'u', type: 'unban', date: new Date(NOW) })),
    ],
    [
      'an expired timed ban',
      (store: MemoryAppealStore) =>
        (store.punishments = [punishment({ durationMinutes: 30, date: new Date(NOW - HOUR) })]),
    ],
    [
      'a later global unban',
      (store: MemoryAppealStore) =>
        store.punishments.push(
          punishment({ id: 'g', type: 'globalunban', serverId: GLOBAL_SCOPE, date: new Date(NOW) }),
        ),
    ],
  ])('replies clearly and creates no ticket with %s', async (_name, arrange) => {
    const h = harness();
    arrange(h.store);
    await expect(h.open()).rejects.toThrow(NO_MATCHING_BAN);
    expect(h.store.rows.size).toBe(0);
    expect(h.createTicket).not.toHaveBeenCalled();
  });

  it('creates no ticket for an unknown name or a server without a matching ban', async () => {
    const h = harness();
    await expect(h.open({ player: 'Nobody' })).rejects.toThrow(NO_MATCHING_BAN);
    await expect(h.open({ ban: 'NA 1' })).rejects.toThrow(NO_MATCHING_BAN);
    expect(h.createTicket).not.toHaveBeenCalled();
  });

  it('asks which ban when several are active, and accepts a server name or id', async () => {
    const h = harness();
    h.store.punishments.push(punishment({ id: NA_BAN, serverId: 'na' }));
    await expect(h.open()).rejects.toThrow('more than one active ban (EU 1, NA 1)');
    expect(h.createTicket).not.toHaveBeenCalled();
    expect((await h.open({ ban: 'na 1' })).banId).toBe(NA_BAN);
    expect(h.createTicket.mock.calls[0]![1]).toEqual([APPEALS_ROLE, DENY_ROLE, NA_ROLE]);
    expect((await h.open({ ban: 'eu' })).banId).toBe(BAN);
  });

  it('matches a global ban that superseded a local one', async () => {
    const h = harness();
    h.store.punishments.push(
      punishment({
        id: GLOBAL_BAN,
        type: 'globalban',
        serverId: GLOBAL_SCOPE,
        date: new Date(NOW),
      }),
    );
    const appeal = await h.open();
    expect(appeal).toMatchObject({ banId: GLOBAL_BAN, banType: 'globalban' });
    // Only unscoped roles hold appeals for a global ban.
    expect(h.createTicket.mock.calls[0]![1]).toEqual([APPEALS_ROLE, DENY_ROLE]);
  });

  it('allows one open appeal per ban, including concurrent submissions', async () => {
    const h = harness();
    const results = await Promise.allSettled([h.open(), h.open()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(h.createTicket).toHaveBeenCalledTimes(1);
    await expect(h.open()).rejects.toThrow('already open');
  });

  it('refuses an opener whose Discord account is linked to another player', async () => {
    const h = harness();
    h.identities.resolveIdentity.mockResolvedValue({
      canonicalKey: `playfab:${OTHER_PLAYER}`,
      playFabId: OTHER_PLAYER,
      discordId: OPENER.id,
      displayName: 'Someone',
    });
    await expect(h.open()).rejects.toThrow('linked to a different player');
    expect(h.store.rows.size).toBe(0);
    h.identities.resolveIdentity.mockResolvedValue({
      canonicalKey: `playfab:${PLAYER}`,
      playFabId: PLAYER,
      discordId: OPENER.id,
      displayName: 'Player',
    });
    expect((await h.open()).openerLinked).toBe(true);
  });

  it('rejects empty or oversized reasons and limits open appeals per account', async () => {
    const h = harness();
    await expect(h.open({ reason: '   ' })).rejects.toThrow('reason');
    await expect(h.open({ reason: 'x'.repeat(1001) })).rejects.toThrow('reason');
    for (let i = 0; i < MAX_ACTIVE_APPEALS_PER_OPENER; i += 1) {
      const banId = `00000000000000000000000${i}`;
      h.store.punishments.push(punishment({ id: banId, playFabId: `AABBCCDDEEFF00A${i}` }));
      await h.open({ player: `AABBCCDDEEFF00A${i}` });
    }
    await expect(h.open()).rejects.toThrow('maximum number of open appeals');
  });

  it('marks a failed ticket creation inactive so the player can try again', async () => {
    const h = harness();
    h.createTicket.mockRejectedValueOnce(new Error('Missing Permissions'));
    await expect(h.open()).rejects.toThrow('Could not create your appeal ticket');
    expect([...h.store.rows.values()][0]).toMatchObject({ status: 'failed', active: false });
    expect((await h.open()).status).toBe('open');
  });

  it('retires a stale opening row left by a crash, but not a fresh one', async () => {
    const h = harness();
    h.createTicket.mockImplementationOnce(() => new Promise(() => undefined));
    void h.open().catch(() => undefined);
    await vi.waitFor(() => expect(h.store.rows.size).toBe(1));
    await expect(h.open()).rejects.toThrow('already open');
    h.advance(STALE_OPENING_MS + 1);
    expect((await h.open()).status).toBe('open');
  });

  it('is refused when appeals are disabled', async () => {
    const h = harness();
    h.cfg.appeals.enabled = false;
    await expect(h.open()).rejects.toThrow('not enabled');
  });
});

describe('deciding an appeal', () => {
  async function opened(options: Partial<AppealServiceOptions> = {}) {
    const h = harness(options);
    const appeal = await h.open();
    return { ...h, appeal };
  }

  it('approves once through the unban executor, records the reviewer and tells the player', async () => {
    const h = await opened();
    const reply = await h.service.review(h.appeal.id, STAFF, TICKET, true);
    expect(reply).toContain('Approved');
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.apply.mock.calls[0]![1]).toEqual(STAFF);
    const saved = h.store.rows.get(h.appeal.id)!;
    expect(saved).toMatchObject({
      status: 'approved',
      active: false,
      reviewerId: STAFF.id,
      reviewerName: STAFF.name,
    });
    expect(saved.history.map((e) => e.status)).toEqual([
      'opening',
      'open',
      'processing',
      'approved',
    ]);
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'approved' }));
  });

  it('denies with an optional reason, records the reviewer and tells the player', async () => {
    const h = await opened();
    expect(await h.service.review(h.appeal.id, DENIER, TICKET, false, '  Not convincing  ')).toBe(
      'Denied; the ban is unchanged.',
    );
    expect(h.store.rows.get(h.appeal.id)).toMatchObject({
      status: 'denied',
      active: false,
      reviewerId: DENIER.id,
      denialReason: 'Not convincing',
      decidedAt: new Date(NOW),
    });
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledTimes(1);
    const other = await opened();
    await other.service.review(other.appeal.id, DENIER, TICKET, false, '');
    expect(other.store.rows.get(other.appeal.id)!.denialReason).toBeUndefined();
  });

  it('applies a double-clicked approval exactly once', async () => {
    const h = await opened();
    let release!: () => void;
    h.apply.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ status: 'approved', detail: 'Approved.' });
        }),
    );
    const first = h.service.review(h.appeal.id, STAFF, TICKET, true);
    const second = h.service.review(h.appeal.id, STAFF2, TICKET, true);
    await vi.waitFor(() => expect(h.apply).toHaveBeenCalled());
    release();
    const replies = await Promise.all([first, second]);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(replies.filter((r) => /already/.test(r))).toHaveLength(1);
    expect(h.update).toHaveBeenCalledTimes(1);
  });

  it('lets only one of a simultaneous approve and deny win', async () => {
    const h = await opened();
    const replies = await Promise.all([
      h.service.review(h.appeal.id, STAFF, TICKET, true),
      h.service.review(h.appeal.id, STAFF2, TICKET, false, 'No'),
    ]);
    expect(replies.filter((r) => /already/.test(r))).toHaveLength(1);
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.apply.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('rechecks permissions on every click: revoked roles cannot decide', async () => {
    const h = await opened();
    expect(typeof (await h.service.prepareReview(h.appeal.id, STAFF, TICKET, false))).toBe(
      'object',
    );
    h.roles[STAFF.id] = []; // role removed after the deny modal opened
    await expect(h.service.review(h.appeal.id, STAFF, TICKET, false, 'x')).rejects.toThrow(
      'appeals permission',
    );
    await expect(h.service.review(h.appeal.id, STAFF, TICKET, true)).rejects.toThrow(
      'appeals permission',
    );
    expect(h.getRoleIds).toHaveBeenCalledTimes(3);
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.store.rows.get(h.appeal.id)!.status).toBe('open');
  });

  it('needs unban permission to approve and a server-scoped grant for that server', async () => {
    const h = await opened();
    await expect(h.service.review(h.appeal.id, DENIER, TICKET, true)).rejects.toThrow(
      'unban permission',
    );
    await expect(h.service.review(h.appeal.id, NA_MOD, TICKET, false)).rejects.toThrow(
      'appeals permission',
    );
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('binds decisions to the stored ticket message and refuses self-decisions', async () => {
    const h = await opened();
    await expect(
      h.service.review(h.appeal.id, STAFF, { ...TICKET, messageId: '100000000000000099' }, true),
    ).rejects.toThrow('Wrong appeal message');
    h.roles[OPENER.id] = [APPEALS_ROLE];
    await expect(h.service.review(h.appeal.id, OPENER, TICKET, true)).rejects.toThrow(
      'your own appeal',
    );
    expect(
      await h.service.review('00000000-0000-4000-8000-000000000000', STAFF, TICKET, true),
    ).toBe('Appeal not found.');
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('enforces the cooldown before a denied ban can be appealed again', async () => {
    const h = await opened();
    await h.service.review(h.appeal.id, STAFF, TICKET, false);
    await expect(h.open()).rejects.toThrow(
      `You can appeal again <t:${(NOW + 24 * HOUR) / 1000}:R>`,
    );
    expect(h.createTicket).toHaveBeenCalledTimes(1);
    h.advance(24 * HOUR - 1);
    await expect(h.open()).rejects.toThrow('denied recently');
    h.advance(1);
    expect((await h.open()).status).toBe('open');
  });

  it('does not unban when the ban was lifted or replaced after the appeal opened', async () => {
    const h = await opened();
    h.store.punishments.push(punishment({ id: 'x', type: 'unban', date: new Date(NOW) }));
    expect(await h.service.review(h.appeal.id, STAFF, TICKET, true)).toContain('no unban was sent');
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.store.rows.get(h.appeal.id)).toMatchObject({ status: 'failed', active: false });
  });

  it('keeps the appeal open when nothing was sent and a retry may work', async () => {
    const h = await opened();
    h.apply.mockResolvedValueOnce({
      status: 'failed',
      detail: 'Server offline; no unban was sent.',
      retry: true,
    });
    expect(await h.service.review(h.appeal.id, STAFF, TICKET, true)).toContain('stays open');
    expect(h.store.rows.get(h.appeal.id)).toMatchObject({ status: 'open', active: true });
    expect(h.update).not.toHaveBeenCalled();
    expect(await h.service.review(h.appeal.id, STAFF, TICKET, true)).toContain('Approved');
    expect(h.apply).toHaveBeenCalledTimes(2);
  });

  it('keeps an unconfirmed unban active so no second appeal can open for that ban', async () => {
    const h = await opened();
    h.apply.mockRejectedValueOnce(new Error('timeout'));
    expect(await h.service.review(h.appeal.id, STAFF, TICKET, true)).toContain('Do not retry');
    expect(h.store.rows.get(h.appeal.id)).toMatchObject({ status: 'unknown', active: true });
    await expect(h.open()).rejects.toThrow('already open');
    expect(await h.service.review(h.appeal.id, STAFF, TICKET, true)).toContain('already unknown');
  });

  it('keeps global appeals open until the shared global unban path exists', async () => {
    const h = harness();
    h.store.punishments = [
      punishment({ id: GLOBAL_BAN, type: 'globalban', serverId: GLOBAL_SCOPE }),
    ];
    const appeal = await h.open();
    h.roles[STAFF.id] = [APPEALS_ROLE];
    h.cfg.discord.roles[0]!.commands.push('globalunban');
    expect(await h.service.review(appeal.id, STAFF, TICKET, true)).toContain('#118');
    expect(h.store.rows.get(appeal.id)!.status).toBe('open');
    expect(h.apply).not.toHaveBeenCalled();
    await expect(h.service.review(appeal.id, NA_MOD, TICKET, false)).rejects.toThrow(
      'appeals permission',
    );
    expect(await h.service.review(appeal.id, DENIER, TICKET, false)).toContain('Denied');
  });

  it('reports a ticket update failure without undoing the saved decision', async () => {
    const h = await opened();
    h.update.mockRejectedValue(new Error('Discord down'));
    expect(await h.service.review(h.appeal.id, STAFF, TICKET, false)).toContain(
      'saved decision stands',
    );
    expect(h.store.rows.get(h.appeal.id)!.status).toBe('denied');
  });
});

describe('review findings on #161 (service)', () => {
  const form = { player: PLAYER, ban: '', reason: 'Let me back in' };
  function linkPlayerTo(h: ReturnType<typeof harness>, discordId: string) {
    h.identities.resolveIdentity.mockImplementation((query) =>
      Promise.resolve(
        query.playFabId?.toUpperCase() === PLAYER || query.discordId === discordId
          ? { canonicalKey: `playfab:${PLAYER}`, playFabId: PLAYER, discordId, displayName: 'P' }
          : null,
      ),
    );
  }

  it('[B1] accepts an appeal for a linked player only from the linked Discord account', async () => {
    const h = harness();
    linkPlayerTo(h, OPENER.id);
    await expect(h.service.open(STRANGER, form)).rejects.toThrow(
      'linked to another Discord account',
    );
    expect(h.store.rows.size).toBe(0);
    expect(h.createTicket).not.toHaveBeenCalled();
    expect((await h.open()).openerLinked).toBe(true);
  });

  it('[B1] does not let a denied unlinked opener start the cooldown for anyone else', async () => {
    const h = harness();
    const bogus = await h.service.open(STRANGER, form);
    await h.service.review(bogus.id, DENIER, TICKET, false, 'Not your ban');
    await expect(h.service.open(STRANGER, form)).rejects.toThrow('denied recently');
    expect((await h.open()).status).toBe('open');
  });

  it('[C3] keeps the denial cooldown when a reopen races the denial', async () => {
    const h = harness();
    const first = await h.open();
    const create = h.store.create.bind(h.store);
    let reached!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (reached = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(h.store, 'create').mockImplementationOnce(async (appeal) => {
      reached();
      await gate;
      return create(appeal);
    });
    const result = h.open().then(
      () => 'opened',
      (error: Error) => error.message,
    );
    await entered;
    await h.service.review(first.id, DENIER, TICKET, false, 'No');
    release();
    expect(await result).toContain('denied recently');
    expect(h.createTicket).toHaveBeenCalledTimes(1);
  });

  it('[S2][C4] enforces the per-account cap across simultaneous appeals for different bans', async () => {
    const h = harness();
    const players = Array.from({ length: 5 }, (_, i) => `AABBCCDDEEFF00A${i}`);
    h.store.punishments = players.map((playFabId, i) =>
      punishment({ id: `00000000000000000000000${i}`, playFabId }),
    );
    const results = await Promise.allSettled(players.map((player) => h.open({ player })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(
      MAX_ACTIVE_APPEALS_PER_OPENER,
    );
    expect(h.createTicket).toHaveBeenCalledTimes(MAX_ACTIVE_APPEALS_PER_OPENER);
    for (const result of results)
      if (result.status === 'rejected')
        expect((result.reason as Error).message).toContain('maximum number of open appeals');
  });

  it('[S1] recovers an approval interrupted by a crash as unknown, freeing the opener’s cap', async () => {
    const h = harness();
    const others = ['AABBCCDDEEFF00B0', 'AABBCCDDEEFF00B1', 'AABBCCDDEEFF00B2'];
    others.forEach((playFabId, i) =>
      h.store.punishments.push(punishment({ id: `00000000000000000000001${i}`, playFabId })),
    );
    const stuck = await h.open();
    let finish!: (outcome: { status: 'failed'; detail: string }) => void;
    h.apply.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const crashed = h.service.review(stuck.id, STAFF, TICKET, true);
    await vi.waitFor(() => expect(h.apply).toHaveBeenCalled());
    h.advance(LONG_AFTER);
    expect(await h.service.review(stuck.id, STAFF2, TICKET, true)).toContain('interrupted');
    expect(h.store.rows.get(stuck.id)).toMatchObject({ status: 'unknown', active: true });
    expect(h.apply).toHaveBeenCalledTimes(1);
    // Still blocks the ban (the unban may have happened) but not the opener's other appeals.
    await expect(h.open()).rejects.toThrow('already open');
    for (const player of others) expect((await h.open({ player })).status).toBe('open');
    finish({ status: 'failed', detail: 'late' });
    await crashed;
    expect(h.store.rows.get(stuck.id)!.status).toBe('unknown');
  });

  it('[N1] reports a database failure on create as retryable, not as an open appeal', async () => {
    const h = harness();
    vi.spyOn(h.store, 'create').mockRejectedValueOnce(new Error('connection reset'));
    await expect(h.open()).rejects.toThrow('Could not open your appeal right now');
    expect(h.createTicket).not.toHaveBeenCalled();
    expect((await h.open()).status).toBe('open');
  });

  it('[N2] deletes the ticket channel when the appeal cannot be marked open', async () => {
    const h = harness();
    const transition = h.store.transition.bind(h.store);
    vi.spyOn(h.store, 'transition').mockImplementation(
      (id, from, patch, entry): Promise<Appeal | null> =>
        from === 'opening' && patch.status === 'open'
          ? Promise.reject(new Error('db down'))
          : transition(id, from, patch, entry),
    );
    await expect(h.open()).rejects.toThrow('Could not create your appeal ticket');
    expect(h.deleteTicket).toHaveBeenCalledWith(TICKET.channelId);
    expect([...h.store.rows.values()][0]).toMatchObject({ status: 'failed', active: false });
  });

  it.each(['open', 'processing'] as const)(
    '[P2] keeps a committed %s ticket when its save acknowledgement is lost',
    async (state) => {
      vi.useFakeTimers();
      try {
        const h = harness();
        const transition = h.store.transition.bind(h.store);
        vi.spyOn(h.store, 'transition').mockImplementation(
          async (id, from, patch, entry): Promise<Appeal | null> => {
            const saved = await transition(id, from, patch, entry);
            if (patch.ticket) {
              if (state === 'processing')
                await transition(
                  id,
                  'open',
                  { status: 'processing', claimedAt: new Date(NOW) },
                  { at: new Date(NOW), status: 'processing', actorId: STAFF.id },
                );
              await new Promise(() => undefined); // committed, acknowledgement never arrives
            }
            return saved;
          },
        );
        const opening = h.open().catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(5001);
        const result = await opening;
        expect([...h.store.rows.values()][0]).toMatchObject({
          status: state,
          active: true,
          ticket: TICKET,
        });
        expect(h.deleteTicket).not.toHaveBeenCalled();
        expect(result).toMatchObject({ status: state, ticket: TICKET });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('[P2] deletes the ticket only after retiring a row that is still opening', async () => {
    const h = harness();
    const transition = h.store.transition.bind(h.store);
    const get = vi.spyOn(h.store, 'get');
    vi.spyOn(h.store, 'transition').mockImplementation(
      (id, from, patch, entry): Promise<Appeal | null> =>
        patch.ticket ? Promise.reject(new Error('lost')) : transition(id, from, patch, entry),
    );
    // The read-back fails too: nothing proves the save did not happen, so nothing is deleted.
    get.mockRejectedValueOnce(new Error('db down'));
    await expect(h.open()).rejects.toThrow('may have been opened');
    expect(h.deleteTicket).not.toHaveBeenCalled();
    expect([...h.store.rows.values()][0]!.status).toBe('opening');
    // Read-back shows the save never happened: retire first, then delete.
    get.mockRestore();
    h.advance(LONG_AFTER);
    await expect(h.open()).rejects.toThrow('Could not create your appeal ticket');
    expect(h.deleteTicket).toHaveBeenCalledTimes(1);
    expect([...h.store.rows.values()].map((row) => row.status)).toEqual(['failed', 'failed']);
  });

  it('[N2][C5] deletes a ticket whose creation finishes after the service gave up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = harness();
      let finish!: (ticket: MessageLocation) => void;
      h.createTicket.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      const result = h.open().catch((error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await result).toContain('Could not create your appeal ticket');
      expect(h.deleteTicket).not.toHaveBeenCalled();
      finish(TICKET);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.deleteTicket).toHaveBeenCalledWith(TICKET.channelId);
    } finally {
      vi.useRealTimers();
    }
  });

  it('[N4] refuses a reviewer whose own linked player is the appealed player', async () => {
    const h = harness();
    const appeal = await h.open();
    h.identities.resolveIdentity.mockImplementation((query) =>
      Promise.resolve(
        query.discordId === STAFF.id
          ? {
              canonicalKey: `playfab:${PLAYER}`,
              playFabId: PLAYER,
              discordId: STAFF.id,
              displayName: 'S',
            }
          : null,
      ),
    );
    await expect(h.service.review(appeal.id, STAFF, TICKET, true)).rejects.toThrow(
      'your own player',
    );
    await expect(h.service.prepareReview(appeal.id, STAFF, TICKET, false)).rejects.toThrow(
      'your own player',
    );
    expect(h.apply).not.toHaveBeenCalled();
    expect(await h.service.review(appeal.id, STAFF2, TICKET, false)).toContain('Denied');
  });

  it('[S3] lets appeals staff close a decided ticket once, never an undecided one', async () => {
    const h = harness();
    const appeal = await h.open();
    expect(await h.service.closeTicket(appeal.id, STAFF, TICKET.channelId)).toContain(
      'Decide the appeal',
    );
    await h.service.review(appeal.id, DENIER, TICKET, false);
    await expect(h.service.closeTicket(appeal.id, NA_MOD, TICKET.channelId)).rejects.toThrow(
      'appeals permission',
    );
    await expect(h.service.closeTicket(appeal.id, STAFF, '100000000000000099')).rejects.toThrow(
      'Wrong appeal',
    );
    expect(h.deleteTicket).not.toHaveBeenCalled();
    expect(await h.service.closeTicket(appeal.id, DENIER, TICKET.channelId)).toContain('Closing');
    expect(h.deleteTicket).toHaveBeenCalledWith(TICKET.channelId);
    expect(h.store.rows.get(appeal.id)!.ticketClosedAt).toEqual(new Date(NOW));
    expect(await h.service.closeTicket(appeal.id, STAFF, TICKET.channelId)).toContain(
      'already closed',
    );
    expect(h.deleteTicket).toHaveBeenCalledTimes(1);
  });

  it('[C5] deletes orphaned ticket channels on startup and keeps live ones', async () => {
    const h = harness();
    h.store.punishments.push(punishment({ id: NA_BAN, serverId: 'na' }));
    h.createTicket.mockRejectedValueOnce(new Error('timeout'));
    await expect(h.open({ ban: 'na' })).rejects.toThrow('Could not create');
    const failed = [...h.store.rows.values()][0]!;
    const live = await h.open({ ban: 'eu' });
    const orphanNoRow = '100000000000000050';
    const orphanFailed = '100000000000000051';
    h.listTickets.mockResolvedValue([
      { channelId: TICKET.channelId, appealId: live.id },
      { channelId: orphanNoRow, appealId: '00000000-0000-4000-8000-0000000000ad' },
      { channelId: orphanFailed, appealId: failed.id },
    ]);
    expect(await h.service.reconcileTickets()).toBe(2);
    expect(h.deleteTicket.mock.calls).toEqual([[orphanNoRow], [orphanFailed]]);
  });

  it('[C5] never deletes after its signal aborts, even when an in-flight read resolves late', async () => {
    const h = harness();
    const orphans = ['100000000000000050', '100000000000000051'];
    h.listTickets.mockResolvedValue(
      orphans.map((channelId, index) => ({
        channelId,
        appealId: `00000000-0000-4000-8000-00000000000${index}`,
      })),
    );
    let release!: (row: Appeal | null) => void;
    const get = vi.spyOn(h.store, 'get').mockImplementationOnce(
      () =>
        new Promise<Appeal | null>((resolve) => {
          release = resolve;
        }),
    );
    const controller = new AbortController();
    const reconciling = h.service.reconcileTickets(controller.signal);
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    controller.abort();
    // The late read says "unowned", but the deadline already passed: nothing may be deleted.
    release(null);
    expect(await reconciling).toBe(0);
    expect(h.deleteTicket).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledOnce();
  });

  it('[C5] starts no ticket listing when the signal is already aborted', async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    expect(await h.service.reconcileTickets(controller.signal)).toBe(0);
    expect(h.listTickets).not.toHaveBeenCalled();
  });

  it('[C5] reads no appeal row when aborted while listing tickets', async () => {
    const h = harness();
    let release!: (tickets: { channelId: string; appealId: string }[]) => void;
    h.listTickets.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const get = vi.spyOn(h.store, 'get');
    const controller = new AbortController();
    const reconciling = h.service.reconcileTickets(controller.signal);
    await vi.waitFor(() => expect(h.listTickets).toHaveBeenCalledOnce());
    controller.abort();
    release([
      { channelId: '100000000000000050', appealId: '00000000-0000-4000-8000-0000000000ad' },
    ]);
    expect(await reconciling).toBe(0);
    expect(get).not.toHaveBeenCalled();
    expect(h.deleteTicket).not.toHaveBeenCalled();
  });
});

describe('approval unban executor (shared policy + PunishmentService)', () => {
  async function executorHarness(overrides: Partial<AppealUnbanExecutorOptions> = {}) {
    const h = harness();
    const appeal = await h.open({ reason: 'lift it; quit\nexit "x" | rm' });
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
    const pending = new Set<string>();
    const moderationStore: ModerationStore = {
      persistPunishment: (record) => {
        const duplicate = persisted.find((row) => row.idempotencyKey === record.idempotencyKey);
        if (duplicate) return Promise.resolve({ inserted: false, punishment: duplicate });
        persisted.push(record);
        pending.add(record.idempotencyKey);
        return Promise.resolve({ inserted: true, punishment: record });
      },
      recordAdminAction: async () => {},
      claimReport: (key) => Promise.resolve(pending.delete(key)),
      queryPunishments: () => Promise.resolve({ items: [], total: 0 }),
    };
    const punishments = new PunishmentService({
      store: moderationStore,
      clock: { now: () => NOW },
    });
    const send = vi
      .fn<AppealUnbanExecutorOptions['manager']['send']>()
      .mockResolvedValueOnce(`${PLAYER}, 0`)
      .mockResolvedValueOnce('')
      .mockResolvedValue('');
    const state = { connected: true, serverName: 'EU 1' };
    const checkLimits = vi.fn(createPunishmentPolicyCheck(policy));
    const apply = createAppealUnbanExecutor({
      manager: { send, getServerState: () => state as unknown as ServerLiveState },
      checkLimits,
      punishments,
      store: h.store,
      ...overrides,
    });
    return { ...h, appeal, events, persisted, punishments, send, state, apply, checkLimits };
  }
  const unbanBroadcast = {
    type: 'punishment' as const,
    action: 'unban' as const,
    adminId: STAFF.id,
    adminName: STAFF.name,
    targetId: PLAYER,
    targetName: 'Player',
    durationMinutes: null,
    reason: null,
    raw: 'test',
  };

  it('unbans with fixed RCON words only, attributed and audited to the approving admin', async () => {
    const h = await executorHarness();
    expect(await h.apply(h.appeal, STAFF)).toEqual({
      status: 'approved',
      detail: 'Approved; the ban on server eu was lifted.',
    });
    expect(h.send.mock.calls.map((call) => call[1])).toEqual([
      'banlist',
      `unban ${PLAYER}`,
      'banlist',
    ]);
    expect(JSON.stringify(h.send.mock.calls)).not.toMatch(/quit|exit|rm|lift/);
    expect(h.checkLimits).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'unban', idempotencyKey: h.appeal.id }),
    );
    expect(h.persisted).toHaveLength(1);
    expect(h.persisted[0]).toMatchObject({
      type: 'unban',
      playFabId: PLAYER,
      serverId: 'eu',
      admin: { source: 'discord', discordId: STAFF.id, name: STAFF.name },
      idempotencyKey: h.appeal.id,
    });
    // Echo-correlated: the server's own unban broadcast is suppressed, not double-logged.
    expect(await h.punishments.handlePunishmentBroadcast('eu', unbanBroadcast)).toEqual({
      suppressed: true,
    });
    expect(h.persisted).toHaveLength(1);
  });

  it('sends the unban once across a full double-clicked approval', async () => {
    const h = await executorHarness();
    const service = new AppealService({
      config: h.cfg,
      store: h.store,
      identities: h.identities,
      getRoleIds: h.getRoleIds,
      apply: h.apply,
      createTicket: h.createTicket,
      update: h.update,
      now: () => NOW,
    });
    await Promise.all([
      service.review(h.appeal.id, STAFF, TICKET, true),
      service.review(h.appeal.id, STAFF2, TICKET, true),
      service.review(h.appeal.id, STAFF, TICKET, true),
    ]);
    expect(h.send.mock.calls.filter((call) => call[1].startsWith('unban'))).toHaveLength(1);
    expect(h.persisted).toHaveLength(1);
    expect(h.store.rows.get(h.appeal.id)!.status).toBe('approved');
  });

  it('cancels the echo and records nothing when the server rejects the unban', async () => {
    const h = await executorHarness();
    h.send.mockReset().mockResolvedValueOnce(`${PLAYER}, 0`).mockResolvedValue('Error: failed');
    expect(await h.apply(h.appeal, STAFF)).toMatchObject({ status: 'failed' });
    expect(h.persisted).toEqual([]);
    expect((await h.punishments.handlePunishmentBroadcast('eu', unbanBroadcast)).suppressed).toBe(
      false,
    );
  });

  it('[C1] treats Mordhau’s "Command not processed successfully" as a rejection', async () => {
    const h = await executorHarness();
    h.send
      .mockReset()
      .mockResolvedValueOnce(`${PLAYER}, 0`)
      .mockResolvedValueOnce('Command not processed successfully')
      .mockResolvedValue(`${PLAYER}, 0`);
    expect(await h.apply(h.appeal, STAFF)).toMatchObject({ status: 'failed' });
    expect(h.send.mock.calls.map((call) => call[1])).toEqual(['banlist', `unban ${PLAYER}`]);
    expect(h.persisted).toEqual([]);
    expect((await h.punishments.handlePunishmentBroadcast('eu', unbanBroadcast)).suppressed).toBe(
      false,
    );
  });

  it('[B2][C2] keeps the appeal open when echo registration throws before any unban is sent', async () => {
    const h = await executorHarness();
    vi.spyOn(h.punishments, 'registerCancellableExpectedEcho').mockImplementation(() => {
      throw new Error('Configure the verified RCON punishment actor before enabling moderation');
    });
    const service = new AppealService({
      config: h.cfg,
      store: h.store,
      identities: h.identities,
      getRoleIds: h.getRoleIds,
      apply: h.apply,
      createTicket: h.createTicket,
      update: h.update,
      now: () => NOW,
    });
    expect(await service.review(h.appeal.id, STAFF, TICKET, true)).toContain('no unban was sent');
    expect(h.send.mock.calls.map((call) => call[1])).toEqual(['banlist']);
    expect(h.store.rows.get(h.appeal.id)).toMatchObject({ status: 'open', active: true });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('reports unknown when the ban is still listed or dispatch is uncertain', async () => {
    const h = await executorHarness();
    h.send.mockReset().mockResolvedValue(`${PLAYER}, 0`);
    expect((await h.apply(h.appeal, STAFF)).status).toBe('unknown');
    h.send
      .mockReset()
      .mockResolvedValueOnce(`${PLAYER}, 0`)
      .mockRejectedValue(new Error('timeout'));
    expect((await h.apply(h.appeal, STAFF)).status).toBe('unknown');
    expect(h.persisted).toEqual([]);
  });

  it('sends nothing when the server is offline (retryable) or no longer lists the ban', async () => {
    const h = await executorHarness();
    h.state.connected = false;
    expect(await h.apply(h.appeal, STAFF)).toMatchObject({ status: 'failed', retry: true });
    expect(h.send).not.toHaveBeenCalled();
    h.state.connected = true;
    h.send.mockReset().mockResolvedValue('');
    expect(await h.apply(h.appeal, STAFF)).toMatchObject({ status: 'failed' });
    expect(h.send.mock.calls.map((call) => call[1])).toEqual(['banlist']);
  });

  it('honours a policy denial and a ban that changed before dispatch', async () => {
    const h = await executorHarness({
      checkLimits: () => Promise.resolve({ allowed: false, message: 'Blocked by policy.' }),
    });
    expect(await h.apply(h.appeal, STAFF)).toEqual({
      status: 'failed',
      detail: 'Blocked by policy.',
    });
    const changed = await executorHarness();
    changed.store.punishments.push(punishment({ id: 'new', date: new Date(NOW) }));
    expect((await changed.apply(changed.appeal, STAFF)).status).toBe('failed');
    expect(changed.send.mock.calls.map((call) => call[1])).toEqual(['banlist']);
  });

  it('flags an unban that worked but could not be audited', async () => {
    const h = await executorHarness();
    vi.spyOn(h.punishments, 'recordPunishment').mockRejectedValue(new Error('DB down'));
    expect(await h.apply(h.appeal, STAFF)).toMatchObject({ status: 'unknown' });
  });

  it('fails global bans closed without the #118 path, and uses it when supplied', async () => {
    const h = await executorHarness();
    const global = { ...h.appeal, banServerId: GLOBAL_SCOPE, banType: 'globalban' as const };
    expect(await h.apply(global, STAFF)).toMatchObject({ status: 'failed', retry: true });
    expect(h.send).not.toHaveBeenCalled();
    const globalUnban = vi.fn().mockResolvedValue({ status: 'approved', detail: 'Global.' });
    const withGlobal = await executorHarness({ globalUnban });
    expect(await withGlobal.apply(global, STAFF)).toEqual({
      status: 'approved',
      detail: 'Global.',
    });
    expect(globalUnban).toHaveBeenCalledWith(global, STAFF);
  });
});

describe('appeals config', () => {
  const base = {
    discord: { guildId: GUILD },
    servers: [{ id: 'eu', name: 'EU 1', rcon: { host: '127.0.0.1', port: 27020 } }],
    banLimits: {},
  };
  it('defaults to disabled with a 72 hour cooldown, so existing configs stay valid', () => {
    expect(configSchema.parse(base).appeals).toEqual({ enabled: false, cooldownHours: 72 });
  });
  it('requires a panel channel and ticket category when enabled', () => {
    expect(configSchema.safeParse({ ...base, appeals: { enabled: true } }).success).toBe(false);
    expect(
      configSchema.safeParse({
        ...base,
        appeals: { enabled: true, channel: PANEL, category: CATEGORY, cooldownHours: -1 },
      }).success,
    ).toBe(false);
    expect(
      configSchema.parse({
        ...base,
        appeals: { enabled: true, channel: PANEL, category: CATEGORY },
      }).appeals,
    ).toEqual({ enabled: true, channel: PANEL, category: CATEGORY, cooldownHours: 72 });
  });
  it('[N5] documents appeals in config.example.json, disabled by default', () => {
    const example = JSON.parse(
      readFileSync(new URL('../../../config.example.json', import.meta.url), 'utf8'),
    ) as { appeals?: unknown };
    expect(example.appeals).toMatchObject({ enabled: false, cooldownHours: 72 });
  });
});

describe('Mongo appeal store', () => {
  it('uses conditional transitions that append history, and a unique lock index', async () => {
    const lean = vi.fn().mockResolvedValue(null);
    const update = vi.spyOn(AppealModel, 'findOneAndUpdate').mockReturnValue({ lean } as never);
    const entry = { at: new Date(NOW), status: 'denied' as const };
    const store = new MongoAppealStore();
    await store.transition('appeal', 'open', { status: 'denied' }, entry);
    expect(update).toHaveBeenCalledWith(
      { id: 'appeal', status: 'open' },
      { $set: { status: 'denied' }, $push: { history: entry } },
      { new: true, projection: { _id: 0 } },
    );
    // Released locks are unset, never stored as an empty (indexed, colliding) array.
    await store.transition('appeal', 'denied', { locks: [] }, entry);
    expect(update).toHaveBeenLastCalledWith(
      { id: 'appeal', status: 'denied' },
      { $push: { history: entry }, $unset: { locks: 1 } },
      { new: true, projection: { _id: 0 } },
    );
    expect(AppealModel.schema.indexes()).toContainEqual([
      { locks: 1 },
      { unique: true, partialFilterExpression: { locks: { $exists: true } } },
    ]);
  });

  it('reports which lock a duplicate-key insert hit', async () => {
    vi.spyOn(AppealModel, 'create').mockRejectedValue(
      Object.assign(new Error('E11000'), { code: 11000, keyValue: { locks: 'ban:x' } }),
    );
    const error = await new MongoAppealStore()
      .create({ id: 'a', locks: ['ban:x'] } as Appeal)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DuplicateLockError);
    expect((error as DuplicateLockError).lock).toBe('ban:x');
  });

  it('[N3] looks players up by name with an indexed case-insensitive equality match', async () => {
    const aggregate = vi.spyOn(PunishmentModel, 'aggregate').mockResolvedValue([] as never);
    await new MongoAppealStore().findPlayersByName('Some.Name', 5);
    const [pipeline, options] = aggregate.mock.calls[0]! as unknown as [object[], object];
    expect(pipeline[0]).toEqual({ $match: { playerName: 'Some.Name' } });
    expect(options).toEqual({ collation: { locale: 'en', strength: 2 } });
    expect(PunishmentModel.schema.indexes()).toContainEqual([
      { playerName: 1, date: -1 },
      { collation: { locale: 'en', strength: 2 } },
    ]);
  });
});

describe('/history shows appeals', () => {
  it('lists a player’s appeals with escaped text in the reply and attachment', async () => {
    const h = harness();
    const appeal = await h.open({ reason: '@everyone [free](https://evil.example)' });
    await h.service.review(appeal.id, DENIER, TICKET, false, '**no**');
    const replies: Array<string | InteractionEditReplyOptions> = [];
    const [history] = createHistoryCommands({
      players: () => [],
      manager: { send: () => Promise.resolve('') },
      store: {
        list: () => Promise.resolve({ records: [{ ...punishment(), id: BAN }], total: 1 }),
        deleteExact: () => Promise.resolve(0),
      },
      pick: () => Promise.resolve({ kind: 'id', id: PLAYER }),
      appeals: h.store,
    });
    const ctx = {
      config: h.cfg,
      logger: pino({ enabled: false }),
      interaction: {
        user: { id: STAFF.id },
        options: {
          getString: (key: string) => ({ type: 'player', player: PLAYER })[key] ?? null,
          getInteger: () => null,
        },
      } as unknown as ChatInputCommandInteraction,
      reply: (value: string | InteractionEditReplyOptions) => {
        replies.push(value);
        return Promise.resolve();
      },
    } as unknown as CommandContext;
    await history!.execute(ctx);
    const reply = replies[0] as InteractionEditReplyOptions & {
      files: { attachment: Buffer }[];
    };
    expect(reply.content).toContain(`Appeal ${appeal.id.slice(0, 8)} | denied | ban ${BAN}`);
    const file = reply.files[0]!.attachment.toString();
    expect(file).toContain(`Reviewer: Deny Only (${DENIER.id})`);
    expect(file).toContain('Denial reason: \\*\\*no\\*\\*');
    expect(file).not.toContain('[free](https://evil.example)');
    expect(reply.allowedMentions).toEqual({ parse: [] });
    vi.spyOn(h.store, 'listForPlayer').mockRejectedValue(new Error('db down'));
    await history!.execute(ctx);
    const degraded = replies[1] as InteractionEditReplyOptions;
    expect(degraded.content).toContain('Appeals: unavailable right now.');
    expect(degraded.content).toContain(`${BAN} | ban`);
  });
});
