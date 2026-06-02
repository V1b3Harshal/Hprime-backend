import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!);

async function main() {
    console.log('Testing RPC exec_sql...');
    const { data: rpcData, error: rpcError } = await supabase.rpc('exec_sql', { sql_query: 'SELECT 1 as val;' });
    console.log('rpcData:', rpcData);
    console.log('rpcError:', rpcError);

    console.log('Testing RPC run_sql...');
    const { data: rpcData2, error: rpcError2 } = await supabase.rpc('run_sql', { sql: 'SELECT 1 as val;' });
    console.log('rpcData2:', rpcData2);
    console.log('rpcError2:', rpcError2);
}
main();
