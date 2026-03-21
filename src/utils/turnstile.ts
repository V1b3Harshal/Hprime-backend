import { logger } from './logger';

export async function verifyTurnstile(token: string | undefined): Promise<boolean> {
    const secretKey = process.env.CF_TURNSTILE_SECRET_KEY;

    // If no secret key is configured, bypass verification (useful for local dev without keys)
    if (!secretKey) {
        if (process.env.NODE_ENV !== 'production') {
            logger.warn('Turnstile bypassed: CF_TURNSTILE_SECRET_KEY not set.');
        }
        return true;
    }

    if (!token) {
        return false;
    }

    try {
        const url = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
        const formData = new URLSearchParams();
        formData.append('secret', secretKey);
        formData.append('response', token);

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000); // Fail fast in 5 seconds

        const result = await fetch(url, {
            body: formData,
            method: 'POST',
            signal: controller.signal
        });
        clearTimeout(timeout);

        const outcome = await result.json();
        return !!outcome.success;
    } catch (err) {
        logger.error('Turnstile verification failed:', err);
        return false;
    }
}
