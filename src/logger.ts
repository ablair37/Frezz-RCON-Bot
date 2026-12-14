import { once } from 'node:events';
import { writeSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  pino,
  type Bindings,
  type ChildLoggerOptions,
  type LevelWithSilent,
  type Logger,
} from 'pino';

export const REDACTED = '[Redacted]';

/**
 * Keys whose values are secrets at any depth, e.g. `env.DISCORD_TOKEN`, `env.MONGODB_URI`,
 * `servers[0].rcon.password`, `headers.authorization`. Matched against the key's end.
 */
const SECRET_KEY = /(password|passwd|token|secret|api_?key|authorization|cookie|uri|custom_?id)$/i;
const MAX_DEPTH = 10;

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns a copy of `value` with every secret-named key replaced by `[Redacted]`, however deeply
 * it is nested in plain objects and arrays. Errors and other class instances are left for pino's
 * serializers. Callers must still keep secrets out of message strings.
 */
export function redactSecrets(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (!Array.isArray(value) && !isPlainObject(value)) return value;
  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1, seen));
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      copy[key] = SECRET_KEY.test(key) ? REDACTED : redactSecrets(child, depth + 1, seen);
    }
    return copy;
  } finally {
    seen.delete(value);
  }
}

const loggerOptions = {
  name: 'frezz',
  timestamp: pino.stdTimeFunctions.isoTime,
  // Path-based `redact` only covers keys we list. The config is nested (env.*, servers[].rcon.*),
  // so walk every logged object instead. Child bindings are handled in redactChildBindings().
  formatters: {
    log: (object: Record<string, unknown>) => redactSecrets(object) as Record<string, unknown>,
  },
};

/**
 * pino skips `formatters.bindings` for child loggers, so redact in child() itself. Children are
 * created with Object.create(parent), so grandchildren inherit this override too.
 */
type ChildFn = (this: Logger, bindings: Bindings, options?: ChildLoggerOptions) => Logger;

function redactChildBindings(logger: Logger): Logger {
  // Called with each child as `this` below, so it is never unbound.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const baseChild = logger.child as unknown as ChildFn;
  const child: ChildFn = function (bindings, options) {
    return baseChild.call(this, redactSecrets(bindings) as Bindings, options);
  };
  logger.child = child as unknown as Logger['child'];
  return logger;
}

// Synchronous stderr remains usable if the file transport fails or shutdown times out.
const emergencyLogger = pino(loggerOptions, {
  write(line: string) {
    writeSync(2, line);
  },
});

export function emergencyLog(message: string, error?: unknown): void {
  try {
    emergencyLogger.fatal({ err: error }, message);
  } catch {
    // A closed stderr must not cause a recursive crash while exiting.
  }
}

export interface LoggerOptions {
  directory?: string;
  level?: LevelWithSilent;
  stdout?: boolean;
  onError?: (error: Error) => void;
}

export interface Logging {
  logger: Logger;
  ready: Promise<void>;
  close: () => Promise<void>;
}

/** JSON to stdout and logs/frezz.YYYY-MM-DD.N.log, rotated at local midnight. */
export function createLogger(options: LoggerOptions = {}): Logging {
  const level = options.level ?? 'info';
  const transport = pino.transport({
    // Our shutdown handler owns flushing and closing the worker.
    worker: { autoEnd: false },
    targets: [
      {
        target: 'pino-roll',
        level,
        options: {
          file: resolve(options.directory ?? 'logs', 'frezz.log'),
          frequency: 'daily',
          dateFormat: 'yyyy-MM-dd',
          mkdir: true,
          // Open/write synchronously inside the worker so readiness includes opening the file.
          // The main thread still writes asynchronously to the transport.
          sync: true,
          // Keep the latest 14 matching files, including files from earlier runs.
          limit: { count: 14, removeOtherLogFiles: true },
        },
      },
      ...(options.stdout === false
        ? []
        : [{ target: 'pino/file', level, options: { destination: 1 } }]),
    ],
  });

  let failure: Error | undefined;
  transport.on('error', (error: Error) => {
    if (failure) return;
    failure = error;
    emergencyLog('Log transport failed', error);
    options.onError?.(error);
  });

  const ready = once(transport, 'ready').then(() => undefined);
  const logger = redactChildBindings(pino({ ...loggerOptions, level }, transport));
  let closing: Promise<void> | undefined;

  function throwIfFailed(): void {
    if (failure) throw failure;
  }

  function close(): Promise<void> {
    closing ??= (async () => {
      await ready;
      throwIfFailed();
      // Flush to the worker's destinations before closing; do not just process.exit().
      await new Promise<void>((resolveFlush, rejectFlush) => {
        transport.flush((error) => {
          if (error) rejectFlush(error);
          else resolveFlush();
        });
      });
      throwIfFailed();
      const closed = once(transport, 'close');
      transport.end();
      await closed;
    })();
    return closing;
  }

  return { logger, ready, close };
}
