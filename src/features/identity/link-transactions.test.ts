import mongoose, { type ClientSession } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LinkCodeModel, PlayerLinkModel, type LinkCode, type PlayerLink } from '../../db/index.js';
import { createMongoosePlayerLinkStore, createPlayerLinkService } from './link-service.js';

const PLAYFAB_A = '8DB047B901A3A6D0';
const PLAYFAB_B = '909275ECE8FEDDB';
const DISCORD_A = '100000000000000001';
const DISCORD_B = '100000000000000002';
const OWNER_ID = '100000000000000099';
const BASE_DATE = new Date('2026-12-14T12:00:00Z');

const linkAX: PlayerLink = {
  playFabId: PLAYFAB_A,
  discordId: DISCORD_A,
  discordUsername: 'AdminA',
  discordUsernameKey: 'admina',
  linkedBy: 'onboarding',
  linkedByDiscordId: OWNER_ID,
  linkedAt: BASE_DATE,
  updatedAt: BASE_DATE,
};

const linkBY: PlayerLink = {
  playFabId: PLAYFAB_B,
  discordId: DISCORD_B,
  discordUsername: 'AdminB',
  discordUsernameKey: 'adminb',
  linkedBy: 'onboarding',
  linkedByDiscordId: OWNER_ID,
  linkedAt: BASE_DATE,
  updatedAt: BASE_DATE,
};

const pendingCode: LinkCode = {
  code: 'AAAA-BBBB',
  playFabId: PLAYFAB_A,
  createdAt: BASE_DATE,
  expiresAt: new Date('2026-12-14T12:10:00Z'),
};

function cloneLink(link: PlayerLink): PlayerLink {
  return {
    ...link,
    linkedAt: new Date(link.linkedAt.getTime()),
    updatedAt: new Date(link.updatedAt.getTime()),
  };
}

function cloneCode(code: LinkCode): LinkCode {
  const copy: LinkCode = {
    ...code,
    createdAt: new Date(code.createdAt.getTime()),
    expiresAt: new Date(code.expiresAt.getTime()),
  };
  if (code.consumedAt !== undefined) copy.consumedAt = new Date(code.consumedAt.getTime());
  return copy;
}

interface LinkFaults {
  deleteError?: Error;
  deleteErrorOnCall?: number;
  upsertError?: Error;
  upsertDuplicateOnce?: boolean;
  deleteCodesError?: Error;
}

