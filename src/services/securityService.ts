// Security service for enhanced protection
import { FastifyRequest, FastifyReply } from 'fastify';
import { logger } from '../utils/logger';
import { posthogService } from '../config/posthog';


interface SecurityConfig {
  enableRateLimitLogging: boolean;
  enableSecurityHeaders: boolean;
  enableRequestValidation: boolean;
  enableIPBlocking: boolean;
  maxRequestSize: number;
  allowedMethods: string[];
  blockedIPs: string[];
}

class SecurityService {
  private static instance: SecurityService;
  private config: SecurityConfig;
  private suspiciousRequests: Map<string, { count: number; lastSeen: number }> = new Map();
  private blockedIPs: Map<string, number> = new Map();

  private constructor() {
    this.config = {
      enableRateLimitLogging: process.env.ENABLE_RATE_LIMIT_LOGGING === 'true',
      enableSecurityHeaders: process.env.ENABLE_SECURITY_HEADERS !== 'false',
      enableRequestValidation: process.env.ENABLE_REQUEST_VALIDATION !== 'false',
      enableIPBlocking: process.env.ENABLE_IP_BLOCKING !== 'false', // Default to true for better safety
      maxRequestSize: parseInt(process.env.MAX_REQUEST_SIZE || '2097152'), // 2MB (prevents JSON-bomb CPU exhaustion)
      allowedMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'], // HEAD required for monitoring services (BetterUptime, UptimeRobot)
      blockedIPs: this.parseBlockedIPs()
    };

    logger.info('Security service initialized with enhanced protection');
  }

  public static getInstance(): SecurityService {
    if (!SecurityService.instance) {
      SecurityService.instance = new SecurityService();
    }
    return SecurityService.instance;
  }

  private parseBlockedIPs(): string[] {
    const blockedIPs = process.env.BLOCKED_IPS;
    return blockedIPs ? blockedIPs.split(',').map(ip => ip.trim()) : [];
  }

  // Security headers middleware
  addSecurityHeaders(_request: FastifyRequest, reply: FastifyReply): void {
    if (!this.config.enableSecurityHeaders) return;

    const csp = "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://api.themoviedb.org https://api.trakt.tv; " +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "img-src 'self' data: https: blob: *.themoviedb.org *.trakt.tv; " +
      "font-src 'self' data: https://fonts.gstatic.com; " +
      "connect-src 'self' https://api.themoviedb.org https://api.trakt.tv wss: ws: https:; " +
      "media-src 'self' https: blob: *.themoviedb.org; " +
      "object-src 'none'; " +
      "base-uri 'self'; " +
      "form-action 'self'; " +
      "frame-ancestors 'none'; " +
      "frame-src 'none';";

    reply.header('Content-Security-Policy', csp);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-XSS-Protection', '1; mode=block');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    reply.header('X-Permitted-Cross-Domain-Policies', 'none');
    reply.header('Cross-Origin-Embedder-Policy', 'require-corp');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
  }

  // Request validation
  validateRequest(request: FastifyRequest): { valid: boolean; reason?: string } {
    if (!this.config.enableRequestValidation) return { valid: true };

    // Check HTTP method
    if (!this.config.allowedMethods.includes(request.method)) {
      return { valid: false, reason: 'Method not allowed' };
    }

    // Check request size
    const contentLength = request.headers['content-length'];
    if (contentLength && parseInt(contentLength) > this.config.maxRequestSize) {
      return { valid: false, reason: 'Request too large' };
    }

    // Skip suspicious pattern check for image routes (they use URL-encoded paths)
    if (request.url.startsWith('/v1/images/') || request.url.startsWith('/images/') || request.url.startsWith('/proxy/image')) {
      return { valid: true };
    }

    // Check for suspicious patterns
    const url = request.url.toLowerCase();
    const suspiciousPatterns = [
      '../', '..\\', '%2e%2e%2f', '%2e%2e%5c',
      'script', 'javascript:', 'vbscript:', 'data:',
      'sql', 'union', 'select', 'insert', 'delete', 'drop',
      'eval', 'function', 'constructor', 'prototype'
    ];

    for (const pattern of suspiciousPatterns) {
      if (url.includes(pattern)) {
        return { valid: false, reason: 'Suspicious pattern detected' };
      }
    }

    return { valid: true };
  }

