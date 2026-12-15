import type { BanLimitsConfig, ServerBanLimitsConfig } from '../../config/index.js';
import { PunishmentModel, type PunishmentType } from '../../db/models/index.js';

/** Actions ban limits apply to. Global variants count as the same kind. */
export type LimitedAction = 'ban' | 'mute';

/** Which limit stopped an action. */
export type BanLimitKind =
  'invalid_duration' | 'permanent_not_allowed' | 'duration_cap' | 'target_window' | 'lookup_failed';

/** Limits the acting admin is exempt from (resolved by the caller, e.g. from overrides in #45). */
export interface BanLimitExemptions {
  /** Exempt from every limit below (still never from an invalid duration). */
  all?: boolean;
  durationCap?: boolean;
  permanent?: boolean;
  perTargetWindow?: boolean;
}

export interface BanLimitCheckInput {
  serverId: string;
  /** `ban`, `mute`, `globalban` or `globalmute`; anything else is not limited. */
  type: string;
  /** Target player's PlayFab id. */
  playFabId: string;
  /** Minutes; 0 = permanent. */
  durationMinutes: number;
  exemptions?: BanLimitExemptions;
}

export type BanLimitResult =
  | { ok: true }
  | {
      ok: false;
      limit: BanLimitKind;
      /** Ready to show to the admin, in Discord or in-game. Plain text, no user input. */
      message: string;
      /** The cap that applied, for `duration_cap`. */
      maxMinutes?: number;
      /** Offense number used for a stepped cap (1 = first offense). */
      offense?: number;
      /** Count found and limit, for `target_window`. */
      count?: number;
      max?: number;
      windowHours?: number;
    };

/** Counts a player's past punishments. Implementations must not cache failures. */
export interface PunishmentCounter {
  countPunishments(query: {
    playFabId: string;
    types: readonly PunishmentType[];
    /** Only count punishments at or after this time; omitted = all time. */
    since?: Date;
  }): Promise<number>;
}

export interface EffectiveBanLimits {
  enabled: boolean;
  maxBanDurationMinutes: number | null;
  maxMuteDurationMinutes: number | null;
  banDurationCapsMinutes: readonly number[] | null;
  muteDurationCapsMinutes: readonly number[] | null;
  allowPermanent: boolean;
  perTargetWindow: { maxBans: number | null; maxMutes: number | null; windowHours: number };
}

const TYPES_FOR: Record<LimitedAction, readonly PunishmentType[]> = {
  ban: ['ban', 'globalban'],
  mute: ['mute', 'globalmute'],
};

/** Maps a punishment type to the limited action it counts as, or null if it isn't limited. */
export function limitedActionFor(type: string): LimitedAction | null {
  const normalized = type.trim().toLowerCase();
  if (normalized === 'ban' || normalized === 'globalban') return 'ban';
  if (normalized === 'mute' || normalized === 'globalmute') return 'mute';
  return null;
}

/** Global `banLimits` with a server's `banLimits` overlaid (server values win when set). */
export function resolveBanLimits(
  global: BanLimitsConfig,
  server?: ServerBanLimitsConfig,
): EffectiveBanLimits {
  const pick = <T>(serverValue: T | undefined, globalValue: T): T =>
    serverValue === undefined ? globalValue : serverValue;
  return {
    enabled: pick(server?.enabled, global.enabled),
    maxBanDurationMinutes:
      pick(server?.maxBanDurationMinutes, global.maxBanDurationMinutes) ?? null,
    maxMuteDurationMinutes:
      pick(server?.maxMuteDurationMinutes, global.maxMuteDurationMinutes) ?? null,
    banDurationCapsMinutes:
      pick(server?.banDurationCapsMinutes, global.banDurationCapsMinutes) ?? null,
    muteDurationCapsMinutes:
      pick(server?.muteDurationCapsMinutes, global.muteDurationCapsMinutes) ?? null,
    allowPermanent: pick(server?.allowPermanent, global.allowPermanent),
    perTargetWindow: {
      maxBans: pick(server?.perTargetWindow?.maxBans, global.perTargetWindow.maxBans) ?? null,
      maxMutes: pick(server?.perTargetWindow?.maxMutes, global.perTargetWindow.maxMutes) ?? null,
      windowHours: pick(server?.perTargetWindow?.windowHours, global.perTargetWindow.windowHours),
    },
  };
}

function formatMinutes(minutes: number): string {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (mins || parts.length === 0) parts.push(`${mins}m`);
  return parts.join(' ');
}

function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  const mod10 = n % 10;
  const suffix = mod10 === 1 ? 'st' : mod10 === 2 ? 'nd' : mod10 === 3 ? 'rd' : 'th';
  return `${n}${suffix}`;
}

export interface BanLimitCheckerOptions {
  /** Global `banLimits` from config. */
  limits: BanLimitsConfig;
  /** Per-server `banLimits` overrides by server id. */
  serverLimits?: Readonly<Record<string, ServerBanLimitsConfig | undefined>>;
  counter: PunishmentCounter;
  now?: () => number;
}

