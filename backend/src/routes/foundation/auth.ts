import { FastifyInstance, FastifyRequest } from 'fastify';

function isCookieSecure(request: FastifyRequest): boolean {
  if (process.env.COOKIE_SECURE !== undefined) {
    return process.env.COOKIE_SECURE === 'true';
  }
  const proto = request.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0]?.trim() === 'https';
  }
  return process.env.NODE_ENV === 'production' && request.protocol === 'https';
}
import bcrypt from 'bcrypt';
import { RegisterSchema, LoginSchema, REFRESH_BUSY_CODE, LOGOUT_BUSY_CODE } from '@compendiq/contracts';
import { query } from '../../core/db/postgres.js';
import { isDatabaseConnectionUnavailableError } from '../../core/db/database-connection-errors.js';
import { createRegistrationUser } from '../../core/services/account-bootstrap-service.js';
import {
  generateAccessToken,
  generateRefreshToken,
  rotateRefreshToken,
  RefreshSessionBusyError,
  verifyRefreshToken,
  revokeToken,
  revokeAllUserTokens,
  cleanupExpiredTokens,
} from '../../core/plugins/auth.js';
import { logAuditEvent } from '../../core/services/audit-service.js';
import { logger } from '../../core/utils/logger.js';
import { getEffectiveRegistrationPolicy } from '../../core/services/registration-policy-service.js';

const SALT_ROUNDS = 12;
const REFRESH_COOKIE = 'kb_refresh';
const REFRESH_MAX_AGE = 7 * 24 * 60 * 60; // 7 days in seconds
// The whole public explanation of a database connection failure (#2013). The
// global error handler sends a 503's message as it is, so the driver's text
// (host, port, SQLSTATE) must never be put there.
const DATABASE_UNAVAILABLE_MESSAGE = 'Service temporarily unavailable';

import { getRateLimits } from '../../core/services/rate-limit-service.js';

// Rate limit config for auth endpoints (dynamic via admin settings, default 5/min)
const AUTH_RATE_LIMIT = { config: { rateLimit: { max: async () => (await getRateLimits()).auth.max, timeWindow: '1 minute' } } };

