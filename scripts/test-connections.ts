import { getSupabase } from './src/config/supabase';
import { getRedisClient } from './src/config/redis';
import * as dotenv from 'dotenv';

dotenv.config();

async function test() {
    console.log("Testing Redis connection...");
    try {
        const redis = getRedisClient();
        const start = Date.now();
        const ping = await redis.ping();
        console.log(`Redis Ping: ${ping} (${Date.now() - start}ms)`);
    } catch (e) {
        console.error("Redis failed:", e);
    }

    console.log("\nTesting Supabase connection...");
    try {
        const supabase = getSupabase();
        const start = Date.now();
        const { data, error } = await supabase.from('user_profiles').select('count', { count: 'exact', head: true });
        if (error) throw error;
        console.log(`Supabase Select Count Success (${Date.now() - start}ms)`);
    } catch (e) {
        console.error("Supabase failed:", e);
    }
}

test().catch(console.error);
