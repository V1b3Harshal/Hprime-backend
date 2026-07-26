import { FastifyPluginAsync } from 'fastify';
import crypto from 'crypto';
import { getSupabase } from '../config/supabase';
import { ResponseHandler } from '../utils/responseHandler';
import { logger } from '../utils/logger';
import { loginSessionService } from '../services/loginSessionService';

const authRoutes: FastifyPluginAsync = async (fastify) => {
  const supabase = getSupabase();

  // Single-Device / Single-Session Revocation Endpoint
  fastify.post('/logout', async (request, reply) => {
    try {
      const authHeader = request.headers.authorization;
      if (!authHeader) {
        return ResponseHandler.success(reply, { message: 'Logged out (No active session)' });
      }

      const token = authHeader.replace('Bearer ', '');

      if (!supabase) {
        return ResponseHandler.error(reply, 'Auth service unavailable', 503, 'SERVICE_UNAVAILABLE');
      }

      const { data: { user }, error } = await supabase.auth.getUser(token);

      if (error || !user) {
        return ResponseHandler.success(reply, { message: 'Logged out' });
      }

      // Hash the token to find the exact session in DB
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

      // Revoke ONLY the current calling device session
      await loginSessionService.revokeSessionByTokenHash(user.id, tokenHash);

      logger.info(`User ${user.email} logged out current device session via API`);

      return ResponseHandler.success(reply, { message: 'Logged out successfully' });

    } catch (error) {
      logger.error('Logout error:', error);
      return ResponseHandler.success(reply, { message: 'Logged out' });
    }
  });

  // Explicit All-Devices Revocation Endpoint
  fastify.post('/logout-all', async (request, reply) => {
    try {
      const authHeader = request.headers.authorization;
      if (!authHeader) {
        return ResponseHandler.error(reply, 'Missing authorization header', 401, 'UNAUTHORIZED');
      }

      const token = authHeader.replace('Bearer ', '');

      if (!supabase) {
        return ResponseHandler.error(reply, 'Auth service unavailable', 503, 'SERVICE_UNAVAILABLE');
      }

      const { data: { user }, error } = await supabase.auth.getUser(token);

      if (error || !user) {
        return ResponseHandler.error(reply, 'Invalid or expired session', 401, 'UNAUTHORIZED');
      }

      // Revoke ALL active sessions in database for this user
      await loginSessionService.revokeAllSessions(user.id);

      logger.info(`User ${user.email} logged out from ALL devices via API`);

      return ResponseHandler.success(reply, { message: 'Logged out from all devices successfully' });

    } catch (error) {
      logger.error('Logout-all error:', error);
      return ResponseHandler.error(reply, 'Failed to logout from all devices', 500, 'INTERNAL_SERVER_ERROR');
    }
  });
};

export default authRoutes;