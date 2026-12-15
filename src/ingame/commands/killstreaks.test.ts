import { describe, expect, it, vi } from 'vitest';
import {
  KillstreakTracker,
  type KillstreakServerConfig,
} from '../../features/killstreaks/index.js';
import type { ServerChatEvent } from '../../servers/index.js';
import { InGameCommandRouter } from '../router.js';
import { registerKillstreakCommands } from './killstreaks.js';

const ALICE_ID = '8DB047B901A3A6D0';
const BOB_ID = '7443E1C34D59DDEC';

function server(id: string, enabled = true): KillstreakServerConfig {
  return {
    id,
    name: id.toUpperCase(),
    killstreaks: { enabled, countBotKills: false },
  };
}

function makeHarness(options: { servers?: KillstreakServerConfig[] } = {}) {
  const tracker = new KillstreakTracker({
    servers: options.servers ?? [server('eu_1'), server('na_1')],
    messages: {},
    sender: () => {},
  });
  const sent: { serverId: string; command: string }[] = [];
  const router = new InGameCommandRouter({
    config: {
      ingamePrefix: '!',
      servers: [
        { id: 'eu_1', name: 'EU #1', ingameCommands: ['killstreak', 'topkillstreak'] },
        { id: 'na_1', name: 'NA #1', ingameCommands: ['killstreak', 'topkillstreak'] },
      ],
    },
    manager: {
      send: (serverId, command) => {
        sent.push({ serverId, command });
        return Promise.resolve('OK');
      },
      isLiveAdmin: () => false,
    },
    now: () => 0,
    sayOptions: { burst: 50, refillIntervalMs: 1000 },
  });
  registerKillstreakCommands(router, tracker);
  return { tracker, router, sent };
}

function chat(serverId: string, playFabId: string, name: string, message: string): ServerChatEvent {
  return {
    serverId,
    serverName: serverId.toUpperCase(),
    event: {
      type: 'chat',
      playFabId,
      name,
      channel: 'ALL',
      message,
      raw: `Chat: ${playFabId}, ${name}, (ALL) ${message}`,
    },
  };
}

async function recordKill(
  tracker: KillstreakTracker,
  serverId: string,
  killer: { id: string; name: string },
  victim: { id: string; name: string },
): Promise<void> {
  await tracker.handleKillfeed({
    serverId,
    serverName: serverId.toUpperCase(),
    event: {
      type: 'killfeed',
      suicide: false,
      killerId: killer.id,
      killerName: killer.name,
      victimId: victim.id,
      victimName: victim.name,
      timestamp: null,
      raw: 'Killfeed: test',
    },
  });
}

describe('in-game killstreak commands', () => {
  it('reports the caller streak, a named player streak, and missing players', async () => {
    const { tracker, router, sent } = makeHarness();
    await recordKill(tracker, 'eu_1', { id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' });
    await recordKill(tracker, 'eu_1', { id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' });

    expect(
      (await router.handleChatEvent(chat('eu_1', ALICE_ID, 'Alice', '!killstreak'))).status,
    ).toBe('handled');
    expect(
      (await router.handleChatEvent(chat('eu_1', BOB_ID, 'Bob', '!killstreak Alice'))).status,
    ).toBe('handled');
    expect(
      (await router.handleChatEvent(chat('eu_1', BOB_ID, 'Bob', '!killstreak Nobody'))).status,
    ).toBe('handled');

    expect(sent).toEqual([
      { serverId: 'eu_1', command: 'say Alice is on a 2 kill streak!' },
      { serverId: 'eu_1', command: 'say Alice is on a 2 kill streak!' },
      { serverId: 'eu_1', command: 'say No active kill streak for Nobody.' },
    ]);
  });

  it('reports topkillstreak for the match and resets with the match', async () => {
    const { tracker, router, sent } = makeHarness();

    expect(
      (await router.handleChatEvent(chat('eu_1', ALICE_ID, 'Alice', '!topkillstreak'))).status,
    ).toBe('handled');
    expect(sent).toEqual([
      { serverId: 'eu_1', command: 'say No killstreaks have been recorded this match.' },
    ]);

    await recordKill(tracker, 'eu_1', { id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' });
    await recordKill(tracker, 'eu_1', { id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' });
    sent.length = 0;

    await router.handleChatEvent(chat('eu_1', BOB_ID, 'Bob', '!topkillstreak'));
    expect(sent).toEqual([
      { serverId: 'eu_1', command: 'say Alice holds the top killstreak with 2 kills this match!' },
    ]);

    tracker.handleMatchState({
      serverId: 'eu_1',
      serverName: 'EU #1',
      previousState: 'in_progress',
      event: {
        type: 'match_state',
        state: 'leaving_map',
        rawState: 'Leaving map',
        raw: 'MatchState: Leaving map',
      },
    });
    sent.length = 0;
    await router.handleChatEvent(chat('eu_1', BOB_ID, 'Bob', '!topkillstreak'));
    expect(sent).toEqual([
      { serverId: 'eu_1', command: 'say No killstreaks have been recorded this match.' },
    ]);
  });

  it('keeps servers isolated and reports disabled servers', async () => {
    const { tracker, router, sent } = makeHarness({
      servers: [server('eu_1'), server('na_1', false)],
    });
    await recordKill(tracker, 'eu_1', { id: ALICE_ID, name: 'Alice' }, { id: BOB_ID, name: 'Bob' });

    await router.handleChatEvent(chat('na_1', ALICE_ID, 'Alice', '!killstreak'));
    await router.handleChatEvent(chat('eu_1', ALICE_ID, 'Alice', '!killstreak'));

    expect(sent).toEqual([
      { serverId: 'na_1', command: 'say Killstreaks are disabled on this server.' },
      { serverId: 'eu_1', command: 'say Alice is on a 1 kill streak!' },
    ]);
  });

  it('is only dispatched when enabled in the server ingameCommands list', async () => {
    const tracker = new KillstreakTracker({ servers: [server('eu_1')], sender: () => {} });
    const router = new InGameCommandRouter({
      config: {
        ingamePrefix: '!',
        servers: [{ id: 'eu_1', name: 'EU #1', ingameCommands: [] }],
      },
      manager: { send: () => Promise.resolve('OK'), isLiveAdmin: () => false },
      now: () => 0,
    });
    registerKillstreakCommands(router, tracker);

    expect(
      (await router.handleChatEvent(chat('eu_1', ALICE_ID, 'Alice', '!killstreak'))).status,
    ).toBe('disabled');
    expect(
      (await router.handleChatEvent(chat('eu_1', ALICE_ID, 'Alice', '!topkillstreak'))).status,
    ).toBe('disabled');
  });

  it('registers both commands with the router', () => {
    const tracker = new KillstreakTracker({ servers: [server('eu_1')], sender: () => {} });
    const register = vi.fn();
    const router = { register } as unknown as InGameCommandRouter;
    registerKillstreakCommands(router, tracker);
    expect(register).toHaveBeenCalledTimes(2);
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ name: 'killstreak' }));
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ name: 'topkillstreak' }));
  });
});
