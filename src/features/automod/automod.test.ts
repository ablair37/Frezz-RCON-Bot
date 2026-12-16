import { EventEmitter } from 'node:events';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import {
  PunishmentService,
  type ModerationStore,
  type PersistPunishmentInput,
  type PersistPunishmentResult,
  type PersistedPunishment,
  type RecordPunishmentInput,
} from '../moderation/index.js';
import { RconDisconnectedError, RconTimeoutError, parseBroadcast } from '../../rcon/index.js';
import type { PunishmentBroadcastEvent } from '../../rcon/index.js';
import { PLAYFAB_ID_B, PUNISHMENT_FIXTURES } from '../../rcon/fixtures/mordhau-lines.js';
import type { ServerManagerEvents } from '../../servers/index.js';
import { resolveStep, type LadderStep } from './ladder.js';
import { compileWordList, findBannedWords, foldText } from './matcher.js';
import {
  AutoModService,
  type ApplyGlobalResult,
  type AutoModAlert,
  type AutoModConfig,
  type AutoModManager,
  type AutoModPunishments,
} from './service.js';
import type { InfractionStore, NewInfraction, WordListStore } from './store.js';

const PF = 'AABBCCDDEEFF0011';
const ADMIN_PF = '1122334455667788';
const NOW = Date.parse('2026-12-15T12:00:00Z');

describe('matcher', () => {
  const list = compileWordList(['fuck*', 'ass', 'shit', '  ', 'Bad Word']);

  it('catches case, accents, leetspeak, separators and stretched letters', () => {
    expect(findBannedWords('FUCK off', list)).toEqual(['fuck*']);
    expect(findBannedWords('this is 5h1t', list)).toEqual(['shit']);
    expect(findBannedWords('f.u.c.k you', list)).toEqual(['fuck*']);
    expect(findBannedWords('s h i t', list)).toEqual(['shit']);
    expect(findBannedWords('fuuuuuck', list)).toEqual(['fuck*']);
    expect(findBannedWords('asssss', list)).toEqual(['ass']);
    expect(findBannedWords('ŝhít', list)).toEqual(['shit']);
    expect(findBannedWords('fucking hell', list)).toEqual(['fuck*']);
    expect(findBannedWords('a badword here', list)).toEqual(['Bad Word']);
  });

  it('does not flag innocent words that contain or resemble an entry', () => {
    expect(findBannedWords('first class assassin, pass the glass', list)).toEqual([]);
    expect(findBannedWords('as far as I know', list)).toEqual([]);
    expect(findBannedWords('shitake', compileWordList(['shit']))).toEqual([]);
  });

  it('does not drop repeated letters of a wildcard stem (ass* vs ask)', () => {
    const wild = compileWordList(['ass*', 'piss*', 'boob*']);
    expect(findBannedWords('can I ask you something aside', wild)).toEqual([]);
    expect(findBannedWords('an asinine idea', wild)).toEqual([]);
    expect(findBannedWords('pistol and piston', wild)).toEqual([]);
    expect(findBannedWords('a bobcat', wild)).toEqual([]);
    expect(findBannedWords('asshole', wild)).toEqual(['ass*']);
    expect(findBannedWords('aaassssshole', wild)).toEqual(['ass*']);
    expect(findBannedWords('pisssed off', wild)).toEqual(['piss*']);
    expect(findBannedWords('boooobies', wild)).toEqual(['boob*']);
    expect(findBannedWords('as', compileWordList(['ass']))).toEqual([]);
  });

  it('matches multi-word entries in normally spaced text', () => {
    const phrases = compileWordList(['Bad Word', 'kill your*']);
    expect(findBannedWords('such a bad word', phrases)).toEqual(['Bad Word']);
    expect(findBannedWords('BAD   w0rd!', phrases)).toEqual(['Bad Word']);
    expect(findBannedWords('a badword here', phrases)).toEqual(['Bad Word']);
    expect(findBannedWords('go kill yourself', phrases)).toEqual(['kill your*']);
    expect(findBannedWords('bad words', phrases)).toEqual([]);
    expect(findBannedWords('word bad', phrases)).toEqual([]);
  });

  it('treats ! as punctuation at word edges and between words', () => {
    const words = compileWordList(['shit', 'ass']);
    expect(findBannedWords('you shit!', words)).toEqual(['shit']);
    expect(findBannedWords('ass!', words)).toEqual(['ass']);
    expect(findBannedWords('!!ass!!', words)).toEqual(['ass']);
    expect(findBannedWords('sh!t', words)).toEqual(['shit']);
    expect(findBannedWords('$hit and @ss', words)).toEqual(['shit', 'ass']);
    expect(foldText('hello!world')).toBe('hello world');
    expect(findBannedWords('hello!world', compileWordList(['helloiworld']))).toEqual([
      'helloiworld',
    ]);
    expect(findBannedWords('call 455 now', words)).toEqual([]);
  });

  it('finds spaced-out words next to single-letter words like I and a', () => {
    const words = compileWordList(['shit', 'ass']);
    expect(findBannedWords('I s h i t you not', words)).toEqual(['shit']);
    expect(findBannedWords('s h i t a', words)).toEqual(['shit']);
    expect(findBannedWords('i a a s s', words)).toEqual(['ass']);
    expect(findBannedWords('c l a s s', words)).toEqual([]);
  });

  it('returns each entry once and nothing for an empty list', () => {
    expect(findBannedWords('shit shit 5hit', list)).toEqual(['shit']);
    expect(findBannedWords('shit', [])).toEqual([]);
    expect(foldText('H3LL0, w0rld')).toBe('hello  world');
  });
});

