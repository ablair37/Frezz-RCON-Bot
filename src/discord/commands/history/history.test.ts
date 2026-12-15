import { Types } from 'mongoose';
import type { ChatInputCommandInteraction, InteractionEditReplyOptions } from 'discord.js';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../config/index.js';
import { PunishmentModel } from '../../../db/index.js';
import {
  createAdminIdentityService,
  createPlayerLinkService,
} from '../../../features/identity/index.js';
import { createInMemoryPlayerLinkStore } from '../../../features/identity/fixtures/in-memory-store.js';
import { canUseCommand } from '../../permissions.js';
import { commands as defaultCommands, CommandRegistry } from '../index.js';
import { setDefaultInfoServerManager } from '../info/shared.js';
import type { CommandContext } from '../types.js';
import {
  createHistoryCommands,
  formatHistoryRecord,
  type HistoryCommandOptions,
} from './commands.js';
import { lookupBans, parseBanList } from './banned.js';
import {
  HistoryInputError,
  MongoHistoryStore,
  parseRecordIds,
  subjectFilter,
  type HistoryRecord,
  type HistoryStore,
  type HistorySubject,
} from './store.js';

const PLAYER = 'AAAAAAAAAAAAAA';
const ADMIN = 'BBBBBBBBBBBBBB';
const OWNER = '100000000000000001';
const DISCORD = '100000000000000002';
const ID = '1234567890abcdef12345678';
const ID2 = '1234567890abcdef12345679';
function record(overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    id: ID,
    playFabId: PLAYER,
    playerName: '@everyone',
    platformIds: [],
    serverId: 'eu',
    type: 'ban',
    durationMinutes: 0,
    admin: { name: 'Admin', source: 'discord', discordId: DISCORD },
    date: new Date('2026-12-14T12:00:00Z'),
    ...overrides,
  };
}
const subject: HistorySubject = { kind: 'player', playFabId: PLAYER, name: 'Player' };
function harness(overrides: Partial<HistoryCommandOptions> = {}) {
  const list = vi.fn<HistoryStore['list']>().mockResolvedValue({ records: [record()], total: 1 });
  const deleteExact = vi.fn<HistoryStore['deleteExact']>().mockResolvedValue(1);
  const confirm = vi
    .fn<NonNullable<HistoryCommandOptions['confirm']>>()
    .mockResolvedValue('confirmed');
  const send = vi.fn<HistoryCommandOptions['manager']['send']>().mockResolvedValue(`${PLAYER}, 0`);
  const options: HistoryCommandOptions = {
    players: () => [{ id: PLAYER, name: '@everyone' }],
    store: { list, deleteExact },
    confirm,
    manager: { send },
    ...overrides,
  };
  const commands = createHistoryCommands(options);
  const replies: Array<string | InteractionEditReplyOptions> = [];
  const values: Record<string, string | number | null> = {
    type: 'player',
    player: '@everyone',
    punishment_ids: ID,
    page: 1,
  };
  const config = {
    discord: { ownerId: OWNER },
    servers: [{ id: 'eu' }, { id: 'na' }],
  } as AppConfig;
  const ctx: CommandContext = {
    config,
    logger: pino({ enabled: false }),
    interaction: {
      user: { id: OWNER },
      options: {
        getString: (key: string) => values[key] as string | null,
        getInteger: (key: string) => values[key] as number | null,
      },
    } as unknown as ChatInputCommandInteraction,
    reply: (value) => {
      replies.push(value);
      return Promise.resolve();
    },
  };
  const run = (name: string) =>
    commands.find((command) => command.data.name === name)!.execute(ctx);
  return { list, deleteExact, confirm, send, commands, replies, values, ctx, run };
}
afterEach(() => {
  setDefaultInfoServerManager(undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('default history command registration', () => {
  const registry = new CommandRegistry(defaultCommands);
  const player = {
    playFabId: PLAYER,
    name: 'Alice',
    ping: null,
    team: null,
    joinedAt: new Date(0),
  };

  it('registers all four commands once with restricted, ephemeral access', () => {
    const json = registry.toJSON([]);
    for (const name of ['history', 'banned', 'deletehistory', 'deletepunishment']) {
      expect(defaultCommands.filter((command) => command.data.name === name)).toHaveLength(1);
      expect(registry.get(name)).toMatchObject({ access: 'restricted', visibility: 'ephemeral' });
      expect(json.some((command) => command.name === name)).toBe(true);
      if (name.startsWith('delete'))
        expect(registry.get(name)?.data.default_member_permissions).toBe('0');
    }
  });

  it('resolves player names with a manager installed after commands were imported', async () => {
    const { ctx, values, replies } = harness();
    values.player = 'Alice';
    const send = vi.fn().mockResolvedValue(`${PLAYER}, 0`);
    setDefaultInfoServerManager({ getOnlinePlayers: () => [player], send });
    await registry.get('banned')!.execute(ctx);
    expect(send.mock.calls).toEqual([
      ['eu', 'banlist'],
      ['na', 'banlist'],
    ]);
    expect((replies.at(-1) as InteractionEditReplyOptions).content).toContain(`Alice (${PLAYER})`);
    expect((replies.at(-1) as InteractionEditReplyOptions).content).toContain('Banned permanently');
  });

  it('uses replacement managers and their current player caches', async () => {
    const { ctx, values, replies } = harness();
    const firstSend = vi.fn().mockResolvedValue(`${PLAYER}, 60`);
    const secondSend = vi.fn().mockResolvedValue('');
    setDefaultInfoServerManager({ getOnlinePlayers: () => [player], send: firstSend });
    values.player = 'Alice';
    await registry.get('banned')!.execute(ctx);
    setDefaultInfoServerManager({
      getOnlinePlayers: () => [{ ...player, name: 'Renamed' }],
      send: secondSend,
    });
    values.player = 'Renamed';
    await registry.get('banned')!.execute(ctx);
    expect(firstSend).toHaveBeenCalledTimes(2);
    expect(secondSend).toHaveBeenCalledTimes(2);
    expect((replies.at(-1) as InteractionEditReplyOptions).content).toContain(
      `Renamed (${PLAYER})`,
    );
    expect((replies.at(-1) as InteractionEditReplyOptions).content).toContain('Not banned');
  });

  it('reports unknown ban status if the shared sender is unavailable', async () => {
    const { ctx, values, replies } = harness();
    values.player = PLAYER;
    await registry.get('banned')!.execute(ctx);
    expect((replies.at(-1) as InteractionEditReplyOptions).content).toContain(
      'Unavailable (status unknown)',
    );
    expect((replies.at(-1) as InteractionEditReplyOptions).content).not.toContain('Not banned');
  });

  it('retains exact-ID database history without a live manager', async () => {
    const { ctx, values, replies } = harness();
    values.player = PLAYER;
    const list = vi
      .spyOn(MongoHistoryStore.prototype, 'list')
      .mockResolvedValue({ records: [], total: 0 });
    await registry.get('history')!.execute(ctx);
    expect(list).toHaveBeenCalledWith(
      { kind: 'player', playFabId: PLAYER, name: PLAYER },
      0,
      10,
      undefined,
    );
    expect(replies.at(-1)).toMatchObject({
      content: 'No matching punishment records. Nothing changed.',
    });
  });

  it('keeps default deletion owner-only before database access', async () => {
    const { ctx, replies } = harness();
    ctx.interaction.user.id = DISCORD;
    const list = vi.spyOn(MongoHistoryStore.prototype, 'list');
    const remove = vi.spyOn(MongoHistoryStore.prototype, 'deleteExact');
    await registry.get('deletehistory')!.execute(ctx);
    await registry.get('deletepunishment')!.execute(ctx);
    expect(replies).toEqual([
      'Only the bot owner may delete punishment history.',
      'Only the bot owner may delete punishment history.',
    ]);
    expect(list).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('safe history queries', () => {
  it('rejects regex-like/empty IDs and empty admin selectors before database access', async () => {
    for (const input of ['', '.*', 'a', `${ID}|not-an-id`])
      expect(() => parseRecordIds(input)).toThrow(HistoryInputError);
    expect(parseRecordIds(`${ID.toUpperCase()}|${ID}`)).toEqual([ID]);
    expect(() => subjectFilter({ kind: 'admin', name: '.*' })).toThrow(HistoryInputError);
    const remove = vi.spyOn(PunishmentModel, 'deleteMany');
    await expect(new MongoHistoryStore().deleteExact(subject, [])).rejects.toThrow(
      HistoryInputError,
    );
    expect(remove).not.toHaveBeenCalled();
  });
  it('uses both exact linked aliases in one indexed query and reads lean sorted pages', async () => {
    const lean = vi.fn().mockResolvedValue([{ ...record(), _id: new Types.ObjectId(ID) }]);
    const limit = vi.fn().mockReturnValue({ lean });
    const skip = vi.fn().mockReturnValue({ limit });
    const sort = vi.fn().mockReturnValue({ skip });
    const find = vi.spyOn(PunishmentModel, 'find').mockReturnValue({ sort } as never);
    vi.spyOn(PunishmentModel, 'countDocuments').mockResolvedValue(3);
    const result = await new MongoHistoryStore().list(
      { kind: 'admin', name: '.*', playFabId: ADMIN.toLowerCase(), discordId: DISCORD },
      10,
      10,
    );
    expect(find).toHaveBeenCalledWith({
      $or: [{ 'admin.playFabId': ADMIN }, { 'admin.discordId': DISCORD }],
    });
    expect(sort).toHaveBeenCalledWith({ date: -1, _id: -1 });
    expect(skip).toHaveBeenCalledWith(10);
    expect(limit).toHaveBeenCalledWith(10);
    expect(result.records[0]?.id).toBe(ID);
    expect(result.total).toBe(3);
  });
  it('deletes only the preview IDs AND resolved subject, reporting actual deletedCount', async () => {
    const remove = vi
      .spyOn(PunishmentModel, 'deleteMany')
      .mockResolvedValue({ acknowledged: true, deletedCount: 0 });
    expect(await new MongoHistoryStore().deleteExact(subject, [ID])).toBe(0);
    expect(remove).toHaveBeenCalledWith({ playFabId: PLAYER, _id: { $in: [ID] } });
  });
});

describe('history command behavior', () => {
  it('has restricted ephemeral commands; scoped roles cannot read bot-wide history', () => {
    const { commands } = harness();
    expect(commands).toHaveLength(4);
    for (const command of commands)
      expect(command).toMatchObject({ access: 'restricted', visibility: 'ephemeral' });
    expect(
      canUseCommand({
        command: 'history',
        access: 'restricted',
        memberRoleIds: ['role'],
        roles: [
          {
            name: 'Scoped',
            ids: ['role'],
            commands: ['history'],
            servers: ['eu'],
            receiveMentions: false,
          },
        ],
      }),
    ).toBe(false);
  });
  it.each([DISCORD, ADMIN.toLowerCase(), `<@${DISCORD}>`, '@linked_admin'])(
    'resolves admin %s through actual linked identity service',
    async (query) => {
      const linkService = createPlayerLinkService({ store: createInMemoryPlayerLinkStore() });
      await linkService.bindAdmin({
        playFabId: ADMIN,
        discordId: DISCORD,
        discordUsername: 'linked_admin',
        linkedBy: 'onboarding',
        linkedByDiscordId: OWNER,
      });
      const h = harness({ identities: createAdminIdentityService({ linkService }) });
      h.values.type = 'admin';
      h.values.player = query;
      h.list.mockResolvedValue({
        records: [
          record(),
          record({ id: ID2, admin: { source: 'console', playFabId: ADMIN, name: 'Admin' } }),
        ],
        total: 2,
      });
      await h.run('history');
      expect(h.list).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'admin', playFabId: ADMIN, discordId: DISCORD }),
        0,
        10,
        undefined,
      );
      expect(JSON.stringify(h.replies)).toContain('discord');
      expect(JSON.stringify(h.replies)).toContain('console');
    },
  );
  it('answers unknown admins without issuing an unconstrained query', async () => {
    const h = harness({ identities: { resolveIdentity: vi.fn().mockResolvedValue(null) } });
    h.values.type = 'admin';
    h.values.player = '.*';
    await h.run('history');
    expect(h.list).not.toHaveBeenCalled();
    expect(h.replies[0]).toContain('No linked admin');
  });
  it('shows pages, source and real IDs; formats missing durations without NaN or false permanent', async () => {
    const h = harness();
    h.values.page = 2;
    h.list.mockResolvedValue({
      records: [record({ type: 'kick', durationMinutes: undefined })],
      total: 11,
    });
    await h.run('history');
    expect(h.list).toHaveBeenCalledWith(expect.anything(), 10, 10, undefined);
    const content = (h.replies[0] as InteractionEditReplyOptions).content;
    expect(content).toContain('Page 2 of 2');
    expect(content).toContain(ID);
    expect(content).not.toContain('@everyone');
    expect(content).not.toContain('NaN');
    expect(formatHistoryRecord(record({ durationMinutes: undefined }))).toContain(
      'Duration: Unknown',
    );
    expect(formatHistoryRecord(record({ type: 'kick', durationMinutes: undefined }))).toContain(
      'Not applicable',
    );
  });
  it('owner check runs before lookup or deletion', async () => {
    const h = harness();
    h.ctx.interaction.user.id = DISCORD;
    await h.run('deletehistory');
    expect(h.list).not.toHaveBeenCalled();
    expect(h.deleteExact).not.toHaveBeenCalled();
    expect(h.replies[0]).toContain('Only the bot owner');
  });
  it.each(['cancelled', 'timeout'] as const)('does not delete on %s', async (answer) => {
    const h = harness();
    h.confirm.mockResolvedValue(answer);
    await h.run('deletehistory');
    expect(h.deleteExact).not.toHaveBeenCalled();
    expect(JSON.stringify(h.replies)).toContain('Nothing deleted');
  });
  it('previews before confirmation and freezes exact IDs against new records', async () => {
    const h = harness();
    h.confirm.mockImplementation(() => {
      expect((h.replies[0] as InteractionEditReplyOptions).files).toHaveLength(1);
      h.list.mockResolvedValue({ records: [record(), record({ id: ID2 })], total: 2 });
      return Promise.resolve('confirmed');
    });
    h.deleteExact.mockResolvedValue(0);
    await h.run('deletehistory');
    expect(h.deleteExact).toHaveBeenCalledWith(expect.objectContaining({ playFabId: PLAYER }), [
      ID,
    ]);
    expect(JSON.stringify(h.replies)).toContain('Deleted 0 of 1');
  });
  it('refuses oversized bulk deletion and IDs outside the resolved subject', async () => {
    const h = harness();
    h.list.mockResolvedValue({ records: [record()], total: 101 });
    await h.run('deletehistory');
    expect(h.confirm).not.toHaveBeenCalled();
    h.list.mockResolvedValue({ records: [record()], total: 1 });
    h.values.punishment_ids = `${ID}|${ID2}`;
    await h.run('deletepunishment');
    expect(h.deleteExact).not.toHaveBeenCalled();
    expect(JSON.stringify(h.replies)).toContain('do not belong');
  });
  it('replies on invalid punishment IDs and empty history without confirming', async () => {
    const h = harness();
    h.values.punishment_ids = '.*';
    await h.run('deletepunishment');
    expect(h.list).not.toHaveBeenCalled();
    h.list.mockResolvedValue({ records: [], total: 0 });
    await h.run('history');
    expect(JSON.stringify(h.replies)).toContain('No matching punishment');
    expect(h.confirm).not.toHaveBeenCalled();
  });
  it('resolves a name before checking all ban lists and includes permanent statuses', async () => {
    const h = harness();
    await h.run('banned');
    expect(h.send.mock.calls).toEqual([
      ['eu', 'banlist'],
      ['na', 'banlist'],
    ]);
    expect(JSON.stringify(h.replies)).toContain('Banned permanently');
    expect(h.list).not.toHaveBeenCalled();
  });
  it('handles failed player selection and database failures with safe replies', async () => {
    const failed = harness({ pick: vi.fn().mockResolvedValue({ kind: 'cancelled' }) });
    await failed.run('deletehistory');
    expect(failed.list).not.toHaveBeenCalled();
    expect(failed.replies).toHaveLength(1);
    const h = harness();
    h.list.mockRejectedValue(new Error('sensitive connection string'));
    await h.run('history');
    expect(JSON.stringify(h.replies)).not.toContain('sensitive');
    expect(JSON.stringify(h.replies)).toContain('Unable to complete');
  });
});

describe('banlist parsing and isolation', () => {
  it('matches exact resolved IDs and preserves permanent zero', () => {
    expect(parseBanList(`${ADMIN}, 60\r\n${PLAYER.toLowerCase()}, 0`, PLAYER)).toBe(0);
    expect(parseBanList(`${ADMIN}, 60`, PLAYER)).toBeUndefined();
    expect(parseBanList('', PLAYER)).toBeUndefined();
    for (const reply of [
      'Unknown command',
      'error',
      `${PLAYER}, -1`,
      `${PLAYER}, NaN`,
      `${PLAYER}, 99999999999999999`,
    ])
      expect(() => parseBanList(reply, PLAYER)).toThrow();
  });
  it('bounds concurrency and lets healthy servers finish while one stalls', async () => {
    vi.useFakeTimers();
    const send = vi.fn<(id: string, command: string) => Promise<string>>((id) =>
      id === 'slow'
        ? new Promise(() => undefined)
        : id === 'bad'
          ? Promise.resolve('failed')
          : Promise.resolve(`${PLAYER}, 30`),
    );
    const task = lookupBans(PLAYER, ['slow', 'ok', 'bad'], {
      manager: { send },
      maxConcurrency: 2,
      timeoutMs: 100,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.calls.map(([id]) => id)).toEqual(['slow', 'ok', 'bad']);
    await vi.advanceTimersByTimeAsync(100);
    expect(await task).toEqual([
      { serverId: 'slow', state: 'unavailable' },
      { serverId: 'ok', state: 'banned', durationMinutes: 30 },
      { serverId: 'bad', state: 'unavailable' },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
