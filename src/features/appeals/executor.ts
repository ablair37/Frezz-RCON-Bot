import { parseBanList } from '../../discord/commands/history/banned.js';
import { isModerationFailureResponse } from '../../discord/commands/moderation/shared.js';
import type { ServerManager } from '../../servers/index.js';
import type { PunishmentService } from '../moderation/service.js';
import type { RecordPunishmentInput } from '../moderation/types.js';
import { appealBound, GLOBAL_SCOPE, type AppealServiceOptions } from './service.js';
import type { Appeal, AppealActor, AppealOutcome, AppealStore } from './types.js';

export interface AppealUnbanExecutorOptions {
  manager: Pick<ServerManager, 'send' | 'getServerState'>;
  /** The shared pre-send policy hook (`createPunishmentPolicyCheck`), as Discord /unban uses. */
  checkLimits: (
    input: RecordPunishmentInput,
  ) => Promise<{ allowed: true } | { allowed: false; message: string }>;
  punishments: Pick<PunishmentService, 'recordPunishment' | 'registerCancellableExpectedEcho'>;
  store: Pick<AppealStore, 'latestAction'>;
  /** The shared global unban path from #118. Without it, global bans fail closed. */
  globalUnban?: (appeal: Appeal, reviewer: AppealActor) => Promise<AppealOutcome>;
}

/** Mordhau's own negative acknowledgement, which the shared failure pattern does not match. */
const NOT_PROCESSED = /\bnot\s+processed\b/i;
const rejected = (response: string) =>
  isModerationFailureResponse(response) || NOT_PROCESSED.test(response);

const failed = (detail: string, retry = false): AppealOutcome => ({
  status: 'failed',
  detail,
  ...(retry ? { retry } : {}),
});
const unknown = (detail: string): AppealOutcome => ({ status: 'unknown', detail });

/**
 * Unban for an approved appeal. Only fixed command words and a validated PlayFab ID reach RCON;
 * the appeal text never does. The punishment row reuses the appeal id as its idempotency key, so
 * a retried approval cannot record a second unban.
 *
 * Never throws. Anything that goes wrong before the unban is sent is `failed` (nothing was
 * sent); only what follows the send can be `unknown`.
 */
export function createAppealUnbanExecutor(
  options: AppealUnbanExecutorOptions,
): AppealServiceOptions['apply'] {
  return async (appeal, reviewer) => {
    let dispatched = false;
    try {
      return await unbanOnce(options, appeal, reviewer, () => {
        dispatched = true;
      });
    } catch {
      return dispatched
        ? unknown('Unban dispatch or verification failed. Do not retry; check the ban list.')
        : failed('Could not prepare the unban; no unban was sent.', true);
    }
  };
}

async function unbanOnce(
  options: AppealUnbanExecutorOptions,
  appeal: Appeal,
  reviewer: AppealActor,
  dispatching: () => void,
): Promise<AppealOutcome> {
  if (appeal.banServerId === GLOBAL_SCOPE) {
    if (!options.globalUnban)
      return failed('Global unbans are not available yet; no action was sent.', true);
    dispatching();
    return options.globalUnban(appeal, reviewer);
  }
  const serverId = appeal.banServerId;
  const server = options.manager.getServerState(serverId);
  if (!server?.connected) return failed('Server offline; no unban was sent.', true);
  if (!/^[0-9A-F]{14,16}$/.test(appeal.playFabId))
    return failed('Invalid player ID; no unban was sent.');
  const send = (command: string) =>
    appealBound(options.manager.send(serverId, command, { timeoutMs: 5000 }));

  try {
    if (parseBanList(await send('banlist'), appeal.playFabId) === undefined)
      return failed(
        'The server does not list this ban any more; no unban was sent. Check the ban history.',
      );
  } catch {
    return failed('Could not read the server ban list; no unban was sent.', true);
  }

  const admin = { source: 'discord' as const, discordId: reviewer.id, name: reviewer.name };
  const record: RecordPunishmentInput = {
    playerId: appeal.playFabId,
    playerName: appeal.playerName,
    serverId,
    serverName: server.serverName,
    type: 'unban',
    reason: `Ban appeal approved (${appeal.id})`,
    admin,
    idempotencyKey: appeal.id,
  };
  try {
    const decision = await appealBound(options.checkLimits(record), 15_000);
    if (!decision.allowed) return failed(decision.message);
  } catch {
    return failed('Could not check the moderation policy; no unban was sent.', true);
  }
  const latest = await appealBound(
    options.store.latestAction(appeal.playFabId, [serverId, GLOBAL_SCOPE], [
      'ban',
      'unban',
      'globalban',
      'globalunban',
    ] as const),
  ).catch(() => null);
  if (latest?.id !== appeal.banId || !options.manager.getServerState(serverId)?.connected)
    return failed('The ban or connection changed before dispatch; no unban was sent.');

  // Registered before sending: the broadcast can arrive before the RCON reply. It throws for
  // a server without a verified `rcon.punishmentActor`; nothing has been sent then.
  let cancelEcho: () => void;
  try {
    cancelEcho = options.punishments.registerCancellableExpectedEcho({
      serverId,
      type: 'unban',
      targetId: appeal.playFabId,
      admin,
    });
  } catch {
    return failed(
      'Could not set up unban tracking for this server (is its rcon.punishmentActor configured?); no unban was sent.',
      true,
    );
  }
  dispatching();
  try {
    const response = await send(`unban ${appeal.playFabId}`);
    if (rejected(response)) {
      cancelEcho();
      return failed('The server rejected the unban. The ban is unchanged.');
    }
    if (parseBanList(await send('banlist'), appeal.playFabId) !== undefined)
      return unknown('The server still lists the ban after the unban. Do not retry; check it.');
  } catch {
    // The unban may have gone through. Keep the one-shot echo expectation until its TTL.
    return unknown('Unban dispatch or verification failed. Do not retry; check the ban list.');
  }
  try {
    await appealBound(options.punishments.recordPunishment(record));
  } catch {
    return unknown('Unban applied, but the punishment log failed. Reconcile the audit.');
  }
  return {
    status: 'approved',
    // Config server ids only: a live server name is RCON-supplied text.
    detail: `Approved; the ban on server ${serverId} was lifted.`,
  };
}
