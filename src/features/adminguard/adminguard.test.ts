import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { configSchema } from '../../config/index.js';
import type { ExpectedEchoInput } from '../moderation/index.js';
import type { PunishmentAction } from '../../rcon/index.js';
import {
  normalizePlayerId,
  type ServerAdminListDiffEvent,
  type ServerLiveState,
  type ServerManagerEvents,
  type ServerPunishmentEvent,
  type ServerStateChangeEvent,
} from '../../servers/index.js';
import {
  AdminGuard,
  buildRoleMentions,
  createGuardedEchoRegistrar,
  escapeDiscordText,
  formatAdminGuardAlert,
  type AdminGuardAlert,
  type AdminGuardConfig,
  type AdminGuardManager,
  type AdminGuardServerConfig,
  type AdminGuardTimers,
} from './index.js';

const ADMIN_1 = '1122334455667788';
const ADMIN_2 = '8877665544332211';
const ADMIN_3 = 'AABBCCDDEEFF0011';
const NON_ADMIN = '909275ECE8F12345';
const TARGET = '7443E1C34D59DDEC';
const ROLE_MOD = '100000000000000003';
const ROLE_SCOPED_OUT = '100000000000000004';
const ROLE_ALL = '100000000000000005';
const CHANNEL_AUDIT = '100000000000000021';
const CHANNEL_PUNISH = '100000000000000013';

type SendHandler = (command: string) => string | Promise<string>;

class FakeManager extends EventEmitter<ServerManagerEvents> {
  now = () => 0;
  refreshHandler: ((serverId: string) => void | Promise<void>) | undefined;
  readonly states = new Map<string, ServerLiveState>();
  readonly sent: { serverId: string; command: string }[] = [];
  private readonly handlers = new Map<string, SendHandler>();
  private readonly forcedLookups = new Map<string, boolean | null>();

  setServerState(
    serverId: string,
    options: {
      connected?: boolean;
      admins?: Iterable<string>;
      adminsKnown?: boolean;
      adminsRefreshedAt?: Date | null;
      lastConnectedAt?: Date | null;
    },
  ): void {
    const previous = this.states.get(serverId);
    const connected = options.connected ?? previous?.connected ?? true;
    const adminsKnown =
      options.adminsKnown ?? (connected ? (previous?.adminsKnown ?? true) : false);
    const admins = new Set([...(options.admins ?? previous?.admins ?? [])].map(normalizePlayerId));
    this.states.set(serverId, {
      serverId,
      serverName: previous?.serverName ?? serverId,
      connected,
      clientState: connected ? 'authenticated' : 'disconnected',
      map: null,
      gamemode: null,
      hostname: null,
      maxPlayers: null,
      matchState: null,
      rawMatchState: null,
      players: new Map(),
      admins,
      adminsKnown,
      adminsRefreshedAt:
        options.adminsRefreshedAt !== undefined
          ? options.adminsRefreshedAt
          : adminsKnown
            ? (previous?.adminsRefreshedAt ?? new Date(0))
            : null,
      lastConnectedAt:
        options.lastConnectedAt !== undefined
          ? options.lastConnectedAt
          : (previous?.lastConnectedAt ?? new Date(0)),
      lastDisconnectedAt: null,
      downSince: null,
      downAlertSent: false,
      subscribedChannels: new Set(),
    });
  }

  setLiveAdminLookup(serverId: string, value: boolean | null | undefined): void {
    if (value === undefined) {
      this.forcedLookups.delete(serverId);
    } else {
      this.forcedLookups.set(serverId, value);
    }
  }

  setSendHandler(serverId: string, handler: SendHandler): void {
    this.handlers.set(serverId, handler);
  }

  getServerState(serverId: string): ServerLiveState | undefined {
    return this.states.get(serverId);
  }

  async refreshServer(serverId: string): Promise<void> {
    if (this.refreshHandler) return this.refreshHandler(serverId);
    this.setServerState(serverId, { adminsRefreshedAt: new Date(this.now()) });
  }

  isLiveAdmin(serverId: string, playFabId: string): boolean | null {
    if (this.forcedLookups.has(serverId)) {
      return this.forcedLookups.get(serverId) ?? null;
    }
    const state = this.states.get(serverId);
    if (!state || !state.connected || !state.adminsKnown) {
      return null;
    }
    return state.admins.has(normalizePlayerId(playFabId));
  }

  async send(serverId: string, command: string): Promise<string> {
    this.sent.push({ serverId, command });
    const handler = this.handlers.get(serverId);
    if (handler) return await handler(command);
    return 'OK';
  }
}

function makeServer(
  overrides: Partial<AdminGuardServerConfig> & { id: string; name?: string } = { id: 'eu_1' },
): AdminGuardServerConfig {
  return {
    id: overrides.id,
    name: overrides.name ?? 'EU #1',
    adminListSaving: overrides.adminListSaving ?? true,
    ...(overrides.logChannels ? { logChannels: overrides.logChannels } : {}),
    ...(overrides.adminGuard ? { adminGuard: overrides.adminGuard } : {}),
  };
}

function makeConfig(
  servers: AdminGuardServerConfig[] = [makeServer({ id: 'eu_1' })],
  rollbackAdmins = false,
): AdminGuardConfig {
  return {
    adminListSaving: { rollbackAdmins },
    discord: {
      roles: [
        { ids: [ROLE_MOD], receiveMentions: true, servers: ['eu_1'] },
        { ids: [ROLE_SCOPED_OUT], receiveMentions: true, servers: ['na_1'] },
        { ids: [ROLE_ALL], receiveMentions: true },
      ],
    },
    servers,
  };
}

function makeDiff(payload: {
  serverId?: string;
  previous: Iterable<string>;
  added?: Iterable<string>;
  removed?: Iterable<string>;
  current?: Iterable<string>;
}): ServerAdminListDiffEvent {
  const previous = new Set([...payload.previous].map(normalizePlayerId));
  const added = [...(payload.added ?? [])].map(normalizePlayerId);
  const removed = [...(payload.removed ?? [])].map(normalizePlayerId);
  const current = payload.current
    ? new Set([...payload.current].map(normalizePlayerId))
    : new Set([...previous, ...added].filter((id) => !removed.includes(id)));
  return {
    serverId: payload.serverId ?? 'eu_1',
    serverName: 'EU #1',
    added,
    removed,
    current,
    previous,
  };
}

