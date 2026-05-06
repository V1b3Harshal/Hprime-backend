export {};
const PAT = 'sbp_e550950b8cceb2ea5ce80e3e91abfff183bfa897';
const PROJECT_REF = 'avjztlppbdvwtohcskmz';

async function runSQL(sql: string): Promise<unknown> {
    const res = await fetch(`https://api.supabase.com/v1/projects/${PROJECT_REF}/database/query`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${PAT}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: sql }),
    });
    return res.json();
}

async function main() {
    console.log('=== VIEWS ===');
    const views = await runSQL(`
        SELECT table_name FROM information_schema.views 
        WHERE table_schema = 'public' ORDER BY table_name;
    `);
    console.log(JSON.stringify(views, null, 2));

    console.log('\n=== SYSTEM_SETTINGS SCHEMA ===');
    const ssCols = await runSQL(`
        SELECT column_name, data_type, is_nullable, column_default
        FROM information_schema.columns
        WHERE table_name = 'system_settings' AND table_schema = 'public'
        ORDER BY ordinal_position;
    `);
    console.log(JSON.stringify(ssCols, null, 2));

    console.log('\n=== DEVICE_TOKENS EXISTS? ===');
    const dt = await runSQL(`
        SELECT EXISTS (
            SELECT FROM information_schema.tables 
            WHERE table_schema = 'public' AND table_name = 'device_tokens'
        );
    `);
    console.log(JSON.stringify(dt, null, 2));

    console.log('\n=== FIREBASE SERVICE CONFIG ===');
    const fb = await runSQL(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'login_sessions' AND table_schema = 'public'
        ORDER BY ordinal_position;
    `);
    console.log(JSON.stringify(fb, null, 2));
}

main().catch(console.error);
