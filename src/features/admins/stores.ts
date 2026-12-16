import {
  AdminActivityModel,
  AdminRosterModel,
  type AdminActivity,
  type AdminRosterEntry,
} from '../../db/index.js';
import type {
  AdminActivityRecord,
  AdminActivityStore,
  AdminRosterRecord,
  AdminRosterStore,
} from './types.js';

function toRosterRecord(doc: AdminRosterEntry): AdminRosterRecord {
  const record: AdminRosterRecord = {
    playFabId: doc.playFabId,
    serverId: doc.serverId,
    addedAt: new Date(doc.addedAt),
    updatedAt: new Date(doc.updatedAt),
  };
  if (doc.adminName !== undefined) record.adminName = doc.adminName;
  if (doc.discordId !== undefined) record.discordId = doc.discordId;
  if (doc.discordUsername !== undefined) record.discordUsername = doc.discordUsername;
  if (doc.addedBy !== undefined) record.addedBy = doc.addedBy;
  return record;
}

function toActivityRecord(doc: AdminActivity): AdminActivityRecord {
  const record: AdminActivityRecord = {
    playFabId: doc.playFabId,
    adminName: doc.adminName,
    serverId: doc.serverId,
    date: doc.date,
    startedAt: new Date(doc.startedAt),
    durationSeconds: doc.durationSeconds,
  };
  if (doc.endedAt !== undefined) record.endedAt = new Date(doc.endedAt);
  return record;
}

export function createMongoAdminRosterStore(): AdminRosterStore {
  return {
    async upsert(entry) {
      const set: Record<string, unknown> = { updatedAt: entry.updatedAt };
      if (entry.adminName !== undefined) set.adminName = entry.adminName;
      if (entry.discordId !== undefined) set.discordId = entry.discordId;
      if (entry.discordUsername !== undefined) set.discordUsername = entry.discordUsername;
      if (entry.addedBy !== undefined) set.addedBy = entry.addedBy;

      const doc = await AdminRosterModel.findOneAndUpdate(
        { playFabId: entry.playFabId, serverId: entry.serverId },
        { $set: set, $setOnInsert: { addedAt: entry.addedAt } },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
      )
        .lean<AdminRosterEntry>()
        .exec();
      if (!doc) {
        throw new Error('Admin roster upsert returned no document');
      }
      return toRosterRecord(doc);
    },
    async remove(serverId, playFabId) {
      const result = await AdminRosterModel.deleteOne({ serverId, playFabId }).exec();
      return result.deletedCount > 0;
    },
    async findByServer(serverId) {
      const docs = await AdminRosterModel.find({ serverId }).lean<AdminRosterEntry[]>().exec();
      return docs.map(toRosterRecord);
    },
    async findAll() {
      const docs = await AdminRosterModel.find({}).lean<AdminRosterEntry[]>().exec();
      return docs.map(toRosterRecord);
    },
  };
}

export function createMongoAdminActivityStore(): AdminActivityStore {
  return {
    async createOpenActivity(record) {
      await AdminActivityModel.updateOne(
        {
          playFabId: record.playFabId,
          serverId: record.serverId,
          date: record.date,
          startedAt: record.startedAt,
        },
        {
          $setOnInsert: {
            adminName: record.adminName,
            durationSeconds: record.durationSeconds,
          },
        },
        { upsert: true, runValidators: true, setDefaultsOnInsert: true },
      ).exec();
    },
    async saveActivitySegment(record) {
      const filter = {
        playFabId: record.playFabId,
        serverId: record.serverId,
        date: record.date,
        startedAt: record.startedAt,
      };
      const update =
        record.endedAt !== undefined
          ? {
              $set: {
                adminName: record.adminName,
                endedAt: record.endedAt,
                durationSeconds: record.durationSeconds,
              },
            }
          : {
              $set: { adminName: record.adminName, durationSeconds: record.durationSeconds },
              $unset: { endedAt: '' },
            };
      await AdminActivityModel.updateOne(filter, update, {
        upsert: true,
        runValidators: true,
        setDefaultsOnInsert: true,
      }).exec();
    },
    async findOpenActivity() {
      const docs = await AdminActivityModel.find({
        $or: [{ endedAt: { $exists: false } }, { endedAt: null }],
      })
        .lean<AdminActivity[]>()
        .exec();
      return docs.map(toActivityRecord);
    },
    async findActivityInRange(fromDate, toDate, serverId) {
      const filter: Record<string, unknown> = { date: { $gte: fromDate, $lte: toDate } };
      if (serverId !== undefined) filter.serverId = serverId;
      const docs = await AdminActivityModel.find(filter)
        .sort({ date: 1, serverId: 1, playFabId: 1, startedAt: 1 })
        .lean<AdminActivity[]>()
        .exec();
      return docs.map(toActivityRecord);
    },
    async findActivityForPlayer(playFabId) {
      const docs = await AdminActivityModel.find({ playFabId })
        .sort({ date: 1, serverId: 1, startedAt: 1 })
        .lean<AdminActivity[]>()
        .exec();
      return docs.map(toActivityRecord);
    },
  };
}
