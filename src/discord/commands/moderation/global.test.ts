import { EventEmitter } from 'node:events';
import type { Interaction } from 'discord.js';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, BanLimitsConfig } from '../../../config/index.js';
import { PunishmentModel } from '../../../db/models/index.js';
import { destinationState } from '../../../features/moderation/destination-state.js';
import {
  GlobalPunishmentService,
  ModerationPolicy,
  type GlobalPunishmentConfig,
  type GlobalResult,
  type ModerationPolicyStore,
  type PolicyAuditEvent,
  type RecordPunishmentInput,
} from '../../../features/moderation/index.js';
import { createInteractionHandler } from '../../router.js';
import { commands } from '../index.js';
import { CommandRegistry } from '../registry.js';
import type { CommandContext, SlashCommand } from '../types.js';
import {
  createGlobalBanCommand,
  createGlobalMuteCommand,
  createGlobalUnbanCommand,
  createGlobalUnmuteCommand,
  globalOperationKey,
  globalStatusLine,
  setDefaultGlobalModerationDeps,
  type GlobalModerationDeps,
} from './index.js';

const BOB = 'AABBCCDDEEFF0011';
const OFFLINE = '99887766554433AA';
const ADMIN_ID = '123456789012345678';
const OK = 'Command processed successfully';
const NOW = Date.parse('2026-12-15T12:00:00Z');

const servers: GlobalPunishmentConfig['servers'] = [
  { id: 'eu1', name: 'EU 1' },
  { id: 'eu2', name: 'EU *2*' },
  { id: 'na1', name: 'NA 1', ignoreGlobalPunishments: true },
  { id: 'na2', name: 'NA 2' },
];

const limits: BanLimitsConfig = {
  enabled: true,
  allowPermanent: false,
  maxBanDurationMinutes: 1440,
  maxMuteDurationMinutes: 1440,
  perTargetWindow: { windowHours: 24 },
  perAdminWindow: { maxActions: 5, windowMinutes: 10, autoLockout: true, alertOnTrip: true },
  overrides: [],
};

