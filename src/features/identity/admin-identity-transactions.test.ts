import mongoose, { type ClientSession } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminActionModel, PunishmentModel, type AdminAction } from '../../db/index.js';
import { createAdminIdentityService } from './admin-identity-service.js';
import { createMongooseAdminAuditStore } from './admin-identity-store.js';
import { createPlayerLinkService } from './link-service.js';
import { createInMemoryPlayerLinkStore } from './fixtures/in-memory-store.js';
import type { AdminActionRecordInput } from './admin-identity-types.js';

const entry: AdminActionRecordInput = {
  serverId: 'eu',
  adminKey: 'discord:100000000000000001',
  discordId: '100000000000000001',
  adminName: 'Admin',
  source: 'discord',
  command: 'rcon',
  date: '2026-12-14',
  count: 3,
  lastCommand: 'Info',
  lastTimestamp: new Date('2026-12-14T12:00:00Z'),
  lastSuccess: false,
  lastError: 'timeout',
};

/** Stub the transaction boundary and model I/O, including staged writes and abort. */
function harness() {
  const session = {} as ClientSession;
  let documents: AdminAction[] = [structuredClone(entry)];
  let staged: AdminAction[] | undefined;
  const calls: string[] = [];
  const transaction = vi
    .spyOn(mongoose.connection, 'transaction')
    .mockImplementation(async (operation) => {
      calls.push('begin');
      staged = structuredClone(documents);
      try {
        const result = await operation(session);
        documents = staged;
        calls.push('commit');
        return result;
      } catch (error) {
        calls.push('abort');
        throw error;
      } finally {
        staged = undefined;
      }
    });
  const query = (kind: 'punishments' | 'actions') => {
    let selected: ClientSession | undefined;
    return {
      sort() {
        return this;
      },
      limit() {
        return this;
      },
      session(value: ClientSession) {
        selected = value;
        return this;
      },
      async lean() {
        calls.push(`${kind}:start`);
        if (staged) expect(selected).toBe(session);
        await Promise.resolve();
        calls.push(`${kind}:end`);
        return kind === 'punishments'
          ? []
          : structuredClone(staged ?? documents).map((row) => ({ ...row, _id: 'row' }));
      },
    };
  };
  vi.spyOn(PunishmentModel, 'find').mockImplementation(() => query('punishments') as never);
  vi.spyOn(AdminActionModel, 'find').mockImplementation(() => query('actions') as never);
  const remove = vi.spyOn(AdminActionModel, 'deleteMany').mockImplementation((_filter, options) => {
    expect(options?.session).toBe(session);
    expect(staged).toBeDefined();
    const deletedCount = staged!.length;
    staged = [];
    calls.push('delete');
    return Promise.resolve({ acknowledged: true, deletedCount }) as never;
  });
  const insert = vi
    .spyOn(AdminActionModel, 'insertMany')
    .mockImplementation(
      (rows: unknown, options?: { session?: ClientSession; ordered?: boolean }) => {
        expect(options?.session).toBe(session);
        expect(options?.ordered).toBe(true);
        staged = structuredClone(rows as AdminAction[]);
        calls.push('insert');
        return Promise.resolve([]);
      },
    );
  const store = createMongooseAdminAuditStore();
  const service = createAdminIdentityService({
    auditStore: store,
    linkService: createPlayerLinkService({ store: createInMemoryPlayerLinkStore() }),
  });
  return { service, store, transaction, remove, insert, calls, read: () => documents };
}
afterEach(() => vi.restoreAllMocks());

describe('transactional audit rebuild', () => {
  it('reads sequentially and replaces within one snapshot, retaining invocation metadata', async () => {
    const h = harness();
    expect(await h.service.rebuildAdminActions({ serverId: 'eu' })).toMatchObject({
      deleted: 1,
      inserted: 1,
    });
    expect(h.calls).toEqual([
      'begin',
      'punishments:start',
      'punishments:end',
      'actions:start',
      'actions:end',
      'delete',
      'insert',
      'commit',
    ]);
    expect(h.transaction).toHaveBeenCalledTimes(1);
    expect(h.transaction.mock.calls[0]?.[1]).toEqual({
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      readPreference: 'primary',
    });
    expect(h.read()).toEqual([entry]);
  });
  it('aborts deletion when replacement insertion fails; no nontransactional retry', async () => {
    const h = harness();
    h.insert.mockRejectedValueOnce(new Error('insertion failed'));
    await expect(h.service.rebuildAdminActions()).rejects.toThrow('insertion failed');
    expect(h.calls.at(-1)).toBe('abort');
    expect(h.read()).toEqual([entry]);
    expect(h.remove).toHaveBeenCalledTimes(1);
    expect(h.transaction).toHaveBeenCalledTimes(1);
  });
  it('makes a direct store replacement atomic as well', async () => {
    const h = harness();
    h.insert.mockRejectedValueOnce(new Error('duplicate key'));
    await expect(
      h.store.replaceAdminActions({
        filter: { serverId: 'eu' },
        entries: [{ ...entry, count: 9 }],
      }),
    ).rejects.toThrow('duplicate key');
    expect(h.read()).toEqual([entry]);
    expect(h.calls).toEqual(['begin', 'delete', 'abort']);
  });
  it('commits an intentionally empty replacement and does not call insertMany', async () => {
    const h = harness();
    expect(await h.store.replaceAdminActions({ filter: { serverId: 'eu' }, entries: [] })).toEqual({
      deleted: 1,
      inserted: 0,
    });
    expect(h.read()).toEqual([]);
    expect(h.insert).not.toHaveBeenCalled();
  });
  it('keeps dry runs outside write transactions and never mutates', async () => {
    const h = harness();
    expect((await h.service.rebuildAdminActions({ dryRun: true })).dryRun).toBe(true);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.read()).toEqual([entry]);
  });
  it('fails closed if the deployment cannot start a transaction', async () => {
    const h = harness();
    h.transaction.mockRejectedValueOnce(new Error('transactions unavailable'));
    await expect(h.service.rebuildAdminActions()).rejects.toThrow('transactions unavailable');
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.read()).toEqual([entry]);
  });
  it('recomputes the entire rebuild when the transaction runner retries a callback', async () => {
    const h = harness();
    let executions = 0;
    const original = h.transaction.getMockImplementation()!;
    h.transaction.mockImplementation(async (operation, options) => {
      await expect(
        original(async (session) => {
          await operation(session);
          executions++;
          throw new Error('retryable conflict');
        }, options),
      ).rejects.toThrow('retryable conflict');
      return original(async (session) => {
        executions++;
        return operation(session);
      }, options);
    });
    await h.service.rebuildAdminActions();
    expect(executions).toBe(2);
    expect(h.calls.filter((call) => call === 'punishments:start')).toHaveLength(2);
    expect(h.read()).toEqual([entry]);
  });
});
