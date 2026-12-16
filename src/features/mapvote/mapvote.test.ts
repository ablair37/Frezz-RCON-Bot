import { EventEmitter } from 'node:events';
import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { InGameCommandRouter, NON_ADMIN_REPLY } from '../../ingame/router.js';
import type {
  OnlinePlayer,
  ServerLiveState,
  ServerLogoutEvent,
  ServerMatchStateEvent,
  ServerStateChangeEvent,
} from '../../servers/index.js';
import {
  MapVoteService,
  computeRequiredRequests,
  formatMapChoices,
  isChangeLevelFailureResponse,
  registerMapVoteCommands,
  resolveMapChoice,
  sanitizeMapVoteText,
  type MapVoteEventSource,
  type MapVoteManager,
  type MapVoteServerConfig,
  type MapVoteTimerScheduler,
} from './index.js';

interface ScheduledTimer {
  id: number;
  runAt: number;
  fn: () => void;
}

class FakeTimerScheduler implements MapVoteTimerScheduler {
  private currentTime = 1_000_000;
  private nextId = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  now = (): number => this.currentTime;

  setTimeout = (fn: () => void, ms: number): NodeJS.Timeout => {
    const id = this.nextId++;
    this.timers.set(id, { id, runAt: this.currentTime + Math.max(0, ms), fn });
    return id as unknown as NodeJS.Timeout;
  };

  clearTimeout = (handle: NodeJS.Timeout): void => {
    this.timers.delete(handle as unknown as number);
  };

  activeTimerCount(): number {
    return this.timers.size;
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.currentTime + ms;
    while (true) {
      let next: ScheduledTimer | undefined;
      for (const timer of this.timers.values()) {
        if (timer.runAt <= target && (!next || timer.runAt < next.runAt)) {
          next = timer;
        }
      }
      if (!next) {
        break;
      }
      this.timers.delete(next.id);
      this.currentTime = next.runAt;
      next.fn();
      // Let microtasks (async finishTimedVote / changelevel / announce) flush.
      await Promise.resolve();
      await Promise.resolve();
    }
    this.currentTime = target;
  }
}

class FakeEventSource extends EventEmitter implements MapVoteEventSource {}

function makePlayers(count: number, prefix = 'AAAAAAAAAAAAAAAA'): OnlinePlayer[] {
  const baseHex = prefix.slice(0, 14);
  return Array.from({ length: count }, (_, idx) => ({
    playFabId: `${baseHex}${idx.toString(16).padStart(2, '0').toUpperCase()}`,
    name: `Player${idx + 1}`,
    ping: 30,
    team: 'Red',
    joinedAt: new Date(1_000_000),
  }));
}

function makeServerConfig(overrides: Partial<MapVoteServerConfig> = {}): MapVoteServerConfig {
  return {
    id: overrides.id ?? 'eu_1',
    name: overrides.name ?? 'EU 1',
    mapVote: {
      enabled: true,
      voteDurationSeconds: 60,
      cooldownSeconds: 600,
      initialDelaySeconds: 0,
      threshold: 0.5,
      maps: ['Contraband', 'Camp', 'Grad'],
      ...overrides.mapVote,
    },
  };
}

