import { SlashCommandBuilder } from 'discord.js';
import { escapeDiscordText, resolveOwnerDiscordId } from '../../discord/commands/owner/shared.js';
import type { SlashCommand } from '../../discord/commands/types.js';
import { EscalationModel, type EscalationRequest } from './escalation-store.js';
import { escalationBound, type EscalationActor } from './escalation.js';

// Longer than the 60-second executor deadline plus bounded preflight/persistence.
const STALE_PROCESSING_MS = 120000;
function eligible(now: Date) {
  const cutoff = new Date(now.getTime() - STALE_PROCESSING_MS);
  return {
    active: true,
    $or: [
      { status: 'unknown' as const },
      { status: 'processing' as const, processingAt: { $lte: cutoff } },
      { status: 'processing' as const, processingAt: { $exists: false }, date: { $lte: cutoff } },
    ],
  };
}
interface RecoveryStore {
  list(now: Date): Promise<EscalationRequest[]>;
  resolve(
    id: string,
    actor: EscalationActor,
    note: string,
    now: Date,
  ): Promise<EscalationRequest | null>;
}
export class MongoEscalationRecoveryStore implements RecoveryStore {
  async list(now: Date): Promise<EscalationRequest[]> {
    return EscalationModel.find(eligible(now)).sort({ date: 1 }).limit(20).lean();
  }
  async resolve(
    id: string,
    actor: EscalationActor,
    note: string,
    now: Date,
  ): Promise<EscalationRequest | null> {
    return EscalationModel.findOneAndUpdate(
      { id, ...eligible(now) },
      {
        $set: {
          status: 'resolved',
          active: false,
          resolvedAt: now,
          resolvedById: actor.id,
          resolvedByName: actor.name,
          resolutionReason: note,
        },
      },
      { new: true },
    ).lean();
  }
}
export function createEscalationResolveCommand(
  options: { store?: RecoveryStore; now?: () => Date } = {},
): SlashCommand {
  const store = options.store ?? new MongoEscalationRecoveryStore();
  const now = options.now ?? (() => new Date());
  return {
    data: new SlashCommandBuilder()
      .setName('escalationresolve')
      .setDefaultMemberPermissions(0)
      .setDescription('Owner: reconcile stuck escalation requests after manual inspection')
      .addSubcommand((c) => c.setName('list').setDescription('List up to 20 stuck request IDs'))
      .addSubcommand((c) =>
        c
          .setName('resolve')
          .setDescription('Release a request after checking the server and audit')
          .addStringOption((o) =>
            o.setName('request').setDescription('Saved request UUID').setRequired(true),
          )
          .addStringOption((o) =>
            o
              .setName('confirm')
              .setDescription('Type RESOLVE after inspecting the server and audit')
              .setRequired(true),
          )
          .addStringOption((o) =>
            o
              .setName('note')
              .setDescription('What you inspected and reconciled; saved in the audit')
              .setRequired(true)
              .setMaxLength(1000),
          ),
      )
      .toJSON(),
    // Identity is checked here, independently of role grants and command wildcards.
    access: 'public',
    visibility: 'ephemeral',
    async execute(ctx) {
      if (
        ctx.interaction.guildId !== ctx.config.discord.guildId ||
        ctx.interaction.user.id !== resolveOwnerDiscordId(ctx.config)
      ) {
        await ctx.reply(
          'Only the configured bot owner may reconcile requests in the configured guild.',
        );
        return;
      }
      try {
        if (ctx.interaction.options.getSubcommand() === 'list') {
          const timestamp = now();
          const rows = await escalationBound(store.list(timestamp));
          let content = rows.length ? 'Stuck requests (oldest first):' : 'No stuck requests found.';
          for (const row of rows) {
            const text = (value: string, limit: number) =>
              escapeDiscordText([...value].slice(0, limit).join(''));
            const minutes = Math.max(
              0,
              Math.floor((timestamp.getTime() - row.date.getTime()) / 60000),
            );
            const entry = `\n${text(row.id, 36)} — ${row.status}\nServer: ${text(row.serverId, 48)}; player: ${text(row.playerId, 32)}; ban: ${text(row.banId, 24)}; age: ${Number.isFinite(minutes) ? minutes : '?'}m`;
            if (content.length + entry.length > 1800) {
              content += '\nResolve inspected rows, then list again for additional requests.';
              break;
            }
            content += entry;
          }
          await ctx.reply(content);
          return;
        }
        const id = ctx.interaction.options.getString('request')?.trim() ?? '';
        const confirm = ctx.interaction.options.getString('confirm');
        const note = ctx.interaction.options.getString('note')?.trim() ?? '';
        if (
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ||
          confirm !== 'RESOLVE' ||
          !note ||
          note.length > 1000
        ) {
          await ctx.reply(
            'Provide a request UUID, exact confirmation RESOLVE, and a 1–1000 character inspection note.',
          );
          return;
        }
        const row = await escalationBound(
          store.resolve(
            id.toLowerCase(),
            {
              id: ctx.interaction.user.id,
              name: ctx.interaction.user.username,
            },
            note,
            now(),
          ),
        );
        await ctx.reply(
          row
            ? `Resolved ${row.id}. No RCON command was sent. The previous outcome and reviewer remain in the saved record.`
            : 'Request not eligible: it is missing, already handled, or still processing (wait at least two minutes).',
        );
      } catch {
        await ctx.reply(
          'Could not confirm persistence. Re-read /escalationresolve list and the saved request before retrying. No RCON command was sent.',
        );
      }
    },
  };
}
export const escalationResolveCommand = createEscalationResolveCommand();
