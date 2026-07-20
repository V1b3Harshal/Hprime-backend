// User Profile Service
import { getSupabase } from '../config/supabase';
import { logger } from '../utils/logger';
import { posthogService } from '../config/posthog';
import { Sentry } from '../config/sentry';
import { imageKitService } from '../config/imagekit';
import { userActivityService } from './userActivityService';
import sharp from 'sharp';

export interface UserProfile {
  id: string;
  userId: string;
  username?: string;
  displayName?: string;
  avatar?: string;
  bio?: string;
  preferences: UserPreferences;
  watchPreferences: WatchPreferences;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserPreferences {
  language: string;
  region: string;
  maturityRating: string;
  autoplay: boolean;
  subtitles: boolean;
  theme: 'light' | 'dark' | 'system';
  ghostMode?: boolean;
  notifications: {
    email: boolean;
    push: boolean;
    newContent: boolean;
  };
}

export interface WatchPreferences {
  preferredQuality: 'auto' | '480p' | '720p' | '1080p' | '4k';
  preferredAudio: string;
  subtitleLanguage: string;
  skipIntro: boolean;
  skipCredits: boolean;
  playbackSpeed: number;
}

export interface UpdateProfileData {
  username?: string;
  displayName?: string;
  avatar?: string;
  bio?: string;
  preferences?: Partial<UserPreferences>;
  watchPreferences?: Partial<WatchPreferences>;
}

class UserProfileService {
  private getDb() {
    // Use secret key client for backend operations (bypasses RLS)
    if (process.env.SUPABASE_SECRET_KEY) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createClient } = require('@supabase/supabase-js');
      return createClient(
        process.env.SUPABASE_URL!,
        process.env.SUPABASE_SECRET_KEY!,
        {
          auth: {
            autoRefreshToken: false,
            persistSession: false
          }
        }
      );
    }

