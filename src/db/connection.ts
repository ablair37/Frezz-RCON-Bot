import mongoose from 'mongoose';

export interface DatabaseConnectionOptions {
  /** How long to wait for MongoDB server selection before failing (ms). Default: 10000. */
  serverSelectionTimeoutMs?: number;
  /** Maximum socket pool size. Default: 10. */
  maxPoolSize?: number;
  /** Automatically build declared schema indexes on connect. Default: true. */
  autoIndex?: boolean;
}

/**
 * Connects to MongoDB using the provided MONGODB_URI.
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

  mongoose.set('strictQuery', true);

  return mongoose.connect(trimmed, {
    serverSelectionTimeoutMS: options.serverSelectionTimeoutMs ?? 10_000,
    maxPoolSize: options.maxPoolSize ?? 10,
    autoIndex: options.autoIndex ?? true,
  });
}

/** Cleanly closes the active Mongoose connection (no-op if already disconnected). */
export async function disconnectDatabase(): Promise<void> {
  if (mongoose.connection.readyState !== mongoose.ConnectionStates.disconnected) {
    await mongoose.disconnect();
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