function makePunishment(payload: {
  serverId?: string;
  adminId: string;
  adminName?: string;
  action?: PunishmentAction;
  targetId?: string;
  durationMinutes?: number | null;
  reason?: string | null;
}): ServerPunishmentEvent {
  const action = payload.action ?? 'ban';
  const targetId = payload.targetId ?? TARGET;
  const verb =
    action === 'ban'
      ? 'banned'
      : action === 'unban'
        ? 'unbanned'
        : action === 'kick'
          ? 'kicked'
          : action === 'mute'
            ? 'muted'
            : 'unmuted';
  return {
    serverId: payload.serverId ?? 'eu_1',
    serverName: 'EU #1',
    event: {
      type: 'punishment',
      action,
      adminName: payload.adminName ?? 'Someone',
      adminId: payload.adminId,
      targetId,
      targetName: 'Target',
      durationMinutes: payload.durationMinutes ?? null,
      reason: payload.reason ?? null,
      raw: `Punishment: Admin ${payload.adminName ?? 'Someone'} (${payload.adminId}) ${verb} player ${targetId}`,
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 2; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

interface ManualTimers extends Required<AdminGuardTimers> {
  fireNextEarly(): void;
  advance(ms: number): void;
  pendingCount(): number;
}

function createManualTimers(startNow: number): ManualTimers {
  let now = startNow;
  let nextId = 1;
  const tasks = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId;
      nextId += 1;
      tasks.set(id, { at: now + ms, fn });
      return id as unknown as NodeJS.Timeout;
    },
    clearTimeout: (handle) => {
      tasks.delete(handle as unknown as number);
    },
    advance: (ms) => {
      const target = now + ms;
      for (;;) {
        let pickedId: number | undefined;
        let pickedAt = Number.POSITIVE_INFINITY;
        for (const [id, task] of tasks) {
          if (task.at <= target && task.at < pickedAt) {
            pickedId = id;
            pickedAt = task.at;
          }
        }
        if (pickedId === undefined) break;
        const task = tasks.get(pickedId);
        tasks.delete(pickedId);
        now = Math.max(now, pickedAt);
        task?.fn();
      }
      now = target;
    },
    pendingCount: () => tasks.size,
    fireNextEarly: () => {
      const next = [...tasks.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
      tasks.delete(next[0]);
      now = next[1].at - 2;
      next[1].fn();
    },
  };
}

function setup(
  options: {
    servers?: AdminGuardServerConfig[];
    rollbackAdmins?: boolean;
    managers?: FakeManager[];
    startNow?: number;
    pingRoleIds?: Readonly<Record<string, readonly string[]>>;
    pendingTtlMs?: number;
    unknownAdminListRetryMs?: number;
    unknownAdminListTimeoutMs?: number;
    alertSink?: (alert: AdminGuardAlert) => void | Promise<void>;
  } = {},
) {
  const manager = options.managers?.[0] ?? new FakeManager();
  const timers = createManualTimers(options.startNow ?? 1_000_000);
  manager.now = timers.now;
  const alerts: AdminGuardAlert[] = [];
  const config = makeConfig(
    options.servers ?? [
      {
        ...makeServer({ id: 'eu_1' }),
        logChannels: { audit: CHANNEL_AUDIT, punishments: CHANNEL_PUNISH },
      },
    ],
    options.rollbackAdmins ?? false,
  );
  const guard = new AdminGuard({
    config,
    manager: manager as unknown as AdminGuardManager,
    alertSink: (alert) => {
      alerts.push(alert);
      return options.alertSink?.(alert);
    },
    timers,
    ...(options.pingRoleIds ? { pingRoleIds: options.pingRoleIds } : {}),
    ...(options.pendingTtlMs !== undefined ? { pendingTtlMs: options.pendingTtlMs } : {}),
    ...(options.unknownAdminListRetryMs !== undefined
      ? { unknownAdminListRetryMs: options.unknownAdminListRetryMs }
      : {}),
    ...(options.unknownAdminListTimeoutMs !== undefined
      ? { unknownAdminListTimeoutMs: options.unknownAdminListTimeoutMs }
      : {}),
  });
  return {
    guard,
    manager,
    alerts,
    config,
    timers,
    advance: (ms: number) => {
      timers.advance(ms);
    },
    now: () => timers.now(),
  };
}

describe('AdminGuard deferred reconciliation', () => {
  it.each(['add', 'remove'] as const)(
    'preserves a direct approved %s after its reservation expires',
    async (action) => {
      const { guard, manager, advance } = setup({ rollbackAdmins: true });
      const baseline = action === 'add' ? [ADMIN_1] : [ADMIN_1, ADMIN_2];
      const approved = action === 'add' ? [ADMIN_1, ADMIN_2] : [ADMIN_1];
      manager.setServerState('eu_1', { admins: baseline });
      guard.start();
      guard.authorizeAdminChange('eu_1', { action, adminId: ADMIN_2 });
      // Mirrors a successful AdminService cache write without an adminListDiff.
      manager.setServerState('eu_1', { admins: approved });
      advance(120_000);
      manager.setServerState('eu_1', { admins: [...approved, NON_ADMIN] });
      manager.emit('adminListDiff', makeDiff({ previous: approved, added: [NON_ADMIN] }));
      await flush();
      advance(1000);
      manager.setServerState('eu_1', { admins: [...approved, ADMIN_3] });
      manager.emit('adminListDiff', makeDiff({ previous: approved, added: [ADMIN_3] }));
      await flush();
      advance(4001);
      await flush();
      expect(manager.sent.map((entry) => entry.command)).toEqual([
        `removeadmin ${NON_ADMIN}`,
        `removeadmin ${ADMIN_3}`,
      ]);
      guard.stop();
    },
  );
  async function pendingRecheck() {
    const context = setup({
      rollbackAdmins: true,
      unknownAdminListTimeoutMs: 500,
      servers: [makeServer({ id: 'eu_1' }), makeServer({ id: 'na_1' })],
    });
    const { guard, manager, advance } = context;
    manager.setServerState('eu_1', { admins: [ADMIN_1] });
    manager.setServerState('na_1', { admins: [ADMIN_1] });
    guard.start();
    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2] });
    manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1], added: [ADMIN_2] }));
    await flush();
    // The first rollback took effect. A new addition arrives inside the cooldown.
    advance(1000);
    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_3] });
    manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1], added: [ADMIN_3] }));
    await flush();
    return context;
  }

  it('reconciles an unchanged unauthorized list when the cooldown expires', async () => {
    const { guard, manager, advance, timers, alerts } = await pendingRecheck();
    expect(manager.sent).toHaveLength(1);
    expect(alerts.at(-1)?.rollback.skippedReason).toBe('rate_limited');
    expect(timers.pendingCount()).toBe(1);
    advance(3999);
    await flush();
    expect(manager.sent).toHaveLength(1);
    advance(2);
    await flush();
    expect(manager.sent).toEqual([
      { serverId: 'eu_1', command: `removeadmin ${ADMIN_2}` },
      { serverId: 'eu_1', command: `removeadmin ${ADMIN_3}` },
    ]);
    expect(alerts.at(-1)?.rollback.succeeded).toBe(true);
    expect(timers.pendingCount()).toBe(0);
    guard.stop();
  });

  it('silently reschedules an early timer without duplicate rate-limit alerts', async () => {
    const { guard, manager, alerts, timers, advance } = await pendingRecheck();
    const count = alerts.length;
    timers.fireNextEarly();
    await flush();
    expect(alerts).toHaveLength(count);
    expect(manager.sent).toHaveLength(1);
    advance(2);
    await flush();
    expect(manager.sent).toHaveLength(2);
    expect(alerts.filter((alert) => alert.rollback.skippedReason === 'rate_limited')).toHaveLength(
      1,
    );
    guard.stop();
  });

  it('coalesces changes and recomputes additions and removals from current state', async () => {
    const { guard, manager, advance, timers } = await pendingRecheck();
    // ADMIN_3 has already gone, but ADMIN_1 is now missing and NON_ADMIN was added.
    manager.setServerState('eu_1', { admins: [NON_ADMIN] });
    manager.emit(
      'adminListDiff',
      makeDiff({
        previous: [ADMIN_1, ADMIN_3],
        removed: [ADMIN_1, ADMIN_3],
        added: [NON_ADMIN],
      }),
    );
    await flush();
    expect(timers.pendingCount()).toBe(1);
    advance(4001);
    await flush();
    expect(manager.sent.slice(1)).toEqual([
      { serverId: 'eu_1', command: `removeadmin ${NON_ADMIN}` },
      { serverId: 'eu_1', command: `addadmin ${ADMIN_1}` },
    ]);
    guard.stop();
  });

  it.each(['corrected', 'baseline', 'approval'] as const)(
    'does not undo a %s state change during the cooldown',
    async (change) => {
      const { guard, manager, advance, timers } = await pendingRecheck();
      if (change === 'corrected') manager.setServerState('eu_1', { admins: [ADMIN_1] });
      if (change === 'baseline') guard.setExpectedAdminList('eu_1', [ADMIN_1, ADMIN_3]);
      if (change === 'approval')
        guard.authorizeAdminChange('eu_1', { action: 'add', adminId: ADMIN_3 });
      advance(4001);
      await flush();
      expect(manager.sent).toHaveLength(1);
      expect(timers.pendingCount()).toBe(0);
      if (change === 'approval')
        expect(guard.getExpectedAdminList('eu_1')?.has(ADMIN_3)).toBe(true);
      guard.stop();
    },
  );

  it.each([false, true])(
    'cancels reconciliation on stop (timer already fired: %s)',
    async (fired) => {
      const { guard, manager, advance, timers } = await pendingRecheck();
      if (fired) advance(4001);
      guard.stop();
      guard.start();
      advance(5000);
      await flush();
      expect(manager.sent).toHaveLength(1);
      expect(timers.pendingCount()).toBe(0);
      guard.stop();
    },
  );

  it.each([false, true])('recovers after reconnect (timer already fired: %s)', async (fired) => {
    const { guard, manager, advance, timers } = await pendingRecheck();
    if (fired) advance(4001);
    for (const connected of [false, true]) {
      manager.setServerState('eu_1', {
        connected,
        admins: [ADMIN_1, ADMIN_3],
        adminsKnown: connected,
      });
      const state = manager.getServerState('eu_1')!;
      manager.emit('stateChange', {
        serverId: 'eu_1',
        serverName: 'EU #1',
        connected,
        reconnected: connected,
        state,
      });
    }
    advance(5000);
    await flush();
    expect(manager.sent.at(-1)?.command).toBe(`removeadmin ${ADMIN_3}`);
    expect(manager.sent).toHaveLength(2);
    expect(timers.pendingCount()).toBe(0);
    guard.stop();
  });

  it('waits for a temporarily unknown admin list without using its cached IDs', async () => {
    const { guard, manager, advance, timers } = await pendingRecheck();
    manager.setServerState('eu_1', { adminsKnown: false });
    advance(4001);
    await flush();
    expect(manager.sent).toHaveLength(1);
    expect(timers.pendingCount()).toBe(1);
    manager.setServerState('eu_1', { adminsKnown: true });
    advance(250);
    await flush();
    expect(manager.sent.at(-1)?.command).toBe(`removeadmin ${ADMIN_3}`);
    expect(timers.pendingCount()).toBe(0);
    guard.stop();
  });

  it('bounds unknown-list retries', async () => {
    const { guard, manager, advance, timers } = await pendingRecheck();
    manager.setServerState('eu_1', { adminsKnown: false });
    advance(4001);
    await flush();
    advance(500);
    await flush();
    expect(timers.pendingCount()).toBe(0);
    manager.setServerState('eu_1', { adminsKnown: true });
    advance(5000);
    await flush();
    expect(manager.sent).toHaveLength(1);
    guard.stop();
  });

  it('reports a failed deferred rollback once without replaying it', async () => {
    const { guard, manager, advance, timers, alerts } = await pendingRecheck();
    manager.setSendHandler('eu_1', () => 'Unknown command');
    advance(4001);
    await flush();
    expect(manager.sent).toHaveLength(2);
    expect(alerts.at(-1)?.rollback).toMatchObject({ attempted: true, succeeded: false });
    advance(10000);
    await flush();
    expect(manager.sent).toHaveLength(2);
    expect(timers.pendingCount()).toBe(0);
    guard.stop();
  });

  it('keeps reconciliation and cooldowns isolated per server', async () => {
    const { guard, manager, advance, timers } = await pendingRecheck();
    manager.setServerState('na_1', { admins: [ADMIN_1, NON_ADMIN] });
    manager.emit(
      'adminListDiff',
      makeDiff({
        serverId: 'na_1',
        previous: [ADMIN_1],
        added: [NON_ADMIN],
      }),
    );
    await flush();
    expect(manager.sent.at(-1)).toEqual({ serverId: 'na_1', command: `removeadmin ${NON_ADMIN}` });
    expect(timers.pendingCount()).toBe(1);
    advance(4001);
    await flush();
    expect(manager.sent.at(-1)).toEqual({ serverId: 'eu_1', command: `removeadmin ${ADMIN_3}` });
    guard.stop();
  });

  it('reschedules if another rollback consumes the shared cooldown before the queued check', async () => {
    const { guard, manager, advance, timers } = await pendingRecheck();
    // Queue a punishment check before the timer callback runs. The approved baseline
    // matches now, so the punishment rollback can consume the next cooldown slot.
    guard.setExpectedAdminList('eu_1', [ADMIN_1, ADMIN_3]);
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN }));
    manager.setSendHandler('eu_1', () => {
      guard.setExpectedAdminList('eu_1', [ADMIN_1]);
      return 'OK';
    });
    advance(4001);
    await flush();
    expect(manager.sent.at(-1)?.command).toBe(`unban ${TARGET}`);
    expect(timers.pendingCount()).toBe(1);
    advance(4999);
    await flush();
    expect(manager.sent).toHaveLength(2);
    advance(2);
    await flush();
    expect(manager.sent.at(-1)?.command).toBe(`removeadmin ${ADMIN_3}`);
    expect(timers.pendingCount()).toBe(0);
    guard.stop();
  });
});

