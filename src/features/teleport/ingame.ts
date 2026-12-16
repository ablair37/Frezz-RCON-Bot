import {
  NON_ADMIN_REPLY,
  type InGameCommandContext,
  type InGameCommandDefinition,
} from '../../ingame/index.js';
import type { TeleportService } from './service.js';
import {
  TeleportError,
  TeleportValidationError,
  type TeleportLocationRecord,
  type TeleportPlayerResolution,
  type TeleportWithResult,
} from './types.js';
import {
  formatCoordinates,
  normalizePlayFabId,
  normalizeTeleportKey,
  parseCoordinateToken,
  sanitizeRconText,
} from './validation.js';

const MAX_AMBIGUOUS_NAMES = 5;

function parseTrailingCoordinates(
  args: readonly string[],
): { x: number; y: number; z: number } | null {
  if (args.length < 3) {
    return null;
  }
  const rawX = args[args.length - 3];
  const rawY = args[args.length - 2];
  const rawZ = args[args.length - 1];
  if (rawX === undefined || rawY === undefined || rawZ === undefined) {
    return null;
  }
  const x = parseCoordinateToken(rawX);
  const y = parseCoordinateToken(rawY);
  const z = parseCoordinateToken(rawZ);
  if (x === null || y === null || z === null) {
    return null;
  }
  return { x, y, z };
}

function matchLocationInList(
  locations: readonly TeleportLocationRecord[],
  query: string,
): TeleportLocationRecord | undefined {
  const key = normalizeTeleportKey(query);
  if (!key) {
    return undefined;
  }
  return locations.find((loc) => loc.nameKey === key || loc.aliasKeys.includes(key));
}

interface SplitMatch {
  splitIndex: number;
  location: TeleportLocationRecord;
  playerQuery: string;
  resolution: TeleportPlayerResolution;
}

function resolutionRank(resolution: TeleportPlayerResolution): number {
  switch (resolution.kind) {
    case 'found':
      return 0;
    case 'ambiguous':
      return 1;
    case 'not_found':
      return 2;
  }
}

function findBestPlayerLocationSplit(
  service: TeleportService,
  serverId: string,
  args: readonly string[],
  locations: readonly TeleportLocationRecord[],
): SplitMatch | null {
  const matches: SplitMatch[] = [];
  for (let splitIndex = 1; splitIndex < args.length; splitIndex += 1) {
    const locationQuery = args.slice(splitIndex).join(' ');
    const location = matchLocationInList(locations, locationQuery);
    if (!location) {
      continue;
    }
    const playerQuery = args.slice(0, splitIndex).join(' ');
    const resolution = service.resolveOnlinePlayer(serverId, playerQuery);
    matches.push({ splitIndex, location, playerQuery, resolution });
  }

  if (matches.length === 0) {
    return null;
  }

  const plausible = matches.filter(
    (match) => match.resolution.kind === 'found' || match.resolution.kind === 'ambiguous',
  );
  if (plausible.length > 1) {
    const distinctOutcomes = new Set<string>();
    for (const match of plausible) {
      if (match.resolution.kind === 'found') {
        distinctOutcomes.add(
          JSON.stringify([match.resolution.player.playFabId, match.location.nameKey]),
        );
      } else if (match.resolution.kind === 'ambiguous') {
        for (const candidate of match.resolution.candidates) {
          distinctOutcomes.add(JSON.stringify([candidate.playFabId, match.location.nameKey]));
        }
      }
    }
    if (distinctOutcomes.size > 1) {
      throw new TeleportValidationError(
        'Ambiguous player and location. Quote the player or location, or use an exact player ID.',
      );
    }
  }

  matches.sort(
    (a, b) =>
      resolutionRank(a.resolution) - resolutionRank(b.resolution) || a.splitIndex - b.splitIndex,
  );
  return matches[0] ?? null;
}

