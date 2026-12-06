import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { insertTestRuntime, isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from './test-db-helper.js';
import { query } from './core/db/postgres.js';
import { buildAutoInstrumentationConfig, PG_SPAN_ERROR_STATUS } from './telemetry.js';

/**
 * Database spans must not leak the DB username (GHSA-qqmp-wf37-98f9:
 * `@opentelemetry/instrumentation-pg` ≤ 0.72 stamped every span with
 * `db.user`). Exercised end to end: the real auto-instrumentations, as
 * `startTelemetry()` configures them, record a real query against the test
 * database into an in-memory exporter.
 *
 * Runs in a child process because instrumentation only attaches if it is
 * registered before `pg` is first loaded — production guarantees that with the
 * `--import ./dist/telemetry-register.js` preload, and this vitest worker has
 * already loaded `pg` through test-setup.
 */
const dbAvailable = await isDbAvailable();
const backendDir = join(dirname(fileURLToPath(import.meta.url)), '..');

const PROBE = `
import { NodeSDK, tracing } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';

const exporter = new tracing.InMemorySpanExporter();
const processor = new tracing.SimpleSpanProcessor(exporter);
const sdk = new NodeSDK({
  serviceName: 'pg-span-probe',
  spanProcessors: [processor],
  instrumentations: [
    getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-fs': { enabled: false } }),
  ],
});
sdk.start();

// Dynamic on purpose: a static import would load pg before sdk.start().
const { default: pg } = await import('pg');
const client = new pg.Client({ connectionString: process.env.PROBE_POSTGRES_URL });
await client.connect();
await client.query('SELECT 1');
await client.end();

// Spans wait for the async resource detectors before they reach the exporter;
// reading without a flush races them and intermittently sees no spans at all.
await processor.forceFlush();
const spans = exporter.getFinishedSpans().map((span) => ({ name: span.name, attributes: span.attributes }));
await sdk.shutdown();
process.stdout.write(JSON.stringify(spans));
`;

interface ExportedSpan {
  name: string;
  kind: number;
  attributes: Record<string, unknown>;
}

describe.skipIf(!dbAvailable)('OpenTelemetry pg instrumentation', () => {
  it('records pg query spans without the database username', async () => {
    const postgresUrl = process.env.POSTGRES_URL!;
    const username = decodeURIComponent(new URL(postgresUrl).username);
    expect(username).not.toBe('');

    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', PROBE],
      { cwd: backendDir, env: { PATH: process.env.PATH, PROBE_POSTGRES_URL: postgresUrl } },
    );
    const spans: ExportedSpan[] = JSON.parse(stdout);

    const querySpan = spans.find((span) => span.name.startsWith('pg.query:'));
    expect(querySpan, `no pg.query span among ${spans.map((span) => span.name).join(', ')}`)
      .toBeDefined();

    const leaks = spans.flatMap((span) =>
      Object.entries(span.attributes)
        .filter(([key, value]) => key === 'db.user' || value === username)
        .map(([key]) => `${span.name} ${key}`),
    );
    expect(leaks).toEqual([]);
    expect(querySpan!.attributes['db.system.name']).toBe('postgresql');
  }, 60_000);
});

/**
 * A PostgreSQL client span that ends in error exports a fixed status message
 * (#2146, review C15). The pg instrumentation copies the driver's message into
 * the span status and ends the span before any application code sees the
 * error, and for a page write that message can quote the row: the pin of a
 * version restore, a history row with its body and storage digest.
 *
 * The child runs the real pg instrumentation with the configuration and the
 * boundary production uses (`buildAutoInstrumentationConfig`,
 * `withholdPgErrorText`), loaded from source through tsx, an in-memory
 * exporter and the test database. The refusals are the ones the restore
 * tests use: a trigger on the pin table whose message holds the pinned
 * storage, raised by the INSERT and, deferred, by COMMIT; and a trigger on
 * `page_versions` whose message holds the body and the digest. A second run
 * without the boundary is the control.
 */
