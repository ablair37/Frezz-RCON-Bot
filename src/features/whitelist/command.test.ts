import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { CommandContext } from '../../discord/commands/index.js';
import type { OnlinePlayer } from '../../servers/index.js';
import {
  createWhitelistCommand,
  MemoryWhitelistStore,
  WHITELIST_ACTION_OPTION,
  WHITELIST_COMMAND_NAME,
  WHITELIST_KICK_ONLINE_OPTION,
  WHITELIST_PLAYER_OPTION,
  WhitelistService,
  type WhitelistManager,
  type WhitelistServerConfig,
} from './index.js';

const EU = 'eu_1';
const PF_A = '8DB047B901A3A6D0';
const PF_B = '909275ECE8FEDDB';
const DISCORD_ID = '100000000000000003';

class FakeManager extends EventEmitter implements WhitelistManager {
  readonly sent: { serverId: string; command: string }[] = [];
  readonly online = new Map<string, OnlinePlayer[]>();

  send(serverId: string, command: string): Promise<string> {
    this.sent.push({ serverId, command });
    return Promise.resolve('OK');
  }

  getOnlinePlayers(serverId: string): readonly OnlinePlayer[] {
    return this.online.get(serverId) ?? [];
  }

  isLiveAdmin(): boolean | null {
    return false;
  }
}

function makeHarness(servers?: WhitelistServerConfig[]) {
  const store = new MemoryWhitelistStore();
  const manager = new FakeManager();
  const service = new WhitelistService({
    store,
    manager,
    servers: servers ?? [
      { id: EU, name: 'EU #1', whitelist: { enabled: false, kickOnlineOnEnable: false } },
    ],
    clock: () => new Date('2026-12-14T12:00:00.000Z'),
    logger: pino({ level: 'silent' }),
  });
  return { store, manager, service, command: createWhitelistCommand(service) };
}

interface FakeContextOptions {
  action: string;
  player?: string;
  kickOnline?: boolean;
  username?: string;
  server?: { id: string; name: string } | undefined;
}

function makeContext(options: FakeContextOptions): { ctx: CommandContext; replies: string[] } {
  const replies: string[] = [];
  const interaction = {
    user: { id: DISCORD_ID, username: options.username ?? 'Admin' },
    options: {
      getString(name: string, required?: boolean): string | null {
        void required;
        if (name === WHITELIST_ACTION_OPTION) return options.action;
        if (name === WHITELIST_PLAYER_OPTION) return options.player ?? null;
        return null;
      },
      getBoolean(name: string): boolean | null {
        if (name === WHITELIST_KICK_ONLINE_OPTION) return options.kickOnline ?? null;
        return null;
      },
    },
    editReply: () => Promise.resolve(undefined),
  };
  const ctx: CommandContext = {
    interaction: interaction as unknown as CommandContext['interaction'],
    config: {} as CommandContext['config'],
    logger: pino({ level: 'silent' }),
    server: (options.server === undefined
      ? { id: EU, name: 'EU #1' }
      : options.server) as unknown as CommandContext['server'],
    reply: (payload) => {
      if (typeof payload === 'string') {
        replies.push(payload);
      } else if (typeof payload.content === 'string') {
        replies.push(payload.content);
      }
      return Promise.resolve();
    },
  };
  return { ctx, replies };
}

