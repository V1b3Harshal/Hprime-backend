-- Add missing email column to user_profiles for Admin Panel search and reference
DO $$ 
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='user_profiles' AND column_name='email') THEN
        ALTER TABLE user_profiles ADD COLUMN email TEXT;
        CREATE INDEX IF NOT EXISTS idx_user_profiles_email ON user_profiles(email);
    END IF;
END $$;

-- Populate existing emails from auth.users (if possible via extension or just let it populate on next login/update)
-- Note: In Supabase, you usually can't join auth.users easily in a migration without proper permissions, 
-- but we can try a simple update for those that exist if the trigger is set up.