describe('AdminGuard', () => {
  it('detects an unauthorized admin addition and alerts with role pings and structured payload', async () => {
    const { guard, manager, alerts } = setup();
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1], added: [ADMIN_2], current: [ADMIN_1, ADMIN_2] }),
    );
    await flush();

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'unauthorized_admin_add',
      serverId: 'eu_1',
      serverName: 'EU #1',
      adminId: ADMIN_2,
      adminName: null,
      action: 'admin_add',
      targetId: null,
      pingRoleIds: [ROLE_MOD, ROLE_ALL],
      mentions: [`<@&${ROLE_MOD}>`, `<@&${ROLE_ALL}>`],
      channelId: CHANNEL_AUDIT,
      rollback: {
        enabled: false,
        attempted: false,
        succeeded: false,
        skippedReason: 'disabled',
        commands: [],
        errors: [],
      },
    });
    expect(alerts[0]?.timestamp).toBe(new Date(1_000_000).toISOString());
    expect(manager.sent).toEqual([]);
    guard.stop();
  });

  it('detects an unauthorized admin removal', async () => {
    const { guard, manager, alerts } = setup();
    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2], lastConnectedAt: new Date(0) });
    guard.start();

    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1, ADMIN_2], removed: [ADMIN_2], current: [ADMIN_1] }),
    );
    await flush();

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'unauthorized_admin_remove',
      adminId: ADMIN_2,
      action: 'admin_remove',
    });
    guard.stop();
  });

  it('excludes bot/approved admin additions and removals from alerts and updates expected state', async () => {
    const { guard, manager, alerts } = setup();
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    guard.authorizeAdminChange('eu_1', { action: 'add', adminId: ADMIN_2.toLowerCase() });
    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1], added: [ADMIN_2], current: [ADMIN_1, ADMIN_2] }),
    );
    await flush();

    expect(alerts).toEqual([]);
    expect([...(guard.getExpectedAdminList('eu_1') ?? [])].sort()).toEqual(
      [ADMIN_1, ADMIN_2].sort(),
    );

    guard.authorizeAdminChange('eu_1', { action: 'remove', adminId: ADMIN_1 });
    manager.setServerState('eu_1', { admins: [ADMIN_2], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1, ADMIN_2], removed: [ADMIN_1], current: [ADMIN_2] }),
    );
    await flush();

    expect(alerts).toEqual([]);
    expect([...(guard.getExpectedAdminList('eu_1') ?? [])]).toEqual([ADMIN_2]);
    expect(manager.sent).toEqual([]);
    guard.stop();
  });

  it('treats an expired pending bot mutation as unauthorized', async () => {
    const { guard, manager, alerts, advance } = setup({ pendingTtlMs: 1000 });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    guard.authorizeAdminChange('eu_1', { action: 'add', adminId: ADMIN_2 });
    advance(1500);
    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1], added: [ADMIN_2], current: [ADMIN_1, ADMIN_2] }),
    );
    await flush();

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'unauthorized_admin_add', adminId: ADMIN_2 });
    guard.stop();
  });

  it('rolls back an unauthorized admin addition via removeadmin and reports success', async () => {
    const { guard, manager, alerts } = setup({ rollbackAdmins: true });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1], added: [ADMIN_2], current: [ADMIN_1, ADMIN_2] }),
    );
    await flush();

    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: `removeadmin ${ADMIN_2}` }]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.rollback).toEqual({
      enabled: true,
      attempted: true,
      succeeded: true,
      skippedReason: null,
      commands: [`removeadmin ${ADMIN_2}`],
      errors: [],
    });
    expect([...(guard.getExpectedAdminList('eu_1') ?? [])]).toEqual([ADMIN_1]);
    guard.stop();
  });

  it('rolls back an unauthorized admin removal via addadmin', async () => {
    const { guard, manager, alerts } = setup({ rollbackAdmins: true });
    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2], lastConnectedAt: new Date(0) });
    guard.start();

    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1, ADMIN_2], removed: [ADMIN_2], current: [ADMIN_1] }),
    );
    await flush();

    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: `addadmin ${ADMIN_2}` }]);
    expect(alerts[0]?.rollback.succeeded).toBe(true);
    guard.stop();
  });

  it('reports rollback failures without crashing and keeps other servers working', async () => {
    const manager = new FakeManager();
    const eu = makeServer({
      id: 'eu_1',
      name: 'EU #1',
      adminGuard: { rollbackCooldownMs: 0 },
    });
    const na = makeServer({
      id: 'na_1',
      name: 'NA #1',
      adminGuard: { rollbackCooldownMs: 0 },
    });
    const alerts: AdminGuardAlert[] = [];
    const guard = new AdminGuard({
      config: makeConfig([eu, na], true),
      manager: manager as unknown as AdminGuardManager,
      alertSink: (alert) => {
        alerts.push(alert);
      },
      timers: { now: () => 1_000_000 },
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    manager.setServerState('na_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    manager.setSendHandler('eu_1', () => 'Unknown command: removeadmin');
    manager.setSendHandler('na_1', () => 'processed successfully');
    guard.start();

    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({
        serverId: 'eu_1',
        previous: [ADMIN_1],
        added: [ADMIN_2],
        current: [ADMIN_1, ADMIN_2],
      }),
    );
    manager.setServerState('na_1', { admins: [ADMIN_1, ADMIN_3], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({
        serverId: 'na_1',
        previous: [ADMIN_1],
        added: [ADMIN_3],
        current: [ADMIN_1, ADMIN_3],
      }),
    );
    await flush();

    expect(alerts).toHaveLength(2);
    const euAlert = alerts.find((alert) => alert.serverId === 'eu_1');
    const naAlert = alerts.find((alert) => alert.serverId === 'na_1');
    expect(euAlert?.rollback).toMatchObject({
      attempted: true,
      succeeded: false,
      errors: [expect.stringContaining('Unknown command')],
    });
    expect(naAlert?.rollback).toMatchObject({ attempted: true, succeeded: true, errors: [] });
    expect(manager.sent).toEqual([
      { serverId: 'eu_1', command: `removeadmin ${ADMIN_2}` },
      { serverId: 'na_1', command: `removeadmin ${ADMIN_3}` },
    ]);

    // A throwing RCON command is also reported, not thrown.
    manager.setSendHandler('eu_1', () => {
      throw new Error('socket closed');
    });
    guard.setExpectedAdminList('eu_1', [ADMIN_1]);
    manager.setServerState('eu_1', {
      admins: [ADMIN_1, ADMIN_2, ADMIN_3],
      lastConnectedAt: new Date(0),
    });
    manager.emit(
      'adminListDiff',
      makeDiff({
        serverId: 'eu_1',
        previous: [ADMIN_1, ADMIN_2],
        added: [ADMIN_3],
        current: [ADMIN_1, ADMIN_2, ADMIN_3],
      }),
    );
    await flush();
    const failure = alerts.at(-1);
    expect(failure?.serverId).toBe('eu_1');
    expect(failure?.rollback).toMatchObject({
      attempted: true,
      succeeded: false,
      errors: [expect.stringContaining('socket closed')],
    });
    guard.stop();
  });

  it('rate-limits rollback attempts per server', async () => {
    const { guard, manager, alerts, advance } = setup({
      rollbackAdmins: true,
      servers: [
        {
          ...makeServer({
            id: 'eu_1',
            adminGuard: { rollbackCooldownMs: 5000, punishmentGraceMs: 0 },
          }),
        },
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1], added: [ADMIN_2], current: [ADMIN_1, ADMIN_2] }),
    );
    await flush();
    expect(manager.sent).toHaveLength(1);

    advance(1000);
    manager.setServerState('eu_1', {
      admins: [ADMIN_1, ADMIN_2, ADMIN_3],
      lastConnectedAt: new Date(0),
    });
    manager.emit(
      'adminListDiff',
      makeDiff({
        previous: [ADMIN_1, ADMIN_2],
        added: [ADMIN_3],
        current: [ADMIN_1, ADMIN_2, ADMIN_3],
      }),
    );
    await flush();

    expect(manager.sent).toHaveLength(1);
    expect(alerts.at(-1)?.rollback).toMatchObject({
      attempted: false,
      succeeded: false,
      skippedReason: 'rate_limited',
    });
    guard.stop();
  });

  it('does not roll back on ambiguous live state or when disconnected', async () => {
    const { guard, manager, alerts } = setup({ rollbackAdmins: true });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    // Event says [ADMIN_1, ADMIN_2], but live state still shows [ADMIN_1] -> ambiguous.
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1], added: [ADMIN_2], current: [ADMIN_1, ADMIN_2] }),
    );
    await flush();
    expect(manager.sent).toEqual([]);
    expect(alerts[0]?.rollback).toMatchObject({
      attempted: false,
      skippedReason: 'ambiguous_state',
    });

    guard.setExpectedAdminList('eu_1', [ADMIN_1]);
    manager.setServerState('eu_1', { connected: false, admins: [ADMIN_1, ADMIN_2] });
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1], added: [ADMIN_2], current: [ADMIN_1, ADMIN_2] }),
    );
    await flush();
    expect(manager.sent).toEqual([]);
    expect(alerts.at(-1)?.rollback).toMatchObject({
      attempted: false,
      skippedReason: 'not_connected',
    });
    guard.stop();
  });

  it('detects non-admin punishments and ignores authorized, bot, and console actions', async () => {
    const { guard, manager, alerts } = setup({
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: { punishmentGraceMs: 0, punishmentDebounceMs: 0 },
        }),
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    // Authorized admin -> ignored.
    manager.emit('punishment', makePunishment({ adminId: ADMIN_1, adminName: 'Alice' }));
    // Console identity -> ignored by default.
    manager.emit('punishment', makePunishment({ adminId: 'RCON', adminName: 'RCON' }));
    // Bot-issued punishment -> ignored via pending note.
    guard.noteBotPunishment('eu_1', { action: 'ban', targetId: TARGET });
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, targetId: TARGET }));
    // Non-admin punishment -> alert.
    manager.emit(
      'punishment',
      makePunishment({
        adminId: NON_ADMIN,
        adminName: 'Evil (admin), *bold* @everyone',
        action: 'mute',
        targetId: TARGET,
        durationMinutes: 30,
        reason: 'bad @here',
      }),
    );
    await flush();

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'unauthorized_punishment',
      serverId: 'eu_1',
      serverName: 'EU #1',
      adminId: NON_ADMIN,
      adminName: 'Evil (admin), *bold* @everyone',
      action: 'mute',
      targetId: TARGET,
      durationMinutes: 30,
      reason: 'bad @here',
      pingRoleIds: [ROLE_MOD, ROLE_ALL],
    });
    guard.stop();
  });

  it('applies punishment grace and duplicate debounce', async () => {
    const { guard, manager, alerts, advance, now } = setup({
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: { punishmentGraceMs: 5000, punishmentDebounceMs: 1000 },
        }),
      ],
    });
    const connectedAt = new Date(now());
    manager.setServerState('eu_1', {
      admins: [ADMIN_1],
      lastConnectedAt: connectedAt,
    });
    guard.start();

    // Within grace window -> suppressed.
    advance(1000);
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN }));
    await flush();
    expect(alerts).toEqual([]);

    // After grace -> alert once.
    advance(5000);
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN }));
    await flush();
    expect(alerts).toHaveLength(1);

    // Duplicate inside debounce -> suppressed.
    advance(100);
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN }));
    await flush();
    expect(alerts).toHaveLength(1);

    // Different target is not debounced against same key? Same admin/action/target duplicates only.
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, targetId: ADMIN_3 }));
    await flush();
    expect(alerts).toHaveLength(2);
    guard.stop();
  });

  it('rolls back unauthorized ban/mute punishments and suppresses the rollback echo', async () => {
    const { guard, manager, alerts } = setup({
      rollbackAdmins: true,
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: {
            punishmentGraceMs: 0,
            punishmentDebounceMs: 0,
            rollbackCooldownMs: 0,
          },
        }),
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, action: 'ban' }));
    await flush();
    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: `unban ${TARGET}` }]);
    expect(alerts[0]?.rollback).toMatchObject({
      enabled: true,
      attempted: true,
      succeeded: true,
      commands: [`unban ${TARGET}`],
    });

    // Broadcast echo of the rollback unban from the bot/non-admin ID is suppressed.
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, action: 'unban' }));
    await flush();
    expect(alerts).toHaveLength(1);

    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, action: 'mute' }));
    await flush();
    expect(manager.sent.at(-1)).toEqual({ serverId: 'eu_1', command: `unmute ${TARGET}` });
    expect(alerts).toHaveLength(2);
    guard.stop();
  });

  it('reports punishment rollback failures and skips unsupported or ambiguous rollbacks', async () => {
    const { guard, manager, alerts } = setup({
      rollbackAdmins: true,
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: {
            punishmentGraceMs: 0,
            punishmentDebounceMs: 0,
            rollbackCooldownMs: 0,
          },
        }),
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    manager.setSendHandler('eu_1', () => 'Error: not banned');
    guard.start();

    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, action: 'ban' }));
    await flush();
    expect(alerts[0]?.rollback).toMatchObject({
      attempted: true,
      succeeded: false,
      errors: [expect.stringContaining('not banned')],
    });

    // Kick has no safe rollback.
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, action: 'kick' }));
    await flush();
    expect(alerts.at(-1)?.rollback).toMatchObject({
      attempted: false,
      skippedReason: 'unsupported_action',
    });
    expect(manager.sent).toHaveLength(1);

    // Live admin list out of sync with expected baseline -> ambiguous.
    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2], lastConnectedAt: new Date(0) });
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, action: 'mute' }));
    await flush();
    expect(alerts.at(-1)?.rollback).toMatchObject({
      attempted: false,
      skippedReason: 'ambiguous_state',
    });
    guard.stop();
  });

  it('reports a rollback unban refused with a "No player" reply as failed', async () => {
    const { guard, manager, alerts } = setup({
      rollbackAdmins: true,
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: {
            punishmentGraceMs: 0,
            punishmentDebounceMs: 0,
            rollbackCooldownMs: 0,
          },
        }),
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    manager.setSendHandler('eu_1', () => `No player with id ${TARGET}`);
    guard.start();

    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, action: 'ban' }));
    await flush();
    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: `unban ${TARGET}` }]);
    expect(alerts[0]?.rollback).toMatchObject({
      attempted: true,
      succeeded: false,
      commands: [`unban ${TARGET}`],
      errors: [expect.stringContaining('No player')],
    });
    guard.stop();
  });

  it('stays inactive when server adminListSaving is disabled', async () => {
    const { guard, manager, alerts } = setup({
      rollbackAdmins: true,
      servers: [
        makeServer({
          id: 'eu_1',
          adminListSaving: false,
          adminGuard: { punishmentGraceMs: 0, punishmentDebounceMs: 0, rollbackCooldownMs: 0 },
        }),
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2], lastConnectedAt: new Date(0) });
    manager.emit(
      'adminListDiff',
      makeDiff({ previous: [ADMIN_1], added: [ADMIN_2], current: [ADMIN_1, ADMIN_2] }),
    );
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN }));
    await flush();

    expect(alerts).toEqual([]);
    expect(manager.sent).toEqual([]);
    guard.stop();
  });

  it('uses explicit ping roles, ignored admins, and channel fallback from config', async () => {
    const { guard, manager, alerts } = setup({
      servers: [
        {
          ...makeServer({
            id: 'eu_1',
            logChannels: { punishments: CHANNEL_PUNISH },
            adminGuard: {
              pingRoles: [ROLE_ALL],
              ignoredPunishmentAdmins: ['ConsoleBot'],
              punishmentGraceMs: 0,
              punishmentDebounceMs: 0,
            },
          }),
        },
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    manager.emit('punishment', makePunishment({ adminId: 'consolebot', adminName: 'Bot' }));
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, adminName: 'Evil' }));
    await flush();

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      pingRoleIds: [ROLE_ALL],
      mentions: [`<@&${ROLE_ALL}>`],
      channelId: CHANNEL_PUNISH,
    });
    guard.stop();
  });

  it.each([
    { ignored: undefined, name: 'rCoN' },
    { ignored: ['ConsoleBot'], name: 'consolebot' },
    { ignored: [ADMIN_3.toLowerCase()], name: ADMIN_3 },
  ])('does not exempt a player named $name', async ({ ignored, name }) => {
    const { guard, manager, alerts } = setup({
      rollbackAdmins: true,
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: {
            punishmentGraceMs: 0,
            punishmentDebounceMs: 0,
            rollbackCooldownMs: 0,
            ...(ignored ? { ignoredPunishmentAdmins: ignored } : {}),
          },
        }),
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    // The configured identity itself is trusted even with a different display name.
    manager.emit(
      'punishment',
      makePunishment({ adminId: ignored?.[0] ?? 'rcon', adminName: 'Trusted actor' }),
    );
    await flush();
    expect(alerts).toEqual([]);
    expect(manager.sent).toEqual([]);

    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN, adminName: name }));
    await flush();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'unauthorized_punishment',
      adminId: NON_ADMIN,
      adminName: name,
      rollback: { attempted: true, succeeded: true },
    });
    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: `unban ${TARGET}` }]);
    guard.stop();
  });

  it('defers punishment detection while the admin list is unknown, then re-checks', async () => {
    const { guard, manager, alerts, advance, timers } = setup({
      rollbackAdmins: true,
      unknownAdminListRetryMs: 250,
      unknownAdminListTimeoutMs: 5000,
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: {
            punishmentGraceMs: 0,
            punishmentDebounceMs: 0,
            rollbackCooldownMs: 0,
          },
        }),
      ],
    });
    manager.setServerState('eu_1', {
      admins: [ADMIN_1],
      adminsKnown: false,
      lastConnectedAt: new Date(0),
    });
    guard.start();

    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN }));
    await flush();
    expect(alerts).toEqual([]);
    expect(manager.sent).toEqual([]);
    expect(timers.pendingCount()).toBe(1);

    // Still unknown on the first retry: no alert and no rollback.
    advance(250);
    await flush();
    expect(alerts).toEqual([]);
    expect(manager.sent).toEqual([]);

    manager.setServerState('eu_1', {
      admins: [ADMIN_1],
      adminsKnown: true,
      lastConnectedAt: new Date(0),
    });
    advance(250);
    await flush();

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'unauthorized_punishment',
      adminId: NON_ADMIN,
      rollback: {
        attempted: true,
        succeeded: true,
        commands: [`unban ${TARGET}`],
      },
    });
    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: `unban ${TARGET}` }]);
    guard.stop();
  });

  it('does not alert or roll back when isLiveAdmin returns null', async () => {
    const { guard, manager, alerts, advance } = setup({
      rollbackAdmins: true,
      unknownAdminListRetryMs: 250,
      unknownAdminListTimeoutMs: 5000,
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: {
            punishmentGraceMs: 0,
            punishmentDebounceMs: 0,
            rollbackCooldownMs: 0,
          },
        }),
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    manager.setLiveAdminLookup('eu_1', null);
    guard.start();

    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN }));
    await flush();
    expect(alerts).toEqual([]);
    expect(manager.sent).toEqual([]);

    manager.setLiveAdminLookup('eu_1', undefined);
    advance(250);
    await flush();

    expect(alerts).toHaveLength(1);
    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: `unban ${TARGET}` }]);
    guard.stop();
  });

  it('drops a deferred punishment check after the unknown-list timeout', async () => {
    const { guard, manager, alerts, advance, timers } = setup({
      rollbackAdmins: true,
      unknownAdminListRetryMs: 250,
      unknownAdminListTimeoutMs: 500,
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: {
            punishmentGraceMs: 0,
            punishmentDebounceMs: 0,
            rollbackCooldownMs: 0,
          },
        }),
      ],
    });
    manager.setServerState('eu_1', {
      admins: [ADMIN_1],
      adminsKnown: false,
      lastConnectedAt: new Date(0),
    });
    guard.start();

    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN }));
    await flush();
    advance(250);
    await flush();
    expect(alerts).toEqual([]);
    expect(manager.sent).toEqual([]);

    advance(250);
    await flush();
    expect(alerts).toEqual([]);
    expect(manager.sent).toEqual([]);
    expect(timers.pendingCount()).toBe(0);
    guard.stop();
  });

  it('defers across reconnect until the admin list is known again', async () => {
    const { guard, manager, alerts, advance } = setup({
      rollbackAdmins: true,
      unknownAdminListRetryMs: 250,
      unknownAdminListTimeoutMs: 5000,
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: {
            punishmentGraceMs: 0,
            punishmentDebounceMs: 0,
            rollbackCooldownMs: 0,
          },
        }),
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    manager.setServerState('eu_1', { connected: false, adminsKnown: false });
    manager.emit('stateChange', {
      serverId: 'eu_1',
      serverName: 'EU #1',
      connected: false,
      reconnected: false,
      state: manager.getServerState('eu_1')!,
    });
    manager.emit('punishment', makePunishment({ adminId: NON_ADMIN }));
    await flush();
    expect(alerts).toEqual([]);
    expect(manager.sent).toEqual([]);

    // Authenticated again, but the adminlist refresh for the new connection has not completed.
    manager.setServerState('eu_1', {
      connected: true,
      adminsKnown: false,
      admins: [ADMIN_1],
      lastConnectedAt: new Date(0),
    });
    manager.emit('stateChange', {
      serverId: 'eu_1',
      serverName: 'EU #1',
      connected: true,
      reconnected: true,
      state: manager.getServerState('eu_1')!,
    });
    advance(250);
    await flush();
    expect(alerts).toEqual([]);
    expect(manager.sent).toEqual([]);

    manager.setServerState('eu_1', {
      connected: true,
      adminsKnown: true,
      admins: [ADMIN_1],
      lastConnectedAt: new Date(0),
    });
    advance(250);
    await flush();
    expect(alerts).toHaveLength(1);
    expect(manager.sent).toEqual([{ serverId: 'eu_1', command: `unban ${TARGET}` }]);

    // Authorized admin after reconnect is still ignored.
    manager.emit('punishment', makePunishment({ adminId: ADMIN_1 }));
    await flush();
    expect(alerts).toHaveLength(1);
    expect(manager.sent).toHaveLength(1);
    guard.stop();
  });

  it('works with a live stateChange event and keeps per-server config isolated', async () => {
    const { guard, manager, alerts } = setup({
      servers: [
        makeServer({
          id: 'eu_1',
          adminGuard: { punishmentGraceMs: 1000, punishmentDebounceMs: 0 },
        }),
        makeServer({
          id: 'na_1',
          adminGuard: { punishmentGraceMs: 0, punishmentDebounceMs: 0 },
        }),
      ],
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    manager.setServerState('na_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    const stateChange: ServerStateChangeEvent = {
      serverId: 'eu_1',
      serverName: 'EU #1',
      connected: true,
      reconnected: true,
      state: manager.getServerState('eu_1')!,
    };
    manager.emit('stateChange', stateChange);
    manager.emit('punishment', makePunishment({ serverId: 'eu_1', adminId: NON_ADMIN }));
    manager.emit('punishment', makePunishment({ serverId: 'na_1', adminId: NON_ADMIN }));
    await flush();

    expect(alerts.map((alert) => alert.serverId)).toEqual(['na_1']);
    guard.stop();
  });

  it('survives a throwing alert sink without affecting other servers', async () => {
    const manager = new FakeManager();
    const alerts: AdminGuardAlert[] = [];
    let failNext = true;
    const guard = new AdminGuard({
      config: makeConfig(
        [
          makeServer({
            id: 'eu_1',
            adminGuard: { punishmentGraceMs: 0, punishmentDebounceMs: 0 },
          }),
          makeServer({
            id: 'na_1',
            adminGuard: { punishmentGraceMs: 0, punishmentDebounceMs: 0 },
          }),
        ],
        false,
      ),
      manager: manager as unknown as AdminGuardManager,
      alertSink: (alert) => {
        if (failNext) {
          failNext = false;
          throw new Error('discord unavailable');
        }
        alerts.push(alert);
      },
      timers: { now: () => 1_000_000 },
    });
    manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    manager.setServerState('na_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    guard.start();

    manager.emit('punishment', makePunishment({ serverId: 'eu_1', adminId: NON_ADMIN }));
    manager.emit('punishment', makePunishment({ serverId: 'na_1', adminId: NON_ADMIN }));
    await flush();

    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.serverId).toBe('na_1');
    guard.stop();
  });

  it('formats alerts with role mentions and escaped user text', () => {
    const mentions = buildRoleMentions([ROLE_MOD, 'not-a-snowflake', ROLE_MOD]);
    expect(mentions).toEqual([`<@&${ROLE_MOD}>`]);
    expect(escapeDiscordText('@everyone *bold* **x** `code`')).toBe(
      '@\u200Beveryone \\*bold\\* \\*\\*x\\*\\* \\`code\\`',
    );

    const alert: AdminGuardAlert = {
      kind: 'unauthorized_punishment',
      serverId: 'eu_1',
      serverName: 'EU *#1*',
      adminId: NON_ADMIN,
      adminName: '@everyone <@123> Evil',
      action: 'ban',
      timestamp: '2026-12-14T12:00:00.000Z',
      targetId: TARGET,
      targetName: 'Target _name_',
      durationMinutes: 0,
      reason: 'spam @here',
      raw: 'raw',
      pingRoleIds: [ROLE_MOD],
      mentions,
      channelId: null,
      rollback: {
        enabled: true,
        attempted: true,
        succeeded: false,
        skippedReason: null,
        commands: [`unban ${TARGET}`],
        errors: ['Unknown command'],
      },
    };
    const formatted = formatAdminGuardAlert(alert);
    expect(formatted).toContain(`<@&${ROLE_MOD}>`);
    expect(formatted).toContain('@\u200Beveryone');
    expect(formatted).not.toContain('<@123>');
    expect(formatted).toContain('EU \\*#1\\*');
    expect(formatted).toContain('Rollback failed: Unknown command');
  });

  it('parses the optional adminGuard config block with defaults and rejects invalid values', () => {
    const parsed = configSchema.safeParse({
      discord: { guildId: '100000000000000001' },
      servers: [
        {
          id: 'eu_1',
          name: 'EU 1',
          rcon: { host: '127.0.0.1', port: 27020 },
          adminListSaving: true,
          adminGuard: { punishmentDebounceMs: 1000 },
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.servers[0]?.adminGuard).toEqual({
        pingRoles: [],
        punishmentDebounceMs: 1000,
        punishmentGraceMs: 2000,
        ignoredPunishmentAdmins: ['RCON'],
        rollbackCooldownMs: 5000,
      });
    }

    const invalid = configSchema.safeParse({
      discord: { guildId: '100000000000000001' },
      servers: [
        {
          id: 'eu_1',
          name: 'EU 1',
          rcon: { host: '127.0.0.1', port: 27020 },
          adminGuard: { punishmentDebounceMs: -1 },
        },
      ],
    });
    expect(invalid.success).toBe(false);
  });
});

describe('AdminGuard batch rollback lifecycle', () => {
  async function heldBatch(removal = false) {
    const h = setup({ rollbackAdmins: true });
    const baseline = removal ? [ADMIN_1, ADMIN_2, ADMIN_3] : [ADMIN_1];
    const observed = removal ? [ADMIN_1] : [ADMIN_1, ADMIN_2, ADMIN_3];
    h.manager.setServerState('eu_1', { admins: baseline });
    h.guard.start();
    let finish!: (response: string) => void;
    const first = new Promise<string>((resolve) => {
      finish = resolve;
    });
    h.manager.setSendHandler('eu_1', () => (h.manager.sent.length === 1 ? first : 'OK'));
    h.manager.setServerState('eu_1', { admins: observed });
    h.manager.emit(
      'adminListDiff',
      makeDiff({
        previous: baseline,
        current: observed,
        ...(removal ? { removed: [ADMIN_2, ADMIN_3] } : { added: [ADMIN_2, ADMIN_3] }),
      }),
    );
    await flush();
    expect(h.manager.sent).toHaveLength(1);
    return { ...h, finish, observed };
  }

  function connection(h: Awaited<ReturnType<typeof heldBatch>>, connected: boolean): void {
    h.manager.setServerState('eu_1', { connected, adminsKnown: connected, admins: h.observed });
    h.manager.emit('stateChange', {
      serverId: 'eu_1',
      serverName: 'EU #1',
      connected,
      reconnected: connected,
      state: h.manager.getServerState('eu_1')!,
    });
  }

  it.each([false, true])('sends no next command after stop (restart = %s)', async (restart) => {
    const h = await heldBatch();
    h.guard.stop();
    if (restart) h.guard.start();
    h.finish('OK');
    await flush();
    expect(h.manager.sent).toEqual([{ serverId: 'eu_1', command: `removeadmin ${ADMIN_2}` }]);
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toMatchObject({
      adminId: ADMIN_2,
      rollback: { attempted: true, succeeded: true },
    });
    h.guard.stop();
  });

  it.each([false, true])(
    'invalidates the batch on disconnect (reconnected = %s)',
    async (reconnect) => {
      const h = await heldBatch();
      connection(h, false);
      if (reconnect) connection(h, true); // Same clock and admin IDs still mean a new connection.
      h.finish('OK');
      await flush();
      expect(h.manager.sent).toHaveLength(1);
      expect(h.alerts.find((a) => a.adminId === ADMIN_3)?.rollback.attempted).toBe(false);
      h.guard.stop();
    },
  );

  it('does not send another command if the live admin snapshot becomes unknown', async () => {
    const h = await heldBatch();
    h.manager.setServerState('eu_1', { adminsKnown: false });
    h.finish('OK');
    await flush();
    expect(h.manager.sent).toHaveLength(1);
    expect(h.alerts.find((a) => a.adminId === ADMIN_3)?.rollback.skippedReason).toBe(
      'ambiguous_state',
    );
    h.guard.stop();
  });

  it.each([false, true])(
    'respects a replaced approved baseline before the next command (removal = %s)',
    async (removal) => {
      const h = await heldBatch(removal);
      h.guard.setExpectedAdminList('eu_1', removal ? [ADMIN_1, ADMIN_2] : [ADMIN_1, ADMIN_3]);
      h.finish('OK');
      await flush();
      expect(h.manager.sent).toHaveLength(1);
      expect(h.alerts.find((a) => a.adminId === ADMIN_3)?.rollback.attempted).toBe(false);
      h.guard.stop();
    },
  );

  it.each([false, true])(
    'respects an approved mutation recorded while the first send is pending (removal = %s)',
    async (removal) => {
      const h = await heldBatch(removal);
      h.guard.authorizeAdminChange('eu_1', {
        action: removal ? 'remove' : 'add',
        adminId: ADMIN_3,
      });
      h.finish('OK');
      await flush();
      expect(h.manager.sent).toHaveLength(1);
      expect(h.guard.getExpectedAdminList('eu_1')?.has(ADMIN_3)).toBe(!removal);
      h.guard.stop();
    },
  );

  it.each([false, true])(
    'does not repeat a target change already corrected in live state (removal = %s)',
    async (removal) => {
      const h = await heldBatch(removal);
      h.manager.setServerState('eu_1', {
        admins: removal ? [ADMIN_1, ADMIN_3] : [ADMIN_1, ADMIN_2],
      });
      h.finish('OK');
      await flush();
      expect(h.manager.sent).toHaveLength(1);
      h.guard.stop();
    },
  );

  it('continues valid remaining work after a refresh reflects its first rollback', async () => {
    const h = await heldBatch();
    h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_3] });
    h.finish('OK');
    await flush();
    expect(h.manager.sent.map((s) => s.command)).toEqual([
      `removeadmin ${ADMIN_2}`,
      `removeadmin ${ADMIN_3}`,
    ]);
    expect(h.alerts.every((a) => a.rollback.succeeded)).toBe(true);
    h.guard.stop();
  });

  it('preserves observed approvals across reconnect even while their diff is queued', async () => {
    const h = await heldBatch();
    h.guard.authorizeAdminChange('eu_1', { action: 'add', adminId: NON_ADMIN });
    h.manager.setServerState('eu_1', { admins: [...h.observed, NON_ADMIN] });
    h.manager.emit('adminListDiff', makeDiff({ previous: h.observed, added: [NON_ADMIN] }));
    connection(h, false);
    connection(h, true);
    h.finish('OK');
    await flush();
    expect(h.guard.getExpectedAdminList('eu_1')?.has(NON_ADMIN)).toBe(true);
    expect(h.manager.sent).toHaveLength(1);
    h.guard.stop();
  });

  it('reconciles an interrupted batch from a fresh admin list without another diff', async () => {
    const h = await heldBatch();
    connection(h, false);
    connection(h, true);
    h.manager.setServerState('eu_1', { adminsKnown: false });
    h.finish('OK');
    await flush();
    h.advance(250);
    await flush();
    expect(h.manager.sent).toHaveLength(1);
    // The successful first rollback is reflected, but the cancelled second target remains.
    h.manager.setServerState('eu_1', { adminsKnown: true, admins: [ADMIN_1, ADMIN_3] });
    h.advance(250);
    await flush();
    expect(h.manager.sent).toHaveLength(1); // Still inside the first send's cooldown.
    h.advance(4500);
    await flush();
    expect(h.manager.sent.map((entry) => entry.command)).toEqual([
      `removeadmin ${ADMIN_2}`,
      `removeadmin ${ADMIN_3}`,
    ]);
    expect(h.alerts.at(-1)).toMatchObject({ adminId: ADMIN_3, rollback: { attempted: true } });
    h.guard.stop();
    expect(h.timers.pendingCount()).toBe(0);
  });

  it('keeps a mid-batch approval after its observed diff consumes the pending note', async () => {
    const h = await heldBatch();
    h.guard.authorizeAdminChange('eu_1', { action: 'add', adminId: ADMIN_3 });
    h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1, ADMIN_2], added: [ADMIN_3] }));
    h.finish('OK');
    await flush();
    expect(h.guard.getExpectedAdminList('eu_1')?.has(ADMIN_3)).toBe(true);
    expect(h.manager.sent).toHaveLength(1);
    h.guard.stop();
  });
});

