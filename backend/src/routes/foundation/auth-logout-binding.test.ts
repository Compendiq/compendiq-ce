import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as jose from 'jose';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import {
  AI_POLICY_CLIENT_PROTOCOL_HEADER,
  AI_POLICY_CLIENT_PROTOCOL_VERSION,
} from '@compendiq/contracts';
import { buildApp } from '../../app.js';
import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../test-db-helper.js';
import { generateAccessToken, generateRefreshToken, rotateRefreshToken } from '../../core/plugins/auth.js';

/**
 * #2179: a sign-out request may name its account (`expectedUserId`), and the
 * server refuses it when a presented, verified credential names another one.
 * Every case runs through the production app (`buildApp()`: error serializer,
 * public codes, legacy-client guard) against real PostgreSQL with two real
 * accounts, A and B. A refusal is checked against snapshots of both accounts'
 * `refresh_tokens` rows, the audit-log delta, the absent `Set-Cookie` and the
 * body `code`.
 */

const dbAvailable = await isDbAvailable();

const SPA_HEADERS = {
  'sec-fetch-mode': 'cors',
  [AI_POLICY_CLIENT_PROTOCOL_HEADER]: String(AI_POLICY_CLIENT_PROTOCOL_VERSION),
};

const REFUSED = {
  status: 409,
  body: {
    error: 'ConflictError',
    message: 'Sign-out refused: a presented credential belongs to another account.',
    statusCode: 409,
    code: 'logout_account_mismatch',
  },
};
const LOGGED_OUT = { status: 200, body: { message: 'Logged out' } };
const MASKED_500 = {
  status: 500,
  body: { error: 'InternalServerError', message: 'Internal Server Error', statusCode: 500 },
};

interface Reply {
  statusCode: number;
  headers: Record<string, string | string[] | number | undefined>;
  json(): unknown;
}

interface Account {
  id: string;
  username: string;
  role: 'user';
}

interface TokenRow {
  user_id: string;
  jti: string;
  family: string;
  revoked: boolean;
}

interface AuditRow {
  id: string;
  user_id: string | null;
  action: string;
  metadata: Record<string, unknown>;
}

const outcome = (reply: Reply) => ({ status: reply.statusCode, body: reply.json() });

/** Whether the reply clears the refresh cookie (`clearCookie` sets it empty). */
const clearsRefreshCookie = (reply: Reply) => /^kb_refresh=;/.test(String(reply.headers['set-cookie']));

