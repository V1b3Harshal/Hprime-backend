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
      has_ota_update: !isLatest,
      has_native_update: false,
      sha256: 'bacad97dbc55e78fc335e395faac5a059cf2383e2b3faf6202b11d7c059056eb',
      download_url: 'https://api.hprime.xyz/v1/app/download/bundle',
      apk_url: 'https://hprime.xyz/HPRIME-Stream-v1.0.apk',
      changelog: [
        'Non-flickering smooth drawer panel system',
        'Direct TMDB CDN instant image loading',
        'Fast-path edge catalog & search performance optimizations'
      ]
    });
  });

  // Public Endpoint: Download OTA Web Bundle Zip
  fastify.get('/download/bundle', async (_request: FastifyRequest, reply: FastifyReply) => {
    const possiblePaths = [
      path.join(process.cwd(), 'v1.0.1-bundle.zip'),
      path.join(process.cwd(), 'public', 'v1.0.1-bundle.zip'),
      '/home/dragon/Documents/hprime/hprime-app/v1.0.1-bundle.zip'
    ];

    let bundlePath = '';
    for (const p of possiblePaths) {
      if (fs.existsSync(p)) {
        bundlePath = p;
        break;
      }
    }

    if (!bundlePath) {
      return reply.code(404).send({ error: 'OTA bundle not found' });
    }

    const stream = fs.createReadStream(bundlePath);
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', 'attachment; filename="v1.0.1-bundle.zip"');
    reply.header('Cache-Control', 'public, max-age=86400');
    return reply.send(stream);
  });
}
