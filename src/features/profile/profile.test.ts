/* eslint-disable @typescript-eslint/unbound-method -- assertions read vi.fn() mocks. */
import { type APIEmbed, type Interaction, MessageFlags } from 'discord.js';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../config/index.js';
import { CommandRegistry } from '../../discord/commands/registry.js';
import type { CommandContext } from '../../discord/commands/types.js';
import { createInteractionHandler } from '../../discord/router.js';
import { createFakeMordhauPlayFab } from '../../services/fixtures/mordhau-playfab.js';
import { PlayFabService, type PlayerProfile } from '../../services/playfab.js';
import { createProfileCommand } from './command.js';
import { createProfileSources, type ProfileSourceDeps } from './sources.js';
import type { ProfileSources } from './types.js';

const logger = pino({ level: 'silent' });
const PLAYFAB = '8DB047B901A3A6D0';
const ALT_PLAYFAB = '1111222233334444';
const STEAM = '76561198000000001';
const OTHER_STEAM = '76561198000000002';
const DISCORD = '100000000000000005';
const now = new Date('2026-12-16T12:00:00Z');
const config = { servers: [{ id: 'eu_1', name: 'EU 1' }] } as unknown as AppConfig;

function fullSources(overrides: Partial<ProfileSources> = {}): ProfileSources {
  return {
    resolveSteamId: vi.fn().mockResolvedValue(PLAYFAB),
    identity: vi.fn().mockResolvedValue({
      name: 'Knight @everyone',
      previousNames: ['[Free Nitro](https://evil.example)', 'OldKnight'],
      steamId: STEAM,
    }),
    link: vi.fn().mockResolvedValue({ discordId: DISCORD, discordUsername: 'knight_d' }),
    punishments: vi.fn().mockResolvedValue({
      counts: { ban: 2, kick: 1, mute: 3, global: 1 },
      latest: [
        {
          date: new Date('2026-12-01T00:00:00Z'),
          type: 'ban',
          serverId: 'eu_1',
          serverName: 'EU 1',
          adminName: 'Mod <@123456789012345678>',
          reason: 'Teamkilling',
          durationMinutes: 60,
        },
      ],
      recordedNames: ['Knight @everyone', 'KnightAtBan'],
    }),
    warns: vi.fn().mockResolvedValue({
      active: 1,
      expired: 2,
      latest: [
        {
          date: new Date('2026-12-10T00:00:00Z'),
          serverId: 'eu_1',
          reason: 'Spam',
          adminName: 'Mod',
          count: 1,
          active: true,
        },
      ],
    }),
    automod: vi.fn().mockResolvedValue({
      total: 4,
      latest: [
        {
          date: new Date('2026-12-11T00:00:00Z'),
          serverId: 'eu_1',
          source: 'chat',
          matchedWords: ['badword'],
          actionTaken: 'mute',
        },
      ],
    }),
    playtime: vi.fn().mockResolvedValue({
      scope: 'admins-only',
      totalSeconds: 7200,
      recentSeconds: 3600,
      recentDays: 30,
    }),
    alts: vi
      .fn()
      .mockResolvedValue([
        { sharedField: 'Steam ID', playFabId: ALT_PLAYFAB, steamId: STEAM, name: 'Smurf' },
      ]),
    ...overrides,
  };
}

function context(player: string, page: number | null = null) {
  return {
    logger,
    config,
    reply: vi.fn().mockResolvedValue(undefined),
    interaction: {
      user: { id: '100000000000000003' },
      options: {
        getString: () => player,
        getInteger: () => page,
        getFocused: () => '',
      },
    },
  } as unknown as CommandContext & { reply: ReturnType<typeof vi.fn> };
}

function embedOf(ctx: { reply: ReturnType<typeof vi.fn> }): APIEmbed {
  const payload = ctx.reply.mock.calls.at(-1)![0] as {
    embeds: { toJSON(): APIEmbed }[];
    allowedMentions: object;
  };
  expect(payload.allowedMentions).toEqual({ parse: [] });
  return payload.embeds[0]!.toJSON();
}

