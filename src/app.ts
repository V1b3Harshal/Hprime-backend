import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
// import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import compress from '@fastify/compress';
import multipart from '@fastify/multipart';
import { getAppConfig } from './config/appConfig';
import { createSafeErrorResponse, logErrorWithDetails } from './utils/errorHandler';
import { validateEnv } from './utils/validateEnv';
import { logger } from './utils/logger';
import { initSentry } from './config/sentry';

import { initSupabase, getSupabase } from './config/supabase';
import { initCloudflare } from './config/cloudflare';
import { initEmailService } from './config/email';
// import dns from 'dns';

// Force Google DNS - REMOVED (ISP blocks it)
// We now handle TMDB blocking via DoH agent in contentService.ts
// System DNS is used for everything else (Upstash, etc.)

import * as redisModule from './config/redis';
import { performanceMonitor } from './utils/performanceMonitor';
import userRateLimitService from './services/userRateLimitService';
import { jobQueueService } from './services/jobQueueService';
import { cronService } from './services/cronService';

// Import services
import { firebaseService } from './services/firebaseService';
import betterUptimeService from './config/betterUptime';
import { imageKitService } from './config/imagekit';
import securityService from './services/securityService';
import { posthogService } from './config/posthog';
// import contentAccessService from './services/contentAccessService';

// Import routes
import userRoutes from './routes/user';
import notificationsRoutes from './routes/notifications';
import authRoutes from './routes/auth';
import feedbackRoutes from './routes/feedback';
import adminRoutes from './routes/admin';
import analyticsRoutes from './routes/analytics';
import playlistRoutes from './routes/playlists';
import websocket from '@fastify/websocket'; // WebSocket Support
// import contentRoutes from './routes/content'; // Legacy - Moved to Edge Worker
// import { initLazyVectorCron } from './cron/lazyVectorCron';

export class App {
    public fastify: FastifyInstance;
    private config = getAppConfig();

    constructor() {
        validateEnv();
        this.fastify = Fastify({
            logger: true,
            trustProxy: true, // CRITICAL: Essential for Render/Cloudflare to pass real IPs, otherwise Rate Limits ban EVERYONE
            bodyLimit: 10 * 1024 * 1024, // 10MB limit for multipart uploads
            routerOptions: {
                ignoreTrailingSlash: true
            }
        });

        this.initializeServices();
        this.registerMiddleware();

        // Register WebSocket support with strict limits
        this.fastify.register(websocket, {
            options: { maxPayload: 1024 * 1024 } // 1MB max payload
        });

        this.fastify.register(multipart, {
            limits: {
                fileSize: 5 * 1024 * 1024, // 5MB limit
            }
        });

        this.registerRoutes();
        this.registerErrorHandlers();
    }

    private initializeServices() {
        // Services are initialized in start() or lazily
    }

