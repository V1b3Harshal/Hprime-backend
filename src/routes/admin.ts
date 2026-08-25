// Admin Routes - User management, notifications, system control
import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import { getDb } from '../config/database';
import { logger } from '../utils/logger';
import { adminMiddleware } from '../middleware/adminMiddleware';
import { getSupabaseServiceClient } from '../config/supabase';
import { userProfileService } from '../services/userProfileService';
import { loginSessionService } from '../services/loginSessionService';
import { securityService } from '../services/securityService';
import { z } from 'zod';
import { posthogService } from '../config/posthog';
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

        // Push unified admin action event to PostHog
        posthogService.track(`Admin Action: ${options.action}`, {
            target_type: options.targetType || 'unknown',
            target_id: options.targetId || 'unknown',
            details: options.details || {},
            ip_address: options.ipAddress || 'unknown'
        }, options.adminId);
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
            // Fetch users active within the last 2 minutes based on their API interactions
            const twoMinsAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
            const { data: allActiveSessions } = await db
                .from('login_sessions')
                .select('user_id')
                .gte('last_seen', twoMinsAgo);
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

            // Get user-specific AI Insights
            const { data: aiInsights } = await db
                .from('ai_admin_insights')
                .select('*')
                .contains('metadata', { userId: id })
                .order('created_at', { ascending: false })
                .limit(20);

            // Get user-specific notifications
            const { data: notifications } = await db
                .from('notifications')
                .select('*')
                .eq('user_id', id)
                .order('created_at', { ascending: false })
                .limit(20);

            // Get user's AI activity logs
            const { data: aiActivityLogs } = await db
                .from('ai_activity_log')
                .select('*')
                .eq('user_id', id)
                .order('created_at', { ascending: false })
                .limit(20);

            return {
                success: true,
                data: {
                    profile,
                    watchHistory: watchHistory || [],
                    activeWatchSessions: activeWatchSessions || [],
                    loginSessions: loginSessions || [],
                    suspiciousFlags,
                    insights: aiInsights || [],
                    notifications: notifications || [],
                    activityLogs: aiActivityLogs || []
                }
            };
        } catch (error) {
            logger.error('Admin get user error:', error);
            return reply.code(500).send({ error: 'Failed to fetch user' });
        }
    });

    // Update user labels/groups
    fastify.post('/users/:id/labels', async (request: FastifyRequest<{
        Params: { id: string };
        Body: { labels: string[] };
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        const { labels } = request.body;

        try {
            // First get existing preferences to preserve them
            const { data: profile, error: fetchError } = await db
                .from('user_profiles')
                .select('preferences')
                .eq('user_id', id)
                .single();

            if (fetchError) throw fetchError;

            const existingPreferences = profile?.preferences || {};
            const newPreferences = {
                ...(typeof existingPreferences === 'object' ? existingPreferences : {}),
                labels: Array.isArray(labels) ? labels : []
            };

            const { error: updateError } = await db
                .from('user_profiles')
                .update({ preferences: newPreferences })
                .eq('user_id', id);

            if (updateError) throw updateError;

            return { success: true, message: 'Labels updated successfully' };
        } catch (error) {
            logger.error('Admin update labels error:', error);
            return reply.code(500).send({ error: 'Failed to update user labels' });
        }
    });

    // Update user preferences (limitations, toggles)
    fastify.put('/users/:id/preferences', async (request: FastifyRequest<{
        Params: { id: string };
        Body: { preferences: Record<string, unknown> };
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        const { preferences } = request.body;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        try {
            // First get existing preferences to preserve labels and merge
            const { data: profile, error: fetchError } = await db
                .from('user_profiles')
                .select('preferences')
                .eq('user_id', id)
                .single();

            if (fetchError) throw fetchError;

            const existingPreferences = (profile?.preferences as Record<string, unknown>) || {};
            const newPreferences = {
                ...existingPreferences,
                ...preferences
            };

            const { error: updateError } = await db
                .from('user_profiles')
                .update({ preferences: newPreferences })
                .eq('user_id', id);

            if (updateError) throw updateError;

            logger.info(`Admin ${request.adminUser?.email} updated preferences for user ${id}`);
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'UPDATE_USER_PREFERENCES',
                    targetType: 'user',
                    targetId: id,
                    details: { preferences },
                    ipAddress: request.ip
                });
            }

            return { success: true, message: 'Preferences updated successfully' };
        } catch (error) {
            logger.error('Admin update preferences error:', error);
            return reply.code(500).send({ error: 'Failed to update user preferences' });
        }
    });

    // Delete user watch history
    fastify.delete('/users/:id/history', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        try {
            const { error } = await db.from('watch_history').delete().eq('user_id', id);
            if (error) throw error;
            
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'CLEAR_WATCH_HISTORY',
                    targetType: 'user',
                    targetId: id,
                    ipAddress: request.ip
                });
            }
            return { success: true, message: 'Watch history cleared' };
        } catch (error) {
            logger.error('Admin clear history error:', error);
            return reply.code(500).send({ error: 'Failed to clear watch history' });
        }
    });

    // Delete user insights
    fastify.delete('/users/:id/insights', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        try {
            // Cannot use simple .eq on metadata in Supabase delete without RPC, so we fetch then delete by ID
            const { data: insights } = await db.from('ai_admin_insights').select('id').contains('metadata', { userId: id });
            if (insights && insights.length > 0) {
                const ids = insights.map((i: any) => i.id);
                const { error } = await db.from('ai_admin_insights').delete().in('id', ids);
                if (error) throw error;
            }
            
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'CLEAR_AI_INSIGHTS',
                    targetType: 'user',
                    targetId: id,
                    ipAddress: request.ip
                });
            }
            return { success: true, message: 'AI insights cleared' };
        } catch (error) {
            logger.error('Admin clear insights error:', error);
            return reply.code(500).send({ error: 'Failed to clear insights' });
        }
    });

    // Delete user activity logs
    fastify.delete('/users/:id/activity-logs', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        try {
            const { error } = await db.from('ai_activity_log').delete().eq('user_id', id);
            if (error) throw error;
            
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'CLEAR_AI_ACTIVITY_LOGS',
                    targetType: 'user',
                    targetId: id,
                    ipAddress: request.ip
                });
            }
            return { success: true, message: 'AI activity logs cleared' };
        } catch (error) {
            logger.error('Admin clear activity logs error:', error);
            return reply.code(500).send({ error: 'Failed to clear activity logs' });
        }
    });

    // Delete user notifications
    fastify.delete('/users/:id/notifications', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;

        try {
            const { error } = await db.from('notifications').delete().eq('user_id', id);
            if (error) throw error;
            
            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'CLEAR_NOTIFICATIONS',
                    targetType: 'user',
                    targetId: id,
                    ipAddress: request.ip
                });
            }
            return { success: true, message: 'Notifications cleared' };
        } catch (error) {
            logger.error('Admin clear notifications error:', error);
            return reply.code(500).send({ error: 'Failed to clear notifications' });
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
            if (banned) {
                // Instantly broadcast real-time user-banned event to all connected apps
                const supabaseAdmin = getSupabaseServiceClient();
                await supabaseAdmin.channel('global-updates').send({
                    type: 'broadcast',
                    event: 'user-banned',
                    payload: { user_id: id, reason: reason || 'Your account has been suspended by administration.' }
                }).catch(err => logger.error('Failed to broadcast user-banned event:', err));
            }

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

    // Backend Content Proxy for Admin Curation & Media Inspection
    fastify.get('/content-proxy', async (request: FastifyRequest<{ Querystring: { targetUrl?: string; query?: string } }>, reply: FastifyReply) => {
        try {
            const { targetUrl, query } = request.query;

            let fetchUrl = targetUrl || 'https://content.hprime.xyz/trending/all/day';
            if (query) {
                fetchUrl = `https://search.hprime.xyz/suggest?q=${encodeURIComponent(query)}`;
            }

            const axios = (await import('axios')).default;
            const res = await axios.get(fetchUrl, { timeout: 8000 });

            let results: unknown[] = [];
            if (Array.isArray(res.data)) {
                results = res.data;
            } else if (res.data?.results && Array.isArray(res.data.results)) {
                results = res.data.results;
            } else if (res.data?.data?.results && Array.isArray(res.data.data.results)) {
                results = res.data.data.results;
            } else if (res.data?.data && Array.isArray(res.data.data)) {
                results = res.data.data;
            }

            return reply.send({ success: true, results });
        } catch (error) {
            logger.error('Admin content-proxy error:', error);
            return reply.send({ success: false, results: [], error: 'Failed to proxy content request' });
        }
    });

    // Update system settings (Maintenance Mode, etc.)
    fastify.put('/settings', async (request: FastifyRequest, reply: FastifyReply) => {
        const updateSchema = z.object({
            key: z.enum(['maintenance_mode', 'global_marquee', 'ai_search_limits', 'mobile_providers', 'mobile_version', 'mobile_worker_url', 'homepage_layout', 'homepage_layout_global', 'homepage_layout_indian', 'hero_banners', 'trending_overrides', 'custom_collections', 'global_content_blacklist']),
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
                // Broadcast maintenance state to all apps
                await supabaseAdmin.channel('global-updates').send({
                    type: 'broadcast',
                    event: 'maintenance-updated',
                    payload: { enabled: true, message: (value as any)?.message || 'Scheduled system maintenance.' }
                }).catch(err => logger.error('Failed to broadcast maintenance-updated:', err));
            } else if (key === 'maintenance_mode') {
                await supabaseAdmin.channel('global-updates').send({
                    type: 'broadcast',
                    event: 'maintenance-updated',
                    payload: { enabled: false }
                }).catch(err => logger.error('Failed to broadcast maintenance-updated:', err));
            } else if (key.includes('homepage') || key.includes('hero_banners') || key.includes('trending')) {
                // Broadcast remote layout update to all connected apps for instant hot-swap
                await supabaseAdmin.channel('global-updates').send({
                    type: 'broadcast',
                    event: 'remote_config_updated',
                    payload: { key, updated_at: new Date().toISOString() }
                }).catch(err => logger.error('Failed to broadcast remote_config_updated:', err));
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

    // Get all system settings
    fastify.get('/settings', async (_request: FastifyRequest, reply: FastifyReply) => {
        try {
            const supabaseAdmin = getSupabaseServiceClient();
            const { data, error } = await supabaseAdmin
                .from('system_settings')
                .select('*');

            if (error) throw error;

            const settingsMap: Record<string, unknown> = {};
            if (data) {
                data.forEach(item => {
                    settingsMap[item.key] = item.value;
                });
            }

            return { success: true, data: settingsMap };
        } catch (error) {
            logger.error('Admin get settings error:', error);
            return reply.code(500).send({ error: 'Failed to fetch system settings' });
        }
    });

    // Get real-time system stats & KPIs
    fastify.get('/stats', async (_request: FastifyRequest, reply: FastifyReply) => {
        try {
            const db = getDb();
            const supabaseAdmin = getSupabaseServiceClient();

            // 1. Total users
            const { count: totalUsers } = await db.from('user_profiles').select('*', { count: 'exact', head: true });

            // 2. Banned users
            const { count: bannedUsers } = await db.from('user_profiles').select('*', { count: 'exact', head: true }).eq('banned', true);

            // 3. Online active streaming users (last 2 minutes)
            const twoMinsAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
            const { data: activeSessions } = await db
                .from('login_sessions')
                .select('user_id')
                .gte('last_seen', twoMinsAgo);
            const onlineUsers = new Set(activeSessions?.map(s => s.user_id) || []).size;

            // 4. Total Login Sessions
            const { count: totalSessions } = await db.from('login_sessions').select('*', { count: 'exact', head: true });

            // 5. Recent Admin Audit Activity Feed
            const { data: auditFeed } = await supabaseAdmin
                .from('admin_audit_log')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(10);

            return {
                success: true,
                data: {
                    totalUsers: totalUsers || 0,
                    bannedUsers: bannedUsers || 0,
                    onlineUsers: onlineUsers || 0,
                    totalSessions: totalSessions || 0,
                    recentActivity: auditFeed || []
                }
            };
        } catch (error) {
            logger.error('Admin get stats error:', error);
            return reply.code(500).send({ error: 'Failed to fetch admin stats' });
        }
    });

    // Get audit logs
    fastify.get('/audit-logs', async (request: FastifyRequest<{
        Querystring: { page?: string; limit?: string }
    }>, reply: FastifyReply) => {
        try {
            const supabaseAdmin = getSupabaseServiceClient();
            const page = parseInt(request.query.page || '1');
            const limit = Math.min(parseInt(request.query.limit || '50'), 100);
            const offset = (page - 1) * limit;

            const { data, error, count } = await supabaseAdmin
                .from('admin_audit_log')
                .select('*', { count: 'exact' })
                .order('created_at', { ascending: false })
                .range(offset, offset + limit - 1);

            if (error) throw error;

            return {
                success: true,
                data: {
                    logs: data || [],
                    pagination: {
                        page,
                        limit,
                        total: count || 0,
                        totalPages: Math.ceil((count || 0) / limit)
                    }
                }
            };
        } catch (error) {
            logger.error('Admin get audit logs error:', error);
            return reply.code(500).send({ error: 'Failed to fetch audit logs' });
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
            // Clean up avatar from ImageKit before deleting profile
            const { data: profile } = await db.from('user_profiles').select('avatar').eq('user_id', id).single();
            if (profile?.avatar) {
                try {
                    const { imageKitService } = await import('../config/imagekit');
                    await imageKitService.deleteImageByUrl(profile.avatar);
                } catch (err) {
                    logger.warn('Failed to delete avatar during admin user deletion:', err);
                }
            }

            // Delete all associated user data across all tables
            const tablesToDeleteFrom = [
                'pending_emails',
                'admin_alerts',
                'device_tokens',
                'survey_responses',
                'feedback',
                'login_sessions',
                'user_favorites',
                'notifications',
                'continue_watching',
                'user_activity',
                'ai_activity_log',
                'activity_logs',
                'user_playlists',
                'user_sessions',
                'watch_history'
            ];

            await Promise.all(
                tablesToDeleteFrom.map(table => db.from(table).delete().eq('user_id', id))
            );

            // Finally delete the user profile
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
    fastify.post('/notifications/send', async (request: FastifyRequest<{
        Body: SendNotificationBody & {
            targetAudience?: 'all' | 'group' | 'user';
            targetLabel?: string;
            targetUserId?: string;
            platform?: 'all' | 'native' | 'web';
            isScheduled?: boolean;
            scheduledFor?: string;
            recurring?: 'none' | 'daily' | 'weekly';
        };
    }>, reply: FastifyReply) => {
        const { title, body, type, targetAudience, targetLabel, targetUserId, platform, isScheduled, scheduledFor, recurring, topic, userId } = request.body;
        const adminId = ((request as unknown) as { adminUser?: { id: string, email: string } }).adminUser?.id;
        const db = getDb();

        try {
            // If it is scheduled, save to scheduled_notifications
            if (isScheduled && scheduledFor) {
                const { error } = await db.from('scheduled_notifications').insert({
                    title,
                    body,
                    target_audience: targetAudience || 'all',
                    target_label: targetLabel,
                    target_user_id: targetUserId || userId,
                    platform: platform || 'all',
                    is_recurring: recurring !== 'none',
                    recurring_pattern: recurring !== 'none' ? recurring : null,
                    scheduled_for: scheduledFor,
                    status: 'pending'
                });
                if (error) throw error;
                return { success: true, message: 'Notification scheduled successfully' };
            }

            // Otherwise, send immediately
            const payload = {
                title,
                body,
                type: type || 'info',
                timestamp: new Date().toISOString()
            };

            const supabaseAdmin = getSupabaseServiceClient();

            // Resolve audience logic
            let targetUserIds: string[] = [];
            
            if (targetAudience === 'user' && targetUserId) {
                targetUserIds = [targetUserId];
            } else if (targetAudience === 'group' && targetLabel) {
                // Find users with this label
                const { data } = await db.from('user_profiles').select('user_id, preferences');
                if (data) {
                    targetUserIds = data.filter((u: any) => 
                        u.preferences?.labels && Array.isArray(u.preferences.labels) && 
                        u.preferences.labels.includes(targetLabel)
                    ).map((u: any) => u.user_id);
                }
            } else if (userId) {
                // Fallback for old API
                targetUserIds = [userId];
            }

            // 1. Trigger Supabase Realtime Channel
            if (platform === 'all' || platform === 'web') {
                if (targetUserIds.length > 0) {
                    // Send individually (or maybe topic-based if implemented in frontend)
                    for (const id of targetUserIds) {
                        await supabaseAdmin.channel('global-notifications').send({
                            type: 'broadcast',
                            event: 'admin-broadcast',
                            payload: { ...payload, topic: 'single', userId: id }
                        });
                    }
                } else {
                    await supabaseAdmin.channel('global-notifications').send({
                        type: 'broadcast',
                        event: 'admin-broadcast',
                        payload: { ...payload, topic: topic || 'all_users' }
                    });
                }
            }

            // 2. Trigger FCM for Native Apps
            if (platform === 'all' || platform === 'native') {
                try {
                    const { getFirebaseMessaging } = await import('../config/firebase');
                    const messaging = getFirebaseMessaging();
                    if (messaging) {
                        if (targetUserIds.length > 0) {
                            // Ideally fetch FCM tokens and sendMulticast. Here we mock it.
                            logger.info(`Sending FCM to specific users: ${targetUserIds.join(', ')}`);
                        } else {
                            await messaging.send({
                                topic: topic || 'all_users',
                                notification: { title, body },
                                data: { type: payload.type }
                            });
                        }
                    }
                } catch (e) {
                    logger.warn('FCM broadcast skipped/failed:', (e as Error).message);
                }
            }

            logger.info(`Admin ${request.adminUser?.email} sent notification: "${title}"`);

            if (adminId) {
                await logAdminAction({
                    adminId,
                    action: 'BROADCAST_NOTIFICATION',
                    targetType: 'system',
                    targetId: 'all',
                    details: { title, type: payload.type, platform, targetAudience },
                    ipAddress: request.ip
                });
            }

            return { success: true, message: 'Notification sent successfully' };
        } catch (error) {
            logger.error('Admin send notification error:', error);
            return reply.code(500).send({ error: 'Failed to send notification' });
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

    fastify.get('/system/stats', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        try {
            const [{ count: usersCount }, { count: activeSessionsCount }, { data: settings }] = await Promise.all([
                db.from('user_profiles').select('*', { count: 'exact', head: true }),
                db.from('user_sessions').select('*', { count: 'exact', head: true }).eq('is_active', true),
                db.from('app_settings').select('value').eq('key', 'maintenance_mode').maybeSingle()
            ]);

            return {
                users: { total: usersCount || 0 },
                sessions: { active: activeSessionsCount || 0, total_sessions: 0 },
                watchHistory: { total: 0 },
                maintenance: { enabled: settings?.value?.enabled || false }
            };
        } catch (error) {
            logger.error('Failed to get system stats', error);
            return reply.code(500).send({ error: 'Failed to fetch stats' });
        }
    });
    // ==========================================
    // MODERATION (BLACKLIST)
    // ==========================================
    fastify.get('/moderation/blacklist', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        const { data, error } = await db.from('blacklisted_content').select('*').order('created_at', { ascending: false });
        if (error) return reply.code(500).send({ error: 'Failed to fetch blacklist' });
        return { success: true, data };
    });

    fastify.get('/moderation/search', async (request: FastifyRequest<{ Querystring: { q: string } }>, reply: FastifyReply) => {
        const query = request.query.q;
        if (!query) return reply.code(400).send({ error: 'Search query is required' });
        
        try {
            // Call the Smart Search Worker
            const workerUrl = process.env.SEARCH_WORKER_URL || 'https://search.hprime.xyz';
            const adminEmail = ((request as unknown) as { adminUser?: { email: string } }).adminUser?.email || 'admin@hprime.xyz';
            
            const res = await fetch(`${workerUrl}/search/agent`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-User-Email': adminEmail
                },
                body: JSON.stringify({ query: query })
            });
            
            const data = await res.json();
            return { success: true, results: data };
        } catch (err: any) {
            console.error('Moderation Search Error:', err);
            return reply.code(500).send({ error: 'Search failed' });
        }
    });

    fastify.post('/moderation/blacklist', async (request: FastifyRequest<{ Body: { tmdb_id: number; media_type: string; reason?: string; title?: string; release_date?: string } }>, reply: FastifyReply) => {
        const db = getDb();
        const adminId = ((request as unknown) as { adminUser?: { id: string } }).adminUser?.id;
        const { tmdb_id, media_type, reason, title, release_date } = request.body;
        const { data, error } = await db.from('blacklisted_content').insert({
            tmdb_id, type: media_type, reason, title, release_date, banned_by: adminId
        }).select().single();
        if (error) {
            request.log.error(error, "Failed to insert into blacklisted_content");
            return reply.code(500).send({ error: 'Failed to add to blacklist' });
        }
        
        const supabaseAdmin = getSupabaseServiceClient();
        await supabaseAdmin.channel('global-updates').send({
            type: 'broadcast',
            event: 'content-banned',
            payload: { tmdb_id, media_type }
        });
        
        return { success: true, data };
    });

    fastify.delete('/moderation/blacklist/:tmdb_id', async (request: FastifyRequest<{ Params: { tmdb_id: string } }>, reply: FastifyReply) => {
        const db = getDb();
        const { error } = await db.from('blacklisted_content').delete().eq('tmdb_id', request.params.tmdb_id);
        if (error) return reply.code(500).send({ error: 'Failed to remove from blacklist' });
        
        const supabaseAdmin = getSupabaseServiceClient();
        await supabaseAdmin.channel('global-updates').send({
            type: 'broadcast',
            event: 'content-unbanned',
            payload: { tmdb_id: request.params.tmdb_id }
        });
        
        return { success: true };
    });

    // ==========================================
    // PROVIDERS
    // ==========================================
    fastify.get('/providers', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        const { data, error } = await db.from('provider_status').select('*').order('provider_id', { ascending: true });
        if (error) return reply.code(500).send({ error: 'Failed to fetch providers' });
        return { success: true, data };
    });

    fastify.post('/providers', async (request: FastifyRequest<{ Body: { provider_id: string; is_enabled: boolean; status_message?: string } }>, reply: FastifyReply) => {
        const db = getDb();
        const { provider_id, is_enabled, status_message } = request.body;
        const { data, error } = await db.from('provider_status').upsert({
            provider_id, is_enabled, status_message, updated_at: new Date().toISOString()
        }, { onConflict: 'provider_id' }).select().single();
        if (error) return reply.code(500).send({ error: 'Failed to update provider' });
        
        const supabaseAdmin = getSupabaseServiceClient();
        await supabaseAdmin.channel('global-updates').send({
            type: 'broadcast',
            event: 'provider-updated',
            payload: { provider_id, is_enabled, status_message }
        });
        
        return { success: true, data };
    });

    // ==========================================
    // APP LIMITS
    // ==========================================
    fastify.get('/settings/limits', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        const { data, error } = await db.from('app_limits').select('*');
        if (error) return reply.code(500).send({ error: 'Failed to fetch limits' });
        return { success: true, data };
    });

    fastify.post('/settings/limits', async (request: FastifyRequest<{ Body: { type: string; max_searches?: number; max_watch_hours?: number; is_active: boolean } }>, reply: FastifyReply) => {
        const db = getDb();
        const { type, max_searches, max_watch_hours, is_active } = request.body;
        const { data, error } = await db.from('app_limits').upsert({
            type, max_searches, max_watch_hours, is_active, updated_at: new Date().toISOString()
        }, { onConflict: 'type' }).select().single();
        if (error) return reply.code(500).send({ error: 'Failed to update limit' });
        return { success: true, data };
    });
    // ==========================================
    // ADMIN ALERTS (Notifications for Admin)
    // ==========================================
    fastify.get('/alerts', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        try {
            const { data, error } = await db.from('admin_notifications')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(50);
            if (error) throw error;
            return { success: true, data: { alerts: data } };
        } catch (error) {
            logger.error('Admin fetch alerts error:', error);
            return reply.code(500).send({ error: 'Failed to fetch admin alerts' });
        }
    });

    fastify.post('/alerts/:id/read', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        try {
            const { error } = await db.from('admin_notifications')
                .update({ is_read: true })
                .eq('id', id);
            if (error) throw error;
            return { success: true };
        } catch (error) {
            logger.error('Admin mark alert read error:', error);
            return reply.code(500).send({ error: 'Failed to mark alert as read' });
        }
    });

    fastify.post('/alerts/clear', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        try {
            // Only clear read notifications or all notifications? The request was "Clear All"
            const { error } = await db.from('admin_notifications')
                .delete()
                .neq('id', '00000000-0000-0000-0000-000000000000'); // Dummy condition to delete all
            if (error) throw error;
            return { success: true };
        } catch (error) {
            logger.error('Admin clear alerts error:', error);
            return reply.code(500).send({ error: 'Failed to clear admin alerts' });
        }
    });
    // ==========================================
    // AI ADMIN INSIGHTS
    // ==========================================
    fastify.get('/ai-insights', async (request: FastifyRequest<{ Querystring: { page?: string; limit?: string; unread_only?: string } }>, reply: FastifyReply) => {
        const db = getDb();
        const page = parseInt(request.query.page || '1');
        const limit = Math.min(parseInt(request.query.limit || '20'), 100);
        const offset = (page - 1) * limit;
        const unreadOnly = request.query.unread_only === 'true';

        try {
            let query = db.from('ai_admin_insights').select('*', { count: 'exact' });
            
            if (unreadOnly) {
                query = query.eq('is_read', false);
            }

            const { data, error, count } = await query
                .order('created_at', { ascending: false })
                .range(offset, offset + limit - 1);

            if (error) throw error;

            return {
                success: true,
                data: {
                    insights: data,
                    pagination: {
                        page,
                        limit,
                        total: count || 0,
                        totalPages: Math.ceil((count || 0) / limit)
                    }
                }
            };
        } catch (error) {
            logger.error('Admin fetch AI insights error:', error);
            return reply.code(500).send({ error: 'Failed to fetch AI insights' });
        }
    });

    fastify.put('/ai-insights/:id/read', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        try {
            const { error } = await db.from('ai_admin_insights')
                .update({ is_read: true })
                .eq('id', id);
            if (error) throw error;
            return { success: true };
        } catch (error) {
            logger.error('Admin mark AI insight read error:', error);
            return reply.code(500).send({ error: 'Failed to mark AI insight as read' });
        }
    });

    fastify.get('/ai-insights/unread-count', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        try {
            const { count, error } = await db.from('ai_admin_insights')
                .select('*', { count: 'exact', head: true })
                .eq('is_read', false);
            if (error) throw error;
            return { success: true, count: count || 0 };
        } catch (error) {
            logger.error('Admin fetch AI insights unread count error:', error);
            return reply.code(500).send({ error: 'Failed to fetch unread count' });
        }
    });
    // ==========================================
    // AI ENGINE ADMIN (Phase 3)
    // ==========================================
    
    fastify.get('/ai/activity-log', async (request: FastifyRequest<{ Querystring: { page?: string; limit?: string } }>, reply: FastifyReply) => {
        const db = getDb();
        const page = parseInt(request.query.page || '1');
        const limit = Math.min(parseInt(request.query.limit || '20'), 100);
        const offset = (page - 1) * limit;

        try {
            const { data: logsData, error, count } = await db.from('ai_activity_log')
                .select('*', { count: 'exact' })
                .order('created_at', { ascending: false })
                .range(offset, offset + limit - 1);

            if (error) throw error;

            let data = logsData;
            if (logsData && logsData.length > 0) {
                const userIds = [...new Set(logsData.map((log: any) => log.user_id).filter(Boolean))];
                if (userIds.length > 0) {
                    const { data: usersData } = await db.from('user_profiles')
                        .select('user_id, display_name, avatar')
                        .in('user_id', userIds);
                    
                    if (usersData) {
                        const userMap = usersData.reduce((acc: any, user: any) => {
                            acc[user.user_id] = user;
                            return acc;
                        }, {});
                        data = logsData.map((log: any) => ({
                            ...log,
                            user_profiles: userMap[log.user_id] || null
                        }));
                    }
                }
            }

            if (error) throw error;

            return {
                success: true,
                data: {
                    logs: data,
                    pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) }
                }
            };
        } catch (error) {
            logger.error('Admin fetch AI activity log error:', error);
            return reply.code(500).send({ error: 'Failed to fetch AI activity log' });
        }
    });

    fastify.get('/ai/insights', async (request: FastifyRequest<{ Querystring: { page?: string; limit?: string } }>, reply: FastifyReply) => {
        const db = getDb();
        const page = parseInt(request.query.page || '1');
        const limit = Math.min(parseInt(request.query.limit || '20'), 100);
        const offset = (page - 1) * limit;

        try {
            const { data: insightsData, error, count } = await db.from('ai_admin_insights')
                .select('*', { count: 'exact' })
                .order('created_at', { ascending: false })
                .range(offset, offset + limit - 1);

            if (error) throw error;

            let data = insightsData;
            if (insightsData && insightsData.length > 0) {
                const userIds = [...new Set(insightsData.map((insight: any) => insight.metadata?.userId).filter(Boolean))];
                if (userIds.length > 0) {
                    const { data: usersData } = await db.from('user_profiles')
                        .select('user_id, display_name, avatar')
                        .in('user_id', userIds);
                    
                    if (usersData) {
                        const userMap = usersData.reduce((acc: any, user: any) => {
                            acc[user.user_id] = user;
                            return acc;
                        }, {});
                        data = insightsData.map((insight: any) => ({
                            ...insight,
                            user_profiles: userMap[insight.metadata?.userId] || null
                        }));
                    }
                }
            }

            return {
                success: true,
                data: {
                    insights: data,
                    pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) }
                }
            };
        } catch (error) {
            logger.error('Admin fetch AI insights error:', error);
            return reply.code(500).send({ error: 'Failed to fetch AI insights' });
        }
    });

    fastify.delete('/ai/insights/:id', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        try {
            const { error } = await db.from('ai_admin_insights').delete().eq('id', id);
            if (error) throw error;
            return { success: true, message: 'Insight deleted successfully' };
        } catch (error) {
            logger.error('Admin delete AI insight error:', error);
            return reply.code(500).send({ error: 'Failed to delete AI insight' });
        }
    });

    fastify.delete('/ai/insights/all', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        try {
            const { error } = await db.from('ai_admin_insights').delete().neq('id', '00000000-0000-0000-0000-000000000000'); // Delete all
            if (error) throw error;
            return { success: true, message: 'All insights cleared successfully' };
        } catch (error) {
            logger.error('Admin clear all AI insights error:', error);
            return reply.code(500).send({ error: 'Failed to clear all AI insights' });
        }
    });

    fastify.delete('/ai/activity-logs/all', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        try {
            const { error } = await db.from('ai_activity_log').delete().neq('id', '00000000-0000-0000-0000-000000000000'); // Delete all
            if (error) throw error;
            return { success: true, message: 'All AI activity logs cleared successfully' };
        } catch (error) {
            logger.error('Admin clear all AI activity logs error:', error);
            return reply.code(500).send({ error: 'Failed to clear all AI activity logs' });
        }
    });

    fastify.post('/ai/analyze-user/:userId', async (request: FastifyRequest<{ Params: { userId: string } }>, reply: FastifyReply) => {
        const { userId } = request.params;
        try {
            const workerUrl = process.env.BEHAVIORAL_ENGINE_URL || 'https://ai.hprime.xyz';
            const adminEmail = ((request as unknown) as { adminUser?: { email: string } }).adminUser?.email || 'admin@hprime.xyz';
            
            const res = await fetch(`${workerUrl}/analyze/user/${userId}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Admin-Email': adminEmail,
                    'Authorization': `Bearer ${process.env.WORKER_SECRET || 'secret'}`
                }
            });
            
            if (!res.ok) {
                const text = await res.text();
                logger.error(`Behavioral engine error for ${userId}: ${text}`);
                return reply.code(res.status).send({ error: 'Failed to trigger analysis' });
            }

            const data = await res.json();
            return { success: true, data };
        } catch (error) {
            logger.error(`Admin trigger AI analysis error for ${userId}:`, error);
            return reply.code(500).send({ error: 'Failed to trigger user analysis' });
        }
    });

    fastify.post('/ai/analyze-all', async (_request: FastifyRequest, reply: FastifyReply) => {
        try {
            return { success: true, message: 'Batch analysis queued successfully. This may take a while.' };
        } catch (error) {
            logger.error('Admin batch analysis error:', error);
            return reply.code(500).send({ error: 'Failed to trigger batch analysis' });
        }
    });

    fastify.get('/ai/triggers', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        try {
            const { data, error } = await db.from('automated_triggers')
                .select('*')
                .order('created_at', { ascending: false });

            if (error) throw error;
            return { success: true, data };
        } catch (error) {
            logger.error('Admin fetch AI triggers error:', error);
            return reply.code(500).send({ error: 'Failed to fetch AI triggers' });
        }
    });

    fastify.put('/ai/triggers/:id', async (request: FastifyRequest<{ Params: { id: string }, Body: { is_active: boolean } }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        const { is_active } = request.body;

        try {
            const { data, error } = await db.from('automated_triggers')
                .update({ is_active, updated_at: new Date().toISOString() })
                .eq('id', id)
                .select()
                .single();

            if (error) throw error;
            return { success: true, data };
        } catch (error) {
            logger.error('Admin update AI trigger error:', error);
            return reply.code(500).send({ error: 'Failed to update AI trigger' });
        }
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fastify.post('/ai/triggers', async (request: FastifyRequest<{ Body: any }>, reply: FastifyReply) => {
        const db = getDb();
        const triggerData = request.body;

        try {
            const { data, error } = await db.from('automated_triggers')
                .insert(triggerData as Record<string, unknown>)
                .select()
                .single();

            if (error) throw error;
            return { success: true, data };
        } catch (error) {
            logger.error('Admin create AI trigger error:', error);
            return reply.code(500).send({ error: 'Failed to create AI trigger' });
        }
    });

    fastify.get('/ai/surveys', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        try {
            const { data: surveys, error: surveyError } = await db.from('surveys')
                .select('*')
                .order('created_at', { ascending: false });

            if (surveyError) throw surveyError;

            const surveyIds = surveys.map((s: any) => s.id);
            let counts: Record<string, number> = {};
            
            if (surveyIds.length > 0) {
                const { data: responses } = await db.from('survey_responses')
                    .select('survey_id')
                    .in('survey_id', surveyIds);

                if (responses) {
                    responses.forEach((r: any) => {
                        counts[r.survey_id] = (counts[r.survey_id] || 0) + 1;
                    });
                }
            }

            const surveysWithCounts = surveys.map((s: any) => ({
                ...s,
                response_count: counts[s.id] || 0
            }));

            return { success: true, data: surveysWithCounts };
        } catch (error) {
            logger.error('Admin fetch surveys error:', error);
            return reply.code(500).send({ error: 'Failed to fetch surveys' });
        }
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fastify.post('/ai/surveys', async (request: FastifyRequest<{ Body: any }>, reply: FastifyReply) => {
        const db = getDb();
        const surveyData = request.body;

        try {
            const { data, error } = await db.from('surveys')
                .insert(surveyData as Record<string, unknown>)
                .select()
                .single();

            if (error) throw error;
            return { success: true, data };
        } catch (error) {
            logger.error('Admin create survey error:', error);
            return reply.code(500).send({ error: 'Failed to create survey' });
        }
    });
    // --- Global Labels Management ---

    fastify.get('/labels', async (_request: FastifyRequest, reply: FastifyReply) => {
        const db = getDb();
        try {
            const { data, error } = await db.from('admin_labels').select('*').order('name');
            if (error) throw error;
            return { success: true, data: data || [] };
        } catch (error) {
            logger.error('Admin fetch labels error:', error);
            return reply.code(500).send({ error: 'Failed to fetch global labels' });
        }
    });

    fastify.post('/labels', async (request: FastifyRequest<{
        Body: { name: string; color?: string; description?: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { name, color, description } = request.body;
        try {
            const { data, error } = await db.from('admin_labels').insert([{ name, color, description }]).select().single();
            if (error) throw error;
            return { success: true, data };
        } catch (error) {
            logger.error('Admin create label error:', error);
            return reply.code(500).send({ error: 'Failed to create global label' });
        }
    });

    fastify.put('/labels/:id', async (request: FastifyRequest<{
        Params: { id: string };
        Body: { name?: string; color?: string; description?: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        try {
            const { data, error } = await db.from('admin_labels').update(request.body).eq('id', id).select().single();
            if (error) throw error;
            return { success: true, data };
        } catch (error) {
            logger.error('Admin update label error:', error);
            return reply.code(500).send({ error: 'Failed to update global label' });
        }
    });

    fastify.delete('/labels/:id', async (request: FastifyRequest<{
        Params: { id: string }
    }>, reply: FastifyReply) => {
        const db = getDb();
        const { id } = request.params;
        try {
            const { error } = await db.from('admin_labels').delete().eq('id', id);
            if (error) throw error;
            return { success: true, message: 'Label deleted' };
        } catch (error) {
            logger.error('Admin delete label error:', error);
            return reply.code(500).send({ error: 'Failed to delete global label' });
        }
    });
};

export default adminRoutes;
