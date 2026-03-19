-- Create Activity Logs Table
CREATE TABLE IF NOT EXISTS public.activity_logs (
    id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
    user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    action_type TEXT NOT NULL, -- 'NAVIGATION', 'VIEWING', 'SEARCH', 'SYSTEM'
    description TEXT NOT NULL,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Enable RLS
ALTER TABLE public.activity_logs ENABLE ROW LEVEL SECURITY;

-- Policies
-- Service Role can do everything (Backend)
CREATE POLICY "Service Role Full Access" ON public.activity_logs 
    FOR ALL 
    USING (true) 
    WITH CHECK (true);

-- Admins can read all logs
CREATE POLICY "Admins can view all logs" ON public.activity_logs
    FOR SELECT
    USING (
        auth.jwt() ->> 'role' = 'admin' OR 
        (auth.jwt() -> 'app_metadata' ->> 'role')::text = 'admin'
    );

-- Users can view their own logs (Optional, maybe for "My History")
CREATE POLICY "Users can view own logs" ON public.activity_logs
    FOR SELECT
    USING (auth.uid() = user_id);
