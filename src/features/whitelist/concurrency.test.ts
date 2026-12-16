import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { OnlinePlayer, ServerLoginEvent } from '../../servers/index.js';
import { MemoryWhitelistStore, WhitelistService, type WhitelistManager } from './index.js';

const A = 'AAAAAAAAAAAAAA';
const B = 'BBBBBBBBBBBBBB';
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function player(id: string): OnlinePlayer {
  return {
    playFabId: id,
    name: id,
    ping: null,
    team: null,
    joinedAt: new Date('2026-12-14T12:00:00Z'),
  };
}
function harness() {
  const store = new MemoryWhitelistStore();
  const events = new EventEmitter();
  const online = new Map([
    ['eu', [player(A), player(B)]],
    ['na', [player(A)]],
  ]);
  const admins = new Set<string>();
  const manager = {
    getOnlinePlayers: (id) => online.get(id) ?? [],
    isLiveAdmin: (_server, id) => admins.has(id),
    send: vi.fn<WhitelistManager['send']>().mockResolvedValue('OK'),
    refreshServer: vi.fn<NonNullable<WhitelistManager['refreshServer']>>().mockResolvedValue(),
    on: (event, listener) => events.on(event, listener),
    off: (event, listener) => events.off(event, listener),
  } satisfies WhitelistManager;
  const service = new WhitelistService({
    store,
    manager,
    servers: [
      { id: 'eu', whitelist: { enabled: true } },
      { id: 'na', whitelist: { enabled: true } },
    ],
  });
  const login: ServerLoginEvent = {
    serverId: 'eu',
    serverName: 'Europe',
    player: player(A),
    event: { type: 'login', action: 'in', playFabId: A, name: A, timestamp: null, raw: '' },
  };
  return { service, store, manager, online, admins, login };
}
describe('whitelist decisions across asynchronous changes', () => {
  it.each(['disable', 'allow'] as const)(
    'observes %s while the initial refresh is pending',
    async (change) => {
      const h = harness();
      const refresh = deferred<void>();
      vi.mocked(h.manager.refreshServer).mockReturnValue(refresh.promise);
      const task = h.service.enforceOnline('eu');
      await vi.waitFor(() => expect(h.manager.refreshServer).toHaveBeenCalled());
      if (change === 'disable') await h.service.disableServer('eu');
      else {
        await h.service.addPlayer('eu', A);
        await h.service.addPlayer('eu', B);
      }
      refresh.resolve();
      await task;
      expect(h.manager.send).not.toHaveBeenCalled();
    },
  );
  it.each(['disable', 'allow', 'admin', 'leave', 'rejoin', 'restart'] as const)(
    'rechecks %s before a later kick in the batch',
    async (change) => {
      const h = harness();
      const first = deferred<string>();
      h.service.start();
      vi.mocked(h.manager.send).mockReturnValueOnce(first.promise);
      const task = h.service.enforceOnline('eu');
      await vi.waitFor(() => expect(h.manager.send).toHaveBeenCalledTimes(1));
      if (change === 'disable') await h.service.disableServer('eu');
      if (change === 'allow') await h.service.addPlayer('eu', B);
      if (change === 'admin') h.admins.add(B);
      if (change === 'leave') h.online.set('eu', [player(A)]);
      if (change === 'rejoin')
        h.online.set('eu', [
          player(A),
          { ...player(B), joinedAt: new Date('2026-12-14T13:00:00Z') },
        ]);
      if (change === 'restart') {
        h.service.stop();
        h.service.start();
      }
      first.resolve('OK');
      expect((await task).kicked).toEqual([A]);
      expect(h.manager.send).toHaveBeenCalledTimes(1);
      h.service.stop();
    },
  );
  it('discards a stale login DB snapshot after an allow operation completes', async () => {
    const h = harness();
    await h.service.enableServer('eu', { kickOnline: false });
    const old = await h.store.get('eu');
    const read = deferred<typeof old>();
    vi.spyOn(h.store, 'get').mockReturnValueOnce(read.promise);
    const task = h.service.handleLogin(h.login);
    await h.service.addPlayer('eu', A);
    read.resolve(old);
    expect((await task).action).toBe('whitelisted');
    expect(h.manager.send).not.toHaveBeenCalled();
  });
  it('does not dispatch during an unfinished mutation and isolates other servers', async () => {
    const h = harness();
    const write = deferred<Awaited<ReturnType<MemoryWhitelistStore['add']>>>();
    vi.spyOn(h.store, 'add').mockReturnValueOnce(write.promise);
    const adding = h.service.addPlayer('eu', A);
    await h.service.enforceOnline('eu');
    expect(h.manager.send).not.toHaveBeenCalled();
    await h.service.enforceOnline('na');
    expect(h.manager.send).toHaveBeenCalledWith('na', expect.stringContaining(A));
    write.resolve({
      added: true,
      record: { serverId: 'eu', enabled: true, players: [], updatedAt: new Date() },
    });
    await adding;
  });
  it('releases invalidation after a failed write so later enforcement can proceed', async () => {
    const h = harness();
    vi.spyOn(h.store, 'add').mockRejectedValueOnce(new Error('DB unavailable'));
    await expect(h.service.addPlayer('eu', A)).rejects.toThrow('DB unavailable');
    expect((await h.service.enforceOnline('eu')).kicked).toEqual([A, B]);
  });
  it('ignores a departed or replaced login session', async () => {
    const h = harness();
    h.online.set('eu', [{ ...player(A), joinedAt: new Date('2026-12-14T13:00:00Z') }]);
    expect((await h.service.handleLogin(h.login)).action).toBe('ignored');
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'does not start kicks after stop during an enable write (restart=%s)',
    async (restart) => {
      const h = harness();
      h.service.start();
      const original = h.store.setEnabled.bind(h.store);
      const write = deferred<void>();
      vi.spyOn(h.store, 'setEnabled').mockImplementationOnce(async (...args) => {
        await write.promise;
        return original(...args);
      });
      const enabling = h.service.enableServer('eu', { kickOnline: true });
      h.service.stop();
      if (restart) h.service.start();
      write.resolve();
      expect((await enabling).enforcement?.checked).toBe(0);
      expect(h.manager.send).not.toHaveBeenCalled();
      h.service.stop();
    },
  );

  it('retains the lifecycle captured before a toggle reads its current state', async () => {
    const h = harness();
    await h.service.disableServer('eu');
    const old = await h.store.get('eu');
    const read = deferred<typeof old>();
    vi.spyOn(h.store, 'get').mockReturnValueOnce(read.promise);
    h.service.start();
    const toggling = h.service.toggleServer('eu', { kickOnline: true });
    h.service.stop();
    h.service.start();
    read.resolve(old);
    expect((await toggling).enforcement?.checked).toBe(0);
    expect(h.manager.send).not.toHaveBeenCalled();
    h.service.stop();
  });

  it('rechecks a login invalidated by allowing a different player', async () => {
    const h = harness();
    const old = await h.store.get('eu');
    const read = deferred<typeof old>();
    const get = vi.spyOn(h.store, 'get').mockReturnValueOnce(read.promise);
    const task = h.service.handleLogin(h.login);
    await h.service.addPlayer('eu', B);
    read.resolve(old);
    expect((await task).action).toBe('kicked');
    expect(get).toHaveBeenCalledTimes(2);
    expect(h.manager.send).toHaveBeenCalledTimes(1);
  });

  it('bounds repeated invalidation instead of looping indefinitely', async () => {
    const h = harness();
    const original = h.store.get.bind(h.store);
    const get = vi.spyOn(h.store, 'get').mockImplementation(async (id) => {
      const old = await original(id);
      await h.service.addPlayer('eu', B);
      return old;
    });
    expect((await h.service.handleLogin(h.login)).action).toBe('ignored');
    expect(get).toHaveBeenCalledTimes(3);
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it.each([
    [B, 'kicked'],
    [A, 'whitelisted'],
  ] as const)(
    'waits for a slow write before rechecking a login (write adds %s)',
    async (added, expected) => {
      const h = harness();
      h.service.start();
      const original = h.store.add.bind(h.store);
      const write = deferred<void>();
      vi.spyOn(h.store, 'add').mockImplementationOnce(async (...args) => {
        await write.promise;
        return original(...args);
      });
      const get = vi.spyOn(h.store, 'get');
      const adding = h.service.addPlayer('eu', added);
      const task = h.service.handleLogin(h.login);
      // Let the login read finish and any immediate retries run while the write is still held.
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      await new Promise((done) => setTimeout(done, 0));
      write.resolve();
      await adding;
      expect((await task).action).toBe(expected);
      expect(get).toHaveBeenCalledTimes(2);
      expect(h.manager.send).toHaveBeenCalledTimes(expected === 'kicked' ? 1 : 0);
      h.service.stop();
    },
  );

  it('does not recheck a login after stop while it waits for a slow write', async () => {
    const h = harness();
    h.service.start();
    const original = h.store.add.bind(h.store);
    const write = deferred<void>();
    vi.spyOn(h.store, 'add').mockImplementationOnce(async (...args) => {
      await write.promise;
      return original(...args);
    });
    const get = vi.spyOn(h.store, 'get');
    const adding = h.service.addPlayer('eu', B);
    const task = h.service.handleLogin(h.login);
    await new Promise((done) => setTimeout(done, 0));
    h.service.stop();
    write.resolve();
    await adding;
    expect((await task).action).toBe('ignored');
    expect(get).toHaveBeenCalledTimes(1);
    expect(h.manager.send).not.toHaveBeenCalled();
  });

  it('reports only players actually checked when a batch stops early', async () => {
    const h = harness();
    const first = deferred<string>();
    h.manager.send.mockReturnValueOnce(first.promise);
    const task = h.service.enforceOnline('eu');
    await vi.waitFor(() => expect(h.manager.send).toHaveBeenCalledTimes(1));
    h.service.stop();
    first.resolve('OK');
    expect(await task).toMatchObject({ checked: 1, kicked: [A], failed: [] });
  });
});
