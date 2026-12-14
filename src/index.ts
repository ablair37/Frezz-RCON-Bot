import type { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Logger } from 'pino';
import { createLogger, emergencyLog } from './logger.js';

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
    fatal('unhandledRejection', reason);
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

export async function main(): Promise<void> {
  const logging = createLogger({
    onError: () => {
      void handlers.shutdown('loggerFailure', 1);
    },
  });
  const handlers = installProcessHandlers({ logger: logging.logger, closeLogger: logging.close });
  try {
    await logging.ready;
    logging.logger.info('Frezz started (no services are wired up yet)');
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
