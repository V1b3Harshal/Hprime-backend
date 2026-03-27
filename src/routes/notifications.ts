import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import { firebaseService } from '../services/firebaseService';
import { posthogService } from '../config/posthog';
import { createSafeErrorResponse, logErrorWithDetails } from '../utils/errorHandler';
import { logger } from '../utils/logger';
import { getFirebaseMessaging } from '../config/firebase';
import { authMiddleware } from '../middleware/auth';


const notificationsRoutes: FastifyPluginAsync = async (fastify) => {
  // Register user device for push notifications
  fastify.post('/register', {
    schema: {
      body: {
        type: 'object',
        required: ['token'],
        properties: {
          token: { type: 'string', maxLength: 255 },
          userId: { type: 'string', maxLength: 100 },
          platform: { type: 'string', enum: ['ios', 'android', 'web'] },
          topic: { type: 'string', maxLength: 100 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { token, userId, platform, topic } = request.body as any;

      if (!token) {
        return reply.code(400).send({ error: 'Token is required' });
      }

      // Store token in Supabase (Handled by user service usually)
      logger.info(`Registering device: ${token} for user ${userId || 'anonymous'} on ${platform || 'web'}`);

      try {
        if (topic) {
          const messaging = getFirebaseMessaging();
          await messaging.subscribeToTopic([token], topic);
          logger.info(`Subscribed token to topic: ${topic}`);
        }
      } catch (fbError: any) {
        logger.warn(`Firebase messaging subscription skipped: ${fbError.message}`);
        // Do not throw a 500. The token was received successfully, but Firebase isn't configured.
      }

      // Track registration in PostHog
      posthogService.track('device_registered', {
        userId,
        platform: platform || 'web',
        topic: topic || 'none',
        timestamp: new Date().toISOString()
      });

      reply.send({ success: true, message: 'Device registered successfully' });
    } catch (error) {
      logErrorWithDetails(error, { context: 'Notification registration' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Send test notification to user
  fastify.post('/test/:userId', {
    schema: {
      params: {
        type: 'object',
        required: ['userId'],
        properties: {
          userId: { type: 'string', maxLength: 100 }
        }
      },
      body: {
        type: 'object',
        required: ['tokens'],
        properties: {
          title: { type: 'string', maxLength: 200 },
          body: { type: 'string', maxLength: 500 },
          tokens: { type: 'array', items: { type: 'string' }, minItems: 1 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { userId } = request.params as { userId: string };
      const { title, body, tokens } = request.body as { title: string; body: string; tokens: string[] };

      if (!tokens || tokens.length === 0) {
        return reply.code(400).send({ error: 'Tokens are required for testing' });
      }

      const result = await firebaseService.sendNotificationToDevices(tokens, {
        title: title || 'Test Notification',
        body: body || 'This is a test notification from your movie streaming app!',
        data: { type: 'test', userId }
      });

      if (result.success) {
        return {
          success: true,
          message: 'Test notification sent successfully',
          id: result.id
        };
      } else {
        return reply.code(500).send({
          success: false,
          error: result.error || 'Failed to send notification'
        });
      }
    } catch (error) {
      logErrorWithDetails(error, { context: 'Send test notification' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Send new content notification
  fastify.post('/content-available', {
    schema: {
      body: {
        type: 'object',
        required: ['contentId', 'contentType', 'title'],
        properties: {
          contentId: { type: 'string', maxLength: 50 },
          contentType: { type: 'string', enum: ['movie', 'tv'] },
          title: { type: 'string', maxLength: 200 },
          description: { type: 'string', maxLength: 500 },
          posterUrl: { type: 'string', maxLength: 500 },
          targetUsers: { type: 'array', items: { type: 'string' } }
        }
      }
    }
  }, async (request, reply) => {
    try {
      const { contentId, contentType, title, description, posterUrl, targetUsers } = request.body as any;

      const notification: any = {
        title: `New ${contentType === 'tv' ? 'TV Series' : 'Movie'} Available!`,
        body: `${title} is now available to watch${description ? ': ' + description : '!'}`,
        data: {
          type: 'new_content',
          contentId,
          contentType,
          posterUrl: posterUrl || '',
          timestamp: new Date().toISOString()
        },
        imageUrl: posterUrl
      };

      let result;

      if (targetUsers && targetUsers.length > 0) {
        // Topic-based bulk send for simplicity in this version
        const promises = targetUsers.map((uid: string) =>
          firebaseService.sendNotificationToTopic(`user_${uid}`, notification)
        );
        await Promise.all(promises);
        result = { success: true, id: 'bulk-send' };
      } else {
        // Send to all users (topic)
        result = await firebaseService.sendNotificationToTopic('all_users', notification);
      }

      if (result.success) {
        posthogService.track('content_notification_sent', {
          contentId,
          contentType,
          title,
          targetUsersCount: targetUsers?.length || 'all',
          notificationId: result.id,
          timestamp: new Date().toISOString()
        });

        return {
          success: true,
          message: 'Content notification sent successfully',
          id: result.id,
          recipients: targetUsers?.length || 'all'
        };
      } else {
        return reply.code(500).send({
          success: false,
          error: result.error || 'Failed to send notification'
        });
      }
    } catch (error) {
      logErrorWithDetails(error, { context: 'Send content notification' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Get notification statistics
  fastify.get('/stats', async (_request, reply) => {
    try {
      const stats = firebaseService.getStatus();

      return {
        success: true,
        data: stats,
        timestamp: new Date().toISOString()
      };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get notification stats' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // ==========================================
  // PUBLIC: User-facing notifications/updates feed
  // No auth required — serves admin broadcasts for the /updates page
  // ==========================================
  fastify.get('/public', async (_request: FastifyRequest<{
    Querystring: { limit?: string; offset?: string }
  }>, reply) => {
    try {
      const { getSupabaseServiceClient: getAdmin } = await import('../config/supabase');
      const supabaseAdmin = getAdmin();
      const limit = Math.min(parseInt(_request.query.limit || '30'), 50);
      const offset = parseInt(_request.query.offset || '0');

      // Fetch SEND_NOTIFICATION audit entries (admin broadcasts to all_users only)
      const { data: logs, count, error } = await supabaseAdmin
          .from('admin_audit_log')
          .select('id, created_at, details, target_id', { count: 'exact' })
          .eq('action', 'SEND_NOTIFICATION')
          .eq('target_id', 'all_users')
          .order('created_at', { ascending: false })
          .range(offset, offset + limit - 1);

      if (error) throw error;

      // Sanitize: only expose title, body, type, and timestamp — no admin info
      const sanitized = (logs || []).map(log => ({
        id: log.id,
        title: log.details?.title || log.details?.message?.slice(0, 60) || 'Notification',
        body: log.details?.body || log.details?.message || '',
        type: log.details?.type || 'info',
        created_at: log.created_at
      }));

      return {
        success: true,
        data: sanitized,
        pagination: {
          total: count || 0,
          limit,
          offset
        }
      };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get unified notifications' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // ==========================================
  // PRIVATE: Unified feed (Public + User Specific)
  // Requires Authentication
  // ==========================================
  fastify.get('/me', async (request: FastifyRequest<{
    Querystring: { limit?: string; offset?: string }
  }>, reply) => {
    try {
      // Run auth inline to avoid websocket overload conflict
      await authMiddleware(request, reply);
      const { user } = request as any;
      if (!user?.id) return reply.code(401).send({ error: 'Unauthorized' });

      const { getSupabaseServiceClient: getAdmin } = await import('../config/supabase');
      const supabaseAdmin = getAdmin();
      const limit = Math.min(parseInt(request.query.limit || '20'), 50);
      const offset = parseInt(request.query.offset || '0');

      // Fetch unified feed: target_id = 'all_users' OR target_id = userId
      const { data: logs, count, error } = await supabaseAdmin
          .from('admin_audit_log')
          .select('id, created_at, details, target_id', { count: 'exact' })
          .eq('action', 'SEND_NOTIFICATION')
          .or(`target_id.eq.all_users,target_id.eq.${user.id}`)
          .order('created_at', { ascending: false })
          .range(offset, offset + limit - 1);

      if (error) throw error;

      const sanitized = (logs || []).map(log => ({
        id: log.id,
        title: log.details?.title || log.details?.message?.slice(0, 60) || 'Notification',
        body: log.details?.body || log.details?.message || '',
        type: log.details?.type || (log.target_id === 'all_users' ? 'info' : 'personal'),
        created_at: log.created_at,
        is_personal: log.target_id !== 'all_users'
      }));

      return {
        success: true,
        data: sanitized,
        pagination: {
          total: count || 0,
          limit,
          offset
        }
      };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get unified notifications' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

};

export default notificationsRoutes;