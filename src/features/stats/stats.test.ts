import { inflateSync } from 'node:zlib';
import type { ChatInputCommandInteraction, InteractionEditReplyOptions } from 'discord.js';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../config/index.js';
import type { CommandContext } from '../../discord/commands/types.js';
import { canUseCommand } from '../../discord/permissions.js';
import { commands } from '../../discord/commands/index.js';
import { CommandRegistry } from '../../discord/commands/registry.js';
import {
  createAdminIdentityService,
  createPlayerLinkService,
  type AdminActionRecord,
  type AdminAuditResult,
  type PunishmentRecord,
} from '../identity/index.js';
import { createInMemoryAdminAuditStore } from '../identity/fixtures/in-memory-admin-audit-store.js';
import { createInMemoryPlayerLinkStore } from '../identity/fixtures/in-memory-store.js';
import { renderStatsChart } from './chart.js';
import { createAdminActionsCommand, type StatsCommandOptions } from './commands.js';
import { buildStatsDataset, normalizeStatsCommand, queryStats } from './dataset.js';

const ADMIN = 'AAAAAAAAAAAAAA';
const OTHER = 'BBBBBBBBBBBBBB';
const PLAYER = 'CCCCCCCCCCCCCC';
const DISCORD = '100000000000000001';
const OWNER = '100000000000000099';
const DATE = new Date('2026-12-14T12:00:00Z');
const query = { serverId: 'ALL', from: new Date('2026-12-01'), to: DATE };

async function canonicalHarness() {
  const linkService = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });
  await linkService.bindAdmin({
    playFabId: ADMIN,
    discordId: DISCORD,
    discordUsername: '@everyone',
    linkedBy: 'onboarding',
    linkedByDiscordId: OWNER,
  });
  const discord = { source: 'discord' as const, name: '@everyone', discordId: DISCORD };
  const consoleAdmin = { source: 'console' as const, name: 'Admin', playFabId: ADMIN };
  const other = { source: 'ingame' as const, name: 'Other', playFabId: OTHER };
  const punishment = (
    id: string,
    type: PunishmentRecord['type'],
    serverId: string,
    admin: PunishmentRecord['admin'],
    date = DATE,
  ): PunishmentRecord => ({ id, type, serverId, admin, date, playFabId: PLAYER });
  const action = (
    id: string,
    command: string,
    count: number,
    extra: Partial<AdminActionRecord> = {},
  ): AdminActionRecord => ({
    id,
    command,
    count,
    serverId: 'eu',
    adminKey: `discord:${DISCORD}`,
    discordId: DISCORD,
    adminName: '@everyone',
    source: 'discord',
    date: '2026-12-14',
    ...extra,
  });
  const store = createInMemoryAdminAuditStore({
    punishments: [
      punishment('p1', 'ban', 'eu', discord),
      punishment('p2', 'ban', 'eu', consoleAdmin),
      punishment('p3', 'unban', 'eu', { ...consoleAdmin, source: 'ingame' }),
      punishment('p4', 'mute', 'GLOBAL', consoleAdmin),
      punishment('p5', 'unmute', 'GLOBAL', discord),
      punishment('p6', 'globalban', 'na', other),
      punishment('old', 'ban', 'eu', other, new Date('2026-11-01')),
    ],
    adminActions: [
      action('a1', 'ban', 999), // Stale mirrored counter must never inflate charts.
      action('a2', 'rcon', 3),
      action('a3', 'kill', 2),
      action('a4', 'say', 1, {
        adminKey: `playfab:${OTHER}`,
        discordId: undefined,
        playFabId: OTHER,
        adminName: 'Other',
        serverId: 'na',
        source: 'ingame',
      }),
    ],
  });
  return { store, identities: createAdminIdentityService({ linkService, auditStore: store }) };
}

