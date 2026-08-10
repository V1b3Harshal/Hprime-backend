import { FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'crypto';
import { logger } from '../utils/logger';
import { getRedisClient } from '../config/redis';

const HMAC_SECRET = process.env.HPRIME_HMAC_SECRET || "hp_v2_secure_token_salt_99";
const EMPTY_BODY_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const TIME_WINDOW_MS = 60 * 1000; // 60-second allowed timestamp skew window
const MAX_NONCE_CACHE_SIZE = 50000; // In-memory fallback LRU size cap

// Fallback in-memory anti-replay cache for environments without Redis
const seenNoncesMemory = new Map<string, number>();

setInterval(() => {
    const now = Date.now();
    for (const [nonce, expiry] of seenNoncesMemory.entries()) {
        if (now > expiry) {
            seenNoncesMemory.delete(nonce);
        }
    }
}, 30 * 1000);

/**
 * Canonicalize URL path and sort query parameters deterministically
 * Preserves repeated query parameters and sorts keys alphabetically
 */
function canonicalizeUrl(urlPath: string): string {
    const parts = urlPath.split('?');
    const path = parts[0];
    if (parts.length < 2 || !parts[1]) return path;

    const params = new URLSearchParams(parts[1]);
    const sortedParams = Array.from(params.entries())
        .sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');

    return sortedParams ? `${path}?${sortedParams}` : path;
}

/**
 * Deterministic JSON stringification with sorted keys (arrays preserve explicit index order)
 */
function canonicalizeBody(bodyData?: unknown): string {
    if (bodyData === undefined || bodyData === null) return '';
    if (typeof bodyData === 'string') return bodyData;

    try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const sortKeys = (obj: any): any => {
            if (obj === null || typeof obj !== 'object') return obj;
            if (Array.isArray(obj)) return obj.map(sortKeys); // Preserve explicit array element order
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return Object.keys(obj).sort().reduce((acc: any, key: string) => {
                acc[key] = sortKeys(obj[key]);
                return acc;
            }, {});
        };
        return JSON.stringify(sortKeys(bodyData));
    } catch {
        return JSON.stringify(bodyData);
    }
}

/**
 * Distributed Nonce Verification (Redis Atomic SET-NX with 60s TTL or In-Memory Fallback)
 */
async function isNonceReplayed(nonce: string): Promise<boolean> {
    try {
        if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
            const redis = getRedisClient();
            // NX = Set if Not Exists, EX = 60s TTL
            const result = await redis.set(`nonce:${nonce}`, '1', { ex: 60, nx: true });
            // Upstash returns 'OK' when key is created, or null when key already exists (Replay Attack!)
            return result !== 'OK';
        }
    } catch (e) {
        logger.warn('[Security] Redis nonce check fallback to memory:', e);
    }

    // In-memory fallback
    if (seenNoncesMemory.has(nonce)) {
        return true;
    }
    if (seenNoncesMemory.size >= MAX_NONCE_CACHE_SIZE) {
        const oldestKey = seenNoncesMemory.keys().next().value;
        if (oldestKey) seenNoncesMemory.delete(oldestKey);
    }
    seenNoncesMemory.set(nonce, Date.now() + TIME_WINDOW_MS);
    return false;
}

/**
 * Constant-time string comparison to prevent timing side-channel attacks on secret tokens
 */
