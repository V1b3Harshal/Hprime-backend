
import { config } from 'dotenv';
import { validateEnvironment } from '../src/config/environment';

config();

try {
    console.log('Validating environment variables...');
    validateEnvironment();
    console.log('✅ Environment validation passed successfully!');
} catch (error: any) {
    console.error('❌ Environment validation failed:');
    console.error(error.message);
    process.exit(1);
}
