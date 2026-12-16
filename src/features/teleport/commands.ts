import { AttachmentBuilder, SlashCommandBuilder } from 'discord.js';
import type {
  AutocompleteContext,
  CommandContext,
  SlashCommand,
} from '../../discord/commands/index.js';
import { confirm } from '../../discord/components/prompt.js';
import { canUseCommand, memberRoleIds, type MemberLike } from '../../discord/permissions.js';
import type { TeleportService } from './service.js';

let defaultTeleportService: TeleportService | undefined;
export function setDefaultTeleportService(service: TeleportService | undefined): void {
  defaultTeleportService = service;
}

import { TeleportError, type TeleportLocationRecord } from './types.js';
import {
  escapeDiscordText,
  formatCoordinates,
  normalizeTeleportKey,
  parseAliasesInput,
  validateAliasesAgainstName,
  validateCoordinates,
  validateLocationName,
  validateMapName,
} from './validation.js';

const MAX_CHOICES = 25;
const DISCORD_CONTENT_THRESHOLD = 1800;

export interface TeleportCommandOptions {
  /** Override visibility for `/teleportlocations` (default `'public'`). */
  publicLocations?: boolean;
}

function isRestrictedCommandAllowed(ctx: CommandContext, commandName: string): boolean {
  const roles = ctx.config?.discord?.roles ?? [];
  const member = (ctx.interaction.member ?? null) as MemberLike;
  return canUseCommand({
    roles,
    memberRoleIds: memberRoleIds(member),
    command: commandName,
    access: 'restricted',
  });
}

function focusedStringValue(ctx: AutocompleteContext): { name: string; value: string } {
  const focused = ctx.interaction.options.getFocused(true);
  return {
    name: focused.name,
    value: typeof focused.value === 'string' ? focused.value : String(focused.value ?? ''),
  };
}

async function mapAutocomplete(
  service: TeleportService,
  query: string,
): Promise<{ name: string; value: string }[]> {
  try {
    const maps = await service.listMaps();
    const q = normalizeTeleportKey(query);
    return maps
      .filter((map) => !q || map.toLowerCase().includes(q))
      .slice(0, MAX_CHOICES)
      .map((map) => ({
        name: map.slice(0, 100),
        value: map.slice(0, 100),
      }));
  } catch {
    return [];
  }
}

async function locationAutocomplete(
  service: TeleportService,
  mapInput: string,
  query: string,
): Promise<{ name: string; value: string }[]> {
  const trimmedMap = mapInput.trim();
  if (!trimmedMap) {
    return [];
  }
  try {
    const locations = await service.listLocations(trimmedMap);
    const q = normalizeTeleportKey(query);
    return locations
      .filter(
        (loc) =>
          !q || loc.nameKey.includes(q) || loc.aliasKeys.some((aliasKey) => aliasKey.includes(q)),
      )
      .slice(0, MAX_CHOICES)
      .map((loc) => {
        const label = loc.aliases.length > 0 ? `${loc.name} (${loc.aliases.join(', ')})` : loc.name;
        return {
          name: label.slice(0, 100),
          value: loc.name.slice(0, 100),
        };
      });
  } catch {
    return [];
  }
}

function formatAliasList(aliases: readonly string[]): string {
  return aliases.length > 0 ? aliases.map(escapeDiscordText).join(', ') : 'None';
}

function formatLocationSummaryLines(loc: TeleportLocationRecord): string[] {
  return [
    `Map: \`${escapeDiscordText(loc.map)}\``,
    `Name: \`${escapeDiscordText(loc.name)}\``,
    `Coordinates: ${formatCoordinates(loc.coordinates)}`,
    `Aliases: ${formatAliasList(loc.aliases)}`,
  ];
}

