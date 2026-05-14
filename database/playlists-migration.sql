-- =====================
-- USER PLAYLISTS MIGRATION
-- Run this in your Supabase SQL editor
-- =====================

-- 1. Playlists table (each user can have named playlists)
CREATE TABLE IF NOT EXISTS user_playlists (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  name VARCHAR(100) NOT NULL,
  description TEXT,
  -- is_system flags the auto-managed "Favourites" playlist; cannot be deleted by user
  is_system BOOLEAN DEFAULT false,
  -- system_type distinguishes built-in playlist kinds (e.g. 'favourites')
  system_type VARCHAR(30),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

  CONSTRAINT user_playlists_name_unique UNIQUE (user_id, name)
);

-- 2. Playlist items (each row = one movie/TV show in a playlist)
CREATE TABLE IF NOT EXISTS user_playlist_items (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  playlist_id UUID REFERENCES user_playlists(id) ON DELETE CASCADE NOT NULL,
  content_id VARCHAR(50) NOT NULL,
  content_type VARCHAR(20) NOT NULL CHECK (content_type IN ('movie', 'tv')),
  -- Display cache fields (populated at insert time, never stale-critical)
  title VARCHAR(255),
  poster_path TEXT,
  added_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  -- Ordering within the playlist
  position INTEGER DEFAULT 0,

  CONSTRAINT user_playlist_items_unique UNIQUE (playlist_id, content_id)
);

-- 3. Indexes
CREATE INDEX IF NOT EXISTS idx_user_playlists_user_id ON user_playlists(user_id);
CREATE INDEX IF NOT EXISTS idx_user_playlists_system ON user_playlists(user_id, is_system) WHERE is_system = true;
CREATE INDEX IF NOT EXISTS idx_playlist_items_playlist_id ON user_playlist_items(playlist_id);
CREATE INDEX IF NOT EXISTS idx_playlist_items_content ON user_playlist_items(content_id);

-- 4. RLS
ALTER TABLE user_playlists ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_playlist_items ENABLE ROW LEVEL SECURITY;

-- Playlists policies
CREATE POLICY "Users can view their own playlists"
  ON user_playlists FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Users can insert their own playlists"
  ON user_playlists FOR INSERT WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update their own playlists"
  ON user_playlists FOR UPDATE USING (auth.uid() = user_id);

CREATE POLICY "Users can delete their own non-system playlists"
  ON user_playlists FOR DELETE USING (auth.uid() = user_id AND is_system = false);

-- Playlist items policies (user must own the parent playlist)
CREATE POLICY "Users can view items in their playlists"
  ON user_playlist_items FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM user_playlists
      WHERE id = user_playlist_items.playlist_id AND user_id = auth.uid()
    )
  );

CREATE POLICY "Users can insert items into their playlists"
  ON user_playlist_items FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM user_playlists
      WHERE id = user_playlist_items.playlist_id AND user_id = auth.uid()
    )
  );

CREATE POLICY "Users can delete items from their playlists"
  ON user_playlist_items FOR DELETE
  USING (
    EXISTS (
      SELECT 1 FROM user_playlists
      WHERE id = user_playlist_items.playlist_id AND user_id = auth.uid()
    )
  );

CREATE POLICY "Users can update items in their playlists"
  ON user_playlist_items FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM user_playlists
      WHERE id = user_playlist_items.playlist_id AND user_id = auth.uid()
    )
  );

-- 5. Auto-update timestamp trigger
CREATE TRIGGER update_user_playlists_updated_at
  BEFORE UPDATE ON user_playlists
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- 6. Comments
COMMENT ON TABLE user_playlists IS 'Named user playlists. is_system=true rows are auto-managed (e.g. Favourites).';
COMMENT ON TABLE user_playlist_items IS 'Items (movies/TV) inside a user playlist, ordered by position.';
