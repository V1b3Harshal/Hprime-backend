
import axios, { AxiosInstance } from 'axios';
import { logger } from './logger';
import https from 'https';

export const TMDB_API_URL = 'https://api.themoviedb.org/3';

// Cache resolved IPs to avoid repeated DoH lookups
let cachedTmdbIp: string | null = null;
let lastLookupTime = 0;
const IP_TTL = 3600 * 1000; // 1 hour

// DNS over HTTPS (DoH) lookup function - Promise based
const resolveTmdbIp = async (): Promise<string | null> => {
    // Return cached IP if valid
    if (cachedTmdbIp && (Date.now() - lastLookupTime < IP_TTL)) {
        return cachedTmdbIp;
    }

    const providers = [
        { name: 'Cloudflare', url: `https://cloudflare-dns.com/dns-query?name=api.themoviedb.org&type=A`, headers: { 'Accept': 'application/dns-json' } },
        { name: 'Google', url: `https://dns.google/resolve?name=api.themoviedb.org&type=A`, headers: {} },
        { name: 'Quad9', url: `https://dns.quad9.net/dns-query?name=api.themoviedb.org&type=A`, headers: { 'Accept': 'application/dns-json' } }
    ];

    for (const provider of providers) {
        try {
            logger.info(`Attempting DoH via ${provider.name}...`);
            const res = await axios.get(provider.url, {
                headers: provider.headers,
                timeout: 5000
            });

            if (res.data?.Answer?.[0]?.data) {
                const ip = res.data.Answer[0].data.trim();
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                if (require('net').isIP(ip)) {
                    logger.info(`DoH Resolved api.themoviedb.org -> ${ip} via ${provider.name}`);
                    cachedTmdbIp = ip;
                    lastLookupTime = Date.now();
                    return ip;
                }
            }
        } catch (e: unknown) {
            logger.warn(`DoH ${provider.name} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    return null;
};

// Create a globally configured Axios instance
const httpClient: AxiosInstance = axios.create({
    timeout: 30000,
    headers: {
        'User-Agent': 'MovieStreamingBackend/1.0'
    }
});

// Request Interceptor: Replace Hostname with IP and use SNI
httpClient.interceptors.request.use(async (config) => {
    const fullUrl = axios.getUri(config);
    if (fullUrl && fullUrl.includes('api.themoviedb.org')) {
        try {
            const ip = await resolveTmdbIp();

            if (ip) {
                // Parse full URL
                const urlObj = new URL(fullUrl);

                // Rewrite URL to use IP
                urlObj.hostname = ip;
                config.url = urlObj.toString();

                // Clear baseURL since we constructed absolute URL
                delete config.baseURL;
                config.params = {};

                // Set Host header
                config.headers['Host'] = 'api.themoviedb.org';

                // Configure HTTPS Agent for SNI
                config.httpsAgent = new https.Agent({
                    servername: 'api.themoviedb.org', // Enable SNI
                    rejectUnauthorized: true // Ensure SSL validation works
                });
            }
        } catch (e) {
            logger.warn('[HttpClient] Failed to reroute TMDB URL:', e);
        }
    }
    return config;
});

// Response Interceptor
httpClient.interceptors.response.use(
    (response) => response,
    (error) => {
        if (error.code === 'ETIMEDOUT') {
            logger.error(`Request timed out: ${error.config?.url}`);
        }
        return Promise.reject(error);
    }
);

export default httpClient;
