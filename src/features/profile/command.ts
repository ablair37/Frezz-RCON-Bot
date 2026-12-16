import { EmbedBuilder, SlashCommandBuilder, type APIEmbedField } from 'discord.js';
import type { AppConfig } from '../../config/index.js';
import type { CommandContext, SlashCommand } from '../../discord/commands/types.js';
import { getDefaultInfoServerManager } from '../../discord/commands/info/shared.js';
import { pickPlayer, playerChoices, type PlayerRef } from '../../discord/players.js';
import { parsePlayerId } from '../../services/playfab.js';
import { escapeDiscordText } from '../moderation/report.js';
import { defaultProfileSources } from './sources.js';
import type {
  ProfileAlt,
  ProfileAutomod,
  ProfileIdentity,
  ProfileLink,
  ProfilePlaytime,
  ProfilePunishments,
  ProfileSources,
  ProfileWarns,
} from './types.js';

export interface ProfileCommandOptions {
  sources?: (config: AppConfig) => ProfileSources;
  /** Online players on one server, for name lookups. */
  players?: (serverId: string) => readonly PlayerRef[];
  pick?: typeof pickPlayer;
  now?: () => Date;
  /** Per-section time limit. */
  timeoutMs?: number;
}

const PUNISHMENT_LIMIT = 5;
const WARN_LIMIT = 3;
const AUTOMOD_LIMIT = 3;
const FIELD_LIMIT = 1024;
/** Per-page size, well under Discord's 6000-character embed limit, so busy profiles stay readable. */
const PAGE_BUDGET = 3500;
const UNAVAILABLE = 'Unavailable: this data could not be loaded right now.';

type Loaded<T> = { ok: true; value: T } | { ok: false };

