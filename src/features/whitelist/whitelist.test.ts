import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { OnlinePlayer, ServerLoginEvent } from '../../servers/index.js';
import {
  buildKickCommand,
  MemoryWhitelistStore,
  normalizePlayFabId,
  sanitizeRconText,
  validateAdminIdentity,
  validatePlayFabId,
  WhitelistServerNotFoundError,
  WhitelistService,
  WhitelistValidationError,
  adminIdentityFromDiscordUser,
  isKickFailureResponse,
  type WhitelistManager,
  type WhitelistRecord,
  type WhitelistServerConfig,
  type WhitelistStore,
} from './index.js';

const EU = 'eu_1';
const NA = 'na_1';
const PF_A = '8DB047B901A3A6D0';
const PF_B = '909275ECE8FEDDB';
const PF_C = '0123456789ABCDEF';
const PF_ADMIN = 'A1B2C3D4E5F60718';
const DISCORD_ID = '100000000000000003';

type SendHandler = (serverId: string, command: string) => Promise<string>;

class FakeManager extends EventEmitter implements WhitelistManager {
  readonly sent: { serverId: string; command: string }[] = [];
  readonly refreshCalls: string[] = [];
  readonly events: string[] = [];
  readonly online = new Map<string, OnlinePlayer[]>();
  readonly admins = new Map<string, Set<string>>();
  readonly unknownAdmins = new Set<string>();
  sendHandler: SendHandler = () => Promise.resolve('OK');
  refreshHandler: (serverId: string) => Promise<void> = () => Promise.resolve();

  send(serverId: string, command: string): Promise<string> {
    this.sent.push({ serverId, command });
    this.events.push(`send:${serverId}:${command}`);
    return this.sendHandler(serverId, command);
  }

  refreshServer(serverId: string): Promise<void> {
    this.refreshCalls.push(serverId);
    this.events.push(`refresh:${serverId}`);
    return this.refreshHandler(serverId);
  }

  getOnlinePlayers(serverId: string): readonly OnlinePlayer[] {
    this.events.push(`online:${serverId}`);
    return this.online.get(serverId) ?? [];
  }

  isLiveAdmin(serverId: string, playFabId: string): boolean | null {
    if (this.unknownAdmins.has(serverId)) return null;
    return this.admins.get(serverId)?.has(playFabId.toUpperCase()) ?? false;
  }
}

class FailingGetStore extends MemoryWhitelistStore {
  override get(serverId: string): Promise<WhitelistRecord | null> {
    void serverId;
    return Promise.reject(new Error('db down'));
  }
}

function defaultServers(): WhitelistServerConfig[] {
  return [
    { id: EU, name: 'EU #1', whitelist: { enabled: false, kickOnlineOnEnable: true } },
    { id: NA, name: 'NA #1', whitelist: { enabled: false, kickOnlineOnEnable: true } },
  ];
}

function makeHarness(
  options: {
    servers?: WhitelistServerConfig[];
    store?: WhitelistStore;
    manager?: FakeManager;
    now?: Date;
  } = {},
) {
  const store = options.store ?? new MemoryWhitelistStore();
  const manager = options.manager ?? new FakeManager();
  const clock = { now: options.now ?? new Date('2026-12-14T12:00:00.000Z') };
  const servers = options.servers ?? defaultServers();
  const service = new WhitelistService({
    store,
    manager,
    servers,
    clock: () => clock.now,
    logger: pino({ level: 'silent' }),
  });
  return { service, store, manager, clock, servers };
}

function onlinePlayer(playFabId: string, name = 'Player'): OnlinePlayer {
  return {
    playFabId,
    name,
    ping: null,
    team: null,
    joinedAt: new Date('2026-12-14T11:00:00.000Z'),
  };
}

