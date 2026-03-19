import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import axios from 'axios';
import { logger } from '../utils/logger';

const analyticsRoutes: FastifyPluginAsync = async (fastify) => {
    // 1. Remove Content-Length to prevent framing errors on aborted requests
    // detailed explanation: https://github.com/fastify/fastify/issues/2308#issuecomment-638543477
    fastify.addHook('onRequest', async (request) => {
        // We delete the content-length header so Fastify (and downstream parsers) 
        // don't try to validate the body size against it.
        // This forces 'chunked' transfer encoding when we pipe to Axios.
        delete request.headers['content-length'];
    });

    // 2. Register a catch-all route with a custom handler
    fastify.all('/*', async (request: FastifyRequest, reply: FastifyReply) => {
        const path = (request.params as any)['*'] || '';
        const targetUrl = `https://app.posthog.com/${path}`;

        try {
            // Using debug level to reduce noise
            if (process.env.NODE_ENV === 'development') {
                logger.debug(`Streaming analytics proxy: ${targetUrl} [${request.method}]`);
            }

            // Prepare headers for forwarding
            const forwardHeaders = { ...request.headers };

            // Cleanup headers
            delete forwardHeaders.host;
            delete forwardHeaders.connection;
            delete forwardHeaders.origin;
            delete forwardHeaders.referer;
            // Content-Length matches the DELETED one from above (undefined) -> Chunked encoding

            const response = await axios({
                method: request.method,
                url: targetUrl,
                data: request.raw, // Pipe the raw stream
                params: request.query,
                headers: {
                    ...forwardHeaders,
                    host: 'app.posthog.com',
                },
                validateStatus: () => true,
                responseType: 'arraybuffer',
                maxRedirects: 5,
                timeout: 30000
            });

            // Forward response headers
            Object.entries(response.headers).forEach(([key, value]) => {
                const lowerKey = key.toLowerCase();
                if (!['content-encoding', 'transfer-encoding', 'content-length', 'access-control-allow-origin', 'set-cookie'].includes(lowerKey)) {
                    reply.header(key, value as string);
                }
            });

            return reply.code(response.status).send(response.data);
        } catch (error: any) {
            // Handle client aborts / network resets gracefully
            // We return 204 (No Content) instead of 499/500 to prevent the PostHog client 
            // from logging scary "Bad HTTP status" errors in the console. 
            // If the client aborted, it doesn't care about the response anyway, but 204 is a "success" code.
            if (
                error.code === 'ECONNRESET' ||
                error.code === 'EPIPE' ||
                error.code === 'ERR_CANCELED' ||
                error.code === 'ECONNABORTED' ||
                error.name === 'CanceledError' ||
                error.message?.includes('aborted')
            ) {
                // logger.debug(`Analytics stream aborted by client: ${path}`);
                return reply.code(204).send();
            }

            logger.error('PostHog Streaming Proxy Error:', {
                message: error.message,
                code: error.code,
                path: path
            });
            return reply.code(502).send({ error: 'Analytics streaming failed' });
        }
    });

    // 3. Disable body parsing
    fastify.addContentTypeParser('*', (_req, _payload, done) => {
        done(null, null);
    });
};

export default analyticsRoutes;
