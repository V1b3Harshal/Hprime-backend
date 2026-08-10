import { FastifyPluginAsync } from 'fastify';
import { getSupabase } from '../config/supabase';
import { ResponseHandler } from '../utils/responseHandler';
import { logger } from '../utils/logger';
import { deviceSessionService } from '../services/deviceSessionService';

const authRoutes: FastifyPluginAsync = async (fastify) => {
  const supabase = getSupabase();

  // Single Active Device Registration & Takeover Endpoint
  fastify.post('/register-device', async (request, reply) => {
    try {
      const authHeader = request.headers.authorization;
      if (!authHeader) {
        return ResponseHandler.error(reply, 'Missing authorization header', 401, 'UNAUTHORIZED');
      }

      const token = authHeader.replace('Bearer ', '');
      if (!supabase) {
        return ResponseHandler.error(reply, 'Auth service unavailable', 503, 'SERVICE_UNAVAILABLE');
      }

      const { data: { user }, error } = await supabase.auth.getUser(token);
      if (error || !user) {
        return ResponseHandler.error(reply, 'Invalid or expired session', 401, 'UNAUTHORIZED');
      }

      const body = (request.body as Record<string, string>) || {};
      const deviceId = body.deviceId || (request.headers['x-hp-device-id'] as string);
      const deviceName = body.deviceName || 'Unknown Device';
      const platform = body.platform || 'web';
      const ip = request.ip || (request.headers['x-forwarded-for'] as string) || '127.0.0.1';

      if (!deviceId) {
        return ResponseHandler.error(reply, 'Missing deviceId', 400, 'BAD_REQUEST');
      }

      const activeDevice = await deviceSessionService.registerOrTakeoverDevice(
        user.id,
        deviceId,
        deviceName,
        platform,
        ip
      );

      if (activeDevice) {
        // Broadcast displacement event to all existing user devices in background
        deviceSessionService.broadcastDisplacement(user.id, deviceId).catch((err) => {
          logger.warn('Failed to broadcast displacement:', err);
        });
      }

      return ResponseHandler.success(reply, {
        message: 'Device session registered',
        activeDevice
      });
    } catch (error) {
      logger.error('Register-device error:', error);
      return ResponseHandler.error(reply, 'Failed to register device', 500, 'INTERNAL_SERVER_ERROR');
    }
  });

  // Device Validation Endpoint (for WebSocket Reconnect Verification)
  fastify.get('/validate-device', async (request, reply) => {
    try {
      const authHeader = request.headers.authorization;
      if (!authHeader) {
        return ResponseHandler.error(reply, 'Missing authorization header', 401, 'UNAUTHORIZED');
      }

      const token = authHeader.replace('Bearer ', '');
      if (!supabase) {
        return ResponseHandler.error(reply, 'Auth service unavailable', 503, 'SERVICE_UNAVAILABLE');
      }

      const { data: { user }, error } = await supabase.auth.getUser(token);
      if (error || !user) {
        return ResponseHandler.error(reply, 'Invalid or expired session', 401, 'UNAUTHORIZED');
      }

      const deviceId = (request.headers['x-hp-device-id'] as string) || (request.query as Record<string, string>)?.deviceId;
      if (!deviceId) {
        return ResponseHandler.error(reply, 'Missing deviceId', 400, 'BAD_REQUEST');
      }

      const validation = await deviceSessionService.validateDeviceSession(user.id, deviceId);
      return ResponseHandler.success(reply, {
        isValid: validation.isValid,
        activeDeviceName: validation.activeDeviceName || 'Another Device'
      });
    } catch (error) {
      logger.error('Validate-device error:', error);
      return ResponseHandler.error(reply, 'Failed to validate device session', 500, 'INTERNAL_SERVER_ERROR');
    }
  });

  // Single-Device / Single-Session Revocation Endpoint
  fastify.post('/logout', async (request, reply) => {
    try {
      const authHeader = request.headers.authorization;
      if (!authHeader) {
        return ResponseHandler.success(reply, { message: 'Logged out (No active session)' });
      }

      const token = authHeader.replace('Bearer ', '');

      if (!supabase) {
        return ResponseHandler.error(reply, 'Auth service unavailable', 503, 'SERVICE_UNAVAILABLE');
      }

      const { data: { user }, error } = await supabase.auth.getUser(token);

      if (error || !user) {
        return ResponseHandler.success(reply, { message: 'Logged out' });
      }

      const deviceId = (request.headers['x-hp-device-id'] as string) || (request.body as Record<string, string>)?.deviceId;
      if (deviceId) {
        await deviceSessionService.revokeDeviceSession(user.id, deviceId);
      }

      logger.info(`User ${user.email} logged out current device session via API`);

      return ResponseHandler.success(reply, { message: 'Logged out successfully' });

    } catch (error) {
      logger.error('Logout error:', error);
      return ResponseHandler.success(reply, { message: 'Logged out' });
    }
  });

  // Explicit All-Devices Revocation Endpoint
  fastify.post('/logout-all', async (request, reply) => {
    try {
      const authHeader = request.headers.authorization;
      if (!authHeader) {
        return ResponseHandler.error(reply, 'Missing authorization header', 401, 'UNAUTHORIZED');
      }

      const token = authHeader.replace('Bearer ', '');

      if (!supabase) {
        return ResponseHandler.error(reply, 'Auth service unavailable', 503, 'SERVICE_UNAVAILABLE');
      }

      const { data: { user }, error } = await supabase.auth.getUser(token);

      if (error || !user) {
        return ResponseHandler.error(reply, 'Invalid or expired session', 401, 'UNAUTHORIZED');
      }

      const deviceId = (request.headers['x-hp-device-id'] as string) || (request.body as Record<string, string>)?.deviceId;
      if (deviceId) {
        await deviceSessionService.revokeDeviceSession(user.id, deviceId);
      }

      logger.info(`User ${user.email} logged out from ALL devices via API`);

      return ResponseHandler.success(reply, { message: 'Logged out from all devices successfully' });

    } catch (error) {
      logger.error('Logout-all error:', error);
      return ResponseHandler.error(reply, 'Failed to logout from all devices', 500, 'INTERNAL_SERVER_ERROR');
    }
  });
};

export default authRoutes;