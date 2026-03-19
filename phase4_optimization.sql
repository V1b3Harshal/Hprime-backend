-- 1. Add 'genres' column to store arrays like ['Action', 'Adventure']
ALTER TABLE content_movies ADD COLUMN IF NOT EXISTS genres text[];
ALTER TABLE content_tv ADD COLUMN IF NOT EXISTS genres text[];

-- 2. Drop existing generated column to recreate it with new definition
ALTER TABLE content_movies DROP COLUMN IF EXISTS search_text;
ALTER TABLE content_tv DROP COLUMN IF EXISTS search_text;

-- 3. Recreate search_text INCLUDING genres
-- We verify the syntax: GENERATED ALWAYS AS (...) STORED
ALTER TABLE content_movies ADD COLUMN search_text text GENERATED ALWAYS AS (
  lower(
    title || ' ' || 
    coalesce(overview, '') || ' ' || 
    array_to_string(coalesce(actors, ARRAY[]::text[]), ' ') || ' ' || 
    array_to_string(coalesce(directors, ARRAY[]::text[]), ' ') || ' ' || 
    array_to_string(coalesce(genres, ARRAY[]::text[]), ' ')
  )
) STORED;

ALTER TABLE content_tv ADD COLUMN search_text text GENERATED ALWAYS AS (
  lower(
    title || ' ' || 
    coalesce(overview, '') || ' ' || 
    array_to_string(coalesce(actors, ARRAY[]::text[]), ' ') || ' ' || 
    array_to_string(coalesce(directors, ARRAY[]::text[]), ' ') || ' ' || 
    array_to_string(coalesce(genres, ARRAY[]::text[]), ' ')
  )
) STORED;

-- 4. Re-create the index
CREATE INDEX IF NOT EXISTS idx_content_movies_search ON content_movies USING GIN (search_text gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_content_tv_search ON content_tv USING GIN (search_text gin_trgm_ops);

-- 5. Update Search Function with 'sort_by_popularity' flag
DROP FUNCTION IF EXISTS search_all_content(text);
-- Also drop the version from previous fix if signature was different
DROP FUNCTION IF EXISTS search_all_content(text, boolean);

CREATE OR REPLACE FUNCTION search_all_content(search_query text, sort_by_popularity boolean DEFAULT false)
RETURNS TABLE (
  id integer,
  title text,
  media_type text,
  poster_path text,
  popularity float8,
  release_date text,
  sim real
) 
LANGUAGE plpgsql
AS $$
DECLARE
  v_is_latest boolean;
  v_query text;
BEGIN
  -- Check 'latest' intent
  v_is_latest := search_query ~* 'latest';
  v_query := lower(trim(regexp_replace(search_query, 'latest', '', 'gi')));
  
  -- Handle empty query after stripping 'latest'
  IF length(v_query) = 0 THEN
      RETURN QUERY
      SELECT 
        m.id::integer, m.title::text, 'movie'::text, m.poster_path::text, m.popularity::float8, m.release_date::text, 0.0::real
      FROM content_movies m
      UNION ALL
      SELECT 
        t.id::integer, t.title::text, 'tv'::text, t.poster_path::text, t.popularity::float8, t.first_air_date::text, 0.0::real
      FROM content_tv t
      ORDER BY release_date DESC NULLS LAST, popularity DESC
      LIMIT 20;
      RETURN;
  END IF;

  RETURN QUERY
  SELECT * FROM (
      SELECT 
        m.id::integer, m.title::text, 'movie'::text, m.poster_path::text, m.popularity::float8, m.release_date::text,
        similarity(m.search_text, v_query)::real as sim
      FROM content_movies m
      WHERE m.search_text % v_query
      UNION ALL
      SELECT 
        t.id::integer, t.title::text, 'tv'::text, t.poster_path::text, t.popularity::float8, t.first_air_date::text,
        similarity(t.search_text, v_query)::real as sim
      FROM content_tv t
      WHERE t.search_text % v_query
  ) results
  ORDER BY 
    -- 1. Latest override
    CASE WHEN v_is_latest THEN results.release_date END DESC NULLS LAST,
    -- 2. Genre vs Normal Sort
    CASE WHEN sort_by_popularity THEN results.popularity ELSE results.sim END DESC,
    -- 3. Tie-breakers
    results.popularity DESC
  LIMIT 20;
END;
$$;
