import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fs from 'fs';
import path from 'path';

interface UpdateCheckQuery {
  platform?: string;
  version?: string;
}

export default async function appUpdateRoutes(fastify: FastifyInstance) {
  // Public Endpoint: Check App & Web Bundle Update Status
  fastify.get('/check-update', async (request: FastifyRequest<{ Querystring: UpdateCheckQuery }>, reply: FastifyReply) => {
    const { platform = 'android', version = '1.0.0' } = request.query;

    const latestVersion = '1.0.1';
    const isLatest = version === latestVersion;

    return reply.status(200).send({
      success: true,
      platform,
      installed_version: version,
      latest_version: latestVersion,
      min_supported_version: '1.0.0',
      has_ota_update: false,
      has_native_update: !isLatest,
      sha256: 'bacad97dbc55e78fc335e395faac5a059cf2383e2b3faf6202b11d7c059056eb',
      apk_url: 'https://hprime.xyz/hprime-native.apk',
      changelog: [
        'Non-flickering smooth drawer panel system',
        'Direct TMDB CDN instant image loading',
        'Fast-path edge catalog & search performance optimizations'
      ]
    });
  });

  // Public Endpoint: Fetch Dynamic App Configuration & Curation Settings
  fastify.get('/app/config', async (_request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { getSupabaseServiceClient } = await import('../config/supabase');
      const supabaseAdmin = getSupabaseServiceClient();
      const { data, error } = await supabaseAdmin
        .from('system_settings')
        .select('*')
        .in('key', ['homepage_layout', 'homepage_layout_global', 'homepage_layout_indian', 'hero_banners', 'global_content_blacklist', 'trending_overrides', 'maintenance_mode']);

      if (error) throw error;

      const configMap: Record<string, unknown> = {};
      if (data) {
        data.forEach(item => {
          configMap[item.key] = item.value;
        });
      }

      return reply.status(200).send({
        success: true,
        data: {
          homepage_layout: configMap.homepage_layout || null,
          homepage_layout_global: configMap.homepage_layout_global || null,
          homepage_layout_indian: configMap.homepage_layout_indian || null,
          hero_banners: configMap.hero_banners || null,
          global_content_blacklist: configMap.global_content_blacklist || [],
          trending_overrides: configMap.trending_overrides || null,
          maintenance_mode: configMap.maintenance_mode || { enabled: false }
        }
      });
    } catch {
      return reply.status(200).send({
        success: true,
        data: {
          homepage_layout: null,
          hero_banners: null,
          maintenance_mode: { enabled: false }
        }
      });
    }
  });

  // Public Endpoint: Download OTA Web Bundle Zip
  fastify.get('/download/bundle', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.code(410).send({
      deprecated: true,
      message: 'Capacitor OTA web bundles deprecated. App is now 100% Native Jetpack Compose + Rust. Please update via /check-update.'
    });
  });
}
