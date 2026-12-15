import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import mongoose, {
  type Connection,
  type Model,
  type QueryFilter,
  type UpdateQuery,
} from 'mongoose';
import {
  AdminActionModel,
  AdminActivityModel,
  InfractionModel,
  PunishmentModel,
  TeleportModel,
  WarnModel,
  WhitelistModel,
} from '../../src/db/models/index.js';
import type {
  Filter,
  ImportSource,
  ImportTarget,
  JsonReadResult,
  LegacyCollectionName,
  LegacyJsonFile,
  TargetCollection,
  UpsertOutcome,
} from './importer.js';

export interface CliImportSource extends ImportSource {
  close(): Promise<void>;
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

export async function connectMongo(uri: string, dbName?: string): Promise<Connection> {
  const trimmed = uri.trim();
  if (!trimmed.startsWith('mongodb://') && !trimmed.startsWith('mongodb+srv://')) {
    throw new Error('MongoDB URI must start with "mongodb://" or "mongodb+srv://"');
  }
  const connection = mongoose.createConnection(trimmed, {
    dbName: dbName?.trim() || undefined,
    serverSelectionTimeoutMS: 10_000,
  });
  await connection.asPromise();
  return connection;
}

export async function createImportSource(options: {
  mongoUri?: string;
  dbName?: string;
  jsonDir?: string;
}): Promise<CliImportSource> {
  const connection = options.mongoUri
    ? await connectMongo(options.mongoUri, options.dbName)
    : undefined;
  const jsonDir = options.jsonDir?.trim() || undefined;

  return {
    readCollection(name: LegacyCollectionName): AsyncIterable<unknown> {
      if (!connection) {
        throw new Error(`Source MongoDB is not configured; cannot read collection "${name}"`);
      }
      return connection.collection(name).find({});
    },
    async readJsonFile(file: LegacyJsonFile): Promise<JsonReadResult> {
      if (!jsonDir) {
        return { found: false };
      }
      let text: string;
      try {
        text = await readFile(join(jsonDir, file), 'utf8');
      } catch (err) {
        if (isEnoent(err)) {
          return { found: false };
        }
        throw err;
      }
      try {
        return { found: true, ok: true, data: JSON.parse(text) as unknown };
      } catch (err) {
        return {
          found: true,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async close(): Promise<void> {
      if (connection) {
        await connection.close();
      }
    },
  };
}

function bindModel<T>(connection: Connection, model: Model<T>): Model<T> {
  const existing = connection.models[model.modelName];
  if (existing) {
    return existing as Model<T>;
  }
  return connection.model<T>(model.modelName, model.schema);
}

function createTargetCollection<T>(connection: Connection, model: Model<T>): TargetCollection<T> {
  const bound = bindModel(connection, model);
  return {
    async exists(filter: Filter): Promise<boolean> {
      const found = await bound.exists(filter as QueryFilter<T>);
      return found !== null;
    },
    async upsert(filter: Filter, doc: T): Promise<UpsertOutcome> {
      const result = await bound.updateOne(
        filter as QueryFilter<T>,
        {
          $set: doc,
        } as UpdateQuery<T>,
        { upsert: true },
      );
      return result.upsertedCount > 0 ? 'inserted' : 'updated';
    },
  };
}

export function createMongoTarget(connection: Connection): ImportTarget {
  return {
    punishments: createTargetCollection(connection, PunishmentModel),
    warns: createTargetCollection(connection, WarnModel),
    infractions: createTargetCollection(connection, InfractionModel),
    whitelists: createTargetCollection(connection, WhitelistModel),
    teleports: createTargetCollection(connection, TeleportModel),
    adminActivities: createTargetCollection(connection, AdminActivityModel),
    adminActions: createTargetCollection(connection, AdminActionModel),
  };
}
