import { EventEmitter } from 'node:events';
import type { Logger } from 'pino';
import { describe, expect, it } from 'vitest';
import { CHAT_FIXTURES, PLAYFAB_ID_A, PLAYFAB_ID_B } from '../../rcon/fixtures/mordhau-lines.js';
import { parseBroadcast } from '../../rcon/index.js';
import { ServerManager, type ServerChatEvent } from '../../servers/index.js';
import {
  ChatRelay,
  type ChatRelayManager,
  type ChatRelayServerConfig,
  type ChatWebhookPayload,
} from './index.js';

class FakeChatManager implements ChatRelayManager {
  readonly emitter = new EventEmitter();
  private readonly admins = new Set<string>();
  private readonly unknownServers = new Set<string>();

  on(event: 'chat', listener: (payload: ServerChatEvent) => void): this {
    if (event === 'chat') this.emitter.on(event, listener);
    return this;
  }

  off(event: 'chat', listener: (payload: ServerChatEvent) => void): this {
    if (event === 'chat') this.emitter.off(event, listener);
    return this;
  }

  isLiveAdmin(serverId: string, playFabId: string): boolean | null {
    if (this.unknownServers.has(serverId)) {
      return null;
    }
    return this.admins.has(`${serverId}:${playFabId.toUpperCase()}`);
  }

  setAdminUnknown(serverId: string, unknown = true): void {
    if (unknown) {
      this.unknownServers.add(serverId);
    } else {
      this.unknownServers.delete(serverId);
    }
  }

  setAdmin(serverId: string, playFabId: string, admin = true): void {
    const key = `${serverId}:${playFabId.toUpperCase()}`;
    if (admin) {
      this.admins.add(key);
    } else {
      this.admins.delete(key);
    }
  }

  emitChat(payload: ServerChatEvent): void {
    this.emitter.emit('chat', payload);
  }

  listenerCount(): number {
    return this.emitter.listenerCount('chat');
  }
}

function makeChatEvent(params: {
  serverId: string;
  serverName: string;
  playFabId?: string;
  name?: string;
  channel?: string;
  message?: string;
}): ServerChatEvent {
  const playFabId = params.playFabId ?? PLAYFAB_ID_A;
  const name = params.name ?? 'Alice';
  const channel = params.channel ?? 'ALL';
  const message = params.message ?? 'hello';
  return {
    serverId: params.serverId,
    serverName: params.serverName,
    event: {
      type: 'chat',
      playFabId,
      name,
      channel,
      message,
      raw: `Chat: ${playFabId}, ${name}, (${channel}) ${message}`,
    },
  };
}

interface RecordedFetch {
  url: string;
  init: RequestInit;
  payload: ChatWebhookPayload;
  signal: AbortSignal | undefined;
}

type FetchHandler = (url: string, init: RequestInit) => Response | Promise<Response>;

function createFetchMock(handler: FetchHandler): {
  fetch: typeof globalThis.fetch;
  calls: RecordedFetch[];
} {
  const calls: RecordedFetch[] = [];
  const fetchFn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const requestInit = init ?? {};
    const bodyText = typeof requestInit.body === 'string' ? requestInit.body : '{}';
    const payload = JSON.parse(bodyText) as ChatWebhookPayload;
    calls.push({
      url,
      init: requestInit,
      payload,
      signal: requestInit.signal ?? undefined,
    });
    return Promise.resolve(handler(url, requestInit));
  };
  return { fetch: fetchFn, calls };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolveFn: (value: T | PromiseLike<T>) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function hangingFetch(init: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init.signal;
    if (!signal) {
      return;
    }
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
}

function createLoggerSpy(): {
  logger: Logger;
  entries: Array<{ level: string; args: unknown[] }>;
} {
  const entries: Array<{ level: string; args: unknown[] }> = [];
  const logger = {
    info: (...args: unknown[]) => {
      entries.push({ level: 'info', args });
      return logger;
    },
    warn: (...args: unknown[]) => {
      entries.push({ level: 'warn', args });
      return logger;
    },
    error: (...args: unknown[]) => {
      entries.push({ level: 'error', args });
      return logger;
    },
    debug: (...args: unknown[]) => {
      entries.push({ level: 'debug', args });
      return logger;
    },
    child: () => logger,
  };
  return { logger: logger as unknown as Logger, entries };
}

/** Runs pending microtask/promise chains (all test fetch doubles resolve without I/O). */
async function settleMicrotasks(rounds = 100): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function okResponse(): Response {
  return new Response(null, { status: 204 });
}

