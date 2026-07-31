import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

interface UpdateCheckQuery {
  platform?: string;
  version?: string;
}

export default async function appUpdateRoutes(fastify: FastifyInstance) {
  // Public Endpoint: Check App & Web Bundle Update Status
  fastify.get('/check-update', async (request: FastifyRequest<{ Querystring: UpdateCheckQuery }>, reply: FastifyReply) => {
    const { platform = 'android', version = '1.0.0' } = request.query;

    // Securely serve latest version manifest without exposing internal credentials
    return reply.status(200).send({
      success: true,
      platform,
      installed_version: version,
      latest_version: '1.0.0',
      min_supported_version: '1.0.0',
      has_ota_update: false,
      has_native_update: false,
      sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      download_url: 'https://hprime.xyz/v1/app/download/bundle',
      apk_url: 'https://hprime.xyz/HPRIME-Stream-v1.0.apk',
      changelog: [
        'Enhanced 1-tap Google Native Authentication',
        'In-app Terms & Privacy Policy routes',
        'Automated background OTA and APK update engine'
      ]
    });
  });
}
