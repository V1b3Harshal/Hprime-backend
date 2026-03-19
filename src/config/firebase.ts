import * as admin from 'firebase-admin';
import { logger } from '../utils/logger';

export const initFirebase = () => {
    try {
        if (!admin.apps.length) {
            // Check if service account is provided via env var path or raw json
            const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
            const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

            // Check for individual env vars (providers-backend style)
            const projectId = process.env.FIREBASE_PROJECT_ID;
            const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
            const privateKey = process.env.FIREBASE_PRIVATE_KEY;

            if (projectId && clientEmail && privateKey) {
                admin.initializeApp({
                    credential: admin.credential.cert({
                        projectId,
                        clientEmail,
                        privateKey: privateKey.replace(/\\n/g, '\n') // Handle escaped newlines
                    })
                });
                logger.info(`Firebase Admin initialized with individual env vars (project: ${projectId})`);
            } else if (serviceAccountJson && serviceAccountJson !== '{}') {
                const serviceAccount = JSON.parse(serviceAccountJson);
                admin.initializeApp({
                    credential: admin.credential.cert(serviceAccount)
                });
                logger.info('Firebase Admin initialized with JSON config');
            } else if (serviceAccountPath) {
                // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
                const serviceAccount = require(serviceAccountPath);
                admin.initializeApp({
                    credential: admin.credential.cert(serviceAccount)
                });
                logger.info('Firebase Admin initialized with config file');
            } else {
                logger.warn('Firebase: No credentials found. Set FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY');
                // Default initialization (e.g. for GCP environment)
                admin.initializeApp();
                logger.info('Firebase Admin initialized with default credentials');
            }
        }
    } catch (error) {
        logger.error('Failed to initialize Firebase Admin:', error);
    }
};

export const getFirebaseMessaging = () => {
    if (!admin.apps.length) {
        initFirebase();
    }
    if (!admin.apps.length) {
        throw new Error('Firebase Admin SDK failed to initialize. Check your FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY env vars.');
    }
    return admin.messaging();
};
