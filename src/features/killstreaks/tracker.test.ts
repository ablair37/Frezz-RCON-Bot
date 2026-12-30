import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KILLFEED_FIXTURES } from '../../rcon/fixtures/mordhau-lines.js';
import {
  parseBroadcast,
  type KillfeedBroadcastEvent,
  type MatchStateBroadcastEvent,
  type NormalizedMatchState,
} from '../../rcon/index.js';
import type {
  ServerKillfeedEvent,
  ServerLogoutEvent,
  ServerManagerEvents,
  ServerMatchStateEvent,
  ServerStateChangeEvent,
} from '../../servers/index.js';
import { KillstreakTracker, type KillstreakServerConfig } from './index.js';

const ALICE_ID = '8DB047B901A3A6D0';
const BOB_ID = '7443E1C34D59DDEC';
const CAROL_ID = 'AABBCCDDEEFF0011';

function server(
  id: string,
  overrides: Partial<KillstreakServerConfig['killstreaks']> = {},
): KillstreakServerConfig {
  return {
    id,
    name: id.toUpperCase(),
    killstreaks: { enabled: true, countBotKills: false, ...overrides },
  };
}

function killEvent(
  killer: { id: string | null; name: string | null },
  victim: { id: string | null; name: string | null },
  overrides: Partial<KillfeedBroadcastEvent> = {},
): KillfeedBroadcastEvent {
  return {
    type: 'killfeed',
    suicide: false,
    killerId: killer.id,
    killerName: killer.name,
    victimId: victim.id,
    victimName: victim.name ?? '',
    timestamp: null,
    raw: 'Killfeed: test',
    ...overrides,
  };
}

function killPayload(serverId: string, event: KillfeedBroadcastEvent): ServerKillfeedEvent {
  return { serverId, serverName: serverId.toUpperCase(), event };
}

function suicideEvent(victimId: string | null, victimName: string): KillfeedBroadcastEvent {
  return {
    type: 'killfeed',
    suicide: true,
    killerId: null,
    killerName: null,
    victimId,
    victimName,
    timestamp: null,
    raw: 'Killfeed: suicide',
  };
}

function matchState(
  serverId: string,
  state: NormalizedMatchState,
  previousState: NormalizedMatchState | null,
): ServerMatchStateEvent {
  const event: MatchStateBroadcastEvent = {
    type: 'match_state',
    state,
    rawState: state,
    raw: `MatchState: ${state}`,
  };
  return { serverId, serverName: serverId.toUpperCase(), event, previousState };
}

function stateChange(
  serverId: string,
  connected: boolean,
  reconnected = false,
): ServerStateChangeEvent {
  return {
    serverId,
    serverName: serverId.toUpperCase(),
    connected,
    reconnected,
    state: {} as ServerStateChangeEvent['state'],
  };
}

function logout(serverId: string, playFabId: string): ServerLogoutEvent {
  return {
    serverId,
    serverName: serverId.toUpperCase(),
    event: {
      type: 'login',
      action: 'out',
      playFabId,
      name: '',
      timestamp: null,
      raw: 'Login: test logged out',
    },
    player: null,
  };
}

function makeTracker(
  options: {
    servers?: KillstreakServerConfig[];
    messages?: Record<string, string>;
    sender?: (serverId: string, message: string) => void | Promise<void>;
    now?: () => number;
  } = {},
) {
  const sent: { serverId: string; message: string }[] = [];
  let now = 1000;
  const sender =
    options.sender ??
    vi.fn((serverId: string, message: string) => {
      sent.push({ serverId, message });
    });
  const tracker = new KillstreakTracker({
    servers: options.servers ?? [server('eu_1')],
    messages: options.messages ?? {
      '2': '{player} has {streak} kills!',
      '5': '{player} is on a 5 kill streak!',
    },
    sender,
    logger: pino({ level: 'silent' }),
    now: options.now ?? (() => now),
  });
  return {
    tracker,
    sender,
    sent,
    advance: (ms: number): void => {
      now += ms;
    },
  };
}

