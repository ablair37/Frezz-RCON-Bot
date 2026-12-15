import mongoose, { Schema, type Model } from 'mongoose';
import { DISCORD_ID_ERROR, DISCORD_ID_REGEX } from './shared.js';

/** Discord message IDs persisted for the per-server status embeds (edit in place, never repost). */
export interface StatusMessage {
  /** Stable server id from config. */
  serverId: string;
  /** Discord channel that holds the status embed for this server. */
  channelId: string;
  /** Discord message id of the status embed to edit on updates. */
  messageId: string;
  updatedAt: Date;
}

const statusMessageSchema = new Schema<StatusMessage>(
  {
    serverId: { type: String, required: true, trim: true, minlength: 1 },
    channelId: {
      type: String,
      required: true,
      trim: true,
      match: [DISCORD_ID_REGEX, DISCORD_ID_ERROR],
    },
    messageId: {
      type: String,
      required: true,
      trim: true,
      match: [DISCORD_ID_REGEX, DISCORD_ID_ERROR],
    },
    updatedAt: { type: Date, required: true, default: () => new Date() },
  },
  {
    collection: 'status_messages',
    versionKey: false,
  },
);

// One live status message per server + channel pair.
statusMessageSchema.index({ serverId: 1, channelId: 1 }, { unique: true });
statusMessageSchema.index({ channelId: 1 });

export const StatusMessageModel: Model<StatusMessage> =
  (mongoose.models.StatusMessage as Model<StatusMessage> | undefined) ??
  mongoose.model<StatusMessage>('StatusMessage', statusMessageSchema);
