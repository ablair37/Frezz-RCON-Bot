import type { Interaction } from 'discord.js';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../config/index.js';
import { createInteractionHandler, MESSAGES as ROUTER_MESSAGES } from '../../router.js';
import { commands } from '../index.js';
import { CommandRegistry } from '../registry.js';
import {
  setDefaultModerationAuditSink,
  setDefaultModerationDeps,
  type ModerationManagerLike,
  type PunishmentRecorderLike,
} from './index.js';

/*
 * The moderation commands as production runs them: the default command list, the real router
 * (guild, role and per-server checks) and the default-deps hooks.
 */

const GUILD = '100000000000000001';
const EU_MOD = '100000000000000004';
const GLOBAL_KICKER = '100000000000000005';
const NOBODY = '100000000000000006';
const BOB = 'AABBCCDDEEFF0011';

const MODERATION_COMMANDS = ['ban', 'kick', 'kill', 'mute', 'rename', 'say', 'unban', 'unmute'];

const rcon = { host: 'h', port: 1, password: 'p', commandTimeoutMs: 1000 };
const config = {
  discord: {
    guildId: GUILD,
    roles: [
      {
        name: 'EU mod',
        ids: [EU_MOD],
        commands: MODERATION_COMMANDS,
        receiveMentions: false,
        servers: ['eu1'],
      },
      { name: 'Kicker', ids: [GLOBAL_KICKER], commands: ['kick'], receiveMentions: false },
    ],
  },
  servers: [
    { id: 'eu1', name: 'EU 1', rcon, logChannels: {} },
    { id: 'na1', name: 'NA 1', rcon, logChannels: {} },
  ],
} as unknown as AppConfig;

function wire() {
  const send = vi.fn<ModerationManagerLike['send']>(() => Promise.resolve(''));
  const getOnlinePlayers = vi.fn(() => [
    { playFabId: BOB, name: 'Bob', ping: null, team: null, joinedAt: new Date() },
  ]);
  const recordPunishment = vi.fn<PunishmentRecorderLike['recordPunishment']>(() =>
    Promise.resolve({ duplicate: false, adminActionRecorded: true, punishment: {} as never }),
  );
  setDefaultModerationDeps({
    manager: { getOnlinePlayers, send },
    punishments: {
      recordPunishment,
      registerExpectedEcho: () => ({ cancel: () => true, consumed: false }),
    },
  });
  setDefaultModerationAuditSink(() => undefined);
  return { send, getOnlinePlayers, recordPunishment };
}

afterEach(() => {
  setDefaultModerationDeps({});
  setDefaultModerationAuditSink(undefined);
});

function handler() {
  return createInteractionHandler({
    registry: new CommandRegistry(commands),
    config,
    logger: pino({ level: 'silent' }),
  });
}

function chatInput(commandName: string, roles: string[], values: Record<string, string | number>) {
  const fake = {
    id: 'i1',
    commandName,
    guildId: GUILD,
    user: { id: '300000000000000001', username: 'mod', globalName: 'Mod' },
    member: { roles },
    deferred: false,
    replied: false,
    options: {
      getString: (name: string) => {
        const value = values[name];
        return typeof value === 'string' ? value : null;
      },
      getInteger: (name: string) => {
        const value = values[name];
        return typeof value === 'number' ? value : null;
      },
    },
    isChatInputCommand: () => true,
    isAutocomplete: () => false,
    isMessageComponent: () => false,
    inGuild: () => true,
    reply: vi.fn<(payload: { content?: string }) => Promise<void>>(() => {
      fake.replied = true;
      return Promise.resolve();
    }),
    deferReply: vi.fn(() => {
      fake.deferred = true;
      return Promise.resolve();
    }),
    editReply: vi.fn<(payload: { content?: string }) => Promise<void>>(() => {
      fake.replied = true;
      return Promise.resolve();
    }),
  };
  return fake;
}

