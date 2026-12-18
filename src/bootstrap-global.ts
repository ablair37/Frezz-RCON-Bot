import {
  appealBound,
  GLOBAL_SCOPE,
  type Appeal,
  type AppealActor,
  type AppealOutcome,
  type AppealStore,
} from './features/appeals/index.js';
import {
  PunishmentValidationError,
  type GlobalPunishmentService,
  type GlobalResult,
  type PersistedPunishment,
  type RecordPunishmentInput,
  type ServerResult,
} from './features/moderation/index.js';

export interface AppealGlobalUnbanOptions {
  /** The one runtime service the /global commands, sync and redelivery also use. */
  service: Pick<GlobalPunishmentService, 'apply' | 'policyServerIds'>;
  /** The shared pre-send policy hook, as the local appeal unban uses. */
  checkLimits: (
    input: RecordPunishmentInput,
  ) => Promise<{ allowed: true } | { allowed: false; message: string }>;
  store: Pick<AppealStore, 'latestAction'>;
}

const failed = (detail: string, retry = false): AppealOutcome => ({
  status: 'failed',
  detail,
  ...(retry ? { retry } : {}),
});
const unknown = (detail: string): AppealOutcome => ({ status: 'unknown', detail });

/** The appeal's own refusal, raised inside the player's queue before anything is sent. */
class AppealRefusal extends PunishmentValidationError {
  constructor(readonly outcome: AppealOutcome) {
    super(outcome.detail);
  }
}
// Config server ids only: a live server name is RCON-supplied text.
const ids = (results: readonly ServerResult[]) =>
  results.map((result) => result.serverId).join(', ') || 'none';

/**
 * `globalUnban` for `createAppealUnbanExecutor`: an approved appeal of a GLOBAL ban becomes one
 * `GlobalPunishmentService.apply` keyed on the appeal id, attributed to the reviewer. The service
 * registers the verified RCON echo, checks every reply and records the single GLOBAL row.
 *
 * The "is this still the appealed ban?" re-read and the policy check run as the operation's
 * `precondition`, inside the player's queue, so a ban queued ahead of the appeal is seen before
 * anything is sent. A changed ban is refused before the policy check runs.
 *
 * Never throws: the executor already treats this call as dispatched, so anything that fails
 * before the fan-out is reported here as `failed`. Only a full, recorded success is `approved`;
 * a partial, uncertain or unlogged result is `unknown`, which keeps the ban locked for staff.
 */
export function createAppealGlobalUnban(
  options: AppealGlobalUnbanOptions,
): (appeal: Appeal, reviewer: AppealActor) => Promise<AppealOutcome> {
  return async (appeal, reviewer) => {
    if (!/^[0-9A-F]{14,16}$/.test(appeal.playFabId))
      return failed('Invalid player ID; no unban was sent.');
    if (!options.service.policyServerIds().length)
      return failed('Every server ignores global punishments; no unban was sent.');
    const admin = { source: 'discord' as const, discordId: reviewer.id, name: reviewer.name };
    const reason = `Ban appeal approved (${appeal.id})`;
    const precondition = async () => {
      let latest: PersistedPunishment | null;
      try {
        latest = await appealBound(
          options.store.latestAction(
            appeal.playFabId,
            [GLOBAL_SCOPE],
            ['globalban', 'globalunban'],
          ),
        );
      } catch {
        // A failed read says nothing about the ban; nothing was sent, so staff can approve again.
        throw new AppealRefusal(
          failed('Could not verify the global ban; no unban was sent.', true),
        );
      }
      if (latest?.id !== appeal.banId)
        throw new AppealRefusal(
          failed('The global ban changed before dispatch; no unban was sent.'),
        );
      const decision = await appealBound(
        options.checkLimits({
          playerId: appeal.playFabId,
          playerName: appeal.playerName,
          serverId: GLOBAL_SCOPE,
          serverName: 'All servers',
          type: 'globalunban',
          reason,
          admin,
          idempotencyKey: appeal.id,
        }),
        15_000,
      ).catch((): never => {
        throw new AppealRefusal(
          failed('Could not check the moderation policy; no unban was sent.', true),
        );
      });
      if (!decision.allowed) throw new AppealRefusal(failed(decision.message));
    };

    let result: GlobalResult;
    try {
      result = await options.service.apply({
        type: 'globalunban',
        playFabId: appeal.playFabId,
        playerName: appeal.playerName,
        reason,
        admin,
        idempotencyKey: appeal.id,
        precondition,
      });
    } catch (error) {
      if (error instanceof AppealRefusal) return error.outcome;
      // The service validates (and refuses a player with unsaved destination state) first.
      if (error instanceof PunishmentValidationError)
        return failed(`No unban was sent: ${error.message}`, true);
      return unknown(
        'The global unban failed before reporting a result. Do not retry; check every server ban list.',
      );
    }
    return appealOutcome(result);
  };
}

function appealOutcome(result: GlobalResult): AppealOutcome {
  const confirmed = result.results.filter((r) => r.outcome === 'ok');
  // Servers that ignore global punishments are out of scope by design; anything else is missed.
  const missed = result.results.filter(
    (r) => r.outcome !== 'ok' && !(r.outcome === 'skipped' && r.skipReason === 'ignores_global'),
  );
  if (!confirmed.length && !result.uncertain) {
    if (result.queued)
      return unknown(
        `No server confirmed the global unban yet; ${result.queued} queued for redelivery (${ids(missed)}). Do not retry; check those ban lists.`,
      );
    return missed.some((r) => r.outcome === 'failed' && r.dispatchedAt)
      ? failed(`The servers rejected the global unban (${ids(missed)}). The ban is unchanged.`)
      : failed(`No server took the global unban (${ids(missed)}); no unban was sent.`, true);
  }
  if (missed.length || result.uncertain)
    return unknown(
      `Global unban incomplete (confirmed: ${ids(confirmed)}; not confirmed: ${ids(missed)}${result.queued ? `; ${result.queued} queued for redelivery` : ''}). Do not retry; check those servers' ban lists.`,
    );
  if (result.statePersisted === false)
    return unknown(
      'Global unban applied, but its destination state was not saved. Check every server before acting on this player again.',
    );
  if (!result.recorded)
    return unknown('Global unban applied, but the punishment log failed. Reconcile the audit.');
  return {
    status: 'approved',
    detail: `Approved; the global ban was lifted on ${ids(confirmed)}.`,
  };
}
