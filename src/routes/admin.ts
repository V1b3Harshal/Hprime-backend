// Admin Routes - User management, notifications, system control
import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import { getDb } from '../config/database';
import { logger } from '../utils/logger';
import { firebaseService } from '../services/firebaseService';
import { userRateLimitService } from '../services/userRateLimitService';
import { adminMiddleware } from '../middleware/adminMiddleware';
import { loginSessionService } from '../services/loginSessionService';
import { getSupabaseServiceClient } from '../config/supabase';
import { z } from 'zod';
import { securityService } from '../services/securityService';
import { userActivityService } from '../services/userActivityService';
import { userProfileService } from '../services/userProfileService';
import { streamingChartsService } from '../services/streamingChartsService';
import { Type } from '@sinclair/typebox';

// Types
interface BanUserBody {
    banned: boolean;
    reason?: string;
}

interface SendNotificationBody {
    title: string;
    body: string;
    topic?: string; // 'all_users' or specific topic
    userId?: string; // For targeted notification
    type?: 'info' | 'update' | 'error' | 'warning' | 'celebration' | 'promotion' | 'other';
}

interface LogAdminActionOptions {
    adminId: string;
    action: string;
    targetType?: string;
    targetId?: string;
    details?: Record<string, unknown>;
    ipAddress?: string;
}

async function logAdminAction(options: LogAdminActionOptions) {
    try {
        const supabaseAdmin = getSupabaseServiceClient();
        await supabaseAdmin.from('admin_audit_log').insert({
            admin_id: options.adminId,
            action: options.action,
            target_type: options.targetType,
            target_id: options.targetId,
            details: options.details,
            ip_address: options.ipAddress
        });
    } catch (error) {
        logger.error('Failed to log admin action:', error);
    }
}

