import { randomUUID } from 'node:crypto';
import type { ThresholdStep } from '../../config/index.js';
import { isValidDiscordId, isValidPlayFabId } from '../../db/index.js';
import { normalizePlayFabId } from '../moderation/validation.js';
import type {
  WarnAction,
  WarnInput,
  WarnOperation,
  WarnResult,
  WarnServiceOptions,
  WarnSettings,
} from './types.js';

const DAY_MS = 86_400_000;
export class WarnValidationError extends Error {}

export async function bounded<T>(operation: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Warning effect timed out')), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function validateSettings(settings: WarnSettings): void {
  if (
    !Number.isSafeInteger(settings.resetAfterDays) ||
    settings.resetAfterDays <= 0 ||
    settings.resetAfterDays * DAY_MS > Number.MAX_SAFE_INTEGER
  )
    throw new WarnValidationError('Invalid warning expiry.');
  const seen = new Set<number>();
  for (const step of settings.thresholds) {
    if (!Number.isSafeInteger(step.at) || step.at <= 0 || seen.has(step.at)) {
      throw new WarnValidationError('Warning thresholds must be distinct positive integers.');
    }
    seen.add(step.at);
    if (!['message', 'kick', 'mute', 'ban', 'globalmute', 'globalban'].includes(step.action)) {
      throw new WarnValidationError('Unknown warning action.');
    }
    const timed = !['message', 'kick'].includes(step.action);
    if (
      timed
        ? !Number.isSafeInteger(step.durationMinutes) || step.durationMinutes! < 0
        : step.durationMinutes !== undefined
    )
      throw new WarnValidationError('Invalid warning action duration.');
  }
}

/** Integer cycle arithmetic replaces the legacy fractional threshold comparison. */
export function selectWarnStep(settings: WarnSettings, count: number): ThresholdStep | undefined {
  const maximum = Math.max(0, ...settings.thresholds.map((step) => step.at));
  if (maximum === 0) return undefined;
  const position = ((count - 1) % maximum) + 1;
  const step = settings.thresholds.find((entry) => entry.at === position);
  if (!step) return undefined;
  const factor = settings.infiniteDurationScaling ? Math.floor((count - 1) / maximum) + 1 : 1;
  const duration = step.durationMinutes === undefined ? undefined : step.durationMinutes * factor;
  if (duration !== undefined && !Number.isSafeInteger(duration))
    throw new WarnValidationError('Escalated duration exceeds the supported range.');
  return { ...step, ...(duration !== undefined ? { durationMinutes: duration } : {}) };
}

function normalizeInput(input: WarnInput): WarnInput {
  const playerId = normalizePlayFabId(input.playerId);
  if (!input.serverId.trim() || !input.playerName.trim() || !input.admin.name.trim()) {
    throw new WarnValidationError('Server, player and admin names are required.');
  }
  if (
    (input.admin.source === 'discord' && !isValidDiscordId(input.admin.discordId ?? '')) ||
    (['ingame', 'console'].includes(input.admin.source) &&
      !isValidPlayFabId(input.admin.playFabId ?? ''))
  ) {
    throw new WarnValidationError('Admin identity is invalid.');
  }
  if (input.reason !== undefined && input.reason.length > 500)
    throw new WarnValidationError('Reason must be at most 500 characters.');
  return { ...input, playerId, playerName: input.playerName.trim(), reason: input.reason?.trim() };
}

/** One bot instance serializes mutations per player; different players remain independent. */
export class WarnService {
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly settings: WarnSettings;
  private readonly timeout: number;
  constructor(private readonly options: WarnServiceOptions) {
    validateSettings(options.settings);
    this.settings = structuredClone(options.settings);
    this.timeout = options.effectTimeoutMs ?? 30_000;
    if (!Number.isFinite(this.timeout) || this.timeout <= 0)
      throw new WarnValidationError('Invalid effect timeout.');
  }

  warn(input: WarnInput): Promise<WarnResult> {
    return this.run('warn', input);
  }
  unwarn(input: WarnInput): Promise<WarnResult> {
    return this.run('unwarn', input);
  }
  reset(input: WarnInput): Promise<WarnResult> {
    return this.run('resetwarnings', input);
  }

