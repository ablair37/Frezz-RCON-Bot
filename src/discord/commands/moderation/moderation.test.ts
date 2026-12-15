import { EventEmitter } from 'node:events';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig, ServerConfig } from '../../../config/index.js';
import type { RecordPunishmentInput } from '../../../features/moderation/index.js';
import type { OnlinePlayer } from '../../../servers/index.js';
import type { AutocompleteContext, CommandContext, SlashCommand } from '../types.js';
import {
  createBanCommand,
  createKickCommand,
  createKillCommand,
  createMuteCommand,
  createRenameCommand,
  createSayCommand,
  createUnbanCommand,
  isModerationFailureResponse,
  sanitizeRconText,
  type ModerationAuditEntry,
  type ModerationDeps,
  type ModerationManagerLike,
  type PunishmentRecorderLike,
} from './index.js';

const BOB = 'AABBCCDDEEFF0011';
const BOBBY = 'AABBCCDDEEFF0022';
const ALICE = '1122334455667788';
const OFFLINE = '99887766554433AA';
const ADMIN_ID = '123456789012345678';

const server = {
  id: 'eu1',
  name: 'EU 1',
  rcon: { host: 'h', port: 1, commandTimeoutMs: 1000, password: 'p' },
  logChannels: { audit: '555555555555555555' },
} as unknown as ServerConfig;

function online(id: string, name: string): OnlinePlayer {
  return { playFabId: id, name, ping: null, team: null, joinedAt: new Date() };
}

interface Harness {
  deps: ModerationDeps;
  sent: { serverId: string; command: string }[];
  records: RecordPunishmentInput[];
  echoes: unknown[];
  audits: ModerationAuditEntry[];
}