function formatPlainTextLocation(loc: TeleportLocationRecord, index: number): string {
  const lines = [`${index + 1}. ${loc.name}`];
  if (loc.aliases.length > 0) {
    lines.push(`   Aliases: ${loc.aliases.join(', ')}`);
  }
  lines.push(`   Coordinates: ${formatCoordinates(loc.coordinates)}`);
  return lines.join('\n');
}

function formatDiscordLocation(loc: TeleportLocationRecord, index: number): string {
  const lines = [`${index + 1}. **${escapeDiscordText(loc.name)}**`];
  if (loc.aliases.length > 0) {
    lines.push(`   Aliases: ${loc.aliases.map(escapeDiscordText).join(', ')}`);
  }
  lines.push(`   Coordinates: ${formatCoordinates(loc.coordinates)}`);
  return lines.join('\n');
}

/** `/teleportlocations [map]` — public command listing configured maps or locations on a map. */
export function createTeleportLocationsCommand(
  injectedService?: TeleportService,
  options: TeleportCommandOptions = {},
): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('teleportlocations')
    .setDescription('List saved teleport locations for a map')
    .addStringOption((option) =>
      option
        .setName('map')
        .setDescription('Map name (leave blank to list all maps)')
        .setRequired(false)
        .setAutocomplete(true),
    );

  return {
    data: builder.toJSON(),
    access: 'public',
    visibility: options.publicLocations === false ? 'ephemeral' : 'public',
    async autocomplete(ctx) {
      const service = injectedService ?? defaultTeleportService;
      if (!service) return [];
      const focused = focusedStringValue(ctx);
      if (focused.name !== 'map') {
        return [];
      }
      return mapAutocomplete(service, focused.value);
    },
    async execute(ctx) {
      const service = injectedService ?? defaultTeleportService;
      if (!service) {
        await ctx.reply('Teleport service is not available.');
        return;
      }
      const rawMap = ctx.interaction.options.getString('map');
      const trimmedMap = rawMap?.trim() ?? '';

      try {
        if (!trimmedMap) {
          const maps = await service.listMaps();
          if (maps.length === 0) {
            await ctx.reply('No teleport locations have been configured yet.');
            return;
          }
          const header = `Maps with teleport locations (${maps.length}):`;
          const formatted = `${header}\n${maps.map((m) => `- ${escapeDiscordText(m)}`).join('\n')}`;
          if (formatted.length <= DISCORD_CONTENT_THRESHOLD) {
            await ctx.reply(formatted);
            return;
          }
          const attachment = new AttachmentBuilder(
            Buffer.from(`${header}\n${maps.map((m) => `- ${m}`).join('\n')}\n`, 'utf8'),
            { name: 'teleport-maps.txt' },
          );
          await ctx.reply({
            content: `${header} see attached file.`,
            files: [attachment],
          });
          return;
        }

        const cleanMap = validateMapName(trimmedMap);
        const locations = await service.listLocations(cleanMap);
        if (locations.length === 0) {
          const maps = await service.listMaps();
          if (maps.length === 0) {
            await ctx.reply(
              `No teleport locations found for \`${escapeDiscordText(cleanMap)}\`. No teleport locations have been configured yet.`,
            );
            return;
          }
          const available = maps.map(escapeDiscordText).join(', ');
          const replyText = `No teleport locations found for \`${escapeDiscordText(cleanMap)}\`.\nAvailable maps: ${available}`;
          await ctx.reply(
            replyText.length <= DISCORD_CONTENT_THRESHOLD
              ? replyText
              : `No teleport locations found for \`${escapeDiscordText(cleanMap)}\`. (${maps.length} maps configured; run \`/teleportlocations\` with no map to list them.)`,
          );
          return;
        }

        const displayMap = locations[0]?.map ?? cleanMap;
        const header = `Teleport locations for **${escapeDiscordText(displayMap)}** (${locations.length}):`;
        const formatted = `${header}\n\n${locations.map(formatDiscordLocation).join('\n\n')}`;

        if (formatted.length <= DISCORD_CONTENT_THRESHOLD) {
          await ctx.reply(formatted);
          return;
        }

        const fileText = `Teleport locations for ${displayMap} (${locations.length}):\n\n${locations.map(formatPlainTextLocation).join('\n\n')}\n`;
        const attachment = new AttachmentBuilder(Buffer.from(fileText, 'utf8'), {
          name: 'teleport-locations.txt',
        });
        await ctx.reply({
          content: `${header} see attached file.`,
          files: [attachment],
        });
      } catch (error) {
        if (error instanceof TeleportError) {
          await ctx.reply(escapeDiscordText(error.message));
          return;
        }
        throw error;
      }
    },
  };
}

