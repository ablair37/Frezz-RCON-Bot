import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from './config/index.js';
import { createLogger, REDACTED, redactSecrets } from './logger.js';

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })),
  );
});

// Each file-transport test spawns a real pino-roll worker thread; under full-suite CPU load
// cold worker startup and flush can exceed vitest's 5s default timeout.
describe('logger', { timeout: 20_000 }, () => {
  it('flushes structured errors and child context, filters levels, and redacts credentials', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'frezz-logger-'));
    directories.push(directory);
    const logging = createLogger({ directory, stdout: false });
    await logging.ready;
    try {
      logging.logger.debug('filtered debug message');
      logging.logger.child({ server: 'test-server' }).error(
        {
          err: new Error('connection lost'),
          token: 'fake-token',
          rcon: { password: 'fake-password' },
          MONGODB_URI: 'fake-mongo-uri',
        },
        'Request failed',
      );
    } finally {
      await logging.close();
    }
    // Closing twice must not write to an ended stream.
    await logging.close();
    const files = await readdir(directory);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^frezz\.\d{4}-\d{2}-\d{2}\.\d+\.log$/);
    const contents = await readFile(join(directory, files[0]!), 'utf8');
    expect(contents).not.toContain('filtered debug message');
    expect(contents).not.toContain('fake-token');
    expect(contents).not.toContain('fake-password');
    expect(contents).not.toContain('fake-mongo-uri');
    const record: unknown = JSON.parse(contents.trim());
    expect(record).toMatchObject({
      name: 'frezz',
      level: 50,
      time: expect.any(String) as unknown,
      server: 'test-server',
      msg: 'Request failed',
      err: { type: 'Error', message: 'connection lost', stack: expect.any(String) as unknown },
      token: '[Redacted]',
      rcon: { password: '[Redacted]' },
    });
  });

  it('never writes secrets from a real nested config, however it is logged', async () => {
    const secrets = {
      DISCORD_TOKEN: 'secret-discord-token-1234',
      MONGODB_URI: 'mongodb+srv://frezz:secret-db-pass@cluster0.example.net/frezz',
      PLAYFAB_CUSTOM_ID: 'secret-playfab-id-5678',
      STEAM_API_KEY: 'secret-steam-key-9012',
      RCON_PASSWORD_EU_1: 'secret-rcon-eu-3456',
      RCON_PASSWORD_NA_1: 'secret-rcon-na-7890',
    };
    const raw: unknown = JSON.parse(
      await readFile(new URL('../config.example.json', import.meta.url), 'utf8'),
    );
    const config = parseConfig(raw, { ...secrets, DISCORD_APP_ID: '100000000000000099' });
    // Sanity check: the secrets really are inside the object being logged.
    expect(config.env.DISCORD_TOKEN).toBe(secrets.DISCORD_TOKEN);
    expect(config.servers[1]?.rcon.password).toBe(secrets.RCON_PASSWORD_NA_1);

    const directory = await mkdtemp(join(tmpdir(), 'frezz-redact-'));
    directories.push(directory);
    const logging = createLogger({ directory, stdout: false });
    await logging.ready;
    try {
      logging.logger.info(config, 'config as merge object');
      logging.logger.info({ config }, 'config nested under a key');
      logging.logger.info({ wrapped: { servers: config.servers } }, 'servers nested deeper');
      logging.logger.child({ config }).info('config as child bindings');
    } finally {
      await logging.close();
    }

    const files = await readdir(directory);
    const contents = await readFile(join(directory, files[0]!), 'utf8');
    for (const [name, value] of Object.entries(secrets)) {
      expect(contents, `${name} leaked`).not.toContain(value);
    }
    expect(contents).not.toContain('secret-db-pass');
    const records = contents
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(4);
    // Non-secret settings survive, so the log is still useful.
    expect(records[1]).toMatchObject({
      config: {
        env: {
          DISCORD_TOKEN: REDACTED,
          MONGODB_URI: REDACTED,
          DISCORD_APP_ID: '100000000000000099',
        },
        servers: [
          { id: 'eu_1', rcon: { host: '203.0.113.10', password: REDACTED } },
          { id: 'na_1', rcon: { password: REDACTED } },
        ],
      },
    });
  });

  it('redacts secret keys at any depth without touching errors or cycles', () => {
    const error = new Error('boom');
    const cyclic: Record<string, unknown> = { token: 'x' };
    cyclic.self = cyclic;
    expect(
      redactSecrets({ a: [{ b: { apiKey: 'k', ok: 1 } }], err: error, cyclic, tokens: 2 }),
    ).toEqual({
      a: [{ b: { apiKey: REDACTED, ok: 1 } }],
      err: error,
      cyclic: { token: REDACTED, self: '[Circular]' },
      tokens: 2,
    });
  });

  it('configures daily rotation and retention, and passes debug logs to the file transport', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'frezz-rotation-'));
    directories.push(directory);
    const transport = vi.spyOn(pino, 'transport');
    const logging = createLogger({ directory, level: 'debug', stdout: false });
    await logging.ready;
    try {
      logging.logger.debug('debug enabled');
      expect(transport).toHaveBeenCalledWith(
        expect.objectContaining({
          targets: [
            expect.objectContaining({
              target: 'pino-roll',
              level: 'debug',
              options: expect.objectContaining({
                frequency: 'daily',
                limit: { count: 14, removeOtherLogFiles: true },
              }) as unknown,
            }),
          ],
        }),
      );
    } finally {
      await logging.close();
    }
    const files = await readdir(directory);
    expect(await readFile(join(directory, files[0]!), 'utf8')).toContain('debug enabled');
  });
});
