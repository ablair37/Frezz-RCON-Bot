import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const directories: string[] = [];
const fixture = fileURLToPath(new URL('./fixtures/process-lifecycle.ts', import.meta.url));
const entry = fileURLToPath(new URL('./index.ts', import.meta.url));
const startupFixture = fileURLToPath(new URL('./fixtures/process-startup.ts', import.meta.url));

const CHILD_EXIT_TIMEOUT_MS = 30_000;
const KILL_SETTLE_TIMEOUT_MS = 2_000;
const TEST_TIMEOUT_MS = 45_000;

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })),
  );
});

const dotenv = [
  'DISCORD_TOKEN=test-discord-token',
  'DISCORD_APP_ID=100000000000000099',
  'MONGODB_URI=mongodb://frezz:test-mongo-pass@127.0.0.1:27017/frezz',
  'PLAYFAB_CUSTOM_ID=test-playfab-id',
  'RCON_PASSWORD_EU_1=test-rcon-password',
  'RCON_PASSWORD_NA_1=test-rcon-password',
].join('\n');

// Real env vars win over .env, so keep the developer's or CI's own config out of the child.
const CONFIG_ENV = /^(DISCORD_|MONGODB_|PLAYFAB_|STEAM_API_KEY$|RCON_PASSWORD_|CONFIG_PATH$)/;
const childEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !CONFIG_ENV.test(key)),
);

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'frezz-process-'));
  directories.push(directory);
  return directory;
}

/** A workspace with a valid .env and config.json, so the real entry point can start. */
async function configuredWorkspace(): Promise<string> {
  const directory = await workspace();
  await writeFile(join(directory, '.env'), dotenv);
  await copyFile(
    fileURLToPath(new URL('../config.example.json', import.meta.url)),
    join(directory, 'config.json'),
  );
  return directory;
}

function run(cwd: string, file: string, mode?: string, signal?: NodeJS.Signals) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), file, ...(mode ? [mode] : [])],
      {
        cwd,
        env: childEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    let signalled = false;
    let settled = false;
    let timeoutError: Error | null = null;
    let killSettleTimer: NodeJS.Timeout | undefined;

    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killSettleTimer) clearTimeout(killSettleTimer);
      outcome();
    };

    const timeout = setTimeout(() => {
      timeoutError = new Error(
        `Child failed to exit within ${CHILD_EXIT_TIMEOUT_MS}ms. stdout=${stdout} stderr=${stderr}`,
      );
      child.kill('SIGKILL');
      // Wait briefly for the killed child to close its log file handles before rejecting so
      // afterEach temp-directory cleanup on Windows does not race with an EBUSY error.
      killSettleTimer = setTimeout(() => {
        finish(() => reject(timeoutError!));
      }, KILL_SETTLE_TIMEOUT_MS);
      killSettleTimer.unref();
    }, CHILD_EXIT_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (signal && !signalled && stdout.includes('Fixture ready')) {
        signalled = true;
        child.kill(signal);
      }
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      finish(() => reject(error));
    });
    child.once('close', (code) => {
      finish(() => {
        if (timeoutError) reject(timeoutError);
        else resolve({ code, stdout, stderr });
      });
    });
  });
}

async function logs(cwd: string): Promise<string> {
  const directory = join(cwd, 'logs');
  const files = await readdir(directory);
  return (await Promise.all(files.map((file) => readFile(join(directory, file), 'utf8')))).join('');
}

