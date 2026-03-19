import { getDb } from '../config/database';
import { logger } from '../utils/logger';

export interface ActivityLog {
    id: string;
    userId: string;
    actionType: 'NAVIGATION' | 'VIEWING' | 'SEARCH' | 'SYSTEM' | 'SECURITY_ALERT' | 'ERROR';
    description: string;
    metadata: unknown;
    createdAt: Date;
}

class UserActivityService {

    /**
     * Log a new activity.
     * Smart Logging: Checks if this is a "New" activity or just a repeat heartbeat.
     * We don't want to log "Browsing /home" every 30 seconds if they haven't moved.
     */
    async logActivity(userId: string, path: string, action: string, metadata: Record<string, unknown> = {}) {
        const db = getDb();

        // 1. Validate UUID & Handle "System" or other non-UUIDs
        let safeUserId = userId;
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

        if (!uuidRegex.test(userId)) {
            // If not a valid UUID, use Nil UUID and store original in metadata
            safeUserId = '00000000-0000-0000-0000-000000000000';
            metadata = { ...metadata, original_user_id: userId };
        }

        // 2. Check last log for this user to avoid duplicates
        const { data: lastLog } = await db
            .from('activity_logs')
            .select('*')
            .eq('user_id', safeUserId)
            .order('created_at', { ascending: false })
            .limit(1)
            .single();

        // Construct description
        const description = action || `Visited ${path}`;

        // Determine Action Type
        let actionType = 'NAVIGATION';

        // Priority Checks
        if (action.includes('Blocked') || action.includes('Restriction') || action.includes('Security') || metadata?.severity) {
            actionType = 'SECURITY_ALERT';
        } else if (action === 'ERROR' || action === 'CRASH' || metadata?.error) {
            actionType = 'ERROR';
        } else if (path.includes('/watch/') || action.includes('Watching')) {
            actionType = 'VIEWING';
        } else if (path === '/search' || action.includes('Search')) {
            actionType = 'SEARCH';
        } else if (action.includes('Login') || action.includes('Logout') || action.includes('System')) {
            actionType = 'SYSTEM';
        }

        // 2. Debounce & Deduplicate
        // Check if identical log exists within last 5 seconds (Handles race conditions & rapid-fire)
        if (lastLog) {
            const timeDiff = new Date().getTime() - new Date(lastLog.created_at).getTime();

            // STRICT DEBOUNCE: If description matches
            // For VIEWING/Watching events, we want a much longer debounce to avoid spamming the log
            // unless the timestamps differ significantly (handled by client heartbeat usually)
            const debounceTime = actionType === 'VIEWING' ? 60 * 1000 : 10 * 1000; // 1 min for viewing, 10s for others

            if (lastLog.description === description && timeDiff < debounceTime) {
                // If it's a viewing heartbeat, just update the existing log's 'updated_at' implicitly 
                // (or strictly ignore to save DB space). 
                // We'll ignore to keep history clean.
                return;
            }

            // HEARTBEAT DEBOUNCE: If everything matches (inc meta), wait longer
            const isSameContent = lastLog.description === description &&
                JSON.stringify(lastLog.metadata) === JSON.stringify(metadata || {});

            if (isSameContent && timeDiff < 5 * 60 * 1000) {
                return;
            }
        }

        // 3. Insert new log
        const { error } = await db.from('activity_logs').insert({
            user_id: safeUserId,
            action_type: actionType,
            description,
            metadata: metadata || {}
        });

        if (error) {
            // Lazy Table Creation Check
            if (error.code === '42P01') { // undefined_table
                logger.error('Activity Logs table missing. Run migration.');
            } else {
                logger.error('Failed to log activity', error);
            }
        }
    }

    async getGlobalLogs(limit = 100, offset = 0, filters: { type?: string[], excludeType?: string[], order?: 'asc' | 'desc' } = {}) {
        const db = getDb();
        let query = db
            .from('activity_logs')
            .select('*', { count: 'exact' });

        // Apply Filters
        if (filters.type && filters.type.length > 0) {
            query = query.in('action_type', filters.type);
        }

        if (filters.excludeType && filters.excludeType.length > 0) {
            // PostgREST doesn't support 'not.in' easily in all versions, but let's try or use multiple neq
            // simpler: filter out system/error if we only want user activity
            // Actually, let's just use 'in' for positive filtering which is safer
        }

        const { data, error, count } = await query
            .order('created_at', { ascending: filters.order === 'asc' })
            .range(offset, offset + limit - 1);

        if (error) throw error;

        // MANUALLY JOIN USER PROFILES
        // Get unique user IDs
        const userIds = Array.from(new Set(data.map(log => log.user_id))).filter(id => id !== 'system');

        if (userIds.length > 0) {
            const { data: profiles } = await db
                .from('user_profiles')
                .select('user_id, display_name, avatar')
                .in('user_id', userIds);

            const profileMap = (profiles || []).reduce((acc, profile) => {
                acc[profile.user_id] = profile;
                return acc;
            }, {} as Record<string, { display_name?: string, avatar?: string }>);

            // Enrich logs
            const enrichedLogs = data.map(log => ({
                ...log,
                user: {
                    email: profileMap[log.user_id]?.display_name || 'Anonymous', // Fallback for frontend compatibility
                    avatar: profileMap[log.user_id]?.avatar
                },
                user_email: profileMap[log.user_id]?.display_name // For admin dashboard compatibility
            }));

            return { logs: enrichedLogs, total: count };
        }

        return { logs: data, total: count };
    }

    async getUserLogs(userId: string, limit = 100, offset = 0) {
        const db = getDb();
        const { data, error, count } = await db
            .from('activity_logs')
            .select('*', { count: 'exact' })
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        if (error) throw error;
        return { logs: data, total: count };
    }

    async clearAllLogs() {
        const db = getDb();
        const { error } = await db.from('activity_logs').delete().neq('id', '00000000-0000-0000-0000-000000000000'); // Delete all
        if (error) throw error;
    }

    async clearUserLogs(userId: string) {
        const db = getDb();

        // 1. Clear main activity logs
        const { error: logsError } = await db.from('activity_logs').delete().eq('user_id', userId);
        if (logsError) throw logsError;

        // 2. Clear login history (Resets "High Login Frequency" and "Multiple IPs" flags)
        const { error: loginError } = await db.from('login_sessions').delete().eq('user_id', userId);
        if (loginError) {
            // Log but don't fail, table might not exist in some setups
            logger.warn('Failed to clear login_sessions', loginError);
        }

        // 3. Clear watch history (Resets "Recently Watched" context)
        const { error: watchError } = await db.from('watch_history').delete().eq('user_id', userId);
        if (watchError) {
            logger.warn('Failed to clear watch_history', watchError);
        }
    }
}

export const userActivityService = new UserActivityService();
