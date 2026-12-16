import { EventEmitter } from 'node:events';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, ServerConfig } from '../../../config/index.js';
import {
  PunishmentService,
  type ModerationStore,
  type PersistedPunishment,
  type PersistPunishmentInput,
  type RecordPunishmentInput,
} from '../../../features/moderation/index.js';
import {
  RconDisconnectedError,
  RconTimeoutError,
  type PunishmentBroadcastEvent,
} from '../../../rcon/index.js';
import type { OnlinePlayer } from '../../../servers/index.js';
import type { AutocompleteContext, CommandContext, SlashCommand } from '../types.js';
import {
  createBanCommand,
  createKickCommand,
  createKillCommand,
  createMuteCommand,
  createRenameCommand,
  createSayCommand,
  createDiscordModerationAuditSink,
  createUnbanCommand,
  isModerationFailureResponse,
  sanitizeRconText,
  setDefaultModerationAuditSink,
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
      return () => undefined;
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
  it.each(['denied', 'throws'] as const)(
    'does not dispatch when the shared policy %s',
    async (failure) => {
      const h = harness();
      h.deps.checkLimits =
        failure === 'denied'
          ? () => Promise.resolve({ allowed: false, message: 'Limit reached' })
          : () => Promise.reject(new Error('policy unavailable'));
      await run(createBanCommand(h.deps), { player: BOB, duration: 60 });
      expect(h.sent).toEqual([]);
      expect(h.echoes).toEqual([]);
      expect(h.records).toEqual([]);
    },
  );

  it('shares one admission key with the saved record and uses the configured server actor', async () => {
    const h = harness();
    const check = vi
      .fn<NonNullable<ModerationDeps['checkLimits']>>()
      .mockResolvedValue({ allowed: true });
    h.deps.checkLimits = check;
    h.deps.getEchoAdmin = () => ({ source: 'console', name: 'Verified RCON' });
    await run(createBanCommand(h.deps), { player: BOB, duration: 60 });
    expect(check).toHaveBeenCalledOnce();
    expect(check.mock.calls[0]![0].idempotencyKey).toBeTruthy();
    expect(h.records[0]?.idempotencyKey).toBe(check.mock.calls[0]![0].idempotencyKey);
    expect(h.echoes[0]).toMatchObject({ admin: { source: 'console', name: 'Verified RCON' } });
    expect(h.records[0]?.admin).toMatchObject({ source: 'discord', discordId: ADMIN_ID });
  });

  it('refuses to dispatch when configured echo attribution is unavailable', async () => {
    const h = harness();
    h.deps.getEchoAdmin = () => {
      throw new Error('missing actor');
    };
    await run(createBanCommand(h.deps), { player: BOB, duration: 60 });
    expect(h.sent).toEqual([]);
    expect(h.records).toEqual([]);
  });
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

  it('replies even when the audit sink never settles', async () => {
    const h = harness();
    h.deps.auditSink = () => new Promise<void>(() => {});
    h.deps.auditTimeoutMs = 20;
    const c = context({ message: 'hi' });
    const outcome = await Promise.race([
      createSayCommand(h.deps)
        .execute(c.ctx)
        .then(() => 'finished'),
      new Promise((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(outcome).toBe('finished');
    expect(h.sent).toHaveLength(1);
    expect(lastText(c.replies)).toMatch(/^Done/);
    expect(lastText(c.replies)).toMatch(/audit log/);
  });

  it('says it was sent but warns when the audit sink fails', async () => {
    const h = harness();
    h.deps.auditSink = () => Promise.reject(new Error('Discord down'));
    const { replies } = await run(createSayCommand(h.deps), { message: 'hi' });
    expect(h.sent).toHaveLength(1);
    expect(lastText(replies)).toMatch(/^Done/);
    expect(lastText(replies)).toMatch(/could not be posted to the audit log/);
  });

  it('refuses to send when no audit sink is set up', async () => {
    const h = harness();
    delete h.deps.auditSink;
    const { replies } = await run(createSayCommand(h.deps), { message: 'hi' });
    expect(h.sent).toEqual([]);
    expect(lastText(replies)).toMatch(/audit log is not set up/);
  });

  it('does not audit or claim success when the server refuses', async () => {
    const h = harness({ reply: 'Unknown command' });
    const { replies } = await run(createSayCommand(h.deps), { message: 'hi' });
    expect(h.audits).toEqual([]);
    expect(lastText(replies)).toMatch(/refused/);
  });
});

/** Minimal in-memory `ModerationStore`, so the real `PunishmentService` runs without a database. */
class MemoryModerationStore implements ModerationStore {
  punishments: PersistedPunishment[] = [];
  private readonly reportable = new Set<string>();

  persistPunishment(input: PersistPunishmentInput) {
    const existing = this.punishments.find((p) => p.idempotencyKey === input.idempotencyKey);
    if (existing) return Promise.resolve({ inserted: false, punishment: existing });
    const stored: PersistedPunishment = { ...input, id: `id-${this.punishments.length + 1}` };
    this.punishments.push(stored);
    return Promise.resolve({ inserted: true, punishment: stored });
  }

  recordAdminAction(idempotencyKey: string): Promise<void> {
    this.reportable.add(idempotencyKey);
    return Promise.resolve();
  }

  claimReport(idempotencyKey: string): Promise<boolean> {
    return Promise.resolve(this.reportable.delete(idempotencyKey));
  }

  queryPunishments() {
    return Promise.resolve({ items: [...this.punishments], total: this.punishments.length });
  }
}

const ADMIN_PLAYFAB = 'A1B2C3D4E5F60718';

function realService(): { service: PunishmentService; store: MemoryModerationStore } {
  const store = new MemoryModerationStore();
  const service = new PunishmentService({
    store,
    identityResolver: {
      resolveAdmin: (query) =>
        query.discordId === ADMIN_ID || query.playFabId === ADMIN_PLAYFAB
          ? { discordId: ADMIN_ID, playFabId: ADMIN_PLAYFAB, name: 'Mod Joe' }
          : null,
    },
    webhooks: { sender: { send: () => Promise.resolve() } },
  });
  return { service, store };
}

/** A console ban of BOB by the same (linked) admin, as Mordhau broadcasts it. */
function consoleBan(): PunishmentBroadcastEvent {
  return {
    type: 'punishment',
    action: 'ban',
    adminName: 'Mod Joe',
    adminId: ADMIN_PLAYFAB,
    targetId: BOB,
    targetName: 'Bob',
    durationMinutes: 5,
    reason: '',
    raw: `Punishment: Admin Mod Joe (${ADMIN_PLAYFAB}) banned player ${BOB} (Duration: 5)`,
  };
}

function managerFor(send: ModerationManagerLike['send']): ModerationManagerLike {
  return { getOnlinePlayers: () => [online(BOB, 'Bob')], send };
}

describe('expected echo with the real PunishmentService', () => {
  it('cancels the echo when the server is not connected, so a later real ban is recorded', async () => {
    const { service, store } = realService();
    const manager = managerFor(() => Promise.reject(new RconDisconnectedError()));
    const { replies } = await run(createBanCommand({ manager, punishments: service }), {
      player: BOB,
      duration: 5,
    });
    expect(lastText(replies)).toMatch(/not connected/);
    expect(store.punishments).toHaveLength(0);

    const result = await service.handlePunishmentBroadcast('eu1', consoleBan());
    expect(result.suppressed).toBe(false);
    expect(store.punishments).toHaveLength(1);
  });

  it('cancels the echo when the server refuses the command', async () => {
    const { service, store } = realService();
    const manager = managerFor(() => Promise.resolve('Player not found'));
    await run(createBanCommand({ manager, punishments: service }), { player: BOB, duration: 5 });
    const result = await service.handlePunishmentBroadcast('eu1', consoleBan());
    expect(result.suppressed).toBe(false);
    expect(store.punishments).toHaveLength(1);
  });

  it('on a timeout records nothing itself, but a late broadcast is still recorded once', async () => {
    const { service, store } = realService();
    const manager = managerFor(() => Promise.reject(new RconTimeoutError('timed out')));
    const { replies } = await run(createBanCommand({ manager, punishments: service }), {
      player: BOB,
      duration: 5,
    });
    expect(lastText(replies)).toMatch(/did not answer in time/);
    expect(store.punishments).toHaveLength(0);
    const result = await service.handlePunishmentBroadcast('eu1', consoleBan());
    expect(result.suppressed).toBe(false);
    expect(store.punishments).toHaveLength(1);
  });

  it('cancels the echo when the connection drops mid-command, and says the outcome is unknown', async () => {
    const { service, store } = realService();
    const manager = managerFor(() => Promise.reject(new RconDisconnectedError('Socket closed')));
    const { replies } = await run(createBanCommand({ manager, punishments: service }), {
      player: BOB,
      duration: 5,
    });
    expect(lastText(replies)).toMatch(/lost the connection before answering/);
    const result = await service.handlePunishmentBroadcast('eu1', consoleBan());
    expect(result.suppressed).toBe(false);
    expect(store.punishments).toHaveLength(1);
  });

  it('suppresses the echo of a successful ban and records it once', async () => {
    const { service, store } = realService();
    const manager = managerFor(() => Promise.resolve(''));
    await run(createBanCommand({ manager, punishments: service }), { player: BOB, duration: 5 });
    expect(store.punishments).toHaveLength(1);
    const result = await service.handlePunishmentBroadcast('eu1', consoleBan());
    expect(result.suppressed).toBe(true);
    expect(store.punishments).toHaveLength(1);
  });
});

describe('unsupported online player ids', () => {
  const STEAM64 = '76561198000000001';

  it('refuses a SteamID64 player before sending any RCON command', async () => {
    const { service, store } = realService();
    const send = vi.fn(() => Promise.resolve(''));
    const manager: ModerationManagerLike = {
      getOnlinePlayers: () => [online(STEAM64, 'Steamy')],
      send,
    };
    for (const create of [
      createKickCommand,
      createBanCommand,
      createKillCommand,
      createRenameCommand,
    ]) {
      const { replies } = await run(create({ manager, punishments: service }), {
        player: STEAM64,
        duration: 5,
        name: 'New',
      });
      expect(lastText(replies)).toMatch(/PlayFab/);
    }
    expect(send).not.toHaveBeenCalled();
    expect(store.punishments).toHaveLength(0);
  });

  it('refuses a SteamID64 player picked by name too', async () => {
    const send = vi.fn(() => Promise.resolve(''));
    const h = harness();
    h.deps.manager = { getOnlinePlayers: () => [online(STEAM64, 'Steamy')], send };
    const { replies } = await run(createKickCommand(h.deps), { player: 'Steamy' });
    expect(lastText(replies)).toMatch(/PlayFab/);
    expect(send).not.toHaveBeenCalled();
    expect(h.echoes).toEqual([]);
  });
});

describe('moderation audit sink wiring', () => {
  afterEach(() => {
    setDefaultModerationAuditSink(undefined);
  });

  it('uses the default audit sink when the command was created without one', async () => {
    const h = harness();
    delete h.deps.auditSink;
    const audits: ModerationAuditEntry[] = [];
    setDefaultModerationAuditSink((entry) => {
      audits.push(entry);
    });
    const { replies } = await run(createSayCommand(h.deps), { message: 'hi' });
    expect(h.sent).toHaveLength(1);
    expect(audits).toHaveLength(1);
    expect(lastText(replies)).toBe('Done: said on EU 1: hi');
  });

  it('posts /say audits to the server audit channel without pings', async () => {
    const post = vi.fn<(route: string, options: { body: unknown }) => Promise<unknown>>(() =>
      Promise.resolve({}),
    );
    const sink = createDiscordModerationAuditSink({ post });
    await sink({
      action: 'say',
      serverId: 'eu1',
      serverName: 'EU 1',
      channelId: '555555555555555555',
      adminDiscordId: ADMIN_ID,
      adminName: 'Mod *Joe*',
      text: 'hi @everyone',
      date: new Date('2026-12-15T00:00:00Z'),
    });
    expect(post).toHaveBeenCalledOnce();
    const [route, options] = post.mock.calls[0]!;
    expect(route).toBe('/channels/555555555555555555/messages');
    const body = options.body as { content: string; allowed_mentions: unknown };
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content).toContain('/say');
    expect(body.content).toContain('EU 1');
    expect(body.content).toContain(ADMIN_ID);
    expect(body.content).toContain('Mod \\*Joe\\*');
    expect(body.content).not.toContain('@everyone');
  });

  it('fails (so /say warns) when the server has no audit channel', async () => {
    const post = vi.fn(() => Promise.resolve({}));
    const sink = createDiscordModerationAuditSink({ post });
    await expect(
      sink({
        action: 'say',
        serverId: 'eu1',
        serverName: 'EU 1',
        channelId: null,
        adminDiscordId: ADMIN_ID,
        adminName: 'Mod Joe',
        text: 'hi',
        date: new Date(),
      }),
    ).rejects.toThrow(/No audit channel/);
    expect(post).not.toHaveBeenCalled();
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