/** `/teleportadd` — role-restricted owner CRUD command to create a teleport location. */
export function createTeleportAddCommand(injectedService?: TeleportService): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('teleportadd')
    .setDescription('Add a teleport location for a map')
    .addStringOption((option) =>
      option
        .setName('map')
        .setDescription('Map name (e.g. Contraband, Moshpit)')
        .setRequired(true)
        .setAutocomplete(true),
    )
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('Location name (spaces and dots allowed)')
        .setRequired(true),
    )
    .addNumberOption((option) =>
      option.setName('x').setDescription('X coordinate (float)').setRequired(true),
    )
    .addNumberOption((option) =>
      option.setName('y').setDescription('Y coordinate (float)').setRequired(true),
    )
    .addNumberOption((option) =>
      option.setName('z').setDescription('Z coordinate (float)').setRequired(true),
    )
    .addStringOption((option) =>
      option.setName('aliases').setDescription('Aliases separated by |').setRequired(false),
    );

  return {
    data: builder.toJSON(),
    access: 'restricted',
    visibility: 'ephemeral',
    async autocomplete(ctx) {
      const service = injectedService ?? defaultTeleportService;
      if (!service) return [];
      const focused = focusedStringValue(ctx);
      if (focused.name !== 'map') {
        return [];
      }
      return mapAutocomplete(service, focused.value);
    },
    async execute(ctx) {
      const service = injectedService ?? defaultTeleportService;
      if (!service) {
        await ctx.reply('Teleport service is not available.');
        return;
      }
      if (!isRestrictedCommandAllowed(ctx, 'teleportadd')) {
        await ctx.reply('You do not have permission to use `/teleportadd`.');
        return;
      }

      const map = ctx.interaction.options.getString('map', true);
      const name = ctx.interaction.options.getString('name', true);
      const x = ctx.interaction.options.getNumber('x', true);
      const y = ctx.interaction.options.getNumber('y', true);
      const z = ctx.interaction.options.getNumber('z', true);
      const rawAliases = ctx.interaction.options.getString('aliases');

      try {
        const aliases = parseAliasesInput(rawAliases ?? undefined);
        const created = await service.addLocation({
          map,
          name,
          coordinates: { x, y, z },
          aliases,
        });
        await ctx.reply(
          ['Added teleport location:', ...formatLocationSummaryLines(created)].join('\n'),
        );
      } catch (error) {
        if (error instanceof TeleportError) {
          await ctx.reply(escapeDiscordText(error.message));
          return;
        }
        throw error;
      }
    },
  };
}

