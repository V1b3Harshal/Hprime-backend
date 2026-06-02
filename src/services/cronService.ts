import cron from 'node-cron';
import { logger } from '../utils/logger';
import { getSupabase } from '../config/supabase';
import { streamingChartsService } from './streamingChartsService';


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

        // 2. Daily FlixPatrol Charts Ingestion (Runs every day at 2:00 AM)
        cron.schedule('0 2 * * *', async () => {
            logger.info('⏰ Running Daily FlixPatrol Charts Ingestion...');
            try {
                await streamingChartsService.ingestAllCharts();
                logger.info('✅ Daily FlixPatrol Charts Ingestion Successful');
            } catch (error) {
                logger.error('❌ Daily FlixPatrol Charts Ingestion Failed:', error);
            }
        });

        logger.info('Cron Service Initialized. Jobs scheduled: [Supabase Keep-Alive, FlixPatrol Ingestion]');
    }
}

export const cronService = CronService.getInstance();