describe('resolveStep', () => {
  const ladder: LadderStep[] = [
    { at: 1, action: 'message', message: 'Watch it.' },
    { at: 3, action: 'mute', durationMinutes: 10 },
    { at: 5, action: 'kick' },
    { at: 8, action: 'ban', durationMinutes: 1440 },
  ];

  it('picks the highest step reached', () => {
    expect(resolveStep(ladder, 0, false)).toBeNull();
    expect(resolveStep(ladder, 1, false)).toMatchObject({
      action: 'message',
      message: 'Watch it.',
    });
    expect(resolveStep(ladder, 2, false)).toMatchObject({ action: 'message' });
    expect(resolveStep(ladder, 4, false)).toEqual({ action: 'mute', at: 3, durationMinutes: 10 });
    expect(resolveStep(ladder, 6, false)).toEqual({ action: 'kick', at: 5 });
    expect(resolveStep(ladder, 20, false)).toEqual({ action: 'ban', at: 8, durationMinutes: 1440 });
    expect(resolveStep([], 5, false)).toBeNull();
  });

  it('scales past the last step only with infinite scaling, capped at a year', () => {
    expect(resolveStep(ladder, 16, true)).toMatchObject({ durationMinutes: 2880 });
    expect(resolveStep(ladder, 8000, true)).toMatchObject({ durationMinutes: 525_600 });
    expect(resolveStep([{ at: 2, action: 'ban', durationMinutes: 0 }], 10, true)).toMatchObject({
      durationMinutes: 0,
    });
    expect(resolveStep([{ at: 1, action: 'kick' }], 9, true)).toEqual({ action: 'kick', at: 1 });
  });
});

class MemoryInfractions implements InfractionStore {
  rows: NewInfraction[] = [];
  failCount = false;
  record(infraction: NewInfraction): Promise<void> {
    this.rows.push(infraction);
    return Promise.resolve();
  }
  countActive(playFabId: string, now: Date): Promise<number> {
    if (this.failCount) return Promise.reject(new Error('db down'));
    return Promise.resolve(
      this.rows.filter((r) => r.playFabId === playFabId && r.expiresAt > now).length,
    );
  }
}

class MemoryWords implements WordListStore {
  words = new Set<string>(['badword']);
  failList = false;
  list(): Promise<string[]> {
    if (this.failList) return Promise.reject(new Error('db down'));
    return Promise.resolve([...this.words]);
  }
  add(word: string): Promise<boolean> {
    const had = this.words.has(word);
    this.words.add(word);
    return Promise.resolve(!had);
  }
  remove(word: string): Promise<boolean> {
    return Promise.resolve(this.words.delete(word));
  }
}

const config: AutoModConfig = {
  automod: {
    adminsBypass: true,
    infiniteDurationScaling: false,
    infractionDecayDays: 30,
    thresholds: [
      { at: 1, action: 'message', message: 'Watch your language.' },
      { at: 2, action: 'mute', durationMinutes: 10 },
      { at: 3, action: 'kick' },
      { at: 4, action: 'globalban', durationMinutes: 60 },
    ],
  },
  servers: [
    { id: 'eu1', name: 'EU 1', automod: true, logChannels: { automod: '777777777777777777' } },
    { id: 'eu2', name: 'EU 2', automod: false },
  ],
};

