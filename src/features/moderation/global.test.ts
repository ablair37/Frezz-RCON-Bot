import { describe, expect, it, vi } from 'vitest';
import {
  GlobalPunishmentService,
  activeUntilFromRow,
  buildServerCommand,
  formatGlobalResult,
  isPunishmentFailureResponse,
  isPunishmentSuccessResponse,
  outlasts,
  type ActivePunishmentLookup,
  type GlobalPunishmentConfig,
  type GlobalPunishmentRecorder,
  type GlobalServerManagerLike,
} from './global.js';
import type { RecordPunishmentInput } from './types.js';

const PLAYER = 'aabbccddeeff0011';
const ID = PLAYER.toUpperCase();
const NOW = Date.parse('2026-12-15T12:00:00Z');
const OK = 'Command processed successfully';
const ADMIN = { source: 'discord' as const, discordId: '123456789012345678', name: 'Mod' };

const config: GlobalPunishmentConfig = {
  servers: [
    { id: 'eu1', name: 'EU 1' },
    { id: 'eu2', name: 'EU 2' },
    { id: 'na1', name: 'NA 1', ignoreGlobalPunishments: true },
    { id: 'na2', name: 'NA 2' },
  ],
  syncServerPunishments: true,
  globalPunishments: { perServerTimeoutMs: 50, maxConcurrency: 2 },
};

function setup(
  opts: {
    reply?: (serverId: string, command: string) => Promise<string>;
    disconnected?: string[];
    activeLookup?: ActivePunishmentLookup;
    recordFails?: boolean;
    cfg?: GlobalPunishmentConfig;
  } = {},
) {
  const sent: { serverId: string; command: string }[] = [];
  const records: RecordPunishmentInput[] = [];
  const echoes: unknown[] = [];
  const manager: GlobalServerManagerLike = {
    send: (serverId, command) => {
      sent.push({ serverId, command });
      return opts.reply ? opts.reply(serverId, command) : Promise.resolve(OK);
    },
    getServerState: (serverId) => ({ connected: !(opts.disconnected ?? []).includes(serverId) }),
  };
  const recorder: GlobalPunishmentRecorder = {
    recordPunishment: (input) => {
      if (opts.recordFails) return Promise.reject(new Error('db down'));
      records.push(input);
      return Promise.resolve({
        duplicate: false,
        adminActionRecorded: true,
        punishment: {} as never,
      });
    },
    registerExpectedEcho: (input) => {
      echoes.push(input);
    },
  };
  const service = new GlobalPunishmentService({
    config: opts.cfg ?? config,
    manager,
    recorder,
    ...(opts.activeLookup ? { activeLookup: opts.activeLookup } : {}),
    now: () => NOW,
  });
  return { service, sent, records, echoes };
}

