import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// Artifact and routing regressions for the privileged space-role fixture
// (#2120 review): real, trace-enabled Playwright runs of
// `trace-fixture/space-role.trace.ts` against a local fake admin API with
// disposable sentinel credentials. No sentinel may appear in the terminal
// output or in any produced file, including every entry of every trace
// archive; with Node's environment-proxy mode pointed at a local observer, no
// privileged request may reach it. Needs no browser and no stack.

let server: Server | undefined;
let observer: Server | undefined;
let outputDir: string | undefined;

afterEach(async () => {
  for (const open of [server, observer]) {
    if (!open) continue;
    open.closeAllConnections();
    await new Promise<void>(done => open.close(() => done()));
  }
  server = undefined;
  observer = undefined;
  if (outputDir) await rm(outputDir, { recursive: true, force: true });
  outputDir = undefined;
});

const token = (label: string) => `${label}-${randomBytes(12).toString('hex')}`;

async function fakeAdminApi(sentinel: { password: string; accessToken: string; cookie: string }) {
  const calls: string[] = [];
  const rows: Array<{ id: number; principalType: string; principalId: string; roleId: number }> = [];
  // Failure bodies echo every sentinel, as a careless backend or proxy might.
  const secretBody = JSON.stringify({
    message: 'refused',
    echo: { username: 'trace-admin', password: sentinel.password },
    accessToken: sentinel.accessToken,
    cookie: sentinel.cookie,
    diagnostic: `Error: refused\n    at handler (${sentinel.password})\n    at ${sentinel.accessToken}`,
  });
  server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}`);
      const authorized = req.headers.authorization === `Bearer ${sentinel.accessToken}`;
      res.setHeader('Content-Type', 'application/json');
      const send = (status: number, payload: string) => { res.statusCode = status; res.end(payload); };
      const refuse = (status: number) => {
        res.setHeader('Set-Cookie', `refreshToken=${sentinel.cookie}; HttpOnly`);
        send(status, secretBody);
      };
      const space = /^\/api\/spaces\/(TRACEOK|TRACEFAIL)\/roles(?:\/(\d+))?$/.exec(req.url ?? '');
      const granted = calls.some(call => call.startsWith('POST /api/spaces/TRACEFAIL/'));
      if (req.method === 'GET' && req.url === '/api/public-probe') {
        send(200, '{"ok":true}');
      } else if (req.method === 'POST' && req.url === '/api/auth/login') {
        if (JSON.parse(body).password !== sentinel.password) return refuse(401);
        res.setHeader('Set-Cookie', `refreshToken=${sentinel.cookie}; HttpOnly; Path=/api/auth`);
        send(200, JSON.stringify({ accessToken: sentinel.accessToken, user: { id: 'admin-id', username: 'trace-admin', role: 'admin' } }));
      } else if (!authorized) {
        refuse(401);
      } else if (req.method === 'GET' && req.url === '/api/roles') {
        send(200, JSON.stringify([{ id: 5, name: 'viewer' }]));
      } else if (space && space[1] === 'TRACEFAIL') {
        if (req.method === 'GET' && !granted) return send(200, '[]');
        refuse(500);
      } else if (space && req.method === 'GET') {
        send(200, JSON.stringify(rows.map(row => ({ ...row, spaceKey: 'TRACEOK' }))));
      } else if (space && req.method === 'POST') {
        const { principalType, principalId, roleId } = JSON.parse(body);
        rows.push({ id: 41, principalType, principalId, roleId });
        send(201, JSON.stringify({ id: 41, spaceKey: 'TRACEOK', principalType, principalId, roleId }));
      } else if (space && req.method === 'DELETE' && space[2] === '41') {
        rows.splice(0);
        send(200, '{"message":"Role assignment removed"}');
      } else if (req.method === 'DELETE' && req.url === '/api/admin/users/trace-user') {
        refuse(500);
      } else {
        send(404, '{}');
      }
    });
  });
  await new Promise<void>(done => server!.listen(0, '127.0.0.1', done));
  return { calls, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
}

/** Every file's bytes, with each `.zip` (trace) expanded entry by entry through `unzip -p`. */
async function artifactText(dir: string): Promise<{ files: string[]; traces: number; text: string }> {
  const files = await filesUnder(dir);
  let traces = 0;
  const parts: string[] = [];
  for (const file of files) {
    parts.push((await readFile(file)).toString('latin1'));
    if (file.endsWith('.zip')) {
      traces += 1;
      const unzipped = spawnSync('unzip', ['-p', file], { maxBuffer: 256 * 1024 * 1024 });
      if (unzipped.status !== 0) throw new Error(`unzip failed for ${file}: ${unzipped.status}`);
      parts.push(unzipped.stdout.toString('latin1'));
    }
  }
  return { files, traces, text: parts.join('\n') };
}

/** Runs the trace fixture in a child Playwright process; the environment is fixed at its start. */
async function runTraceFixture(env: Record<string, string>): Promise<{ exitCode: number | null; terminal: string }> {
  const child = spawn(process.execPath, [
    resolve('node_modules/@playwright/test/cli.js'), 'test', '--config', resolve('e2e/helpers/trace-fixture/playwright.config.ts'),
  ], {
    cwd: resolve('.'),
    env: { ...process.env, E2E_CI: '', CI: '', FORCE_COLOR: '0', COLLAB_E2E_ADMIN: 'trace-admin', ...env },
  });
  let terminal = '';
  child.stdout.on('data', chunk => { terminal += chunk; });
  child.stderr.on('data', chunk => { terminal += chunk; });
  const exitCode = await new Promise<number | null>(done => child.on('close', done));
  return { exitCode, terminal };
}

/** The run did what the scenarios intend: one passing case, one failing on purpose with only allowlisted errors. */
function expectScenarioOutcome(exitCode: number | null, terminal: string, calls: string[]) {
  expect(exitCode, terminal).toBe(1);
  expect(terminal).toMatch(/1 failed/);
  expect(terminal).toMatch(/1 passed/);
  expect(terminal).toMatch(/Granting viewer has an unknown outcome until release\(\) settles it \(space TRACEFAIL, user trace-user, role viewer #5, assignment unknown\): The grant failed: unexpected status \(expected HTTP 201, got 500\)/);
  expect(terminal).toMatch(/Settling an ambiguous grant left work for a human \(space TRACEFAIL, user trace-user, role viewer #5, assignment unknown\)/);
  expect(terminal).toMatch(/Deleting the fixture principal trace-user failed: unexpected status \(expected HTTP 204, got 500\)/);
  // The sentinels were really exercised: login with the sentinel password and
  // authenticated calls with the sentinel token reached the fake.
  expect(calls).toEqual(expect.arrayContaining([
    'POST /api/auth/login', 'GET /api/roles', 'POST /api/spaces/TRACEOK/roles', 'DELETE /api/spaces/TRACEOK/roles/41',
    'POST /api/spaces/TRACEFAIL/roles', 'DELETE /api/admin/users/trace-user',
  ]));
}

describe('privileged space-role traffic in Playwright artifacts', () => {
  it('keeps the admin password, token and cookie out of traces, reports and terminal output', async () => {
    const sentinel = { password: token('SENTINEL-PW'), accessToken: token('SENTINEL-TOKEN'), cookie: token('SENTINEL-COOKIE') };
    const visible = token('VISIBLE-MARKER');
    const { calls, baseURL } = await fakeAdminApi(sentinel);
    outputDir = await mkdtemp(join(tmpdir(), 'space-role-trace-'));
    const { exitCode, terminal } = await runTraceFixture({
      COLLAB_E2E_PASSWORD: sentinel.password,
      TRACE_FIXTURE_BASE_URL: baseURL,
      TRACE_FIXTURE_OUTPUT: outputDir,
      TRACE_FIXTURE_VISIBLE: visible,
    });
    expectScenarioOutcome(exitCode, terminal, calls);

    const artifacts = await artifactText(outputDir);
    // Positive control: traces exist and record ordinary Playwright requests,
    // so a privileged request through Playwright would have been found here.
    expect(artifacts.traces).toBeGreaterThanOrEqual(2);
    expect(artifacts.text).toContain(visible);
    for (const secret of Object.values(sentinel)) {
      expect(terminal.includes(secret), `terminal output contains ${secret.split('-').slice(0, 2).join('-')}`).toBe(false);
      expect(artifacts.text.includes(secret), `an artifact file contains ${secret.split('-').slice(0, 2).join('-')}`).toBe(false);
    }
  }, 120_000);

  // Node reads `NODE_USE_ENV_PROXY` only at process start, so this runs in the
  // spawned Playwright processes. The probe through the global `fetch` proves
  // the mode is live there and selects the observer even for this loopback URL.
  it('connects privileged requests directly even when the environment proxies loopback HTTP', async () => {
    const sentinel = { password: token('SENTINEL-PW'), accessToken: token('SENTINEL-TOKEN'), cookie: token('SENTINEL-COOKIE') };
    const { calls, baseURL } = await fakeAdminApi(sentinel);
    const seen: string[] = [];
    observer = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.statusCode = 200;
      res.end('{"proxied":true}');
    });
    observer.on('connect', (req: { url?: string }, socket: { destroy(): void }) => {
      seen.push(`CONNECT ${req.url}`);
      socket.destroy();
    });
    await new Promise<void>(done => observer!.listen(0, '127.0.0.1', done));
    const proxy = `http://127.0.0.1:${(observer.address() as AddressInfo).port}`;
    outputDir = await mkdtemp(join(tmpdir(), 'space-role-proxy-'));
    const { exitCode, terminal } = await runTraceFixture({
      COLLAB_E2E_PASSWORD: sentinel.password,
      TRACE_FIXTURE_BASE_URL: baseURL,
      TRACE_FIXTURE_OUTPUT: outputDir,
      TRACE_FIXTURE_PROXY_PROBE: '1',
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: proxy,
      http_proxy: proxy,
      HTTPS_PROXY: proxy,
      https_proxy: proxy,
      NO_PROXY: '',
      no_proxy: '',
    });
    // Positive control reached the observer; nothing privileged did.
    expect(seen).toEqual([`GET ${baseURL}/api/proxy-probe`]);
    expect(calls).not.toContain('GET /api/proxy-probe');
    expectScenarioOutcome(exitCode, terminal, calls);
  }, 120_000);
});
