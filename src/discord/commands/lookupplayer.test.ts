import type { ChatInputCommandInteraction, InteractionEditReplyOptions } from 'discord.js';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../config/index.js';
import {
  PlayFabApiError,
  PlayFabService,
  PlayFabTimeoutError,
  type PlayerProfile,
  type PlayerRankStats,
} from '../../services/index.js';
import { createFakeMordhauPlayFab } from '../../services/fixtures/mordhau-playfab.js';
import type { OnlinePlayer } from '../../servers/index.js';
import {
  createLookupPlayerCommand,
  setDefaultLookupPlayerService,
  type LookupPlayerServiceLike,
} from './lookupplayer.js';
import type { CommandContext } from './types.js';

const OWNER_ROLE = '100000000000000002';
const ADMIN_USER = '300000000000000001';
const PLAYFAB_ID = '8DB047B901A3A6D0';
const STEAM_ID = '76561198012345678';
const OTHER_ID = 'AAAAAAAAAAAAAA';

const config = {
  discord: {
    guildId: '100000000000000001',
    roles: [
      { name: 'Owner', ids: [OWNER_ROLE], commands: ['*'], receiveMentions: true },
      {
        name: 'Moderator',
        ids: ['100000000000000003'],
        commands: ['ban'],
        receiveMentions: false,
      },
    ],
  },
  servers: [
    { id: 'eu_1', name: 'EU *1*' },
    { id: 'na_1', name: 'NA #1' },
  ],
  env: { PLAYFAB_CUSTOM_ID: 'custom-id' },
} as unknown as AppConfig;

const profile: PlayerProfile = {
  playFabId: PLAYFAB_ID,
  steamId: STEAM_ID,
  name: 'Sir *Knight* @everyone <@123>',
  previousNames: [],
  platformIds: [
    { platform: 'playfab', id: PLAYFAB_ID },
    { platform: 'steam', id: STEAM_ID },
  ],
  updatedAt: new Date('2026-12-15T00:00:00Z'),
  expiresAt: new Date('2026-12-15T00:15:00Z'),
};

const stats: PlayerRankStats = {
  teamfight: { mmr: 1450, fights: 23 },
  duel: { mmr: 1200, fights: 7 },
  casual: { mmr: 1000, fights: 1 },
};

function online(playFabId: string, name: string): OnlinePlayer {
  return { playFabId, name, ping: null, team: null, joinedAt: new Date() };
}

function makeService() {
  const lookupPlayer = vi.fn<LookupPlayerServiceLike['lookupPlayer']>(() =>
    Promise.resolve(profile),
  );
  const lookupPlayerStats = vi.fn<LookupPlayerServiceLike['lookupPlayerStats']>(() =>
    Promise.resolve(stats),
  );
  return {
    lookupPlayer,
    lookupPlayerStats,
    service: { lookupPlayer, lookupPlayerStats } satisfies LookupPlayerServiceLike,
  };
}

function makeManager(
  options: {
    players?: Record<string, OnlinePlayer[]>;
    admins?: Record<string, Record<string, boolean | null>>;
  } = {},
) {
  const getOnlinePlayers = vi.fn((serverId: string) => options.players?.[serverId] ?? []);
  const isLiveAdmin = vi.fn(
    (serverId: string, playFabId: string) => options.admins?.[serverId]?.[playFabId] ?? false,
  );
  return { getOnlinePlayers, isLiveAdmin };
}

function makeContext(input: string, options: { roles?: string[] } = {}) {
  const replies: (string | InteractionEditReplyOptions)[] = [];
  const interaction = {
    user: { id: ADMIN_USER },
    member: { roles: options.roles ?? [OWNER_ROLE] },
    options: {
      getString: (name: string) => (name === 'player' ? input : null),
      getFocused: () => ({ name: 'player', value: input }),
    },
    editReply: vi.fn().mockResolvedValue(undefined),
  } as unknown as ChatInputCommandInteraction;
  const ctx = {
    interaction,
    config,
    logger: pino({ level: 'silent' }),
    reply: (payload: string | InteractionEditReplyOptions) => {
      replies.push(payload);
      return Promise.resolve();
    },
  } as unknown as CommandContext;
  const text = () =>
    replies
      .map((payload) => (typeof payload === 'string' ? payload : (payload.content ?? '')))
      .join('\n');
  return { ctx, replies, text };
}

afterEach(() => {
  setDefaultLookupPlayerService(undefined);
});

