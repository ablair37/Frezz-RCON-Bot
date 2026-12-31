import { MessageFlags, PermissionFlagsBits, type Interaction } from 'discord.js';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../config/index.js';
import { AppealError, type Appeal } from '../../features/appeals/index.js';
import { CommandRegistry } from '../commands/registry.js';
import { createInteractionHandler } from '../router.js';
import { APPEAL_OPEN_ID, createAppealHandler, createAppealTransport } from './appeals.js';

const USER = '100000000000000001';
const PANEL = '100000000000000002';
const MESSAGE = '100000000000000003';
const GUILD = '100000000000000004';
const CATEGORY = '100000000000000005';
const TICKET_CHANNEL = '100000000000000006';
const BOT = '100000000000000007';
const ROLE = '100000000000000008';
const ID = '00000000-0000-4000-8000-000000000001';
const config = {
  discord: { guildId: GUILD, roles: [] },
  servers: [{ id: 'eu', name: 'EU 1' }],
  appeals: { enabled: true, channel: PANEL, category: CATEGORY, cooldownHours: 72 },
} as unknown as AppConfig;

function fake(customId: string, modal = false, channelId = PANEL) {
  const interaction = {
    id: 'interaction',
    customId,
    guildId: GUILD,
    channelId,
    message: { id: MESSAGE },
    user: { id: USER, username: 'player', globalName: 'Player' },
    deferred: false,
    replied: false,
    isButton: () => !modal,
    isModalSubmit: () => modal,
    isFromMessage: () => true,
    isMessageComponent: () => !modal,
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    fields: {
      getTextInputValue: (name: string): string =>
        ({ player: 'AABBCCDDEEFF0011', ban: 'eu', reason: 'Sorry' })[name] ?? '',
    },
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
    open: vi.fn().mockResolvedValue({
      ticket: { channelId: TICKET_CHANNEL, messageId: MESSAGE },
    }),
    prepareReview: vi.fn().mockResolvedValue({}),
    review: vi.fn().mockResolvedValue('Denied; the ban is unchanged.'),
    closeTicket: vi.fn().mockResolvedValue('Closing this ticket.'),
  };
}
type ModalJson = {
  custom_id: string;
  components: { components: { custom_id: string; required: boolean; max_length: number }[] }[];
};
const actor = { id: USER, name: 'Player' };