const PG_ERROR_PROBE = `
import { NodeSDK, tracing } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { trace } from '@opentelemetry/api';
import { buildAutoInstrumentationConfig, withholdPgErrorText } from './src/telemetry.ts';

const input = JSON.parse(process.env.PROBE_INPUT);
const exporter = new tracing.InMemorySpanExporter();
const processor = new tracing.SimpleSpanProcessor(exporter);
const instrumentations = getNodeAutoInstrumentations(buildAutoInstrumentationConfig());
const sdk = new NodeSDK({
  serviceName: 'pg-error-probe',
  spanProcessors: [processor],
  instrumentations: [instrumentations],
});
sdk.start();
// What startTelemetry() does right after start(); the control run leaves it out.
if (input.withhold) withholdPgErrorText(instrumentations, trace.getTracerProvider());

// Dynamic on purpose: a static import would load pg before sdk.start().
const { default: pg } = await import('pg');
const client = new pg.Client({ connectionString: process.env.PROBE_POSTGRES_URL });
await client.connect();
const sqlStates = {};
const refused = async (name, run) => {
  try { await run(); sqlStates[name] = null; } catch (error) { sqlStates[name] = error.code ?? 'none'; }
};

await client.query('SELECT 1 AS control');
await client.query('BEGIN');
await refused('pinInsert', () => client.query(input.pinInsert, [input.intentAtInsert, input.storage, true]));
await client.query('ROLLBACK');
await client.query('BEGIN');
await client.query(input.pinInsert, [input.intentAtCommit, input.storage, false]);
await refused('pinCommit', () => client.query('COMMIT'));
await refused('digestWrite', () => client.query(input.digestWrite, [input.pageId, input.html, input.digest]));
await client.end();

await processor.forceFlush();
const spans = exporter.getFinishedSpans().map((span) => ({
  name: span.name,
  kind: span.kind,
  status: span.status,
  attributes: span.attributes,
  events: span.events.map((event) => ({ name: event.name, attributes: event.attributes })),
  links: span.links,
}));
await sdk.shutdown();
process.stdout.write(JSON.stringify({ sqlStates, spans }));
`;

interface ExportedPgSpan extends ExportedSpan {
  status: { code: number; message?: string };
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
}

