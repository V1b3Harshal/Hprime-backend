-- Enable the extension for fuzzy matching (typos)
create extension if not exists pg_trgm;

-- Upgrade Movies Table
ALTER TABLE content_movies 
ADD COLUMN IF NOT EXISTS actors text[],
ADD COLUMN IF NOT EXISTS directors text[];

-- Upgrade TV Table
ALTER TABLE content_tv
ADD COLUMN IF NOT EXISTS actors text[],
ADD COLUMN IF NOT EXISTS directors text[];

-- Create immutable function to generate search text
CREATE OR REPLACE FUNCTION generate_search_vector(title text, overview text, genres text[], directors text[], actors text[])
RETURNS text AS $$
BEGIN
  -- We concatenate Title (Important), Directors (Important), Genres, and Actors
  -- Overview is included but we process it to handle nulls
  RETURN lower(
    coalesce(title, '') || ' ' || 
    array_to_string(coalesce(genres, ARRAY[]::text[]), ' ') || ' ' || 
    array_to_string(coalesce(directors, ARRAY[]::text[]), ' ') || ' ' || 
    array_to_string(coalesce(actors, ARRAY[]::text[]), ' ') || ' ' ||
    coalesce(overview, '')
  );
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Add generated column to Movies
ALTER TABLE content_movies 
DROP COLUMN IF EXISTS search_text; -- Drop if exists to recreate with new definition

ALTER TABLE content_movies 
ADD COLUMN search_text text 
GENERATED ALWAYS AS (
  generate_search_vector(title, overview, genre_names, directors, actors) 
) STORED;

-- Add generated column to TV (TV usually has 'creators' but we will map to directors/creators in ingestion)
ALTER TABLE content_tv 
DROP COLUMN IF EXISTS search_text;

ALTER TABLE content_tv 
ADD COLUMN search_text text 
GENERATED ALWAYS AS (
  generate_search_vector(title, overview, genre_names, directors, actors) 
) STORED;

-- Create GIN Indexes (Auto-correct magic)
DROP INDEX IF EXISTS idx_movies_search_text;
CREATE INDEX idx_movies_search_text ON content_movies USING GIN (search_text gin_trgm_ops);

DROP INDEX IF EXISTS idx_tv_search_text;
CREATE INDEX idx_tv_search_text ON content_tv USING GIN (search_text gin_trgm_ops);

-- Search Function (RPC)
CREATE OR REPLACE FUNCTION search_all_content(search_query text)
RETURNS TABLE (
  id integer,
  title text,
  media_type text,
  poster_path text,
  popularity float,
  release_date text,
  similarity float
) 
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY
  SELECT 
    m.id, 
    m.title, 
    'movie' as media_type, 
    m.poster_path, 
    m.popularity, 
    m.release_date,
    similarity(m.search_text, search_query) as sim
  FROM content_movies m
  WHERE m.search_text % search_query
  UNION ALL
  SELECT 
    t.id, 
    t.title, 
    'tv' as media_type, 
    t.poster_path, 
    t.popularity, 
    t.first_air_date as release_date,
    similarity(t.search_text, search_query) as sim
  FROM content_tv t
  WHERE t.search_text % search_query
  ORDER BY sim DESC, popularity DESC
  LIMIT 20;
END;
$$;
