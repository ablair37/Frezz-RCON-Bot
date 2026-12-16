import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminActionModel, PunishmentModel } from '../../db/models/index.js';
import { MongoModerationStore } from './store.js';
import type { PersistPunishmentInput } from './types.js';

const PLAYER_ID = '8DB047B901A3A6D0';
const PLAYFAB_ADMIN = 'A1B2C3D4E5F60718';
const DISCORD_ADMIN = '100000000000000001';

function persistInput(): PersistPunishmentInput {
  return {
    playFabId: PLAYER_ID,
    platformIds: [],
    serverId: 'eu_1',
    type: 'ban',
    durationMinutes: 60,
    reason: 'RDM',
    admin: { source: 'discord', name: 'Alice', discordId: DISCORD_ADMIN },
    date: new Date('2026-12-14T12:00:00.000Z'),
    idempotencyKey: 'event-1',
  };
}

describe('MongoModerationStore', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('declares a sparse unique idempotencyKey index on PunishmentModel', () => {
    const indexes = PunishmentModel.schema.indexes();
    expect(
      indexes.some(
        ([spec, options]) =>
          JSON.stringify(spec) === JSON.stringify({ idempotencyKey: 1 }) &&
          options.unique === true &&
          options.sparse === true,
      ),
    ).toBe(true);
  });

  it('persists idempotently using $setOnInsert keyed by idempotencyKey', async () => {
    const updateSpy = vi
      .spyOn(PunishmentModel, 'updateOne')
      .mockResolvedValue({ upsertedCount: 1, upsertedId: 'new-id' } as never);
    const store = new MongoModerationStore();
    const input = persistInput();
    const result = await store.persistPunishment(input);
    expect(result.inserted).toBe(true);
    expect(result.punishment.id).toBe('new-id');
    expect(result.punishment.idempotencyKey).toBe('event-1');
    const [filter, update, options] = updateSpy.mock.calls[0] as unknown[];
    expect(filter).toEqual({ idempotencyKey: 'event-1' });
    expect(update).toMatchObject({
      $setOnInsert: { playFabId: PLAYER_ID, idempotencyKey: 'event-1', adminActionPending: true },
    });
    expect(options).toEqual({ upsert: true });
    expect(Object.keys(result.punishment)).not.toContain('adminActionPending');
  });

  it('claims only a committed count for reporting, atomically and only once', async () => {
    const updateSpy = vi
      .spyOn(PunishmentModel, 'updateOne')
      .mockResolvedValueOnce({ modifiedCount: 1 } as never)
      .mockResolvedValueOnce({ modifiedCount: 0 } as never);
    const store = new MongoModerationStore();
    await expect(store.claimReport('event-1')).resolves.toBe(true);
    await expect(store.claimReport('event-1')).resolves.toBe(false);
    expect(updateSpy).toHaveBeenCalledWith(
      { idempotencyKey: 'event-1', adminActionPending: false },
      { $unset: { adminActionPending: 1 } },
    );
  });

  it('does not fabricate retry metadata when the saved punishment cannot be read', async () => {
    vi.spyOn(PunishmentModel, 'updateOne').mockResolvedValue({ upsertedCount: 0 } as never);
    vi.spyOn(PunishmentModel, 'findOne').mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    await expect(new MongoModerationStore().persistPunishment(persistInput())).rejects.toThrow(
      'Persisted punishment is unavailable',
    );
  });

  it('keeps the internal pending flag out of returned rows', async () => {
    vi.spyOn(PunishmentModel, 'updateOne').mockResolvedValue({ upsertedCount: 0 } as never);
    vi.spyOn(PunishmentModel, 'findOne').mockReturnValue({
      lean: vi.fn().mockResolvedValue({ _id: 'x', ...persistInput(), adminActionPending: true }),
    } as never);
    const result = await new MongoModerationStore().persistPunishment(persistInput());
    expect(Object.keys(result.punishment)).not.toContain('adminActionPending');
  });

  it('returns the existing row when the idempotency key already exists or races', async () => {
    vi.spyOn(PunishmentModel, 'updateOne').mockResolvedValue({ upsertedCount: 0 } as never);
    vi.spyOn(PunishmentModel, 'findOne').mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: 'existing-id',
        ...persistInput(),
      }),
    } as never);
    const store = new MongoModerationStore();
    const result = await store.persistPunishment(persistInput());
    expect(result.inserted).toBe(false);
    expect(result.punishment.id).toBe('existing-id');
    expect(result.punishment.idempotencyKey).toBe('event-1');

    vi.restoreAllMocks();
    vi.spyOn(PunishmentModel, 'updateOne').mockRejectedValue(
      Object.assign(new Error('duplicate key'), { code: 11000 }),
    );
    vi.spyOn(PunishmentModel, 'findOne').mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: 'race-id',
        ...persistInput(),
      }),
    } as never);
    const raced = await new MongoModerationStore().persistPunishment(persistInput());
    expect(raced.inserted).toBe(false);
    expect(raced.punishment.id).toBe('race-id');
  });

  it('increments canonical AdminAction rows by server/adminKey/command/date with both IDs', async () => {
    const session = {};
    vi.spyOn(PunishmentModel.db, 'transaction').mockImplementation(async (operation) => {
      return operation(session as never);
    });
    const claim = vi
      .spyOn(PunishmentModel, 'updateOne')
      .mockResolvedValue({ modifiedCount: 1 } as never);
    const updateSpy = vi.spyOn(AdminActionModel, 'updateOne').mockResolvedValue({} as never);
    const store = new MongoModerationStore();
    await store.recordAdminAction('event-1', {
      serverId: 'eu_1',
      adminKey: `playfab:${PLAYFAB_ADMIN}`,
      adminName: 'Alice',
      playFabId: PLAYFAB_ADMIN,
      discordId: DISCORD_ADMIN,
      command: 'ban',
      date: '2026-12-14',
      count: 1,
    });
    expect(updateSpy).toHaveBeenCalledWith(
      {
        serverId: 'eu_1',
        adminKey: `playfab:${PLAYFAB_ADMIN}`,
        command: 'ban',
        date: '2026-12-14',
      },
      {
        $inc: { count: 1 },
        $set: {
          adminName: 'Alice',
          playFabId: PLAYFAB_ADMIN,
          discordId: DISCORD_ADMIN,
        },
      },
      { upsert: true, session },
    );
    expect(claim).toHaveBeenCalledWith(
      { idempotencyKey: 'event-1', adminActionPending: true },
      { $set: { adminActionPending: false } },
      { session },
    );
  });

  it('queries history with admin OR filter, deterministic sort, pagination, and strips _id', async () => {
    const chain = {
      sort: vi.fn(),
      skip: vi.fn(),
      limit: vi.fn(),
      lean: vi.fn(),
    };
    chain.sort.mockReturnValue(chain);
    chain.skip.mockReturnValue(chain);
    chain.limit.mockReturnValue(chain);
    chain.lean.mockResolvedValue([
      {
        _id: 'row-1',
        ...persistInput(),
      },
    ]);
    const findSpy = vi.spyOn(PunishmentModel, 'find').mockReturnValue(chain as never);
    const countSpy = vi.spyOn(PunishmentModel, 'countDocuments').mockResolvedValue(5);
    const store = new MongoModerationStore();
    const result = await store.queryPunishments({
      playerId: PLAYER_ID,
      admin: { playFabId: PLAYFAB_ADMIN, discordId: DISCORD_ADMIN },
      serverId: 'eu_1',
      type: 'ban',
      from: new Date('2026-12-01T00:00:00.000Z'),
      to: new Date('2026-12-31T00:00:00.000Z'),
      limit: 2,
      offset: 4,
    });

    expect(findSpy).toHaveBeenCalledWith({
      playFabId: PLAYER_ID,
      serverId: 'eu_1',
      type: 'ban',
      date: {
        $gte: new Date('2026-12-01T00:00:00.000Z'),
        $lte: new Date('2026-12-31T00:00:00.000Z'),
      },
      $or: [{ 'admin.playFabId': PLAYFAB_ADMIN }, { 'admin.discordId': DISCORD_ADMIN }],
    });
    expect(chain.sort).toHaveBeenCalledWith({ date: -1, _id: -1 });
    expect(chain.skip).toHaveBeenCalledWith(4);
    expect(chain.limit).toHaveBeenCalledWith(2);
    expect(countSpy).toHaveBeenCalledWith(expect.objectContaining({ playFabId: PLAYER_ID }));
    expect(result.total).toBe(5);
    expect(result.items[0]?.id).toBe('row-1');
    expect(Object.keys(result.items[0] ?? {})).not.toContain('_id');
  });
});
