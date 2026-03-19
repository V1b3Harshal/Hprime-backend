import { Redis } from '@upstash/redis';
import { logger } from '../utils/logger';

let redisClient: Redis | null = null;

export const getRedisClient = (): Redis => {
    if (!redisClient) {
        redisClient = new Redis({
            url: process.env.UPSTASH_REDIS_REST_URL!,
            token: process.env.UPSTASH_REDIS_REST_TOKEN!,
        });

        logger.info('Upstash Redis client initialized');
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
