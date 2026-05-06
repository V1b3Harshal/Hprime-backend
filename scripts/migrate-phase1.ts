export {};
const PAT = 'sbp_e550950b8cceb2ea5ce80e3e91abfff183bfa897';
const PROJECT_REF = 'avjztlppbdvwtohcskmz';

async function runSQL(sql: string): Promise<unknown> {
    const res = await fetch(`https://api.supabase.com/v1/projects/${PROJECT_REF}/database/query`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${PAT}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: sql }),
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(`API error ${res.status}: ${text}`);
    }
    return res.json();
}

async function main() {
    console.log('1. Inserting system_settings...');
    await runSQL(`
        INSERT INTO system_settings (key, value) VALUES
        ('mobile_providers', '{"peachify": {"active": true, "mode": "direct"}, "embedmaster": {"active": true, "mode": "direct"}, "vidapi": {"active": true, "mode": "proxy"}}'),
        ('mobile_version', '{"min": "1.0.0", "latest": "1.0.0", "updateUrl": "https://play.google.com/store/apps/details?id=com.hprime"}'),
        ('mobile_worker_url', '"https://embed-proxy.v1b3-content.workers.dev"')
        ON CONFLICT (key) DO NOTHING;
    `);
    console.log('Done.');

    console.log('2. Altering login_sessions...');
    await runSQL(`ALTER TABLE login_sessions ADD COLUMN IF NOT EXISTS platform TEXT DEFAULT 'web';`);
    console.log('Done.');

    console.log('3. Creating device_tokens table...');
    await runSQL(`
        CREATE TABLE IF NOT EXISTS device_tokens (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
            fcm_token TEXT NOT NULL,
            platform TEXT NOT NULL DEFAULT 'android',
            is_active BOOLEAN DEFAULT true,
            created_at TIMESTAMPTZ DEFAULT now(),
            updated_at TIMESTAMPTZ DEFAULT now(),
            UNIQUE(user_id, fcm_token)
        );
        ALTER TABLE device_tokens ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS "Users manage own tokens" ON device_tokens;
        CREATE POLICY "Users manage own tokens" ON device_tokens
            FOR ALL USING (auth.uid() = user_id);
    `);
    console.log('Done.');
}
main().catch(console.error);
