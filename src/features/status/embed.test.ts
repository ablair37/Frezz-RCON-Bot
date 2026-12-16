import type { APIEmbed } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { ServerConfig } from '../../config/index.js';
import type { OnlinePlayer, ServerLiveState } from '../../servers/index.js';
import {
  buildStatusEmbed,
  buildStatusPayload,
  escapeDiscordText,
  STATUS_EMBED_LIMITS,
  STATUS_OFFLINE_COLOR,
  STATUS_ONLINE_COLOR,
  statusEmbedCharCount,
  statusMarker,
  UNKNOWN_FALLBACK,
} from './index.js';

interface ServerOverrides {
  id?: string;
  name?: string;
  host?: string;
  port?: number;
  channel?: string | null;
  showPlayerList?: boolean;
  hideIpPort?: boolean;
  country?: string;
}

function makeServer(overrides: ServerOverrides = {}): ServerConfig {
  const channel = overrides.channel === undefined ? '100000000000000010' : overrides.channel;
  return {
    id: overrides.id ?? 'eu_1',
    name: overrides.name ?? "Fred's Fights EU #1",
    rcon: {
      host: overrides.host ?? '203.0.113.10',
      port: overrides.port ?? 27020,
      commandTimeoutMs: 5000,
      password: 'test-secret',
    },
    ignoreGlobalPunishments: false,
    adminListSaving: false,
    saveAdminActivity: true,
    teleportSystem: false,
    automod: false,
    whitelist: { enabled: false, kickOnlineOnEnable: true },
    punishments: { save: true },
    killstreaks: { enabled: false, countBotKills: false },
    status: {
      ...(channel ? { channel } : {}),
      updateIntervalSeconds: 60,
      showPlayerList: overrides.showPlayerList ?? true,
      hideIpPort: overrides.hideIpPort ?? false,
      ...(overrides.country !== undefined ? { country: overrides.country } : {}),
    },
    mapVote: {
      enabled: false,
      voteDurationSeconds: 60,
      cooldownSeconds: 600,
      initialDelaySeconds: 120,
      threshold: 0.5,
      maps: [],
    },
    serverDown: { afterMinutes: 5, pingRoles: [] },
    stats: {},
    logChannels: {},
    ingameCommands: [],
  };
}

interface PlayerInput {
  name: string;
  id?: string;
}

function makeState(
  overrides: {
    connected?: boolean;
    map?: string | null;
    gamemode?: string | null;
    maxPlayers?: number | null;
    players?: PlayerInput[];
  } = {},
): ServerLiveState {
  const players = new Map<string, OnlinePlayer>();
  (overrides.players ?? []).forEach((player, index) => {
    const playFabId = player.id ?? `AABBCCDDEEFF00${String(index).padStart(2, '0')}`;
    players.set(playFabId, {
      playFabId,
      name: player.name,
      ping: 20,
      team: 'red',
      joinedAt: new Date(1700000000000),
    });
  });
  const connected = overrides.connected ?? true;
  return {
    serverId: 'eu_1',
    serverName: "Fred's Fights EU #1",
    connected,
    clientState: connected ? 'authenticated' : 'disconnected',
    map: overrides.map === undefined ? 'Grad' : overrides.map,
    gamemode: overrides.gamemode === undefined ? 'Frontline' : overrides.gamemode,
    hostname: "Fred's Fights EU #1",
    maxPlayers: overrides.maxPlayers === undefined ? 32 : overrides.maxPlayers,
    matchState: 'in_progress',
    rawMatchState: 'MatchState: Playing',
    players,
    admins: new Set(),
    adminsKnown: true,
    adminsRefreshedAt: new Date(1700000000000),
    lastConnectedAt: new Date(1700000000000),
    lastDisconnectedAt: null,
    downSince: null,
    downAlertSent: false,
    subscribedChannels: new Set(),
  };
}

function fieldValues(embed: APIEmbed): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const field of embed.fields ?? []) {
    const values = map.get(field.name) ?? [];
    values.push(field.value);
    map.set(field.name, values);
  }
  return map;
}

function singleField(embed: APIEmbed, name: string): string {
  const values = fieldValues(embed).get(name);
  expect(values).toHaveLength(1);
  return values![0]!;
}

