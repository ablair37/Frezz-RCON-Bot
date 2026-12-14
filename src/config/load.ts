import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseDotenv } from 'dotenv';
import type { z } from 'zod';
import { envSchema, rconPasswordEnvName, rconPasswordSchema, type Env } from './env.js';
import { configSchema, type FileConfig, type ServerFileConfig } from './schema.js';

export type ServerConfig = Omit<ServerFileConfig, 'rcon'> & {
  rcon: ServerFileConfig['rcon'] & { password: string };
};

/** The validated configuration: config.json settings, env secrets and per-server RCON passwords. */
export type AppConfig = Omit<FileConfig, 'servers'> & {
  env: Env;
  servers: ServerConfig[];
};

export type EnvSource = Record<string, string | undefined>;

/** Thrown when configuration is invalid. `problems` lists every issue found, one line each. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

const SECRET_KEY = /(password|token|secret|api_?key|uri)$/i;

function formatPath(path: readonly PropertyKey[]): string {
  return path
    .map((segment, i) =>
      typeof segment === 'number' ? `[${segment}]` : `${i === 0 ? '' : '.'}${String(segment)}`,
    )
    .join('');
}

function formatIssues(label: string, issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.map((issue) => {
    const where = formatPath(issue.path);
    return `${label}${where ? ` ${where}` : ''}: ${issue.message}`;
  });
}

/** Finds keys in config.json that look like secrets, which must live in .env instead. */
function findSecretKeys(value: unknown, path: PropertyKey[] = []): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => findSecretKeys(item, [...path, i]));
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) =>
      SECRET_KEY.test(key)
        ? [`config.json ${formatPath([...path, key])}: secrets belong in .env, not config.json`]
        : findSecretKeys(child, [...path, key]),
    );
  }
  return [];
}

function checkEnv(env: EnvSource): { env?: Env; problems: string[] } {
  const result = envSchema.safeParse(env);
  return result.success
    ? { env: result.data, problems: [] }
    : { problems: formatIssues('env', result.error.issues) };
}

/**
 * Validates already-loaded config.json contents against the environment. Pure: reads no files.
 * Throws ConfigError listing every problem at once.
 */
export function parseConfig(raw: unknown, envSource: EnvSource): AppConfig {
  const { env, problems } = checkEnv(envSource);

  const secretKeys = findSecretKeys(raw);
  const file = configSchema.safeParse(raw);
  if (secretKeys.length > 0) {
    problems.push(...secretKeys);
  } else if (!file.success) {
    problems.push(...formatIssues('config.json', file.error.issues));
  }

  const servers: ServerConfig[] = [];
  if (file.success) {
    for (const server of file.data.servers) {
      const name = rconPasswordEnvName(server.id);
      const password = rconPasswordSchema.safeParse(envSource[name]);
      if (password.success) {
        servers.push({ ...server, rcon: { ...server.rcon, password: password.data } });
      } else {
        const reason = password.error.issues[0]?.message ?? 'is invalid';
        problems.push(`env ${name}: ${reason} (RCON password for server "${server.id}")`);
      }
    }
  }

  if (problems.length > 0 || !env || !file.success) {
    throw new ConfigError(problems);
  }
  return { ...file.data, env, servers };
}

export interface LoadConfigOptions {
  /** Directory holding .env and (by default) config.json. Default: the current directory. */
  cwd?: string;
  /** Environment variables; these win over .env. Default: process.env. */
  env?: EnvSource;
}

/**
 * Loads .env (if present) and config.json, then validates both. Does not modify process.env.
 * Throws ConfigError with a readable list of every problem.
 */
export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const cwd = options.cwd ?? process.cwd();
  const envPath = resolve(cwd, '.env');
  const fromFile = existsSync(envPath) ? parseDotenv(readFileSync(envPath)) : {};
  const env: EnvSource = { ...fromFile, ...(options.env ?? process.env) };

  const configPath = resolve(cwd, env.CONFIG_PATH?.trim() || 'config.json');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    const problem = missing
      ? `config.json: not found at ${configPath}. Copy config.example.json to config.json and fill it in.`
      : `config.json: could not read ${configPath}: ${(error as Error).message}`;
    throw new ConfigError([...checkEnv(env).problems, problem]);
  }
  return parseConfig(raw, env);
}
