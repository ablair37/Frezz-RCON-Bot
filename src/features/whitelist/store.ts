import {
  WhitelistModel,
  type AdminIdentity,
  type Whitelist,
  type WhitelistEntry,
} from '../../db/index.js';
import {
  WhitelistValidationError,
  type WhitelistEntryRecord,
  type WhitelistRecord,
} from './types.js';
import { normalizePlayFabId } from './validation.js';

export interface AddWhitelistStoreOptions {
  now: Date;
  initialEnabled: boolean;
}

export interface AddWhitelistStoreResult {
  record: WhitelistRecord;
  added: boolean;
}

export interface RemoveWhitelistStoreResult {
  record: WhitelistRecord | null;
  removed: boolean;
}

export interface ClearWhitelistStoreResult {
  record: WhitelistRecord | null;
  removed: number;
}

/** Persistence boundary for per-server whitelists keyed strictly by stable server id. */
export interface WhitelistStore {
  get(serverId: string): Promise<WhitelistRecord | null>;
  setEnabled(serverId: string, enabled: boolean, now: Date): Promise<WhitelistRecord>;
  add(
    serverId: string,
    entry: WhitelistEntryRecord,
    options: AddWhitelistStoreOptions,
  ): Promise<AddWhitelistStoreResult>;
  remove(serverId: string, playFabId: string, now: Date): Promise<RemoveWhitelistStoreResult>;
  clear(serverId: string, now: Date): Promise<ClearWhitelistStoreResult>;
}

function normalizeServerKey(serverId: string): string {
  const key = serverId.trim();
  if (!key) {
    throw new WhitelistValidationError('Server id is required.');
  }
  return key;
}

function cloneAdminIdentity(identity: AdminIdentity): AdminIdentity {
  const clone: AdminIdentity = { source: identity.source, name: identity.name };
  if (identity.playFabId !== undefined) clone.playFabId = identity.playFabId;
  if (identity.discordId !== undefined) clone.discordId = identity.discordId;
  return clone;
}

export function cloneWhitelistEntry(entry: WhitelistEntryRecord): WhitelistEntryRecord {
  const clone: WhitelistEntryRecord = {
    playFabId: normalizePlayFabId(entry.playFabId),
    addedAt: new Date(entry.addedAt.getTime()),
  };
  if (entry.addedBy) clone.addedBy = cloneAdminIdentity(entry.addedBy);
  return clone;
}

function cloneWhitelistRecord(record: WhitelistRecord): WhitelistRecord {
  return {
    serverId: record.serverId,
    enabled: record.enabled,
    players: record.players.map(cloneWhitelistEntry),
    updatedAt: new Date(record.updatedAt.getTime()),
  };
}

function toRecord(
  doc: Pick<Whitelist, 'serverId' | 'enabled' | 'players' | 'updatedAt'>,
): WhitelistRecord {
  return {
    serverId: doc.serverId,
    enabled: doc.enabled,
    players: doc.players.map((entry: WhitelistEntry) => cloneWhitelistEntry(entry)),
    updatedAt: new Date(doc.updatedAt.getTime()),
  };
}

/** MongoDB-backed whitelist store using the indexed `WhitelistModel` from #41. */
export class MongoWhitelistStore implements WhitelistStore {
  async get(serverId: string): Promise<WhitelistRecord | null> {
    const key = normalizeServerKey(serverId);
    const doc = await WhitelistModel.findOne({ serverId: key }).exec();
    return doc ? toRecord(doc) : null;
  }

