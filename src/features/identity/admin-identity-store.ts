import mongoose, { type ClientSession } from 'mongoose';
import {
  AdminActionModel,
  PunishmentModel,
  type AdminAction,
  type AdminIdentity,
  type Punishment,
} from '../../db/index.js';
import {
  copyAdminActionMetadata,
  normalizeCommand,
  toUtcDateKey,
  type AdminActionRecord,
  type AdminActionRecordInput,
  type AdminAuditStore,
  type AdminRecordFilter,
  type PunishmentRecord,
} from './admin-identity-types.js';

type LeanWithId<T> = T & { _id?: { toString(): string } };

function hasAdminFilter(filter: AdminRecordFilter): boolean {
  return (
    (filter.playFabIds?.length ?? 0) > 0 ||
    (filter.discordIds?.length ?? 0) > 0 ||
    (filter.adminKeys?.length ?? 0) > 0 ||
    (filter.adminSources?.length ?? 0) > 0
  );
}

function buildAdminOr(
  filter: AdminRecordFilter,
  kind: 'punishment' | 'admin_action',
): Record<string, unknown>[] | undefined {
  const or: Record<string, unknown>[] = [];
  for (const playFabId of filter.playFabIds ?? []) {
    or.push(kind === 'punishment' ? { 'admin.playFabId': playFabId } : { playFabId });
  }
  for (const discordId of filter.discordIds ?? []) {
    or.push(kind === 'punishment' ? { 'admin.discordId': discordId } : { discordId });
  }
  if (
    kind === 'punishment' &&
    filter.adminSources !== undefined &&
    filter.adminSources.length > 0
  ) {
    or.push({ 'admin.source': { $in: [...filter.adminSources] } });
  }
  if (kind === 'admin_action') {
    for (const adminKey of filter.adminKeys ?? []) {
      or.push({ adminKey });
    }
  }
  return or.length > 0 ? or : undefined;
}

function buildPunishmentMongoFilter(filter: AdminRecordFilter): Record<string, unknown> {
  const conditions: Record<string, unknown> = {};
  const or = buildAdminOr(filter, 'punishment');
  if (or) {
    conditions.$or = or;
  } else if (hasAdminFilter(filter)) {
    // PunishmentModel has no adminKey/adminSource-compatible match for this admin scope;
    // never fall through to an unscoped punishments query.
    conditions._id = { $in: [] };
  }
  if (filter.serverId !== undefined) conditions.serverId = filter.serverId;
  if (filter.type !== undefined) conditions.type = normalizeCommand(filter.type);
  if (filter.from !== undefined || filter.to !== undefined) {
    const dateCondition: Record<string, Date> = {};
    if (filter.from !== undefined) dateCondition.$gte = filter.from;
    if (filter.to !== undefined) dateCondition.$lte = filter.to;
    conditions.date = dateCondition;
  }
  return conditions;
}

function buildAdminActionMongoFilter(filter: AdminRecordFilter): Record<string, unknown> {
  const conditions: Record<string, unknown> = {};
  const or = buildAdminOr(filter, 'admin_action');
  if (or) {
    conditions.$or = or;
  } else if (hasAdminFilter(filter)) {
    conditions._id = { $in: [] };
  }
  if (filter.serverId !== undefined) conditions.serverId = filter.serverId;
  if (filter.type !== undefined) conditions.command = normalizeCommand(filter.type);
  if (filter.from !== undefined || filter.to !== undefined) {
    const dateCondition: Record<string, string> = {};
    if (filter.from !== undefined) dateCondition.$gte = toUtcDateKey(filter.from);
    if (filter.to !== undefined) dateCondition.$lte = toUtcDateKey(filter.to);
    conditions.date = dateCondition;
  }
  return conditions;
}