function field(embed: APIEmbed, name: string): string {
  return embed.fields!.find((f) => f.name === name)!.value;
}

describe('/profile', () => {
  it('shows every section for a full profile, escaped', async () => {
    const sources = fullSources();
    const pick = vi.fn();
    const ctx = context(PLAYFAB.toLowerCase());
    await createProfileCommand({ sources: () => sources, pick, now: () => now }).execute(ctx);

    expect(pick).not.toHaveBeenCalled();
    const embed = embedOf(ctx);
    expect(embed.fields!.map((f) => f.name)).toEqual([
      'Identity',
      'Punishments',
      'Warns',
      'AutoMod',
      'Playtime',
      'Possible alts',
    ]);
    const identity = field(embed, 'Identity');
    expect(identity).toContain(`PlayFab ID: ${PLAYFAB}`);
    expect(identity).toContain(`Steam ID: ${STEAM}`);
    expect(identity).toContain(`Discord: <@${DISCORD}> (knight\\_d) ${DISCORD}`);
    expect(identity).toContain('OldKnight');
    expect(identity).toContain('KnightAtBan');
    expect(identity).not.toContain('[Free Nitro](https://evil.example)');
    expect(field(embed, 'Punishments')).toContain('Bans 2 · Kicks 1 · Mutes 3 · Global 1');
    expect(field(embed, 'Punishments')).toContain('2026-12-01 · ban (60 min) · EU 1');
    expect(field(embed, 'Warns')).toContain('Active 1 · Expired 2');
    expect(field(embed, 'AutoMod')).toContain('Infractions: 4');
    expect(field(embed, 'Playtime')).toContain('Total 2h 0m · Last 30 days 1h 0m');
    expect(field(embed, 'Playtime')).toContain('Only admin playtime is tracked today.');
    expect(field(embed, 'Possible alts')).toContain(
      `Possible alt: Smurf · PlayFab ${ALT_PLAYFAB} · Steam ${STEAM} · shares Steam ID`,
    );
    expect(sources.alts).toHaveBeenCalledWith({
      playFabId: PLAYFAB,
      steamId: STEAM,
      discordId: DISCORD,
    });
    for (const f of embed.fields!) expect(f.value.length).toBeLessThanOrEqual(1024);
  });

  it('resolves a Steam ID to its PlayFab account without matching names', async () => {
    const sources = fullSources();
    const pick = vi.fn();
    const ctx = context(STEAM);
    await createProfileCommand({ sources: () => sources, pick, now: () => now }).execute(ctx);
    expect(pick).not.toHaveBeenCalled();
    expect(sources.resolveSteamId).toHaveBeenCalledWith(STEAM);
    expect(sources.identity).toHaveBeenCalledWith(PLAYFAB);
  });

  it('uses the shared picker for names', async () => {
    const sources = fullSources();
    const pick = vi
      .fn()
      .mockResolvedValue({ kind: 'player', player: { id: PLAYFAB, name: 'Knight' } });
    const players = vi.fn().mockReturnValue([{ id: PLAYFAB, name: 'Knight' }]);
    const ctx = context('Kni');
    await createProfileCommand({ sources: () => sources, pick, players, now: () => now }).execute(
      ctx,
    );
    expect(pick).toHaveBeenCalledWith(ctx.interaction, 'Kni', [{ id: PLAYFAB, name: 'Knight' }]);
    expect(sources.punishments).toHaveBeenCalledWith(PLAYFAB, 5);
  });

  it.each([
    ['an unknown name', 'Nobody', 'No matching online player.'],
    ['a Steam ID with no account', STEAM, 'No player found for that Steam ID.'],
  ])('reports %s without loading a profile', async (_label, input, message) => {
    const sources = fullSources({ resolveSteamId: vi.fn().mockResolvedValue(null) });
    const ctx = context(input);
    await createProfileCommand({
      sources: () => sources,
      pick: vi.fn().mockResolvedValue({ kind: 'notFound' }),
      players: () => [],
    }).execute(ctx);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(sources.identity).not.toHaveBeenCalled();
  });

  it('marks only the failing sections unavailable', async () => {
    const sources = fullSources({
      identity: vi.fn().mockRejectedValue(new Error('playfab down')),
      warns: vi.fn().mockRejectedValue(new Error('db down')),
      alts: vi.fn(() => new Promise<never>(() => {})),
    });
    const ctx = context(PLAYFAB);
    await createProfileCommand({ sources: () => sources, now: () => now, timeoutMs: 20 }).execute(
      ctx,
    );
    const embed = embedOf(ctx);
    expect(field(embed, 'Identity')).toContain('Name and past names: unavailable');
    expect(field(embed, 'Identity')).toContain(`Discord: <@${DISCORD}>`);
    expect(field(embed, 'Warns')).toMatch(/^Unavailable/);
    expect(field(embed, 'Possible alts')).toMatch(/^Unavailable/);
    expect(field(embed, 'Punishments')).toContain('Bans 2');
    expect(field(embed, 'AutoMod')).toContain('Infractions: 4');
    // Alts still run with what loaded: no Steam ID from identity, but the Discord link.
    expect(sources.alts).toHaveBeenCalledWith({
      playFabId: PLAYFAB,
      steamId: undefined,
      discordId: DISCORD,
    });
  });

  it('pages long profiles and rejects pages out of range', async () => {
    const long = 'x'.repeat(2000);
    const sources = fullSources({
      identity: vi.fn().mockResolvedValue({
        name: 'Knight',
        previousNames: Array.from({ length: 12 }, (_, i) => `${long}${i}`),
        steamId: STEAM,
      }),
      punishments: vi.fn().mockResolvedValue({
        counts: { ban: 9, kick: 0, mute: 0, global: 0 },
        latest: Array.from({ length: 5 }, () => ({
          date: now,
          type: 'ban',
          serverId: 'eu_1',
          adminName: long,
          reason: long,
        })),
        recordedNames: [],
      }),
      alts: vi.fn().mockResolvedValue(
        Array.from({ length: 12 }, (_, i) => ({
          sharedField: 'PlayFab ID',
          steamId: `7656119800000${String(i).padStart(4, '0')}`,
          name: long,
        })),
      ),
      warns: vi.fn().mockResolvedValue({
        active: 0,
        expired: 0,
        latest: Array.from({ length: 3 }, () => ({
          date: now,
          serverId: 'eu_1',
          reason: long,
          adminName: long,
          count: 1,
          active: true,
        })),
      }),
      automod: vi.fn().mockResolvedValue({
        total: 3,
        latest: Array.from({ length: 3 }, () => ({
          date: now,
          serverId: 'eu_1',
          source: 'chat',
          matchedWords: [long],
        })),
      }),
    });
    const options = { sources: () => sources, now: () => now };
    const first = context(PLAYFAB);
    await createProfileCommand(options).execute(first);
    const page1 = embedOf(first);
    expect(page1.footer?.text).toMatch(/^Page 1\/2/);
    const second = context(PLAYFAB, 2);
    await createProfileCommand(options).execute(second);
    const page2 = embedOf(second);
    expect([...page1.fields!, ...page2.fields!].map((f) => f.name)).toHaveLength(6);
    for (const embed of [page1, page2]) {
      const size =
        (embed.title?.length ?? 0) +
        (embed.footer?.text.length ?? 0) +
        embed.fields!.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
      expect(size).toBeLessThanOrEqual(6000);
    }
    const outside = context(PLAYFAB, 3);
    await createProfileCommand(options).execute(outside);
    expect(outside.reply).toHaveBeenCalledWith('Choose a page from 1 to 2.');
  });

  it.each([
    ['a role listing profile', ['staff'], true],
    ['a role without profile', ['other'], false],
    ['no role', [], false],
  ])('is staff-only and ephemeral for %s', async (_label, roles, allowed) => {
    const sources = fullSources();
    const ctx = context(PLAYFAB);
    const interaction = {
      ...ctx.interaction,
      commandName: 'profile',
      guildId: 'guild',
      member: { roles },
      isChatInputCommand: () => true,
      isAutocomplete: () => false,
      isMessageComponent: () => false,
      inGuild: () => true,
      deferred: false,
      replied: false,
      reply: vi.fn().mockResolvedValue(undefined),
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
    };
    const routed = {
      discord: {
        guildId: 'guild',
        roles: [
          { name: 'Staff', ids: ['staff'], commands: ['profile'] },
          { name: 'Other', ids: ['other'], commands: ['history'] },
        ],
      },
      servers: [],
    } as unknown as AppConfig;
    await createInteractionHandler({
      config: routed,
      logger,
      registry: new CommandRegistry([createProfileCommand({ sources: () => sources })]),
    })(interaction as unknown as Interaction);
    expect(sources.identity).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed)
      expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    else expect(interaction.reply).toHaveBeenCalled();
  });
});

