-- Phase 2: Session & Device Control Migration

-- 1. Table for tracking login sessions/devices
CREATE TABLE IF NOT EXISTS login_sessions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    supabase_session_id UUID UNIQUE, -- Matches 'sid' claim in Supabase JWT
    device_info JSONB DEFAULT '{}'::jsonb,
    ip_address TEXT,
    is_active BOOLEAN DEFAULT true,
    last_seen TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Enhance user_sessions (streaming) for concurrency control
DO $$ 
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='user_sessions' AND column_name='status') THEN
        ALTER TABLE user_sessions ADD COLUMN status TEXT DEFAULT 'active'; -- 'active', 'streaming', 'idle'
    END IF;
END $$;

-- 3. Indexing
CREATE INDEX IF NOT EXISTS idx_login_sessions_user_id ON login_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(user_id);

-- 4. Cleanup Trigger (Standard)
CREATE OR REPLACE FUNCTION update_timestamp()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_update_login_sessions_at ON login_sessions;
CREATE TRIGGER trg_update_login_sessions_at
    BEFORE UPDATE ON login_sessions
    FOR EACH ROW
    EXECUTE FUNCTION update_timestamp();
-- 6. Ensure user_profiles has avatar and display_name
DO $$ 
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='user_profiles' AND column_name='display_name') THEN
        ALTER TABLE user_profiles ADD COLUMN display_name TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='user_profiles' AND column_name='avatar') THEN
        ALTER TABLE user_profiles ADD COLUMN avatar TEXT;
    END IF;
END $$;

-- 7. Ensure preferences JSON structure supports ghostMode (optional but good for visibility)
-- No actual SQL changes needed if preferences is dynamic JSONB, but helpful for documentation.