describe('Discord appeal controls', () => {
  it('opens an actor-bound appeal modal from the panel through the real router', async () => {
    const stub = service();
    const f = fake(APPEAL_OPEN_ID);
    const handle = createInteractionHandler({
      registry: new CommandRegistry([]),
      config,
      logger: pino({ enabled: false }),
      componentHandler: createAppealHandler(config, stub),
    });
    await handle(f.value);
    const modal = (f.interaction.showModal.mock.calls[0]![0] as { toJSON(): ModalJson }).toJSON();
    expect(modal.custom_id).toBe(`xapl:form:${USER}`);
    expect(modal.components.map((row) => row.components[0]!.custom_id)).toEqual([
      'player',
      'ban',
      'reason',
    ]);
    expect(modal.components[1]!.components[0]!.required).toBe(false);
    expect(f.interaction.reply).not.toHaveBeenCalled();
  });

  it('submits the form for its own actor only, from the panel channel', async () => {
    const stub = service();
    const handle = createAppealHandler(config, stub);
    const f = fake(`xapl:form:${USER}`, true);
    await handle(f.value);
    expect(stub.open).toHaveBeenCalledWith(actor, {
      player: 'AABBCCDDEEFF0011',
      ban: 'eu',
      reason: 'Sorry',
    });
    expect(f.interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(JSON.stringify(f.interaction.editReply.mock.calls)).toContain(`<#${TICKET_CHANNEL}>`);
    await handle(fake('xapl:form:100000000000000099', true).value);
    await handle(fake(`xapl:form:${USER}`, true, TICKET_CHANNEL).value);
    const detached = fake(`xapl:form:${USER}`, true);
    detached.interaction.isFromMessage = () => false;
    await handle(detached.value);
    expect(stub.open).toHaveBeenCalledTimes(1);
  });

  it('refuses panel buttons outside the panel channel, other guilds and disabled appeals', async () => {
    const stub = service();
    const handle = createAppealHandler(config, stub);
    const elsewhere = fake(APPEAL_OPEN_ID, false, TICKET_CHANNEL);
    await handle(elsewhere.value);
    expect(elsewhere.interaction.showModal).not.toHaveBeenCalled();
    const wrongGuild = fake(APPEAL_OPEN_ID);
    wrongGuild.interaction.guildId = 'other';
    await handle(wrongGuild.value);
    expect(wrongGuild.interaction.showModal).not.toHaveBeenCalled();
    const off = createAppealHandler(
      { ...config, appeals: { ...config.appeals, enabled: false } },
      stub,
    );
    const disabled = fake(APPEAL_OPEN_ID);
    await off(disabled.value);
    expect(disabled.interaction.showModal).not.toHaveBeenCalled();
    expect(disabled.interaction.reply).toHaveBeenCalled();
  });

  it('routes approval to the message-bound decision and rejects malformed ids', async () => {
    const stub = service();
    const handle = createAppealHandler(config, stub);
    const f = fake(`xapl:yes:${ID}`, false, TICKET_CHANNEL);
    await handle(f.value);
    expect(stub.review).toHaveBeenCalledWith(
      ID,
      actor,
      { channelId: TICKET_CHANNEL, messageId: MESSAGE },
      true,
    );
    expect(f.interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    await handle(fake('xapl:yes:bad').value);
    await handle(fake(`xapl:yes:${ID}:extra`).value);
    expect(stub.review).toHaveBeenCalledTimes(1);
  });

  it('opens an actor-bound optional-reason deny modal after a fresh permission check', async () => {
    const stub = service();
    const f = fake(`xapl:no:${ID}`, false, TICKET_CHANNEL);
    await createAppealHandler(config, stub)(f.value);
    expect(stub.prepareReview).toHaveBeenCalledWith(
      ID,
      actor,
      { channelId: TICKET_CHANNEL, messageId: MESSAGE },
      false,
    );
    const modal = (f.interaction.showModal.mock.calls[0]![0] as { toJSON(): ModalJson }).toJSON();
    expect(modal.custom_id).toBe(`xapl:deny:${ID}:${USER}`);
    expect(modal.custom_id.length).toBeLessThanOrEqual(100);
    expect(modal.components[0]!.components[0]).toMatchObject({ required: false, max_length: 1000 });
    expect(stub.review).not.toHaveBeenCalled();
  });

  it('replies instead of opening a deny modal when the check fails or the appeal is decided', async () => {
    const stub = service();
    const handle = createAppealHandler(config, stub);
    stub.prepareReview.mockResolvedValueOnce('This appeal is already denied.');
    const decided = fake(`xapl:no:${ID}`, false, TICKET_CHANNEL);
    await handle(decided.value);
    expect(decided.interaction.showModal).not.toHaveBeenCalled();
    expect(JSON.stringify(decided.interaction.reply.mock.calls)).toContain('already denied');
    stub.prepareReview.mockRejectedValueOnce(
      new AppealError('You do not have the appeals permission for this ban.'),
    );
    const revoked = fake(`xapl:no:${ID}`, false, TICKET_CHANNEL);
    await handle(revoked.value);
    expect(revoked.interaction.showModal).not.toHaveBeenCalled();
    expect(JSON.stringify(revoked.interaction.reply.mock.calls)).toContain('appeals permission');
  });

  it.each(['Too harsh', ''])(
    'submits deny reason %j for the modal’s own actor only',
    async (reason) => {
      const stub = service();
      const handle = createAppealHandler(config, stub);
      const f = fake(`xapl:deny:${ID}:${USER}`, true, TICKET_CHANNEL);
      f.interaction.fields.getTextInputValue = () => reason;
      await handle(f.value);
      expect(stub.review).toHaveBeenCalledWith(
        ID,
        actor,
        { channelId: TICKET_CHANNEL, messageId: MESSAGE },
        false,
        reason,
      );
      await handle(fake(`xapl:deny:${ID}:100000000000000099`, true, TICKET_CHANNEL).value);
      expect(stub.review).toHaveBeenCalledTimes(1);
    },
  );

  it('[S3] routes the Close button to the service, bound to its ticket channel', async () => {
    const stub = service();
    const handle = createAppealHandler(config, stub);
    const f = fake(`xapl:close:${ID}`, false, TICKET_CHANNEL);
    await handle(f.value);
    expect(f.interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(stub.closeTicket).toHaveBeenCalledWith(ID, actor, TICKET_CHANNEL);
    // The channel is gone once closed: a failed reply must not throw.
    const gone = fake(`xapl:close:${ID}`, false, TICKET_CHANNEL);
    gone.interaction.editReply.mockRejectedValue(new Error('Unknown Channel'));
    expect(await handle(gone.value)).toBe(true);
    await handle(fake('xapl:close:bad', false, TICKET_CHANNEL).value);
    expect(stub.closeTicket).toHaveBeenCalledTimes(2);
  });

  it('hides internal errors and ignores other components', async () => {
    const stub = service();
    stub.review.mockRejectedValue(new Error('secret mongo detail'));
    const handle = createAppealHandler(config, stub);
    const f = fake(`xapl:yes:${ID}`, false, TICKET_CHANNEL);
    await handle(f.value);
    expect(JSON.stringify(f.interaction.editReply.mock.calls)).not.toContain('secret');
    expect(await handle(fake('xesc:yes:whatever').value)).toBe(false);
  });
});

describe('appeal ticket transport', () => {
  function transport() {
    const rest = {
      get: vi.fn().mockResolvedValue({ embeds: [{ title: 'Ban appeal' }] }),
      post: vi
        .fn()
        .mockResolvedValueOnce({ id: TICKET_CHANNEL })
        .mockResolvedValue({ id: MESSAGE }),
      patch: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    return { rest, ...createAppealTransport(config, rest, () => BOT) };
  }
  const appeal = {
    id: ID,
    banId: '123456789012345678901234',
    banServerId: 'eu',
    banType: 'ban',
    banDurationMinutes: 0,
    banDate: new Date(0),
    banReason: '@here [phish](https://evil.example)',
    playFabId: 'AABBCCDDEEFF0011',
    playerName: '@everyone',
    openerId: USER,
    openerName: '<@&123> **bold**',
    openerLinked: false,
    reason: '@everyone [Free Nitro](https://evil.example) <@&100000000000000008>',
    status: 'open',
    active: true,
    date: new Date(0),
    ticket: { channelId: TICKET_CHANNEL, messageId: MESSAGE },
    history: [],
  } as Appeal;

  it('creates a private channel for the player, appeals staff and the bot only', async () => {
    const t = transport();
    expect(await t.createTicket(appeal, [ROLE])).toEqual({
      channelId: TICKET_CHANNEL,
      messageId: MESSAGE,
    });
    const [route, { body }] = t.rest.post.mock.calls[0] as [
      string,
      { body: { name: string; parent_id: string; permission_overwrites: object[] } },
    ];
    expect(route).toBe(`/guilds/${GUILD}/channels`);
    expect(body.parent_id).toBe(CATEGORY);
    expect(body.name).toBe('appeal-00000000');
    const view = String(PermissionFlagsBits.ViewChannel);
    expect(body.permission_overwrites).toEqual([
      { id: GUILD, type: 0, deny: view },
      expect.objectContaining({ id: BOT, type: 1 }),
      expect.objectContaining({ id: USER, type: 1 }),
      expect.objectContaining({ id: ROLE, type: 0 }),
    ]);
  });

  it('escapes all user text and pings only the opener and staff roles', async () => {
    const t = transport();
    await t.createTicket(appeal, [ROLE]);
    const message = t.rest.post.mock.calls[1]![1] as {
      body: { allowed_mentions: unknown; components: unknown[]; embeds: unknown[] };
    };
    expect(message.body.allowed_mentions).toEqual({ parse: [], users: [USER], roles: [ROLE] });
    const embeds = JSON.stringify(message.body.embeds);
    expect(embeds).not.toContain('@everyone');
    expect(embeds).not.toContain('@here');
    expect(embeds).not.toContain('[Free Nitro](https://evil.example)');
    expect(embeds).not.toContain('<@&100000000000000008>');
    expect(JSON.stringify(message.body.components)).toContain(`xapl:yes:${ID}`);
  });

  it('deletes a half-made ticket channel when the decision message fails', async () => {
    const t = transport();
    t.rest.post
      .mockReset()
      .mockResolvedValueOnce({ id: TICKET_CHANNEL })
      .mockRejectedValue(new Error('x'));
    await expect(t.createTicket(appeal, [ROLE])).rejects.toThrow();
    expect(t.rest.delete).toHaveBeenCalledWith(`/channels/${TICKET_CHANNEL}`);
  });

  it('[C5] deletes a channel whose creation completes after the creation timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const t = transport();
      let complete!: (value: { id: string }) => void;
      t.rest.post
        .mockReset()
        .mockImplementationOnce(() => new Promise((resolve) => (complete = resolve)));
      const result = t.createTicket(appeal, [ROLE]).catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(5001);
      expect(await result).toBeInstanceOf(Error);
      complete({ id: TICKET_CHANNEL });
      await vi.advanceTimersByTimeAsync(1);
      expect(t.rest.delete).toHaveBeenCalledWith(`/channels/${TICKET_CHANNEL}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('[C5] lists only appeal ticket channels in the category, and deletes by id', async () => {
    const t = transport();
    t.rest.get.mockResolvedValueOnce([
      { id: TICKET_CHANNEL, parent_id: CATEGORY, topic: `Ban appeal ${ID}` },
      { id: '100000000000000060', parent_id: CATEGORY, topic: 'Staff chat' },
      { id: '100000000000000061', parent_id: '100000000000000062', topic: `Ban appeal ${ID}` },
      { id: '100000000000000063', parent_id: CATEGORY, topic: null },
    ]);
    expect(await t.listTickets()).toEqual([{ channelId: TICKET_CHANNEL, appealId: ID }]);
    expect(t.rest.get).toHaveBeenCalledWith(`/guilds/${GUILD}/channels`);
    await t.deleteTicket(TICKET_CHANNEL);
    expect(t.rest.delete).toHaveBeenCalledWith(`/channels/${TICKET_CHANNEL}`);
  });

  it('[S3] offers staff a Close button once the appeal is decided, not while unknown', async () => {
    const t = transport();
    t.rest.post.mockReset().mockResolvedValue({ id: MESSAGE });
    await t.update({ ...appeal, status: 'denied', active: false, outcome: 'Denied.' });
    await t.update({ ...appeal, status: 'unknown', active: true, outcome: 'Unknown.' });
    const [decided, unknown] = t.rest.post.mock.calls.map(
      (call) => (call[1] as { body: { components?: unknown[] } }).body.components,
    );
    expect(JSON.stringify(decided)).toContain(`xapl:close:${ID}`);
    expect(unknown ?? []).toEqual([]);
  });

  it('clears buttons and tells the player the outcome with escaped reasons', async () => {
    const t = transport();
    t.rest.post.mockReset().mockResolvedValue({ id: MESSAGE });
    await t.update({
      ...appeal,
      status: 'denied',
      outcome: 'Denied; the ban is unchanged.',
      reviewerId: '100000000000000009',
      reviewerName: '@everyone',
      denialReason: '[Free Nitro](https://evil.example) @here',
    });
    const patch = t.rest.patch.mock.calls[0]![1] as { body: { components: unknown[] } };
    expect(patch.body.components).toEqual([]);
    const notice = t.rest.post.mock.calls[0]![1] as {
      body: { content: string; allowed_mentions: unknown };
    };
    expect(notice.body.allowed_mentions).toEqual({ parse: [], users: [USER] });
    expect(notice.body.content).toContain('**denied**');
    const all = JSON.stringify([t.rest.patch.mock.calls, t.rest.post.mock.calls]);
    expect(all).not.toContain('[Free Nitro](https://evil.example)');
    expect(all).not.toContain('@here');
    expect(all).not.toContain('@everyone');
  });

  it('pins one panel and reuses an existing pinned panel', async () => {
    const t = transport();
    t.rest.get.mockResolvedValueOnce({ items: [], has_more: false });
    t.rest.post.mockReset().mockResolvedValue({ id: MESSAGE });
    expect(await t.ensurePanel()).toEqual({ channelId: PANEL, messageId: MESSAGE });
    expect(JSON.stringify(t.rest.post.mock.calls)).toContain(APPEAL_OPEN_ID);
    expect(t.rest.put).toHaveBeenCalledWith(`/channels/${PANEL}/messages/pins/${MESSAGE}`);
    t.rest.get.mockResolvedValueOnce({
      items: [
        {
          message: {
            id: '100000000000000099',
            author: { id: BOT },
            components: [{ components: [{ custom_id: APPEAL_OPEN_ID }] }],
          },
        },
      ],
      has_more: false,
    });
    expect(await t.ensurePanel()).toEqual({ channelId: PANEL, messageId: '100000000000000099' });
    expect(t.rest.post).toHaveBeenCalledTimes(1);
  });

  it('posts no panel when its signal aborts after the pins read', async () => {
    const t = transport();
    const controller = new AbortController();
    let release!: (pins: unknown) => void;
    t.rest.get.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const ensuring = t.ensurePanel(controller.signal);
    expect(t.rest.get).toHaveBeenCalledOnce();
    controller.abort();
    release({ items: [], has_more: false });
    expect(await ensuring).toBeUndefined();
    expect(t.rest.post).not.toHaveBeenCalled();
    expect(t.rest.put).not.toHaveBeenCalled();
  });
});