function setup(
  opts: {
    reply?: string;
    sendError?: Error;
    applyGlobal?: boolean;
    globalResult?: ApplyGlobalResult;
    now?: () => number;
    isLiveAdmin?: (serverId: string, playFabId: string) => boolean | null;
    punishments?: AutoModPunishments;
    config?: AutoModConfig;
  } = {},
) {
  const emitter = new EventEmitter<ServerManagerEvents>();
  const sent: { serverId: string; command: string }[] = [];
  const records: RecordPunishmentInput[] = [];
  const echoes: unknown[] = [];
  const alerts: AutoModAlert[] = [];
  const globals: unknown[] = [];
  const infractions = new MemoryInfractions();
  const words = new MemoryWords();
  const manager = Object.assign(emitter, {
    isLiveAdmin: opts.isLiveAdmin ?? ((_serverId: string, id: string) => id === ADMIN_PF),
    send: (serverId: string, command: string) => {
      sent.push({ serverId, command });
      if (opts.sendError) return Promise.reject(opts.sendError);
      const ack = command.startsWith('say ') ? '' : 'Command processed successfully.';
      return Promise.resolve(opts.reply ?? ack);
    },
  }) as unknown as AutoModManager;
  const service = new AutoModService({
    config: opts.config ?? config,
    manager,
    words,
    infractions,
    punishments: opts.punishments ?? {
      recordPunishment: (input) => {
        records.push(input);
        return Promise.resolve({
          duplicate: false,
          adminActionRecorded: true,
          punishment: {} as never,
        });
      },
      registerExpectedEcho: (input) => {
        echoes.push(input);
        return () => true;
      },
    },
    ...(opts.applyGlobal
      ? {
          applyGlobal: (input) => {
            globals.push(input);
            return Promise.resolve(
              opts.globalResult ?? { succeeded: 2, failed: 0, skipped: 0, recorded: true },
            );
          },
        }
      : {}),
    alertSink: (alert) => {
      alerts.push(alert);
    },
    logger: pino({ level: 'silent' }),
    now: opts.now ?? (() => NOW),
  });
  const chat = (message: string, playFabId = PF, serverId = 'eu1') =>
    emitter.emit('chat', {
      serverId,
      serverName: serverId,
      event: {
        type: 'chat',
        playFabId,
        name: 'Bob',
        channel: 'ALL',
        message,
        raw: '',
      } as never,
    });
  const login = (name: string, playFabId = PF) =>
    emitter.emit('login', {
      serverId: 'eu1',
      serverName: 'EU 1',
      event: { type: 'login', action: 'in', playFabId, name, timestamp: null, raw: '' },
      player: { playFabId, name, ping: null, team: null, joinedAt: new Date(NOW) },
    });
  return {
    service,
    emitter,
    sent,
    records,
    echoes,
    alerts,
    globals,
    infractions,
    words,
    chat,
    login,
  };
}

class MemoryModerationStore implements ModerationStore {
  punishments: PersistedPunishment[] = [];
  persistPunishment(input: PersistPunishmentInput): Promise<PersistPunishmentResult> {
    const existing = this.punishments.find((p) => p.idempotencyKey === input.idempotencyKey);
    if (existing) return Promise.resolve({ inserted: false, punishment: existing });
    const punishment: PersistedPunishment = { ...input, id: `p${this.punishments.length + 1}` };
    this.punishments.push(punishment);
    return Promise.resolve({ inserted: true, punishment });
  }
  recordAdminAction(): Promise<void> {
    return Promise.resolve();
  }
  claimReport(): Promise<boolean> {
    return Promise.resolve(false);
  }
  queryPunishments(): Promise<{ items: PersistedPunishment[]; total: number }> {
    return Promise.resolve({ items: [], total: 0 });
  }
}

function realPunishments() {
  const store = new MemoryModerationStore();
  const punishments = new PunishmentService({
    store,
    clock: { now: () => NOW },
    logger: { warn: () => undefined, error: () => undefined },
  });
  return { store, punishments };
}