const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (originalNodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = originalNodeEnv;
  }
});

describe('KillstreakTracker streaks and announcements', () => {
  it('increments streaks, announces first blood and milestones outside production', async () => {
    process.env.NODE_ENV = 'development';
    const { tracker, sent } = makeTracker();

    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    expect(sent.map((m) => m.message)).toEqual(['First blood: Alice!']);

    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    expect(sent.map((m) => m.message)).toEqual(['First blood: Alice!', 'Alice has 2 kills!']);

    const snapshot = tracker.getServerSnapshot('eu_1');
    expect(snapshot?.players).toEqual([
      expect.objectContaining({ playFabId: ALICE_ID, name: 'Alice', streak: 2, bestStreak: 2 }),
    ]);
    expect(snapshot?.top).toEqual(
      expect.objectContaining({ playFabId: ALICE_ID, name: 'Alice', streak: 2 }),
    );
    expect(snapshot?.matchKills).toBe(2);
    expect(snapshot?.players[0]?.updatedAt).toBe(1000);
  });

  it('uses configured killstreakMessages templates and first-blood override at 1', async () => {
    const { tracker, sent } = makeTracker({
      messages: {
        '1': 'Opening blow by {player}!',
        '3': '{player} reaches {streak} kills',
      },
    });

    for (let i = 0; i < 3; i += 1) {
      await tracker.handleKillfeed(
        killPayload(
          'eu_1',
          killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' }),
        ),
      );
    }

    expect(sent.map((m) => m.message)).toEqual(['Opening blow by Alice!', 'Alice reaches 3 kills']);
  });

  it('resets a victim streak on death and announces ended streaks at 5 or more', async () => {
    const { tracker, sent } = makeTracker();

    for (let i = 0; i < 5; i += 1) {
      await tracker.handleKillfeed(
        killPayload(
          'eu_1',
          killEvent({ id: ALICE_ID, name: 'Alice' }, { id: CAROL_ID, name: 'Carol' }),
        ),
      );
    }
    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(5);
    expect(tracker.getTopStreak('eu_1')?.streak).toBe(5);

    sent.length = 0;
    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: BOB_ID, name: 'Bob' }, { id: ALICE_ID, name: 'Alice' })),
    );

    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(0);
    expect(tracker.findPlayer('eu_1', 'Bob')?.streak).toBe(1);
    expect(tracker.getTopStreak('eu_1')).toEqual(
      expect.objectContaining({ playFabId: ALICE_ID, streak: 5 }),
    );
    expect(sent.map((m) => m.message)).toEqual(["Bob ended Alice's 5 kill streak!"]);
  });

  it('does not announce ended streaks below the threshold and respects a custom threshold', async () => {
    const { tracker, sent } = makeTracker({ messages: {} });

    for (let i = 0; i < 4; i += 1) {
      await tracker.handleKillfeed(
        killPayload(
          'eu_1',
          killEvent({ id: ALICE_ID, name: 'Alice' }, { id: CAROL_ID, name: 'Carol' }),
        ),
      );
    }
    sent.length = 0;
    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: BOB_ID, name: 'Bob' }, { id: ALICE_ID, name: 'Alice' })),
    );
    expect(sent).toEqual([]);

    const custom = new KillstreakTracker({
      servers: [server('eu_1')],
      sender: (serverId, message) => {
        sent.push({ serverId, message });
      },
      endedStreakThreshold: 2,
      firstBloodMessage: '',
    });
    await custom.handleKillfeed(
      killPayload(
        'eu_1',
        killEvent({ id: ALICE_ID, name: 'Alice' }, { id: CAROL_ID, name: 'Carol' }),
      ),
    );
    await custom.handleKillfeed(
      killPayload(
        'eu_1',
        killEvent({ id: ALICE_ID, name: 'Alice' }, { id: CAROL_ID, name: 'Carol' }),
      ),
    );
    sent.length = 0;
    await custom.handleKillfeed(
      killPayload('eu_1', killEvent({ id: BOB_ID, name: 'Bob' }, { id: ALICE_ID, name: 'Alice' })),
    );
    expect(sent.map((m) => m.message)).toEqual(["Bob ended Alice's 2 kill streak!"]);
  });

  it('resets the streak on suicide', async () => {
    const { tracker, sent } = makeTracker({ messages: {} });

    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(2);

    await tracker.handleKillfeed(killPayload('eu_1', suicideEvent(ALICE_ID, 'Alice')));
    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(0);

    sent.length = 0;
    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(1);
    expect(sent.map((m) => m.message)).toEqual([]);
  });

  it('treats a self-kill (same ID) as a streak reset, not a kill', async () => {
    const { tracker } = makeTracker({ messages: {} });
    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );

    await tracker.handleKillfeed(
      killPayload(
        'eu_1',
        killEvent({ id: ALICE_ID, name: 'Alice' }, { id: ALICE_ID, name: 'Alice' }),
      ),
    );
    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(0);
    expect(tracker.getServerSnapshot('eu_1')?.matchKills).toBe(2);
  });
});

