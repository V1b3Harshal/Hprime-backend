import { getDb } from '../config/database';
import { getSupabaseServiceClient } from '../config/supabase';
import { logger } from '../utils/logger';

export interface ActiveDevice {
    user_id: string;
    device_id: string;
    device_name: string;
    platform: string;
    ip_address?: string;
    updated_at: string;
}

class DeviceSessionService {
    private getDb() {
        return getDb();
    }

    /**
     * Registers or takes over active device for user (1 Account = 1 Active Device).
     */
    async registerOrTakeoverDevice(
        userId: string,
        deviceId: string,
        deviceName: string = 'Unknown Device',
        platform: string = 'web',
        ipAddress?: string
    ): Promise<ActiveDevice | null> {
        try {
            const now = new Date().toISOString();
            const { data, error } = await this.getDb()
                .from('active_user_devices')
                .upsert({
                    user_id: userId,
                    device_id: deviceId,
                    device_name: deviceName,
                    platform: platform,
                    ip_address: ipAddress || null,
                    updated_at: now
                }, { onConflict: 'user_id' })
                .select()
                .single();

            if (error) {
                logger.error('Failed to register active device in DB:', error);
                return null;
            }

            logger.info(`[DeviceSession] Active device set for user ${userId}: ${deviceId} (${deviceName})`);
            return data as ActiveDevice;
        } catch (err) {
            logger.error('Error in registerOrTakeoverDevice:', err);
            return null;
        }
    }

    /**
     * Checks if a given deviceId is authorized for the user.
     * Returns true if authorized, false if displaced by another device.
     */
    async validateDeviceSession(userId: string, deviceId: string): Promise<{ isValid: boolean; activeDeviceName?: string }> {
        try {
            const { data, error } = await this.getDb()
                .from('active_user_devices')
                .select('device_id, device_name')
                .eq('user_id', userId)
                .maybeSingle();

            if (error) {
                logger.warn('Failed to query active_user_devices:', error);
                return { isValid: true }; // Fail-open on DB query error to prevent locking out users
            }

            // If no active device registered yet, authorize current request
            if (!data) {
                return { isValid: true };
            }

            const isValid = data.device_id === deviceId;
            return {
                isValid,
                activeDeviceName: data.device_name
            };
        } catch (err) {
            logger.error('Error in validateDeviceSession:', err);
            return { isValid: true };
        }
    }

    /**
     * Explicitly revokes device binding on logout.
     */
    async revokeDeviceSession(userId: string, deviceId: string): Promise<boolean> {
        try {
            const { error } = await this.getDb()
                .from('active_user_devices')
                .delete()
                .eq('user_id', userId)
                .eq('device_id', deviceId);

            if (error) throw error;
            return true;
        } catch (err) {
            logger.error('Failed to revoke device session:', err);
            return false;
        }
    }

    /**
     * Broadcasts displacement event to private channel private:user:<userId>
     */
    async broadcastDisplacement(userId: string, activeDeviceId?: string): Promise<void> {
        try {
            const client = getSupabaseServiceClient();
            if (!client) return;

            const channel = client.channel(`private:user:${userId}`);
            await channel.send({
                type: 'broadcast',
                event: 'SESSION_DISPLACED',
                payload: { type: 'SESSION_DISPLACED', activeDeviceId }
            });
            logger.info(`[DeviceSession] Broadcasted SESSION_DISPLACED to private:user:${userId}`);
        } catch (err) {
            logger.error('Error broadcasting displacement event:', err);
        }
    }
}

export const deviceSessionService = new DeviceSessionService();
export default deviceSessionService;
