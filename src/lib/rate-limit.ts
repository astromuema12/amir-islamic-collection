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
   * When true, a Redis outage denies the request instead of allowing it.
   * Sensitive endpoints (auth, checkout, uploads) opt into this so an attacker
   * cannot disable rate limiting by making Redis fail.
   */
  failClosed?: boolean;
};

// If Redis is simply not configured (local dev / preview), allow the request
// and warn once rather than locking everyone out of the app. A genuine outage
// against a configured Redis is handled per-call via `failClosed`.
let warnedUnconfigured = false;

async function safeLimit(
  limiter: Ratelimit | null,
  key: string,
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

  try {
    const result = await limiter.limit(key);
    return {
      success: result.success,
      remaining: result.remaining,
      resetAt: result.reset,
    };
  } catch (error) {
    console.error(
      "[rate-limit] Redis unavailable:",
      error instanceof Error ? error.message : error,
    );
    if (options?.failClosed) {
      return { success: false, remaining: 0, resetAt: Date.now() + 60_000 };
    }
    return { success: true, remaining: Infinity, resetAt: Date.now() };
  }
}

export async function rateLimit(
  key: string,
  limit: number,
  windowMs: number,
  options?: LimitOptions,
): Promise<RateLimitResult> {
  return safeLimit(getLimiter("default", limit, windowMs), key, options);
}

export const apiLimiter = {
  async limit(key: string): Promise<RateLimitResult> {
    return safeLimit(getLimiter("api", 30, 60_000), key, { failClosed: true });
  },
};

export const authLimiter = {
  async limit(key: string): Promise<RateLimitResult> {
    return safeLimit(getLimiter("auth", 5, 60_000), key, { failClosed: true });
  },
};

export const checkoutLimiter = {
  async limit(key: string): Promise<RateLimitResult> {
    return safeLimit(getLimiter("checkout", 10, 60_000), key, { failClosed: true });
  },
};