function harness(
  opts: {
    reply?: string | ((command: string) => string | Promise<string>);
    recordFails?: boolean;
  } = {},
): Harness {
  const sent: Harness['sent'] = [];
  const records: RecordPunishmentInput[] = [];
  const echoes: unknown[] = [];
  const audits: ModerationAuditEntry[] = [];
  const manager: ModerationManagerLike = {
    getOnlinePlayers: () => [online(BOB, 'Bob'), online(BOBBY, 'Bobby'), online(ALICE, 'Alice')],
    send: (serverId, command) => {
      sent.push({ serverId, command });
      const reply = opts.reply ?? '';
      return Promise.resolve(typeof reply === 'function' ? reply(command) : reply);
    },
  };
  const punishments: PunishmentRecorderLike = {
    recordPunishment: (input) => {
      if (opts.recordFails) return Promise.reject(new Error('db down'));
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
  return {
    deps: {
      manager,
      punishments,
      auditSink: (entry) => {
        audits.push(entry);
      },
      now: () => new Date('2026-12-15T00:00:00Z'),
    },
    sent,
    records,
    echoes,
    audits,
  };
}

type Click = 'yes' | 'no' | { pick: string } | null;

function context(
  values: Record<string, string | number | undefined>,
  click: Click = null,
): { ctx: CommandContext; replies: unknown[]; prompts: unknown[] } {
  const replies: unknown[] = [];
  const prompts: unknown[] = [];
  const interaction = {
    user: { id: ADMIN_ID, username: 'modjoe', globalName: 'Mod Joe' },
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
    editReply: (payload: { components?: unknown[] }) => {
      prompts.push(payload);
      const rows = JSON.parse(JSON.stringify(payload.components ?? [])) as {
        components: { custom_id: string }[];
      }[];
      const customId = rows[0]?.components[0]?.custom_id ?? '';
      const nonce = customId.split(':')[1] ?? '';
      const collector = new EventEmitter() as EventEmitter & { stop: () => void };
      collector.stop = () => {
        collector.emit('end');
      };
      setImmediate(() => {
        if (click === null) {
          collector.emit('end');
          return;
        }
        const suffix = typeof click === 'string' ? click : 'pick';
        collector.emit('collect', {
          customId: `prompt:${nonce}:${suffix}`,
          user: { id: ADMIN_ID },
          values: typeof click === 'object' ? [click.pick] : undefined,
          reply: () => Promise.resolve(),
          update: () => Promise.resolve(),
        });
      });
      return Promise.resolve({ createMessageComponentCollector: () => collector });
    },
  };
  const ctx = {
    interaction,
    config: { servers: [server] } as unknown as AppConfig,
    logger: pino({ level: 'silent' }),
    server,
    reply: (payload: unknown) => {
      replies.push(payload);
      return Promise.resolve();
    },
  } as unknown as CommandContext;
  return { ctx, replies, prompts };
}

function lastText(replies: unknown[]): string {
  const last = replies.at(-1);
  if (typeof last === 'string') return last;
  return (last as { content?: string } | undefined)?.content ?? '';
}

async function run(
  command: SlashCommand,
  values: Record<string, string | number | undefined>,
  click: Click = null,
) {
  const c = context(values, click);
  await command.execute(c.ctx);
  return c;
}

describe('/ban', () => {
  it('bans an exact match, checks the reply, records it and registers the echo', async () => {
    const h = harness({ reply: 'Banned player' });
    const { replies } = await run(createBanCommand(h.deps), {
      player: BOB,
      duration: 1440,
      reason: 'teamkilling',
    });
    expect(h.sent).toEqual([{ serverId: 'eu1', command: `ban ${BOB} 1440 teamkilling` }]);
    expect(h.echoes).toHaveLength(1);
    expect(h.records[0]).toMatchObject({
      playerId: BOB,
      playerName: 'Bob',
      serverId: 'eu1',
      serverName: 'EU 1',
      type: 'ban',
      durationMinutes: 1440,
      reason: 'teamkilling',
      admin: { source: 'discord', discordId: ADMIN_ID, name: 'Mod Joe' },
    });
    expect(lastText(replies)).toContain('banned Bob');
    expect(lastText(replies)).toContain('for 1d');
  });

  it('omits a missing reason everywhere instead of writing "null"', async () => {
    const h = harness();
    const { replies } = await run(createBanCommand(h.deps), { player: BOB, duration: 0 });
    expect(h.sent[0]?.command).toBe(`ban ${BOB} 0`);
    expect(h.records[0]).not.toHaveProperty('reason');
    expect(lastText(replies)).toContain('permanently');
    expect(lastText(replies)).not.toMatch(/null|undefined/);
  });

  it('rejects negative or oversized durations before doing anything', async () => {
    const h = harness();
    const { replies } = await run(createBanCommand(h.deps), { player: BOB, duration: -5 });
    expect(h.sent).toEqual([]);
    expect(lastText(replies)).toMatch(/Duration/);
  });

  it('bans an offline player by full PlayFab id', async () => {
    const h = harness();
    await run(createBanCommand(h.deps), { player: OFFLINE.toLowerCase(), duration: 60 });
    expect(h.sent[0]?.command).toBe(`ban ${OFFLINE} 60`);
    expect(h.records[0]?.playerId).toBe(OFFLINE);
  });

  it('asks before acting on a fuzzy match, and acts on yes', async () => {
    const h = harness();
    const { prompts } = await run(createBanCommand(h.deps), { player: 'ali', duration: 5 }, 'yes');
    expect(prompts).toHaveLength(1);
    expect(h.sent[0]?.command).toBe(`ban ${ALICE} 5`);
  });

  it('does nothing when the fuzzy match is declined or times out', async () => {
    const h = harness();
    const declined = await run(createBanCommand(h.deps), { player: 'ali', duration: 5 }, 'no');
    expect(lastText(declined.replies)).toMatch(/Cancelled/);
    const timedOut = await run(createBanCommand(h.deps), { player: 'ali', duration: 5 }, null);
    expect(lastText(timedOut.replies)).toMatch(/Timed out/);
    expect(h.sent).toEqual([]);
    expect(h.records).toEqual([]);
  });

  it('asks which player when several match', async () => {
    const h = harness();
    await run(createBanCommand(h.deps), { player: 'bo', duration: 5 }, { pick: BOBBY });
    expect(h.sent[0]?.command).toBe(`ban ${BOBBY} 5`);
  });

  it('reports a refused RCON reply and records nothing', async () => {
    const h = harness({ reply: 'Player not found' });
    const { replies } = await run(createBanCommand(h.deps), { player: BOB, duration: 5 });
    expect(h.records).toEqual([]);
    expect(lastText(replies)).toMatch(/refused it: Player not found/);
  });

  it('reports a disconnected server and records nothing', async () => {
    const h = harness();
    h.deps.manager = {
      ...h.deps.manager!,
      send: () => Promise.reject(new Error('Server "eu1" is not started')),
    };
    const { replies } = await run(createBanCommand(h.deps), { player: BOB, duration: 5 });
    expect(h.records).toEqual([]);
    expect(lastText(replies)).toMatch(/not connected/);
  });

  it('still reports success but warns when recording fails', async () => {
    const h = harness({ recordFails: true });
    const { replies } = await run(createBanCommand(h.deps), { player: BOB, duration: 5 });
    expect(h.sent).toHaveLength(1);
    expect(lastText(replies)).toMatch(/could not be saved/);
  });

  it('strips newlines and control characters from the reason', async () => {
    const h = harness();
    await run(createBanCommand(h.deps), { player: BOB, duration: 5, reason: 'a\nb\0c\tquit' });
    expect(h.sent[0]?.command).toBe(`ban ${BOB} 5 a b c quit`);
  });

  it('replies when moderation is not wired up', async () => {
    const { replies } = await run(createBanCommand({}), { player: BOB, duration: 5 });
    expect(lastText(replies)).toMatch(/not set up/);
  });
});

describe('other targeted commands', () => {
  it('/kick refuses offline ids and kicks online players', async () => {
    const h = harness();
    const offline = await run(createKickCommand(h.deps), { player: OFFLINE });
    expect(lastText(offline.replies)).toMatch(/not online/);
    await run(createKickCommand(h.deps), { player: BOB, reason: 'afk' });
    expect(h.sent.map((s) => s.command)).toEqual([`kick ${BOB} afk`]);
    expect(h.records[0]?.type).toBe('kick');
  });

  it('/mute sends the duration and records it', async () => {
    const h = harness();
    await run(createMuteCommand(h.deps), { player: BOB, duration: 30 });
    expect(h.sent[0]?.command).toBe(`mute ${BOB} 30`);
    expect(h.records[0]).toMatchObject({ type: 'mute', durationMinutes: 30 });
  });

  it('/unban works by id', async () => {
    const h = harness();
    await run(createUnbanCommand(h.deps), { player: OFFLINE });
    expect(h.sent[0]?.command).toBe(`unban ${OFFLINE}`);
    expect(h.records[0]?.type).toBe('unban');
  });

  it('/kill uses killplayer, is audited, and registers no echo', async () => {
    const h = harness();
    await run(createKillCommand(h.deps), { player: BOB });
    expect(h.sent[0]?.command).toBe(`killplayer ${BOB}`);
    expect(h.records[0]?.type).toBe('kill');
    expect(h.echoes).toEqual([]);
  });

  it('/rename sends the new name and records it', async () => {
    const h = harness();
    const { replies } = await run(createRenameCommand(h.deps), { player: BOB, name: 'New Name' });
    expect(h.sent[0]?.command).toBe(`renameplayer ${BOB} New Name`);
    expect(h.records[0]).toMatchObject({ type: 'rename', reason: 'Renamed to New Name' });
    expect(lastText(replies)).toContain('New Name');
  });

  it('/rename rejects an empty name', async () => {
    const h = harness();
    const { replies } = await run(createRenameCommand(h.deps), { player: BOB, name: ' \n ' });
    expect(h.sent).toEqual([]);
    expect(lastText(replies)).toMatch(/cannot be empty/);
  });
});

describe('/say', () => {
  it('says as the admin and posts an audit entry', async () => {
    const h = harness();
    const { replies } = await run(createSayCommand(h.deps), { message: 'restart in 5' });
    expect(h.sent[0]?.command).toBe('say Mod Joe: restart in 5');
    expect(h.audits[0]).toMatchObject({
      action: 'say',
      serverId: 'eu1',
      channelId: '555555555555555555',
      adminDiscordId: ADMIN_ID,
      text: 'restart in 5',
    });
    expect(lastText(replies)).toMatch(/Done/);
  });

  it('does not audit or claim success when the server refuses', async () => {
    const h = harness({ reply: 'Unknown command' });
    const { replies } = await run(createSayCommand(h.deps), { message: 'hi' });
    expect(h.audits).toEqual([]);
    expect(lastText(replies)).toMatch(/refused/);
  });
});

describe('autocomplete', () => {
  it('suggests online players from the allowed servers only', async () => {
    const h = harness();
    const getOnlinePlayers = vi.fn(() => [online(BOB, 'Bob')]);
    h.deps.manager = { ...h.deps.manager!, getOnlinePlayers };
    const command = createBanCommand(h.deps);
    const choices = await command.autocomplete!({
      interaction: { options: { getFocused: () => ({ name: 'player', value: 'bo' }) } },
      servers: [server],
    } as unknown as AutocompleteContext);
    expect(choices).toEqual([{ name: `Bob (${BOB})`, value: BOB }]);
    expect(getOnlinePlayers).toHaveBeenCalledWith('eu1');
  });
});

describe('helpers', () => {
  it('detects failure replies', () => {
    expect(isModerationFailureResponse('')).toBe(false);
    expect(isModerationFailureResponse('Banned AABB')).toBe(false);
    expect(isModerationFailureResponse('Player not found')).toBe(true);
    expect(isModerationFailureResponse('Unknown command')).toBe(true);
  });

  it('sanitizes RCON text', () => {
    expect(sanitizeRconText('  a\r\nb  ', 10)).toBe('a b');
    expect(sanitizeRconText(null, 10)).toBe('');
    expect(sanitizeRconText('abcdef', 3)).toBe('abc');
  });
});