/** `/teleportedit` — role-restricted owner CRUD command to update coordinates, name, or aliases. */
export function createTeleportEditCommand(injectedService?: TeleportService): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('teleportedit')
    .setDescription('Edit an existing teleport location')
    .addStringOption((option) =>
      option.setName('map').setDescription('Map name').setRequired(true).setAutocomplete(true),
    )
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('Current location name')
        .setRequired(true)
        .setAutocomplete(true),
    )
    .addNumberOption((option) =>
      option.setName('x').setDescription('New X coordinate (float)').setRequired(false),
    )
    .addNumberOption((option) =>
      option.setName('y').setDescription('New Y coordinate (float)').setRequired(false),
    )
    .addNumberOption((option) =>
      option.setName('z').setDescription('New Z coordinate (float)').setRequired(false),
    )
    .addStringOption((option) =>
      option.setName('new_name').setDescription('New location name').setRequired(false),
    )
    .addStringOption((option) =>
      option.setName('aliases').setDescription('New aliases separated by |').setRequired(false),
    )
    .addBooleanOption((option) =>
      option
        .setName('clear_aliases')
        .setDescription('Remove all aliases from this location')
        .setRequired(false),
    );

  return {
    data: builder.toJSON(),
    access: 'restricted',
    visibility: 'ephemeral',
    async autocomplete(ctx) {
      const service = injectedService ?? defaultTeleportService;
      if (!service) return [];
      const focused = focusedStringValue(ctx);
      if (focused.name === 'map') {
        return mapAutocomplete(service, focused.value);
      }
      if (focused.name === 'name') {
        const mapValue = ctx.interaction.options.getString('map') ?? '';
        return locationAutocomplete(service, mapValue, focused.value);
      }
      return [];
    },
    async execute(ctx) {
      const service = injectedService ?? defaultTeleportService;
      if (!service) {
        await ctx.reply('Teleport service is not available.');
        return;
      }
      if (!isRestrictedCommandAllowed(ctx, 'teleportedit')) {
        await ctx.reply('You do not have permission to use `/teleportedit`.');
        return;
      }

      const map = ctx.interaction.options.getString('map', true);
      const name = ctx.interaction.options.getString('name', true);
      const x = ctx.interaction.options.getNumber('x');
      const y = ctx.interaction.options.getNumber('y');
      const z = ctx.interaction.options.getNumber('z');
      const newName = ctx.interaction.options.getString('new_name');
      const aliasesRaw = ctx.interaction.options.getString('aliases');
      const clearAliases = ctx.interaction.options.getBoolean('clear_aliases') ?? false;

      try {
        const cleanMap = validateMapName(map);
        const cleanName = validateLocationName(name);
        const existing = await service.getLocation(cleanMap, cleanName);
        if (!existing) {
          await ctx.reply(
            `Teleport location \`${escapeDiscordText(cleanName)}\` was not found on map \`${escapeDiscordText(cleanMap)}\`.`,
          );
          return;
        }

        const hasCoordChange = x !== null || y !== null || z !== null;
        const hasAliasChange = clearAliases || aliasesRaw !== null;
        if (!hasCoordChange && newName === null && !hasAliasChange) {
          await ctx.reply(
            'Provide at least one field to update (`x`, `y`, `z`, `new_name`, `aliases`, or `clear_aliases`).',
          );
          return;
        }
        if (clearAliases && aliasesRaw !== null) {
          await ctx.reply('Cannot use both `aliases` and `clear_aliases` at the same time.');
          return;
        }

        const nextName = newName !== null ? validateLocationName(newName) : existing.name;
        const nextAliases = clearAliases
          ? []
          : aliasesRaw !== null
            ? validateAliasesAgainstName(nextName, parseAliasesInput(aliasesRaw))
            : validateAliasesAgainstName(nextName, existing.aliases);
        const nextCoords = validateCoordinates({
          x: x ?? existing.coordinates.x,
          y: y ?? existing.coordinates.y,
          z: z ?? existing.coordinates.z,
        });

        const promptLines = [
          `Save changes to \`${escapeDiscordText(existing.name)}\` on \`${escapeDiscordText(existing.map)}\`?`,
          ...(nextName !== existing.name ? [`New name: \`${escapeDiscordText(nextName)}\``] : []),
          `Coordinates: ${formatCoordinates(nextCoords)}`,
          `Aliases: ${formatAliasList(nextAliases)}`,
        ];

        const answer = await confirm(ctx.interaction, {
          prompt: promptLines.join('\n'),
          confirmLabel: 'Save changes',
          danger: false,
        });
        if (answer !== 'confirmed') {
          return;
        }

        const updated = await service.editLocation(existing.map, existing.name, {
          ...(newName !== null ? { newName: nextName } : {}),
          ...(hasCoordChange ? { coordinates: nextCoords } : {}),
          ...(hasAliasChange ? { aliases: nextAliases } : {}),
        });

        await ctx.reply(
          ['Updated teleport location:', ...formatLocationSummaryLines(updated)].join('\n'),
        );
      } catch (error) {
        if (error instanceof TeleportError) {
          await ctx.reply(escapeDiscordText(error.message));
          return;
        }
        throw error;
      }
    },
  };
}

