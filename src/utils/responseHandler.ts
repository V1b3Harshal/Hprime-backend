import { FastifyReply } from 'fastify';
import { logger } from './logger';

export interface ApiResponse<T = unknown> {
    success: boolean;
    data?: T;
    error?: {
        code: string;
        message: string;
        details?: unknown;
    };
    meta?: {
        page?: number;
        limit?: number;
        total?: number;
        totalPages?: number;
        timestamp: string;
    };
}

export class ResponseHandler {
    static success<T>(
        reply: FastifyReply,
        data: T,
        statusCode: number = 200,
        meta?: ApiResponse['meta']
    ) {
        const response: ApiResponse<T> = {
            success: true,
            data,
            meta: {
                ...meta,
                timestamp: new Date().toISOString()
            }
        };
        return reply.code(statusCode).send(response);
    }

    static error(
        reply: FastifyReply,
        message: string,
        statusCode: number = 500,
        code: string = 'INTERNAL_SERVER_ERROR',
        details?: unknown) {
        const response: ApiResponse = {
            success: false,
            error: {
                code,
                message,
                details: process.env.NODE_ENV === 'development' ? details : undefined
            },
            meta: {
                timestamp: new Date().toISOString()
            }
        };

        // Log 5xx errors as errors, 4xx as warnings
        if (statusCode >= 500) {
            logger.error(`API Error ${code}: ${message}`, { details, statusCode });
        } else {
            logger.warn(`API Warning ${code}: ${message}`, { details, statusCode });
        }

        return reply.code(statusCode).send(response);
    }
}