describe('KillstreakTracker bot-kill handling', () => {
  it('ignores bot kills when countBotKills is false', async () => {
    const { tracker, sent } = makeTracker({ messages: {} });

    // Player kills a bot (no ID).
    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: null, name: 'Bot' })),
    );
    expect(tracker.findPlayer('eu_1', 'Alice')).toBeNull();
    expect(tracker.getServerSnapshot('eu_1')?.matchKills).toBe(0);

    // Player builds a streak, then a bot kills them: ignored, streak survives.
    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    await tracker.handleKillfeed(
      killPayload(
        'eu_1',
        killEvent({ id: null, name: 'BotArcher' }, { id: ALICE_ID, name: 'Alice' }),
      ),
    );
    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(1);
    expect(sent.map((m) => m.message)).toEqual(['First blood: Alice!']);
  });

  it('counts bot kills and resets victims on bot kills when countBotKills is true', async () => {
    const { tracker, sent } = makeTracker({
      servers: [server('eu_1', { countBotKills: true })],
      messages: {},
    });

    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: null, name: 'Bot' })),
    );
    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: null, name: 'Bot' })),
    );
    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(2);
    expect(tracker.getServerSnapshot('eu_1')?.players).toHaveLength(1);

    await tracker.handleKillfeed(
      killPayload(
        'eu_1',
        killEvent({ id: null, name: 'BotArcher' }, { id: ALICE_ID, name: 'Alice' }),
      ),
    );
    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(0);
    expect(tracker.getServerSnapshot('eu_1')?.players).toEqual([]);
    expect(sent.map((m) => m.message)).toEqual(['First blood: Alice!']);
  });

  it('ends a human streak on a parsed bot kill and fires the ended-streak report when countBotKills is true', async () => {
    const parsed = (raw: string): ServerKillfeedEvent => {
      const event = parseBroadcast(raw);
      expect(event.type).toBe('killfeed');
      return killPayload('eu_1', event as KillfeedBroadcastEvent);
    };
    const sent: string[] = [];
    const report = vi.fn().mockResolvedValue(undefined);
    const tracker = new KillstreakTracker({
      servers: [server('eu_1', { countBotKills: true })],
      messages: {},
      sender: (_serverId, message) => {
        sent.push(message);
      },
      report,
    });

    // The live capture: Fred Flintstone kills the Poobah Jr bot, five times.
    for (let i = 0; i < 5; i += 1) {
      await tracker.handleKillfeed(parsed(KILLFEED_FIXTURES.killBotVictimCaptured));
    }
    expect(tracker.findPlayer('eu_1', 'Fred Flintstone')?.streak).toBe(5);

    // Bot-vs-bot kills and bot suicides never create a player row or touch the streak.
    await tracker.handleKillfeed(parsed(KILLFEED_FIXTURES.killBotKillsBot));
    await tracker.handleKillfeed(parsed(KILLFEED_FIXTURES.suicideBot));
    expect(tracker.getServerSnapshot('eu_1')?.players).toEqual([
      expect.objectContaining({ name: 'Fred Flintstone', streak: 5 }),
    ]);

    sent.length = 0;
    report.mockClear();
    await tracker.handleKillfeed(parsed(KILLFEED_FIXTURES.killBotKiller));
    expect(tracker.findPlayer('eu_1', 'Fred Flintstone')?.streak).toBe(0);
    expect(tracker.getServerSnapshot('eu_1')?.players).toEqual([]);
    expect(tracker.getServerSnapshot('eu_1')?.matchKills).toBe(5);
    expect(sent).toEqual(["Poobah Jr ended Fred Flintstone's 5 kill streak!"]);
    expect(report.mock.calls).toEqual([
      ['eu_1', "Poobah Jr ended Fred Flintstone's 5 kill streak!"],
    ]);
  });

  it('is safe when killer or victim IDs and names are null or both are bots', async () => {
    const { tracker } = makeTracker({
      servers: [server('eu_1', { countBotKills: true })],
      messages: {},
    });

    await expect(
      tracker.handleKillfeed(
        killPayload('eu_1', killEvent({ id: null, name: null }, { id: null, name: null })),
      ),
    ).resolves.toBeUndefined();
    await expect(
      tracker.handleKillfeed(
        killPayload('eu_1', killEvent({ id: ALICE_ID, name: null }, { id: null, name: null })),
      ),
    ).resolves.toBeUndefined();
    expect(tracker.findPlayer('eu_1', ALICE_ID)?.streak).toBe(1);
    await expect(
      tracker.handleKillfeed(
        killPayload('eu_1', killEvent({ id: null, name: null }, { id: ALICE_ID, name: 'Alice' })),
      ),
    ).resolves.toBeUndefined();
    await expect(
      tracker.handleKillfeed(killPayload('eu_1', suicideEvent(null, 'Bot'))),
    ).resolves.toBeUndefined();

    // A null killer resets a real victim safely; the null-victim kill credited Alice first.
    expect(tracker.findPlayer('eu_1', ALICE_ID)?.streak).toBe(0);
    expect(tracker.getServerSnapshot('eu_1')?.matchKills).toBe(1);
  });
});

