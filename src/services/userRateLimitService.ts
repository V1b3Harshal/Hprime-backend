import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { getRedisClient } from '../config/redis';
import { logger } from '../utils/logger';

export type Duration = '1 s' | '1 m' | '1 h' | '1 d';

interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
}

class UserRateLimitService {
  private static instance: UserRateLimitService;
  private redisClient: Redis | null = null;
  // Cache limiters to avoid recreating them constantly
  private limiters: Map<string, Ratelimit> = new Map();
  // Ephemeral cache for free-tier protection (blocks invalid requests without hitting Redis)
  private ephemeralCache: Map<string, number> = new Map();

  private constructor() {
    this.redisClient = getRedisClient();
  }

  public static getInstance(): UserRateLimitService {
    if (!UserRateLimitService.instance) {
      UserRateLimitService.instance = new UserRateLimitService();
    }
    return UserRateLimitService.instance;
  }

  /**
   * Generic rate limit check using Upstash
   * @param identifier Unique identifier (User ID, IP, Email)
   * @param limit Max requests
   * @param window Time window (e.g., "1 m", "1 h")
   * @param prefix Key prefix for Redis (e.g., "auth:login", "global")
   */
  async checkLimit(
    identifier: string,
    limit: number,
    window: Duration,
    prefix: string = 'global'
  ): Promise<RateLimitResult> {
    try {
      // 1. Check Ephemeral Cache (Free Tier Shield)
      // If user is recently blocked locally, reject immediately without touching Redis
      const cacheKey = `${prefix}:${identifier}`;
      const blockedUntil = this.ephemeralCache.get(cacheKey);

      if (blockedUntil && Date.now() < blockedUntil) {
        return {
          success: false,
          limit,
          remaining: 0,
          reset: blockedUntil
        };
      }

      if (!this.redisClient) {
        // Fallback if Redis is down - Fail OPEN (allow traffic) to not break app
        // Or Fail CLOSED if security is critical. For now, allow with log.
        logger.warn('Redis unavailable for rate limiting, allowing request');
        return { success: true, limit, remaining: 1, reset: Date.now() };
      }

      // 2. Get or Create Limiter
      const limiterKey = `${prefix}:${limit}:${window}`;
      let ratelimit = this.limiters.get(limiterKey);

      if (!ratelimit) {
        ratelimit = new Ratelimit({
          redis: this.redisClient,
          limiter: Ratelimit.slidingWindow(limit, window),
          analytics: true, // Enable analytics for Upstash dashboard
          prefix: `@upstash/ratelimit:${prefix}`,
        });
        this.limiters.set(limiterKey, ratelimit);
      }

      // 3. Check Limit
      const { success, limit: l, remaining, reset } = await ratelimit.limit(identifier);

      // 4. Update Ephemeral Cache on Failure
      if (!success) {
        // Cache the block locally for a short time (e.g., 10 seconds or until reset)
        // This saves Redis tokens during a denial-of-service attack
        const localBlockDuration = Math.min(reset - Date.now(), 15000); // Max 15s local block
        if (localBlockDuration > 0) {
          this.ephemeralCache.set(cacheKey, Date.now() + localBlockDuration);
        }
      }

      return { success, limit: l, remaining, reset };

    } catch (error) {
      logger.error('Rate limit check failed:', error);
      // Fallback: Allow request
      return { success: true, limit, remaining: 1, reset: Date.now() };
    }
  }

  /**
   * Get stats for health check
   */
  async getGlobalStats() {
    return {
      activeLimiters: this.limiters.size,
      ephemeralBlocks: this.ephemeralCache.size
    };
  }

  // Alias for backward compatibility with app.ts (Global API Limit)
  async checkUserLimit(userId: string, _endpoint?: string): Promise<{
    allowed: boolean;
    remaining: number;
    resetTime: number;
    isBlocked: boolean;
    blockedUntil?: number | undefined
  }> {
    // Default global limit: 50 requests per 1 minute
    const result = await this.checkLimit(userId, 50, '1 m', 'api_global');

    return {
      allowed: result.success,
      remaining: result.remaining,
      resetTime: result.reset,
      isBlocked: !result.success,
      blockedUntil: !result.success ? result.reset : undefined
    };
  }
}

export const userRateLimitService = UserRateLimitService.getInstance();
export default userRateLimitService;