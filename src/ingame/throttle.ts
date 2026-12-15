/**
 * Simple per-key token bucket used for per-server `say` throttling and per-command rate limits.
 * Tokens refill lazily from an injectable clock so tests are deterministic.
 */

export const DEFAULT_BUCKET_BURST = 1;
export const DEFAULT_BUCKET_REFILL_INTERVAL_MS = 1000;

export interface TokenBucketOptions {
  /** Maximum tokens in the bucket (burst size). Default: 1. */
  burst?: number;
  /** Milliseconds required to refill one token. Default: 1000. */
  refillIntervalMs?: number;
  /** Clock function in milliseconds; injected for deterministic tests. Default: Date.now. */
  now?: () => number;
}

export interface ResolvedTokenBucketOptions {
  burst: number;
  refillIntervalMs: number;
  now: () => number;
}

export function resolveTokenBucketOptions(
  options: TokenBucketOptions = {},
): ResolvedTokenBucketOptions {
  const burst = options.burst ?? DEFAULT_BUCKET_BURST;
  const refillIntervalMs = options.refillIntervalMs ?? DEFAULT_BUCKET_REFILL_INTERVAL_MS;

  if (!Number.isInteger(burst) || burst < 1) {
    throw new RangeError('Token bucket burst must be a positive integer');
  }
  if (!Number.isFinite(refillIntervalMs) || refillIntervalMs <= 0) {
    throw new RangeError('Token bucket refillIntervalMs must be a positive number');
  }

  return {
    burst,
    refillIntervalMs,
    now: options.now ?? Date.now,
  };
}

export class TokenBucket {
  private readonly burst: number;
  private readonly refillIntervalMs: number;
  private readonly now: () => number;
  private tokens: number;
  private lastRefill: number;

  constructor(options: TokenBucketOptions = {}) {
    const resolved = resolveTokenBucketOptions(options);
    this.burst = resolved.burst;
    this.refillIntervalMs = resolved.refillIntervalMs;
    this.now = resolved.now;
    this.tokens = resolved.burst;
    this.lastRefill = resolved.now();
  }

  /** Consumes one token if available. Returns false when the bucket is empty. */
  tryConsume(): boolean {
    const now = this.now();
    if (now > this.lastRefill) {
      const refill = Math.floor((now - this.lastRefill) / this.refillIntervalMs);
      if (refill > 0) {
        this.tokens = Math.min(this.burst, this.tokens + refill);
        if (this.tokens >= this.burst) {
          this.lastRefill = now;
        } else {
          this.lastRefill += refill * this.refillIntervalMs;
        }
      }
    } else if (now < this.lastRefill) {
      // A backwards clock jump must not create tokens; resync to the new clock.
      this.lastRefill = now;
    }

    if (this.tokens < 1) {
      return false;
    }
    this.tokens -= 1;
    return true;
  }
}