const adminRoutes: FastifyPluginAsync = async (fastify) => {
    // Apply admin middleware to all routes in this plugin
    fastify.register(adminMiddleware);

    // ==========================================
    // USER MANAGEMENT
    // ==========================================

    // Get all users (paginated)
    fastify.get('/users', async (request: FastifyRequest<{
        Querystring: { page?: string; limit?: string; search?: string; filter?: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const page = parseInt(request.query.page || '1');
        const limit = Math.min(parseInt(request.query.limit || '20'), 100);
        const offset = (page - 1) * limit;
        const search = request.query.search;
        const filter = request.query.filter;

        try {
            // Fetch active sessions ONCE — used for both filtering and status mapping
            const { data: allActiveSessions } = await db
                .from('user_sessions')
                .select('user_id')
                .eq('is_active', true);
            const activeUserIds = new Set(allActiveSessions?.map(s => s.user_id) || []);

            let query = db.from('user_profiles').select('*', { count: 'exact' });

            if (search) {
                // If search term looks like a hash or is explicitly requested, 
                // check if it matches any fingerprint in login_sessions
                const { data: fpMatches } = await db
                    .from('login_sessions')
                    .select('user_id')
                    .eq('fingerprint_hash', search);
                
                const matchedUserIds = fpMatches?.map(m => m.user_id) || [];
                
                if (matchedUserIds.length > 0) {
                    // Search by email, name OR the user IDs that matched the fingerprint
                    query = query.or(`email.ilike.%${search}%,display_name.ilike.%${search}%,user_id.in.(${matchedUserIds.join(',')})`);
                } else {
                    query = query.or(`email.ilike.%${search}%,display_name.ilike.%${search}%`);
                }
            }

            if (filter === 'banned') {
                query = query.eq('banned', true);
            }

            if (filter === 'online') {
                if (activeUserIds.size === 0) {
                    return {
                        success: true,
                        data: {
                            users: [],
                            pagination: { page, limit, total: 0, totalPages: 0 }
                        }
                    };
                }
                query = query.in('user_id', Array.from(activeUserIds));
            }

            if (filter === 'android' || filter === 'ios' || filter === 'web') {
                const { data: platformSessions } = await db
                    .from('login_sessions')
                    .select('user_id')
                    .eq('platform', filter);
                const platformUserIds = new Set(platformSessions?.map(s => s.user_id) || []);
                if (platformUserIds.size === 0) {
                    return {
                        success: true,
                        data: {
                            users: [],
                            pagination: { page, limit, total: 0, totalPages: 0 }
                        }
                    };
                }
                query = query.in('user_id', Array.from(platformUserIds));
            }

            const { data, error, count } = await query
                .order('created_at', { ascending: false })
                .range(offset, offset + limit - 1);

            if (error) throw error;

            // Get session counts for fetched users
            const userIds = data.map((u: any) => u.user_id);
            const { data: sessionCountsData } = await db
                .from('login_sessions')
                .select('user_id')
                .in('user_id', userIds);

            // Calculate count per user
            const sessionCountsRecord: Record<string, number> = {};
            if (sessionCountsData) {
                sessionCountsData.forEach((s: any) => {
                    sessionCountsRecord[s.user_id] = (sessionCountsRecord[s.user_id] || 0) + 1;
                });
            }

            const usersWithStatus = data.map(user => ({
                ...user,
                is_streaming: activeUserIds.has(user.user_id),
                session_count: sessionCountsRecord[user.user_id] || 0
            }));

            return {
                success: true,
                data: {
                    users: usersWithStatus,
                    pagination: {
                        page,
                        limit,
                        total: count || 0,
                        totalPages: Math.ceil((count || 0) / limit)
                    }
                }
            };
        } catch (error) {
            logger.error('Admin get users error:', error);
            return reply.code(500).send({ error: 'Failed to fetch users' });
        }
    });

    // Get single user with activity
    fastify.get('/users/:id', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;

        try {
            // Get profile
            const { data: profile, error: profileError } = await db
                .from('user_profiles')
                .select('*')
                .eq('user_id', id)
                .single();

            if (profileError) throw profileError;

            // Get recent watch history
            const { data: watchHistory } = await db
                .from('watch_history')
                .select('*')
                .eq('user_id', id)
                .order('last_watched', { ascending: false })
                .limit(10);

            // [SAFE LOAD] Active Watch Sessions
            let activeWatchSessions: Record<string, unknown>[] = [];
            try {
                const fiveMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
                const { data: recentLogs, error: logError } = await db
                    .from('user_activity_logs')
                    .select('*')
                    .eq('user_id', id)
                    .gte('created_at', fiveMinutesAgo)
                    .ilike('action', 'Watching%')
                    .order('created_at', { ascending: false });

                if (!logError && recentLogs) {
                    const uniqueStreams = new Map();
                    recentLogs.forEach((log: { metadata?: { sessionId?: string, provider?: string }, action?: string }) => {
                        const key = log.metadata?.sessionId || `${log.action}-${log.metadata?.provider}`;
                        if (!uniqueStreams.has(key)) {
                            uniqueStreams.set(key, log);
                        }
                    });
                    activeWatchSessions = Array.from(uniqueStreams.values());
                }
            } catch (e) {
                logger.error('Failed to load active watch sessions', e);
            }

            // [SAFE LOAD] Login Sessions
            let loginSessions: Record<string, unknown>[] = [];
            try {
                loginSessions = await loginSessionService.getAllSessions(id) || [];
            } catch (e) {
                logger.error('Failed to load login sessions', e);
            }

            // [SAFE LOAD] Suspicious Activity
            let suspiciousFlags: Record<string, unknown>[] = [];
            try {
                suspiciousFlags = await securityService.getUserSuspiciousActivity(id) || [];
            } catch (e) {
                logger.error('Failed to load suspicious flags', e);
            }

            return {
                success: true,
                data: {
                    profile,
                    watchHistory: watchHistory || [],
                    activeWatchSessions: activeWatchSessions || [],
                    loginSessions: loginSessions || [],
                    suspiciousFlags
                }
            };
        } catch (error) {
            logger.error('Admin get user error:', error);
            return reply.code(500).send({ error: 'Failed to fetch user' });
        }
    });

    // Ban/unban user
    fastify.post('/users/:id/ban', async (request: FastifyRequest<{
        Params: { id: string };
        Body: BanUserBody;
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        const { banned, reason } = request.body;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        if (id === adminId) {
            return reply.code(400).send({ error: 'You cannot ban your own account' });
        }

        try {
            const { error } = await db
                .from('user_profiles')
                .update({
                    banned,
                    ban_reason: reason || null,
                    banned_at: banned ? new Date().toISOString() : null
                })
                .eq('user_id', id);

            if (error) throw error;

            logger.info(`Admin ${request.adminUser?.email} ${banned ? 'banned' : 'unbanned'} user ${id}`);
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: banned ? 'BAN_USER' : 'UNBAN_USER',
                    targetType: 'user',
                    targetId: id,
                    details: { reason },
                    ipAddress: request.ip
                });
            }

            return { success: true, message: `User ${banned ? 'banned' : 'unbanned'} successfully` };
        } catch (error) {
            logger.error('Admin ban user error:', error);
            return reply.code(500).send({ error: 'Failed to update user ban status' });
        }
    });

    // Update system settings (Maintenance Mode, etc.)
    fastify.put('/settings', async (request: FastifyRequest, reply: FastifyReply) => {
        const updateSchema = z.object({
            key: z.enum(['maintenance_mode', 'global_marquee', 'ai_search_limits', 'mobile_providers', 'mobile_version', 'mobile_worker_url']),
            value: z.unknown()
        });

        const validation = updateSchema.safeParse(request.body);
        if (!validation.success) {
            return reply.code(400).send({ error: validation.error.format() });
        }

        const { key, value } = validation.data;

        try {
            const supabaseAdmin = getSupabaseServiceClient();

            const { error } = await supabaseAdmin
                .from('system_settings')
                .update({
                    value,
                    updated_at: new Date().toISOString()
                })
                .eq('key', key);

            if (error) throw error;

            if (key === 'maintenance_mode' && (value as { enabled?: boolean })?.enabled === true) {
                // If maintenance mode is turned ON, revoke all non-admin sessions
                loginSessionService.revokeAllNonAdminSessions().catch(err => {
                    logger.error('Failed to auto-revoke sessions during maintenance trigger:', err);
                });
            }

            logger.info(`Admin ${request.adminUser?.email} updated setting ${key}`);

            const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'UPDATE_SETTINGS',
                    targetType: 'system_settings',
                    targetId: key,
                    details: { value },
                    ipAddress: request.ip
                });
            }

            return { success: true, message: 'Settings updated successfully' };

        } catch (error: unknown) {
            logger.error('Admin settings update error:', error);
            return reply.code(500).send({ error: 'Failed to update settings' });
        }
    });

    fastify.post('/users/create', async (request: FastifyRequest, reply: FastifyReply) => {
        const createSchema = z.object({
            email: z.string().email(),
            password: z.string().min(6),
            displayName: z.string().optional(),
            emailConfirm: z.boolean().default(true)
        });

        const validation = createSchema.safeParse(request.body);
        if (!validation.success) {
            return reply.code(400).send({ error: validation.error.format() });
        }

        const { email, password, displayName, emailConfirm } = validation.data;
        // const adminId = (request as unknown).adminUser?.id; // Unused

        try {
            const supabaseAdmin = getSupabaseServiceClient();

            // 1. Create user in Supabase Auth
            const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
                email,
                password,
                email_confirm: emailConfirm, // Auto-verify if requested
                user_metadata: {
                    display_name: displayName
                }
            });

            if (authError) throw authError;
            if (!authData.user) throw new Error('User creation failed');

            // 2. Explicitly create profile (in case triggers lag or fail)
            const db = getDb();
            const { error: profileError } = await db.from('user_profiles').upsert({
                user_id: authData.user.id,
                email: email,
                display_name: displayName || email.split('@')[0],
                created_at: new Date().toISOString(),
                banned: false
            });

            if (profileError) {
                logger.error('Profile creation failed, checking if trigger handled it:', profileError);
                // Non-fatal if trigger handled it, but good to log
            }

            logger.info(`Admin ${request.adminUser?.email} created new user ${email} (ID: ${authData.user.id})`);
            
            const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'CREATE_USER',
                    targetType: 'user',
                    targetId: authData.user.id,
                    details: { email, displayName },
                    ipAddress: request.ip
                });
            }

            return {
                success: true,
                data: {
                    user: authData.user,
                    message: `User created successfully${emailConfirm ? ' and verified' : ''}`
                }
            };

        } catch (error: unknown) {
            logger.error('Admin create user error:', error);
            // Handle "User already exists" specifically if possible, typically returns 422 or 400 from Supabase
            return reply.code(500).send({
                error: (error as Error).message || 'Failed to create user'
            });
        }
    });

    // Update user profile (Admin edit)
    fastify.put('/users/:id', async (request: FastifyRequest<{
        Params: { id: string },
        Body: {
            display_name?: string;
            email?: string;
            avatar?: string;
            role?: 'user' | 'admin';
        }
    }>, reply: FastifyReply) => {
        const { id } = request.params;
        const updates = request.body;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        try {
            const db = getDb();
            const supabaseAdmin = getSupabaseServiceClient();

            // 1. Update Auth Email if provided
            if (updates.email) {
                const { error: authError } = await supabaseAdmin.auth.admin.updateUserById(id, {
                    email: updates.email,
                    email_confirm: true // Auto-verify admin changes
                });
                if (authError) throw authError;
            }

            // 2. Update Profile Table
            const profileUpdates: Record<string, unknown> = {
                updated_at: new Date().toISOString()
            };
            if (updates.display_name !== undefined) profileUpdates.display_name = updates.display_name;
            if (updates.email !== undefined) profileUpdates.email = updates.email;
            if (updates.avatar !== undefined) profileUpdates.avatar = updates.avatar;
            if (updates.role !== undefined) profileUpdates.role = updates.role;

            const { error: profileError } = await db
                .from('user_profiles')
                .update(profileUpdates)
                .eq('user_id', id);

            if (profileError) throw profileError;

            logger.info(`Admin ${request.adminUser?.email} updated profile for user ${id}`);
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'UPDATE_USER_PROFILE',
                    targetType: 'user',
                    targetId: id,
                    details: updates,
                    ipAddress: request.ip
                });
            }

            return { success: true, message: 'User updated successfully' };
        } catch (error) {
            logger.error('Admin update user profile error:', error);
            return reply.code(500).send({ error: (error as Error).message || 'Failed to update user' });
        }
    });

    // Admin trigger password reset
    fastify.post('/users/:id/reset-password', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const { id } = request.params;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        try {
            const db = getDb();
            const supabaseAdmin = getSupabaseServiceClient();

            // Get user email
            const { data: profile, error: profileError } = await db
                .from('user_profiles')
                .select('email')
                .eq('user_id', id)
                .single();

            if (profileError || !profile?.email) {
                return reply.code(404).send({ error: 'User email not found' });
            }

            // Generate reset link
            const { data: linkData, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
                type: 'recovery',
                email: profile.email
            });

            if (linkError) throw linkError;

            logger.info(`Admin ${request.adminUser?.email} triggered password reset for user ${id}`);
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'TRIGGER_PASSWORD_RESET',
                    targetType: 'user',
                    targetId: id,
                    ipAddress: request.ip
                });
            }

            // We can return the link directly for convenience, or just success
            return {
                success: true,
                message: 'Password reset link generated',
                data: {
                    action_link: linkData.properties.action_link
                }
            };
        } catch (error) {
            logger.error('Admin reset password error:', error);
            return reply.code(500).send({ error: 'Failed to trigger password reset' });
        }
     });

    // Admin upload avatar for a user
    fastify.post('/users/:id/avatar', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const { id } = request.params;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        try {
            const db = getDb();

            // Verify target user exists
            const { data: targetUser, error: userError } = await db
                .from('user_profiles')
                .select('user_id')
                .eq('user_id', id)
                .single();

            if (userError || !targetUser) {
                return reply.code(404).send({ error: 'User not found' });
            }

            const data = await request.file();
            if (!data) {
                return reply.code(400).send({ error: 'No file uploaded' });
            }

            const buffer = await data.toBuffer();
            const imageUrl = await userProfileService.updateAvatar(id, buffer, data.filename);

            logger.info(`Admin ${request.adminUser?.email} updated avatar for user ${id}`);
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'UPDATE_USER_AVATAR',
                    targetType: 'user',
                    targetId: id,
                    ipAddress: request.ip
                });
            }

            return { success: true, data: { avatar: imageUrl } };
        } catch (error) {
            logger.error('Admin avatar upload error:', error);
            return reply.code(500).send({ error: 'Failed to upload avatar' });
        }
    });

    // Delete user
    fastify.delete('/users/:id', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        if (id === adminId) {
            return reply.code(400).send({ error: 'You cannot delete your own account' });
        }

        try {
            // Delete in order: sessions, history, profile
            await db.from('user_sessions').delete().eq('user_id', id);
            await db.from('watch_history').delete().eq('user_id', id);
            await db.from('user_profiles').delete().eq('user_id', id);

            // Also remove from Supabase Auth
            const supabaseAdmin = getSupabaseServiceClient();
            await supabaseAdmin.auth.admin.deleteUser(id);

            logger.info(`Admin ${request.adminUser?.email} deleted user ${id}`);
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'DELETE_USER',
                    targetType: 'user',
                    targetId: id,
                    ipAddress: request.ip
                });
            }

            return { success: true, message: 'User deleted successfully' };
        } catch (error) {
            logger.error('Admin delete user error:', error);
            return reply.code(500).send({ error: 'Failed to delete user' });
        }
    });

    // Revoke all sessions for a user
    fastify.post('/users/:id/revoke-sessions', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const { id } = request.params;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        if (id === adminId) {
            return reply.code(400).send({ error: 'You cannot revoke your own sessions from the admin panel' });
        }

        try {
            await loginSessionService.revokeAllSessions(id);
            logger.info(`Admin ${request.adminUser?.email} revoked all sessions for user ${id}`);
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'REVOKE_ALL_SESSIONS',
                    targetType: 'user',
                    targetId: id,
                    ipAddress: request.ip
                });
            }
            return { success: true, message: 'All sessions revoked' };
        } catch (error) {
            logger.error('Admin revoke sessions error:', error);
            return reply.code(500).send({ error: 'Failed to revoke sessions' });
        }
    });

    // Revoke ALL sessions for everyone (Force Logout All)
    fastify.delete('/sessions/all', async (request: FastifyRequest, reply: FastifyReply) => {
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        try {
            const db = getDb();
            // Delete all sessions except the current admin's
            const { error } = await db
                .from('login_sessions')
                .delete()
                .neq('user_id', adminId);

            if (error) throw error;

            logger.info(`Admin ${request.adminUser?.email} REVOKED ALL USER SESSIONS globally`);
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'REVOKE_ALL_SESSIONS_GLOBALLY',
                    targetType: 'system',
                    ipAddress: request.ip
                });
            }

            return { success: true, message: 'All users have been force logged out' };
        } catch (error) {
            logger.error('Admin force logout all error:', error);
            return reply.code(500).send({ error: 'Failed to force logout all users' });
        }
    });

    // Revoke specific session
    fastify.delete('/users/:id/sessions/:sessionId', async (request: FastifyRequest<{
        Params: { id: string; sessionId: string }
    }>, reply: FastifyReply) => {
        const { id, sessionId } = request.params;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        if (id === adminId) {
            // Optional: allow invalidating own specific session (e.g. remote logout), but generally careful
            // return reply.code(400).send({ error: 'You cannot revoke your own sessions from here' });
        }

        try {
            await loginSessionService.revokeSession(id, sessionId);
            logger.info(`Admin ${request.adminUser?.email} revoked session ${sessionId} for user ${id}`);
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'REVOKE_SESSION',
                    targetType: 'session',
                    targetId: sessionId,
                    details: { userId: id },
                    ipAddress: request.ip
                });
            }
            return { success: true, message: 'Session revoked' };
        } catch (error) {
            logger.error('Admin revoke session error:', error);
            return reply.code(500).send({ error: 'Failed to revoke session' });
        }
    });

    // ==========================================
    // NOTIFICATIONS
    // ==========================================

    // Send notification
    fastify.post('/notifications/send', async (request: FastifyRequest<{
        Body: SendNotificationBody;
    }>, reply: FastifyReply) => {
        const { title, body, topic, userId, type } = request.body;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        try {
            let result;

            if (userId) {
                // Send to specific user - fetch their FCM tokens from device_tokens
                const db = getDb();
                const { data: tokens } = await db
                    .from('device_tokens')
                    .select('fcm_token')
                    .eq('user_id', userId)
                    .eq('is_active', true);

                if (tokens && tokens.length > 0) {
                    const fcmTokens = tokens.map(t => t.fcm_token);
                    result = await firebaseService.sendNotificationToDevices(fcmTokens, {
                        title,
                        body,
                        data: { type: type || 'info' }
                    });
                } else {
                    // Fallback to topic
                    const userTopic = `user_${userId}`;
                    result = await firebaseService.sendNotificationToTopic(userTopic, {
                        title,
                        body,
                        data: { type: type || 'info' }
                    });
                }
            } else {
                // Send to topic (default: all_users)
                result = await firebaseService.sendNotificationToTopic(topic || 'all_users', {
                    title,
                    body,
                    data: { type: type || 'info' }
                });
            }

            logger.info(`Admin ${request.adminUser?.email} sent notification: "${title}"`);

            // Always log the action so it appears in the in-app notification feed
            // regardless of whether Firebase push goes through successfully.
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'SEND_NOTIFICATION',
                    targetType: userId ? 'user' : 'topic',
                    targetId: userId || (topic || 'all_users'),
                    details: { title, body, type: type || 'info' },
                    ipAddress: request.ip
                });

                // PERSIST: Add to the persistent notifications table for the user feed (history)
                // This will also trigger the Realtime DB listener in the mobile app
                try {
                    const supabaseAdmin = getSupabaseServiceClient();
                    await supabaseAdmin.from('notifications').insert({
                        user_id: userId || null,
                        title,
                        body,
                        type: type || 'info',
                        created_at: new Date().toISOString()
                    });
                } catch (persistErr) {
                    logger.error(`Failed to persist notification: ${(persistErr as Error).message}`);
                }

                // PROFESSIONAL APPROACH: Securely emit real-time WebSocket fallback
                // directly from our trusted backend Service Role key, bypassing FCM failures
                // without trusting frontend P2P broadcasts.
                try {
                    const supabaseAdmin = getSupabaseServiceClient();
                    const channel = supabaseAdmin.channel('global-notifications');
                    
                    // We execute this asynchronously so it doesn't block the API response
                    channel.subscribe((status) => {
                        if (status === 'SUBSCRIBED') {
                            channel.send({
                                type: 'broadcast',
                                event: 'admin-broadcast',
                                payload: { 
                                    title, 
                                    body, 
                                    type: type || 'info', 
                                    topic: userId ? 'single' : (topic || 'all_users'), 
                                    userId: userId || null 
                                }
                            }).finally(() => {
                                // Important: Clean up the connection so the Node server doesn't leak memory sockets
                                supabaseAdmin.removeChannel(channel).catch(() => {});
                            });
                        }
                    });
                } catch (broadcastErr) {
                    logger.warn(`Failed to execute backend fallback realtime broadcast: ${(broadcastErr as Error).message}`);
                }
            }

            if (!result.success) {
                logger.warn(`Firebase push failed, but in-app notification saved: ${result.error}`);
                // Return 200 so the admin dashboard doesn't crash, but include the warning
                return { 
                    success: true, 
                    pushDelivered: false,
                    warning: 'In-app notification saved, but push delivery failed (Firebase not configured)',
                    messageId: 'internal-db-only'
                };
            }

            return { success: true, pushDelivered: true, messageId: result.id };
        } catch (error) {
            logger.error('Admin send notification error:', error);
            // On hard crash, we still want to throw an error so admin knows
            return reply.code(500).send({ error: 'Failed to broadcast notification', message: error instanceof Error ? error.message : 'Unknown error' });
        }
    });

    // ==========================================
    // DELETE single notification from audit log
    // ==========================================
    fastify.delete('/notifications/:id', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        try {
            const { error } = await db
                .from('admin_audit_log')
                .delete()
                .eq('id', request.params.id)
                .eq('action', 'SEND_NOTIFICATION');
            if (error) throw error;
            return { success: true };
        } catch (error) {
            return reply.code(500).send({ error: 'Failed to delete notification' });
        }
    });

    // ==========================================
    // DELETE all notifications for a target
    // ==========================================
    fastify.delete('/notifications/all', async (request: FastifyRequest<{
        Querystring: { target_id?: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        try {
            const targetId = request.query.target_id || 'all_users';
            const { error } = await db
                .from('admin_audit_log')
                .delete()
                .eq('action', 'SEND_NOTIFICATION')
                .eq('target_id', targetId);
            if (error) throw error;
            return { success: true };
        } catch (error) {
            return reply.code(500).send({ error: 'Failed to delete all notifications' });
        }
    });

    // ==========================================
    // ANALYTICS (NEW Phase 4)
    // ==========================================

    fastify.get('/analytics', async (_request: FastifyRequest<{
        Querystring: { days?: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const days = parseInt(_request.query.days || '30');
        const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

        try {
            // Group signups by day
            const { data: signups } = await db
                .from('user_profiles')
                .select('created_at')
                .gte('created_at', cutoffDate);

            const signupsByDay = (signups || []).reduce((acc: Record<string, number>, cur) => {
                const day = cur.created_at.split('T')[0];
                acc[day] = (acc[day] || 0) + 1;
                return acc;
            }, {});

            // Active sessions per day (approximate by created_at of user_activity_logs)
            const { data: activity } = await db
                .from('user_activity_logs')
                .select('created_at')
                .gte('created_at', cutoffDate);

            const activeByDay = (activity || []).reduce((acc: Record<string, number>, cur) => {
                const day = cur.created_at.split('T')[0];
                acc[day] = (acc[day] || 0) + 1;
                return acc;
            }, {});

            // Top watched content
            const { data: watchHistory } = await db
                .from('watch_history')
                .select('media_id, media_type, metadata')
                .gte('last_watched', cutoffDate);

            const watchCounts = (watchHistory || []).reduce((acc: Record<string, { count: number, name: string, type: string }>, cur) => {
                const key = `${cur.media_type}_${cur.media_id}`;
                if (!acc[key]) {
                    const meta = typeof cur.metadata === 'string' ? JSON.parse(cur.metadata) : (cur.metadata || {});
                    acc[key] = { count: 0, name: meta.title || meta.name || key, type: cur.media_type };
                }
                acc[key].count += 1;
                return acc;
            }, {});

            const topContent = Object.values(watchCounts)
                .sort((a, b) => b.count - a.count)
                .slice(0, 5);

            // Feedback volume over time
            const { data: feedback } = await db
                .from('feedback')
                .select('created_at')
                .gte('created_at', cutoffDate);

            const feedbackByDay = (feedback || []).reduce((acc: Record<string, number>, cur) => {
                const day = cur.created_at.split('T')[0];
                acc[day] = (acc[day] || 0) + 1;
                return acc;
            }, {});

            return {
                success: true,
                data: {
                    signupsByDay,
                    activeByDay,
                    feedbackByDay,
                    topContent
                }
            };
        } catch (error) {
            logger.error('Admin get analytics error:', error);
            return reply.code(500).send({ error: 'Failed to fetch analytics data' });
        }
    });

    // ==========================================
    // SYSTEM STATS
    // ==========================================

    fastify.get('/system/stats', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();

        try {
            // Get user counts
            const { count: totalUsers } = await db
                .from('user_profiles')
                .select('*', { count: 'exact', head: true });

            // Get DISTINCT active users (Online Users)
            const { data: activeSessionsData } = await db
                .from('user_sessions')
                .select('user_id')
                .eq('is_active', true);

            // Count unique user IDs
            const onlineUsersCount = new Set(activeSessionsData?.map(s => s.user_id) || []).size;

            // Get active sessions count (Total device sessions)
            const { count: activeSessions } = await db
                .from('user_sessions')
                .select('*', { count: 'exact', head: true })
                .eq('is_active', true);

            // Get watch history count
            const { count: totalWatchHistory } = await db
                .from('watch_history')
                .select('*', { count: 'exact', head: true });

            // Get rate limit stats
            const rateLimitStats = await userRateLimitService.getGlobalStats();

            // Get Maintenance Mode Status
            const { data: maintenanceSettings } = await db
                .from('system_settings')
                .select('value')
                .eq('key', 'maintenance_mode')
                .single();

            return {
                success: true,
                data: {
                    users: {
                        total: totalUsers || 0
                    },
                    sessions: {
                        active: onlineUsersCount || 0, // Distinct users
                        total_sessions: activeSessions || 0 // Total devices
                    },
                    maintenance: {
                        enabled: maintenanceSettings?.value?.enabled === true
                    },
                    watchHistory: {
                        total: totalWatchHistory || 0
                    },
                    rateLimiting: {
                        status: 'nominal',
                        active_blocks: rateLimitStats?.ephemeralBlocks || 0
                    },
                    timestamp: new Date().toISOString()
                }
            };
        } catch (error) {
            logger.error('Admin system stats error:', error);
            return reply.code(500).send({ error: 'Failed to fetch system stats' });
        }
    });

    // ==========================================
    // ACTIVITY LOGS (NEW)
    // ==========================================

    // Real Supabase DB metrics for admin sidebar widget
    fastify.get('/system/db-metrics', async (_request: FastifyRequest, reply: FastifyReply) => {
        try {
            const supabaseAdmin = getSupabaseServiceClient();
            const knownTables = ['user_profiles', 'user_sessions', 'watch_history', 'system_settings', 'user_activity_logs', 'feedback'];

            let tableCount = 0;
            let totalRows = 0;

            // Single pass: count tables and rows
            for (const table of knownTables) {
                try {
                    const { count, error } = await supabaseAdmin.from(table).select('*', { count: 'exact', head: true });
                    if (!error) {
                        tableCount++;
                        totalRows += (count || 0);
                    }
                } catch { /* table might not exist */ }
            }

            // Get REAL database size via pg_database_size RPC
            let dbSizeMb = 0;
            try {
                const { data: sizeData } = await supabaseAdmin.rpc('get_db_size_mb' as any);
                if (typeof sizeData === 'number') {
                    dbSizeMb = sizeData;
                }
            } catch {
                // Fallback estimate if RPC doesn't exist
                dbSizeMb = parseFloat(((totalRows * 0.5) / 1024).toFixed(2));
            }

            return {
                success: true,
                data: {
                    db_size_mb: dbSizeMb,
                    table_count: tableCount,
                    total_rows: totalRows
                }
            };
        } catch (error) {
            logger.error('Admin db-metrics error:', error);
            return reply.code(500).send({ error: 'Failed to fetch DB metrics' });
        }
    });

    // Get global activity logs
    fastify.get('/logs', async (request: FastifyRequest<{
        Querystring: { limit?: string; offset?: string; scope?: string; type?: string; order?: 'asc' | 'desc' }
    }>, reply: FastifyReply) => {
        const limit = Math.min(parseInt(request.query.limit || '100'), 500);
        const offset = parseInt(request.query.offset || '0');
        const scope = request.query.scope;
        const type = request.query.type;
        const order = request.query.order;

        const filters: { type?: string[]; order?: 'asc' | 'desc' } = {};

        // Scope Mapping
        if (scope === 'user') {
            filters.type = ['VIEWING', 'SEARCH', 'NAVIGATION'];
        } else if (scope === 'system') {
            filters.type = ['SYSTEM', 'ERROR', 'SECURITY_ALERT'];
        } else if (type && type !== 'all') {
            filters.type = [type];
        }

        if (order) filters.order = order;

        try {
            const { logs, total } = await userActivityService.getGlobalLogs(limit, offset, filters);
            return {
                success: true,
                data: logs,
                pagination: {
                    total,
                    limit,
                    offset,
                    hasMore: (offset + logs.length) < (total || 0) // Basic hasMore check
                }
            };
        } catch (error) {
            logger.error('Admin get global logs error:', error);
            return reply.code(500).send({ error: 'Failed to fetch activity logs' });
        }
    });

    // Get specific user logs
    fastify.get('/users/:id/logs', async (request: FastifyRequest<{
        Params: { id: string },
        Querystring: { limit?: string; offset?: string }
    }>, reply: FastifyReply) => {
        const { id } = request.params;
        const limit = Math.min(parseInt(request.query.limit || '50'), 500);
        const offset = parseInt(request.query.offset || '0');

        try {
            const { logs, total } = await userActivityService.getUserLogs(id, limit, offset);
            return {
                success: true,
                data: logs,
                pagination: {
                    total,
                    limit,
                    offset,
                    hasMore: (offset + logs.length) < (total || 0)
                }
            };
        } catch (error) {
            logger.error('Admin get user logs error:', error);
            return reply.code(500).send({ error: 'Failed to fetch user logs' });
        }
    });

    // Clear all history
    fastify.delete('/logs', async (request: FastifyRequest, reply: FastifyReply) => {
        try {
            if (!request.adminUser) return reply.code(403).send({ error: 'Unauthorized' });

            await userActivityService.clearAllLogs();
            logger.info(`Admin ${request.adminUser.email} CLEARED ALL ACTIVITY LOGS`);
            
            await logAdminAction({
                adminId: request.adminUser.id,
                action: 'CLEAR_ALL_LOGS',
                targetType: 'system',
                ipAddress: request.ip
            });

            return { success: true, message: 'All activity history cleared' };
        } catch (error) {
            logger.error('Admin clear all logs error:', error);
            return reply.code(500).send({ error: 'Failed to clear activity logs' });
        }
    });

    // Clear specific user history
    fastify.delete('/users/:id/logs', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const { id } = request.params;
        try {
            await userActivityService.clearUserLogs(id);
            logger.info(`Admin ${request.adminUser?.email} cleared logs for user ${id}`);
            
            const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'CLEAR_USER_LOGS',
                    targetType: 'user',
                    targetId: id,
                    ipAddress: request.ip
                });
            }

            return { success: true, message: 'User history cleared' };
        } catch (error) {
            logger.error('Admin clear user logs error:', error);
            return reply.code(500).send({ error: 'Failed to clear user logs' });
        }
    });

    // ==========================================
    // DATABASE CLEANUP
    // ==========================================

    fastify.post('/cleanup/stale-sessions', async (request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        const cutoffDate = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(); // 24 hours ago

        try {
            const { data, error } = await db
                .from('user_sessions')
                .delete()
                .lt('updated_at', cutoffDate)
                .select('id');

            if (error) throw error;

            const deletedCount = data?.length || 0;
            logger.info(`Admin ${request.adminUser?.email} cleaned up ${deletedCount} stale sessions`);

            const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'CLEANUP_STALE_SESSIONS',
                    targetType: 'system',
                    details: { deletedCount },
                    ipAddress: request.ip
                });
            }

            return { success: true, deletedCount };
        } catch (error) {
            logger.error('Admin cleanup error:', error);
            return reply.code(500).send({ error: 'Failed to cleanup stale sessions' });
        }
    });

    // ==========================================
    // AUDIT LOGS (NEW)
    // ==========================================

    // Get admin audit logs
    fastify.get('/audit-log', async (request: FastifyRequest<{
        Querystring: { limit?: string; offset?: string; action?: string; admin_id?: string }
    }>, reply: FastifyReply) => {
        const limit = Math.min(parseInt(request.query.limit || '50'), 500);
        const offset = parseInt(request.query.offset || '0');
        const actionFilt = request.query.action;
        const adminIdFilt = request.query.admin_id;

        try {
            const supabaseAdmin = getSupabaseServiceClient();
            
            // Step 1: Fetch audit logs (no FK join — admin_id references auth.users, not user_profiles)
            let query = supabaseAdmin
                .from('admin_audit_log')
                .select('*', { count: 'exact' });

            if (actionFilt) query = query.eq('action', actionFilt);
            if (adminIdFilt) query = query.eq('admin_id', adminIdFilt);

            const { data: logs, count, error } = await query
                .order('created_at', { ascending: false })
                .range(offset, offset + limit - 1);

            if (error) throw error;

            // Step 2: Batch-fetch admin profiles for display
            const adminIds = [...new Set((logs || []).map(l => l.admin_id).filter(Boolean))];
            let profileMap: Record<string, { display_name: string; email: string; avatar: string }> = {};

            if (adminIds.length > 0) {
                const { data: profiles } = await supabaseAdmin
                    .from('user_profiles')
                    .select('user_id, display_name, email, avatar')
                    .in('user_id', adminIds);

                for (const p of (profiles || [])) {
                    profileMap[p.user_id] = { display_name: p.display_name, email: p.email, avatar: p.avatar };
                }
            }

            // Step 3: Merge profiles into logs
            const enrichedLogs = (logs || []).map(log => ({
                ...log,
                admin_profile: profileMap[log.admin_id] || null
            }));

            return {
                success: true,
                data: enrichedLogs,
                pagination: {
                    total: count || 0,
                    limit,
                    offset,
                    hasMore: (offset + enrichedLogs.length) < (count || 0)
                }
            };
        } catch (error) {
            logger.error('Admin get audit logs error:', error);
            return reply.code(500).send({ error: 'Failed to fetch audit logs' });
        }
    });

    // ==========================================
    // SECURITY: SHARED FINGERPRINTS
    // ==========================================

    // Get fingerprints shared across multiple accounts (abuse detection)
    fastify.get('/security/shared-fingerprints', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();

        try {
            // Find fingerprints used by 2+ distinct users
            // Step 1: Call RPC to get aggregated shared fingerprints
            const { data: shared, error } = await db.rpc('get_shared_fingerprints');

            if (error) throw error;
            if (!shared || shared.length === 0) {
                return { success: true, data: [] };
            }

            // Step 2: Enrich with user profiles for display
            const allUserIds = [...new Set(((shared as any[]) || []).flatMap(s => s.user_ids))];
            let profileMap: Record<string, { display_name: string; email: string; avatar: string; banned: boolean }> = {};
            
            if (allUserIds.length > 0) {
                const { data: profiles } = await db
                    .from('user_profiles')
                    .select('user_id, display_name, email, avatar, banned')
                    .in('user_id', allUserIds);

                for (const p of (profiles || [])) {
                    profileMap[p.user_id] = {
                        display_name: p.display_name,
                        email: p.email,
                        avatar: p.avatar,
                        banned: p.banned
                    };
                }
            }

            const enriched = ((shared as any[]) || []).map((entry: any) => ({
                ...entry,
                users: entry.user_ids.map((uid: string) => ({
                    user_id: uid,
                    ...(profileMap[uid] || { display_name: 'Unknown', email: 'Unknown', avatar: null, banned: false })
                }))
            }));

            return { success: true, data: enriched };
        } catch (error) {
            logger.error('Admin shared fingerprints error:', error);
            return reply.code(500).send({ error: 'Failed to fetch shared fingerprints' });
        }
    });

    // Ingest daily streaming charts from FlixPatrol via Firecrawl manually
    fastify.post('/ingest-charts', {
        schema: {
            response: {
                200: Type.Object({
                    success: Type.Boolean(),
                    message: Type.String()
                }),
                500: Type.Object({
                    success: Type.Boolean(),
                    error: Type.String()
                })
            }
        }
    }, async (request, reply) => {
        try {
            const adminId = request.adminUser?.id || 'system';
            await logAdminAction({
                adminId,
                action: 'trigger_charts_ingestion',
                details: { triggered_by: request.adminUser?.email || 'admin' },
                ipAddress: request.ip
            });

            await streamingChartsService.ingestAllCharts();

            return { success: true, message: 'Streaming charts ingestion completed successfully' };
        } catch (error: any) {
            logger.error('Manual charts ingestion failed:', error);
            return reply.code(500).send({ success: false, error: error.message || 'Internal Server Error' });
        }
    });
};

export default adminRoutes;
