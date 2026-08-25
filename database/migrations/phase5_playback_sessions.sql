-- ==============================================================================
-- Migration: Phase 5 - User Playback Sessions (Concurrency Management)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.user_playback_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    tab_id TEXT NOT NULL,
    media_id TEXT,
    device_id TEXT,
    last_active_at TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, tab_id)
);

CREATE INDEX IF NOT EXISTS idx_playback_sessions_user ON public.user_playback_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_playback_sessions_active ON public.user_playback_sessions(last_active_at);

ALTER TABLE public.user_playback_sessions ENABLE ROW LEVEL SECURITY;

-- Allow users to manage their own playback sessions
CREATE POLICY "Users can manage their own playback sessions" ON public.user_playback_sessions
    FOR ALL USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);

-- Enable Realtime Broadcast for playback sessions
ALTER PUBLICATION supabase_realtime ADD TABLE public.user_playback_sessions;