describe('canonical chart datasets', () => {
  it('combines linked identities and equals canonical record counts, not duplicate counters', async () => {
    const { identities } = await canonicalHarness();
    const data = await queryStats(identities, query, 'all', 'admin');
    expect(data.total).toBe(12); // Six punishment records + six non-punishment actions.
    expect(data.rows).toEqual([
      { key: `playfab:${ADMIN}`, label: '@everyone', count: 10 },
      { key: `playfab:${OTHER}`, label: 'Other', count: 2 },
    ]);
    expect(data.chartRows.reduce((sum, row) => sum + row.count, 0)).toBe(12);
  });
  it.each([
    ['ban', 2],
    ['unban', 1],
    ['mute', 1],
    ['unmute', 1],
    ['globalban', 1],
    ['rcon', 3],
    ['kill', 2],
    ['BAN', 2],
  ] as const)('filters exact normalized %s without substring matches', async (command, total) => {
    const { identities } = await canonicalHarness();
    expect((await queryStats(identities, query, command, 'admin')).total).toBe(total);
  });
  it.each([
    ['ALL', 12],
    ['GLOBAL', 2],
    ['eu', 8],
    ['na', 2],
  ] as const)('respects %s scope', async (serverId, total) => {
    const { identities } = await canonicalHarness();
    const data = await queryStats(identities, { ...query, serverId }, 'all', 'command');
    expect(data.total).toBe(total);
    expect(data.rows.reduce((sum, row) => sum + row.count, 0)).toBe(total);
  });
  it('reconciles stale aggregates without changing chart totals or losing audit actions', async () => {
    const { identities, store } = await canonicalHarness();
    expect((await identities.checkAdminActionDrift(query)).hasDrift).toBe(true);
    const before = structuredClone(store.adminActions);
    expect((await identities.rebuildAdminActions({ ...query, dryRun: true })).dryRun).toBe(true);
    expect(store.adminActions).toEqual(before);
    await identities.rebuildAdminActions({ ...query, dryRun: false });
    expect((await identities.checkAdminActionDrift(query)).hasDrift).toBe(false);
    expect((await queryStats(identities, query, 'all', 'admin')).total).toBe(12);
    expect(store.adminActions.find((entry) => entry.command === 'rcon')?.count).toBe(3);
  });
  it('supports admin selectors and date boundaries without requiring online admins', async () => {
    const { identities } = await canonicalHarness();
    expect(
      (await queryStats(identities, { ...query, admin: DISCORD }, 'all', 'server')).total,
    ).toBe(10);
    expect((await queryStats(identities, { ...query, admin: ADMIN }, 'all', 'server')).total).toBe(
      10,
    );
    expect(
      (
        await queryStats(
          identities,
          { ...query, from: new Date('2026-12-15'), to: new Date('2026-12-15') },
          'all',
          'date',
        )
      ).total,
    ).toBe(0);
  });
  it('keeps all counts when the chart compresses more than 20 groups', () => {
    const result = {
      buckets: Array.from({ length: 25 }, (_, index) => ({
        admin: `admin${index}`,
        adminName: `Name ${index}`,
        command: 'ban',
        count: index + 1,
      })),
      identities: {},
    } as AdminAuditResult;
    const data = buildStatsDataset(result, query, 'all', 'admin');
    expect(data.rows).toHaveLength(25);
    expect(data.chartRows).toHaveLength(20);
    expect(data.chartRows.at(-1)?.label).toBe('Remaining 6 groups');
    expect(data.chartRows.reduce((sum, row) => sum + row.count, 0)).toBe(325);
    expect(data.total).toBe(325);
  });
  it('sorts ties deterministically and rejects regex command inputs and bad counts', () => {
    const result = {
      buckets: [
        { admin: 'b', count: 1, command: 'ban' },
        { admin: 'a', count: 1, command: 'ban' },
      ],
      identities: {},
    } as AdminAuditResult;
    expect(buildStatsDataset(result, query, 'all', 'admin').rows.map((row) => row.key)).toEqual([
      'a',
      'b',
    ]);
    for (const value of ['.*', '', 'ban|unban'])
      expect(() => normalizeStatsCommand(value)).toThrow();
    result.buckets[0]!.count = -1;
    expect(() => buildStatsDataset(result, query, 'all', 'admin')).toThrow('Invalid audit count');
  });
});