function createHarness(
  options: {
    servers?: MapVoteServerConfig[];
    initialPlayers?: Record<string, OnlinePlayer[]>;
    initialMatchStates?: Record<string, ServerLiveState['matchState']>;
    sendImpl?: (serverId: string, command: string) => Promise<string>;
    tieBreaker?: (tied: readonly { index: number; map: string; votes: number }[]) => number;
    announcer?: (serverId: string, message: string) => void | Promise<unknown>;
    logger?: Logger;
  } = {},
) {
  const servers = options.servers ?? [makeServerConfig()];
  const playersByServer = new Map<string, OnlinePlayer[]>();
  const matchStates = new Map<string, ServerLiveState['matchState']>();
  for (const s of servers) {
    playersByServer.set(s.id, options.initialPlayers?.[s.id] ?? makePlayers(5));
    matchStates.set(s.id, options.initialMatchStates?.[s.id] ?? 'in_progress');
  }

  const sentCommands: { serverId: string; command: string }[] = [];
  const announcements: { serverId: string; message: string }[] = [];
  const admins = new Set<string>();
  const timers = new FakeTimerScheduler();
  const emitter = new FakeEventSource();

  const manager: MapVoteManager & {
    isLiveAdmin(serverId: string, playFabId: string): boolean | null;
  } = {
    send: vi.fn(async (serverId: string, command: string) => {
      sentCommands.push({ serverId, command });
      if (options.sendImpl) {
        return options.sendImpl(serverId, command);
      }
      return '';
    }),
    getOnlinePlayers: (serverId: string) => playersByServer.get(serverId) ?? [],
    getServerState: (serverId: string) =>
      playersByServer.has(serverId)
        ? {
            connected: true,
            map: 'Tourney',
            matchState: matchStates.get(serverId) ?? 'in_progress',
          }
        : undefined,
    isLiveAdmin: (serverId: string, playFabId: string) =>
      admins.has(`${serverId}:${playFabId.toUpperCase()}`),
  };

  const service = new MapVoteService({
    servers,
    manager,
    timers,
    tieBreaker: options.tieBreaker ?? ((tied) => tied[0]!.index),
    logger: options.logger,
    announcer:
      options.announcer ??
      ((serverId, message) => {
        announcements.push({ serverId, message });
      }),
  });
  const detach = service.attach(emitter);

  return {
    service,
    detach,
    timers,
    emitter,
    manager,
    playersByServer,
    matchStates,
    sentCommands,
    announcements,
    admins,
    emitMatchState: (
      serverId: string,
      state: ServerMatchStateEvent['event']['state'],
      previousState: ServerMatchStateEvent['previousState'] = 'in_progress',
    ) => {
      matchStates.set(serverId, state);
      emitter.emit('matchstate', {
        serverId,
        serverName: serverId,
        previousState,
        event: { type: 'match_state', state, rawState: state, raw: `MatchState: ${state}` },
      } satisfies ServerMatchStateEvent);
    },
    emitLogout: (serverId: string, player: OnlinePlayer) => {
      const current = playersByServer.get(serverId) ?? [];
      playersByServer.set(
        serverId,
        current.filter((p) => p.playFabId !== player.playFabId),
      );
      emitter.emit('logout', {
        serverId,
        serverName: serverId,
        player,
        event: {
          type: 'login',
          action: 'out',
          playFabId: player.playFabId,
          name: player.name,
          timestamp: null,
          raw: `Login: ${player.name} (${player.playFabId}) logged out`,
        },
      } satisfies ServerLogoutEvent);
    },
    emitStateChange: (
      serverId: string,
      connected: boolean,
      matchState: ServerLiveState['matchState'] = 'in_progress',
    ) => {
      matchStates.set(serverId, matchState);
      emitter.emit('stateChange', {
        serverId,
        serverName: serverId,
        connected,
        reconnected: connected,
        state: {
          serverId,
          serverName: serverId,
          connected,
          clientState: connected ? 'authenticated' : 'disconnected',
          map: 'Contraband',
          gamemode: 'Deathmatch',
          hostname: serverId,
          maxPlayers: 32,
          matchState,
          rawMatchState: matchState,
          players: new Map(),
          admins: new Set(),
          adminsKnown: true,
          adminsRefreshedAt: new Date(),
          lastConnectedAt: new Date(),
          lastDisconnectedAt: null,
          downSince: null,
          downAlertSent: false,
          subscribedChannels: new Set(),
        },
      } satisfies ServerStateChangeEvent);
    },
  };
}

