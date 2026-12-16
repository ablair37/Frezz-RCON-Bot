import { TeleportModel, type TeleportLocation } from '../../db/index.js';
import {
  TeleportConflictError,
  TeleportNotFoundError,
  type CreateTeleportInput,
  type TeleportLocationRecord,
  type UpdateTeleportInput,
} from './types.js';
import {
  normalizeTeleportKey,
  validateAliasesAgainstName,
  validateCoordinates,
  validateLocationName,
  validateMapName,
} from './validation.js';

export interface TeleportStore {
  listMaps(): Promise<string[]>;
  listByMap(map: string): Promise<TeleportLocationRecord[]>;
  findByName(map: string, name: string): Promise<TeleportLocationRecord | null>;
  findByNameOrAlias(map: string, query: string): Promise<TeleportLocationRecord | null>;
  create(input: CreateTeleportInput, now: Date): Promise<TeleportLocationRecord>;
  update(
    map: string,
    currentName: string,
    patch: UpdateTeleportInput,
    now: Date,
  ): Promise<TeleportLocationRecord>;
  remove(map: string, name: string): Promise<TeleportLocationRecord | null>;
}

function cloneRecord(record: TeleportLocationRecord): TeleportLocationRecord {
  return {
    map: record.map,
    mapKey: record.mapKey,
    name: record.name,
    nameKey: record.nameKey,
    aliases: [...record.aliases],
    aliasKeys: [...record.aliasKeys],
    coordinates: {
      x: record.coordinates.x,
      y: record.coordinates.y,
      z: record.coordinates.z,
    },
    updatedAt: new Date(record.updatedAt.getTime()),
  };
}

function toRecord(
  doc: Pick<
    TeleportLocation,
    'map' | 'mapKey' | 'name' | 'nameKey' | 'aliases' | 'aliasKeys' | 'coordinates' | 'updatedAt'
  >,
): TeleportLocationRecord {
  return cloneRecord({
    map: doc.map,
    mapKey: doc.mapKey,
    name: doc.name,
    nameKey: doc.nameKey,
    aliases: [...doc.aliases],
    aliasKeys: [...doc.aliasKeys],
    coordinates: {
      x: doc.coordinates.x,
      y: doc.coordinates.y,
      z: doc.coordinates.z,
    },
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt : new Date(doc.updatedAt),
  });
}

function compareInsensitive(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: 'base' }) || a.localeCompare(b);
}

function isDuplicateKeyError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000;
}

function buildCollisionKeys(nameKey: string, aliasKeys: readonly string[]): string[] {
  return [...new Set([nameKey, ...aliasKeys])];
}

function describeCollision(
  mapDisplay: string,
  conflicting: Pick<TeleportLocation, 'name' | 'nameKey' | 'aliasKeys'>,
  candidateKeys: readonly string[],
): string {
  const matchedKey = candidateKeys.find(
    (k) => conflicting.nameKey === k || conflicting.aliasKeys.includes(k),
  );
  if (matchedKey && matchedKey === conflicting.nameKey) {
    return `Location "${conflicting.name}" already exists on map "${mapDisplay}".`;
  }
  return `Location "${conflicting.name}" on map "${mapDisplay}" already uses that name or alias.`;
}

/**
 * MongoDB-backed teleport store using `TeleportModel` (`teleports` collection).
 * All lookups query pre-normalized `mapKey`/`nameKey`/`aliasKeys` with exact equality
 * (no `$regex` or dot-path keys), safely handling spaces, dots, and mixed casing.
 */
export class MongoTeleportStore implements TeleportStore {
  /** Backfill existing rows before building the unique namespace index. Startup fails
   * on legacy collisions rather than accepting writes with ambiguous destinations. */
  async initialize(): Promise<void> {
    await TeleportModel.collection.updateMany({}, [
      {
        $set: {
          lookupKeys: { $setUnion: [['$nameKey'], { $ifNull: ['$aliasKeys', []] }] },
        },
      },
    ]);
    await TeleportModel.createIndexes();
  }

