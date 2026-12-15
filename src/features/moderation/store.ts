import { AdminActionModel, PunishmentModel } from '../../db/models/index.js';
import type { Punishment } from '../../db/models/index.js';
import type {
  AdminActionIncrement,
  HistoryStoreQuery,
  HistoryStoreResult,
  ModerationStore,
  PersistPunishmentInput,
  PersistPunishmentResult,
  PersistedPunishment,
} from './types.js';

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; errorResponse?: { code?: unknown } };
  return candidate.code === 11000 || candidate.errorResponse?.code === 11000;
}

function idToString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return `${value}`;
  if (typeof value === 'object') {
    const candidate = value as { toHexString?: unknown };
    if (typeof candidate.toHexString === 'function') {
      return (candidate.toHexString as () => string).call(value);
    }
  }
  return undefined;
}

function toPersistedPunishment(doc: Punishment & { _id?: unknown }): PersistedPunishment {
  // `adminActionPending` is internal bookkeeping, never part of history/report output.
  const { _id, ...rest } = doc;
  delete rest.adminActionPending;
  const id = idToString(_id);
  return id !== undefined ? { ...rest, id } : rest;
}

/** Mongoose-backed moderation store using the canonical Punishment/AdminAction models. */
export class MongoModerationStore implements ModerationStore {
  async persistPunishment(input: PersistPunishmentInput): Promise<PersistPunishmentResult> {
    const { idempotencyKey, ...record } = input;
    delete record.adminActionPending;
    try {
      const result = await PunishmentModel.updateOne(
        { idempotencyKey },
        { $setOnInsert: { ...record, idempotencyKey, adminActionPending: true } },
        { upsert: true },
      );
      if (result.upsertedCount > 0) {
        const id = idToString(result.upsertedId);
        return {
          inserted: true,
          punishment: {
            ...record,
            idempotencyKey,
            ...(id !== undefined ? { id } : {}),
          },
        };
      }
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }

    const existing = await PunishmentModel.findOne({ idempotencyKey }).lean();
    if (!existing) throw new Error('Persisted punishment is unavailable');
    return {
      inserted: false,
      punishment: toPersistedPunishment(existing),
    };
  }

  async claimReport(idempotencyKey: string): Promise<boolean> {
    const result = await PunishmentModel.updateOne(
      { idempotencyKey, adminActionPending: false },
      { $unset: { adminActionPending: 1 } },
    );
    return result.modifiedCount > 0;
  }

  async recordAdminAction(idempotencyKey: string, input: AdminActionIncrement): Promise<void> {
    const set: Record<string, unknown> = { adminName: input.adminName };
    if (input.playFabId !== undefined) set.playFabId = input.playFabId;
    if (input.discordId !== undefined) set.discordId = input.discordId;
    // Transactions serialize contenders on the punishment row. An abort leaves the true
    // marker intact; a committed-but-unacknowledged attempt leaves false, so retry is safe.
    // Retry a first-bucket upsert race once: Mongo does not label duplicate-key errors as
    // transient transaction errors. All other retries belong to the driver's transaction API.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await PunishmentModel.db.transaction(
          async (session) => {
            const claimed = await PunishmentModel.updateOne(
              { idempotencyKey, adminActionPending: true },
              { $set: { adminActionPending: false } },
              { session },
            );
            if (claimed.modifiedCount === 0) return;
            await AdminActionModel.updateOne(
              {
                serverId: input.serverId,
                adminKey: input.adminKey,
                command: input.command,
                date: input.date,
              },
              { $inc: { count: input.count }, $set: set },
              { upsert: true, session },
            );
          },
          { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
        );
        return;
      } catch (error) {
        if (attempt > 0 || !isDuplicateKeyError(error)) throw error;
      }
    }
  }

  async queryPunishments(query: HistoryStoreQuery): Promise<HistoryStoreResult> {
    const filter: Record<string, unknown> = {};
    if (query.playerId !== undefined) filter.playFabId = query.playerId;
    if (query.serverId !== undefined) filter.serverId = query.serverId;
    if (query.type !== undefined) filter.type = query.type;
    if (query.from !== undefined || query.to !== undefined) {
      const dateFilter: Record<string, Date> = {};
      if (query.from !== undefined) dateFilter.$gte = query.from;
      if (query.to !== undefined) dateFilter.$lte = query.to;
      filter.date = dateFilter;
    }
    if (query.admin !== undefined) {
      const adminClauses: Record<string, string>[] = [];
      if (query.admin.playFabId !== undefined) {
        adminClauses.push({ 'admin.playFabId': query.admin.playFabId });
      }
      if (query.admin.discordId !== undefined) {
        adminClauses.push({ 'admin.discordId': query.admin.discordId });
      }
      if (adminClauses.length === 1) {
        const clause = adminClauses[0];
        if (clause) Object.assign(filter, clause);
      } else if (adminClauses.length > 1) {
        filter.$or = adminClauses;
      }
    }

    const [items, total] = await Promise.all([
      PunishmentModel.find(filter)
        .sort({ date: -1, _id: -1 })
        .skip(query.offset)
        .limit(query.limit)
        .lean(),
      PunishmentModel.countDocuments(filter),
    ]);

    return {
      items: items.map((item) => toPersistedPunishment(item)),
      total,
    };
  }
}
