import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// Artifact regression for the privileged space-role fixture (#2120 review): a
// real, trace-enabled Playwright run of `trace-fixture/space-role.trace.ts`
// against a local fake admin API with disposable sentinel credentials. No
// sentinel may appear in the terminal output or in any produced file,
// including every entry of every trace archive. Needs no browser and no stack.
// Routing is checked separately (`privileged-client.routing.test.ts`).

let server: Server | undefined;
let outputDir: string | undefined;

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>(done => server!.close(() => done()));
    server = undefined;
  }
  if (outputDir) await rm(outputDir, { recursive: true, force: true });
  outputDir = undefined;
});

const token = (label: string) => `${label}-${randomBytes(12).toString('hex')}`;

type Row = { id: number; spaceKey: string; principalType: string; principalId: string; roleId: number };

async function fakeAdminApi(sentinel: { password: string; accessToken: string; cookie: string }) {
  const calls: string[] = [];
  const rows: Row[] = [];
  let nextId = 41;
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
      const space = /^\/api\/spaces\/(TRACEOK|TRACEEARLY|TRACEFAIL)\/roles(?:\/(\d+))?$/.exec(req.url ?? '');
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
        send(200, JSON.stringify(rows.filter(row => row.spaceKey === space[1])));
      } else if (space && req.method === 'POST') {
        const { principalType, principalId, roleId } = JSON.parse(body);
        const row = { id: nextId++, spaceKey: space[1]!, principalType, principalId, roleId };
        rows.push(row);
        send(201, JSON.stringify(row));
      } else if (space && req.method === 'DELETE') {
        const index = rows.findIndex(row => row.spaceKey === space[1] && row.id === Number(space[2]));
        if (index < 0) return send(404, '{"message":"Role assignment not found"}');
        rows.splice(index, 1);
        send(200, '{"message":"Role assignment removed"}');
      } else if (req.method === 'DELETE' && req.url === '/api/admin/users/trace-user') {
        refuse(500);
      } else {
        send(404, '{}');
      }
    });
  });
  await new Promise<void>(done => server!.listen(0, '127.0.0.1', done));
  return { calls, rows, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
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

/**
 * Runs the trace fixture in a child Playwright process with an allowlisted
 * environment: nothing of the caller's CI, runner, proxy or Node settings is
 * passed on, so the child cannot pick up runner metadata or network routes.
 */
async function runTraceFixture(env: Record<string, string>): Promise<{ exitCode: number | null; terminal: string }> {
  const inherited = Object.fromEntries(['PATH', 'HOME', 'TMPDIR']
    .flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
  const child = spawn(process.execPath, [
    resolve('node_modules/@playwright/test/cli.js'), 'test', '--config', resolve('e2e/helpers/trace-fixture/playwright.config.ts'),
  ], {
    cwd: resolve('.'),
    env: { ...inherited, FORCE_COLOR: '0', COLLAB_E2E_ADMIN: 'trace-admin', ...env },
  });
  let terminal = '';
  child.stdout.on('data', chunk => { terminal += chunk; });
  child.stderr.on('data', chunk => { terminal += chunk; });
  const exitCode = await new Promise<number | null>(done => child.on('close', done));
  return { exitCode, terminal };
}

describe('privileged space-role traffic in Playwright artifacts', () => {
  it('keeps the admin password, token and cookie out of traces, reports and terminal output', async () => {
    const sentinel = { password: token('SENTINEL-PW'), accessToken: token('SENTINEL-TOKEN'), cookie: token('SENTINEL-COOKIE') };
    const visible = token('VISIBLE-MARKER');
    const { calls, rows, baseURL } = await fakeAdminApi(sentinel);
    outputDir = await mkdtemp(join(tmpdir(), 'space-role-trace-'));
    const { exitCode, terminal } = await runTraceFixture({
      COLLAB_E2E_PASSWORD: sentinel.password,
      TRACE_FIXTURE_BASE_URL: baseURL,
      TRACE_FIXTURE_OUTPUT: outputDir,
      TRACE_FIXTURE_VISIBLE: visible,
    });

    // The run did what the scenarios intend: two passing cases, one failing on
    // purpose with only allowlisted, identity-bearing errors.
    expect(exitCode, terminal).toBe(1);
    expect(terminal).toMatch(/1 failed/);
    expect(terminal).toMatch(/2 passed/);
    expect(terminal).toMatch(/Granting viewer has an unknown outcome until release\(\) settles it \(space TRACEFAIL, user trace-user, role viewer #5, assignment unknown\): The grant failed: unexpected status \(expected HTTP 201, got 500\)/);
    expect(terminal).toMatch(/Settling an ambiguous grant left work for a human \(space TRACEFAIL, user trace-user, role viewer #5, assignment unknown\)/);
    expect(terminal).toMatch(/Deleting the fixture principal trace-user failed: unexpected status \(expected HTTP 204, got 500\)/);
    // The sentinels were really exercised: login with the sentinel password and
    // authenticated calls with the sentinel token reached the fake.
    expect(calls).toEqual(expect.arrayContaining([
      'POST /api/auth/login', 'GET /api/roles', 'POST /api/spaces/TRACEOK/roles', 'DELETE /api/spaces/TRACEOK/roles/41',
      'POST /api/spaces/TRACEFAIL/roles', 'DELETE /api/admin/users/trace-user',
    ]));
    // The test's own release() settled; the fixture's teardown replayed it without a request.
    expect(calls.filter(call => call.includes('/TRACEEARLY/'))).toEqual([
      'GET /api/spaces/TRACEEARLY/roles', 'POST /api/spaces/TRACEEARLY/roles',
      'GET /api/spaces/TRACEEARLY/roles', 'DELETE /api/spaces/TRACEEARLY/roles/42',
    ]);
    expect(rows).toEqual([]);

    const artifacts = await artifactText(outputDir);
    // Positive control: traces exist and record ordinary Playwright requests,
    // so a privileged request through Playwright would have been found here.
    expect(artifacts.traces).toBeGreaterThanOrEqual(3);
    expect(artifacts.text).toContain(visible);
    for (const secret of Object.values(sentinel)) {
      expect(terminal.includes(secret), `terminal output contains ${secret.split('-').slice(0, 2).join('-')}`).toBe(false);
      expect(artifacts.text.includes(secret), `an artifact file contains ${secret.split('-').slice(0, 2).join('-')}`).toBe(false);
    }
  }, 120_000);
});
