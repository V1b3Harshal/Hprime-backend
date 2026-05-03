import { initSupabase, getSupabase } from '../src/config/supabase';
import dotenv from 'dotenv';
import path from 'path';

// Load env vars
dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function migrate() {
    initSupabase();
    const supabase = getSupabase();
    if (!supabase) {
        console.error('Supabase not initialized');
        process.exit(1);
    }

    console.log('🚀 Starting App Config Migration...');

    // 1. Create table using RPC or raw SQL if possible, 
    // but since we are using the client, we check if it exists by querying it.
    // NOTE: Supabase client doesn't support CREATE TABLE directly. 
    // Usually this is done via the Supabase Dashboard SQL Editor.
    
    // However, we can UPSERT the data to the 'system_settings' table if it exists,
    // or we can just try to insert into 'app_config' and see if it works.
    
    const configData = [
        { key: 'mobile_maintenance', value: { enabled: false, message: 'Hprime is currently undergoing maintenance.' } },
        { key: 'mobile_providers', value: { 
            peachify: { active: true, mode: 'direct' }, 
            embedmaster: { active: true, mode: 'direct' }, 
            vidapi: { active: true, mode: 'proxy' } 
        } },
        { key: 'mobile_worker_url', value: 'https://embed-proxy.v1b3-content.workers.dev' },
        { key: 'mobile_version', value: { min: '1.0.0', latest: '1.0.0' } }
    ];

    console.log('Upserting config to system_settings table...');

    for (const item of configData) {
        const { error } = await supabase
            .from('system_settings')
            .upsert({ key: item.key, value: item.value }, { onConflict: 'key' });
        
        if (error) {
            console.error(`Error upserting ${item.key}:`, error.message);
        } else {
            console.log(`✅ ${item.key} synced.`);
        }
    }

    console.log('🎉 Migration complete!');
    process.exit(0);
}

migrate();
