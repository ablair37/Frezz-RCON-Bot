import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '../config/index.js';
import {
  RconDisconnectedError,
  type RconClientEvents,
  type RconClientState,
} from '../rcon/index.js';
import { ServerManager, type RconClientLike } from '../servers/index.js';
import {
  InGameCommandRouter,
  NON_ADMIN_REPLY,
  parseDuration,
  type InGameCommandContext,
} from './index.js';

const ADMIN_ID = '1122334455667788';
const PLAYER_ID = 'AABBCCDDEEFF0011';

class FakeRconClient extends EventEmitter<RconClientEvents> implements RconClientLike {
  state: RconClientState = 'disconnected';
  readonly sentCommands: string[] = [];

  get isConnected(): boolean {
    return this.state === 'authenticated';
  }

  connect(): Promise<void> {
    this.state = 'authenticated';
    this.emit('connect');
    this.emit('authenticated');
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.state = 'disconnected';
    return Promise.resolve();
  }

  send(command: string): Promise<string> {
    if (this.state !== 'authenticated') {
      return Promise.reject(new RconDisconnectedError());
    }
    this.sentCommands.push(command);
    if (command.startsWith('listen ')) {
      return Promise.resolve('Listening');
    }
    if (command === 'info') {
      return Promise.resolve('ServerName: EU #1\nMap: Contraband\nGameMode: Duel\nPlayers: 2/32');
    }
    if (command === 'playerlist') {
      return Promise.resolve(`${PLAYER_ID}, Bob, 42 ms, Team 1`);
    }
    if (command === 'adminlist') {
      return Promise.resolve(`${ADMIN_ID}\n`);
    }
    if (command === 'alive') {
      return Promise.resolve('Alive');
    }
    return Promise.resolve('OK');
  }

  simulateBroadcast(line: string): void {
    this.emit('broadcast', line);
  }
}

function makeServerConfig(): ServerConfig {
  return {
    id: 'eu_1',
    name: 'EU #1',
    rcon: { host: '127.0.0.1', port: 27020, commandTimeoutMs: 5000, password: 'secret' },
    ignoreGlobalPunishments: false,
    adminListSaving: true,
    saveAdminActivity: true,
    teleportSystem: false,
    automod: false,
    whitelist: { enabled: false, kickOnlineOnEnable: true },
    punishments: { save: true },
    killstreaks: { enabled: false, countBotKills: false },
    status: { updateIntervalSeconds: 60, showPlayerList: true, hideIpPort: false },
    mapVote: {
      enabled: false,
      voteDurationSeconds: 60,
      cooldownSeconds: 600,
      initialDelaySeconds: 120,
      threshold: 0.5,
      maps: [],
    },
    serverDown: {
      afterMinutes: 5,
      channel: '100000000000000011',
      pingRoles: ['100000000000000002'],
    },
    stats: {},
    logChannels: {},
    ingameCommands: ['kick'],
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
}

describe('InGameCommandRouter with ServerManager', () => {
  it('dispatches chat events from ServerManager using its live adminlist', async () => {
    let client: FakeRconClient | undefined;
    const manager = new ServerManager({
      servers: [makeServerConfig()],
      refreshIntervalMs: 0,
      clientFactory: () => {
        client = new FakeRconClient();
        return client;
      },
    });

    try {
      await manager.start();
      await flushMicrotasks();
      expect(manager.isLiveAdmin('eu_1', ADMIN_ID)).toBe(true);

      const router = new InGameCommandRouter({
        config: {
          ingamePrefix: '!',
          servers: [{ id: 'eu_1', name: 'EU #1', ingameCommands: ['kick'] }],
        },
        manager,
        now: () => 0,
        sayOptions: { burst: 10, refillIntervalMs: 1000 },
      });

      let captured: InGameCommandContext | undefined;
      const handler = vi.fn(async (ctx: InGameCommandContext) => {
        captured = ctx;
        await ctx.reply('Kicked Bob');
      });
      router.register({ name: 'kick', aliases: ['k'], adminOnly: true, handler });
      const detach = router.attach(manager);

      const fake = client!;
      fake.simulateBroadcast(`Chat: ${ADMIN_ID}, Admin, (ALL) !k Bob -d 0 -r "team killing"`);
      await flushMicrotasks();

      expect(handler).toHaveBeenCalledTimes(1);
      expect(captured).toMatchObject({
        serverId: 'eu_1',
        playFabId: ADMIN_ID,
        playerName: 'Admin',
        channel: 'ALL',
        command: 'kick',
        isAdmin: true,
      });
      expect(captured?.args).toEqual(['Bob', '-d', '0', '-r', 'team killing']);
      expect(captured?.parsed.options).toEqual({ d: '0', r: 'team killing' });
      expect(parseDuration(captured?.parsed.options.d as string).permanent).toBe(true);
      expect(captured?.rawLine).toBe(
        `Chat: ${ADMIN_ID}, Admin, (ALL) !k Bob -d 0 -r "team killing"`,
      );
      expect(fake.sentCommands).toContain('say Kicked Bob');

      fake.simulateBroadcast(`Chat: ${PLAYER_ID}, Bob, (ALL) !kick Alice`);
      await flushMicrotasks();

      expect(handler).toHaveBeenCalledTimes(1);
      expect(fake.sentCommands).toContain(`say ${NON_ADMIN_REPLY}`);

      detach();
    } finally {
      await manager.stop();
    }
  });
});
