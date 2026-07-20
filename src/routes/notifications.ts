import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import { firebaseService } from '../services/firebaseService';
import { posthogService } from '../config/posthog';
import { createSafeErrorResponse, logErrorWithDetails } from '../utils/errorHandler';
import { logger } from '../utils/logger';
import { getFirebaseMessaging } from '../config/firebase';
import { getSupabaseServiceClient } from '../config/supabase';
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

      const payload = {
          title: `New ${contentType === 'tv' ? 'TV Series' : 'Movie'} Available!`,
          body: `${title} is now available to watch${description ? ': ' + description : '!'}`,
          contentId,
          contentType,
          posterUrl: posterUrl || '',
          timestamp: new Date().toISOString()
      };

      const supabaseAdmin = getSupabaseServiceClient();

      if (targetUsers && targetUsers.length > 0) {
        const promises = targetUsers.map((uid: string) => 
            supabaseAdmin.channel('global-notifications').send({
                type: 'broadcast',
                event: 'content-available',
                payload: { ...payload, topic: 'single', userId: uid }
            })
        );
        await Promise.all(promises);
      } else {
        await supabaseAdmin.channel('global-notifications').send({
            type: 'broadcast',
            event: 'content-available',
            payload: { ...payload, topic: 'all_users' }
        });
        
        try {
            const { getFirebaseMessaging } = await import('../config/firebase');
            const messaging = getFirebaseMessaging();
            if (messaging) {
                await messaging.send({
                    topic: 'all_users',
                    notification: { title: payload.title, body: payload.body },
                    data: { contentType, contentId },
                    android: {
                        priority: 'high',
                        notification: {
                            sound: 'default',
                            channelId: 'new_releases'
                        }
                    },
                    apns: {
                        payload: {
                            aps: {
                                'content-available': 1,
                                sound: 'default'
                            }
                        }
                    }
                });
            }
        } catch (e) {
            logger.warn('FCM broadcast skipped/failed:', (e as Error).message);
        }
      }

      posthogService.track('content_notification_sent', {
        contentId,
        contentType,
        title,
        targetUsersCount: targetUsers?.length || 'all',
        provider: 'native',
        timestamp: new Date().toISOString()
      });

      return {
        success: true,
        message: 'Content notification triggered successfully natively',
        recipients: targetUsers?.length || 'all'
      };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Send content notification (Novu)' });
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

      // Fetch from the persistent notifications table (broadcasts only)
      const { data: items, count, error } = await supabaseAdmin
          .from('notifications')
          .select('*', { count: 'exact' })
          .is('user_id', null)
          .order('created_at', { ascending: false })
          .range(offset, offset + limit - 1);

      if (error) throw error;

      // Sanitize response
      const sanitized = (items || []).map(item => ({
        id: item.id,
        title: item.title,
        body: item.body,
        type: item.type || 'info',
        created_at: item.created_at,
        is_personal: false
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

      // Fetch unified feed: global notifications (user_id IS NULL) OR user specific
      const { data: items, count, error } = await supabaseAdmin
          .from('notifications')
          .select('*', { count: 'exact' })
          .or(`user_id.is.null,user_id.eq.${user.id}`)
          .order('created_at', { ascending: false })
          .range(offset, offset + limit - 1);

      if (error) throw error;

      const sanitized = (items || []).map(item => ({
        id: item.id,
        title: item.title,
        body: item.body,
        type: item.type || (item.user_id ? 'personal' : 'info'),
        created_at: item.created_at,
        is_personal: !!item.user_id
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
  // PENDING SURVEY CHECK
  // ==========================================
  fastify.get('/pending-survey', { preHandler: [authMiddleware] }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      if (!user) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      const { getSupabaseServiceClient: getAdmin } = await import('../config/supabase');
      const supabaseAdmin = getAdmin();

      // 1. Get user profile to check behavioral tags
      const { data: profile, error: profileError } = await supabaseAdmin
        .from('user_profiles')
        .select('behavioral_tags')
        .eq('user_id', user.id)
        .single();

      if (profileError || !profile) {
        return { success: true, data: null };
      }

      const userTags = profile.behavioral_tags || [];

      // 2. Find an active survey that matches the user's tags
      // and that the user hasn't already responded to
      const { data: surveys, error: surveysError } = await supabaseAdmin
        .from('surveys')
        .select('*')
        .eq('is_active', true);

      if (surveysError || !surveys || surveys.length === 0) {
        return { success: true, data: null };
      }

      // Filter surveys where target_tags overlap with userTags
      const matchingSurveys = surveys.filter(survey => {
        const targetTags = survey.target_tags || [];
        if (targetTags.length === 0) return true; // Global survey
        return targetTags.some((tag: string) => userTags.includes(tag));
      });

      if (matchingSurveys.length === 0) {
        return { success: true, data: null };
      }

      // 3. Check if user already responded to the highest priority survey
      // For now, just take the first matching survey
      for (const survey of matchingSurveys) {
        const { data: responses, error: responseError } = await supabaseAdmin
          .from('survey_responses')
          .select('id')
          .eq('survey_id', survey.id)
          .eq('user_id', user.id)
          .limit(1);

        if (!responseError && (!responses || responses.length === 0)) {
          // User hasn't responded to this survey yet
          return {
            success: true,
            data: survey
          };
        }
      }

      return { success: true, data: null };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get pending survey' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  fastify.post('/survey-response', { preHandler: [authMiddleware] }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      if (!user) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      const { survey_id, answers, skipped } = request.body as any;
      const { getSupabaseServiceClient: getAdmin } = await import('../config/supabase');
      const supabaseAdmin = getAdmin();

      const { error } = await supabaseAdmin
        .from('survey_responses')
        .insert({
          survey_id,
          user_id: user.id,
          answers,
          skipped: skipped || false
        });

      if (error) throw error;

      return { success: true };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Submit survey response' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

};

export default notificationsRoutes;