// Each test spawns tsx and pino-roll worker threads in a child process; cold start under
// full-suite parallel CPU load can exceed 15s even when healthy.
describe('real process lifecycle', { timeout: TEST_TIMEOUT_MS }, () => {
  it('starts and drains both console and file logs on natural exit', async () => {
    const cwd = await configuredWorkspace();
    const result = await run(cwd, startupFixture);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Frezz started');
    expect(result.stdout).toContain('"servers":["eu_1","na_1"]');
    for (const secret of ['test-discord-token', 'test-mongo-pass', 'test-rcon-password']) {
      expect(result.stdout).not.toContain(secret);
    }
    expect(result.stdout).toContain('Shutdown complete');
    expect(result.stdout).toContain('Application cleanup finished');
    expect(await logs(cwd)).toBe(result.stdout);
  });

  it('cleans up the application after startup failure', async () => {
    const cwd = await configuredWorkspace();
    const result = await run(cwd, startupFixture, 'fail');
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('Application cleanup finished');
    expect(result.stdout).toContain('Shutdown complete');
    expect(result.stdout).not.toContain('Frezz started');
  });

  it.each(['SIGINT', 'SIGTERM'])('flushes asynchronous service cleanup on %s', async (signal) => {
    const cwd = await workspace();
    const result = await run(cwd, fixture, signal);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Service cleanup finished');
    expect(result.stdout).toContain('Shutdown complete');
    expect(await logs(cwd)).toBe(result.stdout);
  });

  it.skipIf(process.platform === 'win32')('handles a real OS SIGTERM', async () => {
    const cwd = await workspace();
    const result = await run(cwd, fixture, 'wait', 'SIGTERM');
    expect(result.code, result.stderr).toBe(0);
    expect(await logs(cwd)).toContain('Service cleanup finished');
  });

  it('records a real uncaught exception before cleanup and failure exit', async () => {
    const cwd = await workspace();
    const result = await run(cwd, fixture, 'exception');
    expect(result.code, result.stderr).toBe(1);
    const contents = await logs(cwd);
    expect(contents).toContain('synchronous fixture failure');
    expect(contents).toContain('Service cleanup finished');
    expect(contents).toContain('Shutdown complete');
    expect(contents).toBe(result.stdout);
  });

  it.each([
    ['rejection', 'asynchronous fixture failure'],
    ['string-rejection', 'non-Error fixture failure'],
  ])('logs a real %s and keeps running', async (mode, message) => {
    const cwd = await workspace();
    const result = await run(cwd, fixture, mode);
    expect(result.code, result.stderr).toBe(0);
    const contents = await logs(cwd);
    expect(contents).toContain(message);
    expect(contents).toContain('Unhandled promise rejection');
    // Logged after the rejection, so the process was still alive.
    expect(contents.indexOf('Still running after rejection')).toBeGreaterThan(
      contents.indexOf(message),
    );
    expect(contents).toContain('Shutdown complete');
    expect(contents).toBe(result.stdout);
  });

  it('exits nonzero listing config problems, before logging anything, without secrets', async () => {
    const cwd = await workspace();
    await writeFile(
      join(cwd, '.env'),
      `${dotenv}\nDISCORD_TOKEN=leaky-secret-token\nPLAYFAB_CUSTOM_ID=replace_with_x\n`,
    );
    await writeFile(join(cwd, 'config.json'), JSON.stringify({ servers: [] }));
    const result = await run(cwd, entry);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('invalid configuration');
    expect(result.stderr).toContain('env PLAYFAB_CUSTOM_ID: is still the .env.example placeholder');
    expect(result.stderr).toContain('config.json discord');
    expect(result.stderr).toContain('config.json servers: must list at least one server');
    for (const secret of ['leaky-secret-token', 'test-rcon-password', 'test-mongo-pass']) {
      expect(result.stderr).not.toContain(secret);
    }
    await expect(readdir(join(cwd, 'logs'))).rejects.toThrow();
  });

  it('exits nonzero when config.json is missing', async () => {
    const result = await run(await workspace(), entry);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('config.json: not found');
  });

  it('exits nonzero with a synchronous diagnostic when cleanup hangs', async () => {
    const result = await run(await workspace(), fixture, 'hang');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Shutdown timed out after 100ms');
  });

  it('reports file transport startup failure without an unhandled error loop', async () => {
    const cwd = await configuredWorkspace();
    await writeFile(join(cwd, 'logs'), 'This file blocks directory creation');
    const result = await run(cwd, entry);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Log transport failed');
    expect(result.stdout).not.toContain('Frezz started');
  });
});
