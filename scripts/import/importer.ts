import type {
  AdminAction,
  AdminActivity,
  Infraction,
  Punishment,
  TeleportLocation,
  Warn,
  Whitelist,
} from '../../src/db/models/index.js';
import {
  addReason,
  mapAdminActivityJson,
  mapBannedWordsJson,
  mapLegacyInfraction,
  mapLegacyLog,
  mapLegacyWarn,
  mapStatsJson,
  mapTeleportLocationsJson,
  mapWhitelistJson,
  type JsonMapResult,
  type MapResult,
} from './legacy.js';

export type LegacyCollectionName = 'logs' | 'warns' | 'infractions';

export const LEGACY_JSON_FILES = [
  'whitelist.json',
  'teleportLocations.json',
  'adminActivity.json',
  'stats.json',
  'bannedWords.json',
] as const;
export type LegacyJsonFile = (typeof LEGACY_JSON_FILES)[number];

export type Filter = Record<string, unknown>;
export type UpsertOutcome = 'inserted' | 'updated';

export interface TargetCollection<T> {
  exists(filter: Filter): Promise<boolean>;
  upsert(filter: Filter, doc: T): Promise<UpsertOutcome>;
}

export interface ImportTarget {
  punishments: TargetCollection<Punishment>;
  warns: TargetCollection<Warn>;
  infractions: TargetCollection<Infraction>;
  whitelists: TargetCollection<Whitelist>;
  teleports: TargetCollection<TeleportLocation>;
  adminActivities: TargetCollection<AdminActivity>;
  adminActions: TargetCollection<AdminAction>;
}

export type JsonReadResult =
  | { found: false }
  | { found: true; ok: true; data: unknown }
  | { found: true; ok: false; error: string };

export interface ImportSource {
  readCollection(name: LegacyCollectionName): AsyncIterable<unknown>;
  readJsonFile(file: LegacyJsonFile): Promise<JsonReadResult>;
}

export interface ImportRunOptions {
  dryRun: boolean;
  includeMongo: boolean;
  includeJson: boolean;
  now?: Date;
}

export interface SourceSummary {
  source: string;
  scanned: number;
  inserted: number;
  updated: number;
  skipped: number;
  invalid: number;
  reasons: Record<string, number>;
}

export interface ImportSummary {
  dryRun: boolean;
  sources: SourceSummary[];
}

interface MutableSummary {
  source: string;
  scanned: number;
  inserted: number;
  updated: number;
  skipped: number;
  invalid: number;
  reasons: Record<string, number>;
}

function createSummary(source: string): MutableSummary {
  return {
    source,
    scanned: 0,
    inserted: 0,
    updated: 0,
    skipped: 0,
    invalid: 0,
    reasons: {},
  };
}

function finalizeSummary(summary: MutableSummary): SourceSummary {
  const sortedReasons: Record<string, number> = {};
  for (const key of Object.keys(summary.reasons).sort()) {
    const count = summary.reasons[key];
    if (count !== undefined) {
      sortedReasons[key] = count;
    }
  }
  return {
    source: summary.source,
    scanned: summary.scanned,
    inserted: summary.inserted,
    updated: summary.updated,
    skipped: summary.skipped,
    invalid: summary.invalid,
    reasons: sortedReasons,
  };
}

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 11000;
}

async function writeRecord<T>(
  target: TargetCollection<T>,
  filter: Filter,
  doc: T,
  dryRun: boolean,
  summary: MutableSummary,
): Promise<void> {
  if (dryRun) {
    if (await target.exists(filter)) {
      summary.updated += 1;
    } else {
      summary.inserted += 1;
    }
    return;
  }
  try {
    const outcome = await target.upsert(filter, doc);
    if (outcome === 'inserted') {
      summary.inserted += 1;
    } else {
      summary.updated += 1;
    }
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      summary.invalid += 1;
      addReason(summary.reasons, 'duplicate_key_conflict');
      return;
    }
    throw err;
  }
}

async function importStream<T>(
  stream: AsyncIterable<unknown>,
  mapper: (raw: unknown) => MapResult<T>,
  filterFor: (doc: T) => Filter,
  target: TargetCollection<T>,
  dryRun: boolean,
  summary: MutableSummary,
): Promise<void> {
  for await (const raw of stream) {
    summary.scanned += 1;
    const mapped = mapper(raw);
    if (!mapped.ok) {
      summary.invalid += 1;
      addReason(summary.reasons, mapped.reason);
      continue;
    }
    await writeRecord(target, filterFor(mapped.value), mapped.value, dryRun, summary);
  }
}

async function importMappedRecords<T>(
  mapped: JsonMapResult<T>,
  filterFor: (doc: T) => Filter,
  target: TargetCollection<T>,
  dryRun: boolean,
  summary: MutableSummary,
): Promise<void> {
  summary.scanned += mapped.scanned;
  summary.invalid += mapped.invalid;
  for (const [reason, count] of Object.entries(mapped.reasons)) {
    addReason(summary.reasons, reason, count);
  }
  for (const doc of mapped.records) {
    await writeRecord(target, filterFor(doc), doc, dryRun, summary);
  }
}

