import { toBroadcastAction, type AdminInput, type ExpectedEchoInput } from '../moderation/index.js';
import type { AdminGuard } from './admin-guard.js';

export interface GuardedEchoRegistrarOptions {
  /** The punishment service's own expectation; returns its idempotent cancel handle. */
  registerExpectedEcho(input: ExpectedEchoInput): () => void;
  guard: Pick<AdminGuard, 'noteBotPunishment'>;
  /** The verified RCON actor the server will name in the punishment broadcast. */
  getEchoAdmin(serverId: string): AdminInput;
}

/**
 * Registers both expectations a bot-issued punishment needs: the punishment service's echo
 * and the admin guard's bot note. The returned handle cancels both, so a rejected or failed
 * dispatch cannot leave either behind to hide a later independent punishment (#149).
 */
export function createGuardedEchoRegistrar(
  options: GuardedEchoRegistrarOptions,
): (input: ExpectedEchoInput) => () => void {
  return (input) => {
    const cancelEcho = options.registerExpectedEcho({
      ...input,
      admin: options.getEchoAdmin(input.serverId),
    });
    let cancelNote: () => void;
    try {
      cancelNote = options.guard.noteBotPunishment(input.serverId, {
        action: toBroadcastAction(input.type),
        targetId: input.targetId,
      });
    } catch (error) {
      cancelEcho();
      throw error;
    }
    // Both handles are idempotent; an uncertain dispatch simply never calls this.
    return () => {
      cancelEcho();
      cancelNote();
    };
  };
}
