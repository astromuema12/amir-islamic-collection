import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";

function createRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || url.includes("placeholder") || token.includes("placeholder")) {
    return null;
  }
  try {
    return new Redis({ url, token });
  } catch {
    return null;
  }
}

const redis = createRedis();

function msToDuration(ms: number): `${number} s` | `${number} m` | `${number} h` | `${number} d` {
  if (ms < 60_000) return `${Math.ceil(ms / 1000)} s`;
  if (ms < 3_600_000) return `${Math.ceil(ms / 60_000)} m`;
  if (ms < 86_400_000) return `${Math.ceil(ms / 3_600_000)} h`;
  return `${Math.ceil(ms / 86_400_000)} d`;
}

const limiterCache = new Map<string, Ratelimit>();

function getLimiter(prefix: string, limit: number, windowMs: number): Ratelimit | null {
  if (!redis) {
    return null;
  }
  const cacheKey = `${prefix}:${limit}:${windowMs}`;
  let instance = limiterCache.get(cacheKey);
  if (!instance) {
    instance = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(limit, msToDuration(windowMs)),
      prefix: `rl:${prefix}`,
      ephemeralCache: new Map(),
      // Do not let a hanging Redis call stall login/checkout for several
      // seconds. On timeout we fall back to the in-memory limiter below.
      timeout: 1500,
    });
    limiterCache.set(cacheKey, instance);
  }
  return instance;
}

export type RateLimitResult = {
  success: boolean;
  remaining: number;
  resetAt: number;
};

type LimitOptions = {
  /**
   * Marks an endpoint as security-sensitive. Outages never allow unlimited
   * traffic: when Redis is configured but unreachable, the request falls back
   * to the per-instance in-memory limiter instead of being denied outright.
   * Denying would let a Redis outage lock every user out of login/checkout.
   */
  failClosed?: boolean;
};

// ---------------------------------------------------------------------------
// In-memory fallback
//
// Used when Redis is configured but the REST API cannot be reached (deleted
// database, network failure, bad credentials). Limits are enforced per
// serverless instance rather than globally, which is weaker than Redis but
// keeps the app usable during an outage.
// ---------------------------------------------------------------------------
type LocalBucket = { count: number; resetAt: number };

const LOCAL_BUCKETS_MAX = 10_000;
const localBuckets = new Map<string, LocalBucket>();

function pruneLocalBuckets(now: number) {
  for (const [key, bucket] of localBuckets) {
    if (bucket.resetAt <= now) localBuckets.delete(key);
  }
  if (localBuckets.size >= LOCAL_BUCKETS_MAX) {
    const overflow = localBuckets.size - LOCAL_BUCKETS_MAX + 1;
    let removed = 0;
    for (const key of localBuckets.keys()) {
      localBuckets.delete(key);
      if (++removed >= overflow) break;
    }
  }
}

function localLimit(key: string, limit: number, windowMs: number): RateLimitResult {
  const now = Date.now();

  if (localBuckets.size >= 1_000) {
    pruneLocalBuckets(now);
  }

  const existing = localBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    const resetAt = now + windowMs;
    localBuckets.set(key, { count: 1, resetAt });
    return { success: true, remaining: Math.max(0, limit - 1), resetAt };
  }

  if (existing.count >= limit) {
    return { success: false, remaining: 0, resetAt: existing.resetAt };
  }

  existing.count += 1;
  return {
    success: true,
    remaining: Math.max(0, limit - existing.count),
    resetAt: existing.resetAt,
  };
}

// If Redis is simply not configured (local dev / preview), allow the request
// and warn once rather than locking everyone out of the app.
let warnedUnconfigured = false;
let lastOutageLog = 0;
// Short circuit breaker so a dead Redis endpoint doesn't add latency to every
// request. After a failure we skip Redis for a cooldown window and rely on the
// in-memory fallback; the next request after cooldown probes Redis again.
let redisDownUntil = 0;
const REDIS_RETRY_COOLDOWN_MS = 30_000;

async function safeLimit(
  limiter: Ratelimit | null,
  key: string,
  limit: number,
  windowMs: number,
  options?: LimitOptions,
): Promise<RateLimitResult> {
  if (!limiter) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.warn(
        "[rate-limit] Upstash Redis is not configured — rate limiting is disabled.",
      );
    }
    return { success: true, remaining: Infinity, resetAt: Date.now() };
  }

  const now = Date.now();
  if (now < redisDownUntil) {
    return localLimit(`${key}:${limit}:${windowMs}`, limit, windowMs);
  }

  try {
    const result = await limiter.limit(key);
    redisDownUntil = 0;
    return {
      success: result.success,
      remaining: result.remaining,
      resetAt: result.reset,
    };
  } catch (error) {
    const errNow = Date.now();
    redisDownUntil = errNow + REDIS_RETRY_COOLDOWN_MS;
    if (errNow - lastOutageLog > 60_000) {
      lastOutageLog = errNow;
      console.error(
        `[rate-limit] Redis unavailable${options?.failClosed ? " (sensitive endpoint)" : ""}; using in-memory fallback:`,
        error instanceof Error ? error.message : error,
      );
    }
    return localLimit(`${key}:${limit}:${windowMs}`, limit, windowMs);
  }
}

export async function rateLimit(
  key: string,
  limit: number,
  windowMs: number,
  options?: LimitOptions,
): Promise<RateLimitResult> {
  return safeLimit(
    getLimiter("default", limit, windowMs),
    key,
    limit,
    windowMs,
    options,
  );
}

export const apiLimiter = {
  async limit(key: string): Promise<RateLimitResult> {
    return safeLimit(
      getLimiter("api", 30, 60_000),
      key,
      30,
      60_000,
      { failClosed: true },
    );
  },
};

export const authLimiter = {
  async limit(key: string): Promise<RateLimitResult> {
    return safeLimit(
      getLimiter("auth", 5, 60_000),
      key,
      5,
      60_000,
      { failClosed: true },
    );
  },
};

export const checkoutLimiter = {
  async limit(key: string): Promise<RateLimitResult> {
    return safeLimit(
      getLimiter("checkout", 10, 60_000),
      key,
      10,
      60_000,
      { failClosed: true },
    );
  },
};