/** `/teleportremove` — role-restricted owner CRUD command to delete a teleport location. */
export function createTeleportRemoveCommand(injectedService?: TeleportService): SlashCommand {
  const builder = new SlashCommandBuilder()
    .setName('teleportremove')
    .setDescription('Remove a teleport location from a map')
    .addStringOption((option) =>
      option.setName('map').setDescription('Map name').setRequired(true).setAutocomplete(true),
    )
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('Location name')
        .setRequired(true)
        .setAutocomplete(true),
    );

  return {
    data: builder.toJSON(),
    access: 'restricted',
    visibility: 'ephemeral',
    async autocomplete(ctx) {
      const service = injectedService ?? defaultTeleportService;
      if (!service) return [];
      const focused = focusedStringValue(ctx);
      if (focused.name === 'map') {
        return mapAutocomplete(service, focused.value);
      }
      if (focused.name === 'name') {
        const mapValue = ctx.interaction.options.getString('map') ?? '';
        return locationAutocomplete(service, mapValue, focused.value);
      }
      return [];
    },
    async execute(ctx) {
      const service = injectedService ?? defaultTeleportService;
      if (!service) {
        await ctx.reply('Teleport service is not available.');
        return;
      }
      if (!isRestrictedCommandAllowed(ctx, 'teleportremove')) {
        await ctx.reply('You do not have permission to use `/teleportremove`.');
        return;
      }

      const map = ctx.interaction.options.getString('map', true);
      const name = ctx.interaction.options.getString('name', true);

      try {
        const cleanMap = validateMapName(map);
        const cleanName = validateLocationName(name);
        const existing = await service.getLocation(cleanMap, cleanName);
        if (!existing) {
          await ctx.reply(
            `Teleport location \`${escapeDiscordText(cleanName)}\` was not found on map \`${escapeDiscordText(cleanMap)}\`.`,
          );
          return;
        }

        const promptLines = [
          `Delete teleport location \`${escapeDiscordText(existing.name)}\` from \`${escapeDiscordText(existing.map)}\`?`,
          `Coordinates: ${formatCoordinates(existing.coordinates)}`,
          `Aliases: ${formatAliasList(existing.aliases)}`,
        ];

        const answer = await confirm(ctx.interaction, {
          prompt: promptLines.join('\n'),
          confirmLabel: 'Delete',
          danger: true,
        });
        if (answer !== 'confirmed') {
          return;
        }

        const removed = await service.removeLocation(existing.map, existing.name);
        if (!removed) {
          await ctx.reply(
            `Teleport location \`${escapeDiscordText(existing.name)}\` was already removed from \`${escapeDiscordText(existing.map)}\`.`,
          );
          return;
        }

        await ctx.reply(
          ['Deleted teleport location:', ...formatLocationSummaryLines(removed)].join('\n'),
        );
      } catch (error) {
        if (error instanceof TeleportError) {
          await ctx.reply(escapeDiscordText(error.message));
          return;
        }
        throw error;
      }
    },
  };
}

/** Returns all Discord teleport slash commands. */
export function createTeleportCommands(
  service?: TeleportService,
  options: TeleportCommandOptions = {},
): readonly SlashCommand[] {
  return [
    createTeleportLocationsCommand(service, options),
    createTeleportAddCommand(service),
    createTeleportEditCommand(service),
    createTeleportRemoveCommand(service),
  ];
}
