import { FastifyPluginAsync } from 'fastify';
import { getSupabase } from '../config/supabase';
import { ResponseHandler } from '../utils/responseHandler';
import { logger } from '../utils/logger';
import { loginSessionService } from '../services/loginSessionService';

const authRoutes: FastifyPluginAsync = async (fastify) => {
  const supabase = getSupabase();

  // Single-Session Revocation / Logout Endpoint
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

      // Revoke all sessions in database for clean 1-click logout
      await loginSessionService.revokeAllSessions(user.id);

      logger.info(`User ${user.email} logged out via API`);

      return ResponseHandler.success(reply, { message: 'Logged out successfully' });

    } catch (error) {
      logger.error('Logout error:', error);
      return ResponseHandler.success(reply, { message: 'Logged out' });
    }
  });
};

export default authRoutes;