// Upstash-compatible Rate Limit configuration
import { getRedisClient } from "./redis";
import { logger } from "../utils/logger";

// Rate limit configurations
export const RATE_LIMIT_CONFIGS = {
  signup: { requests: 3, windowMs: 60 * 60 * 1000, description: "Signup attempts" },
  api: { requests: 100, windowMs: 60 * 1000, description: "General API requests" },
} as const;

// Simple Upstash-compatible rate limiting
export async function checkRateLimit(
  operation: keyof typeof RATE_LIMIT_CONFIGS,
  identifier: string
): Promise<{ success: boolean; limit: number; remaining: number; reset: Date }> {
  try {
    const redis = getRedisClient();
    const config = RATE_LIMIT_CONFIGS[operation];
    const now = Date.now();

    // Use individual keys for Upstash compatibility
    const countKey = `ratelimit:${operation}:${identifier}:count`;
    const expiryKey = `ratelimit:${operation}:${identifier}:expiry`;

    try {
      // Get current count and expiry
      const countResult = await redis.get(countKey) as string | null;
      const expiryResult = await redis.get(expiryKey) as string | null;

      const currentCount = parseInt(countResult || '0');
      const expiryTime = parseInt(expiryResult || '0');

      // Check if window has expired
      if (now > expiryTime || expiryTime === 0) {
        // Window expired, reset counter
        const newExpiry = now + config.windowMs;
        await redis.set(countKey, '1', { ex: Math.ceil(config.windowMs / 1000) });
        await redis.set(expiryKey, newExpiry.toString(), { ex: Math.ceil(config.windowMs / 1000) });

        return {
          success: true,
          limit: config.requests,
          remaining: config.requests - 1,
          reset: new Date(newExpiry)
        };
      }

      if (currentCount >= config.requests) {
        return {
          success: false,
          limit: config.requests,
          remaining: 0,
          reset: new Date(expiryTime)
        };
      }

      // Increment counter
      const newCount = currentCount + 1;
      await redis.set(countKey, newCount.toString(), { ex: Math.ceil((expiryTime - now) / 1000) });

      return {
        success: true,
        limit: config.requests,
        remaining: config.requests - newCount,
        reset: new Date(expiryTime)
      };
    } catch (redisError) {
      logger.warn(`Upstash Redis rate limiting failed for ${operation}:`, redisError);
      // Allow request on Redis error to avoid blocking legitimate users
      return {
        success: true,
        limit: config.requests,
        remaining: config.requests - 1,
        reset: new Date(Date.now() + config.windowMs),
      };
    }
  } catch (error) {
    logger.error('Rate limit check failed:', error);
    // Allow request on error to avoid blocking legitimate users
    const config = RATE_LIMIT_CONFIGS[operation];
    return {
      success: true,
      limit: config.requests,
      remaining: config.requests - 1,
      reset: new Date(Date.now() + config.windowMs)
    };
  }
}