describe('KillstreakTracker resets and isolation', () => {
  it('resets on match transitions, map change, disconnect, and logout', async () => {
    const { tracker, sent } = makeTracker({ messages: {} });

    const kill = () =>
      tracker.handleKillfeed(
        killPayload(
          'eu_1',
          killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' }),
        ),
      );

    await kill();
    await kill();
    tracker.handleMatchState(matchState('eu_1', 'in_progress', 'waiting_to_start'));
    expect(tracker.findPlayer('eu_1', 'Alice')).toBeNull();
    expect(tracker.getTopStreak('eu_1')).toBeNull();

    await kill();
    await kill();
    tracker.handleMatchState(matchState('eu_1', 'leaving_map', 'in_progress'));
    expect(tracker.getServerSnapshot('eu_1')?.matchKills).toBe(0);

    await kill();
    tracker.handleStateChange(stateChange('eu_1', false));
    expect(tracker.findPlayer('eu_1', 'Alice')).toBeNull();

    await kill();
    tracker.handleStateChange(stateChange('eu_1', true, true));
    expect(tracker.findPlayer('eu_1', 'Alice')).toBeNull();

    await kill();
    await kill();
    tracker.handleLogout(logout('eu_1', ALICE_ID));
    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(0);
    expect(tracker.getTopStreak('eu_1')?.streak).toBe(2);

    // New match re-announces first blood.
    sent.length = 0;
    tracker.handleMatchState(matchState('eu_1', 'waiting_to_start', 'waiting_post_match'));
    await kill();
    expect(sent.map((m) => m.message)).toEqual(['First blood: Alice!']);
  });

  it('keeps servers isolated and contains sender failures per server', async () => {
    const sent: { serverId: string; message: string }[] = [];
    const sender = vi.fn((serverId: string, message: string) => {
      if (serverId === 'eu_1') {
        throw new Error('Discord webhook down');
      }
      sent.push({ serverId, message });
    });
    const tracker = new KillstreakTracker({
      servers: [server('eu_1'), server('na_1'), server('off_1', { enabled: false })],
      messages: {},
      sender,
      logger: pino({ level: 'silent' }),
    });

    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    await tracker.handleKillfeed(
      killPayload('na_1', killEvent({ id: CAROL_ID, name: 'Carol' }, { id: BOB_ID, name: 'Bob' })),
    );
    await tracker.handleKillfeed(
      killPayload('off_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );

    expect(sent).toEqual([{ serverId: 'na_1', message: 'First blood: Carol!' }]);
    expect(tracker.findPlayer('eu_1', 'Alice')?.streak).toBe(1);
    expect(tracker.findPlayer('na_1', 'Carol')?.streak).toBe(1);
    expect(tracker.findPlayer('na_1', 'Alice')).toBeNull();
    expect(tracker.getServerSnapshot('off_1')?.players).toEqual([]);
    expect(tracker.getServerSnapshot('missing')).toBeNull();
  });

  it('attaches to a ServerManager-like event source and detaches idempotently', async () => {
    const source = new EventEmitter<ServerManagerEvents>();
    const { tracker, sent } = makeTracker({ messages: {} });
    const detach = tracker.attach(source);

    source.emit(
      'killfeed',
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    await Promise.resolve();
    expect(sent.map((m) => m.message)).toEqual(['First blood: Alice!']);

    source.emit('matchstate', matchState('eu_1', 'leaving_map', 'in_progress'));
    expect(tracker.findPlayer('eu_1', 'Alice')).toBeNull();

    detach();
    detach();
    source.emit(
      'killfeed',
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    await Promise.resolve();
    expect(tracker.findPlayer('eu_1', 'Alice')).toBeNull();
  });

  it('uses the injected clock for timestamps and a manager sender when no sender is given', async () => {
    let now = 5000;
    const commands: { serverId: string; command: string }[] = [];
    const tracker = new KillstreakTracker({
      servers: [server('eu_1')],
      messages: {},
      manager: {
        send: (serverId, command) => {
          commands.push({ serverId, command });
          return Promise.resolve('OK');
        },
      },
      now: () => now,
      logger: pino({ level: 'silent' }),
    });

    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    expect(tracker.findPlayer('eu_1', 'Alice')?.updatedAt).toBe(5000);
    expect(tracker.getTopStreak('eu_1')?.achievedAt).toBe(5000);
    expect(commands).toEqual([{ serverId: 'eu_1', command: 'say First blood: Alice!' }]);

    now = 9000;
    await tracker.handleKillfeed(
      killPayload('eu_1', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    expect(tracker.findPlayer('eu_1', 'Alice')?.updatedAt).toBe(9000);
  });
});

describe('independent killstreak reporting', () => {
  it.each(['success', 'failed', 'absent'])(
    'posts a report when in-game sender is %s',
    async (mode) => {
      const report = vi.fn().mockResolvedValue(undefined);
      const sender = vi
        .fn()
        .mockImplementation(() =>
          mode === 'failed' ? Promise.reject(new Error('RCON offline')) : Promise.resolve(),
        );
      const tracker = new KillstreakTracker({
        servers: [server('eu')],
        report,
        ...(mode === 'absent' ? {} : { sender }),
      });
      await tracker.handleKillfeed(
        killPayload('eu', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
      );
      expect(report).toHaveBeenCalledWith('eu', 'First blood: Alice!');
    },
  );
  it('retains in-game announcements when reporting fails', async () => {
    const sender = vi.fn().mockResolvedValue(undefined);
    const report = vi.fn().mockRejectedValue(new Error('Discord offline'));
    const tracker = new KillstreakTracker({ servers: [server('eu')], sender, report });
    await tracker.handleKillfeed(
      killPayload('eu', killEvent({ id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' })),
    );
    expect(sender).toHaveBeenCalledWith('eu', 'First blood: Alice!');
    expect(report).toHaveBeenCalledOnce();
  });
});
