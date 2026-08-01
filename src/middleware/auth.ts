import { FastifyReply, FastifyRequest } from 'fastify';
import { getSupabase, getSupabaseServiceClient } from '../config/supabase';
import { logger } from '../utils/logger';
import { loginSessionService } from '../services/loginSessionService';
import { deviceSessionService } from '../services/deviceSessionService';
import { ipIntelService } from '../services/ipIntelService';
import { securityService } from '../services/securityService';

export const authMiddleware = async (req: FastifyRequest, reply: FastifyReply) => {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
        return reply.code(401).send({
            statusCode: 401,
            error: 'Unauthorized',
            message: 'Missing authorization header'
        });
    }

    const token = authHeader.replace('Bearer ', '');
    const supabase = getSupabase();

    if (!supabase) {
        logger.error('Supabase client not initialized during auth check');
        return reply.code(503).send({
            statusCode: 503,
            error: 'Service Unavailable',
            message: 'Authentication service unavailable'
        });
    }

    try {
        // 1. Verify token and get User data
        // This calls Supabase Auth API to verify the token signature and expiration
        const { data: { user }, error } = await supabase.auth.getUser(token);

        if (error || !user) {
            logger.warn(`Invalid token provided: ${error?.message || 'No user found'}`);
            return reply.code(401).send({
                statusCode: 401,
                error: 'Unauthorized',
                message: 'Invalid or expired token'
            });
        }

        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const crypto = require('crypto');
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const userAgent = req.headers['user-agent'] || 'Unknown Browser';
        const ip = req.ip || req.headers['x-forwarded-for'] || '127.0.0.1';

        const deviceId = (req.headers['x-hp-device-id'] as string) || undefined;

        // Single Active Device Enforcement (1 Account = 1 Active Device at a time)
        if (deviceId) {
            const { isValid, activeDeviceName } = await deviceSessionService.validateDeviceSession(user.id, deviceId);
            if (!isValid) {
                logger.warn(`SESSION_DISPLACED: User ${user.id} (${user.email}) attempted request from displaced device ${deviceId}. Active: ${activeDeviceName}`);
                return reply.code(401).send({
                    statusCode: 401,
                    error: 'Unauthorized',
                    code: 'SESSION_DISPLACED',
                    activeDeviceName: activeDeviceName || 'Another Device',
                    message: `Your account was accessed on another device (${activeDeviceName || 'Another Device'}). Please sign in again to activate this device.`
                });
            }
        }

        const fingerprintHash = (req.headers['x-fingerprint'] as string) || undefined;

        // DEVICE BINDING: Compare live fingerprint against stored fingerprint for this session
        if (fingerprintHash) {
            try {
                const storedFP = await loginSessionService.getSessionFingerprint(tokenHash);
                if (storedFP && storedFP !== fingerprintHash) {
                    logger.warn(`DEVICE_MISMATCH: User ${user.id} (${user.email}) — stored=${storedFP.slice(0, 8)}... live=${fingerprintHash.slice(0, 8)}...`);
                    // Log the security event (still async fire-and-forget)
                    securityService.logUserSecurityEvent(
                        user.id,
                        'DEVICE_MISMATCH',
                        `Token used from different device. Expected ${storedFP.slice(0, 8)}..., got ${fingerprintHash.slice(0, 8)}...`,
                        'high'
                    ).catch(() => {});

                    // We only log the mismatch. We no longer perform a "hard block" here 
                    // to prevent locking out legitimate users who changed browsers or cleared cookies.
                }
            } catch { /* ignore non-critical errors so we don't lock out users on DB failure */ }
        }

        const platform = (req.headers['x-app-platform'] as string) || 'web';

        // Fire-and-forget: don't block the request for IP intel
        ipIntelService.getIpIntel(ip as string).then(intel => {
            loginSessionService.trackSession(user.id, tokenHash, userAgent, ip as string, fingerprintHash, intel as unknown as Record<string, unknown>, platform);
        }).catch(() => {
            // Fallback: track without intel
            loginSessionService.trackSession(user.id, tokenHash, userAgent, ip as string, fingerprintHash, undefined, platform);
        });

        // Store session identifier for later revoke actions
        ((req as unknown) as Record<string, string>).sessionId = tokenHash;

        // 2. [CRITICAL] Check Email Verification
        // Enforce only if explicitly required by environment
        if (process.env.REQUIRE_EMAIL_VERIFICATION === 'true' && !user.email_confirmed_at) {
            // Token might be stale. Check latest DB status using service client.
            const serviceClient = getSupabaseServiceClient();
            const { data: dbUser } = await serviceClient.auth.admin.getUserById(user.id);
            
            if (!dbUser?.user?.email_confirmed_at) {
                logger.warn(`Unverified email access attempt by user: ${user.id} (${user.email})`);
                return reply.code(403).send({
                    statusCode: 403,
                    error: 'Forbidden',
                    message: 'Email not verified. Please check your inbox for the verification link.',
                    code: 'EMAIL_NOT_VERIFIED'
                });
            }
        }

        // Note: Ban check and maintenance mode check are handled globally 
        // by the onRequest hook in app.ts. No need to duplicate them here.

        // 3. Attach user to request for use in routes
        ((req as unknown) as Record<string, unknown>).user = user;

    } catch (err) {
        logger.error('Unexpected error during authentication:', err);
        return reply.code(500).send({
            statusCode: 500,
            error: 'Internal Server Error',
            message: 'Authentication failed'
        });
    }
};
