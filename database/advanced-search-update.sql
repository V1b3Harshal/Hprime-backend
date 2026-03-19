-- Drop potential old function signatures AND dependent columns (CASCADE)
DROP FUNCTION IF EXISTS generate_search_vector(text, text, text[], text[], text[]) CASCADE;
DROP FUNCTION IF EXISTS generate_search_vector(text, text, text[], text[], text[], date, text) CASCADE;
DROP FUNCTION IF EXISTS generate_search_vector(text, text, text[], text[], text[], text, text) CASCADE;

-- Update function to include Release Date (Year) and Language (as TEXT to match column types)
CREATE OR REPLACE FUNCTION generate_search_vector(title text, overview text, genres text[], directors text[], actors text[], release_date text, language text)
RETURNS text AS $$
BEGIN
  -- Concatenate Title, Directors, Genres, Actors, Year (YYYY), and Language
  RETURN lower(
    coalesce(title, '') || ' ' || 
    substring(coalesce(release_date, '') from 1 for 4) || ' ' || -- ADDED: Year (extracted from text YYYY-MM-DD)
    coalesce(language, '') || ' ' ||                             -- ADDED: Language
    array_to_string(coalesce(genres, ARRAY[]::text[]), ' ') || ' ' || 
    array_to_string(coalesce(directors, ARRAY[]::text[]), ' ') || ' ' || 
    array_to_string(coalesce(actors, ARRAY[]::text[]), ' ') || ' ' ||
    coalesce(overview, '')
  );
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Update Movies Table Column Definition
ALTER TABLE content_movies 
ADD COLUMN IF NOT EXISTS original_language text;

ALTER TABLE content_movies 
DROP COLUMN IF EXISTS search_text;

ALTER TABLE content_movies 
ADD COLUMN search_text text 
GENERATED ALWAYS AS (
  generate_search_vector(title, overview, genre_names, directors, actors, release_date, original_language) 
) STORED;

-- Update TV Table Column Definition
ALTER TABLE content_tv 
ADD COLUMN IF NOT EXISTS original_language text;

ALTER TABLE content_tv 
DROP COLUMN IF EXISTS search_text;

ALTER TABLE content_tv 
ADD COLUMN search_text text 
GENERATED ALWAYS AS (
  generate_search_vector(title, overview, genre_names, directors, actors, first_air_date, original_language) 
) STORED;

-- Re-create Indexes
DROP INDEX IF EXISTS idx_movies_search_text;
CREATE INDEX idx_movies_search_text ON content_movies USING GIN (search_text gin_trgm_ops);

DROP INDEX IF EXISTS idx_tv_search_text;
CREATE INDEX idx_tv_search_text ON content_tv USING GIN (search_text gin_trgm_ops);
