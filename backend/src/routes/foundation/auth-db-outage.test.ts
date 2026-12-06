import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import * as jose from 'jose';
import bcrypt from 'bcrypt';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import {
  AI_POLICY_CLIENT_PROTOCOL_HEADER,
  AI_POLICY_CLIENT_PROTOCOL_VERSION,
} from '@compendiq/contracts';
import { buildApp } from '../../app.js';
import {
  setupTestDb,
  truncateAllTables,
  teardownTestDb,
  isDbAvailable,
  waitForDatabaseCondition,
} from '../../test-db-helper.js';
import { closePool, getPool } from '../../core/db/postgres.js';
import { isDatabaseConnectionUnavailableError } from '../../core/db/database-connection-errors.js';
import { generateAccessToken, generateRefreshToken } from '../../core/plugins/auth.js';
import { withPostgresWireFault } from '../../test-pg-wire-fault.js';

/**
 * #2013: a refresh or login that cannot get, or loses, its database
 * connection answers an unmarked 503 instead of 401 (refresh) or 500 (login).
 * #2154: the same for register, setup-admin and setup-status; logout answers
 * the marked `logout_busy` 503 and keeps the cookie; the bootstrap
 * transaction survives a connection lost on its checked-out client; refresh
 * answers 401 only for outcomes attributable to the presented token.
 *
 * The route cases run through the production app (`buildApp()`: production
 * error serializer, rate-limit plugin and legacy-client guard) against real
 * PostgreSQL. Every fault is produced by the real driver: the app's own pool
 * is re-pointed (closed port, a role at its connection limit, a role without
 * privileges, a wire proxy that cuts the connection or drops an
 * acknowledgment), a real backend is terminated, or a real trigger raises.
 * No query result is fabricated. The last group does not go through the app:
 * it checks the driver's own error messages.
 */

const dbAvailable = await isDbAvailable();

/** The route's whole 503 body: no `code`, no driver text. */
const UNAVAILABLE = {
  status: 503,
  body: { error: 'ServiceUnavailableError', message: 'Service temporarily unavailable', statusCode: 503 },
};
const INVALID_REFRESH = {
  status: 401,
  body: { error: 'UnauthorizedError', message: 'Invalid refresh token', statusCode: 401 },
};
const INVALID_LOGIN = {
  status: 401,
  body: { error: 'UnauthorizedError', message: 'Invalid username or password', statusCode: 401 },
};
const MASKED_500 = {
  status: 500,
  body: { error: 'InternalServerError', message: 'Internal Server Error', statusCode: 500 },
};
/** Logout's marked 503: sign-out is not confirmed and the cookie was kept. */
const LOGOUT_INCOMPLETE = {
  status: 503,
  body: {
    error: 'ServiceUnavailableError',
    message: 'Sign-out did not complete. Please try again.',
    statusCode: 503,
    code: 'logout_busy',
  },
};
const LOGGED_OUT = { status: 200, body: { message: 'Logged out' } };

/**
 * What the SPA's own fetch carries: a browser request (`Sec-Fetch-Mode`) with
 * the client-protocol marker, so the legacy-client guard passes it on and the
 * route itself answers.
 */
const SPA_HEADERS = {
  'sec-fetch-mode': 'cors',
  [AI_POLICY_CLIENT_PROTOCOL_HEADER]: String(AI_POLICY_CLIENT_PROTOCOL_VERSION),
};

const PASSWORD = 'correct horse battery staple';

interface Reply {
  statusCode: number;
  headers: Record<string, string | string[] | number | undefined>;
  json(): unknown;
}

const outcome = (reply: Reply) => ({ status: reply.statusCode, body: reply.json() });

/** Whether the reply clears the refresh cookie (`clearCookie` sets it empty). */
const clearsRefreshCookie = (reply: Reply) => /^kb_refresh=;/.test(String(reply.headers['set-cookie']));

