import { Socket, createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BROADCAST_PACKET_ID,
  BROADCAST_PACKET_ID_MAX,
  BROADCAST_PACKET_ID_MIN,
  PacketDecoder,
  PacketType,
  RconAuthError,
  RconClient,
  RconDisconnectedError,
  RconProtocolError,
  RconQueueFullError,
  RconTimeoutError,
  encodePacket,
  type RconClientEvents,
  type RconPacket,
  type UnhandledRconPacket,
} from './index.js';

interface FakeServerHooks {
  password?: string;
  sendEmptyPreAuth?: boolean;
  ignoreAuth?: boolean;
  onCommand?: (packet: RconPacket, socket: Socket) => void;
}

class FakeRconServer {
  private server: Server;
  private sockets = new Set<Socket>();
  public port = 0;
  public receivedCommands: string[] = [];
  public connectionCount = 0;

  constructor(private hooks: FakeServerHooks = {}) {
    this.server = createServer((socket) => {
      this.connectionCount += 1;
      this.sockets.add(socket);
      const decoder = new PacketDecoder();

      socket.on('data', (chunk: Buffer) => {
        for (const packet of decoder.push(chunk)) {
          this.handlePacket(packet, socket);
        }
      });

      socket.on('close', () => {
        this.sockets.delete(socket);
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        this.port = (this.server.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  setHooks(hooks: FakeServerHooks): void {
    this.hooks = hooks;
  }

  sendRaw(buf: Buffer): void {
    for (const sock of this.sockets) {
      sock.write(buf);
    }
  }

  broadcast(message: string, id = 0): void {
    this.sendRaw(encodePacket(id, PacketType.Broadcast, message));
  }

  dropAllClients(): void {
    for (const sock of this.sockets) {
      sock.destroy();
    }
  }

  private handlePacket(packet: RconPacket, socket: Socket): void {
    const bodyText = packet.body.toString('utf8');
    if (packet.type === PacketType.Auth) {
      if (this.hooks.ignoreAuth) return;
      const expected = this.hooks.password ?? 'secret';
      if (this.hooks.sendEmptyPreAuth) {
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, ''));
      }
      const replyId = bodyText === expected ? packet.id : -1;
      socket.write(encodePacket(replyId, PacketType.AuthResponse, ''));
      return;
    }

    if (packet.type === PacketType.ExecCommand) {
      this.receivedCommands.push(bodyText);
      if (this.hooks.onCommand) {
        this.hooks.onCommand(packet, socket);
      } else {
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, `ok:${bodyText}`));
      }
      return;
    }

    // Echo terminator packets (ResponseValue with empty body) back as Source RCON does.
    if (packet.type === PacketType.ResponseValue && packet.body.length === 0) {
      socket.write(encodePacket(packet.id, PacketType.ResponseValue, ''));
      socket.write(
        encodePacket(packet.id, PacketType.ResponseValue, Buffer.from([0x00, 0x01, 0x00, 0x00])),
      );
    }
  }
}

function waitForEvent<K extends keyof RconClientEvents>(
  client: RconClient,
  event: K,
  timeoutMs = 2000,
): Promise<RconClientEvents[K]> {
  return new Promise<RconClientEvents[K]>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for event "${String(event)}"`)),
      timeoutMs,
    );
    const listener = (...args: RconClientEvents[K]): void => {
      clearTimeout(timer);
      resolve(args);
    };
    client.once(event, listener as never);
  });
}

describe('RconClient', () => {
  const servers: FakeRconServer[] = [];
  const clients: RconClient[] = [];

  async function startServer(hooks: FakeServerHooks = {}): Promise<FakeRconServer> {
    const server = new FakeRconServer(hooks);
    await server.start();
    servers.push(server);
    return server;
  }

  function makeClient(
    port: number,
    overrides: Partial<ConstructorParameters<typeof RconClient>[0]> = {},
  ): RconClient {
    const client = new RconClient({
      host: '127.0.0.1',
      port,
      password: 'secret',
      commandTimeoutMs: 250,
      authTimeoutMs: 250,
      connectTimeoutMs: 250,
      reconnect: false,
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 200,
      reconnectJitter: 0,
      ...overrides,
    });
    clients.push(client);
    return client;
  }

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.disconnect()));
    await Promise.all(servers.splice(0).map((s) => s.stop()));
  });

  it('authenticates (including with pre-auth empty ResponseValue) and runs commands', async () => {
    const server = await startServer({ sendEmptyPreAuth: true });
    const client = makeClient(server.port);

    await client.connect();
    expect(client.isConnected).toBe(true);

    const [r1, r2] = await Promise.all([client.send('info'), client.send('playerlist')]);
    expect(r1).toBe('ok:info');
    expect(r2).toBe('ok:playerlist');
  });

  it('rejects bad passwords with RconAuthError', async () => {
    const server = await startServer({ password: 'correct' });
    const client = makeClient(server.port, { password: 'wrong' });
    const errors: Error[] = [];
    client.on('error', (e) => errors.push(e));

    await expect(client.connect()).rejects.toBeInstanceOf(RconAuthError);
    expect(client.isConnected).toBe(false);
    expect(errors.some((e) => e instanceof RconAuthError)).toBe(true);
  });

  it('times out auth if server never replies and does not hang', async () => {
    const server = await startServer({ ignoreAuth: true });
    const client = makeClient(server.port, { authTimeoutMs: 60 });

    await expect(client.connect()).rejects.toBeInstanceOf(RconTimeoutError);
    expect(client.state).toBe('disconnected');
  });

  it('reassembles multi-packet responses via terminator without leaking trailing packets as broadcasts', async () => {
    const server = await startServer({
      onCommand: (packet, socket) => {
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, 'chunk-1\n'));
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, 'chunk-2\n'));
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, 'chunk-3'));
      },
    });
    const client = makeClient(server.port);
    const broadcasts: string[] = [];
    client.on('broadcast', (msg) => broadcasts.push(msg));

    await client.connect();
    const full = await client.send('playerlist', { multiPacket: true });

    expect(full).toBe('chunk-1\nchunk-2\nchunk-3');
    // Allow any trailing terminator packet to be processed.
    await new Promise((r) => setTimeout(r, 20));
    expect(broadcasts).toEqual([]);
  });

  it('routes broadcasts strictly by PacketType.Broadcast and ignores unknown-id ResponseValue packets', async () => {
    const server = await startServer();
    const client = makeClient(server.port);
    const broadcasts: string[] = [];
    client.on('broadcast', (msg) => broadcasts.push(msg));

    await client.connect();

    // Unknown-id ResponseValue must NOT be treated as a broadcast.
    server.sendRaw(encodePacket(99999, PacketType.ResponseValue, 'stray-reply'));
    // Real Mordhau broadcast packet (type 54325) must be emitted.
    server.broadcast('Chat: 123, Alice, (All) hello world\r\n', 0);

    await new Promise((r) => setTimeout(r, 30));
    expect(broadcasts).toEqual(['Chat: 123, Alice, (All) hello world']);
  });

  it('emits real Mordhau broadcasts (ResponseValue, ids 54321-54330), even while a command is in flight', async () => {
    let replyTo: (() => void) | null = null;
    const server = await startServer({
      onCommand: (packet, socket) => {
        replyTo = () =>
          socket.write(encodePacket(packet.id, PacketType.ResponseValue, 'ok:playerlist'));
      },
    });
    const client = makeClient(server.port);
    const broadcasts: string[] = [];
    client.on('broadcast', (msg) => broadcasts.push(msg));

    await client.connect();
    // Exact shape captured from a Release 26 server (see #203).
    server.sendRaw(
      encodePacket(
        BROADCAST_PACKET_ID,
        PacketType.ResponseValue,
        'Punishment: Kicked player Fred (3FAE9A315322BDE9), reason: test.\n',
      ),
    );

    const pending = client.send('playerlist');
    await new Promise((r) => setTimeout(r, 20));
    // Chat arrives with id 54325 (captured from the same server).
    server.sendRaw(encodePacket(54325, PacketType.ResponseValue, 'Chat: 1, Bob, (All) hi\n'));
    await new Promise((r) => setTimeout(r, 20));
    replyTo!();

    expect(await pending).toBe('ok:playerlist');
    expect(broadcasts).toEqual([
      'Punishment: Kicked player Fred (3FAE9A315322BDE9), reason: test.',
      'Chat: 1, Bob, (All) hi',
    ]);
  });

  it('leaves a non-ResponseValue packet with a broadcast id to its own handler', async () => {
    const server = await startServer();
    const client = makeClient(server.port);
    const broadcasts: string[] = [];
    const unhandled: Array<{ id: number; type: number }> = [];
    client.on('broadcast', (msg) => broadcasts.push(msg));
    client.on('unhandledPacket', ({ id, type }) => unhandled.push({ id, type }));

    await client.connect();
    server.sendRaw(encodePacket(BROADCAST_PACKET_ID, PacketType.AuthResponse, 'not a broadcast'));
    await new Promise((r) => setTimeout(r, 30));

    expect(broadcasts).toEqual([]);
    expect(unhandled).toEqual([{ id: BROADCAST_PACKET_ID, type: PacketType.AuthResponse }]);
  });
  it('never sends a command with a broadcast packet id', async () => {
    const ids: number[] = [];
    const server = await startServer({
      onCommand: (packet, socket) => {
        ids.push(packet.id);
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, 'ok'));
      },
    });
    const client = makeClient(server.port);
    const broadcasts: string[] = [];
    client.on('broadcast', (msg) => broadcasts.push(msg));

    await client.connect();
    (client as unknown as { nextPacketId: number }).nextPacketId = BROADCAST_PACKET_ID_MIN - 1;
    expect(await client.send('a')).toBe('ok');
    expect(await client.send('b')).toBe('ok');

    expect(ids).toEqual([BROADCAST_PACKET_ID_MIN - 1, BROADCAST_PACKET_ID_MAX + 1]);
    expect(broadcasts).toEqual([]);
  });

  it('drops and reconnects on per-command timeout', async () => {
    let dropFirst = true;
    const server = await startServer({
      onCommand: (packet, socket) => {
        if (dropFirst) {
          dropFirst = false;
          // Intentionally never reply to trigger timeout.
          return;
        }
        socket.write(
          encodePacket(packet.id, PacketType.ResponseValue, `ok:${packet.body.toString('utf8')}`),
        );
      },
    });

    const client = makeClient(server.port, {
      commandTimeoutMs: 60,
      reconnect: true,
      reconnectBaseDelayMs: 25,
    });

    await client.connect();
    const reAuth = waitForEvent(client, 'authenticated');

    await expect(client.send('slow-cmd')).rejects.toBeInstanceOf(RconTimeoutError);
    await reAuth;

    expect(server.connectionCount).toBeGreaterThanOrEqual(2);
    expect(await client.send('alive')).toBe('ok:alive');
  });

  it('rejects queued commands on disconnect and never replays them after reconnect', async () => {
    const server = await startServer({
      onCommand: (packet, socket) => {
        const cmd = packet.body.toString('utf8');
        if (cmd === 'hang-then-drop') {
          setTimeout(() => socket.destroy(), 20);
          return;
        }
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, `ok:${cmd}`));
      },
    });

    const client = makeClient(server.port, {
      reconnect: true,
      reconnectBaseDelayMs: 25,
    });
    await client.connect();

    const reAuth = waitForEvent(client, 'authenticated');
    const p1 = client.send('hang-then-drop');
    const p2 = client.send('must-not-replay-1');
    const p3 = client.send('must-not-replay-2');

    await expect(p1).rejects.toBeInstanceOf(RconDisconnectedError);
    await expect(p2).rejects.toBeInstanceOf(RconDisconnectedError);
    await expect(p3).rejects.toBeInstanceOf(RconDisconnectedError);

    await reAuth;
    await new Promise((r) => setTimeout(r, 30));

    expect(server.receivedCommands).toEqual(['hang-then-drop']);
    expect(await client.send('fresh-cmd')).toBe('ok:fresh-cmd');
  });

  it('rejects immediately when send() is called while disconnected', async () => {
    const server = await startServer();
    const client = makeClient(server.port);

    await expect(client.send('info')).rejects.toBeInstanceOf(RconDisconnectedError);
  });

  it('uses exponential backoff on repeated reconnect failures and resets after auth', async () => {
    const server = await startServer({ ignoreAuth: true });
    const client = makeClient(server.port, {
      authTimeoutMs: 30,
      reconnect: true,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 80,
      reconnectJitter: 0,
    });

    const delays: number[] = [];
    client.on('reconnecting', (_attempt, delayMs) => {
      delays.push(delayMs);
      if (delays.length === 3) {
        server.setHooks({ ignoreAuth: false });
      }
    });

    const authPromise = waitForEvent(client, 'authenticated', 2000);
    await expect(client.connect()).rejects.toBeInstanceOf(RconTimeoutError);
    await authPromise;

    expect(delays.slice(0, 3)).toEqual([20, 40, 80]);

    // Drop again after successful auth -> backoff must reset to base delay (20ms).
    const nextReconnect = waitForEvent(client, 'reconnecting');
    server.dropAllClients();
    const [attempt, delayMs] = await nextReconnect;
    expect(attempt).toBe(1);
    expect(delayMs).toBe(20);
  });

  it('drops and reconnects when receiving a corrupt packet length', async () => {
    const server = await startServer();
    const client = makeClient(server.port, {
      reconnect: true,
      reconnectBaseDelayMs: 25,
    });
    const errors: Error[] = [];
    client.on('error', (err) => errors.push(err));

    await client.connect();
    const reAuth = waitForEvent(client, 'authenticated');

    const badFrame = Buffer.alloc(8);
    badFrame.writeInt32LE(5, 0); // < MIN_PACKET_LENGTH
    server.sendRaw(badFrame);

    await reAuth;
    expect(errors.some((e) => e instanceof RconProtocolError)).toBe(true);
    expect(await client.send('alive')).toBe('ok:alive');
  });

  it('treats RconAuthError as terminal and does not reconnect even when reconnect: true', async () => {
    const server = await startServer({ password: 'correct' });
    const client = makeClient(server.port, {
      password: 'wrong',
      reconnect: true,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 40,
    });
    const errors: Error[] = [];
    const reconnects: number[] = [];
    client.on('error', (e) => errors.push(e));
    client.on('reconnecting', (attempt) => reconnects.push(attempt));

    await expect(client.connect()).rejects.toBeInstanceOf(RconAuthError);
    await new Promise((r) => setTimeout(r, 120));

    expect(server.connectionCount).toBe(1);
    expect(reconnects).toEqual([]);
    expect(client.state).toBe('disconnected');
    expect(errors.some((e) => e instanceof RconAuthError)).toBe(true);
  });

  it('decodes multi-byte UTF-8 characters split across multi-packet response frames', async () => {
    const server = await startServer({
      onCommand: (packet, socket) => {
        // Split U+0141 ('Ł', 0xC5 0x81) and U+1F600 ('😀', 0xF0 0x9F 0x98 0x80) across frames.
        const full = Buffer.from('Player: Łukasz 😀', 'utf8');
        const split1 = full.indexOf(0xc5) + 1;
        const split2 = full.indexOf(0xf0) + 2;
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, full.subarray(0, split1)));
        socket.write(
          encodePacket(packet.id, PacketType.ResponseValue, full.subarray(split1, split2)),
        );
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, full.subarray(split2)));
      },
    });
    const client = makeClient(server.port);
    await client.connect();

    const response = await client.send('playerlist', { multiPacket: true });
    expect(response).toBe('Player: Łukasz 😀');
  });

  it('swallows late socket errors emitted during disconnect() and fatal drop without crashing', async () => {
    const server = await startServer();
    const client = makeClient(server.port);
    await client.connect();

    const getSocket = (c: RconClient): Socket => {
      const sock: unknown = Reflect.get(c, 'socket');
      if (!(sock instanceof Socket)) {
        throw new Error('Expected active TCP socket on RconClient');
      }
      return sock;
    };

    const disconnectSock = getSocket(client);
    const disconnectPromise = client.disconnect();
    expect(() => disconnectSock.emit('error', new Error('late ECONNRESET'))).not.toThrow();
    await disconnectPromise;

    await client.connect();
    const dropSock = getSocket(client);
    const dropDone = waitForEvent(client, 'disconnect');
    server.dropAllClients();
    await dropDone;
    expect(() => dropSock.emit('error', new Error('late fatal ECONNRESET'))).not.toThrow();
  });

  it('does not let a late disconnect() close event overwrite a new connect() state', async () => {
    const server = await startServer();
    const client = makeClient(server.port);
    await client.connect();

    // Call disconnect() and immediately start a new connect() without awaiting disconnect().
    const disconnectPromise = client.disconnect();
    const reconnectPromise = client.connect();
    await Promise.all([disconnectPromise, reconnectPromise]);

    expect(client.state).toBe('authenticated');
    expect(await client.send('ping')).toBe('ok:ping');
  });

  it('preserves explicit disconnect() requested inside disconnect and reconnecting listeners', async () => {
    const server = await startServer();
    const client = makeClient(server.port, {
      reconnect: true,
      reconnectBaseDelayMs: 20,
    });
    await client.connect();

    client.once('disconnect', () => {
      void client.disconnect();
    });
    server.dropAllClients();
    await new Promise((r) => setTimeout(r, 120));
    expect(server.connectionCount).toBe(1);
    expect(client.state).toBe('disconnected');

    // Reconnect explicitly and verify disconnect() inside 'reconnecting' listener also stops retries.
    await client.connect();
    expect(server.connectionCount).toBe(2);

    client.once('reconnecting', () => {
      void client.disconnect();
    });
    server.dropAllClients();
    await new Promise((r) => setTimeout(r, 120));
    expect(server.connectionCount).toBe(2);
    expect(client.state).toBe('disconnected');
  });

  it('enforces maxQueue and times out queued commands waiting behind a slow head command', async () => {
    const server = await startServer({
      onCommand: (packet, socket) => {
        const cmd = packet.body.toString('utf8');
        if (cmd === 'slow-head') {
          setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(encodePacket(packet.id, PacketType.ResponseValue, 'ok:slow-head'));
            }
          }, 120);
          return;
        }
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, `ok:${cmd}`));
      },
    });

    const client = makeClient(server.port, {
      commandTimeoutMs: 400,
      maxQueue: 2,
    });
    await client.connect();

    const head = client.send('slow-head', { timeoutMs: 300 });
    const writes: string[] = [];
    const q1 = client.send('expires-in-queue', {
      timeoutMs: 40,
      onDispatched: () => {
        writes.push('expired');
      },
    });
    const q2 = client.send('runs-after-head', {
      timeoutMs: 300,
      onDispatched: () => {
        writes.push('sent');
      },
    });
    const overflow = client.send('overflow-cmd', { timeoutMs: 300 });

    await expect(overflow).rejects.toBeInstanceOf(RconQueueFullError);
    await expect(q1).rejects.toBeInstanceOf(RconTimeoutError);
    expect(await head).toBe('ok:slow-head');
    expect(await q2).toBe('ok:runs-after-head');
    expect(server.receivedCommands).toEqual(['slow-head', 'runs-after-head']);
    expect(writes).toEqual(['sent']);
  });

  it('drops a queued command when its caller deadline expires before the socket write', async () => {
    const server = await startServer({
      onCommand: (packet, socket) => {
        setImmediate(() => socket.write(encodePacket(packet.id, PacketType.ResponseValue, 'ok')));
      },
    });
    const client = makeClient(server.port);
    await client.connect();
    const head = client.send('head');
    const controller = new AbortController();
    let written = false;
    const queued = client.send('expired', {
      signal: controller.signal,
      onDispatched: () => {
        written = true;
      },
    });
    controller.abort();
    await expect(queued).rejects.toBeInstanceOf(RconTimeoutError);
    await head;
    expect(written).toBe(false);
    expect(await client.send('next')).toBe('ok');
    expect(server.receivedCommands).toEqual(['head', 'next']);
  });

  it('rejects queued commands with RconDisconnectedError when the in-flight command times out', async () => {
    const server = await startServer({
      onCommand: () => {
        // Never reply to force head timeout.
      },
    });

    const client = makeClient(server.port, {
      commandTimeoutMs: 50,
      reconnect: false,
    });
    await client.connect();

    const p1 = client.send('head-timeout');
    const p2 = client.send('queued-behind', { timeoutMs: 500 });

    await expect(p1).rejects.toBeInstanceOf(RconTimeoutError);
    await expect(p2).rejects.toBeInstanceOf(RconDisconnectedError);
  });

  it('isolates throwing broadcast and disconnect listeners without crashing or skipping reconnect', async () => {
    const server = await startServer();
    const client = makeClient(server.port, {
      reconnect: true,
      reconnectBaseDelayMs: 25,
    });
    const surfacedErrors: Error[] = [];
    const receivedBroadcasts: string[] = [];

    client.on('error', (err) => surfacedErrors.push(err));
    client.on('broadcast', () => {
      throw new Error('broadcast listener boom');
    });
    client.on('broadcast', (msg) => receivedBroadcasts.push(msg));
    client.once('disconnect', () => {
      throw new Error('disconnect listener boom');
    });

    await client.connect();
    server.broadcast('Chat: 1, Bob, (All) hi');
    await new Promise((r) => setTimeout(r, 25));

    expect(receivedBroadcasts).toEqual(['Chat: 1, Bob, (All) hi']);
    expect(surfacedErrors.some((e) => e.message === 'broadcast listener boom')).toBe(true);

    const reAuth = waitForEvent(client, 'authenticated');
    server.dropAllClients();
    await reAuth;

    expect(surfacedErrors.some((e) => e.message === 'disconnect listener boom')).toBe(true);
    expect(server.connectionCount).toBeGreaterThanOrEqual(2);
    expect(await client.send('alive')).toBe('ok:alive');
  });

  it('rejects outgoing commands containing NUL bytes with RconProtocolError', async () => {
    const server = await startServer();
    const client = makeClient(server.port);
    await client.connect();

    await expect(client.send('say hello\0world')).rejects.toBeInstanceOf(RconProtocolError);
    expect(server.receivedCommands).toEqual([]);
    // Connection remains healthy after rejected invalid input.
    expect(await client.send('info')).toBe('ok:info');
  });

  it('surfaces unexpected packets via unhandledPacket and isolates failures between two clients', async () => {
    const serverA = await startServer();
    const serverB = await startServer();
    const clientA = makeClient(serverA.port);
    const clientB = makeClient(serverB.port);

    const unhandled: UnhandledRconPacket[] = [];
    clientA.on('unhandledPacket', (pkt) => unhandled.push(pkt));

    await Promise.all([clientA.connect(), clientB.connect()]);

    serverA.sendRaw(encodePacket(777, PacketType.ResponseValue, 'unexpected'));
    await new Promise((r) => setTimeout(r, 25));
    expect(unhandled).toEqual([{ id: 777, type: PacketType.ResponseValue, bodyLength: 10 }]);

    // Dropping serverA must not affect clientB.
    serverA.dropAllClients();
    await new Promise((r) => setTimeout(r, 25));
    expect(clientA.isConnected).toBe(false);
    expect(clientB.isConnected).toBe(true);
    expect(await clientB.send('still-up')).toBe('ok:still-up');
  });

  it('returns the in-flight connect promise if connect() is called during an auto-reconnect', async () => {
    const server = await startServer();
    const client = makeClient(server.port, {
      authTimeoutMs: 500,
      reconnect: true,
      reconnectBaseDelayMs: 20,
    });

    await client.connect();

    // Hold the next auth briefly so connect() joins the in-flight auto-reconnect.
    server.setHooks({ ignoreAuth: true });
    const connecting = waitForEvent(client, 'connect');
    server.dropAllClients();
    await connecting;

    const joined = client.connect();
    await client.disconnect();
    await expect(joined).rejects.toBeInstanceOf(RconDisconnectedError);
  });
});
