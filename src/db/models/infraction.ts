import mongoose, { Schema, type Model } from 'mongoose';

export const INFRACTION_SOURCES = ['chat', 'name'] as const;
export type InfractionSource = (typeof INFRACTION_SOURCES)[number];

export interface Infraction {
  playFabId: string;
  playerName: string;
  serverId: string;
  source: InfractionSource;
  matchedWords: string[];
  actionTaken?: string;
  createdAt: Date;
  /** TTL decay timestamp so AutoMod infractions expire after infractionDecayDays. */
  expiresAt: Date;
}

const infractionSchema = new Schema<Infraction>(
  {
    playFabId: { type: String, required: true, trim: true, minlength: 1 },
    playerName: { type: String, required: true, trim: true, minlength: 1 },
    serverId: { type: String, required: true, trim: true, minlength: 1 },
    source: { type: String, enum: INFRACTION_SOURCES, required: true },
    matchedWords: {
      type: [String],
      required: true,
      validate: {
        validator: (words: string[]) => words.length > 0,
        message: 'matchedWords must contain at least one word',
      },
    },
    actionTaken: { type: String, trim: true },
    createdAt: { type: Date, required: true, default: () => new Date() },
    expiresAt: { type: Date, required: true },
  },
  {
    collection: 'infractions',
    versionKey: false,
  },
);

infractionSchema.index({ playFabId: 1, createdAt: -1 });
infractionSchema.index({ serverId: 1, createdAt: -1 });
infractionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const InfractionModel: Model<Infraction> =
  (mongoose.models.Infraction as Model<Infraction> | undefined) ??
  mongoose.model<Infraction>('Infraction', infractionSchema);
