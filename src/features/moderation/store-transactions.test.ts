import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminActionModel, PunishmentModel } from '../../db/models/index.js';
import { MongoModerationStore } from './store.js';
import type { AdminActionIncrement } from './types.js';

const action: AdminActionIncrement = {
  serverId: 'eu_1',
  adminKey: 'discord:100000000000000001',
  adminName: 'Alice',
  discordId: '100000000000000001',
  command: 'ban',
  date: '2026-12-14',
  count: 1,
};

// Stub only Mongo I/O. Staged writes model atomic commit/abort; all store logic is real.
// Live replica-set write conflicts and driver retry labels need an integration check.
function database() {
  let committed = { pending: true as boolean | undefined, count: 0 };
  let active: typeof committed | undefined;
  let activeSession: object | undefined;
  const faults = { afterIncrement: false, afterCommit: false, retryCallback: false };
  let queue = Promise.resolve();
  const transaction = vi
    .spyOn(PunishmentModel.db, 'transaction')
    .mockImplementation((operation) => {
      const run = queue.then(async () => {
        const execute = async () => {
          active = { ...committed };
          activeSession = {};
          return operation(activeSession as never);
        };
        try {
          let result = await execute();
          if (faults.retryCallback) {
            faults.retryCallback = false;
            result = await execute(); // first attempt aborted before retry
          }
          committed = { ...active! };
          if (faults.afterCommit) {
            faults.afterCommit = false;
            throw new Error('commit acknowledgement lost');
          }
          return result;
        } finally {
          active = undefined;
          activeSession = undefined;
        }
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    });
  const claim = vi
    .spyOn(PunishmentModel, 'updateOne')
    .mockImplementation((_filter, _update, options) => {
      expect(options?.session).toBe(activeSession);
      expect(activeSession).toBeDefined();
      const changed = active!.pending === true;
      if (changed) active!.pending = false;
      return Promise.resolve({ modifiedCount: Number(changed) }) as never;
    });
  const increment = vi
    .spyOn(AdminActionModel, 'updateOne')
    .mockImplementation((_filter, update, options) => {
      expect(options?.session).toBe(activeSession);
      expect(activeSession).toBeDefined();
      const change = update as { $inc: { count: number } };
      active!.count += change.$inc.count;
      if (faults.afterIncrement) {
        faults.afterIncrement = false;
        return Promise.reject(new Error('database unavailable after increment')) as never;
      }
      return Promise.resolve({ modifiedCount: 1 }) as never;
    });
  return {
    faults,
    transaction,
    claim,
    increment,
    read: () => committed,
    legacy: () => {
      committed.pending = undefined;
    },
  };
}

describe('MongoModerationStore transactional counts', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rolls back both writes on outage; a fresh store completes the retained work', async () => {
    const db = database();
    db.faults.afterIncrement = true;
    await expect(new MongoModerationStore().recordAdminAction('event', action)).rejects.toThrow(
      'database unavailable after increment',
    );
    expect(db.read()).toEqual({ pending: true, count: 0 });
    await new MongoModerationStore().recordAdminAction('event', action);
    expect(db.read()).toEqual({ pending: false, count: 1 });
    expect(db.transaction).toHaveBeenCalledWith(expect.any(Function), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });
  });

  it('does not repeat a committed count after its acknowledgement is lost', async () => {
    const db = database();
    db.faults.afterCommit = true;
    await expect(new MongoModerationStore().recordAdminAction('event', action)).rejects.toThrow(
      'commit acknowledgement lost',
    );
    await new MongoModerationStore().recordAdminAction('event', action);
    expect(db.read()).toEqual({ pending: false, count: 1 });
    expect(db.increment).toHaveBeenCalledTimes(1);
  });

  it('retains pending work if the transaction stops immediately after the claim', async () => {
    const db = database();
    const claim = db.claim;
    const original = claim.getMockImplementation()!;
    claim.mockImplementationOnce((...args) => {
      original(...args);
      return Promise.reject(new Error('connection lost after claim')) as never;
    });
    await expect(new MongoModerationStore().recordAdminAction('event', action)).rejects.toThrow(
      'connection lost after claim',
    );
    expect(db.read()).toEqual({ pending: true, count: 0 });
    expect(db.increment).not.toHaveBeenCalled();
    await new MongoModerationStore().recordAdminAction('event', action);
    expect(db.read()).toEqual({ pending: false, count: 1 });
  });

  it('does not double-count when the transaction callback is retried after abort', async () => {
    const db = database();
    db.faults.retryCallback = true;
    await new MongoModerationStore().recordAdminAction('event', action);
    expect(db.increment).toHaveBeenCalledTimes(2);
    expect(db.read()).toEqual({ pending: false, count: 1 });
  });

  it('serializes competing calls on the same occurrence', async () => {
    const db = database();
    await Promise.all([
      new MongoModerationStore().recordAdminAction('event', action),
      new MongoModerationStore().recordAdminAction('event', action),
    ]);
    expect(db.read()).toEqual({ pending: false, count: 1 });
    expect(db.increment).toHaveBeenCalledTimes(1);
  });

  it('leaves legacy/imported rows without a marker alone', async () => {
    const db = database();
    db.legacy();
    await new MongoModerationStore().recordAdminAction('legacy', action);
    expect(db.increment).not.toHaveBeenCalled();
  });

  it('fails closed when transactions are unavailable', async () => {
    const db = database();
    db.transaction.mockRejectedValueOnce(new Error('transactions unavailable'));
    await expect(new MongoModerationStore().recordAdminAction('event', action)).rejects.toThrow(
      'transactions unavailable',
    );
    expect(db.read()).toEqual({ pending: true, count: 0 });
    expect(db.increment).not.toHaveBeenCalled();
  });

  it('retries the whole aborted transaction once on a first-bucket duplicate-key race', async () => {
    const db = database();
    db.increment.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: 11000 }));
    await new MongoModerationStore().recordAdminAction('event', action);
    expect(db.transaction).toHaveBeenCalledTimes(2);
    expect(db.read()).toEqual({ pending: false, count: 1 });
  });

  it('bounds duplicate-key retries and preserves pending work on persistent failure', async () => {
    const db = database();
    db.increment.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: 11000 }));
    await expect(new MongoModerationStore().recordAdminAction('event', action)).rejects.toThrow(
      'duplicate key',
    );
    expect(db.transaction).toHaveBeenCalledTimes(2);
    expect(db.read()).toEqual({ pending: true, count: 0 });
  });
});
