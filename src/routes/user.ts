// User Management Routes
import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import { userSessionService } from '../services/userSessionService';
import { watchHistoryService } from '../services/watchHistoryService';
import { userProfileService } from '../services/userProfileService';
import { createSafeErrorResponse, logErrorWithDetails } from '../utils/errorHandler';
import { logger } from '../utils/logger';
import { posthogService } from '../config/posthog';
import { getRedisClient, RedisKeys } from '../config/redis';
import { getDb } from '../config/database';

import { z } from 'zod';
import { ResponseHandler } from '../utils/responseHandler';
import { loginSessionService } from '../services/loginSessionService';

import { authMiddleware } from '../middleware/auth';
import { userActivityService } from '../services/userActivityService';

const userRoutes: FastifyPluginAsync = async (fastify) => {
  // Authentication middleware for all user routes
  fastify.addHook('onRequest', authMiddleware);

  // =====================
  // USER SESSION ENDPOINTS
  // =====================

  // Start a new user session
  fastify.post('/session/start', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;

      // Zod Schema for validation
      const startSessionSchema = z.object({
        contentId: z.string().max(50),
        contentType: z.enum(['movie', 'tv']),
        initialProgress: z.number().min(0).optional()
      });

      // Validate request body
      const result = startSessionSchema.safeParse(request.body);

      if (!result.success) {
        return ResponseHandler.error(
          reply,
          'Validation failed',
          400,
          'VALIDATION_ERROR',
          result.error.format()
        );
      }

      const { contentId, contentType, initialProgress } = result.data;

      // Check for existing active session
      const existingSession = await userSessionService.getActiveSession(user.id, contentId);
      if (existingSession) {
        // Just return the existing session instead of 409
        return ResponseHandler.success(reply, existingSession, 200);
      }

      const session = await userSessionService.createSession({
        userId: user.id,
        contentId,
        contentType,
        ...(initialProgress ? { initialProgress } : {})
      });

      // Cache session in Redis for quick access (optional)
      try {
        const redis = getRedisClient();
        await redis.set(
          `${RedisKeys.sessions}active_${user.id}_${contentId}`,
          JSON.stringify(session),
          { ex: 3600 }
        );
      } catch (cacheError) {
        logger.warn('Failed to cache session in Redis:', cacheError);
        // Continue without caching
      }

      // Track session start event (optional)
      posthogService.track('user_session_started', {
        contentId,
        contentType
      }, user.id);

      return ResponseHandler.success(reply, session, 201);
    } catch (error) {
      logErrorWithDetails(error, { userId: (request as any).user?.id, action: 'start_session' });
      return ResponseHandler.error(reply, 'Failed to start session', 500, 'SESSION_START_ERROR');
    }
  });

  // Update session progress
  fastify.put('/session/:sessionId/progress', {
    schema: {
      params: {
        type: 'object',
        required: ['sessionId'],
        properties: {
          sessionId: { type: 'string', maxLength: 50 }
        }
      },
      body: {
        type: 'object',
        required: ['currentTime'],
        properties: {
          currentTime: { type: 'number', minimum: 0 },
          totalDuration: { type: 'number', minimum: 0 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const { sessionId } = request.params as any;
      const { currentTime, totalDuration } = request.body as any;

      // Verify session belongs to user
      const session = await userSessionService.getSession(sessionId);
      if (!session || session.userId !== user.id) {
        return reply.code(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: 'Session not found or access denied'
        });
      }

      const updatedSession = await userSessionService.updateProgress({
        sessionId,
        currentTime,
        totalDuration
      });

      // Track progress update event (only for significant progress updates)
      if (Math.abs(currentTime - session.lastProgress) > 30) { // Every 30 seconds
        posthogService.track('user_progress_updated', {
          contentId: session.contentId,
          contentType: session.contentType,
          currentTime,
          totalDuration: totalDuration || session.totalDuration,
          sessionId
        }, user.id);
      }

      // Update watch history
      await watchHistoryService.updateWatchHistory({
        userId: user.id,
        contentId: session.contentId,
        contentType: session.contentType,
        watchedDuration: currentTime,
        totalDuration: totalDuration || session.totalDuration,
        watchSessionId: sessionId
      });

      return { success: true, data: updatedSession };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Update session progress' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // End a session
  fastify.post('/session/:sessionId/end', {
    schema: {
      params: {
        type: 'object',
        required: ['sessionId'],
        properties: {
          sessionId: { type: 'string', maxLength: 50 }
        }
      },
      body: {
        type: 'object',
        properties: {
          finalProgress: { type: 'number', minimum: 0 },
          totalDuration: { type: 'number', minimum: 0 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const { sessionId } = request.params as any;
      // const { finalProgress, totalDuration } = request.body as any; // Unused now

      // Verify session belongs to user
      const session = await userSessionService.getSession(sessionId);
      if (!session || session.userId !== user.id) {
        return reply.code(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: 'Session not found or access denied'
        });
      }

      const endedSession = await userSessionService.endSession(sessionId);
      const redis = getRedisClient();
      await redis.del(`${RedisKeys.sessions}active_${user.id}_${session.contentId}`);

      // Share session data with providers backend REMOVED

      return { success: true, data: endedSession };
    } catch (error) {
      logErrorWithDetails(error, { context: 'End user session' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Get user active login sessions (Devices)
  fastify.get('/sessions/active', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const currentSid = (request as any).sessionId;

      const sessions = await loginSessionService.getActiveSessions(user.id);

      // Mark the current session in the list
      const mappedSessions = sessions.map((s: any) => ({
        ...s,
        id: s.supabase_session_id === currentSid ? 'current' : s.id
      }));

      return { success: true, data: mappedSessions };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get active login sessions' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Revoke a specific login session
  fastify.post('/sessions/:sessionId/revoke', async (request: FastifyRequest<{ Params: { sessionId: string } }>, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const { sessionId } = request.params;

      await loginSessionService.revokeSession(user.id, sessionId);
      return { success: true, message: 'Session revoked' };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Revoke login session' });
      return reply.code(500).send({ error: 'Failed to revoke session' });
    }
  });

  // Get user active watch sessions (Renamed for clarity)
  fastify.get('/watch-sessions/active', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const sessions = await userSessionService.getUserActiveSessions(user.id);
      return { success: true, data: sessions };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get user active watch sessions' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Get user favorites
  fastify.get('/favorites', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;

      // Use database view for better performance and consistency
      const { data, error } = await getDb()
        .from('user_favorites')
        .select('*')
        .eq('user_id', user.id);

      if (error) {
        throw new Error(`Failed to fetch favorites: ${error.message}`);
      }

      return { success: true, data: data || [] };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get favorites' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // =====================
  // WATCH HISTORY ENDPOINTS
  // =====================

  // Get watch history
  fastify.get('/watch-history', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          contentType: { type: 'string', enum: ['movie', 'tv'] },
          isFavorite: { type: 'boolean' },
          minCompletion: { type: 'number', minimum: 0, maximum: 100 },
          maxCompletion: { type: 'number', minimum: 0, maximum: 100 },
          limit: { type: 'number', minimum: 1, maximum: 100 },
          offset: { type: 'number', minimum: 0 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const filters = request.query as any;

      const history = await watchHistoryService.getWatchHistory(user.id, filters);
      return { success: true, data: history };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get watch history' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Get recently watched
  fastify.get('/recently-watched', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'number', minimum: 1, maximum: 50 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const { limit = 10 } = request.query as any;

      const recentlyWatched = await watchHistoryService.getRecentlyWatched(user.id, limit);
      return { success: true, data: recentlyWatched };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get recently watched' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Get continue watching
  fastify.get('/continue-watching', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'number', minimum: 1, maximum: 50 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const { limit = 10 } = request.query as any;

      // Use database view for better performance and consistency
      const { data, error } = await getDb()
        .from('continue_watching')
        .select('*')
        .eq('user_id', user.id)
        .limit(limit);

      if (error) {
        throw new Error(`Failed to fetch continue watching: ${error.message}`);
      }

      return { success: true, data: data || [] };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get continue watching' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Toggle favorite
  fastify.post('/favorites/:contentId', {
    schema: {
      params: {
        type: 'object',
        required: ['contentId'],
        properties: {
          contentId: { type: 'string', maxLength: 50 }
        }
      },
      body: {
        type: 'object',
        required: ['contentType'],
        properties: {
          contentType: { type: 'string', enum: ['movie', 'tv'] }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const { contentId } = request.params as any;
      const { contentType } = request.body as any;

      const favorite = await watchHistoryService.toggleFavorite(user.id, contentId, contentType);
      return { success: true, data: favorite };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Toggle favorite' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Remove from watch history
  fastify.delete('/watch-history/:contentId', {
    schema: {
      params: {
        type: 'object',
        required: ['contentId'],
        properties: {
          contentId: { type: 'string', maxLength: 50 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const { contentId } = request.params as any;

      const success = await watchHistoryService.removeWatchHistory(user.id, contentId);
      return { success };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Remove watch history' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Clear watch history
  fastify.delete('/watch-history', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          contentType: { type: 'string', enum: ['movie', 'tv'] }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const { contentType } = request.query as any;

      const deletedCount = await watchHistoryService.clearWatchHistory(user.id, contentType);
      return { success: true, deletedCount };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Clear watch history' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Get watch statistics
  fastify.get('/watch-statistics', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          days: { type: 'number', minimum: 1, maximum: 365 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const { days = 30 } = request.query as any;

      const stats = await watchHistoryService.getWatchStatistics(user.id, days);
      return { success: true, data: stats };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get watch statistics' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // =====================
  // USER PROFILE ENDPOINTS
  // =====================

  // Get user profile
  fastify.get('/profile', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const profile = await userProfileService.getOrCreateProfile(user.id);
      return { success: true, data: profile };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get user profile' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Update user profile
  fastify.put('/profile', {
    schema: {
      body: {
        type: 'object',
        properties: {
          displayName: { type: 'string', maxLength: 100 },
          avatar: { type: 'string', maxLength: 500 },
          bio: { type: 'string', maxLength: 500 },
          preferences: { type: 'object' },
          watchPreferences: { type: 'object' }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const updateData = request.body as any;

      const profile = await userProfileService.updateProfile(user.id, updateData);
      return { success: true, data: profile };
    } catch (error: unknown) {
      if (error instanceof Error && error.message.includes('RATE_LIMIT')) {
        return reply.code(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          message: 'You can only change your name once every 14 days.'
        });
      }
      logErrorWithDetails(error, { context: 'Update user profile' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Upload user avatar
  fastify.post('/me/avatar', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const data = await request.file();

      if (!data) {
        return ResponseHandler.error(reply, 'No file uploaded', 400, 'VALIDATION_ERROR');
      }

      const buffer = await data.toBuffer();
      const imageUrl = await userProfileService.updateAvatar(user.id, buffer, data.filename);

      return ResponseHandler.success(reply, { avatar: imageUrl });
    } catch (error) {
      logErrorWithDetails(error, { context: 'Avatar Upload' });
      return ResponseHandler.error(reply, 'Failed to upload avatar', 500, 'INTERNAL_SERVER_ERROR');
    }
  });

  // Get profile statistics
  fastify.get('/profile/statistics', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const stats = await userProfileService.getProfileStatistics(user.id);
      return { success: true, data: stats };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get profile statistics' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });


  // =====================
  // USER ACTIVITY (HEARTBEAT)
  // =====================

  fastify.post('/heartbeat', {
    schema: {
      body: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          action: { type: 'string' },
          metadata: { type: 'object' }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = (request as any).user;
      const { path, action, metadata } = request.body as any;
      const db = getDb();

      const sessionId = (request as any).sessionId; // Attached by auth middleware

      // Merge System Metadata
      const enrichedMetadata = {
        ...(metadata || {}),
        sessionId,
        last_active: new Date().toISOString()
      };

      // 1. Update Live Status (Snapshot)
      const payload = {
        user_id: user.id,
        last_active: new Date().toISOString(),
        current_path: path,
        current_action: action,
        metadata: enrichedMetadata
      };
      // Expect table to exist (user should have run migration or we lazy create)
      await db.from('user_activity').upsert(payload);

      // 2. Log History (Append to Log)
      await userActivityService.logActivity(user.id, path, action, enrichedMetadata);

      return { success: true };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed' });
    }
  });

  // [NEW] Check for Concurrent Sessions
  fastify.get('/concurrency', {
    preHandler: [authMiddleware]
  }, async (request: FastifyRequest) => {
    try {
      const user = (request as any).user;
      const { tabId } = request.query as any;
      const db = getDb();
      // ... logic ...

      // Check for other ACTIVE sessions in the last 1 minute
      const oneMinuteAgo = new Date(Date.now() - 60 * 1000).toISOString();

      const { data: activeSessions } = await db
        .from('user_activity')
        .select('*')
        .eq('user_id', user.id)
        .gte('last_active', oneMinuteAgo)
        .neq('metadata->>tabId', tabId || 'ignore_me'); // Exclude current tab

      // Filter for strictly 'active' status in code if DB filter is tricky with JSON
      const conflicts = activeSessions?.filter((s: any) => s.metadata?.status === 'active') || [];

      return {
        conflict: conflicts.length > 0,
        activeSessions: conflicts.map((c: any) => ({
          action: c.current_action,
          device: 'Another Device/Tab', // Could parse UA if we stored it
          lastActive: c.last_active
        }))
      };
    } catch (error) {
      return { conflict: false }; // Fail open if error
    }
  });

  // [NEW] Revoke All Other Sessions (Force Play)
  fastify.post('/revoke-others', {
    preHandler: [authMiddleware]
  }, async (request: FastifyRequest) => {
    const user = (request as any).user;
    const sessionId = (request as any).sessionId;
    const db = getDb();

    // 1. Revoke in Login Sessions (Backend enforcement)
    await loginSessionService.revokeAllOtherSessions(user.id, sessionId);

    // 2. Clear Active Status in User Activity (Frontend signal)
    await db.from('user_activity')
      .update({ metadata: { status: 'terminated' } })
      .eq('user_id', user.id)
      .neq('metadata->>sessionId', sessionId);

    return { success: true };
  });

};

export default userRoutes;