describe('/lookupplayer', () => {
  it('uses the installed shared service and stops looking up once it is cleared', async () => {
    const { lookupPlayer, service } = makeService();
    // Registered before the runtime installs its service, as in production.
    const command = createLookupPlayerCommand({ manager: makeManager() });
    const first = makeContext(PLAYFAB_ID);
    await command.execute(first.ctx);
    expect(first.text()).toBe('Player lookup is not available.');

    setDefaultLookupPlayerService(service);
    const second = makeContext(PLAYFAB_ID);
    await command.execute(second.ctx);
    expect(lookupPlayer).toHaveBeenCalledWith(PLAYFAB_ID);
    expect(second.text()).toContain(`PlayFab ID: \`${PLAYFAB_ID}\``);

    setDefaultLookupPlayerService(undefined);
    const third = makeContext(PLAYFAB_ID);
    await command.execute(third.ctx);
    expect(third.text()).toBe('Player lookup is not available.');
    expect(lookupPlayer).toHaveBeenCalledOnce();
  });

  it('shows name, IDs, MMR, fight stats and admin status for a PlayFab ID with escapes', async () => {
    const { lookupPlayer, lookupPlayerStats, service } = makeService();
    const manager = makeManager({ admins: { eu_1: { [PLAYFAB_ID]: true } } });
    const command = createLookupPlayerCommand({ service, manager });
    const { ctx, text } = makeContext(PLAYFAB_ID);

    await command.execute(ctx);

    const output = text();
    expect(lookupPlayer).toHaveBeenCalledWith(PLAYFAB_ID);
    expect(lookupPlayerStats).toHaveBeenCalledWith(PLAYFAB_ID);
    expect(output).toContain('Name: Sir \\*Knight\\*');
    expect(output).not.toContain('@everyone');
    expect(output).not.toContain('<@123>');
    expect(output).toContain(`PlayFab ID: \`${PLAYFAB_ID}\``);
    expect(output).toContain(`Steam ID: \`${STEAM_ID}\``);
    expect(output).toContain('Teamfight MMR: 1450 (23 fights)');
    expect(output).toContain('Duel MMR: 1200 (7 fights)');
    expect(output).toContain('Casual MMR: 1000 (1 fight)');
    expect(output).toContain('Admin: Yes');
    expect(output).toContain('↳ EU \\*1\\*');
  });

  it('treats an exact Steam ID as an ID and never matches an online player name', async () => {
    const { lookupPlayer, service } = makeService();
    const manager = makeManager({ players: { eu_1: [online(OTHER_ID, STEAM_ID)] } });
    const command = createLookupPlayerCommand({ service, manager });
    const { ctx, text } = makeContext(STEAM_ID);

    await command.execute(ctx);

    expect(lookupPlayer).toHaveBeenCalledWith(STEAM_ID);
    expect(lookupPlayer).not.toHaveBeenCalledWith(OTHER_ID);
    expect(manager.getOnlinePlayers).not.toHaveBeenCalled();
    expect(text()).toContain(`Steam ID: \`${STEAM_ID}\``);
  });

  it('resolves an exact online player name through the shared player picker', async () => {
    const { lookupPlayer, service } = makeService();
    const manager = makeManager({ players: { eu_1: [online(PLAYFAB_ID, 'Bob')] } });
    const command = createLookupPlayerCommand({ service, manager });
    const { ctx, text } = makeContext('Bob');

    await command.execute(ctx);

    expect(manager.getOnlinePlayers).toHaveBeenCalledWith('eu_1');
    expect(lookupPlayer).toHaveBeenCalledWith(PLAYFAB_ID);
    expect(text()).toContain('Admin: No');
  });

  it('renders MMR as unavailable when PlayFab omits statistics', async () => {
    const { lookupPlayerStats, service } = makeService();
    lookupPlayerStats.mockResolvedValue(null);
    const command = createLookupPlayerCommand({ service, manager: makeManager() });
    const { ctx, text } = makeContext(PLAYFAB_ID);

    await command.execute(ctx);

    expect(text()).toContain('MMR: unavailable');
    expect(text()).not.toContain('Teamfight MMR: 0');
  });

  it('reports an unknown player ID without fetching statistics', async () => {
    const { lookupPlayer, lookupPlayerStats, service } = makeService();
    lookupPlayer.mockResolvedValue(null);
    const command = createLookupPlayerCommand({ service, manager: makeManager() });
    const { ctx, text } = makeContext(PLAYFAB_ID);

    await command.execute(ctx);

    expect(lookupPlayerStats).not.toHaveBeenCalled();
    expect(text()).toContain('Player not found in PlayFab');
  });

  it('reports an unknown name without calling PlayFab', async () => {
    const { lookupPlayer, service } = makeService();
    const manager = makeManager({ players: { eu_1: [] } });
    const command = createLookupPlayerCommand({ service, manager });
    const { ctx, text } = makeContext('Nobody');

    await command.execute(ctx);

    expect(lookupPlayer).not.toHaveBeenCalled();
    expect(text()).toContain('No matching online player');
  });

  it('gives a clear reply when PlayFab fails', async () => {
    const { lookupPlayer, service } = makeService();
    lookupPlayer.mockRejectedValue(
      new PlayFabApiError('/Server/GetPlayerProfile', 'PlayFab is down'),
    );
    const command = createLookupPlayerCommand({ service, manager: makeManager() });
    const { ctx, text } = makeContext(PLAYFAB_ID);

    await expect(command.execute(ctx)).resolves.toBeUndefined();

    expect(text()).toContain('PlayFab lookup failed');
  });

  it('gives a clear reply when the statistics lookup fails', async () => {
    const { lookupPlayerStats, service } = makeService();
    lookupPlayerStats.mockRejectedValue(
      new PlayFabApiError('/Server/GetPlayerCombinedInfo', 'PlayFab is down'),
    );
    const command = createLookupPlayerCommand({ service, manager: makeManager() });
    const { ctx, text } = makeContext(PLAYFAB_ID);

    await expect(command.execute(ctx)).resolves.toBeUndefined();

    expect(text()).toContain('PlayFab lookup failed');
  });

  it('gives a clear reply when the PlayFab lookup times out', async () => {
    const { lookupPlayer, service } = makeService();
    lookupPlayer.mockRejectedValue(new PlayFabTimeoutError('/Client/GetPlayerProfile', 10_000));
    const command = createLookupPlayerCommand({ service, manager: makeManager() });
    const { ctx, text } = makeContext(PLAYFAB_ID);

    await expect(command.execute(ctx)).resolves.toBeUndefined();

    expect(text()).toContain('timed out');
  });

  it('gives a clear reply when the statistics lookup times out', async () => {
    const { lookupPlayerStats, service } = makeService();
    lookupPlayerStats.mockRejectedValue(
      new PlayFabTimeoutError('/Server/GetPlayerCombinedInfo', 10_000),
    );
    const command = createLookupPlayerCommand({ service, manager: makeManager() });
    const { ctx, text } = makeContext(PLAYFAB_ID);

    await expect(command.execute(ctx)).resolves.toBeUndefined();

    expect(text()).toContain('timed out');
  });

  it('denies members without a role granting lookupplayer', async () => {
    const { lookupPlayer, service } = makeService();
    const command = createLookupPlayerCommand({ service, manager: makeManager() });
    const { ctx, text } = makeContext(PLAYFAB_ID, { roles: [] });

    await command.execute(ctx);

    expect(text()).toContain('permission');
    expect(lookupPlayer).not.toHaveBeenCalled();
  });
});

