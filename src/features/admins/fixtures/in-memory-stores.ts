import type {
  AdminActivityRecord,
  AdminActivityStore,
  AdminRosterRecord,
  AdminRosterStore,
} from '../types.js';

function cloneRosterRecord(record: AdminRosterRecord): AdminRosterRecord {
  return {
    ...record,
    addedAt: new Date(record.addedAt),
    updatedAt: new Date(record.updatedAt),
    ...(record.addedBy !== undefined ? { addedBy: { ...record.addedBy } } : {}),
  };
}

function cloneActivityRecord(record: AdminActivityRecord): AdminActivityRecord {
  return {
    ...record,
    startedAt: new Date(record.startedAt),
    ...(record.endedAt !== undefined ? { endedAt: new Date(record.endedAt) } : {}),
  };
}

export function createInMemoryAdminRosterStore(
  initial: readonly AdminRosterRecord[] = [],
): AdminRosterStore {
  const entries = new Map<string, AdminRosterRecord>();
  const keyFor = (serverId: string, playFabId: string): string =>
    `${serverId}\u0000${playFabId.toUpperCase()}`;
  for (const record of initial) {
    entries.set(keyFor(record.serverId, record.playFabId), cloneRosterRecord(record));
  }

  return {
    upsert(entry) {
      const key = keyFor(entry.serverId, entry.playFabId);
      const existing = entries.get(key);
      const stored = cloneRosterRecord({
        ...entry,
        playFabId: entry.playFabId.toUpperCase(),
        addedAt: existing?.addedAt ?? entry.addedAt,
      });
      entries.set(key, stored);
      return Promise.resolve(cloneRosterRecord(stored));
    },
    remove(serverId, playFabId) {
      return Promise.resolve(entries.delete(keyFor(serverId, playFabId)));
    },
    findByServer(serverId) {
      return Promise.resolve(
        [...entries.values()]
          .filter((record) => record.serverId === serverId)
          .map(cloneRosterRecord),
      );
    },
    findAll() {
      return Promise.resolve([...entries.values()].map(cloneRosterRecord));
    },
  };
}

export function createInMemoryAdminActivityStore(
  initial: readonly AdminActivityRecord[] = [],
): AdminActivityStore {
  const entries = new Map<string, AdminActivityRecord>();
  const keyFor = (record: AdminActivityRecord): string =>
    `${record.serverId}\u0000${record.playFabId.toUpperCase()}\u0000${record.date}\u0000${record.startedAt.toISOString()}`;
  for (const record of initial) {
    entries.set(keyFor(record), cloneActivityRecord(record));
  }

  return {
    createOpenActivity(record) {
      const key = keyFor(record);
      if (!entries.has(key)) {
        entries.set(key, cloneActivityRecord(record));
      }
      return Promise.resolve();
    },
    saveActivitySegment(record) {
      entries.set(keyFor(record), cloneActivityRecord(record));
      return Promise.resolve();
    },
    findOpenActivity() {
      return Promise.resolve(
        [...entries.values()]
          .filter((record) => record.endedAt === undefined)
          .map(cloneActivityRecord),
      );
    },
    findActivityInRange(fromDate, toDate, serverId) {
      return Promise.resolve(
        [...entries.values()]
          .filter(
            (record) =>
              record.date >= fromDate &&
              record.date <= toDate &&
              (serverId === undefined || record.serverId === serverId),
          )
          .map(cloneActivityRecord),
      );
    },
  };
}
