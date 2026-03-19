// Email service removed - now using Supabase's built-in email verification and password reset
// This file is kept for backwards compatibility but all functionality has been removed

import { logger } from '../utils/logger';

export const initEmailService = () => {
  logger.info('Email service removed - using Supabase built-in email verification');
};

// Legacy exports for backwards compatibility
export const getResendClient = () => {
  throw new Error('Email service has been removed - using Supabase built-in email verification');
};

export const emailService = {
  sendVerificationEmail: () => {
    throw new Error('Email service has been removed - using Supabase built-in email verification');
  },
  sendWelcomeEmail: () => {
    throw new Error('Email service has been removed - using Supabase built-in email verification');
  },
  sendPasswordResetEmail: () => {
    throw new Error('Email service has been removed - using Supabase built-in email verification');
  }
};

export default emailService;