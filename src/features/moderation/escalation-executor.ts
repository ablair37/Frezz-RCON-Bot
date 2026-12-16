import { parseBanList } from '../../discord/commands/history/banned.js';
import { isConfirmedPunishmentResponse } from '../../rcon/punishment-response.js';
import { sanitizeRconFreeText } from '../../rcon/text.js';
import type { ServerManager } from '../../servers/index.js';
import { escalationBound, type EscalationOptions, type EscalationOutcome } from './escalation.js';
import type { ModerationPolicy } from './policy.js';
import type { PunishmentService } from './service.js';
import type { EscalationStore } from './escalation-store.js';

export function createEscalationExecutor(options: {
  manager: Pick<ServerManager, 'send' | 'getServerState'>;
  policy: Pick<ModerationPolicy, 'authorize'>;
  punishments: Pick<PunishmentService, 'recordPunishment' | 'registerCancellableExpectedEcho'>;
  store: Pick<EscalationStore, 'latestAction'>;
}): EscalationOptions['apply'] {
  return async (request, reviewer, attempt) => {
    let dispatched = false;
    let cancelEcho: (() => void) | undefined;
    const checkActive = () => attempt?.signal.throwIfAborted();
    const failed = (detail: string): EscalationOutcome => ({ status: 'failed', detail });
    const unknown = (detail: string): EscalationOutcome => ({ status: 'unknown', detail });
    const server = options.manager.getServerState(request.serverId);
    if (!server?.connected)
      return failed('Server offline; no action sent. Existing ban unchanged.');
    if (!/^[0-9A-F]{14,16}$/.test(request.playerId))
      return failed('Invalid player ID; no action sent.');
    const send = (command: string) =>
      escalationBound(options.manager.send(request.serverId, command, { timeoutMs: 5000 }));
    let remaining: number | undefined;
    try {
      remaining = parseBanList(await send('banlist'), request.playerId);
    } catch {
      return failed('Could not verify the current ban; no action sent.');
    }
    if (
      remaining === undefined ||
      remaining === 0 ||
      (request.requestedMinutes !== 0 && remaining >= request.requestedMinutes)
    )
      return failed('Ban ended or is already permanent/longer; no action sent.');
    try {
      checkActive();
      // The policy owns its admission deadline (15 seconds by default). Racing it
      // against a shorter bound can abandon an admission that later commits.
      // The service's outer deadline and post-await abort check still prevent late sends.
      const decision = await options.policy.authorize({
        serverIds: [request.serverId],
        type: 'ban',
        playFabId: request.playerId,
        durationMinutes: request.requestedMinutes,
        actor: { source: 'discord', discordId: reviewer.id, name: reviewer.name },
        idempotencyKey: request.id,
        override: { confirmed: true, reason: request.reason },
      });
      checkActive();
      if (!decision.allowed) return failed(decision.message);
      if (
        (await escalationBound(options.store.latestAction(request.serverId, request.playerId))) !==
          request.banId ||
        !options.manager.getServerState(request.serverId)?.connected
      )
        return failed('Ban or connection changed before dispatch; no action sent.');
      checkActive();
      cancelEcho = options.punishments.registerCancellableExpectedEcho({
        serverId: request.serverId,
        type: 'ban',
        targetId: request.playerId,
        admin: { source: 'unknown', name: 'RCON' },
      });
      const reason = sanitizeRconFreeText(request.reason, 250);
      checkActive();
      attempt?.onDispatch();
      dispatched = true;
      // Never lift the existing ban first. A server rejecting an in-place extension
      // leaves it in effect; the operator can reconcile that explicit failure.
      const response = await send(`ban ${request.playerId} ${request.requestedMinutes} ${reason}`);
      if (
        /\b(error|failed|failure|unknown command|invalid|not processed|not connected|not authenticated|denied|already banned)\b/i.test(
          response.replace(/\0+$/g, '').trim().split(/\r?\n/)[0] ?? '',
        )
      ) {
        cancelEcho();
        return failed('Server rejected the extension. No unban was sent; check the existing ban.');
      }
      if (!isConfirmedPunishmentResponse('ban', response))
        return unknown('Unrecognized server acknowledgement. Do not retry; inspect the ban.');
      const actual = parseBanList(await send('banlist'), request.playerId);
      const verified =
        request.requestedMinutes === 0
          ? actual === 0
          : actual !== undefined &&
            actual >= request.requestedMinutes - 1 &&
            actual <= request.requestedMinutes;
      if (!verified)
        return unknown(
          'Server did not confirm the requested duration. Do not retry; inspect the ban.',
        );
    } catch {
      if (!dispatched) {
        cancelEcho?.();
        return failed('Pre-dispatch checks failed or timed out; no action was sent.');
      }
      // Dispatch may have succeeded. Keep the one-shot expectation until its TTL
      // so a late broadcast cannot create a second, unrelated RCON punishment.
      return unknown(
        'Dispatch or verification failed; the ban may have changed. Do not retry automatically.',
      );
    }
    try {
      await escalationBound(
        options.punishments.recordPunishment({
          playerId: request.playerId,
          playerName: request.playerName,
          serverId: request.serverId,
          serverName: server.serverName,
          type: 'ban',
          durationMinutes: request.requestedMinutes,
          reason: request.reason,
          admin: { source: 'discord', discordId: reviewer.id, name: reviewer.name },
          idempotencyKey: request.id,
        }),
      );
    } catch {
      return unknown(
        'Ban applied, but punishment audit failed. Do not approve again; reconcile the audit.',
      );
    }
    return { status: 'approved', detail: `Approved by ${reviewer.name}; ban updated and audited.` };
  };
}