describe('local PNG charts', () => {
  it('encodes a valid bounded RGB PNG with zero-based bars proportional to counts', async () => {
    const { identities } = await canonicalHarness();
    const data = await queryStats(identities, query, 'all', 'admin');
    const png = await renderStatsChart(data);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(png.readUInt32BE(16)).toBe(960);
    expect(png.readUInt32BE(20)).toBe(198);
    const chunks: Buffer[] = [];
    for (let position = 8; position < png.length;) {
      const length = png.readUInt32BE(position);
      if (png.toString('ascii', position + 4, position + 8) === 'IDAT')
        chunks.push(png.subarray(position + 8, position + 8 + length));
      position += length + 12;
    }
    const raw = inflateSync(Buffer.concat(chunks));
    expect(raw).toHaveLength((960 * 3 + 1) * 198);
    const pixel = (x: number, y: number) => [
      ...raw.subarray(y * 2881 + 1 + x * 3, y * 2881 + 1 + x * 3 + 3),
    ];
    expect(pixel(729, 86)).toEqual([98, 153, 245]); // 10/10 maximum is 640 px wide.
    expect(pixel(217, 120)).toEqual([61, 176, 184]); // 2/10 is 128 px wide.
    expect(pixel(218, 120)).toEqual([18, 28, 44]);
    expect(png.length).toBeLessThan(50000);
  });
  it('renders an empty chart and rejects oversized data', async () => {
    const data = buildStatsDataset(
      { buckets: [], identities: {} } as unknown as AdminAuditResult,
      query,
      'all',
      'admin',
    );
    expect((await renderStatsChart(data)).length).toBeGreaterThan(100);
    data.chartRows = Array.from({ length: 21 }, () => ({ key: 'a', label: 'a', count: 1 }));
    await expect(renderStatsChart(data)).rejects.toThrow('Invalid chart data');
  });
});

