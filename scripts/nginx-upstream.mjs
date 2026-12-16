// HTTP fixture for nginx.test.ts. Report the raw target, not decoded URL parts.
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';

let requests = 0;
let publicScimHits = 0;
createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://backend');
  res.setHeader('X-Upstream-Target', req.url);
  res.setHeader('Content-Type', 'application/json');
  function send(status, payload) {
    res.writeHead(status).end(JSON.stringify(payload));
  }

  // Count live probes too, except for Compose's independent healthcheck.
  if (req.headers['x-nginx-test-healthcheck'] !== 'compose') res.setHeader('X-Upstream-Sequence', ++requests);
  if (pathname.startsWith('/api/health')) {
    if (searchParams.has('degraded')) return send(503, { status: 'degraded' });
    if (pathname === '/api/health' && req.headers.authorization === 'Bearer test-admin') {
      return send(200, { status: 'ok', services: { postgres: true } });
    }
    return send(200, { status: 'ok' });
  }
  if (pathname.startsWith('/api/admin/scim/')) return send(401, { message: 'Unauthorized' });
  // Both fixtures serve the public namespace. Only the current one also
  // implements the versioned route. Count public hits even on denied writes.
  const direct = /^\/scim\/v2(?:\/|$)/.test(pathname);
  if (direct) publicScimHits++;
  res.setHeader('X-Public-Scim-Hits', publicScimHits);
  const versioned = /^\/_edge\/v1\/scim\/v2(?:\/|$)/.test(pathname);
  if (!direct && !(versioned && process.env.NGINX_TEST_BACKEND === 'current')) {
    return send(404, { statusCode: 404 });
  }

  res.setHeader('Content-Type', 'application/scim+json');
  if (req.headers.authorization !== 'Bearer test-provisioning') return send(403, { status: '403' });
  send(req.method === 'POST' ? 201 : 200, {
    method: req.method,
    body: await text(req),
    type: req.headers['content-type'],
    accept: req.headers.accept,
    host: req.headers.host,
    proto: req.headers['x-forwarded-proto'],
    ip: req.headers['x-real-ip'],
    forwarded: req.headers['x-forwarded-for'],
  });
}).listen(3051);