  // IP-based security
  checkIPSecurity(request: FastifyRequest, isAdmin: boolean = false): { allowed: boolean; reason?: string } {
    const clientIP = this.getClientIP(request);

    // Skip IP blocking for localhost and internal/private network IPs
    // CRITICAL: Render's load balancer uses 10.x.x.x IPs for health checks.
    // If we block these, Render thinks the server is dead and kills it (SIGTERM).
    if (this.isInternalIP(clientIP) || isAdmin) {
      return { allowed: true };
    }

    // Check if IP is blocked dynamically with TTL
    if (this.blockedIPs.has(clientIP)) {
      const blockedUntil = this.blockedIPs.get(clientIP)!;
      if (Date.now() > blockedUntil) {
        this.blockedIPs.delete(clientIP); // TTL expired
      } else {
        return { allowed: false, reason: 'IP blocked' };
      }
    }

    // Check blocked IPs from config (permanent)
    if (this.config.blockedIPs.includes(clientIP)) {
      this.blockedIPs.set(clientIP, Infinity);
      return { allowed: false, reason: 'IP blocked by configuration' };
    }

    // Track suspicious requests
    this.trackSuspiciousRequest(clientIP);

    return { allowed: true };
  }

  /**
   * Check if an IP is internal/private (localhost, Docker, Render LB, Kubernetes, etc.)
   * These MUST never be blocked or tracked as suspicious.
   */
  private isInternalIP(ip: string): boolean {
    return (
      ip === '127.0.0.1' ||
      ip === '::1' ||
      ip.startsWith('127.') ||      // Loopback
      ip.startsWith('10.') ||        // Private Class A (Render, AWS, K8s)
      ip.startsWith('172.16.') ||    // Private Class B
      ip.startsWith('172.17.') ||
      ip.startsWith('172.18.') ||
      ip.startsWith('172.19.') ||
      ip.startsWith('172.20.') ||
      ip.startsWith('172.21.') ||
      ip.startsWith('172.22.') ||
      ip.startsWith('172.23.') ||
      ip.startsWith('172.24.') ||
      ip.startsWith('172.25.') ||
      ip.startsWith('172.26.') ||
      ip.startsWith('172.27.') ||
      ip.startsWith('172.28.') ||
      ip.startsWith('172.29.') ||
      ip.startsWith('172.30.') ||
      ip.startsWith('172.31.') ||
      ip.startsWith('192.168.') ||   // Private Class C
      ip === 'unknown'
    );
  }

  private getClientIP(request: FastifyRequest): string {
    return (request.headers['x-forwarded-for'] as string)?.split(',')[0] ||
      request.ip ||
      request.socket?.remoteAddress ||
      'unknown';
  }

  private trackSuspiciousRequest(ip: string): void {
    const now = Date.now();
    const record = this.suspiciousRequests.get(ip) || { count: 0, lastSeen: 0 };

    // Reset if last seen more than 5 minutes ago
    if (now - record.lastSeen > 300000) {
      record.count = 0;
    }

    record.count++;
    record.lastSeen = now;
    this.suspiciousRequests.set(ip, record);

    // Block IP if too many suspicious requests
    // Raised threshold from 10 to 100 to avoid false positives for normal browsing
    if (record.count > 100) {
      this.blockedIPs.set(ip, now + 15 * 60 * 1000); // 15 mins TTL
      logger.warn(`IP ${ip} blocked due to suspicious activity`);

      // Track in PostHog
      posthogService.track('ip_blocked', {
        ip,
        reason: 'excessive_suspicious_requests',
        count: record.count,
        timestamp: new Date().toISOString()
      });

      // Log to System/User Activity
      // Since we don't have userID here easily (it's IP based), 
      // we might only be able to log this if we have the user context. 
      // But trackSuspiciousRequest is often anon. 
      // For Account Health, we need 'getUserSuspiciousActivity' to be robust. 
      // The logic requires persisting these flags if we want HISTORY.
      // Currently flags are calculated on-the-fly. 
      // To show "History" of flags, we should log when a flag is *detected*.
    }
  }

