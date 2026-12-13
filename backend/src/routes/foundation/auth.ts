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
import {
  RegisterSchema,
  LoginSchema,
  LogoutRequestSchema,
  type LogoutRequest,
  REFRESH_BUSY_CODE,
  LOGOUT_BUSY_CODE,
  LOGOUT_ACCOUNT_MISMATCH_CODE,
} from '@compendiq/contracts';
import { query } from '../../core/db/postgres.js';
import { isDatabaseConnectionUnavailableError } from '../../core/db/database-connection-errors.js';
import { createRegistrationUser } from '../../core/services/account-bootstrap-service.js';
import {
  generateAccessToken,
  generateRefreshToken,
  rotateRefreshToken,
  RefreshSessionBusyError,
  RefreshTokenRejectedError,
  verifyToken,
  verifyRefreshToken,
  decodeRefreshToken,
  checkRefreshTokenJti,
  revokeToken,
  revokeAllUserTokens,
  cleanupExpiredTokens,
  type RefreshTokenPayload,
} from '../../core/plugins/auth.js';
import { logAuditEvent } from '../../core/services/audit-service.js';
import { logger } from '../../core/utils/logger.js';
import { getEffectiveRegistrationPolicy } from '../../core/services/registration-policy-service.js';
import { databaseUnavailableAnswers } from './database-unavailable.js';

const SALT_ROUNDS = 12;
const REFRESH_COOKIE = 'kb_refresh';
const REFRESH_MAX_AGE = 7 * 24 * 60 * 60; // 7 days in seconds
const LOGOUT_INCOMPLETE_MESSAGE = 'Sign-out did not complete. Please try again.';
// Fixed and account-free (#2179): it never says which account a credential names.
const LOGOUT_ACCOUNT_MISMATCH_MESSAGE = 'Sign-out refused: a presented credential belongs to another account.';
const LOGOUT_BODY_INVALID_MESSAGE = 'The sign-out body must be a JSON object.';

import { getRateLimits } from '../../core/services/rate-limit-service.js';

// Rate limit config for auth endpoints (dynamic via admin settings, default 5/min)
const AUTH_RATE_LIMIT = { config: { rateLimit: { max: async () => (await getRateLimits()).auth.max, timeWindow: '1 minute' } } };