function toPunishmentRecord(doc: LeanWithId<Punishment>): PunishmentRecord {
  const admin: AdminIdentity = {
    source: doc.admin.source,
    name: doc.admin.name,
    ...(doc.admin.playFabId !== undefined ? { playFabId: doc.admin.playFabId } : {}),
    ...(doc.admin.discordId !== undefined ? { discordId: doc.admin.discordId } : {}),
  };
  const date = doc.date instanceof Date ? doc.date : new Date(doc.date);
  const id =
    doc._id?.toString() ??
    doc.legacyId ??
    `${doc.serverId}:${date.toISOString()}:${doc.type}:${doc.playFabId}:${admin.playFabId ?? admin.discordId ?? admin.name}`;
  return {
    id,
    playFabId: doc.playFabId,
    ...(doc.playerName !== undefined ? { playerName: doc.playerName } : {}),
    ...(doc.platformIds !== undefined
      ? { platformIds: doc.platformIds.map((entry) => ({ ...entry })) }
      : {}),
    serverId: doc.serverId,
    ...(doc.serverName !== undefined ? { serverName: doc.serverName } : {}),
    type: doc.type,
    ...(doc.durationMinutes !== undefined ? { durationMinutes: doc.durationMinutes } : {}),
    ...(doc.reason !== undefined ? { reason: doc.reason } : {}),
    admin,
    date,
    ...(doc.legacyId !== undefined ? { legacyId: doc.legacyId } : {}),
  };
}

function toAdminActionRecord(doc: LeanWithId<AdminAction>): AdminActionRecord {
  const id = doc._id?.toString() ?? `${doc.serverId}:${doc.adminKey}:${doc.command}:${doc.date}`;
  return {
    id,
    serverId: doc.serverId,
    adminKey: doc.adminKey,
    adminName: doc.adminName,
    ...(doc.playFabId !== undefined ? { playFabId: doc.playFabId } : {}),
    ...(doc.discordId !== undefined ? { discordId: doc.discordId } : {}),
    ...(doc.source !== undefined ? { source: doc.source } : {}),
    command: doc.command,
    date: doc.date,
    count: doc.count,
    ...copyAdminActionMetadata(doc),
  };
}

export function createMongooseAdminAuditStore(session?: ClientSession): AdminAuditStore {
  const runInTransaction = <T>(operation: (store: AdminAuditStore) => Promise<T>): Promise<T> =>
    mongoose.connection.transaction(
      (activeSession) => operation(createMongooseAdminAuditStore(activeSession)),
      {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        readPreference: 'primary',
      },
    );
  return {
    ...(session ? { inTransaction: true } : { runInTransaction }),
    async findPunishments(filter: AdminRecordFilter): Promise<PunishmentRecord[]> {
      const query = PunishmentModel.find(
        buildPunishmentMongoFilter(filter) as mongoose.QueryFilter<Punishment>,
      ).sort({ date: -1, _id: -1 });
      if (session) query.session(session);
      if (filter.limit !== undefined && filter.limit > 0) {
        query.limit(filter.limit);
      }
      const docs = await query.lean<LeanWithId<Punishment>[]>();
      return docs.map(toPunishmentRecord);
    },

    async findAdminActions(filter: AdminRecordFilter): Promise<AdminActionRecord[]> {
      const query = AdminActionModel.find(
        buildAdminActionMongoFilter(filter) as mongoose.QueryFilter<AdminAction>,
      ).sort({ date: -1, _id: -1 });
      if (session) query.session(session);
      if (filter.limit !== undefined && filter.limit > 0) {
        query.limit(filter.limit);
      }
      const docs = await query.lean<LeanWithId<AdminAction>[]>();
      return docs.map(toAdminActionRecord);
    },

    async replaceAdminActions(input: {
      filter: AdminRecordFilter;
      entries: readonly AdminActionRecordInput[];
    }): Promise<{ deleted: number; inserted: number }> {
      if (!session) return runInTransaction((store) => store.replaceAdminActions(input));
      const deleteFilter = buildAdminActionMongoFilter(
        input.filter,
      ) as mongoose.QueryFilter<AdminAction>;
      const result = await AdminActionModel.deleteMany(deleteFilter, { session });
      const deleted = result.deletedCount ?? 0;
      if (input.entries.length > 0) {
        await AdminActionModel.insertMany(
          input.entries.map((entry) => ({
            serverId: entry.serverId,
            adminKey: entry.adminKey,
            adminName: entry.adminName,
            ...(entry.playFabId !== undefined ? { playFabId: entry.playFabId } : {}),
            ...(entry.discordId !== undefined ? { discordId: entry.discordId } : {}),
            ...(entry.source !== undefined ? { source: entry.source } : {}),
            command: entry.command,
            date: entry.date,
            count: entry.count,
            ...copyAdminActionMetadata(entry),
          })),
          { session, ordered: true },
        );
      }
      return { deleted, inserted: input.entries.length };
    },
  };
}