function text(value: string, max = 100): string {
  return escapeDiscordText(value).slice(0, max);
}
function day(date: Date): string {
  return Number.isNaN(date.getTime()) ? 'unknown date' : date.toISOString().slice(0, 10);
}
function clip(value: string): string {
  return value.length <= FIELD_LIMIT ? value : `${value.slice(0, FIELD_LIMIT - 2)}\n…`;
}
function hours(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function defaultPlayers(serverId: string): PlayerRef[] {
  const manager = getDefaultInfoServerManager();
  const players = manager?.getOnlinePlayers?.(serverId) ?? [
    ...(manager?.getServerState?.(serverId)?.players.values() ?? []),
  ];
  return players.map((player) => ({ id: player.playFabId, name: player.name }));
}

function onlinePlayers(
  servers: readonly { id: string }[],
  players: (serverId: string) => readonly PlayerRef[],
): PlayerRef[] {
  return [
    ...new Map(
      servers.flatMap((server) => players(server.id)).map((player) => [player.id, player]),
    ).values(),
  ];
}

async function load<T>(
  ctx: CommandContext,
  section: string,
  timeoutMs: number,
  run: () => Promise<T>,
): Promise<Loaded<T>> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const value = await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${section} timed out`)), timeoutMs);
      }),
    ]);
    return { ok: true, value };
  } catch (error) {
    ctx.logger.warn({ err: error, section }, 'Profile section unavailable');
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

interface Target {
  playFabId: string;
  /** Name known from the online list, before the identity lookup. */
  name?: string;
  /** Steam ID the staff member typed, if any. */
  steamId?: string;
}

/** Exact IDs are never matched against names; only free text goes through the shared picker. */
async function resolveTarget(
  ctx: CommandContext,
  sources: ProfileSources,
  options: ProfileCommandOptions,
  timeoutMs: number,
): Promise<Target | null> {
  const query = ctx.interaction.options.getString('player', true).trim();
  const parsed = parsePlayerId(query);
  if (parsed?.kind === 'playfab') return { playFabId: parsed.id };
  if (parsed?.kind === 'steam') {
    const resolved = await load(ctx, 'steam', timeoutMs, () => sources.resolveSteamId(parsed.id));
    if (!resolved.ok) {
      await ctx.reply('Could not look up that Steam ID right now. Try again or use a PlayFab ID.');
      return null;
    }
    if (!resolved.value) {
      await ctx.reply('No player found for that Steam ID.');
      return null;
    }
    return { playFabId: resolved.value.toUpperCase(), steamId: parsed.id };
  }
  const players = onlinePlayers(ctx.config.servers, options.players ?? defaultPlayers);
  const picked = await (options.pick ?? pickPlayer)(ctx.interaction, query, players);
  if (picked.kind === 'player')
    return { playFabId: picked.player.id.toUpperCase(), name: picked.player.name };
  if (picked.kind === 'id') return { playFabId: picked.id.toUpperCase() };
  await ctx.reply(
    picked.kind === 'notFound'
      ? 'No matching online player. Use an exact PlayFab ID or Steam ID for an offline player.'
      : 'Cancelled or timed out.',
  );
  return null;
}

export interface ProfileData {
  target: Target;
  identity: Loaded<ProfileIdentity | null>;
  link: Loaded<ProfileLink | null>;
  punishments: Loaded<ProfilePunishments>;
  warns: Loaded<ProfileWarns>;
  automod: Loaded<ProfileAutomod>;
  playtime: Loaded<ProfilePlaytime>;
  alts: Loaded<ProfileAlt[]>;
}

function displayName(data: ProfileData): string {
  const fromIdentity = data.identity.ok ? data.identity.value?.name : undefined;
  return fromIdentity ?? data.target.name ?? data.target.playFabId;
}

function identityField(data: ProfileData): string {
  const { identity, link, punishments, target } = data;
  const lines: string[] = [];
  if (identity.ok) {
    const past = new Set(identity.value?.previousNames ?? []);
    if (punishments.ok) for (const name of punishments.value.recordedNames) past.add(name);
    past.delete(identity.value?.name ?? '');
    lines.push(
      `Name: ${identity.value?.name ? text(identity.value.name) : 'Unknown (no PlayFab profile found)'}`,
      `Past names: ${
        past.size
          ? [...past]
              .slice(0, 10)
              .map((name) => text(name, 40))
              .join(', ')
          : 'None known'
      }`,
    );
  } else lines.push('Name and past names: unavailable');
  lines.push(`PlayFab ID: ${target.playFabId}`);
  const steamId = (identity.ok ? identity.value?.steamId : undefined) ?? target.steamId;
  lines.push(`Steam ID: ${steamId ?? (identity.ok ? 'Unknown' : 'unavailable')}`);
  lines.push(
    !link.ok
      ? 'Discord: unavailable'
      : link.value
        ? `Discord: <@${link.value.discordId}>${link.value.discordUsername ? ` (${text(link.value.discordUsername, 40)})` : ''} ${link.value.discordId}`
        : 'Discord: not linked',
  );
  return lines.join('\n');
}

function punishmentsField(value: ProfilePunishments): string {
  const { ban, kick, mute, global } = value.counts;
  const lines = [`Bans ${ban} · Kicks ${kick} · Mutes ${mute} · Global ${global}`];
  if (!value.latest.length) lines.push('No punishment records.');
  for (const p of value.latest) {
    const duration =
      p.durationMinutes === undefined
        ? ''
        : p.durationMinutes === 0
          ? ' (permanent)'
          : ` (${p.durationMinutes} min)`;
    lines.push(
      `${day(p.date)} · ${p.type}${duration} · ${text(p.serverName ?? p.serverId, 40)} · by ${text(p.adminName, 40)} · ${text(p.reason ?? 'No reason given', 120)}`,
    );
  }
  return lines.join('\n');
}

function warnsField(value: ProfileWarns): string {
  const lines = [`Active ${value.active} · Expired ${value.expired}`];
  if (!value.latest.length) lines.push('No warns on record.');
  for (const w of value.latest)
    lines.push(
      `${day(w.date)} · ${w.active ? 'active' : 'expired'}${w.count > 1 ? ` ×${w.count}` : ''} · ${text(w.serverId, 40)} · by ${text(w.adminName ?? 'unknown', 40)} · ${text(w.reason ?? 'No reason given', 120)}`,
    );
  lines.push('Expired warns are deleted automatically, so older ones may not show.');
  return lines.join('\n');
}

function automodField(value: ProfileAutomod): string {
  const lines = [`Infractions: ${value.total}`];
  if (!value.latest.length) lines.push('No AutoMod hits on record.');
  for (const hit of value.latest)
    lines.push(
      `${day(hit.date)} · ${text(hit.serverId, 40)} · ${hit.source} · ${text(hit.matchedWords.join(', ') || '-', 80)}${hit.actionTaken ? ` · ${text(hit.actionTaken, 40)}` : ''}`,
    );
  return lines.join('\n');
}

function playtimeField(value: ProfilePlaytime): string {
  const note = 'Only admin playtime is tracked today.';
  if (value.totalSeconds === 0) return `No tracked playtime. ${note}`;
  return `Total ${hours(value.totalSeconds)} · Last ${value.recentDays} days ${hours(value.recentSeconds)}\n${note}`;
}

function altsField(value: ProfileAlt[]): string {
  if (!value.length)
    return 'No possible alts found. Checked shared Steam ID, PlayFab ID and linked Discord account (no IP matching).';
  return [
    ...value.slice(0, 10).map((alt) => {
      const who = [
        alt.name ? text(alt.name, 40) : undefined,
        alt.playFabId ? `PlayFab ${alt.playFabId}` : undefined,
        alt.steamId ? `Steam ${alt.steamId}` : undefined,
      ]
        .filter(Boolean)
        .join(' · ');
      return `Possible alt: ${who} · shares ${alt.sharedField}`;
    }),
    ...(value.length > 10 ? [`…and ${value.length - 10} more`] : []),
    'Possible alts are leads to check, not proof.',
  ].join('\n');
}

function section<T>(loaded: Loaded<T>, format: (value: T) => string): string {
  return loaded.ok ? format(loaded.value) : UNAVAILABLE;
}

/** Builds the embed pages. Every value is escaped, and each field fits Discord's limits. */
export function buildProfilePages(data: ProfileData): EmbedBuilder[] {
  const fields: APIEmbedField[] = [
    { name: 'Identity', value: identityField(data) },
    { name: 'Punishments', value: section(data.punishments, punishmentsField) },
    { name: 'Warns', value: section(data.warns, warnsField) },
    { name: 'AutoMod', value: section(data.automod, automodField) },
    { name: 'Playtime', value: section(data.playtime, playtimeField) },
    { name: 'Possible alts', value: section(data.alts, altsField) },
  ].map((field) => ({ ...field, value: clip(field.value) }));
  const pages: APIEmbedField[][] = [[]];
  let used = 0;
  for (const field of fields) {
    const size = field.name.length + field.value.length;
    if (used + size > PAGE_BUDGET && pages.at(-1)!.length) {
      pages.push([]);
      used = 0;
    }
    pages.at(-1)!.push(field);
    used += size;
  }
  const title = `Player profile: ${text(displayName(data), 80)}`;
  return pages.map((page, index) =>
    new EmbedBuilder()
      .setTitle(title)
      .addFields(page)
      .setFooter({ text: `Page ${index + 1}/${pages.length} · Staff only` }),
  );
}

export async function loadProfile(
  ctx: CommandContext,
  sources: ProfileSources,
  target: Target,
  now: Date,
  timeoutMs: number,
): Promise<ProfileData> {
  const id = target.playFabId;
  const identity = load(ctx, 'identity', timeoutMs, () => sources.identity(id));
  const link = load(ctx, 'link', timeoutMs, () => sources.link(id));
  const alts = Promise.all([identity, link]).then(([who, linked]) =>
    load(ctx, 'alts', timeoutMs, () =>
      sources.alts({
        playFabId: id,
        steamId: (who.ok ? who.value?.steamId : undefined) ?? target.steamId,
        discordId: linked.ok ? linked.value?.discordId : undefined,
      }),
    ),
  );
  const [i, l, punishments, warns, automod, playtime, a] = await Promise.all([
    identity,
    link,
    load(ctx, 'punishments', timeoutMs, () => sources.punishments(id, PUNISHMENT_LIMIT)),
    load(ctx, 'warns', timeoutMs, () => sources.warns(id, now, WARN_LIMIT)),
    load(ctx, 'automod', timeoutMs, () => sources.automod(id, AUTOMOD_LIMIT)),
    load(ctx, 'playtime', timeoutMs, () => sources.playtime(id, now)),
    alts,
  ]);
  return { target, identity: i, link: l, punishments, warns, automod, playtime, alts: a };
}

export function createProfileCommand(options: ProfileCommandOptions = {}): SlashCommand {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return {
    data: new SlashCommandBuilder()
      .setName('profile')
      .setDescription('Staff: one player profile with history, warns, AutoMod and possible alts')
      .addStringOption((option) =>
        option
          .setName('player')
          .setDescription('Online player name, or a PlayFab ID or Steam ID')
          .setRequired(true)
          .setAutocomplete(true),
      )
      .addIntegerOption((option) =>
        option.setName('page').setDescription('Page number').setMinValue(1).setMaxValue(10),
      )
      .toJSON(),
    // Shows IDs and moderation history: staff roles must list `profile`.
    access: 'restricted',
    visibility: 'ephemeral',
    async execute(ctx) {
      try {
        const sources = (options.sources ?? defaultProfileSources)(ctx.config);
        const target = await resolveTarget(ctx, sources, options, timeoutMs);
        if (!target) return;
        const now = options.now?.() ?? new Date();
        const pages = buildProfilePages(await loadProfile(ctx, sources, target, now, timeoutMs));
        const page = ctx.interaction.options.getInteger('page') ?? 1;
        if (!Number.isSafeInteger(page) || page < 1 || page > pages.length) {
          await ctx.reply(`Choose a page from 1 to ${pages.length}.`);
          return;
        }
        await ctx.reply({
          content: '',
          embeds: [pages[page - 1]!],
          components: [],
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        ctx.logger.error({ err: error, command: 'profile' }, 'Profile command failed');
        await ctx.reply('Could not build that profile. Details were logged.');
      }
    },
    autocomplete: (ctx) =>
      playerChoices(
        String(ctx.interaction.options.getFocused()),
        onlinePlayers(ctx.servers, options.players ?? defaultPlayers),
      ),
  };
}

export const profileCommand = createProfileCommand();