    private registerMiddleware() {
        // Essential plugins
        this.fastify.register(cors, {
            origin: this.config.cors.origin,
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
            allowedHeaders: this.config.cors.allowedHeaders,
            exposedHeaders: ['Retry-After', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'X-User-RateLimit-Limit', 'X-User-RateLimit-Remaining', 'X-User-RateLimit-Reset']
        });
        // this.fastify.register(helmet, this.config.security.helmet);

        // Enhanced rate limiting with security service and per-user limits
        const rateLimitConfig = {
            global: true,
            max: this.config.rateLimit.maxRequests,
            timeWindow: this.config.rateLimit.windowMs,
            skip: (request: FastifyRequest) => {
                // Skip rate limiting for internal API calls
                return request.headers['x-internal-key'] === process.env.INTERNAL_API_KEY;
            },
            // Add per-user rate limiting hook
            onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
                // Skip for internal API calls
                if (request.headers['x-internal-key'] === process.env.INTERNAL_API_KEY) {
                    return;
                }

                // BYPASS for Admin Users
                const authHeader = request.headers.authorization;
                if (authHeader && authHeader.startsWith('Bearer ')) {
                    try {
                        const token = authHeader.replace('Bearer ', '');
                        const client = getSupabase();
                        if (client) {
                            const { data: { user } } = await client.auth.getUser(token);
                            const isAdmin = user?.user_metadata?.role === 'admin' || user?.app_metadata?.role === 'admin';
                            if (isAdmin) {
                                logger.info(`Bypassing rate limit for admin user: ${user?.id}`);
                                return; // Skip rate limiting
                            }
                        }
                    } catch (e) {
                        // Continue to normal rate limiting if auth check fails
                    }
                }

                // Get user identifier (IP address as fallback, or user ID if authenticated)
                const userId = ((request as unknown) as { user?: { id?: string, userId?: string } }).user?.id || ((request as unknown) as { user?: { id?: string, userId?: string } }).user?.userId || request.ip || 'anonymous';

                try {
                    const userLimitResult = await userRateLimitService.checkUserLimit(userId, request.url);

                    if (!userLimitResult.allowed) {
                        if (userLimitResult.isBlocked) {
                            logger.warn(`User ${userId} is blocked from rate limiting until ${new Date(userLimitResult.blockedUntil!).toISOString()}`);
                            return reply.code(429).send({
                                statusCode: 429,
                                error: 'Too Many Requests',
                                message: 'You have been temporarily blocked due to excessive requests. Please try again later.',
                                retryAfter: Math.ceil((userLimitResult.blockedUntil! - Date.now()) / 1000)
                            });
                        } else {
                            logger.warn(`User ${userId} exceeded per-user rate limit`);
                            return reply.code(429).send({
                                statusCode: 429,
                                error: 'Too Many Requests',
                                message: 'You have exceeded your request limit. Please try again later.',
                                retryAfter: Math.ceil((userLimitResult.resetTime - Date.now()) / 1000)
                            });
                        }
                    }

                    // Add rate limit headers for user limits
                    reply.header('X-User-RateLimit-Limit', 50); // 50 requests per minute
                    reply.header('X-User-RateLimit-Remaining', userLimitResult.remaining);
                    reply.header('X-User-RateLimit-Reset', userLimitResult.resetTime);

                } catch (error) {
                    logger.error('User rate limiting failed:', error);
                    // Continue with request if rate limiting fails
                }
            }
        };

        this.fastify.register(rateLimit, rateLimitConfig as Record<string, unknown>);

        // Enable response compression (gzip, brotli)
        this.fastify.register(compress, {
            global: true,
            encodings: ['gzip', 'deflate', 'br'],
            threshold: 1024, // Compress responses larger than 1KB
            zlibOptions: {
                level: 6, // Gzip compression level (1-9, 6 is good balance)
            },
        });

        // Re-enable Swagger plugins
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        this.fastify.register(require('@fastify/swagger'), {
            swagger: {
                info: {
                    title: this.config.swagger.title,
                    description: this.config.swagger.description,
                    version: this.config.swagger.version,
                },
                host: this.config.swagger.host,
                schemes: ['https', 'http'],
                consumes: ['application/json'],
                produces: ['application/json'],
            },
        });

        // eslint-disable-next-line @typescript-eslint/no-require-imports
        this.fastify.register(require('@fastify/swagger-ui'), {
            routePrefix: '/docs',
            uiConfig: {
                docExpansion: 'full',
                deepLinking: true,
            },
            staticCSP: true,
            transformStaticCSP: (header: unknown) => header,
        });

        // Global Maintenance Mode Cache (5 seconds)
        let maintenanceCache: { enabled: boolean; timestamp: number } | null = null;

        // Security middleware
        this.fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
            // 1. Skip check for health, config, and admin routes
            const bypassRoutes = ['/health', '/api/config', '/test', '/v1/admin/settings', '/api/p', '/v1/auth'];
            const isBypass = bypassRoutes.some(route => request.url.startsWith(route));

            // 2. Add security headers
            securityService.addSecurityHeaders(request, reply);
            reply.header('X-Content-Type-Options', 'nosniff');
            reply.header('X-Frame-Options', 'DENY');
            reply.header('X-XSS-Protection', '1; mode=block');
            reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');

            // 3. Fast Admin Check (JWT decode, no DB hit)
            let isAdmin = false;
            const authHeader = request.headers.authorization;
            if (authHeader && authHeader.startsWith('Bearer ')) {
                try {
                    const token = authHeader.split(' ')[1];
                    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
                    isAdmin = payload?.user_metadata?.role === 'admin' || payload?.app_metadata?.role === 'admin';
                } catch (e) {
                    // ignore decode errors
                }
            }

