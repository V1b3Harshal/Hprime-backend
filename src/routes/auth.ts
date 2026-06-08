import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getSupabase, getSupabaseServiceClient } from '../config/supabase';
import { ResponseHandler } from '../utils/responseHandler';
import { logger } from '../utils/logger';
import userRateLimitService from '../services/userRateLimitService';
import { loginSessionService } from '../services/loginSessionService';
import { verifyTurnstile } from '../utils/turnstile';

const authRoutes: FastifyPluginAsync = async (fastify) => {
  const supabase = getSupabase();

  // Register Schema
  const registerSchema = {
    body: z.object({
      email: z.string().email().transform(str => str.toLowerCase()),
      password: z.string().min(6),
      displayName: z.string().min(2).optional(),
      turnstileToken: z.string().optional()
    })
  };

  // Login Endpoint
  fastify.post('/login', async (request, reply) => {
    if (!supabase) {
      return ResponseHandler.error(reply, 'Auth service unavailable', 503, 'SERVICE_UNAVAILABLE');
    }

    // Strict Rate Limiting (5 requests per minute)
    const ip = request.ip;
    const { success, reset } = await userRateLimitService.checkLimit(ip, 5, '1 m', 'auth_login');

    if (!success) {
      logger.warn(`Login rate limit exceeded for IP ${ip}`);
      // Return 429 with Retry-After header
      const retryAfter = Math.ceil((reset - Date.now()) / 1000);
      reply.header('Retry-After', retryAfter);
      return ResponseHandler.error(reply, 'Too many login attempts. Please wait a moment.', 429, 'TOO_MANY_REQUESTS');
    }

    try {
      const { email, password, turnstileToken } = z.object({
        email: z.string().email().transform(str => str.toLowerCase()),
        password: z.string().min(1),
        turnstileToken: z.string().optional()
      }).parse(request.body);

      // Verify Turnstile Token
      const isValidToken = await verifyTurnstile(turnstileToken, request.headers.origin);
      if (!isValidToken && process.env.CF_TURNSTILE_SECRET_KEY) {
        logger.warn(`Turnstile check failed for login: ${email}`);
        return ResponseHandler.error(reply, "Security verification failed. Please try again.", 403, "CAPTCHA_FAILED");
      }

      // 1. User Existence & Ban Check
      let userProfile = null;
      try {
        const { data: profile } = await getSupabaseServiceClient()
          .from('user_profiles')
          .select('user_id, banned, ban_reason, display_name')
          .eq('email', email)
          .maybeSingle();

        userProfile = profile;

        if (!profile) {
          return ResponseHandler.error(reply, 'Account does not exist. Please sign up first.', 404, 'NOT_FOUND');
        }

        if (profile.banned) {
          // Track banned login attempts for cooldown (3 per hour for banned accounts)
          const banAttemptKey = `banned_attempt:${email.toLowerCase()}`;
          const { success: canAttempt } = await userRateLimitService.checkLimit(
            banAttemptKey, 3, '1 h', 'banned_login'
          );

          if (!canAttempt) {
            logger.warn(`Banned user ${email} exceeded login attempts - cooldown active`);
            return ResponseHandler.error(
              reply,
              'Too many attempts. Please wait 15 minutes before trying again.',
              429,
              'BANNED_COOLDOWN'
            );
          }

          logger.warn(`Banned user attempted login: ${email}`);
          return ResponseHandler.error(
            reply,
            profile.ban_reason || 'Your account has been banned. Contact support for assistance.',
            403,
            'ACCOUNT_BANNED'
          );
        }
      } catch (adminError) {
        logger.warn('Admin check failed during login:', adminError);
      }

      // 2. Attempt Login
      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password
      });

      if (error) {
        logger.warn(`Login failed for ${email}: ${error.message}`);
        return ResponseHandler.error(reply, error.message, error.status || 401, 'AUTH_ERROR');
      }

      // 3. STRICT VERIFICATION CHECK
      if (!data.user?.email_confirmed_at) {
        logger.warn(`Login blocked for unverified email: ${email}`);
        return ResponseHandler.error(reply, "Email not confirmed. Please check your inbox.", 401, 'EMAIL_NOT_VERIFIED');
      }

      // Check if profile needs onboarding (no display_name set)
      const needsOnboarding = !userProfile?.display_name || userProfile.display_name === email.split('@')[0];

      return ResponseHandler.success(reply, {
        ...data,
        needsOnboarding
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return ResponseHandler.error(reply, 'Validation error', 400, 'VALIDATION_ERROR', error.issues);
      }

      logger.error('Login error:', error);
      return ResponseHandler.error(reply, 'Login failed', 500, 'INTERNAL_ERROR');
    }
  });

  // Register Endpoint
  fastify.post('/register', async (request, reply) => {
    if (!supabase) {
      return ResponseHandler.error(reply, 'Auth service unavailable', 503, 'SERVICE_UNAVAILABLE');
    }

    // Strict Rate Limiting (3 requests per hour)
    const ip = request.ip;
    const { success, reset } = await userRateLimitService.checkLimit(ip, 3, '1 h', 'auth_register');

    if (!success) {
      logger.warn(`Registration rate limit exceeded for IP ${ip}`);
      const retryAfter = Math.ceil((reset - Date.now()) / 1000);
      reply.header('Retry-After', retryAfter);
      return ResponseHandler.error(reply, 'Too many signup attempts. Please try again later.', 429, 'TOO_MANY_REQUESTS');
    }

    const { email, password, displayName, turnstileToken } = registerSchema.body.parse(request.body);

    // Verify Turnstile Token
    const isValidToken = await verifyTurnstile(turnstileToken, request.headers.origin);
    if (!isValidToken && process.env.CF_TURNSTILE_SECRET_KEY) {
      logger.warn(`Turnstile check failed for register: ${email}`);
      return ResponseHandler.error(reply, "Security verification failed. Please try again.", 403, "CAPTCHA_FAILED");
    }

    logger.info(`Attempting registration for email: ${email}`);

    try {
      // 1. Check if user already exists
      try {
        const { data: profile } = await getSupabaseServiceClient()
          .from('user_profiles')
          .select('user_id')
          .eq('email', email)
          .maybeSingle();

        const userExists = !!profile;

        if (userExists) {
            return ResponseHandler.error(reply, 'Account already exists. Please sign in instead.', 409, 'USER_ALREADY_EXISTS');
        }
      } catch (adminError) {
        logger.warn('Admin check failed during registration:', adminError);
        // Continue if admin check fails
      }

      // 2. Proceed with Signup
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          data: {
            display_name: displayName
          },
          emailRedirectTo: `${process.env.FRONTEND_URL || 'http://localhost:3002'}/auth/confirm`
        }
      });

      if (error) {
        logger.warn(`Registration failed for ${email}: ${error.message}`);
        return ResponseHandler.error(reply, error.message, error.status || 400, 'AUTH_ERROR');
      }

      // Create user_profiles record for the new user
      if (data.user) {
        try {
          const { error: insertError } = await getSupabaseServiceClient().from('user_profiles').insert({
            user_id: data.user.id,
            email: email, // Store email for admin panel
            display_name: displayName || null, // null triggers onboarding
            preferences: {},
            watch_preferences: {},
            banned: false
          });
          if (insertError) {
              logger.warn(`Supabase insert error for user_profile ${data.user.id}:`, insertError);
          } else {
              logger.info(`Created user_profile for ${data.user.id}`);
              
              // Trigger Admin Notification
              try {
                await getSupabaseServiceClient().from('admin_notifications').insert({
                    type: 'signup',
                    title: 'New User Signup',
                    message: `${email} has just registered.`,
                    link: '/users'
                });
              } catch (notifyError) {
                  logger.error('Failed to create admin notification for signup', notifyError);
              }
          }
        } catch (profileError) {
          logger.warn(`Failed to create user_profile for ${data.user.id}:`, profileError);
          // Don't fail registration if profile creation fails
        }
      }

      logger.info(`Registration successful for ${email}. Id: ${data.user?.id}`);
      return ResponseHandler.success(reply, data);

    } catch (error) {
      if (error instanceof z.ZodError) {
        return ResponseHandler.error(reply, 'Validation error', 400, 'VALIDATION_ERROR', error.issues);
      }
      logger.error('Registration error:', error);
      return ResponseHandler.error(reply, 'Registration failed', 500, 'INTERNAL_ERROR');
    }
  });

  // Forgot Password Endpoint
  fastify.post('/forgot-password', async (request, reply) => {
    if (!supabase) {
      return ResponseHandler.error(reply, 'Auth service unavailable', 503, 'SERVICE_UNAVAILABLE');
    }

    // 1. Strict Rate Limiting (3 requests per hour)
    const ip = request.ip;
    const { success, reset } = await userRateLimitService.checkLimit(ip, 3, '1 h', 'auth_reset');

    if (!success) {
      logger.warn(`Password reset rate limit exceeded for IP ${ip}`);
      const retryAfter = Math.ceil((reset - Date.now()) / 1000);
      reply.header('Retry-After', retryAfter);
      return ResponseHandler.error(reply, 'Too many reset attempts. Please try again later.', 429, 'TOO_MANY_REQUESTS');
    }

    // 2. Validate Email
    const { email, turnstileToken } = z.object({ email: z.string().email().transform(str => str.toLowerCase()), turnstileToken: z.string().optional() }).parse(request.body);

    // Verify Turnstile Token
    const isValidToken = await verifyTurnstile(turnstileToken, request.headers.origin);
    if (!isValidToken && process.env.CF_TURNSTILE_SECRET_KEY) {
      logger.warn(`Turnstile check failed for forgot password: ${email}`);
      return ResponseHandler.error(reply, "Security verification failed. Please try again.", 403, "CAPTCHA_FAILED");
    }

    try {
      // 3. User Existence Check (Saves credits) & 14-day Cooldown Verification
      let foundUserId: string | null = null;
      let authUserMetadata: Record<string, any> | null = null;

      try {
        // Query user limits securely using service key to bypass RLS
        const { data: profile } = await getSupabaseServiceClient()
          .from('user_profiles')
          .select('user_id, banned')
          .eq('email', email)
          .maybeSingle();

        if (!profile) {
          // Explicitly return 404 to Frontend so it shows "User not found"
          return ResponseHandler.error(reply, 'No account found with this email.', 404, 'NOT_FOUND');
        }

        // CHECK IF USER IS BANNED - block password reset
        if (profile.banned) {
          logger.warn(`Banned user attempted password reset: ${email}`);
          return ResponseHandler.error(
            reply,
            'This account has been banned. Contact support for assistance.',
            403,
            'ACCOUNT_BANNED'
          );
        }

        foundUserId = profile.user_id;

        // Secure 14-day Cooldown Check
        const { data: authUser } = await getSupabaseServiceClient()
          .auth.admin.getUserById(profile.user_id);
        
        if (authUser?.user) {
          authUserMetadata = authUser.user.user_metadata;
          if (authUserMetadata?.last_password_reset_at) {
            const lastReset = authUserMetadata.last_password_reset_at;
            const fourteenDays = 14 * 24 * 60 * 60 * 1000;
            const timePassed = Date.now() - lastReset;
            if (timePassed < fourteenDays) {
              const daysLeft = Math.ceil((fourteenDays - timePassed) / (24 * 60 * 60 * 1000));
              return ResponseHandler.error(
                reply,
                `For security, you can only reset your password once every 14 days. Please try again in ${daysLeft} days.`,
                400,
                'RESET_COOLDOWN'
              );
            }
          }
        }

      } catch (adminError) {
        logger.warn('Admin check failed, falling back to blind send:', adminError);
        // If it's a structural/database error, propagate or handle safely
        if (adminError && (adminError as any).statusCode) {
          return; // Let Fastify return the reply
        }
      }

      // 4. Send Reset Email
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: `${process.env.FRONTEND_URL || 'http://localhost:3002'}/auth/update-password`,
      });

      if (error) {
        if (error.status === 429) {
          return ResponseHandler.error(reply, 'Too many requests. Please wait.', 429, 'TOO_MANY_REQUESTS');
        }
        throw error;
      }

      // 5. Update user metadata securely on success
      if (foundUserId) {
        try {
          await getSupabaseServiceClient().auth.admin.updateUserById(foundUserId, {
            user_metadata: {
              ...(authUserMetadata || {}),
              last_password_reset_at: Date.now()
            }
          });
        } catch (metaErr) {
          logger.warn('Failed to update secure reset metadata:', metaErr);
        }
      }

      return ResponseHandler.success(reply, { message: 'Password reset email sent' });

    } catch (error) {
      if (error instanceof z.ZodError) {
        return ResponseHandler.error(reply, 'Invalid email format', 400, 'VALIDATION_ERROR');
      }
      logger.error('Forgot password error:', error);
      return ResponseHandler.error(reply, 'Failed to send reset email', 500, 'INTERNAL_ERROR');
    }
  });

  // Logout Endpoint
  fastify.post('/logout', async (request, reply) => {
    try {
      const authHeader = request.headers.authorization;
      if (!authHeader) {
        return ResponseHandler.success(reply, { message: 'Logged out (No session)' });
      }

      const token = authHeader.replace('Bearer ', '');

      if (!supabase) {
        return ResponseHandler.error(reply, 'Auth service unavailable', 503, 'SERVICE_UNAVAILABLE');
      }

      const { data: { user }, error } = await supabase.auth.getUser(token);

      if (error || !user) {
        // Token invalid or expired, just return success as we are logging out anyway
        return ResponseHandler.success(reply, { message: 'Logged out' });
      }

      // Revoke the session in our tracking table
      // Since we enforce strict single session, revoking all for this user is effectively the correct action
      // for a clean logout.
      await loginSessionService.revokeAllSessions(user.id);

      logger.info(`User ${user.email} logged out via API (Offline/Explicit)`);

      return ResponseHandler.success(reply, { message: 'Logged out successfully' });

    } catch (error) {
      logger.error('Logout error:', error);
      // Always succeed to client to ensure local cleanup proceeds
      return ResponseHandler.success(reply, { message: 'Logged out' });
    }
  });
};

export default authRoutes;