import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PacketDecoder,
  PacketType,
  RconAuthError,
  RconClient,
  RconDisconnectedError,
  RconProtocolError,
  RconTimeoutError,
  encodePacket,
  type RconClientEvents,
  type RconPacket,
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
    if (packet.type === PacketType.Auth) {
      if (this.hooks.ignoreAuth) return;
      const expected = this.hooks.password ?? 'secret';
      if (this.hooks.sendEmptyPreAuth) {
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, ''));
      }
      const replyId = packet.body === expected ? packet.id : -1;
      socket.write(encodePacket(replyId, PacketType.AuthResponse, ''));
      return;
    }

    if (packet.type === PacketType.ExecCommand) {
      this.receivedCommands.push(packet.body);
      if (this.hooks.onCommand) {
        this.hooks.onCommand(packet, socket);
      } else {
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, `ok:${packet.body}`));
      }
      return;
    }

    // Echo terminator packets (ResponseValue with empty body) back as Source RCON does.
    if (packet.type === PacketType.ResponseValue && packet.body === '') {
      socket.write(encodePacket(packet.id, PacketType.ResponseValue, ''));
      socket.write(encodePacket(packet.id, PacketType.ResponseValue, '\x00\x01\x00\x00'));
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

  it('drops and reconnects on per-command timeout', async () => {
    let dropFirst = true;
    const server = await startServer({
      onCommand: (packet, socket) => {
        if (dropFirst) {
          dropFirst = false;
          // Intentionally never reply to trigger timeout.
          return;
        }
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, `ok:${packet.body}`));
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
        if (packet.body === 'hang-then-drop') {
          setTimeout(() => socket.destroy(), 20);
          return;
        }
        socket.write(encodePacket(packet.id, PacketType.ResponseValue, `ok:${packet.body}`));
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
});
