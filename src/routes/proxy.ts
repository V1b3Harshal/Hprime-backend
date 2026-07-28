import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { logger } from '../utils/logger';

export default async function proxyRoutes(fastify: FastifyInstance) {
    fastify.get('/v1/proxy/stream', async (request: FastifyRequest<{ Querystring: { url?: string } }>, reply: FastifyReply) => {
        const targetUrl = request.query.url;

        if (!targetUrl || typeof targetUrl !== 'string') {
            return reply.code(400).send({ error: 'Missing or invalid url query parameter' });
        }

        try {
            const parsedUrl = new URL(targetUrl);
            const response = await fetch(targetUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Sec-Ch-Ua': '"Not/A)Brand";v="8", "Chromium";v="126", "Google Chrome";v="126"',
                    'Sec-Ch-Ua-Mobile': '?0',
                    'Sec-Ch-Ua-Platform': '"Windows"',
                    'Sec-Fetch-Dest': 'iframe',
                    'Sec-Fetch-Mode': 'navigate',
                    'Sec-Fetch-Site': 'cross-site',
                    'Upgrade-Insecure-Requests': '1',
                    'Referer': `${parsedUrl.protocol}//${parsedUrl.host}/`
                }
            });

            if (!response.ok) {
                return reply.code(response.status).send({ error: `Provider request failed with status ${response.status}` });
            }

            let html = await response.text();

            // Strip anti-sandbox scripts (sbx.js, dtc_sbx) and disable-devtool detectors
            html = html.replace(/<script[^>]*sbx\.js[^>]*><\/script>/gi, '');
            html = html.replace(/function\s+dtc_sbx\(\)[\s\S]*?dtc_sbx\(\);/gi, '');
            html = html.replace(/<script[^>]*disable-devtool[^>]*><\/script>/gi, '');

            reply.header('Content-Type', 'text/html; charset=utf-8');
            reply.header('Access-Control-Allow-Origin', '*');
            reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');

            return reply.send(html);
        } catch (error) {
            logger.error('Proxy stream request failed:', error);
            return reply.code(500).send({ error: 'Failed to proxy stream page' });
        }
    });
}
