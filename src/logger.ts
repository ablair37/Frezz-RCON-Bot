import { once } from 'node:events';
import { writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { pino, type LevelWithSilent, type Logger } from 'pino';

const loggerOptions = {
  name: 'frezz',
  timestamp: pino.stdTimeFunctions.isoTime,
  // Redact structured fields. Callers must still keep secrets out of message strings.
  redact: [
    'token',
    'password',
    'apiKey',
    'secret',
    'authorization',
    '*.token',
    '*.password',
    '*.apiKey',
    '*.secret',
    '*.authorization',
    'req.headers.authorization',
    'DISCORD_TOKEN',
    'MONGODB_URI',
    'STEAM_API_KEY',
  ],
};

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
  const logger = pino({ ...loggerOptions, level }, transport);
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