describe('whitelist slash command', () => {
  it('declares server, action choices, player, and kick_online options as ephemeral and restricted', () => {
    const { command } = makeHarness();
    expect(command.data.name).toBe(WHITELIST_COMMAND_NAME);
    expect(command.serverOption).toBe(true);
    expect(command.visibility).toBe('ephemeral');
    const options = command.data.options ?? [];
    expect(options.map((option) => option.name)).toEqual(
      expect.arrayContaining([
        'server',
        WHITELIST_ACTION_OPTION,
        WHITELIST_PLAYER_OPTION,
        WHITELIST_KICK_ONLINE_OPTION,
      ]),
    );
    const action = options.find((option) => option.name === WHITELIST_ACTION_OPTION);
    expect(action && 'choices' in action ? action.choices?.map((c) => c.value) : []).toEqual([
      'on',
      'off',
      'toggle',
      'list',
      'add',
      'remove',
      'clear',
    ]);
  });

  it('adds a normalized PlayFab ID with Discord attribution and lists it safely', async () => {
    const { command, store } = makeHarness();

    const add = makeContext({
      action: 'add',
      player: PF_A.toLowerCase(),
      username: 'Bad_Name',
    });
    await command.execute(add.ctx);
    expect(add.replies[0]).toContain(`Added \`${PF_A}\``);

    const record = await store.get(EU);
    expect(record?.players).toHaveLength(1);
    expect(record?.players[0]?.playFabId).toBe(PF_A);
    expect(record?.players[0]?.addedBy).toEqual({
      source: 'discord',
      name: 'Bad_Name',
      discordId: DISCORD_ID,
    });
    expect(record?.players[0]?.addedBy?.playFabId).toBeUndefined();

    const list = makeContext({ action: 'list' });
    await command.execute(list.ctx);
    expect(list.replies[0]).toContain('disabled');
    expect(list.replies[0]).toContain(PF_A);
    expect(list.replies[0]).toContain('Bad\\_Name');
  });

  it('rejects Discord snowflakes and malformed IDs with a friendly reply', async () => {
    const { command } = makeHarness();
    const discord = makeContext({ action: 'add', player: DISCORD_ID });
    await command.execute(discord.ctx);
    expect(discord.replies[0]).toContain('Discord IDs cannot be used as PlayFab IDs');

    const malformed = makeContext({ action: 'add', player: 'nope' });
    await command.execute(malformed.ctx);
    expect(malformed.replies[0]).toContain('PlayFab ID must be 14-16 hexadecimal characters');

    const missing = makeContext({ action: 'add' });
    await command.execute(missing.ctx);
    expect(missing.replies[0]).toContain('Give a PlayFab ID');
  });

  it('handles on/off/toggle and optional online kick', async () => {
    const { command, service, manager } = makeHarness();
    manager.online.set(EU, [
      { playFabId: PF_B, name: 'Bob', ping: null, team: null, joinedAt: new Date() },
    ]);

    const on = makeContext({ action: 'on', kickOnline: true });
    await command.execute(on.ctx);
    expect(on.replies[0]).toContain('Whitelist enabled');
    expect(on.replies[0]).toContain('kicked 1');
    expect(await service.isEnabled(EU)).toBe(true);
    expect(manager.sent).toEqual([{ serverId: EU, command: `kick ${PF_B} Not on the whitelist` }]);

    const off = makeContext({ action: 'off' });
    await command.execute(off.ctx);
    expect(off.replies[0]).toContain('Whitelist disabled');
    expect(await service.isEnabled(EU)).toBe(false);

    const toggle = makeContext({ action: 'toggle', kickOnline: false });
    await command.execute(toggle.ctx);
    expect(toggle.replies[0]).toContain('Whitelist enabled');
    expect(toggle.replies[0]).toContain('Online players were not kicked');
    expect(await service.isEnabled(EU)).toBe(true);

    const toggleOff = makeContext({ action: 'toggle' });
    await command.execute(toggleOff.ctx);
    expect(toggleOff.replies[0]).toContain('Whitelist disabled');
    expect(await service.isEnabled(EU)).toBe(false);
  });

  it('removes entries and clears an empty whitelist with replies', async () => {
    const { command, service } = makeHarness();
    await service.addPlayer(EU, PF_A);

    const remove = makeContext({ action: 'remove', player: PF_A.toLowerCase() });
    await command.execute(remove.ctx);
    expect(remove.replies[0]).toContain(`Removed \`${PF_A}\``);

    const removeMissing = makeContext({ action: 'remove', player: PF_A });
    await command.execute(removeMissing.ctx);
    expect(removeMissing.replies[0]).toContain('is not on the whitelist');

    const clear = makeContext({ action: 'clear' });
    await command.execute(clear.ctx);
    expect(clear.replies[0]).toContain('no players to clear');
  });
});