describe.skipIf(!dbAvailable)('OpenTelemetry pg spans of a refused page write (#2146)', () => {
  const SENTINEL = 'SENTINEL-2146-span';
  const STORAGE = `<p>${SENTINEL} pinned storage</p>`;
  const HTML = `<p>${SENTINEL} body</p>`;
  const DIGEST = createHash('sha256').update(STORAGE, 'utf8').digest('hex');
  // The statements the restore issues: the pin of its intent, and the fill of a body-less history row.
  const PIN_INSERT = `INSERT INTO page_restore_recovery_inputs (intent_id, previous_storage, legacy_tasks) VALUES ($1, $2, $3)`;
  const DIGEST_WRITE = `UPDATE page_versions SET body_html = $2, body_text = 'text', source_storage_sha256 = $3
     WHERE page_id = $1 AND source = 'confluence' AND version_number = 2 AND body_html IS NULL`;
  let input: Record<string, unknown>;

  beforeAll(async () => {
    await setupTestDb();
    await truncateAllTables();
    const runtimeId = await insertTestRuntime();
    const page = await query<{ id: number }>(
      `INSERT INTO pages (source, confluence_id, space_key, title, body_html, body_text, version, remote_version)
       VALUES ('confluence', 'cf-span', 'DOCS', 'Traced', '<p>b</p>', 'b', 3, 3) RETURNING id`,
    );
    const pageId = page.rows[0]!.id;
    await query(`INSERT INTO page_versions (page_id, source, version_number, title) VALUES ($1, 'confluence', 2, 'v2')`, [pageId]);
    const intents = [randomUUID(), randomUUID()];
    for (const id of intents) {
      await query(
        `INSERT INTO page_write_intents (id, runtime_id, kind, page_ids, revisions, recovery_mode, effect)
         SELECT $1, $2, 'page.version_restore', ARRAY[p.id],
                jsonb_build_object(p.id::text, jsonb_build_object(
                  'contentRevision', p.content_revision::text, 'lifecycleRevision', p.lifecycle_revision::text)),
                'remote_conditional',
                jsonb_build_object('effectClass', 'remote', 'pageId', p.id, 'confluenceId', p.confluence_id,
                                   'expectedRemoteVersion', '3', 'intendedStateDigest', $4::text)
           FROM pages p WHERE p.id = $3`,
        [id, runtimeId, pageId, 'a'.repeat(64)],
      );
    }
    // As the restore tests' pin fixture: the message holds the pinned row.
    await query(
      `CREATE FUNCTION span_probe_refuse_pin() RETURNS trigger AS $$
       BEGIN RAISE EXCEPTION 'refused pin holding %', NEW.previous_storage USING ERRCODE = '23514'; END;
       $$ LANGUAGE plpgsql`,
    );
    await query(
      `CREATE TRIGGER span_probe_refuse_pin_insert BEFORE INSERT ON page_restore_recovery_inputs
         FOR EACH ROW WHEN (NEW.legacy_tasks) EXECUTE FUNCTION span_probe_refuse_pin()`,
    );
    await query(
      `CREATE CONSTRAINT TRIGGER span_probe_refuse_pin_commit AFTER INSERT ON page_restore_recovery_inputs
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NOT NEW.legacy_tasks) EXECUTE FUNCTION span_probe_refuse_pin()`,
    );
    await query(
      `CREATE FUNCTION span_probe_refuse_version() RETURNS trigger AS $$
       BEGIN
         RAISE EXCEPTION 'refused version holding % %', NEW.body_html, NEW.source_storage_sha256 USING ERRCODE = '23514';
       END;
       $$ LANGUAGE plpgsql`,
    );
    await query(
      `CREATE TRIGGER span_probe_refuse_version BEFORE UPDATE ON page_versions
         FOR EACH ROW EXECUTE FUNCTION span_probe_refuse_version()`,
    );
    input = {
      pinInsert: PIN_INSERT, digestWrite: DIGEST_WRITE, pageId, storage: STORAGE, html: HTML, digest: DIGEST,
      intentAtInsert: intents[0], intentAtCommit: intents[1],
    };
  });

  afterAll(async () => {
    await query('DROP TRIGGER IF EXISTS span_probe_refuse_version ON page_versions');
    await query('DROP TRIGGER IF EXISTS span_probe_refuse_pin_commit ON page_restore_recovery_inputs');
    await query('DROP TRIGGER IF EXISTS span_probe_refuse_pin_insert ON page_restore_recovery_inputs');
    await query('DROP FUNCTION IF EXISTS span_probe_refuse_version()');
    await query('DROP FUNCTION IF EXISTS span_probe_refuse_pin()');
    await teardownTestDb();
  });

  async function probe(withhold: boolean): Promise<{ stdout: string; sqlStates: Record<string, string | null>; spans: ExportedPgSpan[] }> {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', PG_ERROR_PROBE],
      {
        cwd: backendDir,
        // NODE_ENV: the logger `telemetry.ts` imports must not start its pretty-printing transport on this stdout.
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'production',
          PROBE_POSTGRES_URL: process.env.POSTGRES_URL,
          PROBE_INPUT: JSON.stringify({ ...input, withhold }),
        },
      },
    );
    return { stdout, ...(JSON.parse(stdout) as { sqlStates: Record<string, string | null>; spans: ExportedPgSpan[] }) };
  }

  const statementOf = (span: ExportedPgSpan): unknown => span.attributes['db.query.text'];
  const spanOf = (spans: ExportedPgSpan[], statement: string, nth = 0): ExportedPgSpan => {
    const found = spans.filter((span) => statementOf(span) === statement)[nth];
    if (!found) throw new Error(`No span ${nth} for ${statement} among ${spans.map((span) => span.name).join(', ')}`);
    return found;
  };

  it('exports ERROR with the fixed status message, and the sentinel in no status, event or attribute', async () => {
    const { stdout, sqlStates, spans } = await probe(true);

    // Each statement was refused by the server as arranged.
    expect(sqlStates).toEqual({ pinInsert: '23514', pinCommit: '23514', digestWrite: '23514' });
    const refused = [spanOf(spans, PIN_INSERT), spanOf(spans, 'COMMIT'), spanOf(spans, DIGEST_WRITE)];
    for (const span of refused) {
      expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: PG_SPAN_ERROR_STATUS });
      // The instrumentation's own exception event: the error type and the SQLSTATE, nothing of the message.
      expect(span.events).toEqual([{
        name: 'exception',
        attributes: { 'exception.message': "PostgreSQL error of type 'error' occurred (code: 23514)" },
      }]);
    }
    // The statement text is exported, the values bound to it are not.
    expect(spans.flatMap((span) => Object.keys(span.attributes)).filter((key) => /values|parameter/i.test(key))).toEqual([]);
    for (const hidden of [SENTINEL, DIGEST, 'refused pin holding', 'refused version holding']) {
      expect(stdout).not.toContain(hidden);
    }
  }, 60_000);

  it('is switched on by the application’s own start-up: the console export of a refused statement holds the fixed text', async () => {
    // No SDK of the test's own: `initTelemetry()` as the server calls it, with the console exporter an
    // operator gets when tracing is enabled without a collector.
    const script = `
      import { initTelemetry, shutdownTelemetry } from './src/telemetry.ts';
      const input = JSON.parse(process.env.PROBE_INPUT);
      await initTelemetry();
      const { default: pg } = await import('pg');
      const client = new pg.Client({ connectionString: process.env.PROBE_POSTGRES_URL });
      await client.connect();
      await client.query('BEGIN');
      await client.query(input.pinInsert, [input.intentAtInsert, input.storage, true]).then(
        () => { throw new Error('The pin INSERT was not refused'); },
        (error) => { if (error.code !== '23514') throw error; },
      );
      await client.query('ROLLBACK');
      await client.end();
      await shutdownTelemetry();
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', script],
      {
        cwd: backendDir,
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'production',
          OTEL_ENABLED: 'true',
          OTEL_METRICS_EXPORTER: 'none',
          PROBE_POSTGRES_URL: process.env.POSTGRES_URL,
          PROBE_INPUT: JSON.stringify(input),
        },
        maxBuffer: 16 * 1024 * 1024,
      },
    );

    // The refused statement's span was exported, in error, with the fixed text and without the row.
    expect(stdout).toContain('INSERT INTO page_restore_recovery_inputs');
    expect(stdout).toContain(PG_SPAN_ERROR_STATUS);
    expect(stdout).toContain("PostgreSQL error of type 'error' occurred (code: 23514)");
    for (const hidden of [SENTINEL, 'refused pin holding']) expect(stdout).not.toContain(hidden);
  }, 60_000);

  it('control: without the boundary the same spans carry the row, and a successful statement span is the same either way', async () => {
    const unprotected = await probe(false);
    const withheld = await probe(true);

    expect(unprotected.sqlStates).toEqual(withheld.sqlStates);
    expect(spanOf(unprotected.spans, PIN_INSERT).status)
      .toEqual({ code: SpanStatusCode.ERROR, message: `refused pin holding ${STORAGE}` });
    expect(spanOf(unprotected.spans, 'COMMIT').status)
      .toEqual({ code: SpanStatusCode.ERROR, message: `refused pin holding ${STORAGE}` });
    expect(spanOf(unprotected.spans, DIGEST_WRITE).status)
      .toEqual({ code: SpanStatusCode.ERROR, message: `refused version holding ${HTML} ${DIGEST}` });

    // Statements that succeeded: the control query, BEGIN, ROLLBACK and the pin INSERT that only COMMIT refused.
    const succeeded = (spans: ExportedPgSpan[]): ExportedPgSpan[] => [
      spanOf(spans, 'SELECT 1 AS control'), spanOf(spans, 'BEGIN'), spanOf(spans, 'ROLLBACK'), spanOf(spans, PIN_INSERT, 1),
    ];
    expect(succeeded(withheld.spans)).toEqual(succeeded(unprotected.spans));
    for (const span of succeeded(withheld.spans)) {
      expect(span.status).toEqual({ code: SpanStatusCode.UNSET });
      expect(span.events).toEqual([]);
      expect(span.kind).toBe(SpanKind.CLIENT);
    }
    // The PostgreSQL spans (connects included) are the same set in the same order; only the text of an error
    // differs. The socket spans beside them carry a local port that changes with every connection.
    const postgresSpans = (spans: ExportedPgSpan[]): unknown[] => spans
      .filter((span) => span.attributes['db.system.name'] === 'postgresql')
      .map((span) => [span.name, span.kind, span.status.code, span.attributes, span.events]);
    expect(postgresSpans(withheld.spans)).toEqual(postgresSpans(unprotected.spans));
    expect(postgresSpans(withheld.spans).length).toBeGreaterThanOrEqual(8);
  }, 120_000);
});

/**
 * Inbound query-string credentials must not reach exported spans
 * (GHSA-3v2p-hm54-8qcq: `@opentelemetry/instrumentation-http` < 0.222.0 put the
 * raw query into `url.query` on server spans; `url.full` exists on client spans only).
 * Exercise CE health, Enterprise OAuth/OIDC and upstream signature names
 * through the real HTTP instrumentation with the production config, a
 * loopback server and an in-memory exporter. No database or live tokens.
 *
 * Child process, same reason as above. The instrumentation patches `http` when
 * CommonJS code first `require`s it after the SDK started — which is what
 * Fastify does in production — so the probe loads it through `createRequire`
 * after `sdk.start()`; an ESM `import('node:http')` there produces no spans at
 * all. The probe request is a raw `node:net` socket so the test's own client
 * does not create a CLIENT span that would legitimately carry the URL.
 */
const HTTP_PROBE = `
import { createRequire } from 'node:module';
import { NodeSDK, tracing } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';

const exporter = new tracing.InMemorySpanExporter();
const processor = new tracing.SimpleSpanProcessor(exporter);
const sdk = new NodeSDK({
  serviceName: 'http-span-probe',
  spanProcessors: [processor],
  instrumentations: [getNodeAutoInstrumentations(JSON.parse(process.env.PROBE_INSTRUMENTATION_CONFIG))],
});
sdk.start();

// Like Fastify, load http through CommonJS require after sdk.start(): that is
// the load the instrumentation hooks (an ESM import of node:http is not).
const { createServer } = createRequire(import.meta.url)('http');
const net = createRequire(import.meta.url)('net');

const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end('{"ok":true}');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

const responseText = await new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1', () => {
    socket.write(
      'GET /api/internal/health?' + process.env.PROBE_QUERY + ' HTTP/1.1\\r\\n'
      + 'Host: 127.0.0.1:' + port + '\\r\\nConnection: close\\r\\n\\r\\n',
    );
  });
  let received = '';
  socket.on('data', (chunk) => { received += chunk; });
  socket.on('end', () => resolve(received));
  socket.on('error', reject);
});
await new Promise((resolve) => server.close(resolve));

