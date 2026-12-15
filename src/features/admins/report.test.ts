import { describe, expect, it } from 'vitest';
import {
  AdminFeatureError,
  AdminPlaytimeReporter,
  AdminService,
  aggregatePlaytime,
  utcDateKey,
} from './index.js';
import {
  createInMemoryAdminActivityStore,
  createInMemoryAdminRosterStore,
} from './fixtures/in-memory-stores.js';
import type { AdminActivityRecord, AdminManagerPort } from './types.js';

const ADMIN_A = '8DB047B901A3A6D0';
const ADMIN_B = 'A1B2C3D4E5F60718';
const DISCORD_A = '100000000000000001';

function record(
  overrides: Partial<AdminActivityRecord> &
    Pick<AdminActivityRecord, 'playFabId' | 'serverId' | 'date'>,
): AdminActivityRecord {
  return {
    adminName: 'Admin',
    startedAt: new Date(`${overrides.date}T10:00:00Z`),
    endedAt: new Date(`${overrides.date}T11:00:00Z`),
    durationSeconds: 3600,
    ...overrides,
  };
}

describe('aggregatePlaytime', () => {
  it('aggregates per admin, per server, and overall totals in seconds/minutes/hours', () => {
    const records: AdminActivityRecord[] = [
      record({
        playFabId: ADMIN_A,
        adminName: 'ModA',
        serverId: 'eu_1',
        date: '2026-01-01',
        durationSeconds: 600,
      }),
      record({
        playFabId: ADMIN_A,
        adminName: 'ModA',
        serverId: 'eu_1',
        date: '2026-01-02',
        durationSeconds: 1200,
      }),
      record({
        playFabId: ADMIN_A,
        adminName: 'ModA',
        serverId: 'na_1',
        date: '2026-01-02',
        durationSeconds: 300,
      }),
      record({
        playFabId: ADMIN_B,
        adminName: 'ModB',
        serverId: 'eu_1',
        date: '2026-01-01',
        durationSeconds: 1800,
      }),
      record({
        playFabId: ADMIN_A,
        adminName: 'ModA',
        serverId: 'eu_1',
        date: '2025-12-31',
        durationSeconds: 999,
      }),
    ];
    const report = aggregatePlaytime(records, {
      fromDate: '2026-01-01',
      toDate: '2026-01-02',
      roster: [
        {
          playFabId: ADMIN_A,
          serverId: 'eu_1',
          adminName: 'ModA',
          discordId: DISCORD_A,
          discordUsername: 'mod_a',
          addedAt: new Date('2025-12-01T00:00:00Z'),
          updatedAt: new Date('2025-12-02T00:00:00Z'),
        },
      ],
    });

    expect(report.totalSeconds).toBe(3900);
    expect(report.totalMinutes).toBe(65);
    expect(report.totalHours).toBe(1.08);
    expect(report.admins).toHaveLength(2);
    expect(report.admins[0]).toMatchObject({
      playFabId: ADMIN_A,
      adminName: 'ModA',
      discordId: DISCORD_A,
      discordUsername: 'mod_a',
      totalSeconds: 2100,
      totalMinutes: 35,
      totalHours: 0.58,
    });
    expect(report.admins[0]?.perServer).toEqual([
      { serverId: 'eu_1', totalSeconds: 1800, totalMinutes: 30, totalHours: 0.5 },
      { serverId: 'na_1', totalSeconds: 300, totalMinutes: 5, totalHours: 0.08 },
    ]);
    expect(report.admins[1]).toMatchObject({
      playFabId: ADMIN_B,
      adminName: 'ModB',
      totalSeconds: 1800,
    });
    expect(report.byServer).toEqual([
      { serverId: 'eu_1', totalSeconds: 3600, totalMinutes: 60, totalHours: 1 },
      { serverId: 'na_1', totalSeconds: 300, totalMinutes: 5, totalHours: 0.08 },
    ]);
  });

  it('counts open sessions up to now within their UTC day', () => {
    const report = aggregatePlaytime(
      [
        {
          playFabId: ADMIN_A,
          adminName: 'ModA',
          serverId: 'eu_1',
          date: '2026-01-01',
          startedAt: new Date('2026-01-01T10:00:00Z'),
          durationSeconds: 0,
        },
      ],
      {
        fromDate: '2026-01-01',
        toDate: '2026-01-01',
        now: new Date('2026-01-01T10:45:00Z'),
      },
    );
    expect(report.totalSeconds).toBe(2700);
    expect(report.admins[0]?.totalMinutes).toBe(45);
  });

  it('filters by server and rejects invalid date ranges', () => {
    const records = [
      record({ playFabId: ADMIN_A, serverId: 'eu_1', date: '2026-01-01', durationSeconds: 600 }),
      record({ playFabId: ADMIN_B, serverId: 'na_1', date: '2026-01-01', durationSeconds: 900 }),
    ];
    const filtered = aggregatePlaytime(records, {
      fromDate: '2026-01-01',
      toDate: '2026-01-01',
      serverId: 'na_1',
    });
    expect(filtered.admins.map((a) => a.playFabId)).toEqual([ADMIN_B]);
    expect(filtered.totalSeconds).toBe(900);

    expect(() =>
      aggregatePlaytime(records, { fromDate: '2026-01-02', toDate: '2026-01-01' }),
    ).toThrow(AdminFeatureError);
  });

  it('default AdminPlaytimeReporter rolls over a persisted open session across multiple midnights', async () => {
    const activityStore = createInMemoryAdminActivityStore([
      {
        playFabId: ADMIN_A,
        adminName: 'ModA',
        serverId: 'eu_1',
        date: '2026-01-01',
        startedAt: new Date('2026-01-01T10:00:00Z'),
        durationSeconds: 0,
      },
    ]);
    const now = new Date('2026-01-03T12:00:00Z');
    const reporter = new AdminPlaytimeReporter({
      activityStore,
      rosterStore: createInMemoryAdminRosterStore(),
      now: () => now,
    });
    const report = await reporter.getPlaytimeReport({
      fromDate: '2026-01-01',
      toDate: '2026-01-03',
      serverId: 'eu_1',
      now,
    });

    // Jan 1 10:00Z -> Jan 3 12:00Z is 50 hours, split across three UTC day buckets.
    expect(report.totalSeconds).toBe(180000);
    expect(report.totalHours).toBe(50);
    expect(report.admins[0]?.totalSeconds).toBe(180000);
    const rows = await activityStore.findActivityInRange('2026-01-01', '2026-01-03', 'eu_1');
    expect(rows.map((row) => [row.date, row.durationSeconds, row.endedAt !== undefined])).toEqual([
      ['2026-01-01', 50400, true],
      ['2026-01-02', 86400, true],
      ['2026-01-03', 0, false],
    ]);
  });

  it('report service rolls over live midnight sessions before aggregating', async () => {
    const activityStore = createInMemoryAdminActivityStore();
    const rosterStore = createInMemoryAdminRosterStore();
    let now = new Date('2026-01-01T23:50:00Z');
    const manager: AdminManagerPort = {
      send: () => Promise.resolve(''),
      getServer: () => undefined,
      getAllServers: () => [],
      setLiveAdmin: () => false,
      isLiveAdmin: () => false,
    };
    const service = new AdminService({
      manager,
      activityStore,
      rosterStore,
      now: () => now,
    });
    await service.activity.startSession({
      serverId: 'eu_1',
      playFabId: ADMIN_A,
      adminName: 'ModA',
      startedAt: now,
    });
    now = new Date('2026-01-02T00:20:00Z');
    const report = await service.getPlaytimeReport({
      fromDate: '2026-01-01',
      toDate: '2026-01-02',
      serverId: 'eu_1',
      now,
    });
    expect(utcDateKey(now)).toBe('2026-01-02');
    expect(report.totalSeconds).toBe(1800);
    expect(report.admins[0]?.totalSeconds).toBe(1800);
    const open = await activityStore.findOpenActivity();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ date: '2026-01-02', durationSeconds: 0 });
  });
});