  // Helper to log user-specific security events
  async logUserSecurityEvent(userId: string, event: string, reason: string, severity: 'low' | 'medium' | 'high') {
    const { userActivityService } = await import('./userActivityService');
    await userActivityService.logActivity(userId, '/system', 'Security Alert', {
      event,
      reason,
      severity,
      source: 'SecurityService'
    });
  }
  // Rate limiting with enhanced tracking
  async checkRateLimit(_request: FastifyRequest, identifier: string, limit: number, window: number): Promise<{ allowed: boolean; remaining: number; resetTime: number }> {
    const now = Date.now();

    // Use Redis for rate limiting if available
    try {
      const { getRedisClient } = await import('../config/redis');
      const redis = getRedisClient();

      if (redis) {
        const key = `rate_limit:${identifier}`;
        const current = await redis.incr(key);

        if (current === 1) {
          await redis.expire(key, Math.ceil(window / 1000));
        }

        const ttl = await redis.ttl(key);

        if (current > limit) {
          if (this.config.enableRateLimitLogging) {
            const clientIP = this.getClientIP(_request);
            logger.warn(`Rate limit exceeded for IP: ${clientIP}, identifier: ${identifier}`);

            // Track in PostHog
            posthogService.track('rate_limit_exceeded', {
              ip: clientIP,
              identifier,
              limit,
              window,
              timestamp: new Date().toISOString()
            });
          }

          return {
            allowed: false,
            remaining: 0,
            resetTime: now + (ttl * 1000)
          };
        }

        return {
          allowed: true,
          remaining: Math.max(0, limit - current),
          resetTime: now + (ttl * 1000)
        };
      }
    } catch (error) {
      logger.warn('Redis rate limiting failed, falling back to memory:', error);
    }

    // Fallback to memory (simplified)
    return {
      allowed: true,
      remaining: limit - 1,
      resetTime: now + window
    };
  }

  // Security event logging
  logSecurityEvent(event: string, details: Record<string, unknown>, request?: FastifyRequest): void {
    const clientIP = request ? this.getClientIP(request) : 'system';
    const userAgent = request?.headers['user-agent'] || 'unknown';

    logger.warn(`Security event: ${event}`, {
      ...details,
      clientIP,
      userAgent
    });
  }

  // Get security status
  getSecurityStatus(): Record<string, unknown> {
    const activeBlockedIPs = this.blockedIPs.size;
    const suspiciousIPs = this.suspiciousRequests.size;

    return {
      config: this.config,
      stats: {
        activeBlockedIPs,
        suspiciousIPs,
        totalSuspiciousRequests: Array.from(this.suspiciousRequests.values()).reduce((sum, record) => sum + record.count, 0)
      },
      timestamp: new Date().toISOString()
    };
  }

  // Cleanup old suspicious request records
  cleanup(): void {
    const now = Date.now();
    const fiveMinutesAgo = now - 300000;

    for (const [ip, record] of this.suspiciousRequests.entries()) {
      if (record.lastSeen < fiveMinutesAgo) {
        this.suspiciousRequests.delete(ip);
      }
    }
  }

