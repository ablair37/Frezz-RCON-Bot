import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configSchema, type AppConfig } from '../../config/index.js';
import { PunishmentModel } from '../../db/index.js';
import { DuplicateLockError } from './locks.js';
import { AppealService, MAX_ACTIVE_APPEALS_PER_OPENER } from './service.js';
import { AppealModel, MongoAppealStore } from './store.js';
import type { Appeal } from './types.js';

/**
 * The appeal guards rely on MongoDB itself (a unique multikey index over `locks`), so they are
 * checked here against a real server, not the in-memory test double.
 */
const GUILD = '100000000000000009';
const OPENER = { id: '100000000000000010', name: 'Opener' };
const OTHER = { id: '100000000000000016', name: 'Other' };
const DENIER = { id: '100000000000000013', name: 'Denier' };
const ROLE = '100000000000000020';
const TICKET = { channelId: '100000000000000040', messageId: '100000000000000041' };
const PLAYERS = Array.from({ length: 5 }, (_, i) => `AABBCCDDEEFF00C${i}`);

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({
    binary: { version: process.env.MONGOMS_VERSION ?? '7.0.14' },
  });
  await mongoose.connect(mongo.getUri('frezz_appeals'));
  await Promise.all([AppealModel.createIndexes(), PunishmentModel.createIndexes()]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([AppealModel.deleteMany({}), PunishmentModel.deleteMany({})]);
  await PunishmentModel.create(
    PLAYERS.map((playFabId, i) => ({
      playFabId,
      playerName: `Player${i}`,
      serverId: 'eu',
      type: 'ban' as const,
      durationMinutes: 0,
      reason: 'Test',
      admin: { source: 'discord' as const, name: 'Mod', discordId: DENIER.id },
      date: new Date(Date.now() - 60_000),
    })),
  );
});

function service() {
  const config = configSchema.parse({
    discord: {
      guildId: GUILD,
      roles: [{ name: 'Appeals', ids: [ROLE], commands: ['appeals', 'unban'] }],
    },
    servers: [{ id: 'eu', name: 'EU 1', rcon: { host: '127.0.0.1', port: 27020 } }],
    banLimits: {},
    appeals: { enabled: true, channel: TICKET.channelId, category: TICKET.messageId },
  }) as unknown as AppConfig;
  const createTicket = vi.fn().mockResolvedValue(TICKET);
  return {
    createTicket,
    appeals: new AppealService({
      config,
      store: new MongoAppealStore(),
      identities: { resolveIdentity: () => Promise.resolve(null) },
      getRoleIds: () => Promise.resolve([ROLE]),
      apply: () => Promise.reject(new Error('not used')),
      createTicket,
      update: () => Promise.resolve(),
    }),
  };
}
const form = (player: string) => ({ player, ban: '', reason: 'Please' });

describe('appeal locks on a real MongoDB', () => {
  it('allows one appeal per ban and the per-account cap under concurrent submissions', async () => {
    const { appeals, createTicket } = service();
    const sameBan = await Promise.allSettled([
      appeals.open(OPENER, form(PLAYERS[0]!)),
      appeals.open(OTHER, form(PLAYERS[0]!)),
    ]);
    expect(sameBan.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await AppealModel.deleteMany({});
    createTicket.mockClear();

    const results = await Promise.allSettled(PLAYERS.map((p) => appeals.open(OPENER, form(p))));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(
      MAX_ACTIVE_APPEALS_PER_OPENER,
    );
    expect(createTicket).toHaveBeenCalledTimes(MAX_ACTIVE_APPEALS_PER_OPENER);
  });

  it('keeps a denied account cooled down, frees everyone else, and stores no empty lock arrays', async () => {
    const { appeals, createTicket } = service();
    const first = await appeals.open(OPENER, form(PLAYERS[0]!));
    await appeals.review(first.id, DENIER, TICKET, false, 'No');
    await expect(appeals.open(OPENER, form(PLAYERS[0]!))).rejects.toThrow('denied recently');
    expect((await appeals.open(OTHER, form(PLAYERS[0]!))).status).toBe('open');
    // Failed ticket creations release every lock; such rows must not collide in the index.
    createTicket.mockRejectedValue(new Error('Discord down'));
    await expect(appeals.open(OPENER, form(PLAYERS[1]!))).rejects.toThrow('Could not create');
    await expect(appeals.open(OPENER, form(PLAYERS[2]!))).rejects.toThrow('Could not create');
    expect(await AppealModel.countDocuments({ status: 'failed', locks: { $exists: false } })).toBe(
      2,
    );
    createTicket.mockResolvedValue(TICKET);
    expect((await appeals.open(OPENER, form(PLAYERS[1]!))).status).toBe('open');
  });

  it('reports the held lock from a real duplicate-key error', async () => {
    const store = new MongoAppealStore();
    const row = (id: string) =>
      ({
        id,
        banId: 'b',
        banServerId: 'eu',
        banType: 'ban',
        banDate: new Date(),
        playFabId: PLAYERS[0],
        playerName: 'P',
        openerId: OPENER.id,
        openerName: 'O',
        openerLinked: false,
        reason: 'r',
        status: 'open',
        active: true,
        date: new Date(),
        history: [],
        locks: ['ban:b', `cap:${id}:0`],
      }) as Appeal;
    await store.create(row('one'));
    const error = await store.create(row('two')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DuplicateLockError);
    expect((error as DuplicateLockError).lock).toBe('ban:b');
  });

  it('finds players by name case-insensitively through the collation index', async () => {
    const store = new MongoAppealStore();
    expect(await store.findPlayersByName('player3', 5)).toEqual([
      { playFabId: PLAYERS[3], name: 'Player3' },
    ]);
    const plan = JSON.stringify(
      await PunishmentModel.find({ playerName: 'PLAYER3' })
        .collation({ locale: 'en', strength: 2 })
        .explain(),
    );
    expect(plan).toContain('playerName_1_date_-1');
  });
});