const EU_URL = 'https://discord.com/api/webhooks/111/eu-token';
const NA_URL = 'https://discord.com/api/webhooks/222/na-token';

describe('ChatRelay', () => {
  it('accepts a real ServerManager as the chat event source and detaches on stop', async () => {
    const manager = new ServerManager({ servers: [] });
    const relay = new ChatRelay({ config: { servers: [] }, manager });
    await relay.start();
    expect(manager.listenerCount('chat')).toBe(1);
    await relay.stop();
    expect(manager.listenerCount('chat')).toBe(0);
  });

  it('relays player/admin chat to per-server webhooks with tags/channel/server context', async () => {
    const manager = new FakeChatManager();
    manager.setAdmin('eu_1', PLAYFAB_ID_A);
    const mock = createFetchMock(() => okResponse());
    const { logger } = createLoggerSpy();
    const relay = new ChatRelay({
      config: {
        servers: [
          { id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL },
          { id: 'na_1', name: 'NA #1', chatWebhookUrl: NA_URL },
        ],
      },
      manager,
      fetch: mock.fetch,
      logger,
      now: () => 1_800_000_000_000,
    });

    await relay.start();

    const parsedPlayer = parseBroadcast(CHAT_FIXTURES.allSimple);
    if (parsedPlayer.type !== 'chat') throw new Error('fixture must parse as chat');
    manager.emitChat({
      serverId: 'eu_1',
      serverName: 'EU #1',
      event: { ...parsedPlayer, playFabId: PLAYFAB_ID_B, name: 'Bob' },
    });
    manager.emitChat(
      makeChatEvent({
        serverId: 'eu_1',
        serverName: 'EU #1',
        playFabId: PLAYFAB_ID_A,
        name: 'Alice',
        channel: 'TEAM',
        message: 'watch left',
      }),
    );
    manager.emitChat(
      makeChatEvent({
        serverId: 'na_1',
        serverName: 'NA #1',
        playFabId: PLAYFAB_ID_B,
        name: 'Bob',
        channel: 'TEAM',
        message: 'flank left!',
      }),
    );
    await relay.flush();

    expect(mock.calls).toHaveLength(3);
    const euCalls = mock.calls.filter((call) => call.url === EU_URL);
    const naCalls = mock.calls.filter((call) => call.url === NA_URL);
    expect(euCalls).toHaveLength(2);
    expect(naCalls).toHaveLength(1);
    expect(euCalls[0]?.init.method).toBe('POST');
    expect(euCalls[0]?.init.headers).toEqual({ 'content-type': 'application/json' });
    expect(euCalls[0]?.signal).toBeInstanceOf(AbortSignal);

    expect(euCalls[0]?.payload).toEqual({
      content: '[Player] [say] EU \\#1 (eu_1) Bob: hello everyone',
      allowed_mentions: { parse: [] },
    });
    expect(euCalls[1]?.payload.content).toBe('[Admin] [team] EU \\#1 (eu_1) Alice: watch left');
    expect(naCalls[0]?.payload.content).toBe('[Player] [team] NA \\#1 (na_1) Bob: flank left!');

    const euStatus = relay.getServerStatus('eu_1');
    const naStatus = relay.getServerStatus('na_1');
    expect(euStatus?.enabled).toBe(true);
    expect(euStatus?.webhookResolved).toBe(true);
    expect(euStatus?.counters.enqueued).toBe(2);
    expect(euStatus?.counters.sent).toBe(2);
    expect(euStatus?.lastSentAt).toBe(1_800_000_000_000);
    expect(naStatus?.counters.sent).toBe(1);
    expect(relay.getSnapshot().totals).toMatchObject({
      enqueued: 3,
      sent: 3,
      failed: 0,
      dropped: 0,
    });

    await relay.stop();
  });

  it('tags admin-channel chat as Admin even when the admin list does not know the player', async () => {
    const manager = new FakeChatManager();
    const mock = createFetchMock(() => okResponse());
    const relay = new ChatRelay({
      config: { servers: [{ id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL }] },
      manager,
      fetch: mock.fetch,
    });
    await relay.start();
    manager.emitChat(
      makeChatEvent({
        serverId: 'eu_1',
        serverName: 'EU #1',
        playFabId: PLAYFAB_ID_B,
        name: 'Mod',
        channel: 'ADMIN',
        message: 'secret admin note',
      }),
    );
    await relay.flush();

    expect(mock.calls[0]?.payload.content).toBe(
      '[Admin] [admin] EU \\#1 (eu_1) Mod: secret admin note',
    );
    await relay.stop();
  });

  it('treats an unknown adminlist (isLiveAdmin null) as Player in non-admin channels', async () => {
    const manager = new FakeChatManager();
    manager.setAdmin('eu_1', PLAYFAB_ID_A);
    manager.setAdminUnknown('eu_1');
    const mock = createFetchMock(() => okResponse());
    const relay = new ChatRelay({
      config: { servers: [{ id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL }] },
      manager,
      fetch: mock.fetch,
    });
    await relay.start();

    manager.emitChat(
      makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', playFabId: PLAYFAB_ID_A }),
    );
    await relay.flush();

    expect(mock.calls[0]?.payload.content).toBe('[Player] [say] EU \\#1 (eu_1) Alice: hello');
    await relay.stop();
  });

  it('captures admin status at event receipt while the message waits in the queue', async () => {
    const manager = new FakeChatManager();
    manager.setAdmin('eu_1', PLAYFAB_ID_A);
    const firstResponse = createDeferred<Response>();
    let callIndex = 0;
    const mock = createFetchMock(() => {
      callIndex += 1;
      return callIndex === 1 ? firstResponse.promise : okResponse();
    });
    const relay = new ChatRelay({
      config: { servers: [{ id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL }] },
      manager,
      fetch: mock.fetch,
    });
    await relay.start();

    manager.emitChat(
      makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', playFabId: PLAYFAB_ID_A }),
    );
    manager.setAdmin('eu_1', PLAYFAB_ID_A, false);
    manager.emitChat(
      makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', playFabId: PLAYFAB_ID_A }),
    );
    firstResponse.resolve(okResponse());
    await relay.flush();

    expect(mock.calls[0]?.payload.content.startsWith('[Admin]')).toBe(true);
    expect(mock.calls[1]?.payload.content.startsWith('[Player]')).toBe(true);
    await relay.stop();
  });

  it('resolves channel webhooks per server and treats missing channel/webhook as cleanly disabled', async () => {
    const manager = new FakeChatManager();
    const mock = createFetchMock(() => okResponse());
    const resolvedIds: string[] = [];
    const { logger, entries } = createLoggerSpy();
    const resolver = (server: ChatRelayServerConfig): string | null => {
      resolvedIds.push(server.id);
      if (server.id === 'resolved') return EU_URL;
      if (server.id === 'resolver_null') return null;
      if (server.id === 'resolver_empty') return '   ';
      if (server.id === 'resolver_invalid') return 'not a url';
      if (server.id === 'resolver_throws') throw new Error('lookup failed');
      return null;
    };

    const relay = new ChatRelay({
      config: {
        servers: [
          {
            id: 'resolved',
            name: 'Resolved',
            logChannels: { chat: '100000000000000012' },
          },
          {
            id: 'direct_wins',
            name: 'Direct',
            logChannels: { chat: '100000000000000013' },
            chatWebhookUrl: NA_URL,
          },
          { id: 'missing_channel', name: 'No Channel' },
          { id: 'explicitly_disabled', name: 'Off', enabled: false },
          { id: 'resolver_null', name: 'Null', logChannels: { chat: '100000000000000014' } },
          { id: 'resolver_empty', name: 'Empty', logChannels: { chat: '100000000000000015' } },
          {
            id: 'resolver_invalid',
            name: 'Invalid',
            logChannels: { chat: '100000000000000016' },
          },
          {
            id: 'resolver_throws',
            name: 'Throws',
            logChannels: { chat: '100000000000000017' },
          },
        ],
      },
      manager,
      fetch: mock.fetch,
      resolveWebhookUrl: resolver,
      logger,
    });

    await relay.start();

    expect(resolvedIds).toEqual([
      'resolved',
      'resolver_null',
      'resolver_empty',
      'resolver_invalid',
      'resolver_throws',
    ]);
    expect(relay.getServerStatus('resolved')?.enabled).toBe(true);
    expect(relay.getServerStatus('direct_wins')?.enabled).toBe(true);
    expect(relay.getServerStatus('missing_channel')).toMatchObject({
      enabled: false,
      disabledReason: 'missing_channel',
      webhookResolved: false,
    });
    expect(relay.getServerStatus('explicitly_disabled')).toMatchObject({
      enabled: false,
      disabledReason: 'disabled',
    });
    expect(relay.getServerStatus('resolver_null')).toMatchObject({
      disabledReason: 'missing_webhook',
    });
    expect(relay.getServerStatus('resolver_empty')).toMatchObject({
      disabledReason: 'missing_webhook',
    });
    expect(relay.getServerStatus('resolver_invalid')).toMatchObject({
      disabledReason: 'invalid_webhook',
    });
    expect(relay.getServerStatus('resolver_throws')).toMatchObject({
      disabledReason: 'resolve_failed',
    });

    const entriesAfterStart = entries.length;
    expect(entries.filter((entry) => entry.level === 'error')).toHaveLength(0);

    // Emitting on disabled servers must not fetch or emit per-event error logs.
    for (const serverId of ['missing_channel', 'explicitly_disabled', 'resolver_null']) {
      for (let i = 0; i < 4; i += 1) {
        manager.emitChat(makeChatEvent({ serverId, serverName: serverId }));
      }
    }
    manager.emitChat(makeChatEvent({ serverId: 'unknown_server', serverName: 'Unknown' }));

    manager.emitChat(makeChatEvent({ serverId: 'resolved', serverName: 'Resolved' }));
    manager.emitChat(makeChatEvent({ serverId: 'direct_wins', serverName: 'Direct' }));
    await relay.flush();

    expect(mock.calls.map((call) => call.url)).toEqual([EU_URL, NA_URL]);
    expect(entries).toHaveLength(entriesAfterStart);
    expect(relay.getServerStatus('missing_channel')?.counters.ignored).toBe(4);
    expect(relay.getServerStatus('explicitly_disabled')?.counters.ignored).toBe(4);
    expect(relay.getServerStatus('resolver_null')?.counters.ignored).toBe(4);
    expect(relay.getSnapshot().totals.ignored).toBe(13);

    await relay.stop();
  });

  it('disables channel-configured servers when no webhook resolver is supplied', async () => {
    const manager = new FakeChatManager();
    const mock = createFetchMock(() => okResponse());
    const { logger, entries } = createLoggerSpy();
    const relay = new ChatRelay({
      config: {
        servers: [
          { id: 'channel_only', name: 'Channel Only', logChannels: { chat: '100000000000000012' } },
          { id: 'no_config', name: 'No Config' },
          { id: 'bad_url', name: 'Bad URL', chatWebhookUrl: 'ftp://example.test/webhook' },
        ],
      },
      manager,
      fetch: mock.fetch,
      logger,
    });

    await relay.start();
    expect(relay.getServerStatus('channel_only')).toMatchObject({
      enabled: false,
      disabledReason: 'missing_webhook',
      counters: { ignored: 0 },
    });
    expect(relay.getServerStatus('no_config')).toMatchObject({
      enabled: false,
      disabledReason: 'missing_channel',
    });
    expect(relay.getServerStatus('bad_url')).toMatchObject({
      enabled: false,
      disabledReason: 'invalid_webhook',
    });

    const logCountAfterStart = entries.length;
    for (let i = 0; i < 5; i += 1) {
      manager.emitChat(makeChatEvent({ serverId: 'channel_only', serverName: 'Channel Only' }));
      manager.emitChat(makeChatEvent({ serverId: 'no_config', serverName: 'No Config' }));
    }
    await relay.flush();

    expect(mock.calls).toHaveLength(0);
    expect(entries).toHaveLength(logCountAfterStart);
    expect(entries.filter((entry) => entry.level === 'error')).toHaveLength(0);
    expect(relay.getSnapshot().totals.ignored).toBe(10);
    await relay.stop();
  });

  it('does not block event handling on a hung webhook and times out via AbortSignal', async () => {
    const manager = new FakeChatManager();
    // Ignores the abort signal entirely: relay must still time out by racing the request.
    const mock = createFetchMock(() => new Promise<Response>(() => undefined));
    const relay = new ChatRelay({
      config: { servers: [{ id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL }] },
      manager,
      fetch: mock.fetch,
      requestTimeoutMs: 25,
      maxAttempts: 1,
    });
    await relay.start();

    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1' }));
    // Event loop keeps running while the webhook request is hung.
    await settleMicrotasks();
    expect(relay.getServerStatus('eu_1')?.inFlight).toBe(true);
    expect(relay.getServerStatus('eu_1')?.counters.sent).toBe(0);

    await relay.flush();

    const status = relay.getServerStatus('eu_1');
    expect(status?.inFlight).toBe(false);
    expect(status?.counters).toMatchObject({ enqueued: 1, sent: 0, failed: 1 });
    expect(status?.lastError).toBe('timeout after 25ms');
    expect(status?.lastErrorAt).toEqual(expect.any(Number));
    expect(mock.calls[0]?.signal?.aborted).toBe(true);
    await relay.stop();
  });

  it('isolates servers so one hung webhook does not block another server', async () => {
    const manager = new FakeChatManager();
    const mock = createFetchMock((url, init) =>
      url === EU_URL ? hangingFetch(init) : okResponse(),
    );
    const relay = new ChatRelay({
      config: {
        servers: [
          { id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL },
          { id: 'na_1', name: 'NA #1', chatWebhookUrl: NA_URL },
        ],
      },
      manager,
      fetch: mock.fetch,
      requestTimeoutMs: 5000,
      maxAttempts: 1,
    });
    await relay.start();

    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', message: 'slow' }));
    manager.emitChat(makeChatEvent({ serverId: 'na_1', serverName: 'NA #1', message: 'fast 1' }));
    manager.emitChat(makeChatEvent({ serverId: 'na_1', serverName: 'NA #1', message: 'fast 2' }));

    await settleMicrotasks();
    expect(relay.getServerStatus('na_1')?.counters.sent).toBe(2);
    expect(relay.getServerStatus('eu_1')?.inFlight).toBe(true);
    expect(relay.getServerStatus('eu_1')?.counters.sent).toBe(0);
    expect(relay.getServerStatus('na_1')?.counters).toMatchObject({
      enqueued: 2,
      sent: 2,
      failed: 0,
    });

    await relay.stop({ drain: false });
    await relay.flush();

    expect(relay.getServerStatus('eu_1')?.inFlight).toBe(false);
    expect(relay.getServerStatus('eu_1')?.counters.cancelled).toBe(1);
    expect(relay.getServerStatus('eu_1')?.counters.failed).toBe(0);
    expect(mock.calls.find((call) => call.url === EU_URL)?.signal?.aborted).toBe(true);
  });

  it('bounds the per-server queue with drop-oldest and tracks dropped counters', async () => {
    const manager = new FakeChatManager();
    const firstResponse = createDeferred<Response>();
    let callIndex = 0;
    const mock = createFetchMock(() => {
      callIndex += 1;
      return callIndex === 1 ? firstResponse.promise : okResponse();
    });
    const relay = new ChatRelay({
      config: { servers: [{ id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL }] },
      manager,
      fetch: mock.fetch,
      maxQueueSize: 3,
      maxAttempts: 1,
    });
    await relay.start();

    for (let i = 1; i <= 6; i += 1) {
      manager.emitChat(
        makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', message: `message ${i}` }),
      );
    }
    expect(relay.getServerStatus('eu_1')?.pending).toBe(3);
    expect(relay.getServerStatus('eu_1')?.counters.dropped).toBe(2);

    firstResponse.resolve(okResponse());
    await relay.flush();

    expect(mock.calls.map((call) => call.payload.content)).toEqual([
      '[Player] [say] EU \\#1 (eu_1) Alice: message 1',
      '[Player] [say] EU \\#1 (eu_1) Alice: message 4',
      '[Player] [say] EU \\#1 (eu_1) Alice: message 5',
      '[Player] [say] EU \\#1 (eu_1) Alice: message 6',
    ]);
    expect(relay.getServerStatus('eu_1')).toMatchObject({
      pending: 0,
      inFlight: false,
      counters: { enqueued: 6, sent: 4, dropped: 2, failed: 0, cancelled: 0 },
    });
    await relay.stop();
  });

  it('retries transient failures and succeeds when a later attempt works', async () => {
    const manager = new FakeChatManager();
    let callIndex = 0;
    const mock = createFetchMock(() => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Response('temporary', { status: 500, statusText: 'Internal Server Error' });
      }
      if (callIndex === 2) {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
      }
      return okResponse();
    });
    const { logger } = createLoggerSpy();
    const relay = new ChatRelay({
      config: { servers: [{ id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL }] },
      manager,
      fetch: mock.fetch,
      logger,
      maxAttempts: 3,
      retryBackoffMs: 0,
    });
    await relay.start();

    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1' }));
    await relay.flush();

    expect(mock.calls).toHaveLength(3);
    expect(relay.getServerStatus('eu_1')?.counters).toMatchObject({
      enqueued: 1,
      sent: 1,
      failed: 0,
      retried: 2,
    });
    await relay.stop();
  });

  it('does not retry client errors and records failures after exhausting retries', async () => {
    const manager = new FakeChatManager();

    const clientErrorMock = createFetchMock(
      () => new Response('bad', { status: 400, statusText: 'Bad Request' }),
    );
    const clientErrorRelay = new ChatRelay({
      config: { servers: [{ id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL }] },
      manager,
      fetch: clientErrorMock.fetch,
      maxAttempts: 3,
      retryBackoffMs: 0,
    });
    await clientErrorRelay.start();
    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1' }));
    await clientErrorRelay.flush();
    expect(clientErrorMock.calls).toHaveLength(1);
    expect(clientErrorRelay.getServerStatus('eu_1')?.counters).toMatchObject({
      failed: 1,
      retried: 0,
      sent: 0,
    });
    expect(clientErrorRelay.getServerStatus('eu_1')?.lastError).toBe('HTTP 400 Bad Request');
    await clientErrorRelay.stop();

    const serverErrorMock = createFetchMock(
      () => new Response('down', { status: 503, statusText: 'Service Unavailable' }),
    );
    const { logger, entries } = createLoggerSpy();
    const serverErrorRelay = new ChatRelay({
      config: { servers: [{ id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL }] },
      manager,
      fetch: serverErrorMock.fetch,
      logger,
      maxAttempts: 2,
      retryBackoffMs: 0,
    });
    await serverErrorRelay.start();
    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1' }));
    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1' }));
    await serverErrorRelay.flush();

    expect(serverErrorMock.calls).toHaveLength(4);
    expect(serverErrorRelay.getServerStatus('eu_1')?.counters).toMatchObject({
      enqueued: 2,
      sent: 0,
      failed: 2,
      retried: 2,
    });
    expect(serverErrorRelay.getServerStatus('eu_1')?.lastError).toBe(
      'HTTP 503 Service Unavailable',
    );
    // Only the first outage failure logs a warning; subsequent failures drop to debug.
    expect(entries.filter((entry) => entry.level === 'warn')).toHaveLength(1);
    expect(entries.filter((entry) => entry.level === 'error')).toHaveLength(0);
    await serverErrorRelay.stop();
  });

  it('stop() drains queued messages by default and detaches the chat listener', async () => {
    const manager = new FakeChatManager();
    const firstResponse = createDeferred<Response>();
    let callIndex = 0;
    const mock = createFetchMock(() => {
      callIndex += 1;
      return callIndex === 1 ? firstResponse.promise : okResponse();
    });
    const relay = new ChatRelay({
      config: { servers: [{ id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL }] },
      manager,
      fetch: mock.fetch,
    });
    await relay.start();
    expect(manager.listenerCount()).toBe(1);

    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', message: 'one' }));
    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', message: 'two' }));
    const stopPromise = relay.stop();
    expect(manager.listenerCount()).toBe(0);

    firstResponse.resolve(okResponse());
    await stopPromise;

    expect(mock.calls).toHaveLength(2);
    expect(relay.getServerStatus('eu_1')?.counters.sent).toBe(2);

    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', message: 'ignored' }));
    await relay.flush();
    expect(mock.calls).toHaveLength(2);
    expect(relay.getServerStatus('eu_1')?.counters.enqueued).toBe(2);
  });

  it('stop({ drain: false }) cancels queued and in-flight messages promptly', async () => {
    const manager = new FakeChatManager();
    const mock = createFetchMock((_url, init) => hangingFetch(init));
    const relay = new ChatRelay({
      config: { servers: [{ id: 'eu_1', name: 'EU #1', chatWebhookUrl: EU_URL }] },
      manager,
      fetch: mock.fetch,
      requestTimeoutMs: 5000,
      maxAttempts: 1,
    });
    await relay.start();

    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', message: '1' }));
    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', message: '2' }));
    manager.emitChat(makeChatEvent({ serverId: 'eu_1', serverName: 'EU #1', message: '3' }));
    await settleMicrotasks();
    expect(mock.calls).toHaveLength(1);

    await relay.stop({ drain: false });
    await relay.flush();

    expect(manager.listenerCount()).toBe(0);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.signal?.aborted).toBe(true);
    expect(relay.getServerStatus('eu_1')).toMatchObject({
      pending: 0,
      inFlight: false,
      counters: { enqueued: 3, sent: 0, failed: 0, cancelled: 3 },
    });
  });
});