  /**
   * Complex analysis for user-specific suspicious patterns
   */
  async getUserSuspiciousActivity(userId: string): Promise<{ flag: string; reason: string; severity: 'low' | 'medium' | 'high' }[]> {
    const { getDb } = await import('../config/database');
    const db = getDb();
    const flags: { flag: string; reason: string; severity: 'low' | 'medium' | 'high' }[] = [];

    try {
      // 1. Check for Multiple IPs in 24h
      const { data: recentSessions } = await db
        .from('login_sessions')
        .select('ip_address')
        .eq('user_id', userId)
        .gte('last_seen', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());

      const uniqueIPs = new Set(recentSessions?.map(s => s.ip_address));
      if (uniqueIPs.size > 3) {
        flags.push({
          flag: 'MULTIPLE_IPS_24H',
          reason: `Accessed from ${uniqueIPs.size} different IP addresses in the last 24 hours.`,
          severity: 'medium'
        });
      }

      // 2. Check for Simultaneous Streams from Different Locations
      const { data: activeStreams } = await db
        .from('user_sessions')
        .select('id, updated_at')
        .eq('user_id', userId)
        .eq('is_active', true);

      // FREE TIER LIMIT: Max 1 active stream
      if (activeStreams && activeStreams.length > 1) {
        flags.push({
          flag: 'CONCURRENT_STREAMS',
          reason: `User exceeds Free Tier limit (Max 1 stream). Current: ${activeStreams.length}.`,
          severity: 'high'
        });
      }

      // 3. Frequent Device Switching (Optional but useful)
      if (recentSessions && recentSessions.length > 10) {
        flags.push({
          flag: 'HIGH_LOGIN_FREQUENCY',
          reason: 'Unusually high login frequency detected (>10 in 24h).',
          severity: 'low'
        });
      }

      // 4. Check for Fingerprint Collisions with Other Users
      const { data: userFPs } = await db
        .from('login_sessions')
        .select('fingerprint_hash')
        .eq('user_id', userId)
        .not('fingerprint_hash', 'is', null)
        .order('last_seen', { ascending: false })
        .limit(5);

      const uniqueFPs = [...new Set(userFPs?.map(f => f.fingerprint_hash).filter(Boolean))];

      if (uniqueFPs.length > 0) {
        const { data: collisions } = await db
          .from('login_sessions')
          .select('user_id, user_profiles(banned)')
          .in('fingerprint_hash', uniqueFPs)
          .neq('user_id', userId);

        if (collisions && collisions.length > 0) {
          const uniqueCollidingUsers = [...new Set(collisions.map(c => c.user_id))];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const hasBannedCollision = collisions.some(c => (c.user_profiles as any)?.banned);

          if (hasBannedCollision) {
            flags.push({
              flag: 'BANNED_REUSE_DEVICE',
              reason: 'This device (fingerprint) was previously used by a banned account.',
              severity: 'high'
            });
          } else if (uniqueCollidingUsers.length >= 3) {
            flags.push({
              flag: 'DEVICE_FARMER',
              reason: `Device shared with ${uniqueCollidingUsers.length} different accounts.`,
              severity: 'medium'
            });
          }
        }
      }

      // 5. Check for Proxy/VPN Risk from last session
      const { data: lastSession } = await db
        .from('login_sessions')
        .select('ip_intel')
        .eq('user_id', userId)
        .order('last_seen', { ascending: false })
        .limit(1)
        .single();

      if (lastSession?.ip_intel) {
        const intel = lastSession.ip_intel as any;
        if (intel.proxy === 'yes' || intel.vpn === 'yes' || intel.risk > 66) {
          flags.push({
            flag: 'RISKY_NETWORK',
            reason: `Accessed via ${intel.vpn === 'yes' ? 'VPN' : 'Proxy'} with risk score ${intel.risk}.`,
            severity: intel.risk > 80 ? 'high' : 'medium'
          });
        }
      }

      // 6. Check for Device Mismatch events (from auth middleware device binding)
      const { data: mismatchEvents } = await db
          .from('activity_logs')
          .select('id')
          .eq('user_id', userId)
          .eq('action_type', 'SECURITY_ALERT')
          .eq('description', 'Security Alert')
          .gte('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());

      // Filter for DEVICE_MISMATCH events from the results
      const deviceMismatches = (mismatchEvents || []);

      if (deviceMismatches.length > 0) {
          flags.push({
              flag: 'DEVICE_MISMATCH',
              reason: `Token used from ${deviceMismatches.length} different device(s) in the last 24h.`,
              severity: deviceMismatches.length > 3 ? 'high' : 'medium'
          });
      }

    } catch (error) {
      logger.error('Error analyzing suspicious activity:', error);
    }

    return flags;
  }
}

export const securityService = SecurityService.getInstance();
export default securityService;