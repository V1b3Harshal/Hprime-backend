// Supabase database configuration
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { getSupabase } from './supabase';

const logger = {
  info: console.log,
  error: console.error,
  warn: console.warn
};

let supabaseClient: SupabaseClient | null = null;

export const connectToDatabase = async () => {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
    throw new Error('Supabase configuration missing. Please set SUPABASE_URL and SUPABASE_SECRET_KEY');
  }

  try {
    supabaseClient = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SECRET_KEY,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false // Backend only
        },
        global: {
          headers: {
            'User-Agent': 'Movie-Streaming-Backend/1.0'
          }
        }
      }
    );

    // Test connection with a simple query
    const { error } = await supabaseClient.from('user_profiles').select('id').limit(1);

    if (error) {
      // If users table doesn't exist or other error, try a very basic check that doesn't depend on tables
      // Note: The 'PGRST116' etc codes might vary, but we just want to ensure we can reach Supabase
      logger.warn('Initial DB check failed (users table might be missing), verifying auth service connectivity:', error.message);

      // Fallback: Check if we can reach the auth service (does not require database tables to be set up yet for basic connectivity)
      const { error: authError } = await supabaseClient.auth.getSession();

      if (authError) {
        throw new Error(`Auth service connectivity failed: ${authError.message}`);
      }
      logger.info('Supabase Auth service connected (Database tables might not be ready)');
    } else {
      logger.info('Supabase database connected successfully');
    }

    logger.info('Connected to Supabase successfully');
    return supabaseClient;

  } catch (error: any) {
    logger.error('Failed to connect to Supabase:', {
      message: error instanceof Error ? error.message : String(error),
      code: error?.code,
      status: error?.status
    });

    // Provide helpful error messages
    if (error?.message?.includes('invalid url')) {
      throw new Error('Invalid SUPABASE_URL format. Please check your configuration.');
    }

    if (error?.message?.includes('invalid key')) {
      throw new Error('Invalid SUPABASE_SECRET_KEY. Please check your configuration.');
    }

    throw new Error(`Database connection failed: ${error instanceof Error ? error.message : String(error)}`);
  }
};

export const getDb = () => {
  if (!supabaseClient) {
    throw new Error('Database not connected. Call connectToDatabase() first.');
  }

  // Check if client is still valid
  if (!supabaseClient?.auth) {
    throw new Error('Database client is invalid. Please reconnect.');
  }

  return supabaseClient;
};

export const getDatabaseStatus = () => {
  // Use the same client that's initialized in supabase.ts
  const client = getSupabase();
  return {
    isConnected: !!client,
    type: 'Supabase PostgreSQL',
    environment: process.env.NODE_ENV || 'development'
  };
};

export default {
  connectToDatabase,
  getDb,
  getDatabaseStatus
};