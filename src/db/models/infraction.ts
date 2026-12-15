import mongoose, { Schema, type Model } from 'mongoose';
import { PLAYFAB_ID_ERROR, PLAYFAB_ID_REGEX } from './shared.js';

export const INFRACTION_SOURCES = ['chat', 'name', 'legacy'] as const;
export type InfractionSource = (typeof INFRACTION_SOURCES)[number];

export interface Infraction {
  playFabId: string;
  /** Optional on legacy M7 imported rows (`{ id, infractions, words }`). */
  playerName?: string;
  /** Stable server id from config, or "GLOBAL" for imported legacy rows. */
  serverId: string;
  source: InfractionSource;
  matchedWords: string[];
  actionTaken?: string;
  /** Weight/count of infractions represented by this document (1 for new rows, N for imported legacy aggregates). */
  count: number;
  /** True when imported from the legacy Schweppes `infractions` collection. */
  legacy: boolean;
  /** Optional original ObjectId string from the legacy `infractions` collection for idempotent import. */
  legacyId?: string;
  createdAt: Date;
  /** TTL decay timestamp so AutoMod infractions expire after infractionDecayDays (optional on legacy rows without expiry). */
  expiresAt?: Date;
}

const infractionSchema = new Schema<Infraction>(
  {
    playFabId: {
      type: String,
      required: true,
      trim: true,
      match: [PLAYFAB_ID_REGEX, PLAYFAB_ID_ERROR],
    },
    playerName: {
      type: String,
      trim: true,
      minlength: 1,
      required: [
        function (this: Infraction): boolean {
          return !this.legacy;
        },
        'playerName is required for non-legacy infractions',
      ],
    },
    serverId: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      default: function (this: Infraction): string | undefined {
        return this.legacy ? 'GLOBAL' : undefined;
      },
    },
    source: {
      type: String,
      enum: INFRACTION_SOURCES,
      required: true,
      default: function (this: Infraction): InfractionSource | undefined {
        return this.legacy ? 'legacy' : undefined;
      },
    },
    matchedWords: {
      type: [String],
      required: true,
      default: [],
      validate: {
        validator: function (this: unknown, words: string[]): boolean {
          const isLegacy =
            typeof this === 'object' && this !== null && 'legacy' in this && this.legacy === true;
          return isLegacy || words.length > 0;
        },
        message: 'matchedWords must contain at least one word',
      },
    },
    actionTaken: { type: String, trim: true },
    count: {
      type: Number,
      required: true,
      default: 1,
      min: [1, 'count must be at least 1'],
      validate: {
        validator: (value: number) => Number.isInteger(value),
        message: 'count must be an integer',
      },
    },
    legacy: { type: Boolean, required: true, default: false },
    legacyId: { type: String, trim: true },
    createdAt: { type: Date, required: true, default: () => new Date() },
    expiresAt: {
      type: Date,
      required: [
        function (this: Infraction): boolean {
          return !this.legacy;
        },
        'expiresAt is required for non-legacy infractions',
      ],
    },
  },
  {
    collection: 'infractions',
    versionKey: false,
  },
);

infractionSchema.index({ playFabId: 1, createdAt: -1 });
infractionSchema.index({ serverId: 1, createdAt: -1 });
infractionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
infractionSchema.index({ legacyId: 1 }, { unique: true, sparse: true });

export const InfractionModel: Model<Infraction> =
  (mongoose.models.Infraction as Model<Infraction> | undefined) ??
  mongoose.model<Infraction>('Infraction', infractionSchema);