function safeCompareStrings(a?: string, b?: string): boolean {
    if (!a || !b) return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

export async function verifyRequestSecurity(request: FastifyRequest, reply: FastifyReply) {
    const internalKey = request.headers['x-internal-key'] as string;
    const expectedInternalKey = process.env.INTERNAL_API_KEY;
    const isInternalCall = safeCompareStrings(internalKey, expectedInternalKey);

    // In production, enforce Cloudflare origin verification to mitigate direct Render origin bypass attacks
    if (process.env.NODE_ENV === 'production' && !isInternalCall) {
        const cfRay = request.headers['cf-ray'];
        const cfConnectingIp = request.headers['cf-connecting-ip'];
        const cfOriginToken = request.headers['x-cf-origin-token'] as string;
        const expectedOriginSecret = process.env.CF_ORIGIN_SECRET;

        // 1. Defense-in-depth header presence check
        if (!cfRay || !cfConnectingIp) {
            logger.warn(`[Security] Direct origin bypass blocked (missing CF headers) for ${request.url} from IP: ${request.ip}`);
            return reply.code(403).send({
                statusCode: 403,
                error: 'Forbidden',
                code: 'DIRECT_ORIGIN_BYPASS_BLOCKED',
                message: 'Direct origin access is blocked. Requests must route through Cloudflare (https://api.hprime.xyz).'
            });
        }

        // 2. Constant-time cryptographic origin secret verification (when CF_ORIGIN_SECRET is configured)
        if (expectedOriginSecret && !safeCompareStrings(cfOriginToken, expectedOriginSecret)) {
            logger.warn(`[Security] Direct origin bypass blocked (invalid origin secret) for ${request.url} from IP: ${request.ip}`);
            return reply.code(403).send({
                statusCode: 403,
                error: 'Forbidden',
                code: 'INVALID_ORIGIN_SECRET',
                message: 'Origin secret verification failed. Direct origin access blocked.'
            });
        }
    }

    // Skip verification for internal health checks, OPTIONS preflight, or internal API key calls
    if (
        request.method === 'OPTIONS' ||
        request.url === '/health' ||
        request.url === '/api/health' ||
        request.headers['x-internal-key'] === process.env.INTERNAL_API_KEY
    ) {
        return;
    }

    const sig = request.headers['x-hp-sig'] as string;
    const timestampStr = request.headers['x-hp-t'] as string;
    const nonce = request.headers['x-hp-nonce'] as string;

    // In production, reject requests missing security headers
    if (!sig || !timestampStr || !nonce) {
        if (process.env.NODE_ENV === 'production') {
            logger.warn(`[Security] Rejected request to ${request.url} - Missing security headers`);
            return reply.code(403).send({
                statusCode: 403,
                error: 'Forbidden',
                code: 'MISSING_SECURITY_HEADERS',
                message: 'Invalid or missing security signature headers'
            });
        }
        return;
    }

    const timestamp = parseInt(timestampStr, 10);
    if (isNaN(timestamp)) {
        return reply.code(403).send({
            statusCode: 403,
            error: 'Forbidden',
            message: 'Invalid timestamp format'
        });
    }

    // 1. Timestamp Window Verification (±60s)
    const now = Date.now();
    const timeDiff = Math.abs(now - timestamp);
    if (timeDiff > TIME_WINDOW_MS) {
        logger.warn(`[Security] Rejected request to ${request.url} - Timestamp skew: ${timeDiff}ms`);
        return reply.code(403).send({
            statusCode: 403,
            error: 'Forbidden',
            code: 'CLOCK_SKEW_ERROR',
            serverTime: now,
            clientTime: timestamp,
            message: 'Request timestamp expired or out of allowed clock skew window'
        });
    }

    // 2. Distributed Anti-Replay Nonce Verification (Redis / Memory)
    const isReplayed = await isNonceReplayed(nonce);
    if (isReplayed) {
        logger.warn(`[Security] Rejected replayed request to ${request.url} - Duplicate nonce: ${nonce}`);
        return reply.code(403).send({
            statusCode: 403,
            error: 'Forbidden',
            code: 'REPLAY_ATTACK_DETECTED',
            message: 'Replay attack detected: Nonce has already been processed'
        });
    }

    // 3. Deterministic Body Hashing & Canonicalization
    let bodyHash = EMPTY_BODY_HASH;
    if (request.body && request.method.toUpperCase() !== 'GET') {
        const bodyStr = canonicalizeBody(request.body);
        if (bodyStr.length > 0) {
            bodyHash = crypto.createHash('sha256').update(bodyStr).digest('hex');
        }
    }

    const canonicalPath = canonicalizeUrl(request.url);
    const canonicalString = `${request.method.toUpperCase()}\n${canonicalPath}\n${timestamp}\n${nonce}\n${bodyHash}`;

    // 4. HMAC Signature Computation & Constant-Time Verification
    const computedHmac = crypto.createHmac('sha256', HMAC_SECRET).update(canonicalString).digest('hex');
    const syncFallbackHmac = computeSyncFallback(canonicalString, HMAC_SECRET);

    const isValid = safeCompare(sig, computedHmac) || safeCompare(sig, syncFallbackHmac);

    if (!isValid && process.env.NODE_ENV === 'production') {
        logger.warn(`[Security] Rejected request to ${request.url} - Invalid HMAC signature`);
        return reply.code(403).send({
            statusCode: 403,
            error: 'Forbidden',
            code: 'SIGNATURE_VERIFICATION_FAILED',
            message: 'Request signature integrity verification failed'
        });
    }
}

function computeSyncFallback(canonicalStr: string, secret: string): string {
    const raw = `${canonicalStr}:${secret}`;
    let hash = 0x811c9dc5;
    for (let i = 0; i < raw.length; i++) {
        hash ^= raw.charCodeAt(i);
        hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    }
    const hex1 = (hash >>> 0).toString(16).padStart(8, '0');
    let hash2 = 0x55555555;
    for (let i = 0; i < raw.length; i++) {
        hash2 = (hash2 << 5) - hash2 + raw.charCodeAt(i);
        hash2 |= 0;
    }
    const hex2 = (hash2 >>> 0).toString(16).padStart(8, '0');
    return (hex1 + hex2 + hex1 + hex2).substring(0, 64);
}

function safeCompare(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
    } catch {
        let diff = 0;
        for (let i = 0; i < a.length; i++) {
            diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
        }
        return diff === 0;
    }
}
