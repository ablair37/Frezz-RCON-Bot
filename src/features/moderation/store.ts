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
  const { _id, ...rest } = doc;
  const id = idToString(_id);
  return id !== undefined ? { ...rest, id } : rest;
}

/** Mongoose-backed moderation store using the canonical Punishment/AdminAction models. */
export class MongoModerationStore implements ModerationStore {
  async persistPunishment(input: PersistPunishmentInput): Promise<PersistPunishmentResult> {
    const { idempotencyKey, ...record } = input;
    try {
      const result = await PunishmentModel.updateOne(
        { idempotencyKey },
        { $setOnInsert: { ...record, idempotencyKey } },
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
    return {
      inserted: false,
      punishment: existing ? toPersistedPunishment(existing) : { ...record, idempotencyKey },
    };
  }

  async deletePunishment(idempotencyKey: string): Promise<void> {
    await PunishmentModel.deleteOne({ idempotencyKey });
  }

  async incrementAdminAction(input: AdminActionIncrement): Promise<void> {
    const set: Record<string, unknown> = { adminName: input.adminName };
    if (input.playFabId !== undefined) set.playFabId = input.playFabId;
    if (input.discordId !== undefined) set.discordId = input.discordId;
    await AdminActionModel.updateOne(
      {
        serverId: input.serverId,
        adminKey: input.adminKey,
        command: input.command,
        date: input.date,
      },
      { $inc: { count: input.count }, $set: set },
      { upsert: true },
    );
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
