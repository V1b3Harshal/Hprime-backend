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
      email: z.email(),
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
        email: z.email(),
        password: z.string().min(1),
        turnstileToken: z.string().optional()
      }).parse(request.body);

      // Verify Turnstile Token
      const isValidToken = await verifyTurnstile(turnstileToken);
      if (!isValidToken && process.env.CF_TURNSTILE_SECRET_KEY) {
        logger.warn(`Turnstile check failed for login: ${email}`);
        return ResponseHandler.error(reply, "Security verification failed. Please try again.", 403, "CAPTCHA_FAILED");
      }

      // 1. User Existence Check (Distinguish 404 vs 401)
      try {
        const adminClient = getSupabaseServiceClient();
        const { data: { users }, error: listError } = await adminClient.auth.admin.listUsers();

        if (listError) {
          logger.warn('Error listing users for login check:', listError);
        }

        const userExists = users.some(u => u.email?.toLowerCase() === email.toLowerCase());

        if (!userExists) {
          return ResponseHandler.error(reply, 'Account does not exist. Please sign up first.', 404, 'NOT_FOUND');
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

      // 3. STRICT SINGLE SESSION (Auto-Kick)
      // User requested "Instant" behavior without asking permission.
      // We revoke ALL existing sessions for this user before issuing the new one.
      // This ensures "Last Login Wins".
      const activeSessions = await loginSessionService.getActiveSessions(data.user.id);
      if (activeSessions.length > 0) {
        await loginSessionService.revokeAllSessions(data.user.id);
        logger.info(`Auto-revoked ${activeSessions.length} sessions for user ${data.user.id} (Last Login Wins)`);
      }

      // STRICT VERIFICATION CHECK
      if (!data.user?.email_confirmed_at) {
        logger.warn(`Login blocked for unverified email: ${email}`);
        return ResponseHandler.error(reply, "Email not confirmed. Please check your inbox.", 401, 'EMAIL_NOT_VERIFIED');
      }

      // CHECK IF USER IS BANNED
      const { data: profile } = await supabase
        .from('user_profiles')
        .select('banned, ban_reason, display_name')
        .eq('user_id', data.user.id)
        .single();

      if (profile?.banned) {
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
        // Sign out to clear any session
        await supabase.auth.signOut();
        if (profile.banned) {
          return ResponseHandler.error(
            reply,
            profile.ban_reason || 'Your account has been banned. Contact support for assistance.',
            403,
            'ACCOUNT_BANNED'
          );
        }
      }

      // Check if profile needs onboarding (no display_name set)
      const needsOnboarding = !profile?.display_name || profile.display_name === email.split('@')[0];

      // Ensure session tracking is explicitly called with fingerprint right after login if needed
      // (Auth middleware normally handles this, but since login responds with token immediately,
      // subsequent requests use standard auth middleware. If we want immediate fingerprint linking without 
      // waiting for the next request, we can fire a background track now if we had the resulting session ID
      // but Supabase signIn doesn't easily expose the raw session ID here until the user makes an authenticated request.)
      // It's covered by the middleware on their first protected API call.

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
    const isValidToken = await verifyTurnstile(turnstileToken);
    if (!isValidToken && process.env.CF_TURNSTILE_SECRET_KEY) {
      logger.warn(`Turnstile check failed for register: ${email}`);
      return ResponseHandler.error(reply, "Security verification failed. Please try again.", 403, "CAPTCHA_FAILED");
    }

    logger.info(`Attempting registration for email: ${email}`);

    try {
      // 1. Check if user already exists
      try {
        const adminClient = getSupabaseServiceClient();
        const { data: { users }, error: listError } = await adminClient.auth.admin.listUsers();

        if (listError) {
          logger.warn('Error listing users for registration check:', listError);
        } else {
          const userExists = users.some(u => u.email?.toLowerCase() === email.toLowerCase());

          if (userExists) {
            return ResponseHandler.error(reply, 'Account already exists. Please sign in instead.', 409, 'USER_ALREADY_EXISTS');
          }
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
          await supabase.from('user_profiles').insert({
            user_id: data.user.id,
            email: email, // Store email for admin panel
            display_name: displayName || null, // null triggers onboarding
            preferences: {},
            watch_preferences: {},
            banned: false
          });
          logger.info(`Created user_profile for ${data.user.id}`);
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
    const { email, turnstileToken } = z.object({ email: z.email(), turnstileToken: z.string().optional() }).parse(request.body);

    // Verify Turnstile Token
    const isValidToken = await verifyTurnstile(turnstileToken);
    if (!isValidToken && process.env.CF_TURNSTILE_SECRET_KEY) {
      logger.warn(`Turnstile check failed for forgot password: ${email}`);
      return ResponseHandler.error(reply, "Security verification failed. Please try again.", 403, "CAPTCHA_FAILED");
    }

    try {
      // 3. User Existence Check (Saves credits)
      try {
        const adminClient = getSupabaseServiceClient();
        // listing users by email to check existence
        // Note: listUsers isn't always efficient but for single email check it's okay for low volume
        const { data: { users }, error: listError } = await adminClient.auth.admin.listUsers();

        if (listError) {
          logger.warn('Error listing users for existence check:', listError);
          // We continue to allow blind send or fail? 
          // If we can't check, we should probably fail safe or allow. 
          // Let's treat it as "can't verify" -> "not found" or just continue? 
          // For credit saving, if we error, we assume it failed.
        }

        // Filter manually since listUsers search can be fuzzy or unimplemented depending on version
        const foundUser = users.find(u => u.email?.toLowerCase() === email.toLowerCase());

        if (!foundUser) {
          // Explicitly return 404 to Frontend so it shows "User not found"
          // This sacrifices enumeration privacy for credit saving/UX as requested
          return ResponseHandler.error(reply, 'No account found with this email.', 404, 'NOT_FOUND');
        }

        // CHECK IF USER IS BANNED - block password reset
        const { data: profile } = await supabase
          .from('user_profiles')
          .select('banned')
          .eq('user_id', foundUser.id)
          .single();

        if (profile?.banned) {
          logger.warn(`Banned user attempted password reset: ${email}`);
          return ResponseHandler.error(
            reply,
            'This account has been banned. Contact support for assistance.',
            403,
            'ACCOUNT_BANNED'
          );
        }

      } catch (adminError) {
        logger.warn('Admin check failed, falling back to blind send:', adminError);
        // If admin check fails (e.g. key missing), proceed to try sending anyway to be safe?
        // No, if key missing, we likely can't verify. Let's error safe.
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