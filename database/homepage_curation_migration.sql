-- 1. Create homepage_collections table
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

-- 2. Create daily_streaming_charts table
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

-- 3. Create scraped_title_mappings table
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

-- 4. Seed initial homepage_collections
DELETE FROM homepage_collections;

-- GLOBAL Mode Rows
INSERT INTO homepage_collections (title, source, content_type, is_large, region, position, params) VALUES
('Trending Now', 'tmdb', 'all', true, 'GLOBAL', 1, '{"endpoint": "/trending/all/week"}'),
('Popular on Streaming', 'watchmode', 'all', false, 'GLOBAL', 2, '{"limit": 20}'),
('New Releases', 'tmdb', 'movie', false, 'GLOBAL', 3, '{"endpoint": "/discover/movie", "primary_release_date.gte": "2026-03-01", "sort_by": "popularity.desc"}'),
('Top Rated Movies', 'tmdb', 'movie', false, 'GLOBAL', 4, '{"endpoint": "/discover/movie", "vote_average.gte": 8, "vote_count.gte": 1000, "sort_by": "vote_average.desc"}'),
('Top Rated TV Shows', 'tmdb', 'tv', false, 'GLOBAL', 5, '{"endpoint": "/discover/tv", "vote_average.gte": 8, "vote_count.gte": 1000, "sort_by": "vote_average.desc"}'),
('Currently Streaming on Netflix', 'watchmode', 'all', false, 'GLOBAL', 6, '{"source_ids": "203", "limit": 20}'),
('Currently Streaming on Prime Video', 'watchmode', 'all', false, 'GLOBAL', 7, '{"source_ids": "26", "limit": 20}'),
('Currently Streaming on HBO Max', 'watchmode', 'all', false, 'GLOBAL', 8, '{"source_ids": "387", "limit": 20}'),
('Currently Streaming on Apple TV+', 'watchmode', 'all', false, 'GLOBAL', 9, '{"source_ids": "371", "limit": 20}'),
('Currently Streaming on Disney+', 'watchmode', 'all', false, 'GLOBAL', 10, '{"source_ids": "337", "limit": 20}'),
('Binge Worthy Series', 'tmdb', 'tv', false, 'GLOBAL', 11, '{"endpoint": "/discover/tv", "vote_average.gte": 7.5, "sort_by": "popularity.desc"}'),
('Sci-Fi Collection', 'tmdb', 'movie', false, 'GLOBAL', 12, '{"endpoint": "/discover/movie", "with_genres": "878"}'),
('Crime Thrillers', 'tmdb', 'movie', false, 'GLOBAL', 13, '{"endpoint": "/discover/movie", "with_genres": "80,53"}'),
('Hidden Gems', 'tmdb', 'movie', false, 'GLOBAL', 14, '{"endpoint": "/discover/movie", "vote_average.gte": 7.5, "vote_count.gte": 100, "vote_count.lte": 500, "sort_by": "popularity.asc"}');

-- INDIA Mode Rows
INSERT INTO homepage_collections (title, source, content_type, is_large, region, position, params) VALUES
('Trending in India', 'watchmode', 'all', true, 'IN', 1, '{"region": "IN", "limit": 20}'),
('New on Netflix India', 'watchmode', 'all', false, 'IN', 2, '{"region": "IN", "source_ids": "203", "sort_by": "relevance_desc", "limit": 20}'),
('New on Prime Video India', 'watchmode', 'all', false, 'IN', 3, '{"region": "IN", "source_ids": "26", "sort_by": "relevance_desc", "limit": 20}'),
('New on JioCinema', 'watchmode', 'all', false, 'IN', 4, '{"region": "IN", "source_ids": "532", "limit": 20}'),
('New on Disney+ Hotstar', 'watchmode', 'all', false, 'IN', 5, '{"region": "IN", "source_ids": "337", "limit": 20}'),
('New on Apple TV+', 'watchmode', 'all', false, 'IN', 6, '{"region": "IN", "source_ids": "371", "sort_by": "relevance_desc", "limit": 20}'),
('New on SonyLIV', 'watchmode', 'all', false, 'IN', 7, '{"region": "IN", "source_ids": "323", "sort_by": "relevance_desc", "limit": 20}'),
('New on ZEE5', 'watchmode', 'all', false, 'IN', 8, '{"region": "IN", "source_ids": "232", "sort_by": "relevance_desc", "limit": 20}'),
('Top Hindi Movies', 'tmdb', 'movie', false, 'IN', 9, '{"endpoint": "/discover/movie", "with_original_language": "hi", "sort_by": "popularity.desc"}'),
('Top Hindi Series', 'tmdb', 'tv', false, 'IN', 10, '{"endpoint": "/discover/tv", "with_original_language": "hi", "sort_by": "popularity.desc"}'),
('South Indian Blockbusters', 'tmdb', 'movie', false, 'IN', 11, '{"endpoint": "/discover/movie", "with_original_language": "ta|te|ml|kn", "sort_by": "popularity.desc"}'),
('Top Tamil Movies', 'tmdb', 'movie', false, 'IN', 12, '{"endpoint": "/discover/movie", "with_original_language": "ta", "sort_by": "popularity.desc"}'),
('Top Telugu Movies', 'tmdb', 'movie', false, 'IN', 13, '{"endpoint": "/discover/movie", "with_original_language": "te", "sort_by": "popularity.desc"}'),
('Top Malayalam Movies', 'tmdb', 'movie', false, 'IN', 14, '{"endpoint": "/discover/movie", "with_original_language": "ml", "sort_by": "popularity.desc"}'),
('Indian Crime Thrillers', 'tmdb', 'movie', false, 'IN', 15, '{"endpoint": "/discover/movie", "with_origin_country": "IN", "with_genres": "80,53"}'),
('Family Watch', 'tmdb', 'movie', false, 'IN', 16, '{"endpoint": "/discover/movie", "with_genres": "10751,35", "certification_country": "IN", "certification": "U"}');
