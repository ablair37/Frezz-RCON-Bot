import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
import {
  RconAuthError,
  RconDisconnectedError,
  RconProtocolError,
  RconTimeoutError,
} from './errors.js';
import {
  DEFAULT_MAX_PACKET_LENGTH,
  PacketDecoder,
  PacketType,
  encodePacket,
  type RconPacket,
} from './packet.js';

export type RconClientState =
  'disconnected' | 'connecting' | 'authenticating' | 'authenticated' | 'closing';

export interface RconClientOptions {
  host: string;
  port: number;
  password: string;
  /** Per-command response timeout in ms. Default: 5000. */
  commandTimeoutMs?: number;
  /** Authentication reply timeout in ms. Default: 5000. */
  authTimeoutMs?: number;
  /** TCP connect timeout in ms. Default: 5000. */
  connectTimeoutMs?: number;
  /** TCP keepalive initial delay in ms (0 disables). Default: 15000. */
  tcpKeepAliveMs?: number;
  /** Automatically reconnect on disconnect/timeout. Default: true. */
  reconnect?: boolean;
  /** Initial reconnect delay in ms for exponential backoff. Default: 1000. */
  reconnectBaseDelayMs?: number;
  /** Maximum reconnect delay in ms. Default: 30000. */
  reconnectMaxDelayMs?: number;
  /** Fractional jitter (0..1) applied to reconnect delays. Default: 0.2. */
  reconnectJitter?: number;
  /** Maximum accepted packet length in bytes. Default: 1 MiB. */
  maxPacketLength?: number;
}

export interface SendOptions {
  /** Use the Source RCON terminator packet to collect multi-packet responses. Default: false. */
  multiPacket?: boolean;
  /** Override per-command timeout in ms for this call. */
  timeoutMs?: number;
}

export interface RconClientEvents {
  connect: [];
  authenticated: [];
  broadcast: [message: string];
  disconnect: [reason: string];
  reconnecting: [attempt: number, delayMs: number];
  error: [error: Error];
}

interface QueuedCommand {
  command: string;
  multiPacket: boolean;
  timeoutMs: number;
  resolve: (response: string) => void;
  reject: (error: Error) => void;
}

interface InFlightCommand {
  id: number;
  terminatorId: number | null;
  chunks: string[];
  timer: NodeJS.Timeout;
  resolve: (response: string) => void;
  reject: (error: Error) => void;
}

interface PendingAuth {
  id: number;
  timer: NodeJS.Timeout;
  resolve: () => void;
  reject: (error: Error) => void;
}

const MAX_PACKET_ID = 0x7fff_ff00;

/**
 * Source/Mordhau RCON client with strict id/type correlation, per-command & auth timeouts,
 * multi-packet terminator support, no-replay disconnect handling, and exponential-backoff reconnect.
 */
export class RconClient extends EventEmitter<RconClientEvents> {
  private readonly host: string;
  private readonly port: number;
  private readonly password: string;
  private readonly commandTimeoutMs: number;
  private readonly authTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly tcpKeepAliveMs: number;
  private readonly reconnectEnabled: boolean;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly reconnectJitter: number;
  private readonly decoder: PacketDecoder;

  private socket: Socket | null = null;
  private _state: RconClientState = 'disconnected';
  private nextPacketId = 1;
  private connectTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;

  private pendingConnect: { resolve: () => void; reject: (err: Error) => void } | null = null;
  private pendingAuth: PendingAuth | null = null;
  private inFlight: InFlightCommand | null = null;
  private queue: QueuedCommand[] = [];

  constructor(options: RconClientOptions) {
    super();
    this.host = options.host;
    this.port = options.port;
    this.password = options.password;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 5000;
    this.authTimeoutMs = options.authTimeoutMs ?? 5000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.tcpKeepAliveMs = options.tcpKeepAliveMs ?? 15000;
    this.reconnectEnabled = options.reconnect ?? true;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30000;
    this.reconnectJitter = options.reconnectJitter ?? 0.2;
    this.decoder = new PacketDecoder(options.maxPacketLength ?? DEFAULT_MAX_PACKET_LENGTH);
  }

  get state(): RconClientState {
    return this._state;
  }

  get isConnected(): boolean {
    return this._state === 'authenticated';
  }

  /** Connects and authenticates with the RCON server. */
  connect(): Promise<void> {
    if (this._state === 'authenticated') {
      return Promise.resolve();
    }
    if (this._state === 'connecting' || this._state === 'authenticating') {
      return Promise.reject(new RconDisconnectedError('RCON connection already in progress'));
    }

    this.clearReconnectTimer();
    return this.openConnection();
  }