beforeEach(() => {
  // Replace only storage I/O; the real service still decides every per-server outcome.
  vi.spyOn(destinationState, 'save').mockResolvedValue(undefined);
  vi.spyOn(destinationState, 'settle').mockResolvedValue(undefined);
  vi.spyOn(PunishmentModel, 'updateOne').mockReturnValue({
    exec: () => Promise.resolve({ matchedCount: 1 }),
  } as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  setDefaultGlobalModerationDeps(undefined);
});

interface Harness {
  deps: GlobalModerationDeps;
  sent: { serverId: string; command: string }[];
  records: RecordPunishmentInput[];
  admissions: PolicyAuditEvent[];
}

/** A real GlobalPunishmentService and ModerationPolicy over fake RCON, storage and identity. */
function harness(
  opts: {
    reply?: (serverId: string) => string | Promise<string>;
    disconnected?: string[];
    recordFails?: boolean;
  } = {},
): Harness {
  const sent: Harness['sent'] = [];
  const records: RecordPunishmentInput[] = [];
  const admissions: PolicyAuditEvent[] = [];
  const service = new GlobalPunishmentService({
    config: { servers, globalPunishments: { perServerTimeoutMs: 200 } },
    manager: {
      send: (serverId, command, options) => {
        options?.onDispatched?.();
        sent.push({ serverId, command });
        return Promise.resolve(opts.reply ? opts.reply(serverId) : OK);
      },
      getServerState: (serverId) => ({
        connected: !(opts.disconnected ?? []).includes(serverId),
      }),
    },
    recorder: {
      recordPunishment: (input) => {
        if (opts.recordFails) return Promise.reject(new Error('db down'));
        records.push(input);
        return Promise.resolve({
          duplicate: false,
          adminActionRecorded: true,
          punishment: {} as never,
        });
      },
      registerExpectedEcho: () => () => undefined,
    },
    activeLookup: { activeUntil: () => Promise.resolve(null) },
    now: () => NOW,
  });
  // Admission ids are unique, as the Mongo store's unique index makes them.
  const store: ModerationPolicyStore = {
    transact: (work) =>
      work({
        countPunishments: () => Promise.resolve(0),
        countAdminActions: () => Promise.resolve(0),
        append: (event) => {
          if (admissions.some((a) => a.id === event.id))
            return Promise.reject(new Error('E11000 duplicate key'));
          admissions.push(event);
          return Promise.resolve();
        },
      }),
    pendingNotifications: () => Promise.resolve([]),
    recordDelivery: () => Promise.resolve(),
  };
  const policy = new ModerationPolicy({
    limits,
    roles: [],
    servers: servers.map((s) => ({ id: s.id })),
    identities: {
      resolveIdentity: () =>
        Promise.resolve({
          canonicalKey: `discord:${ADMIN_ID}`,
          discordId: ADMIN_ID,
          displayName: 'Mod Joe',
        }),
    },
    getRoleIds: () => Promise.resolve([]),
    postAudit: () => Promise.resolve(),
    store,
    now: () => NOW,
  });
  return {
    deps: {
      service,
      policy,
      manager: {
        getOnlinePlayers: (serverId) =>
          serverId === 'eu1'
            ? [{ playFabId: BOB, name: 'Bob', ping: null, team: null, joinedAt: new Date() }]
            : [],
      },
    },
    sent,
    records,
    admissions,
  };
}

type Click = 'yes' | 'no' | null;

function context(
  values: Record<string, string | number | undefined>,
  opts: { click?: Click; interactionId?: string } = {},
): { ctx: CommandContext; replies: unknown[]; prompts: unknown[] } {
  const click = opts.click === undefined ? 'yes' : opts.click;
  const replies: unknown[] = [];
  const prompts: unknown[] = [];
  const interaction = {
    id: opts.interactionId ?? '900000000000000001',
    user: { id: ADMIN_ID, username: 'modjoe', globalName: 'Mod Joe' },
    options: {
      getString: (name: string) => {
        const value = values[name];
        return typeof value === 'string' ? value : null;
      },
      getInteger: (name: string) => {
        const value = values[name];
        return typeof value === 'number' ? value : null;
      },
    },
    editReply: (payload: { components?: unknown[] }) => {
      prompts.push(payload);
      const rows = JSON.parse(JSON.stringify(payload.components ?? [])) as {
        components: { custom_id: string }[];
      }[];
      const nonce = rows[0]?.components[0]?.custom_id.split(':')[1] ?? '';
      const collector = new EventEmitter() as EventEmitter & { stop: () => void };
      collector.stop = () => {
        collector.emit('end');
      };
      setImmediate(() => {
        if (click === null) {
          collector.emit('end');
          return;
        }
        collector.emit('collect', {
          customId: `prompt:${nonce}:${click}`,
          user: { id: ADMIN_ID },
          reply: () => Promise.resolve(),
          update: () => Promise.resolve(),
        });
      });
      return Promise.resolve({ createMessageComponentCollector: () => collector });
    },
  };
  const ctx = {
    interaction,
    config: { servers } as unknown as AppConfig,
    logger: pino({ level: 'silent' }),
    reply: (payload: unknown) => {
      replies.push(payload);
      return Promise.resolve();
    },
  } as unknown as CommandContext;
  return { ctx, replies, prompts };
}

function last(replies: unknown[]): { content: string; allowedMentions?: unknown } {
  const reply = replies.at(-1);
  return typeof reply === 'string'
    ? { content: reply }
    : (reply as { content: string; allowedMentions?: unknown });
}

async function run(
  command: SlashCommand,
  values: Record<string, string | number | undefined>,
  opts: { click?: Click; interactionId?: string } = {},
) {
  const c = context(values, opts);
  await command.execute(c.ctx);
  return c;
}

describe('/globalban, /globalmute, /globalunban, /globalunmute', () => {
  it('bans on every eligible server under one policy admission and records one GLOBAL row', async () => {
    const h = harness();
    const { replies } = await run(createGlobalBanCommand(h.deps), {
      player: BOB,
      duration: 60,
      reason: 'cheating',
    });
    expect(h.sent.map((s) => s.serverId).sort()).toEqual(['eu1', 'eu2', 'na2']);
    expect(h.sent[0]?.command).toBe(`ban ${BOB} 60 cheating`);
    expect(h.admissions).toHaveLength(1);
    expect(h.admissions[0]).toMatchObject({
      type: 'globalban',
      serverIds: ['eu1', 'eu2', 'na2'],
      durationMinutes: 60,
      playFabId: BOB,
    });
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).toMatchObject({
      serverId: 'GLOBAL',
      type: 'globalban',
      durationMinutes: 60,
      idempotencyKey: h.admissions[0]!.id,
      admin: { source: 'discord', discordId: ADMIN_ID, name: 'Mod Joe' },
    });
    const reply = last(replies);
    expect(reply.content.split('\n')[0]).toBe(
      'Done on the servers marked applied. Skipped servers were not changed.',
    );
    expect(reply.content).toContain('- NA 1: skipped (ignores global punishments)');
  });

  it('reports applied, skipped and failed per server and never calls a partial failure a success', async () => {
    const h = harness({
      disconnected: ['na2'],
      reply: (serverId) => (serverId === 'eu2' ? 'Player not found' : OK),
    });
    const { replies } = await run(createGlobalMuteCommand(h.deps), { player: BOB, duration: 30 });
    const reply = last(replies);
    const lines = reply.content.split('\n');
    expect(lines[0]).toBe(
      'Partial failure: it was not confirmed on every server. Check the servers below before retrying.',
    );
    expect(reply.content).not.toMatch(/\bDone\b/);
    expect(lines).toContain('- EU 1: applied');
    expect(lines).toContain('- EU \\*2\\*: failed: Player not found');
    expect(lines).toContain('- NA 1: skipped (ignores global punishments)');
    expect(lines).toContain('- NA 2: skipped (not connected)');
    // Only the confirmed server is on the GLOBAL row.
    expect(h.records[0]?.appliedServerIds).toEqual(['eu1']);
  });

  it.each([
    [
      { succeeded: 0, failed: 2, uncertain: 0, skipped: 1 },
      'Failed: it was not applied on any server.',
    ],
    [{ succeeded: 0, failed: 1, uncertain: 1, skipped: 0 }, 'Partial failure'],
    [{ succeeded: 2, failed: 1, uncertain: 0, skipped: 0 }, 'Partial failure'],
    [
      { succeeded: 0, failed: 0, uncertain: 0, skipped: 3 },
      'Not applied: every server was skipped.',
    ],
    [
      { succeeded: 3, failed: 0, uncertain: 0, skipped: 0, recorded: true },
      'Done on every server.',
    ],
    [
      { succeeded: 3, failed: 0, uncertain: 0, skipped: 0, recorded: false },
      'Applied, but not logged',
    ],
    [
      { succeeded: 3, failed: 0, uncertain: 0, skipped: 0, recorded: true, statePersisted: false },
      "Applied, but destination state wasn't saved",
    ],
  ])('status line for %j', (counts, expected) => {
    expect(globalStatusLine({ ...counts } as GlobalResult)).toContain(expected);
  });

  it('does not open with Done when every server applied but the GLOBAL row was not written', async () => {
    const h = harness({ recordFails: true });
    const { replies } = await run(createGlobalBanCommand(h.deps), { player: BOB, duration: 60 });
    expect(h.sent).toHaveLength(3);
    const content = last(replies).content;
    expect(content.split('\n')[0]).toBe(
      'Applied, but not logged: the punishment log could not be written, so it has no attribution and does not count toward ban limits.',
    );
    expect(content).not.toMatch(/\bDone\b/);
  });

  it('does not open with Done when every server applied but destination state was not saved', async () => {
    const h = harness();
    vi.mocked(destinationState.save).mockRejectedValueOnce(new Error('db down'));
    const { replies } = await run(createGlobalMuteCommand(h.deps), { player: BOB, duration: 60 });
    expect(h.sent).toHaveLength(3);
    expect(h.records).toHaveLength(1);
    const content = last(replies).content;
    expect(content.split('\n')[0]).toBe(
      "Applied, but destination state wasn't saved: verify the servers below before another action on this player.",
    );
    expect(content).not.toMatch(/\bDone\b/);
  });

  it('sends nothing when the shared policy denies it (ban limits)', async () => {
    const h = harness();
    // allowPermanent is false: a permanent global ban is over the limit.
    const { replies } = await run(createGlobalBanCommand(h.deps), { player: BOB, duration: 0 });
    expect(h.sent).toEqual([]);
    expect(h.records).toEqual([]);
    expect(last(replies).content).toMatch(
      /^Blocked by the moderation policy, so nothing was sent: /,
    );
  });

  it('refuses a global ban or mute without the policy instead of bypassing it', async () => {
    const h = harness();
    const withoutPolicy = { ...h.deps };
    delete withoutPolicy.policy;
    for (const command of [createGlobalBanCommand, createGlobalMuteCommand]) {
      const { replies } = await run(command(withoutPolicy), { player: BOB, duration: 60 });
      expect(last(replies).content).toMatch(/^Global moderation is not set up/);
    }
    expect(h.sent).toEqual([]);
  });

  it('does not admit or send the same interaction twice (duplicate-safe retry)', async () => {
    const h = harness();
    const command = createGlobalBanCommand(h.deps);
    const values = { player: BOB, duration: 60 };
    await run(command, values, { interactionId: '900000000000000010' });
    const retry = await run(command, values, { interactionId: '900000000000000010' });
    expect(h.admissions).toHaveLength(1);
    expect(h.sent).toHaveLength(3);
    expect(h.records).toHaveLength(1);
    expect(last(retry.replies).content).toMatch(/^Blocked by the moderation policy/);
    // A new interaction is a new operation.
    await run(command, values, { interactionId: '900000000000000011' });
    expect(h.admissions).toHaveLength(2);
    expect(h.records).toHaveLength(2);
  });

  it('retries of an unban reuse one GLOBAL row key, and a concurrent duplicate is refused', async () => {
    // The project's lib target predates Promise.withResolvers.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({ reply: () => gate.then(() => OK) });
    const command = createGlobalUnbanCommand(h.deps);
    const id = '900000000000000020';
    const first = run(command, { player: OFFLINE }, { interactionId: id });
    await vi.waitFor(() => expect(h.sent.length).toBeGreaterThan(0));
    const concurrent = await run(command, { player: OFFLINE }, { interactionId: id });
    expect(last(concurrent.replies).content).toBe(
      'This request is already running. Wait for its result instead of retrying.',
    );
    release();
    expect(last((await first).replies).content).toMatch(/^Done/);
    expect(h.sent).toHaveLength(3);
    await run(command, { player: OFFLINE }, { interactionId: id });
    expect(h.records.map((r) => r.idempotencyKey)).toEqual([
      globalOperationKey(id, 'globalunban'),
      globalOperationKey(id, 'globalunban'),
    ]);
    expect(h.records[0]).toMatchObject({ type: 'globalunban', serverId: 'GLOBAL' });
    expect(h.admissions).toEqual([]); // unbans are not policy-limited
  });

  it('derives a policy-valid UUID per interaction and type', () => {
    const key = globalOperationKey('900000000000000001', 'globalban');
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(globalOperationKey('900000000000000001', 'globalban')).toBe(key);
    expect(globalOperationKey('900000000000000001', 'globalmute')).not.toBe(key);
    expect(globalOperationKey('900000000000000002', 'globalban')).not.toBe(key);
  });

  it('sanitizes free text for RCON and escapes Discord output with mentions disabled', async () => {
    const h = harness();
    const { replies } = await run(createGlobalBanCommand(h.deps), {
      player: BOB,
      duration: 60,
      reason: 'spam\n@everyone [free](https://evil.example)\0',
    });
    for (const { command } of h.sent) {
      expect(command).not.toMatch(/[\n\0]/);
      expect(command).toBe(`ban ${BOB} 60 spam @everyone [free](https://evil.example)`);
    }
    const reply = last(replies);
    expect(reply.allowedMentions).toEqual({ parse: [] });
    expect(reply.content).not.toContain('@everyone');
    expect(reply.content).not.toContain('[free](https://evil.example)');
    expect(reply.content).toContain('EU \\*2\\*');
  });

  it('sends nothing when the confirmation is cancelled or times out', async () => {
    const h = harness();
    for (const click of ['no', null] as const) {
      const { replies } = await run(
        createGlobalMuteCommand(h.deps),
        { player: BOB, duration: 60 },
        { click },
      );
      expect(last(replies).content).toBe(
        click === 'no' ? 'Cancelled: nothing was done.' : 'Timed out: nothing was done.',
      );
    }
    expect(h.sent).toEqual([]);
    expect(h.admissions).toEqual([]);
  });

  it('rejects a bad duration and an unknown player before any prompt', async () => {
    const h = harness();
    const bad = await run(createGlobalBanCommand(h.deps), { player: BOB, duration: -1 });
    expect(last(bad.replies).content).toMatch(/^Duration must be/);
    const unknown = await run(createGlobalUnmuteCommand(h.deps), { player: 'nobody here' });
    expect(last(unknown.replies).content).toMatch(/^No player matches/);
    expect(bad.prompts).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it('replies when no server takes global punishments', async () => {
    const h = harness();
    const deps = {
      ...h.deps,
      service: { apply: vi.fn(), policyServerIds: () => [] },
    };
    const { replies } = await run(createGlobalUnmuteCommand(deps), { player: BOB });
    expect(last(replies).content).toBe(
      'Every server ignores global punishments, so nothing was done.',
    );
    expect(deps.service.apply).not.toHaveBeenCalled();
  });
});

describe('global moderation permissions', () => {
  const GUILD = '100000000000000001';
  const config = {
    discord: {
      guildId: GUILD,
      roles: [
        {
          name: 'Global',
          ids: ['200000000000000001'],
          commands: ['globalban', 'globalmute', 'globalunban', 'globalunmute'],
        },
        {
          name: 'EU mod',
          ids: ['200000000000000002'],
          commands: ['*'],
          servers: ['eu1', 'eu2', 'na1', 'na2'],
        },
      ],
    },
    servers,
  } as unknown as AppConfig;

  it.each([
    ['globalban', '200000000000000001', true],
    ['globalunmute', '200000000000000001', true],
    // Scoped to every server is still scoped: global commands need a bot-wide grant.
    ['globalban', '200000000000000002', false],
    ['globalmute', '200000000000000002', false],
    ['globalunban', '200000000000000002', false],
    ['globalunmute', '200000000000000002', false],
  ] as const)('/%s for role %s allowed=%s', async (commandName, role, allowed) => {
    const policyServerIds = vi.fn(() => []);
    setDefaultGlobalModerationDeps({
      service: { apply: vi.fn(), policyServerIds },
      policy: { execute: vi.fn() },
      manager: { getOnlinePlayers: () => [] },
    });
    const interaction = {
      id: '900000000000000030',
      commandName,
      guildId: GUILD,
      user: { id: ADMIN_ID, username: 'mod', globalName: 'Mod' },
      member: { roles: [role] },
      deferred: false,
      replied: false,
      options: { getString: () => BOB, getInteger: () => 60 },
      isChatInputCommand: () => true,
      isAutocomplete: () => false,
      isMessageComponent: () => false,
      inGuild: () => true,
      reply: vi.fn().mockResolvedValue(undefined),
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
    };
    // The real default registry and router, as production runs them.
    await createInteractionHandler({
      config,
      logger: pino({ level: 'silent' }),
      registry: new CommandRegistry(commands),
    })(interaction as unknown as Interaction);
    expect(policyServerIds).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (!allowed) expect(interaction.reply).toHaveBeenCalled();
  });

  it('registers the four commands without a server option', () => {
    const registry = new CommandRegistry(commands);
    for (const name of ['globalban', 'globalmute', 'globalunban', 'globalunmute']) {
      const command = registry.get(name);
      expect(command?.serverOption).toBeFalsy();
      expect(command?.access ?? 'restricted').toBe('restricted');
      expect(command?.data.options?.map((o) => o.name)).toEqual(
        name === 'globalban' || name === 'globalmute'
          ? ['player', 'duration', 'reason']
          : ['player', 'reason'],
      );
    }
  });
});
