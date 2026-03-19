// =================================================================
// POSTHOG ANALYTICS SERVICE
// Replaces Mixpanel for unified analytics
// =================================================================

import { PostHog } from 'posthog-node';
import { logger } from '../utils/logger';

export interface PostHogConfig {
    apiKey: string;
    host?: string;
}

export type EventData = Record<string, unknown>;

export interface UserProfile extends Record<string, unknown> {
    $email?: string;
    $name?: string;
    $phone?: string;
}

class PostHogService {
    private static instance: PostHogService;
    private client: PostHog | null = null;
    private isInitialized = false;
    private isMock = false;

    private constructor() { }

    public static getInstance(): PostHogService {
        if (!PostHogService.instance) {
            PostHogService.instance = new PostHogService();
        }
        return PostHogService.instance;
    }

    public init(config?: PostHogConfig): void {
        if (this.isInitialized) {
            logger.warn('PostHog already initialized');
            return;
        }

        try {
            const apiKey = config?.apiKey || process.env.POSTHOG_API_KEY || '';
            const host = config?.host || process.env.POSTHOG_HOST || 'https://app.posthog.com';

            if (!apiKey || apiKey === 'your_posthog_api_key') {
                logger.warn('PostHog configuration missing, using mock implementation');
                this.isMock = true;
                this.isInitialized = true;
                return;
            }

            this.client = new PostHog(apiKey, { host });

            // Handle errors
            this.client.on('error', (err) => {
                logger.error('PostHog client error:', err);
            });

            this.isInitialized = true;
            logger.info('PostHog initialized successfully');
        } catch (error) {
            logger.error('Failed to initialize PostHog:', error);
            this.isMock = true;
            this.isInitialized = true;
        }
    }

    /**
     * Track an event
     */
    public track(event: string, properties: EventData, userId?: string): void {
        if (!this.isInitialized) {
            logger.warn('PostHog not initialized');
            return;
        }

        if (this.isMock) {
            logger.debug('Mock PostHog event tracked:', { event, userId, properties: Object.keys(properties) });
            return;
        }

        try {
            this.client?.capture({
                distinctId: userId || 'anonymous',
                event,
                properties
            });
        } catch (error) {
            logger.error('Failed to track PostHog event:', error);
        }
    }

    /**
     * Identify a user and set properties (equivalent to Mixpanel setUser)
     */
    public setUser(userId: string, profile: UserProfile): void {
        if (!this.isInitialized) return;

        if (this.isMock) {
            logger.debug('Mock PostHog user identified:', { userId, fields: Object.keys(profile) });
            return;
        }

        try {
            this.client?.identify({
                distinctId: userId,
                properties: profile
            });
        } catch (error) {
            logger.error('Failed to identify PostHog user:', error);
        }
    }

    /**
     * Increment user property (PostHog doesn't have direct increment in identify, 
     * but we can capture an event or use $set with calculated value if we had it.
     * For simplicity/compatibility, we'll just track an event for the increment)
     */
    public incrementUser(userId: string, property: string, value: number = 1): void {
        if (!this.isInitialized) return;

        // PostHog handles increments differently, usually via events or plugin processing.
        // We will track a specific event for this.
        this.track('User Property Incremented', { property, value }, userId);
    }

    /**
     * Track session start
     */
    public trackSessionStart(userId: string, sessionData: Record<string, unknown> = {}): void {
        this.track('Session Start', {
            ...sessionData,
            session_type: 'web'
        }, userId);
    }

    /**
     * Track session end
     */
    public trackSessionEnd(userId: string, sessionData: Record<string, unknown> = {}): void {
        this.track('Session End', sessionData, userId);
    }

    /**
     * Track content interaction
     */
    public trackContentInteraction(userId: string, contentId: string, contentType: string, action: string, details: Record<string, unknown> = {}): void {
        this.track('Content Interaction', {
            content_id: contentId,
            content_type: contentType,
            action,
            ...details
        }, userId);
    }

    /**
     * Track search activity
     */
    public trackSearch(userId: string, query: string, results: number, filters: Record<string, unknown> = {}): void {
        this.track('Search Performed', {
            query,
            results_count: results,
            ...filters
        }, userId);
    }

    /**
     * Track error events
     */
    public trackError(userId: string, error: Error, context: string, details: Record<string, unknown> = {}): void {
        this.track('Error Occurred', {
            error_message: error.message,
            error_name: error.name,
            context,
            ...details,
            severity: 'error'
        }, userId);
    }

    /**
     * Track performance metrics
     */
    public trackPerformance(userId: string, metric: string, value: number, unit: string = 'ms', context: string = ''): void {
        this.track('Performance Metric', {
            metric,
            value,
            unit,
            context
        }, userId);
    }

    /**
     * Shutdown client
     */
    public async shutdown(): Promise<void> {
        if (this.client) {
            await this.client.shutdown();
        }
    }

    /**
     * Get service status
     */
    public getStatus(): Record<string, unknown> {
        return {
            initialized: this.isInitialized,
            isMock: this.isMock,
            configured: !this.isMock
        };
    }
}

export const posthogService = PostHogService.getInstance();
export default posthogService;
