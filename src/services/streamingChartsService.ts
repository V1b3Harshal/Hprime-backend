import { getDb } from '../config/database';
import { logger } from '../utils/logger';
import httpClient, { TMDB_API_URL } from '../utils/httpClient';
import { TMDB_API_KEY, FIRECRAWL_API_KEY } from '../config/environment';

export interface ScrapedChartItem {
  rank: number;
  title: string;
  media_type: 'movie' | 'tv';
  platform: string;
  days_in_chart?: number;
  trend?: string;
}

export class StreamingChartsService {
  private static instance: StreamingChartsService;

  private constructor() {}

  public static getInstance(): StreamingChartsService {
    if (!StreamingChartsService.instance) {
      StreamingChartsService.instance = new StreamingChartsService();
    }
    return StreamingChartsService.instance;
  }

  private db() {
    return getDb();
  }

  /**
   * Normalizes scraped platform names to canonical names
   */
  private normalizePlatform(platform: string, region: string): string {
    const p = platform.toLowerCase().trim();
    if (p.includes('netflix')) return 'Netflix';
    if (p.includes('prime') || p.includes('amazon')) return 'Amazon Prime';
    if (p.includes('disney') || p.includes('hotstar')) {
      return region === 'IN' ? 'Disney+ Hotstar' : 'Disney+';
    }
    if (p.includes('jio')) return 'JioCinema';
    if (p.includes('hbo') || p.includes('max')) return 'HBO Max';
    if (p.includes('apple')) return 'Apple TV+';
    // Capitalize first letter of each word as fallback
    return platform
      .split(' ')
      .map(w => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  }

  /**
   * Resolves a scraped title to a TMDB ID.
   * Utilizes the scraped_title_mappings cache to avoid duplicate API searches.
   */
  public async resolveTmdbId(title: string, mediaType: 'movie' | 'tv'): Promise<number | null> {
    try {
      // 1. Check database cache
      const { data: cached, error: cacheError } = await this.db()
        .from('scraped_title_mappings')
        .select('tmdb_id')
        .eq('scraped_title', title)
        .maybeSingle();

      if (cacheError) {
        logger.warn(`Error querying title mapping cache for "${title}": ${cacheError.message}`);
      }

      if (cached) {
        logger.info(`🎯 Cache Hit: Resolved "${title}" -> TMDB ID ${cached.tmdb_id}`);
        return cached.tmdb_id;
      }

      // 2. Query TMDB Search API
      if (!TMDB_API_KEY) {
        logger.warn(`TMDB_API_KEY not configured, cannot search for title: ${title}`);
        return null;
      }

      const searchType = mediaType === 'tv' ? 'tv' : 'movie';
      logger.info(`🔍 Cache Miss: Searching TMDB for "${title}" (${searchType})`);
      
      const response = await httpClient.get(`${TMDB_API_URL}/search/${searchType}`, {
        params: {
          api_key: TMDB_API_KEY,
          query: title,
        },
      });

      const results = response.data?.results;
      if (!results || results.length === 0) {
        logger.warn(`❌ No TMDB search results found for "${title}"`);
        
        // Save null to avoid repeatedly searching for invalid/unmappable titles
        await this.db().from('scraped_title_mappings').upsert({
          scraped_title: title,
          tmdb_id: null,
          media_type: mediaType,
        }, { onConflict: 'scraped_title' });

        return null;
      }

      const tmdbId = results[0].id;
      logger.info(`✅ TMDB Match found for "${title}": ID ${tmdbId}`);

      // 3. Cache the mapping
      await this.db().from('scraped_title_mappings').upsert({
        scraped_title: title,
        tmdb_id: tmdbId,
        media_type: mediaType,
      }, { onConflict: 'scraped_title' });

      return tmdbId;
    } catch (error: any) {
      logger.error(`Error resolving TMDB ID for "${title}": ${error.message || error}`);
      return null;
    }
  }

  /**
   * Ingests the streaming charts for a given region by scraping FlixPatrol using Firecrawl.
   */
  public async ingestChartsForRegion(region: 'IN' | 'GLOBAL'): Promise<void> {
    if (!FIRECRAWL_API_KEY) {
      logger.warn('FIRECRAWL_API_KEY not configured, skipping charts ingestion');
      return;
    }

    const url = region === 'IN' 
      ? 'https://flixpatrol.com/top10/streaming/india/' 
      : 'https://flixpatrol.com/top10/streaming/united-states/';

    logger.info(`🤖 Ingesting daily charts for region: ${region} from ${url}`);

    try {
      // 1. Scraping via Firecrawl using Structured Output (with 3 retries for robustness)
      let response: any = null;
      let attempts = 3;
      let lastError: any = null;

      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          logger.info(`Scraping attempt ${attempt}/${attempts} for region ${region}...`);
          response = await httpClient.post('https://api.firecrawl.dev/v1/scrape', {
            url,
            formats: ['json'],
            jsonOptions: {
              schema: {
                type: 'object',
                properties: {
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        rank: { type: 'integer' },
                        title: { type: 'string' },
                        media_type: { type: 'string', enum: ['movie', 'tv'] },
                        platform: { type: 'string' },
                        days_in_chart: { type: 'integer' },
                        trend: { type: 'string' }
                      },
                      required: ['rank', 'title', 'media_type', 'platform']
                    }
                  }
                },
                required: ['items']
              }
            }
          }, {
            headers: {
              'Authorization': `Bearer ${FIRECRAWL_API_KEY}`,
              'Content-Type': 'application/json'
            },
            timeout: 120000
          });

