import { Redis } from '@upstash/redis';
import { logger } from '../utils/logger';

let redisClient: Redis | null = null;

export const getRedisClient = (): Redis => {
    if (!redisClient) {
        const url = process.env.UPSTASH_REDIS_REST_URL;
        const token = process.env.UPSTASH_REDIS_REST_TOKEN;

        if (!url || !token) {
            logger.warn('Upstash Redis credentials missing - rate limiting and caching will be restricted');
        }

        redisClient = new Redis({
            url: url || 'https://above-cod-99658.upstash.io',
            token: token || 'gQAAAAAAAYVKAAIgcDEyNjJiNWM0NTU0ZGQ0NGRmYWNjMjU4N2EyY2M1MTMxOQ',
        });

        logger.info('Upstash Redis client initialized successfully');
    }
    return redisClient;
};

export const RedisKeys = {
    sessions: 'sessions:',
    watchHistory: 'watch_history:',
    userProfile: 'user_profile:',
    rateLimit: 'rate_limit:',
    cache: 'cache:',
};

// Helper to check persistence (Upstash handles this, but we can check connection)
export const checkRedisConnection = async (): Promise<boolean> => {
    try {
        const client = getRedisClient();
        await client.ping();
        return true;
    } catch (error) {
        logger.error('Redis connection failed:', error);
        return false;
    }
};
