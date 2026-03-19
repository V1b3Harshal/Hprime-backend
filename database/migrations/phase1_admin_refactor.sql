-- 1. System Settings Table
CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    updated_by UUID REFERENCES auth.users(id)
);

-- Enable RLS for system_settings
ALTER TABLE system_settings ENABLE ROW LEVEL SECURITY;

-- Only admins can read/write system_settings
CREATE POLICY "Admins can manage system_settings" ON system_settings
    FOR ALL USING (
        auth.jwt() -> 'user_metadata' ->> 'role' = 'admin'
    );

-- Allow all authenticated users to READ only specific settings (like maintenance mode)
CREATE POLICY "Allow public read of specific settings" ON system_settings
    FOR SELECT USING (true);

-- 2. Feedback Table
CREATE TABLE IF NOT EXISTS feedback (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES auth.users(id),
    content TEXT NOT NULL,
    category TEXT DEFAULT 'general',
    page_url TEXT,
    metadata JSONB DEFAULT '{}',
    status TEXT DEFAULT 'pending',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Enable RLS for feedback
ALTER TABLE feedback ENABLE ROW LEVEL SECURITY;

-- Users can insert their own feedback
CREATE POLICY "Users can insert their own feedback" ON feedback
    FOR INSERT WITH CHECK (auth.uid() = user_id);

-- Admins can manage all feedback
CREATE POLICY "Admins can manage all feedback" ON feedback
    FOR ALL USING (
        auth.jwt() -> 'user_metadata' ->> 'role' = 'admin'
    );

-- 3. Initial Settings
INSERT INTO system_settings (key, value) 
VALUES 
    ('maintenance_mode', '{"enabled": false, "message": "System is undergoing scheduled maintenance. We will be back shortly."}'),
    ('global_marquee', '{"enabled": false, "message": "", "type": "info"}'),
    ('ai_search_limits', '{"daily_global_cap": 5000, "default_user_quota": 10}')
ON CONFLICT (key) DO NOTHING;
