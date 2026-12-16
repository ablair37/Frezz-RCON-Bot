import type { Connection } from 'mongoose';
import type { ImportSummary } from './importer.js';
import {
  createImportSource,
  createMongoTarget,
  connectMongo,
  targetConnectionOptions,
  type CliImportSource,
} from './mongo.js';
import { runImport } from './importer.js';

export class CliError extends Error {}

export interface ImportCliOptions {
  sourceMongoUri?: string;
  sourceDb?: string;
  sourceDir?: string;
  targetMongoUri: string;
  targetDb?: string;
  dryRun: boolean;
  json: boolean;
}

export type ParseImportResult = { help: true } | { help: false; options: ImportCliOptions };

const VALUE_FLAGS = new Set([
  '--source-mongo',
  '--source-db',
  '--source-dir',
  '--target-mongo',
  '--target-db',
]);

function nonEmptyEnv(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function assertMongoUri(uri: string, label: string): void {
  const trimmed = uri.trim();
  if (!trimmed.startsWith('mongodb://') && !trimmed.startsWith('mongodb+srv://')) {
    throw new CliError(`${label} must start with "mongodb://" or "mongodb+srv://"`);
  }
}

export function parseImportArgs(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): ParseImportResult {
  let sourceMongoUri: string | undefined;
  let sourceDb: string | undefined;
  let sourceDir: string | undefined;
  let targetMongoUri: string | undefined;
  let targetDb: string | undefined;
  let dryRun = false;
  let json = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }

    let flagName = arg;
    let inlineValue: string | undefined;
    if (arg.startsWith('--')) {
      const equalsIndex = arg.indexOf('=');
      if (equalsIndex > 0) {
        flagName = arg.slice(0, equalsIndex);
        inlineValue = arg.slice(equalsIndex + 1);
      }
    }

    if (VALUE_FLAGS.has(flagName)) {
      let value = inlineValue;
      if (value === undefined) {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new CliError(`${flagName} requires a value`);
        }
        value = next;
        index += 1;
      }
      const trimmed = value.trim();
      if (!trimmed) {
        throw new CliError(`${flagName} requires a non-empty value`);
      }
      switch (flagName) {
        case '--source-mongo':
          sourceMongoUri = trimmed;
          break;
        case '--source-db':
          sourceDb = trimmed;
          break;
        case '--source-dir':
          sourceDir = trimmed;
          break;
        case '--target-mongo':
          targetMongoUri = trimmed;
          break;
        case '--target-db':
          targetDb = trimmed;
          break;
        default:
          break;
      }
      continue;
    }

    if (arg.startsWith('-')) {
      throw new CliError(`Unknown option: ${flagName}`);
    }
    throw new CliError(`Unexpected argument: ${arg}`);
  }

  if (help) {
    return { help: true };
  }

  const resolvedSourceMongo = sourceMongoUri ?? nonEmptyEnv(env.SOURCE_MONGODB_URI);
  const resolvedSourceDb = sourceDb ?? nonEmptyEnv(env.SOURCE_MONGODB_DB);
  const resolvedSourceDir = sourceDir ?? nonEmptyEnv(env.SOURCE_JSON_DIR);
  const resolvedTargetMongo =
    targetMongoUri ?? nonEmptyEnv(env.TARGET_MONGODB_URI) ?? nonEmptyEnv(env.MONGODB_URI);
  const resolvedTargetDb = targetDb ?? nonEmptyEnv(env.TARGET_MONGODB_DB);

  if (!resolvedSourceMongo && !resolvedSourceDir) {
    throw new CliError('Provide at least one source: --source-mongo or --source-dir');
  }
  if (!resolvedTargetMongo) {
    throw new CliError(
      'Missing target MongoDB URI: pass --target-mongo or set TARGET_MONGODB_URI/MONGODB_URI',
    );
  }
  assertMongoUri(resolvedTargetMongo, 'Target MongoDB URI');
  if (resolvedSourceMongo) {
    assertMongoUri(resolvedSourceMongo, 'Source MongoDB URI');
  }

  return {
    help: false,
    options: {
      sourceMongoUri: resolvedSourceMongo,
      sourceDb: resolvedSourceDb,
      sourceDir: resolvedSourceDir,
      targetMongoUri: resolvedTargetMongo,
      targetDb: resolvedTargetDb,
      dryRun,
      json,
    },
  };
}

export function redactMongoUri(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const url = new URL(trimmed);
    const credentials = url.username || url.password ? '***:***@' : '';
    const port = url.port ? `:${url.port}` : '';
    const path = url.pathname && url.pathname !== '/' ? url.pathname : '';
    return `${url.protocol}//${credentials}${url.hostname}${port}${path}`;
  } catch {
    return trimmed.replace(/^(mongodb(?:\+srv)?:\/\/)[^/@]*@/, '$1***:***@').replace(/\?.*$/, '');
  }
}

