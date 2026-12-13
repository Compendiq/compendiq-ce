import type * as Dns from 'node:dns';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loopbackOnlyLookup } from './privileged-client';
import { temporarySpaceRole } from './space-role';

// The helper resolves names through `node:dns` `lookup`. A case may make
// `localhost` resolve to chosen addresses; every other name, and every case
// that sets nothing, uses the real resolver. Node's own default lookup (used
// by a request without the helper's `lookup:` option) is not affected.
const resolution = vi.hoisted(() => ({
  localhost: undefined as Array<{ address: string; family: number }> | undefined,
  stubbed: 0,
}));
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof Dns>();
  const lookup = (hostname: string, options: unknown, callback?: unknown) => {
    const addresses = resolution.localhost;
    if (hostname !== 'localhost' || !addresses || typeof callback !== 'function') {
      return (actual.lookup as (...args: unknown[]) => void)(hostname, options, ...(callback === undefined ? [] : [callback]));
    }
    resolution.stubbed += 1;
    const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
    queueMicrotask(() => all ? callback(null, addresses) : callback(null, addresses[0]!.address, addresses[0]!.family));
  };
  return { ...actual, lookup, default: { ...actual, lookup } };
});

const servers: Server[] = [];

beforeEach(() => {
  vi.stubEnv('E2E_CI', '');
  vi.stubEnv('COLLAB_E2E_ADMIN', 'fixture_admin');
  vi.stubEnv('COLLAB_E2E_PASSWORD', 'TestPassword123!');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  resolution.localhost = undefined;
  resolution.stubbed = 0;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

type Row = { id: number; principalType: string; principalId: string; roleId: number };
type GrantMode = 'ok' | 'lost' | 'malformed' | 'missing-id' | 'refused' | { body: unknown };
type Route = 'login' | 'roles' | 'list' | 'grant' | 'revoke' | 'deleteUser';

const UNRELATED: Row = { id: 7, principalType: 'user', principalId: 'other-user', roleId: 5 };

/** Markers that a failure body, header or diagnostic may carry; none may reach an error message. */
const SECRETS = ['SECRET-PW-41', 'SECRET-TOKEN-42', 'SECRET-COOKIE-43', 'SECRET-STACK-44'];
const SECRET_BODY = JSON.stringify({
  message: 'refused',
  echo: { username: 'fixture_admin', password: SECRETS[0] },
  accessToken: SECRETS[1],
  diagnostic: `Error: refused\n    at handler (/srv/${SECRETS[3]}.js:1:1)\n    at next`,
});

/** A loopback server that only records what reaches it. */
async function recordingServer() {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.statusCode = 200;
    res.end('{}');
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { calls, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/**
 * A fake admin API on loopback that keeps the space's assignments. `grant`
 * selects what happens to the POST: committed then answered with the full
 * identity, committed then the connection dropped, committed with an
 * unreadable, id-less or custom 201, or refused without committing. `fail`
 * answers a route with that status and a secret-bearing body and cookie;
 * `redirect` answers a route with a 302 to `redirectTo`. `hold` withholds the
 * first answer of a route (a held grant is committed first) until `answerHeld()`;
 * `held.aborted` resolves when the client gives up on the held request.
 */
async function adminServer(options: {
  grant?: GrantMode;
  revoke?: number;
  deleteUser?: number | 'hang';
  listHangsAfterGrant?: boolean;
  hideAfterGrant?: boolean;
  rows?: Row[];
  fail?: Partial<Record<Route, number>>;
  redirect?: Route;
  redirectTo?: string;
  hold?: Route;
} = {}) {
  const calls: string[] = [];
  const rows: Row[] = [...(options.rows ?? [])];
  let holdUsed = false;
  let answerHeld = () => {};
  const received = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}${body ? ` ${body}` : ''}`);
      res.setHeader('Content-Type', 'application/json');
      const send = (status: number, payload: unknown) => {
        res.statusCode = status;
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
      };
      const route: Route | undefined =
        req.method === 'POST' && req.url === '/api/auth/login' ? 'login'
        : req.method === 'GET' && req.url === '/api/roles' ? 'roles'
        : req.method === 'GET' && req.url === '/api/spaces/INLINE1/roles' ? 'list'
        : req.method === 'POST' && req.url === '/api/spaces/INLINE1/roles' ? 'grant'
        : req.method === 'DELETE' && req.url?.startsWith('/api/spaces/INLINE1/roles/') ? 'revoke'
        : req.method === 'DELETE' && req.url === '/api/admin/users/user-1' ? 'deleteUser'
        : undefined;
      const granted = calls.some(call => call.startsWith('POST /api/spaces/'));
      if (route && options.redirect === route) {
        res.statusCode = 302;
        res.setHeader('Location', `${options.redirectTo}${req.url}`);
        return res.end();
      }
      if (route && route === options.hold && !holdUsed) {
        holdUsed = true;
        if (route === 'grant') rows.push({ id: 41, ...JSON.parse(body) });
        let answered = false;
        res.on('close', () => { if (!answered) aborted.resolve(); });
        answerHeld = () => {
          answered = true;
          if (!res.destroyed) respond(true);
        };
        received.resolve();
        return;
      }
      respond(false);

      function respond(committedEarly: boolean) {
        const failure = route ? options.fail?.[route] : undefined;
        // A failing list fails only after the grant, so the ownership snapshot stays healthy.
        if (failure && !(route === 'list' && !granted)) {
          res.setHeader('Set-Cookie', `refreshToken=${SECRETS[2]}; HttpOnly`);
          if (route === 'grant') rows.push({ id: 41, ...JSON.parse(body) });
          return send(failure, SECRET_BODY);
        }
        if (route === 'login') {
          res.setHeader('Set-Cookie', 'refreshToken=admin-refresh-cookie; HttpOnly');
          send(200, { accessToken: 'admin-token', user: { id: 'admin-id', username: 'fixture_admin', role: 'admin' } });
        } else if (route === 'roles') {
          send(200, [{ id: 3, name: 'editor' }, { id: 5, name: 'viewer' }]);
        } else if (route === 'list') {
          // A stalled read: never answer once the grant was issued.
          if (options.listHangsAfterGrant && granted) return;
          const visible = options.hideAfterGrant && granted ? rows.filter(row => row.id !== 41) : rows;
          send(200, visible.map(row => ({ ...row, spaceKey: 'INLINE1', principalName: null, roleName: 'viewer' })));
        } else if (route === 'grant') {
          const mode = options.grant ?? 'ok';
          if (mode === 'refused') return send(500, { message: 'grant refused' });
          const { principalType, principalId, roleId } = JSON.parse(body);
          if (!committedEarly) rows.push({ id: 41, principalType, principalId, roleId });
          if (mode === 'lost') return req.socket.destroy();
          if (mode === 'malformed') return send(201, 'not json');
          if (mode === 'missing-id') return send(201, { spaceKey: 'INLINE1', principalType, principalId, roleId });
          if (typeof mode === 'object') return send(201, mode.body);
          send(201, { id: 41, spaceKey: 'INLINE1', principalType, principalId, roleId, createdAt: '2026-12-02T00:00:00Z' });
        } else if (route === 'revoke') {
          const id = Number(req.url!.split('/').at(-1));
          const status = options.revoke ?? 200;
          if (status === 200) {
            const index = rows.findIndex(row => row.id === id);
            if (index < 0) return send(404, { message: 'Role assignment not found' });
            rows.splice(index, 1);
          }
          send(status, { message: status === 200 ? 'Role assignment removed' : 'revoke refused' });
        } else if (route === 'deleteUser') {
          if (options.deleteUser === 'hang') return;
          const status = options.deleteUser ?? 204;
          res.statusCode = status;
          res.end(status === 204 ? undefined : JSON.stringify({ message: 'user delete refused' }));
        } else {
          send(404, {});
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    calls,
    rows,
    baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    held: { received: received.promise, aborted: aborted.promise, answer: () => answerHeld() },
  };
}

const fixtureRole = (baseURL: string, role = 'viewer') =>
  temporarySpaceRole({ baseURL, spaceKey: 'INLINE1', userId: 'user-1', role });

const settlementCalls = (calls: string[]) => calls.slice(calls.findIndex(call => call.startsWith('POST /api/spaces/')) + 1);

/** Every message must be free of credentials, tokens, cookies and diagnostics. */
function expectNoSecrets(...messages: Array<string | undefined>) {
  for (const message of messages) {
    for (const marker of [...SECRETS, 'admin-token', 'admin-refresh-cookie', 'TestPassword123!']) {
      expect(message ?? '').not.toContain(marker);
    }
  }
}

describe('temporary space role fixture', () => {
  it('grants the requested role to the user and revokes exactly that assignment', async () => {
    const { calls, rows, baseURL } = await adminServer({ rows: [UNRELATED] });
    const role = fixtureRole(baseURL);
    await role.grant();
    expect(calls).toEqual([
      'POST /api/auth/login {"username":"fixture_admin","password":"TestPassword123!"}',
      'GET /api/roles',
      'GET /api/spaces/INLINE1/roles',
      'POST /api/spaces/INLINE1/roles {"principalType":"user","principalId":"user-1","roleId":5}',
    ]);
    await role.release();
    expect(settlementCalls(calls)).toEqual(['GET /api/spaces/INLINE1/roles', 'DELETE /api/spaces/INLINE1/roles/41']);
    expect(rows).toEqual([UNRELATED]);
  });

  it.each([
    ['a remote origin', 'https://compendiq.example.com'],
    ['plain HTTP on a non-loopback host', 'http://10.0.0.5:8081'],
    ['a loopback origin with credentials', 'http://admin:secret@127.0.0.1:8081'],
  ])('refuses %s outside E2E_CI before any admin request', async (_label, baseURL) => {
    const { calls } = await adminServer();
    expect(() => fixtureRole(baseURL)).toThrow(/loopback HTTP origin/);
    expect(calls).toEqual([]);
  });

  it('refuses a loopback target without explicit admin credentials before any request', async () => {
    const { calls, baseURL } = await adminServer();
    vi.stubEnv('COLLAB_E2E_PASSWORD', '');
    expect(() => fixtureRole(baseURL)).toThrow(/COLLAB_E2E_ADMIN and COLLAB_E2E_PASSWORD/);
    expect(calls).toEqual([]);
  });

  it('in E2E_CI mode refuses any target other than the validated E2E_BASE_URL', async () => {
    const { calls, baseURL } = await adminServer();
    vi.stubEnv('E2E_CI', '1');
    vi.stubEnv('E2E_BASE_URL', 'http://127.0.0.1:1');
    vi.stubEnv('POSTGRES_URL', 'postgresql://ci:ci@127.0.0.1:5433/kb_e2e');
    expect(() => fixtureRole(baseURL)).toThrow(/validated E2E_BASE_URL/);
    expect(calls).toEqual([]);
  });

  it('uses only the target and identity captured at creation, whatever the caller mutates later', async () => {
    const { calls, rows, baseURL } = await adminServer({ rows: [UNRELATED] });
    const elsewhere = await recordingServer();
    const options = { baseURL, spaceKey: 'INLINE1', userId: 'user-1', role: 'viewer' };
    const role = temporarySpaceRole(options);
    Object.assign(options, { baseURL: elsewhere.baseURL, spaceKey: 'OTHER', userId: 'user-2', role: 'editor' });
    await role.grant();
    await role.release();
    expect(elsewhere.calls).toEqual([]);
    expect(calls).toContain('POST /api/spaces/INLINE1/roles {"principalType":"user","principalId":"user-1","roleId":5}');
    expect(rows).toEqual([UNRELATED]);
  });

  it('rejects an unknown role before granting anything, and release has nothing to settle', async () => {
    const { calls, baseURL } = await adminServer();
    const role = fixtureRole(baseURL, 'auditor');
    await expect(role.grant()).rejects.toThrow(/auditor was not found/);
    await role.release();
    expect(calls.some(call => call.startsWith('POST /api/spaces/') || call.startsWith('DELETE'))).toBe(false);
  });

  it('refuses to grant when the principal already holds an assignment in the space, and leaves it', async () => {
    const existing: Row = { id: 9, principalType: 'user', principalId: 'user-1', roleId: 3 };
    const { calls, rows, baseURL } = await adminServer({ rows: [existing] });
    const role = fixtureRole(baseURL);
    await expect(role.grant()).rejects.toThrow(/failed before any write \(space INLINE1, user user-1, role viewer #5, assignment unknown\): Refusing to grant: the fixture principal already holds an assignment/);
    await role.release();
    expect(calls.some(call => call.startsWith('POST /api/spaces/') || call.startsWith('DELETE'))).toBe(false);
    expect(rows).toEqual([existing]);
  });

  it.each<[string, GrantMode, RegExp]>([
    ['a committed grant whose response was lost', 'lost', /The grant failed: connection failure$/],
    ['a committed grant answered with an unreadable 201', 'malformed', /The grant failed: malformed response$/],
    ['a committed grant answered with a 201 without id', 'missing-id', /does not confirm/],
    ['a 201 naming another principal type', { body: { id: 41, spaceKey: 'INLINE1', principalType: 'group', principalId: 'user-1', roleId: 5 } }, /does not confirm/],
    ['a 201 naming another principal', { body: { id: 41, spaceKey: 'INLINE1', principalType: 'user', principalId: 'other-user', roleId: 5 } }, /does not confirm/],
    ['a 201 naming another space', { body: { id: 41, spaceKey: 'OTHER', principalType: 'user', principalId: 'user-1', roleId: 5 } }, /does not confirm/],
    ['a 201 naming another role', { body: { id: 41, spaceKey: 'INLINE1', principalType: 'user', principalId: 'user-1', roleId: 3 } }, /does not confirm/],
    ['a 201 with id 0', { body: { id: 0, spaceKey: 'INLINE1', principalType: 'user', principalId: 'user-1', roleId: 5 } }, /does not confirm/],
    ['a 201 with a negative id', { body: { id: -41, spaceKey: 'INLINE1', principalType: 'user', principalId: 'user-1', roleId: 5 } }, /does not confirm/],
    ['a 201 pointing at the unrelated assignment', { body: { id: 7, spaceKey: 'INLINE1', principalType: 'user', principalId: 'other-user', roleId: 5 } }, /does not confirm/],
  ])('settles %s by deleting only the fixture row, and keeps the grant error', async (_label, grant, cause) => {
    const { calls, rows, baseURL } = await adminServer({ grant, rows: [UNRELATED] });
    const role = fixtureRole(baseURL);
    const failure = await role.grant().then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/unknown outcome .*\(space INLINE1, user user-1, role viewer #5, assignment unknown\)/);
    expect(failure?.message).toMatch(cause);
    expectNoSecrets(failure?.message);
    await role.release();
    expect(rows).toEqual([UNRELATED]);
    expect(settlementCalls(calls)).toEqual([
      'GET /api/spaces/INLINE1/roles',
      'DELETE /api/spaces/INLINE1/roles/41',
      'GET /api/spaces/INLINE1/roles',
    ]);
  });

  it('settles a grant that never committed by deleting the fixture principal, and keeps the grant error', async () => {
    const { calls, rows, baseURL } = await adminServer({ grant: 'refused', rows: [UNRELATED] });
    const role = fixtureRole(baseURL);
    await expect(role.grant()).rejects.toThrow(/unknown outcome .*The grant failed: unexpected status \(expected HTTP 201, got 500\)$/);
    await role.release();
    expect(rows).toEqual([UNRELATED]);
    expect(settlementCalls(calls)).toEqual(['GET /api/spaces/INLINE1/roles', 'DELETE /api/admin/users/user-1']);
  });

  it('reports an unresolved settlement with the assignment and every failure', async () => {
    const { rows, baseURL } = await adminServer({ grant: 'lost', revoke: 500, deleteUser: 500 });
    const role = fixtureRole(baseURL);
    await expect(role.grant()).rejects.toThrow(/unknown outcome/);
    const failure = await role.release().then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/left work for a human \(space INLINE1, user user-1, role viewer #5, assignment #41\)/);
    expect(failure?.message).toMatch(/Revoking reconciled assignment #41 failed: unexpected status \(expected HTTP 200, got 500\)/);
    expect(failure?.message).toMatch(/Deleting the fixture principal user-1 failed: unexpected status \(expected HTTP 204, got 500\)/);
    expect(rows.map(row => row.id)).toEqual([41]);
  });

  it('surfaces a refused revoke of a confirmed grant instead of reporting the authority as removed', async () => {
    const { calls, baseURL } = await adminServer({ revoke: 500 });
    const role = fixtureRole(baseURL);
    await role.grant();
    await expect(role.release()).rejects.toThrow(/Revoking viewer failed \(space INLINE1, user user-1, role viewer #5, assignment #41\): The revoke failed: unexpected status \(expected HTTP 200, got 500\)/);
    expect(calls.at(-1)).toBe('DELETE /api/spaces/INLINE1/roles/41');
  });

  it('deletes a confirmed id only when the list shows it for this principal and role', async () => {
    const { calls, rows, baseURL } = await adminServer({ rows: [UNRELATED], hideAfterGrant: true });
    const role = fixtureRole(baseURL);
    await role.grant();
    await expect(role.release()).rejects.toThrow(/Revoking viewer failed \(space INLINE1, user user-1, role viewer #5, assignment #41\): assignment #41 is not listed for this principal and role; nothing deleted/);
    expect(settlementCalls(calls)).toEqual(['GET /api/spaces/INLINE1/roles']);
    expect(rows.map(row => row.id)).toEqual([7, 41]);
  });

  it.each<[string, Partial<Record<Route, number>>, GrantMode | undefined, RegExp]>([
    ['a refused admin login', { login: 401 }, undefined, /Admin login failed: unexpected status \(expected HTTP 200, got 401\)/],
    ['a refused role list', { roles: 500 }, undefined, /Listing roles failed: unexpected status \(expected HTTP 200, got 500\)/],
    ['a refused grant', { grant: 500 }, undefined, /The grant failed: unexpected status \(expected HTTP 201, got 500\)/],
    ['a refused settlement list', { list: 500 }, 'lost', /Listing assignments of INLINE1 failed: unexpected status \(expected HTTP 200, got 500\)/],
    ['a refused principal deletion', { deleteUser: 500 }, 'refused', /Deleting the fixture principal user-1 failed: unexpected status \(expected HTTP 204, got 500\)/],
    ['a refused confirmed revoke', { revoke: 500 }, undefined, /The revoke failed: unexpected status \(expected HTTP 200, got 500\)/],
  ])('never copies a failure body, cookie or diagnostic into an error: %s', async (_label, fail, grant, expected) => {
    const { baseURL } = await adminServer({ fail, grant, rows: [UNRELATED] });
    const role = fixtureRole(baseURL);
    const grantFailure = await role.grant().then(() => null, (error: Error) => error);
    const releaseFailure = await role.release().then(() => null, (error: Error) => error);
    expect([grantFailure?.message, releaseFailure?.message].join('\n')).toMatch(expected);
    expectNoSecrets(grantFailure?.message, releaseFailure?.message);
  });

  it.each<[string, Route]>([
    ['the admin login', 'login'],
    ['the grant', 'grant'],
  ])('treats a redirect of %s as a failure and does not follow it', async (_label, route) => {
    const elsewhere = await recordingServer();
    const { baseURL } = await adminServer({ redirect: route, redirectTo: elsewhere.baseURL });
    const role = fixtureRole(baseURL);
    const failure = await role.grant().then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/unexpected status \(expected HTTP 20[01], got 302\)/);
    await role.release().catch(() => undefined);
    expect(elsewhere.calls).toEqual([]);
  });

  // A broken per-call cap would leave release() waiting on a 30 s deadline;
  // the explicit test timeout turns that into a failure instead of a hang.
  // The relative deadlines themselves are proven by the runner-level control,
  // not by wall-clock assertions here.
  const HUNG_TEST_GUARD_MS = 5_000;

  it('cuts a stalled settlement read at the per-call cap and still deletes the principal', async () => {
    const { calls, baseURL } = await adminServer({ grant: 'lost', listHangsAfterGrant: true, rows: [UNRELATED] });
    const role = temporarySpaceRole({ baseURL, spaceKey: 'INLINE1', userId: 'user-1', role: 'viewer', operationTimeoutMs: 200 });
    await expect(role.grant()).rejects.toThrow(/unknown outcome/);
    const failure = await role.release().then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/left work for a human \(space INLINE1, user user-1, role viewer #5, assignment unknown\)/);
    expect(failure?.message).toMatch(/Listing assignments of INLINE1 failed: timeout/);
    expect(calls.at(-1)).toBe('DELETE /api/admin/users/user-1');
  }, HUNG_TEST_GUARD_MS);

  it('names the identity and every failure when every settlement call stalls', async () => {
    const { calls, baseURL } = await adminServer({ grant: 'lost', listHangsAfterGrant: true, deleteUser: 'hang' });
    const role = temporarySpaceRole({ baseURL, spaceKey: 'INLINE1', userId: 'user-1', role: 'viewer', operationTimeoutMs: 200 });
    await expect(role.grant()).rejects.toThrow(/unknown outcome/);
    const failure = await role.release().then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/left work for a human \(space INLINE1, user user-1, role viewer #5, assignment unknown\)/);
    expect(failure?.message).toMatch(/Listing assignments of INLINE1 failed: timeout/);
    expect(failure?.message).toMatch(/Deleting the fixture principal user-1 failed: timeout/);
    expectNoSecrets(failure?.message);
    expect(calls.at(-1)).toBe('DELETE /api/admin/users/user-1');
  }, HUNG_TEST_GUARD_MS);

  // release() is terminal: a pre-write request still pending when it starts is
  // aborted, teardown does not wait for its 30 s deadline (the guard above
  // fails the case if it did) and nothing happens on the handle's behalf later.
  it.each<[string, Route, string[], string]>([
    ['the login', 'login', ['POST /api/auth/login {"username":"fixture_admin","password":"TestPassword123!"}'], 'Admin login'],
    ['the roles read', 'roles', ['POST /api/auth/login {"username":"fixture_admin","password":"TestPassword123!"}', 'GET /api/roles'], 'Listing roles'],
    ['the ownership snapshot', 'list', [
      'POST /api/auth/login {"username":"fixture_admin","password":"TestPassword123!"}', 'GET /api/roles', 'GET /api/spaces/INLINE1/roles',
    ], 'Listing assignments of INLINE1'],
  ])('aborts %s on release() and never grants afterwards', async (_label, held, before, action) => {
    const { calls, rows, baseURL, held: request } = await adminServer({ hold: held, rows: [UNRELATED] });
    const role = fixtureRole(baseURL);
    const granting = role.grant().then(() => null, (error: Error) => error);
    await request.received;
    await role.release();
    await request.aborted;
    request.answer();
    const failure = await granting;
    expect(failure?.message).toMatch(new RegExp(`failed before any write \\(space INLINE1, user user-1, role viewer.*\\): ${action} failed: cancelled by release$`));
    expectNoSecrets(failure?.message);
    // Nothing after the held request: no read, no grant, no request carrying a late token.
    expect(calls).toEqual(before);
    expect(rows).toEqual([UNRELATED]);
    await expect(role.grant()).rejects.toThrow('grant() after release() is refused (space INLINE1, user user-1, role viewer');
    expect(calls).toEqual(before);
  }, HUNG_TEST_GUARD_MS);

  it('refuses grant() on a released handle without any request', async () => {
    const { calls, baseURL } = await adminServer();
    const role = fixtureRole(baseURL);
    await role.release();
    await expect(role.grant()).rejects.toThrow(/^grant\(\) after release\(\) is refused \(space INLINE1, user user-1, role viewer, assignment unknown\)\.$/);
    expect(calls).toEqual([]);
  });

  // A test may release early; the fixture's own teardown then calls release() again.
  it('replays a successful settlement to every later release() without a request', async () => {
    const { calls, rows, baseURL } = await adminServer({ rows: [UNRELATED] });
    const role = fixtureRole(baseURL);
    await role.grant();
    const first = role.release();
    expect(role.release()).toBe(first);
    await first;
    const settled = [...calls];
    await role.release();
    expect(calls).toEqual(settled);
    expect(settlementCalls(calls)).toEqual(['GET /api/spaces/INLINE1/roles', 'DELETE /api/spaces/INLINE1/roles/41']);
    expect(rows).toEqual([UNRELATED]);
  });

  it('replays a failed settlement, error included, to every later release() without a request', async () => {
    const { calls, baseURL } = await adminServer({ revoke: 500 });
    const role = fixtureRole(baseURL);
    await role.grant();
    const failure = await role.release().then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/^Revoking viewer failed \(space INLINE1, user user-1, role viewer #5, assignment #41\): The revoke failed: unexpected status \(expected HTTP 200, got 500\)$/);
    const settled = [...calls];
    const again = await role.release().then(() => null, (error: Error) => error);
    expect(again).toBe(failure);
    expect(calls).toEqual(settled);
  });

  it('still settles a grant POST that was in flight when release() started', async () => {
    const { calls, rows, baseURL, held: request } = await adminServer({ hold: 'grant', rows: [UNRELATED] });
    const role = fixtureRole(baseURL);
    const granting = role.grant().then(() => null, (error: Error) => error);
    await request.received;
    let postAborted = false;
    void request.aborted.then(() => { postAborted = true; });
    await role.release();
    expect(settlementCalls(calls)).toEqual([
      'GET /api/spaces/INLINE1/roles', 'DELETE /api/spaces/INLINE1/roles/41', 'GET /api/spaces/INLINE1/roles',
    ]);
    expect(rows).toEqual([UNRELATED]);
    request.answer();
    const failure = await granting;
    expect(postAborted).toBe(false);
    expect(failure?.message).toMatch(/unknown outcome until release\(\) settles it .*: release\(\) settled this grant while its POST was in flight\.$/);
    expect(settlementCalls(calls)).toHaveLength(3);
    expect(rows).toEqual([UNRELATED]);
  }, HUNG_TEST_GUARD_MS);
});

describe('privileged name resolution', () => {
  const resolveWith = (hostname: string, all: boolean) => new Promise<{ error: NodeJS.ErrnoException | null; result: unknown }>(done =>
    loopbackOnlyLookup(hostname, { all }, (error: NodeJS.ErrnoException | null, address: unknown) => done({ error, result: address })));

  it.each([false, true])('refuses a name that resolves outside loopback (all: %s)', async (all) => {
    // An IP literal resolves locally, standing in for a tampered `localhost` entry.
    const { error } = await resolveWith('192.0.2.10', all);
    expect(error?.code).toBe('ENOTLOOPBACK');
  });

  it.each([false, true])('accepts loopback addresses (all: %s)', async (all) => {
    const { error, result } = await resolveWith('127.0.0.1', all);
    expect(error).toBeNull();
    expect(all ? result : [result]).toEqual([all ? { address: '127.0.0.1', family: 4 } : '127.0.0.1']);
  });

  // Through the real privileged client: these fail if the request stops using
  // the helper's resolver, because Node's own lookup would ignore the stub.
  const viaLocalhost = (baseURL: string) => baseURL.replace('//127.0.0.1:', '//localhost:');

  it('sends nothing when localhost resolves outside loopback', async () => {
    resolution.localhost = [{ address: '192.0.2.10', family: 4 }];
    const { calls, baseURL } = await adminServer();
    const role = fixtureRole(viaLocalhost(baseURL));
    const failure = await role.grant().then(() => null, (error: Error) => error);
    expect(failure?.message).toBe(
      'Preparing to grant viewer failed before any write (space INLINE1, user user-1, role viewer, assignment unknown): Admin login failed: connection failure',
    );
    expect(resolution.stubbed).toBeGreaterThan(0);
    expect(calls).toEqual([]);
    await role.release();
    expect(calls).toEqual([]);
  });

  it('connects when localhost resolves to loopback', async () => {
    resolution.localhost = [{ address: '127.0.0.1', family: 4 }];
    const { calls, rows, baseURL } = await adminServer({ rows: [UNRELATED] });
    const role = fixtureRole(viaLocalhost(baseURL));
    await role.grant();
    await role.release();
    expect(resolution.stubbed).toBeGreaterThan(0);
    expect(calls.map(call => call.split(' ').slice(0, 2).join(' '))).toEqual([
      'POST /api/auth/login', 'GET /api/roles', 'GET /api/spaces/INLINE1/roles', 'POST /api/spaces/INLINE1/roles',
      'GET /api/spaces/INLINE1/roles', 'DELETE /api/spaces/INLINE1/roles/41',
    ]);
    expect(rows).toEqual([UNRELATED]);
  });
});
