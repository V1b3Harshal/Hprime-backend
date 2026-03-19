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

    // Security
    CORS_ORIGIN: z.string().default('*'),
    INTERNAL_API_KEY: z.string().min(1),
    PROVIDERS_SERVICE_URL: z.string().url().default('http://localhost:3001'),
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