describe('AdminGuard reconnect reconciliation', () => {
  it('lets reconnect recovery own a cooldown-skipped target without a second rollback', async () => {
    const h = setup({ rollbackAdmins: true });
    h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
    h.guard.start();
    h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2] });
    h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1], added: [ADMIN_2] }));
    await flush();
    h.advance(1000);
    h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
    reconnect(h);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.manager.refreshHandler = async (serverId) => {
      await held;
      h.manager.setServerState(serverId, {
        admins: [ADMIN_1, ADMIN_3],
        adminsRefreshedAt: new Date(h.now()),
      });
      h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1], added: [ADMIN_3] }));
    };
    // Simulate authentication's independent refresh observing X while cooldown is active.
    const refresh = h.manager.refreshServer('eu_1');
    h.advance(250);
    await flush();
    release();
    await refresh;
    await flush();
    h.manager.refreshHandler = (serverId) =>
      h.manager.setServerState(serverId, {
        admins: [ADMIN_1, ADMIN_3],
        adminsRefreshedAt: new Date(h.now()),
      });
    h.advance(3750);
    await flush();
    // The cached list intentionally remains stale after the successful RCON command.
    for (const delay of [1, 5000, 5000]) {
      h.advance(delay);
      await flush();
    }
    expect(h.manager.sent.map((entry) => entry.command)).toEqual([
      `removeadmin ${ADMIN_2}`,
      `removeadmin ${ADMIN_3}`,
    ]);
    expect(
      h.alerts.filter(
        (alert) => alert.adminId === ADMIN_3 && alert.rollback.skippedReason !== 'rate_limited',
      ),
    ).toHaveLength(1);
    expect(h.timers.pendingCount()).toBe(0);
    h.guard.stop();
  });
  function reconnect(h: ReturnType<typeof setup>, known = true): void {
    for (const connected of [false, true]) {
      h.manager.setServerState('eu_1', { connected, adminsKnown: connected && known });
      h.manager.emit('stateChange', {
        serverId: 'eu_1',
        serverName: 'EU #1',
        connected,
        reconnected: connected,
        state: h.manager.getServerState('eu_1')!,
      });
    }
  }

  it.each([false, true])(
    'does not repeat alert-only notifications across reconnects (add follows reconnect: %s)',
    async (addAfterReconnect) => {
      const h = setup({ rollbackAdmins: false });
      h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
      h.guard.start();
      if (addAfterReconnect) reconnect(h);
      h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2] });
      h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1], added: [ADMIN_2] }));
      await flush();
      h.advance(250);
      await flush();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        reconnect(h);
        h.advance(250);
        await flush();
      }
      expect(h.alerts).toHaveLength(1);
      expect(h.alerts[0]).toMatchObject({
        adminId: ADMIN_2,
        rollback: { skippedReason: 'disabled' },
      });
      expect(h.manager.sent).toEqual([]);
      expect(h.timers.pendingCount()).toBe(0);
      h.guard.stop();
    },
  );

  it('refreshes the stale reconnect snapshot without repeating a successful rollback or alert', async () => {
    const h = setup({ rollbackAdmins: true });
    h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
    h.guard.start();
    reconnect(h);
    h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2] });
    h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1], added: [ADMIN_2] }));
    await flush();
    expect(h.manager.sent).toHaveLength(1);
    // Sending removeadmin does not update ServerConnection's cached admin list.
    expect(h.manager.getServerState('eu_1')?.admins.has(ADMIN_2)).toBe(true);
    h.manager.refreshHandler = (serverId) => {
      h.manager.setServerState(serverId, {
        admins: [ADMIN_1],
        adminsRefreshedAt: new Date(h.now()),
      });
      h.manager.emit(
        'adminListDiff',
        makeDiff({ previous: [ADMIN_1, ADMIN_2], removed: [ADMIN_2] }),
      );
    };
    h.advance(250);
    await flush();
    h.advance(5000);
    await flush();
    h.manager.refreshHandler = undefined;
    h.advance(250);
    await flush();
    expect(h.manager.sent.map((entry) => entry.command)).toEqual([`removeadmin ${ADMIN_2}`]);
    expect(h.alerts).toHaveLength(1);
    expect(h.timers.pendingCount()).toBe(0);
    h.guard.stop();
  });

  it.each(['unchanged', 'throws'] as const)(
    'does not trust stale known admins after a refresh that %s',
    async (failure) => {
      const h = setup({ rollbackAdmins: true, unknownAdminListTimeoutMs: 500 });
      h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
      h.guard.start();
      reconnect(h);
      h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2] });
      h.manager.refreshHandler = () => {
        if (failure === 'throws') throw new Error('adminlist timeout');
      };
      for (const delay of [250, 250, 1000]) {
        h.advance(delay);
        await flush();
      }
      expect(h.manager.sent).toEqual([]);
      expect(h.alerts).toEqual([]);
      expect(h.timers.pendingCount()).toBe(0);
      h.guard.stop();
    },
  );

  it('lets a refresh-emitted diff handle its target once, then reconciles the remaining baseline', async () => {
    const h = setup({ rollbackAdmins: true });
    h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
    h.guard.start();
    reconnect(h);
    // ADMIN_3 was already present in the cache; this refresh emits only ADMIN_2's addition.
    h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_3] });
    h.manager.refreshHandler = (serverId) => {
      h.manager.setServerState(serverId, {
        admins: [ADMIN_1, ADMIN_2, ADMIN_3],
        adminsRefreshedAt: new Date(h.now()),
      });
      h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1, ADMIN_3], added: [ADMIN_2] }));
    };
    h.advance(250);
    await flush();
    expect(h.manager.sent.map((entry) => entry.command)).toEqual([`removeadmin ${ADMIN_2}`]);
    expect(h.alerts).toHaveLength(1);
    h.manager.refreshHandler = (serverId) => {
      h.manager.setServerState(serverId, {
        admins: [ADMIN_1, ADMIN_3],
        adminsRefreshedAt: new Date(h.now()),
      });
    };
    h.advance(5000);
    await flush();
    expect(h.manager.sent.map((entry) => entry.command)).toEqual([
      `removeadmin ${ADMIN_2}`,
      `removeadmin ${ADMIN_3}`,
    ]);
    expect(h.alerts).toHaveLength(2);
    h.guard.stop();
  });

  it.each(['restart', 'reconnect'] as const)(
    'discards a refresh completion after %s',
    async (change) => {
      const h = setup({ rollbackAdmins: true });
      h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
      h.guard.start();
      reconnect(h);
      let finish!: () => void;
      h.manager.refreshHandler = () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        });
      h.advance(250);
      await flush();
      if (change === 'restart') {
        h.guard.stop();
        h.guard.start();
      } else {
        reconnect(h);
      }
      h.manager.setServerState('eu_1', {
        admins: [ADMIN_1, ADMIN_2],
        adminsRefreshedAt: new Date(h.now()),
      });
      finish();
      await flush();
      expect(h.manager.sent).toEqual([]);
      expect(h.alerts).toEqual([]);
      h.guard.stop();
      expect(h.timers.pendingCount()).toBe(0);
    },
  );

  it.each([false, true])(
    'preserves a queued event across reconnect (authorized = %s)',
    async (authorized) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let first = true;
      const h = setup({
        pendingTtlMs: 10,
        alertSink: () => {
          if (first) {
            first = false;
            return held;
          }
        },
      });
      h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
      h.guard.start();
      h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2] });
      h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1], added: [ADMIN_2] }));
      await flush();
      if (authorized) h.guard.authorizeAdminChange('eu_1', { action: 'add', adminId: ADMIN_3 });
      h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2, ADMIN_3] });
      h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1, ADMIN_2], added: [ADMIN_3] }));
      reconnect(h);
      h.advance(20); // Approval was valid when observed, even though the queue exceeds its TTL.
      release();
      await flush();
      expect(h.alerts.map((alert) => alert.adminId)).toEqual(
        authorized ? [ADMIN_2] : [ADMIN_2, ADMIN_3],
      );
      expect(h.guard.getExpectedAdminList('eu_1')?.has(ADMIN_3)).toBe(authorized);
      expect(h.manager.sent).toEqual([]);
      h.guard.stop();
    },
  );

  it('does not send a stale queued diff, then reconciles only the current unauthorized state', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = setup({ rollbackAdmins: true, alertSink: () => held });
    h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
    h.guard.start();
    h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2] });
    h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1], added: [ADMIN_2] }));
    await flush();
    h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_3] });
    h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1], added: [ADMIN_3] }));
    reconnect(h);
    release();
    await flush();
    expect(h.manager.sent).toHaveLength(1);
    expect(h.alerts.at(-1)).toMatchObject({
      adminId: ADMIN_3,
      rollback: { skippedReason: 'cancelled' },
    });
    h.advance(5000);
    await flush();
    expect(h.manager.sent.map((entry) => entry.command)).toEqual([
      `removeadmin ${ADMIN_2}`,
      `removeadmin ${ADMIN_3}`,
    ]);
    h.guard.stop();
  });

  it('bounds unknown-snapshot retries and cancels them on stop', async () => {
    const h = setup({
      rollbackAdmins: true,
      unknownAdminListRetryMs: 100,
      unknownAdminListTimeoutMs: 250,
    });
    h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
    h.guard.start();
    reconnect(h, false);
    for (const delay of [100, 100, 50]) {
      h.advance(delay);
      await flush();
    }
    expect(h.timers.pendingCount()).toBe(0);
    expect(h.manager.sent).toEqual([]);
    reconnect(h, false);
    expect(h.timers.pendingCount()).toBe(1);
    h.guard.stop();
    expect(h.timers.pendingCount()).toBe(0);
    h.advance(1000);
    await flush();
    expect(h.manager.sent).toEqual([]);
  });

  it('does not charge cooldown for a batch whose targets became approved before any send', async () => {
    const h = setup({ rollbackAdmins: true });
    h.manager.setServerState('eu_1', { admins: [ADMIN_1] });
    h.guard.start();
    h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2] });
    h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1], added: [ADMIN_2] }));
    h.guard.authorizeAdminChange('eu_1', { action: 'add', adminId: ADMIN_2 });
    await flush();
    expect(h.manager.sent).toEqual([]);
    h.manager.setServerState('eu_1', { admins: [ADMIN_1, ADMIN_2, ADMIN_3] });
    h.manager.emit('adminListDiff', makeDiff({ previous: [ADMIN_1, ADMIN_2], added: [ADMIN_3] }));
    await flush();
    expect(h.manager.sent.map((entry) => entry.command)).toEqual([`removeadmin ${ADMIN_3}`]);
    h.guard.stop();
  });
});

