import { EventEmitter } from 'node:events';
import type { Logger } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '../config/index.js';
import {
  AdminGuard,
  formatAdminGuardAlert,
  type AdminGuardAlert,
} from '../features/adminguard/index.js';
import { AdminActivityTracker } from '../features/admins/index.js';
import { createInMemoryAdminActivityStore } from '../features/admins/fixtures/in-memory-stores.js';
import {
  RconDisconnectedError,
  parseBroadcast,
  parseMatchDuration,
  parsePlayerList,
  parseServerInfo,
  type RconClientEvents,
  type RconClientOptions,
  type RconClientState,
  type SendOptions,
} from '../rcon/index.js';
import {
  LISTEN_CHANNELS,
  ServerManager,
  type RconClientLike,
  type ServerActorlessPunishmentEvent,
  type ServerAdminListDiffEvent,
  type ServerAdminListRecoveredEvent,
  type ServerAdminListStaleEvent,
  type ServerChatEvent,
  type ServerDownEvent,
  type ServerErrorEvent,
  type ServerKillfeedEvent,
  type ServerLoginEvent,
  type ServerLogoutEvent,
  type ServerMatchStateEvent,
  type ServerPunishmentEvent,
  type ServerRawBroadcastEvent,
  type ServerStateChangeEvent,
  type ServerUpEvent,
} from './index.js';

const PLAYFAB_A = '909275ECE8F12345';
const PLAYFAB_B = 'AABBCCDDEEFF0011';
const PLAYFAB_ADMIN_1 = '1122334455667788';
const PLAYFAB_ADMIN_2 = '8877665544332211';

type CommandResponder = (command: string, options?: SendOptions) => string | Promise<string>;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

class FakeRconClient extends EventEmitter<RconClientEvents> implements RconClientLike {
  state: RconClientState = 'disconnected';
  readonly sentCommands: string[] = [];
  connectCalls = 0;
  disconnectCalls = 0;
  failNextConnectWith: Error | null = null;
  autoAuthenticateOnConnect = true;
  responder: CommandResponder;

  constructor(
    public readonly options: RconClientOptions,
    responder?: CommandResponder,
  ) {
    super();
    this.responder = responder ?? ((cmd) => this.defaultRespond(cmd));
  }

  get isConnected(): boolean {
    return this.state === 'authenticated';
  }

  connect(): Promise<void> {
    this.connectCalls += 1;
    if (this.failNextConnectWith) {
      const err = this.failNextConnectWith;
      this.failNextConnectWith = null;
      this.state = 'disconnected';
      this.emit('error', err);
      this.emit('disconnect', err.message);
      return Promise.reject(err);
    }
    if (this.autoAuthenticateOnConnect) {
      this.simulateAuthenticated();
    } else {
      this.state = 'connecting';
    }
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.disconnectCalls += 1;
    this.state = 'disconnected';
    return Promise.resolve();
  }

  async send(command: string, options?: SendOptions): Promise<string> {
    if (this.state !== 'authenticated') {
      throw new RconDisconnectedError();
    }
    this.sentCommands.push(command);
    return await this.responder(command, options);
  }

  simulateAuthenticated(): void {
    this.state = 'authenticated';
    this.emit('connect');
    this.emit('authenticated');
  }

  simulateDisconnect(reason = 'socket closed'): void {
    this.state = 'disconnected';
    this.emit('disconnect', reason);
  }

  simulateBroadcast(line: string): void {
    this.emit('broadcast', line);
  }

  private defaultRespond(command: string): string {
    if (command.startsWith('listen ')) {
      return `Listening to ${command.slice('listen '.length)}`;
    }
    if (command === 'info') {
      return [
        'ServerName: Freds Fights Test',
        'Map: Contraband',
        'GameMode: Duel',
        'Players: 1/32',
      ].join('\n');
    }
    if (command === 'playerlist') {
      return `${PLAYFAB_A}, Alice, 42 ms, Team 1`;
    }
    if (command === 'adminlist') {
      return `${PLAYFAB_ADMIN_1}\n`;
    }
    if (command === 'alive') {
      return 'Alive';
    }
    return 'OK';
  }
}

