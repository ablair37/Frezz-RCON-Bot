import { parseMatchDuration } from '../../rcon/index.js';
import type { InGameCommandDefinition, InGameCommandManager } from '../router.js';

/** Public command; the router applies each server's ingameCommands allow-list. */
export function createTimeleftCommand(
  manager: Pick<InGameCommandManager, 'send'>,
): InGameCommandDefinition {
  return {
    name: 'timeleft',
    throttle: { refillIntervalMs: 5000 },
    async handler(context) {
      if (context.args.length > 0) {
        await context.reply('Usage: timeleft');
        return;
      }

      let message = 'Could not retrieve the remaining match time. Please try again later.';
      try {
        const duration = parseMatchDuration(
          await manager.send(context.serverId, 'getmatchduration'),
        );
        if (duration && Number.isSafeInteger(duration.totalSeconds)) {
          const parts = [
            duration.hours > 0 ? `${duration.hours}h` : '',
            duration.minutes > 0 ? `${duration.minutes}m` : '',
            duration.seconds > 0 || duration.totalSeconds === 0 ? `${duration.seconds}s` : '',
          ].filter(Boolean);
          message = `Time remaining: ${parts.join(' ')}.`;
        }
      } catch {
        // Transport failures are not a zero-length match. Never echo a raw RCON error.
      }
      await context.reply(message);
    },
  };
}
