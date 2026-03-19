-- Create OR REPLACE the search function to handle 'latest' intent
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
DECLARE
  v_is_latest boolean;
  v_query text;
BEGIN
  -- Check if query contains 'latest' (case insensitive)
  v_is_latest := search_query ~* 'latest';
  
  -- Remove 'latest' from the query for the text match part
  -- AND LOWERCASE the query to ensure it matches the lowercased index
  v_query := lower(trim(regexp_replace(search_query, 'latest', '', 'gi')));
  
  IF length(v_query) = 0 THEN
      -- If query was ONLY "latest", return sorted by date.
      RETURN QUERY
      SELECT 
        m.id::integer, m.title::text, 'movie'::text as media_type, m.poster_path::text, m.popularity::float, m.release_date::text, 0.0::float as sim
      FROM content_movies m
      UNION ALL
      SELECT 
        t.id::integer, t.title::text, 'tv'::text as media_type, t.poster_path::text, t.popularity::float, t.first_air_date::text as release_date, 0.0::float as sim
      FROM content_tv t
      ORDER BY release_date DESC NULLS LAST, popularity DESC
      LIMIT 20;
      RETURN;
  END IF;

  RETURN QUERY
  SELECT * FROM (
      SELECT 
        m.id::integer, 
        m.title::text, 
        'movie'::text as media_type, 
        m.poster_path::text, 
        m.popularity::float, 
        m.release_date::text,
        similarity(m.search_text, v_query)::float as sim
      FROM content_movies m
      WHERE m.search_text % v_query
      UNION ALL
      SELECT 
        t.id::integer, 
        t.title::text, 
        'tv'::text as media_type, 
        t.poster_path::text, 
        t.popularity::float, 
        t.first_air_date::text as release_date,
        similarity(t.search_text, v_query)::float as sim
      FROM content_tv t
      WHERE t.search_text % v_query
  ) results
  ORDER BY 
    CASE WHEN v_is_latest THEN results.release_date END DESC NULLS LAST,
    results.sim DESC, 
    results.popularity DESC
  LIMIT 20;
END;
$$;
