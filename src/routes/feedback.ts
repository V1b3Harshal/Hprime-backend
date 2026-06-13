import { FastifyPluginAsync } from 'fastify';
import { getSupabase, getSupabaseServiceClient } from '../config/supabase';
import { z } from 'zod';
import { logger } from '../utils/logger';
import { ResponseHandler } from '../utils/responseHandler';

const feedbackRoutes: FastifyPluginAsync = async (fastify) => {
    const supabase = getSupabase();
    const supabaseAdmin = getSupabaseServiceClient();

    // Feedback Schema for manual parsing
    const feedbackSchema = z.object({
        content: z.string().min(5).max(1000),
        category: z.enum(['bug', 'stream', 'request', 'general']).default('general'),
        pageUrl: z.string().optional(),
        metadata: z.any().optional()
    });

    // 1. Submit Feedback (Public/Authenticated)
    fastify.post('/', async (request, reply) => {
        if (!supabase) return ResponseHandler.error(reply, 'Database not ready', 500);

        try {
            const body = feedbackSchema.parse(request.body);
            const authHeader = request.headers.authorization;
            let userId = null;

            if (authHeader) {
                const token = authHeader.replace('Bearer ', '');
                const { data: { user } } = await supabase.auth.getUser(token);
                userId = user?.id;
            }

            if (!userId) {
                return ResponseHandler.error(reply, 'Unauthorized: Must be logged in to submit feedback', 401);
            }

            const { data, error } = await supabaseAdmin
                .from('feedback')
                .insert({
                    user_id: userId,
                    content: body.content,
                    category: body.category,
                    page_url: body.pageUrl,
                    metadata: {
                        ...(typeof body.metadata === 'object' ? body.metadata : {}),
                        userAgent: request.headers['user-agent'],
                        ip: request.ip
                    },
                    status: 'pending'
                })
                .select()
                .single();

            if (error) throw error;

            // Trigger Admin Notification
            try {
                await supabaseAdmin.from('admin_notifications').insert({
                    type: 'feedback',
                    title: 'New Feedback Submitted',
                    message: `A user submitted a new ${body.category} feedback.`,
                    link: '/feedback'
                });
            } catch (notifyError) {
                logger.error('Failed to create admin notification for feedback', notifyError);
            }

            logger.info(`Feedback received from ${userId || 'anonymous'}: ${body.category}`);
            return ResponseHandler.success(reply, { message: 'Feedback submitted successfully', id: data.id });
        } catch (error: unknown) {
            if (error instanceof z.ZodError) {
                return ResponseHandler.error(reply, error.issues[0].message, 400);
            }
            logger.error('Failed to submit feedback:', error);
            return ResponseHandler.error(reply, 'Failed to submit feedback', 500);
        }
    });

    // 2. Admin: List Feedback
    fastify.get('/admin/list', async (request, reply) => {
        if (!supabase) return ResponseHandler.error(reply, 'Database not ready', 500);

        try {
            const authHeader = (request.headers.authorization || '').replace('Bearer ', '');
            const { data: { user } } = await supabase.auth.getUser(authHeader);

            const isAdmin = user?.user_metadata?.role === 'admin' || user?.app_metadata?.role === 'admin';
            if (!isAdmin) return ResponseHandler.error(reply, 'Unauthorized', 403);

            // Use the admin client to bypass RLS, allowing admins to actually see the feedback
            const { data, error } = await supabaseAdmin
                .from('feedback')
                .select(`
                    *,
                    user_id
                `)
                .order('created_at', { ascending: false });

            if (error) throw error;

            let enrichedData = data;
            if (data && data.length > 0) {
                const userIds = [...new Set(data.map((fb: any) => fb.user_id).filter(Boolean))];
                if (userIds.length > 0) {
                    const { data: usersData } = await supabaseAdmin
                        .from('user_profiles')
                        .select('user_id, display_name, avatar, username')
                        .in('user_id', userIds);
                    
                    if (usersData) {
                        const userMap = usersData.reduce((acc: any, u: any) => {
                            acc[u.user_id] = u;
                            return acc;
                        }, {});
                        enrichedData = data.map((fb: any) => ({
                            ...fb,
                            user_profile: userMap[fb.user_id] || null
                        }));
                    }
                }
            }

            return ResponseHandler.success(reply, { feedback: enrichedData });
        } catch (error: unknown) {
            logger.error('Failed to fetch feedback:', error);
            return ResponseHandler.error(reply, 'Failed to fetch feedback', 500);
        }
    });

    // 3. Admin: Delete Feedback (One-time view)
    fastify.delete('/:id', async (request, reply) => {
        if (!supabase) return ResponseHandler.error(reply, 'Database not ready', 500);

        try {
            const { id } = request.params as { id: string };

            const authHeader = (request.headers.authorization || '').replace('Bearer ', '');
            const { data: { user } } = await supabase.auth.getUser(authHeader);

            const isAdmin = user?.user_metadata?.role === 'admin' || user?.app_metadata?.role === 'admin';
            if (!isAdmin) return ResponseHandler.error(reply, 'Unauthorized', 403);

            // Use the admin client to bypass RLS
            const { error } = await supabaseAdmin
                .from('feedback')
                .delete()
                .eq('id', id);

            if (error) throw error;

            logger.info(`Feedback ${id} deleted by Admin ${user?.id}`);
            return ResponseHandler.success(reply, { message: 'Feedback deleted successfully' });
        } catch (error: unknown) {
            logger.error(`Failed to delete feedback:`, error);
            return ResponseHandler.error(reply, 'Delete failed', 500);
        }
    });
};

export default feedbackRoutes;
