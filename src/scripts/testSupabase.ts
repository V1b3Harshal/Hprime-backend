import { createClient } from '@supabase/supabase-js';
import * as dotenv from 'dotenv';
dotenv.config();

const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!);

async function main() {
    const id = '9bd142a6-071b-49e0-ad36-2d54a0d2f7cc';
    console.log('Testing contains query...');
    const result = await supabase.from('ai_admin_insights').select('id').contains('metadata', { userId: id });
    console.log(JSON.stringify(result, null, 2));
}

main().catch(console.error);