  /** Cleanly closes the connection, cancels any pending reconnect, and rejects queued commands. */
  disconnect(): Promise<void> {
    this._state = 'closing';
    this.clearReconnectTimer();
    this.clearConnectTimer();

    const err = new RconDisconnectedError('RCON client disconnected by caller');
    this.rejectAllPending(err);

    const sock = this.socket;
    this.socket = null;
    this.decoder.reset();

    if (!sock) {
      this._state = 'disconnected';
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      sock.removeAllListeners();
      sock.once('close', () => {
        this._state = 'disconnected';
        resolve();
      });
      sock.destroy();
    });
  }

  /**
   * Sends an RCON command and resolves with the server's response body.
   * Rejects immediately if not authenticated; queued commands are rejected on disconnect (never replayed).
   */
  send(command: string, options: SendOptions = {}): Promise<string> {
    if (this._state !== 'authenticated' || !this.socket) {
      return Promise.reject(new RconDisconnectedError());
    }

    const multiPacket = options.multiPacket ?? false;
    const timeoutMs = options.timeoutMs ?? this.commandTimeoutMs;

    return new Promise<string>((resolve, reject) => {
      this.queue.push({ command, multiPacket, timeoutMs, resolve, reject });
      this.pumpQueue();
    });
  }

  private allocateId(): number {
    const id = this.nextPacketId;
    this.nextPacketId = id >= MAX_PACKET_ID ? 1 : id + 1;
    return id;
  }

  private openConnection(): Promise<void> {
    this._state = 'connecting';
    this.decoder.reset();

    return new Promise<void>((resolve, reject) => {
      this.pendingConnect = { resolve, reject };

      const socket = new Socket();
      this.socket = socket;

      if (this.tcpKeepAliveMs > 0) {
        socket.setKeepAlive(true, this.tcpKeepAliveMs);
      }

      this.connectTimer = setTimeout(() => {
        if (this.socket !== socket) return;
        const err = new RconTimeoutError(
          `RCON TCP connect timed out after ${this.connectTimeoutMs}ms`,
        );
        this.handleFatalDrop(socket, 'connect timeout', err);
      }, this.connectTimeoutMs);

      socket.on('connect', () => {
        if (this.socket !== socket) return;
        this.clearConnectTimer();
        this.emit('connect');
        this.beginAuth(socket);
      });

      socket.on('data', (chunk: Buffer) => {
        if (this.socket !== socket) return;
        this.handleData(socket, chunk);
      });

      socket.on('error', (err: Error) => {
        if (this.socket !== socket) return;
        this.emitErrorSafe(err);
        this.handleFatalDrop(socket, err.message, err);
      });

      socket.on('close', () => {
        if (this.socket !== socket) return;
        this.handleFatalDrop(socket, 'socket closed', new RconDisconnectedError('Socket closed'));
      });

      socket.connect(this.port, this.host);
    });
  }

  private beginAuth(socket: Socket): void {
    this._state = 'authenticating';
    const authId = this.allocateId();

    const timer = setTimeout(() => {
      if (this.socket !== socket) return;
      const err = new RconTimeoutError(
        `RCON authentication timed out after ${this.authTimeoutMs}ms`,
      );
      this.handleFatalDrop(socket, 'auth timeout', err);
    }, this.authTimeoutMs);

    this.pendingAuth = {
      id: authId,
      timer,
      resolve: () => {
        this._state = 'authenticated';
        this.reconnectAttempt = 0;
        const connectCallbacks = this.pendingConnect;
        this.pendingConnect = null;
        this.emit('authenticated');
        connectCallbacks?.resolve();
      },
      reject: (err: Error) => {
        const connectCallbacks = this.pendingConnect;
        this.pendingConnect = null;
        connectCallbacks?.reject(err);
      },
    };

    socket.write(encodePacket(authId, PacketType.Auth, this.password));
  }

  private handleData(socket: Socket, chunk: Buffer): void {
    let packets: RconPacket[];
    try {
      packets = this.decoder.push(chunk);
    } catch (err) {
      const protoErr = err instanceof RconProtocolError ? err : new RconProtocolError(String(err));
      this.emitErrorSafe(protoErr);
      this.handleFatalDrop(socket, protoErr.message, protoErr);
      return;
    }

    for (const packet of packets) {
      if (this.socket !== socket) return;
      this.dispatchPacket(socket, packet);
    }
  }

  private dispatchPacket(socket: Socket, packet: RconPacket): void {
    // Route Mordhau broadcasts strictly by packet type, never by "unknown id".
    if (packet.type === PacketType.Broadcast) {
      const cleaned = packet.body.replace(/[\r\n]+$/, '');
      this.emit('broadcast', cleaned);
      return;
    }

    // Auth phase: correlate strictly on PacketType.AuthResponse (2).
    if (this._state === 'authenticating' && this.pendingAuth) {
      if (packet.type === PacketType.AuthResponse) {
        const auth = this.pendingAuth;
        this.pendingAuth = null;
        clearTimeout(auth.timer);

        if (packet.id === auth.id) {
          auth.resolve();
        } else {
          const authErr = new RconAuthError('RCON server rejected password');
          this.emitErrorSafe(authErr);
          this.handleFatalDrop(socket, 'authentication failed', authErr);
          auth.reject(authErr);
        }
      }
      // Some Source servers send an empty ResponseValue (type 0) before AuthResponse (type 2); ignore it.
      return;
    }

    // Authenticated phase: correlate command replies by both type and id.
    if (this._state === 'authenticated' && this.inFlight) {
      if (packet.type !== PacketType.ResponseValue) {
        return;
      }

      const current = this.inFlight;
      if (current.terminatorId === null) {
        if (packet.id === current.id) {
          this.inFlight = null;
          clearTimeout(current.timer);
          current.resolve(packet.body);
          this.pumpQueue();
        }
        return;
      }

      // Multi-packet mode: accumulate chunks for cmd id until terminator id arrives.
      if (packet.id === current.id) {
        current.chunks.push(packet.body);
      } else if (packet.id === current.terminatorId) {
        this.inFlight = null;
        clearTimeout(current.timer);
        current.resolve(current.chunks.join(''));
        this.pumpQueue();
      }
    }
  }

  private pumpQueue(): void {
    if (
      this._state !== 'authenticated' ||
      !this.socket ||
      this.inFlight ||
      this.queue.length === 0
    ) {
      return;
    }

    const next = this.queue.shift()!;
    const socket = this.socket;
    const id = this.allocateId();
    const terminatorId = next.multiPacket ? this.allocateId() : null;

    const timer = setTimeout(() => {
      if (this.inFlight?.id !== id) return;
      const err = new RconTimeoutError(
        `RCON command "${next.command}" timed out after ${next.timeoutMs}ms`,
      );
      this.handleFatalDrop(socket, 'command timeout', err);
    }, next.timeoutMs);

    this.inFlight = {
      id,
      terminatorId,
      chunks: [],
      timer,
      resolve: next.resolve,
      reject: next.reject,
    };

    socket.write(encodePacket(id, PacketType.ExecCommand, next.command));
    if (terminatorId !== null) {
      socket.write(encodePacket(terminatorId, PacketType.ResponseValue, ''));
    }
  }

  private handleFatalDrop(socket: Socket, reason: string, err: Error): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.clearConnectTimer();
    this.decoder.reset();

    const wasClosing = this._state === 'closing';
    this._state = 'disconnected';

    socket.removeAllListeners();
    socket.destroy();

    this.rejectAllPending(err);
    this.emit('disconnect', reason);

    if (!wasClosing && this.reconnectEnabled) {
      this.scheduleReconnect();
    }
  }

  private rejectAllPending(err: Error): void {
    if (this.pendingAuth) {
      const auth = this.pendingAuth;
      this.pendingAuth = null;
      clearTimeout(auth.timer);
      auth.reject(err);
    }

    if (this.pendingConnect) {
      const connect = this.pendingConnect;
      this.pendingConnect = null;
      connect.reject(err);
    }

    if (this.inFlight) {
      const current = this.inFlight;
      this.inFlight = null;
      clearTimeout(current.timer);
      current.reject(err);
    }

    if (this.queue.length > 0) {
      const queued = this.queue;
      this.queue = [];
      const disconnectErr =
        err instanceof RconDisconnectedError
          ? err
          : new RconDisconnectedError(`Command rejected on disconnect: ${err.message}`);
      for (const item of queued) {
        item.reject(disconnectErr);
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this._state === 'closing') return;

    this.reconnectAttempt += 1;
    const expDelay = Math.min(
      this.reconnectBaseDelayMs * 2 ** (this.reconnectAttempt - 1),
      this.reconnectMaxDelayMs,
    );
    const jitterFactor =
      this.reconnectJitter > 0 ? 1 + (Math.random() * 2 - 1) * this.reconnectJitter : 1;
    const delayMs = Math.max(0, Math.round(expDelay * jitterFactor));

    this.emit('reconnecting', this.reconnectAttempt, delayMs);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this._state === 'closing') return;
      this.openConnection().catch(() => {
        // Reconnect failures are already surfaced via 'error'/'disconnect' and re-scheduled.
      });
    }, delayMs);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private emitErrorSafe(err: Error): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    }
  }
}
