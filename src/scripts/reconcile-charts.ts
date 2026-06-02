import * as dotenv from 'dotenv';
import * as path from 'path';

// Load environment variables first
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import { getDb, connectToDatabase } from '../config/database';
import { streamingChartsService } from '../services/streamingChartsService';
import { logger } from '../utils/logger';

async function runReconciliation() {
  logger.info('🔄 Starting Data Reconciliation for Scraped Title Mappings...');
  await connectToDatabase();
  const db = getDb();

  // 1. Fetch all distinct title + media_type from daily_streaming_charts
  const { data: charts, error: chartsError } = await db
    .from('daily_streaming_charts')
    .select('title, media_type');

  if (chartsError) {
    logger.error(`Failed to fetch daily streaming charts: ${chartsError.message}`);
    process.exit(1);
  }

  if (!charts || charts.length === 0) {
    logger.warn('No charts found in daily_streaming_charts to reconcile.');
    process.exit(0);
  }

  // Get unique distinct combinations
  const uniqueKeys = new Map<string, { title: string; media_type: 'movie' | 'tv' }>();
  for (const row of charts) {
    const key = `${row.title}::${row.media_type}`;
    uniqueKeys.set(key, { title: row.title, media_type: row.media_type as 'movie' | 'tv' });
  }

  logger.info(`Found ${uniqueKeys.size} distinct titles to reconcile.`);

  // 2. Clear scraped_title_mappings cache to force clean resolution
  logger.info('Clearing scraped_title_mappings cache to ensure fresh resolution...');
  const { error: clearError } = await db
    .from('scraped_title_mappings')
    .delete()
    .neq('scraped_title', 'FORCE_DELETE_ALL_MARKER'); // effectively deletes all rows

  if (clearError) {
    logger.error(`Failed to clear cache: ${clearError.message}`);
    process.exit(1);
  }

  // 3. Resolve each title and update both mapping and daily_streaming_charts tables
  let successCount = 0;
  let failCount = 0;

  for (const [_, item] of uniqueKeys.entries()) {
    logger.info(`Processing: "${item.title}" (${item.media_type})`);
    
    // This will trigger search strategies & cache matching
    const tmdbId = await streamingChartsService.resolveTmdbId(item.title, item.media_type);

    if (tmdbId) {
      successCount++;
      // Update daily_streaming_charts for all matching entries of this title and media_type
      const { error: updateError } = await db
        .from('daily_streaming_charts')
        .update({ tmdb_id: tmdbId })
        .eq('title', item.title)
        .eq('media_type', item.media_type);

      if (updateError) {
        logger.error(`Failed to update daily_streaming_charts for "${item.title}": ${updateError.message}`);
      } else {
        logger.info(`✅ Successfully reconciled: "${item.title}" (${item.media_type}) -> TMDB ${tmdbId}`);
      }
    } else {
      failCount++;
      logger.warn(`❌ Could not resolve: "${item.title}" (${item.media_type})`);
      
      // Update to null in case it was incorrectly mapped before
      await db
        .from('daily_streaming_charts')
        .update({ tmdb_id: null })
        .eq('title', item.title)
        .eq('media_type', item.media_type);
    }
  }

  logger.info(`\n📊 Reconciliation Report:`);
  logger.info(`Successfully resolved: ${successCount} titles`);
  logger.info(`Failed to resolve: ${failCount} titles`);
  logger.info(`🏁 Data Reconciliation Completed.`);
  process.exit(0);
}

runReconciliation();
