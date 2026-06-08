import cron from 'node-cron';
import { logger } from '../utils/logger';
import { getSupabase } from '../config/supabase';

export class CronService {
    private static instance: CronService;

    private constructor() { }

    public static getInstance(): CronService {
        if (!CronService.instance) {
            CronService.instance = new CronService();
        }
        return CronService.instance;
    }

    public init(): void {
        logger.info('Initializing Cron Service...');

        // 1. Supabase Keep-Alive Heartbeat (Runs every 3 days at 4:00 AM)
        cron.schedule('0 4 */3 * *', async () => {
            logger.info('💓 Running Supabase Keep-Alive Heartbeat...');
            try {
                const supabase = getSupabase();
                if (!supabase) {
                    logger.warn('Supabase client not initialized, skipping heartbeat');
                    return;
                }

                // Simple lightweight query to activity the project
                const { error } = await supabase.from('users').select('id').limit(1);

                if (error) {
                    logger.error('Supabase Heartbeat Query Failed:', error.message);
                } else {
                    logger.info('✅ Supabase Heartbeat Successful - Project kept active');
                }
            } catch (error) {
                logger.error('Supabase Heartbeat Process Failed:', error);
            }
        });

        // 2. Clean old admin notifications (Runs every day at 3:00 AM)
        cron.schedule('0 3 * * *', async () => {
            logger.info('🧹 Running Admin Notifications Auto-cleanup...');
            try {
                // Need to import getSupabaseServiceClient or just require it
                const { getSupabaseServiceClient } = require('../config/supabase');
                const supabaseAdmin = getSupabaseServiceClient();
                
                const thirtyDaysAgo = new Date();
                thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
                
                const { error, count } = await supabaseAdmin
                    .from('admin_notifications')
                    .delete({ count: 'exact' })
                    .lt('created_at', thirtyDaysAgo.toISOString());
                    
                if (error) {
                    logger.error('Failed to clean old admin notifications:', error.message);
                } else {
                    logger.info(`✅ Cleaned up old admin notifications. Removed: ${count || 0}`);
                }
            } catch (error) {
                logger.error('Auto-cleanup process failed:', error);
            }
        });

        logger.info('Cron Service Initialized. Jobs scheduled: [Supabase Keep-Alive, Admin Alerts Cleanup]');
    }
}

export const cronService = CronService.getInstance();
