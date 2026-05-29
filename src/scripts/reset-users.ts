import { createClient } from '@supabase/supabase-js'
import * as dotenv from 'dotenv'
import * as path from 'path'

// Load environment variables
dotenv.config({ path: path.resolve(__dirname, '../../.env') })

const supabaseUrl = process.env.SUPABASE_URL
const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY

if (!supabaseUrl || !supabaseSecretKey) {
    console.error("Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.")
    process.exit(1)
}

const supabase = createClient(supabaseUrl, supabaseSecretKey, {
    auth: {
        autoRefreshToken: false,
        persistSession: false
    }
})

async function run() {
    console.log("Connecting to Supabase at:", supabaseUrl)
    
    // 1. List all existing users
    console.log("Fetching existing users...")
    const { data: { users }, error: listError } = await supabase.auth.admin.listUsers()
    if (listError) {
        console.error("Error listing users:", listError)
        process.exit(1)
    }

    console.log(`Found ${users.length} users in auth. Deleting...`)
    
    // 2. Delete existing users in auth + profiles
    for (const u of users) {
        if (u.email === 'admin@hraj.com') {
            console.log("Skipping admin@hraj.com as it failed to delete previously.")
            continue
        }
        
        console.log(`Deleting profile for user: ${u.email}...`)
        await supabase.from('user_profiles').delete().eq('user_id', u.id)

        console.log(`Deleting auth for user: ${u.email} (${u.id})...`)
        const { error: deleteError } = await supabase.auth.admin.deleteUser(u.id)
        if (deleteError) {
            console.error(`Failed to delete auth user ${u.email}:`, deleteError.message)
        } else {
            console.log(`Successfully deleted ${u.email}`)
        }
    }

    // 3. Create Admin user
    console.log("Creating Admin User...")
    const { data: adminUser, error: adminError } = await supabase.auth.admin.createUser({
        email: 'admin@hprime.com',
        password: 'adminpassword123',
        email_confirm: true,
        user_metadata: {
            display_name: 'Admin',
            role: 'admin'
        }
    })

    if (adminError) {
        console.error("Failed to create admin user:", adminError.message)
    } else if (adminUser.user) {
        console.log("Creating user_profile for Admin...")
        const { error: profileError } = await supabase.from('user_profiles').insert({
            user_id: adminUser.user.id,
            email: 'admin@hprime.com',
            display_name: 'Admin',
            preferences: {},
            watch_preferences: {},
            banned: false
        })
        if (profileError) {
            console.error("Failed to create admin user_profile:", profileError.message)
        } else {
            console.log("Admin User & Profile Created successfully!")
        }
    }

    // 4. Create 2 test users
    console.log("Creating Test User 1...")
    const { data: testUser1, error: testError1 } = await supabase.auth.admin.createUser({
        email: 'user1@hprime.com',
        password: 'userpassword123',
        email_confirm: true,
        user_metadata: {
            display_name: 'TestUser1',
            role: 'user'
        }
    })

    if (testError1) {
        console.error("Failed to create test user 1:", testError1.message)
    } else if (testUser1.user) {
        console.log("Creating user_profile for Test User 1...")
        const { error: profileError } = await supabase.from('user_profiles').insert({
            user_id: testUser1.user.id,
            email: 'user1@hprime.com',
            display_name: 'TestUser1',
            preferences: {},
            watch_preferences: {},
            banned: false
        })
        if (profileError) {
            console.error("Failed to create test user 1 user_profile:", profileError.message)
        } else {
            console.log("Test User 1 User & Profile Created successfully!")
        }
    }

    console.log("Creating Test User 2...")
    const { data: testUser2, error: testError2 } = await supabase.auth.admin.createUser({
        email: 'user2@hprime.com',
        password: 'userpassword123',
        email_confirm: true,
        user_metadata: {
            display_name: 'TestUser2',
            role: 'user'
        }
    })

    if (testError2) {
        console.error("Failed to create test user 2:", testError2.message)
    } else if (testUser2.user) {
        console.log("Creating user_profile for Test User 2...")
        const { error: profileError } = await supabase.from('user_profiles').insert({
            user_id: testUser2.user.id,
            email: 'user2@hprime.com',
            display_name: 'TestUser2',
            preferences: {},
            watch_preferences: {},
            banned: false
        })
        if (profileError) {
            console.error("Failed to create test user 2 user_profile:", profileError.message)
        } else {
            console.log("Test User 2 User & Profile Created successfully!")
        }
    }

    console.log("Done resetting users and profiles!")
}

run()
