import {
  copyAdminActionMetadata,
  normalizeCommand,
  toUtcDateKey,
  type AdminActionRecord,
  type AdminActionRecordInput,
  type AdminAuditStore,
  type AdminRecordFilter,
  type PunishmentRecord,
} from '../admin-identity-types.js';

export interface InMemoryAdminAuditStore extends AdminAuditStore {
  punishments: PunishmentRecord[];
  adminActions: AdminActionRecord[];
}

function matchesPunishment(record: PunishmentRecord, filter: AdminRecordFilter): boolean {
  const playFabIds = filter.playFabIds ?? [];
  const discordIds = filter.discordIds ?? [];
  const adminKeys = filter.adminKeys ?? [];
  const adminSources = filter.adminSources ?? [];
  if (
    playFabIds.length > 0 ||
    discordIds.length > 0 ||
    adminKeys.length > 0 ||
    adminSources.length > 0
  ) {
    const playFabMatch =
      record.admin.playFabId !== undefined && playFabIds.includes(record.admin.playFabId);
    const discordMatch =
      record.admin.discordId !== undefined && discordIds.includes(record.admin.discordId);
    const sourceMatch = adminSources.includes(record.admin.source);
    if (!playFabMatch && !discordMatch && !sourceMatch) return false;
  }
  if (filter.serverId !== undefined && record.serverId !== filter.serverId) return false;
  if (
    filter.type !== undefined &&
    normalizeCommand(record.type) !== normalizeCommand(filter.type)
  ) {
    return false;
  }
  if (filter.from !== undefined && record.date.getTime() < filter.from.getTime()) return false;
  if (filter.to !== undefined && record.date.getTime() > filter.to.getTime()) return false;
  return true;
}

function matchesAdminAction(record: AdminActionRecord, filter: AdminRecordFilter): boolean {
  const playFabIds = filter.playFabIds ?? [];
  const discordIds = filter.discordIds ?? [];
  const adminKeys = filter.adminKeys ?? [];
  const adminSources = filter.adminSources ?? [];
  if (
    playFabIds.length > 0 ||
    discordIds.length > 0 ||
    adminKeys.length > 0 ||
    adminSources.length > 0
  ) {
    const playFabMatch = record.playFabId !== undefined && playFabIds.includes(record.playFabId);
    const discordMatch = record.discordId !== undefined && discordIds.includes(record.discordId);
    const keyMatch = adminKeys.includes(record.adminKey);
    if (!playFabMatch && !discordMatch && !keyMatch) return false;
  }
  if (filter.serverId !== undefined && record.serverId !== filter.serverId) return false;
  if (
    filter.type !== undefined &&
    normalizeCommand(record.command) !== normalizeCommand(filter.type)
  ) {
    return false;
  }
  if (filter.from !== undefined && record.date < toUtcDateKey(filter.from)) return false;
  if (filter.to !== undefined && record.date > toUtcDateKey(filter.to)) return false;
  return true;
}

function clonePunishment(record: PunishmentRecord): PunishmentRecord {
  return {
    ...record,
    date: new Date(record.date.getTime()),
    ...(record.platformIds
      ? { platformIds: record.platformIds.map((entry) => ({ ...entry })) }
      : {}),
    admin: { ...record.admin },
  };
}

function cloneAdminAction(record: AdminActionRecord): AdminActionRecord {
  return { ...record, ...copyAdminActionMetadata(record) };
}

export function createInMemoryAdminAuditStore(initial?: {
  punishments?: readonly PunishmentRecord[];
  adminActions?: readonly AdminActionRecord[];
}): InMemoryAdminAuditStore {
  const punishments: PunishmentRecord[] = (initial?.punishments ?? []).map(clonePunishment);
  const adminActions: AdminActionRecord[] = (initial?.adminActions ?? []).map(cloneAdminAction);
  let nextActionId = adminActions.length + 1;

  const store: InMemoryAdminAuditStore = {
    punishments,
    adminActions,

    findPunishments(filter: AdminRecordFilter): Promise<PunishmentRecord[]> {
      let matched = punishments.filter((record) => matchesPunishment(record, filter));
      matched = [...matched].sort(
        (a, b) => b.date.getTime() - a.date.getTime() || a.id.localeCompare(b.id),
      );
      if (filter.limit !== undefined && filter.limit > 0) {
        matched = matched.slice(0, filter.limit);
      }
      return Promise.resolve(matched.map(clonePunishment));
    },

    findAdminActions(filter: AdminRecordFilter): Promise<AdminActionRecord[]> {
      let matched = adminActions.filter((record) => matchesAdminAction(record, filter));
      matched = [...matched].sort(
        (a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id),
      );
      if (filter.limit !== undefined && filter.limit > 0) {
        matched = matched.slice(0, filter.limit);
      }
      return Promise.resolve(matched.map(cloneAdminAction));
    },

    replaceAdminActions(input: {
      filter: AdminRecordFilter;
      entries: readonly AdminActionRecordInput[];
    }): Promise<{ deleted: number; inserted: number }> {
      const retained: AdminActionRecord[] = [];
      let deleted = 0;
      for (const record of adminActions) {
        if (matchesAdminAction(record, input.filter)) {
          deleted += 1;
        } else {
          retained.push(record);
        }
      }
      adminActions.length = 0;
      adminActions.push(...retained);
      for (const entry of input.entries) {
        adminActions.push({
          ...entry,
          ...copyAdminActionMetadata(entry),
          id: `action-${nextActionId}`,
        });
        nextActionId += 1;
      }
      return Promise.resolve({ deleted, inserted: input.entries.length });
    },
  };

  return store;
}