            // 4. Maintenance Mode Check
            if (!isBypass) {
                try {
                    const client = getSupabase();
                    if (client) {
                        // Refresh cache if older than 1 second
                        if (!maintenanceCache || Date.now() - maintenanceCache.timestamp > 1000) {
                            const { data: settings } = await client
                                .from('system_settings')
                                .select('value')
                                .eq('key', 'maintenance_mode')
                                .single();

                            maintenanceCache = {
                                enabled: settings?.value?.enabled === true,
                                timestamp: Date.now()
                            };
                        }

                        if (maintenanceCache.enabled && !isAdmin) {
                            return reply.code(503).send({
                                success: false,
                                error: {
                                    code: 'MAINTENANCE_MODE',
                                    message: 'System is currently undergoing maintenance. Please try again later.'
                                }
                            });
                        }
                    }
                } catch (error) {
                    logger.error('Maintenance check failed:', error);
                    // Don't block on error, fail open
                }
            }

            // 5. Validate request
            const validation = securityService.validateRequest(request);
            if (!validation.valid) {
                securityService.logSecurityEvent('invalid_request', {
                    reason: validation.reason,
                    url: request.url,
                    method: request.method
                }, request);

                return reply.code(400).send({
                    statusCode: 400,
                    error: 'Bad Request',
                    message: validation.reason || 'Invalid request'
                });
            }

