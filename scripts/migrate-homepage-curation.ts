export {};
const PAT = 'sbp_e550950b8cceb2ea5ce80e3e91abfff183bfa897';
const PROJECT_REF = 'avjztlppbdvwtohcskmz';

async function runSQL(sql: string): Promise<unknown> {
    const res = await fetch(`https://api.supabase.com/v1/projects/${PROJECT_REF}/database/query`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${PAT}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: sql }),
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(`API error ${res.status}: ${text}`);
    }
    return res.json();
}

async function main() {
    console.log('1. Creating homepage_collections table...');
    await runSQL(`
        CREATE TABLE IF NOT EXISTS homepage_collections (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            title VARCHAR(255) NOT NULL,
            source VARCHAR(50) NOT NULL,
            content_type VARCHAR(50) NOT NULL DEFAULT 'all',
            is_large BOOLEAN DEFAULT false,
            region VARCHAR(10) NOT NULL DEFAULT 'GLOBAL',
            position INT NOT NULL,
            active BOOLEAN DEFAULT true,
            params JSONB DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
            updated_at TIMESTAMPTZ DEFAULT now() NOT NULL
        );
        
        -- Enable RLS and add SELECT policy for public/authenticated read
        ALTER TABLE homepage_collections ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS "Allow public read of collections" ON homepage_collections;
        CREATE POLICY "Allow public read of collections" ON homepage_collections 
            FOR SELECT USING (true);
            
        -- Index for fast regional checks
        CREATE INDEX IF NOT EXISTS idx_homepage_collections_region ON homepage_collections(region, active);
    `);
    console.log('Done.');

    console.log('2. Creating daily_streaming_charts table...');
    await runSQL(`
        CREATE TABLE IF NOT EXISTS daily_streaming_charts (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            platform VARCHAR(50) NOT NULL,
            media_type VARCHAR(20) NOT NULL,
            region VARCHAR(10) NOT NULL,
            rank INT NOT NULL,
            title VARCHAR(255) NOT NULL,
            tmdb_id INT,
            days_in_chart INT DEFAULT 1,
            trend VARCHAR(20) DEFAULT 'new',
            scraped_at TIMESTAMPTZ DEFAULT now() NOT NULL
        );
        
        -- Enable RLS and add SELECT policy
        ALTER TABLE daily_streaming_charts ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS "Allow public read of charts" ON daily_streaming_charts;
        CREATE POLICY "Allow public read of charts" ON daily_streaming_charts 
            FOR SELECT USING (true);
            
        -- Index for lookup
        CREATE INDEX IF NOT EXISTS idx_daily_charts_query ON daily_streaming_charts(region, platform, media_type);
    `);
    console.log('Done.');

    console.log('3. Creating scraped_title_mappings table...');
    await runSQL(`
        CREATE TABLE IF NOT EXISTS scraped_title_mappings (
            scraped_title VARCHAR(255) PRIMARY KEY,
            tmdb_id INT NOT NULL,
            media_type VARCHAR(20) NOT NULL,
            created_at TIMESTAMPTZ DEFAULT now() NOT NULL
        );
        
        -- Enable RLS (admin service key writes/reads anyway)
        ALTER TABLE scraped_title_mappings ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS "Allow public read of title mappings" ON scraped_title_mappings;
        CREATE POLICY "Allow public read of title mappings" ON scraped_title_mappings 
            FOR SELECT USING (true);
    `);
    console.log('Done.');

    console.log('4. Seeding initial homepage_collections...');
    await runSQL(`
        -- Clear existing to allow clean run
        DELETE FROM homepage_collections;

        -- GLOBAL Mode Rows
        INSERT INTO homepage_collections (title, source, content_type, is_large, region, position, params) VALUES
        ('Trending Movies', 'tmdb', 'movie', true, 'GLOBAL', 1, '{"endpoint": "/trending/movie/day"}'),
        ('Trending TV Shows', 'tmdb', 'tv', false, 'GLOBAL', 2, '{"endpoint": "/trending/tv/day"}'),
        ('Popular on Netflix', 'watchmode', 'all', false, 'GLOBAL', 3, '{"source_ids": "203", "limit": 20}'),
        ('Trending on Prime Video', 'watchmode', 'all', false, 'GLOBAL', 4, '{"source_ids": "26", "limit": 20}'),
        ('Blockbuster Sci-Fi & Fantasy', 'tmdb', 'movie', false, 'GLOBAL', 5, '{"endpoint": "/discover/movie", "with_genres": "878,14"}');

        -- INDIA Mode Rows
        INSERT INTO homepage_collections (title, source, content_type, is_large, region, position, params) VALUES
        ('Trending in India', 'tmdb', 'movie', true, 'IN', 1, '{"endpoint": "/discover/movie", "with_original_language": "te|hi|ta|ml|kn", "sort_by": "popularity.desc"}'),
        ('Binge Worthy TV Shows', 'tmdb', 'tv', false, 'IN', 2, '{"endpoint": "/trending/tv/day"}'),
        ('Trending on Netflix India', 'watchmode', 'all', false, 'IN', 3, '{"source_ids": "203", "limit": 20}'),
        ('Popular on Amazon Prime India', 'watchmode', 'all', false, 'IN', 4, '{"source_ids": "26", "limit": 20}'),
        ('Bollywood Blockbusters', 'tmdb', 'movie', false, 'IN', 5, '{"endpoint": "/discover/movie", "with_original_language": "hi", "sort_by": "popularity.desc"}');
    `);
    console.log('Seed Done.');
}

main().catch(console.error);
