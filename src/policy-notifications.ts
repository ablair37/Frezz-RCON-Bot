import type { Logger } from 'pino';
import type { ModerationPolicy } from './features/moderation/index.js';

/** One bounded outbox sweep at startup and after each interval; never overlap sweeps. */
export function createPolicyNotifications(
  policy: Pick<ModerationPolicy, 'flushNotifications'>,
  logger: Logger,
  intervalMs = 5000,
) {
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let stopped: Promise<void> | undefined;
  function sweep(): Promise<void> {
    return (inFlight ??= Promise.resolve()
      .then(() => policy.flushNotifications())
      .catch((error: unknown) => {
        logger.warn({ err: error }, 'Moderation policy audit sweep deferred');
      })
      .finally(() => {
        inFlight = undefined;
        if (running)
          timer = setTimeout(() => {
            void sweep();
          }, intervalMs);
      }));
  }
  return {
    start(): void {
      if (running || stopped) return;
      running = true;
      void sweep();
    },
    stop(): Promise<void> {
      running = false;
      clearTimeout(timer);
      return (stopped ??= (async () => {
        await inFlight;
        // After event handlers drain, capture their last admissions before Mongo closes.
        await sweep();
      })());
    },
  };
}
