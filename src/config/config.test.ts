import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseConfig, type EnvSource } from './index.js';

const validEnv: EnvSource = {
  DISCORD_TOKEN: 'token-value',
  DISCORD_APP_ID: '100000000000000099',
  MONGODB_URI: 'mongodb+srv://user:pass@cluster.example.net/frezz',
  PLAYFAB_CUSTOM_ID: 'playfab-id',
  RCON_PASSWORD_EU_1: 'eu-secret',
};

function minimalConfig(): Record<string, unknown> {
  return {
    discord: { guildId: '100000000000000001' },
    servers: [{ id: 'eu_1', name: 'EU 1', rcon: { host: '127.0.0.1', port: 27020 } }],
  };
}

/** Runs parseConfig and returns the problems it reports (fails the test if it succeeds). */
function problemsFor(raw: unknown, env: EnvSource = validEnv): string[] {
  try {
    parseConfig(raw, env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error('expected parseConfig to throw ConfigError');
}

describe('parseConfig', () => {
  it('accepts a minimal config and fills in defaults', () => {
    const config = parseConfig(minimalConfig(), validEnv);

    expect(config).not.toHaveProperty('timezone');
    expect(config.ingamePrefix).toBe('!');
    expect(config.env.CONFIG_PATH).toBe('config.json');
    expect(config.env.STEAM_API_KEY).toBeUndefined();
    const server = config.servers[0];
    expect(server?.rcon).toEqual({
      host: '127.0.0.1',
      port: 27020,
      commandTimeoutMs: 5000,
      password: 'eu-secret',
    });
    expect(server?.mapVote.enabled).toBe(false);
    expect(server?.announcements).toBeUndefined();
    expect(server?.killstreaks).toEqual({ enabled: false, countBotKills: false });
    expect(server?.whitelist).toEqual({ enabled: false, kickOnlineOnEnable: true });
    expect(server?.logChannels).toEqual({});
    expect(server?.banLimits).toBeUndefined();
    expect(config.banLimits).toEqual({
      enabled: false,
      allowPermanent: false,
      perTargetWindow: { windowHours: 168 },
      perAdminWindow: {
        maxActions: 5,
        windowMinutes: 10,
        autoLockout: true,
        alertOnTrip: true,
      },
      overrides: [],
    });
    expect(config.globalPunishments).toEqual({
      perServerTimeoutMs: 5000,
      maxConcurrency: 5,
      retryQueue: {
        enabled: true,
        maxAttempts: 5,
        backoffMs: 60_000,
        ttlHours: 24,
      },
    });
  });

  it('opts into actorless moderation only without a named actor', () => {
    const raw = minimalConfig();
    const rcon = { host: '127.0.0.1', port: 27020, actorlessPunishments: true };
    const server = { id: 'eu_1', name: 'EU 1', rcon };
    raw.servers = [server];
    expect(parseConfig(raw, validEnv).servers[0]?.rcon.actorlessPunishments).toBe(true);
    raw.servers = [{ ...server, rcon: { ...rcon, punishmentActor: { name: 'RCON' } } }];
    expect(problemsFor(raw)).toEqual([expect.stringContaining('Use either actorlessPunishments')]);
  });

  it('accepts config.example.json', () => {
    const raw: unknown = JSON.parse(readFileSync('config.example.json', 'utf8'));
    const config = parseConfig(raw, { ...validEnv, RCON_PASSWORD_NA_1: 'na-secret' });

    expect(config.servers.map((s) => s.id)).toEqual(['eu_1', 'na_1']);
    expect(config.automod.thresholds.map((s) => s.at)).toEqual([1, 3, 5, 8]);
    expect(config.banLimits.enabled).toBe(true);
    expect(config.banLimits.banDurationCapsMinutes).toEqual([15, 60, 1440, 4320, 20160]);
    expect(config.banLimits.muteDurationCapsMinutes).toEqual([60, 60, 1440, 4320, 20160]);
    expect(config.banLimits.overrides).toHaveLength(3);
    expect(config.globalPunishments.retryQueue.maxAttempts).toBe(5);
    expect(config.discord.ownerId).toBe('100000000000000099');
    expect(config.servers[0]?.logChannels.audit).toBe('100000000000000021');
    expect(config.servers[0]?.logChannels.overrides).toBe('100000000000000022');
    expect(config.servers[0]?.logChannels.escalation).toBe('100000000000000023');
    expect(config.servers[0]?.status.country).toBe('US');
  });

  it('accepts an optional status.country string and rejects non-string values', () => {
    const raw = minimalConfig();
    raw.servers = [
      {
        id: 'eu_1',
        name: 'EU 1',
        rcon: { host: '127.0.0.1', port: 27020 },
        status: { country: 'us' },
      },
    ];
    expect(parseConfig(raw, validEnv).servers[0]?.status.country).toBe('us');

    const bad = minimalConfig();
    bad.servers = [
      {
        id: 'eu_1',
        name: 'EU 1',
        rcon: { host: '127.0.0.1', port: 27020 },
        status: { country: 123 },
      },
    ];
    expect(problemsFor(bad)).toEqual([
      expect.stringMatching(/^config\.json servers\[0\]\.status\.country: /),
    ]);
  });

  it('accepts optional owner IDs from config and env and rejects malformed ones', () => {
    const raw = minimalConfig();
    raw.discord = { guildId: '100000000000000001', ownerId: '300000000000000001' };
    const config = parseConfig(raw, {
      ...validEnv,
      OWNER_DISCORD_ID: '300000000000000002',
    });
    expect(config.discord.ownerId).toBe('300000000000000001');
    expect(config.env.OWNER_DISCORD_ID).toBe('300000000000000002');

    const badEnv = problemsFor(minimalConfig(), {
      ...validEnv,
      OWNER_DISCORD_ID: 'not-a-snowflake',
    });
    expect(badEnv).toEqual(
      expect.arrayContaining([expect.stringMatching(/OWNER_DISCORD_ID: .*Discord ID/)]),
    );

    const badRaw = minimalConfig();
    badRaw.discord = { guildId: '100000000000000001', ownerId: 'bad' };
    expect(problemsFor(badRaw)).toEqual(
      expect.arrayContaining([expect.stringMatching(/discord\.ownerId: .*Discord ID/)]),
    );
  });

  it('reports every missing or placeholder secret at once', () => {
    const problems = problemsFor(minimalConfig(), {
      ...validEnv,
      DISCORD_TOKEN: undefined,
      PLAYFAB_CUSTOM_ID: 'replace_with_playfab_custom_id',
      MONGODB_URI: 'http://not-mongo',
    });

    expect(problems).toEqual(
      expect.arrayContaining([
        'env DISCORD_TOKEN: is missing',
        'env PLAYFAB_CUSTOM_ID: is still the .env.example placeholder',
        'env MONGODB_URI: must start with mongodb:// or mongodb+srv://',
      ]),
    );
  });

  it('names the env var when a server RCON password is missing', () => {
    const problems = problemsFor(minimalConfig(), { ...validEnv, RCON_PASSWORD_EU_1: undefined });

    expect(problems).toEqual([
      'env RCON_PASSWORD_EU_1: is missing (RCON password for server "eu_1")',
    ]);
  });

  it('rejects secrets in config.json', () => {
    const raw = minimalConfig();
    raw.servers = [{ id: 'eu_1', name: 'EU 1', rcon: { host: 'h', port: 1, password: 'oops' } }];

    expect(problemsFor(raw)).toEqual([
      'config.json servers[0].rcon.password: secrets belong in .env, not config.json',
    ]);
  });

  it('rejects misspelled keys instead of ignoring them', () => {
    const raw = minimalConfig();
    raw.servers = [
      {
        id: 'eu_1',
        name: 'EU 1',
        rcon: { host: 'h', port: 1 },
        status: { updateInverval: 30 },
      },
    ];

    const problems = problemsFor(raw);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^config\.json servers\[0\]\.status: .*updateInverval/);
  });

  it('reports wrong types with the full path', () => {
    const raw = minimalConfig();
    raw.servers = [{ id: 'eu_1', name: 'EU 1', rcon: { host: 'h', port: '27020' } }];

    const problems = problemsFor(raw);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^config\.json servers\[0\]\.rcon\.port: /);
  });

  it('requires at least one server and unique server ids and names', () => {
    expect(problemsFor({ ...minimalConfig(), servers: [] })).toEqual([
      'config.json servers: must list at least one server',
    ]);

    const server = { id: 'eu_1', name: 'EU 1', rcon: { host: 'h', port: 1 } };
    expect(problemsFor({ ...minimalConfig(), servers: [server, server] })).toEqual([
      'config.json servers[1].id: duplicate id "eu_1"',
      'config.json servers[1].name: duplicate name "EU 1"',
    ]);
  });

  it('rejects server ids that cannot name an env var', () => {
    const raw = minimalConfig();
    raw.servers = [{ id: 'EU-1', name: 'EU 1', rcon: { host: 'h', port: 1 } }];

    expect(problemsFor(raw)).toEqual([
      'config.json servers[0].id: must be lowercase letters, digits or underscores',
    ]);
  });

  it('rejects role servers that do not exist', () => {
    const raw = minimalConfig();
    raw.discord = {
      guildId: '100000000000000001',
      roles: [{ name: 'Mod', ids: ['100000000000000002'], servers: ['nope'] }],
    };

    expect(problemsFor(raw)).toEqual([
      'config.json discord.roles[0].servers[0]: unknown server id "nope"',
    ]);
  });

  it('requires maps when the map vote is enabled', () => {
    const raw = minimalConfig();
    raw.servers = [
      { id: 'eu_1', name: 'EU 1', rcon: { host: 'h', port: 1 }, mapVote: { enabled: true } },
    ];

    expect(problemsFor(raw)).toEqual([
      'config.json servers[0].mapVote.maps: maps must list at least one map when the vote is enabled',
    ]);
  });

  it('requires a game port and mod count when the mod watch is enabled', () => {
    const server = { id: 'eu_1', name: 'EU 1', rcon: { host: 'h', port: 1 } };
    const raw = minimalConfig();

    expect(parseConfig(raw, validEnv).servers[0]!.modWatch).toBeUndefined();

    raw.servers = [{ ...server, modWatch: { enabled: true } }];
    expect(problemsFor(raw)).toEqual([
      'config.json servers[0].modWatch.gameHost: gameHost is required when the mod watch is enabled',
      'config.json servers[0].modWatch.gamePort: gamePort is required when the mod watch is enabled',
      'config.json servers[0].modWatch.expectedMods: expectedMods is required when the mod watch is enabled',
      'config.json servers[0].serverDown.channel: is required when the mod watch is enabled (its alerts are posted there)',
    ]);

    const modWatch = { enabled: true, gameHost: '203.0.113.4', gamePort: 7777, expectedMods: 18 };
    raw.servers = [{ ...server, modWatch }];
    expect(problemsFor(raw)).toEqual([
      'config.json servers[0].serverDown.channel: is required when the mod watch is enabled (its alerts are posted there)',
    ]);

    const serverDown = { channel: '100000000000000011' };
    raw.servers = [{ ...server, serverDown, modWatch: { ...modWatch, gameHost: 'localhost' } }];
    expect(problemsFor(raw)).toHaveLength(1);
    expect(problemsFor(raw)[0]).toMatch(/^config\.json servers\[0\]\.modWatch\.gameHost: /);

    raw.servers = [{ ...server, serverDown, modWatch }];
    expect(parseConfig(raw, validEnv).servers[0]!.modWatch).toEqual(modWatch);
  });

  it('checks threshold durations and sorts the ladder', () => {
    const bad = minimalConfig();
    bad.warns = {
      thresholds: [
        { at: 2, action: 'mute' },
        { at: 3, action: 'kick', durationMinutes: 5 },
        { at: 3, action: 'ban', durationMinutes: 0 },
      ],
    };
    expect(problemsFor(bad)).toEqual([
      'config.json warns.thresholds[0].durationMinutes: is required for "mute" (0 = permanent)',
      'config.json warns.thresholds[1].durationMinutes: is not allowed for "kick"',
      'config.json warns.thresholds[2].at: duplicate threshold 3',
    ]);

    const good = minimalConfig();
    good.warns = {
      thresholds: [
        { at: 5, action: 'ban', durationMinutes: 0 },
        { at: 1, action: 'message' },
      ],
    };
    expect(parseConfig(good, validEnv).warns.thresholds.map((s) => s.at)).toEqual([1, 5]);
  });

  it.each(['UTC', 'America/New_York'])('rejects the retired timezone setting %s', (timezone) => {
    expect(() => parseConfig({ ...minimalConfig(), timezone }, validEnv)).toThrow(ConfigError);
  });
  it.each([
    { punishments: { save: false } },
    { punishments: { save: true } },
    { stats: { adminActionChannel: '100000000000000001' } },
  ])('rejects retired server settings %j', (setting) => {
    const raw = minimalConfig();
    const servers = raw.servers as Record<string, unknown>[];
    Object.assign(servers[0]!, setting);
    expect(() => parseConfig(raw, validEnv)).toThrow(ConfigError);
  });

  it('accepts per-server banLimits overrides and explicit role/user/PlayFab overrides', () => {
    const raw = minimalConfig();
    raw.discord = {
      guildId: '100000000000000001',
      roles: [
        {
          name: 'Owner',
          ids: ['100000000000000002'],
          commands: ['*'],
        },
        {
          name: 'Head Admin',
          ids: ['100000000000000003'],
          commands: ['*'],
        },
      ],
    };
    raw.banLimits = {
      enabled: true,
      maxBanDurationMinutes: null,
      maxMuteDurationMinutes: 20160,
      banDurationCapsMinutes: [15, 60, 1440, 4320, 20160],
      muteDurationCapsMinutes: [60, 60, 1440, 4320, 20160],
      allowPermanent: true,
      perTargetWindow: { maxBans: 3, maxMutes: null, windowHours: 72 },
      perAdminWindow: { maxActions: 8, windowMinutes: 15, autoLockout: false, alertOnTrip: true },
      overrides: [
        { role: 'Owner', bypassBanLimits: true },
        { role: 'Head Admin', durationCap: true, permanent: true },
        { discordUserId: '100000000000000099', bypassBanLimits: true, servers: ['eu_1'] },
        { playfabId: 'A1B2C3D4E5F60708', perAdminWindow: true },
        { playfabId: '909275ECE8FEDDB', durationCap: true },
      ],
    };
    raw.servers = [
      {
        id: 'eu_1',
        name: 'EU 1',
        rcon: { host: '127.0.0.1', port: 27020 },
        banLimits: {
          enabled: false,
          maxBanDurationMinutes: 60,
          perTargetWindow: { maxBans: 2 },
          perAdminWindow: { maxActions: 3 },
        },
        logChannels: {
          audit: '100000000000000030',
          overrides: '100000000000000031',
          escalation: '100000000000000032',
        },
      },
    ];

    const config = parseConfig(raw, validEnv);
    expect(config.banLimits.maxBanDurationMinutes).toBeNull();
    expect(config.banLimits.maxMuteDurationMinutes).toBe(20160);
    expect(config.banLimits.overrides).toHaveLength(5);
    expect(config.banLimits.perTargetWindow).toEqual({
      maxBans: 3,
      maxMutes: null,
      windowHours: 72,
    });
    expect(config.servers[0]?.banLimits).toEqual({
      enabled: false,
      maxBanDurationMinutes: 60,
      perTargetWindow: { maxBans: 2 },
      perAdminWindow: { maxActions: 3 },
    });
  });

  it('rejects negative or zero values in banLimits and globalPunishments', () => {
    const raw = minimalConfig();
    raw.banLimits = {
      maxBanDurationMinutes: 0,
      maxMuteDurationMinutes: -5,
      banDurationCapsMinutes: [0],
      muteDurationCapsMinutes: [],
      perTargetWindow: { maxBans: 0, maxMutes: -2, windowHours: 0 },
      perAdminWindow: { maxActions: 0, windowMinutes: -1 },
    };
    raw.globalPunishments = {
      perServerTimeoutMs: 0,
      maxConcurrency: -1,
      retryQueue: { maxAttempts: 0, backoffMs: -10, ttlHours: 0 },
    };

    const problems = problemsFor(raw);
    expect(problems).toHaveLength(14);
    expect(problems.some((p) => p.startsWith('config.json banLimits.maxBanDurationMinutes:'))).toBe(
      true,
    );
    expect(
      problems.some((p) => p.startsWith('config.json banLimits.banDurationCapsMinutes[0]:')),
    ).toBe(true);
    expect(
      problems.some((p) => p.startsWith('config.json banLimits.perTargetWindow.maxBans:')),
    ).toBe(true);
    expect(
      problems.some((p) => p.startsWith('config.json banLimits.perAdminWindow.maxActions:')),
    ).toBe(true);
    expect(
      problems.some((p) => p.startsWith('config.json globalPunishments.perServerTimeoutMs:')),
    ).toBe(true);
    expect(
      problems.some((p) => p.startsWith('config.json globalPunishments.retryQueue.ttlHours:')),
    ).toBe(true);
  });

  it('rejects decreasing duration caps, caps above max duration, and duplicate role names', () => {
    const raw = minimalConfig();
    raw.discord = {
      guildId: '100000000000000001',
      roles: [
        { name: 'Owner', ids: ['100000000000000002'] },
        { name: 'Owner', ids: ['100000000000000003'] },
      ],
    };
    raw.banLimits = {
      maxBanDurationMinutes: 1440,
      banDurationCapsMinutes: [20160, 15],
      maxMuteDurationMinutes: 60,
      muteDurationCapsMinutes: [30, 120],
    };

    expect(problemsFor(raw)).toEqual(
      expect.arrayContaining([
        'config.json discord.roles[1].name: duplicate role name "Owner"',
        'config.json banLimits.banDurationCapsMinutes[0]: cannot exceed maxBanDurationMinutes (1440)',
        'config.json banLimits.banDurationCapsMinutes[1]: must be greater than or equal to previous step (20160)',
        'config.json banLimits.muteDurationCapsMinutes[1]: cannot exceed maxMuteDurationMinutes (60)',
      ]),
    );
  });

  it('rejects unknown role names, unknown server ids, and malformed banLimits overrides', () => {
    const raw = minimalConfig();
    raw.discord = {
      guildId: '100000000000000001',
      roles: [{ name: 'Moderator', ids: ['100000000000000002'] }],
    };
    raw.banLimits = {
      overrides: [
        { role: 'Ghost Role', servers: ['missing_srv'], bypassBanLimits: true },
        { playfabId: 'not-hex', durationCap: true },
        { playfabId: '100000000000000099', durationCap: true },
        { bypassBanLimits: true },
        { role: 'Moderator' },
      ],
    };

    const problems = problemsFor(raw);
    expect(problems).toEqual(
      expect.arrayContaining([
        'config.json banLimits.overrides[0].role: unknown role name "Ghost Role"',
        'config.json banLimits.overrides[0].servers[0]: unknown server id "missing_srv"',
        'config.json banLimits.overrides[1].playfabId: must be a 14-16 character hexadecimal PlayFab ID',
        'config.json banLimits.overrides[2].playfabId: must be a 14-16 character hexadecimal PlayFab ID',
        'config.json banLimits.overrides[3]: must specify at least one of role, discordUserId, or playfabId',
        'config.json banLimits.overrides[4]: must enable bypassBanLimits or at least one granular flag (durationCap, permanent, perTargetWindow, perAdminWindow)',
      ]),
    );
  });

  it('validates servers[].announcements options and rejects invalid intervals or over-length messages', () => {
    const valid = minimalConfig();
    valid.servers = [
      {
        id: 'eu_1',
        name: 'EU 1',
        rcon: { host: '127.0.0.1', port: 27020 },
        announcements: {
          enabled: true,
          intervalMinutes: 10,
          order: 'random',
          messages: ['Welcome to Fred Fights!', 'Type !votemap to change map.'],
          onJoin: 'Welcome {player}!',
          onMatchStart: 'Match started! Have fun.',
          sendWhenEmpty: true,
        },
      },
    ];
    const parsed = parseConfig(valid, validEnv);
    expect(parsed.servers[0]?.announcements).toEqual({
      enabled: true,
      intervalMinutes: 10,
      order: 'random',
      messages: ['Welcome to Fred Fights!', 'Type !votemap to change map.'],
      onJoin: 'Welcome {player}!',
      onMatchStart: 'Match started! Have fun.',
      sendWhenEmpty: true,
    });

    const emptyBlock = minimalConfig();
    emptyBlock.servers = [
      {
        id: 'eu_1',
        name: 'EU 1',
        rcon: { host: '127.0.0.1', port: 27020 },
        announcements: {},
      },
    ];
    expect(parseConfig(emptyBlock, validEnv).servers[0]?.announcements).toEqual({
      enabled: false,
      intervalMinutes: 15,
      order: 'sequential',
      messages: [],
      sendWhenEmpty: false,
    });

    const invalid = minimalConfig();
    invalid.servers = [
      {
        id: 'eu_1',
        name: 'EU 1',
        rcon: { host: '127.0.0.1', port: 27020 },
        announcements: {
          enabled: true,
          intervalMinutes: 0,
          order: 'shuffle',
          messages: ['a'.repeat(201), ';|"\\'],
          onJoin: 'b'.repeat(201),
          onMatchStart: '   ',
        },
      },
    ];
    const problems = problemsFor(invalid);
    expect(
      problems.some((p) => p.startsWith('config.json servers[0].announcements.intervalMinutes:')),
    ).toBe(true);
    expect(problems.some((p) => p.startsWith('config.json servers[0].announcements.order:'))).toBe(
      true,
    );
    expect(
      problems.some((p) => p.startsWith('config.json servers[0].announcements.messages[0]:')),
    ).toBe(true);
    expect(
      problems.some((p) => p.startsWith('config.json servers[0].announcements.messages[1]:')),
    ).toBe(true);
    expect(problems.some((p) => p.startsWith('config.json servers[0].announcements.onJoin:'))).toBe(
      true,
    );
    expect(
      problems.some((p) => p.startsWith('config.json servers[0].announcements.onMatchStart:')),
    ).toBe(true);

    const maxValid = minimalConfig();
    maxValid.servers = [
      {
        id: 'eu_1',
        name: 'EU 1',
        rcon: { host: '127.0.0.1', port: 27020 },
        announcements: { enabled: true, intervalMinutes: 1440 },
      },
    ];
    expect(parseConfig(maxValid, validEnv).servers[0]?.announcements?.intervalMinutes).toBe(1440);

    const overflow = minimalConfig();
    overflow.servers = [
      {
        id: 'eu_1',
        name: 'EU 1',
        rcon: { host: '127.0.0.1', port: 27020 },
        announcements: {
          enabled: true,
          intervalMinutes: 60000,
          messages: Array.from({ length: 51 }, (_, idx) => `Msg ${idx + 1}`),
        },
      },
    ];
    const overflowProblems = problemsFor(overflow);
    expect(
      overflowProblems.some((p) =>
        p.startsWith('config.json servers[0].announcements.intervalMinutes:'),
      ),
    ).toBe(true);
    expect(
      overflowProblems.some((p) => p.startsWith('config.json servers[0].announcements.messages:')),
    ).toBe(true);
  });
});

