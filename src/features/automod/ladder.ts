export type LadderAction = 'message' | 'mute' | 'kick' | 'ban' | 'globalmute' | 'globalban';

export interface LadderStep {
  at: number;
  action: LadderAction;
  /** Minutes; 0 = permanent. Present for mutes and bans. */
  durationMinutes?: number;
  message?: string;
}

export interface ResolvedStep {
  action: LadderAction;
  /** Minutes for mutes and bans (0 = permanent); undefined for message and kick. */
  durationMinutes?: number;
  message?: string;
  /** The `at` of the step that applied. */
  at: number;
}

/** Longest duration produced by scaling: one year. */
export const MAX_SCALED_MINUTES = 525_600;

/**
 * The step for a player's `count`-th active infraction: the highest step with `at <= count`
 * (so the steps don't need to match exactly). Below the first step there is no action.
 *
 * With `infiniteScaling`, once `count` passes the last step its duration is multiplied by
 * `floor(count / last.at)`, capped at one year. Permanent (0) stays permanent; message and kick
 * have no duration and never show one.
 */
export function resolveStep(
  thresholds: readonly LadderStep[],
  count: number,
  infiniteScaling: boolean,
): ResolvedStep | null {
  if (!Number.isInteger(count) || count < 1) return null;
  const sorted = [...thresholds].sort((a, b) => a.at - b.at);
  let step: LadderStep | undefined;
  for (const candidate of sorted) {
    if (candidate.at <= count) step = candidate;
  }
  if (!step) return null;

  let duration = step.durationMinutes;
  const last = sorted[sorted.length - 1];
  if (
    infiniteScaling &&
    last &&
    step === last &&
    count > last.at &&
    duration !== undefined &&
    duration > 0
  ) {
    duration = Math.min(duration * Math.floor(count / last.at), MAX_SCALED_MINUTES);
  }

  return {
    action: step.action,
    at: step.at,
    ...(duration !== undefined && step.action !== 'message' && step.action !== 'kick'
      ? { durationMinutes: duration }
      : {}),
    ...(step.message ? { message: step.message } : {}),
  };
}
