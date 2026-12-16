import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { envSchema, rconPasswordEnvName } from '../src/config/env.js';
import { configSchema } from '../src/config/schema.js';
import { checkConfig } from './check-config.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const cwd = mkdtempSync(join(tmpdir(), 'frezz-config-check-'));
  dirs.push(cwd);
  const env = {
    DISCORD_TOKEN: 'synthetic-token-never-print',
    DISCORD_APP_ID: '100000000000000099',
    MONGODB_URI: 'mongodb://127.0.0.1:1/offline-only',
    PLAYFAB_CUSTOM_ID: 'synthetic-custom-id',
    RCON_PASSWORD_EU_1: 'synthetic-password-never-print',
    RCON_PASSWORD_NA_1: 'synthetic-password-never-print',
  };
  const raw = readFileSync('config.example.json', 'utf8');
  writeFileSync(join(cwd, 'config.json'), raw);
  const output: string[] = [];
  const write = (text: string) => output.push(text);
  return { cwd, env, raw, output, write };
}

describe('offline config check', () => {
  it('validates the real example with synthetic credentials and never prints them', () => {
    const t = setup();
    expect(checkConfig(t, t.write)).toBe(0);
    expect(t.output.join('')).toContain('No connections were made');
    expect(t.output.join('')).not.toContain('synthetic-');
  });

  it('reports missing credentials and an invalid key path with a failing exit code', () => {
    const t = setup();
    const raw = JSON.parse(t.raw) as { servers: { rcon: { port: number } }[] };
    raw.servers[0]!.rcon.port = 0;
    writeFileSync(join(t.cwd, 'config.json'), JSON.stringify(raw));
    expect(checkConfig({ cwd: t.cwd, env: {} }, t.write)).toBe(1);
    expect(t.output.join('')).toContain('DISCORD_TOKEN');
    expect(t.output.join('')).toContain('servers[0].rcon.port');
  });

  it('reports the required per-server password without printing values', () => {
    const t = setup();
    expect(
      checkConfig({ cwd: t.cwd, env: { ...t.env, RCON_PASSWORD_EU_1: undefined } }, t.write),
    ).toBe(1);
    expect(t.output.join('')).toContain('RCON_PASSWORD_EU_1');
    expect(t.output.join('')).not.toContain('synthetic-');
  });

  it('honors CONFIG_PATH and explains a missing file', () => {
    const t = setup();
    const options = { cwd: t.cwd, env: { ...t.env, CONFIG_PATH: 'custom.json' } };
    expect(checkConfig(options, t.write)).toBe(1);
    expect(t.output.join('')).toContain('Copy config.example.json');
    writeFileSync(join(t.cwd, 'custom.json'), t.raw);
    expect(checkConfig(options, t.write)).toBe(0);
    expect(options.env.CONFIG_PATH).toBe('custom.json');
  });

  it('does not echo JSON parser excerpts that might contain credentials', () => {
    const t = setup();
    writeFileSync(join(t.cwd, 'config.json'), '{"password":"synthetic-secret-never-print", BAD');
    expect(checkConfig(t, t.write)).toBe(1);
    expect(t.output.join('')).toContain('JSON syntax');
    expect(t.output.join('')).not.toContain('synthetic-secret-never-print');
  });

  it('runs validation when the CLI entry path goes through a directory junction', () => {
    const t = setup();
    writeFileSync(join(t.cwd, 'config.json'), '{}');
    const linkedCheckout = join(t.cwd, 'checkout');
    symlinkSync(
      fileURLToPath(new URL('../', import.meta.url)),
      linkedCheckout,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    try {
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          join(linkedCheckout, 'scripts', 'check-config.ts'),
        ],
        {
          cwd: t.cwd,
          env: { ...t.env, PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT },
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15_000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Configuration check failed');
      expect(result.stdout).not.toContain('synthetic-');
    } finally {
      // Remove only the link before the temporary directory's recursive cleanup.
      unlinkSync(linkedCheckout);
    }
  }, 20_000);
});

describe('test-server examples', () => {
  it('documents every runtime env key and every example server password', () => {
    const example = readFileSync('.env.example', 'utf8');
    const keys = new Set(
      [...example.matchAll(/^\s*(?:#\s*)?([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1]),
    );
    const config = configSchema.parse(JSON.parse(readFileSync('config.example.json', 'utf8')));
    for (const key of Object.keys(envSchema.shape)) expect(keys.has(key), key).toBe(true);
    for (const server of config.servers)
      expect(keys.has(rconPasswordEnvName(server.id))).toBe(true);
    expect(config.servers[0]?.rcon.punishmentActor?.name).toContain('REPLACE');
  });
});