function autocomplete(commandName: string, roles: string[], server: string | null) {
  return {
    id: 'a1',
    commandName,
    guildId: GUILD,
    member: { roles },
    responded: false,
    options: {
      getString: () => server,
      getFocused: () => ({ name: 'player', value: 'bo' }),
    },
    isChatInputCommand: () => false,
    isAutocomplete: () => true,
    isMessageComponent: () => false,
    respond: vi.fn<(choices: unknown[]) => Promise<void>>(() => Promise.resolve()),
  };
}

describe('moderation commands in the default registry (#109)', () => {
  it('registers all eight moderation commands, each restricted and server-scoped', () => {
    const registry = new CommandRegistry(commands);
    for (const name of MODERATION_COMMANDS) {
      const command = registry.get(name);
      expect(command, name).toBeDefined();
      expect(command?.serverOption, name).toBe(true);
      expect(command?.access ?? 'restricted', name).toBe('restricted');
    }
  });
});

describe('moderation commands through the router', () => {
  it('runs /ban for a server-scoped moderator on their own server', async () => {
    const { send, recordPunishment } = wire();
    const interaction = chatInput('ban', [EU_MOD], { server: 'eu1', player: BOB, duration: 5 });
    await handler()(interaction as unknown as Interaction);
    expect(send).toHaveBeenCalledWith('eu1', `ban ${BOB} 5`, expect.anything());
    expect(recordPunishment).toHaveBeenCalledOnce();
    expect(interaction.editReply.mock.calls.at(-1)?.[0].content).toMatch(/^Done/);
  });

  it('refuses a server-scoped moderator on another server, before any RCON', async () => {
    const { send, getOnlinePlayers } = wire();
    for (const name of MODERATION_COMMANDS) {
      const interaction = chatInput(name, [EU_MOD], {
        server: 'na1',
        player: BOB,
        duration: 5,
        message: 'hi',
        name: 'New',
      });
      await handler()(interaction as unknown as Interaction);
      expect(interaction.reply, name).toHaveBeenCalledWith(
        expect.objectContaining({ content: ROUTER_MESSAGES.forbiddenServer }),
      );
      expect(interaction.deferReply, name).not.toHaveBeenCalled();
    }
    expect(send).not.toHaveBeenCalled();
    expect(getOnlinePlayers).not.toHaveBeenCalled();
  });

  it('refuses members without a moderation role', async () => {
    const { send } = wire();
    const interaction = chatInput('kick', [NOBODY], { server: 'eu1', player: BOB });
    await handler()(interaction as unknown as Interaction);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: ROUTER_MESSAGES.forbiddenServer }),
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('grants a role only the commands it lists', async () => {
    const { send } = wire();
    const kick = chatInput('kick', [GLOBAL_KICKER], { server: 'na1', player: BOB });
    await handler()(kick as unknown as Interaction);
    expect(send).toHaveBeenCalledWith('na1', `kick ${BOB}`, expect.anything());

    const ban = chatInput('ban', [GLOBAL_KICKER], { server: 'na1', player: BOB, duration: 5 });
    await handler()(ban as unknown as Interaction);
    expect(ban.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: ROUTER_MESSAGES.forbiddenServer }),
    );
    expect(send).toHaveBeenCalledOnce();
  });

  it('only suggests players from servers the moderator may act on', async () => {
    const { getOnlinePlayers } = wire();
    const any = autocomplete('ban', [EU_MOD], null);
    await handler()(any as unknown as Interaction);
    expect(getOnlinePlayers.mock.calls.map((call: unknown[]) => call[0])).toEqual(['eu1']);
    expect(any.respond).toHaveBeenCalledWith([{ name: `Bob (${BOB})`, value: BOB }]);

    getOnlinePlayers.mockClear();
    const other = autocomplete('ban', [EU_MOD], 'na1');
    await handler()(other as unknown as Interaction);
    expect(getOnlinePlayers).not.toHaveBeenCalled();
    expect(other.respond).toHaveBeenCalledWith([]);
  });
});