describe('loadConfig', () => {
  let dir: string | undefined;

  function tempDir(files: Record<string, string>): string {
    dir = mkdtempSync(join(tmpdir(), 'frezz-config-'));
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content);
    }
    return dir;
  }

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const dotenv = Object.entries(validEnv)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  it('reads .env and config.json, with real env vars winning over .env', () => {
    const cwd = tempDir({ '.env': dotenv, 'config.json': JSON.stringify(minimalConfig()) });

    const config = loadConfig({ cwd, env: { DISCORD_TOKEN: 'from-real-env' } });

    expect(config.env.DISCORD_TOKEN).toBe('from-real-env');
    expect(config.servers[0]?.rcon.password).toBe('eu-secret');
  });

  it('honours CONFIG_PATH', () => {
    const cwd = tempDir({ '.env': dotenv, 'frezz.json': JSON.stringify(minimalConfig()) });

    expect(loadConfig({ cwd, env: { CONFIG_PATH: 'frezz.json' } }).servers).toHaveLength(1);
  });

  it('explains a missing config.json and still reports env problems', () => {
    const cwd = tempDir({});

    expect(() => loadConfig({ cwd, env: {} })).toThrow(ConfigError);
    try {
      loadConfig({ cwd, env: {} });
    } catch (error) {
      const problems = (error as ConfigError).problems;
      expect(problems).toContain('env DISCORD_TOKEN: is missing');
      expect(problems.at(-1)).toMatch(/^config\.json: not found at .*Copy config\.example\.json/);
    }
  });

  it('reports invalid JSON', () => {
    const cwd = tempDir({ '.env': dotenv, 'config.json': '{ not json' });

    expect(() => loadConfig({ cwd, env: {} })).toThrow(/config\.json: could not read/);
  });
});
