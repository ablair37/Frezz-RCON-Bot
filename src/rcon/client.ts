import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
import {
  RconAuthError,
  RconDisconnectedError,
  RconProtocolError,
  RconQueueFullError,
  RconTimeoutError,
} from './errors.js';
import {
  BROADCAST_PACKET_ID_MAX,
  DEFAULT_MAX_PACKET_LENGTH,
  PacketDecoder,
  PacketType,
  encodePacket,
  isBroadcastPacket,
  isBroadcastPacketId,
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
  /** Maximum number of queued commands waiting behind an in-flight command. Default: 64. */
  maxQueue?: number;
}

export interface SendOptions {
  /**
   * Use the Source RCON terminator packet to collect multi-packet responses. Default: false.
   * Without this flag, only the first matching ResponseValue packet resolves the call; any
   * additional packets are ignored and surfaced via the `unhandledPacket` event.
   * Note: terminator echo behavior should be verified against a live Mordhau server before relying on it.
   */
  multiPacket?: boolean;
  /** Override per-command timeout in ms for this call (covers both queue wait and server response). */
  timeoutMs?: number;
  /** Prevent writing a still-queued command once the caller stops waiting. */
  signal?: AbortSignal;
  /** Called synchronously once the command packet has been handed to the socket. */
  onDispatched?: () => void;
}

export interface UnhandledRconPacket {
  id: number;
  type: number;
  bodyLength: number;
}

export interface RconClientEvents {
  connect: [];
  authenticated: [];
  broadcast: [message: string];
  disconnect: [reason: string];
  reconnecting: [attempt: number, delayMs: number];
  unhandledPacket: [packet: UnhandledRconPacket];
  error: [error: Error];
}

interface QueuedCommand {
  command: string;
  multiPacket: boolean;
  timeoutMs: number;
  deadline: number;
  options: SendOptions;
  queueTimer: NodeJS.Timeout | null;
  resolve: (response: string) => void;
  reject: (error: Error) => void;
}

interface InFlightCommand {
  id: number;
  terminatorId: number | null;
  chunks: Buffer[];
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
export const DEFAULT_MAX_QUEUE = 64;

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
  private readonly maxQueue: number;
  private readonly decoder: PacketDecoder;

  private socket: Socket | null = null;
  private _state: RconClientState = 'disconnected';
  private stoppedByCaller = false;
  private nextPacketId = 1;
  private connectTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;

  private connectPromise: Promise<void> | null = null;
  private pendingConnect: { resolve: () => void; reject: (err: Error) => void } | null = null;
  private pendingAuth: PendingAuth | null = null;
  private inFlight: InFlightCommand | null = null;
  private lastTerminatorId: number | null = null;
  private queue: QueuedCommand[] = [];

  constructor(options: RconClientOptions) {
    super();
    const maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
    if (!Number.isInteger(maxQueue) || maxQueue < 0) {
      throw new RangeError('maxQueue must be an integer >= 0');
    }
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
    this.maxQueue = maxQueue;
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
    if (this.password.includes('\0')) {
      return Promise.reject(new RconProtocolError('RCON password must not contain NUL bytes'));
    }
    this.stoppedByCaller = false;
    if (this._state === 'authenticated') {
      return Promise.resolve();
    }
    if ((this._state === 'connecting' || this._state === 'authenticating') && this.connectPromise) {
      return this.connectPromise;
    }

    this.clearReconnectTimer();
    return this.openConnection();
  }

