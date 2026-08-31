import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { logger } from '../utils/logger';

export default async function proxyRoutes(fastify: FastifyInstance) {
    fastify.get('/v1/proxy/stream', async (_request: FastifyRequest, reply: FastifyReply) => {
        return reply.code(410).send({
            deprecated: true,
            error: 'Webview iframe stream proxy is deprecated. Streams are handled natively in Hprime Native.'
        });
    });
}