function makeServerConfig(
  overrides: Partial<ServerConfig> & { id: string; name: string },
): ServerConfig {
  return {
    id: overrides.id,
    name: overrides.name,
    rcon: overrides.rcon ?? {
      host: '127.0.0.1',
      port: 27020,
      commandTimeoutMs: 5000,
      password: 'secret',
    },
    ignoreGlobalPunishments: overrides.ignoreGlobalPunishments ?? false,
    adminListSaving: overrides.adminListSaving ?? true,
    saveAdminActivity: overrides.saveAdminActivity ?? true,
    teleportSystem: overrides.teleportSystem ?? false,
    automod: overrides.automod ?? false,
    whitelist: overrides.whitelist ?? { enabled: false, kickOnlineOnEnable: true },
    killstreaks: overrides.killstreaks ?? { enabled: false, countBotKills: false },
    status: overrides.status ?? {
      updateIntervalSeconds: 60,
      showPlayerList: true,
      hideIpPort: false,
    },
    mapVote: overrides.mapVote ?? {
      enabled: false,
      voteDurationSeconds: 60,
      cooldownSeconds: 600,
      initialDelaySeconds: 120,
      threshold: 0.5,
      maps: [],
    },
    serverDown: overrides.serverDown ?? {
      afterMinutes: 5,
      channel: '100000000000000011',
      pingRoles: ['100000000000000002'],
    },
    logChannels: overrides.logChannels ?? {},
    ingameCommands: overrides.ingameCommands ?? [],
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
}

describe('ServerManager', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('isolates connections across multiple servers when one server fails to connect or send', async () => {
    const clients = new Map<string, FakeRconClient>();
    const errors: ServerErrorEvent[] = [];

    const manager = new ServerManager({
      servers: [
        makeServerConfig({ id: 'eu_1', name: 'EU #1' }),
        makeServerConfig({ id: 'na_1', name: 'NA #1' }),
      ],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts);
        if (cfg.id === 'na_1') {
          fake.failNextConnectWith = new Error('ECONNREFUSED');
        }
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('error', (evt) => errors.push(evt));

    await manager.start();
    await flushMicrotasks();

    const eu = manager.getServer('eu_1')!;
    const na = manager.getServer('na_1')!;

    expect(manager.getAllServers()).toHaveLength(2);
    expect(eu.isConnected).toBe(true);
    expect(na.isConnected).toBe(false);
    expect(eu.getState().map).toBe('Contraband');
    expect(na.getState().downSince).not.toBeNull();
    expect(errors.some((e) => e.serverId === 'na_1')).toBe(true);

    // Commands on eu_1 work independently while na_1 rejects cleanly.
    await expect(manager.send('eu_1', 'say hello')).resolves.toBe('OK');
    await expect(manager.send('na_1', 'say hello')).rejects.toThrow(RconDisconnectedError);
    await expect(manager.send('does_not_exist', 'say hello')).rejects.toThrow(/Unknown server/);

    await manager.stop();
  });

  it('re-issues listen for chat, login, punishment, matchstate, and killfeed after every auth and reconnect', async () => {
    const clients = new Map<string, FakeRconClient>();
    const stateChanges: ServerStateChangeEvent[] = [];

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts);
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('stateChange', (evt) => stateChanges.push(evt));

    await manager.start();
    await flushMicrotasks();

    const fake = clients.get('eu_1')!;
    const expectedListens = LISTEN_CHANNELS.map((ch) => `listen ${ch}`);

    expect(fake.sentCommands.slice(0, 5)).toEqual(expectedListens);
    expect([...manager.getServer('eu_1')!.getState().subscribedChannels]).toEqual([
      ...LISTEN_CHANNELS,
    ]);
    expect(stateChanges[0]).toMatchObject({
      serverId: 'eu_1',
      connected: true,
      reconnected: false,
    });

    // Simulate drop and subsequent reconnect.
    fake.sentCommands.length = 0;
    fake.simulateDisconnect('timeout');
    await flushMicrotasks();

    expect(manager.getServer('eu_1')!.isConnected).toBe(false);
    expect(manager.getServer('eu_1')!.getState().subscribedChannels.size).toBe(0);

    fake.simulateAuthenticated();
    await flushMicrotasks();

    expect(fake.sentCommands.slice(0, 5)).toEqual(expectedListens);
    expect([...manager.getServer('eu_1')!.getState().subscribedChannels]).toEqual([
      ...LISTEN_CHANNELS,
    ]);
    expect(stateChanges.at(-1)).toMatchObject({
      serverId: 'eu_1',
      connected: true,
      reconnected: true,
    });

    await manager.stop();
  });

  it('handles partial/failed listen responses without crashing or aborting remaining subscriptions', async () => {
    const errors: ServerErrorEvent[] = [];
    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
      clientFactory: (opts) =>
        new FakeRconClient(opts, (cmd) => {
          if (cmd === 'listen killfeed') return 'Unknown command: listen killfeed';
          if (cmd === 'listen punishment') throw new Error('Transient parse failure');
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'info') return 'Map: Grad\nGameMode: Frontline';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return 'No admins found in admin list\n';
          return 'OK';
        }),
    });

    manager.on('error', (evt) => errors.push(evt));

    await manager.start();
    await flushMicrotasks();

    const state = manager.getServer('eu_1')!.getState();
    expect(state.subscribedChannels.has('chat')).toBe(true);
    expect(state.subscribedChannels.has('login')).toBe(true);
    expect(state.subscribedChannels.has('matchstate')).toBe(true);
    expect(state.subscribedChannels.has('punishment')).toBe(false);
    expect(state.subscribedChannels.has('killfeed')).toBe(false);
    expect(state.map).toBe('Grad');
    expect(errors.map((e) => e.context)).toEqual(['listen:punishment', 'listen:killfeed']);

    await manager.stop();
  });

  it('keeps actorless punishment observations separate from attributed events and direct replies', async () => {
    const base = makeServerConfig({ id: 'eu_1', name: 'EU #1' });
    const other = makeServerConfig({ id: 'eu_2', name: 'EU #2' });
    const enablesActorless = (server: ServerConfig): ServerConfig => ({
      ...server,
      rcon: { ...server.rcon, actorlessPunishments: true },
    });
    const clients = new Map<string, FakeRconClient>();
    const manager = new ServerManager({
      servers: [enablesActorless(base), enablesActorless(other)],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts);
        clients.set(cfg.id, fake);
        return fake;
      },
    });
    try {
      await manager.start();
      await flushMicrotasks();
      const fake = clients.get(base.id)!;
      const fakeOther = clients.get(other.id)!;
      const observed = vi.fn<(payload: ServerActorlessPunishmentEvent) => void>();
      const attributed = vi.fn();
      const dispatched = vi.fn();
      manager.on('actorlessPunishment', observed);
      manager.on('punishment', attributed);
      const line = 'Punishment: Banned PlayFab ID ' + PLAYFAB_A + ', duration: 1, reason fixture.';
      fake.simulateBroadcast(line);
      expect(observed).toHaveBeenLastCalledWith(
        expect.objectContaining({ correlation: 'unknown' }),
      );
      fake.responder = (_cmd, options) => {
        options?.onDispatched?.();
        fakeOther.simulateBroadcast(line);
        fake.simulateBroadcast(line.replace('duration: 1', 'duration: 2'));
        fake.simulateBroadcast(line);
        return 'Ban processed successfully';
      };
      await expect(
        manager.send(base.id, 'ban ' + PLAYFAB_A + ' 1 fixture', { onDispatched: dispatched }),
      ).resolves.toBe('Ban processed successfully');
      expect(dispatched).toHaveBeenCalledOnce();
      expect(observed.mock.calls.map(([e]) => [e.serverId, e.correlation])).toEqual([
        [base.id, 'unknown'],
        [other.id, 'unknown'],
        [base.id, 'unknown'],
        [base.id, 'possible_bot_echo'],
      ]);
      expect(attributed).not.toHaveBeenCalled();

      for (const refusal of ['Ban failed: invalid player', 'Player not found.\0']) {
        fake.responder = (_cmd, options) => {
          options?.onDispatched?.();
          return refusal;
        };
        await expect(manager.send(base.id, 'ban ' + PLAYFAB_A + ' 1 fixture')).resolves.toBe(
          refusal,
        );
        fake.simulateBroadcast(line);
        expect(observed).toHaveBeenLastCalledWith(
          expect.objectContaining({ correlation: 'unknown' }),
        );
      }

      for (const unclear of ['', 'OK', 'Ban failed.\nBan processed successfully.']) {
        fake.responder = (_cmd, options) => {
          options?.onDispatched?.();
          return unclear;
        };
        await expect(
          manager.send(base.id, 'ban ' + PLAYFAB_A + ' 1 fixture'),
        ).rejects.toMatchObject({
          name: 'RconPunishmentUnconfirmedError',
        });
        fake.simulateBroadcast(line);
        expect(observed).toHaveBeenLastCalledWith(
          expect.objectContaining({ correlation: 'unknown' }),
        );
      }
      expect(attributed).not.toHaveBeenCalled();
    } finally {
      await manager.stop();
    }
  });

  it('parses broadcasts into strongly typed per-server events and updates live state incrementally', async () => {
    const clients = new Map<string, FakeRconClient>();
    const chats: ServerChatEvent[] = [];
    const logins: ServerLoginEvent[] = [];
    const logouts: ServerLogoutEvent[] = [];
    const punishments: ServerPunishmentEvent[] = [];
    const matchstates: ServerMatchStateEvent[] = [];
    const killfeeds: ServerKillfeedEvent[] = [];
    const rawBroadcasts: ServerRawBroadcastEvent[] = [];

    let currentMap = 'Contraband';
    let currentPlayerList = `${PLAYFAB_A}, Alice, 35 ms, Team 1`;

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'info')
            return `ServerName: EU #1\nMap: ${currentMap}\nGameMode: Duel\nPlayers: 1/32`;
          if (cmd === 'playerlist') return currentPlayerList;
          if (cmd === 'adminlist') return `${PLAYFAB_ADMIN_1}\n`;
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('chat', (e) => chats.push(e));
    manager.on('login', (e) => logins.push(e));
    manager.on('logout', (e) => logouts.push(e));
    manager.on('punishment', (e) => punishments.push(e));
    manager.on('matchstate', (e) => matchstates.push(e));
    manager.on('killfeed', (e) => killfeeds.push(e));
    manager.on('rawBroadcast', (e) => rawBroadcasts.push(e));

    await manager.start();
    await flushMicrotasks();

    const fake = clients.get('eu_1')!;

    // Initial state from refresh
    expect(manager.getOnlinePlayers('eu_1')).toHaveLength(1);
    expect(manager.findOnlinePlayer(PLAYFAB_A)).toMatchObject({
      serverId: 'eu_1',
      player: { playFabId: PLAYFAB_A, name: 'Alice', ping: 35, team: 'Team 1' },
    });
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_B)).toBe(false);

    // Login broadcast adds player incrementally
    currentPlayerList = `${PLAYFAB_A}, Alice, 35 ms, Team 1\n${PLAYFAB_B}, Bob, 50 ms, Team 2`;
    fake.simulateBroadcast(`Login: 2026.12.14-12.01.00: Bob (${PLAYFAB_B}) logged in`);
    expect(logins).toHaveLength(1);
    expect(logins[0]).toMatchObject({
      serverId: 'eu_1',
      event: { type: 'login', action: 'in', playFabId: PLAYFAB_B, name: 'Bob' },
      player: { playFabId: PLAYFAB_B, name: 'Bob' },
    });
    expect(manager.findOnlinePlayer(PLAYFAB_B)?.player.name).toBe('Bob');
    expect(manager.getOnlinePlayers('eu_1')).toHaveLength(2);

    // Chat broadcast
    fake.simulateBroadcast(`Chat: ${PLAYFAB_B}, Bob, (ALL) hello knights`);
    expect(chats).toHaveLength(1);
    expect(chats[0]?.event).toMatchObject({
      playFabId: PLAYFAB_B,
      name: 'Bob',
      channel: 'ALL',
      message: 'hello knights',
    });

    // Punishment broadcast
    fake.simulateBroadcast(
      `Punishment: Admin ModOne (${PLAYFAB_ADMIN_1}) muted player ${PLAYFAB_B} (Duration: 60, Reason: spam)`,
    );
    expect(punishments).toHaveLength(1);
    expect(punishments[0]?.event).toMatchObject({
      action: 'mute',
      adminId: PLAYFAB_ADMIN_1,
      targetId: PLAYFAB_B,
      durationMinutes: 60,
      reason: 'spam',
    });

    // Killfeed broadcast
    fake.simulateBroadcast(
      `Killfeed: 2026.12.14-12.02.00: ${PLAYFAB_A} (Alice) killed ${PLAYFAB_B} (Bob)`,
    );
    expect(killfeeds).toHaveLength(1);
    expect(killfeeds[0]?.event).toMatchObject({
      suicide: false,
      killerId: PLAYFAB_A,
      victimId: PLAYFAB_B,
    });

    // MatchState broadcast updates state and refreshes info (map change)
    currentMap = 'Camp';
    fake.simulateBroadcast('MatchState: In progress');
    await flushMicrotasks();
    expect(matchstates).toHaveLength(1);
    expect(matchstates[0]).toMatchObject({
      previousState: null,
      event: { state: 'in_progress', rawState: 'In progress' },
    });
    expect(manager.getServer('eu_1')!.getState().matchState).toBe('in_progress');
    expect(manager.getServer('eu_1')!.getState().map).toBe('Camp');

    // Logout broadcast removes player
    fake.simulateBroadcast(`Login: 2026.12.14-12.03.00: Bob (${PLAYFAB_B}) logged out`);
    expect(logouts).toHaveLength(1);
    expect(logouts[0]?.player?.playFabId).toBe(PLAYFAB_B);
    expect(manager.findOnlinePlayer(PLAYFAB_B)).toBeNull();

    // Unknown broadcast emits rawBroadcast with unknown event without throwing
    fake.simulateBroadcast('WeirdLine: something unexpected');
    expect(rawBroadcasts.at(-1)).toMatchObject({
      serverId: 'eu_1',
      raw: 'WeirdLine: something unexpected',
      unknown: { type: 'unknown', raw: 'WeirdLine: something unexpected' },
    });

    await manager.stop();
  });

  it('fires serverDown after configured minutes with ping roles, and serverUp on recovery', async () => {
    const clients = new Map<string, FakeRconClient>();
    const downs: ServerDownEvent[] = [];
    const ups: ServerUpEvent[] = [];

    const manager = new ServerManager({
      servers: [
        makeServerConfig({
          id: 'eu_1',
          name: 'EU #1',
          serverDown: {
            afterMinutes: 3,
            channel: '100000000000000099',
            pingRoles: ['100000000000000002', '100000000000000005'],
          },
        }),
      ],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts);
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('serverDown', (e) => downs.push(e));
    manager.on('serverUp', (e) => ups.push(e));

    await manager.start();
    await flushMicrotasks();

    const fake = clients.get('eu_1')!;

    // First disconnect: reconnect BEFORE threshold => no serverDown and no serverUp.
    fake.simulateDisconnect('brief blip');
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(downs).toHaveLength(0);

    fake.simulateAuthenticated();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(downs).toHaveLength(0);
    expect(ups).toHaveLength(0);

    // Second disconnect: stay down past 3 minutes => serverDown fires once.
    fake.simulateDisconnect('network outage');
    await vi.advanceTimersByTimeAsync(3 * 60_000 - 1);
    expect(downs).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(downs).toHaveLength(1);
    expect(downs[0]).toMatchObject({
      serverId: 'eu_1',
      serverName: 'EU #1',
      afterMinutes: 3,
      channelId: '100000000000000099',
      pingRoleIds: ['100000000000000002', '100000000000000005'],
      reason: 'network outage',
    });
    expect(manager.getServer('eu_1')!.getState().downAlertSent).toBe(true);

    // Additional disconnects while already down must not duplicate serverDown.
    fake.simulateDisconnect('still down');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(downs).toHaveLength(1);

    // Recovery emits serverUp with accurate downtime.
    fake.simulateAuthenticated();
    await flushMicrotasks();
    expect(ups).toHaveLength(1);
    expect(ups[0]).toMatchObject({
      serverId: 'eu_1',
      serverName: 'EU #1',
      downtimeMs: 8 * 60_000,
      channelId: '100000000000000099',
      pingRoleIds: ['100000000000000002', '100000000000000005'],
    });
    expect(manager.getServer('eu_1')!.getState().downAlertSent).toBe(false);
    expect(manager.getServer('eu_1')!.getState().downSince).toBeNull();

    await manager.stop();
  });

  it('derives fallback down-alert ping roles from global discord roles with receiveMentions', async () => {
    const clients = new Map<string, FakeRconClient>();
    const downs: ServerDownEvent[] = [];

    const manager = new ServerManager({
      servers: [
        makeServerConfig({
          id: 'na_1',
          name: 'NA #1',
          serverDown: { afterMinutes: 1, pingRoles: [] },
        }),
      ],
      discordRoles: [
        { ids: ['100000000000000002'], receiveMentions: true },
        { ids: ['100000000000000003'], receiveMentions: true, servers: ['eu_1'] },
        { ids: ['100000000000000004'], receiveMentions: false },
        { ids: ['100000000000000005'], receiveMentions: true, servers: ['na_1'] },
      ],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts);
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('serverDown', (e) => downs.push(e));
    await manager.start();
    await flushMicrotasks();

    clients.get('na_1')!.simulateDisconnect('down');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(downs).toHaveLength(1);
    expect(downs[0]?.pingRoleIds).toEqual(['100000000000000002', '100000000000000005']);

    await manager.stop();
  });

  it('runs periodic keepalive and emits adminListDiff when adminlist changes, with concurrent refresh guarding', async () => {
    const clients = new Map<string, FakeRconClient>();
    const diffs: ServerAdminListDiffEvent[] = [];
    let adminsReply = `${PLAYFAB_ADMIN_1}\n`;
    let resolveSlowInfo: ((value: string) => void) | null = null;
    let infoCalls = 0;

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 30_000,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'alive') return 'Alive';
          if (cmd === 'info') {
            infoCalls += 1;
            if (infoCalls === 2) {
              return new Promise<string>((resolve) => {
                resolveSlowInfo = resolve;
              });
            }
            return 'Map: Contraband\nGameMode: Duel';
          }
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return adminsReply;
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('adminListDiff', (e) => diffs.push(e));

    await manager.start();
    await flushMicrotasks();

    // Initial adminlist load should NOT emit a diff.
    expect(diffs).toHaveLength(0);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);

    // Concurrent refreshState calls coalesce into one in-flight refresh.
    adminsReply = `${PLAYFAB_ADMIN_2}\n`;
    const p1 = manager.getServer('eu_1')!.refreshState();
    const p2 = manager.getServer('eu_1')!.refreshState();
    expect(infoCalls).toBe(2);

    resolveSlowInfo!('Map: Grad\nGameMode: Frontline');
    await Promise.all([p1, p2]);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({
      serverId: 'eu_1',
      added: [PLAYFAB_ADMIN_2],
      removed: [PLAYFAB_ADMIN_1],
    });
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_2)).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(false);

    // Periodic interval fires alive + refresh.
    const fake = clients.get('eu_1')!;
    fake.sentCommands.length = 0;
    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks();

    expect(fake.sentCommands).toEqual(['alive', 'info', 'playerlist', 'adminlist']);

    await manager.stop();
  });

  it('triggers reconnect when keepalive returns "Not connected"', async () => {
    const clients = new Map<string, FakeRconClient>();
    let aliveReply = 'Not connected';

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 10_000,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'alive') return aliveReply;
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return '';
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    await manager.start();
    await flushMicrotasks();

    const fake = clients.get('eu_1')!;
    expect(fake.connectCalls).toBe(1);

    aliveReply = 'Not connected';
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();

    expect(fake.disconnectCalls).toBe(1);
    expect(fake.connectCalls).toBe(2);

    await manager.stop();
  });

  it('clears all timers and intervals cleanly on stop()', async () => {
    const clients = new Map<string, FakeRconClient>();
    const downs: ServerDownEvent[] = [];

    const manager = new ServerManager({
      servers: [
        makeServerConfig({
          id: 'eu_1',
          name: 'EU #1',
          serverDown: { afterMinutes: 1, pingRoles: ['100000000000000002'] },
        }),
      ],
      refreshIntervalMs: 5_000,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts);
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('serverDown', (e) => downs.push(e));
    await manager.start();
    await flushMicrotasks();

    const fake = clients.get('eu_1')!;
    fake.simulateDisconnect('outage');
    await manager.stop();

    // Advancing past down timer and refresh interval after stop produces no events or commands.
    fake.sentCommands.length = 0;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(downs).toHaveLength(0);
    expect(fake.sentCommands).toHaveLength(0);
    expect(fake.disconnectCalls).toBe(1);
  });

  it('rejects duplicate server IDs in constructor', () => {
    expect(
      () =>
        new ServerManager({
          servers: [
            makeServerConfig({ id: 'eu_1', name: 'EU #1' }),
            makeServerConfig({ id: 'eu_1', name: 'EU #1 dup' }),
          ],
        }),
    ).toThrow(/Duplicate server id/);
  });

  it('finds players across multiple servers and isolates throwing event listeners', async () => {
    const clients = new Map<string, FakeRconClient>();
    const errors: ServerErrorEvent[] = [];
    const seenChats: ServerChatEvent[] = [];

    const manager = new ServerManager({
      servers: [
        makeServerConfig({ id: 'eu_1', name: 'EU #1' }),
        makeServerConfig({ id: 'na_1', name: 'NA #1' }),
      ],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'info') return `Map: ${cfg.id === 'eu_1' ? 'Contraband' : 'Camp'}`;
          if (cmd === 'playerlist') {
            return cfg.id === 'eu_1'
              ? `${PLAYFAB_A}, Alice, 25 ms, Team 1`
              : `${PLAYFAB_A}, Alice, 90 ms, Team 2\n${PLAYFAB_B}, Bob, 40 ms, Team 1`;
          }
          if (cmd === 'adminlist') return '';
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('error', (e) => errors.push(e));
    manager.on('chat', () => {
      throw new Error('bad consumer');
    });
    manager.on('chat', (evt) => seenChats.push(evt));

    await manager.start();
    await flushMicrotasks();

    expect(manager.findOnlinePlayerAll(PLAYFAB_A).map((m) => m.serverId)).toEqual(['eu_1', 'na_1']);
    expect(manager.findOnlinePlayer(PLAYFAB_B)?.serverId).toBe('na_1');

    // Throwing listener on chat must not prevent subsequent listeners or other servers from receiving events.
    clients.get('eu_1')!.simulateBroadcast(`Chat: ${PLAYFAB_A}, Alice, (ALL) ping`);
    expect(seenChats).toHaveLength(1);
    expect(errors.some((e) => e.context === 'managerListener:chat')).toBe(true);

    await manager.stop();
  });

  it('normalizes mixed-case PlayFab IDs across adminlist, playerlist, login/logout, and lookups', async () => {
    const clients = new Map<string, FakeRconClient>();
    const logouts: ServerLogoutEvent[] = [];

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return `${PLAYFAB_A.toLowerCase()}, Alice, 30 ms, Team 1`;
          if (cmd === 'adminlist') return `${PLAYFAB_ADMIN_1.toLowerCase()}, ModOne\n`;
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('logout', (evt) => logouts.push(evt));

    await manager.start();
    await flushMicrotasks();

    // Admin lookup works regardless of case when adminlist returned lowercase.
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1.toLowerCase())).toBe(true);
    expect(manager.getServer('eu_1')!.getAdmins().has(PLAYFAB_ADMIN_1)).toBe(true);

    // Player lookup works regardless of case when playerlist returned lowercase.
    expect(manager.findOnlinePlayer(PLAYFAB_A)?.player.playFabId).toBe(PLAYFAB_A);
    expect(manager.findOnlinePlayer(PLAYFAB_A.toLowerCase())?.player.name).toBe('Alice');
    expect(manager.findOnlinePlayerAll(PLAYFAB_A.toLowerCase())).toHaveLength(1);

    // Login in lowercase + lookup in uppercase + logout in mixed case removes the same player entry.
    const fake = clients.get('eu_1')!;
    fake.simulateBroadcast(
      `Login: 2026.12.14-12.01.00: Bob (${PLAYFAB_B.toLowerCase()}) logged in`,
    );
    expect(manager.findOnlinePlayer(PLAYFAB_B)?.player.playFabId).toBe(PLAYFAB_B);
    expect(manager.getServer('eu_1')!.getOnlinePlayer('aAbBcCdDeEfF0011')?.name).toBe('Bob');

    fake.simulateBroadcast('Login: 2026.12.14-12.02.00: Bob (aAbBcCdDeEfF0011) logged out');
    expect(logouts).toHaveLength(1);
    expect(logouts[0]?.player?.playFabId).toBe(PLAYFAB_B);
    expect(manager.findOnlinePlayer(PLAYFAB_B)).toBeNull();

    await manager.stop();
  });

  it('clears players on disconnect, returns null from isLiveAdmin until adminlist refreshes, and diffs retained admins on reconnect', async () => {
    const clients = new Map<string, FakeRconClient>();
    const diffs: ServerAdminListDiffEvent[] = [];
    let adminlistDeferred: Deferred<string> | null = null;
    let deferNextAdminlist = false;

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'info') return 'Map: Contraband\nGameMode: Duel';
          if (cmd === 'playerlist') return `${PLAYFAB_A}, Alice, 30 ms, Team 1`;
          if (cmd === 'adminlist') {
            if (deferNextAdminlist) {
              deferNextAdminlist = false;
              adminlistDeferred = makeDeferred<string>();
              return adminlistDeferred.promise;
            }
            return `${PLAYFAB_ADMIN_1}\n`;
          }
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('adminListDiff', (e) => diffs.push(e));

    await manager.start();
    await flushMicrotasks();

    const fake = clients.get('eu_1')!;
    const server = manager.getServer('eu_1')!;

    // Initially connected with players and known admin list.
    expect(manager.getOnlinePlayers('eu_1')).toHaveLength(1);
    expect(server.getState().adminsKnown).toBe(true);
    expect(server.getState().adminsRefreshedAt).toBeInstanceOf(Date);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);

    // Disconnect: stale players are cleared and lookups return nothing; admins retained for diff but marked unknown.
    fake.simulateDisconnect('outage');
    await flushMicrotasks();

    expect(manager.getOnlinePlayers('eu_1')).toEqual([]);
    expect(server.getOnlinePlayer(PLAYFAB_A)).toBeUndefined();
    expect(manager.findOnlinePlayer(PLAYFAB_A)).toBeNull();
    expect(manager.findOnlinePlayerAll(PLAYFAB_A)).toEqual([]);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBeNull();
    expect(server.getState().adminsKnown).toBe(false);
    expect(server.getState().adminsRefreshedAt).toBeNull();
    expect(server.getState().players.size).toBe(0);
    // Old admin set kept only for reconnect diffing.
    expect(server.getState().admins.has(PLAYFAB_ADMIN_1)).toBe(true);
    expect(server.getAdmins().has(PLAYFAB_ADMIN_1)).toBe(true);

    // Reconnect: while adminlist refresh is still in flight, isLiveAdmin must return null (not false).
    deferNextAdminlist = true;
    fake.simulateAuthenticated();
    await flushMicrotasks();

    expect(server.getState().connected).toBe(true);
    expect(server.getState().adminsKnown).toBe(false);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBeNull();
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_2)).toBeNull();

    // Complete the deferred adminlist with a changed admin set -> known + diff emitted.
    adminlistDeferred!.resolve(`${PLAYFAB_ADMIN_2}\n`);
    await flushMicrotasks();

    expect(server.getState().adminsKnown).toBe(true);
    expect(server.getState().adminsRefreshedAt).toBeInstanceOf(Date);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_2)).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(false);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({
      serverId: 'eu_1',
      added: [PLAYFAB_ADMIN_2],
      removed: [PLAYFAB_ADMIN_1],
    });

    // Connection comes back with fresh players.
    expect(manager.getOnlinePlayers('eu_1')).toHaveLength(1);
    expect(manager.findOnlinePlayer(PLAYFAB_A)?.player.name).toBe('Alice');

    await manager.stop();
  });

  it('returns null from ServerManager.isLiveAdmin for unknown server IDs', () => {
    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
    });
    expect(manager.isLiveAdmin('missing', PLAYFAB_ADMIN_1)).toBeNull();
  });

  it('queues one follow-up refresh when matchstate changes during an in-flight refresh', async () => {
    const clients = new Map<string, FakeRconClient>();
    let infoCall = 0;
    let deferredInfo: Deferred<string> | null = null;

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'info') {
            infoCall += 1;
            if (infoCall === 1) return 'Map: Contraband';
            if (infoCall === 2) {
              deferredInfo = makeDeferred<string>();
              return deferredInfo.promise;
            }
            return 'Map: Camp';
          }
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return '';
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    await manager.start();
    await flushMicrotasks();

    const fake = clients.get('eu_1')!;
    const server = manager.getServer('eu_1')!;
    expect(server.getState().map).toBe('Contraband');
    expect(infoCall).toBe(1);

    // Start a refresh whose `info` response is held open.
    const inFlight = server.refreshState();
    expect(infoCall).toBe(2);

    // Two matchstate broadcasts while refresh is in flight queue only one follow-up refresh.
    fake.simulateBroadcast('MatchState: In progress');
    fake.simulateBroadcast('MatchState: Waiting to start');

    // Complete the in-flight refresh with old map; queued follow-up must run immediately after.
    deferredInfo!.resolve('Map: Contraband');
    await inFlight;

    expect(infoCall).toBe(3);
    expect(server.getState().map).toBe('Camp');

    await manager.stop();
  });

  it('retries failed listen subscriptions on the next periodic tick until all channels are subscribed', async () => {
    const clients = new Map<string, FakeRconClient>();
    const errors: ServerErrorEvent[] = [];
    let killfeedListenSucceeds = false;

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 10_000,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd === 'listen killfeed') {
            return killfeedListenSucceeds ? 'Listening' : 'Unknown command: listen killfeed';
          }
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'alive') return 'Alive';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return '';
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    manager.on('error', (e) => errors.push(e));

    await manager.start();
    await flushMicrotasks();

    const fake = clients.get('eu_1')!;
    const server = manager.getServer('eu_1')!;
    expect(server.getState().subscribedChannels.size).toBe(LISTEN_CHANNELS.length - 1);
    expect(server.getState().subscribedChannels.has('killfeed')).toBe(false);
    expect(errors.some((e) => e.context === 'listen:killfeed')).toBe(true);

    // Next periodic tick should retry only the missing channel.
    killfeedListenSucceeds = true;
    fake.sentCommands.length = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();

    expect(fake.sentCommands).toContain('listen killfeed');
    expect(fake.sentCommands.filter((c) => c.startsWith('listen '))).toEqual(['listen killfeed']);
    expect(server.getState().subscribedChannels.size).toBe(LISTEN_CHANNELS.length);
    expect(server.getState().subscribedChannels.has('killfeed')).toBe(true);

    await manager.stop();
  });

  it('applies verified admin cache mutations through ServerManager.setLiveAdmin', async () => {
    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
      clientFactory: (opts) =>
        new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'adminlist') return 'No admins found in admin list\n';
          return 'OK';
        }),
    });

    await manager.start();
    await flushMicrotasks();
    // Confirm the initial empty adminlist with a second read.
    await manager.refreshServer('eu_1');

    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(false);
    expect(manager.setLiveAdmin('eu_1', PLAYFAB_ADMIN_1.toLowerCase(), true)).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);
    expect(manager.getServer('eu_1')!.getAdmins().has(PLAYFAB_ADMIN_1)).toBe(true);
    expect(manager.setLiveAdmin('eu_1', PLAYFAB_ADMIN_1, false)).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(false);
    expect(manager.setLiveAdmin('unknown', PLAYFAB_ADMIN_1, true)).toBe(false);

    await manager.stop();
  });

  it('re-exports Mordhau parser helpers from src/rcon/index.ts', () => {
    expect(typeof parseBroadcast).toBe('function');
    expect(typeof parsePlayerList).toBe('function');
    expect(typeof parseServerInfo).toBe('function');
    expect(typeof parseMatchDuration).toBe('function');
  });

  it('rejects resolved error and malformed adminlist responses after a populated list without wiping trusted admins or emitting removals', async () => {
    const diffs: ServerAdminListDiffEvent[] = [];
    const errors: ServerErrorEvent[] = [];
    let adminlistReply = `${PLAYFAB_ADMIN_1}\n`;

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
      clientFactory: (opts) =>
        new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return adminlistReply;
          return 'OK';
        }),
    });
    manager.on('adminListDiff', (diff) => diffs.push(diff));
    manager.on('error', (err) => errors.push(err));

    await manager.start();
    await flushMicrotasks();

    const server = manager.getServer('eu_1')!;
    const initialState = server.getState();
    expect(initialState.adminsKnown).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);
    expect(initialState.adminsRefreshedAt).not.toBeNull();
    const initialRefreshedAt = initialState.adminsRefreshedAt!.getTime();

    // Resolved error reply: mark unknown/stale, keep last trusted set, emit error, emit zero diffs.
    vi.advanceTimersByTime(5_000);
    adminlistReply = 'Error: not authenticated';
    await manager.refreshServer('eu_1');

    const afterError = server.getState();
    expect(afterError.adminsKnown).toBe(false);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBeNull();
    expect(afterError.admins).toEqual(new Set([PLAYFAB_ADMIN_1]));
    expect(afterError.adminsRefreshedAt?.getTime()).toBe(initialRefreshedAt);
    expect(diffs).toHaveLength(0);
    expect(errors.filter((e) => e.context === 'refresh:adminlist')).toHaveLength(1);

    // Malformed reply keeps the same fail-closed invariants.
    vi.advanceTimersByTime(5_000);
    adminlistReply = '100000000000000001';
    await manager.refreshServer('eu_1');
    expect(server.getState().adminsKnown).toBe(false);
    expect(server.getState().admins).toEqual(new Set([PLAYFAB_ADMIN_1]));
    expect(server.getState().adminsRefreshedAt?.getTime()).toBe(initialRefreshedAt);
    expect(diffs).toHaveLength(0);
    expect(errors.filter((e) => e.context === 'refresh:adminlist')).toHaveLength(2);

    // Healthy populated reply restores adminsKnown and advances adminsRefreshedAt without synthetic diffs.
    vi.advanceTimersByTime(5_000);
    adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    await manager.refreshServer('eu_1');
    const recovered = server.getState();
    expect(recovered.adminsKnown).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);
    expect(recovered.adminsRefreshedAt!.getTime()).toBeGreaterThan(initialRefreshedAt);
    expect(diffs).toHaveLength(0);

    // First empty reply after a populated list must NOT wipe immediately; it stays unknown until confirmed.
    adminlistReply = 'There are no admins';
    await manager.refreshServer('eu_1');
    expect(server.getState().adminsKnown).toBe(false);
    expect(server.getState().admins).toEqual(new Set([PLAYFAB_ADMIN_1]));
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBeNull();
    expect(diffs).toHaveLength(0);

    // Second consecutive legitimate empty reply confirms empty and emits the real removal diff without error.
    await manager.refreshServer('eu_1');
    expect(server.getState().adminsKnown).toBe(true);
    expect(server.getState().admins.size).toBe(0);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(false);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.removed).toEqual([PLAYFAB_ADMIN_1]);
    expect(errors.filter((e) => e.context === 'refresh:adminlist')).toHaveLength(2);

    await manager.stop();
  });

  it('marks admin state unknown/stale when adminlist promise rejects and retries on the retry timer', async () => {
    const diffs: ServerAdminListDiffEvent[] = [];
    const errors: ServerErrorEvent[] = [];
    let mode: 'ok' | 'reject' = 'ok';

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 30_000,
      adminRefreshRetryMs: 2_000,
      clientFactory: (opts) =>
        new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'alive') return 'Alive';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') {
            if (mode === 'reject') return Promise.reject(new Error('adminlist timed out'));
            return `${PLAYFAB_ADMIN_1}\n`;
          }
          return 'OK';
        }),
    });
    manager.on('adminListDiff', (diff) => diffs.push(diff));
    manager.on('error', (err) => errors.push(err));

    await manager.start();
    await flushMicrotasks();

    const server = manager.getServer('eu_1')!;
    const firstRefreshedAt = server.getState().adminsRefreshedAt!.getTime();
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);

    // Rejected adminlist must clear adminsKnown and schedule retry.
    mode = 'reject';
    vi.advanceTimersByTime(1_000);
    await manager.refreshServer('eu_1');
    expect(server.getState().adminsKnown).toBe(false);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBeNull();
    expect(server.getState().admins).toEqual(new Set([PLAYFAB_ADMIN_1]));
    expect(server.getState().adminsRefreshedAt?.getTime()).toBe(firstRefreshedAt);
    expect(diffs).toHaveLength(0);
    expect(errors.filter((e) => e.context === 'refresh:adminlist')).toHaveLength(1);

    // Retry fires after 2s (long before 30s periodic tick) and restores known state cleanly.
    mode = 'ok';
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    expect(server.getState().adminsKnown).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);
    expect(server.getState().adminsRefreshedAt!.getTime()).toBeGreaterThan(firstRefreshedAt);
    expect(diffs).toHaveLength(0);

    await manager.stop();
  });

  it('does not treat an initial-connection error reply as an empty baseline and prevents AdminGuard rollbacks', async () => {
    const clients = new Map<string, FakeRconClient>();
    const diffs: ServerAdminListDiffEvent[] = [];
    const errors: ServerErrorEvent[] = [];
    const alerts: AdminGuardAlert[] = [];
    let adminlistReply = 'Error: not authenticated';

    const serverCfg = makeServerConfig({ id: 'eu_1', name: 'EU #1', adminListSaving: true });
    const manager = new ServerManager({
      servers: [serverCfg],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return adminlistReply;
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });
    manager.on('adminListDiff', (diff) => diffs.push(diff));
    manager.on('error', (err) => errors.push(err));

    const guard = new AdminGuard({
      config: {
        adminListSaving: { rollbackAdmins: true },
        servers: [{ id: 'eu_1', name: 'EU #1', adminListSaving: true }],
      },
      manager,
      alertSink: (alert) => {
        alerts.push(alert);
      },
    });
    guard.start();

    await manager.start();
    await flushMicrotasks();

    const fake = clients.get('eu_1')!;
    const server = manager.getServer('eu_1')!;

    // Initial error must keep adminsKnown false and adminsRefreshedAt null.
    expect(server.getState().adminsKnown).toBe(false);
    expect(server.getState().adminsRefreshedAt).toBeNull();
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBeNull();
    expect(errors.filter((e) => e.context === 'refresh:adminlist')).toHaveLength(1);

    // First legitimate populated response establishes the baseline without emitting fake additions or triggering removeadmin rollback!
    adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    await manager.refreshServer('eu_1');
    await flushMicrotasks();

    expect(server.getState().adminsKnown).toBe(true);
    expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);
    expect(diffs).toHaveLength(0);
    expect(alerts).toHaveLength(0);
    expect(
      fake.sentCommands.filter((c) => c.startsWith('addadmin ') || c.startsWith('removeadmin ')),
    ).toEqual([]);

    // Later rejected adminlist must NOT trigger addadmin rollback or alerts either.
    adminlistReply = 'Error: not authenticated';
    await manager.refreshServer('eu_1');
    await flushMicrotasks();

    expect(server.getState().adminsKnown).toBe(false);
    expect(diffs).toHaveLength(0);
    expect(alerts).toHaveLength(0);
    expect(
      fake.sentCommands.filter((c) => c.startsWith('addadmin ') || c.startsWith('removeadmin ')),
    ).toEqual([]);

    guard.stop();
    await manager.stop();
  });

  it.each(['', '   \r\n\0', 'No admins loaded yet, server still starting'])(
    'never trusts repeated blank or ambiguous adminlist replies (%j) at startup or after a populated list',
    async (badReply) => {
      const clients = new Map<string, FakeRconClient>();
      const diffs: ServerAdminListDiffEvent[] = [];
      const staleEvents: ServerAdminListStaleEvent[] = [];
      const alerts: AdminGuardAlert[] = [];
      let adminlistReply = badReply;

      const manager = new ServerManager({
        servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1', adminListSaving: true })],
        refreshIntervalMs: 0,
        adminStaleAlertFailures: 3,
        clientFactory: (opts, cfg) => {
          const fake = new FakeRconClient(opts, (cmd) => {
            if (cmd.startsWith('listen ')) return 'Listening';
            if (cmd === 'info') return 'Map: Contraband';
            if (cmd === 'playerlist') return '';
            if (cmd === 'adminlist') return adminlistReply;
            return 'OK';
          });
          clients.set(cfg.id, fake);
          return fake;
        },
      });
      manager.on('adminListDiff', (diff) => diffs.push(diff));
      manager.on('adminListStale', (evt) => staleEvents.push(evt));

      const guard = new AdminGuard({
        config: {
          adminListSaving: { rollbackAdmins: true },
          servers: [{ id: 'eu_1', name: 'EU #1', adminListSaving: true }],
        },
        manager,
        alertSink: (alert) => {
          alerts.push(alert);
        },
      });
      guard.start();

      // Startup: 1st and 2nd blank/ambiguous replies in a row MUST stay unknown (never baseline empty!).
      await manager.start();
      await flushMicrotasks();
      await manager.refreshServer('eu_1');
      await flushMicrotasks();

      const fake = clients.get('eu_1')!;
      const server = manager.getServer('eu_1')!;
      expect(server.getState().adminsKnown).toBe(false);
      expect(server.getState().adminsRefreshedAt).toBeNull();
      expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBeNull();
      expect(staleEvents).toHaveLength(0);

      // 3rd consecutive blank/ambiguous reply counts toward stale alert and still never baselines empty.
      await manager.refreshServer('eu_1');
      await flushMicrotasks();
      expect(server.getState().adminsKnown).toBe(false);
      expect(staleEvents).toHaveLength(1);
      expect(alerts.map((a) => a.kind)).toEqual(['admin_list_stale']);

      // First real populated reply sets the baseline cleanly with zero unauthorized alerts or removeadmin commands!
      adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
      await manager.refreshServer('eu_1');
      await flushMicrotasks();

      expect(server.getState().adminsKnown).toBe(true);
      expect(manager.isLiveAdmin('eu_1', PLAYFAB_ADMIN_1)).toBe(true);
      expect(diffs).toHaveLength(0);
      expect(alerts.map((a) => a.kind)).toEqual(['admin_list_stale', 'admin_list_recovered']);
      expect(
        fake.sentCommands.filter((c) => c.startsWith('addadmin ') || c.startsWith('removeadmin ')),
      ).toEqual([]);

      // Populated -> TWO blank/ambiguous replies in a row MUST stay unknown, preserve cached admin,
      // and NEVER emit removals or send addadmin rollbacks!
      adminlistReply = badReply;
      await manager.refreshServer('eu_1');
      await manager.refreshServer('eu_1');
      await flushMicrotasks();

      expect(server.getState().adminsKnown).toBe(false);
      expect(server.getState().admins).toEqual(new Set([PLAYFAB_ADMIN_1]));
      expect(diffs).toHaveLength(0);
      expect(
        alerts.filter(
          (a) => a.kind === 'unauthorized_admin_add' || a.kind === 'unauthorized_admin_remove',
        ),
      ).toHaveLength(0);
      expect(
        fake.sentCommands.filter((c) => c.startsWith('addadmin ') || c.startsWith('removeadmin ')),
      ).toEqual([]);

      // Recovery back to populated list restores known state with zero diffs or rollbacks.
      adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
      await manager.refreshServer('eu_1');
      await flushMicrotasks();

      expect(server.getState().adminsKnown).toBe(true);
      expect(diffs).toHaveLength(0);

      guard.stop();
      await manager.stop();
    },
  );

  it('rejects near-max truncated single-packet adminlist replies and supports opt-in multiPacket collection', async () => {
    const largeIds: string[] = [];
    for (let i = 0; i < 235; i += 1) {
      largeIds.push(`ABCDEF012345${i.toString(16).toUpperCase().padStart(4, '0')}`);
    }
    const truncatedBody = `${largeIds.join('\n')}\n0123456789ABCD`;

    // 1. Default single-packet mode rejects near-max body and keeps last trusted set.
    const diffs: ServerAdminListDiffEvent[] = [];
    let reply = `${PLAYFAB_ADMIN_1}\n`;
    const singleManager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
      clientFactory: (opts) =>
        new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'adminlist') return reply;
          return 'OK';
        }),
    });
    singleManager.on('adminListDiff', (diff) => diffs.push(diff));
    await singleManager.start();
    await flushMicrotasks();

    reply = truncatedBody;
    await singleManager.refreshServer('eu_1');
    expect(singleManager.getServerState('eu_1')?.adminsKnown).toBe(false);
    expect(singleManager.getServerState('eu_1')?.admins).toEqual(new Set([PLAYFAB_ADMIN_1]));
    expect(diffs).toHaveLength(0);
    await singleManager.stop();

    // 2. Opt-in multiPacket mode passes multiPacket: true and accepts the full large list.
    const observedOptions: (SendOptions | undefined)[] = [];
    const multiManager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 0,
      adminListMultiPacket: true,
      clientFactory: (opts) =>
        new FakeRconClient(opts, (cmd, sendOpts) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'adminlist') {
            observedOptions.push(sendOpts);
            return largeIds.join('\n');
          }
          return 'OK';
        }),
    });
    await multiManager.start();
    await flushMicrotasks();

    expect(observedOptions).toEqual([{ multiPacket: true }]);
    expect(multiManager.getServerState('eu_1')?.adminsKnown).toBe(true);
    expect(multiManager.getServerState('eu_1')?.admins.size).toBe(largeIds.length);
    await multiManager.stop();
  });

  it('alerts Discord via AdminGuard once when admin state stays stale, rate-limits repeated error logs, and notifies recovery', async () => {
    const staleEvents: ServerAdminListStaleEvent[] = [];
    const recoveredEvents: ServerAdminListRecoveredEvent[] = [];
    const alerts: AdminGuardAlert[] = [];
    const errorLogCalls: unknown[][] = [];

    const fakeLogger = {
      child: () => fakeLogger,
      info: vi.fn(),
      warn: vi.fn(),
      error: (...args: unknown[]) => {
        errorLogCalls.push(args);
      },
      debug: vi.fn(),
    } as unknown as Logger;

    let adminlistReply = 'Admins (3):\n1122334455667788';
    const manager = new ServerManager({
      servers: [
        makeServerConfig({
          id: 'eu_1',
          name: 'EU #1',
          adminListSaving: false,
          logChannels: { audit: '100000000000000021' },
          serverDown: { afterMinutes: 5, pingRoles: ['100000000000000002'] },
        }),
      ],
      logger: fakeLogger,
      refreshIntervalMs: 30_000,
      adminRefreshRetryMs: 5_000,
      adminStaleAlertFailures: 3,
      adminStaleAlertAfterMs: 60_000,
      adminErrorLogIntervalMs: 60_000,
      clientFactory: (opts) =>
        new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'alive') return 'Alive';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return adminlistReply;
          return 'OK';
        }),
    });
    manager.on('adminListStale', (evt) => staleEvents.push(evt));
    manager.on('adminListRecovered', (evt) => recoveredEvents.push(evt));

    const guard = new AdminGuard({
      config: {
        servers: [
          {
            id: 'eu_1',
            name: 'EU #1',
            adminListSaving: false,
            logChannels: { audit: '100000000000000021' },
          },
        ],
      },
      manager,
      alertSink: (alert) => {
        alerts.push(alert);
      },
    });
    guard.start();

    // Failure 1 on connect: logs error once, does NOT alert yet.
    await manager.start();
    await flushMicrotasks();
    expect(staleEvents).toHaveLength(0);
    expect(alerts).toHaveLength(0);
    expect(errorLogCalls).toHaveLength(1);

    // Failure 2 (retry after 5s): error log rate-limited (still 1), still below threshold of 3.
    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks();
    expect(staleEvents).toHaveLength(0);
    expect(alerts).toHaveLength(0);
    expect(errorLogCalls).toHaveLength(1);

    // Failure 3 (retry after 5s): hits stale threshold -> emits adminListStale ONCE & posts Discord alert.
    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks();
    expect(staleEvents).toHaveLength(1);
    expect(staleEvents[0]).toMatchObject({
      serverId: 'eu_1',
      consecutiveFailures: 3,
      channelId: '100000000000000021',
      pingRoleIds: ['100000000000000002'],
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'admin_list_stale',
      channelId: '100000000000000021',
      mentions: ['<@&100000000000000002>'],
    });
    expect(formatAdminGuardAlert(alerts[0]!)).toContain('Admin list is stale/untrusted');

    // Failure 4 & 5: must NOT repeat the stale alert or spam error logs.
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();
    expect(staleEvents).toHaveLength(1);
    expect(alerts).toHaveLength(1);
    // Error log count: 1 initial refresh:adminlist error + 1 stale alert log (repeated failures suppressed).
    expect(errorLogCalls).toHaveLength(2);

    // Recovery: clears stale state and sends non-pinging admin_list_recovered alert.
    adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks();
    expect(recoveredEvents).toHaveLength(1);
    expect(recoveredEvents[0]?.wasAlerted).toBe(true);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatchObject({
      kind: 'admin_list_recovered',
      mentions: [],
    });
    expect(formatAdminGuardAlert(alerts[1]!)).toContain('Admin list recovered');

    guard.stop();
    await manager.stop();
  });

  it('recovers AdminGuard rollbacks skipped during unknown admin state when adminlist recovers unchanged', async () => {
    const PLAYFAB_ADMIN_3 = 'AABBCCDDEEFF0022';
    const clients = new Map<string, FakeRconClient>();
    const alerts: AdminGuardAlert[] = [];
    let adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    let firstRollbackDeferred: Deferred<string> | null = null;
    let pausedAdmin2Once = false;

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1', adminListSaving: true })],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return adminlistReply;
          if (cmd === `removeadmin ${PLAYFAB_ADMIN_2}` && !pausedAdmin2Once) {
            pausedAdmin2Once = true;
            firstRollbackDeferred = makeDeferred<string>();
            return firstRollbackDeferred.promise;
          }
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    const guard = new AdminGuard({
      config: {
        adminListSaving: { rollbackAdmins: true },
        servers: [
          {
            id: 'eu_1',
            name: 'EU #1',
            adminListSaving: true,
            adminGuard: { rollbackCooldownMs: 0 },
          },
        ],
      },
      manager,
      alertSink: (alert) => {
        alerts.push(alert);
      },
    });
    guard.start();

    await manager.start();
    await flushMicrotasks();
    // Let initial connect reconciliation settle so steady-state recheck path is exercised.
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();

    const fake = clients.get('eu_1')!;

    // Two unauthorized admins appear; rollback of ADMIN_2 starts and pauses in-flight.
    adminlistReply = `${PLAYFAB_ADMIN_1}\n${PLAYFAB_ADMIN_2}\n${PLAYFAB_ADMIN_3}\n`;
    await manager.refreshServer('eu_1');
    await flushMicrotasks();
    expect(firstRollbackDeferred).not.toBeNull();

    // While ADMIN_2 rollback is in-flight, adminlist refresh fails -> adminsKnown becomes false!
    adminlistReply = 'Error: not authenticated';
    await manager.refreshServer('eu_1');
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(false);

    // Complete ADMIN_2 rollback: ADMIN_3 gets skipped as ambiguous_state because adminsKnown is false.
    firstRollbackDeferred!.resolve('OK');
    await flushMicrotasks();
    expect(fake.sentCommands.filter((c) => c.startsWith('removeadmin '))).toEqual([
      `removeadmin ${PLAYFAB_ADMIN_2}`,
    ]);
    expect(
      alerts.some(
        (a) => a.adminId === PLAYFAB_ADMIN_3 && a.rollback.skippedReason === 'ambiguous_state',
      ),
    ).toBe(true);

    // Adminlist recovers with the UNCHANGED cached set (no new adminListDiff emitted):
    // AdminGuard must still reconcile and remove ADMIN_3!
    const diffsDuringRecovery: ServerAdminListDiffEvent[] = [];
    manager.on('adminListDiff', (diff) => diffsDuringRecovery.push(diff));
    adminlistReply = `${PLAYFAB_ADMIN_1}\n${PLAYFAB_ADMIN_2}\n${PLAYFAB_ADMIN_3}\n`;
    await manager.refreshServer('eu_1');
    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();

    expect(diffsDuringRecovery).toHaveLength(0);
    expect(fake.sentCommands.filter((c) => c === `removeadmin ${PLAYFAB_ADMIN_3}`)).toHaveLength(1);

    guard.stop();
    await manager.stop();
  });

  it('keeps AdminGuard rollbacks skipped during unknown state when the list stays unknown past the recheck timeout', async () => {
    const PLAYFAB_ADMIN_3 = 'AABBCCDDEEFF0022';
    const clients = new Map<string, FakeRconClient>();
    const alerts: AdminGuardAlert[] = [];
    let adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    let firstRollbackDeferred: Deferred<string> | null = null;
    let pausedAdmin2Once = false;

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1', adminListSaving: true })],
      refreshIntervalMs: 30_000,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'alive') return 'Alive';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return adminlistReply;
          if (cmd === `removeadmin ${PLAYFAB_ADMIN_2}` && !pausedAdmin2Once) {
            pausedAdmin2Once = true;
            firstRollbackDeferred = makeDeferred<string>();
            return firstRollbackDeferred.promise;
          }
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    const guard = new AdminGuard({
      config: {
        adminListSaving: { rollbackAdmins: true },
        servers: [
          {
            id: 'eu_1',
            name: 'EU #1',
            adminListSaving: true,
            adminGuard: { rollbackCooldownMs: 0 },
          },
        ],
      },
      manager,
      alertSink: (alert) => {
        alerts.push(alert);
      },
    });
    guard.start();

    await manager.start();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    const fake = clients.get('eu_1')!;

    adminlistReply = `${PLAYFAB_ADMIN_1}\n${PLAYFAB_ADMIN_2}\n${PLAYFAB_ADMIN_3}\n`;
    await manager.refreshServer('eu_1');
    await flushMicrotasks();
    expect(firstRollbackDeferred).not.toBeNull();

    adminlistReply = 'Error: not authenticated';
    await manager.refreshServer('eu_1');
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(false);
    firstRollbackDeferred!.resolve('OK');
    await flushMicrotasks();
    expect(
      alerts.some(
        (a) => a.adminId === PLAYFAB_ADMIN_3 && a.rollback.skippedReason === 'ambiguous_state',
      ),
    ).toBe(true);

    // Unknown for well past AdminGuard's 30 s unknown-list timeout.
    await vi.advanceTimersByTimeAsync(120_000);
    await flushMicrotasks();
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(false);
    expect(fake.sentCommands).not.toContain(`removeadmin ${PLAYFAB_ADMIN_3}`);

    // Recovers with the same list: no diff, but the skipped rollback must still run.
    adminlistReply = `${PLAYFAB_ADMIN_1}\n${PLAYFAB_ADMIN_2}\n${PLAYFAB_ADMIN_3}\n`;
    await manager.refreshServer('eu_1');
    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(true);
    expect(fake.sentCommands.filter((c) => c === `removeadmin ${PLAYFAB_ADMIN_3}`)).toHaveLength(1);

    guard.stop();
    await manager.stop();
  });

  it('closes a stale-admin episode with a recovered notice when recovery comes through a reconnect, and does not re-ping', async () => {
    const recoveredEvents: ServerAdminListRecoveredEvent[] = [];
    const alerts: AdminGuardAlert[] = [];
    const clients = new Map<string, FakeRconClient>();
    let adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    const manager = new ServerManager({
      servers: [
        makeServerConfig({
          id: 'eu_1',
          name: 'EU #1',
          adminListSaving: false,
          logChannels: { audit: '100000000000000021' },
        }),
      ],
      refreshIntervalMs: 30_000,
      adminRefreshRetryMs: 5_000,
      adminStaleAlertFailures: 3,
      adminStaleAlertAfterMs: 60_000,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'alive') return 'Alive';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return adminlistReply;
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });
    manager.on('adminListRecovered', (evt) => recoveredEvents.push(evt));
    const guard = new AdminGuard({
      config: {
        servers: [
          {
            id: 'eu_1',
            name: 'EU #1',
            adminListSaving: false,
            logChannels: { audit: '100000000000000021' },
          },
        ],
      },
      manager,
      alertSink: (alert) => {
        alerts.push(alert);
      },
    });
    guard.start();
    await manager.start();
    await flushMicrotasks();
    const fake = clients.get('eu_1')!;

    const staleCycle = async () => {
      adminlistReply = 'Error: not authenticated';
      await manager.refreshServer('eu_1');
      await vi.advanceTimersByTimeAsync(11_000);
      await flushMicrotasks();
      adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
      fake.simulateDisconnect('socket closed');
      await flushMicrotasks();
      fake.simulateAuthenticated();
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(1_000);
      await flushMicrotasks();
    };

    await staleCycle();
    expect(alerts.map((a) => a.kind)).toEqual(['admin_list_stale', 'admin_list_recovered']);
    expect(recoveredEvents.at(-1)?.wasAlerted).toBe(true);

    await staleCycle();
    expect(alerts.map((a) => [a.kind, a.mentions.length])).toEqual([
      ['admin_list_stale', expect.any(Number)],
      ['admin_list_recovered', 0],
      ['admin_list_stale', expect.any(Number)],
      ['admin_list_recovered', 0],
    ]);

    guard.stop();
    await manager.stop();
  });

  it('keeps AdminGuard rollbacks skipped during unknown state when the list stays unknown past the reconnect check timeout', async () => {
    const PLAYFAB_ADMIN_3 = 'AABBCCDDEEFF0022';
    const clients = new Map<string, FakeRconClient>();
    const alerts: AdminGuardAlert[] = [];
    let adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    let firstRollbackDeferred: Deferred<string> | null = null;
    let pausedAdmin2Once = false;

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1', adminListSaving: true })],
      refreshIntervalMs: 30_000,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'alive') return 'Alive';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return adminlistReply;
          if (cmd === `removeadmin ${PLAYFAB_ADMIN_2}` && !pausedAdmin2Once) {
            pausedAdmin2Once = true;
            firstRollbackDeferred = makeDeferred<string>();
            return firstRollbackDeferred.promise;
          }
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    const guard = new AdminGuard({
      config: {
        adminListSaving: { rollbackAdmins: true },
        servers: [
          {
            id: 'eu_1',
            name: 'EU #1',
            adminListSaving: true,
            adminGuard: { rollbackCooldownMs: 0 },
          },
        ],
      },
      manager,
      alertSink: (alert) => {
        alerts.push(alert);
      },
    });
    guard.start();

    await manager.start();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    const fake = clients.get('eu_1')!;

    adminlistReply = `${PLAYFAB_ADMIN_1}\n${PLAYFAB_ADMIN_2}\n${PLAYFAB_ADMIN_3}\n`;
    await manager.refreshServer('eu_1');
    await flushMicrotasks();
    expect(firstRollbackDeferred).not.toBeNull();

    adminlistReply = 'Error: not authenticated';
    await manager.refreshServer('eu_1');
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(false);
    firstRollbackDeferred!.resolve('OK');
    await flushMicrotasks();
    expect(
      alerts.some(
        (a) => a.adminId === PLAYFAB_ADMIN_3 && a.rollback.skippedReason === 'ambiguous_state',
      ),
    ).toBe(true);

    // The socket reconnects, then the list stays unknown well past the 30 s reconnect check.
    fake.simulateDisconnect('socket closed');
    await flushMicrotasks();
    fake.simulateAuthenticated();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(120_000);
    await flushMicrotasks();
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(false);
    expect(fake.sentCommands).not.toContain(`removeadmin ${PLAYFAB_ADMIN_3}`);

    // Recovers with the same list: no diff, but the skipped rollback must still run.
    adminlistReply = `${PLAYFAB_ADMIN_1}\n${PLAYFAB_ADMIN_2}\n${PLAYFAB_ADMIN_3}\n`;
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(true);
    expect(fake.sentCommands.filter((c) => c === `removeadmin ${PLAYFAB_ADMIN_3}`)).toHaveLength(1);

    guard.stop();
    await manager.stop();
  });

  it('does not count downtime toward the stale-admin alert when no alert was sent before the disconnect', async () => {
    const recoveredEvents: ServerAdminListRecoveredEvent[] = [];
    const alerts: AdminGuardAlert[] = [];
    const clients = new Map<string, FakeRconClient>();
    let adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    const manager = new ServerManager({
      servers: [
        makeServerConfig({
          id: 'eu_1',
          name: 'EU #1',
          adminListSaving: false,
          logChannels: { audit: '100000000000000021' },
        }),
      ],
      refreshIntervalMs: 30_000,
      adminRefreshRetryMs: 5_000,
      adminStaleAlertFailures: 3,
      adminStaleAlertAfterMs: 60_000,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'alive') return 'Alive';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return adminlistReply;
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });
    manager.on('adminListRecovered', (evt) => recoveredEvents.push(evt));
    const guard = new AdminGuard({
      config: {
        servers: [
          {
            id: 'eu_1',
            name: 'EU #1',
            adminListSaving: false,
            logChannels: { audit: '100000000000000021' },
          },
        ],
      },
      manager,
      alertSink: (alert) => {
        alerts.push(alert);
      },
    });
    guard.start();
    await manager.start();
    await flushMicrotasks();
    const fake = clients.get('eu_1')!;

    // One failure, then the socket drops before the retry.
    adminlistReply = 'Error: not authenticated';
    await manager.refreshServer('eu_1');
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(false);
    fake.simulateDisconnect('socket closed');
    await flushMicrotasks();

    // A 10 minute outage, then one failing adminlist while the server loads.
    await vi.advanceTimersByTimeAsync(600_000);
    await flushMicrotasks();
    fake.simulateAuthenticated();
    await flushMicrotasks();
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(false);
    adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    await vi.advanceTimersByTimeAsync(6_000);
    await flushMicrotasks();

    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(true);
    expect(alerts.map((a) => a.kind)).toEqual([]);
    expect(recoveredEvents.at(-1)?.wasAlerted).toBe(false);

    guard.stop();
    await manager.stop();
  });

  it('still raises the stale-admin alert when the connection flaps faster than the failure threshold', async () => {
    const staleEvents: ServerAdminListStaleEvent[] = [];
    const clients = new Map<string, FakeRconClient>();
    let adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1' })],
      refreshIntervalMs: 30_000,
      adminRefreshRetryMs: 5_000,
      adminStaleAlertFailures: 3,
      adminStaleAlertAfterMs: 60_000,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'alive') return 'Alive';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return '';
          if (cmd === 'adminlist') return adminlistReply;
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });
    manager.on('adminListStale', (evt) => staleEvents.push(evt));
    await manager.start();
    await flushMicrotasks();
    const fake = clients.get('eu_1')!;
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(true);

    // Every adminlist fails; the socket drops 6 s into each connection (before the 3rd
    // failure) and re-authenticates 1 s later. Connected time alone passes 60 s.
    adminlistReply = 'Error: not authenticated';
    await manager.refreshServer('eu_1');
    for (let cycle = 0; cycle < 40; cycle += 1) {
      await vi.advanceTimersByTimeAsync(6_000);
      fake.simulateDisconnect('socket closed');
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(1_000);
      fake.simulateAuthenticated();
      await flushMicrotasks();
    }

    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(false);
    expect(staleEvents).toHaveLength(1);

    await manager.stop();
  });

  it('reconciles AdminActivityTracker sessions when adminlist recovers unchanged after an admin logs in during unknown state', async () => {
    const clients = new Map<string, FakeRconClient>();
    let adminlistReply = 'Error: not authenticated';
    let playerlistReply = '';

    const manager = new ServerManager({
      servers: [makeServerConfig({ id: 'eu_1', name: 'EU #1', saveAdminActivity: true })],
      refreshIntervalMs: 0,
      clientFactory: (opts, cfg) => {
        const fake = new FakeRconClient(opts, (cmd) => {
          if (cmd.startsWith('listen ')) return 'Listening';
          if (cmd === 'info') return 'Map: Contraband';
          if (cmd === 'playerlist') return playerlistReply;
          if (cmd === 'adminlist') return adminlistReply;
          return 'OK';
        });
        clients.set(cfg.id, fake);
        return fake;
      },
    });

    const store = createInMemoryAdminActivityStore();
    const tracker = new AdminActivityTracker({
      store,
      now: () => new Date('2026-01-01T12:00:00Z'),
    });
    const detach = tracker.attachServerManager(manager);

    // 1. Initial connection fails adminlist -> state is unknown.
    await manager.start();
    await flushMicrotasks();
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(false);

    // Admin logs in while adminlist is unknown -> login handler defers (0 active sessions).
    const fake = clients.get('eu_1')!;
    playerlistReply = `${PLAYFAB_ADMIN_1}, AdminOne, 25 ms, Team 1\n`;
    fake.simulateBroadcast(`Login: 2026.01.01-12.00.00: AdminOne (${PLAYFAB_ADMIN_1}) logged in`);
    await flushMicrotasks();
    expect(tracker.getActiveSessions()).toHaveLength(0);

    // First valid adminlist establishes baseline (no diff emitted!) -> adminListRecovered starts the session.
    adminlistReply = `${PLAYFAB_ADMIN_1}\n`;
    await manager.refreshServer('eu_1');
    await flushMicrotasks();
    expect(tracker.getActiveSessions().map((s) => s.playFabId)).toEqual([PLAYFAB_ADMIN_1]);

    // 2. Later failed refresh -> ADMIN_2 logs in while unknown -> unchanged recovery starts ADMIN_2's session.
    adminlistReply = `${PLAYFAB_ADMIN_1}\n${PLAYFAB_ADMIN_2}\n`;
    await manager.refreshServer('eu_1');
    await flushMicrotasks();

    adminlistReply = 'Error: not authenticated';
    await manager.refreshServer('eu_1');
    expect(manager.getServerState('eu_1')?.adminsKnown).toBe(false);

    playerlistReply = `${PLAYFAB_ADMIN_1}, AdminOne, 25 ms, Team 1\n${PLAYFAB_ADMIN_2}, AdminTwo, 30 ms, Team 2\n`;
    fake.simulateBroadcast(`Login: 2026.01.01-12.05.00: AdminTwo (${PLAYFAB_ADMIN_2}) logged in`);
    await flushMicrotasks();
    expect(tracker.getActiveSessions().map((s) => s.playFabId)).toEqual([PLAYFAB_ADMIN_1]);

    // Recovery with unchanged list emits no diff, yet adminListRecovered reconciles ADMIN_2 into an active session.
    const diffsDuringRecovery: ServerAdminListDiffEvent[] = [];
    manager.on('adminListDiff', (diff) => diffsDuringRecovery.push(diff));
    adminlistReply = `${PLAYFAB_ADMIN_1}\n${PLAYFAB_ADMIN_2}\n`;
    await manager.refreshServer('eu_1');
    await flushMicrotasks();
    expect(diffsDuringRecovery).toHaveLength(0);
    expect(
      tracker
        .getActiveSessions()
        .map((s) => s.playFabId)
        .sort(),
    ).toEqual([PLAYFAB_ADMIN_1, PLAYFAB_ADMIN_2].sort());

    detach();
    await tracker.stop();
    await manager.stop();
  });
});
