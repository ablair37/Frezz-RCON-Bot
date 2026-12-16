import { SlashCommandBuilder } from 'discord.js';
import { PlayerCacheModel } from '../../db/index.js';
import {
  PlayFabConfigError,
  PlayFabError,
  PlayFabTimeoutError,
  createPlayFabService,
  parsePlayerId,
  type PlayerProfile,
  type PlayerRankStats,
} from '../../services/index.js';
import type { OnlinePlayer } from '../../servers/index.js';
import { pickPlayer, playerChoices, type PlayerRef } from '../players.js';
import {
  commandAllowed,
  escapeDiscordText,
  fitDiscordMessage,
  getDefaultInfoServerManager,
  inlineCode,
  type InfoServerManagerLike,
} from './info/shared.js';
import type { CommandContext, SlashCommand } from './types.js';

const PLAYER_OPTION = 'player';
const MAX_INPUT_LENGTH = 100;
const RANK_MODES: readonly { key: keyof PlayerRankStats; label: string }[] = [
  { key: 'teamfight', label: 'Teamfight' },
  { key: 'duel', label: 'Duel' },
  { key: 'casual', label: 'Casual' },
];

/** The PlayFab service surface `/lookupplayer` uses; `PlayFabService` satisfies it. */
export interface LookupPlayerServiceLike {
  lookupPlayer(id: string): Promise<PlayerProfile | null>;
  lookupPlayerStats(playFabId: string): Promise<PlayerRankStats | null>;
}

export interface LookupPlayerCommandOptions {
  service?: LookupPlayerServiceLike;
  manager?: InfoServerManagerLike;
}

let defaultLookupService: LookupPlayerServiceLike | undefined;

/** Composition-root / test hook for the shared PlayFab service. */
export function setDefaultLookupPlayerService(service: LookupPlayerServiceLike | undefined): void {
  defaultLookupService = service;
}

function resolveService(
  ctx: CommandContext,
  options: LookupPlayerCommandOptions,
): LookupPlayerServiceLike {
  if (options.service) return options.service;
  if (defaultLookupService) return defaultLookupService;
  const env = ctx.config.env;
  defaultLookupService = createPlayFabService({
    ...(env?.PLAYFAB_CUSTOM_ID !== undefined ? { playFabCustomId: env.PLAYFAB_CUSTOM_ID } : {}),
    ...(env?.STEAM_API_KEY !== undefined ? { steamApiKey: env.STEAM_API_KEY } : {}),
    cacheModel: PlayerCacheModel,
    logger: ctx.logger,
  });
  return defaultLookupService;
}

function onlinePlayers(
  manager: InfoServerManagerLike | undefined,
  serverIds: readonly string[],
): PlayerRef[] {
  if (!manager?.getOnlinePlayers) return [];
  const byId = new Map<string, PlayerRef>();
  for (const serverId of serverIds) {
    try {
      const players: OnlinePlayer[] = manager.getOnlinePlayers(serverId) ?? [];
      for (const player of players) {
        const id = player.playFabId.toUpperCase();
        if (!byId.has(id)) byId.set(id, { id, name: player.name });
      }
    } catch {
      // One unavailable server must not hide players from the others.
    }
  }
  return [...byId.values()];
}

type AdminLookup = { kind: 'yes'; servers: string[] } | { kind: 'no' } | { kind: 'unknown' };

function adminStatus(
  ctx: CommandContext,
  manager: InfoServerManagerLike | undefined,
  playFabId: string,
): AdminLookup {
  if (!manager?.isLiveAdmin) return { kind: 'unknown' };
  const servers = Array.isArray(ctx.config?.servers) ? ctx.config.servers : [];
  let known = false;
  const adminServers: string[] = [];
  for (const server of servers) {
    let admin: boolean | null;
    try {
      admin = manager.isLiveAdmin(server.id, playFabId);
    } catch {
      continue;
    }
    if (admin === true) {
      known = true;
      adminServers.push(server.name);
    } else if (admin === false) {
      known = true;
    }
  }
  if (adminServers.length > 0) return { kind: 'yes', servers: adminServers };
  return known ? { kind: 'no' } : { kind: 'unknown' };
}

function formatAdmin(status: AdminLookup): string {
  if (status.kind === 'unknown') return 'Admin: Unknown (admin list unavailable)';
  if (status.kind === 'no') return 'Admin: No';
  const lines = status.servers.map((name) => `↳ ${escapeDiscordText(name)}`);
  return `Admin: Yes\n${lines.join('\n')}`;
}

