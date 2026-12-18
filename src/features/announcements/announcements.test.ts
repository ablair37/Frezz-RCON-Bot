import { EventEmitter } from 'node:events';
import { pino, type Logger } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type {
  OnlinePlayer,
  ServerLiveState,
  ServerLoginEvent,
  ServerMatchStateEvent,
  ServerStateChangeEvent,
} from '../../servers/index.js';
import {
  AnnouncementError,
  AnnouncementService,
  InMemoryAnnouncementStore,
  MAX_ANNOUNCEMENT_INTERVAL_MINUTES,
  MAX_ANNOUNCEMENT_LENGTH,
  MAX_ANNOUNCEMENT_MESSAGES,
  type AnnouncementServerConfig,
  type AnnouncementsManagerLike,
} from './index.js';

const MINUTE = 60_000;

function makeLiveState(serverId: string, connected: boolean): ServerLiveState {
  return {
    serverId,
    serverName: serverId,
    connected,
    clientState: connected ? 'authenticated' : 'disconnected',
    map: 'Contraband',
    gamemode: 'FFA',
    hostname: serverId,
    maxPlayers: 32,
    matchState: 'in_progress',
    rawMatchState: 'InProgress',
    players: new Map(),
    admins: new Set(),
    adminsKnown: true,
    adminsRefreshedAt: null,
    lastConnectedAt: connected ? new Date() : null,
    lastDisconnectedAt: null,
    downSince: null,
    downAlertSent: false,
    subscribedChannels: new Set(),
  };
}

function makePlayer(name = 'Bob', playFabId = '8DB047B901A3A6D0'): OnlinePlayer {
  return {
    playFabId,
    name,
    ping: 30,
    team: 'Team 1',
    joinedAt: new Date(),
  };
}

class FakeManager extends EventEmitter implements AnnouncementsManagerLike {
  readonly connected = new Map<string, boolean>();
  readonly players = new Map<string, OnlinePlayer[]>();
  readonly sent: { serverId: string; command: string }[] = [];
  sendImpl?: (serverId: string, command: string) => Promise<string>;

  getServerState(serverId: string): ServerLiveState | undefined {
    const isConnected = this.connected.get(serverId);
    if (isConnected === undefined) return undefined;
    return makeLiveState(serverId, isConnected);
  }

  getOnlinePlayers(serverId: string): OnlinePlayer[] {
    return this.players.get(serverId) ?? [];
  }

  send(serverId: string, command: string): Promise<string> {
    this.sent.push({ serverId, command });
    if (this.sendImpl) {
      return this.sendImpl(serverId, command);
    }
    return Promise.resolve('OK');
  }

  setConnected(serverId: string, connected: boolean, reason = 'test'): void {
    this.connected.set(serverId, connected);
    const payload: ServerStateChangeEvent = {
      serverId,
      serverName: serverId,
      connected,
      reconnected: connected,
      reason,
      state: makeLiveState(serverId, connected),
    };
    this.emit('stateChange', payload);
  }

  emitLogin(serverId: string, playerName: string, playFabId = '8DB047B901A3A6D0'): void {
    const player = makePlayer(playerName, playFabId);
    const payload: ServerLoginEvent = {
      serverId,
      serverName: serverId,
      event: {
        type: 'login',
        action: 'in',
        playFabId,
        name: playerName,
        timestamp: null,
        raw: '',
      },
      player,
    };
    this.emit('login', payload);
  }

  emitMatchState(
    serverId: string,
    state: ServerMatchStateEvent['event']['state'],
    previousState: ServerMatchStateEvent['previousState'],
  ): void {
    const payload: ServerMatchStateEvent = {
      serverId,
      serverName: serverId,
      event: {
        type: 'match_state',
        state,
        rawState: state,
        raw: `MatchState: ${state}`,
      },
      previousState,
    };
    this.emit('matchstate', payload);
  }
}

function serverCfg(
  id: string,
  overrides: Partial<NonNullable<AnnouncementServerConfig['announcements']>> = {},
): AnnouncementServerConfig {
  return {
    id,
    name: `Server ${id}`,
    announcements: {
      enabled: true,
      intervalMinutes: 10,
      order: 'sequential',
      messages: ['First message', 'Second message', 'Third message'],
      sendWhenEmpty: false,
      ...overrides,
    },
  };
}

