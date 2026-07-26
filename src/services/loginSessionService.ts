import { getDb } from '../config/database';
import { logger } from '../utils/logger';
import { getSupabaseServiceClient } from '../config/supabase';
import { userActivityService } from './userActivityService';

export interface LoginSession {
    id: string;
    user_id: string;
    supabase_session_id: string;
    device_info: string;
    ip_address: string;
    platform: string;
    last_seen: Date;
    is_active: boolean;
    created_at: Date;
}

class LoginSessionService {
    private getDb() {
        return getDb();
    }

    async trackSession(userId: string, supabaseSessionId: string, deviceInfo: string, ipAddress: string, fingerprintHash?: string, ipIntel?: Record<string, unknown>, platform: string = 'web') {
        try {
            // We no longer manually revoke other sessions here.
            // Let Supabase handle session limits naturally.

            // 1. Check if this specific session ID is already tracked (Standard update)
            const { data: existingById } = await this.getDb()
                .from('login_sessions')
                .select('id')
                .eq('supabase_session_id', supabaseSessionId)
                .single();

            if (existingById) {
                const updatePayload: Record<string, unknown> = { last_seen: new Date().toISOString(), is_active: true };
                if (fingerprintHash) updatePayload.fingerprint_hash = fingerprintHash;
                if (ipIntel && Object.keys(ipIntel).length > 0) updatePayload.ip_intel = ipIntel;
                await this.getDb()
                    .from('login_sessions')
                    .update(updatePayload)
                    .eq('id', existingById.id);
                return;
            }

            // 2. DEDUPLICATION (By Token Hash primarily, but if we missed it above, check by device characteristics?)
            // Actually, if we are strictly single-session by Token, looking up by device is less critical 
            // BUT keeps history clean.
            // ... (Logic removed to enforce Strict Token uniqueness) ...

            // 3. Create new tracking entry (using upsert to prevent race condition constraints)
            const { error } = await this.getDb()
                .from('login_sessions')
                .upsert({
                    user_id: userId,
                    supabase_session_id: supabaseSessionId,
                    device_info: deviceInfo || 'Unknown Device',
                    ip_address: ipAddress || 'Unknown IP',
                    platform: platform,
                    last_seen: new Date().toISOString(),
                    is_active: true,
                    ...(fingerprintHash ? { fingerprint_hash: fingerprintHash } : {}),
                    ...(ipIntel && Object.keys(ipIntel).length > 0 ? { ip_intel: ipIntel } : {})
                }, { onConflict: 'supabase_session_id' });

            if (error) throw error;
        } catch (error) {
            logger.error('Failed to track login session:', error);
        }
    }

    async getActiveSessions(userId: string) {
        const { data, error } = await this.getDb()
            .from('login_sessions')
            .select('*')
            .eq('user_id', userId)
            .eq('is_active', true)
            .order('last_seen', { ascending: false });

        if (error) throw error;
        return data;
    }

    async revokeSession(userId: string, sessionId: string) {
        const { error } = await this.getDb()
            .from('login_sessions')
            .update({ is_active: false })
            .eq('id', sessionId)
            .eq('user_id', userId);

        if (error) throw error;
        return true;
    }

    async revokeSessionByTokenHash(userId: string, tokenHash: string) {
        const { error } = await this.getDb()
            .from('login_sessions')
            .update({ is_active: false })
            .eq('supabase_session_id', tokenHash)
            .eq('user_id', userId);

        if (error) throw error;
        return true;
    }

    async revokeAllOtherSessions(userId: string, currentSupabaseSessionId: string) {
        const { error } = await this.getDb()
            .from('login_sessions')
            .update({ is_active: false })
            .eq('user_id', userId)
            .neq('supabase_session_id', currentSupabaseSessionId);

        if (error) throw error;

        // LOGGING
        await userActivityService.logActivity(
            userId,
            '/system',
            'Session Revoked',
            { reason: 'Concurrent Session Detected', initiatorSession: currentSupabaseSessionId }
        );

        return true;
    }

    async revokeAllSessions(userId: string) {
        const db = this.getDb();

        // 1. Invalidate Login Sessions (History/Auth)
        const { error: loginError } = await db
            .from('login_sessions')
            .update({ is_active: false })
            .eq('user_id', userId);

        if (loginError) throw loginError;

        // Note: We deliberately do NOT touch 'user_sessions' (watch history) here.
        // Logging out should never kill an active stream.

        return true;
    }

    async isSessionValid(supabaseSessionId: string): Promise<boolean> {
        const { data, error } = await this.getDb()
            .from('login_sessions')
            .select('is_active')
            .eq('supabase_session_id', supabaseSessionId)
            .single();

        if (error || !data) return true; // Default to true if not tracked yet
        return data.is_active;
    }

    /**
     * Get the stored fingerprint for a specific session.
     * Used by auth middleware for device binding comparison.
     */
    async getSessionFingerprint(supabaseSessionId: string): Promise<string | null> {
        try {
            const { data } = await this.getDb()
                .from('login_sessions')
                .select('fingerprint_hash')
                .eq('supabase_session_id', supabaseSessionId)
                .single();
            return data?.fingerprint_hash || null;
        } catch {
            return null;
        }
    }

    /**
     * Get ALL sessions for a user (active + inactive), ordered by most recent.
     * Used by admin panel for full session history view.
     */
    async getAllSessions(userId: string) {
        const { data, error } = await this.getDb()
            .from('login_sessions')
            .select('*')
            .eq('user_id', userId)
            .order('last_seen', { ascending: false })
            .limit(20);
        if (error) throw error;
        return data;
    }

    async revokeAllNonAdminSessions() {
        try {
            // 1. Get all active sessions
            const { data: sessions, error } = await this.getDb()
                .from('login_sessions')
                .select('user_id')
                .eq('is_active', true);

            if (error || !sessions || sessions.length === 0) return;

            // 2. Get unique user IDs to minimize API calls
            const userIds = [...new Set(sessions.map(s => s.user_id))];
            const supabase = getSupabaseServiceClient();
            const nonAdminUserIds: string[] = [];

            // 3. Check each user's role
            // optimizing by parallelizing requests with Promise.all
            await Promise.all(userIds.map(async (uid) => {
                try {
                    const { data: { user }, error } = await supabase.auth.admin.getUserById(uid);
                    if (error || !user) return; // Can't verify, skip or safe fail? Skip for now.

                    const role = user.user_metadata?.role || user.app_metadata?.role;
                    if (role !== 'admin') {
                        nonAdminUserIds.push(uid);
                    }
                } catch (e) {
                    logger.error(`Failed to check role for user ${uid}`, e);
                }
            }));

            // 4. Batch revoke
            if (nonAdminUserIds.length > 0) {
                const { error: updateError } = await this.getDb()
                    .from('login_sessions')
                    .update({ is_active: false })
                    .in('user_id', nonAdminUserIds);

                if (updateError) throw updateError;
                logger.info(`Revoked sessions for ${nonAdminUserIds.length} non-admin users due to maintenance mode.`);
            }
        } catch (error) {
            logger.error('Failed to revoke non-admin sessions:', error);
            throw error;
        }
    }
}

export const loginSessionService = new LoginSessionService();
export default loginSessionService;