function formatProfile(
  profile: PlayerProfile,
  stats: PlayerRankStats | null,
  admin: AdminLookup,
): string {
  const lines = [
    '**Player Data**',
    `Name: ${escapeDiscordText(profile.name)}`,
    `PlayFab ID: ${inlineCode(profile.playFabId)}`,
    `Steam ID: ${profile.steamId ? inlineCode(profile.steamId) : 'unknown'}`,
    formatAdmin(admin),
  ];
  if (!stats) {
    lines.push('MMR: unavailable');
  } else {
    for (const mode of RANK_MODES) {
      const value = stats[mode.key];
      const fights = `${value.fights} fight${value.fights === 1 ? '' : 's'}`;
      lines.push(`${mode.label} MMR: ${value.mmr} (${fights})`);
    }
  }
  return fitDiscordMessage(lines.join('\n'));
}

function lookupFailureMessage(error: unknown): string {
  if (error instanceof PlayFabTimeoutError) {
    return 'Player lookup timed out. Try again shortly.';
  }
  if (error instanceof PlayFabConfigError) {
    return 'PlayFab lookup is not configured.';
  }
  if (error instanceof PlayFabError) {
    return 'PlayFab lookup failed. Try again later.';
  }
  // Non-PlayFab failures can still surface a timeout (e.g. from a wrapper or mock).
  if (error instanceof Error && /timed? ?out/i.test(error.message)) {
    return 'Player lookup timed out. Try again shortly.';
  }
  return 'Player lookup failed. Try again later.';
}

/** `/lookupplayer player:<name or PlayFab/Steam ID>` — PlayFab rank, fight stats and IDs. */
export function createLookupPlayerCommand(options: LookupPlayerCommandOptions = {}): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('lookupplayer')
    .setDescription("Look up a player's PlayFab rank, fight stats and IDs")
    .addStringOption((option) =>
      option
        .setName(PLAYER_OPTION)
        .setDescription('Player name or PlayFab/Steam ID')
        .setRequired(true)
        .setAutocomplete(true)
        .setMaxLength(MAX_INPUT_LENGTH),
    );

  return {
    data: builder.toJSON(),
    access: 'restricted',
    async execute(ctx: CommandContext) {
      if (!commandAllowed(ctx, 'lookupplayer', 'restricted')) {
        await ctx.reply('You do not have permission to use this command.');
        return;
      }

      const rawInput = ctx.interaction.options.getString(PLAYER_OPTION);
      const input = typeof rawInput === 'string' ? rawInput.trim() : '';
      if (!input) {
        await ctx.reply('Provide a player name or PlayFab/Steam ID.');
        return;
      }

      const manager = options.manager ?? getDefaultInfoServerManager();
      const parsedId = parsePlayerId(input);
      let lookupId: string;

      if (parsedId) {
        // An ID is always an ID lookup, never a name/partial-name match.
        lookupId = parsedId.id;
      } else if (/^[0-9a-f]{14,16}$/i.test(input) || /^\d{17}$/.test(input)) {
        await ctx.reply(
          'That player ID is not valid. Use a 14-16 character hex PlayFab ID or a 17-digit SteamID64.',
        );
        return;
      } else {
        const serverIds = Array.isArray(ctx.config?.servers)
          ? ctx.config.servers.map((server) => server.id)
          : [];
        const picked = await pickPlayer(ctx.interaction, input, onlinePlayers(manager, serverIds));
        switch (picked.kind) {
          case 'player':
            lookupId = picked.player.id;
            break;
          case 'id':
            lookupId = picked.id;
            break;
          case 'notFound':
            await ctx.reply(
              'No matching online player found. Names only match online players; provide a PlayFab or Steam ID for offline players.',
            );
            return;
          case 'cancelled':
            await ctx.reply('Lookup cancelled.');
            return;
          case 'timeout':
            await ctx.reply('Player selection timed out. Run the command again.');
            return;
        }
      }

      const service = resolveService(ctx, options);
      let profile: PlayerProfile | null;
      let stats: PlayerRankStats | null;
      try {
        profile = await service.lookupPlayer(lookupId);
        if (!profile) {
          await ctx.reply('Player not found in PlayFab.');
          return;
        }
        stats = await service.lookupPlayerStats(profile.playFabId);
      } catch (error) {
        ctx.logger.warn({ err: error }, 'Lookup player failed');
        await ctx.reply(lookupFailureMessage(error));
        return;
      }

      const admin = adminStatus(ctx, manager, profile.playFabId);
      await ctx.reply(formatProfile(profile, stats, admin));
    },
    autocomplete(ctx) {
      const focused = ctx.interaction.options.getFocused(true);
      if (focused.name !== PLAYER_OPTION) return [];
      const manager = options.manager ?? getDefaultInfoServerManager();
      if (!manager?.getOnlinePlayers) return [];
      const players = onlinePlayers(
        manager,
        ctx.servers.map((server) => server.id),
      );
      return playerChoices(String(focused.value ?? ''), players);
    },
  };
}

export const lookupPlayerCommand: SlashCommand = createLookupPlayerCommand();