describe('mapvote helpers', () => {
  it('computes consistent integer request thresholds and guards 0 players', () => {
    expect(computeRequiredRequests(0.5, 0)).toBeNull();
    expect(computeRequiredRequests(0.5, 1)).toBe(1);
    expect(computeRequiredRequests(0.5, 4)).toBe(2);
    expect(computeRequiredRequests(0.5, 5)).toBe(3);
    expect(computeRequiredRequests(0.1, 1)).toBe(1);
  });

  it('resolves numeric, exact, and unique prefix/substring map choices', () => {
    const maps = ['Contraband', 'Camp', 'Grad', 'Castello'];
    expect(resolveMapChoice(maps, undefined)).toEqual({ kind: 'empty' });
    expect(resolveMapChoice(maps, '2')).toEqual({ kind: 'match', index: 1, map: 'Camp' });
    expect(resolveMapChoice(maps, '0')).toEqual({ kind: 'invalid' });
    expect(resolveMapChoice(maps, '9')).toEqual({ kind: 'invalid' });
    expect(resolveMapChoice(maps, 'camp')).toEqual({ kind: 'match', index: 1, map: 'Camp' });
    expect(resolveMapChoice(maps, 'contra')).toEqual({
      kind: 'match',
      index: 0,
      map: 'Contraband',
    });
    // Ambiguous prefix ("Ca" matches Camp and Castello)
    expect(resolveMapChoice(maps, 'ca')).toEqual({ kind: 'invalid' });
    expect(formatMapChoices(maps)).toBe('1) Contraband, 2) Camp, 3) Grad, 4) Castello');
  });

  it('sanitizes text and detects RCON changelevel failures', () => {
    expect(sanitizeMapVoteText('Camp\n\r\0 say evil')).toBe('Camp say evil');
    expect(isChangeLevelFailureResponse('')).toBe(false);
    expect(isChangeLevelFailureResponse('Changing level to Camp')).toBe(false);
    expect(isChangeLevelFailureResponse('Unknown command: changelevel')).toBe(true);
    expect(isChangeLevelFailureResponse('Failed to load map')).toBe(true);
  });
});