async function replyPlayerResolutionFailure(
  ctx: InGameCommandContext,
  playerQuery: string,
  resolution: Exclude<TeleportPlayerResolution, { kind: 'found' }>,
): Promise<void> {
  const safeQuery = sanitizeRconText(playerQuery) || 'player';
  if (resolution.kind === 'not_found') {
    await ctx.reply(`Player "${safeQuery}" not found.`);
    return;
  }
  const preview = resolution.candidates
    .slice(0, MAX_AMBIGUOUS_NAMES)
    .map((p) => sanitizeRconText(p.name) || p.playFabId)
    .join(', ');
  const more =
    resolution.candidates.length > MAX_AMBIGUOUS_NAMES
      ? ` (+${resolution.candidates.length - MAX_AMBIGUOUS_NAMES} more)`
      : '';
  await ctx.reply(`Multiple players match "${safeQuery}": ${preview}${more}. Be more specific.`);
}

async function replyCurrentMapLocations(
  service: TeleportService,
  ctx: InGameCommandContext,
): Promise<void> {
  const currentMap = await service.getCurrentMap(ctx.serverId);
  if (!currentMap) {
    await ctx.reply('Current map is unknown; try again in a moment.');
    return;
  }
  const locations = await service.listLocations(currentMap);
  const safeMap = sanitizeRconText(currentMap);
  if (locations.length === 0) {
    await ctx.reply(`No teleport locations configured for ${safeMap}.`);
    return;
  }
  const names = locations.map((loc) => sanitizeRconText(loc.name)).join(', ');
  await ctx.reply(`Locations for ${safeMap}: ${names}`);
}

function formatTeleportWithOutcome(
  targetName: string,
  destinationLabel: string,
  result: TeleportWithResult,
): string {
  const safeTarget = sanitizeRconText(targetName) || 'player';
  const safeDest = sanitizeRconText(destinationLabel);
  if (result.ok) {
    return `Teleported with ${safeTarget} to ${safeDest}.`;
  }
  if (!result.admin.ok && !result.target.ok) {
    return `Teleport failed for you (${sanitizeRconText(result.admin.error)}) and ${safeTarget} (${sanitizeRconText(result.target.error)}).`;
  }
  if (!result.admin.ok) {
    return `Teleported ${safeTarget} to ${safeDest}, but failed to teleport you: ${sanitizeRconText(result.admin.error)}`;
  }
  const targetError = result.target.ok ? 'unknown error' : result.target.error;
  return `Teleported you to ${safeDest}, but failed to teleport ${safeTarget}: ${sanitizeRconText(targetError)}`;
}

/**
 * In-game `!tp` / `!teleport` command:
 * - `!tp` lists locations for the server's live current map.
 * - `!tp <location>` or `!tp <x> <y> <z>` teleports the caller.
 * - `!tp <player> <location | x y z>` teleports another player (admins only).
 */
