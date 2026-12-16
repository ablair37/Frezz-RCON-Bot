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

export interface MongoConnectionOptions {
  autoCreate?: boolean;
  autoIndex?: boolean;
}

export function targetConnectionOptions(dryRun: boolean): MongoConnectionOptions {
  return { autoCreate: !dryRun, autoIndex: !dryRun };
}

export async function connectMongo(
  uri: string,
  dbName?: string,
  options: MongoConnectionOptions = {},
): Promise<Connection> {
  const trimmed = uri.trim();
  if (!trimmed.startsWith('mongodb://') && !trimmed.startsWith('mongodb+srv://')) {
    throw new Error('MongoDB URI must start with "mongodb://" or "mongodb+srv://"');
  }
  const connection = mongoose.createConnection(trimmed, {
    dbName: dbName?.trim() || undefined,
    serverSelectionTimeoutMS: 10_000,
    autoCreate: options.autoCreate,
    autoIndex: options.autoIndex,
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
    ? await connectMongo(options.mongoUri, options.dbName, {
        autoCreate: false,
        autoIndex: false,
      })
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

function createModelTargetCollection<T>(bound: Model<T>): TargetCollection<T> {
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

function createReadOnlyTargetCollection<T>(
  connection: Connection,
  model: Model<T>,
): TargetCollection<T> {
  const collection = connection.collection(model.collection.name);
  return {
    async exists(filter: Filter): Promise<boolean> {
      const found = await collection.findOne(filter, { projection: { _id: 1 } });
      return found !== null;
    },
    upsert(): Promise<UpsertOutcome> {
      return Promise.reject(new Error('Dry-run target is read-only; writes are disabled'));
    },
  };
}

export async function createMongoTarget(
  connection: Connection,
  options: { dryRun?: boolean } = {},
): Promise<ImportTarget> {
  if (options.dryRun) {
    // Raw driver collections avoid compiling Mongoose models and running model init/DDL.
    return {
      punishments: createReadOnlyTargetCollection(connection, PunishmentModel),
      warns: createReadOnlyTargetCollection(connection, WarnModel),
      infractions: createReadOnlyTargetCollection(connection, InfractionModel),
      whitelists: createReadOnlyTargetCollection(connection, WhitelistModel),
      teleports: createReadOnlyTargetCollection(connection, TeleportModel),
      adminActivities: createReadOnlyTargetCollection(connection, AdminActivityModel),
      adminActions: createReadOnlyTargetCollection(connection, AdminActionModel),
    };
  }

  const punishments = bindModel(connection, PunishmentModel);
  const warns = bindModel(connection, WarnModel);
  const infractions = bindModel(connection, InfractionModel);
  const whitelists = bindModel(connection, WhitelistModel);
  const teleports = bindModel(connection, TeleportModel);
  const adminActivities = bindModel(connection, AdminActivityModel);
  const adminActions = bindModel(connection, AdminActionModel);

  // Ensure collections and unique indexes exist before the first upsert.
  // TeleportModel sets autoIndex: false, so createIndexes() is called explicitly for teleports.
  await Promise.all([
    punishments.init(),
    warns.init(),
    infractions.init(),
    whitelists.init(),
    teleports.init().then(() => teleports.createIndexes()),
    adminActivities.init(),
    adminActions.init(),
  ]);

  return {
    punishments: createModelTargetCollection(punishments),
    warns: createModelTargetCollection(warns),
    infractions: createModelTargetCollection(infractions),
    whitelists: createModelTargetCollection(whitelists),
    teleports: createModelTargetCollection(teleports),
    adminActivities: createModelTargetCollection(adminActivities),
    adminActions: createModelTargetCollection(adminActions),
  };
}