function loginEvent(
  serverId: string,
  playFabId: string,
  action: 'in' | 'out' = 'in',
  name = 'Player',
): ServerLoginEvent {
  return {
    serverId,
    serverName: serverId === EU ? 'EU #1' : 'NA #1',
    event: {
      type: 'login',
      action,
      playFabId,
      name,
      timestamp: null,
      raw: `Login: ${name} (${playFabId}) logged ${action}`,
    },
    player: onlinePlayer(playFabId, name),
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

describe('whitelist validation and RCON escaping', () => {
  it('normalizes PlayFab IDs to uppercase and rejects malformed or Discord IDs', () => {
    expect(normalizePlayFabId(`  ${PF_A.toLowerCase()} `)).toBe(PF_A);
    expect(validatePlayFabId(`  ${PF_A.toLowerCase()} `)).toBe(PF_A);
    expect(validatePlayFabId(PF_B)).toBe(PF_B);
    expect(() => validatePlayFabId('abc123')).toThrow(WhitelistValidationError);
    expect(() => validatePlayFabId('ZZZZZZZZZZZZZZZZ')).toThrow(WhitelistValidationError);
    expect(() => validatePlayFabId(DISCORD_ID)).toThrow(
      /Discord IDs cannot be used as PlayFab IDs/,
    );
  });

  it('keeps Discord and PlayFab IDs strictly in their own admin identity fields', () => {
    expect(adminIdentityFromDiscordUser({ id: DISCORD_ID, username: ' Admin ' })).toEqual({
      source: 'discord',
      name: 'Admin',
      discordId: DISCORD_ID,
    });
    expect(adminIdentityFromDiscordUser({ id: DISCORD_ID, username: 'Admin' })).not.toHaveProperty(
      'playFabId',
    );
    expect(() =>
      validateAdminIdentity({ source: 'discord', name: 'Admin', playFabId: DISCORD_ID }),
    ).toThrow(/Discord IDs cannot be stored in playFabId/);
    expect(() => validateAdminIdentity({ source: 'ingame', name: 'Admin' })).toThrow(
      /require playFabId/,
    );
    expect(() => validateAdminIdentity({ source: 'discord', name: 'Admin' })).toThrow(
      /require discordId/,
    );
    expect(
      validateAdminIdentity({
        source: 'console',
        name: 'Admin',
        playFabId: PF_ADMIN.toLowerCase(),
      }),
    ).toEqual({ source: 'console', name: 'Admin', playFabId: PF_ADMIN });
    expect(() =>
      validateAdminIdentity({ source: 'discord', name: '', discordId: DISCORD_ID }),
    ).toThrow(/name is required/);
    expect(() =>
      adminIdentityFromDiscordUser({ id: 'not-a-snowflake', username: 'Admin' }),
    ).toThrow(/Invalid Discord user ID/);
  });

  it('builds safe single-line kick commands and sanitizes control characters', () => {
    expect(buildKickCommand(` ${PF_A.toLowerCase()} `, 'line1\r\nline2\u0000\u0007')).toBe(
      `kick ${PF_A} line1 line2`,
    );
    expect(buildKickCommand(PF_A, '')).toBe(`kick ${PF_A}`);
    expect(buildKickCommand(PF_A)).toBe(`kick ${PF_A} Not on the whitelist`);
    expect(sanitizeRconText(`a\nb\tc${'x'.repeat(500)}`).length).toBeLessThanOrEqual(120);
    expect(() => buildKickCommand('x; kick everyone')).toThrow(WhitelistValidationError);
    expect(() => buildKickCommand(DISCORD_ID)).toThrow(WhitelistValidationError);
    expect(isKickFailureResponse('OK')).toBe(false);
    expect(isKickFailureResponse('')).toBe(false);
    expect(isKickFailureResponse('Unknown command')).toBe(true);
    expect(isKickFailureResponse('Player not found')).toBe(true);
  });
});

describe('WhitelistService management', () => {
  it('stores whitelists keyed by server id and survives a server rename', async () => {
    const h1 = makeHarness();
    await h1.service.addPlayer(EU, PF_A.toLowerCase());
    await h1.service.enableServer(EU, { kickOnline: false });

    const stored = await h1.store.get(EU);
    expect(stored?.serverId).toBe(EU);
    expect(stored?.players.map((p) => p.playFabId)).toEqual([PF_A]);
    expect(await h1.store.get('EU #1')).toBeNull();

    const h2 = makeHarness({
      store: h1.store,
      servers: [
        {
          id: EU,
          name: 'Removed EU Name',
          whitelist: { enabled: true, kickOnlineOnEnable: false },
        },
        { id: NA, name: 'EU #1', whitelist: { enabled: false, kickOnlineOnEnable: true } },
      ],
    });

    h2.manager.online.set(EU, [onlinePlayer(PF_B)]);

    await expect(h2.service.handleLogin(loginEvent(EU, PF_A))).resolves.toEqual({
      action: 'whitelisted',
      playFabId: PF_A,
    });
    await expect(h2.service.handleLogin(loginEvent(EU, PF_B))).resolves.toEqual({
      action: 'kicked',
      playFabId: PF_B,
    });
    expect(h2.manager.sent).toEqual([
      { serverId: EU, command: `kick ${PF_B} Not on the whitelist` },
    ]);
    await expect(h2.service.handleLogin(loginEvent(NA, PF_A))).resolves.toEqual({
      action: 'disabled',
    });
  });

  it('adds, lists, removes, and clears players with normalization, timestamps and Discord attribution', async () => {
    const h = makeHarness();
    const added = await h.service.addPlayerFromDiscord(EU, PF_A.toLowerCase(), {
      id: DISCORD_ID,
      username: 'Admin',
    });

    expect(added.added).toBe(true);
    expect(added.playFabId).toBe(PF_A);
    expect(added.whitelist.enabled).toBe(false);
    expect(added.whitelist.updatedAt).toEqual(h.clock.now);

    const record = await h.store.get(EU);
    expect(record?.players).toEqual([
      {
        playFabId: PF_A,
        addedAt: h.clock.now,
        addedBy: { source: 'discord', name: 'Admin', discordId: DISCORD_ID },
      },
    ]);
    expect(record?.players[0]?.addedBy?.playFabId).toBeUndefined();

    const duplicate = await h.service.addPlayerFromDiscord(EU, PF_A.toLowerCase(), {
      id: DISCORD_ID,
      username: 'Admin',
    });
    expect(duplicate.added).toBe(false);
    expect(duplicate.whitelist.players).toHaveLength(1);

    h.clock.now = new Date('2026-12-14T12:05:00.000Z');
    await h.service.addPlayer(EU, PF_B);
    expect((await h.service.getWhitelist(EU)).players.map((p) => p.playFabId)).toEqual([
      PF_A,
      PF_B,
    ]);

    const removed = await h.service.removePlayer(EU, PF_A.toLowerCase());
    expect(removed).toMatchObject({ removed: true, playFabId: PF_A });
    expect(removed.whitelist.players.map((p) => p.playFabId)).toEqual([PF_B]);
    const missing = await h.service.removePlayer(EU, PF_A);
    expect(missing.removed).toBe(false);

    const cleared = await h.service.clearPlayers(EU);
    expect(cleared.removed).toBe(1);
    expect(cleared.whitelist.players).toEqual([]);
    expect(cleared.whitelist.updatedAt).toEqual(h.clock.now);
    expect((await h.service.clearPlayers(EU)).removed).toBe(0);
  });

  it('rejects invalid IDs, Discord snowflakes, and unknown servers', async () => {
    const h = makeHarness();
    await expect(h.service.addPlayer(EU, 'not-an-id')).rejects.toBeInstanceOf(
      WhitelistValidationError,
    );
    await expect(h.service.addPlayer(EU, DISCORD_ID)).rejects.toThrow(
      /Discord IDs cannot be used as PlayFab IDs/,
    );
    await expect(h.service.removePlayer(EU, 'short')).rejects.toBeInstanceOf(
      WhitelistValidationError,
    );
    await expect(h.service.getWhitelist('nope')).rejects.toBeInstanceOf(
      WhitelistServerNotFoundError,
    );
    await expect(h.service.enableServer('nope')).rejects.toBeInstanceOf(
      WhitelistServerNotFoundError,
    );
  });

  it('uses config defaults when no stored record exists, including absent whitelist config', async () => {
    const h = makeHarness({
      servers: [
        { id: EU, name: 'EU #1', whitelist: { enabled: true, kickOnlineOnEnable: false } },
        { id: NA, name: 'NA #1' },
      ],
    });

    expect(await h.service.isEnabled(EU)).toBe(true);
    expect(await h.service.isEnabled(NA)).toBe(false);
    expect(await h.service.getWhitelist(EU)).toEqual({
      serverId: EU,
      enabled: true,
      players: [],
      updatedAt: null,
    });

    const added = await h.service.addPlayer(EU, PF_A);
    expect(added.whitelist.enabled).toBe(true);

    const bare = await h.service.getWhitelist(NA);
    expect(bare.enabled).toBe(false);
    h.manager.online.set(NA, [onlinePlayer(PF_B)]);
    const enabled = await h.service.enableServer(NA);
    expect(enabled.whitelist.enabled).toBe(true);
    expect(enabled.enforcement?.kicked).toEqual([PF_B]);
  });

  it('enables, disables, and toggles a server while honoring config and explicit kick options', async () => {
    const h = makeHarness({
      servers: [
        { id: EU, name: 'EU #1', whitelist: { enabled: false, kickOnlineOnEnable: false } },
        { id: NA, name: 'NA #1', whitelist: { enabled: false, kickOnlineOnEnable: true } },
      ],
    });
    h.manager.online.set(EU, [onlinePlayer(PF_B)]);

    const enabled = await h.service.enableServer(EU);
    expect(enabled.whitelist.enabled).toBe(true);
    expect(enabled.enforcement).toBeNull();
    expect(h.manager.sent).toEqual([]);
    expect(await h.service.isEnabled(EU)).toBe(true);

    const disabled = await h.service.disableServer(EU);
    expect(disabled.enabled).toBe(false);
    expect(await h.service.isEnabled(EU)).toBe(false);

    const toggledOn = await h.service.toggleServer(EU, { kickOnline: true });
    expect(toggledOn.enabled).toBe(true);
    expect(toggledOn.enforcement?.kicked).toEqual([PF_B]);
    expect(h.manager.sent).toEqual([
      { serverId: EU, command: `kick ${PF_B} Not on the whitelist` },
    ]);

    const toggledOff = await h.service.toggleServer(EU);
    expect(toggledOff.enabled).toBe(false);
    expect(toggledOff.enforcement).toBeNull();
    expect(await h.service.isEnabled(EU)).toBe(false);

    const set = await h.service.setEnabled(NA, true, { kickOnline: false });
    expect(set.whitelist.enabled).toBe(true);
    expect(await h.service.isEnabled(NA)).toBe(true);
  });
});

describe('WhitelistService login enforcement', () => {
  it('allows whitelisted players and live admins, and kicks other players in uppercase form', async () => {
    const h = makeHarness();
    h.manager.online.set(EU, [onlinePlayer(PF_B)]);
    await h.service.addPlayer(EU, PF_A);
    await h.service.enableServer(EU, { kickOnline: false });
    h.manager.admins.set(EU, new Set([PF_ADMIN]));

    await expect(h.service.handleLogin(loginEvent(EU, PF_A.toLowerCase()))).resolves.toEqual({
      action: 'whitelisted',
      playFabId: PF_A,
    });
    await expect(h.service.handleLogin(loginEvent(EU, PF_ADMIN.toLowerCase()))).resolves.toEqual({
      action: 'admin',
      playFabId: PF_ADMIN,
    });
    await expect(h.service.handleLogin(loginEvent(EU, PF_B.toLowerCase()))).resolves.toEqual({
      action: 'kicked',
      playFabId: PF_B,
    });
    expect(h.manager.sent).toEqual([
      { serverId: EU, command: `kick ${PF_B} Not on the whitelist` },
    ]);
  });

  it('does not kick when the live admin status is unknown on login', async () => {
    const h = makeHarness({
      servers: [{ id: EU, name: 'EU #1', whitelist: { enabled: true, kickOnlineOnEnable: false } }],
    });
    await h.service.addPlayer(EU, PF_A);
    h.manager.unknownAdmins.add(EU);

    await expect(h.service.handleLogin(loginEvent(EU, PF_B))).resolves.toEqual({
      action: 'admin-unknown',
      playFabId: PF_B,
    });
    await expect(h.service.handleLogin(loginEvent(EU, PF_A))).resolves.toEqual({
      action: 'whitelisted',
      playFabId: PF_A,
    });
    expect(h.manager.sent).toEqual([]);
  });

  it('does nothing on logout events, disabled servers, or invalid IDs', async () => {
    const h = makeHarness();
    await expect(h.service.handleLogin(loginEvent(EU, PF_B, 'out'))).resolves.toEqual({
      action: 'ignored',
    });

    await h.service.enableServer(EU, { kickOnline: false });
    h.manager.online.set(NA, [onlinePlayer(PF_B)]);
    await expect(h.service.handleLogin(loginEvent(NA, PF_B))).resolves.toEqual({
      action: 'disabled',
    });

    const invalid = await h.service.handleLogin(loginEvent(EU, 'bad-id'));
    expect(invalid.action).toBe('failed');
    if (invalid.action === 'failed') expect(invalid.error).toContain('PlayFab ID');
    const snowflake = await h.service.handleLogin(loginEvent(EU, DISCORD_ID));
    expect(snowflake.action).toBe('failed');
    if (snowflake.action === 'failed') {
      expect(snowflake.error).toContain('Discord IDs cannot be used');
    }
    expect(h.manager.sent).toEqual([]);
  });

  it('isolates servers: each login is checked against its own server whitelist and RCON failure does not throw', async () => {
    const h = makeHarness({
      servers: [
        { id: EU, name: 'EU #1', whitelist: { enabled: true, kickOnlineOnEnable: false } },
        { id: NA, name: 'NA #1', whitelist: { enabled: true, kickOnlineOnEnable: false } },
      ],
    });
    h.manager.online.set(EU, [onlinePlayer(PF_B), onlinePlayer(PF_C)]);
    h.manager.online.set(NA, [onlinePlayer(PF_A), onlinePlayer(PF_B)]);
    await h.service.addPlayer(EU, PF_A);
    await h.service.addPlayer(NA, PF_C);

    await expect(h.service.handleLogin(loginEvent(EU, PF_A))).resolves.toMatchObject({
      action: 'whitelisted',
    });
    await expect(h.service.handleLogin(loginEvent(NA, PF_A))).resolves.toMatchObject({
      action: 'kicked',
    });
    await expect(h.service.handleLogin(loginEvent(NA, PF_C))).resolves.toMatchObject({
      action: 'whitelisted',
    });
    await expect(h.service.handleLogin(loginEvent(EU, PF_C))).resolves.toMatchObject({
      action: 'kicked',
    });
    expect(h.manager.sent).toEqual([
      { serverId: NA, command: `kick ${PF_A} Not on the whitelist` },
      { serverId: EU, command: `kick ${PF_C} Not on the whitelist` },
    ]);

    h.manager.sendHandler = (serverId) => {
      if (serverId === EU) return Promise.reject(new Error('EU RCON down'));
      return Promise.resolve('OK');
    };
    const euFailure = await h.service.handleLogin(loginEvent(EU, PF_B));
    expect(euFailure).toMatchObject({ action: 'failed', error: 'EU RCON down' });
    const naSuccess = await h.service.handleLogin(loginEvent(NA, PF_B));
    expect(naSuccess).toEqual({ action: 'kicked', playFabId: PF_B });
    expect(h.manager.sent[h.manager.sent.length - 1]).toEqual({
      serverId: NA,
      command: `kick ${PF_B} Not on the whitelist`,
    });
  });

  it('treats an RCON failure reply as a failed kick and fails open when the store errors', async () => {
    const h = makeHarness({
      servers: [{ id: EU, name: 'EU #1', whitelist: { enabled: true, kickOnlineOnEnable: false } }],
    });
    h.manager.online.set(EU, [onlinePlayer(PF_B)]);
    h.manager.sendHandler = () => Promise.resolve('Unknown command');
    const replyFailure = await h.service.handleLogin(loginEvent(EU, PF_B));
    expect(replyFailure.action).toBe('failed');
    if (replyFailure.action === 'failed') {
      expect(replyFailure.playFabId).toBe(PF_B);
      expect(replyFailure.error).toContain('kick command failed');
    }

    const failingStore = new FailingGetStore();
    const broken = makeHarness({
      store: failingStore,
      servers: [{ id: EU, name: 'EU #1', whitelist: { enabled: true, kickOnlineOnEnable: false } }],
    });
    const storeFailure = await broken.service.handleLogin(loginEvent(EU, PF_B));
    expect(storeFailure).toMatchObject({
      action: 'failed',
      error: 'db down',
    });
    expect(broken.manager.sent).toEqual([]);
  });

  it('subscribes to and unsubscribes from ServerManager login events without unhandled rejections', async () => {
    const h = makeHarness({
      servers: [{ id: EU, name: 'EU #1', whitelist: { enabled: true, kickOnlineOnEnable: false } }],
    });
    h.manager.online.set(EU, [onlinePlayer(PF_B)]);
    h.service.start();
    h.service.start();
    h.manager.emit('login', loginEvent(EU, PF_B));
    await flushMicrotasks();
    expect(h.manager.sent).toHaveLength(1);

    h.service.stop();
    h.manager.emit('login', loginEvent(EU, PF_B));
    await flushMicrotasks();
    expect(h.manager.sent).toHaveLength(1);
  });
});

describe('WhitelistService enable-time online enforcement', () => {
  it('refreshes the live playerlist, skips whitelisted players and admins, and kicks others on the enabled server only', async () => {
    const h = makeHarness();
    await h.service.addPlayer(EU, PF_A);
    h.manager.online.set(EU, [
      onlinePlayer(PF_A, 'Alice'),
      onlinePlayer(PF_ADMIN, 'Admin'),
      onlinePlayer(PF_B, 'Bob'),
      onlinePlayer(PF_C, 'Carol'),
    ]);
    h.manager.admins.set(EU, new Set([PF_ADMIN]));
    h.manager.online.set(NA, [onlinePlayer(PF_C, 'Carol')]);

    const result = await h.service.enableServer(EU);

    expect(result.whitelist.enabled).toBe(true);
    expect(result.enforcement).toEqual({
      serverId: EU,
      checked: 4,
      kicked: [PF_B, PF_C],
      failed: [],
    });
    expect(h.manager.refreshCalls).toEqual([EU]);
    expect(h.manager.events[0]).toBe(`refresh:${EU}`);
    expect(h.manager.sent).toEqual([
      { serverId: EU, command: `kick ${PF_B} Not on the whitelist` },
      { serverId: EU, command: `kick ${PF_C} Not on the whitelist` },
    ]);
    expect(h.manager.events.some((event) => event.includes(`:${NA}`))).toBe(false);
  });

  it('skips online enforcement when the config or caller disables it, and runs it on explicit opt-in', async () => {
    const h = makeHarness({
      servers: [
        { id: EU, name: 'EU #1', whitelist: { enabled: false, kickOnlineOnEnable: false } },
      ],
    });
    h.manager.online.set(EU, [onlinePlayer(PF_B)]);

    const noKick = await h.service.enableServer(EU);
    expect(noKick.enforcement).toBeNull();
    expect(h.manager.refreshCalls).toEqual([]);
    expect(h.manager.sent).toEqual([]);

    const explicit = await h.service.enableServer(EU, { kickOnline: true });
    expect(explicit.enforcement?.kicked).toEqual([PF_B]);
    expect(h.manager.refreshCalls).toEqual([EU]);
    expect(h.manager.sent).toHaveLength(1);
  });

  it('does not kick when enforceOnline is called while the whitelist is disabled', async () => {
    const h = makeHarness();
    h.manager.online.set(EU, [onlinePlayer(PF_B)]);
    const result = await h.service.enforceOnline(EU);
    expect(result).toEqual({ serverId: EU, checked: 0, kicked: [], failed: [] });
    expect(h.manager.refreshCalls).toEqual([]);
    expect(h.manager.sent).toEqual([]);
  });

  it('contains per-player failures, continues kicking, and reports invalid IDs without sending RCON', async () => {
    const h = makeHarness();
    h.manager.online.set(EU, [
      onlinePlayer(PF_B),
      onlinePlayer(PF_C),
      onlinePlayer(PF_ADMIN),
      onlinePlayer('bad-id'),
    ]);
    h.manager.admins.set(EU, new Set());
    h.manager.sendHandler = (_serverId, command) => {
      if (command.includes(PF_B)) return Promise.reject(new Error('timeout'));
      if (command.includes(PF_C)) return Promise.resolve('Invalid player');
      return Promise.resolve('OK');
    };

    const result = await h.service.enableServer(EU);

    expect(result.enforcement?.checked).toBe(4);
    expect(result.enforcement?.kicked).toEqual([PF_ADMIN]);
    expect(result.enforcement?.failed).toEqual([
      { playFabId: PF_B, error: 'timeout' },
      { playFabId: PF_C, error: 'kick command failed: Invalid player' },
      { playFabId: 'bad-id', error: 'PlayFab ID must be 14-16 hexadecimal characters.' },
    ]);
    expect(h.manager.sent.map((entry) => entry.command)).toEqual([
      `kick ${PF_B} Not on the whitelist`,
      `kick ${PF_C} Not on the whitelist`,
      `kick ${PF_ADMIN} Not on the whitelist`,
    ]);
  });

  it('skips kicks and reports unknown live admin status during online enforcement', async () => {
    const h = makeHarness();
    h.manager.online.set(EU, [onlinePlayer(PF_B)]);
    h.manager.unknownAdmins.add(EU);

    const result = await h.service.enableServer(EU);

    expect(result.whitelist.enabled).toBe(true);
    expect(result.enforcement).toEqual({
      serverId: EU,
      checked: 1,
      kicked: [],
      failed: [{ playFabId: PF_B, error: 'admin status unknown' }],
    });
    expect(h.manager.sent).toEqual([]);
  });

  it('logs and continues when refreshing the live playerlist fails', async () => {
    const h = makeHarness();
    h.manager.online.set(EU, [onlinePlayer(PF_B)]);
    h.manager.refreshHandler = () => Promise.reject(new Error('refresh failed'));
    const result = await h.service.enableServer(EU);
    expect(result.enforcement?.kicked).toEqual([PF_B]);
  });

  it('does not kick when admin status becomes unknown after a refresh failure', async () => {
    const h = makeHarness();
    h.manager.online.set(EU, [onlinePlayer(PF_B)]);
    h.manager.refreshHandler = () => {
      h.manager.unknownAdmins.add(EU);
      return Promise.reject(new Error('refresh failed'));
    };
    const result = await h.service.enableServer(EU);
    expect(result.enforcement).toEqual({
      serverId: EU,
      checked: 1,
      kicked: [],
      failed: [{ playFabId: PF_B, error: 'admin status unknown' }],
    });
    expect(h.manager.sent).toEqual([]);
  });
});
