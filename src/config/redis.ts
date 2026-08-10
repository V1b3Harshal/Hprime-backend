import { Redis } from '@upstash/redis';
import { logger } from '../utils/logger';

let redisClient: Redis | null = null;

export const getRedisClient = (): Redis => {
    if (!redisClient) {
        const url = process.env.UPSTASH_REDIS_REST_URL;
        const token = process.env.UPSTASH_REDIS_REST_TOKEN;

        if (!url || !token) {
            throw new Error('[Redis] Missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN in environment configuration');
        }

        redisClient = new Redis({ url, token });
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