  async setEnabled(serverId: string, enabled: boolean, now: Date): Promise<WhitelistRecord> {
    const key = normalizeServerKey(serverId);
    const existing = await WhitelistModel.findOne({ serverId: key }).exec();
    if (existing) {
      existing.enabled = enabled;
      existing.updatedAt = now;
      await existing.save();
      return toRecord(existing);
    }

    try {
      const created = await WhitelistModel.create({
        serverId: key,
        enabled,
        players: [],
        updatedAt: now,
      });
      return toRecord(created);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 11000) throw error;
      const raced = await WhitelistModel.findOne({ serverId: key }).exec();
      if (!raced) throw error;
      raced.enabled = enabled;
      raced.updatedAt = now;
      await raced.save();
      return toRecord(raced);
    }
  }

  async add(
    serverId: string,
    entry: WhitelistEntryRecord,
    options: AddWhitelistStoreOptions,
  ): Promise<AddWhitelistStoreResult> {
    const key = normalizeServerKey(serverId);
    const normalized = cloneWhitelistEntry(entry);
    const existing = await WhitelistModel.findOne({ serverId: key }).exec();

    if (existing) {
      if (existing.players.some((p) => normalizePlayFabId(p.playFabId) === normalized.playFabId)) {
        return { record: toRecord(existing), added: false };
      }
      const updated = await WhitelistModel.findOneAndUpdate(
        { serverId: key, 'players.playFabId': { $ne: normalized.playFabId } },
        { $set: { updatedAt: options.now }, $push: { players: normalized } },
        { new: true, runValidators: true },
      ).exec();
      if (updated) {
        return { record: toRecord(updated), added: true };
      }
      const latest = await WhitelistModel.findOne({ serverId: key }).exec();
      if (latest) {
        const present = latest.players.some(
          (p) => normalizePlayFabId(p.playFabId) === normalized.playFabId,
        );
        if (present) {
          return { record: toRecord(latest), added: false };
        }
      }
      throw new Error(`Failed to add player to whitelist for server "${key}"`);
    }

    try {
      const created = await WhitelistModel.create({
        serverId: key,
        enabled: options.initialEnabled,
        players: [normalized],
        updatedAt: options.now,
      });
      return { record: toRecord(created), added: true };
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 11000) throw error;
      const retried = await WhitelistModel.findOneAndUpdate(
        { serverId: key, 'players.playFabId': { $ne: normalized.playFabId } },
        { $set: { updatedAt: options.now }, $push: { players: normalized } },
        { new: true, runValidators: true },
      ).exec();
      if (retried) {
        return { record: toRecord(retried), added: true };
      }
      const existingNow = await WhitelistModel.findOne({ serverId: key }).exec();
      if (existingNow) {
        return { record: toRecord(existingNow), added: false };
      }
      throw error;
    }
  }

  async remove(
    serverId: string,
    playFabId: string,
    now: Date,
  ): Promise<RemoveWhitelistStoreResult> {
    const key = normalizeServerKey(serverId);
    const id = normalizePlayFabId(playFabId);
    const existing = await WhitelistModel.findOne({ serverId: key }).exec();
    if (!existing) {
      return { record: null, removed: false };
    }
    if (!existing.players.some((p) => normalizePlayFabId(p.playFabId) === id)) {
      return { record: toRecord(existing), removed: false };
    }

    const updated = await WhitelistModel.findOneAndUpdate(
      { serverId: key, 'players.playFabId': id },
      { $pull: { players: { playFabId: id } }, $set: { updatedAt: now } },
      { new: true },
    ).exec();
    if (!updated) {
      const latest = await WhitelistModel.findOne({ serverId: key }).exec();
      return { record: latest ? toRecord(latest) : null, removed: false };
    }
    return { record: toRecord(updated), removed: true };
  }

  async clear(serverId: string, now: Date): Promise<ClearWhitelistStoreResult> {
    const key = normalizeServerKey(serverId);
    const existing = await WhitelistModel.findOne({ serverId: key }).exec();
    if (!existing) {
      return { record: null, removed: 0 };
    }
    const removed = existing.players.length;
    if (removed === 0) {
      return { record: toRecord(existing), removed: 0 };
    }
    const updated = await WhitelistModel.findOneAndUpdate(
      { serverId: key },
      { $set: { players: [], updatedAt: now } },
      { new: true },
    ).exec();
    if (!updated) {
      return { record: toRecord(existing), removed: 0 };
    }
    return { record: toRecord(updated), removed };
  }
}

/** Deterministic in-memory store for unit tests and dependency injection. */
export class MemoryWhitelistStore implements WhitelistStore {
  private readonly records = new Map<string, WhitelistRecord>();

  get(serverId: string): Promise<WhitelistRecord | null> {
    const key = normalizeServerKey(serverId);
    const record = this.records.get(key);
    return Promise.resolve(record ? cloneWhitelistRecord(record) : null);
  }

  setEnabled(serverId: string, enabled: boolean, now: Date): Promise<WhitelistRecord> {
    const key = normalizeServerKey(serverId);
    const existing = this.records.get(key);
    if (existing) {
      existing.enabled = enabled;
      existing.updatedAt = new Date(now.getTime());
      return Promise.resolve(cloneWhitelistRecord(existing));
    }
    const record: WhitelistRecord = {
      serverId: key,
      enabled,
      players: [],
      updatedAt: new Date(now.getTime()),
    };
    this.records.set(key, record);
    return Promise.resolve(cloneWhitelistRecord(record));
  }

  add(
    serverId: string,
    entry: WhitelistEntryRecord,
    options: AddWhitelistStoreOptions,
  ): Promise<AddWhitelistStoreResult> {
    const key = normalizeServerKey(serverId);
    const normalized = cloneWhitelistEntry(entry);
    const existing = this.records.get(key);
    if (existing) {
      if (existing.players.some((p) => p.playFabId === normalized.playFabId)) {
        return Promise.resolve({ record: cloneWhitelistRecord(existing), added: false });
      }
      existing.players.push(normalized);
      existing.updatedAt = new Date(options.now.getTime());
      return Promise.resolve({ record: cloneWhitelistRecord(existing), added: true });
    }
    const record: WhitelistRecord = {
      serverId: key,
      enabled: options.initialEnabled,
      players: [normalized],
      updatedAt: new Date(options.now.getTime()),
    };
    this.records.set(key, record);
    return Promise.resolve({ record: cloneWhitelistRecord(record), added: true });
  }

  remove(serverId: string, playFabId: string, now: Date): Promise<RemoveWhitelistStoreResult> {
    const key = normalizeServerKey(serverId);
    const id = normalizePlayFabId(playFabId);
    const existing = this.records.get(key);
    if (!existing) {
      return Promise.resolve({ record: null, removed: false });
    }
    const index = existing.players.findIndex((p) => p.playFabId === id);
    if (index === -1) {
      return Promise.resolve({ record: cloneWhitelistRecord(existing), removed: false });
    }
    existing.players.splice(index, 1);
    existing.updatedAt = new Date(now.getTime());
    return Promise.resolve({ record: cloneWhitelistRecord(existing), removed: true });
  }

  clear(serverId: string, now: Date): Promise<ClearWhitelistStoreResult> {
    const key = normalizeServerKey(serverId);
    const existing = this.records.get(key);
    if (!existing) {
      return Promise.resolve({ record: null, removed: 0 });
    }
    const removed = existing.players.length;
    if (removed === 0) {
      return Promise.resolve({ record: cloneWhitelistRecord(existing), removed: 0 });
    }
    existing.players = [];
    existing.updatedAt = new Date(now.getTime());
    return Promise.resolve({ record: cloneWhitelistRecord(existing), removed });
  }
}
