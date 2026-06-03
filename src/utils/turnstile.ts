import { logger } from './logger';

export async function verifyTurnstile(token: string | undefined, origin?: string): Promise<boolean> {
    let secretKey = process.env.CF_TURNSTILE_SECRET_KEY;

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

    // Automatically use Cloudflare dummy secret key for testing tokens in non-production environments
    // or if the request came from a localhost/127.0.0.1 development origin
    const isDummyToken = token.toLowerCase().includes('dummy') || 
                         token.startsWith('1x00000000') || 
                         token.startsWith('2x00000000') || 
                         token.startsWith('3x00000000');

    const isLocalhostOrigin = origin && (
        origin.startsWith('http://localhost') || 
        origin.startsWith('http://127.0.0.1')
    );

    if (isDummyToken && (process.env.NODE_ENV !== 'production' || isLocalhostOrigin)) {
        logger.info(`Dummy Turnstile token detected (env: ${process.env.NODE_ENV}, origin: ${origin}). Using official dummy secret key.`);
        secretKey = '1x0000000000000000000000000000000AA';
    }

    try {
        const url = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
        const formData = new URLSearchParams();
        formData.append('secret', secretKey);
        formData.append('response', token);
        // Optional: you can pass the remoteip or idempotency_key if desired.

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000); // Fail fast in 5 seconds

        const result = await fetch(url, {
            body: formData,
            method: 'POST',
            signal: controller.signal
        });
        clearTimeout(timeout);

        const outcome = await result.json();
        if (!outcome.success) {
            logger.warn(`Turnstile verification rejected for token (first 10 chars): ${token.substring(0, 10)}... Error codes: ${JSON.stringify(outcome['error-codes'] || [])} Full outcome: ${JSON.stringify(outcome)}`);
        }
        return !!outcome.success;
    } catch (err) {
        logger.error('Turnstile verification failed (Network/Timeout):', err);
        return false;
    }
}

