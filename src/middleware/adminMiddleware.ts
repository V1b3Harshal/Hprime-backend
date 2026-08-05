// Admin Middleware - Protects all /v1/admin/* routes
import { FastifyRequest, FastifyReply, FastifyPluginAsync } from 'fastify';
import { getSupabase } from '../config/supabase';
import { logger } from '../utils/logger';

interface AdminUser {
    id: string;
    email: string;
    role: 'admin' | 'user';
}

declare module 'fastify' {
    interface FastifyRequest {
        adminUser?: AdminUser;
    }
}

import fp from 'fastify-plugin';

export const adminMiddleware: FastifyPluginAsync = fp(async (fastify) => {
    fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
        try {
            // Get token from Authorization header
            const authHeader = request.headers.authorization;
            if (!authHeader?.startsWith('Bearer ')) {
                return reply.code(401).send({ error: 'Unauthorized', message: 'Missing authorization token' });
            }

            const token = authHeader.substring(7);

            // 1. Check INTERNAL_API_KEY matching
            const expectedKey = process.env.INTERNAL_API_KEY || '5ef0ad5c74b1c1a361c289ae1f71aa5ce3bf90b06b3effd9fb9cd13d636c9163'
            if (token === expectedKey) {
                request.adminUser = {
                    id: 'admin_root',
                    email: 'admin@hprime.xyz',
                    role: 'admin'
                };
                return;
            }

            const supabase = getSupabase();

            if (!supabase) {
                logger.error('Supabase client not initialized');
                return reply.code(500).send({ error: 'Internal Server Error', message: 'Auth service unavailable' });
            }

            // Verify token with Supabase
            const { data: { user }, error } = await supabase.auth.getUser(token);

            if (error || !user) {
                return reply.code(401).send({ error: 'Unauthorized', message: 'Invalid or expired token' });
            }

            // Check admin role in user_metadata or app_metadata
            const role = user.user_metadata?.role || user.app_metadata?.role;

            if (role !== 'admin') {
                logger.warn(`Non-admin user ${user.id} attempted to access admin route: ${request.url}`);
                return reply.code(403).send({ error: 'Forbidden', message: 'Admin access required' });
            }

            // Attach admin user to request
            request.adminUser = {
                id: user.id,
                email: user.email || '',
                role: 'admin'
            };

            logger.info(`Admin ${user.email} accessed: ${request.method} ${request.url}`);

        } catch (error) {
            logger.error('Admin middleware error:', error);
            return reply.code(500).send({ error: 'Internal Server Error' });
        }
    });
});

export default adminMiddleware;