    // Fallback to global client (should not be used for user data)
    return getSupabase();
  }

  /**
   * Get or create user profile
   */
  async getOrCreateProfile(userId: string): Promise<UserProfile> {
    try {
      // Try to get existing profile
      const { data: existing, error } = await this.getDb()
        .from('user_profiles')
        .select('*')
        .eq('user_id', userId)
        .single();

      if (error && error.code !== 'PGRST116') {
        throw error;
      }

      if (existing) {
        return this.mapDbToProfile(existing);
      }

      // Create new profile with defaults & Google OAuth metadata
      const defaultProfile = this.getDefaultProfile();
      
      let googleName = defaultProfile.displayName;
      let googleAvatar: string | null = null;
      try {
        const { data: authUser } = await this.getDb().auth.admin.getUserById(userId);
        const meta = authUser?.user?.user_metadata || {};
        if (meta.full_name || meta.name || meta.display_name) {
          googleName = meta.full_name || meta.name || meta.display_name;
        }
        if (meta.avatar_url || meta.picture) {
          googleAvatar = meta.avatar_url || meta.picture;
        }
      } catch (e) {
        logger.warn('Failed to fetch auth metadata for new profile, using defaults', { userId, e });
      }

      const { data: created, error: createError } = await this.getDb()
        .from('user_profiles')
        .insert({
          user_id: userId,
          display_name: googleName,
          avatar: googleAvatar,
          preferences: defaultProfile.preferences,
          watch_preferences: defaultProfile.watchPreferences
        })
        .select()
        .single();

      if (createError) {
        throw new Error(`Failed to create user profile: ${createError.message}`);
      }

      // Track profile creation
      posthogService.track('user_profile_created', {}, userId);

      logger.info('User profile created', { userId });
      return this.mapDbToProfile(created);
    } catch (error) {
      logger.error('Error getting/creating user profile:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Get user profile
   */
  async getProfile(userId: string): Promise<UserProfile | null> {
    try {
      const { data, error } = await this.getDb()
        .from('user_profiles')
        .select('*')
        .eq('user_id', userId)
        .single();

      if (error && error.code !== 'PGRST116') {
        throw error;
      }

      return data ? this.mapDbToProfile(data) : null;
    } catch (error) {
      logger.error('Error getting user profile:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Update user profile
   */
  async updateProfile(userId: string, data: UpdateProfileData): Promise<UserProfile> {
    try {
      const currentProfile = await this.getOrCreateProfile(userId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const updatePayload: Record<string, any> = {
        updated_at: new Date().toISOString()
      };

      if (data.displayName && data.displayName !== currentProfile.displayName) {
        let isOnCooldown = false;
        // Skip cooldown if the current name is the default 'User' — this is first-time onboarding
        const isFirstTimeSetup = !currentProfile.displayName || currentProfile.displayName === 'User';

        if (!isFirstTimeSetup) {
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const { getRedisClient } = require('../config/redis');
            const redis = getRedisClient();
            const cooldownKey = `name_change_cooldown:${userId}`;
            isOnCooldown = await redis.get(cooldownKey);
          } catch (error) {
            logger.warn('Redis unavailable or errored for cooldown check, bypassing.', { error });
          }

          if (isOnCooldown) {
            throw new Error('RATE_LIMIT: You can only change your name once every 14 days.');
          }
        }
        updatePayload.display_name = data.displayName;
      } else if (data.displayName === currentProfile.displayName) {
        // No-op if same
      }

      if (data.username && data.username !== currentProfile.username) {
         updatePayload.username = data.username.toLowerCase();
      }

      if (data.avatar) updatePayload.avatar = data.avatar;
      if (data.bio) updatePayload.bio = data.bio;

      if (data.preferences) {
        updatePayload.preferences = {
          ...currentProfile.preferences,
          ...data.preferences
        };
        // Clean up ghost mode if it exists in old preferences
        if ('ghostMode' in updatePayload.preferences) {
          delete updatePayload.preferences.ghostMode;
        }
      }

      if (data.watchPreferences) {
        updatePayload.watch_preferences = {
          ...currentProfile.watchPreferences,
          ...data.watchPreferences
        };
      }

      const { data: updated, error } = await this.getDb()
        .from('user_profiles')
        .update(updatePayload)
        .eq('user_id', userId)
        .select()
        .single();

      if (error) {
        if (error.code === '23505' && error.message.includes('username')) {
           throw new Error('VALIDATION_ERROR: This username is already taken. Please choose another one.');
        }
        throw new Error(`Failed to update user profile: ${error.message}`);
      }

      // If name was changed successfully, set the 14-day cooldown (skip for first-time onboarding)
      const isFirstTimeSetup = !currentProfile.displayName || currentProfile.displayName === 'User';
      if (data.displayName && data.displayName !== currentProfile.displayName && !isFirstTimeSetup) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { getRedisClient } = require('../config/redis');
          const redis = getRedisClient();
          const cooldownKey = `name_change_cooldown:${userId}`;
          // 14 days in seconds: 14 * 24 * 60 * 60 = 1209600
          await redis.set(cooldownKey, '1', 'EX', 1209600);
        } catch (err: any) {
          logger.error('Failed to set name change cooldown Redis key', { userId, err });
        }
      }

      // Track profile update
      posthogService.track('user_profile_updated', {
        updatedFields: Object.keys(data)
      }, userId);

      logger.info('User profile updated successfully', { userId });
      return this.mapDbToProfile(updated);
    } catch (error) {
      logger.error('Error updating user profile:', error);
      Sentry.captureException(error);
      throw error;
    }
  }


  async deleteProfile(userId: string): Promise<boolean> {
    try {
      // 1. Clean up avatar from ImageKit if it exists
      try {
        const profile = await this.getProfile(userId);
        if (profile?.avatar) {
          await imageKitService.deleteImageByUrl(profile.avatar);
        }
      } catch (err) {
        logger.warn('Failed to delete avatar during profile deletion:', err);
      }

      const { error } = await this.getDb()
        .from('user_profiles')
        .delete()
        .eq('user_id', userId);

      if (error) {
        throw new Error(`Failed to delete user profile: ${error.message}`);
      }

      // Track profile deletion
      posthogService.track('user_profile_deleted', {}, userId);

      logger.info('User profile deleted', { userId });
      return true;
    } catch (error) {
      logger.error('Error deleting user profile:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Update user preferences
   */
  async updatePreferences(userId: string, preferences: Partial<UserPreferences>): Promise<UserProfile> {
    try {
      const currentProfile = await this.getOrCreateProfile(userId);

      const updatedPreferences = {
        ...currentProfile.preferences,
        ...preferences
      };

      const { data, error } = await this.getDb()
        .from('user_profiles')
        .update({
          preferences: updatedPreferences,
          updated_at: new Date().toISOString()
        })
        .eq('user_id', userId)
        .select()
        .single();

      if (error) {
        throw new Error(`Failed to update preferences: ${error.message}`);
      }

      // Track preferences update
      posthogService.track('user_preferences_updated', {
        updatedPreferences: Object.keys(preferences)
      }, userId);

      logger.info('User preferences updated', { userId, updatedKeys: Object.keys(preferences) });
      return this.mapDbToProfile(data);
    } catch (error) {
      logger.error('Error updating user preferences:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Update watch preferences
   */
  async updateWatchPreferences(userId: string, watchPreferences: Partial<WatchPreferences>): Promise<UserProfile> {
    try {
      const currentProfile = await this.getOrCreateProfile(userId);

      const updatedWatchPreferences = {
        ...currentProfile.watchPreferences,
        ...watchPreferences
      };

      const { data, error } = await this.getDb()
        .from('user_profiles')
        .update({
          watch_preferences: updatedWatchPreferences,
          updated_at: new Date().toISOString()
        })
        .eq('user_id', userId)
        .select()
        .single();

      if (error) {
        throw new Error(`Failed to update watch preferences: ${error.message}`);
      }

      // Track watch preferences update
      posthogService.track('user_watch_preferences_updated', {
        updatedPreferences: Object.keys(watchPreferences)
      }, userId);

      logger.info('User watch preferences updated', { userId, updatedKeys: Object.keys(watchPreferences) });
      return this.mapDbToProfile(data);
    } catch (error) {
      logger.error('Error updating user watch preferences:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Get user profiles with pagination (for admin)
   */
  async getUserProfiles(limit: number = 50, offset: number = 0): Promise<UserProfile[]> {
    try {
      const { data, error } = await this.getDb()
        .from('user_profiles')
        .select('*')
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (error) {
        throw new Error(`Failed to get user profiles: ${error.message}`);
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return data?.map((profile: any) => this.mapDbToProfile(profile)) || [];
    } catch (error) {
      logger.error('Error getting user profiles:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Get user profile statistics
   */
  async getProfileStatistics(userId: string): Promise<unknown> {
    try {
      const profile = await this.getOrCreateProfile(userId);

      // Get watch history stats
      const { data: watchHistory, error: historyError } = await this.getDb()
        .from('watch_history')
        .select('*')
        .eq('user_id', userId);

      if (historyError) {
        throw historyError;
      }

      // Get session stats
      const { data: sessions, error: sessionError } = await this.getDb()
        .from('user_sessions')
        .select('*')
        .eq('user_id', userId);

      if (sessionError) {
        throw sessionError;
      }

      const totalWatchTime = sessions?.reduce((sum: number, session: { last_progress?: number }) => sum + (session.last_progress || 0), 0) || 0;
      const uniqueContent = new Set(watchHistory?.map((entry: { content_id?: string }) => entry.content_id) || []).size;
      const favoriteContent = watchHistory?.filter((entry: { favorite?: boolean }) => entry.favorite).length || 0;

      return {
        profileCreated: profile.createdAt,
        lastProfileUpdate: profile.updatedAt,
        totalWatchTime, // in seconds
        uniqueContent,
        favoriteContent,
        sessionCount: sessions?.length || 0,
        preferences: profile.preferences,
        watchPreferences: profile.watchPreferences
      };
    } catch (error) {
      logger.error('Error getting profile statistics:', error);
      Sentry.captureException(error);
      throw error;
    }
  }

  /**
   * Get default profile structure
   */
  private getDefaultProfile(): Partial<UserProfile> {
    return {
      displayName: 'User',
      preferences: {
        language: 'en',
        region: 'US',
        maturityRating: 'PG-13',
        autoplay: true,
        subtitles: false,
        theme: 'system',
        notifications: {
          email: true,
          push: true,
          newContent: true
        }
      },
      watchPreferences: {
        preferredQuality: 'auto',
        preferredAudio: 'en',
        subtitleLanguage: 'en',
        skipIntro: false,
        skipCredits: false,
        playbackSpeed: 1.0
      }
    };
  }

  /**
   * Map database row to UserProfile interface
   */
  /**
   * Update user avatar
   */
  async updateAvatar(userId: string, imageFile: Buffer, fileName: string): Promise<string> {
    try {
      // 1. Get current profile to find old avatar
      const currentProfile = await this.getOrCreateProfile(userId);
      if (currentProfile && currentProfile.avatar) {
        // Delete old avatar in background
        imageKitService.deleteImageByUrl(currentProfile.avatar).catch(err => {
          logger.warn('Failed to delete old avatar:', err);
        });
      }

      // 2. Optimize image
      const optimizedBuffer = await sharp(imageFile)
        .resize(500, 500, { fit: 'cover' })
        .webp({ quality: 80 })
        .toBuffer();

      const safeFileName = fileName || `avatar_${Date.now()}`;
      const optimizedFileName = safeFileName.replace(/\.[^/.]+$/, "") + ".webp";

      // 3. Upload to ImageKit
      const imageUrl = await imageKitService.uploadImage(optimizedBuffer, optimizedFileName, '/user_avatars');

      if (!imageUrl) {
        throw new Error('Failed to upload image to ImageKit');
      }

      // 4. Update profile in database
      const { error } = await this.getDb()
        .from('user_profiles')
        .update({
          avatar: imageUrl,
          updated_at: new Date().toISOString()
        })
        .eq('user_id', userId);

      if (error) throw error;

      // 5. Track event
      posthogService.track('user_avatar_updated', { userId });

      // 6. Log Activity
      await userActivityService.logActivity(userId, '/settings', 'Updated Profile Picture', {
        imageUrl: imageUrl
      });

      return imageUrl;
    } catch (error) {
      logger.error('Failed to update avatar:', error);
      throw error;
    }
  }

  private mapDbToProfile(dbProfile: {
    id: string;
    user_id: string;
    username?: string;
    display_name?: string;
    avatar?: string;
    bio?: string;
    preferences?: UserPreferences;
    watch_preferences?: WatchPreferences;
    created_at: string;
    updated_at: string;
  }): UserProfile {
    const profile: UserProfile = {
      id: dbProfile.id,
      userId: dbProfile.user_id,
      preferences: dbProfile.preferences || this.getDefaultProfile().preferences!,
      watchPreferences: dbProfile.watch_preferences || this.getDefaultProfile().watchPreferences!,
      createdAt: new Date(dbProfile.created_at),
      updatedAt: new Date(dbProfile.updated_at)
    };
    if (dbProfile.username !== undefined) profile.username = dbProfile.username;
    if (dbProfile.display_name !== undefined) profile.displayName = dbProfile.display_name;
    if (dbProfile.avatar !== undefined) profile.avatar = dbProfile.avatar;
    if (dbProfile.bio !== undefined) profile.bio = dbProfile.bio;
    return profile;
  }
}

export const userProfileService = new UserProfileService();
export default userProfileService;