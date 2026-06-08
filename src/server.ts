// eslint-disable-next-line @typescript-eslint/no-require-imports
require('dotenv').config();
import { validateEnvironment, validateBackendIntegration } from './config/environment';
import { logger } from './utils/logger';
import { App } from './app';

// Load environment variables
try {
  validateEnvironment();
  validateBackendIntegration();
} catch (error) {
  logger.error('Environment validation failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
}

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  logger.error('Uncaught Exception:', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

// Start the application
const app = new App();
app.start();