describe('MapVoteService', () => {
  it('requires ceil(threshold * onlinePlayers) distinct requests before starting a vote', () => {
    const players = makePlayers(5);
    const h = createHarness({ initialPlayers: { eu_1: players } });

    const r1 = h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
    });
    expect(r1.status).toBe('requested');
    expect(r1.requests).toBe(1);
    expect(r1.required).toBe(3);

    // Duplicate request from same player does not increment count.
    const dup = h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId.toLowerCase(),
      playerName: players[0]!.name,
    });
    expect(dup.status).toBe('already_requested');
    expect(dup.requests).toBe(1);

    const r2 = h.service.vote('eu_1', {
      playFabId: players[1]!.playFabId,
      playerName: players[1]!.name,
    });
    expect(r2.status).toBe('requested');
    expect(r2.requests).toBe(2);

    // 3rd distinct player triggers timed vote and can include an immediate choice.
    const r3 = h.service.vote('eu_1', {
      playFabId: players[2]!.playFabId,
      playerName: players[2]!.name,
      choice: '2',
    });
    expect(r3.status).toBe('vote_started');
    expect(r3.map).toBe('Camp');
    expect(r3.votes).toBe(1);
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('voting');
    expect(h.timers.activeTimerCount()).toBe(1);
  });

  it('never starts a vote when 0 online players are tracked (0-player regression)', () => {
    const h = createHarness({ initialPlayers: { eu_1: [] } });

    const res = h.service.vote('eu_1', {
      playFabId: 'AAAAAAAAAAAAAAAA',
      playerName: 'Ghost',
    });
    expect(res.status).toBe('no_players');
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('idle');
    expect(h.service.getServerSnapshot('eu_1')?.requiredRequests).toBeNull();
    expect(h.timers.activeTimerCount()).toBe(0);
  });

  it('removes logged-out voters and starts vote on non-voter logout only when onlineCount > 0', () => {
    const players = makePlayers(4);
    const h = createHarness({ initialPlayers: { eu_1: players } });

    // 4 players @ 0.5 => needs 2 requests.
    expect(
      h.service.vote('eu_1', { playFabId: players[0]!.playFabId, playerName: players[0]!.name })
        .status,
    ).toBe('requested');

    // Requester logs out -> request cleared (0/2).
    h.emitLogout('eu_1', players[0]!);
    expect(h.service.getServerSnapshot('eu_1')?.requestsCount).toBe(0);

    // Now 3 players left @ 0.5 => needs 2 requests. Player1 requests (1/2).
    expect(
      h.service.vote('eu_1', { playFabId: players[1]!.playFabId, playerName: players[1]!.name })
        .status,
    ).toBe('requested');

    // Non-voter Player2 logs out -> 2 players left @ 0.5 => needs 1; existing 1/1 starts vote!
    h.emitLogout('eu_1', players[2]!);
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('voting');
    expect(h.announcements.at(-1)?.message).toContain('Map vote started');

    // If last player logs out during voting, ballots clear; if 0 players left on idle, no vote starts.
    h.emitLogout('eu_1', players[3]!);
    h.emitLogout('eu_1', players[1]!);
    expect(h.service.getServerSnapshot('eu_1')?.ballotsCount).toBe(0);
  });

  it('never triggers a 0-player vote when the last player logs out with a surviving pending request', () => {
    const players = makePlayers(2);
    const h = createHarness({
      servers: [
        makeServerConfig({
          mapVote: {
            enabled: true,
            voteDurationSeconds: 60,
            cooldownSeconds: 600,
            initialDelaySeconds: 0,
            threshold: 0.8,
            maps: ['Camp'],
          },
        }),
      ],
      initialPlayers: { eu_1: players },
    });

    // 2 players @ 0.8 -> needs 2 requests; Player 0 submits 1/2.
    expect(
      h.service.vote('eu_1', { playFabId: players[0]!.playFabId, playerName: players[0]!.name })
        .status,
    ).toBe('requested');

    // Simulate tracked online list emptying as Player 1 logs out so Player 0's request is still in the set
    // when onlineCount reaches 0 (directly exercising the onlineCount <= 0 guard in handleLogout).
    h.playersByServer.set('eu_1', []);
    h.emitLogout('eu_1', players[1]!);

    expect(h.service.getServerSnapshot('eu_1')?.requestsCount).toBe(0);
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('idle');
    expect(h.sentCommands).toEqual([]);
    expect(h.timers.activeTimerCount()).toBe(0);
  });

  it('cancels an active timed vote when the last player logs out', async () => {
    const players = makePlayers(1);
    const h = createHarness({ initialPlayers: { eu_1: players } });

    h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: '1',
    });
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('voting');
    expect(h.timers.activeTimerCount()).toBe(1);

    h.emitLogout('eu_1', players[0]!);
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('idle');
    expect(h.service.getServerSnapshot('eu_1')?.ballotsCount).toBe(0);
    expect(h.timers.activeTimerCount()).toBe(0);

    await h.timers.advanceBy(120_000);
    expect(h.announcements).toEqual([]);
    expect(h.sentCommands).toEqual([]);
  });

  it('tallies ballots, supports ballot updates, executes changelevel, and enters cooldown', async () => {
    const players = makePlayers(2);
    const h = createHarness({ initialPlayers: { eu_1: players } });

    // 2 players @ 0.5 => 1 request starts vote immediately.
    h.service.vote('eu_1', { playFabId: players[0]!.playFabId, playerName: players[0]!.name });
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('voting');

    const b1 = h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: '1',
    });
    expect(b1.status).toBe('ballot_cast');
    expect(b1.map).toBe('Contraband');

    // Changing vote updates ballot instead of double-counting.
    const b1Changed = h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: 'camp',
    });
    expect(b1Changed.status).toBe('ballot_updated');
    expect(b1Changed.map).toBe('Camp');
    expect(b1Changed.votes).toBe(1);

    const bad = h.service.vote('eu_1', {
      playFabId: players[1]!.playFabId,
      playerName: players[1]!.name,
      choice: '99',
    });
    expect(bad.status).toBe('invalid_choice');

    const prompt = h.service.vote('eu_1', {
      playFabId: players[1]!.playFabId,
      playerName: players[1]!.name,
    });
    expect(prompt.status).toBe('prompt_choices');

    h.service.vote('eu_1', {
      playFabId: players[1]!.playFabId,
      playerName: players[1]!.name,
      choice: '2',
    });
    expect(h.service.getServerSnapshot('eu_1')?.tally).toEqual([
      { index: 0, map: 'Contraband', votes: 0 },
      { index: 1, map: 'Camp', votes: 2 },
      { index: 2, map: 'Grad', votes: 0 },
    ]);

    await h.timers.advanceBy(60_000);

    expect(h.sentCommands).toEqual([{ serverId: 'eu_1', command: 'changelevel Camp' }]);
    expect(h.announcements.at(-1)?.message).toContain('Winner: Camp (2 votes)');
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('cooldown');

    const blocked = h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
    });
    expect(blocked.status).toBe('cooldown');
    expect(blocked.remainingSeconds).toBe(600);

    await h.timers.advanceBy(600_000);
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('idle');
    expect(h.timers.activeTimerCount()).toBe(0);
  });

  it('uses deterministic default tie-breaking when two maps tie with equal votes', async () => {
    const players = makePlayers(2);
    const timers = new FakeTimerScheduler();
    const sent: { serverId: string; cmd: string }[] = [];
    const service = new MapVoteService({
      servers: [makeServerConfig()],
      manager: {
        send: vi.fn((serverId: string, cmd: string) => {
          sent.push({ serverId, cmd });
          return Promise.resolve('');
        }),
        getOnlinePlayers: () => players,
        getServerState: () => ({ connected: true, map: 'Tourney', matchState: 'in_progress' }),
      },
      timers,
      announcer: () => undefined,
    });

    service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: '2', // Camp
    });
    service.vote('eu_1', {
      playFabId: players[1]!.playFabId,
      playerName: players[1]!.name,
      choice: '3', // Grad
    });

    await timers.advanceBy(60_000);
    expect(sent).toEqual([{ serverId: 'eu_1', cmd: 'changelevel Camp' }]);
  });

  it('does not call changelevel when a timed vote ends with zero ballots', async () => {
    const players = makePlayers(2);
    const h = createHarness({ initialPlayers: { eu_1: players } });

    h.service.vote('eu_1', { playFabId: players[0]!.playFabId, playerName: players[0]!.name });
    await h.timers.advanceBy(60_000);

    expect(h.sentCommands).toEqual([]);
    expect(h.announcements.at(-1)?.message).toContain('no votes cast');
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('cooldown');
  });

  it('logs and announces failure if RCON changelevel fails or throws without breaking other servers', async () => {
    const logger = { error: vi.fn() } as unknown as Logger;
    const players = makePlayers(2);
    const h = createHarness({
      servers: [makeServerConfig({ id: 'eu_1' }), makeServerConfig({ id: 'na_1', name: 'NA 1' })],
      initialPlayers: { eu_1: players, na_1: players },
      sendImpl: (serverId) =>
        Promise.resolve(serverId === 'eu_1' ? 'Unknown command: changelevel' : ''),
      logger,
    });

    h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: '1',
    });
    h.service.vote('na_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: '3',
    });

    await h.timers.advanceBy(60_000);

    expect(
      h.announcements.some(
        (a) => a.serverId === 'eu_1' && a.message.includes('Failed to change map'),
      ),
    ).toBe(true);
    expect(h.sentCommands).toContainEqual({ serverId: 'na_1', command: 'changelevel Grad' });
    expect(logger.error as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
  });

  it('cancelVote clears pending RTV requests, active ballots, and tracked vote timer', async () => {
    const players = makePlayers(5);
    const h = createHarness({ initialPlayers: { eu_1: players } });

    // Stage 1 cancel clears pending RTV requests.
    h.service.vote('eu_1', { playFabId: players[0]!.playFabId, playerName: players[0]!.name });
    h.service.vote('eu_1', { playFabId: players[1]!.playFabId, playerName: players[1]!.name });
    const stage1Cancel = h.service.cancelVote('eu_1', 'AdminBob');
    expect(stage1Cancel).toMatchObject({
      status: 'cancelled',
      wasVoting: false,
      clearedRequests: 2,
      clearedBallots: 0,
    });
    expect(h.service.getServerSnapshot('eu_1')?.requestsCount).toBe(0);

    // Start a timed vote (3/5 requests).
    h.service.vote('eu_1', { playFabId: players[0]!.playFabId, playerName: players[0]!.name });
    h.service.vote('eu_1', { playFabId: players[1]!.playFabId, playerName: players[1]!.name });
    h.service.vote('eu_1', {
      playFabId: players[2]!.playFabId,
      playerName: players[2]!.name,
      choice: '1',
    });
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('voting');
    expect(h.timers.activeTimerCount()).toBe(1);

    // Admin cancels active vote -> timer cleared, ballots cleared, no changelevel on expiry.
    const activeCancel = h.service.cancelVote('eu_1', 'AdminBob');
    expect(activeCancel).toMatchObject({
      status: 'cancelled',
      wasVoting: true,
      clearedRequests: 0,
      clearedBallots: 1,
    });
    expect(h.timers.activeTimerCount()).toBe(0);
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('idle');
    expect(h.service.getServerSnapshot('eu_1')?.ballotsCount).toBe(0);

    await h.timers.advanceBy(120_000);
    expect(h.sentCommands).toEqual([]);
  });

  it('enforces initialDelaySeconds and re-arms every match on MatchState transitions', async () => {
    const players = makePlayers(2);
    const h = createHarness({
      servers: [
        makeServerConfig({
          mapVote: {
            enabled: true,
            voteDurationSeconds: 60,
            cooldownSeconds: 600,
            initialDelaySeconds: 120,
            threshold: 0.5,
            maps: ['Contraband', 'Camp'],
          },
        }),
      ],
      initialPlayers: { eu_1: players },
    });

    // Starts in initial_delay.
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('initial_delay');
    expect(h.timers.activeTimerCount()).toBe(1);
    expect(
      h.service.vote('eu_1', { playFabId: players[0]!.playFabId, playerName: players[0]!.name })
        .status,
    ).toBe('initial_delay');

    // Initial delay expires -> voting opens -> complete a vote -> enters cooldown.
    await h.timers.advanceBy(120_000);
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('idle');
    h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: '1',
    });
    await h.timers.advanceBy(60_000);
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('cooldown');
    expect(h.timers.activeTimerCount()).toBe(1);

    // Match 2 starts: leaving_map clears cooldown timer, then in_progress re-arms initial_delay.
    h.emitMatchState('eu_1', 'leaving_map', 'in_progress');
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('match_ending');
    expect(h.timers.activeTimerCount()).toBe(0);
    expect(
      h.service.vote('eu_1', { playFabId: players[0]!.playFabId, playerName: players[0]!.name })
        .status,
    ).toBe('match_ending');

    h.emitMatchState('eu_1', 'in_progress', 'leaving_map');
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('initial_delay');
    expect(h.timers.activeTimerCount()).toBe(1);

    // Advancing old cooldown remainder must not unlock early; must wait full 120s initialDelay.
    await h.timers.advanceBy(119_000);
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('initial_delay');
    await h.timers.advanceBy(1_000);
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('idle');

    // Match 3: verify repeated re-arming also clears mid-vote timers cleanly.
    h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: '2',
    });
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('voting');
    h.emitMatchState('eu_1', 'waiting_post_match', 'in_progress');
    expect(h.timers.activeTimerCount()).toBe(0);
    await h.timers.advanceBy(60_000);
    // Only Match 1's changelevel ran; Match 3's aborted vote did not fire.
    expect(h.sentCommands).toHaveLength(1);

    h.emitMatchState('eu_1', 'in_progress', 'waiting_post_match');
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('initial_delay');
  });

  it('clears tracked timers on server disconnect and service stop()', async () => {
    const players = makePlayers(2);
    const h = createHarness({ initialPlayers: { eu_1: players } });

    h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: '1',
    });
    expect(h.timers.activeTimerCount()).toBe(1);

    h.emitStateChange('eu_1', false);
    expect(h.timers.activeTimerCount()).toBe(0);
    expect(h.service.getServerSnapshot('eu_1')?.ballotsCount).toBe(0);

    // Reconnect re-arms and stop() clears all remaining timers.
    h.emitStateChange('eu_1', true, 'in_progress');
    h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: '2',
    });
    expect(h.timers.activeTimerCount()).toBe(1);

    h.service.stop();
    expect(h.timers.activeTimerCount()).toBe(0);
    await h.timers.advanceBy(120_000);
    expect(h.sentCommands).toEqual([]);
  });

  it('aborts changelevel if disconnect, match end, cancel, or stop happens during winner announcement', async () => {
    const scenarios: Array<'disconnect' | 'match_end' | 'cancel' | 'stop'> = [
      'disconnect',
      'match_end',
      'cancel',
      'stop',
    ];

    for (const scenario of scenarios) {
      const players = makePlayers(2);
      let resolveAnnounce!: () => void;
      let announceCalls = 0;
      const h = createHarness({
        initialPlayers: { eu_1: players },
        announcer: () => {
          announceCalls += 1;
          return new Promise<void>((resolve) => {
            resolveAnnounce = resolve;
          });
        },
      });

      h.service.vote('eu_1', {
        playFabId: players[0]!.playFabId,
        playerName: players[0]!.name,
        choice: '2',
      });

      await h.timers.advanceBy(60_000);
      expect(announceCalls).toBe(1);
      expect(h.sentCommands).toEqual([]);

      if (scenario === 'disconnect') {
        h.emitStateChange('eu_1', false);
      } else if (scenario === 'match_end') {
        h.emitMatchState('eu_1', 'leaving_map', 'in_progress');
      } else if (scenario === 'cancel') {
        const res = h.service.cancelVote('eu_1', 'AdminBob');
        expect(res).toMatchObject({ status: 'cancelled', wasVoting: true });
      } else {
        h.service.stop();
      }

      resolveAnnounce();
      await Promise.resolve();
      await Promise.resolve();
      expect(h.sentCommands).toEqual([]);
    }
  });
});

