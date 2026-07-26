// User Session Management Service
import { getDb } from '../config/database';
import { logger } from '../utils/logger';
import { posthogService } from '../config/posthog';
import { Sentry } from '../config/sentry';

export interface UserSession {
  id: string;
  userId: string;
  contentId: string;
  contentType: 'movie' | 'tv';
  startTime: Date;
  lastProgress: number; // in seconds
  endTime?: Date;
  totalDuration?: number; // in seconds
  completionPercentage: number; // 0-100
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateSessionData {
  userId: string;
  contentId: string;
  contentType: 'movie' | 'tv';
  initialProgress?: number;
}

export interface UpdateProgressData {
  sessionId: string;
  currentTime: number;
  totalDuration?: number;
}

class UserSessionService {
  private getDb() {
    return getDb();
  }

  /**
   * Create a new user session
   */
  async createSession(data: CreateSessionData): Promise<UserSession> {
    try {
      logger.info('Creating user session', {
        userId: data.userId,
        contentId: data.contentId,
        contentType: data.contentType
      });

      const { data: session, error } = await this.getDb()
        .from('user_sessions')
        .insert({
          user_id: data.userId,
          content_id: data.contentId,
          content_type: data.contentType,
          start_time: new Date().toISOString(),
          last_progress: data.initialProgress || 0,
          completion_percentage: 0,
          is_active: true
        })
        .select()
        .single();

      if (error) {
        // Handle race condition: check if it's a unique constraint violation
        if (error.code === '23505') {
          logger.warn('Race condition detected during session creation, fetching existing session', {
            userId: data.userId,
            contentId: data.contentId
          });
          const existing = await this.getActiveSession(data.userId, data.contentId);
          if (existing) return existing;
        }
        throw new Error(`Failed to create session: ${error.message}`);
      }

      // Track session creation
      posthogService.track('session_created', {
        contentId: data.contentId,
        contentType: data.contentType,
        sessionId: session.id
      }, data.userId);

      logger.info('User session created successfully', { sessionId: session.id });
      return this.mapDbToSession(session);
    } catch (error) {
      logger.error('Error creating user session:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Update session progress
   */
  async updateProgress(data: UpdateProgressData): Promise<UserSession> {
    try {
      const completionPercentage = data.totalDuration
        ? (data.currentTime / data.totalDuration) * 100
        : 0;

      const { data: session, error } = await this.getDb()
        .from('user_sessions')
        .update({
          last_progress: data.currentTime,
          total_duration: data.totalDuration,
          completion_percentage: Math.min(completionPercentage, 100),
          updated_at: new Date().toISOString()
        })
        .eq('id', data.sessionId)
        .select()
        .maybeSingle();

      if (error) {
        throw new Error(`Failed to update session: ${error.message}`);
      }

      if (!session) {
        // Fallback: if session was ended or marked inactive, fetch by ID safely
        const fallback = await this.getSession(data.sessionId);
        if (fallback) return fallback;
        return {
          id: data.sessionId,
          userId: '',
          contentId: '',
          contentType: 'movie',
          startTime: new Date(),
          lastProgress: data.currentTime,
          completionPercentage: Math.min(completionPercentage, 100),
          isActive: false,
          createdAt: new Date(),
          updatedAt: new Date()
        };
      }

      // Track progress update (disabled to conserve PostHog free tier event limits)
      /*
      posthogService.track('session_progress_updated', {
        sessionId: data.sessionId,
        currentTime: data.currentTime,
        totalDuration: data.totalDuration,
        completionPercentage: Math.min(completionPercentage, 100)
      });
      */

      logger.info('Session progress updated', {
        sessionId: data.sessionId,
        currentTime: data.currentTime,
        completionPercentage: Math.min(completionPercentage, 100)
      });

      return this.mapDbToSession(session);
    } catch (error) {
      logger.error('Error updating session progress:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * End a session
   */
  async endSession(sessionId: string, finalProgress?: number, totalDuration?: number): Promise<UserSession> {
    try {
      const sessionToUpdate = await this.getSession(sessionId);
      if (!sessionToUpdate) {
        throw new Error('Session not found');
      }

      const completionPercentage = totalDuration && finalProgress
        ? (finalProgress / totalDuration) * 100
        : 0;

      if (!sessionToUpdate.isActive) {
        return sessionToUpdate; // Already ended, prevent duplicate DB operations that cause Postgres coercion errors
      }

      // Delete any existing inactive session for this user and content to prevent unique constraint violation
      // on (user_id, content_id, is_active) when we update this session to is_active = false
      await this.getDb()
        .from('user_sessions')
        .delete()
        .eq('user_id', sessionToUpdate.userId)
        .eq('content_id', sessionToUpdate.contentId)
        .eq('is_active', false);

      const { data: session, error } = await this.getDb()
        .from('user_sessions')
        .update({
          end_time: new Date().toISOString(),
          is_active: false,
          last_progress: finalProgress || undefined,
          total_duration: totalDuration || undefined,
          completion_percentage: Math.min(completionPercentage, 100),
          updated_at: new Date().toISOString()
        })
        .eq('id', sessionId)
        .select()
        .single();

      if (error) {
        throw new Error(`Failed to end session: ${error.message}`);
      }

      // Track session end
      posthogService.track('session_ended', {
        sessionId,
        finalProgress,
        totalDuration,
        completionPercentage: Math.min(completionPercentage, 100)
      });

      return this.mapDbToSession(session);
    } catch (error) {
      logger.error('Error ending session:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Get active session for user and content
   */
  async getActiveSession(userId: string, contentId: string): Promise<UserSession | null> {
    try {
      const { data: session, error } = await this.getDb()
        .from('user_sessions')
        .select('*')
        .eq('user_id', userId)
        .eq('content_id', contentId)
        .eq('is_active', true)
        .single();

      if (error && error.code !== 'PGRST116') { // PGRST116 is "no rows returned"
        throw error;
      }

      return session ? this.mapDbToSession(session) : null;
    } catch (error) {
      logger.error('Error getting active session:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Get all active sessions for a user (only truly active within last 15 mins)
   */
  async getUserActiveSessions(userId: string): Promise<UserSession[]> {
    try {
      const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();

      const { data: sessions, error } = await this.getDb()
        .from('user_sessions')
        .select('*')
        .eq('user_id', userId)
        .eq('is_active', true)
        .gt('updated_at', fifteenMinutesAgo) // Only fetch recently updated sessions
        .order('updated_at', { ascending: false });

      if (error) {
        throw new Error(`Failed to get user sessions: ${error.message}`);
      }

      return sessions?.map((session: any) => this.mapDbToSession(session)) || [];
    } catch (error) {
      logger.error('Error getting user sessions:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Get session by ID
   */
  async getSession(sessionId: string): Promise<UserSession | null> {
    try {
      const { data: session, error } = await this.getDb()
        .from('user_sessions')
        .select('*')
        .eq('id', sessionId)
        .single();

      if (error && error.code !== 'PGRST116') {
        throw error;
      }

      return session ? this.mapDbToSession(session) : null;
    } catch (error) {
      logger.error('Error getting session:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Clean up stale sessions (older than 2 hours)
   */
  async cleanupStaleSessions(): Promise<number> {
    try {
      // Stricter cleanup: 2 hours instead of 24
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

      // Get count of sessions to be cleaned before updating
      const { data: sessionsToClean, error: countError } = await this.getDb()
        .from('user_sessions')
        .select('id', { count: 'exact' })
        .lt('updated_at', twoHoursAgo)
        .eq('is_active', true);

      if (countError) {
        throw new Error(`Failed to count stale sessions: ${countError.message}`);
      }

      const cleanedCount = sessionsToClean?.length || 0;

      // Update sessions to inactive
      const { error } = await this.getDb()
        .from('user_sessions')
        .update({ is_active: false })
        .lt('updated_at', twoHoursAgo)
        .eq('is_active', true);

      if (error) {
        throw new Error(`Failed to cleanup stale sessions: ${error.message}`);
      }

      if (cleanedCount > 0) {
        posthogService.track('stale_sessions_cleaned', { count: cleanedCount });
        logger.info('Cleaned up stale sessions', { count: cleanedCount });
      }

      return cleanedCount;
    } catch (error) {
      logger.error('Error cleaning up stale sessions:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Get session statistics for analytics
   */
  async getSessionStats(userId: string, days: number = 7): Promise<any> {
    try {
      const startDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

      const { data, error } = await this.getDb()
        .from('user_sessions')
        .select('*')
        .eq('user_id', userId)
        .gte('created_at', startDate);

      if (error) {
        throw new Error(`Failed to get session stats: ${error.message}`);
      }

      const sessions = data || [];
      const totalSessions = sessions.length;
      const completedSessions = sessions.filter((s: any) => s.completion_percentage >= 90).length;
      const totalWatchTime = sessions.reduce((sum: number, s: any) => sum + (s.last_progress || 0), 0);
      const averageCompletion = totalSessions > 0
        ? sessions.reduce((sum: number, s: any) => sum + s.completion_percentage, 0) / totalSessions
        : 0;

      return {
        totalSessions,
        completedSessions,
        totalWatchTime,
        averageCompletion: Math.round(averageCompletion * 100) / 100,
        days
      };
    } catch (error) {
      logger.error('Error getting session stats:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Map database row to UserSession interface
   */
  private mapDbToSession(dbSession: any): UserSession {
    return {
      id: dbSession.id,
      userId: dbSession.user_id,
      contentId: dbSession.content_id,
      contentType: dbSession.content_type,
      startTime: new Date(dbSession.start_time),
      lastProgress: dbSession.last_progress || 0,
      endTime: dbSession.end_time ? new Date(dbSession.end_time) : undefined!,
      totalDuration: dbSession.total_duration,
      completionPercentage: dbSession.completion_percentage || 0,
      isActive: dbSession.is_active,
      createdAt: new Date(dbSession.created_at),
      updatedAt: new Date(dbSession.updated_at)
    };
  }
}

export const userSessionService = new UserSessionService();
export default userSessionService;