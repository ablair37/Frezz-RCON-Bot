import { describe, expect, it, vi } from 'vitest';
import { MessageFlags, type Interaction } from 'discord.js';
import { pino } from 'pino';
import type { AppConfig } from '../../config/index.js';
import type { EscalationService } from '../../features/moderation/escalation.js';
import type { EscalationRequest } from '../../features/moderation/escalation-store.js';
import type { PersistedPunishment } from '../../features/moderation/types.js';
import { createInteractionHandler } from '../router.js';
import { CommandRegistry } from '../commands/registry.js';
import { createEscalationHandler, createEscalationTransport } from './escalation.js';

const USER = '100000000000000001';
const CHANNEL = '100000000000000002';
const MESSAGE = '100000000000000003';
const GUILD = '100000000000000004';
const BAN = '123456789012345678901234';
const ID = '00000000-0000-4000-8000-000000000001';
const config = {
  discord: { guildId: GUILD },
  servers: [{ id: 'eu', logChannels: { punishments: CHANNEL, escalation: '100000000000000005' } }],
} as AppConfig;
function fake(customId: string, modal = false) {
  const interaction = {
    id: 'interaction',
    customId,
    guildId: GUILD,
    channelId: CHANNEL,
    message: { id: MESSAGE },
    user: { id: USER, username: 'Mod' },
    deferred: false,
    replied: false,
    isButton: () => !modal,
    isModalSubmit: () => modal,
    isMessageComponent: () => !modal,
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    fields: { getTextInputValue: (name: string) => (name === 'minutes' ? '120' : 'Reason') },
    reply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockImplementation(() => {
      interaction.deferred = true;
      return Promise.resolve();
    }),
    showModal: vi.fn().mockResolvedValue(undefined),
  };
  return { interaction, value: interaction as unknown as Interaction };
}
function service() {
  return {
    prepare: vi.fn().mockResolvedValue({}),
    submit: vi.fn().mockResolvedValue({}),
    review: vi.fn().mockResolvedValue('Approved and audited.'),
  };
}
describe('Discord escalation controls', () => {
  it('opens an actor-bound modal through the real interaction router', async () => {
    const stub = service();
    const f = fake(`xesc:req:${BAN}`);
    const componentHandler = createEscalationHandler(config, stub as unknown as EscalationService);
    const handle = createInteractionHandler({
      registry: new CommandRegistry([]),
      config,
      logger: pino({ enabled: false }),
      componentHandler,
    });
    await handle(f.value);
    expect(f.interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = f.interaction.showModal.mock.calls[0]?.[0] as { toJSON(): { custom_id: string } };
    expect(modal.toJSON().custom_id).toBe(`xesc:form:${BAN}:${CHANNEL}:${MESSAGE}:${USER}`);
    expect(modal.toJSON().custom_id.length).toBeLessThanOrEqual(100);
    expect(f.interaction.reply).not.toHaveBeenCalled();
  });
  it('submits a bound modal and defers ephemerally', async () => {
    const stub = service();
    const f = fake(`xesc:form:${BAN}:${CHANNEL}:${MESSAGE}:${USER}`, true);
    await createEscalationHandler(config, stub as unknown as EscalationService)(f.value);
    expect(stub.submit).toHaveBeenCalledWith(
      BAN,
      { id: USER, name: 'Mod' },
      { channelId: CHANNEL, messageId: MESSAGE },
      '120',
      'Reason',
    );
    expect(f.interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(f.interaction.editReply).toHaveBeenCalledTimes(1);
  });
  it('rejects other users, wrong guilds and malformed IDs before service calls', async () => {
    const stub = service();
    const handle = createEscalationHandler(config, stub as unknown as EscalationService);
    await handle(fake(`xesc:form:${BAN}:${CHANNEL}:${MESSAGE}:100000000000000099`, true).value);
    const wrong = fake(`xesc:req:${BAN}`);
    wrong.interaction.guildId = 'other';
    await handle(wrong.value);
    await handle(fake('xesc:yes:bad').value);
    expect(stub.prepare).not.toHaveBeenCalled();
    expect(stub.submit).not.toHaveBeenCalled();
    expect(stub.review).not.toHaveBeenCalled();
  });
  it.each(['yes', 'no'])('routes %s to the stored-message decision boundary', async (decision) => {
    const stub = service();
    const f = fake(`xesc:${decision}:${ID}`);
    await createEscalationHandler(config, stub as unknown as EscalationService)(f.value);
    expect(stub.review).toHaveBeenCalledWith(
      ID,
      { id: USER, name: 'Mod' },
      { channelId: CHANNEL, messageId: MESSAGE },
      decision === 'yes',
    );
  });
  it('handles internal errors without exposing database details and ignores other components', async () => {
    const stub = service();
    stub.review.mockRejectedValue(new Error('secret connection detail'));
    const f = fake(`xesc:yes:${ID}`);
    const handle = createEscalationHandler(config, stub as unknown as EscalationService);
    await handle(f.value);
    expect(JSON.stringify(f.interaction.editReply.mock.calls)).not.toContain('secret');
    expect(await handle(fake('another:button').value)).toBe(false);
  });
});
describe('bot-authored escalation reports', () => {
  function transport() {
    const rest = {
      post: vi.fn().mockResolvedValue({ id: MESSAGE }),
      get: vi.fn().mockResolvedValue({ embeds: [{ title: 'Original' }] }),
      patch: vi.fn().mockResolvedValue(undefined),
    };
    return { rest, ...createEscalationTransport(config, rest) };
  }
  const ban = { id: BAN, type: 'ban', serverId: 'eu', durationMinutes: 60 } as PersistedPunishment;
  it('adds request buttons only to configured local timed bans', async () => {
    const t = transport();
    const payload = { embeds: [], allowed_mentions: { parse: [] as [] } };
    expect(await t.report(ban, payload)).toBe(true);
    expect(JSON.stringify(t.rest.post.mock.calls)).toContain(`xesc:req:${BAN}`);
    expect(await t.report({ ...ban, durationMinutes: 0 }, payload)).toBe(false);
    expect(await t.report({ ...ban, type: 'globalban' }, payload)).toBe(false);
    expect(await t.report({ ...ban, serverId: 'missing' }, payload)).toBe(false);
    expect(t.rest.post).toHaveBeenCalledTimes(1);
  });
  it('escapes request text and updates both original and review messages after a decision', async () => {
    const t = transport();
    const request = {
      id: ID,
      playerId: 'AABBCCDDEEFF0011',
      playerName: '[link](evil)',
      serverId: 'eu',
      requesterName: '@everyone',
      requesterId: USER,
      originalMinutes: 60,
      requestedMinutes: 0,
      reason: '@here [link](evil)',
      expiresAt: new Date(0),
      source: { channelId: CHANNEL, messageId: MESSAGE },
      notification: { channelId: CHANNEL, messageId: '100000000000000006' },
      status: 'denied',
      reviewerId: USER,
      reviewerName: 'Head',
      outcome: 'Denied',
    } as EscalationRequest;
    await t.post(request, CHANNEL, [USER]);
    const serialized = JSON.stringify(t.rest.post.mock.calls);
    expect(serialized).not.toContain('@everyone');
    expect(serialized).not.toContain('@here');
    expect(serialized).toContain('xesc:yes:');
    expect(serialized).toContain('Permanent');
    await t.update(request);
    expect(t.rest.patch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(t.rest.patch.mock.calls)).toContain('"components":[]');
    expect(JSON.stringify(t.rest.patch.mock.calls)).toContain('Original');
    expect(JSON.stringify(t.rest.patch.mock.calls)).toContain('Denied');
  });
});
