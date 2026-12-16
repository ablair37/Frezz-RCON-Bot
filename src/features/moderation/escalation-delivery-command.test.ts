import { describe, expect, it, vi } from 'vitest';
import { configSchema } from '../../config/index.js';
import type { CommandContext } from '../../discord/commands/types.js';
import { createEscalationDeliveryCommand } from './escalation-delivery-command.js';
import type { EscalationStore } from './escalation-store.js';

const OWNER = '100000000000000001';
function harness(action = 'list') {
  const store = {
    deliveryCandidates: vi.fn().mockResolvedValue([]),
    failDelivery: vi.fn().mockResolvedValue(null),
    get: vi.fn().mockResolvedValue(null),
    deliveryUpdated: vi.fn().mockResolvedValue(undefined),
  };
  const update = vi.fn().mockResolvedValue(undefined);
  const reply = vi.fn().mockResolvedValue(undefined);
  const config = configSchema.parse({
    discord: { guildId: '100000000000000002', ownerId: OWNER },
    servers: [{ id: 'eu', name: 'EU', rcon: { host: '127.0.0.1', port: 27020 } }],
  });
  const ctx = {
    config,
    reply,
    interaction: {
      guildId: config.discord.guildId,
      user: { id: OWNER },
      options: { getSubcommand: () => action, getString: () => null },
    },
  } as unknown as CommandContext;
  const command = createEscalationDeliveryCommand({
    store: store as unknown as EscalationStore,
    update,
    now: () => 60_000,
  });
  return { store, update, reply, ctx, command };
}
describe('owner escalation delivery recovery', () => {
  it.each(['non-owner', 'wrong-guild'])(
    'rejects %s before any database operation',
    async (kind) => {
      const h = harness('recover');
      if (kind === 'non-owner') Object.assign(h.ctx.interaction.user, { id: '100000000000000099' });
      else Object.assign(h.ctx.interaction, { guildId: '100000000000000098' });
      await h.command.execute(h.ctx);
      expect(h.store.deliveryCandidates).not.toHaveBeenCalled();
      expect(h.store.failDelivery).not.toHaveBeenCalled();
      expect(h.command.data.default_member_permissions).toBe('0');
      expect(h.command.visibility).toBe('ephemeral');
    },
  );
  it('inspects an exact UUID even after its cleanup queue entry is complete', async () => {
    const h = harness();
    const id = '00000000-0000-4000-8000-000000000001';
    Object.assign(h.ctx.interaction.options, { getString: () => id });
    h.store.get.mockResolvedValue({
      id,
      status: 'failed',
      serverId: 'eu',
      deliveryFailed: true,
      deliveryNeedsUpdate: false,
    });
    await h.command.execute(h.ctx);
    expect(h.store.get).toHaveBeenCalledWith(id);
    expect((h.reply.mock.calls[0]![0] as { content: string }).content).toContain(`${id} | failed`);
    expect(h.store.deliveryCandidates).not.toHaveBeenCalled();
  });
  it('lists bounded escaped UUIDs without changing stored state', async () => {
    const h = harness();
    h.store.deliveryCandidates.mockResolvedValue(
      Array.from({ length: 20 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        status: 'delivering',
        serverId: '@everyone___',
      })),
    );
    await h.command.execute(h.ctx);
    const payload = h.reply.mock.calls[0]![0] as { content: string; allowedMentions: unknown };
    expect(payload.content.length).toBeLessThanOrEqual(2000);
    expect(payload.content).not.toContain('@everyone');
    expect(payload.content).toContain('00000000-0000-4000-8000-000000000000');
    expect(payload.allowedMentions).toEqual({ parse: [] });
    expect(h.store.failDelivery).not.toHaveBeenCalled();
  });
  it('retries a durable message edit and acknowledges only that notification', async () => {
    const h = harness('recover');
    const notification = { channelId: '100000000000000003', messageId: '100000000000000004' };
    const row = {
      id: 'request',
      status: 'failed',
      deliveryFailed: true,
      deliveryNeedsUpdate: true,
      notification,
    };
    h.store.deliveryCandidates.mockResolvedValueOnce([row]).mockResolvedValue([]);
    h.store.get.mockResolvedValue(row);
    await h.command.execute(h.ctx);
    expect(h.update).toHaveBeenCalledWith(row);
    expect(h.store.deliveryUpdated).toHaveBeenCalledWith('request', notification);
    expect((h.reply.mock.calls[0]![0] as { content: string }).content).toContain(
      'No stale deliveries',
    );
  });
  it('does not acknowledge a failed message edit', async () => {
    const h = harness('recover');
    const row = {
      id: 'request',
      status: 'failed',
      serverId: 'eu',
      deliveryFailed: true,
      deliveryNeedsUpdate: true,
      notification: { channelId: 'channel', messageId: 'message' },
    };
    h.store.deliveryCandidates.mockResolvedValue([row]);
    h.store.get.mockResolvedValue(row);
    h.update.mockRejectedValue(new Error('offline'));
    await h.command.execute(h.ctx);
    expect(h.store.deliveryUpdated).not.toHaveBeenCalled();
    expect((h.reply.mock.calls[0]![0] as { content: string }).content).toContain(
      'message edit pending',
    );
  });
});
