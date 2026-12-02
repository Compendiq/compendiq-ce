import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { temporarySpaceRole } from './space-role';

let server: Server | undefined;

beforeEach(() => {
  vi.stubEnv('E2E_CI', '');
  vi.stubEnv('COLLAB_E2E_ADMIN', 'fixture_admin');
  vi.stubEnv('COLLAB_E2E_PASSWORD', 'TestPassword123!');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    server = undefined;
  }
});

type Row = { id: number; principalType: string; principalId: string; roleId: number };
type GrantMode = 'ok' | 'lost' | 'malformed' | 'missing-id' | 'refused';

const UNRELATED: Row = { id: 7, principalType: 'user', principalId: 'other-user', roleId: 5 };

/**
 * A fake admin API on loopback that keeps the space's assignments. `grant`
 * selects what happens to the POST: committed then answered normally, committed
 * then the connection dropped, committed with an unreadable or id-less 201, or
 * refused without committing.
 */
async function adminServer(options: { grant?: GrantMode; revoke?: number; deleteUser?: number | 'hang'; listHangsAfterGrant?: boolean; rows?: Row[] } = {}) {
  const calls: string[] = [];
  const rows: Row[] = [...(options.rows ?? [])];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}${body ? ` ${body}` : ''}`);
      res.setHeader('Content-Type', 'application/json');
      const send = (status: number, payload: unknown) => {
        res.statusCode = status;
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
      };
      if (req.method === 'POST' && req.url === '/api/auth/login') {
        send(200, { accessToken: 'admin-token', user: { id: 'admin-id', username: 'fixture_admin', role: 'admin' } });
      } else if (req.method === 'GET' && req.url === '/api/roles') {
        send(200, [{ id: 3, name: 'editor' }, { id: 5, name: 'viewer' }]);
      } else if (req.method === 'GET' && req.url === '/api/spaces/INLINE1/roles') {
        // A stalled read: never answer once the grant was issued.
        if (options.listHangsAfterGrant && calls.some(call => call.startsWith('POST /api/spaces/'))) return;
        send(200, rows.map(row => ({ ...row, spaceKey: 'INLINE1', principalName: null, roleName: 'viewer' })));
      } else if (req.method === 'POST' && req.url === '/api/spaces/INLINE1/roles') {
        const mode = options.grant ?? 'ok';
        if (mode === 'refused') return send(500, { message: 'grant refused' });
        const { principalType, principalId, roleId } = JSON.parse(body);
        rows.push({ id: 41, principalType, principalId, roleId });
        if (mode === 'lost') return req.socket.destroy();
        if (mode === 'malformed') return send(201, 'not json');
        send(201, mode === 'missing-id' ? { spaceKey: 'INLINE1' } : { id: 41 });
      } else if (req.method === 'DELETE' && req.url?.startsWith('/api/spaces/INLINE1/roles/')) {
        const id = Number(req.url.split('/').at(-1));
        const status = options.revoke ?? 200;
        if (status === 200) {
          const index = rows.findIndex(row => row.id === id);
          if (index < 0) return send(404, { message: 'Role assignment not found' });
          rows.splice(index, 1);
        }
        send(status, { message: status === 200 ? 'Role assignment removed' : 'revoke refused' });
      } else if (req.method === 'DELETE' && req.url === '/api/admin/users/user-1') {
        if (options.deleteUser === 'hang') return;
        const status = options.deleteUser ?? 204;
        res.statusCode = status;
        res.end(status === 204 ? undefined : JSON.stringify({ message: 'user delete refused' }));
      } else {
        send(404, {});
      }
    });
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  return { calls, rows, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const fixtureRole = (baseURL: string, role = 'viewer') =>
  temporarySpaceRole({ baseURL, spaceKey: 'INLINE1', userId: 'user-1', role });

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
    expect(calls.at(-1)).toBe('DELETE /api/spaces/INLINE1/roles/41');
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
    ['a committed grant whose response was lost', 'lost', /socket hang up|ECONNRESET|other side closed/i],
    ['a committed grant answered with an unreadable 201', 'malformed', /JSON|Unexpected token/],
    ['a committed grant answered with a 201 without id', 'missing-id', /no assignment id/],
  ])('settles %s by deleting only the fixture row, and keeps the grant error', async (_label, grant, cause) => {
    const { calls, rows, baseURL } = await adminServer({ grant, rows: [UNRELATED] });
    const role = fixtureRole(baseURL);
    const failure = await role.grant().then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/unknown outcome .*\(space INLINE1, user user-1, role viewer #5, assignment unknown\)/);
    expect(failure?.message).toMatch(cause);
    // Playwright's call log carries the admin's Authorization header; it must not reach the report.
    expect(failure?.message).not.toContain('admin-token');
    expect(failure?.message).not.toContain('Call log');
    await role.release();
    expect(rows).toEqual([UNRELATED]);
    const settlement = calls.slice(calls.findIndex(call => call.startsWith('POST /api/spaces/')) + 1);
    expect(settlement).toEqual([
      'GET /api/spaces/INLINE1/roles',
      'DELETE /api/spaces/INLINE1/roles/41',
      'GET /api/spaces/INLINE1/roles',
    ]);
  });

  it('settles a grant that never committed by deleting the fixture principal, and keeps the grant error', async () => {
    const { calls, rows, baseURL } = await adminServer({ grant: 'refused', rows: [UNRELATED] });
    const role = fixtureRole(baseURL);
    await expect(role.grant()).rejects.toThrow(/unknown outcome .*The grant failed: HTTP 500/);
    await role.release();
    expect(rows).toEqual([UNRELATED]);
    const settlement = calls.slice(calls.findIndex(call => call.startsWith('POST /api/spaces/')) + 1);
    expect(settlement).toEqual(['GET /api/spaces/INLINE1/roles', 'DELETE /api/admin/users/user-1']);
  });

  it('reports an unresolved settlement with the assignment and every failure', async () => {
    const { rows, baseURL } = await adminServer({ grant: 'lost', revoke: 500, deleteUser: 500 });
    const role = fixtureRole(baseURL);
    await expect(role.grant()).rejects.toThrow(/unknown outcome/);
    const failure = await role.release().then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/left work for a human \(space INLINE1, user user-1, role viewer #5, assignment #41\)/);
    expect(failure?.message).toMatch(/Revoking reconciled assignment #41 failed: HTTP 500/);
    expect(failure?.message).toMatch(/Deleting the fixture principal user-1 failed: HTTP 500/);
    expect(rows.map(row => row.id)).toEqual([41]);
  });

  it('surfaces a refused revoke of a confirmed grant instead of reporting the authority as removed', async () => {
    const { calls, baseURL } = await adminServer({ revoke: 500 });
    const role = fixtureRole(baseURL);
    await role.grant();
    await expect(role.release()).rejects.toThrow(/Revoking viewer failed \(space INLINE1, user user-1, role viewer #5, assignment #41\): The revoke failed: HTTP 500/);
    expect(calls.at(-1)).toBe('DELETE /api/spaces/INLINE1/roles/41');
  });

  // A broken per-call cap would leave release() waiting on Playwright's 30 s
  // default request timeout; the explicit test timeout turns that into a
  // failure instead of a hang. The relative deadlines themselves are proven by
  // the runner-level control, not by wall-clock assertions here.
  const HUNG_TEST_GUARD_MS = 5_000;

  it('cuts a stalled settlement read at the per-call cap and still deletes the principal', async () => {
    const { calls, baseURL } = await adminServer({ grant: 'lost', listHangsAfterGrant: true, rows: [UNRELATED] });
    const role = temporarySpaceRole({ baseURL, spaceKey: 'INLINE1', userId: 'user-1', role: 'viewer', operationTimeoutMs: 200 });
    await expect(role.grant()).rejects.toThrow(/unknown outcome/);
    const failure = await role.release().then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/left work for a human \(space INLINE1, user user-1, role viewer #5, assignment unknown\)/);
    expect(failure?.message).toMatch(/Listing assignments of INLINE1 failed: apiRequestContext\.get: Timeout 200ms exceeded/);
    expect(calls.at(-1)).toBe('DELETE /api/admin/users/user-1');
  }, HUNG_TEST_GUARD_MS);

  it('names the identity and every failure when every settlement call stalls', async () => {
    const { calls, baseURL } = await adminServer({ grant: 'lost', listHangsAfterGrant: true, deleteUser: 'hang' });
    const role = temporarySpaceRole({ baseURL, spaceKey: 'INLINE1', userId: 'user-1', role: 'viewer', operationTimeoutMs: 200 });
    await expect(role.grant()).rejects.toThrow(/unknown outcome/);
    const failure = await role.release().then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/left work for a human \(space INLINE1, user user-1, role viewer #5, assignment unknown\)/);
    expect(failure?.message).toMatch(/Listing assignments of INLINE1 failed: apiRequestContext\.get: Timeout 200ms exceeded/);
    expect(failure?.message).toMatch(/Deleting the fixture principal user-1 failed: apiRequestContext\.delete: Timeout 200ms exceeded/);
    expect(failure?.message).not.toContain('admin-token');
    expect(calls.at(-1)).toBe('DELETE /api/admin/users/user-1');
  }, HUNG_TEST_GUARD_MS);
});