function rconKickBroadcast(): PunishmentBroadcastEvent {
  const event = parseBroadcast(PUNISHMENT_FIXTURES.rconAdmin);
  if (event.type !== 'punishment') throw new Error('fixture did not parse as a punishment');
  return event;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('AutoModService', () => {
  it('rejects parsed Steam64 identities before infractions, echo registration or RCON', async () => {
    const t = setup();
    await t.service.start();
    const id = '76561198000000000';
    const event = parseBroadcast(`Login: badword (${id}) logged in`);
    if (event.type !== 'login') throw new Error('Expected parsed login');
    t.emitter.emit('login', {
      serverId: 'eu1',
      serverName: 'EU 1',
      event,
      player: { playFabId: id, name: 'badword', ping: null, team: null, joinedAt: new Date(NOW) },
    });
    t.chat('badword', id);
    await t.service.flush();
    expect(t.infractions.rows).toEqual([]);
    expect(t.sent).toEqual([]);
    expect(t.echoes).toEqual([]);
    expect(t.records).toEqual([]);
    await t.service.stop();
  });

  it('keeps the latest edits when an older refresh completes last', async () => {
    const t = setup();
    await t.service.start();
    const older = deferred<string[]>();
    t.words.list = () => older.promise;
    const first = t.service.addWord('alpha');
    await Promise.resolve();
    t.words.list = () => Promise.resolve([...t.words.words]);
    await t.service.addWord('bravo');
    await t.service.removeWord('badword');
    older.resolve(['badword', 'alpha']);
    await first;
    expect(t.service.check('alpha bravo badword')).toEqual(['alpha', 'bravo']);
  });

  it('does not publish a stale startup snapshot after stop and restart', async () => {
    const t = setup();
    const older = deferred<string[]>();
    t.words.list = () => older.promise;
    const first = t.service.start();
    await t.service.stop();
    t.words.list = () => Promise.resolve(['newword']);
    await t.service.start();
    older.resolve(['badword']);
    await first;
    expect(t.service.check('newword badword')).toEqual(['newword']);
    expect(t.emitter.listenerCount('chat')).toBe(1);
  });

  it('reports saved edits whose live refresh failed and retains the last good filter', async () => {
    const t = setup();
    await t.service.start();
    t.words.failList = true;
    await expect(t.service.addWord('newword')).rejects.toThrow('change was saved');
    expect(t.words.words.has('newword')).toBe(true);
    await expect(t.service.removeWord('badword')).rejects.toThrow('change was saved');
    expect(t.words.words.has('badword')).toBe(false);
    expect(t.service.check('badword newword')).toEqual(['badword']);
    t.words.failList = false;
    expect(await t.service.addWord('newword')).toBe(false);
    expect(t.service.check('badword newword')).toEqual(['newword']);
  });

  it('does not publish an older snapshot when the newer refresh fails', async () => {
    const t = setup();
    await t.service.start();
    const older = deferred<string[]>();
    t.words.list = () => older.promise;
    const first = t.service.reloadWords();
    t.words.list = () => Promise.reject(new Error('db unavailable'));
    expect(await t.service.reloadWords()).toBe(false);
    older.resolve(['outdated']);
    expect(await first).toBe(false);
    expect(t.service.check('badword outdated')).toEqual(['badword']);
  });

  it.each(['message', 'kick', 'ban'] as const)(
    'removes RCON delimiters from %s text',
    async (action) => {
      const t = setup({
        config: {
          ...config,
          automod: {
            ...config.automod,
            thresholds: [
              { at: 1, action, message: 'Watch;quit|say "hi"\\next', durationMinutes: 5 },
            ],
          },
        },
      });
      await t.service.start();
      t.emitter.emit('chat', {
        serverId: 'eu1',
        serverName: 'EU 1',
        event: {
          type: 'chat',
          playFabId: PF,
          name: 'Bob;quit|"x"\\y',
          message: 'badword',
          channel: 'ALL',
          raw: '',
        },
      });
      await t.service.flush();
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]!.command).not.toMatch(/[;|"\\]/);
      expect(t.sent[0]!.command).toContain('Watch quit say hi next');
      if (action === 'message') expect(t.sent[0]!.command).toContain('Bob quit x y');
      await t.service.stop();
    },
  );

  it('escalates through the ladder as infractions add up', async () => {
    const t = setup();
    await t.service.start();
    for (let i = 0; i < 4; i += 1) t.chat('you badword');
    await t.service.flush();

    expect(t.sent.map((s) => s.command)).toEqual([
      'say AutoMod: Bob, Watch your language.',
      `mute ${PF} 10`,
      `kick ${PF} AutoMod: language`,
      `ban ${PF} 60 AutoMod: language`,
    ]);
    expect(t.records.map((r) => [r.type, r.durationMinutes])).toEqual([
      ['mute', 10],
      ['kick', undefined],
      ['ban', 60],
    ]);
    expect(t.records[0]?.admin).toEqual({ source: 'automod', name: 'AutoMod' });
    expect(t.echoes).toHaveLength(3);
    expect(t.infractions.rows.map((r) => r.actionTaken)).toEqual([
      'message',
      'mute',
      'kick',
      'globalban',
    ]);
    expect(t.alerts.map((a) => [a.count, a.action, a.outcome])).toEqual([
      [1, 'message', 'applied'],
      [2, 'mute', 'applied'],
      [3, 'kick', 'applied'],
      [4, 'globalban', 'applied'],
    ]);
    expect(t.alerts[0]).toMatchObject({
      kind: 'chat',
      channelId: '777777777777777777',
      matchedWords: ['badword'],
      text: 'you badword',
    });
  });

  it('uses the global service for global steps when available', async () => {
    const t = setup({ applyGlobal: true });
    await t.service.start();
    for (let i = 0; i < 4; i += 1) t.chat('badword');
    await t.service.flush();
    expect(t.globals).toEqual([
      expect.objectContaining({ type: 'globalban', playFabId: PF, durationMinutes: 60 }),
    ]);
    expect(t.sent.some((s) => s.command.startsWith('ban '))).toBe(false);
  });

  it('lets infractions decay', async () => {
    let now = NOW;
    const t = setup({ now: () => now });
    await t.service.start();
    t.chat('badword');
    await t.service.flush();
    now += 31 * 86_400_000;
    t.chat('badword');
    await t.service.flush();
    expect(t.alerts.map((a) => a.count)).toEqual([1, 1]);
  });

  it('skips live admins when adminsBypass is on, and clean messages', async () => {
    const t = setup();
    await t.service.start();
    t.chat('badword', ADMIN_PF);
    t.chat('hello there');
    await t.service.flush();
    expect(t.sent).toEqual([]);
    expect(t.infractions.rows).toEqual([]);
  });

  it('does nothing on servers with automod off', async () => {
    const t = setup();
    await t.service.start();
    t.chat('badword', PF, 'eu2');
    await t.service.flush();
    expect(t.sent).toEqual([]);
  });

  it('kicks players whose name contains a banned word', async () => {
    const t = setup();
    await t.service.start();
    t.login('Bad.Word');
    t.login('xX_badword_Xx');
    t.login('Alice');
    await t.service.flush();
    expect(t.sent.map((s) => s.command)).toEqual([`kick ${PF} AutoMod: Inappropriate name`]);
    expect(t.infractions.rows[0]).toMatchObject({ source: 'name', actionTaken: 'kick' });
    expect(t.alerts[0]).toMatchObject({ kind: 'name', action: 'kick', outcome: 'applied' });
  });

  it('reports a refused RCON reply and records no punishment', async () => {
    const t = setup({ reply: 'Player not found' });
    await t.service.start();
    t.chat('badword');
    t.chat('badword');
    await t.service.flush();
    expect(t.records).toEqual([]);
    expect(t.alerts[1]).toMatchObject({
      action: 'mute',
      outcome: 'failed',
      detail: 'Player not found',
    });
  });

  it.each([
    '',
    'OK',
    'Not authenticated',
    'Command not processed successfully.',
    'Unknown response',
    'Permission denied\nCommand processed successfully.',
  ])('does not record a punishment for an unconfirmed reply %j', async (reply) => {
    const t = setup({ reply });
    await t.service.start();
    for (let i = 0; i < 4; i += 1) t.chat('badword');
    await t.service.flush();

    expect(t.sent.map(({ command }) => command.split(' ')[0])).toEqual([
      'say',
      'mute',
      'kick',
      'ban',
    ]);
    expect(t.alerts.slice(1).map(({ outcome }) => outcome)).toEqual(['failed', 'failed', 'failed']);
    expect(t.records).toEqual([]);
    await t.service.stop();
  });

  it.each(['Kick succeeded.\0', 'Command succeeded.'])(
    'accepts a kick success status %j',
    async (reply) => {
      const t = setup({ reply });
      await t.service.start();
      t.login('xX_badword_Xx');
      await t.service.flush();
      expect(t.alerts[0]).toMatchObject({ action: 'kick', outcome: 'applied' });
      expect(t.records.map(({ type }) => type)).toEqual(['kick']);
      await t.service.stop();
    },
  );

  it('accepts Request processed successfully for timed punishments', async () => {
    const t = setup({ reply: 'Request processed successfully.' });
    await t.service.start();
    for (let i = 0; i < 4; i += 1) t.chat('badword');
    await t.service.flush();
    expect(t.records.map(({ type }) => type)).toEqual(['mute', 'kick', 'ban']);
    await t.service.stop();
  });

  it('requires processed-successfully for timed punishments even when kick succeeded is accepted', async () => {
    const t = setup({ reply: 'succeeded' });
    await t.service.start();
    for (let i = 0; i < 4; i += 1) t.chat('badword');
    await t.service.flush();
    expect(t.records.map(({ type }) => type)).toEqual(['kick']);
    expect(t.alerts.slice(1).map(({ outcome }) => outcome)).toEqual([
      'failed',
      'applied',
      'failed',
    ]);
    await t.service.stop();
  });

  it('alerts without acting when the infraction count cannot be read', async () => {
    const t = setup();
    t.infractions.failCount = true;
    await t.service.start();
    t.chat('badword');
    await t.service.flush();
    expect(t.sent).toEqual([]);
    expect(t.alerts[0]).toMatchObject({ count: null, action: null, outcome: 'none' });
  });

  it('edits the word list and uses the new list immediately', async () => {
    const t = setup();
    await t.service.start();
    expect(await t.service.addWord('newword')).toBe(true);
    t.chat('newword');
    await t.service.flush();
    expect(t.alerts).toHaveLength(1);
    expect(await t.service.removeWord('newword')).toBe(true);
    t.chat('newword');
    await t.service.flush();
    expect(t.alerts).toHaveLength(1);
    expect(await t.service.listWords()).toEqual(['badword']);
  });

  it('keeps the last good word list when a reload fails, and retries a failed first load', async () => {
    const t = setup();
    t.words.failList = true;
    await t.service.start();
    t.words.failList = false;
    t.chat('badword');
    await t.service.flush();
    expect(t.alerts).toHaveLength(1);

    t.words.failList = true;
    await t.service.reloadWords();
    t.chat('badword');
    await t.service.flush();
    expect(t.alerts).toHaveLength(2);
  });

  it('suppresses the real Mordhau RCON broadcast echo of its own kick', async () => {
    const { store, punishments } = realPunishments();
    const t = setup({ punishments });
    await t.service.start();
    t.login('xX_badword_Xx', PLAYFAB_ID_B);
    await t.service.flush();
    expect(t.sent.map((s) => s.command)).toEqual([
      `kick ${PLAYFAB_ID_B} AutoMod: Inappropriate name`,
    ]);
    expect(store.punishments).toHaveLength(1);
    expect(store.punishments[0]?.admin).toMatchObject({ source: 'automod', name: 'AutoMod' });

    const echo = await punishments.handlePunishmentBroadcast('eu1', rconKickBroadcast());
    expect(echo).toEqual({ suppressed: true });
    expect(store.punishments).toHaveLength(1);
    await punishments.flush();
  });

  it('cancels the expected echo when the RCON command definitively fails', async () => {
    for (const failure of [
      { reply: 'Player not found' },
      { reply: 'Not authenticated' },
      { reply: '' },
      { sendError: new RconDisconnectedError() },
    ]) {
      const { store, punishments } = realPunishments();
      const t = setup({ punishments, ...failure });
      await t.service.start();
      t.login('xX_badword_Xx', PLAYFAB_ID_B);
      await t.service.flush();
      expect(t.alerts[0]).toMatchObject({ outcome: 'failed' });
      expect(store.punishments).toHaveLength(0);

      // A later, independent RCON kick of the same player must be recorded, not swallowed.
      const later = await punishments.handlePunishmentBroadcast('eu1', rconKickBroadcast());
      expect(later.suppressed).toBe(false);
      expect(store.punishments).toHaveLength(1);
      await punishments.flush();
    }
  });

  it('keeps the expected echo when the command timed out (it may still have run)', async () => {
    const { store, punishments } = realPunishments();
    const t = setup({ punishments, sendError: new RconTimeoutError('timed out') });
    await t.service.start();
    t.login('xX_badword_Xx', PLAYFAB_ID_B);
    await t.service.flush();
    expect(t.alerts[0]).toMatchObject({ outcome: 'failed', detail: 'timed out' });
    expect(await punishments.handlePunishmentBroadcast('eu1', rconKickBroadcast())).toEqual({
      suppressed: true,
    });
    expect(store.punishments).toHaveLength(0);
  });

  it('does not enforce while the admin list is unknown', async () => {
    const t = setup({ isLiveAdmin: () => null });
    await t.service.start();
    t.chat('badword');
    t.login('xX_badword_Xx');
    await t.service.flush();
    expect(t.sent).toEqual([]);
    expect(t.infractions.rows).toEqual([]);
    expect(t.records).toEqual([]);
    expect(t.alerts.map((a) => [a.kind, a.action, a.outcome])).toEqual([
      ['chat', null, 'none'],
      ['name', null, 'none'],
    ]);
    expect(t.alerts[0]?.detail).toMatch(/admin list/i);
  });

  it('derives the global step outcome from the global fan-out result', async () => {
    const cases: [ApplyGlobalResult, string][] = [
      [{ succeeded: 0, failed: 2, skipped: 0, recorded: false }, 'failed'],
      [{ succeeded: 1, failed: 1, skipped: 0, recorded: true }, 'partial'],
      [{ succeeded: 2, failed: 0, skipped: 0, recorded: true }, 'applied'],
      [{ succeeded: 0, failed: 0, skipped: 2, recorded: false }, 'none'],
    ];
    for (const [globalResult, outcome] of cases) {
      const t = setup({ applyGlobal: true, globalResult });
      await t.service.start();
      for (let i = 0; i < 4; i += 1) t.chat('badword');
      await t.service.flush();
      expect(t.alerts[3]).toMatchObject({ action: 'globalban', outcome });
      expect(t.alerts[3]?.detail).toContain(
        `${globalResult.succeeded} applied, ${globalResult.failed} failed`,
      );
    }
  });

  it('flags a global step that applied but was not recorded', async () => {
    const t = setup({
      applyGlobal: true,
      globalResult: { succeeded: 2, failed: 0, skipped: 0, recorded: false },
    });
    await t.service.start();
    for (let i = 0; i < 4; i += 1) t.chat('badword');
    await t.service.flush();
    expect(t.alerts[3]).toMatchObject({ outcome: 'applied' });
    expect(t.alerts[3]?.detail).toMatch(/not recorded/);
  });

  it('does not start listening when stopped during the initial word-list load', async () => {
    const t = setup();
    const gate = deferred<void>();
    const list = t.words.list.bind(t.words);
    t.words.list = () => gate.promise.then(list);
    const starting = t.service.start();
    await t.service.stop();
    gate.resolve();
    await starting;
    t.chat('badword');
    await t.service.flush();
    expect(t.emitter.listenerCount('chat')).toBe(0);
    expect(t.emitter.listenerCount('login')).toBe(0);
    expect(t.sent).toEqual([]);

    await t.service.start();
    t.chat('badword');
    await t.service.flush();
    expect(t.sent).toHaveLength(1);
  });

  it('attaches listeners once for concurrent starts', async () => {
    const t = setup();
    await Promise.all([t.service.start(), t.service.start(), t.service.start()]);
    expect(t.emitter.listenerCount('chat')).toBe(1);
    expect(t.emitter.listenerCount('login')).toBe(1);
    t.chat('badword');
    await t.service.flush();
    expect(t.sent).toHaveLength(1);
  });

  it('a stale start finishing after a restart does not double-attach', async () => {
    const t = setup();
    const gate = deferred<void>();
    const list = t.words.list.bind(t.words);
    t.words.list = () => gate.promise.then(list);
    const first = t.service.start();
    await t.service.stop();
    t.words.list = list;
    await t.service.start();
    gate.resolve();
    await first;
    expect(t.emitter.listenerCount('chat')).toBe(1);
  });

  it('stop() detaches listeners', async () => {
    const t = setup();
    await t.service.start();
    await t.service.stop();
    t.chat('badword');
    await t.service.flush();
    expect(t.alerts).toEqual([]);
  });
});
