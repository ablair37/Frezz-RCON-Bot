import type {
  AdminAuditBucket,
  AdminAuditDimension,
  AdminAuditQuery,
  AdminAuditResult,
  AdminIdentityService,
} from '../identity/index.js';

export interface StatsRow {
  key: string;
  label: string;
  count: number;
}
export interface StatsDataset {
  dimension: AdminAuditDimension;
  command: string;
  total: number;
  rows: StatsRow[];
  chartRows: StatsRow[];
  query: AdminAuditQuery;
}
export class StatsInputError extends Error {}

export function normalizeStatsCommand(value: string): string {
  const command = value.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(command))
    throw new StatsInputError('Use an exact command name or all.');
  return command;
}
export function buildStatsDataset(
  result: AdminAuditResult,
  query: AdminAuditQuery,
  commandInput: string,
  dimension: AdminAuditDimension,
): StatsDataset {
  const command = normalizeStatsCommand(commandInput);
  if (!['admin', 'server', 'command', 'date'].includes(dimension))
    throw new StatsInputError('Invalid chart grouping.');
  const rows = new Map<string, StatsRow>();
  let total = 0;
  for (const bucket of result.buckets) {
    if (!Number.isSafeInteger(bucket.count) || bucket.count < 0)
      throw new Error('Invalid audit count');
    if (command !== 'all' && bucket.command?.trim().toLowerCase() !== command) continue;
    const key = keyFor(bucket, dimension);
    const label =
      dimension === 'admin'
        ? (result.identities[key]?.displayName ?? bucket.adminName ?? key)
        : key;
    const current = rows.get(key);
    if (current) current.count += bucket.count;
    else rows.set(key, { key, label, count: bucket.count });
    total += bucket.count;
    if (!Number.isSafeInteger(total)) throw new Error('Audit total exceeds supported range');
  }
  const sorted = [...rows.values()].sort((a, b) =>
    dimension === 'date' ? compare(a.key, b.key) : b.count - a.count || compare(a.key, b.key),
  );
  const chartRows =
    sorted.length <= 20
      ? sorted.map((row) => ({ ...row }))
      : [
          ...sorted.slice(0, 19).map((row) => ({ ...row })),
          {
            key: '__remaining__',
            label: `Remaining ${sorted.length - 19} groups`,
            count: sorted.slice(19).reduce((sum, row) => sum + row.count, 0),
          },
        ];
  return { dimension, command, total, rows: sorted, chartRows, query: { ...query } };
}
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
function keyFor(bucket: AdminAuditBucket, dimension: AdminAuditDimension): string {
  const key = dimension === 'server' ? bucket.serverId : bucket[dimension];
  if (!key) throw new Error('Audit aggregation omitted a required dimension');
  return key;
}

/** All dimensions remain available until exact command filtering is complete. */
export async function queryStats(
  service: Pick<AdminIdentityService, 'aggregateAdminAudit'>,
  query: AdminAuditQuery,
  command: string,
  dimension: AdminAuditDimension,
): Promise<StatsDataset> {
  const result = await service.aggregateAdminAudit({
    ...query,
    groupBy: ['admin', 'server', 'command', 'date'],
  });
  return buildStatsDataset(result, query, command, dimension);
}
