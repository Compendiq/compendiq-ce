import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { once } from 'node:events';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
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
import { closePool } from '../../core/db/postgres.js';
import { isDatabaseConnectionUnavailableError } from '../../core/db/database-connection-errors.js';
import { generateAccessToken, generateRefreshToken } from '../../core/plugins/auth.js';

/**
 * #2013: a refresh or login that cannot get, or loses, its database
 * connection answers an unmarked 503 instead of 401 (refresh) or 500 (login).
 *
 * The refresh and login cases run through the production app (`buildApp()`:
 * production error serializer, rate-limit plugin and legacy-client guard)
 * against real PostgreSQL. Every fault is produced by the real driver: the
 * app's own pool is re-pointed (closed port, a role at its connection limit,
 * a role without privileges, a wire proxy that cuts the connection) or a real
 * backend is terminated. No query result is fabricated. The last group does
 * not go through the app: it checks the driver's own error messages.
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

describe.skipIf(!dbAvailable)('refresh and login when the database connection is unavailable (#2013)', () => {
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

  type WireFault =
    /** Drops the acknowledgment of the COMMIT on the connection that carried `onConnectionCarrying`. */
    | { kind: 'lose-commit-acknowledgment'; onConnectionCarrying: string }
    /** Cuts a connection instead of forwarding the statement that contains `containing`. */
    | { kind: 'cut-before-statement'; containing: string };

  /**
   * Runs `operation` with the app's pool connected through a TCP proxy that
   * injects one real wire fault (the pattern of
   * `body-text-backfill.integration.test.ts`). Resolves whether it fired.
   */
  async function throughFaultyWire(fault: WireFault, operation: () => Promise<void>): Promise<boolean> {
    const upstreamUrl = new URL(directUrl);
    const marker = Buffer.from(fault.kind === 'cut-before-statement' ? fault.containing : fault.onConnectionCarrying);
    const sockets = new Set<Socket>();
    let fired = false;
    const proxy = createServer((downstream) => {
      const upstream = createConnection({ host: upstreamUrl.hostname, port: Number(upstreamUrl.port || 5432) });
      sockets.add(downstream);
      sockets.add(upstream);
      const cut = () => {
        fired = true;
        downstream.destroy();
        upstream.destroy();
      };
      let carriesMarker = false;
      // The marker may straddle two chunks: keep the end of the previous one.
      let tail: Buffer = Buffer.alloc(0);
      downstream.on('data', (chunk: Buffer) => {
        const seen = Buffer.concat([tail, chunk]);
        tail = seen.subarray(Math.max(0, seen.length - (marker.length - 1)));
        if (!fired && seen.includes(marker)) {
          if (fault.kind === 'cut-before-statement') {
            cut();
            return;
          }
          carriesMarker = true;
        }
        upstream.write(chunk);
      });
      let buffered: Buffer = Buffer.alloc(0);
      upstream.on('data', (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        while (buffered.length >= 5) {
          const size = 1 + buffered.readUInt32BE(1);
          if (buffered.length < size) break;
          const message = buffered.subarray(0, size);
          buffered = buffered.subarray(size);
          // CommandComplete proves PostgreSQL committed; the client never sees it.
          if (carriesMarker && !fired && message[0] === 0x43 && message.subarray(5).toString() === 'COMMIT\0') {
            cut();
            return;
          }
          downstream.write(message);
        }
      });
      downstream.on('error', () => upstream.destroy());
      upstream.on('error', () => downstream.destroy());
      downstream.on('close', () => { sockets.delete(downstream); upstream.destroy(); });
      upstream.on('close', () => { sockets.delete(upstream); downstream.destroy(); });
    });
    const proxyUrl = new URL(directUrl);
    proxyUrl.hostname = '127.0.0.1';
    proxyUrl.port = String(await listening(proxy));
    try {
      await withAppPoolAt(proxyUrl.toString(), operation);
    } finally {
      for (const socket of sockets) socket.destroy();
      await closed(proxy);
    }
    return fired;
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

      const lost = await throughFaultyWire(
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

      const cut = await throughFaultyWire(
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