/**
 * Checks a ban or mute against the configured limits before anything is sent to a server:
 * - negative or non-integer durations are always rejected;
 * - when limits are enabled for the server: permanent (0) needs `allowPermanent`, timed
 *   actions are capped by the flat max and by the step for the player's offense number, and a
 *   player can only get `perTargetWindow.maxBans`/`maxMutes` within `windowHours`.
 * Each server uses its own effective limits. If a count lookup fails the action is refused
 * (fail closed) and nothing is cached.
 */
export class BanLimitChecker {
  private readonly global: BanLimitsConfig;
  private readonly serverLimits: Readonly<Record<string, ServerBanLimitsConfig | undefined>>;
  private readonly counter: PunishmentCounter;
  private readonly now: () => number;

  constructor(options: BanLimitCheckerOptions) {
    this.global = options.limits;
    this.serverLimits = options.serverLimits ?? {};
    this.counter = options.counter;
    this.now = options.now ?? (() => Date.now());
  }

  /** Effective limits for a server (global when it has no override). */
  limitsFor(serverId: string): EffectiveBanLimits {
    return resolveBanLimits(this.global, this.serverLimits[serverId]);
  }

  async check(input: BanLimitCheckInput): Promise<BanLimitResult> {
    const action = limitedActionFor(input.type);
    if (action === null) return { ok: true };

    const duration = input.durationMinutes;
    if (!Number.isInteger(duration) || duration < 0) {
      return {
        ok: false,
        limit: 'invalid_duration',
        message: 'Duration must be a whole number of minutes, 0 or more (0 = permanent).',
      };
    }

    const limits = this.limitsFor(input.serverId);
    const exempt = input.exemptions ?? {};
    if (!limits.enabled || exempt.all) return { ok: true };

    const noun = action === 'ban' ? 'ban' : 'mute';
    const playFabId = input.playFabId.trim().toUpperCase();

    if (duration === 0) {
      if (!limits.allowPermanent && !exempt.permanent) {
        return {
          ok: false,
          limit: 'permanent_not_allowed',
          message: `Permanent ${noun}s are not allowed on this server. Use a timed ${noun}.`,
        };
      }
    } else if (!exempt.durationCap) {
      const flatMax =
        action === 'ban' ? limits.maxBanDurationMinutes : limits.maxMuteDurationMinutes;
      const steps =
        action === 'ban' ? limits.banDurationCapsMinutes : limits.muteDurationCapsMinutes;
      let stepCap: number | null = null;
      let offense: number | undefined;
      if (steps && steps.length > 0) {
        let prior: number;
        try {
          prior = await this.counter.countPunishments({ playFabId, types: TYPES_FOR[action] });
        } catch {
          return lookupFailed(noun);
        }
        offense = prior + 1;
        stepCap = steps[Math.min(prior, steps.length - 1)] ?? null;
      }
      const caps = [flatMax, stepCap].filter((cap): cap is number => cap !== null);
      if (caps.length > 0) {
        const cap = Math.min(...caps);
        if (duration > cap) {
          const which =
            stepCap !== null && cap === stepCap && offense !== undefined
              ? ` for a ${ordinal(offense)} ${noun}`
              : '';
          return {
            ok: false,
            limit: 'duration_cap',
            message: `That ${noun} is too long: the limit${which} is ${formatMinutes(cap)}.`,
            maxMinutes: cap,
            ...(offense !== undefined ? { offense } : {}),
          };
        }
      }
    }

    if (!exempt.perTargetWindow) {
      const window = limits.perTargetWindow;
      const max = action === 'ban' ? window.maxBans : window.maxMutes;
      if (max !== null) {
        const since = new Date(this.now() - window.windowHours * 3_600_000);
        let count: number;
        try {
          count = await this.counter.countPunishments({
            playFabId,
            types: TYPES_FOR[action],
            since,
          });
        } catch {
          return lookupFailed(noun);
        }
        if (count >= max) {
          return {
            ok: false,
            limit: 'target_window',
            message: `This player already has ${count} ${noun}${count === 1 ? '' : 's'} in the last ${window.windowHours}h (limit ${max}).`,
            count,
            max,
            windowHours: window.windowHours,
          };
        }
      }
    }

    return { ok: true };
  }
}

function lookupFailed(noun: string): BanLimitResult {
  return {
    ok: false,
    limit: 'lookup_failed',
    message: `Could not check this player's ${noun} history, so the ${noun} was not applied. Try again shortly.`,
  };
}

/** Counts punishments in the `punishments` collection (uses the `{ playFabId, type, date }` index). */
export class MongoPunishmentCounter implements PunishmentCounter {
  async countPunishments(query: {
    playFabId: string;
    types: readonly PunishmentType[];
    since?: Date;
  }): Promise<number> {
    return PunishmentModel.countDocuments({
      playFabId: query.playFabId.trim().toUpperCase(),
      type: { $in: [...query.types] },
      ...(query.since ? { date: { $gte: query.since } } : {}),
    }).exec();
  }
}
