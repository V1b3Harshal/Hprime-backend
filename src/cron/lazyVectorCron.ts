
import cron from 'node-cron';
import { createClient } from '@supabase/supabase-js';
import axios from 'axios';
import { logger } from '../utils/logger';

const WORKER_URL = process.env.SEARCH_WORKER_URL || 'https://search.hprime.xyz';
const DAILY_BATCH = 1000; // Conservative limit to stay free (approx 33% of daily allowance)

export const initLazyVectorCron = () => {
    // Run at 3:00 AM every day
    cron.schedule('0 3 * * *', async () => {
        logger.info('🤖 Starting Lazy Vector Cron Job...');
        await processDailyBatch();
    });
    logger.info('Scheduled Lazy Vector Cron (0 3 * * *).');
};

async function processDailyBatch() {
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) return;
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);

    try {
        let processed = 0;

        // 1. Fetch Candidates (Movies first, then TV)
        const { data: movies } = await supabase
            .from('content_movies')
            .select('id, title, overview')
            .is('embedding', null)
            .limit(DAILY_BATCH);

        if (movies && movies.length > 0) {
            for (const m of movies) {
                await processItem(supabase, 'content_movies', m);
                processed++;
            }
        }

        if (processed < DAILY_BATCH) {
            const remaining = DAILY_BATCH - processed;
            const { data: tvs } = await supabase
                .from('content_tv')
                .select('id, title, overview') // ensure valid columns
                .is('embedding', null)
                .limit(remaining);

            if (tvs && tvs.length > 0) {
                for (const t of tvs) {
                    await processItem(supabase, 'content_tv', t);
                    processed++;
                }
            }
        }

        logger.info(`✅ Lazy Vector Cron Complete. Processed ${processed} items.`);

    } catch (error) {
        logger.error('Lazy Vector Cron Failed:', error);
    }
}

async function processItem(supabase: any, table: string, item: any) {
    const text = `${item.title || item.name || ''}: ${item.overview || ''}`.trim();
    if (text.length < 5) return;

    try {
        const res = await axios.post(WORKER_URL, {
            mode: 'embed',
            query: text
        });

        if (res.data?.vector) {
            await supabase.from(table).update({ embedding: res.data.vector }).eq('id', item.id);
        }
    } catch (e) {
        // Silent fail for individual items to keep churn going
    }
}
