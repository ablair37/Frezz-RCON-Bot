import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const directories: string[] = [];
const fixture = fileURLToPath(new URL('./fixtures/process-lifecycle.ts', import.meta.url));
const entry = fileURLToPath(new URL('./index.ts', import.meta.url));

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'frezz-process-'));
  directories.push(directory);
  return directory;
}

function run(cwd: string, file: string, mode?: string, signal?: NodeJS.Signals) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), file, ...(mode ? [mode] : [])],
      {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    let signalled = false;
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Child failed to exit. stdout=${stdout} stderr=${stderr}`));
    }, 7000);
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
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      resolve({ code, stdout, stderr });
    });
  });
}

async function logs(cwd: string): Promise<string> {
  const directory = join(cwd, 'logs');
  const files = await readdir(directory);
  return (await Promise.all(files.map((file) => readFile(join(directory, file), 'utf8')))).join('');
}

describe('real process lifecycle', () => {
  it('starts and drains both console and file logs on natural exit', async () => {
    const cwd = await workspace();
    const result = await run(cwd, entry);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Frezz started');
    expect(result.stdout).toContain('Shutdown complete');
    expect(await logs(cwd)).toBe(result.stdout);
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

  it.each([
    ['exception', 'synchronous fixture failure'],
    ['rejection', 'asynchronous fixture failure'],
    ['string-rejection', 'non-Error fixture failure'],
  ])('records a real %s before cleanup and failure exit', async (mode, message) => {
    const cwd = await workspace();
    const result = await run(cwd, fixture, mode);
    expect(result.code, result.stderr).toBe(1);
    const contents = await logs(cwd);
    expect(contents).toContain(message);
    expect(contents).toContain('Service cleanup finished');
    expect(contents).toContain('Shutdown complete');
    expect(contents).toBe(result.stdout);
  });

  it('exits nonzero with a synchronous diagnostic when cleanup hangs', async () => {
    const result = await run(await workspace(), fixture, 'hang');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Shutdown timed out after 100ms');
  });

  it('reports file transport startup failure without an unhandled error loop', async () => {
    const cwd = await workspace();
    await writeFile(join(cwd, 'logs'), 'This file blocks directory creation');
    const result = await run(cwd, entry);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Log transport failed');
    expect(result.stdout).not.toContain('Frezz started');
  });
});
