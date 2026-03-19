// IP Intelligence Service — VPN/Proxy/Tor detection via proxycheck.io (free 1K/day)
// Results are cached in Redis for 24h per IP to stay within quota

import { logger } from '../utils/logger';

export interface IpIntelResult {
    status: 'ok' | 'error' | 'unknown';
    country?: string;
    city?: string;
    isp?: string;
    org?: string;
    proxy: boolean;
    vpn: boolean;
    tor: boolean;
    type?: string;       // 'Residential', 'Wireless', 'Business', 'Hosting', etc.
    risk?: number;        // 0-100 risk score from proxycheck
    provider?: string;    // VPN provider name if detected (e.g., 'NordVPN')
    cached?: boolean;
}

const CACHE_TTL = 86400; // 24 hours in seconds
const API_TIMEOUT = 3000; // 3 second timeout
const REDIS_PREFIX = 'ip_intel:';

class IpIntelService {
    private dailyCallCount = 0;
    private dailyResetAt: number = Date.now();
    private readonly dailyLimit = 900; // Leave some headroom from 1K

    /**
     * Get IP intelligence for a given IP address.
     * Checks Redis cache first, then calls proxycheck.io API.
     */
    async getIpIntel(ip: string): Promise<IpIntelResult> {
        // Skip for local/private IPs
        if (this.isPrivateIp(ip)) {
            return { status: 'ok', proxy: false, vpn: false, tor: false, type: 'Private' };
        }

        try {
            // Check Redis cache
            const cached = await this.getCached(ip);
            if (cached) {
                return { ...cached, cached: true };
            }

            // Check daily quota
            this.resetDailyCountIfNeeded();
            if (this.dailyCallCount >= this.dailyLimit) {
                logger.warn('IP Intel daily quota exceeded, skipping API call');
                return { status: 'unknown', proxy: false, vpn: false, tor: false };
            }

            // Call proxycheck.io
            const result = await this.callProxyCheck(ip);
            
            // Cache result
            await this.setCache(ip, result);
            this.dailyCallCount++;

            return result;
        } catch (error) {
            logger.error('IP Intel service error:', error);
            return { status: 'error', proxy: false, vpn: false, tor: false };
        }
    }

    private async callProxyCheck(ip: string): Promise<IpIntelResult> {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), API_TIMEOUT);

        try {
            // proxycheck.io free API — no key needed for basic usage
            const url = `https://proxycheck.io/v2/${ip}?vpn=1&asn=1&risk=1&port=1&seen=1`;
            const response = await fetch(url, { signal: controller.signal });
            
            if (!response.ok) {
                throw new Error(`proxycheck.io returned ${response.status}`);
            }

            const data = await response.json();
            
            if (data.status !== 'ok' || !data[ip]) {
                return { status: 'unknown', proxy: false, vpn: false, tor: false };
            }

            const ipData = data[ip];

            return {
                status: 'ok',
                country: ipData.country || undefined,
                city: ipData.city || undefined,
                isp: ipData.isp || ipData.provider || undefined,
                org: ipData.organisation || undefined,
                proxy: ipData.proxy === 'yes',
                vpn: ipData.type === 'VPN',
                tor: ipData.type === 'TOR',
                type: ipData.type || 'Residential',
                risk: typeof ipData.risk === 'number' ? ipData.risk : parseInt(ipData.risk) || 0,
                provider: ipData.provider || undefined
            };
        } finally {
            clearTimeout(timeout);
        }
    }

    private async getCached(ip: string): Promise<IpIntelResult | null> {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const { getRedisClient } = require('../config/redis');
            const redis = getRedisClient();
            const cached = await redis.get(`${REDIS_PREFIX}${ip}`);
            if (cached) {
                return JSON.parse(cached);
            }
        } catch {
            // Redis unavailable — proceed without cache
        }
        return null;
    }

    private async setCache(ip: string, result: IpIntelResult): Promise<void> {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const { getRedisClient } = require('../config/redis');
            const redis = getRedisClient();
            await redis.set(`${REDIS_PREFIX}${ip}`, JSON.stringify(result), { ex: CACHE_TTL });
        } catch {
            // Redis unavailable — continue without caching
        }
    }

    private isPrivateIp(ip: string): boolean {
        return (
            ip === '127.0.0.1' ||
            ip === '::1' ||
            ip === 'localhost' ||
            ip.startsWith('10.') ||
            ip.startsWith('172.16.') || ip.startsWith('172.17.') || ip.startsWith('172.18.') ||
            ip.startsWith('172.19.') || ip.startsWith('172.20.') || ip.startsWith('172.21.') ||
            ip.startsWith('172.22.') || ip.startsWith('172.23.') || ip.startsWith('172.24.') ||
            ip.startsWith('172.25.') || ip.startsWith('172.26.') || ip.startsWith('172.27.') ||
            ip.startsWith('172.28.') || ip.startsWith('172.29.') || ip.startsWith('172.30.') ||
            ip.startsWith('172.31.') ||
            ip.startsWith('192.168.') ||
            ip.startsWith('fc') || ip.startsWith('fd') // IPv6 private
        );
    }

    private resetDailyCountIfNeeded(): void {
        const now = Date.now();
        const oneDayMs = 24 * 60 * 60 * 1000;
        if (now - this.dailyResetAt > oneDayMs) {
            this.dailyCallCount = 0;
            this.dailyResetAt = now;
        }
    }
}

export const ipIntelService = new IpIntelService();
export default ipIntelService;