  async listMaps(): Promise<string[]> {
    const docs = await TeleportModel.find({}, { map: 1, mapKey: 1 }).lean().exec();
    const byKey = new Map<string, string>();
    for (const doc of docs) {
      if (!byKey.has(doc.mapKey)) {
        byKey.set(doc.mapKey, doc.map);
      }
    }
    return [...byKey.values()].sort(compareInsensitive);
  }

  async listByMap(map: string): Promise<TeleportLocationRecord[]> {
    const cleanMap = validateMapName(map);
    const mapKey = normalizeTeleportKey(cleanMap);
    const docs = await TeleportModel.find({ mapKey }).lean().exec();
    return docs.map(toRecord).sort((a, b) => compareInsensitive(a.name, b.name));
  }

  async findByName(map: string, name: string): Promise<TeleportLocationRecord | null> {
    const cleanMap = validateMapName(map);
    const cleanName = validateLocationName(name);
    const mapKey = normalizeTeleportKey(cleanMap);
    const nameKey = normalizeTeleportKey(cleanName);
    const doc = await TeleportModel.findOne({ mapKey, nameKey }).lean().exec();
    return doc ? toRecord(doc) : null;
  }

  async findByNameOrAlias(map: string, query: string): Promise<TeleportLocationRecord | null> {
    const cleanMap = validateMapName(map);
    const cleanQuery = validateLocationName(query);
    const mapKey = normalizeTeleportKey(cleanMap);
    const key = normalizeTeleportKey(cleanQuery);
    const doc = await TeleportModel.findOne({
      mapKey,
      $or: [{ nameKey: key }, { aliasKeys: key }],
    })
      .lean()
      .exec();
    return doc ? toRecord(doc) : null;
  }

  async create(input: CreateTeleportInput, now: Date): Promise<TeleportLocationRecord> {
    const map = validateMapName(input.map);
    const name = validateLocationName(input.name);
    const aliases = validateAliasesAgainstName(name, input.aliases ?? []);
    const coordinates = validateCoordinates(input.coordinates);

    const mapKey = normalizeTeleportKey(map);
    const nameKey = normalizeTeleportKey(name);
    const aliasKeys = aliases.map(normalizeTeleportKey);
    const allKeys = buildCollisionKeys(nameKey, aliasKeys);

    const conflict = await TeleportModel.findOne({
      mapKey,
      $or: [{ nameKey: { $in: allKeys } }, { aliasKeys: { $in: allKeys } }],
    })
      .lean()
      .exec();
    if (conflict) {
      throw new TeleportConflictError(describeCollision(map, conflict, allKeys));
    }

    try {
      const created = await TeleportModel.create({
        map,
        mapKey,
        name,
        nameKey,
        aliases,
        aliasKeys,
        lookupKeys: allKeys,
        coordinates,
        updatedAt: new Date(now.getTime()),
      });
      return toRecord(created);
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        throw new TeleportConflictError(`Location "${name}" already exists on map "${map}".`);
      }
      throw error;
    }
  }

  async update(
    map: string,
    currentName: string,
    patch: UpdateTeleportInput,
    now: Date,
  ): Promise<TeleportLocationRecord> {
    const cleanMap = validateMapName(map);
    const cleanCurrentName = validateLocationName(currentName);
    const mapKey = normalizeTeleportKey(cleanMap);
    const currentNameKey = normalizeTeleportKey(cleanCurrentName);

    const existing = await TeleportModel.findOne({ mapKey, nameKey: currentNameKey }).exec();
    if (!existing) {
      throw new TeleportNotFoundError(
        `Teleport location "${cleanCurrentName}" does not exist on map "${cleanMap}".`,
      );
    }

    const nextName =
      patch.newName !== undefined ? validateLocationName(patch.newName) : existing.name;
    const nextAliases =
      patch.aliases !== undefined
        ? validateAliasesAgainstName(nextName, patch.aliases)
        : validateAliasesAgainstName(nextName, existing.aliases);
    const nextCoordinates =
      patch.coordinates !== undefined
        ? validateCoordinates(patch.coordinates)
        : validateCoordinates(existing.coordinates);

    const nextNameKey = normalizeTeleportKey(nextName);
    const nextAliasKeys = nextAliases.map(normalizeTeleportKey);
    const allKeys = buildCollisionKeys(nextNameKey, nextAliasKeys);

    // Exclude the document being edited so unchanged name/aliases never self-collide.
    const conflict = await TeleportModel.findOne({
      _id: { $ne: existing._id },
      mapKey,
      $or: [{ nameKey: { $in: allKeys } }, { aliasKeys: { $in: allKeys } }],
    })
      .lean()
      .exec();
    if (conflict) {
      throw new TeleportConflictError(describeCollision(existing.map, conflict, allKeys));
    }

    existing.name = nextName;
    existing.nameKey = nextNameKey;
    existing.aliases = nextAliases;
    existing.aliasKeys = nextAliasKeys;
    existing.lookupKeys = allKeys;
    existing.coordinates = nextCoordinates;
    existing.updatedAt = new Date(now.getTime());

    try {
      await existing.save();
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        throw new TeleportConflictError(
          `Location "${nextName}" already exists on map "${existing.map}".`,
        );
      }
      throw error;
    }

    return toRecord(existing);
  }

  async remove(map: string, name: string): Promise<TeleportLocationRecord | null> {
    const cleanMap = validateMapName(map);
    const cleanName = validateLocationName(name);
    const mapKey = normalizeTeleportKey(cleanMap);
    const nameKey = normalizeTeleportKey(cleanName);

    const deleted = await TeleportModel.findOneAndDelete({ mapKey, nameKey }).lean().exec();
    return deleted ? toRecord(deleted) : null;
  }
}

