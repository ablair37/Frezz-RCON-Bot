import type { EventEmitter } from 'node:events';
import { writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Logger } from 'pino';
import { ConfigError, loadConfig, type AppConfig } from './config/index.js';
import { createLogger, emergencyLog } from './logger.js';
import { createApplication } from './bootstrap.js';

export interface ShutdownHandler {
  name: string;
  stop: () => void | Promise<void>;
}

interface ProcessHost extends Pick<EventEmitter, 'on' | 'off'> {
  exit: (code: number) => void;
}

export interface ProcessHandlerOptions {
  logger: Logger;
  closeLogger: () => Promise<void>;
  // Future Discord, RCON, database and timer owners supply their cleanup here.
  shutdownHandlers?: readonly ShutdownHandler[];
  timeoutMs?: number;
  host?: ProcessHost;
  emergency?: typeof emergencyLog;
}

export interface ProcessHandlers {
  shutdown: (reason: string, exitCode?: number) => Promise<void>;
  dispose: () => void;
}

/** Install once per process. Importing this module does not start the application. */
export function installProcessHandlers(options: ProcessHandlerOptions): ProcessHandlers {
  const { logger, closeLogger, shutdownHandlers = [] } = options;
  const host = options.host ?? process;
  const emergency = options.emergency ?? emergencyLog;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('Shutdown timeout must be a positive finite number');
  }

  let shuttingDown: Promise<void> | undefined;
  let exitCode = 0;
  let finished = false;

  function dispose(): void {
    host.off('SIGINT', onInterrupt);
    host.off('SIGTERM', onTerminate);
    host.off('beforeExit', onBeforeExit);
    host.off('warning', onWarning);
    host.off('unhandledRejection', onUnhandledRejection);
    host.off('uncaughtException', onUncaughtException);
  }

  function finish(): void {
    if (finished) return;
    finished = true;
    dispose();
    host.exit(exitCode);
  }

  function shutdown(reason: string, code = 0): Promise<void> {
    // A fatal event during an already-running signal shutdown must still exit nonzero.
    exitCode = Math.max(exitCode, code);
    shuttingDown ??= Promise.resolve().then(async () => {
      const deadline = setTimeout(() => {
        exitCode = 1;
        emergency(`Shutdown timed out after ${timeoutMs}ms`);
        finish();
      }, timeoutMs);

      try {
        logger.info({ reason }, 'Shutting down');
        // Start every cleanup even if another rejects or never resolves.
        await Promise.all(
          shutdownHandlers.map(async ({ name, stop }) => {
            try {
              await stop();
            } catch (error) {
              exitCode = 1;
              logger.error({ err: error, service: name }, 'Shutdown handler failed');
            }
          }),
        );
        if (finished) return;
        logger.info({ exitCode }, 'Shutdown complete');
        await closeLogger();
      } catch (error) {
        exitCode = 1;
        emergency('Failed to complete shutdown', error);
      } finally {
        clearTimeout(deadline);
        finish();
      }
    });
    return shuttingDown;
  }

  function fatal(event: string, error: unknown): void {
    try {
      logger.fatal({ event, err: error }, 'Unhandled process failure');
    } catch (loggingError) {
      emergency('Could not log process failure', loggingError);
    }
    // Global handlers cannot prove application state is safe. A supervisor may restart us.
    // Recoverable service failures belong in local catches and can use logger.error().
    void shutdown(event, 1);
  }

  function onInterrupt(): void {
    void shutdown('SIGINT');
  }
  function onTerminate(): void {
    void shutdown('SIGTERM');
  }
  function onBeforeExit(code: number): void {
    void shutdown('beforeExit', code);
  }
  function onWarning(warning: Error): void {
    logger.warn({ err: warning }, 'Process warning');
  }
  function onUnhandledRejection(reason: unknown): void {
    // One failed Discord or RCON promise must not take every server offline. The rejected
    // promise has already settled, so no stack is left half-unwound: log it and keep running.
    try {
      logger.error({ event: 'unhandledRejection', err: reason }, 'Unhandled promise rejection');
    } catch (loggingError) {
      emergency('Could not log unhandled rejection', loggingError);
    }
  }
  function onUncaughtException(error: Error): void {
    fatal('uncaughtException', error);
  }

  host.on('SIGINT', onInterrupt);
  host.on('SIGTERM', onTerminate);
  host.on('beforeExit', onBeforeExit);
  host.on('warning', onWarning);
  host.on('unhandledRejection', onUnhandledRejection);
  host.on('uncaughtException', onUncaughtException);
  return { shutdown, dispose };
}

/** Writes config problems to stderr. ConfigError lists paths and reasons, never values. */
export function reportConfigFailure(
  error: unknown,
  write: (text: string) => void = (text) => {
    writeSync(2, text);
  },
): void {
  const lines =
    error instanceof ConfigError
      ? ['Frezz cannot start: invalid configuration.', ...error.problems.map((p) => `  - ${p}`)]
      : [
          // Not a ConfigError: print only the type, since an unknown error's text may hold a secret.
          `Frezz cannot start: loading configuration failed (${error instanceof Error ? error.name : typeof error}).`,
        ];
  try {
    write(`${lines.join('\n')}\n`);
  } catch {
    // Nothing else to report to if stderr is closed.
  }
}

export interface MainOptions {
  /** Directory holding .env and config.json. Default: the current directory. */
  cwd?: string;
  /** External-I/O boundary for entry-point process tests. */
  createApp?: (
    config: AppConfig,
    logger: Logger,
  ) => Pick<ReturnType<typeof createApplication>, 'start' | 'stop'>;
}

export async function main(options: MainOptions = {}): Promise<void> {
  // Load and validate config before anything else, so a bad config never starts half a bot.
  let config: AppConfig;
  try {
    config = loadConfig({ cwd: options.cwd });
  } catch (error) {
    reportConfigFailure(error);
    process.exitCode = 1;
    return;
  }

  const logging = createLogger({
    onError: () => {
      void handlers.shutdown('loggerFailure', 1);
    },
  });
  const app = (options.createApp ?? createApplication)(config, logging.logger);
  const handlers = installProcessHandlers({
    logger: logging.logger,
    closeLogger: logging.close,
    shutdownHandlers: [{ name: 'application', stop: () => app.stop() }],
  });
  try {
    await logging.ready;
    await app.start();
  } catch (error) {
    emergencyLog('Startup failed', error);
    await handlers.shutdown('startupFailure', 1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((error: unknown) => {
    emergencyLog('Startup failed before process handlers were installed', error);
    process.exit(1);
  });
}
