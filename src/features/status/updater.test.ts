import { EventEmitter, once } from 'node:events';
import type { Logger } from 'pino';
import { describe, expect, it } from 'vitest';
import type { ServerConfig } from '../../config/index.js';
import type { OnlinePlayer, ServerLiveState, TimerScheduler } from '../../servers/index.js';
import {
  DEFAULT_MAX_EDIT_FAILURES,
  StatusUpdater,
  type PersistedStatusMessage,
  type StatusDiscordApi,
  type StatusMessagePayload,
  type StatusMessageRef,
  type StatusMessageStore,
  type StatusStateProvider,
} from './index.js';

interface ServerOverrides {
  id?: string;
  name?: string;
  channel?: string | null;
  updateIntervalSeconds?: number;
  showPlayerList?: boolean;
  hideIpPort?: boolean;
  country?: string;
}

function makeServer(overrides: ServerOverrides = {}): ServerConfig {
  const channel = overrides.channel === undefined ? '100000000000000010' : overrides.channel;
  return {
    id: overrides.id ?? 'eu_1',
    name: overrides.name ?? "Fred's Fights EU #1",
    rcon: { host: '203.0.113.10', port: 27020, commandTimeoutMs: 5000, password: 'secret' },
    ignoreGlobalPunishments: false,
    adminListSaving: false,
    saveAdminActivity: true,
    teleportSystem: false,
    automod: false,
    whitelist: { enabled: false, kickOnlineOnEnable: true },
    punishments: { save: true },
    killstreaks: { enabled: false, countBotKills: false },
    status: {
      ...(channel ? { channel } : {}),
      updateIntervalSeconds: overrides.updateIntervalSeconds ?? 60,
      showPlayerList: overrides.showPlayerList ?? true,
      hideIpPort: overrides.hideIpPort ?? false,
      ...(overrides.country !== undefined ? { country: overrides.country } : {}),
    },
    mapVote: {
      enabled: false,
      voteDurationSeconds: 60,
      cooldownSeconds: 600,
      initialDelaySeconds: 120,
      threshold: 0.5,
      maps: [],
    },
    serverDown: { afterMinutes: 5, pingRoles: [] },
    stats: {},
    logChannels: {},
    ingameCommands: [],
  };
}

function makeState(
  overrides: {
    connected?: boolean;
    map?: string | null;
    gamemode?: string | null;
    players?: string[];
  } = {},
): ServerLiveState {
  const players = new Map<string, OnlinePlayer>();
  (overrides.players ?? []).forEach((name, index) => {
    const playFabId = `AABBCCDDEEFF00${String(index).padStart(2, '0')}`;
    players.set(playFabId, {
      playFabId,
      name,
      ping: 20,
      team: 'red',
      joinedAt: new Date(1_700_000_000_000),
    });
  });
  const connected = overrides.connected ?? true;
  return {
    serverId: 'eu_1',
    serverName: "Fred's Fights EU #1",
    connected,
    clientState: connected ? 'authenticated' : 'disconnected',
    map: overrides.map === undefined ? 'Grad' : overrides.map,
    gamemode: overrides.gamemode === undefined ? 'Frontline' : overrides.gamemode,
    hostname: "Fred's Fights EU #1",
    maxPlayers: 32,
    matchState: 'in_progress',
    rawMatchState: 'MatchState: Playing',
    players,
    admins: new Set(),
    adminsKnown: true,
    adminsRefreshedAt: new Date(1_700_000_000_000),
    lastConnectedAt: new Date(1_700_000_000_000),
    lastDisconnectedAt: null,
    downSince: null,
    downAlertSent: false,
    subscribedChannels: new Set(),
  };
}

class FakeTimers implements TimerScheduler {
  nowValue = 1_700_000_000_000;
  readonly intervals = new Map<number, { fn: () => void; ms: number }>();
  private readonly timeouts = new Map<number, { fn: () => void; ms: number }>();
  private nextHandle = 1;

  now(): number {
    return this.nowValue;
  }

  setTimeout(fn: () => void, ms: number): NodeJS.Timeout {
    const id = this.nextHandle++;
    this.timeouts.set(id, { fn, ms });
    return id as unknown as NodeJS.Timeout;
  }

  clearTimeout(handle: NodeJS.Timeout): void {
    this.timeouts.delete(handle as unknown as number);
  }