/** Deterministic in-memory teleport store for unit tests with identical semantics to MongoTeleportStore. */
export class MemoryTeleportStore implements TeleportStore {
  private readonly maps = new Map<string, Map<string, TeleportLocationRecord>>();

  listMaps(): Promise<string[]> {
    const names: string[] = [];
    for (const entries of this.maps.values()) {
      const first = entries.values().next().value;
      if (first) {
        names.push(first.map);
      }
    }
    return Promise.resolve(names.sort(compareInsensitive));
  }

  listByMap(map: string): Promise<TeleportLocationRecord[]> {
    const cleanMap = validateMapName(map);
    const mapKey = normalizeTeleportKey(cleanMap);
    const entries = this.maps.get(mapKey);
    if (!entries) {
      return Promise.resolve([]);
    }
    return Promise.resolve(
      [...entries.values()].map(cloneRecord).sort((a, b) => compareInsensitive(a.name, b.name)),
    );
  }

  findByName(map: string, name: string): Promise<TeleportLocationRecord | null> {
    const cleanMap = validateMapName(map);
    const cleanName = validateLocationName(name);
    const mapKey = normalizeTeleportKey(cleanMap);
    const nameKey = normalizeTeleportKey(cleanName);
    const record = this.maps.get(mapKey)?.get(nameKey);
    return Promise.resolve(record ? cloneRecord(record) : null);
  }

  findByNameOrAlias(map: string, query: string): Promise<TeleportLocationRecord | null> {
    const cleanMap = validateMapName(map);
    const cleanQuery = validateLocationName(query);
    const mapKey = normalizeTeleportKey(cleanMap);
    const key = normalizeTeleportKey(cleanQuery);
    const entries = this.maps.get(mapKey);
    if (!entries) {
      return Promise.resolve(null);
    }
    const byName = entries.get(key);
    if (byName) {
      return Promise.resolve(cloneRecord(byName));
    }
    for (const record of entries.values()) {
      if (record.aliasKeys.includes(key)) {
        return Promise.resolve(cloneRecord(record));
      }
    }
    return Promise.resolve(null);
  }