            // 6. Check IP security
            const ipCheck = securityService.checkIPSecurity(request, isAdmin);
            if (!ipCheck.allowed) {
                securityService.logSecurityEvent('ip_blocked', {
                    reason: ipCheck.reason,
                    ip: request.ip
                }, request);

                return reply.code(403).send({
                    statusCode: 403,
                    error: 'Forbidden',
                    message: ipCheck.reason || 'IP blocked'
                });
            }
        });

        // Combined Cloudflare CDN cache and invalidation middleware
        this.fastify.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply) => {
            const url = request.url;
            const method = request.method;

            // Handle caching for GET requests
            if (method === 'GET') {
                // Cache static assets and API responses appropriately
                if (url.includes('/health') || url.includes('/test') || url.includes('/csrf-token')) {
                    // No cache for dynamic/health endpoints
                    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
                    reply.header('Pragma', 'no-cache');
                    reply.header('Expires', '0');
                } else if (url.includes('/v1/movies') || url.includes('/v1/tv-series')) {
                    // Cache API responses for 5 minutes, stale while revalidate
                    reply.header('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
                    reply.header('CDN-Cache-Control', 'max-age=300');
                } else if (url.includes('/docs') || url.includes('/api/config')) {
                    // Cache documentation and config for 1 hour
                    reply.header('Cache-Control', 'public, max-age=3600, stale-while-revalidate=7200');
                    reply.header('CDN-Cache-Control', 'max-age=3600');
                }

                // Add ETags for better caching
                const etag = reply.getHeader('etag');
                if (!etag && reply.statusCode === 200) {
                    const content = reply.raw;
                    if (content && typeof content === 'string') {
                        // eslint-disable-next-line @typescript-eslint/no-require-imports
                        const crypto = require('crypto');
                        const hash = crypto.createHash('md5').update(content).digest('hex');
                        reply.header('ETag', `"${hash}"`);
                    }
                }
            }

            // Handle cache invalidation for mutations
            if ((method === 'POST' || method === 'PUT' || method === 'DELETE') && reply.statusCode >= 200 && reply.statusCode < 300) {
                try {
                    // Invalidate relevant cache patterns based on the endpoint
                    let urlsToPurge: string[] = [];

                    if (url.includes('/v1/user')) {
                        // Invalidate user-related caches
                        urlsToPurge = [
                            `${request.protocol}://${request.hostname}/v1/user/profile`,
                            `${request.protocol}://${request.hostname}/v1/user/recently-watched*`,
                            `${request.protocol}://${request.hostname}/v1/user/continue-watching*`,
                            `${request.protocol}://${request.hostname}/v1/user/watch-history*`
                        ];

                        // Exclude sync-session from cache invalidation
                        if (url.includes('/sync-session')) {
                            urlsToPurge = [];
                        }
                    } else if (url.includes('/v1/movies') || url.includes('/v1/tv-series')) {
                        // Invalidate content caches (though TMDB data is mostly static)
                        urlsToPurge = [
                            `${request.protocol}://${request.hostname}/v1/movies*`,
                            `${request.protocol}://${request.hostname}/v1/tv-series*`
                        ];
                    }

                    if (urlsToPurge.length > 0) {
                        // Trigger cache purge asynchronously (don't block response)
                        setImmediate(async () => {
                            try {
                                const { cloudflareAPI } = await import('./config/cloudflare');
                                const success = await cloudflareAPI.purgeCache(urlsToPurge);
                                if (success) {
                                    logger.info(`Cloudflare cache purged for ${urlsToPurge.length} URLs`);
                                }
                            } catch (error) {
                                logger.warn('Failed to purge Cloudflare cache:', error);
                            }
                        });
                    }
                } catch (error) {
                    logger.warn('Cache invalidation setup failed:', error);
                }
            }
        });
    }

    private registerRoutes() {
        // Health check endpoint
        this.fastify.get('/health', async (_request: FastifyRequest, reply: FastifyReply) => {
            const performance = performanceMonitor.getPerformanceSummary();

            // Import cache service dynamically to avoid circular dependencies
            const { cacheService } = await import('./services/cacheService');
            const { circuitBreaker } = await import('./services/circuitBreakerService');
            const userRateLimitStats = await userRateLimitService.getGlobalStats();

            reply.send({
                status: 'ok',
                timestamp: new Date().toISOString(),
                service: 'movie-streaming-backend',
                message: 'Server is running',
                performance,
                cache: cacheService.getStats(),
                circuitBreaker: circuitBreaker.getStats(),
                rateLimiting: {
                    global: {
                        maxRequests: this.config.rateLimit.maxRequests,
                        windowMs: this.config.rateLimit.windowMs
                    },
                    userLimits: userRateLimitStats
                },
                services: {
                    firebase: firebaseService.getStatus(),
                    betterUptime: betterUptimeService.getStatus(),
                    security: securityService.getSecurityStatus()
                }
            });
        });

        // Test endpoint
        this.fastify.get('/test', (_request: FastifyRequest, reply: FastifyReply) => {
            reply.send({ message: 'Test successful' });
        });

        // Debug Sentry endpoint
        this.fastify.get('/debug-sentry', (_request: FastifyRequest, _reply: FastifyReply) => {
            throw new Error('Sentry Backend Test Error');
        });

        // Security status endpoint
        this.fastify.get('/security/status', async () => {
            const { getSecurityStatus } = await import('./config/environment');
            const { getDatabaseStatus } = await import('./config/database');

            return {
                timestamp: new Date().toISOString(),
                security: {
                    ...getSecurityStatus(),
                    csrfProtectionEnabled: process.env.CSRF_PROTECTION_ENABLED === 'true',
                    sslEnforcementEnabled: process.env.SSL_ENFORCEMENT_ENABLED !== 'false',
                    sessionManagement: {
                        timeout: 3600000, // 1 hour default
                        rotationInterval: 300000, // 5 minutes default
                        maxRotations: process.env.MAX_TOKEN_ROTATIONS || '5'
                    }
                },
                database: getDatabaseStatus(),
                environment: {
                    nodeEnv: process.env.NODE_ENV || 'development',
                    isProduction: process.env.NODE_ENV === 'production'
                }
            };
        });

        // CSRF token endpoint
        this.fastify.get('/csrf-token', {
            preHandler: [async (_request: FastifyRequest, reply: FastifyReply) => {
                // Generate a real CSRF token
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                const crypto = require('crypto');
                const csrfToken = crypto.randomBytes(32).toString('hex');
                reply.header('X-CSRF-Token', csrfToken);
            }]
        }, async (_request: FastifyRequest, _reply: FastifyReply) => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const crypto = require('crypto');
            const csrfToken = crypto.randomBytes(32).toString('hex');

            // Store token in Redis for validation (if available)
            try {
                const { getRedisClient } = await import('./config/redis');
                const redis = getRedisClient();
                await redis.set(`csrf:${_request.ip}:${Date.now()}`, csrfToken, { ex: 3600 }); // 1 hour expiry
            } catch (error) {
                // Fallback to in-memory storage
                console.warn('Redis not available for CSRF token storage');
            }

            return {
                csrfToken,
                timestamp: new Date().toISOString()
            };
        });

        // Image Proxy Endpoint (Bypass ISP Blocking)
        this.fastify.get('/proxy/image', async (request: FastifyRequest, reply: FastifyReply) => {
            const { path, size } = request.query as { path: string, size?: string };
            if (!path) {
                return reply.code(400).send({ error: 'Path is required' });
            }

            try {
                const cleanPath = path.startsWith('/') ? path : `/${path}`;
                const tmdbSize = size || 'original';
                const targetUrl = `https://image.tmdb.org/t/p/${tmdbSize}${cleanPath}`;

                const response = await fetch(targetUrl, {
                    method: 'GET',
                    headers: {
                        'User-Agent': 'MovieStreamingBackend/1.0',
                        'Accept': 'image/webp,image/apng,image/*,*/*;q=0.8'
                    }
                });

                if (!response.ok) {
                    return reply.code(response.status).send({ error: 'Failed to fetch image upstream', status: response.status });
                }

                const arrayBuffer = await response.arrayBuffer();
                const buffer = Buffer.from(arrayBuffer);

                const contentType = response.headers.get('content-type');
                if (contentType) {
                    reply.header('Content-Type', contentType);
                }

                reply.header('Cache-Control', 'public, max-age=31536000, immutable');
                reply.header('Content-Length', buffer.length.toString());

                return reply.send(buffer);

            } catch (error: unknown) {
                request.log.error(`Proxy error for ${path}: ${(error as Error).message}`);
                return reply.code(502).send({ error: 'Failed to fetch image', details: (error as Error).message });
            }
        });





        // API configuration endpoint
        this.fastify.get('/api/config', async (_request: FastifyRequest, reply: FastifyReply) => {
            try {
                const client = getSupabase();
                const mobileKeys = [
                    'maintenance_mode', 'global_marquee',
                    'mobile_providers', 'mobile_version', 'mobile_worker_url'
                ];

                let configMap: Record<string, unknown> = {};
                if (client) {
                    const { data } = await client
                        .from('system_settings')
                        .select('key, value')
                        .in('key', mobileKeys);
                    if (data) {
                        configMap = Object.fromEntries(data.map(s => [s.key, s.value]));
                    }
                }

                return reply.send({
                    maintenance: configMap.maintenance_mode ?? { enabled: false },
                    marquee: configMap.global_marquee ?? { enabled: false },
                    providers: configMap.mobile_providers ?? {},
                    version: configMap.mobile_version ?? { min: '1.0.0', latest: '1.0.0' },
                    workerUrl: configMap.mobile_worker_url ?? 'https://embed-proxy.v1b3-content.workers.dev',
                    apiBaseUrl: process.env.RENDER_EXTERNAL_URL 
                        || process.env.RAILWAY_PUBLIC_DOMAIN 
                        || (process.env.NODE_ENV === 'production' 
                            ? 'https://hprime-backend.onrender.com' 
                            : (_request.hostname.includes('localhost') || _request.hostname.includes('127.0.0.1')) 
                                ? `http://${_request.hostname}:${this.config.port}` 
                                : 'http://10.0.2.2:3000'),
                    websocketUrl: process.env.WEBSOCKET_URL,
                    timestamp: new Date().toISOString()
                });
            } catch (err) {
                logger.error('Config endpoint error:', err);
                return reply.send({
                    maintenance: { enabled: false },
                    providers: {},
                    version: { min: '1.0.0' },
                    workerUrl: 'https://embed-proxy.v1b3-content.workers.dev',
                    apiBaseUrl: process.env.NODE_ENV === 'production' 
                        ? 'https://hprime-backend.onrender.com'
                        : 'http://10.0.2.2:3000',
                    timestamp: new Date().toISOString()
                });
            }
        });

        this.fastify.get('/', async () => {
            return { message: 'Welcome to Movie Streaming Backend!' };
        });

        // Register routes with versioning

        // providers logic moved to frontend + workers
        // watch-together removed
        this.fastify.register(userRoutes, { prefix: '/v1/users' });
        this.fastify.register(userRoutes, { prefix: '/v1/user' });
        this.fastify.register(notificationsRoutes, { prefix: '/v1/notifications' });
        this.fastify.register(authRoutes, { prefix: '/v1/auth' });
        this.fastify.register(feedbackRoutes, { prefix: '/v1/feedback' });
        this.fastify.register(adminRoutes, { prefix: '/v1/admin' });
        this.fastify.register(analyticsRoutes, { prefix: '/api/p' });
        this.fastify.register(playlistRoutes, { prefix: '/v1/playlists' });
        // this.fastify.register(contentRoutes, { prefix: '/v1/content' }); // Legacy

        // Legacy routes without versioning for backward compatibility

        this.fastify.register(userRoutes, { prefix: '/user' });
        this.fastify.register(notificationsRoutes, { prefix: '/notifications' });
        this.fastify.register(authRoutes, { prefix: '/auth' });
        // this.fastify.register(contentRoutes, { prefix: '/content' }); // Legacy
    }

    private registerErrorHandlers() {
        // Global error handler
        this.fastify.setErrorHandler((error, request: FastifyRequest, reply: FastifyReply) => {
            logErrorWithDetails(error, {
                url: request.url,
                method: request.method,
                ip: request.ip
            });

            const safeError = createSafeErrorResponse(error);
            reply.code(safeError.statusCode).send(safeError);
        });

        // 404 handler
        this.fastify.setNotFoundHandler((_request: FastifyRequest, reply: FastifyReply) => {
            const safeError = createSafeErrorResponse(new Error('Route not found'), 404);
            reply.code(safeError.statusCode).send(safeError);
        });
    }

    public async start() {
        try {
            // Initialize third-party services
            logger.info('Initializing third-party services...');

            // Initialize Supabase
            initSupabase();

            // Initialize email service
            initEmailService();

            // Connect to database
            try {
                const { connectToDatabase } = await import('./config/database');
                await connectToDatabase();
                logger.info('Database connected successfully');
            } catch (dbError) {
                logger.error('Database connection failed, but continuing with limited functionality:', dbError);
                // Don't exit - allow server to start with reduced functionality
            }

            // Initialize Cloudflare
            initCloudflare();

            // Initialize ImageKit
            imageKitService.init();

            // Initialize Sentry
            initSentry();

            // Search services initialized via their own configs (dbSearch used primarily)

            // Search services initialized via their own configs (dbSearch used primarily)
            posthogService.init();

            // Log service initialization
            logger.info('Services initialized:', {
                firebase: firebaseService.getStatus(),
                betterUptime: betterUptimeService.getStatus(),
                security: securityService.getSecurityStatus()
            });

            logger.info('All third-party services initialized');

            logger.info('All third-party services initialized');

            // Connect to Redis if available
            if (redisModule) {
                try {
                    const isConnected = await redisModule.checkRedisConnection();
                    if (isConnected) {
                        logger.info('Redis connected successfully');
                    } else {
                        logger.warn('Redis connection failed, using in-memory fallback');
                    }
                } catch (redisError) {
                    logger.warn('Redis connection failed, using in-memory fallback:', redisError instanceof Error ? redisError.message : String(redisError));
                }
            } else {
                logger.info('Redis not configured, using in-memory fallback');
            }

            // Initialize job queue service
            try {
                await jobQueueService.initialize();
                logger.info('Job queue service initialized successfully');
            } catch (jobError) {
                logger.error('Job queue service initialization failed:', jobError instanceof Error ? jobError.message : String(jobError));
                // Don't exit - allow server to start without job processing
            }

            // Track server start event
            try {
                posthogService.track('server_started', {
                    port: this.config.port,
                    environment: process.env.NODE_ENV
                });
            } catch (e) {
                logger.warn('Posthog track failed:', e);
            }

            // Start scheduled jobs
            cronService.init();
            // initLazyVectorCron();

            // Start the server
            // Start the server
            try {
                // Ensure plugins are loaded
                await this.fastify.ready();

                await this.fastify.listen({ port: this.config.port, host: this.config.host });

                // Log successful startup
                logger.info(`Server listening on http://${this.config.host}:${this.config.port}`);
                logger.info('Backend services running - Content handled by Cloudflare Workers');

                // Track successful start
                posthogService.track('server_listening', {
                    port: this.config.port,
                    host: this.config.host
                });

            } catch (error) {
                if (error instanceof Error && error.message.includes('EADDRINUSE')) {
                    logger.warn(`Port ${this.config.port} is already in use, trying alternative port ${this.config.port + 1}`);
                    try {
                        await this.fastify.listen({ port: this.config.port + 1, host: this.config.host });
                        logger.info(`Server listening on http://${this.config.host}:${this.config.port + 1}`);

                        // Track alternative port
                        posthogService.track('server_listening_alt_port', {
                            originalPort: this.config.port,
                            port: this.config.port + 1
                        });

                    } catch (altError) {
                        logger.error('Failed to start server on alternative port:', altError instanceof Error ? altError.message : String(altError));
                        process.exit(1);
                    }
                } else {
                    logger.error('Failed to start server:', error instanceof Error ? error.message : String(error));
                    console.error('SERVER STARTUP ERROR:', error); // Keep one clean error log
                    process.exit(1);
                }
            }
        } catch (err: unknown) {
            logErrorWithDetails(err, { context: 'Server startup' });
            this.fastify.log.error(`Failed to start server: ${(err as Error)?.message || String(err)}`);
            process.exit(1);
        }
    }
}
