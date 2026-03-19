-- Migration Phase 3: User Activity & Logging
-- Fixes 500 errors on /v1/user/heartbeat

-- 1. Table for live user status snapshots (Upserted by heartbeat)
CREATE TABLE IF NOT EXISTS user_activity (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    last_active TIMESTAMPTZ DEFAULT NOW(),
    current_path TEXT,
    current_action TEXT,
    metadata JSONB DEFAULT '{}'::jsonb
);

-- 2. Table for historical activity logs
CREATE TABLE IF NOT EXISTS activity_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    action_type TEXT NOT NULL, -- 'NAVIGATION', 'VIEWING', 'SEARCH', 'SYSTEM', 'SECURITY_ALERT', 'ERROR'
    description TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Indexes for performance
CREATE INDEX IF NOT EXISTS idx_activity_logs_user_id ON activity_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_activity_logs_created_at ON activity_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_activity_last_active ON user_activity(last_active DESC);

-- 4. Enable RLS (Optional but recommended)
ALTER TABLE user_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_logs ENABLE ROW LEVEL SECURITY;

-- Allow users to see their own activity
CREATE POLICY "Users can see own activity" ON user_activity FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can see own logs" ON activity_logs FOR SELECT USING (auth.uid() = user_id);

-- Admins can see everything
CREATE POLICY "Admins can see all activity" ON user_activity FOR ALL USING (
  (SELECT (auth.jwt() -> 'user_metadata' ->> 'role')) = 'admin' OR 
  (SELECT (auth.jwt() -> 'app_metadata' ->> 'role')) = 'admin'
);
CREATE POLICY "Admins can see all logs" ON activity_logs FOR ALL USING (
  (SELECT (auth.jwt() -> 'user_metadata' ->> 'role')) = 'admin' OR 
  (SELECT (auth.jwt() -> 'app_metadata' ->> 'role')) = 'admin'
);
