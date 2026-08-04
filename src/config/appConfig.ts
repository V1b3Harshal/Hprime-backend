import { env } from 'process';

export interface AppConfig {
  port: number;
  host: string;
  cors: {
    origin: string | string[] | boolean;
    credentials: boolean;
    methods: string[];
    allowedHeaders: string[];
  };
  security: {
    helmet: {
      contentSecurityPolicy: unknown;
      hsts: unknown;
    };
    additionalHeaders: Record<string, string>;
  };
  rateLimit: {
    windowMs: number;
    maxRequests: number;
  };
  swagger: {
    title: string;
    description: string;
    version: string;
    host: string;
  };
}

export const getAppConfig = (): AppConfig => {
  const port = parseInt(env.PORT || '3000');
  const host = '0.0.0.0';

  // CORS configuration
  // Explicitly allow frontend and backend origins for better browser compatibility (e.g. Brave)
  const configuredCors = env.CORS_ORIGIN ? env.CORS_ORIGIN.split(',').map(o => o.trim()) : [];
  const corsOrigin = [
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:3001',
    'http://127.0.0.1:3002',
    'https://www.hprime.xyz',
    'https://hprime.xyz',
    'https://dev.hprime.xyz',
    'https://admin.hprime.xyz',
    'https://eatt-peacch.sbs',
    'https://reedcatplay.net',
    'https://pott-ratstream.site',
    'https://doogpot-play.app',
    'https://reeddogflix.net',
    'https://eattpot-strm.cc',
    'https://caatratflix.app',
    'https://reedpotplay.site',
    'https://eattdog-strm.net',
    'https://rratcatplay.app',
    'https://watchfree.net',
    'exp://',
    'hprime://',
    'http://localhost:8081',
    'http://127.0.0.1:8081',
    env.FRONTEND_URL,
    ...configuredCors
  ].filter(Boolean) as string[];

  return {
    port,
    host,
    cors: {
      origin: corsOrigin,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'x-internal-key', 'x-csrf-token', 'x-fingerprint', 'x-app-platform', 'x-hp-sig', 'x-hp-t', 'x-hp-nonce', 'x-hp-device-id'],
    },
    security: {
      helmet: {
        contentSecurityPolicy: {
          directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            scriptSrc: ["'self'"],
            imgSrc: ["'self'", "data:", "https:"],
            connectSrc: ["'self'", "https://api.themoviedb.org", "https://api.trakt.tv", "ws:", "wss:"],
          },
        },
        hsts: {
          maxAge: 31536000,
          includeSubDomains: true,
          preload: true,
        },
      },
      additionalHeaders: {
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'X-XSS-Protection': '1; mode=block',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      },
    },
    rateLimit: {
      windowMs: Math.max(1000, Math.min(parseInt(env.RATE_LIMIT_WINDOW_MS || '60000'), 86400000)),
      maxRequests: Math.max(1, Math.min(parseInt(env.RATE_LIMIT_MAX_REQUESTS || '60'), 10000)),
    },
    swagger: {
      title: env.SWAGGER_TITLE || 'Movie Streaming Backend API',
      description: env.SWAGGER_DESCRIPTION || 'API for Movie Streaming Backend',
      version: env.SWAGGER_VERSION || '1.0.0',
      host: env.SWAGGER_HOST || env.RAILWAY_PUBLIC_DOMAIN || 'localhost:3000',
    },
  };
};