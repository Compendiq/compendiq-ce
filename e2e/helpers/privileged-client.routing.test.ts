import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

// Routing regression for the privileged client: in a minimal child process
// (`routing-fixture/child.mjs`, loading only the client and a positive
// control) with an environment built here from scratch, a process-wide route
// that demonstrably catches an ordinary request must not catch a privileged
// one. Synthetic credentials only; every peer is a local server of this file.

const servers: Server[] = [];
let moduleDir: string;
let clientModule: string;
/** Every child started, with a promise of its exit. */
const children = new Map<ChildProcess, Promise<void>>();

beforeAll(async () => {
  // The client imports only Node built-ins, so its type-stripped form (Node's
  // own stripper, available from the supported floor 22.13) runs in a bare Node child.
  moduleDir = await mkdtemp(join(tmpdir(), 'privileged-client-'));
  clientModule = join(moduleDir, 'privileged-client.mjs');
  const source = await readFile(resolve('e2e/helpers/privileged-client.ts'), 'utf8');
  await writeFile(clientModule, stripTypeScriptTypes(source));
});

afterAll(async () => {
  await rm(moduleDir, { recursive: true, force: true });
});

afterEach(async () => {
  // Reap every child before its servers (and, after the last case, its module directory) go.
  for (const [child, exited] of children) {
    child.kill('SIGKILL');
    await exited;
  }
  children.clear();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
});

const sentinel = (label: string) => `${label}-${randomBytes(12).toString('hex')}`;

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The admin API the privileged calls are meant for. */
async function fakeAdminApi(password: string, accessToken: string) {
  const calls: string[] = [];
  const authority = await listen(createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}`);
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/auth/login' && JSON.parse(body).password === password) {
        res.end(JSON.stringify({ accessToken }));
      } else if (req.method === 'GET' && req.url === '/api/roles' && req.headers.authorization === `Bearer ${accessToken}`) {
        res.end('[]');
      } else {
        res.statusCode = 401;
        res.end('{}');
      }
    });
  }));
  return { calls, authority };
}

/**
 * Where a process-wide route points. Records the authority each request or
 * tunnel is addressed to and answers each exactly once with a terminal
 * response, so a client gives up instead of retrying.
 */
async function observer() {
  const seen: Array<{ method: string; authority: string }> = [];
  const server = createServer((req: IncomingMessage, res) => {
    const target = req.url?.startsWith('http://') ? new URL(req.url).host : req.headers.host ?? '';
    seen.push({ method: req.method ?? '', authority: target });
    res.writeHead(502, { 'content-length': '0', connection: 'close' });
    res.end();
  });
  server.on('connect', (req: IncomingMessage, socket: Socket) => {
    seen.push({ method: 'CONNECT', authority: req.url ?? '' });
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
  });
  const authority = await listen(server);
  return { seen, authority, port: authority.split(':')[1]! };
}

/** An authority of its own for the positive control; reached only if the global route was ignored. */
async function probe() {
  const direct: string[] = [];
  const authority = await listen(createServer((req, res) => {
    direct.push(`${req.method} ${req.url}`);
    res.end();
  }));
  return { direct, authority };
}

/** Below the cases' own 60 s timeout, so a stuck child fails its case instead of outliving it. */
const CHILD_DEADLINE_MS = 30_000;

async function runChild(env: Record<string, string>, testSignal: AbortSignal) {
  const lifetime = AbortSignal.any([testSignal, AbortSignal.timeout(CHILD_DEADLINE_MS)]);
  const child = spawn(process.execPath, [resolve('e2e/helpers/routing-fixture/child.mjs')], {
    env, signal: lifetime, killSignal: 'SIGKILL',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  let startFailure: NodeJS.ErrnoException | undefined;
  const exited = new Promise<number | null>((done) => {
    // Without a pid the process never started; otherwise the error is the abort, followed by 'close'.
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) {
        startFailure = error;
        done(null);
      }
    });
    child.on('close', code => done(code));
  });
  children.set(child, exited.then(() => undefined));
  const exitCode = await exited;
  if (startFailure) throw new Error(`The routing child did not start: ${startFailure.code ?? startFailure.message}`);
  if (lifetime.aborted) {
    throw new Error(`The routing child was killed (its ${CHILD_DEADLINE_MS} ms deadline passed or the test was aborted); stderr:\n${stderr}`);
  }
  return { exitCode, stdout, stderr, result: JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') };
}

async function scenario() {
  const password = sentinel('ROUTING-PW');
  const accessToken = sentinel('ROUTING-TOKEN');
  const admin = await fakeAdminApi(password, accessToken);
  const proxy = await observer();
  const control = await probe();
  const env = {
    CLIENT_MODULE: clientModule,
    ADMIN_URL: `http://${admin.authority}`,
    ADMIN_PASSWORD: password,
    PROBE_URL: `http://${control.authority}`,
    OBSERVER_PORT: proxy.port,
  };
  return { password, accessToken, admin, proxy, control, env };
}

