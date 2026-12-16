import mongoose, { Schema, type Model, type Query } from 'mongoose';

export interface Coordinates {
  x: number;
  y: number;
  z: number;
}

export interface TeleportLocation {
  map: string;
  /** Lowercased trimmed map name for case-insensitive lookups (immune to dot-path bugs). */
  mapKey: string;
  name: string;
  /** Lowercased trimmed location name; safely handles dots and spaces. */
  nameKey: string;
  aliases: string[];
  /** Lowercased trimmed aliases for case-insensitive lookups. */
  aliasKeys: string[];
  /** Shared per-map namespace for names and aliases, protected by a unique multikey index. */
  lookupKeys: string[];
  coordinates: Coordinates;
  updatedAt: Date;
}

const finiteNumber = {
  type: Number,
  required: true,
  validate: {
    validator: (v: number) => Number.isFinite(v),
    message: 'coordinate must be a finite number',
  },
};

const coordinatesSchema = new Schema<Coordinates>(
  {
    x: finiteNumber,
    y: finiteNumber,
    z: finiteNumber,
  },
  { _id: false },
);

const teleportSchema = new Schema<TeleportLocation>(
  {
    map: { type: String, required: true, trim: true, minlength: 1 },
    mapKey: { type: String, required: true, trim: true, minlength: 1 },
    name: { type: String, required: true, trim: true, minlength: 1 },
    nameKey: { type: String, required: true, trim: true, minlength: 1 },
    aliases: { type: [String], default: [] },
    aliasKeys: { type: [String], default: [] },
    lookupKeys: { type: [String], default: [] },
    coordinates: { type: coordinatesSchema, required: true },
    updatedAt: { type: Date, required: true, default: () => new Date() },
  },
  {
    collection: 'teleports',
    autoIndex: false,
    versionKey: false,
  },
);

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeAliases(raw: readonly unknown[]): { aliases: string[]; aliasKeys: string[] } {
  const aliases = raw
    .filter((a): a is string => typeof a === 'string')
    .map((a) => a.trim())
    .filter((a) => a.length > 0);
  const aliasKeys = [...new Set(aliases.map((a) => a.toLowerCase()))];
  return { aliases, aliasKeys };
}

function normalizeUpdateTarget(target: Record<string, unknown>): void {
  if ('name' in target || 'aliases' in target) {
    if (typeof target.name !== 'string' || !Array.isArray(target.aliases)) {
      throw new Error('Teleport namespace updates require both name and aliases.');
    }
    target.lookupKeys = [
      ...new Set([normalizeKey(target.name), ...normalizeAliases(target.aliases).aliasKeys]),
    ];
  }
  if (typeof target.map === 'string') {
    target.mapKey = normalizeKey(target.map);
  }
  if (typeof target.name === 'string') {
    target.nameKey = normalizeKey(target.name);
  }
  if (Array.isArray(target.aliases)) {
    const { aliases, aliasKeys } = normalizeAliases(target.aliases);
    target.aliases = aliases;
    target.aliasKeys = aliasKeys;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

teleportSchema.pre('save', function preserveNamespace() {
  // Persist the complete namespace snapshot even when one field stayed unchanged.
  for (const field of ['name', 'nameKey', 'aliases', 'aliasKeys', 'lookupKeys'])
    this.markModified(field);
});

teleportSchema.pre('validate', function normalizeKeys() {
  if (typeof this.map === 'string' && this.map.trim().length > 0) {
    this.mapKey = normalizeKey(this.map);
  }
  if (typeof this.name === 'string' && this.name.trim().length > 0) {
    this.nameKey = normalizeKey(this.name);
  }
  if (Array.isArray(this.aliases)) {
    const { aliases, aliasKeys } = normalizeAliases(this.aliases);
    this.aliases = aliases;
    this.aliasKeys = aliasKeys;
  }
  this.lookupKeys = [...new Set([this.nameKey, ...this.aliasKeys])];
});

function normalizeQueryUpdate(this: Query<unknown, TeleportLocation>): void {
  const update = this.getUpdate();
  if (!isPlainRecord(update)) {
    return;
  }

  const setObj = isPlainRecord(update.$set) ? update.$set : undefined;

  normalizeUpdateTarget(update);

  if (setObj) {
    normalizeUpdateTarget(setObj);
  }

  const setOnInsert = isPlainRecord(update.$setOnInsert) ? update.$setOnInsert : undefined;
  if (setOnInsert) {
    normalizeUpdateTarget(setOnInsert);
  }
}

teleportSchema.pre(['updateOne', 'findOneAndUpdate', 'updateMany'], normalizeQueryUpdate);

teleportSchema.index({ mapKey: 1, nameKey: 1 }, { unique: true });
teleportSchema.index({ mapKey: 1, aliasKeys: 1 });
teleportSchema.index({ mapKey: 1, lookupKeys: 1 }, { unique: true });

export const TeleportModel: Model<TeleportLocation> =
  (mongoose.models.TeleportLocation as Model<TeleportLocation> | undefined) ??
  mongoose.model<TeleportLocation>('TeleportLocation', teleportSchema);
