import type { Logger } from 'pino';
import {
  TokenBucket,
  resolveTokenBucketOptions,
  type ResolvedTokenBucketOptions,
  type TokenBucketOptions,
} from './throttle.js';

/** Default maximum length of a server-wide `say` message, in Unicode code points. */
export const DEFAULT_MAX_SAY_LENGTH = 200;

/** Default token bucket for server-wide `say`: short burst, then one message per second. */
export const DEFAULT_SAY_BURST = 3;
export const DEFAULT_SAY_REFILL_INTERVAL_MS = 1000;

// Match error prefixes, not words embedded in a successful acknowledgement or echoed chat.
const SAY_FAILURE_RESPONSE =
  /^(?:unknown\s+command|invalid\s+command|not\s+connected|not\s+authenticated|permission\s+denied|access\s+denied|error|failed|failure|unauthorized|forbidden)\b/i;

export interface SaySender {
  send(serverId: string, command: string): Promise<string>;
}

export interface ThrottledSayOptions extends TokenBucketOptions {
  /** Maximum message length before truncation. Default: 200 code points. */
  maxLength?: number;
  logger?: Logger;
}

export type SayFailureReason = 'empty' | 'throttled' | 'send_failed';

export interface SayResult {
  sent: boolean;
  /** Sanitized (and possibly truncated) message text. Empty when the input was blank. */
  message: string;
  /** Full RCON command when a send was attempted, e.g. `say hello`. */
  command?: string;
  reason?: SayFailureReason;
  error?: Error;
}

/**
 * Sanitizes a message for Mordhau `say`:
 * - strips NUL and replaces control characters/newlines with spaces (prevents RCON/chat injection),
 * - collapses whitespace and trims,
 * - truncates to `maxLength` Unicode code points, ending with `…` when shortened.
 */
export function sanitizeSayMessage(message: string, maxLength = DEFAULT_MAX_SAY_LENGTH): string {
  if (!Number.isInteger(maxLength) || maxLength < 1) {
    throw new RangeError('maxLength must be a positive integer');
  }

  const cleaned = message
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') {
    return '';
  }

  const codePoints = Array.from(cleaned);
  if (codePoints.length <= maxLength) {
    return cleaned;
  }
  if (maxLength === 1) {
    return '…';
  }
  return `${codePoints
    .slice(0, maxLength - 1)
    .join('')
    .trimEnd()}…`;
}

/**
 * Rate-limited, sanitized server-wide `say` helper.
 * Each server has its own token bucket so one server's traffic or failures never affect another.
 */
export class ThrottledSay {
  private readonly sender: SaySender;
  private readonly logger: Logger | undefined;
  private readonly maxLength: number;
  private readonly bucketOptions: ResolvedTokenBucketOptions;
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(sender: SaySender, options: ThrottledSayOptions = {}) {
    const maxLength = options.maxLength ?? DEFAULT_MAX_SAY_LENGTH;
    if (!Number.isInteger(maxLength) || maxLength < 1) {
      throw new RangeError('ThrottledSay maxLength must be a positive integer');
    }

    this.sender = sender;
    this.logger = options.logger;
    this.maxLength = maxLength;
    this.bucketOptions = resolveTokenBucketOptions({
      burst: options.burst ?? DEFAULT_SAY_BURST,
      refillIntervalMs: options.refillIntervalMs ?? DEFAULT_SAY_REFILL_INTERVAL_MS,
      now: options.now,
    });
  }

  /** Sends `say <sanitized>` unless the message is empty or the server's bucket is empty. */
  async say(serverId: string, message: string): Promise<SayResult> {
    const cleaned = sanitizeSayMessage(message, this.maxLength);
    if (cleaned === '') {
      return { sent: false, message: '', reason: 'empty' };
    }

    const bucket = this.getBucket(serverId);
    if (!bucket.tryConsume()) {
      return { sent: false, message: cleaned, reason: 'throttled' };
    }

    const command = `say ${cleaned}`;
    try {
      const response = await this.sender.send(serverId, command);
      const acknowledgement = response.replace(/\0+$/g, '').trim();
      if (SAY_FAILURE_RESPONSE.test(acknowledgement)) {
        throw new Error(`RCON rejected say: ${acknowledgement.slice(0, 300)}`);
      }
      return { sent: true, message: cleaned, command };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger?.error({ err: error, serverId }, 'Failed to send throttled say');
      return { sent: false, message: cleaned, command, reason: 'send_failed', error };
    }
  }

  private getBucket(serverId: string): TokenBucket {
    let bucket = this.buckets.get(serverId);
    if (!bucket) {
      bucket = new TokenBucket(this.bucketOptions);
      this.buckets.set(serverId, bucket);
    }
    return bucket;
  }
}