  /** Cleanly closes the connection, cancels any pending reconnect, and rejects queued commands. */
  disconnect(): Promise<void> {
    this.stoppedByCaller = true;
    this._state = 'closing';
    this.clearReconnectTimer();
    this.clearConnectTimer();

    const err = new RconDisconnectedError('RCON client disconnected by caller');
    this.rejectAllPending(err);

    const sock = this.socket;
    this.socket = null;
    this.lastTerminatorId = null;
    this.decoder.reset();

    if (!sock) {
      this._state = 'disconnected';
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      sock.removeAllListeners();
      // Swallow any late socket error racing destroy() so Node never throws an uncaught exception.
      sock.on('error', () => {});
      sock.once('close', () => {
        if (this._state === 'closing' && this.socket === null) {
          this._state = 'disconnected';
        }
        resolve();
      });
      sock.destroy();
    });
  }

  /**
   * Sends an RCON command and resolves with the server's response body.
   * Rejects immediately if the command contains NUL bytes, if not authenticated, or if the queue is full.
   * The command timeout covers both time spent waiting in the queue and time waiting for the server reply.
   * Queued commands are rejected on disconnect (never replayed).
   */
  send(command: string, options: SendOptions = {}): Promise<string> {
    if (command.includes('\0')) {
      return Promise.reject(new RconProtocolError('RCON command must not contain NUL bytes'));
    }
    if (this._state !== 'authenticated' || !this.socket) {
      return Promise.reject(new RconDisconnectedError());
    }
    if (this.inFlight !== null && this.queue.length >= this.maxQueue) {
      return Promise.reject(new RconQueueFullError(this.maxQueue));
    }

    const multiPacket = options.multiPacket ?? false;
    const timeoutMs = options.timeoutMs ?? this.commandTimeoutMs;
    const deadline = Date.now() + timeoutMs;

    return new Promise<string>((resolve, reject) => {
      const item: QueuedCommand = {
        command,
        multiPacket,
        timeoutMs,
        deadline,
        options,
        queueTimer: null,
        resolve,
        reject,
      };

      if (this.inFlight !== null) {
        item.queueTimer = setTimeout(() => {
          item.queueTimer = null;
          const idx = this.queue.indexOf(item);
          if (idx === -1) return;
          this.queue.splice(idx, 1);
          item.reject(
            new RconTimeoutError(
              `RCON command "${item.command}" timed out after ${item.timeoutMs}ms while queued`,
            ),
          );
        }, timeoutMs);
      }

      this.queue.push(item);
      this.pumpQueue();
    });
  }

  private allocateId(): number {
    let id = this.nextPacketId;
    if (isBroadcastPacketId(id)) {
      // Never send a command with a broadcast id: its reply would be routed as a broadcast.
      id = BROADCAST_PACKET_ID_MAX + 1;
    }
    this.nextPacketId = id >= MAX_PACKET_ID ? 1 : id + 1;
    return id;
  }

  private openConnection(): Promise<void> {
    if (this.stoppedByCaller) {
      return Promise.reject(new RconDisconnectedError('RCON client disconnected by caller'));
    }

    this._state = 'connecting';
    this.lastTerminatorId = null;
    this.decoder.reset();

    const promise = new Promise<void>((resolve, reject) => {
      this.pendingConnect = {
        resolve: () => {
          if (this.connectPromise === promise) {
            this.connectPromise = null;
          }
          resolve();
        },
        reject: (err: Error) => {
          if (this.connectPromise === promise) {
            this.connectPromise = null;
          }
          reject(err);
        },
      };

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
        this.emitSafe('connect');
        if (this.socket !== socket || this.stoppedByCaller) return;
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

    this.connectPromise = promise;
    return promise;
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
        this.emitSafe('authenticated');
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
    // Route Mordhau broadcasts by their fixed ids (real servers send type 0, ids 54321-54330) or by the
    // Broadcast type, never by "any unknown id": other stray replies stay unhandled.
    if (isBroadcastPacket(packet)) {
      const cleaned = packet.body.toString('utf8').replace(/[\r\n]+$/, '');
      this.emitSafe('broadcast', cleaned);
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
          // Auth failures are terminal: never loop-reconnect with a bad password.
          this.handleFatalDrop(socket, 'authentication failed', authErr, false);
          auth.reject(authErr);
        }
        return;
      }
      // Some Source servers send an empty ResponseValue (type 0) before AuthResponse (type 2); ignore it.
      if (
        packet.type === PacketType.ResponseValue &&
        packet.id === this.pendingAuth.id &&
        packet.body.length === 0
      ) {
        return;
      }
      this.emitSafe('unhandledPacket', {
        id: packet.id,
        type: packet.type,
        bodyLength: packet.body.length,
      });
      return;
    }

    // Authenticated phase: correlate command replies by both type and id.
    if (this._state === 'authenticated') {
      if (
        this.lastTerminatorId !== null &&
        packet.type === PacketType.ResponseValue &&
        packet.id === this.lastTerminatorId
      ) {
        // Consume the trailing second Source RCON terminator echo packet quietly.
        this.lastTerminatorId = null;
        return;
      }

      if (this.inFlight && packet.type === PacketType.ResponseValue) {
        const current = this.inFlight;
        if (current.terminatorId === null) {
          if (packet.id === current.id) {
            this.inFlight = null;
            clearTimeout(current.timer);
            current.resolve(packet.body.toString('utf8'));
            this.pumpQueue();
            return;
          }
        } else if (packet.id === current.id) {
          // Multi-packet mode: keep raw bytes until terminator arrives so split UTF-8 decodes cleanly.
          current.chunks.push(packet.body);
          return;
        } else if (packet.id === current.terminatorId) {
          this.inFlight = null;
          this.lastTerminatorId = current.terminatorId;
          clearTimeout(current.timer);
          current.resolve(Buffer.concat(current.chunks).toString('utf8'));
          this.pumpQueue();
          return;
        }
      }

      this.emitSafe('unhandledPacket', {
        id: packet.id,
        type: packet.type,
        bodyLength: packet.body.length,
      });
    }
  }

  private pumpQueue(): void {
    while (
      this._state === 'authenticated' &&
      this.socket &&
      !this.inFlight &&
      this.queue.length > 0
    ) {
      const next = this.queue.shift()!;
      if (next.queueTimer) {
        clearTimeout(next.queueTimer);
        next.queueTimer = null;
      }

      const remainingMs = next.deadline - Date.now();
      if (remainingMs <= 0 || next.options.signal?.aborted) {
        next.reject(
          new RconTimeoutError(
            `RCON command "${next.command}" timed out after ${next.timeoutMs}ms while queued`,
          ),
        );
        continue;
      }

      const socket = this.socket;
      const id = this.allocateId();
      const terminatorId = next.multiPacket ? this.allocateId() : null;

      const timer = setTimeout(() => {
        if (this.inFlight?.id !== id) return;
        const err = new RconTimeoutError(
          `RCON command "${next.command}" timed out after ${next.timeoutMs}ms`,
        );
        this.handleFatalDrop(socket, 'command timeout', err);
      }, remainingMs);

      this.inFlight = {
        id,
        terminatorId,
        chunks: [],
        timer,
        resolve: next.resolve,
        reject: next.reject,
      };

      socket.write(encodePacket(id, PacketType.ExecCommand, next.command));
      try {
        next.options.onDispatched?.();
      } catch (error) {
        this.emitErrorSafe(error instanceof Error ? error : new Error(String(error)));
      }
      if (terminatorId !== null) {
        socket.write(encodePacket(terminatorId, PacketType.ResponseValue, ''));
      }
      return;
    }
  }

  private handleFatalDrop(socket: Socket, reason: string, err: Error, allowReconnect = true): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.lastTerminatorId = null;
    this.clearConnectTimer();
    this.decoder.reset();

    const wasClosing = this._state === 'closing';
    this._state = 'disconnected';

    socket.removeAllListeners();
    // Swallow any late socket error racing destroy() so Node never throws an uncaught exception.
    socket.on('error', () => {});
    socket.destroy();

    this.rejectAllPending(err);
    this.emitSafe('disconnect', reason);

    if (
      allowReconnect &&
      !(err instanceof RconAuthError) &&
      !wasClosing &&
      !this.stoppedByCaller &&
      this._state === 'disconnected' &&
      this.reconnectEnabled
    ) {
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
        if (item.queueTimer) {
          clearTimeout(item.queueTimer);
          item.queueTimer = null;
        }
        item.reject(disconnectErr);
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this._state === 'closing' || this.stoppedByCaller) return;

    this.reconnectAttempt += 1;
    const expDelay = Math.min(
      this.reconnectBaseDelayMs * 2 ** (this.reconnectAttempt - 1),
      this.reconnectMaxDelayMs,
    );
    const jitterFactor =
      this.reconnectJitter > 0 ? 1 + (Math.random() * 2 - 1) * this.reconnectJitter : 1;
    const delayMs = Math.max(0, Math.round(expDelay * jitterFactor));

    this.emitSafe('reconnecting', this.reconnectAttempt, delayMs);

    // Re-check after emitting in case a 'reconnecting' listener called disconnect() or connect().
    if (this.reconnectTimer || this._state !== 'disconnected' || this.stoppedByCaller) return;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this._state !== 'disconnected' || this.stoppedByCaller) return;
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

  private emitSafe<K extends Exclude<keyof RconClientEvents, 'error'>>(
    event: K,
    ...args: RconClientEvents[K]
  ): void {
    const listeners = this.rawListeners(event);
    for (const listener of listeners) {
      try {
        (listener as (...a: RconClientEvents[K]) => void).apply(this, args);
      } catch (err) {
        this.emitErrorSafe(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private emitErrorSafe(err: Error): void {
    const listeners = this.rawListeners('error');
    for (const listener of listeners) {
      try {
        listener.call(this, err);
      } catch {
        // Never allow a throwing error listener to crash socket callbacks or recurse.
      }
    }
  }
}