export function createTpCommand(service?: TeleportService): InGameCommandDefinition {
  const scopedServers = service?.hasConfiguredServers()
    ? { servers: service.getEnabledServerIds() }
    : {};

  return {
    name: 'tp',
    aliases: ['teleport'],
    adminOnly: false,
    ...scopedServers,
    async handler(ctx) {
      if (!service) {
        await ctx.reply('Teleport service is not available.');
        return;
      }
      if (service.isDisabled()) {
        await ctx.reply('Teleport system is currently unavailable.');
        return;
      }
      if (!service.isEnabledOnServer(ctx.serverId)) {
        await ctx.reply('Teleport system is not enabled on this server.');
        return;
      }

      if (ctx.args.length === 0) {
        await replyCurrentMapLocations(service, ctx);
        return;
      }

      try {
        const callerId = normalizePlayFabId(ctx.playFabId);
        const coords = parseTrailingCoordinates(ctx.args);

        if (coords && ctx.args.length === 3) {
          const result = await service.teleportPlayer(ctx.serverId, callerId, coords);
          if (!result.ok) {
            await ctx.reply(`Teleport failed: ${sanitizeRconText(result.error)}`);
            return;
          }
          await ctx.reply(
            `Teleported ${sanitizeRconText(ctx.playerName)} to ${formatCoordinates(coords)}.`,
          );
          return;
        }

        if (coords && ctx.args.length >= 4) {
          const playerQuery = ctx.args.slice(0, -3).join(' ');
          const resolution = service.resolveOnlinePlayer(ctx.serverId, playerQuery);
          if (resolution.kind !== 'found') {
            await replyPlayerResolutionFailure(ctx, playerQuery, resolution);
            return;
          }
          if (resolution.player.playFabId !== callerId && !ctx.isAdmin) {
            await ctx.reply('You must be an admin to teleport other players.');
            return;
          }
          const result = await service.teleportPlayer(
            ctx.serverId,
            resolution.player.playFabId,
            coords,
          );
          if (!result.ok) {
            await ctx.reply(`Teleport failed: ${sanitizeRconText(result.error)}`);
            return;
          }
          await ctx.reply(
            `Teleported ${sanitizeRconText(resolution.player.name)} to ${formatCoordinates(coords)}.`,
          );
          return;
        }

        const currentMap = await service.getCurrentMap(ctx.serverId);
        if (!currentMap) {
          await ctx.reply('Current map is unknown; try again in a moment.');
          return;
        }
        const mapRevision = service.getMapRevision(ctx.serverId);

        const locations = await service.listLocations(currentMap);
        if (
          service.getMapRevision(ctx.serverId) !== mapRevision ||
          service.getCachedMap(ctx.serverId) !== currentMap
        ) {
          await ctx.reply('Map changed while looking up that location; please try again.');
          return;
        }
        const directMatch = matchLocationInList(locations, ctx.args.join(' '));
        if (directMatch) {
          const result = await service.teleportPlayer(
            ctx.serverId,
            callerId,
            directMatch.coordinates,
          );
          if (!result.ok) {
            await ctx.reply(`Teleport failed: ${sanitizeRconText(result.error)}`);
            return;
          }
          await ctx.reply(
            `Teleported ${sanitizeRconText(ctx.playerName)} to ${sanitizeRconText(directMatch.name)}.`,
          );
          return;
        }

        if (ctx.args.length >= 2) {
          const split = findBestPlayerLocationSplit(service, ctx.serverId, ctx.args, locations);
          if (split) {
            if (split.resolution.kind !== 'found') {
              await replyPlayerResolutionFailure(ctx, split.playerQuery, split.resolution);
              return;
            }
            if (split.resolution.player.playFabId !== callerId && !ctx.isAdmin) {
              await ctx.reply('You must be an admin to teleport other players.');
              return;
            }
            const result = await service.teleportPlayer(
              ctx.serverId,
              split.resolution.player.playFabId,
              split.location.coordinates,
            );
            if (!result.ok) {
              await ctx.reply(`Teleport failed: ${sanitizeRconText(result.error)}`);
              return;
            }
            await ctx.reply(
              `Teleported ${sanitizeRconText(split.resolution.player.name)} to ${sanitizeRconText(split.location.name)}.`,
            );
            return;
          }
        }

        await ctx.reply(
          `Unknown teleport location "${sanitizeRconText(ctx.args.join(' '))}" on ${sanitizeRconText(currentMap)}.`,
        );
      } catch (error) {
        if (error instanceof TeleportError) {
          await ctx.reply(sanitizeRconText(error.message));
          return;
        }
        throw error;
      }
    },
  };
}

/**
 * Admin-only in-game `!tpwith` / `!teleportwith` command:
 * teleports both the admin caller and the target player to a saved location or float coordinates.
 */