export async function runImport(
  source: ImportSource,
  target: ImportTarget,
  options: ImportRunOptions,
): Promise<ImportSummary> {
  const dryRun = options.dryRun;
  const now = options.now ?? new Date();
  const summaries: SourceSummary[] = [];

  if (options.includeMongo) {
    const logs = createSummary('mongo.logs');
    await importStream(
      source.readCollection('logs'),
      mapLegacyLog,
      (doc) => ({ legacyId: doc.legacyId }),
      target.punishments,
      dryRun,
      logs,
    );
    summaries.push(finalizeSummary(logs));

    const warns = createSummary('mongo.warns');
    await importStream(
      source.readCollection('warns'),
      mapLegacyWarn,
      (doc) => ({ legacyId: doc.legacyId }),
      target.warns,
      dryRun,
      warns,
    );
    summaries.push(finalizeSummary(warns));

    const infractions = createSummary('mongo.infractions');
    await importStream(
      source.readCollection('infractions'),
      mapLegacyInfraction,
      (doc) => ({ legacyId: doc.legacyId }),
      target.infractions,
      dryRun,
      infractions,
    );
    summaries.push(finalizeSummary(infractions));
  }

  if (options.includeJson) {
    const whitelist = createSummary('whitelist.json');
    const whitelistRead = await source.readJsonFile('whitelist.json');
    if (!whitelistRead.found) {
      whitelist.skipped += 1;
      addReason(whitelist.reasons, 'missing_file');
    } else if (!whitelistRead.ok) {
      whitelist.invalid += 1;
      addReason(whitelist.reasons, 'parse_error');
    } else {
      await importMappedRecords(
        mapWhitelistJson(whitelistRead.data, now),
        (doc) => ({ serverId: doc.serverId }),
        target.whitelists,
        dryRun,
        whitelist,
      );
    }
    summaries.push(finalizeSummary(whitelist));

    const teleports = createSummary('teleportLocations.json');
    const teleportsRead = await source.readJsonFile('teleportLocations.json');
    if (!teleportsRead.found) {
      teleports.skipped += 1;
      addReason(teleports.reasons, 'missing_file');
    } else if (!teleportsRead.ok) {
      teleports.invalid += 1;
      addReason(teleports.reasons, 'parse_error');
    } else {
      await importMappedRecords(
        mapTeleportLocationsJson(teleportsRead.data, now),
        (doc) => ({ mapKey: doc.mapKey, nameKey: doc.nameKey }),
        target.teleports,
        dryRun,
        teleports,
      );
    }
    summaries.push(finalizeSummary(teleports));

    const adminActivity = createSummary('adminActivity.json');
    const adminActivityRead = await source.readJsonFile('adminActivity.json');
    if (!adminActivityRead.found) {
      adminActivity.skipped += 1;
      addReason(adminActivity.reasons, 'missing_file');
    } else if (!adminActivityRead.ok) {
      adminActivity.invalid += 1;
      addReason(adminActivity.reasons, 'parse_error');
    } else {
      await importMappedRecords(
        mapAdminActivityJson(adminActivityRead.data),
        (doc) => ({
          playFabId: doc.playFabId,
          serverId: doc.serverId,
          date: doc.date,
          startedAt: doc.startedAt,
        }),
        target.adminActivities,
        dryRun,
        adminActivity,
      );
    }
    summaries.push(finalizeSummary(adminActivity));

    const stats = createSummary('stats.json');
    const statsRead = await source.readJsonFile('stats.json');
    if (!statsRead.found) {
      stats.skipped += 1;
      addReason(stats.reasons, 'missing_file');
    } else if (!statsRead.ok) {
      stats.invalid += 1;
      addReason(stats.reasons, 'parse_error');
    } else {
      await importMappedRecords(
        mapStatsJson(statsRead.data),
        (doc) => ({
          serverId: doc.serverId,
          adminKey: doc.adminKey,
          command: doc.command,
          date: doc.date,
        }),
        target.adminActions,
        dryRun,
        stats,
      );
    }
    summaries.push(finalizeSummary(stats));

    const bannedWords = createSummary('bannedWords.json');
    const bannedWordsRead = await source.readJsonFile('bannedWords.json');
    if (!bannedWordsRead.found) {
      bannedWords.skipped += 1;
      addReason(bannedWords.reasons, 'missing_file');
    } else if (!bannedWordsRead.ok) {
      bannedWords.invalid += 1;
      addReason(bannedWords.reasons, 'parse_error');
    } else {
      const mapped = mapBannedWordsJson(bannedWordsRead.data);
      bannedWords.scanned += mapped.scanned;
      bannedWords.invalid += mapped.invalid;
      bannedWords.skipped += mapped.unmapped;
      for (const [reason, count] of Object.entries(mapped.reasons)) {
        addReason(bannedWords.reasons, reason, count);
      }
      if (mapped.unmapped > 0) {
        addReason(bannedWords.reasons, 'unmapped_no_target_model', mapped.unmapped);
      }
    }
    summaries.push(finalizeSummary(bannedWords));
  }

  return { dryRun, sources: summaries };
}
