import {
  ActionRowBuilder,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  Routes,
  TextInputBuilder,
  TextInputStyle,
  type APIMessage,
  type Interaction,
  type REST,
  type RESTGetAPIChannelMessagesPinsResult,
} from 'discord.js';
import type { AppConfig } from '../../config/index.js';
import {
  AppealError,
  appealBound,
  GLOBAL_SCOPE,
  type Appeal,
  type AppealService,
  type MessageLocation,
  type TicketChannel,
} from '../../features/appeals/index.js';
import { escapeDiscordText } from '../../features/moderation/report.js';

/** One line, markdown and masked links escaped; mentions are also neutralised by allowed_mentions. */
const safe = (value: string, max = 200) =>
  escapeDiscordText(value).replace(/@/g, '@​').slice(0, max);
const SNOWFLAKE = /^\d{17,20}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const APPEAL_OPEN_ID = 'xapl:open';
const TICKET_TOPIC =
  /^Ban appeal ([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;

type AppealConfig = Pick<AppConfig, 'discord' | 'servers' | 'appeals'>;
const MEMBER_ALLOW = String(
  PermissionFlagsBits.ViewChannel |
    PermissionFlagsBits.SendMessages |
    PermissionFlagsBits.ReadMessageHistory,
);
const BOT_ALLOW = String(
  PermissionFlagsBits.ViewChannel |
    PermissionFlagsBits.SendMessages |
    PermissionFlagsBits.ReadMessageHistory |
    PermissionFlagsBits.EmbedLinks,
);

function serverLabel(config: AppealConfig, serverId: string): string {
  if (serverId === GLOBAL_SCOPE) return 'Global (all servers)';
  return safe(config.servers.find((s) => s.id === serverId)?.name ?? serverId, 100);
}

function decisionButtons(id: string) {
  return [
    {
      type: 1 as const,
      components: [
        { type: 2 as const, style: 3 as const, label: 'Approve', custom_id: `xapl:yes:${id}` },
        { type: 2 as const, style: 4 as const, label: 'Deny', custom_id: `xapl:no:${id}` },
      ],
    },
  ];
}

function closeButton(id: string) {
  return [
    {
      type: 1 as const,
      components: [
        {
          type: 2 as const,
          style: 2 as const,
          label: 'Close ticket',
          custom_id: `xapl:close:${id}`,
        },
      ],
    },
  ];
}

export function createAppealTransport(
  config: AppealConfig,
  rest: Pick<REST, 'get' | 'post' | 'patch' | 'put' | 'delete'>,
  /** The bot's own user id (client.user.id once logged in); given view access to tickets. */
  botUserId: () => string | undefined,
) {
  /**
   * Post and pin the "Appeal a ban" panel unless a pinned one already exists. Returns undefined,
   * posting nothing, if `signal` aborted before the post; a post already sent is still pinned.
   */
  async function ensurePanel(signal?: AbortSignal): Promise<MessageLocation | undefined> {
    const channelId = config.appeals.channel;
    if (!config.appeals.enabled || !channelId) throw new Error('Appeals are not configured');
    const pins = (await appealBound(
      rest.get(Routes.channelMessagesPins(channelId)),
    )) as RESTGetAPIChannelMessagesPinsResult;
    const existing = pins.items.find(
      (pin) =>
        pin.message.author.id === botUserId() &&
        JSON.stringify(pin.message.components ?? []).includes(`"${APPEAL_OPEN_ID}"`),
    );
    if (existing) return { channelId, messageId: existing.message.id };
    if (signal?.aborted) return undefined;
    const message = (await appealBound(
      rest.post(Routes.channelMessages(channelId), {
        body: {
          allowed_mentions: { parse: [] },
          embeds: [
            {
              title: 'Appeal a ban',
              description:
                'Banned on one of our servers? Press the button, then give your PlayFab ID (or in-game name), which server banned you, and why the ban should be lifted. A private ticket opens that only you and the appeals staff can see.',
            },
          ],
          components: [
            {
              type: 1,
              components: [{ type: 2, style: 1, label: 'Appeal a ban', custom_id: APPEAL_OPEN_ID }],
            },
          ],
        },
      }),
    )) as APIMessage;
    await appealBound(rest.put(Routes.channelMessagesPin(channelId, message.id)));
    return { channelId, messageId: message.id };
  }

  async function deleteTicket(channelId: string): Promise<void> {
    await appealBound(rest.delete(Routes.channel(channelId)));
  }

  /** Appeal ticket channels in the category, recognised by the appeal id in their topic. */
  async function listTickets(): Promise<TicketChannel[]> {
    const category = config.appeals.category;
    if (!category) return [];
    const channels = (await appealBound(
      rest.get(Routes.guildChannels(config.discord.guildId)),
    )) as { id: string; parent_id?: string | null; topic?: string | null }[];
    return channels.flatMap((channel) => {
      const match = channel.parent_id === category ? TICKET_TOPIC.exec(channel.topic ?? '') : null;
      return match ? [{ channelId: channel.id, appealId: match[1]! }] : [];
    });
  }

  /** A private channel in the appeals category: the player, appeals staff and the bot only. */
  async function createTicket(appeal: Appeal, staffRoleIds: string[]): Promise<MessageLocation> {
    const category = config.appeals.category;
    const bot = botUserId();
    if (!config.appeals.enabled || !category || !bot) throw new Error('Appeals are not ready');
    const guildId = config.discord.guildId;
    const creating = rest.post(Routes.guildChannels(guildId), {
      body: {
        // Never the player's chosen name: channel names are visible in audit logs and lists.
        name: `appeal-${appeal.id.slice(0, 8)}`,
        type: ChannelType.GuildText,
        parent_id: category,
        topic: `Ban appeal ${appeal.id}`,
        permission_overwrites: [
          {
            id: guildId,
            type: OverwriteType.Role,
            deny: String(PermissionFlagsBits.ViewChannel),
          },
          { id: bot, type: OverwriteType.Member, allow: BOT_ALLOW },
          { id: appeal.openerId, type: OverwriteType.Member, allow: MEMBER_ALLOW },
          ...staffRoleIds.map((id) => ({ id, type: OverwriteType.Role, allow: MEMBER_ALLOW })),
        ],
      },
      reason: `Ban appeal ${appeal.id}`,
    }) as Promise<{ id: string }>;
    let channel: { id: string };
    try {
      channel = await appealBound(creating);
    } catch (error) {
      // The timeout does not cancel Discord's request: delete the channel if it lands later.
      creating.then(
        (late) => void deleteTicket(late.id).catch(() => undefined),
        () => undefined,
      );
      throw error;
    }
    try {
      const ban = appeal.banDurationMinutes;
      const message = (await appealBound(
        rest.post(Routes.channelMessages(channel.id), {
          body: {
            content: [`<@${appeal.openerId}>`, ...staffRoleIds.map((id) => `<@&${id}>`)].join(' '),
            allowed_mentions: { parse: [], users: [appeal.openerId], roles: staffRoleIds },
            embeds: [
              {
                title: 'Ban appeal',
                fields: [
                  {
                    name: 'Player',
                    value: `${safe(appeal.playerName, 100)} (${appeal.playFabId})`,
                  },
                  {
                    name: 'Ban',
                    value: [
                      `${serverLabel(config, appeal.banServerId)}; ${ban === undefined ? 'duration unknown' : ban === 0 ? 'permanent' : `${ban} minutes`}`,
                      `Banned ${new Date(appeal.banDate).toISOString()} (record ${appeal.banId})`,
                      ...(appeal.banReason ? [`Ban reason: ${safe(appeal.banReason, 300)}`] : []),
                    ].join('\n'),
                  },
                  {
                    name: 'Opened by',
                    value: `${safe(appeal.openerName, 100)} (${appeal.openerId}); ${appeal.openerLinked ? 'Discord account linked to this player' : 'Discord account not linked to this player'}`,
                  },
                  { name: 'Appeal', value: safe(appeal.reason, 1000) || '-' },
                ],
                footer: { text: `Appeal ${appeal.id}` },
              },
            ],
            components: decisionButtons(appeal.id),
          },
        }),
      )) as APIMessage;
      return { channelId: channel.id, messageId: message.id };
    } catch (error) {
      // Leave no half-made ticket behind; the appeal row is marked failed by the service.
      await deleteTicket(channel.id).catch(() => undefined);
      throw error;
    }
  }

  /** Clear the buttons, record the decision on the ticket, and tell the player. */
  async function update(appeal: Appeal): Promise<void> {
    if (!appeal.ticket) return;
    const { channelId, messageId } = appeal.ticket;
    const reviewer = appeal.reviewerName
      ? `${safe(appeal.reviewerName, 100)} (${appeal.reviewerId ?? '-'})`
      : '-';
    const status = `${appeal.status}: ${appeal.outcome ?? 'See the saved appeal.'} Reviewer: ${reviewer}`;
    const route = Routes.channelMessage(channelId, messageId);
    const verdict =
      appeal.status === 'approved'
        ? 'Your appeal was **approved** and the ban has been lifted.'
        : appeal.status === 'denied'
          ? 'Your appeal was **denied**. The ban stays in place.'
          : 'Staff could not confirm the result of your appeal yet. They will follow up here.';
    const results = await Promise.allSettled([
      (async () => {
        const message = (await appealBound(rest.get(route))) as APIMessage;
        await appealBound(
          rest.patch(route, {
            body: {
              components: [],
              allowed_mentions: { parse: [] },
              embeds: message.embeds.map((embed, index) =>
                index === 0 ? { ...embed, footer: { text: status.slice(0, 500) } } : embed,
              ),
            },
          }),
        );
      })(),
      appealBound(
        rest.post(Routes.channelMessages(channelId), {
          body: {
            content: [
              `<@${appeal.openerId}> ${verdict}`,
              ...(appeal.denialReason ? [`Reason: ${safe(appeal.denialReason, 1000)}`] : []),
            ].join('\n'),
            allowed_mentions: { parse: [], users: [appeal.openerId] },
            // Decided: staff can close the ticket (a category holds at most 50 channels).
            components: appeal.active ? [] : closeButton(appeal.id),
          },
        }),
      ),
    ]);
    if (results.some((result) => result.status === 'rejected'))
      throw new Error('Could not update the appeal ticket');
  }

  return { ensurePanel, createTicket, update, deleteTicket, listTickets };
}

/** Return true only for our interactions; other components keep their handlers. */
export function createAppealHandler(
  config: AppealConfig,
  service: Pick<AppealService, 'open' | 'prepareReview' | 'review' | 'closeTicket'>,
) {
  return async (interaction: Interaction): Promise<boolean> => {
    if (
      (!interaction.isButton() && !interaction.isModalSubmit()) ||
      !interaction.customId.startsWith('xapl:')
    )
      return false;
    // Service messages never contain user text; mentions are disabled regardless.
    const reply = async (content: string) => {
      const payload = { content: content.slice(0, 1900), allowedMentions: { parse: [] as const } };
      if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
      else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    };
    try {
      if (interaction.guildId !== config.discord.guildId || !config.appeals.enabled) {
        await reply('Ban appeals are not available here.');
        return true;
      }
      const actor = {
        id: interaction.user.id,
        name: interaction.user.globalName?.trim() || interaction.user.username,
      };
      const parts = interaction.customId.split(':');
      const panel = config.appeals.channel;
      if (interaction.isButton() && interaction.customId === APPEAL_OPEN_ID) {
        if (interaction.channelId !== panel) {
          await reply('Use the pinned appeal message in the appeals channel.');
          return true;
        }
        await interaction.showModal(
          new ModalBuilder()
            .setCustomId(`xapl:form:${actor.id}`)
            .setTitle('Appeal a ban')
            .addComponents(
              new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder()
                  .setCustomId('player')
                  .setLabel('Your PlayFab ID (or in-game name)')
                  .setStyle(TextInputStyle.Short)
                  .setRequired(true)
                  .setMaxLength(100),
              ),
              new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder()
                  .setCustomId('ban')
                  .setLabel('Which server banned you? ("global" if all)')
                  .setStyle(TextInputStyle.Short)
                  .setRequired(false)
                  .setMaxLength(100),
              ),
              new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder()
                  .setCustomId('reason')
                  .setLabel('Why should the ban be lifted?')
                  .setStyle(TextInputStyle.Paragraph)
                  .setRequired(true)
                  .setMaxLength(1000),
              ),
            ),
        );
      } else if (
        interaction.isModalSubmit() &&
        parts[1] === 'form' &&
        parts.length === 3 &&
        parts[2] === actor.id &&
        interaction.isFromMessage() &&
        interaction.channelId === panel
      ) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const appeal = await service.open(actor, {
          player: interaction.fields.getTextInputValue('player'),
          ban: interaction.fields.getTextInputValue('ban') ?? '',
          reason: interaction.fields.getTextInputValue('reason'),
        });
        await reply(
          `Your appeal is open in <#${appeal.ticket!.channelId}>. Staff will review it there.`,
        );
      } else if (
        interaction.isButton() &&
        ['yes', 'no'].includes(parts[1] ?? '') &&
        parts.length === 3 &&
        UUID.test(parts[2] ?? '')
      ) {
        const location = { channelId: interaction.channelId, messageId: interaction.message.id };
        if (parts[1] === 'yes') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          await reply(await service.review(parts[2]!, actor, location, true));
        } else {
          // A modal must be the first response: bound the check below Discord's deadline.
          const prepared = await appealBound(
            service.prepareReview(parts[2]!, actor, location, false),
            1800,
          );
          if (typeof prepared === 'string') await reply(prepared);
          else
            await interaction.showModal(
              new ModalBuilder()
                .setCustomId(`xapl:deny:${parts[2]!}:${actor.id}`)
                .setTitle('Deny ban appeal')
                .addComponents(
                  new ActionRowBuilder<TextInputBuilder>().addComponents(
                    new TextInputBuilder()
                      .setCustomId('reason')
                      .setLabel('Reason (optional, shown to the player)')
                      .setStyle(TextInputStyle.Paragraph)
                      .setRequired(false)
                      .setMaxLength(1000),
                  ),
                ),
            );
        }
      } else if (
        interaction.isButton() &&
        parts[1] === 'close' &&
        parts.length === 3 &&
        UUID.test(parts[2] ?? '')
      ) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const message = await service.closeTicket(parts[2]!, actor, interaction.channelId);
        // Once the channel is deleted the reply has nowhere to go; that is expected.
        await reply(message).catch(() => undefined);
      } else if (
        interaction.isModalSubmit() &&
        parts[1] === 'deny' &&
        parts.length === 4 &&
        UUID.test(parts[2] ?? '') &&
        SNOWFLAKE.test(parts[3] ?? '') &&
        parts[3] === actor.id &&
        interaction.isFromMessage()
      ) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await reply(
          await service.review(
            parts[2]!,
            actor,
            { channelId: interaction.channelId, messageId: interaction.message.id },
            false,
            interaction.fields.getTextInputValue('reason') ?? '',
          ),
        );
      } else await reply('Invalid or expired appeal control.');
    } catch (error) {
      await reply(
        error instanceof AppealError
          ? error.message
          : 'Unable to complete this appeal action. Check its saved status before retrying.',
      );
    }
    return true;
  };
}