async function commandHarness() {
  const { identities } = await canonicalHarness();
  const aggregate = vi.spyOn(identities, 'aggregateAdminAudit');
  const rebuild = vi.spyOn(identities, 'rebuildAdminActions');
  const confirm = vi
    .fn<NonNullable<StatsCommandOptions['confirm']>>()
    .mockResolvedValue('confirmed');
  const command = createAdminActionsCommand({ identities, confirm, now: () => DATE });
  const replies: Array<string | InteractionEditReplyOptions> = [];
  const values: Record<string, string | number | null> = {
    server: 'ALL',
    command: 'all',
    action: 'chart',
    pastdays: 14,
    group: 'admin',
  };
  const ctx: CommandContext = {
    config: {
      discord: { ownerId: OWNER },
      servers: [
        { id: 'eu', name: 'Europe' },
        { id: 'na', name: 'America' },
      ],
    } as AppConfig,
    logger: pino({ enabled: false }),
    interaction: {
      user: { id: OWNER },
      options: {
        getString: (key: string) => (values[key] as string) ?? null,
        getInteger: (key: string) => (values[key] as number) ?? null,
      },
    } as unknown as ChatInputCommandInteraction,
    reply: (value) => {
      replies.push(value);
      return Promise.resolve();
    },
  };
  return { command, ctx, values, replies, aggregate, rebuild, confirm };
}
describe('adminactions command', () => {
  it('is registered in the application command list', () => {
    const registered = new CommandRegistry(commands).get('adminactions');
    expect(registered).toBeDefined();
    expect(registered?.data.name).toBe('adminactions');
    expect(registered?.access).toBe('restricted');
  });
  it('requires an unscoped configured admin command grant and stays ephemeral', async () => {
    const { command } = await commandHarness();
    expect(command).toMatchObject({ access: 'restricted', visibility: 'ephemeral' });
    expect(
      canUseCommand({
        roles: [],
        memberRoleIds: [],
        command: 'adminactions',
        access: 'restricted',
      }),
    ).toBe(false);
    expect(
      canUseCommand({
        roles: [
          {
            name: 'Scoped',
            ids: ['role'],
            commands: ['*'],
            servers: ['eu'],
            receiveMentions: false,
          },
        ],
        memberRoleIds: ['role'],
        command: 'adminactions',
        access: 'restricted',
      }),
    ).toBe(false);
  });
  it('attaches chart and verifiable data with escaped legend and UTC date range', async () => {
    const h = await commandHarness();
    await h.command.execute(h.ctx);
    expect(h.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        from: new Date('2026-12-01T00:00:00Z'),
        to: new Date('2026-12-14T23:59:59.999Z'),
      }),
    );
    const result = h.replies[0] as InteractionEditReplyOptions;
    expect(result.files).toHaveLength(2);
    expect(result.content).toContain('12 canonical');
    expect(JSON.stringify(result.embeds)).not.toContain('@everyone');
    expect(result.allowedMentions).toEqual({ parse: [] });
  });
  it('validates server, day and command before querying records', async () => {
    const h = await commandHarness();
    h.values.server = 'missing';
    await h.command.execute(h.ctx);
    h.values.server = 'ALL';
    h.values.pastdays = 0;
    await h.command.execute(h.ctx);
    h.values.pastdays = 14;
    h.values.command = 'ban|unban';
    await h.command.execute(h.ctx);
    expect(h.aggregate).not.toHaveBeenCalled();
    expect(h.replies).toHaveLength(3);
  });
  it('returns no matches instead of producing misleading charts', async () => {
    const h = await commandHarness();
    h.values.command = 'nonexistent';
    await h.command.execute(h.ctx);
    expect((h.replies[0] as InteractionEditReplyOptions).content).toContain('No matching admin');
  });
  it('checks drift without mutation and blocks a non-owner rebuild', async () => {
    const h = await commandHarness();
    h.values.action = 'check';
    await h.command.execute(h.ctx);
    expect(h.rebuild).not.toHaveBeenCalled();
    expect((h.replies[0] as InteractionEditReplyOptions).files).toHaveLength(1);
    h.values.action = 'rebuild';
    h.ctx.interaction.user.id = DISCORD;
    await h.command.execute(h.ctx);
    expect(h.rebuild).not.toHaveBeenCalled();
    expect((h.replies[1] as InteractionEditReplyOptions).content).toContain('Only the bot owner');
  });
  it.each(['cancelled', 'timeout'] as const)('does not rebuild after %s', async (answer) => {
    const h = await commandHarness();
    h.values.action = 'rebuild';
    h.confirm.mockResolvedValue(answer);
    await h.command.execute(h.ctx);
    expect(h.rebuild).toHaveBeenCalledTimes(1);
    expect(h.rebuild.mock.calls[0]?.[0]?.dryRun).toBe(true);
    expect(JSON.stringify(h.replies)).toContain('No counts rebuilt');
  });
  it('previews, confirms and rebuilds the same scope; requires all-command reconciliation', async () => {
    const h = await commandHarness();
    h.values.action = 'rebuild';
    h.values.server = 'GLOBAL';
    await h.command.execute(h.ctx);
    expect(h.rebuild.mock.calls.map(([args]) => [args?.serverId, args?.dryRun])).toEqual([
      ['GLOBAL', true],
      ['GLOBAL', false],
    ]);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    h.values.command = 'ban';
    await h.command.execute(h.ctx);
    expect(h.rebuild).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(h.replies)).toContain('Set command to all');
  });
  it('serializes rebuild prompts and releases its guard on errors', async () => {
    const h = await commandHarness();
    h.values.action = 'rebuild';
    let finish: ((answer: 'cancelled') => void) | undefined;
    h.confirm.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = h.command.execute(h.ctx);
    await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(1));
    await h.command.execute(h.ctx);
    expect(JSON.stringify(h.replies)).toContain('already being reviewed');
    finish!('cancelled');
    await first;
    h.rebuild.mockRejectedValueOnce(new Error('private DB data'));
    await h.command.execute(h.ctx);
    expect(JSON.stringify(h.replies)).not.toContain('private DB data');
    h.confirm.mockResolvedValue('cancelled');
    await h.command.execute(h.ctx);
    expect(h.confirm).toHaveBeenCalledTimes(2);
  });
});