describe.skipIf(!dbAvailable)('POST /api/auth/logout bound to an account (#2179)', () => {
  let app: FastifyInstance;
  /** Independent of the app's pool. */
  let observer: pg.Client;
  let a: Account;
  let b: Account;
  let clients = 0;

  const claimsOf = (account: Account) => ({ sub: account.id, username: account.username, role: account.role });

  async function createAccount(username: string): Promise<Account> {
    const created = await observer.query<{ id: string }>(
      "INSERT INTO users (username, password_hash, role) VALUES ($1, 'fakehash', 'user') RETURNING id",
      [username],
    );
    return { id: created.rows[0]!.id, username, role: 'user' };
  }

  /** A refresh token signed like the server's that names `account` and is not stored. */
  async function unknownRefreshToken(account: Account, options: { typ?: string; expiresAt?: number } = {}) {
    return new jose.SignJWT({ username: account.username, role: account.role, jti: randomUUID(), family: randomUUID() })
      .setProtectedHeader({ alg: 'HS256', typ: options.typ ?? 'rt+jwt' })
      .setSubject(account.id)
      .setIssuer('compendiq')
      .setExpirationTime(options.expiresAt ?? '7d')
      .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
  }

  /** An access token of `account` that expired a minute ago. */
  async function expiredAccessToken(account: Account): Promise<string> {
    return new jose.SignJWT({ username: account.username, role: account.role })
      .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
      .setSubject(account.id)
      .setIssuer('compendiq')
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
  }

  /**
   * A revoked refresh token whose family still has a live successor: the
   * state a rotation leaves behind for the cookie it consumed.
   */
  async function rotatedAway(account: Account) {
    const initial = await generateRefreshToken(claimsOf(account));
    await rotateRefreshToken(initial.token);
    return initial;
  }

  const logout = (options: {
    bearer?: string;
    cookie?: string;
    body?: unknown;
    rawBody?: { payload: string; contentType: string };
  }) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      remoteAddress: `198.51.100.${++clients % 250}`,
      headers: {
        ...SPA_HEADERS,
        ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
        ...(options.rawBody ? { 'content-type': options.rawBody.contentType } : {}),
      },
      ...(options.cookie ? { cookies: { kb_refresh: options.cookie } } : {}),
      ...(options.body !== undefined ? { payload: options.body as object } : {}),
      ...(options.rawBody ? { payload: options.rawBody.payload } : {}),
    });

  async function tokenRows(): Promise<TokenRow[]> {
    const result = await observer.query<TokenRow>(
      'SELECT user_id, jti, family, revoked FROM refresh_tokens ORDER BY user_id, family, jti',
    );
    return result.rows;
  }

  const rowsOf = (rows: TokenRow[], account: Account) => rows.filter((row) => row.user_id === account.id);

  async function auditRows(): Promise<AuditRow[]> {
    const result = await observer.query<AuditRow>('SELECT id, user_id, action, metadata FROM audit_log');
    return result.rows;
  }

  /** Audit rows written since `before`, without ids, in a stable order. */
  async function auditDelta(before: AuditRow[]): Promise<Array<Omit<AuditRow, 'id'>>> {
    const known = new Set(before.map((row) => row.id));
    return (await auditRows())
      .filter((row) => !known.has(row.id))
      .map(({ user_id, action, metadata }) => ({ user_id, action, metadata }))
      .sort((x, y) => `${x.action}${JSON.stringify(x.metadata)}`.localeCompare(`${y.action}${JSON.stringify(y.metadata)}`));
  }

  /** The two rows every revoking sign-out of `account` writes, in `auditDelta` order. */
  const signOutAudit = (account: Account) => [
    { user_id: account.id, action: 'LOGOUT', metadata: {} },
    { user_id: account.id, action: 'SESSION_REVOKED', metadata: { reason: 'logout' } },
  ];

  /** Runs `request` and asserts the refusal: 409 with its code, no Set-Cookie, no row or audit change. */
  async function expectRefused(request: () => Promise<Reply>): Promise<void> {
    const rowsBefore = await tokenRows();
    const auditBefore = await auditRows();

    const reply = await request();

    expect(outcome(reply)).toEqual(REFUSED);
    expect(reply.headers['set-cookie']).toBeUndefined();
    expect(await tokenRows()).toEqual(rowsBefore);
    expect(await auditDelta(auditBefore)).toEqual([]);
  }

  /**
   * Records the text of every statement that updates `refresh_tokens` while
   * `operation` runs (a statement-level trigger reading `current_query()`).
   */
  async function refreshTokenUpdatesDuring(operation: () => Promise<void>): Promise<string[]> {
    await observer.query('CREATE TABLE e2179_token_updates (statement TEXT NOT NULL)');
    await observer.query(
      `CREATE FUNCTION e2179_record_token_update() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN INSERT INTO e2179_token_updates (statement) VALUES (current_query()); RETURN NULL; END $$`,
    );
    await observer.query(
      `CREATE TRIGGER e2179_record_token_update AFTER UPDATE ON refresh_tokens
       FOR EACH STATEMENT EXECUTE FUNCTION e2179_record_token_update()`,
    );
    try {
      await operation();
      const recorded = await observer.query<{ statement: string }>('SELECT statement FROM e2179_token_updates');
      return recorded.rows.map((row) => row.statement);
    } finally {
      await observer.query('DROP TRIGGER IF EXISTS e2179_record_token_update ON refresh_tokens');
      await observer.query('DROP FUNCTION IF EXISTS e2179_record_token_update()');
      await observer.query('DROP TABLE IF EXISTS e2179_token_updates');
    }
  }

  beforeAll(async () => {
    await setupTestDb();
    observer = new pg.Client({ connectionString: process.env.POSTGRES_URL! });
    await observer.connect();
    app = await buildApp();
    await app.ready();
  }, 30_000);

  beforeEach(async () => {
    await truncateAllTables();
    a = await createAccount('signout_a');
    b = await createAccount('signout_b');
  });

  afterAll(async () => {
    await app?.close();
    await observer?.end();
    await teardownTestDb();
  });

  describe('a valid bearer of the named account signs that account out', () => {
    it.each([
      ['no cookie', async () => undefined],
      ['a rejected cookie (an access token)', async () => generateAccessToken(claimsOf(a))],
      ['a live cookie of the same account', async () => (await generateRefreshToken(claimsOf(a))).token],
      ['an unknown cookie of the same account', async () => unknownRefreshToken(a)],
    ])('with %s: all of its sessions revoked, cookie cleared, 200', async (_label, cookieOf) => {
      await generateRefreshToken(claimsOf(a));
      await generateRefreshToken(claimsOf(b));
      const cookie = await cookieOf();
      const auditBefore = await auditRows();

      const reply = await logout({ bearer: await generateAccessToken(claimsOf(a)), cookie, body: { expectedUserId: a.id } });

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(reply)).toBe(true);
      const rows = await tokenRows();
      expect(rowsOf(rows, a).length).toBeGreaterThan(0);
      expect(rowsOf(rows, a).every((row) => row.revoked)).toBe(true);
      expect(rowsOf(rows, b).map((row) => row.revoked)).toEqual([false]);
      expect(await auditDelta(auditBefore)).toEqual(signOutAudit(a));
    });

    it('with a revoked cookie of the same account: the bearer decides, no reuse audit and no family revocation runs', async () => {
      const consumed = await rotatedAway(a);
      await generateRefreshToken(claimsOf(a));
      await generateRefreshToken(claimsOf(b));
      const bearer = await generateAccessToken(claimsOf(a));
      const auditBefore = await auditRows();
      let reply!: Reply;

      const updates = await refreshTokenUpdatesDuring(async () => {
        reply = await logout({ bearer, cookie: consumed.token, body: { expectedUserId: a.id } });
      });

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(reply)).toBe(true);
      expect(updates).toHaveLength(1);
      expect(updates[0]).toContain('WHERE user_id = $1');
      const rows = await tokenRows();
      expect(rowsOf(rows, a).every((row) => row.revoked)).toBe(true);
      expect(rowsOf(rows, b).map((row) => row.revoked)).toEqual([false]);
      expect(await auditDelta(auditBefore)).toEqual(signOutAudit(a));
    });

    it('compares the named account without regard to letter case', async () => {
      await generateRefreshToken(claimsOf(a));

      const reply = await logout({
        bearer: await generateAccessToken(claimsOf(a)),
        body: { expectedUserId: a.id.toUpperCase() },
      });

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(rowsOf(await tokenRows(), a).map((row) => row.revoked)).toEqual([true]);
    });
  });

  describe('a presented credential of another account refuses the whole request', () => {
    it.each([
      ['live', async () => (await generateRefreshToken(claimsOf(b))).token],
      ['unknown', async () => unknownRefreshToken(b)],
      ['revoked', async () => (await rotatedAway(b)).token],
    ])('valid bearer of the named account, %s cookie of another account: 409, nothing changed', async (_label, cookieOf) => {
      await generateRefreshToken(claimsOf(a));
      await generateRefreshToken(claimsOf(b));
      const cookie = await cookieOf();
      const bearer = await generateAccessToken(claimsOf(a));

      await expectRefused(() => logout({ bearer, cookie, body: { expectedUserId: a.id } }));
    });

    it.each([
      ['no cookie', async () => undefined],
      ['a live cookie of another account', async () => (await generateRefreshToken(claimsOf(a))).token],
      ['a live cookie of the named account', async () => (await generateRefreshToken(claimsOf(b))).token],
    ])('valid bearer of another account with %s: 409, nothing changed', async (_label, cookieOf) => {
      await generateRefreshToken(claimsOf(a));
      await generateRefreshToken(claimsOf(b));
      const cookie = await cookieOf();
      const bearer = await generateAccessToken(claimsOf(a));

      // The tab names B; the bearer is A's.
      await expectRefused(() => logout({ bearer, cookie, body: { expectedUserId: b.id } }));
    });

    it.each([
      ['no bearer', async () => undefined],
      ['an expired bearer of the named account', async () => expiredAccessToken(a)],
    ])('%s, live cookie of another account: 409, nothing changed', async (_label, bearerOf) => {
      await generateRefreshToken(claimsOf(a));
      const presented = await generateRefreshToken(claimsOf(b));
      const bearer = await bearerOf();

      await expectRefused(() => logout({ bearer, cookie: presented.token, body: { expectedUserId: a.id } }));
    });

    it('no bearer, unknown cookie of another account: 409, nothing changed', async () => {
      await generateRefreshToken(claimsOf(a));
      await generateRefreshToken(claimsOf(b));
      const cookie = await unknownRefreshToken(b);

      await expectRefused(() => logout({ cookie, body: { expectedUserId: a.id } }));
    });

    it('no bearer, revoked cookie of another account whose family has a live successor: 409, the family is untouched', async () => {
      const consumed = await rotatedAway(b);
      await generateRefreshToken(claimsOf(a));
      const successorsBefore = (await tokenRows()).filter((row) => row.family === consumed.family);
      expect(successorsBefore.map((row) => row.revoked).sort()).toEqual([false, true]);

      await expectRefused(() => logout({ cookie: consumed.token, body: { expectedUserId: a.id } }));

      expect((await tokenRows()).filter((row) => row.family === consumed.family)).toEqual(successorsBefore);
    });
  });

  describe('without an accepted bearer, the cookie of the named account decides', () => {
    it.each([
      ['no bearer', async () => undefined],
      ['an expired bearer', async () => expiredAccessToken(a)],
    ])('%s, live cookie: all of its sessions revoked, cookie cleared, 200', async (_label, bearerOf) => {
      const presented = await generateRefreshToken(claimsOf(a));
      await generateRefreshToken(claimsOf(a));
      await generateRefreshToken(claimsOf(b));
      const bearer = await bearerOf();
      const auditBefore = await auditRows();

      const reply = await logout({ bearer, cookie: presented.token, body: { expectedUserId: a.id } });

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(reply)).toBe(true);
      const rows = await tokenRows();
      expect(rowsOf(rows, a).map((row) => row.revoked)).toEqual([true, true]);
      expect(rowsOf(rows, b).map((row) => row.revoked)).toEqual([false]);
      expect(await auditDelta(auditBefore)).toEqual(signOutAudit(a));
    });

    it('unknown cookie: nothing revoked, no audit, cookie cleared, 200', async () => {
      await generateRefreshToken(claimsOf(a));
      await generateRefreshToken(claimsOf(b));
      const cookie = await unknownRefreshToken(a);
      const rowsBefore = await tokenRows();
      const auditBefore = await auditRows();

      const reply = await logout({ cookie, body: { expectedUserId: a.id } });

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(reply)).toBe(true);
      expect(await tokenRows()).toEqual(rowsBefore);
      expect(await auditDelta(auditBefore)).toEqual([]);
    });

    it('revoked cookie: the reuse response revokes and reports its own family only, cookie cleared, 200', async () => {
      const consumed = await rotatedAway(a);
      const other = await generateRefreshToken(claimsOf(a));
      await generateRefreshToken(claimsOf(b));
      const auditBefore = await auditRows();

      const reply = await logout({ cookie: consumed.token, body: { expectedUserId: a.id } });

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(reply)).toBe(true);
      const rows = await tokenRows();
      expect(rows.filter((row) => row.family === consumed.family).every((row) => row.revoked)).toBe(true);
      expect(rows.filter((row) => row.family === other.family).map((row) => row.revoked)).toEqual([false]);
      expect(rowsOf(rows, b).map((row) => row.revoked)).toEqual([false]);
      expect(await auditDelta(auditBefore)).toEqual([
        {
          user_id: a.id,
          action: 'SESSION_REVOKED',
          metadata: { reason: 'token_reuse_detected', family: consumed.family, jti: consumed.jti },
        },
      ]);
    });

    it('a cookie that names nobody (wrong typ, expired, malformed) or none at all: nothing revoked, no audit, cookie cleared, 200', async () => {
      await generateRefreshToken(claimsOf(a));
      await generateRefreshToken(claimsOf(b));
      // Every one of these names B in its unverified claims; none may veto.
      const cookies = [
        await generateAccessToken(claimsOf(b)),
        await unknownRefreshToken(b, { typ: 'at+jwt' }),
        await unknownRefreshToken(b, { expiresAt: Math.floor(Date.now() / 1000) - 60 }),
        'not-a-jwt',
        undefined,
      ];
      const rowsBefore = await tokenRows();
      const auditBefore = await auditRows();

      const replies: Reply[] = [];
      for (const cookie of cookies) replies.push(await logout({ cookie, body: { expectedUserId: a.id } }));

      expect(replies.map(outcome)).toEqual(cookies.map(() => LOGGED_OUT));
      expect(replies.every(clearsRefreshCookie)).toBe(true);
      expect(await tokenRows()).toEqual(rowsBefore);
      expect(await auditDelta(auditBefore)).toEqual([]);
    });
  });

  it('an unexpected decoder fault (the secret cannot be obtained) answers the masked 500: no Set-Cookie, nothing revoked or audited', async () => {
    const presented = await generateRefreshToken(claimsOf(a));
    await generateRefreshToken(claimsOf(b));
    const rowsBefore = await tokenRows();
    const auditBefore = await auditRows();
    const secret = process.env.JWT_SECRET;
    let reply!: Reply;
    process.env.JWT_SECRET = 'too-short';
    try {
      reply = await logout({ cookie: presented.token, body: { expectedUserId: a.id } });
    } finally {
      process.env.JWT_SECRET = secret;
    }

    expect(outcome(reply)).toEqual(MASKED_500);
    expect(reply.headers['set-cookie']).toBeUndefined();
    expect(await tokenRows()).toEqual(rowsBefore);
    expect(await auditDelta(auditBefore)).toEqual([]);
  });

  describe('a body that is not a sign-out request is a 400 and nothing is done', () => {
    const multipart = 'multipart/form-data; boundary=X';
    it.each([
      ['JSON null', 'null', 'application/json', 'ValidationError'],
      ['a JSON array', '[]', 'application/json', 'ValidationError'],
      ['a JSON empty string', '""', 'application/json', 'ValidationError'],
      ['a JSON string', '"x"', 'application/json', 'ValidationError'],
      ['a JSON number', '42', 'application/json', 'ValidationError'],
      ['a non-UUID field', '{"expectedUserId":"not-a-uuid"}', 'application/json', 'ValidationError'],
      ['a numeric field', '{"expectedUserId":42}', 'application/json', 'ValidationError'],
      ['a null field', '{"expectedUserId":null}', 'application/json', 'ValidationError'],
      ['a non-empty text body', 'hello', 'text/plain', 'BadRequestError'],
      [
        'a multipart body with a field',
        '--X\r\nContent-Disposition: form-data; name="expectedUserId"\r\n\r\n0b9f8a3e-5c1d-4e2a-9f3b-7c6d5e4f3a2b\r\n--X--\r\n',
        multipart,
        'BadRequestError',
      ],
      [
        'a multipart body with a file and no field',
        '--X\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--X--\r\n',
        multipart,
        'BadRequestError',
      ],
      ['a multipart body with no parts', '--X--\r\n', multipart, 'BadRequestError'],
      ['an empty multipart body', '', multipart, 'BadRequestError'],
    ])('%s', async (_label, payload, contentType, error) => {
      const presented = await generateRefreshToken(claimsOf(a));
      const bearer = await generateAccessToken(claimsOf(a));
      const rowsBefore = await tokenRows();
      const auditBefore = await auditRows();

      const reply = await logout({ bearer, cookie: presented.token, rawBody: { payload, contentType } });

      expect(reply.statusCode).toBe(400);
      expect(reply.json()).toMatchObject({ error, statusCode: 400 });
      expect(reply.headers['set-cookie']).toBeUndefined();
      expect(await tokenRows()).toEqual(rowsBefore);
      expect(await auditDelta(auditBefore)).toEqual([]);
    });
  });

  describe('an unbound request keeps the legacy behaviour', () => {
    const emptyTextBody = { rawBody: { payload: '', contentType: 'text/plain' } };

    it.each([
      ['no body', {}],
      ['an empty text body', emptyTextBody],
      ['an empty text body with a charset', { rawBody: { payload: '', contentType: 'text/plain;charset=UTF-8' } }],
      ['an empty object', { body: {} }],
      ['an object without the field', { body: { reason: 'user' } }],
    ])('%s, bearer of one account and cookie of another: the bearer account is revoked and the other cookie cleared', async (_label, request) => {
      await generateRefreshToken(claimsOf(a));
      const presented = await generateRefreshToken(claimsOf(b));
      const auditBefore = await auditRows();

      const reply = await logout({ ...request, bearer: await generateAccessToken(claimsOf(a)), cookie: presented.token });

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(reply)).toBe(true);
      const rows = await tokenRows();
      expect(rowsOf(rows, a).map((row) => row.revoked)).toEqual([true]);
      expect(rowsOf(rows, b).map((row) => row.revoked)).toEqual([false]);
      expect(await auditDelta(auditBefore)).toEqual(signOutAudit(a));
    });

    it.each([
      ['no body', {}],
      ['an empty text body', emptyTextBody],
      ['an empty object', { body: {} }],
    ])('%s, cookie only: the cookie account is revoked', async (_label, request) => {
      await generateRefreshToken(claimsOf(a));
      const presented = await generateRefreshToken(claimsOf(b));

      const reply = await logout({ ...request, cookie: presented.token });

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      const rows = await tokenRows();
      expect(rowsOf(rows, a).map((row) => row.revoked)).toEqual([false]);
      expect(rowsOf(rows, b).map((row) => row.revoked)).toEqual([true]);
    });

    it('no body and no credentials: 200, cookie cleared, nothing revoked', async () => {
      await generateRefreshToken(claimsOf(a));
      const rowsBefore = await tokenRows();

      const reply = await logout({});

      expect(outcome(reply)).toEqual(LOGGED_OUT);
      expect(clearsRefreshCookie(reply)).toBe(true);
      expect(await tokenRows()).toEqual(rowsBefore);
    });
  });
});
