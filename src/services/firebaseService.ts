import { getFirebaseMessaging } from '../config/firebase';
import { logger } from '../utils/logger';

class FirebaseService {
    private static instance: FirebaseService;

    private constructor() { }

    public static getInstance(): FirebaseService {
        if (!FirebaseService.instance) {
            FirebaseService.instance = new FirebaseService();
        }
        return FirebaseService.instance;
    }

    /**
     * Send a notification to specific devices/tokens
     */
    async sendNotificationToDevices(tokens: string[], notification: { title: string; body: string; data?: any; imageUrl?: string }) {
        if (!tokens || tokens.length === 0) return { success: false, error: 'No tokens provided' };

        try {
            const messaging = getFirebaseMessaging();

            const message: any = {
                notification: {
                    title: notification.title,
                    body: notification.body,
                },
                data: notification.data || {},
                tokens: tokens
            };

            if (notification.imageUrl) {
                message.notification.imageUrl = notification.imageUrl;
            }

            // Multicast handles sending to multiple tokens
            // @ts-ignore
            const response = await (messaging as any).sendMulticast(message); // Cast to any to avoid type issues with older defs

            if (response.failureCount > 0) {
                logger.warn(`Firebase notification partially failed: ${response.failureCount} out of ${tokens.length} failed`);
                response.responses.forEach((resp: any, idx: number) => {
                    if (!resp.success) {
                        logger.warn(`Token ${tokens[idx]} failed: ${resp.error?.message}`);
                    }
                });
            }

            return {
                success: true,
                successCount: response.successCount,
                failureCount: response.failureCount,
                id: `firebase-multicast-${Date.now()}`
            };

        } catch (error) {
            logger.error('Firebase send error:', error);
            return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
        }
    }

    /**
     * Send to a topic (e.g. 'all_users')
     */
    async sendNotificationToTopic(topic: string, notification: { title: string; body: string; data?: any; imageUrl?: string }) {
        try {
            const messaging = getFirebaseMessaging();

            const message: any = {
                notification: {
                    title: notification.title,
                    body: notification.body,
                },
                data: notification.data || {},
                topic: topic
            };

            if (notification.imageUrl) {
                message.notification.imageUrl = notification.imageUrl;
            }

            const messageId = await messaging.send(message);
            return { success: true, id: messageId };

        } catch (error) {
            logger.error(`Firebase topic error (${topic}):`, error);
            return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
        }
    }

    getStatus() {
        return {
            provider: 'firebase',
            initialized: true
        };
    }
}

export const firebaseService = FirebaseService.getInstance();