// Stub only Mongo I/O. Staged writes model transaction commit/abort and assert every store
// operation is bound to the active session. Live replica-set write conflicts and driver retry
// labels need a replica-set integration check (see link-transactions.integration.test.ts).
function database(seedLinks: PlayerLink[], seedCodes: LinkCode[] = []) {
  const faults: LinkFaults = {};
  const calls: string[] = [];
  let committedLinks = new Map(seedLinks.map((link) => [link.playFabId, cloneLink(link)]));
  let committedCodes = new Map(seedCodes.map((code) => [code.code, cloneCode(code)]));
  let activeLinks: Map<string, PlayerLink> | undefined;
  let activeCodes: Map<string, LinkCode> | undefined;
  let activeSession: ClientSession | undefined;
  let deleteCalls = 0;
  let queue: Promise<void> = Promise.resolve();

  const transaction = vi
    .spyOn(mongoose.connection, 'transaction')
    .mockImplementation((operation) => {
      const run = queue.then(async () => {
        activeLinks = new Map([...committedLinks].map(([key, link]) => [key, cloneLink(link)]));
        activeCodes = new Map([...committedCodes].map(([key, code]) => [key, cloneCode(code)]));
        activeSession = {} as ClientSession;
        calls.push('begin');
        try {
          const result = await operation(activeSession);
          committedLinks = activeLinks;
          committedCodes = activeCodes;
          calls.push('commit');
          return result;
        } catch (error) {
          calls.push('abort');
          throw error;
        } finally {
          activeLinks = undefined;
          activeCodes = undefined;
          activeSession = undefined;
        }
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    });

  const findOne = vi.spyOn(PlayerLinkModel, 'findOne').mockImplementation((filter) => {
    let selected: ClientSession | undefined;
    const query = {
      session(value: ClientSession) {
        selected = value;
        return query;
      },
      lean() {
        expect(selected).toBe(activeSession);
        expect(activeSession).toBeDefined();
        const record = filter as unknown as { playFabId?: string; discordId?: string };
        if (record.playFabId !== undefined) {
          calls.push('readPlayFab');
          const found = activeLinks!.get(record.playFabId);
          return Promise.resolve(found ? cloneLink(found) : null);
        }
        calls.push('readDiscord');
        for (const link of activeLinks!.values()) {
          if (link.discordId === record.discordId) return Promise.resolve(cloneLink(link));
        }
        return Promise.resolve(null);
      },
    };
    return query as never;
  });

  const remove = vi
    .spyOn(PlayerLinkModel, 'findOneAndDelete')
    .mockImplementation((filter, options) => {
      expect((options as { session?: ClientSession } | undefined)?.session).toBe(activeSession);
      expect(activeSession).toBeDefined();
      const record = filter as unknown as { playFabId: string; discordId: string };
      deleteCalls += 1;
      const call = deleteCalls;
      calls.push(`delete:${record.playFabId}:${record.discordId}`);
      const query = {
        lean() {
          if (
            faults.deleteError !== undefined &&
            (faults.deleteErrorOnCall === undefined || faults.deleteErrorOnCall === call)
          ) {
            throw faults.deleteError;
          }
          const existing = activeLinks!.get(record.playFabId);
          if (!existing || existing.discordId !== record.discordId) return Promise.resolve(null);
          activeLinks!.delete(record.playFabId);
          return Promise.resolve(cloneLink(existing));
        },
      };
      return query as never;
    });

  const upsert = vi
    .spyOn(PlayerLinkModel, 'findOneAndUpdate')
    .mockImplementation((filter, update, options) => {
      expect((options as { session?: ClientSession; upsert?: boolean } | undefined)?.session).toBe(
        activeSession,
      );
      expect((options as { upsert?: boolean } | undefined)?.upsert).toBe(true);
      expect(activeSession).toBeDefined();
      calls.push('upsert');
      if (faults.upsertDuplicateOnce) {
        faults.upsertDuplicateOnce = false;
        return Promise.reject(Object.assign(new Error('duplicate key'), { code: 11000 })) as never;
      }
      if (faults.upsertError) return Promise.reject(faults.upsertError) as never;
      const record = filter as unknown as { playFabId: string; discordId: string };
      const changes = update as {
        $set?: Partial<PlayerLink>;
        $setOnInsert?: Partial<PlayerLink>;
        $unset?: Record<string, ''>;
      };
      const existing = activeLinks!.get(record.playFabId);
      if (existing) {
        if (existing.discordId !== record.discordId) {
          return Promise.reject(
            Object.assign(new Error('duplicate playFabId'), { code: 11000 }),
          ) as never;
        }
        const next: PlayerLink = { ...existing, ...changes.$set };
        for (const key of Object.keys(changes.$unset ?? {})) {
          delete (next as unknown as Record<string, unknown>)[key];
        }
        activeLinks!.set(record.playFabId, next);
        return Promise.resolve({
          value: cloneLink(next),
          lastErrorObject: { updatedExisting: true },
          ok: 1,
        }) as never;
      }
      for (const link of activeLinks!.values()) {
        if (link.discordId === record.discordId) {
          return Promise.reject(
            Object.assign(new Error('duplicate discordId'), { code: 11000 }),
          ) as never;
        }
      }
      const created: PlayerLink = {
        playFabId: record.playFabId,
        discordId: record.discordId,
        ...(changes.$setOnInsert ?? {}),
        ...(changes.$set ?? {}),
      } as PlayerLink;
      activeLinks!.set(record.playFabId, created);
      return Promise.resolve({
        value: cloneLink(created),
        lastErrorObject: { updatedExisting: false },
        ok: 1,
      }) as never;
    });

  const deleteCodes = vi
    .spyOn(LinkCodeModel, 'deleteMany')
    .mockImplementation((filter, options) => {
      expect((options as { session?: ClientSession } | undefined)?.session).toBe(activeSession);
      expect(activeSession).toBeDefined();
      calls.push('deleteCodes');
      if (faults.deleteCodesError) return Promise.reject(faults.deleteCodesError) as never;
      const { playFabId } = filter as unknown as { playFabId: string };
      let deletedCount = 0;
      for (const [code, doc] of activeCodes!.entries()) {
        if (doc.playFabId === playFabId && doc.consumedAt === undefined) {
          activeCodes!.delete(code);
          deletedCount += 1;
        }
      }
      return Promise.resolve({ acknowledged: true, deletedCount }) as never;
    });

  return {
    faults,
    calls,
    transaction,
    findOne,
    remove,
    upsert,
    deleteCodes,
    links: () => [...committedLinks.values()].map(cloneLink),
    codes: () => [...committedCodes.values()].map(cloneCode),
  };
}

function serviceFor() {
  return createPlayerLinkService({
    store: createMongoosePlayerLinkStore(),
    now: () => new Date('2026-12-14T13:00:00Z'),
  });
}

afterEach(() => vi.restoreAllMocks());

describe('transactional identity linking in the Mongo store', () => {
  it('commits conflict reads, exact deletes, replacement and code cleanup in one session', async () => {
    const db = database([linkAX, linkBY], [pendingCode]);
    const result = await serviceFor().bindAdmin({
      playFabId: PLAYFAB_A,
      discordId: DISCORD_B,
      discordUsername: 'ChezzMod',
      linkedBy: 'admin',
      linkedByDiscordId: OWNER_ID,
      force: true,
    });

    expect(result.created).toBe(true);
    expect(result.link).toMatchObject({
      playFabId: PLAYFAB_A,
      discordId: DISCORD_B,
      discordUsername: 'ChezzMod',
      linkedBy: 'admin',
      linkedByDiscordId: OWNER_ID,
    });
    expect(result.replacedLinks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ playFabId: PLAYFAB_A, discordId: DISCORD_A }),
        expect.objectContaining({ playFabId: PLAYFAB_B, discordId: DISCORD_B }),
      ]),
    );
    expect(db.calls).toEqual([
      'begin',
      'readPlayFab',
      'readDiscord',
      `delete:${PLAYFAB_A}:${DISCORD_A}`,
      `delete:${PLAYFAB_B}:${DISCORD_B}`,
      'upsert',
      'deleteCodes',
      'commit',
    ]);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.transaction.mock.calls[0]?.[1]).toEqual({
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      readPreference: 'primary',
    });
    expect(db.links()).toEqual([
      expect.objectContaining({ playFabId: PLAYFAB_A, discordId: DISCORD_B }),
    ]);
    expect(db.codes()).toEqual([]);
    expect(db.findOne).toHaveBeenCalledTimes(2);
    expect(db.remove).toHaveBeenCalledTimes(2);
    expect(db.upsert).toHaveBeenCalledTimes(1);
    expect(db.deleteCodes).toHaveBeenCalledTimes(1);
  });

  it('aborts after the second deletion fails, preserving both original links and codes', async () => {
    const db = database([linkAX, linkBY], [pendingCode]);
    db.faults.deleteError = new Error('second delete failed');
    db.faults.deleteErrorOnCall = 2;

    await expect(
      serviceFor().bindAdmin({
        playFabId: PLAYFAB_A,
        discordId: DISCORD_B,
        linkedBy: 'admin',
        force: true,
      }),
    ).rejects.toThrow('second delete failed');

    expect(db.calls).toEqual([
      'begin',
      'readPlayFab',
      'readDiscord',
      `delete:${PLAYFAB_A}:${DISCORD_A}`,
      `delete:${PLAYFAB_B}:${DISCORD_B}`,
      'abort',
    ]);
    expect(db.links()).toEqual([linkAX, linkBY]);
    expect(db.codes()).toEqual([pendingCode]);
    expect(db.upsert).not.toHaveBeenCalled();
    expect(db.deleteCodes).not.toHaveBeenCalled();
  });

  it('aborts when the replacement upsert fails, preserving both original links', async () => {
    const db = database([linkAX, linkBY], [pendingCode]);
    db.faults.upsertError = new Error('insertion failed');

    await expect(
      serviceFor().bindAdmin({
        playFabId: PLAYFAB_A,
        discordId: DISCORD_B,
        linkedBy: 'admin',
        force: true,
      }),
    ).rejects.toThrow('insertion failed');

    expect(db.calls.at(-1)).toBe('abort');
    expect(db.links()).toEqual([linkAX, linkBY]);
    expect(db.codes()).toEqual([pendingCode]);
    expect(db.remove).toHaveBeenCalledTimes(2);
  });

  it('aborts when unused code cleanup fails so no replacement is reported committed', async () => {
    const db = database([linkAX, linkBY], [pendingCode]);
    db.faults.deleteCodesError = new Error('code cleanup failed');

    await expect(
      serviceFor().bindAdmin({
        playFabId: PLAYFAB_A,
        discordId: DISCORD_B,
        linkedBy: 'admin',
        force: true,
      }),
    ).rejects.toThrow('code cleanup failed');

    expect(db.calls.at(-1)).toBe('abort');
    expect(db.links()).toEqual([linkAX, linkBY]);
    expect(db.codes()).toEqual([pendingCode]);
    expect(db.upsert).toHaveBeenCalledTimes(1);
  });

  it('retries the whole replacement after a duplicate-key race and returns both replaced links', async () => {
    const db = database([linkAX, linkBY], [pendingCode]);
    db.faults.upsertDuplicateOnce = true;

    const result = await serviceFor().bindAdmin({
      playFabId: PLAYFAB_A,
      discordId: DISCORD_B,
      linkedBy: 'admin',
      force: true,
    });

    expect(result.created).toBe(true);
    expect(result.replacedLinks).toHaveLength(2);
    expect(db.transaction).toHaveBeenCalledTimes(2);
    expect(db.calls.filter((call) => call === 'begin')).toHaveLength(2);
    expect(db.calls.filter((call) => call === 'abort')).toHaveLength(1);
    expect(db.calls.at(-1)).toBe('commit');
    expect(db.links()).toEqual([
      expect.objectContaining({ playFabId: PLAYFAB_A, discordId: DISCORD_B }),
    ]);
  });

  it('recomputes the whole replacement when the transaction runner retries the callback', async () => {
    const db = database([linkAX, linkBY], [pendingCode]);
    const original = db.transaction.getMockImplementation()!;
    let executions = 0;
    db.transaction.mockImplementation(async (operation, options) => {
      await expect(
        original(async (session) => {
          await operation(session);
          executions += 1;
          throw new Error('retryable conflict');
        }, options),
      ).rejects.toThrow('retryable conflict');
      return original(async (session) => {
        executions += 1;
        return operation(session);
      }, options);
    });

    await serviceFor().bindAdmin({
      playFabId: PLAYFAB_A,
      discordId: DISCORD_B,
      linkedBy: 'admin',
      force: true,
    });

    expect(executions).toBe(2);
    expect(db.calls.filter((call) => call === 'abort')).toHaveLength(1);
    expect(db.calls.at(-1)).toBe('commit');
    expect(db.links()).toEqual([
      expect.objectContaining({ playFabId: PLAYFAB_A, discordId: DISCORD_B }),
    ]);
  });

  it('fails closed if the deployment cannot start a transaction', async () => {
    const db = database([linkAX, linkBY], [pendingCode]);
    db.transaction.mockRejectedValueOnce(new Error('transactions unavailable'));

    await expect(
      serviceFor().bindAdmin({
        playFabId: PLAYFAB_A,
        discordId: DISCORD_B,
        linkedBy: 'admin',
        force: true,
      }),
    ).rejects.toThrow('transactions unavailable');

    expect(db.findOne).not.toHaveBeenCalled();
    expect(db.remove).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
    expect(db.links()).toEqual([linkAX, linkBY]);
  });
});
