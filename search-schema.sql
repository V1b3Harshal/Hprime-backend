-- Enable the pg_trgm extension for fuzzy matching
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- =====================
-- MOVIES SEARCH TABLE
-- =====================
CREATE TABLE IF NOT EXISTS content_movies (
  id INTEGER PRIMARY KEY, -- TMDB ID
  title TEXT NOT NULL,
  overview TEXT,
  poster_path TEXT,
  backdrop_path TEXT,
  release_date TEXT,
  popularity FLOAT,
  vote_average FLOAT,
  genre_names TEXT[], -- Array of genre names for filtering
  search_vector TSVECTOR, -- For Full Text Search (Optional, if we want hybrid)
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Indexes for Movies
CREATE INDEX IF NOT EXISTS idx_movies_title_trgm ON content_movies USING gin (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_movies_overview_trgm ON content_movies USING gin (overview gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_movies_popularity ON content_movies (popularity DESC);


-- =====================
-- TV SEARCH TABLE
-- =====================
CREATE TABLE IF NOT EXISTS content_tv (
  id INTEGER PRIMARY KEY, -- TMDB ID
  title TEXT NOT NULL,
  overview TEXT,
  poster_path TEXT,
  backdrop_path TEXT,
  first_air_date TEXT,
  popularity FLOAT,
  vote_average FLOAT,
  genre_names TEXT[],
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Indexes for TV
CREATE INDEX IF NOT EXISTS idx_tv_title_trgm ON content_tv USING gin (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_tv_overview_trgm ON content_tv USING gin (overview gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_tv_popularity ON content_tv (popularity DESC);


-- =====================
-- PEOPLE (ACTORS) SEARCH TABLE
-- =====================
CREATE TABLE IF NOT EXISTS content_people (
  id INTEGER PRIMARY KEY, -- TMDB ID
  name TEXT NOT NULL,
  known_for_department TEXT,
  profile_path TEXT,
  popularity FLOAT,
  known_for JSONB, -- Store top movies/shows they are known for
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Indexes for People
CREATE INDEX IF NOT EXISTS idx_people_name_trgm ON content_people USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_people_popularity ON content_people (popularity DESC);


-- =====================
-- RLS POLICIES (Public Read)
-- =====================
ALTER TABLE content_movies ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_tv ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_people ENABLE ROW LEVEL SECURITY;

-- Allow anyone to read search data
CREATE POLICY "Public read access for movies" ON content_movies FOR SELECT USING (true);
CREATE POLICY "Public read access for tv" ON content_tv FOR SELECT USING (true);
CREATE POLICY "Public read access for people" ON content_people FOR SELECT USING (true);

-- Allow authenticated service role to insert/update (handled by backend script)
-- Note: 'service_role' key bypasses RLS, but we can add explicit policy for authenticated users if needed for admin.