describe('profile alt matching', () => {
  function deps(overrides: Partial<ProfileSourceDeps> = {}): ProfileSourceDeps {
    const cached = (playFabId: string, name: string): PlayerProfile => ({
      playFabId,
      steamId: STEAM,
      name,
      previousNames: [],
      platformIds: [],
      updatedAt: now,
      expiresAt: now,
    });
    return {
      playfab: {
        lookupByPlayFabId: vi.fn(),
        resolveSteamId: vi.fn(),
        findCachedBySteamId: vi
          .fn()
          .mockResolvedValue([cached(PLAYFAB, 'Knight'), cached(ALT_PLAYFAB, 'Smurf')]),
      },
      links: {
        findByPlayFab: vi.fn(),
        findByDiscord: vi.fn().mockResolvedValue({ playFabId: 'AAAABBBBCCCCDDDD' }),
      },
      moderation: {
        queryPunishments: vi.fn().mockResolvedValue({
          total: 2,
          items: [
            { platformIds: [{ platform: 'steam', id: STEAM }] },
            {
              platformIds: [
                { platform: 'steam', id: OTHER_STEAM },
                { platform: 'playfab', id: PLAYFAB },
              ],
            },
            { platformIds: [{ platform: 'steam', id: OTHER_STEAM }] },
          ],
        }),
      },
      warns: { summarizeForPlayer: vi.fn() },
      infractions: { summarizeForPlayer: vi.fn() },
      activity: { findActivityForPlayer: vi.fn() },
      ...overrides,
    };
  }

  it('matches shared Steam ID, PlayFab ID and Discord account, naming the field', async () => {
    const d = deps();
    const alts = await createProfileSources(d).alts({
      playFabId: PLAYFAB,
      steamId: STEAM,
      discordId: DISCORD,
    });
    expect(alts).toEqual([
      { sharedField: 'Steam ID', playFabId: ALT_PLAYFAB, steamId: STEAM, name: 'Smurf' },
      { sharedField: 'PlayFab ID', steamId: OTHER_STEAM },
      { sharedField: 'Discord account', playFabId: 'AAAABBBBCCCCDDDD' },
    ]);
    expect(d.playfab.findCachedBySteamId).toHaveBeenCalledWith(STEAM);
    expect(d.links.findByDiscord).toHaveBeenCalledWith(DISCORD);
  });

  it('skips lookups it has no key for and never lists the player as their own alt', async () => {
    const d = deps({
      moderation: { queryPunishments: vi.fn().mockResolvedValue({ total: 0, items: [] }) },
    });
    expect(await createProfileSources(d).alts({ playFabId: PLAYFAB })).toEqual([]);
    expect(d.playfab.findCachedBySteamId).not.toHaveBeenCalled();
    expect(d.links.findByDiscord).not.toHaveBeenCalled();
  });

  it('does not call a lone historical Steam ID an alt when the player Steam ID is unknown', async () => {
    const d = deps({
      moderation: {
        queryPunishments: vi.fn().mockResolvedValue({
          total: 2,
          items: [
            { platformIds: [{ platform: 'steam', id: STEAM }] },
            { platformIds: [{ platform: 'steam', id: STEAM }] },
          ],
        }),
      },
    });
    expect(await createProfileSources(d).alts({ playFabId: PLAYFAB })).toEqual([]);
  });

  it('with the player Steam ID unknown, lists Steam IDs only when the PlayFab ID has several', async () => {
    const d = deps();
    expect(await createProfileSources(d).alts({ playFabId: PLAYFAB })).toEqual([
      { sharedField: 'PlayFab ID', steamId: STEAM },
      { sharedField: 'PlayFab ID', steamId: OTHER_STEAM },
    ]);
  });

  it('counts an open admin session up to now, capped at its UTC day end', async () => {
    const open = (startedAt: string) => ({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
      adminName: 'Knight',
      date: startedAt.slice(0, 10),
      startedAt: new Date(startedAt),
      durationSeconds: 0,
    });
    const findActivityForPlayer = vi
      .fn()
      .mockResolvedValue([open('2026-12-16T11:00:00Z'), open('2026-12-15T23:00:00Z')]);
    const sources = createProfileSources(deps({ activity: { findActivityForPlayer } }));
    expect(await sources.playtime(PLAYFAB, now)).toEqual({
      scope: 'admins-only',
      totalSeconds: 7200,
      recentSeconds: 7200,
      recentDays: 30,
    });
  });

  it('counts punishments by group and keeps admin playtime to the recent window', async () => {
    const queryPunishments = vi.fn(({ type }: { type?: string }) =>
      Promise.resolve({
        total: { ban: 2, kick: 1, mute: 0, globalban: 1, globalmute: 2 }[type ?? ''] ?? 6,
        items: [],
      }),
    );
    const closed = (date: string, durationSeconds: number) => ({
      serverId: 'eu_1',
      playFabId: PLAYFAB,
      adminName: 'Knight',
      date,
      startedAt: new Date(`${date}T10:00:00Z`),
      endedAt: new Date(`${date}T10:00:00Z`),
      durationSeconds,
    });
    const findActivityForPlayer = vi
      .fn()
      .mockResolvedValue([
        closed('2026-12-15', 600),
        closed('2026-11-17', 300),
        closed('2026-11-16', 900),
      ]);
    const sources = createProfileSources(
      deps({
        moderation: { queryPunishments },
        activity: { findActivityForPlayer },
      }),
    );
    expect((await sources.punishments(PLAYFAB, 5)).counts).toEqual({
      ban: 2,
      kick: 1,
      mute: 0,
      global: 3,
    });
    expect(await sources.playtime(PLAYFAB, now)).toEqual({
      scope: 'admins-only',
      totalSeconds: 1800,
      recentSeconds: 900,
      recentDays: 30,
    });
  });
});

describe('/profile identity against PlayFab in client mode (#206)', () => {
  it('shows the PlayFab name, with the Steam ID unknown rather than unavailable', async () => {
    const playFab = createFakeMordhauPlayFab([{ playFabId: PLAYFAB, displayName: 'SirKnight' }]);
    const playfab = new PlayFabService({ playFabCustomId: 'custom-id', fetch: playFab.fetch });
    const real = createProfileSources({ playfab } as unknown as ProfileSourceDeps);
    const sources = fullSources({ identity: (playFabId) => real.identity(playFabId) });
    const ctx = context(PLAYFAB);

    await createProfileCommand({ sources: () => sources, pick: vi.fn(), now: () => now }).execute(
      ctx,
    );

    const identity = field(embedOf(ctx), 'Identity');
    expect(identity).toContain('Name: SirKnight');
    expect(identity).not.toContain('Name and past names: unavailable');
    expect(identity).toContain('Steam ID: Unknown');
  });
});