describe('AnnouncementService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rotates messages sequentially on the configured interval and wraps around', async () => {
    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    manager.players.set('eu_1', [makePlayer()]);

    const service = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 5 })],
      manager,
      store: new InMemoryAnnouncementStore(),
      logger: pino({ level: 'silent' }),
    });

    await service.start();
    expect(manager.sent).toEqual([]);

    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(manager.sent).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: 'say First message' }]);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(manager.sent).toEqual([
      { serverId: 'eu_1', command: 'say First message' },
      { serverId: 'eu_1', command: 'say Second message' },
    ]);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(manager.sent[2]).toEqual({ serverId: 'eu_1', command: 'say Third message' });

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(manager.sent[3]).toEqual({ serverId: 'eu_1', command: 'say First message' });

    await service.stop();
  });

  it('supports random rotation while avoiding back-to-back repeats when multiple messages exist', async () => {
    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    manager.players.set('eu_1', [makePlayer()]);

    const picks = [0.0, 0.0, 0.99, 0.0];
    let pickIdx = 0;
    const service = new AnnouncementService({
      servers: [serverCfg('eu_1', { order: 'random', intervalMinutes: 1, messages: ['A', 'B'] })],
      manager,
      store: new InMemoryAnnouncementStore(),
      random: () => picks[pickIdx++] ?? 0,
    });

    await service.start();
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    await vi.advanceTimersByTimeAsync(1 * MINUTE);

    expect(manager.sent.map((s) => s.command)).toEqual(['say A', 'say B', 'say A']);
    await service.stop();
  });

  it('starts timers only while connected, pauses on disconnect, and resumes without bursting', async () => {
    const manager = new FakeManager();
    manager.connected.set('eu_1', false);
    manager.players.set('eu_1', [makePlayer()]);

    const service = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 5 })],
      manager,
      store: new InMemoryAnnouncementStore(),
    });

    await service.start();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(manager.sent).toEqual([]);

    // Connect now: schedules one fresh 5m interval.
    manager.setConnected('eu_1', true);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: 'say First message' }]);

    // Advance 3m into the next interval, then disconnect: timer must clear cleanly.
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    manager.setConnected('eu_1', false);
    expect(vi.getTimerCount()).toBe(0);

    // Stay disconnected for 1 hour: zero sends and zero timers.
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(manager.sent).toHaveLength(1);

    // Reconnect: schedules one fresh interval with NO catch-up burst.
    manager.setConnected('eu_1', true);
    expect(manager.sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(manager.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(manager.sent.map((s) => s.command)).toEqual(['say First message', 'say Second message']);

    await service.stop();
  });

  it('skips sending when 0 players are online without advancing order, unless sendWhenEmpty is true', async () => {
    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    manager.connected.set('na_1', true);
    manager.players.set('eu_1', []);
    manager.players.set('na_1', []);

    const service = new AnnouncementService({
      servers: [
        serverCfg('eu_1', { intervalMinutes: 5, sendWhenEmpty: false }),
        serverCfg('na_1', { intervalMinutes: 5, sendWhenEmpty: true, messages: ['Always up'] }),
      ],
      manager,
      store: new InMemoryAnnouncementStore(),
    });

    await service.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);

    expect(manager.sent).toEqual([{ serverId: 'na_1', command: 'say Always up' }]);

    // Player joins eu_1: next tick sends the FIRST message (index did not advance while empty).
    manager.players.set('eu_1', [makePlayer()]);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(manager.sent.filter((s) => s.serverId === 'eu_1').map((s) => s.command)).toEqual([
      'say First message',
    ]);

    await service.stop();
  });

  it('applies live add, remove, and reorder immediately and persists across restarts', async () => {
    const store = new InMemoryAnnouncementStore();
    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    manager.players.set('eu_1', [makePlayer()]);

    const service = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 5, messages: ['Alpha', 'Beta'] })],
      manager,
      store,
    });

    await service.start();
    await service.addMessage('eu_1', 'Gamma', 'admin-1');
    expect(await service.listMessages('eu_1')).toEqual(['Alpha', 'Beta', 'Gamma']);

    await service.reorderMessage('eu_1', 3, 1, 'admin-1');
    expect(await service.listMessages('eu_1')).toEqual(['Gamma', 'Alpha', 'Beta']);

    const removed = await service.removeMessage('eu_1', 2, 'admin-1');
    expect(removed).toBe('Alpha');
    expect(await service.listMessages('eu_1')).toEqual(['Gamma', 'Beta']);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(manager.sent.map((s) => s.command)).toEqual(['say Gamma']);

    await service.stop();

    // New service boots from persisted store (even after emptying the list, config seed must not return).
    const service2 = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 5, messages: ['Alpha', 'Beta'] })],
      manager,
      store,
    });
    await service2.start();
    expect(await service2.listMessages('eu_1')).toEqual(['Gamma', 'Beta']);

    await service2.removeMessage('eu_1', 1);
    await service2.removeMessage('eu_1', 1);
    await service2.stop();

    const service3 = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 5, messages: ['Alpha', 'Beta'] })],
      manager,
      store,
    });
    await service3.start();
    expect(await service3.listMessages('eu_1')).toEqual([]);
    await service3.stop();
  });

  it('sanitizes scheduled, onJoin, and onMatchStart messages and enforces the RCON length limit', async () => {
    const store = new InMemoryAnnouncementStore();
    await store.save('eu_1', ['Bad\r\nMsg;kick Bob|say hi\\there "quote"'], 'seed');

    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    manager.players.set('eu_1', [makePlayer('Alice;kick|all"\n')]);

    const service = new AnnouncementService({
      servers: [
        serverCfg('eu_1', {
          intervalMinutes: 5,
          onJoin: 'Welcome {player} to Fred Fights!',
          onMatchStart: 'Match live;\nFight fair!',
        }),
      ],
      manager,
      store,
    });

    await service.start();

    await expect(
      service.addMessage('eu_1', 'x'.repeat(MAX_ANNOUNCEMENT_LENGTH + 1)),
    ).rejects.toThrow(AnnouncementError);
    await expect(service.addMessage('eu_1', ';;|"\\')).rejects.toThrow(AnnouncementError);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(manager.sent[0]).toEqual({
      serverId: 'eu_1',
      command: 'say Bad Msg kick Bob say hi there quote',
    });

    manager.emitLogin('eu_1', 'Alice;kick|all"\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.sent[1]).toEqual({
      serverId: 'eu_1',
      command: 'say Welcome Alice kick all to Fred Fights!',
    });

    // Only transitions from non-in_progress trigger onMatchStart.
    manager.emitMatchState('eu_1', 'in_progress', 'in_progress');
    manager.emitMatchState('eu_1', 'in_progress', 'waiting_to_start');
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.sent[2]).toEqual({
      serverId: 'eu_1',
      command: 'say Match live Fight fair!',
    });

    await service.stop();
  });

  it('stops cleanly on shutdown: clears timers, detaches listeners, and bounds stalled RCON sends', async () => {
    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    manager.players.set('eu_1', [makePlayer()]);
    // Simulate a stalled RCON send that never resolves.
    manager.sendImpl = () => new Promise<string>(() => undefined);

    const service = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 1 })],
      manager,
      store: new InMemoryAnnouncementStore(),
    });

    await service.start();
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(manager.sent).toHaveLength(1);

    const stopPromise = service.stop({ timeoutMs: 250 });
    await vi.advanceTimersByTimeAsync(250);
    await stopPromise;

    // Idempotent second stop, zero timers left, and subsequent events do nothing.
    await service.stop();
    expect(vi.getTimerCount()).toBe(0);

    manager.emitLogin('eu_1', 'LatePlayer');
    manager.setConnected('eu_1', true);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(manager.sent).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not update live state when store.save fails and isolates per-server RCON send errors', async () => {
    const store = new InMemoryAnnouncementStore();
    const saveSpy = vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full'));
    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    manager.connected.set('na_1', true);
    manager.players.set('eu_1', [makePlayer()]);
    manager.players.set('na_1', [makePlayer()]);
    manager.sendImpl = (serverId) =>
      serverId === 'eu_1' ? Promise.reject(new Error('timeout')) : Promise.resolve('OK');

    const service = new AnnouncementService({
      servers: [
        serverCfg('eu_1', { intervalMinutes: 2, messages: ['Keep'] }),
        serverCfg('na_1', { intervalMinutes: 2, messages: ['NA Keep'] }),
      ],
      manager,
      store,
      logger: pino({ level: 'silent' }),
    });

    await service.start();
    await expect(service.addMessage('eu_1', 'Should Not Stick')).rejects.toThrow('disk full');
    expect(await service.listMessages('eu_1')).toEqual(['Keep']);
    saveSpy.mockRestore();

    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(manager.sent.filter((s) => s.serverId === 'na_1')).toHaveLength(1);

    // eu_1 continues ticking on schedule even after a send failure.
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(manager.sent.filter((s) => s.serverId === 'eu_1')).toHaveLength(2);

    await service.stop();
  });

  it('defaults omitted server announcements config to disabled without errors', async () => {
    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    manager.players.set('eu_1', [makePlayer()]);

    const service = new AnnouncementService({
      servers: [{ id: 'eu_1', name: 'Server eu_1' }],
      manager,
      store: new InMemoryAnnouncementStore(),
    });

    await service.start();
    expect(service.getServerConfig('eu_1')).toEqual({
      enabled: false,
      intervalMinutes: 15,
      order: 'sequential',
      messages: [],
      sendWhenEmpty: false,
    });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(manager.sent).toEqual([]);
    await service.stop();
  });

  it('clamps oversized intervalMinutes in scheduleNextTick to avoid setTimeout overflow spam', async () => {
    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    manager.players.set('eu_1', [makePlayer()]);

    const service = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 40_000, messages: ['Clamped tick'] })],
      manager,
      store: new InMemoryAnnouncementStore(),
    });

    await service.start();
    // Without clamping, 40_000 * 60_000 exceeds 32-bit setTimeout max and fires every ~1ms.
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(manager.sent).toEqual([]);

    await vi.advanceTimersByTimeAsync(MAX_ANNOUNCEMENT_INTERVAL_MINUTES * MINUTE - 1 * MINUTE);
    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: 'say Clamped tick' }]);

    await service.stop();
  });

  it('preserves concurrent edits made while start() is loading store.getAll', async () => {
    const store = new InMemoryAnnouncementStore();
    await store.save('eu_1', ['seed'], 'init');

    let resolveGetAll!: (
      records: Map<string, { serverId: string; messages: string[]; updatedAt: Date }>,
    ) => void;
    const heldGetAll = new Promise<
      Map<string, { serverId: string; messages: string[]; updatedAt: Date }>
    >((resolve) => {
      resolveGetAll = resolve;
    });
    const realGetAll = store.getAll.bind(store);
    vi.spyOn(store, 'getAll').mockImplementationOnce(async (ids) => {
      const result = await realGetAll(ids);
      return await heldGetAll.then(() => result);
    });

    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    manager.players.set('eu_1', [makePlayer()]);

    const service = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 5, messages: ['fallback'] })],
      manager,
      store,
    });

    const startPromise = service.start();
    // Concurrent edit finishes while start() is still awaiting getAll().
    await service.addMessage('eu_1', 'NEW', 'admin-1');
    expect(await service.listMessages('eu_1')).toEqual(['seed', 'NEW']);

    resolveGetAll(new Map());
    await startPromise;

    expect(await service.listMessages('eu_1')).toEqual(['seed', 'NEW']);
    expect((await store.get('eu_1'))?.messages).toEqual(['seed', 'NEW']);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(manager.sent.map((s) => s.command)).toEqual(['say seed', 'say NEW']);

    await service.stop();
  });

  it('enforces max stored messages per server and applies per-player onJoin cooldown', async () => {
    const manager = new FakeManager();
    manager.connected.set('eu_1', true);
    const service = new AnnouncementService({
      servers: [
        serverCfg('eu_1', {
          messages: Array.from({ length: MAX_ANNOUNCEMENT_MESSAGES }, (_, idx) => `Msg ${idx + 1}`),
          onJoin: 'Welcome {player}!',
        }),
      ],
      manager,
      store: new InMemoryAnnouncementStore(),
      joinCooldownMs: 60_000,
    });

    await service.start();
    await expect(service.addMessage('eu_1', 'One too many')).rejects.toThrow(AnnouncementError);

    manager.emitLogin('eu_1', 'Alice', '8DB047B901A3A6D0');
    manager.emitLogin('eu_1', 'Alice', '8db047b901a3a6d0');
    manager.emitLogin('eu_1', 'Bob', '909275ECE8FEDDB');
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.sent.map((s) => s.command)).toEqual(['say Welcome Alice!', 'say Welcome Bob!']);

    await vi.advanceTimersByTimeAsync(60_000);
    manager.emitLogin('eu_1', 'Alice', '8DB047B901A3A6D0');
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.sent.map((s) => s.command)).toEqual([
      'say Welcome Alice!',
      'say Welcome Bob!',
      'say Welcome Alice!',
    ]);

    await service.stop();
  });
});

