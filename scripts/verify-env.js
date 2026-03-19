
require('dotenv').config();
const { validateEnvironment } = require('./src/config/environment');

try {
    console.log('Validating environment variables...');
    validateEnvironment();
    console.log('✅ Environment validation passed successfully!');
} catch (error) {
    console.error('❌ Environment validation failed:');
    console.error(error.message);
    process.exit(1);
}