describe('registerMapVoteCommands + InGameCommandRouter integration', () => {
  it('keeps a newer deferred winner cancellable when an old completion finishes', async () => {
    const players = makePlayers(2);
    const releases: (() => void)[] = [];
    const h = createHarness({
      initialPlayers: { eu_1: players },
      announcer: () => new Promise<void>((resolve) => releases.push(resolve)),
    });
    const vote = () =>
      h.service.vote('eu_1', {
        playFabId: players[0]!.playFabId,
        playerName: players[0]!.name,
        choice: '2',
      });
    vote();
    await h.timers.advanceBy(60_000);
    expect(h.service.cancelVote('eu_1', 'Admin').status).toBe('cancelled');
    vote();
    await h.timers.advanceBy(60_000);
    expect(releases).toHaveLength(2);
    releases[0]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.service.cancelVote('eu_1', 'Admin').status).toBe('cancelled');
    releases[1]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.sentCommands).toEqual([]);
    h.service.stop();
  });

  it('cancels a deferred map change when the final player leaves', async () => {
    const players = makePlayers(1);
    let release!: () => void;
    const h = createHarness({
      initialPlayers: { eu_1: players },
      announcer: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    h.service.vote('eu_1', {
      playFabId: players[0]!.playFabId,
      playerName: players[0]!.name,
      choice: '2',
    });
    await h.timers.advanceBy(60_000);
    h.emitLogout('eu_1', players[0]!);
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.sentCommands).toEqual([]);
    h.service.stop();
  });
  it('handles !votemap, !rtv, !votemap cancel, and !cancelmapvote with admin gating', async () => {
    const players = makePlayers(4);
    const h = createHarness({
      servers: [makeServerConfig({ id: 'eu_1' }), makeServerConfig({ id: 'na_1', name: 'NA 1' })],
      initialPlayers: { eu_1: players, na_1: players },
    });
    h.admins.add(`eu_1:${players[3]!.playFabId}`);

    const router = new InGameCommandRouter({
      config: {
        ingamePrefix: '!',
        servers: [
          { id: 'eu_1', name: 'EU 1', ingameCommands: ['votemap', 'cancelmapvote'] },
          { id: 'na_1', name: 'NA 1', ingameCommands: ['votemap', 'cancelmapvote'] },
        ],
      },
      manager: h.manager,
      sayOptions: { burst: 100, refillIntervalMs: 10 },
    });
    registerMapVoteCommands(router, h.service);

    // Player 1 requests via !rtv alias (1/2 needed).
    const res1 = await router.handleChat(
      'eu_1',
      `Chat: ${players[0]!.playFabId}, ${players[0]!.name}, (All) !rtv`,
    );
    expect(res1.status).toBe('handled');
    expect(h.sentCommands.at(-1)?.command).toContain('requested a map vote (1/2 needed)');

    // Non-admin cannot cancel via !cancelmapvote or !votemap cancel.
    const deny1 = await router.handleChat(
      'eu_1',
      `Chat: ${players[1]!.playFabId}, ${players[1]!.name}, (All) !cancelmapvote`,
    );
    expect(deny1.status).toBe('not_admin');
    expect(h.sentCommands.at(-1)?.command).toBe(`say ${NON_ADMIN_REPLY}`);

    const deny2 = await router.handleChat(
      'eu_1',
      `Chat: ${players[1]!.playFabId}, ${players[1]!.name}, (All) !votemap cancel`,
    );
    expect(deny2.status).toBe('handled');
    expect(h.sentCommands.at(-1)?.command).toBe(`say ${NON_ADMIN_REPLY}`);

    // Player 2 opens timed vote via !votemap 2.
    await router.handleChat(
      'eu_1',
      `Chat: ${players[1]!.playFabId}, ${players[1]!.name}, (All) !votemap 2`,
    );
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('voting');
    expect(h.service.getServerSnapshot('na_1')?.phase).toBe('idle');

    // Admin cancels via !cancelmapvote.
    const cancelRes = await router.handleChat(
      'eu_1',
      `Chat: ${players[3]!.playFabId}, ${players[3]!.name}, (All) !cancelmapvote`,
    );
    expect(cancelRes.status).toBe('handled');
    expect(h.sentCommands.at(-1)?.command).toContain('Map vote cancelled by');
    expect(h.service.getServerSnapshot('eu_1')?.phase).toBe('idle');
    expect(h.timers.activeTimerCount()).toBe(0);

    // Unknown option flags are rejected instead of counting as RTV requests.
    const badFlagRes = await router.handleChat(
      'eu_1',
      `Chat: ${players[0]!.playFabId}, ${players[0]!.name}, (All) !votemap --foo`,
    );
    expect(badFlagRes.status).toBe('handled');
    expect(h.sentCommands.at(-1)?.command).toContain('option flags are not supported');
    expect(h.service.getServerSnapshot('eu_1')?.requestsCount).toBe(0);
  });
});
