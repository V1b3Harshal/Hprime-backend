// Sentry error tracking configuration
import * as Sentry from '@sentry/node';
import { logger } from '../utils/logger';

export const initSentry = () => {
  if (!process.env.SENTRY_DSN) {
    logger.warn('SENTRY_DSN not configured, skipping Sentry initialization');
    return;
  }

  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'development',

    // Performance monitoring
    // Tracing: Sample 1% of transactions regardless of environment to save quota
    tracesSampleRate: 0.01,

    // Error sampling
    // Errors: Capture 100% of errors (Critical for debugging)
    sampleRate: 1.0,

    // Additional configuration
    beforeSend(event: any) {
      // Filter out common errors
      if (event.exception) {
        const error = event.exception.values?.[0];
        if (error && error.value?.includes('Socket closed')) {
          return null; // Ignore socket closed errors
        }
      }
      return event;
    },

    // Environment variables to send
    initialScope: {
      tags: {
        service: 'movie-streaming-backend',
        environment: process.env.NODE_ENV || 'development'
      }
    }
  });

  logger.info('Sentry initialized successfully');
};

export { Sentry };