await processor.forceFlush();
const spans = exporter.getFinishedSpans().map((span) => ({
  name: span.name,
  kind: span.kind,
  attributes: span.attributes,
  events: span.events,
  links: span.links,
  status: span.status,
}));
await sdk.shutdown();
process.stdout.write(JSON.stringify({ responded: responseText.startsWith('HTTP/1.1 200'), spans }));
`;

describe('OpenTelemetry HTTP server instrumentation', () => {
  it('redacts CE, Enterprise and signature query values while retaining diagnostic fields', async () => {
    const secret = `leak-marker-${randomUUID()}`;
    const protectedKeys = [
      'sig', 'Signature', 'AWSAccessKeyId', 'X-Goog-Signature',
      'X-Amz-Signature', 'X-Amz-Credential', 'X-Amz-Security-Token',
      'token', 'code', 'state', 'login_code',
    ];
    const query = new URLSearchParams({ view: 'full', error: 'access_denied' });
    for (const key of protectedKeys) query.append(key, `${secret}-${key}`);
    query.append('code', `${secret}-second-code`);
    // The probe receives the config as JSON, so it must be pure data: a
    // function-valued option (requestHook, …) would be dropped silently and
    // the test would stop exercising what production runs.
    const config = buildAutoInstrumentationConfig();
    expect(JSON.parse(JSON.stringify(config))).toEqual(config);

    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', HTTP_PROBE],
      {
        cwd: backendDir,
        env: {
          PATH: process.env.PATH,
          PROBE_QUERY: query.toString(),
          PROBE_INSTRUMENTATION_CONFIG: JSON.stringify(config),
        },
      },
    );
    const { responded, spans }: { responded: boolean; spans: ExportedSpan[] } = JSON.parse(stdout);
    expect(responded).toBe(true);

    const serverSpan = spans.find(
      (span) => span.kind === SpanKind.SERVER && span.attributes['url.path'] === '/api/internal/health',
    );
    expect(serverSpan, `no server span for /api/internal/health among ${spans.map((span) => span.name).join(', ')}`)
      .toBeDefined();
    expect(serverSpan!.attributes['url.query']).toEqual(expect.any(String));
    const exportedQuery = new URLSearchParams(serverSpan!.attributes['url.query'] as string);
    for (const key of protectedKeys) {
      expect(exportedQuery.get(key), key).toBe('REDACTED');
    }
    expect(exportedQuery.get('view')).toBe('full');
    expect(exportedQuery.get('error')).toBe('access_denied');

    expect(spans.some((span) => span.kind === SpanKind.CLIENT)).toBe(false);
    expect(stdout).not.toContain(secret);
  }, 60_000);
});
