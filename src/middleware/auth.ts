import { FastifyReply, FastifyRequest } from 'fastify';
import { getSupabase } from '../config/supabase';
import { logger } from '../utils/logger';
import { loginSessionService } from '../services/loginSessionService';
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

        // Check if session is still active in our local tracking
        const isSessionActive = await loginSessionService.isSessionValid(tokenHash);
        if (!isSessionActive) {
            logger.warn(`Revoked session access attempt: ${user.id} (${user.email})`);
            return reply.code(401).send({
                statusCode: 401,
                error: 'Unauthorized',
                message: 'Session revoked. Please log in again.'
            });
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

                    // Check admin policy for device mismatch
                    const { data: mismatchSetting } = await supabase
                        .from('system_settings')
                        .select('value')
                        .eq('key', 'device_mismatch_mode')
                        .single();

                    if (mismatchSetting?.value === 'hard') {
                        logger.warn(`Hard-blocking device mismatch for user: ${user.id}`);
                        return reply.code(403).send({
                            statusCode: 403,
                            error: 'Forbidden',
                            message: 'Session rejected: device fingerprint mismatch',
                            code: 'DEVICE_MISMATCH'
                        });
                    }
                }
            } catch { /* ignore non-critical errors so we don't lock out users on DB failure */ }
        }

        // Fire-and-forget: don't block the request for IP intel
        ipIntelService.getIpIntel(ip as string).then(intel => {
            loginSessionService.trackSession(user.id, tokenHash, userAgent, ip as string, fingerprintHash, intel as unknown as Record<string, unknown>);
        }).catch(() => {
            // Fallback: track without intel
            loginSessionService.trackSession(user.id, tokenHash, userAgent, ip as string, fingerprintHash);
        });

        // Store session identifier for later revoke actions
        ((req as unknown) as Record<string, string>).sessionId = tokenHash;

        // 2. [CRITICAL] Check Email Verification
        // STRICT MODE: User MUST have verified their email
        if (!user.email_confirmed_at) {
            logger.warn(`Unverified email access attempt by user: ${user.id} (${user.email})`);
            return reply.code(403).send({
                statusCode: 403,
                error: 'Forbidden',
                message: 'Email not verified. Please check your inbox for the verification link.',
                code: 'EMAIL_NOT_VERIFIED'
            });
        }

        // 3. [CRITICAL] Check if user is banned
        // AND Check for Maintenance Mode
        const { data: profile } = await supabase
            .from('user_profiles')
            .select('banned, ban_reason')
            .eq('user_id', user.id)
            .single();

        if (profile?.banned) {
            logger.warn(`Banned user access attempt: ${user.id} (${user.email})`);
            return reply.code(403).send({
                statusCode: 403,
                error: 'Forbidden',
                message: profile.ban_reason || 'Your account has been banned.',
                code: 'ACCOUNT_BANNED'
            });
        }

        // Check Maintenance Mode
        // We do this AFTER ban check to ensure banned users are always rejected first
        try {
            const { data: maintenanceSetting } = await supabase
                .from('system_settings')
                .select('value')
                .eq('key', 'maintenance_mode')
                .single();

            if (maintenanceSetting?.value?.enabled) {
                // Check if user is admin
                const role = user.user_metadata?.role || user.app_metadata?.role;
                if (role !== 'admin') {
                    logger.warn(`Maintenance mode rejection for user: ${user.id}`);
                    return reply.code(503).send({
                        statusCode: 503,
                        error: 'Service Unavailable',
                        message: maintenanceSetting.value.message || 'System is under maintenance',
                        code: 'MAINTENANCE_MODE'
                    });
                }
            }
        } catch (maintError) {
            // Fail open or closed? detailed logs but allow pass to avoid total lockout if DB glitch
            logger.error('Failed to check maintenance mode in auth middleware', maintError);
        }

        // 4. Attach user to request for use in routes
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