describe.skipIf(!dbAvailable)('auth and setup routes when the database connection is unavailable (#2013, #2154)', () => {
  let app: FastifyInstance;
  /** The worker database, reached directly. */
  let directUrl: string;
  /** Independent of the app's pool, so it stays healthy while that pool is re-pointed. */
  let observer: pg.Client;
  let userId: string;
  let clients = 0;

  const refresh = (token: string) =>
    app.inject({ method: 'POST', url: '/api/auth/refresh', headers: SPA_HEADERS, cookies: { kb_refresh: token } });

  /** The auth limiter is per client address: one address per caller keeps the tests independent. */
  const clientAddress = () => `198.51.100.${++clients}`;

  const login = (username: string, password: string, remoteAddress = clientAddress()) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: SPA_HEADERS,
      remoteAddress,
      payload: { username, password },
    });

  const claims = () => ({ sub: userId, username: 'outage_user', role: 'user' as const });

  async function familyRows(family: string): Promise<Array<{ jti: string; revoked: boolean }>> {
    const result = await observer.query<{ jti: string; revoked: boolean }>(
      'SELECT jti, revoked FROM refresh_tokens WHERE family = $1 ORDER BY created_at, jti',
      [family],
    );
    return result.rows;
  }

  /** Runs `operation` with the app's own pool connecting to `url`, then restores it. */
  async function withAppPoolAt<T>(url: string, operation: () => Promise<T>): Promise<T> {
    await closePool();
    process.env.POSTGRES_URL = url;
    try {
      return await operation();
    } finally {
      await closePool();
      process.env.POSTGRES_URL = directUrl;
    }
  }

  /** Starts `server` on a free loopback port. */
  async function listening(server: Server): Promise<number> {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Not listening on a TCP port');
    return address.port;
  }

  async function closed(server: Server): Promise<void> {
    server.close();
    await once(server, 'close');
  }

  /** The worker database's URL on a loopback port nothing listens on. */
  async function refusedUrl(): Promise<string> {
    const probe = createServer();
    const port = await listening(probe);
    await closed(probe);
    const url = new URL(directUrl);
    url.hostname = '127.0.0.1';
    url.port = String(port);
    return url.toString();
  }

  /**
   * A dedicated login role, dropped afterwards. With `CONNECTION LIMIT 0`
   * PostgreSQL refuses each of its connections with 53300 after
   * authentication, so the shared cluster itself is never exhausted.
   */
  async function withLoginRole<T>(attributes: string, operation: (url: string) => Promise<T>): Promise<T> {
    const role = `${process.env.TEST_DATABASE_NAMESPACE ?? 'kbtest'}_auth_outage_${randomBytes(6).toString('hex')}`;
    const password = randomBytes(12).toString('hex');
    await observer.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' ${attributes}`);
    try {
      const url = new URL(directUrl);
      url.username = role;
      url.password = password;
      return await operation(url.toString());
    } finally {
      await observer.query(`DROP ROLE IF EXISTS ${role}`);
    }
  }

  const logout = (credentials: { cookie?: string; bearer?: string }) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: credentials.bearer ? { ...SPA_HEADERS, authorization: `Bearer ${credentials.bearer}` } : SPA_HEADERS,
      ...(credentials.cookie ? { cookies: { kb_refresh: credentials.cookie } } : {}),
    });

  const register = (username: string, remoteAddress = clientAddress()) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: SPA_HEADERS,
      remoteAddress,
      payload: { username, password: PASSWORD },
    });

  const setupAdmin = (username: string, remoteAddress = clientAddress()) =>
    app.inject({
      method: 'POST',
      url: '/api/setup/admin',
      headers: SPA_HEADERS,
      remoteAddress,
      payload: { username, password: PASSWORD },
    });

  const setupStatus = () =>
    app.inject({ method: 'GET', url: '/api/health/setup-status', headers: SPA_HEADERS, remoteAddress: clientAddress() });

  const registrationPolicy = () =>
    app.inject({ method: 'GET', url: '/api/auth/registration-policy', headers: SPA_HEADERS, remoteAddress: clientAddress() });

  async function roleOf(username: string): Promise<string | null> {
    const result = await observer.query<{ role: string }>('SELECT role FROM users WHERE username = $1', [username]);
    return result.rows[0]?.role ?? null;
  }

  async function setRegistrationMode(mode: 'open' | 'closed'): Promise<void> {
    await observer.query(
      `INSERT INTO admin_settings (setting_key, setting_value, updated_at)
       VALUES ('registration_mode', $1, NOW())
       ON CONFLICT (setting_key) DO UPDATE SET setting_value = $1, updated_at = NOW()`,
      [mode],
    );
  }

  /**
   * Runs `operation` while a row trigger on `table` raises P0001 before every
   * `event`: a definitive server error that is not a connection failure.
   */
  async function withRefusingTrigger<T>(
    table: 'refresh_tokens' | 'audit_log',
    event: 'INSERT' | 'UPDATE',
    operation: () => Promise<T>,
  ): Promise<T> {
    const name = `e2154_refuse_${table}_${event.toLowerCase()}`;
    await observer.query(
      `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by test trigger'; END $$`,
    );
    await observer.query(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    try {
      return await operation();
    } finally {
      await observer.query(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
      await observer.query(`DROP FUNCTION IF EXISTS ${name}()`);
    }
  }

  /**
   * The uncaught exceptions this process saw while `operation` ran. An
   * `error` event pg emits on a client with no listener ends up here.
   */
  async function uncaughtDuring(operation: () => Promise<void>): Promise<unknown[]> {
    const uncaught: unknown[] = [];
    const record = (error: unknown) => { uncaught.push(error); };
    process.on('uncaughtException', record);
    try {
      await operation();
    } finally {
      process.off('uncaughtException', record);
    }
    return uncaught;
  }

  /** A refresh token signed like the server's, with the claims and header options given. */
  async function signedRefreshToken(
    claims: { sub: string; jti: string; family: string },
    options: { alg?: 'HS256' | 'HS512'; secret?: string; issuer?: string; expiresAt?: number } = {},
  ): Promise<string> {
    return new jose.SignJWT({ username: 'outage_user', role: 'user', jti: claims.jti, family: claims.family })
      .setProtectedHeader({ alg: options.alg ?? 'HS256', typ: 'rt+jwt' })
      .setSubject(claims.sub)
      .setIssuer(options.issuer ?? 'compendiq')
      .setExpirationTime(options.expiresAt ?? '7d')
      .sign(new TextEncoder().encode(options.secret ?? process.env.JWT_SECRET!));
  }

  beforeAll(async () => {
    await setupTestDb();
    directUrl = process.env.POSTGRES_URL!;
    observer = new pg.Client({ connectionString: directUrl });
    await observer.connect();
    app = await buildApp();
    await app.ready();
  }, 30_000);

  beforeEach(async () => {
    await truncateAllTables();
    const created = await observer.query<{ id: string }>(
      "INSERT INTO users (username, password_hash, role) VALUES ('outage_user', $1, 'user') RETURNING id",
      [await bcrypt.hash(PASSWORD, 4)],
    );
    userId = created.rows[0]!.id;
  });

  afterAll(async () => {
    await app?.close();
    await observer?.end();
    await teardownTestDb();
  });

  describe('POST /api/auth/refresh', () => {
    it('connection refused: unmarked 503 without a cookie, nothing consumed, and the same cookie rotates once the database is back', async () => {
      const initial = await generateRefreshToken(claims());

      const during = await withAppPoolAt(await refusedUrl(), () => refresh(initial.token));

      expect(outcome(during)).toEqual(UNAVAILABLE);
      expect(during.headers['set-cookie']).toBeUndefined();
      // Pre-claim refusal: the presented JTI is untouched and has no successor.
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);

      const after = await refresh(initial.token);
      expect(after.statusCode).toBe(200);
      expect(String(after.headers['set-cookie'])).toContain('kb_refresh=');
    });

    it('capacity refusal (53300, a role at its connection limit): unmarked 503, nothing consumed', async () => {
      const initial = await generateRefreshToken(claims());

      const during = await withLoginRole('CONNECTION LIMIT 0', (url) =>
        withAppPoolAt(url, () => refresh(initial.token)));

      expect(outcome(during)).toEqual(UNAVAILABLE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);
      expect((await refresh(initial.token)).statusCode).toBe(200);
    });

    it('backend terminated while the rotation waits for the user-row lock (pre-claim): unmarked 503, nothing consumed', async () => {
      const initial = await generateRefreshToken(claims());
      const holder = new pg.Client({ connectionString: directUrl });
      await holder.connect();
      let during!: Reply;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
        const pending = refresh(initial.token);
        // The rotation's first statement waits for the users row: it has
        // claimed nothing yet when its backend is terminated (57P01).
        let rotationPid = 0;
        const waiting = await waitForDatabaseCondition(async () => {
          const blocked = await observer.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE datname = current_database()
                AND pid <> pg_backend_pid()
                AND wait_event_type = 'Lock'
                AND query LIKE '%FOR NO KEY UPDATE%'`,
          );
          rotationPid = blocked.rows[0]?.pid ?? 0;
          return rotationPid > 0;
        });
        expect(waiting).toBe(true);
        await observer.query('SELECT pg_terminate_backend($1)', [rotationPid]);
        during = await pending;
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        await holder.end();
      }

      expect(outcome(during)).toEqual(UNAVAILABLE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);
      expect((await refresh(initial.token)).statusCode).toBe(200);
    });

    // The indeterminate case. The route cannot tell it from the cases above
    // and answers the same unmarked 503; this test does NOT claim that nothing
    // was revoked. The proxy drops the COMMIT acknowledgment only on the
    // connection that carried the presented JTI, which under the proxy is
    // sent by the rotation's claim alone, so the lost COMMIT is the
    // rotation's own and not a background transaction's.
    it('unknown commit outcome: the COMMIT executes but its acknowledgment is lost; unmarked 503 without a cookie, the rotation did commit, and replaying the old cookie is reuse', async () => {
      const initial = await generateRefreshToken(claims());
      let during!: Reply;

      const lost = await withPostgresWireFault(
        { kind: 'lose-commit-acknowledgment', onConnectionCarrying: initial.jti },
        async () => { during = await refresh(initial.token); },
      );

      expect(lost).toBe(true);
      expect(outcome(during)).toEqual(UNAVAILABLE);
      expect(during.headers['set-cookie']).toBeUndefined();

      // An independent healthy connection sees the committed rotation: the
      // presented JTI is consumed and a successor nobody received is live.
      const committed = await familyRows(initial.family);
      expect(committed).toHaveLength(2);
      expect(committed.find((row) => row.jti === initial.jti)).toEqual({ jti: initial.jti, revoked: true });
      expect(committed.filter((row) => !row.revoked)).toHaveLength(1);

      // A later reload presents the consumed cookie: the existing reuse rule.
      expect(outcome(await refresh(initial.token))).toEqual(INVALID_REFRESH);
      expect((await familyRows(initial.family)).every((row) => row.revoked)).toBe(true);
    });

    it('a cookie that fails verification answers 401 before any database access, also while the database is unreachable', async () => {
      const accessToken = await generateAccessToken(claims());

      const replies = await withAppPoolAt(await refusedUrl(), async () => [
        await refresh('not-a-jwt'),
        await refresh(accessToken),
      ]);

      expect(replies.map(outcome)).toEqual([INVALID_REFRESH, INVALID_REFRESH]);
    });

    it('unknown JTI, deactivated user and missing user still answer 401', async () => {
      const orphan = await generateRefreshToken(claims());
      await observer.query('DELETE FROM refresh_tokens WHERE jti = $1', [orphan.jti]);
      expect(outcome(await refresh(orphan.token))).toEqual(INVALID_REFRESH);

      const deactivated = await generateRefreshToken(claims());
      await observer.query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [userId]);
      expect(outcome(await refresh(deactivated.token))).toEqual(INVALID_REFRESH);
      expect(await familyRows(deactivated.family)).toEqual([{ jti: deactivated.jti, revoked: true }]);

      const removed = await generateRefreshToken(claims());
      await observer.query('DELETE FROM users WHERE id = $1', [userId]);
      expect(outcome(await refresh(removed.token))).toEqual(INVALID_REFRESH);
    });

    it('reuse still answers 401 and revokes the family', async () => {
      const initial = await generateRefreshToken(claims());
      expect((await refresh(initial.token)).statusCode).toBe(200);

      expect(outcome(await refresh(initial.token))).toEqual(INVALID_REFRESH);

      const family = await familyRows(initial.family);
      expect(family).toHaveLength(2);
      expect(family.every((row) => row.revoked)).toBe(true);
    });

    it('a lock-wait deadline keeps precedence: marked 503 refresh_busy', async () => {
      const initial = await generateRefreshToken(claims());
      const holder = new pg.Client({ connectionString: directUrl });
      await holder.connect();
      let busy!: Reply;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
        busy = await refresh(initial.token);
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        await holder.end();
      }

      expect(outcome(busy)).toEqual({
        status: 503,
        body: {
          error: 'ServiceUnavailableError',
          message: 'Refresh temporarily unavailable',
          statusCode: 503,
          code: 'refresh_busy',
        },
      });
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);
    }, 20_000);
  });

  describe('POST /api/auth/login', () => {
    it('connection refused on the user lookup: 503 with the generic body, and the same credentials sign in once the database is back', async () => {
      const during = await withAppPoolAt(await refusedUrl(), () => login('outage_user', PASSWORD));

      expect(outcome(during)).toEqual(UNAVAILABLE);
      expect(during.headers['set-cookie']).toBeUndefined();

      const after = await login('outage_user', PASSWORD);
      expect(after.statusCode).toBe(200);
      expect(String(after.headers['set-cookie'])).toContain('kb_refresh=');
    });

    it('capacity refusal (53300) on the user lookup: 503 with the generic body', async () => {
      const during = await withLoginRole('CONNECTION LIMIT 0', (url) =>
        withAppPoolAt(url, () => login('outage_user', PASSWORD)));

      expect(outcome(during)).toEqual(UNAVAILABLE);
    });

    it('connection lost on the refresh-token insert: 503 with the generic body, no cookie and no stored token', async () => {
      let during!: Reply;

      const cut = await withPostgresWireFault(
        { kind: 'cut-before-statement', containing: 'INSERT INTO refresh_tokens' },
        async () => { during = await login('outage_user', PASSWORD); },
      );

      expect(cut).toBe(true);
      expect(outcome(during)).toEqual(UNAVAILABLE);
      expect(during.headers['set-cookie']).toBeUndefined();
      const stored = await observer.query('SELECT 1 FROM refresh_tokens WHERE user_id = $1', [userId]);
      expect(stored.rows).toEqual([]);
    });

    it('a database error that is not a connection failure (42501) still answers the masked 500', async () => {
      const during = await withLoginRole('', (url) =>
        withAppPoolAt(url, () => login('outage_user', PASSWORD)));

      expect(outcome(during)).toEqual({
        status: 500,
        body: { error: 'InternalServerError', message: 'Internal Server Error', statusCode: 500 },
      });
    });

    it('unknown user, wrong password and deactivated account still answer 401 with their audit rows', async () => {
      expect(outcome(await login('nobody', PASSWORD))).toEqual(INVALID_LOGIN);
      expect(outcome(await login('outage_user', 'wrong password'))).toEqual(INVALID_LOGIN);
      await observer.query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [userId]);
      expect(outcome(await login('outage_user', PASSWORD))).toEqual({
        status: 401,
        body: {
          error: 'UnauthorizedError',
          message: 'Account is deactivated — contact an administrator',
          statusCode: 401,
        },
      });

      const audits = await observer.query<{ reason: string }>(
        `SELECT metadata->>'reason' AS reason FROM audit_log WHERE action = 'LOGIN_FAILED' ORDER BY created_at, id`,
      );
      expect(audits.rows.map((row) => row.reason).sort()).toEqual(['deactivated', 'invalid_password', 'user_not_found']);
    });

    it('the production rate limiter still answers 429 while the database rejects', async () => {
      const address = clientAddress();

      const replies = await withAppPoolAt(await refusedUrl(), async () => {
        const first = await login('outage_user', PASSWORD, address);
        const limit = Number(first.headers['x-ratelimit-limit']);
        const collected: Reply[] = [first];
        for (let request = 1; request <= limit; request += 1) {
          collected.push(await login('outage_user', PASSWORD, address));
        }
        return collected;
      });

      const overLimit = replies.pop()!;
      expect(replies.length).toBeGreaterThanOrEqual(5);
      expect(replies.map((reply) => reply.statusCode)).toEqual(replies.map(() => 503));
      expect(overLimit.statusCode).toBe(429);
    });
  });

  /** Backends of this database waiting for a lock while running a statement LIKE `pattern`. */
  async function lockWaiters(pattern: string): Promise<number[]> {
    const result = await observer.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'
          AND query LIKE $1`,
      [pattern],
    );
    return result.rows.map((row) => row.pid);
  }

  /** Sends `send` from one address until the limiter answers; resolves the replies before it and the 429. */
  async function untilRateLimited(send: (address: string) => Promise<Reply>): Promise<{ before: Reply[]; limited: Reply }> {
    const address = clientAddress();
    const first = await send(address);
    const limit = Number(first.headers['x-ratelimit-limit']);
    const before: Reply[] = [first];
    for (let request = 1; request < limit; request += 1) before.push(await send(address));
    return { before, limited: await send(address) };
  }

  describe('POST /api/auth/logout (#2154)', () => {
    it('cookie lookup without a connection (no bearer, connection refused): marked 503, cookie kept, nothing revoked; the same cookie signs out once the database is back', async () => {
      const initial = await generateRefreshToken(claims());

      const during = await withAppPoolAt(await refusedUrl(), () => logout({ cookie: initial.token }));

      expect(outcome(during)).toEqual(LOGOUT_INCOMPLETE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);

      const after = await logout({ cookie: initial.token });
      expect(outcome(after)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(after)).toBe(true);
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: true }]);
    });

    it('primary revocation without a connection (bearer, connection refused): marked 503, cookie kept, nothing revoked; the same request signs out once the database is back', async () => {
      const initial = await generateRefreshToken(claims());
      const bearer = await generateAccessToken(claims());

      const during = await withAppPoolAt(await refusedUrl(), () => logout({ bearer, cookie: initial.token }));

      expect(outcome(during)).toEqual(LOGOUT_INCOMPLETE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);

      const after = await logout({ bearer, cookie: initial.token });
      expect(outcome(after)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(after)).toBe(true);
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: true }]);
    });

    it('primary revocation loses its connection (cookie only, cut before its UPDATE): marked 503, cookie kept, and no secondary attempt revokes the presented JTI', async () => {
      const initial = await generateRefreshToken(claims());
      const sibling = await generateRefreshToken(claims());
      let during!: Reply;

      const cut = await withPostgresWireFault(
        { kind: 'cut-before-statement', containing: 'SET revoked = TRUE WHERE user_id' },
        async () => { during = await logout({ cookie: initial.token }); },
      );

      expect(cut).toBe(true);
      expect(outcome(during)).toEqual(LOGOUT_INCOMPLETE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);
      expect(await familyRows(sibling.family)).toEqual([{ jti: sibling.jti, revoked: false }]);

      expect(outcome(await logout({ cookie: initial.token }))).toEqual(LOGGED_OUT);
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: true }]);
      expect(await familyRows(sibling.family)).toEqual([{ jti: sibling.jti, revoked: true }]);
    });

    it('mixed: the primary revocation fails with a server error (P0001) and the secondary loses its connection: marked 503, cookie kept', async () => {
      const initial = await generateRefreshToken(claims());
      let during!: Reply;

      const cut = await withRefusingTrigger('refresh_tokens', 'UPDATE', () => withPostgresWireFault(
        { kind: 'cut-before-statement', containing: 'SET revoked = TRUE WHERE jti = $1' },
        async () => { during = await logout({ cookie: initial.token }); },
      ));

      expect(cut).toBe(true);
      expect(outcome(during)).toEqual(LOGOUT_INCOMPLETE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);
    });

    // Indeterminate: the revocation committed, but the route cannot know it.
    it('the revocation commits but its acknowledgment is lost: marked 503, cookie kept, the revocation did commit, and a manual retry converges to 200', async () => {
      const initial = await generateRefreshToken(claims());
      let during!: Reply;

      const lost = await withPostgresWireFault(
        { kind: 'lose-commit-acknowledgment', onConnectionCarrying: 'SET revoked = TRUE WHERE user_id' },
        async () => { during = await logout({ cookie: initial.token }); },
      );

      expect(lost).toBe(true);
      expect(outcome(during)).toEqual(LOGOUT_INCOMPLETE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: true }]);

      const retry = await logout({ cookie: initial.token });
      expect(outcome(retry)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(retry)).toBe(true);
    });

    it('no cookie and no bearer still answers 200 and clears the cookie', async () => {
      const reply = await logout({});

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(reply)).toBe(true);
    });

    it('a failed audit insert after a successful revocation still answers 200', async () => {
      const initial = await generateRefreshToken(claims());

      const reply = await withRefusingTrigger('audit_log', 'INSERT', () => logout({ cookie: initial.token }));

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(reply)).toBe(true);
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: true }]);
    });

    it('a cookie lookup fault that is not a connection failure (42501) keeps the legacy answer: 200, cookie cleared', async () => {
      const initial = await generateRefreshToken(claims());

      const reply = await withLoginRole('', (url) => withAppPoolAt(url, () => logout({ cookie: initial.token })));

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(reply)).toBe(true);
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);
    });
  });

  describe('POST /api/auth/logout bound to an account (#2179)', () => {
    const boundLogout = (expectedUserId: string, credentials: { cookie: string; bearer?: string }) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: credentials.bearer ? { ...SPA_HEADERS, authorization: `Bearer ${credentials.bearer}` } : SPA_HEADERS,
        cookies: { kb_refresh: credentials.cookie },
        payload: { expectedUserId },
      });

    it('a mismatch is refused with 409, not 503, while the database is unreachable: no cookie effect, nothing revoked', async () => {
      const initial = await generateRefreshToken(claims());
      const bearer = await generateAccessToken(claims());
      const otherAccount = randomUUID();

      const replies = await withAppPoolAt(await refusedUrl(), async () => [
        await boundLogout(otherAccount, { cookie: initial.token }),
        await boundLogout(otherAccount, { cookie: initial.token, bearer }),
      ]);

      expect(replies.map(outcome)).toEqual(replies.map(() => ({
        status: 409,
        body: {
          error: 'ConflictError',
          message: 'Sign-out refused: a presented credential belongs to another account.',
          statusCode: 409,
          code: 'logout_account_mismatch',
        },
      })));
      expect(replies.map((reply) => reply.headers['set-cookie'])).toEqual([undefined, undefined]);
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);
    });

    it('a matching cookie without a connection keeps the logout_busy rules: marked 503, cookie kept, nothing revoked', async () => {
      const initial = await generateRefreshToken(claims());

      const during = await withAppPoolAt(await refusedUrl(), () => boundLogout(userId, { cookie: initial.token }));

      expect(outcome(during)).toEqual(LOGOUT_INCOMPLETE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);
    });
  });

  describe('POST /api/auth/register (#2154)', () => {
    describe.each([
      { deployment: 'bootstrap (no real administrator)', prepare: async () => {} },
      {
        deployment: 'post-bootstrap (an administrator exists, registration open)',
        prepare: async () => {
          await observer.query("INSERT INTO users (username, password_hash, role) VALUES ('seed_admin', 'x', 'admin')");
          await setRegistrationMode('open');
        },
      },
    ])('$deployment', ({ prepare }) => {
      beforeEach(prepare);

      it('connection refused (the preflight, before any bcrypt work): unmarked 503, no cookie, no user', async () => {
        const during = await withAppPoolAt(await refusedUrl(), () => register('refused_user'));

        expect(outcome(during)).toEqual(UNAVAILABLE);
        expect(during.headers['set-cookie']).toBeUndefined();
        expect(await roleOf('refused_user')).toBeNull();
      });

      it('connection lost on the registration-mode read alone: unmarked 503, no cookie, no user', async () => {
        let during!: Reply;

        const cut = await withPostgresWireFault(
          { kind: 'cut-before-statement', containing: "setting_key = 'registration_mode'" },
          async () => { during = await register('mode_read_user'); },
        );

        expect(cut).toBe(true);
        expect(outcome(during)).toEqual(UNAVAILABLE);
        expect(during.headers['set-cookie']).toBeUndefined();
        expect(await roleOf('mode_read_user')).toBeNull();
      });

      it('connection lost on the admin-count read alone: unmarked 503, no cookie, no user', async () => {
        let during!: Reply;

        const cut = await withPostgresWireFault(
          { kind: 'cut-before-statement', containing: "role = 'admin' AND id != $1" },
          async () => { during = await register('count_read_user'); },
        );

        expect(cut).toBe(true);
        expect(outcome(during)).toEqual(UNAVAILABLE);
        expect(during.headers['set-cookie']).toBeUndefined();
        expect(await roleOf('count_read_user')).toBeNull();
      });

      it('connection lost on the locked read inside the bootstrap transaction (its backend terminated while it waits): unmarked 503, never registration_disabled, no user, no uncaught error', async () => {
        const usersHolder = new pg.Client({ connectionString: directUrl });
        const settingsHolder = new pg.Client({ connectionString: directUrl });
        await usersHolder.connect();
        await settingsHolder.connect();
        let during!: Reply;
        let uncaught: unknown[] = [];
        try {
          // ACCESS SHARE (the preflight's reads) passes this lock; the
          // bootstrap transaction's own LOCK TABLE queues behind it.
          await usersHolder.query('BEGIN');
          await usersHolder.query('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE');
          const pending = register('locked_read_user');
          expect(await waitForDatabaseCondition(async () => (await lockWaiters('LOCK TABLE users%')).length > 0)).toBe(true);
          // Once it holds the users lock, its policy read waits for admin_settings.
          await settingsHolder.query('BEGIN');
          await settingsHolder.query('LOCK TABLE admin_settings IN ACCESS EXCLUSIVE MODE');
          await usersHolder.query('ROLLBACK');
          let readerPid = 0;
          expect(await waitForDatabaseCondition(async () => {
            readerPid = (await lockWaiters('%registration_mode%'))[0] ?? 0;
            return readerPid > 0;
          })).toBe(true);
          uncaught = await uncaughtDuring(async () => {
            await observer.query('SELECT pg_terminate_backend($1)', [readerPid]);
            during = await pending;
          });
        } finally {
          await settingsHolder.query('ROLLBACK').catch(() => {});
          await usersHolder.query('ROLLBACK').catch(() => {});
          await settingsHolder.end();
          await usersHolder.end();
        }

        expect(uncaught).toEqual([]);
        expect(outcome(during)).toEqual(UNAVAILABLE);
        expect(during.headers['set-cookie']).toBeUndefined();
        expect(await roleOf('locked_read_user')).toBeNull();
      }, 20_000);

      it('connection lost on the refresh-token insert: unmarked 503, no cookie, no stored token; the account was committed', async () => {
        let during!: Reply;

        const cut = await withPostgresWireFault(
          { kind: 'cut-before-statement', containing: 'INSERT INTO refresh_tokens' },
          async () => { during = await register('token_insert_user'); },
        );

        expect(cut).toBe(true);
        expect(outcome(during)).toEqual(UNAVAILABLE);
        expect(during.headers['set-cookie']).toBeUndefined();
        expect(await roleOf('token_insert_user')).not.toBeNull();
        const stored = await observer.query(
          'SELECT 1 FROM refresh_tokens t JOIN users u ON u.id = t.user_id WHERE u.username = $1',
          ['token_insert_user'],
        );
        expect(stored.rows).toEqual([]);
      });
    });

    describe('a connection lost on the checked-out bootstrap client (process survival)', () => {
      it('cut mid-transaction (before the user insert): the same process answers the unmarked 503 with no uncaught error, the rollback left no user, and a later request is served', async () => {
        let during!: Reply;
        let later!: Reply;
        let cut = false;

        const uncaught = await uncaughtDuring(async () => {
          cut = await withPostgresWireFault(
            { kind: 'cut-before-statement', containing: 'INSERT INTO users (' },
            async () => {
              during = await register('cut_user');
              later = await register('later_user');
            },
          );
        });

        expect(cut).toBe(true);
        expect(uncaught).toEqual([]);
        expect(outcome(during)).toEqual(UNAVAILABLE);
        expect(during.headers['set-cookie']).toBeUndefined();
        expect(await roleOf('cut_user')).toBeNull();
        expect(later.statusCode, later.body).toBe(201);
      });

      it('COMMIT acknowledgment lost: the same process answers the unmarked 503 with no uncaught error and no cookie; the account may exist (here it does), and a later request is served', async () => {
        let during!: Reply;
        let later!: Reply;
        let lost = false;

        const uncaught = await uncaughtDuring(async () => {
          lost = await withPostgresWireFault(
            { kind: 'lose-commit-acknowledgment', onConnectionCarrying: 'commit_lost_user' },
            async () => {
              during = await register('commit_lost_user');
              later = await registrationPolicy();
            },
          );
        });

        expect(lost).toBe(true);
        expect(uncaught).toEqual([]);
        expect(outcome(during)).toEqual(UNAVAILABLE);
        expect(during.headers['set-cookie']).toBeUndefined();
        expect(await roleOf('commit_lost_user')).toBe('admin');
        expect(later.statusCode).toBe(200);
      });

      it('mixed: a real 23505 is delivered, then the rollback is never acknowledged (backend terminated): 409 as before, no cookie, no uncaught error, the broken client is discarded and a later request is served', async () => {
        let during!: Reply;
        let later!: Reply;
        let terminated: Promise<unknown> | undefined;
        /** Each release's discard reason; pg-pool passes null or undefined for a healthy client. */
        const released: Array<Error | null | undefined> = [];
        let held = false;
        let releasedBeforeAnswer = 0;

        const uncaught = await uncaughtDuring(async () => {
          held = await withPostgresWireFault(
            {
              kind: 'hold-after-statement',
              containing: 'INSERT INTO users (username',
              onHeld: ({ backendPid }) => {
                terminated = observer.query('SELECT pg_terminate_backend($1)', [backendPid]);
              },
            },
            async () => {
              getPool().on('release', (err: Error | null | undefined) => { released.push(err); });
              during = await register('outage_user');
              releasedBeforeAnswer = released.length;
              await terminated;
              later = await register('later_user');
            },
          );
        });

        expect(held).toBe(true);
        expect(uncaught).toEqual([]);
        expect(outcome(during)).toEqual({
          status: 409,
          body: { error: 'ConflictError', message: 'Username already taken', statusCode: 409 },
        });
        expect(during.headers['set-cookie']).toBeUndefined();
        // The bootstrap client was discarded with a reason before the answer,
        // and no later query of the pool ran into that broken connection.
        expect(released.slice(0, releasedBeforeAnswer).filter((err) => err instanceof Error)).toHaveLength(1);
        expect(released.slice(releasedBeforeAnswer).filter((err) => err instanceof Error)).toEqual([]);
        expect(later.statusCode, later.body).toBe(201);
      });
    });

    it('GET /registration-policy stays 200 during the outage (its fallbacks are unchanged)', async () => {
      const during = await withAppPoolAt(await refusedUrl(), () => registrationPolicy());

      expect(outcome(during)).toEqual({ status: 200, body: { allowRegistration: false } });
    });

    it('a duplicate username still answers 409', async () => {
      expect(outcome(await register('outage_user'))).toEqual({
        status: 409,
        body: { error: 'ConflictError', message: 'Username already taken', statusCode: 409 },
      });
    });

    it('the production rate limiter still answers 429 while the database rejects', async () => {
      const { before, limited } = await withAppPoolAt(await refusedUrl(), () =>
        untilRateLimited((address) => register('limited_user', address)));

      expect(before.length).toBeGreaterThanOrEqual(5);
      expect(before.map((reply) => reply.statusCode)).toEqual(before.map(() => 503));
      expect(limited.statusCode).toBe(429);
    });
  });

  describe('POST /api/setup/admin and GET /api/health/setup-status (#2154)', () => {
    it('setup-admin, connection refused: unmarked 503, no cookie, no administrator', async () => {
      const during = await withAppPoolAt(await refusedUrl(), () => setupAdmin('refused_admin'));

      expect(outcome(during)).toEqual(UNAVAILABLE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await roleOf('refused_admin')).toBeNull();
    });

    it('setup-admin, cut mid-transaction on the checked-out bootstrap client: unmarked 503, no uncaught error, no administrator, a later request is served', async () => {
      let during!: Reply;
      let later!: Reply;
      let cut = false;

      const uncaught = await uncaughtDuring(async () => {
        cut = await withPostgresWireFault(
          { kind: 'cut-before-statement', containing: 'INSERT INTO users (' },
          async () => {
            during = await setupAdmin('cut_admin');
            later = await setupAdmin('later_admin');
          },
        );
      });

      expect(cut).toBe(true);
      expect(uncaught).toEqual([]);
      expect(outcome(during)).toEqual(UNAVAILABLE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await roleOf('cut_admin')).toBeNull();
      expect(later.statusCode, later.body).toBe(201);
    });

    it('setup-admin, COMMIT acknowledgment lost: unmarked 503, no uncaught error, no cookie; the administrator may exist (here it does)', async () => {
      let during!: Reply;
      let later!: Reply;
      let lost = false;

      const uncaught = await uncaughtDuring(async () => {
        lost = await withPostgresWireFault(
          { kind: 'lose-commit-acknowledgment', onConnectionCarrying: 'commit_lost_admin' },
          async () => {
            during = await setupAdmin('commit_lost_admin');
            later = await setupStatus();
          },
        );
      });

      expect(lost).toBe(true);
      expect(uncaught).toEqual([]);
      expect(outcome(during)).toEqual(UNAVAILABLE);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await roleOf('commit_lost_admin')).toBe('admin');
      expect(later.statusCode).toBe(200);
    });

    it('setup-status, connection refused: unmarked 503', async () => {
      const during = await withAppPoolAt(await refusedUrl(), () => setupStatus());

      expect(outcome(during)).toEqual(UNAVAILABLE);
    });

    it('setup-status, capacity refusal (53300): unmarked 503', async () => {
      const during = await withLoginRole('CONNECTION LIMIT 0', (url) => withAppPoolAt(url, () => setupStatus()));

      expect(outcome(during)).toEqual(UNAVAILABLE);
    });

    it('setup-admin: the production rate limiter still answers 429 while the database rejects', async () => {
      const { before, limited } = await withAppPoolAt(await refusedUrl(), () =>
        untilRateLimited((address) => setupAdmin('limited_admin', address)));

      expect(before.length).toBeGreaterThanOrEqual(5);
      expect(before.map((reply) => reply.statusCode)).toEqual(before.map(() => 503));
      expect(limited.statusCode).toBe(429);
    }, 20_000);
  });

  describe('POST /api/auth/refresh: only token-attributable outcomes answer 401 (#2154)', () => {
    it('a verifier/configuration fault (the secret cannot be obtained) answers the masked 500; no cookie, nothing revoked', async () => {
      const initial = await generateRefreshToken(claims());
      const secret = process.env.JWT_SECRET;
      let during!: Reply;
      process.env.JWT_SECRET = 'too-short';
      try {
        during = await refresh(initial.token);
      } finally {
        process.env.JWT_SECRET = secret;
      }

      expect(outcome(during)).toEqual(MASKED_500);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);
    });

    it('a database error after the claim that is not a connection failure (P0001 on the successor insert) answers the masked 500, and the claim rolled back', async () => {
      const initial = await generateRefreshToken(claims());

      const during = await withRefusingTrigger('refresh_tokens', 'INSERT', () => refresh(initial.token));

      expect(outcome(during)).toEqual(MASKED_500);
      expect(during.headers['set-cookie']).toBeUndefined();
      expect(await familyRows(initial.family)).toEqual([{ jti: initial.jti, revoked: false }]);
      expect((await refresh(initial.token)).statusCode).toBe(200);
    });

    /**
     * Malformed compact JWS shapes, written as raw `Cookie` header values: the
     * cookie parser percent-decodes them, so `%C3%A9` arrives as a non-ASCII
     * `é`. Built around a real, stored token so only the shape is wrong.
     */
    async function malformedRefreshCookies() {
      const stored = await generateRefreshToken(claims());
      const [header, payload, signature] = stored.token.split('.') as [string, string, string];
      return {
        stored,
        cookies: [
          `${header}.${payload}%C3%A9.${signature}`,
          `${header}.%E2%9C%93.${signature}`,
          `${header}.${payload}.${signature}%C3%A9`,
          `${header}.${payload}`,
          `${header}.${payload}.${signature}.${signature}`,
          `${header}..${signature}`,
          `${header}.${payload}+/.${signature}`,
          `${header}.${payload}.${signature}=`,
        ],
      };
    }

    const withRawRefreshCookie = (url: '/api/auth/refresh' | '/api/auth/logout', value: string) =>
      app.inject({ method: 'POST', url, headers: { ...SPA_HEADERS, cookie: `kb_refresh=${value}` } });

    it('a cookie that is not a well-formed compact JWS (non-ASCII after percent-decoding, wrong segment count, characters outside base64url) answers 401, also while the database is unreachable', async () => {
      const { stored, cookies } = await malformedRefreshCookies();

      const reachable: Reply[] = [];
      for (const value of cookies) reachable.push(await withRawRefreshCookie('/api/auth/refresh', value));
      const unreachable = await withAppPoolAt(await refusedUrl(), async () => {
        const collected: Reply[] = [];
        for (const value of cookies) collected.push(await withRawRefreshCookie('/api/auth/refresh', value));
        return collected;
      });

      expect(reachable.map(outcome)).toEqual(cookies.map(() => INVALID_REFRESH));
      expect(unreachable.map(outcome)).toEqual(cookies.map(() => INVALID_REFRESH));
      expect([...reachable, ...unreachable].map((reply) => reply.headers['set-cookie'])).toEqual(
        [...cookies, ...cookies].map(() => undefined),
      );
      expect(await familyRows(stored.family)).toEqual([{ jti: stored.jti, revoked: false }]);
    });

    it('logout with such a cookie keeps its answer: 200 and the cookie cleared, also while the database is unreachable', async () => {
      const { stored, cookies } = await malformedRefreshCookies();

      const reachable: Reply[] = [];
      for (const value of cookies) reachable.push(await withRawRefreshCookie('/api/auth/logout', value));
      const unreachable = await withAppPoolAt(await refusedUrl(), async () => {
        const collected: Reply[] = [];
        for (const value of cookies) collected.push(await withRawRefreshCookie('/api/auth/logout', value));
        return collected;
      });

      expect([...reachable, ...unreachable].map(outcome)).toEqual([...cookies, ...cookies].map(() => LOGGED_OUT));
      expect([...reachable, ...unreachable].every(clearsRefreshCookie)).toBe(true);
      expect(await familyRows(stored.family)).toEqual([{ jti: stored.jti, revoked: false }]);
    });

    it('signed tokens with malformed claims answer 401 before any database access, also while the database is unreachable', async () => {
      const valid = { sub: userId, jti: randomUUID(), family: randomUUID() };
      const tokens = await Promise.all([
        signedRefreshToken({ ...valid, sub: 'not-a-user-id' }),
        signedRefreshToken({ ...valid, jti: 'not-a-uuid' }),
        signedRefreshToken({ ...valid, jti: `${randomUUID()}\u0000` }),
        signedRefreshToken({ ...valid, family: 'not-a-uuid' }),
        signedRefreshToken({ ...valid, family: `${randomUUID()}\u0000` }),
      ]);

      const replies = await withAppPoolAt(await refusedUrl(), async () => {
        const collected: Reply[] = [];
        for (const token of tokens) collected.push(await refresh(token));
        return collected;
      });

      expect(replies.map(outcome)).toEqual(tokens.map(() => INVALID_REFRESH));
    });

    it('a token signed with the server secret under another HMAC algorithm (HS512) is rejected: the verifier is pinned to HS256', async () => {
      const claimsOf = { sub: userId, jti: randomUUID(), family: randomUUID() };
      await observer.query(
        "INSERT INTO refresh_tokens (user_id, jti, family, expires_at) VALUES ($1, $2, $3, NOW() + interval '1 day')",
        [claimsOf.sub, claimsOf.jti, claimsOf.family],
      );

      const reply = await refresh(await signedRefreshToken(claimsOf, { alg: 'HS512' }));

      expect(outcome(reply)).toEqual(INVALID_REFRESH);
      expect(await familyRows(claimsOf.family)).toEqual([{ jti: claimsOf.jti, revoked: false }]);
    });

    it('token-attributable rejections still answer 401: no cookie, expired, bad signature, wrong issuer, another key type (RS256)', async () => {
      const stored = await generateRefreshToken(claims());
      const valid = { sub: userId, jti: stored.jti, family: stored.family };
      const { privateKey } = await jose.generateKeyPair('RS256');
      const rs256 = await new jose.SignJWT({ username: 'outage_user', role: 'user', jti: stored.jti, family: stored.family })
        .setProtectedHeader({ alg: 'RS256', typ: 'rt+jwt' })
        .setSubject(userId)
        .setIssuer('compendiq')
        .setExpirationTime('7d')
        .sign(privateKey);

      const noCookie = await app.inject({ method: 'POST', url: '/api/auth/refresh', headers: SPA_HEADERS });
      const replies = [
        await refresh(await signedRefreshToken(valid, { expiresAt: Math.floor(Date.now() / 1000) - 60 })),
        await refresh(await signedRefreshToken(valid, { secret: randomBytes(32).toString('hex') })),
        await refresh(await signedRefreshToken(valid, { issuer: 'someone-else' })),
        await refresh(rs256),
      ];

      expect(outcome(noCookie)).toEqual({
        status: 401,
        body: { error: 'UnauthorizedError', message: 'No refresh token', statusCode: 401 },
      });
      expect(replies.map(outcome)).toEqual(replies.map(() => INVALID_REFRESH));
      expect(await familyRows(stored.family)).toEqual([{ jti: stored.jti, revoked: false }]);
    });
  });

  // The classifier matches the driver's code-less errors by exact message, so
  // a driver upgrade that rewords one has to fail here, not sign users out.
  describe('the code-less errors the installed driver raises', () => {
    const rejectionOf = (attempt: Promise<unknown>): Promise<unknown> =>
      attempt.then(() => { throw new Error('expected a rejection'); }, (error: unknown) => error);

    it('pool checkout timeout: every client of the pool is in use', async () => {
      const pool = new pg.Pool({ connectionString: directUrl, max: 1, connectionTimeoutMillis: 200 });
      const held = await pool.connect();
      try {
        const error = await rejectionOf(pool.connect());

        expect(error).toMatchObject({ message: 'timeout exceeded when trying to connect' });
        expect(isDatabaseConnectionUnavailableError(error)).toBe(true);
      } finally {
        held.release();
        await pool.end();
      }
    });

    it('new-connection timeout: the server accepts the socket and never answers', async () => {
      const accepted = new Set<Socket>();
      const silent = createServer((socket) => {
        accepted.add(socket);
        socket.on('error', () => {});
      });
      const pool = new pg.Pool({
        host: '127.0.0.1',
        port: await listening(silent),
        user: 'nobody',
        database: 'nothing',
        connectionTimeoutMillis: 200,
      });
      try {
        const error = await rejectionOf(pool.connect());

        expect(error).toMatchObject({ message: 'Connection terminated due to connection timeout' });
        expect(isDatabaseConnectionUnavailableError(error)).toBe(true);
      } finally {
        await pool.end();
        for (const socket of accepted) socket.destroy();
        await closed(silent);
      }
    });

    it('terminated backend: the idle client reports 57P01 and the closed socket, and its next query is refused', async () => {
      const client = new pg.Client({ connectionString: directUrl });
      const reported: Array<Error & { code?: string }> = [];
      client.on('error', (error: Error) => { reported.push(error); });
      await client.connect();
      try {
        // Not `once(client, 'end')`: that rejects on the 'error' events this test expects.
        const ended = Promise.withResolvers<void>();
        client.once('end', ended.resolve);
        const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await observer.query('SELECT pg_terminate_backend($1)', [pid]);
        await ended.promise;
        const refused = await rejectionOf(client.query('SELECT 1'));

        expect(reported.map((error) => error.code ?? error.message)).toEqual([
          '57P01',
          'Connection terminated unexpectedly',
        ]);
        expect(refused).toMatchObject({
          message: 'Client has encountered a connection error and is not queryable',
        });
        expect([...reported, refused].map(isDatabaseConnectionUnavailableError)).toEqual([true, true, true]);
      } finally {
        await client.end().catch(() => {});
      }
    });
  });
});
