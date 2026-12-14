import mongoose, { Schema, type Model } from 'mongoose';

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
    coordinates: { type: coordinatesSchema, required: true },
    updatedAt: { type: Date, required: true, default: () => new Date() },
  },
  {
    collection: 'teleports',
    versionKey: false,
  },
);

teleportSchema.pre('validate', function normalizeKeys() {
  if (typeof this.map === 'string' && this.map.trim().length > 0) {
    this.mapKey = this.map.trim().toLowerCase();
  }
  if (typeof this.name === 'string' && this.name.trim().length > 0) {
    this.nameKey = this.name.trim().toLowerCase();
  }
  if (Array.isArray(this.aliases)) {
    this.aliases = this.aliases.map((a) => a.trim()).filter((a) => a.length > 0);
    this.aliasKeys = [...new Set(this.aliases.map((a) => a.toLowerCase()))];
  }
});

teleportSchema.index({ mapKey: 1, nameKey: 1 }, { unique: true });
teleportSchema.index({ mapKey: 1, aliasKeys: 1 });

export const TeleportModel: Model<TeleportLocation> =
  (mongoose.models.TeleportLocation as Model<TeleportLocation> | undefined) ??
  mongoose.model<TeleportLocation>('TeleportLocation', teleportSchema);