  create(input: CreateTeleportInput, now: Date): Promise<TeleportLocationRecord> {
    const map = validateMapName(input.map);
    const name = validateLocationName(input.name);
    const aliases = validateAliasesAgainstName(name, input.aliases ?? []);
    const coordinates = validateCoordinates(input.coordinates);

    const mapKey = normalizeTeleportKey(map);
    const nameKey = normalizeTeleportKey(name);
    const aliasKeys = aliases.map(normalizeTeleportKey);
    const allKeys = buildCollisionKeys(nameKey, aliasKeys);

    let entries = this.maps.get(mapKey);
    if (entries) {
      const conflict = findConflictingRecord(entries, allKeys);
      if (conflict) {
        return Promise.reject(new TeleportConflictError(describeCollision(map, conflict, allKeys)));
      }
    } else {
      entries = new Map<string, TeleportLocationRecord>();
      this.maps.set(mapKey, entries);
    }

    const firstExisting = entries.values().next().value;
    const record: TeleportLocationRecord = {
      map: firstExisting ? firstExisting.map : map,
      mapKey,
      name,
      nameKey,
      aliases,
      aliasKeys,
      coordinates,
      updatedAt: new Date(now.getTime()),
    };
    entries.set(nameKey, record);
    return Promise.resolve(cloneRecord(record));
  }

  update(
    map: string,
    currentName: string,
    patch: UpdateTeleportInput,
    now: Date,
  ): Promise<TeleportLocationRecord> {
    const cleanMap = validateMapName(map);
    const cleanCurrentName = validateLocationName(currentName);
    const mapKey = normalizeTeleportKey(cleanMap);
    const currentNameKey = normalizeTeleportKey(cleanCurrentName);

    const entries = this.maps.get(mapKey);
    const existing = entries?.get(currentNameKey);
    if (!entries || !existing) {
      return Promise.reject(
        new TeleportNotFoundError(
          `Teleport location "${cleanCurrentName}" does not exist on map "${cleanMap}".`,
        ),
      );
    }

    let nextName: string;
    let nextAliases: string[];
    let nextCoordinates: TeleportLocationRecord['coordinates'];
    try {
      nextName = patch.newName !== undefined ? validateLocationName(patch.newName) : existing.name;
      nextAliases =
        patch.aliases !== undefined
          ? validateAliasesAgainstName(nextName, patch.aliases)
          : validateAliasesAgainstName(nextName, existing.aliases);
      nextCoordinates =
        patch.coordinates !== undefined
          ? validateCoordinates(patch.coordinates)
          : validateCoordinates(existing.coordinates);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }

    const nextNameKey = normalizeTeleportKey(nextName);
    const nextAliasKeys = nextAliases.map(normalizeTeleportKey);
    const allKeys = buildCollisionKeys(nextNameKey, nextAliasKeys);

    const conflict = findConflictingRecord(entries, allKeys, currentNameKey);
    if (conflict) {
      return Promise.reject(
        new TeleportConflictError(describeCollision(existing.map, conflict, allKeys)),
      );
    }

    const updated: TeleportLocationRecord = {
      map: existing.map,
      mapKey,
      name: nextName,
      nameKey: nextNameKey,
      aliases: nextAliases,
      aliasKeys: nextAliasKeys,
      coordinates: nextCoordinates,
      updatedAt: new Date(now.getTime()),
    };

    if (nextNameKey !== currentNameKey) {
      entries.delete(currentNameKey);
    }
    entries.set(nextNameKey, updated);
    return Promise.resolve(cloneRecord(updated));
  }

  remove(map: string, name: string): Promise<TeleportLocationRecord | null> {
    const cleanMap = validateMapName(map);
    const cleanName = validateLocationName(name);
    const mapKey = normalizeTeleportKey(cleanMap);
    const nameKey = normalizeTeleportKey(cleanName);

    const entries = this.maps.get(mapKey);
    if (!entries) {
      return Promise.resolve(null);
    }
    const existing = entries.get(nameKey);
    if (!existing) {
      return Promise.resolve(null);
    }
    entries.delete(nameKey);
    if (entries.size === 0) {
      this.maps.delete(mapKey);
    }
    return Promise.resolve(cloneRecord(existing));
  }
}

function findConflictingRecord(
  entries: ReadonlyMap<string, TeleportLocationRecord>,
  candidateKeys: readonly string[],
  excludeNameKey?: string,
): TeleportLocationRecord | undefined {
  for (const [key, record] of entries) {
    if (excludeNameKey !== undefined && key === excludeNameKey) {
      continue;
    }
    if (
      candidateKeys.includes(record.nameKey) ||
      candidateKeys.some((candidate) => record.aliasKeys.includes(candidate))
    ) {
      return record;
    }
  }
  return undefined;
}
