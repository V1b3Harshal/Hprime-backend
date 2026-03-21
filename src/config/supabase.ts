// Supabase configuration and client
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { logger } from '../utils/logger';

let supabaseClient: SupabaseClient | null = null;
let supabaseServiceClient: SupabaseClient | null = null;

export const initSupabase = () => {
  // REF: Now checking for SUPABASE_PUBLISHABLE_KEY (formerly SUPABASE_ANON_KEY)
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_PUBLISHABLE_KEY) {
    logger.warn('Supabase configuration missing (SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY), skipping initialization');
    return;
  }

  try {
    supabaseClient = createClient(
      process.env.SUPABASE_URL,
      // REF: Using the new Publishable Key
      process.env.SUPABASE_PUBLISHABLE_KEY,
      {
        auth: {
          autoRefreshToken: true,
          persistSession: false, // Since this is backend only
          detectSessionInUrl: false
        }
      }
    );

    logger.info('Supabase client initialized successfully');

    // REF: Initialization uses SUPABASE_SECRET_KEY (formerly SERVICE_ROLE_KEY)
    if (process.env.SUPABASE_SECRET_KEY) {
      supabaseServiceClient = createClient(
        process.env.SUPABASE_URL!,
        process.env.SUPABASE_SECRET_KEY,
        {
          auth: {
            autoRefreshToken: false,
            persistSession: false
          }
        }
      );
      logger.info('Supabase admin client initialized (bypasses RLS)');
    } else {
      logger.warn('SUPABASE_SECRET_KEY not set - admin client unavailable');
    }
  } catch (error) {
    logger.error('Failed to initialize Supabase:', error);
  }
};

export const getSupabase = () => {
  if (!supabaseClient) {
    logger.warn('Supabase not initialized, returning null client');
    return null;
  }
  return supabaseClient;
};

export const getSupabaseServiceClient = () => {
  if (!supabaseServiceClient) {
    throw new Error('Supabase admin client not initialized. Set SUPABASE_SECRET_KEY environment variable.');
  }
  return supabaseServiceClient;
};

// Enhanced database operations using Supabase
export const supabaseOperations = {
  // User management
  async getUser(userId: string) {
    const client = getSupabase();
    if (!client) return null;

    try {
      const { data, error } = await client
        .from('user_profiles')
        .select('*')
        .eq('id', userId)
        .single();

      if (error) throw error;
      return data;
    } catch (error) {
      logger.error('Failed to get user:', error);
      return null;
    }
  },

  async createUser(userData: unknown) {
    const client = getSupabase();
    if (!client) return null;

    try {
      const { data, error } = await client
        .from('user_profiles')
        .insert([userData])
        .select()
        .single();

      if (error) throw error;
      return data;
    } catch (error) {
      logger.error('Failed to create user:', error);
      return null;
    }
  },

  // Watch history
  async getWatchHistory(userId: string) {
    const client = getSupabase();
    if (!client) return [];

    try {
      const { data, error } = await client
        .from('watch_history')
        .select('*')
        .eq('user_id', userId)
        .order('watched_at', { ascending: false });

      if (error) throw error;
      return data || [];
    } catch (error) {
      logger.error('Failed to get watch history:', error);
      return [];
    }
  },

  async addWatchHistory(entry: unknown) {
    const client = getSupabase();
    if (!client) return false;

    try {
      const { error } = await client
        .from('watch_history')
        .insert([entry]);

      if (error) throw error;
      return true;
    } catch (error) {
      logger.error('Failed to add watch history:', error);
      return false;
    }
  },

  // NOTE: User preferences are now stored in user_profiles.preferences (JSONB)
  // The separate user_preferences table is deprecated and can be dropped

  // Analytics events
  async trackAnalyticsEvent(eventName: string, properties: unknown) {
    const client = getSupabase();
    if (!client) return false;

    try {
      const { error } = await client
        .from('analytics_events')
        .insert([{
          event_name: eventName,
          properties,
          timestamp: new Date().toISOString(),
          user_id: (properties as any).userId || null
        }]);

      if (error) throw error;
      return true;
    } catch (error) {
      logger.error('Failed to track analytics event:', error);
      return false;
    }
  }
};

export default supabaseOperations;