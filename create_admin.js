const { createClient } = require('@supabase/supabase-js');
const dotenv = require('dotenv');
dotenv.config();

const supabaseUrl = process.env.SUPABASE_URL || 'https://avjztlppbdvwtohcskmz.supabase.co';
const supabaseKey = process.env.SUPABASE_SECRET_KEY;

if (!supabaseKey) {
  console.error('Missing Service Role Key!');
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseKey);

async function run() {
  console.log('Fetching users...');
  const { data: { users }, error: fetchErr } = await supabase.auth.admin.listUsers();
  if (fetchErr) {
    console.error('Fetch error:', fetchErr);
  }
  
  const existing = users?.find(u => u.email === 'testadmin@hprime.xyz');
  if (existing) {
    console.log('Deleting existing raw-inserted user...', existing.id);
    await supabase.auth.admin.deleteUser(existing.id);
  }

  console.log('Creating official user via GoTrue API...');
  const { data, error } = await supabase.auth.admin.createUser({
    email: 'testadmin@hprime.xyz',
    password: 'TestAdmin123!',
    email_confirm: true,
    user_metadata: { role: 'admin', display_name: 'Test Admin' }
  });

  if (error) {
    console.error('Creation failed:', error.message);
  } else {
    console.log('Successfully created user via API! ID:', data?.user?.id);
  }
}
run();
