import { SlashCommandBuilder } from 'discord.js';
import { createEscalationTransport } from '../../discord/components/escalation.js';
import { escapeDiscordText, resolveOwnerDiscordId } from '../../discord/commands/owner/shared.js';
import type { SlashCommand } from '../../discord/commands/types.js';
import { EscalationDelivery } from './escalation-delivery.js';
import {
  MongoEscalationStore,
  type EscalationStore,
  type EscalationRequest,
} from './escalation-store.js';
import { escalationBound } from './escalation.js';

export function createEscalationDeliveryCommand(
  options: {
    store?: EscalationStore;
    now?: () => number;
    update?: (row: EscalationRequest) => Promise<void>;
  } = {},
): SlashCommand {
  const store = options.store ?? new MongoEscalationStore();
  const now = options.now ?? Date.now;
  return {
    data: new SlashCommandBuilder()
      .setName('escalationdelivery')
      .setDefaultMemberPermissions(0)
      .setDescription('Owner: inspect or recover unfinished escalation deliveries')
      .addSubcommand((c) =>
        c
          .setName('list')
          .setDescription('List up to 20 stale deliveries or pending message edits')
          .addStringOption((o) =>
            o.setName('request').setDescription('Inspect one saved request UUID').setMaxLength(36),
          ),
      )
      .addSubcommand((c) =>
        c
          .setName('recover')
          .setDescription('Retire stale deliveries and retry message cleanup; sends no punishment'),
      )
      .toJSON(),
    access: 'public',
    visibility: 'ephemeral',
    async execute(ctx) {
      if (
        ctx.interaction.guildId !== ctx.config.discord.guildId ||
        ctx.interaction.user.id !== resolveOwnerDiscordId(ctx.config)
      ) {
        await ctx.reply('Only the configured owner may recover delivery in the configured guild.');
        return;
      }
      try {
        if (ctx.interaction.options.getSubcommand() === 'recover') {
          const update =
            options.update ??
            createEscalationTransport(ctx.config, ctx.interaction.client.rest).update;
          await new EscalationDelivery(store, update, now).recover();
        }
        const requestId = ctx.interaction.options.getString('request')?.trim();
        if (requestId && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId)) {
          await ctx.reply('Provide a valid request UUID.');
          return;
        }
        const found = requestId
          ? await escalationBound(store.get(requestId.toLowerCase()))
          : undefined;
        const rows = requestId
          ? found
            ? [found]
            : []
          : await escalationBound(store.deliveryCandidates(new Date(now())));
        let content = requestId
          ? 'Saved delivery state:'
          : 'Delivery recovery sends no punishment. Remaining work (up to 20):';
        if (!rows.length)
          content += requestId
            ? '\nRequest not found; a timed-out create may still commit. Check again after 30 seconds.'
            : '\nNo stale deliveries or queued message edits found.';
        for (const row of rows) {
          const server = escapeDiscordText([...row.serverId].slice(0, 32).join(''));
          const line = `\n${row.id} | ${row.status} | ${server} | ${row.deliveryNeedsUpdate ? 'message edit pending' : row.notification ? 'notification saved' : 'no saved notification'}`;
          if (content.length + line.length > 1850) {
            content += '\nRecover and list again for more.';
            break;
          }
          content += line;
        }
        await ctx.reply({ content, allowedMentions: { parse: [] } });
      } catch {
        await ctx.reply(
          'Delivery state is unavailable. Re-read /escalationdelivery list before retrying; no punishment was sent by recovery.',
        );
      }
    },
  };
}
export const escalationDeliveryCommand = createEscalationDeliveryCommand();