describe('status embed', () => {
  it('renders online status, players, map, mode, connect link and marker', () => {
    const server = makeServer();
    const state = makeState({
      players: [{ name: 'Alice' }, { name: 'Bob' }],
      map: 'Grad',
      gamemode: 'Frontline',
    });
    const now = 1_700_000_000_000;
    const embed = buildStatusEmbed(server, state, { now });

    expect(embed.title).toBe("Fred's Fights EU #1");
    expect(embed.color).toBe(STATUS_ONLINE_COLOR);
    expect(embed.timestamp).toBe(new Date(now).toISOString());
    expect(embed.footer?.text).toBe(statusMarker('eu_1'));
    expect(singleField(embed, 'Status')).toBe('Online');
    expect(singleField(embed, 'Players')).toBe('2/32');
    expect(singleField(embed, 'Map')).toBe('Grad');
    expect(singleField(embed, 'Mode')).toBe('Frontline');
    expect(singleField(embed, 'Connect')).toBe('steam://connect/203.0.113.10:27020');
    const list = singleField(embed, 'Player list');
    expect(list).toContain('Alice');
    expect(list).toContain('Bob');
  });

  it('renders offline status with zero players and fallback map/mode', () => {
    const server = makeServer();
    const state = makeState({
      connected: false,
      map: null,
      gamemode: null,
      players: [{ name: 'StalePlayer' }],
    });
    const embed = buildStatusEmbed(server, state);

    expect(embed.color).toBe(STATUS_OFFLINE_COLOR);
    expect(singleField(embed, 'Status')).toBe('Offline');
    expect(singleField(embed, 'Players')).toBe('0/32');
    expect(singleField(embed, 'Map')).toBe(UNKNOWN_FALLBACK);
    expect(singleField(embed, 'Mode')).toBe(UNKNOWN_FALLBACK);
    expect(singleField(embed, 'Connect')).toBe('steam://connect/203.0.113.10:27020');
    expect(fieldValues(embed).get('Player list')).toBeUndefined();
    expect(JSON.stringify(embed)).not.toContain('StalePlayer');
  });

  it('handles undefined server state gracefully', () => {
    const server = makeServer();
    const embed = buildStatusEmbed(server, undefined);
    expect(singleField(embed, 'Status')).toBe('Offline');
    expect(singleField(embed, 'Players')).toBe('0');
    expect(singleField(embed, 'Map')).toBe(UNKNOWN_FALLBACK);
    expect(singleField(embed, 'Mode')).toBe(UNKNOWN_FALLBACK);
  });

  it('escapes markdown and mention syntax in server, map, mode and player text and disables mentions', () => {
    const evilName =
      '**bold** _italic_ `code` [link](x) > quote | pipe # tag \\slash\nsecond @everyone <@123>';
    const server = makeServer({ name: evilName, host: '127.0.0.1', port: 27015 });
    const state = makeState({
      map: '*Grad_`',
      gamemode: '> Frontline @here',
      players: [{ name: '@everyone *Alice* (admin)' }],
    });

    const embed = buildStatusEmbed(server, state);
    expect(embed.title).not.toContain('**bold**');
    expect(embed.title).not.toContain('\n');
    expect(embed.title).toContain('\\*\\*bold\\*\\*');
    expect(embed.title).toContain('@\u200beveryone');
    expect(embed.title).toContain('@\u200b123');
    expect(embed.title).not.toContain('@everyone');
    expect(embed.title).not.toContain('<@123>');
    expect(singleField(embed, 'Map')).toContain('\\*Grad\\_\\`');
    expect(singleField(embed, 'Mode')).not.toContain('@here');
    expect(singleField(embed, 'Mode')).toContain('@\u200bhere');
    const list = singleField(embed, 'Player list');
    expect(list).not.toContain('@everyone');
    expect(list).toContain('@\u200beveryone');
    expect(list).toContain('\\*Alice\\*');
    expect(list).toContain('\\(admin\\)');

    const payload = buildStatusPayload(server, state);
    expect(payload.allowedMentions).toEqual({ parse: [] });
    expect(payload.embeds).toHaveLength(1);
  });

  it('omits player names when showPlayerList is false but keeps the count', () => {
    const server = makeServer({ showPlayerList: false });
    const state = makeState({ players: [{ name: 'HiddenPlayer' }, { name: 'Other' }] });
    const embed = buildStatusEmbed(server, state);

    expect(singleField(embed, 'Players')).toBe('2/32');
    expect(fieldValues(embed).get('Player list')).toBeUndefined();
    expect(JSON.stringify(embed)).not.toContain('HiddenPlayer');
  });

  it('shows the configured country flag and normalizes the ISO code', () => {
    const server = makeServer({ country: ' us ' });
    const embed = buildStatusEmbed(server, makeState());

    expect(singleField(embed, 'Country')).toBe('🇺🇸 US');
    expect(JSON.stringify(embed)).toContain('🇺🇸');
  });

  it('shows no country flag when status.country is unset', () => {
    const embed = buildStatusEmbed(makeServer(), makeState());

    expect(fieldValues(embed).get('Country')).toBeUndefined();
    expect(JSON.stringify(embed)).not.toContain('🇺🇸');
  });

  it('shows no country flag when status.country is not a valid ISO code', () => {
    const embed = buildStatusEmbed(makeServer({ country: 'ZZ' }), makeState());

    expect(fieldValues(embed).get('Country')).toBeUndefined();
    expect(JSON.stringify(embed)).not.toContain('Country');
  });

  it('shows the country flag but still hides the IP and port when hideIpPort is true', () => {
    const server = makeServer({
      host: '203.0.113.44',
      port: 27099,
      hideIpPort: true,
      country: 'DE',
    });
    const embed = buildStatusEmbed(server, makeState());

    expect(singleField(embed, 'Country')).toBe('🇩🇪 DE');
    expect(fieldValues(embed).get('Connect')).toBeUndefined();
    const serialized = JSON.stringify(embed);
    expect(serialized).not.toContain('203.0.113.44');
    expect(serialized).not.toContain('27099');
    expect(serialized).not.toContain('steam://connect');
  });

  it('chunks player names into multiple fields within Discord limits', () => {
    const players = Array.from({ length: 55 }, (_, index) => ({
      name: `Player ${index} ${'x'.repeat(45)}`,
    }));
    const embed = buildStatusEmbed(makeServer(), makeState({ players }));
    const listFields = (embed.fields ?? []).filter((field) => field.name.startsWith('Player list'));

    expect(listFields.length).toBeGreaterThan(1);
    expect(listFields.length).toBeLessThanOrEqual(STATUS_EMBED_LIMITS.maxPlayerListFields);
    for (const field of listFields) {
      expect(field.value.length).toBeLessThanOrEqual(STATUS_EMBED_LIMITS.maxFieldValue);
    }
    expect(listFields[0]!.name).toMatch(/^Player list \(1\/\d+\)$/);
    for (let index = 0; index < 55; index += 1) {
      expect(JSON.stringify(embed)).toContain(`Player ${index} `);
    }
    expect(statusEmbedCharCount(embed)).toBeLessThanOrEqual(6000);
  });

  it('caps player-list fields and notes the overflow without exceeding embed limits', () => {
    const players = Array.from({ length: 300 }, (_, index) => ({
      name: `OverflowPlayer${index} ${'y'.repeat(60)}`,
    }));
    const embed = buildStatusEmbed(makeServer(), makeState({ players }));
    const listFields = (embed.fields ?? []).filter((field) => field.name.startsWith('Player list'));

    expect(listFields).toHaveLength(STATUS_EMBED_LIMITS.maxPlayerListFields);
    for (const field of listFields) {
      expect(field.value.length).toBeLessThanOrEqual(STATUS_EMBED_LIMITS.maxFieldValue);
    }
    expect(listFields.at(-1)!.value).toContain('more');
    expect(statusEmbedCharCount(embed)).toBeLessThanOrEqual(6000);
  });

  it('truncates very long title, map, mode and player names safely', () => {
    const server = makeServer({ name: 'N'.repeat(400) });
    const state = makeState({
      map: 'M'.repeat(500),
      gamemode: 'G'.repeat(500),
      players: [{ name: 'P'.repeat(5000) }],
    });
    const embed = buildStatusEmbed(server, state);

    expect(embed.title!.length).toBeLessThanOrEqual(256);
    expect(singleField(embed, 'Map').length).toBeLessThanOrEqual(256);
    expect(singleField(embed, 'Mode').length).toBeLessThanOrEqual(256);
    for (const field of embed.fields ?? []) {
      expect(field.value.length).toBeLessThanOrEqual(STATUS_EMBED_LIMITS.maxFieldValue);
      expect(field.name.length).toBeLessThanOrEqual(256);
    }
    expect(statusEmbedCharCount(embed)).toBeLessThanOrEqual(6000);
  });

  it('escapes standalone helper output deterministically', () => {
    expect(escapeDiscordText('a_b*c`d\\e')).toBe('a\\_b\\*c\\`d\\\\e');
    expect(escapeDiscordText('  hi\nthere\t@here  ')).toBe('hi there @\u200bhere');
  });
});
