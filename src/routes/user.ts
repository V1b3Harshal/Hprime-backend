import { FastifyPluginAsync } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type, Static } from '@sinclair/typebox';

import { userSessionService } from '../services/userSessionService';
import { watchHistoryService } from '../services/watchHistoryService';
import { userProfileService } from '../services/userProfileService';
import { createSafeErrorResponse, logErrorWithDetails } from '../utils/errorHandler';
import { logger } from '../utils/logger';
import { posthogService } from '../config/posthog';
import { getRedisClient, RedisKeys } from '../config/redis';
import { getSupabaseServiceClient } from '../config/supabase';
import { getDb } from '../config/database';
import { ResponseHandler } from '../utils/responseHandler';
import { loginSessionService } from '../services/loginSessionService';
import { UpdateProfileData } from '../services/userProfileService';

import { authMiddleware } from '../middleware/auth';
import { userActivityService } from '../services/userActivityService';
import { playlistService } from '../services/playlistService';
import { deviceSessionService } from '../services/deviceSessionService';

type AuthProps = {
  user: { id: string; email?: string; [key: string]: unknown };
  sessionId: string;
};

const userRoutes: FastifyPluginAsync = async (f) => {
  const fastify = f.withTypeProvider<TypeBoxTypeProvider>();
  // Authentication middleware for all user routes
  fastify.addHook('onRequest', authMiddleware);

  // =====================
  // USER SESSION ENDPOINTS
  // =====================

  const StartSessionBodySchema = Type.Object({
    contentId: Type.String({ maxLength: 50 }),
    contentType: Type.Union([Type.Literal('movie'), Type.Literal('tv')]),
    initialProgress: Type.Optional(Type.Number({ minimum: 0 })),
    title: Type.Optional(Type.String({ maxLength: 500 })),
    posterPath: Type.Optional(Type.String({ maxLength: 500 })),
    backdropPath: Type.Optional(Type.String({ maxLength: 500 })),
  });
  
  type StartSessionType = { Body: Static<typeof StartSessionBodySchema> };

  // Start a new user session
  fastify.post<StartSessionType>('/session/start', {
    schema: {
      body: StartSessionBodySchema
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { contentId, contentType, initialProgress, title, posterPath, backdropPath } = request.body;

      // Check for existing active session
      const existingSession = await userSessionService.getActiveSession(user.id, contentId);
      if (existingSession) {
        // Just return the existing session instead of 409
        return ResponseHandler.success(reply, existingSession, 200);
      }

      // Check watch history to resume progress if not provided or 0
      let startProgress = initialProgress || 0;
      if (!startProgress) {
        try {
          const { data: historyEntry } = await getDb()
            .from('watch_history')
            .select('watched_duration')
            .eq('user_id', user.id)
            .eq('content_id', contentId)
            .maybeSingle();
          if (historyEntry) {
            startProgress = historyEntry.watched_duration || 0;
          }
        } catch (historyErr) {
          logger.warn('Failed to fetch previous progress from watch history:', historyErr);
        }
      }

      const session = await userSessionService.createSession({
        userId: user.id,
        contentId,
        contentType,
        initialProgress: startProgress
      });

      // Immediately create/update watch_history so this item appears in Continue Watching
      try {
        await watchHistoryService.updateWatchHistory({
          userId: user.id,
          contentId,
          contentType,
          watchedDuration: startProgress || 0,
          totalDuration: 0,
          watchSessionId: session.id,
          title,
          posterPath,
          backdropPath,
        });
      } catch (watchErr) {
        logger.warn('Failed to update watch history on start-session:', watchErr);
      }

      // Immediately register active device takeover for 1-stream per account enforcement
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const deviceId = (request.headers['x-hp-device-id'] as string) || (request.body as any)?.deviceId;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const deviceName = (request.headers['x-hp-device-name'] as string) || (request.body as any)?.deviceName || 'Device';
        const platform = (request.headers['x-hp-app-platform'] as string) || 'web';

        if (deviceId) {
          await deviceSessionService.registerOrTakeoverDevice(user.id, deviceId, deviceName, platform);
        }
      } catch (deviceErr) {
        logger.warn('Failed to register device takeover on start-session:', deviceErr);
      }

      // Check if it's first media play
      (async () => {
        try {
            const db = getDb();
            const { count } = await db.from('watch_history').select('*', { count: 'exact', head: true }).eq('user_id', user.id);
            if (count === 1) { // They just started their first session
                await getSupabaseServiceClient().from('admin_notifications').insert({
                    type: 'activity',
                    title: 'First Media Play',
                    message: `User ${user.id} started watching: ${title || contentId}`,
                    link: `/users`
                });
            }
        } catch (e) {
            logger.warn('Failed to check first media play for admin alert:', e);
        }
      })();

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
      }

      posthogService.track('user_session_started', {
        contentId,
        contentType
      }, user.id);

      return ResponseHandler.success(reply, session, 201);
    } catch (error) {
      logErrorWithDetails(error, { userId: (request as unknown as AuthProps).user?.id, action: 'start_session' });
      return ResponseHandler.error(reply, 'Failed to start session', 500, 'SESSION_START_ERROR');
    }
  });

  // Live Playback Stream Concurrency Heartbeat
  fastify.post('/playback-heartbeat', async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const deviceId = (request.headers['x-hp-device-id'] as string) || (request.body as any)?.deviceId;

      if (!deviceId) {
        return ResponseHandler.success(reply, { isValid: true });
      }

      const { isValid, activeDeviceName } = await deviceSessionService.validateDeviceSession(user.id, deviceId);

      if (!isValid) {
        logger.warn(`STREAM_DISPLACED: User ${user.id} playback stopped because active device is ${activeDeviceName}`);
        return reply.code(409).send({
          statusCode: 409,
          error: 'Conflict',
          code: 'SESSION_DISPLACED',
          activeDeviceName: activeDeviceName || 'Another Device',
          message: `Your account is active on another device (${activeDeviceName || 'Another Device'}). Playback on this device has been stopped.`
        });
      }

      return ResponseHandler.success(reply, { isValid: true });
    } catch (error) {
      return ResponseHandler.success(reply, { isValid: true });
    }
  });

  const ProgressParamsSchema = Type.Object({
    sessionId: Type.String({ maxLength: 50 })
  });
  const ProgressBodySchema = Type.Object({
    currentTime: Type.Number({ minimum: 0 }),
    totalDuration: Type.Optional(Type.Number({ minimum: 0 }))
  });
  type ProgressType = { Params: Static<typeof ProgressParamsSchema>, Body: Static<typeof ProgressBodySchema> };

  // Update session progress (supports both PUT and POST for navigator.sendBeacon)
  fastify.route<ProgressType>({
    method: ['PUT', 'POST'],
    url: '/session/:sessionId/progress',
    schema: {
      params: ProgressParamsSchema,
      body: ProgressBodySchema
    },
    handler: async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { sessionId } = request.params;
      const { currentTime, totalDuration } = request.body;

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
        ...(totalDuration !== undefined ? { totalDuration } : {})
      });

      // Track progress update event (disabled to conserve PostHog free tier event limits)
      /*
      if (Math.abs(currentTime - session.lastProgress) > 30) { // Every 30 seconds
        posthogService.track('user_progress_updated', {
          contentId: session.contentId,
          contentType: session.contentType,
          currentTime,
          totalDuration: totalDuration || session.totalDuration,
          sessionId
        }, user.id);
      }
      */

      // Update watch history safely
      try {
        await watchHistoryService.updateWatchHistory({
          userId: user.id,
          contentId: session.contentId,
          contentType: session.contentType,
          watchedDuration: currentTime,
          totalDuration: totalDuration || session.totalDuration || 0,
          watchSessionId: sessionId
        });
      } catch (historyErr) {
        logger.warn('Failed to update watch history during progress sync:', historyErr);
      }

      return { success: true, data: updatedSession };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Update session progress' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  }});

  const EndParamsSchema = Type.Object({
    sessionId: Type.String({ maxLength: 50 })
  });
  const EndBodySchema = Type.Object({
    finalProgress: Type.Optional(Type.Number({ minimum: 0 })),
    totalDuration: Type.Optional(Type.Number({ minimum: 0 }))
  });
  type EndType = { Params: Static<typeof EndParamsSchema>, Body: Static<typeof EndBodySchema> };

  // End a session
  fastify.post<EndType>('/session/:sessionId/end', {
    schema: {
      params: EndParamsSchema,
      body: Type.Optional(EndBodySchema)
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { sessionId } = request.params;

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
  fastify.get('/sessions/active', async (request, reply) => {
    try {
      const { user, sessionId: currentSid } = request as unknown as AuthProps;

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

  const RevokeParamsSchema = Type.Object({
    sessionId: Type.String()
  });
  type RevokeType = { Params: Static<typeof RevokeParamsSchema> };

  // Revoke a specific login session
  fastify.post<RevokeType>('/sessions/:sessionId/revoke', {
    schema: {
      params: RevokeParamsSchema
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { sessionId } = request.params;

      await loginSessionService.revokeSession(user.id, sessionId);
      return { success: true, message: 'Session revoked' };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Revoke login session' });
      return reply.code(500).send({ error: 'Failed to revoke session' });
    }
  });

  // Get user active watch sessions (Renamed for clarity)
  fastify.get('/watch-sessions/active', async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const sessions = await userSessionService.getUserActiveSessions(user.id);
      return { success: true, data: sessions };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get user active watch sessions' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Get user favorites
  fastify.get('/favorites', async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;

      const playlist = await playlistService.getOrCreateFavouritesPlaylist(user.id);
      const items = await playlistService.getItems(user.id, playlist.id, 50);

      // Map to standard MediaItem format so frontend normalize() works correctly
      const data = items.map(item => ({
        id: item.contentId,
        content_id: item.contentId,
        content_type: item.contentType,
        media_type: item.contentType,
        title: item.title,
        poster_path: item.posterPath,
        is_favorite: true,
      }));

      return { success: true, data };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get favorites' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // =====================
  // WATCH HISTORY ENDPOINTS
  // =====================

  const WatchHistoryQuerySchema = Type.Object({
    contentType: Type.Optional(Type.Union([Type.Literal('movie'), Type.Literal('tv')])),
    isFavorite: Type.Optional(Type.Boolean()),
    minCompletion: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
    maxCompletion: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
    limit: Type.Optional(Type.Number({ minimum: 1, maximum: 100 })),
    offset: Type.Optional(Type.Number({ minimum: 0 }))
  });
  type WatchHistoryQueryType = { Querystring: Static<typeof WatchHistoryQuerySchema> };

  // Get watch history
  fastify.get<WatchHistoryQueryType>('/watch-history', {
    schema: {
      querystring: WatchHistoryQuerySchema
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const filters = request.query;

      const history = await watchHistoryService.getWatchHistory(user.id, filters);
      return { success: true, data: history };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get watch history' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  const LimitQuerySchema = Type.Object({
    limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50, default: 10 }))
  });
  type LimitQueryType = { Querystring: Static<typeof LimitQuerySchema> };

  // Get recently watched
  fastify.get<LimitQueryType>('/recently-watched', {
    schema: {
      querystring: LimitQuerySchema
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { limit } = request.query;

      const recentlyWatched = await watchHistoryService.getRecentlyWatched(user.id, limit);
      return { success: true, data: recentlyWatched };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get recently watched' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Get continue watching
  fastify.get<LimitQueryType>('/continue-watching', {
    schema: {
      querystring: LimitQuerySchema
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { limit } = request.query;

      // Use database view for better performance and consistency
      const { data, error } = await getDb()
        .from('continue_watching')
        .select('*')
        .eq('user_id', user.id)
        .order('last_watched', { ascending: false })
        .limit(limit || 20);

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

  const ToggleFavParamsSchema = Type.Object({
    contentId: Type.String({ maxLength: 50 })
  });
  const ToggleFavBodySchema = Type.Object({
    contentType: Type.Union([Type.Literal('movie'), Type.Literal('tv')]),
    title: Type.Optional(Type.String({ maxLength: 255 })),
    posterPath: Type.Optional(Type.String({ maxLength: 500 })),
  });
  type ToggleFavType = { Params: Static<typeof ToggleFavParamsSchema>, Body: Static<typeof ToggleFavBodySchema> };

  // Toggle favorite
  fastify.post<ToggleFavType>('/favorites/:contentId', {
    schema: {
      params: ToggleFavParamsSchema,
      body: ToggleFavBodySchema
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { contentId } = request.params;
      const { contentType, title, posterPath } = request.body;

      const favorite = await watchHistoryService.toggleFavorite(
        user.id,
        contentId,
        contentType,
        {
          ...(title ? { title } : {}),
          ...(posterPath ? { posterPath } : {}),
        },
      );
      return { success: true, data: favorite };
    } catch (error: unknown) {
      if (error instanceof Error && error.message.includes('FAVORITES_LIMIT')) {
        return reply.code(400).send({
          statusCode: 400,
          error: 'Bad Request',
          message: error.message.split(': ')[1] || 'Maximum favorites limit reached.'
        });
      }
      logErrorWithDetails(error, { context: 'Toggle favorite' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  const ContentIdParamsSchema = Type.Object({
    contentId: Type.String({ maxLength: 50 })
  });
  type ContentIdParamsType = { Params: Static<typeof ContentIdParamsSchema> };

  // Remove from watch history
  fastify.delete<ContentIdParamsType>('/watch-history/:contentId', {
    schema: {
      params: ContentIdParamsSchema
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { contentId } = request.params;

      const success = await watchHistoryService.removeWatchHistory(user.id, contentId);
      return { success };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Remove watch history' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  const ClearWatchHistoryQuerySchema = Type.Object({
    contentType: Type.Optional(Type.Union([Type.Literal('movie'), Type.Literal('tv')]))
  });
  type ClearWatchHistoryQueryType = { Querystring: Static<typeof ClearWatchHistoryQuerySchema> };

  // Clear watch history
  fastify.delete<ClearWatchHistoryQueryType>('/watch-history', {
    schema: {
      querystring: ClearWatchHistoryQuerySchema
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { contentType } = request.query;

      const deletedCount = await watchHistoryService.clearWatchHistory(user.id, contentType);
      return { success: true, deletedCount };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Clear watch history' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  const WatchStatsQuerySchema = Type.Object({
    days: Type.Optional(Type.Number({ minimum: 1, maximum: 365, default: 30 }))
  });
  type WatchStatsQueryType = { Querystring: Static<typeof WatchStatsQuerySchema> };

  // Get watch statistics
  fastify.get<WatchStatsQueryType>('/watch-statistics', {
    schema: {
      querystring: WatchStatsQuerySchema
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { days } = request.query;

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
  fastify.get('/profile', async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const profile = await userProfileService.getOrCreateProfile(user.id);
      return { success: true, data: profile };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get user profile' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Get onboarding status — lightweight, never fails, used by frontend to decide if modal shows
  fastify.get('/profile/onboarding-status', async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const profile = await userProfileService.getOrCreateProfile(user.id);

      const displayName = (profile.displayName ?? '').trim();
      const username = (profile.username ?? '').trim();

      // "User" is the auto-generated default — treat it as not set
      // null / empty / single-char names are also treated as not set
      const hasRealName = displayName.length > 1 && displayName.toLowerCase() !== 'user';
      const hasUsername = username.length >= 3;

      // A user who already has both a real name AND an avatar is definitely onboarded.
      // We only require a real name to pass — avatar is encouraged but not mandatory.
      return {
        success: true,
        data: {
          needsOnboarding: !hasRealName || !hasUsername,
          profile: {
            username: profile.username || null,
            displayName: profile.displayName || null,
            avatar: profile.avatar || null
          }
        }
      };
    } catch (error) {
      const userId = (request as unknown as AuthProps)?.user?.id || 'unknown';
      logErrorWithDetails(error, { context: 'Get onboarding status', userId });
      // Safe fallback — if we can't determine status, assume onboarding is NOT needed (fail-open)
      // to prevent locking out existing users if the database is temporarily down.
      return reply.code(200).send({
        success: true,
        data: {
          needsOnboarding: false,
          profile: { displayName: null, avatar: null }
        }
      });
    }
  });

  const ProfileBodySchema = Type.Object({
    username: Type.Optional(Type.String({ maxLength: 15, minLength: 3 })),
    displayName: Type.Optional(Type.String({ maxLength: 100 })),
    avatar: Type.Optional(Type.String({ maxLength: 500 })),
    bio: Type.Optional(Type.String({ maxLength: 500 })),
    preferences: Type.Optional(Type.Unknown()),
    watchPreferences: Type.Optional(Type.Unknown())
  });
  type ProfileBodyType = { Body: Static<typeof ProfileBodySchema> };

  // Update user profile
  fastify.put<ProfileBodyType>('/profile', {
    schema: {
      body: ProfileBodySchema
    }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const updateData = request.body as UpdateProfileData;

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
      if (error instanceof Error && error.message.includes('VALIDATION_ERROR:')) {
         return reply.code(400).send({
            statusCode: 400,
            error: 'Bad Request',
            message: error.message.replace('VALIDATION_ERROR: ', '')
         });
      }
      logErrorWithDetails(error, { context: 'Update user profile' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  // Upload user avatar
  fastify.post('/me/avatar', async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const data = await request.file();

      if (!data) {
        return ResponseHandler.error(reply, 'No file uploaded', 400, 'VALIDATION_ERROR');
      }

      if (!data.mimetype.startsWith('image/')) {
        return ResponseHandler.error(reply, 'Only image files are allowed', 400, 'VALIDATION_ERROR');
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
  fastify.get('/profile/statistics', async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const stats = await userProfileService.getProfileStatistics(user.id);
      return { success: true, data: stats };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Get profile statistics' });
      const safeError = createSafeErrorResponse(error);
      return reply.code(safeError.statusCode).send(safeError);
    }
  });

  const DeviceTokenSchema = Type.Object({
    fcmToken: Type.String(),
    platform: Type.Optional(Type.String())
  });
  type DeviceTokenType = { Body: Static<typeof DeviceTokenSchema> };

  // Register device token for push notifications
  fastify.post<DeviceTokenType>('/device-token', {
    schema: { body: DeviceTokenSchema }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { fcmToken, platform } = request.body;

      const { error } = await getDb()
        .from('device_tokens')
        .upsert({
          user_id: user.id,
          fcm_token: fcmToken,
          platform: platform || 'android',
          is_active: true,
          updated_at: new Date().toISOString()
        }, { onConflict: 'user_id,fcm_token' });

      if (error) throw error;
      return { success: true };
    } catch (error) {
      logErrorWithDetails(error, { context: 'Register Device Token' });
      return reply.code(500).send({ error: 'Failed to register token' });
    }
  });

  // =====================
  // WATCHLIST (MY LIST)
  // =====================

  fastify.get('/watchlist', async (request) => {
    const { user } = request as unknown as AuthProps;
    const playlist = await playlistService.getOrCreateWatchlistPlaylist(user.id);
    const items = await playlistService.getItems(user.id, playlist.id);
    return { success: true, data: items };
  });

  const WatchlistBodySchema = Type.Object({
    contentType: Type.Union([Type.Literal('movie'), Type.Literal('tv')]),
    title: Type.Optional(Type.String()),
    posterPath: Type.Optional(Type.String()),
  });
  type WatchlistBodyType = { Params: { id: string }; Body: Static<typeof WatchlistBodySchema> };

  fastify.post<WatchlistBodyType>('/watchlist/:id', {
    schema: {
      params: Type.Object({ id: Type.String() }),
      body: WatchlistBodySchema
    }
  }, async (request) => {
    const { user } = request as unknown as AuthProps;
    const { id } = request.params;
    const { contentType, title, posterPath } = request.body;

    const playlist = await playlistService.getOrCreateWatchlistPlaylist(user.id);
    const result = await playlistService.toggleItem(user.id, playlist.id, {
      contentId: id,
      contentType,
      title,
      posterPath
    });

    return { success: true, added: result.added };
  });


  // =====================
  // USER ACTIVITY (HEARTBEAT)
  // =====================

  const HeartbeatBodySchema = Type.Object({
    path: Type.Optional(Type.String()),
    action: Type.Optional(Type.String()),
    metadata: Type.Optional(Type.Unknown())
  });
  type HeartbeatBodyType = { Body: Static<typeof HeartbeatBodySchema> };

  fastify.post<HeartbeatBodyType>('/sync-session', {
    schema: {
      body: HeartbeatBodySchema
    }
  }, async (request, reply) => {
    try {
      const { user, sessionId } = request as unknown as AuthProps;
      const { path, action, metadata } = request.body;
      const db = getDb();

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

      // 2. Log History (Append to Log) - Only for significant events
      // Prevent spamming the activity_logs table with minute-by-minute heartbeats
      const isHeartbeat = action?.startsWith('Browsing') || action?.startsWith('Watching') || action === 'Managing Console';
      
      // If it has custom trace actions like "Search Performed", we log it. But ignore generic page views.
      const metadataAny = request.body.metadata as Record<string, any> | undefined;
      if (!isHeartbeat || metadataAny?.explicit) {
          await userActivityService.logActivity(user.id, path || 'unknown', action || 'unknown', enrichedMetadata);
      }

      return { success: true };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed' });
    }
  });

  const ConcurrencyQuerySchema = Type.Object({
    tabId: Type.Optional(Type.String())
  });
  type ConcurrencyQueryType = { Querystring: Static<typeof ConcurrencyQuerySchema> };

  // [NEW] Check for Concurrent Sessions
  fastify.get<ConcurrencyQueryType>('/concurrency', {
    preHandler: [authMiddleware],
    schema: {
      querystring: ConcurrencyQuerySchema
    }
  }, async (request) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { tabId } = request.query;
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
  }, async (request) => {
    const { user, sessionId } = request as unknown as AuthProps;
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