export function redactText(text: string): string {
  return text.replace(/mongodb(?:\+srv)?:\/\/[^\s"'`]+/g, (match) => redactMongoUri(match));
}

function formatReasons(reasons: Record<string, number>): string {
  const entries = Object.entries(reasons).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    return '-';
  }
  return entries.map(([reason, count]) => `${reason}=${count}`).join(', ');
}

export function formatSummary(summary: ImportSummary): string {
  const lines: string[] = [];
  lines.push(
    summary.dryRun
      ? 'DRY RUN: no database writes performed; Inserted/Updated are would-insert/would-update counts.'
      : 'LIVE RUN: writes applied to the target database.',
  );
  lines.push('');

  const headers = ['Source', 'Scanned', 'Inserted', 'Updated', 'Skipped', 'Invalid', 'Reasons'];
  const rows = summary.sources.map((source) => [
    source.source,
    String(source.scanned),
    String(source.inserted),
    String(source.updated),
    String(source.skipped),
    String(source.invalid),
    formatReasons(source.reasons),
  ]);
  const widths = headers.map((header, column) => {
    let width = header.length;
    for (const row of rows) {
      const cell = row[column] ?? '';
      if (cell.length > width) {
        width = cell.length;
      }
    }
    return width;
  });
  const renderRow = (cells: readonly string[]): string =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? cell.length))
      .join('  ')
      .trimEnd();
  lines.push(renderRow(headers));
  lines.push(widths.map((width) => '-'.repeat(width)).join('  '));
  for (const row of rows) {
    lines.push(renderRow(row));
  }
  return lines.join('\n');
}

export function formatHelp(): string {
  return [
    'Usage: npm run import:legacy -- [options] (run npm run build first)',
    '',
    'Idempotent import from the old Schweppes bot into the Frezz MongoDB collections.',
    'Run twice safely: records are upserted by legacyId or deterministic unique keys.',
    '',
    'Sources:',
    '  --source-mongo <uri>   Legacy MongoDB URI (env: SOURCE_MONGODB_URI)',
    '  --source-db <name>     Legacy MongoDB database override (env: SOURCE_MONGODB_DB)',
    '  --source-dir <dir>     Directory containing legacy JSON files (env: SOURCE_JSON_DIR)',
    '                         Files: whitelist.json, teleportLocations.json,',
    '                         adminActivity.json, stats.json, bannedWords.json',
    '',
    'Target:',
    '  --target-mongo <uri>   Target MongoDB URI (env: TARGET_MONGODB_URI or MONGODB_URI)',
    '  --target-db <name>     Target database override (env: TARGET_MONGODB_DB)',
    '',
    'Options:',
    '  --dry-run              Read-only: print would-insert/would-update counts, write nothing',
    '  --json                 Print the summary as JSON instead of a table',
    '  -h, --help             Show this help',
    '',
    'Notes:',
    '  bannedWords.json has no target model yet; it is counted as skipped/unmapped.',
    '  Mongo URIs are never printed with credentials.',
  ].join('\n');
}

export interface CliIo {
  stdout(message: string): void;
  stderr(message: string): void;
}

export async function runCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo = {
    stdout: (message) => {
      process.stdout.write(message);
    },
    stderr: (message) => {
      process.stderr.write(message);
    },
  },
): Promise<number> {
  let parsed: ParseImportResult;
  try {
    parsed = parseImportArgs(argv, env);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${redactText(message)}\n`);
    return 2;
  }
  if (parsed.help) {
    io.stdout(`${formatHelp()}\n`);
    return 0;
  }

  const options = parsed.options;
  let source: CliImportSource | undefined;
  let targetConnection: Connection | undefined;
  try {
    source = await createImportSource({
      mongoUri: options.sourceMongoUri,
      dbName: options.sourceDb,
      jsonDir: options.sourceDir,
    });
    targetConnection = await connectMongo(
      options.targetMongoUri,
      options.targetDb,
      targetConnectionOptions(options.dryRun),
    );
    const target = await createMongoTarget(targetConnection, { dryRun: options.dryRun });
    const summary = await runImport(source, target, {
      dryRun: options.dryRun,
      includeMongo: Boolean(options.sourceMongoUri),
      includeJson: Boolean(options.sourceDir),
      now: new Date(),
    });
    io.stdout(
      options.json ? `${JSON.stringify(summary, null, 2)}\n` : `${formatSummary(summary)}\n`,
    );
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${redactText(message)}\n`);
    return 1;
  } finally {
    if (source) {
      await source.close();
    }
    if (targetConnection) {
      await targetConnection.close();
    }
  }
}
