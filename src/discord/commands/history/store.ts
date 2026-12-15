import {
  PunishmentModel,
  isValidDiscordId,
  isValidPlayFabId,
  type Punishment,
} from '../../../db/index.js';

export type HistorySubject =
  | { kind: 'player'; playFabId: string; name: string }
  | { kind: 'admin'; playFabId?: string; discordId?: string; name: string };
export interface HistoryRecord extends Punishment {
  id: string;
}
export interface HistoryPage {
  records: HistoryRecord[];
  total: number;
}
export interface HistoryStore {
  list(
    subject: HistorySubject,
    offset: number,
    limit: number,
    ids?: readonly string[],
  ): Promise<HistoryPage>;
  deleteExact(subject: HistorySubject, ids: readonly string[]): Promise<number>;
}
export class HistoryInputError extends Error {}
export const MAX_DELETE = 100;

export function parseRecordIds(input: string): string[] {
  const ids = [
    ...new Set(
      input
        .trim()
        .split(/[|,\s]+/)
        .map((id) => id.toLowerCase()),
    ),
  ];
  if (!ids.length || ids.length > MAX_DELETE || ids.some((id) => !/^[a-f0-9]{24}$/.test(id)))
    throw new HistoryInputError(
      `Provide 1-${MAX_DELETE} exact 24-character punishment IDs, separated by spaces, commas or |.`,
    );
  return ids;
}

/** Only canonical identifiers reach Mongo. A missing admin identity never becomes {}. */
export function subjectFilter(subject: HistorySubject): Record<string, unknown> {
  if (subject.playFabId !== undefined && !isValidPlayFabId(subject.playFabId))
    throw new HistoryInputError('Invalid PlayFab ID.');
  if (subject.kind === 'player') return { playFabId: subject.playFabId.trim().toUpperCase() };
  if (subject.discordId !== undefined && !isValidDiscordId(subject.discordId))
    throw new HistoryInputError('Invalid Discord ID.');
  const aliases: Record<string, string>[] = [];
  if (subject.playFabId)
    aliases.push({ 'admin.playFabId': subject.playFabId.trim().toUpperCase() });
  if (subject.discordId) aliases.push({ 'admin.discordId': subject.discordId.trim() });
  if (!aliases.length) throw new HistoryInputError('Resolve an admin ID before querying history.');
  return { $or: aliases };
}

export class MongoHistoryStore implements HistoryStore {
  async list(
    subject: HistorySubject,
    offset: number,
    limit: number,
    ids?: readonly string[],
  ): Promise<HistoryPage> {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_DELETE + 1
    )
      throw new HistoryInputError('Invalid history page.');
    const filter = subjectFilter(subject);
    if (ids !== undefined) filter._id = { $in: parseRecordIds(ids.join(' ')) };
    const [records, total] = await Promise.all([
      PunishmentModel.find(filter).sort({ date: -1, _id: -1 }).skip(offset).limit(limit).lean(),
      PunishmentModel.countDocuments(filter),
    ]);
    return {
      records: records.map(({ _id, ...record }) => ({ ...record, id: String(_id) })),
      total,
    };
  }
  async deleteExact(subject: HistorySubject, ids: readonly string[]): Promise<number> {
    // Require the snapshot IDs and the resolved subject again, even after confirmation.
    const filter = { ...subjectFilter(subject), _id: { $in: parseRecordIds(ids.join(' ')) } };
    return (await PunishmentModel.deleteMany(filter)).deletedCount;
  }
}
