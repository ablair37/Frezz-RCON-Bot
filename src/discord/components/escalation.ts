import {
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  Routes,
  type Interaction,
  type REST,
  type APIMessage,
} from 'discord.js';
import type { AppConfig } from '../../config/index.js';
import {
  escalationBound,
  EscalationError,
  type EscalationService,
} from '../../features/moderation/escalation.js';
import type {
  EscalationRequest,
  MessageLocation,
} from '../../features/moderation/escalation-store.js';
import type { PunishmentServiceOptions } from '../../features/moderation/types.js';

const safe = (value: string) =>
  value.replace(/([\\`*_~|>()[\]#])/g, '\\$1').replace(/@/g, '@\u200b');
const buttons = (id: string) => [
  {
    type: 1 as const,
    components: [
      { type: 2 as const, style: 3 as const, label: 'Approve', custom_id: `xesc:yes:${id}` },
      { type: 2 as const, style: 4 as const, label: 'Deny', custom_id: `xesc:no:${id}` },
    ],
  },
];

export function createEscalationTransport(
  config: AppConfig,
  rest: Pick<REST, 'post' | 'patch' | 'get'>,
) {
  const report: NonNullable<PunishmentServiceOptions['reportSink']> = async (ban, payload) => {
    const server = config.servers.find((s) => s.id === ban.serverId);
    if (
      ban.type !== 'ban' ||
      !ban.id ||
      !/^[a-f0-9]{24}$/i.test(ban.id) ||
      !ban.durationMinutes ||
      !server?.logChannels.escalation ||
      !server.logChannels.punishments
    )
      return false;
    await escalationBound(
      rest.post(Routes.channelMessages(server.logChannels.punishments), {
        body: {
          embeds: payload.embeds,
          allowed_mentions: { parse: [] },
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 2, label: 'Request Escalation', custom_id: `xesc:req:${ban.id}` },
              ],
            },
          ],
        },
        files: payload.files?.map((file) => ({
          name: file.name,
          data: file.data,
          contentType: file.contentType,
        })),
      }),
    );
    return true;
  };
  async function post(
    request: EscalationRequest,
    channelId: string,
    roleIds: string[],
  ): Promise<MessageLocation> {
    const minutes =
      request.requestedMinutes === 0
        ? 'Permanent'
        : `${request.requestedMinutes} minutes from approval`;
    const message = (await rest.post(Routes.channelMessages(channelId), {
      body: {
        content: roleIds.map((id) => `<@&${id}>`).join(' '),
        allowed_mentions: { parse: [], roles: roleIds },
        embeds: [
          {
            title: 'Ban escalation request',
            fields: [
              {
                name: 'Player / server',
                value: `${safe(request.playerName).slice(0, 200)} (${request.playerId})\n${safe(request.serverId)}`,
              },
              {
                name: 'Current / requested',
                value: `${request.originalMinutes} minutes → ${minutes}`,
              },
              {
                name: 'Requested by',
                value: `${safe(request.requesterName).slice(0, 150)} (${request.requesterId})`,
              },
              { name: 'Reason', value: safe(request.reason).slice(0, 1000) },
            ],
            footer: { text: `Request ${request.id}; expires ${request.expiresAt.toISOString()}` },
          },
        ],
        components: buttons(request.id),
      },
    })) as APIMessage;
    return { channelId, messageId: message.id };
  }
  async function update(request: EscalationRequest): Promise<void> {
    // Delivery failure leaves the original report usable for a fresh request.
    const locations = [
      ...(!request.deliveryFailed ? [request.source] : []),
      ...(request.notification ? [request.notification] : []),
    ];
    const results = await Promise.allSettled(
      locations.map(async (location) => {
        try {
          const route = Routes.channelMessage(location.channelId, location.messageId);
          const message = (await escalationBound(rest.get(route))) as APIMessage;
          const outcome = `${request.status}: ${request.outcome ?? 'Check the saved request.'} Reviewer: ${request.reviewerName ?? '-'} (${request.reviewerId ?? '-'})`;
          await escalationBound(
            rest.patch(route, {
              body: {
                components: [],
                allowed_mentions: { parse: [] },
                ...(request.denialReason
                  ? { content: `Denial reason: ${safe(request.denialReason).slice(0, 1900)}` }
                  : {}),
                embeds: message.embeds.map((embed, index) =>
                  index === 0
                    ? {
                        ...embed,
                        footer: { text: outcome.slice(0, 500) },
                      }
                    : embed,
                ),
              },
            }),
          );
        } catch (error) {
          // Deleted notifications/channels have no controls left to disable.
          // Missing access and transient errors still retain the durable retry flag.
          if (
            request.deliveryFailed &&
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            (error.code === 10008 || error.code === 10003)
          )
            return;
          throw error;
        }
      }),
    );
    if (results.some((result) => result.status === 'rejected'))
      throw new Error('Could not update escalation messages');
  }
  return { report, post, update };
}

/** Bind the modal's punishment to the control on its original Discord report. */
function isReportFor(message: unknown, banId: string): boolean {
  const report = message as {
    components?: readonly { components?: readonly { customId?: string; custom_id?: string }[] }[];
  };
  return (
    report.components?.some((row) =>
      row.components?.some(
        (component) => (component.customId ?? component.custom_id) === `xesc:req:${banId}`,
      ),
    ) ?? false
  );
}

/** Return true only for our interactions; collectors and other components keep their handlers. */
export function createEscalationHandler(config: AppConfig, service: EscalationService) {
  return async (interaction: Interaction): Promise<boolean> => {
    if (
      (!interaction.isButton() && !interaction.isModalSubmit()) ||
      !interaction.customId.startsWith('xesc:')
    )
      return false;
    const reply = async (content: string) => {
      const payload = {
        content: safe(content).slice(0, 1900),
        allowedMentions: { parse: [] as const },
      };
      if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
      else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    };
    try {
      if (interaction.guildId !== config.discord.guildId) {
        await reply('This action is only available in the configured guild.');
        return true;
      }
      const actor = { id: interaction.user.id, name: interaction.user.username };
      const parts = interaction.customId.split(':');
      if (
        interaction.isButton() &&
        parts[1] === 'req' &&
        parts.length === 3 &&
        /^[a-f0-9]{24}$/i.test(parts[2] ?? '') &&
        isReportFor(interaction.message, parts[2]!)
      ) {
        const banId = parts[2]!;
        const source = { channelId: interaction.channelId, messageId: interaction.message.id };
        // A modal is the initial response: bound preparation below Discord's response deadline.
        await escalationBound(service.prepare(banId, actor, source), 1800);
        const modal = new ModalBuilder()
          .setCustomId(`xesc:form:${banId}:${source.channelId}:${source.messageId}:${actor.id}`)
          .setTitle('Request a longer ban')
          .addComponents(
            new ActionRowBuilder<TextInputBuilder>().addComponents(
              new TextInputBuilder()
                .setCustomId('minutes')
                .setLabel('Minutes from approval (0 = permanent)')
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
                .setMaxLength(10),
            ),
            new ActionRowBuilder<TextInputBuilder>().addComponents(
              new TextInputBuilder()
                .setCustomId('reason')
                .setLabel('Reason / justification')
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(true)
                .setMaxLength(1000),
            ),
          );
        await interaction.showModal(modal);
      } else if (
        interaction.isModalSubmit() &&
        parts[1] === 'deny' &&
        parts.length === 4 &&
        parts[3] === actor.id &&
        /^[a-f0-9-]{36}$/i.test(parts[2] ?? '') &&
        interaction.isFromMessage()
      ) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await reply(
          await service.review(
            parts[2]!,
            actor,
            { channelId: interaction.channelId, messageId: interaction.message.id },
            false,
            interaction.fields.getTextInputValue('reason'),
          ),
        );
      } else if (
        interaction.isModalSubmit() &&
        parts[1] === 'form' &&
        parts.length === 6 &&
        parts[5] === actor.id &&
        /^[a-f0-9]{24}$/i.test(parts[2] ?? '') &&
        parts.slice(3).every((id) => /^\d{17,20}$/.test(id)) &&
        interaction.isFromMessage() &&
        interaction.channelId === parts[3] &&
        interaction.message.id === parts[4] &&
        isReportFor(interaction.message, parts[2]!)
      ) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const request = await service.submit(
          parts[2]!,
          actor,
          { channelId: parts[3], messageId: parts[4] },
          interaction.fields.getTextInputValue('minutes'),
          interaction.fields.getTextInputValue('reason'),
        );
        await reply(
          request.status === 'pending'
            ? `Request ${request.id} sent to Head Admins for review.`
            : `Request ${request.id} is now ${request.status}. Check its saved result before retrying.`,
        );
      } else if (
        interaction.isButton() &&
        ['yes', 'no'].includes(parts[1] ?? '') &&
        parts.length === 3 &&
        /^[a-f0-9-]{36}$/i.test(parts[2] ?? '')
      ) {
        const location = { channelId: interaction.channelId, messageId: interaction.message.id };
        if (parts[1] === 'no') {
          const prepared = await escalationBound(
            service.prepareReview(parts[2]!, actor, location, false),
            1800,
          );
          if (typeof prepared === 'string') await reply(prepared);
          else
            await interaction.showModal(
              new ModalBuilder()
                .setCustomId(`xesc:deny:${parts[2]!}:${actor.id}`)
                .setTitle('Deny ban escalation')
                .addComponents(
                  new ActionRowBuilder<TextInputBuilder>().addComponents(
                    new TextInputBuilder()
                      .setCustomId('reason')
                      .setLabel('Reason (optional)')
                      .setStyle(TextInputStyle.Paragraph)
                      .setRequired(false)
                      .setMaxLength(1000),
                  ),
                ),
            );
        } else {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          await reply(await service.review(parts[2]!, actor, location, true));
        }
      } else await reply('Invalid or expired escalation control.');
    } catch (error) {
      await reply(
        error instanceof EscalationError
          ? error.message
          : 'Unable to complete this request. Check its saved status before retrying.',
      );
    }
    return true;
  };
}