const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
/** `NODE_USE_ENV_PROXY` exists from Node 22.21 on the 22 line and from Node 24.0. */
const envProxyMode = major >= 24 || (major === 22 && minor >= 21);

describe('privileged client routing', () => {
  it('ignores a redirected global agent and global dispatcher, and keeps credentials out of HTTP diagnostics', async ({ signal }) => {
    const { password, accessToken, admin, proxy, control, env } = await scenario();
    const { exitCode, stderr, result } = await runChild({
      ...env,
      MODE: 'global',
      // The routing control's undici is backend's declared dependency.
      UNDICI_MODULE: createRequire(resolve('backend/package.json')).resolve('undici'),
      NODE_DEBUG: 'http',
    }, signal);
    expect(exitCode, stderr).toBe(0);
    // Positive controls: an ordinary request through each global route reached the observer.
    expect(proxy.seen).toEqual([
      { method: 'GET', authority: control.authority },
      { method: 'CONNECT', authority: control.authority },
    ]);
    expect(control.direct).toEqual([]);
    // The privileged calls went straight to the admin API with the synthetic credentials.
    expect(result.privileged).toBe('answered');
    expect(admin.calls).toEqual(['POST /api/auth/login', 'GET /api/roles']);
    // Diagnostics were on (positive control) and carried neither credential.
    expect(stderr).toMatch(/^HTTP \d+: /m);
    expect(stderr.includes(accessToken), 'HTTP diagnostics contain the bearer token').toBe(false);
    expect(stderr.includes(password), 'HTTP diagnostics contain the password').toBe(false);
  }, 60_000);

  // Runs wherever the runtime has the mode; on CI it must run, so a CI runtime
  // without it fails here instead of skipping.
  it.skipIf(!envProxyMode && !process.env.CI)('ignores the environment-proxy mode (skipped below Node 22.21 / 24 outside CI)', async ({ signal }) => {
    expect(envProxyMode, `Node ${process.version} has no NODE_USE_ENV_PROXY; CI must run a runtime that does`).toBe(true);
    const { admin, proxy, control, env } = await scenario();
    const proxyURL = `http://${proxy.authority}`;
    const { exitCode, stderr, result } = await runChild({
      ...env,
      MODE: 'env-proxy',
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: proxyURL,
      http_proxy: proxyURL,
      HTTPS_PROXY: proxyURL,
      https_proxy: proxyURL,
      NO_PROXY: '',
      no_proxy: '',
    }, signal);
    expect(exitCode, stderr).toBe(0);
    // Positive control: the ordinary fetch was proxied, forwarded or tunnelled.
    expect(proxy.seen).toHaveLength(1);
    expect(proxy.seen[0]!.authority).toBe(control.authority);
    expect(control.direct).toEqual([]);
    expect(result.privileged).toBe('answered');
    expect(admin.calls).toEqual(['POST /api/auth/login', 'GET /api/roles']);
  }, 60_000);
});