describe('GlobalPunishmentService.apply', () => {
  it('bans on every eligible server, skips ignoring ones, and records one GLOBAL row', async () => {
    const t = setup();
    const result = await t.service.apply({
      type: 'globalban',
      playFabId: PLAYER,
      durationMinutes: 1440,
      reason: 'cheating\nfor real',
      admin: ADMIN,
    });
    expect(t.sent.map((s) => s.serverId).sort()).toEqual(['eu1', 'eu2', 'na2']);
    expect(t.sent[0]?.command).toBe(`ban ${ID} 1440 cheating for real`);
    expect(result).toMatchObject({ succeeded: 3, failed: 0, skipped: 1, recorded: true });
    expect(result.results.find((r) => r.serverId === 'na1')).toMatchObject({
      outcome: 'skipped',
      skipReason: 'ignores_global',
    });
    expect(t.records).toHaveLength(1);
    expect(t.records[0]).toMatchObject({
      playerId: ID,
      serverId: 'GLOBAL',
      type: 'globalban',
      durationMinutes: 1440,
      reason: 'cheating for real',
    });
    expect(t.echoes).toHaveLength(3);
  });

  it('reports each server separately: failures, timeouts and disconnected servers', async () => {
    const t = setup({
      disconnected: ['na2'],
      reply: (serverId) =>
        serverId === 'eu1'
          ? Promise.resolve('Player not found')
          : new Promise<string>(() => undefined), // eu2 never answers
    });
    const result = await t.service.apply({
      type: 'globalmute',
      playFabId: PLAYER,
      durationMinutes: 0,
      admin: ADMIN,
    });
    const byId = Object.fromEntries(result.results.map((r) => [r.serverId, r]));
    expect(byId.eu1).toMatchObject({ outcome: 'failed', detail: 'Player not found' });
    expect(byId.eu2).toMatchObject({ outcome: 'timeout' });
    expect(byId.na2).toMatchObject({ outcome: 'skipped', skipReason: 'disconnected' });
    expect(result).toMatchObject({ succeeded: 0, failed: 2, skipped: 2, recorded: false });
    expect(t.records).toEqual([]);
  });

  it('runs servers in parallel up to maxConcurrency', async () => {
    let active = 0;
    let peak = 0;
    const t = setup({
      cfg: {
        ...config,
        servers: config.servers.map((s) => ({ ...s, ignoreGlobalPunishments: false })),
      },
      reply: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return OK;
      },
    });
    await t.service.apply({ type: 'globalunban', playFabId: PLAYER, admin: ADMIN });
    expect(peak).toBe(2);
    expect(t.sent).toHaveLength(4);
    expect(t.sent[0]?.command).toBe(`unban ${ID}`);
  });

  it('never replaces a longer ban that is already active, and never lifts one first', async () => {
    const lookup: ActivePunishmentLookup = {
      activeUntil: (_id, serverId) =>
        Promise.resolve(
          serverId === 'eu1' ? 'permanent' : serverId === 'eu2' ? new Date(NOW + 60_000) : null,
        ),
    };
    const t = setup({ activeLookup: lookup });
    const result = await t.service.apply({
      type: 'globalban',
      playFabId: PLAYER,
      durationMinutes: 60,
      admin: ADMIN,
    });
    expect(result.results.find((r) => r.serverId === 'eu1')).toMatchObject({
      outcome: 'skipped',
      skipReason: 'longer_existing',
    });
    expect(t.sent.map((s) => s.serverId).sort()).toEqual(['eu2', 'na2']);
    expect(t.sent.every((s) => s.command.startsWith('ban '))).toBe(true);
  });

  it('isolates a throwing lookup or send to its own server', async () => {
    const lookup: ActivePunishmentLookup = {
      activeUntil: (_id, serverId) =>
        serverId === 'eu1' ? Promise.reject(new Error('db down')) : Promise.resolve(null),
    };
    const t = setup({
      activeLookup: lookup,
      reply: (serverId) =>
        serverId === 'eu2'
          ? Promise.reject(new Error('Server "eu2" is not started'))
          : Promise.resolve(OK),
    });
    const result = await t.service.apply({
      type: 'globalban',
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    const byId = Object.fromEntries(result.results.map((r) => [r.serverId, r]));
    expect(byId.eu1).toMatchObject({ outcome: 'failed', detail: 'db down' });
    expect(byId.eu2).toMatchObject({ outcome: 'failed' });
    expect(byId.na2).toMatchObject({ outcome: 'ok' });
    expect(result.recorded).toBe(true);
  });

  it('rejects bad durations and ids before sending anything', async () => {
    const t = setup();
    await expect(
      t.service.apply({ type: 'globalban', playFabId: PLAYER, durationMinutes: -1, admin: ADMIN }),
    ).rejects.toThrow(RangeError);
    await expect(
      t.service.apply({ type: 'globalban', playFabId: 'nope', durationMinutes: 1, admin: ADMIN }),
    ).rejects.toThrow();
    expect(t.sent).toEqual([]);
  });

  it('rejects a missing ban/mute duration instead of sending a permanent one', async () => {
    const t = setup();
    await expect(
      t.service.apply({ type: 'globalban', playFabId: PLAYER, admin: ADMIN }),
    ).rejects.toThrow(/durationMinutes/);
    await expect(
      t.service.apply({ type: 'globalmute', playFabId: PLAYER, admin: ADMIN }),
    ).rejects.toThrow(/durationMinutes/);
    await expect(
      t.service.syncFromServer({
        sourceServerId: 'eu1',
        action: 'ban',
        playFabId: PLAYER,
        admin: ADMIN,
      }),
    ).rejects.toThrow(/durationMinutes/);
    expect(t.sent).toEqual([]);
    expect(t.echoes).toEqual([]);
  });

  it('validates the admin identity before any RCON fan-out', async () => {
    const t = setup();
    for (const admin of [
      { source: 'discord' as const },
      { source: 'ingame' as const, name: 'x' },
      {},
    ]) {
      await expect(
        t.service.apply({ type: 'globalban', playFabId: PLAYER, durationMinutes: 5, admin }),
      ).rejects.toThrow();
      await expect(
        t.service.syncFromServer({
          sourceServerId: 'eu1',
          action: 'ban',
          playFabId: PLAYER,
          durationMinutes: 5,
          admin,
        }),
      ).rejects.toThrow();
    }
    expect(t.sent).toEqual([]);
    expect(t.records).toEqual([]);
  });

  it('does not overwrite an active punishment of unknown length, and does not call it permanent', async () => {
    const lookup: ActivePunishmentLookup = {
      activeUntil: (_id, serverId) => Promise.resolve(serverId === 'eu1' ? 'unknown' : null),
    };
    const t = setup({ activeLookup: lookup });
    const result = await t.service.apply({
      type: 'globalban',
      playFabId: PLAYER,
      durationMinutes: 60,
      admin: ADMIN,
    });
    expect(result.results.find((r) => r.serverId === 'eu1')).toMatchObject({
      outcome: 'skipped',
      skipReason: 'unknown_existing',
    });
    expect(t.sent.map((s) => s.serverId).sort()).toEqual(['eu2', 'na2']);
  });

  it('treats empty, rejected and unconfirmed replies as failures and records nothing', async () => {
    const replies: Record<string, string> = {
      eu1: '',
      eu2: 'Could not ban player',
      na2: 'Player banned', // no explicit "processed successfully" confirmation
    };
    const t = setup({ reply: (serverId) => Promise.resolve(replies[serverId] ?? OK) });
    const result = await t.service.apply({
      type: 'globalban',
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    expect(result.results.filter((r) => r.outcome === 'failed').map((r) => r.serverId)).toEqual([
      'eu1',
      'eu2',
      'na2',
    ]);
    expect(result).toMatchObject({ succeeded: 0, failed: 3, recorded: false });
    expect(t.records).toEqual([]);
  });

  it('reports applied-but-not-recorded', async () => {
    const t = setup({ recordFails: true });
    const result = await t.service.apply({
      type: 'globalban',
      playFabId: PLAYER,
      durationMinutes: 5,
      admin: ADMIN,
    });
    expect(result).toMatchObject({ succeeded: 3, recorded: false });
    expect(formatGlobalResult(result)).toMatch(/could not be written/);
  });
});

describe('GlobalPunishmentService.syncFromServer', () => {
  it('copies a local ban to the other servers without recording again', async () => {
    const t = setup();
    const result = await t.service.syncFromServer({
      sourceServerId: 'eu1',
      action: 'ban',
      playFabId: PLAYER,
      durationMinutes: 30,
      reason: 'spam',
      admin: { source: 'ingame', playFabId: '0123456789ABCDEF', name: 'Admin' },
    });
    expect(t.sent.map((s) => s.serverId).sort()).toEqual(['eu2', 'na2']);
    expect(result?.results.find((r) => r.serverId === 'eu1')).toMatchObject({
      skipReason: 'source_server',
    });
    expect(t.records).toEqual([]);
    expect(t.echoes).toHaveLength(2);
  });

  it('does nothing when syncServerPunishments is off', async () => {
    const t = setup({ cfg: { ...config, syncServerPunishments: false } });
    expect(
      await t.service.syncFromServer({
        sourceServerId: 'eu1',
        action: 'mute',
        playFabId: PLAYER,
        durationMinutes: 5,
        admin: ADMIN,
      }),
    ).toBeNull();
    expect(t.sent).toEqual([]);
  });
});

describe('helpers', () => {
  it('builds server commands', () => {
    expect(buildServerCommand('ban', ID, 0, '')).toBe(`ban ${ID} 0`);
    expect(buildServerCommand('mute', ID, 10, 'ignored')).toBe(`mute ${ID} 10`);
    expect(buildServerCommand('unmute', ID, undefined, '')).toBe(`unmute ${ID}`);
  });

  it('reads RCON replies', () => {
    expect(isPunishmentSuccessResponse('Ban processed successfully')).toBe(true);
    expect(isPunishmentSuccessResponse('Command processed successfully\0')).toBe(true);
    for (const reply of [
      '',
      '   \0',
      'Player is already banned',
      'Unknown command',
      'Could not ban player',
      'Cannot ban player',
      'Not authorized',
      'Unauthorized to ban',
      'Command rejected',
      'Permission denied',
      'Error: processed successfully?',
      'Player banned',
    ]) {
      expect(isPunishmentSuccessResponse(reply), reply).toBe(false);
      expect(isPunishmentFailureResponse(reply), reply).toBe(true);
    }
  });

  it('compares punishment ends', () => {
    const later = new Date(NOW + 2000);
    const sooner = new Date(NOW + 1000);
    expect(outlasts(null, 'permanent')).toBe(false);
    expect(outlasts('permanent', later)).toBe(true);
    expect(outlasts('permanent', 'permanent')).toBe(false);
    expect(outlasts(later, sooner)).toBe(true);
    expect(outlasts(sooner, later)).toBe(false);
    expect(outlasts(later, 'permanent')).toBe(false);
    expect(outlasts('unknown', later)).toBe(true);
    expect(outlasts('unknown', 'permanent')).toBe(false);
  });

  it('works out what a newest row means', () => {
    const date = new Date(NOW - 30 * 60_000);
    expect(activeUntilFromRow(null, NOW)).toBeNull();
    expect(activeUntilFromRow({ type: 'unban', date }, NOW)).toBeNull();
    expect(activeUntilFromRow({ type: 'globalunmute', date }, NOW)).toBeNull();
    expect(activeUntilFromRow({ type: 'ban', date, durationMinutes: 0 }, NOW)).toBe('permanent');
    // #78: a missing duration is unknown, not permanent.
    expect(activeUntilFromRow({ type: 'globalban', date }, NOW)).toBe('unknown');
    expect(activeUntilFromRow({ type: 'mute', date, durationMinutes: 10 }, NOW)).toBeNull();
    expect(activeUntilFromRow({ type: 'mute', date, durationMinutes: 60 }, NOW)).toEqual(
      new Date(NOW + 30 * 60_000),
    );
  });

  it('formats a per-server report', () => {
    const text = formatGlobalResult({
      type: 'globalban',
      playFabId: ID,
      succeeded: 1,
      failed: 1,
      skipped: 1,
      recorded: true,
      results: [
        { serverId: 'a', serverName: 'A', outcome: 'ok' },
        { serverId: 'b', serverName: 'B', outcome: 'failed', detail: 'Unknown command' },
        { serverId: 'c', serverName: 'C', outcome: 'skipped', skipReason: 'ignores_global' },
      ],
    });
    expect(text).toContain('1 applied, 1 failed, 1 skipped');
    expect(text).toContain('- B: failed: Unknown command');
    expect(text).toContain('ignores global punishments');
    vi.restoreAllMocks();
  });
});
