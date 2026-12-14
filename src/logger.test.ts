import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from './logger.js';

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('logger', () => {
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
