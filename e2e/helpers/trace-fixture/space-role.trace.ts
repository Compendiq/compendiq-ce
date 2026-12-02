import { expect } from '@playwright/test';
import { spaceRoleTest } from '../space-role';

// Scenarios for `space-role.artifacts.test.ts`, which serves the fake admin
// API, runs this file with tracing on and scans every artifact. The second
// case fails on purpose: its errors must reach the report without secrets.
const test = spaceRoleTest({ operationMs: 2_000, fixtureMs: 10_000 });
const baseURL = process.env.TRACE_FIXTURE_BASE_URL;

test('a confirmed grant is settled off the recorder', async ({ request, temporarySpaceRoles }) => {
  if (process.env.TRACE_FIXTURE_PROXY_PROBE) {
    // Routing run: the global `fetch` follows the environment proxy, which answers 200.
    expect((await fetch(`${baseURL}/api/proxy-probe`)).status).toBe(200);
  } else {
    // Positive control: an ordinary Playwright request is recorded in the trace.
    const probe = await request.get(`${baseURL}/api/public-probe`, {
      headers: { 'x-visible-marker': process.env.TRACE_FIXTURE_VISIBLE ?? '' },
    });
    expect(probe.status()).toBe(200);
  }
  const role = temporarySpaceRoles.create({ baseURL, spaceKey: 'TRACEOK', userId: 'trace-user', role: 'viewer' });
  await role.grant();
});

test('a refused grant and settlement report only allowlisted parts', async ({ temporarySpaceRoles }) => {
  const role = temporarySpaceRoles.create({ baseURL, spaceKey: 'TRACEFAIL', userId: 'trace-user', role: 'viewer' });
  await role.grant();
});
