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

    expect(config.timezone).toBe('UTC');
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
    expect(server?.killstreaks).toEqual({ enabled: false, countBotKills: false });
    expect(server?.logChannels).toEqual({});
  });

  it('accepts config.example.json', () => {
    const raw: unknown = JSON.parse(readFileSync('config.example.json', 'utf8'));
    const config = parseConfig(raw, { ...validEnv, RCON_PASSWORD_NA_1: 'na-secret' });

    expect(config.servers.map((s) => s.id)).toEqual(['eu_1', 'na_1']);
    expect(config.automod.thresholds.map((s) => s.at)).toEqual([1, 3, 5, 8]);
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

  it('rejects an unknown time zone', () => {
    expect(problemsFor({ ...minimalConfig(), timezone: 'Mars/Olympus' })).toEqual([
      'config.json timezone: must be an IANA time zone such as "UTC" or "America/New_York"',
    ]);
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
