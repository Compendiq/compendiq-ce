import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';

// Exercise the shipped nginx process, SPA and Docker DNS with the worktree's
// config. Keep this separate from the frontend's Docker-free jsdom suite.
const project = `nginx-test-${randomUUID()}`;
function compose(...args: string[]) {
  return execFileSync('docker', ['compose', '-p', project, '-f', 'scripts/nginx.test.yml', ...args], {
    encoding: 'utf8',
    env: { ...process.env, COMPOSE_DISABLE_ENV_FILE: '1' },
  }).trim();
}

let origin: string;
beforeAll(() => {
  compose('up', '--pull', 'never', '--wait', '--wait-timeout', '20');
  origin = `http://${compose('port', 'frontend', '8081')}`;
}, 30_000);
afterAll(() => { compose('down', '--timeout', '1', '--volumes'); }, 30_000);

async function request(path: string, init?: RequestInit) {
  const response = await fetch(origin + path, { ...init, redirect: 'error', signal: AbortSignal.timeout(3000) });
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
  return response;
}

const scim = 'application/scim+json';
const provisioning = { accept: scim, authorization: 'Bearer test-provisioning' };
it.each(['/scim/v2', '/scim/v2?count=0', '/scim/v2/',
  '/scim/v2/ServiceProviderConfig', '/scim/v2/Users'])('passes upstream denial through at %s', async path => {
  const response = await request(path, { headers: { accept: scim } });
  expect(response.status).toBe(403);
  expect(response.headers.get('x-upstream-target')).toBe(path);
  expect(response.headers.get('content-type')).toBe(scim);
  expect(await response.json()).toEqual({ status: '403' });
});

function expectConsecutiveRequests(before: Response, after: Response) {
  const sequence = Number(before.headers.get('x-upstream-sequence'));
  expect(sequence).toBeGreaterThan(0);
  expect(Number(after.headers.get('x-upstream-sequence'))).toBe(sequence + 1);
}

it('rejects ambiguous SCIM prefixes without contacting the upstream', async () => {
  // Bracket the requests with canonical controls so even a discarded upstream
  // response would show up as a gap in the fixture's request sequence.
  const before = await request('/scim/v2');
  expect(before.status).toBe(403);
  const paths = ['/%73cim/v2/Users', '/scim/v%32', '/scim/v%32?count=0', '/scim//v2/Users', '/scim/v2%2FUsers'];
  for (const path of paths) {
    const response = await request(path, { headers: { accept: scim } });
    expect(response.status, path).toBe(400);
    expect(response.headers.has('x-upstream-target'), path).toBe(false);
  }
  const after = await request('/scim/v2?count=0', { headers: provisioning });
  expect(after.status).toBe(200);
  expect(after.headers.get('x-upstream-target')).toBe('/scim/v2?count=0');
  expectConsecutiveRequests(before, after);
});

it.each(['/scim/v2/ServiceProviderConfig', '/scim/v2/Users?filter=userName%20eq%20%22a%2Bb%22&count=2'])(
  'forwards provisioning credentials and query at %s', async path => {
    const response = await request(path, { headers: provisioning });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-upstream-target')).toBe(path);
    expect(response.headers.get('content-type')).toBe(scim);
    expect(await response.json()).toMatchObject({ method: 'GET', accept: scim });
  },
);

it('proxies an encoded, asset-shaped SCIM ID without rewriting or static caching', async () => {
  const path = '/scim/v2/Users/a%2Fb%20c.js?attributes=name%2Cactive';
  const body = '{"active":false}';
  const response = await request(path, {
    method: 'PATCH', headers: { ...provisioning, 'content-type': scim }, body,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('x-upstream-target')).toBe(path);
  expect(response.headers.get('cache-control')).toBeNull();
  const seen = await response.json();
  expect(seen).toMatchObject({ method: 'PATCH', type: scim, body, host: '127.0.0.1', proto: 'http' });
  expect(seen.ip).toBeTruthy();
  expect(seen.forwarded).toBe(seen.ip);
});

it.each(['/health', '/health/live', '/health/ready', '/health/start'])(
  'aliases %s to its exact API target', async path => {
    for (const target of [path, `/api${path}`]) {
      const response = await request(target);
      expect(response.status).toBe(200);
      expect(response.headers.get('x-upstream-target')).toBe(`/api${path}`);
      expect(await response.json()).toEqual({ status: 'ok' });
    }
    const query = '?check=a%2Fb&check=two';
    const response = await request(path + query);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-upstream-target')).toBe(`/api${path}${query}`);
  },
);

it('preserves admin authorization and a failing readiness response through both spellings', async () => {
  for (const prefix of ['', '/api']) {
    const admin = await request(`${prefix}/health`, { headers: { authorization: 'Bearer test-admin' } });
    expect(await admin.json()).toEqual({ status: 'ok', services: { postgres: true } });
    const ready = await request(`${prefix}/health/ready?degraded=1`);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toEqual({ status: 'degraded' });
  }
});

it('rejects nonliteral probe aliases without contacting the upstream', async () => {
  const before = await request('/api/health/live');
  expect(before.status).toBe(200);
  for (const path of ['/health//live', '/health/%6cive', '/health%2Fready?x=1', '/%68ealth', '/health/Live']) {
    const response = await request(path);
    expect(response.status, path).toBe(404);
    expect(response.headers.has('x-upstream-target'), path).toBe(false);
  }
  const after = await request('/health/live');
  expect(after.status).toBe(200);
  expectConsecutiveRequests(before, after);
});

it.each(['/health/', '/health/ready/', '/health/live.js', '/health/internal', '/health/not-a-probe'])(
  'rejects unsupported probe %s at the edge', async path => {
    const response = await request(path);
    expect(response.status).toBe(404);
    expect(response.headers.has('x-upstream-target')).toBe(false);
  },
);

it('leaves admin SCIM on the API proxy and ordinary API misses in JSON', async () => {
  const admin = await request('/api/admin/scim/tokens');
  expect(admin.status).toBe(401);
  expect(admin.headers.get('x-upstream-target')).toBe('/api/admin/scim/tokens');
  expect(await admin.json()).toEqual({ message: 'Unauthorized' });
  const miss = await request('/api/missing');
  expect(miss.status).toBe(404);
  expect(await miss.json()).toEqual({ statusCode: 404 });
});

it('preserves SPA deep links, namespace lookalikes and static assets', async () => {
  const index = await request('/');
  expect(index.status).toBe(200);
  expect(index.headers.get('content-type')).toContain('text/html');
  const html = await index.text();
  for (const path of ['/pages/42', '/healthy', '/scim/v20/Users', '/SCIM/v2/Users', '/internal/health']) {
    const response = await request(path);
    expect(response.status, path).toBe(200);
    expect(await response.text(), path).toBe(html);
  }
  const asset = await request('/logo.svg');
  expect(asset.status).toBe(200);
  expect(asset.headers.get('cache-control')).toContain('immutable');
});