export async function authRoutes(fastify: FastifyInstance) {
  /** The unmarked 503 for a route whose own database call got or kept no connection (#2013). */
  const databaseUnavailable = (err: unknown, operation: string) => {
    logger.warn({ err, operation }, 'Database connection unavailable');
    return fastify.httpErrors.serviceUnavailable(DATABASE_UNAVAILABLE_MESSAGE);
  };

  /** Runs one database call of a route; only a connection-class failure changes into that 503. */
  const orDatabaseUnavailable = async <T>(operation: string, call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (err) {
      throw isDatabaseConnectionUnavailableError(err) ? databaseUnavailable(err, operation) : err;
    }
  };

  fastify.post('/register', AUTH_RATE_LIMIT, async (request, reply) => {
    const body = RegisterSchema.parse(request.body);

    // Issue #1051 — deployment-level self-registration gate. Enforced BEFORE
    // any password hashing so a disabled endpoint does no bcrypt work and
    // leaks no timing signal. Emitted as an explicit reply (NOT a thrown
    // httpError) so the global error handler's `safeErrorName` does not
    // rewrite the machine-readable `registration_disabled` code. Bootstrap
    // (no real admin yet) is always allowed regardless of the stored mode.
    const { allowRegistration } = await getEffectiveRegistrationPolicy();
    if (!allowRegistration) {
      logger.warn({ username: body.username }, 'Registration blocked (registration_disabled)');
      return reply.code(403).send({
        error: 'registration_disabled',
        message: 'Public registration is disabled',
        statusCode: 403,
      });
    }

    const email = body.email?.trim().toLowerCase() ?? null;
    const displayName = body.displayName?.trim() ?? null;

    const passwordHash = await bcrypt.hash(body.password, SALT_ROUNDS);

    try {
      // The preflight above preserves the no-bcrypt fast path for a normally
      // closed deployment. The definitive policy check and role assignment
      // happen under the shared registration/setup bootstrap lock so a
      // concurrent setup request cannot create a second first administrator.
      const creation = await createRegistrationUser({
        username: body.username,
        passwordHash,
        email,
        displayName,
      });
      if (creation.kind === 'registration_disabled') {
        logger.warn({ username: body.username }, 'Registration blocked after concurrent bootstrap');
        return reply.code(403).send({
          error: 'registration_disabled',
          message: 'Public registration is disabled',
          statusCode: 403,
        });
      }
      const { user } = creation;
      const accessToken = await generateAccessToken({
        sub: user.id,
        username: user.username,
        role: user.role,
      });
      const { token: refreshToken } = await generateRefreshToken({
        sub: user.id,
        username: user.username,
        role: user.role,
      });

      await logAuditEvent(user.id, 'REGISTER', 'user', user.id, { username: user.username }, request);

      reply
        .setCookie(REFRESH_COOKIE, refreshToken, {
          httpOnly: true,
          secure: isCookieSecure(request),
          sameSite: 'lax',
          path: '/api/auth',
          maxAge: REFRESH_MAX_AGE,
        })
        .status(201)
        .send({
          accessToken,
          user: {
            id: user.id,
            username: user.username,
            role: user.role,
            email: user.email,
            displayName: user.display_name,
          },
        });
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as { code: string }).code === '23505') {
        const detail = (err as { detail?: string }).detail ?? '';
        if (detail.includes('email')) {
          throw fastify.httpErrors.conflict('Email already in use');
        }
        throw fastify.httpErrors.conflict('Username already taken');
      }
      throw err;
    }
  });

  // Issue #1051 — public policy probe the SPA reads on the login screen to
  // decide whether to render the self-service signup toggle. Deliberately
  // exposes only the boolean (never the raw mode nor whether an admin exists).
  // Public (no `authenticate` hook — it lives under the public /api/auth/*
  // surface) and lightly rate-limited.
  fastify.get(
    '/registration-policy',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async () => {
      const { allowRegistration } = await getEffectiveRegistrationPolicy();
      return { allowRegistration };
    },
  );

  fastify.post('/login', AUTH_RATE_LIMIT, async (request, reply) => {
    const body = LoginSchema.parse(request.body);

    const result = await orDatabaseUnavailable('login user lookup', () => query<{
      id: string;
      username: string;
      password_hash: string;
      role: string;
      email: string | null;
      display_name: string | null;
      deactivated_at: Date | null;
    }>(
      'SELECT id, username, password_hash, role, email, display_name, deactivated_at FROM users WHERE username = $1',
      [body.username],
    ));

    if (result.rows.length === 0) {
      await logAuditEvent(null, 'LOGIN_FAILED', 'user', undefined, { auth_method: 'local', username: body.username, reason: 'user_not_found' }, request);
      throw fastify.httpErrors.unauthorized('Invalid username or password');
    }

    const user = result.rows[0]!;
    const valid = await bcrypt.compare(body.password, user.password_hash);
    if (!valid) {
      await logAuditEvent(user.id, 'LOGIN_FAILED', 'user', user.id, { auth_method: 'local', reason: 'invalid_password' }, request);
      throw fastify.httpErrors.unauthorized('Invalid username or password');
    }

    // Deactivated users are rejected (#304). The response message stays
    // generic to avoid account-enumeration via the error string.
    if (user.deactivated_at) {
      await logAuditEvent(
        user.id,
        'LOGIN_FAILED',
        'user',
        user.id,
        { auth_method: 'local', reason: 'deactivated' },
        request,
      );
      throw fastify.httpErrors.unauthorized('Account is deactivated — contact an administrator');
    }

    const accessToken = await generateAccessToken({
      sub: user.id,
      username: user.username,
      role: user.role as 'user' | 'admin',
    });
    const { token: refreshToken } = await orDatabaseUnavailable('login refresh-token insert', () =>
      generateRefreshToken({
        sub: user.id,
        username: user.username,
        role: user.role as 'user' | 'admin',
      }));

    // Stamp last_login_at (#307 P0a). Fire-and-forget — audit emission
    // + session creation must not be blocked on this write. Wrapped in an
    // IIFE + try/catch so unit-test mocks that return undefined here don't
    // surface `Cannot read properties of undefined (reading 'catch')`.
    (async () => {
      try {
        await query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [user.id]);
      } catch (err) {
        logger.warn({ err, userId: user.id }, 'Failed to update users.last_login_at');
      }
    })();

    await logAuditEvent(
      user.id,
      'LOGIN',
      'user',
      user.id,
      { auth_method: 'local' },
      request,
    );
    await logAuditEvent(
      user.id,
      'SESSION_CREATED',
      'user',
      user.id,
      { auth_method: 'local' },
      request,
    );

    reply
      .setCookie(REFRESH_COOKIE, refreshToken, {
        httpOnly: true,
        secure: isCookieSecure(request),
        sameSite: 'lax',
        path: '/api/auth',
        maxAge: REFRESH_MAX_AGE,
      })
      .send({
        accessToken,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          email: user.email,
          displayName: user.display_name,
        },
      });
  });

  fastify.post('/refresh', async (request, reply) => {
    const refreshTokenCookie = request.cookies[REFRESH_COOKIE];
    if (!refreshTokenCookie) {
      throw fastify.httpErrors.unauthorized('No refresh token');
    }

    try {
      // Claims the presented JTI and inserts its successor in one
      // transaction under the user's row lock; replay or a concurrent loser
      // revokes the whole family (reuse policy). Deactivated / missing users
      // are rejected under the same lock (PR #311 Finding #3).
      const rotated = await rotateRefreshToken(refreshTokenCookie);

      await logAuditEvent(rotated.user.id, 'TOKEN_REFRESH', 'user', rotated.user.id, {}, request);

      reply
        .setCookie(REFRESH_COOKIE, rotated.refreshToken, {
          httpOnly: true,
          secure: isCookieSecure(request),
          sameSite: 'lax',
          path: '/api/auth',
          maxAge: REFRESH_MAX_AGE,
        })
        .send({
          accessToken: rotated.accessToken,
          user: rotated.user,
        });
    } catch (err) {
      if (err instanceof RefreshSessionBusyError) {
        // Rolled back before anything committed: the cookie is still valid,
        // and the code tells the client this 503 is safe to retry.
        logger.warn({ err }, 'Refresh token rotation timed out');
        throw Object.assign(fastify.httpErrors.serviceUnavailable('Refresh temporarily unavailable'), {
          code: REFRESH_BUSY_CODE,
        });
      }
      if (isDatabaseConnectionUnavailableError(err)) {
        // The rotation got no connection or lost it. Unmarked on purpose:
        // `refresh_busy` promises a rollback, and a connection lost at COMMIT
        // may have committed the rotation or a revocation. No cookie is set,
        // nothing is retried and nothing is revoked here; the client keeps
        // its session and does not present the cookie again in this document.
        throw databaseUnavailable(err, 'refresh rotation');
      }
      logger.debug({ err }, 'Refresh token verification failed');
      throw fastify.httpErrors.unauthorized('Invalid refresh token');
    }
  });

  fastify.post('/logout', async (request, reply) => {
    let userId: string | null = null;
    let presentedJti: string | null = null;
    // RefreshSessionBusyError means neither the locked revocation nor its
    // bounded fallback ran: nothing was revoked. Report that instead of a
    // logout, keep the cookie, and let the client retry.
    const logoutIncomplete = (err: RefreshSessionBusyError) => {
      logger.warn({ err, userId }, 'Logout revocation timed out; nothing was revoked');
      return Object.assign(fastify.httpErrors.serviceUnavailable('Sign-out did not complete. Please try again.'), {
        code: LOGOUT_BUSY_CODE,
      });
    };

    // Try to extract user ID from Bearer token first
    try {
      const authHeader = request.headers.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        const { verifyToken } = await import('../../core/plugins/auth.js');
        const payload = await verifyToken(authHeader.slice(7));
        userId = payload.sub;
      }
    } catch {
      // Access token expired or invalid — fall through to refresh cookie
    }

    // Fallback: extract user ID from the refresh token cookie (handles expired access tokens)
    if (!userId) {
      try {
        const refreshTokenCookie = request.cookies[REFRESH_COOKIE];
        if (refreshTokenCookie) {
          const payload = await verifyRefreshToken(refreshTokenCookie);
          userId = payload.sub;
          presentedJti = payload.jti;
        }
      } catch (err) {
        // A reused cookie whose family revocation timed out.
        if (err instanceof RefreshSessionBusyError) throw logoutIncomplete(err);
        // Refresh token also invalid — nothing to revoke
      }
    }

    // Revoke all tokens for the identified user (this includes the presented JTI)
    if (userId) {
      try {
        await revokeAllUserTokens(userId);
        await logAuditEvent(userId, 'LOGOUT', 'user', userId, {}, request);
        await logAuditEvent(
          userId,
          'SESSION_REVOKED',
          'user',
          userId,
          { reason: 'logout' },
          request,
        );
      } catch (err) {
        if (err instanceof RefreshSessionBusyError) throw logoutIncomplete(err);
        // Best effort: at least revoke the verified cookie's JTI.
        if (presentedJti) await revokeToken(presentedJti).catch(() => {});
      }
    }

    reply
      .clearCookie(REFRESH_COOKIE, { path: '/api/auth' })
      .send({ message: 'Logged out' });
  });

  // Cleanup job endpoint for expired tokens (admin only)
  fastify.post('/cleanup-tokens', {
    preHandler: fastify.requireAdmin,
  }, async () => {
    const deleted = await cleanupExpiredTokens();
    return { message: `Cleaned up ${deleted} expired tokens` };
  });
}