export function createTpWithCommand(service?: TeleportService): InGameCommandDefinition {
  const scopedServers = service?.hasConfiguredServers()
    ? { servers: service.getEnabledServerIds() }
    : {};

  return {
    name: 'tpwith',
    aliases: ['teleportwith'],
    adminOnly: true,
    ...scopedServers,
    async handler(ctx) {
      if (!service) {
        await ctx.reply('Teleport service is not available.');
        return;
      }
      if (!ctx.isAdmin) {
        await ctx.reply(NON_ADMIN_REPLY);
        return;
      }
      if (service.isDisabled()) {
        await ctx.reply('Teleport system is currently unavailable.');
        return;
      }
      if (!service.isEnabledOnServer(ctx.serverId)) {
        await ctx.reply('Teleport system is not enabled on this server.');
        return;
      }

      if (ctx.args.length === 0) {
        await replyCurrentMapLocations(service, ctx);
        return;
      }

      try {
        const callerId = normalizePlayFabId(ctx.playFabId);
        const coords = parseTrailingCoordinates(ctx.args);

        if (coords && ctx.args.length === 3) {
          await ctx.reply('Usage: !tpwith <player> <location | x y z>');
          return;
        }

        if (coords && ctx.args.length >= 4) {
          const playerQuery = ctx.args.slice(0, -3).join(' ');
          const resolution = service.resolveOnlinePlayer(ctx.serverId, playerQuery);
          if (resolution.kind !== 'found') {
            await replyPlayerResolutionFailure(ctx, playerQuery, resolution);
            return;
          }
          if (resolution.player.playFabId === callerId) {
            await ctx.reply('You cannot teleport with yourself.');
            return;
          }
          const result = await service.teleportWith(
            ctx.serverId,
            callerId,
            resolution.player.playFabId,
            coords,
          );
          await ctx.reply(
            formatTeleportWithOutcome(resolution.player.name, formatCoordinates(coords), result),
          );
          return;
        }

        if (ctx.args.length < 2) {
          await ctx.reply('Usage: !tpwith <player> <location | x y z>');
          return;
        }

        const currentMap = await service.getCurrentMap(ctx.serverId);
        if (!currentMap) {
          await ctx.reply('Current map is unknown; try again in a moment.');
          return;
        }
        const mapRevision = service.getMapRevision(ctx.serverId);

        const locations = await service.listLocations(currentMap);
        if (
          service.getMapRevision(ctx.serverId) !== mapRevision ||
          service.getCachedMap(ctx.serverId) !== currentMap
        ) {
          await ctx.reply('Map changed while looking up that location; please try again.');
          return;
        }
        const split = findBestPlayerLocationSplit(service, ctx.serverId, ctx.args, locations);
        if (!split) {
          await ctx.reply(
            `Unknown teleport location "${sanitizeRconText(ctx.args.join(' '))}" on ${sanitizeRconText(currentMap)}.`,
          );
          return;
        }

        if (split.resolution.kind !== 'found') {
          await replyPlayerResolutionFailure(ctx, split.playerQuery, split.resolution);
          return;
        }
        if (split.resolution.player.playFabId === callerId) {
          await ctx.reply('You cannot teleport with yourself.');
          return;
        }

        const result = await service.teleportWith(
          ctx.serverId,
          callerId,
          split.resolution.player.playFabId,
          split.location.coordinates,
        );
        await ctx.reply(
          formatTeleportWithOutcome(resolutionName(split), split.location.name, result),
        );
      } catch (error) {
        if (error instanceof TeleportError) {
          await ctx.reply(sanitizeRconText(error.message));
          return;
        }
        throw error;
      }
    },
  };
}

function resolutionName(split: SplitMatch): string {
  return split.resolution.kind === 'found' ? split.resolution.player.name : split.playerQuery;
}

/** Returns all in-game teleport commands (`!tp` and `!tpwith`). */
export function createTeleportInGameCommands(
  service?: TeleportService,
): readonly InGameCommandDefinition[] {
  return [createTpCommand(service), createTpWithCommand(service)];
}