  setInterval(fn: () => void, ms: number): NodeJS.Timeout {
    const id = this.nextHandle++;
    this.intervals.set(id, { fn, ms });
    return id as unknown as NodeJS.Timeout;
  }

  clearInterval(handle: NodeJS.Timeout): void {
    this.intervals.delete(handle as unknown as number);
  }

  async tickAll(): Promise<void> {
    this.nowValue += 1000;
    for (const { fn } of [...this.intervals.values()]) {
      fn();
    }
    await flush();
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

class FakeDiscord implements StatusDiscordApi {
  readonly sent: { channelId: string; payload: StatusMessagePayload }[] = [];
  readonly edits: { channelId: string; messageId: string; payload: StatusMessagePayload }[] = [];
  readonly findCalls: { channelId: string; serverId: string }[] = [];
  sendAttempts = 0;
  editAttempts = 0;
  private nextId = 100;
  sendError: ((channelId: string) => Error | null) | null = null;
  editError: ((channelId: string, messageId: string) => Error | null) | null = null;
  findResult: ((channelId: string, serverId: string) => Promise<StatusMessageRef | null>) | null =
    null;

  sendMessage(channelId: string, payload: StatusMessagePayload): Promise<StatusMessageRef> {
    this.sendAttempts += 1;
    const error = this.sendError?.(channelId) ?? null;
    if (error) {
      return Promise.reject(error);
    }
    const id = String(this.nextId++);
    this.sent.push({ channelId, payload });
    return Promise.resolve({ id });
  }

  editMessage(channelId: string, messageId: string, payload: StatusMessagePayload): Promise<void> {
    this.editAttempts += 1;
    const error = this.editError?.(channelId, messageId) ?? null;
    if (error) {
      return Promise.reject(error);
    }
    this.edits.push({ channelId, messageId, payload });
    return Promise.resolve();
  }

  async findOwnMessage(channelId: string, serverId: string): Promise<StatusMessageRef | null> {
    this.findCalls.push({ channelId, serverId });
    return (await this.findResult?.(channelId, serverId)) ?? null;
  }
}

class FakeStore implements StatusMessageStore {
  readonly values = new Map<string, string>();
  readonly gets: { serverId: string; channelId: string }[] = [];
  readonly sets: PersistedStatusMessage[] = [];
  getError: ((serverId: string) => Error | null) | null = null;
  setError: ((record: PersistedStatusMessage) => Error | null) | null = null;

  setValue(serverId: string, channelId: string, messageId: string): void {
    this.values.set(`${serverId}:${channelId}`, messageId);
  }

  value(serverId: string, channelId: string): string | undefined {
    return this.values.get(`${serverId}:${channelId}`);
  }

  get(serverId: string, channelId: string): Promise<string | null> {
    this.gets.push({ serverId, channelId });
    const error = this.getError?.(serverId) ?? null;
    if (error) {
      return Promise.reject(error);
    }
    return Promise.resolve(this.values.get(`${serverId}:${channelId}`) ?? null);
  }

  set(record: PersistedStatusMessage): Promise<void> {
    this.sets.push(record);
    const error = this.setError?.(record) ?? null;
    if (error) {
      return Promise.reject(error);
    }
    this.values.set(`${record.serverId}:${record.channelId}`, record.messageId);
    return Promise.resolve();
  }
}

class FakeManager implements StatusStateProvider {
  readonly states = new Map<string, ServerLiveState>();
  readonly errors = new Set<string>();

  getServerState(serverId: string): ServerLiveState | undefined {
    if (this.errors.has(serverId)) {
      throw new Error(`state provider failed for ${serverId}`);
    }
    return this.states.get(serverId);
  }
}

function embedOf(payload: StatusMessagePayload): StatusMessagePayload['embeds'][number] {
  const embed = payload.embeds[0];
  if (!embed) {
    throw new Error('missing embed');
  }
  return embed;
}

function fieldValue(payload: StatusMessagePayload, name: string): string | undefined {
  return embedOf(payload).fields?.find((field) => field.name === name)?.value;
}

describe('StatusUpdater', () => {
  it('logs a configuration warning for an invalid status.country and omits its flag', async () => {
    const server = makeServer({ country: 'ZZ' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    const store = new FakeStore();
    const manager = new FakeManager();
    manager.states.set('eu_1', makeState());
    const warnings: { context: unknown; message: string | undefined }[] = [];
    const logger = {
      warn: (context: unknown, message?: string) => {
        warnings.push({ context, message });
      },
    } as unknown as Logger;

    const updater = new StatusUpdater({
      servers: [server],
      manager,
      discord,
      store,
      timers,
      logger,
    });
    await updater.start();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.context).toEqual({ serverId: 'eu_1', country: 'ZZ' });
    expect(warnings[0]!.message).toMatch(/status\.country/);
    const embed = embedOf(discord.sent[0]!.payload);
    expect(embed.fields?.some((field) => field.name === 'Country')).toBe(false);

    await updater.stop();
  });

  it('does not warn for a valid status.country and shows its flag', async () => {
    const server = makeServer({ country: 'US' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    const store = new FakeStore();
    const manager = new FakeManager();
    manager.states.set('eu_1', makeState());
    const warnings: unknown[] = [];
    const logger = {
      warn: (...args: unknown[]) => {
        warnings.push(args);
      },
    } as unknown as Logger;

    const updater = new StatusUpdater({
      servers: [server],
      manager,
      discord,
      store,
      timers,
      logger,
    });
    await updater.start();

    expect(warnings).toHaveLength(0);
    expect(fieldValue(discord.sent[0]!.payload, 'Country')).toBe('🇺🇸 US');

    await updater.stop();
  });

  it('posts initially, persists the message id, and edits in place on later ticks', async () => {
    const server = makeServer({
      id: 'eu_1',
      channel: '100000000000000010',
      updateIntervalSeconds: 15,
    });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    const store = new FakeStore();
    const manager = new FakeManager();
    manager.states.set('eu_1', makeState({ players: ['Alice'] }));

    const updater = new StatusUpdater({ servers: [server], manager, discord, store, timers });
    await updater.start();

    expect(discord.sent).toHaveLength(1);
    expect(discord.edits).toHaveLength(0);
    expect(discord.sent[0]!.channelId).toBe('100000000000000010');
    expect(discord.sent[0]!.payload.allowedMentions).toEqual({ parse: [] });
    expect(store.value('eu_1', '100000000000000010')).toBe('100');
    expect(store.sets).toHaveLength(1);
    expect([...timers.intervals.values()].map((timer) => timer.ms)).toEqual([15_000]);

    const firstTimestamp = embedOf(discord.sent[0]!.payload).timestamp;
    await timers.tickAll();

    expect(discord.sent).toHaveLength(1);
    expect(discord.edits).toHaveLength(1);
    expect(discord.edits[0]!.messageId).toBe('100');
    expect(discord.edits[0]!.channelId).toBe('100000000000000010');
    expect(embedOf(discord.edits[0]!.payload).timestamp).not.toBe(firstTimestamp);
    expect(store.sets).toHaveLength(1);

    await updater.stop();
  });

  it('reuses the persisted message id on startup and edits without reposting or deleting', async () => {
    const server = makeServer({ id: 'eu_1', channel: '100000000000000010' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    const store = new FakeStore();
    store.setValue('eu_1', '100000000000000010', '999');
    const manager = new FakeManager();
    manager.states.set('eu_1', makeState());

    const updater = new StatusUpdater({ servers: [server], manager, discord, store, timers });
    await updater.start();

    expect(discord.sent).toHaveLength(0);
    expect(discord.findCalls).toHaveLength(0);
    expect(discord.edits).toHaveLength(1);
    expect(discord.edits[0]!.messageId).toBe('999');
    expect(store.value('eu_1', '100000000000000010')).toBe('999');
    expect(store.sets).toHaveLength(0);
    expect('deleteMessage' in discord).toBe(false);

    await updater.stop();
  });

  it('finds an existing own message once when the persisted id is missing, then reuses it', async () => {
    const server = makeServer({ id: 'eu_1', channel: '100000000000000010' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    discord.findResult = () => Promise.resolve({ id: '777' });
    const store = new FakeStore();
    const manager = new FakeManager();
    manager.states.set('eu_1', makeState());

    const updater = new StatusUpdater({ servers: [server], manager, discord, store, timers });
    await updater.start();

    expect(discord.findCalls).toHaveLength(1);
    expect(discord.sent).toHaveLength(0);
    expect(discord.edits).toHaveLength(1);
    expect(discord.edits[0]!.messageId).toBe('777');
    expect(store.value('eu_1', '100000000000000010')).toBe('777');
    expect(store.sets).toHaveLength(1);

    await timers.tickAll();
    expect(discord.findCalls).toHaveLength(1);
    expect(discord.sent).toHaveLength(0);
    expect(discord.edits).toHaveLength(2);
    expect(discord.edits[1]!.messageId).toBe('777');

    await updater.stop();
  });

  it('posts once when no existing own message is found and does not scan again', async () => {
    const server = makeServer({ id: 'eu_1', channel: '100000000000000010' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    discord.findResult = () => Promise.resolve(null);
    const store = new FakeStore();
    const manager = new FakeManager();
    manager.states.set('eu_1', makeState());

    const updater = new StatusUpdater({ servers: [server], manager, discord, store, timers });
    await updater.start();
    await timers.tickAll();

    expect(discord.findCalls).toHaveLength(1);
    expect(discord.sent).toHaveLength(1);
    expect(discord.edits).toHaveLength(1);
    expect(discord.edits[0]!.messageId).toBe('100');
    expect(store.value('eu_1', '100000000000000010')).toBe('100');

    await updater.stop();
  });

  it('skips a server with no channel without affecting other servers or scheduling it', async () => {
    const missing = makeServer({ id: 'missing', channel: null });
    const live = makeServer({
      id: 'live',
      channel: '100000000000000011',
      updateIntervalSeconds: 30,
    });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    const store = new FakeStore();
    const manager = new FakeManager();
    manager.states.set('missing', makeState());
    manager.states.set('live', makeState());

    const updater = new StatusUpdater({
      servers: [missing, live],
      manager,
      discord,
      store,
      timers,
    });
    await updater.start();

    expect(discord.sent).toHaveLength(1);
    expect(discord.sent[0]!.channelId).toBe('100000000000000011');
    expect([...timers.intervals.values()].map((timer) => timer.ms)).toEqual([30_000]);
    expect(store.gets.some((call) => call.serverId === 'missing')).toBe(false);

    await updater.stop();
  });

  it('isolates Discord API errors and store errors per server', async () => {
    const brokenSend = makeServer({ id: 'broken_send', channel: '100000000000000020' });
    const brokenStore = makeServer({ id: 'broken_store', channel: '100000000000000021' });
    const healthy = makeServer({ id: 'healthy', channel: '100000000000000022' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    discord.sendError = (channelId) =>
      channelId === '100000000000000020' ? new Error('Missing Access') : null;
    const store = new FakeStore();
    store.getError = (serverId) =>
      serverId === 'broken_store' ? new Error('Mongo unavailable') : null;
    const manager = new FakeManager();
    manager.states.set('broken_send', makeState());
    manager.states.set('broken_store', makeState());
    manager.states.set('healthy', makeState({ players: ['HealthyPlayer'] }));

    const updater = new StatusUpdater({
      servers: [brokenSend, brokenStore, healthy],
      manager,
      discord,
      store,
      timers,
    });
    await updater.start();

    expect(discord.sent).toHaveLength(1);
    expect(discord.sent[0]!.channelId).toBe('100000000000000022');
    expect(fieldValue(discord.sent[0]!.payload, 'Player list')).toContain('HealthyPlayer');
    expect(store.value('healthy', '100000000000000022')).toBe('100');

    await timers.tickAll();
    expect(discord.sent).toHaveLength(1);
    expect(discord.edits).toHaveLength(1);
    expect(discord.edits[0]!.channelId).toBe('100000000000000022');

    await updater.stop();
  });

  it('isolates state-provider failures and handles disconnected/unknown server state gracefully', async () => {
    const disconnected = makeServer({ id: 'disconnected', channel: '100000000000000030' });
    const unknown = makeServer({ id: 'unknown', channel: '100000000000000031' });
    const throwing = makeServer({ id: 'throwing', channel: '100000000000000032' });
    const online = makeServer({ id: 'online', channel: '100000000000000033' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    const store = new FakeStore();
    const manager = new FakeManager();
    manager.states.set(
      'disconnected',
      makeState({ connected: false, map: null, gamemode: null, players: ['Stale'] }),
    );
    manager.errors.add('throwing');
    manager.states.set('online', makeState({ players: ['OnlinePlayer'], map: 'Camp' }));

    const updater = new StatusUpdater({
      servers: [disconnected, unknown, throwing, online],
      manager,
      discord,
      store,
      timers,
    });
    await updater.start();

    const byChannel = new Map(discord.sent.map((entry) => [entry.channelId, entry.payload]));
    const offlinePayload = byChannel.get('100000000000000030')!;
    expect(fieldValue(offlinePayload, 'Status')).toBe('Offline');
    expect(fieldValue(offlinePayload, 'Players')).toBe('0/32');
    expect(fieldValue(offlinePayload, 'Map')).toBe('Unknown');
    expect(fieldValue(offlinePayload, 'Player list')).toBeUndefined();

    const unknownPayload = byChannel.get('100000000000000031')!;
    expect(fieldValue(unknownPayload, 'Status')).toBe('Offline');
    expect(fieldValue(unknownPayload, 'Players')).toBe('0');

    expect(byChannel.has('100000000000000032')).toBe(false);

    const onlinePayload = byChannel.get('100000000000000033')!;
    expect(fieldValue(onlinePayload, 'Status')).toBe('Online');
    expect(fieldValue(onlinePayload, 'Map')).toBe('Camp');
    expect(fieldValue(onlinePayload, 'Player list')).toContain('OnlinePlayer');

    await updater.stop();
  });

  it('re-posts only after consecutive edit failures for that server and persists the new id', async () => {
    expect(DEFAULT_MAX_EDIT_FAILURES).toBe(5);
    const server = makeServer({ id: 'eu_1', channel: '100000000000000010' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    let failEdits = true;
    discord.editError = () => (failEdits ? new Error('Unknown Message') : null);
    const store = new FakeStore();
    store.setValue('eu_1', '100000000000000010', '500');
    const manager = new FakeManager();
    manager.states.set('eu_1', makeState());

    const updater = new StatusUpdater({ servers: [server], manager, discord, store, timers });
    await updater.start();
    expect(discord.editAttempts).toBe(1);
    expect(discord.sent).toHaveLength(0);

    for (let attempt = 2; attempt <= 4; attempt += 1) {
      await timers.tickAll();
      expect(discord.sent).toHaveLength(0);
      expect(discord.editAttempts).toBe(attempt);
      expect(store.value('eu_1', '100000000000000010')).toBe('500');
    }

    await timers.tickAll(); // fifth consecutive failure -> re-post
    expect(discord.editAttempts).toBe(5);
    expect(discord.sent).toHaveLength(1);
    expect(store.value('eu_1', '100000000000000010')).toBe('100');
    expect(store.sets.at(-1)).toEqual({
      serverId: 'eu_1',
      channelId: '100000000000000010',
      messageId: '100',
    });

    failEdits = false;
    await timers.tickAll();
    expect(discord.sent).toHaveLength(1);
    expect(discord.edits).toHaveLength(1);
    expect(discord.edits[0]!.messageId).toBe('100');

    await updater.stop();
  });

  it('keeps edit-failure counters per server and resets them on a successful edit', async () => {
    const flaky = makeServer({ id: 'flaky', channel: '100000000000000040' });
    const steady = makeServer({ id: 'steady', channel: '100000000000000041' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    let failFlaky = true;
    discord.editError = (channelId) =>
      channelId === '100000000000000040' && failFlaky ? new Error('flaky channel') : null;
    const store = new FakeStore();
    store.setValue('flaky', '100000000000000040', '400');
    store.setValue('steady', '100000000000000041', '401');
    const manager = new FakeManager();
    manager.states.set('flaky', makeState());
    manager.states.set('steady', makeState());

    const updater = new StatusUpdater({
      servers: [flaky, steady],
      manager,
      discord,
      store,
      timers,
      maxEditFailures: 3,
    });
    await updater.start();
    expect(discord.editAttempts).toBe(2); // initial edit fails for flaky, succeeds for steady
    expect(discord.edits.filter((edit) => edit.channelId === '100000000000000041')).toHaveLength(1);

    await timers.tickAll(); // flaky's second consecutive failure
    expect(discord.sent).toHaveLength(0);
    expect(discord.edits.filter((edit) => edit.channelId === '100000000000000041')).toHaveLength(2);

    // A successful edit resets flaky's consecutive failure counter.
    failFlaky = false;
    await timers.tickAll();
    expect(discord.edits.filter((edit) => edit.channelId === '100000000000000041')).toHaveLength(3);
    failFlaky = true;
    await timers.tickAll(); // failure 1
    await timers.tickAll(); // failure 2
    expect(discord.sent).toHaveLength(0);
    // Steady server kept editing throughout, unaffected by flaky's failures.
    expect(discord.edits.filter((edit) => edit.channelId === '100000000000000041')).toHaveLength(5);

    await timers.tickAll(); // third consecutive failure for flaky only
    expect(discord.sent).toHaveLength(1);
    expect(discord.sent[0]!.channelId).toBe('100000000000000040');
    expect(store.value('flaky', '100000000000000040')).toBe('100');
    expect(store.value('steady', '100000000000000041')).toBe('401');

    await updater.stop();
  });

  it('keeps the message id in memory if persistence fails once and retries without reposting', async () => {
    const server = makeServer({ id: 'eu_1', channel: '100000000000000010' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    const store = new FakeStore();
    let failSet = true;
    store.setError = () => (failSet ? new Error('Mongo write failed') : null);
    const manager = new FakeManager();
    manager.states.set('eu_1', makeState());

    const updater = new StatusUpdater({ servers: [server], manager, discord, store, timers });
    await updater.start();
    expect(discord.sent).toHaveLength(1);
    expect(store.value('eu_1', '100000000000000010')).toBeUndefined();

    failSet = false;
    await timers.tickAll();
    expect(discord.sent).toHaveLength(1);
    expect(discord.edits).toHaveLength(1);
    expect(discord.edits[0]!.messageId).toBe('100');
    expect(store.value('eu_1', '100000000000000010')).toBe('100');

    await updater.stop();
  });

  it('arms per-server intervals, ignores duplicate start, clears timers on stop, and can restart', async () => {
    const first = makeServer({
      id: 'first',
      channel: '100000000000000050',
      updateIntervalSeconds: 15,
    });
    const second = makeServer({
      id: 'second',
      channel: '100000000000000051',
      updateIntervalSeconds: 45,
    });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    const store = new FakeStore();
    const manager = new FakeManager();
    manager.states.set('first', makeState());
    manager.states.set('second', makeState());

    const updater = new StatusUpdater({
      servers: [first, second],
      manager,
      discord,
      store,
      timers,
    });
    await updater.start();
    await updater.start();

    expect([...timers.intervals.values()].map((timer) => timer.ms).sort((a, b) => a - b)).toEqual([
      15_000, 45_000,
    ]);
    expect(discord.sent).toHaveLength(2);
    expect(discord.edits).toHaveLength(0);

    await updater.stop();
    expect(timers.intervals.size).toBe(0);
    await updater.stop();

    await timers.tickAll();
    expect(discord.sent).toHaveLength(2);
    expect(discord.edits).toHaveLength(0);

    await updater.start();
    expect(timers.intervals.size).toBe(2);
    expect(discord.sent).toHaveLength(2);
    expect(discord.edits).toHaveLength(2);

    await updater.stop();
    expect(timers.intervals.size).toBe(0);
  });

  it('validates maxEditFailures and coalesces overlapping ticks per server', async () => {
    const server = makeServer({ id: 'eu_1', channel: '100000000000000010' });
    const timers = new FakeTimers();
    const discord = new FakeDiscord();
    const store = new FakeStore();
    const manager = new FakeManager();
    manager.states.set('eu_1', makeState());

    expect(
      () =>
        new StatusUpdater({
          servers: [server],
          manager,
          discord,
          store,
          timers,
          maxEditFailures: 0,
        }),
    ).toThrow(RangeError);

    const editGate = new EventEmitter();
    const waitForGate = once(editGate, 'open');
    const originalEdit = discord.editMessage.bind(discord);
    discord.editMessage = async (channelId, messageId, payload) => {
      await waitForGate;
      await originalEdit(channelId, messageId, payload);
    };
    store.setValue('eu_1', '100000000000000010', '500');

    const updater = new StatusUpdater({ servers: [server], manager, discord, store, timers });
    const startPromise = updater.start();
    await flush();
    expect(discord.editAttempts).toBe(0);

    // Tick while the initial edit is still in flight coalesces onto the same promise.
    for (const { fn } of [...timers.intervals.values()]) {
      fn();
    }
    editGate.emit('open');
    await startPromise;
    await flush();

    expect(discord.editAttempts).toBe(1);
    expect(discord.edits).toHaveLength(1);
    await updater.stop();
  });
});
