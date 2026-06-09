require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);

async function check() {
    const { data, error } = await supabase.auth.admin.listUsers();
    if (error) console.error(error);
    else {
        console.log("Users:", data.users.map(u => ({ email: u.email, confirmed_at: u.email_confirmed_at })));
    }
}

check();