  /** Drain command mutations and their audit/report work before closing shared dependencies. */
  async flush(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending.values()]);
  }

  private run(operation: WarnOperation, raw: WarnInput): Promise<WarnResult> {
    const input = normalizeInput(raw);
    const previous = this.pending.get(input.playerId) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(() => this.mutate(operation, input));
    this.pending.set(input.playerId, task);
    void task
      .finally(() => {
        if (this.pending.get(input.playerId) === task) this.pending.delete(input.playerId);
      })
      .catch(() => undefined);
    return task;
  }

  private async mutate(operation: WarnOperation, input: WarnInput): Promise<WarnResult> {
    const now = this.options.now?.() ?? new Date();
    const expiresAt = new Date(now.getTime() + this.settings.resetAfterDays * DAY_MS);
    if (!Number.isFinite(now.getTime()) || !Number.isFinite(expiresAt.getTime()))
      throw new WarnValidationError('Invalid warning date.');
    const previousCount = await this.options.store.countActive(input.playerId, now);
    const eventId = randomUUID();
    let action: WarnAction | undefined;
    let count = previousCount;
    if (operation === 'warn') {
      const step = selectWarnStep(this.settings, previousCount + 1);
      if (step) {
        const maximum = Math.max(...this.settings.thresholds.map((entry) => entry.at));
        const values: Record<string, string> = {
          name: input.playerName,
          currentWarns: String(previousCount + 1),
          maxWarns: String(maximum),
          reason: input.reason ?? 'No reason given',
        };
        const message = (
          step.message ?? `${input.playerName} has ${previousCount + 1} warning(s).`
        ).replace(
          /\{(name|currentWarns|maxWarns|reason)\}/g,
          (_match, key: string) => values[key]!,
        );
        action = {
          ...input,
          eventId,
          action: step.action,
          durationMinutes: step.durationMinutes,
          message,
          count: previousCount + 1,
        };
      }
      await this.options.store.add({
        playFabId: input.playerId,
        playerName: input.playerName,
        serverId: input.serverId,
        admin: input.admin,
        reason: input.reason,
        count: 1,
        legacy: false,
        createdAt: now,
        expiresAt,
      });
      count = previousCount + 1;
    } else if (operation === 'unwarn') {
      if (await this.options.store.removeOne(input.playerId, now))
        count = Math.max(0, previousCount - 1);
    } else {
      await this.options.store.reset(input.playerId);
      count = 0;
    }
    const result: WarnResult = {
      operation,
      previousCount,
      count,
    };
    if (operation === 'warn') result.reachedCount = result.count;
    if (action) {
      result.action = action;
      try {
        result.actionResult = await bounded(this.options.execute(action), this.timeout);
      } catch {
        result.actionResult = {
          success: false,
          detail: 'Escalation failed or timed out; the warning remains recorded.',
        };
      }
      const maximum = Math.max(...this.settings.thresholds.map((entry) => entry.at));
      if (
        (result.actionResult.success || (result.actionResult.applied?.length ?? 0) > 0) &&
        !this.settings.infiniteDurationScaling &&
        result.count % maximum === 0
      ) {
        try {
          await this.options.store.reset(input.playerId);
          result.count = 0;
        } catch {
          result.resetFailed = true;
        }
      }
    }
    if (this.options.report) {
      try {
        await bounded(this.options.report({ ...input, eventId, date: now, result }), this.timeout);
      } catch {
        result.reportFailed = true;
      }
    }
    return result;
  }
}

export function formatWarnResult(result: WarnResult): string {
  let text =
    result.operation === 'warn'
      ? `Warning recorded. Warnings: ${result.reachedCount}.`
      : result.operation === 'unwarn'
        ? result.previousCount > result.count
          ? `Warning removed. Warnings: ${result.count}.`
          : 'No active warnings to remove.'
        : `Warnings reset. Previous warnings: ${result.previousCount}.`;
  if (result.action) {
    text += ` Escalation: ${result.action.action}${
      result.action.durationMinutes !== undefined
        ? result.action.durationMinutes === 0
          ? ' (permanent)'
          : ` (${result.action.durationMinutes} minutes)`
        : ''
    }.`;
    if ((result.actionResult?.applied?.length ?? 0) > 0 && !result.actionResult?.success)
      text += ' Escalation partially applied.';
    else if (!result.actionResult?.success)
      text += ' Escalation failed; the warning remains recorded.';
    if (result.actionResult?.detail) text += ` ${result.actionResult.detail}`;
    if (result.resetFailed)
      text +=
        ' The action was applied, but the warning cycle reset failed. Check the count before warning again.';
    else if (result.count === 0) text += ' Warning cycle reset.';
  }
  if (result.reportFailed) text += ' The warning change was saved, but its audit report failed.';
  return text;
}
