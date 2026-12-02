// Minimal child process for `privileged-client.routing.test.ts`. It loads only
// the privileged client (transpiled by the parent) and, for the route under
// test, one ordinary request as positive control, then makes privileged calls
// with synthetic credentials. Its environment is built by the parent. It
// prints one JSON line and never prints a credential.
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const { MODE, CLIENT_MODULE, UNDICI_MODULE, ADMIN_URL, ADMIN_PASSWORD, PROBE_URL, OBSERVER_PORT } = process.env;
const settled = (promise) => promise.then(() => 'answered', () => 'failed');
const controls = {};

if (MODE === 'global') {
  // Global agent: every ordinary node:http request connects to the observer.
  class Redirecting extends http.Agent {
    createConnection(_options, callback) {
      return net.connect({ host: '127.0.0.1', port: Number(OBSERVER_PORT) }, callback);
    }
  }
  http.globalAgent = new Redirecting({ keepAlive: false });
  controls.globalAgent = await new Promise((done) => {
    http.get(`${PROBE_URL}/global-agent`, { signal: AbortSignal.timeout(5_000) }, (res) => {
      res.resume();
      res.on('end', () => done('answered'));
      res.on('error', () => done('failed'));
      res.on('close', () => done('failed'));
    }).on('error', () => done('failed'));
  });
  // Global dispatcher: npm undici fills the global-dispatcher slot the built-in fetch reads.
  const { ProxyAgent, setGlobalDispatcher } = await import(pathToFileURL(UNDICI_MODULE).href);
  setGlobalDispatcher(new ProxyAgent(`http://127.0.0.1:${OBSERVER_PORT}`));
  controls.globalDispatcher = await settled(fetch(`${PROBE_URL}/global-dispatcher`, { signal: AbortSignal.timeout(5_000) }));
} else {
  // Environment-proxy mode (set by the parent at this process's start).
  controls.envProxy = await settled(fetch(`${PROBE_URL}/env-proxy`, { signal: AbortSignal.timeout(5_000) }));
}

const { privilegedClient } = await import(pathToFileURL(CLIENT_MODULE).href);
const call = privilegedClient(ADMIN_URL, new AbortController().signal);
let privileged = 'answered';
try {
  const login = await call('Admin login', {
    method: 'POST', path: '/api/auth/login', body: { username: 'routing-admin', password: ADMIN_PASSWORD },
    expected: 200, timeoutMs: 5_000, readJson: true,
  });
  await call('Listing roles', {
    method: 'GET', path: '/api/roles', bearer: login.accessToken, expected: 200, timeoutMs: 5_000, readJson: true,
  });
} catch (error) {
  privileged = `failed: ${error.message}`;
}
process.stdout.write(`${JSON.stringify({ controls, privileged })}\n`);
