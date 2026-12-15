import { setTimeout as delay } from 'node:timers/promises';
import mongoose from 'mongoose';

/** Minimal structured logger contract compatible with pino (never receives the MongoDB URI). */
export interface DatabaseLogger {
  info(objOrMsg: Record<string, unknown> | string, msg?: string): void;
  warn(objOrMsg: Record<string, unknown> | string, msg?: string): void;
  error(objOrMsg: Record<string, unknown> | string, msg?: string): void;
}

export interface DatabaseLifecycleHooks {
  onConnected?: () => void;
  onDisconnected?: () => void;
  onReconnected?: () => void;
  onError?: (err: Error) => void;
}

export interface DatabaseConnectionOptions {
  /** How long to wait for MongoDB server selection before failing (ms). Default: 10000. */
  serverSelectionTimeoutMs?: number;
  /** Maximum socket pool size. Default: 10. */
  maxPoolSize?: number;
  /** Automatically build declared schema indexes on connect. Default: true. */
  autoIndex?: boolean;
  /** Total initial connect attempts before failing (1 = no retries). Default: 4. */
  maxRetries?: number;
  /** Base delay (ms) for exponential backoff between connect attempts. Default: 1000. */
  initialRetryDelayMs?: number;
  /** Maximum backoff delay (ms) between connect attempts. Default: 10000. */
  maxRetryDelayMs?: number;
  /** Optional pino-compatible structured logger for connection lifecycle events. */
  logger?: DatabaseLogger;
  /** Optional lifecycle callbacks invoked on Mongoose connection events. */
  hooks?: DatabaseLifecycleHooks;
  /** Injectable sleep function for fast deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_INITIAL_RETRY_DELAY_MS = 1_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 10_000;

interface RegisteredListeners {
  connected: () => void;
  disconnected: () => void;
  reconnected: () => void;
  error: (err: unknown) => void;
}

let activeListeners: RegisteredListeners | null = null;

function detachLifecycleListeners(): void {
  if (!activeListeners) {
    return;
  }
  mongoose.connection.off('connected', activeListeners.connected);
  mongoose.connection.off('disconnected', activeListeners.disconnected);
  mongoose.connection.off('reconnected', activeListeners.reconnected);
  mongoose.connection.off('error', activeListeners.error);
  activeListeners = null;
}

function attachLifecycleListeners(
  logger: DatabaseLogger | undefined,
  hooks: DatabaseLifecycleHooks | undefined,
): void {
  detachLifecycleListeners();
  if (!logger && !hooks) {
    return;
  }

  const listeners: RegisteredListeners = {
    connected: () => {
      logger?.info('MongoDB connected');
      hooks?.onConnected?.();
    },
    disconnected: () => {
      logger?.warn('MongoDB disconnected');
      hooks?.onDisconnected?.();
    },
    reconnected: () => {
      logger?.info('MongoDB reconnected');
      hooks?.onReconnected?.();
    },
    error: (err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      logger?.error({ err: error }, 'MongoDB connection error');
      hooks?.onError?.(error);
    },
  };

  mongoose.connection.on('connected', listeners.connected);
  mongoose.connection.on('disconnected', listeners.disconnected);
  mongoose.connection.on('reconnected', listeners.reconnected);
  mongoose.connection.on('error', listeners.error);
  activeListeners = listeners;
}

/**
 * Connects to MongoDB using the provided MONGODB_URI with bounded exponential backoff
 * (resilient to transient Atlas M0 failovers) and optional lifecycle logging/hooks.
 * Always connects and permits writes regardless of NODE_ENV (fixes the old bot's production-only write bug).
 */
export async function connectDatabase(
  uri: string,
  options: DatabaseConnectionOptions = {},
): Promise<typeof mongoose> {
  const trimmed = uri.trim();
  if (!trimmed.startsWith('mongodb://') && !trimmed.startsWith('mongodb+srv://')) {
    throw new Error('MONGODB_URI must start with "mongodb://" or "mongodb+srv://"');
  }

  const maxAttempts = Math.max(1, Math.trunc(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  const baseDelayMs = Math.max(0, options.initialRetryDelayMs ?? DEFAULT_INITIAL_RETRY_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS);
  const sleep = options.sleep ?? delay;

  mongoose.set('strictQuery', true);
  attachLifecycleListeners(options.logger, options.hooks);

  const connectOptions: mongoose.ConnectOptions = {
    serverSelectionTimeoutMS: options.serverSelectionTimeoutMs ?? 10_000,
    maxPoolSize: options.maxPoolSize ?? 10,
    autoIndex: options.autoIndex ?? true,
  };

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await mongoose.connect(trimmed, connectOptions);
    } catch (err) {
      lastError = err;
      const error = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxAttempts) {
        const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
        options.logger?.warn(
          { attempt, maxAttempts, delayMs, err: error },
          'MongoDB initial connect attempt failed; retrying',
        );
        await sleep(delayMs);
      } else {
        options.logger?.error(
          { attempt, maxAttempts, err: error },
          'MongoDB initial connect failed after exhausting retries',
        );
      }
    }
  }

  detachLifecycleListeners();
  throw lastError;
}

/** Cleanly closes the active Mongoose connection and removes lifecycle listeners. */
export async function disconnectDatabase(): Promise<void> {
  try {
    if (mongoose.connection.readyState !== mongoose.ConnectionStates.disconnected) {
      await mongoose.disconnect();
    }
  } finally {
    detachLifecycleListeners();
  }
}

/** Returns true only when the Mongoose connection is open and ready for reads/writes. */
export function isDatabaseConnected(): boolean {
  return mongoose.connection.readyState === mongoose.ConnectionStates.connected;
}

/** Returns the raw Mongoose ConnectionStates enum value. */
export function getDatabaseState(): mongoose.ConnectionStates {
  return mongoose.connection.readyState;
}
