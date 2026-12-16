import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema } from '../../config/index.js';
import type { CommandContext } from '../../discord/commands/types.js';
import { EscalationModel } from './escalation-store.js';
import {
  createEscalationResolveCommand,
  MongoEscalationRecoveryStore,
} from './escalation-recovery.js';

const OWNER = '100000000000000001';
const ID = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-12-16T08:00:00Z');
function harness(input: Record<string, string | undefined> = {}) {
  const store = {
    list: vi.fn().mockResolvedValue([]),
    resolve: vi.fn().mockResolvedValue({ id: ID }),
  };
  const reply = vi.fn().mockResolvedValue(undefined);
  const config = configSchema.parse({
    discord: { ownerId: OWNER, guildId: '100000000000000002', roles: [] },
    servers: [{ id: 'eu', name: 'EU', rcon: { host: '127.0.0.1', port: 27020 } }],
  });
  const ctx = {
    config,
    reply,
    interaction: {
      guildId: config.discord.guildId,
      user: { id: OWNER, username: 'Adam' },
      options: {
        getSubcommand: () => input.action ?? 'resolve',
        getString: (name: string) =>
          input[name] ??
          {
            request: ID,
            confirm: 'RESOLVE',
            note: 'Checked server and reconciled canonical audit',
          }[name],
      },
    },
  } as unknown as CommandContext;
  const command = createEscalationResolveCommand({ store, now: () => NOW });
  return { store, ctx, reply, command };
}
afterEach(() => vi.restoreAllMocks());
describe('owner escalation reconciliation', () => {
  it('resolves a saved request with owner attribution and an inspection note', async () => {
    const h = harness();
    await h.command.execute(h.ctx);
    expect(h.store.resolve).toHaveBeenCalledWith(
      ID,
      { id: OWNER, name: 'Adam' },
      'Checked server and reconciled canonical audit',
      NOW,
    );
    expect(h.reply).toHaveBeenCalledWith(expect.stringContaining('No RCON command'));
    expect(h.command.visibility).toBe('ephemeral');
    expect(h.command.data.default_member_permissions).toBe('0');
  });
  it.each(['non-owner', 'unset-owner', 'wrong-guild'])(
    'rejects %s before reading or changing requests',
    async (mode) => {
      const h = harness();
      if (mode === 'non-owner') Object.assign(h.ctx.interaction.user, { id: '100000000000000003' });
      if (mode === 'unset-owner') delete h.ctx.config.discord.ownerId;
      if (mode === 'wrong-guild') Object.assign(h.ctx.interaction, { guildId: null });
      await h.command.execute(h.ctx);
      expect(h.store.resolve).not.toHaveBeenCalled();
      expect(h.store.list).not.toHaveBeenCalled();
      expect(h.reply).toHaveBeenCalledWith(
        expect.stringContaining('Only the configured bot owner'),
      );
    },
  );
  it.each([
    { request: 'bad-id' },
    { confirm: 'resolve' },
    { note: '  ' },
    { note: 'x'.repeat(1001) },
  ])('requires a UUID, explicit confirmation and a bounded note: %j', async (input) => {
    const h = harness(input);
    await h.command.execute(h.ctx);
    expect(h.store.resolve).not.toHaveBeenCalled();
  });
  it('lists IDs for old requests whose message buttons are gone', async () => {
    const h = harness({ action: 'list' });
    h.store.list.mockResolvedValue([
      {
        id: ID,
        status: 'unknown',
        serverId: 'eu',
        playerId: 'AABBCCDDEEFF0011',
        banId: '123456789012345678901234',
        date: new Date(NOW.getTime() - 300000),
      },
    ]);
    await h.command.execute(h.ctx);
    expect(h.store.list).toHaveBeenCalledWith(NOW);
    expect(h.reply).toHaveBeenCalledWith(expect.stringContaining(ID));
    expect(h.reply).toHaveBeenCalledWith(expect.stringContaining('eu'));
    expect(h.reply).toHaveBeenCalledWith(expect.stringContaining('AABBCCDDEEFF0011'));
    expect(h.reply).toHaveBeenCalledWith(expect.stringContaining('123456789012345678901234'));
    expect(h.reply).toHaveBeenCalledWith(expect.stringContaining('5m'));
    expect(h.store.resolve).not.toHaveBeenCalled();
  });
  it('bounds and escapes recovery listings with long server names', async () => {
    const h = harness({ action: 'list' });
    h.store.list.mockResolvedValue(
      Array.from({ length: 20 }, () => ({
        id: ID,
        status: 'processing',
        serverId: '@everyone **' + 'x'.repeat(300),
        playerId: 'AABBCCDDEEFF0011',
        banId: '123456789012345678901234',
        date: NOW,
      })),
    );
    await h.command.execute(h.ctx);
    const reply = h.reply.mock.calls[0]?.[0] as string;
    expect(reply.length).toBeLessThanOrEqual(2000);
    expect(reply).not.toContain('@everyone');
    expect(reply).toContain('additional requests');
  });
  it('reports a lost race without claiming resolution', async () => {
    const h = harness();
    h.store.resolve.mockResolvedValue(null);
    await h.command.execute(h.ctx);
    expect(h.reply).toHaveBeenCalledWith(expect.stringContaining('not eligible'));
  });
  it('reports uncertain persistence without replaying a resolution', async () => {
    const h = harness();
    h.store.resolve.mockRejectedValue(new Error('DB down'));
    await h.command.execute(h.ctx);
    expect(h.reply).toHaveBeenCalledWith(expect.stringContaining('Re-read'));
    expect(h.store.resolve).toHaveBeenCalledTimes(1);
  });
  it('truncates raw server IDs before escaping to avoid partial escape sequences', async () => {
    const h = harness({ action: 'list' });
    h.store.list.mockResolvedValue([
      {
        id: ID,
        status: 'unknown',
        serverId: 'a'.repeat(47) + '_suffix',
        playerId: 'AABBCCDDEEFF0011',
        banId: '123456789012345678901234',
        date: NOW,
      },
    ]);
    await h.command.execute(h.ctx);
    expect(h.reply.mock.calls[0]?.[0]).toContain('Server: ' + 'a'.repeat(47) + '\\_; player:');
  });
  it('lists only eligible rows oldest first with a limit of twenty', async () => {
    const lean = vi.fn().mockResolvedValue([]);
    const limit = vi.fn().mockReturnValue({ lean });
    const sort = vi.fn().mockReturnValue({ limit });
    const find = vi.spyOn(EscalationModel, 'find').mockReturnValue({ sort } as never);
    await new MongoEscalationRecoveryStore().list(NOW);
    expect(find).toHaveBeenCalledWith({
      active: true,
      $or: [
        { status: 'unknown' },
        { status: 'processing', processingAt: { $lte: new Date(NOW.getTime() - 120000) } },
        {
          status: 'processing',
          processingAt: { $exists: false },
          date: { $lte: new Date(NOW.getTime() - 120000) },
        },
      ],
    });
    expect(sort).toHaveBeenCalledWith({ date: 1 });
    expect(limit).toHaveBeenCalledWith(20);
  });
  it('atomically resolves only active unknown or sufficiently old processing rows', async () => {
    const lean = vi.fn().mockResolvedValue({ id: ID });
    const update = vi.spyOn(EscalationModel, 'findOneAndUpdate').mockReturnValue({ lean } as never);
    await new MongoEscalationRecoveryStore().resolve(
      ID,
      { id: OWNER, name: 'Adam' },
      'Inspected',
      NOW,
    );
    expect(update).toHaveBeenCalledWith(
      {
        id: ID,
        active: true,
        $or: [
          { status: 'unknown' },
          { status: 'processing', processingAt: { $lte: new Date(NOW.getTime() - 120000) } },
          {
            status: 'processing',
            processingAt: { $exists: false },
            date: { $lte: new Date(NOW.getTime() - 120000) },
          },
        ],
      },
      {
        $set: {
          status: 'resolved',
          active: false,
          resolvedAt: NOW,
          resolvedById: OWNER,
          resolvedByName: 'Adam',
          resolutionReason: 'Inspected',
        },
      },
      { new: true },
    );
  });
});