          if (response?.data?.success) {
            break;
          } else {
            throw new Error(`Firecrawl success flag was false: ${JSON.stringify(response?.data)}`);
          }
        } catch (error: any) {
          lastError = error;
          logger.warn(`Scrape attempt ${attempt} failed: ${error.message || error}`);
          if (attempt < attempts) {
            await new Promise(resolve => setTimeout(resolve, 5000));
          }
        }
      }

      if (!response?.data?.success) {
        throw new Error(`Firecrawl scraping failed after ${attempts} attempts: ${lastError?.message || lastError}`);
      }

      const items: ScrapedChartItem[] = response.data?.data?.json?.items || [];
      logger.info(`Successfully scraped ${items.length} chart items for ${region}`);

      if (items.length === 0) {
        logger.warn(`No items extracted from FlixPatrol for ${region}`);
        return;
      }

      // 2. Resolve TMDB IDs for each title
      const resolvedItems = [];
      for (const item of items) {
        const tmdbId = await this.resolveTmdbId(item.title, item.media_type);
        resolvedItems.push({
          ...item,
          normalizedPlatform: this.normalizePlatform(item.platform, region),
          tmdbId
        });
      }

      // 3. Clear existing charts for the region
      logger.info(`Clearing old charts for region ${region}...`);
      const { error: deleteError } = await this.db()
        .from('daily_streaming_charts')
        .delete()
        .eq('region', region);

      if (deleteError) {
        throw new Error(`Failed to clear daily charts: ${deleteError.message}`);
      }

      // 4. Insert new charts
      logger.info(`Inserting ${resolvedItems.length} resolved chart entries...`);
      const { error: insertError } = await this.db()
        .from('daily_streaming_charts')
        .insert(
          resolvedItems.map(it => ({
            platform: it.normalizedPlatform,
            media_type: it.media_type,
            region,
            rank: it.rank,
            title: it.title,
            tmdb_id: it.tmdbId,
            days_in_chart: it.days_in_chart || 1,
            trend: it.trend || 'new'
          }))
        );

      if (insertError) {
        throw new Error(`Failed to insert daily charts: ${insertError.message}`);
      }

      logger.info(`✅ Successfully ingested daily streaming charts for region: ${region}`);
    } catch (error: any) {
      logger.error(`Failed to ingest charts for region ${region}: ${error.message || error}`);
    }
  }

  /**
   * Run ingestion for all configured regions
   */
  public async ingestAllCharts(): Promise<void> {
    logger.info('🚀 Triggering full daily charts ingestion...');
    await this.ingestChartsForRegion('IN');
    await this.ingestChartsForRegion('GLOBAL');
    logger.info('🏁 Daily charts ingestion completed');
  }
}

export const streamingChartsService = StreamingChartsService.getInstance();