describe('AnnouncementService rotation position across restarts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function connectedManager(...serverIds: string[]): FakeManager {
    const manager = new FakeManager();
    for (const serverId of serverIds) {
      manager.connected.set(serverId, true);
      manager.players.set(serverId, [makePlayer()]);
    }
    return manager;
  }

  function captureWarnings(): { logger: Logger; warn: Mock } {
    const warn = vi.fn();
    const logger = { child: () => ({ warn }) } as unknown as Logger;
    return { logger, warn };
  }

  it('resumes each server at its saved position after a restart', async () => {
    const store = new InMemoryAnnouncementStore();
    const servers = [
      serverCfg('eu_1', { intervalMinutes: 5 }),
      serverCfg('na_1', { intervalMinutes: 10, messages: ['NA one', 'NA two'] }),
    ];

    const manager = connectedManager('eu_1', 'na_1');
    const first = new AnnouncementService({ servers, manager, store });
    await first.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await first.stop();
    expect(manager.sent.map((s) => `${s.serverId} ${s.command}`)).toEqual([
      'eu_1 say First message',
      'na_1 say NA one',
      'eu_1 say Second message',
    ]);

    const restartedManager = connectedManager('eu_1', 'na_1');
    const restarted = new AnnouncementService({ servers, manager: restartedManager, store });
    await restarted.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(restartedManager.sent.map((s) => `${s.serverId} ${s.command}`)).toEqual([
      'eu_1 say Third message',
      'na_1 say NA two',
      'eu_1 say First message',
    ]);
    await restarted.stop();
  });

  it('saves the position a live removal shifts so a restart resumes at the same message', async () => {
    const store = new InMemoryAnnouncementStore();
    const servers = [serverCfg('eu_1', { intervalMinutes: 5 })];

    const manager = connectedManager('eu_1');
    const first = new AnnouncementService({ servers, manager, store });
    await first.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(manager.sent.map((s) => s.command)).toEqual(['say First message', 'say Second message']);
    // "Third message" is next; removing the already-sent first entry must keep it next.
    await first.removeMessage('eu_1', 1, 'admin-1');
    await first.stop();

    const restartedManager = connectedManager('eu_1');
    const restarted = new AnnouncementService({ servers, manager: restartedManager, store });
    await restarted.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(restartedManager.sent.map((s) => s.command)).toEqual(['say Third message']);
    await restarted.stop();
  });

  it('wraps a saved position that no longer fits a shorter list', async () => {
    const store = new InMemoryAnnouncementStore();
    const manager = connectedManager('eu_1');
    const first = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 5, messages: ['A', 'B', 'C', 'D'] })],
      manager,
      store,
    });
    await first.start();
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    await first.stop();

    // Config shrank to two messages while the bot was down; saved position 3 wraps to 1.
    const restartedManager = connectedManager('eu_1');
    const restarted = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 5, messages: ['Only A', 'Only B'] })],
      manager: restartedManager,
      store,
    });
    await restarted.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(restartedManager.sent.map((s) => s.command)).toEqual(['say Only B', 'say Only A']);
    await restarted.stop();
  });

  it('starts from the first message and keeps announcing when the saved position cannot load', async () => {
    const store = new InMemoryAnnouncementStore();
    const failure = new Error('mongo down');
    vi.spyOn(store, 'getRotationPositions').mockRejectedValue(failure);
    const { logger, warn } = captureWarnings();
    const manager = connectedManager('eu_1');
    const service = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 5 })],
      manager,
      store,
      logger,
    });

    await service.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(manager.sent.map((s) => s.command)).toEqual(['say First message', 'say Second message']);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure }),
      expect.stringContaining('rotation position'),
    );
    await service.stop();
  });

  it('keeps rotating in memory when saving the position fails', async () => {
    const store = new InMemoryAnnouncementStore();
    const failure = new Error('mongo down');
    const save = vi.spyOn(store, 'saveRotationPosition').mockRejectedValue(failure);
    const { logger, warn } = captureWarnings();
    const manager = connectedManager('eu_1');
    const service = new AnnouncementService({
      servers: [serverCfg('eu_1', { intervalMinutes: 5 })],
      manager,
      store,
      logger,
    });

    await service.start();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(manager.sent.map((s) => s.command)).toEqual([
      'say First message',
      'say Second message',
      'say Third message',
      'say First message',
    ]);
    expect(save).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure, serverId: 'eu_1' }),
      expect.stringContaining('rotation position'),
    );
    await service.stop();
  });
});