describe('bot punishment note cancellation (#149)', () => {
  const ECHO_ADMIN = 'Verified RCON (RCON)';

  function punishmentSetup(options: { pendingTtlMs?: number } = {}) {
    const h = setup({
      servers: [
        makeServer({ id: 'eu_1', adminGuard: { punishmentGraceMs: 0, punishmentDebounceMs: 0 } }),
      ],
      ...options,
    });
    h.manager.setServerState('eu_1', { admins: [ADMIN_1], lastConnectedAt: new Date(0) });
    h.guard.start();
    const serviceCancels: Array<ReturnType<typeof vi.fn>> = [];
    const registerExpectedEcho = vi.fn<(input: ExpectedEchoInput) => () => void>(() => {
      const cancel = vi.fn();
      serviceCancels.push(cancel);
      return cancel;
    });
    const registerEcho = createGuardedEchoRegistrar({
      registerExpectedEcho,
      guard: h.guard,
      getEchoAdmin: () => ECHO_ADMIN,
    });
    return { ...h, registerExpectedEcho, registerEcho, serviceCancels };
  }

  const ban = { serverId: 'eu_1', type: 'ban', targetId: TARGET, admin: 'ignored' } as const;
  const independentBan = () => makePunishment({ adminId: NON_ADMIN, targetId: TARGET });

  it('gives each guard note an idempotent handle that removes only that note', async () => {
    const h = punishmentSetup();
    const first = h.guard.noteBotPunishment('eu_1', { action: 'ban', targetId: TARGET });
    h.guard.noteBotPunishment('eu_1', { action: 'ban', targetId: TARGET });
    first();
    first();
    h.manager.emit('punishment', independentBan());
    await flush();
    expect(h.alerts).toEqual([]);
    h.manager.emit('punishment', independentBan());
    await flush();
    expect(h.alerts).toHaveLength(1);
    h.guard.stop();
  });

  it('alerts on an independent same-target ban after a rejected bot ban', async () => {
    const h = punishmentSetup();
    const cancel = h.registerEcho(ban);
    expect(h.registerExpectedEcho).toHaveBeenCalledWith({ ...ban, admin: ECHO_ADMIN });
    cancel();
    cancel();
    expect(h.serviceCancels[0]).toHaveBeenCalled();
    h.manager.emit('punishment', independentBan());
    await flush();
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toMatchObject({
      kind: 'unauthorized_punishment',
      adminId: NON_ADMIN,
      targetId: TARGET,
    });
    h.guard.stop();
  });

  it('keeps a concurrent bot ban note when another one for the same target is cancelled', async () => {
    const h = punishmentSetup();
    const rejected = h.registerEcho(ban);
    h.registerEcho(ban);
    rejected();
    expect(h.serviceCancels[0]).toHaveBeenCalledOnce();
    expect(h.serviceCancels[1]).not.toHaveBeenCalled();
    // The surviving bot ban's broadcast is still recognised as bot-issued...
    h.manager.emit('punishment', independentBan());
    await flush();
    expect(h.alerts).toEqual([]);
    // ...and nothing is left over to hide a later independent ban.
    h.manager.emit('punishment', independentBan());
    await flush();
    expect(h.alerts).toHaveLength(1);
    h.guard.stop();
  });

  it('retains the note for an uncertain dispatch until its normal expiry', async () => {
    const h = punishmentSetup({ pendingTtlMs: 5_000 });
    h.registerEcho(ban); // Send outcome unknown: the caller does not cancel.
    h.registerEcho(ban);
    h.manager.emit('punishment', independentBan());
    await flush();
    expect(h.alerts).toEqual([]);
    expect(h.serviceCancels[0]).not.toHaveBeenCalled();
    h.advance(5_001);
    h.manager.emit('punishment', independentBan());
    await flush();
    expect(h.alerts).toHaveLength(1);
    h.guard.stop();
  });

  it('does not leave a guard note when the punishment service rejects the expectation', async () => {
    const h = punishmentSetup();
    h.registerExpectedEcho.mockImplementationOnce(() => {
      throw new Error('invalid echo');
    });
    expect(() => h.registerEcho(ban)).toThrow('invalid echo');
    h.manager.emit('punishment', independentBan());
    await flush();
    expect(h.alerts).toHaveLength(1);
    h.guard.stop();
  });
});