export async function authRoutes(fastify: FastifyInstance) {
  const { databaseUnavailable, orDatabaseUnavailable } = databaseUnavailableAnswers(fastify);

  fastify.post('/register', AUTH_RATE_LIMIT, async (request, reply) => {
    const body = RegisterSchema.parse(request.body);

    // Issue #1051 — deployment-level self-registration gate. Enforced BEFORE
    // any password hashing so a disabled endpoint does no bcrypt work and
    // leaks no timing signal. Emitted as an explicit reply (NOT a thrown
    // httpError) so the global error handler's `safeErrorName` does not
    // rewrite the machine-readable `registration_disabled` code. Bootstrap
    // (no real admin yet) is always allowed regardless of the stored mode.
    // A connection failure of either policy read is an outage, never a
    // fallback "closed" (#2154): it answers the 503 before any bcrypt work.
    const { allowRegistration } = await orDatabaseUnavailable('registration policy', () =>
      getEffectiveRegistrationPolicy(undefined, { propagateConnectionErrors: true }));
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
      // A connection failure there (including one lost at COMMIT, when the
      // user may exist) is the same 503, never `registration_disabled`.
      const creation = await orDatabaseUnavailable('registration user insert', () => createRegistrationUser({
        username: body.username,
        passwordHash,
        email,
        displayName,
      }));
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
      const { token: refreshToken } = await orDatabaseUnavailable('registration refresh-token insert', () =>
        generateRefreshToken({
          sub: user.id,
          username: user.username,
          role: user.role,
        }));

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
      if (err instanceof RefreshTokenRejectedError) {
        logger.debug({ err }, 'Refresh token verification failed');
        throw fastify.httpErrors.unauthorized('Invalid refresh token');
      }
      // Not attributable to the presented token (#2154): a verifier or
      // configuration fault, or a database error other than a lost
      // connection. The global handler masks it as 500; no cookie is set or
      // cleared and nothing is revoked or compensated here.
      throw err;
    }
  });

  fastify.post('/logout', async (request, reply) => {
    // #2179: an optional JSON object body may name the account the sign-out
    // is for. Whether a body was supplied and what it is are read from the
    // request's framing and media type, never from the decoded value alone:
    // a JSON `""` and a multipart body (its parser attaches nothing) must not
    // look bodyless. Unbound: no body at all, a zero-byte text body (legacy),
    // or a JSON object without the field. Every other body is a 400 before
    // anything is done.
    const contentType = request.headers['content-type'];
    let logoutRequest: LogoutRequest;
    if (contentType === undefined) {
      const { 'content-length': contentLength, 'transfer-encoding': transferEncoding } = request.headers;
      if (transferEncoding !== undefined || (contentLength !== undefined && contentLength !== '0')) {
        throw fastify.httpErrors.badRequest(LOGOUT_BODY_INVALID_MESSAGE);
      }
      logoutRequest = {};
    } else {
      const mediaType = contentType.split(';')[0]!.trim().toLowerCase();
      if (mediaType === 'application/json') {
        logoutRequest = LogoutRequestSchema.parse(request.body);
      } else if (mediaType === 'text/plain' && request.body === '') {
        // The text parser yields the raw text, so '' is exactly zero bytes.
        logoutRequest = {};
      } else {
        throw fastify.httpErrors.badRequest(LOGOUT_BODY_INVALID_MESSAGE);
      }
    }
    const { expectedUserId } = logoutRequest;
    let userId: string | null = null;
    let presentedJti: string | null = null;
    // Sign-out is not confirmed: keep the cookie and answer the marked 503 so
    // the client keeps the session and offers a retry. For a deadline
    // (RefreshSessionBusyError) nothing was revoked; for a lost connection
    // (#2154) a revocation lost at COMMIT may have committed, and a later
    // refresh then answers 401 by the reuse rule.
    const logoutIncomplete = (err: unknown) => {
      if (err instanceof RefreshSessionBusyError) {
        logger.warn({ err, userId }, 'Logout revocation timed out; nothing was revoked');
      } else {
        logger.warn({ err, userId }, 'Logout lost its database connection; sign-out is not confirmed');
      }
      return Object.assign(fastify.httpErrors.serviceUnavailable(LOGOUT_INCOMPLETE_MESSAGE), {
        code: LOGOUT_BUSY_CODE,
      });
    };

    if (expectedUserId === undefined) {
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
          // A reused cookie whose family revocation timed out, or a lookup
          // (or its reuse-driven family revocation) without a connection.
          if (err instanceof RefreshSessionBusyError || isDatabaseConnectionUnavailableError(err)) {
            throw logoutIncomplete(err);
          }
          // RefreshTokenRejectedError: the cookie names nothing to revoke. Any
          // other fault keeps the legacy best effort and is treated the same.
        }
      }
    } else {
      // Bound request (#2179). `expectedUserId` is a precondition only: it
      // vetoes, it never names the subject. Each presented credential is
      // verified once, without database access, and the mismatch decision is
      // taken before the handler's first database call.
      let bearerSub: string | null = null;
      const authHeader = request.headers.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        try {
          const { sub } = await verifyToken(authHeader.slice(7));
          bearerSub = typeof sub === 'string' ? sub : null;
        } catch {
          // Not an accepted access token: it names nobody.
        }
      }

      let cookie: RefreshTokenPayload | null = null;
      const refreshTokenCookie = request.cookies[REFRESH_COOKIE];
      if (refreshTokenCookie) {
        try {
          cookie = await decodeRefreshToken(refreshTokenCookie);
        } catch (err) {
          // A rejected token names nobody. Any other decoder fault is a
          // server fault: masked 500, nothing revoked, audited or cleared.
          if (!(err instanceof RefreshTokenRejectedError)) throw err;
        }
      }

      // User ids are UUIDs: compare them without regard to letter case.
      const expected = expectedUserId.toLowerCase();
      if (
        (bearerSub !== null && bearerSub.toLowerCase() !== expected) ||
        (cookie !== null && cookie.sub.toLowerCase() !== expected)
      ) {
        // No revocation, JTI lookup, audit row or Set-Cookie; no user ids logged.
        logger.warn(
          { correlationId: request.correlationId },
          'Logout refused: a presented credential belongs to another account than the request names',
        );
        throw Object.assign(fastify.httpErrors.conflict(LOGOUT_ACCOUNT_MISMATCH_MESSAGE), {
          code: LOGOUT_ACCOUNT_MISMATCH_CODE,
        });
      }

      if (bearerSub !== null) {
        // The bearer's authority: all of its account, no reuse-specific path.
        userId = bearerSub;
      } else if (cookie !== null) {
        // The existing database rules, on the payload decoded above.
        try {
          await checkRefreshTokenJti(cookie);
          userId = cookie.sub;
          presentedJti = cookie.jti;
        } catch (err) {
          if (err instanceof RefreshSessionBusyError || isDatabaseConnectionUnavailableError(err)) {
            throw logoutIncomplete(err);
          }
          // RefreshTokenRejectedError (unknown JTI, or reuse after its own
          // family revocation): nothing more to revoke. Any other fault keeps
          // the legacy best effort, as for an unbound request.
        }
      }
      // Neither credential accepted: the request authorizes nothing; the
      // cookie is still cleared below (hygiene, not authority).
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
        if (err instanceof RefreshSessionBusyError || isDatabaseConnectionUnavailableError(err)) {
          throw logoutIncomplete(err);
        }
        // Best effort: at least revoke the verified cookie's JTI. Only a
        // connection failure of that step leaves sign-out unconfirmed; any
        // other fault keeps the legacy answer.
        if (presentedJti) {
          try {
            await revokeToken(presentedJti);
          } catch (secondaryErr) {
            if (isDatabaseConnectionUnavailableError(secondaryErr)) throw logoutIncomplete(secondaryErr);
          }
        }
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