describe('/lookupplayer against PlayFab in client mode (#206)', () => {
  function clientService() {
    const playFab = createFakeMordhauPlayFab([
      { playFabId: PLAYFAB_ID, displayName: 'SirKnight', steamId: STEAM_ID, teamfightMmr: 1450 },
    ]);
    return new PlayFabService({ playFabCustomId: 'custom-id', fetch: playFab.fetch });
  }

  it('shows the player for a PlayFab ID, with the Steam ID unknown', async () => {
    const command = createLookupPlayerCommand({
      service: clientService(),
      manager: makeManager(),
    });
    const { ctx, text } = makeContext(PLAYFAB_ID);

    await command.execute(ctx);

    expect(text()).toContain('Name: SirKnight');
    expect(text()).toContain(`PlayFab ID: \`${PLAYFAB_ID}\``);
    expect(text()).toContain('Steam ID: unknown');
    expect(text()).toContain('Teamfight MMR: 1450');
    expect(text()).not.toContain('lookup failed');
  });

  it('shows the player for an online name', async () => {
    const manager = makeManager({ players: { eu_1: [online(PLAYFAB_ID, 'SirKnight')] } });
    const command = createLookupPlayerCommand({ service: clientService(), manager });
    const { ctx, text } = makeContext('SirKnight');

    await command.execute(ctx);

    expect(text()).toContain('Name: SirKnight');
    expect(text()).toContain(`PlayFab ID: \`${PLAYFAB_ID}\``);
    // The online list carries PlayFab IDs only, so there is no Steam ID to pass through.
    expect(text()).toContain('Steam ID: unknown');
    expect(text()).not.toContain('lookup failed');
  });
});
