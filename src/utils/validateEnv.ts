import { z } from 'zod';
import { logger } from './logger';

const envSchema = z.object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.string().default('3000'),

    // Supabase
    SUPABASE_URL: z.string().url(),
    SUPABASE_PUBLISHABLE_KEY: z.string().min(1),
    SUPABASE_SECRET_KEY: z.string().min(1),

    // Redis (Upstash)
    UPSTASH_REDIS_REST_URL: z.string().url(),
    UPSTASH_REDIS_REST_TOKEN: z.string().min(1),

    // Analytics
    POSTHOG_API_KEY: z.string().min(1),
    POSTHOG_HOST: z.string().default('https://app.posthog.com'),

    // ImageKit
    IMAGEKIT_PUBLIC_KEY: z.string().optional(),
    IMAGEKIT_PRIVATE_KEY: z.string().optional(),
    IMAGEKIT_URL_ENDPOINT: z.string().optional(),

    // Workers
    CONTENT_WORKER_URL: z.string().url().optional(),
    SEARCH_WORKER_URL: z.string().url().optional(),
    BEHAVIORAL_ENGINE_URL: z.string().url().optional(),
    CONTENT_BUILDER_URL: z.string().url().optional(),
});

export const validateEnv = () => {
    try {
        const env = envSchema.parse(process.env);
        logger.info('Environment variables validated successfully');
        return env;
    } catch (error) {
        if (error instanceof z.ZodError) {
            const missingVars = error.issues.map(err => `${err.path.join('.')}: ${err.message}`).join('\n');
            console.error(`Environment validation failed:\n${missingVars}`);
            logger.error(`Environment validation failed:\n${missingVars}`);
            throw new Error('Environment validation failed');
        }
        throw error;
    }
};
