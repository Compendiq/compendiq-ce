import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createClient } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool, getPool, query } from '../../../core/db/postgres.js';
import { CONFLUENCE_BINDING_LOCK_KEY, PAGE_LIFECYCLE_LOCK_KEY } from '../../../core/db/advisory-locks.js';
import { setAiPolicyEnforcementForTest } from '../../../core/services/ai-policy-activation.js';
import { ConfluenceObservationUnconfirmedError, reconcileDeferredIngestionPolicy } from '../../../core/services/ai-policy-deferred-ingestion.js';
import { updatePageAiPolicies } from '../../../core/services/ai-policy-service.js';
import { cancelPageWriteIntentBeforeEffect, reservePageWriteIntent } from '../../../core/services/page-write-admission.js';
import { setRedisClient } from '../../../core/services/redis-cache.js';
import { userCanAccessPage } from '../../../core/services/rbac-service.js';
import { _resetWebhookEmitHookForTests, setWebhookEmitHook } from '../../../core/services/webhook-emit-hook.js';
import { fenceTestRuntime, insertPreexistingLegacyRuntime, insertTestRuntime, isDbAvailable, setupTestDb, teardownTestDb,
  truncateAllTables, waitWhilePending } from '../../../test-db-helper.js';
import { isRedisAvailable } from '../../../test-redis-helper.js';
import { ConfluenceClient, type ConfluencePage } from './confluence-client.js';
import { resetRateLimiter, setRateLimit } from './confluence-rate-limiter.js';
import { __internal } from './sync-service.js';

const available = await isDbAvailable() && await isRedisAvailable();
const redis = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
const SPACE = 'REVIVAL-POLICY';
const RAW = '0002180';
const content = '/rest/api/content';
const article = `${content}/${RAW}`;
const search = `${content}/search`;
const attachments = `${article}/child/attachment`;
const paths: string[] = [];
const completed = vi.fn(async () => {});
let client: ConfluenceClient, gone: ConfluenceClient, admin: string, reader: string, id: number;
let page: ConfluencePage;
let listed: string[], modified: boolean, atGet: (() => Promise<void>) | undefined;
let atAttachments: (() => Promise<void>) | undefined;
let atListing: (() => Promise<void>) | undefined;
const server = createServer((req, res) => {
  const path = new URL(req.url!, 'http://fixture.test').pathname;
  paths.push(path);
  const respond = (status: number, value: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (req.method !== 'GET') return respond(405, {});
  if (path === search) return respond(200, { results: modified ? [{ id: RAW }] : [] });
  if (path === article || path === attachments || path === content) {
    void (async () => {
      if (path === article) { await atGet?.(); respond(200, page); }
      else if (path === attachments) { await atAttachments?.(); respond(200, { results: [] }); }
      else { await atListing?.(); respond(200, { results: listed.map(id => ({ id })) }); }
    })().catch(() => respond(500, {}));
    return;
  }
  respond(404, {}); // includes the separate purge principal's confirmed-gone GET
});

const current = () => query(`SELECT p.*, (SELECT encode(d.doc_state,'hex') FROM page_collaborative_docs d WHERE d.page_id=p.id) AS lineage
  FROM pages p WHERE p.id=$1`, [id]).then(r => r.rows[0]);
const observations = () => query(`SELECT id, policy, observed_revision, observed_by, observed_at, applied_at, applied_page_id
  FROM ai_policy_deferred_ingestion WHERE source='confluence' AND source_scope='shared' AND source_id=$1
  ORDER BY observed_revision, policy`, [RAW]).then(r => r.rows);
const cursor = () => query('SELECT last_synced FROM spaces WHERE space_key=$1', [SPACE]).then(r => r.rows[0]!.last_synced);
const history = () => query('SELECT * FROM page_versions WHERE page_id=$1', [id]).then(r => r.rows);
const walk = async (who: string) => {
  await redis.del(`sync:reconcile:${SPACE}`); // start the next eligible reconciliation cycle
  paths.length = 0;
  return __internal.syncSpace(client, who, SPACE, undefined, new Date(), new Map(), randomUUID());
};
const visit = (who: string) => __internal.syncPage(client, who, SPACE, page, new Date(), new Map(),
  { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 }, randomUUID());
const hide = () => query("UPDATE pages SET deleted_at=NOW()-interval '1 day' WHERE id=$1", [id]);
const label = (name?: string) => { page.metadata = { labels: { results: name ? [{ name }] : [] } }; };

/** Stop a real transaction at a PG lock. Verify that an independent reader
 * sees no provisional restoration, even when a statement subsequently fails. */
async function whileBlocked(keySql: string, params: unknown[], check: (release: () => Promise<unknown>) => Promise<void>) {
  const gate = await getPool().connect();
  try {
    await gate.query('BEGIN');
    const { rows: [holder] } = await gate.query('SELECT pg_backend_pid() AS pid');
    await gate.query(keySql, params);
    const work = walk(admin);
    void work.catch(() => undefined);
    try {
      await waitWhilePending(work, 'listing blocked at the fixture lock', async () =>
        (await query('SELECT 1 FROM pg_locks WHERE NOT granted AND locktype=\'advisory\' AND $1=ANY(pg_blocking_pids(pid))',
          [holder.pid])).rowCount !== 0);
      await check(async () => { await gate.query('ROLLBACK'); return work; });
    } finally { await gate.query('ROLLBACK'); await work.catch(() => undefined); }
  } finally { gate.release(); }
}

/** Recreate just this worker's pool; never change a role or database default. */
async function withPoolSetting(name: 'PG_STATEMENT_TIMEOUT' | 'PG_POOL_MAX', value: string, run: () => Promise<void>) {
  await closePool();
  vi.stubEnv(name, value);
  try { await run(); }
  finally { await closePool(); vi.unstubAllEnvs(); }
}

describe.skipIf(!available)('Confluence observation and restoration on real space walks', () => {
  beforeAll(async () => {
    await setupTestDb();
    await redis.connect(); setRedisClient(redis);
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP provider');
    const base = `http://127.0.0.1:${address.port}`;
    client = new ConfluenceClient(base, 'test'); gone = new ConfluenceClient(`${base}/gone`, 'test');
    setRateLimit(600);
  });
  afterAll(async () => {
    server.closeAllConnections();
    const closed = once(server, 'close');
    server.close(); await closed;
    setRedisClient(null); await redis.quit(); setRateLimit(60); resetRateLimiter(); await teardownTestDb();
  });
  beforeEach(async () => {
    await truncateAllTables(); await setAiPolicyEnforcementForTest(true);
    listed = [RAW]; modified = true; atGet = undefined; completed.mockClear(); setWebhookEmitHook(completed);
    atAttachments = atListing = undefined;
    page = { id: RAW, title: 'Original', type: 'page', status: 'current', version: { number: 1, when: '2026-11-10T10:00:00Z' },
      body: { storage: { value: '<p>old</p>' } }, ancestors: [] };
    const users = (await query<{ id: string; role: string }>(`INSERT INTO users (username, password_hash, role)
      VALUES ('restore-admin','unused','admin'),('restore-reader','unused','user') RETURNING id,role`)).rows;
    admin = users.find(u => u.role === 'admin')!.id; reader = users.find(u => u.role === 'user')!.id;
    await query(`INSERT INTO spaces (space_key, space_name, last_synced) VALUES ($1,'Restore',NOW()-interval '1 hour')`, [SPACE]);
    await query(`WITH r AS (INSERT INTO roles (name,display_name,is_system,permissions)
      VALUES ('restore-reader','Restore reader',FALSE,ARRAY['read']) RETURNING id)
      INSERT INTO space_role_assignments (space_key,principal_type,principal_id,role_id) SELECT $1,'user',$2,id FROM r`, [SPACE, reader]);
    await visit(admin);
    id = (await query('SELECT id FROM pages WHERE confluence_id=$1', [RAW])).rows[0]!.id;
    expect(await userCanAccessPage(reader, id)).toBe(true);
  });
  afterEach(async () => { _resetWebhookEmitHookForTests(); await setAiPolicyEnforcementForTest(false); });

  it.each(['provider pin', 'page lifecycle', 'exact tuple'] as const)(
    'a statement timeout at the restrictive preflight %s stops the walk without choosing a recorder', async lock => {
      label('no-ai'); await setAiPolicyEnforcementForTest(false);
      const before = await current(), start = await cursor();
      await withPoolSetting('PG_STATEMENT_TIMEOUT', '750', async () => {
        const holder = await getPool().connect();
        let work: Promise<void> | undefined;
        try {
          expect((await holder.query('SHOW statement_timeout')).rows).toEqual([{ statement_timeout: '750ms' }]);
          await holder.query('BEGIN');
          if (lock === 'provider pin') {
            await holder.query('SELECT pg_advisory_xact_lock($1,hashtext($2))', [CONFLUENCE_BINDING_LOCK_KEY, RAW]);
          } else if (lock === 'page lifecycle') {
            await holder.query('SELECT pg_advisory_xact_lock($1,$2)', [PAGE_LIFECYCLE_LOCK_KEY, id]);
          } else {
            await holder.query('SELECT id FROM pages WHERE id=$1 FOR UPDATE', [id]);
          }
          work = walk(reader);
          await waitWhilePending(work, `preflight blocked on ${lock}`, async () =>
            (await holder.query(`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount !== 0);
          await expect(work).rejects.toBeInstanceOf(ConfluenceObservationUnconfirmedError);
        } finally {
          await holder.query('ROLLBACK'); holder.release();
          await work?.catch(() => undefined);
        }
      });
      expect(paths).toEqual([search, article]); expect(completed).not.toHaveBeenCalled();
      expect(await cursor()).toEqual(start); expect(await current()).toEqual(before);
      expect(await observations()).toEqual([]);
    });

  it.each(['unchanged', 'jump decision', 'final jump'] as const)(
    'a timeout at the %s publication pin stops the walk before listing can revive at all', async phase => {
      await hide(); label('no-ai');
      if (phase !== 'unchanged') page.version.number++;
      const before = await current(), start = await cursor();
      await withPoolSetting('PG_STATEMENT_TIMEOUT', '750', async () => {
        const holder = await getPool().connect();
        const key = [CONFLUENCE_BINDING_LOCK_KEY, RAW];
        const pin = async () => { await holder.query('SELECT pg_advisory_lock($1,hashtext($2))', key); };
        // If the decision incorrectly continues, the weaker listing really can restore.
        atListing = async () => { await holder.query('SELECT pg_advisory_unlock($1,hashtext($2))', key); };
        let work: Promise<void> | undefined;
        try {
          expect((await holder.query('SHOW statement_timeout')).rows).toEqual([{ statement_timeout: '750ms' }]);
          if (phase === 'final jump') atAttachments = pin;
          else {
            await holder.query('BEGIN');
            await holder.query('LOCK TABLE page_embeddings IN ACCESS EXCLUSIVE MODE');
          }
          work = walk(admin);
          if (phase !== 'final jump') {
            // Neither the GET nor its restrictive preflight needs this lock.
            // Transfer the blocker to the exact key only once the decision starts.
            await waitWhilePending(work, 'decision waiting after preflight', async () => (await holder.query(
              `SELECT 1 FROM pg_locks WHERE NOT granted AND relation='page_embeddings'::regclass
               AND mode='AccessShareLock' AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount === 1);
            await pin(); await holder.query('COMMIT');
          }
          await waitWhilePending(work, `${phase} waiting for its publication pin`, async () => (await holder.query(
            `SELECT 1 FROM pg_locks w WHERE NOT w.granted AND w.locktype='advisory'
             AND w.classid=$1 AND w.objid=hashtext($2)::oid AND w.objsubid=2 AND pg_backend_pid()=ANY(pg_blocking_pids(w.pid))
             AND EXISTS (SELECT 1 FROM pg_locks g WHERE g.pid=w.pid AND g.granted
               AND g.relation='page_embeddings'::regclass AND g.mode='AccessShareLock')`, key)).rowCount === 1);
          await expect(work).rejects.toBeInstanceOf(ConfluenceObservationUnconfirmedError);
        } finally {
          await holder.query('ROLLBACK'); await holder.query('SELECT pg_advisory_unlock_all()');
          await work?.catch(() => undefined); holder.release();
        }
      });
      expect(paths).toEqual(phase === 'final jump' ? [search, article, attachments] : [search, article]);
      expect(await current()).toEqual(before); expect(await history()).toEqual([]); expect(await observations()).toEqual([]);
      expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
    });

  it.each(['no-ai', undefined])('child discovery fails after the final pin (source label: %s)', async name => {
    await hide(); label(name); page.version.number++;
    const start = await cursor(), before = await current();
    await withPoolSetting('PG_POOL_MAX', '1', async () => {
      // Arm only after attachment preparation, and fail only while this backend
      // holds the article's actual key. nextval survives the 22012 rollback.
      atAttachments = async () => {
        await query(`CREATE TEMP SEQUENCE discovery_fault;
          CREATE TEMP VIEW pages AS SELECT p.* FROM public.pages p
          WHERE CASE WHEN EXISTS (SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND granted
            AND locktype='advisory' AND classid=${CONFLUENCE_BINDING_LOCK_KEY} AND objsubid=2
            AND objid=hashtext(p.confluence_id)::oid)
          THEN 1 / (nextval('pg_temp.discovery_fault') - 1) >= 0 ELSE TRUE END`);
      };
      atListing = async () => { await query('DROP VIEW pg_temp.pages'); };
      if (name) await expect(walk(admin)).rejects.toBeInstanceOf(ConfluenceObservationUnconfirmedError);
      else await walk(admin);
      expect((await query('SELECT last_value,is_called FROM pg_temp.discovery_fault')).rows)
        .toEqual([{ last_value: '1', is_called: true }]);
    });
    expect(await observations()).toEqual([]); expect(await history()).toEqual([]);
    if (name) {
      expect(paths).toEqual([search, article, attachments]); expect(await current()).toEqual(before);
      expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
    } else {
      expect(paths).toEqual([search, article, attachments, content]);
      expect(await current()).toMatchObject({ id, deleted_at: null, ai_policy: 'all', version: before.version });
      expect(await cursor()).not.toEqual(start); expect(completed).toHaveBeenCalledOnce();
    }
  });

  it('a restrictive live observation without a usable savepoint does not fall through to listing', async () => {
    label('local-ai-only');
    const before = await current(), start = await cursor();
    await withPoolSetting('PG_POOL_MAX', '1', async () => {
      const conn = await getPool().connect();
      const send = conn.query.bind(conn) as (...args: unknown[]) => unknown;
      // PostgreSQL has no trigger on SAVEPOINT. Send a malformed savepoint
      // only at this boundary on the walker's connection; the server aborts the transaction.
      const fault = vi.spyOn(conn, 'query').mockImplementation(((...args: unknown[]) =>
        send(...(args[0] === 'SAVEPOINT observed_write' ? ['SAVEPOINT'] : args))) as typeof conn.query);
      conn.release();
      try {
        await expect(walk(admin)).rejects.toBeInstanceOf(ConfluenceObservationUnconfirmedError);
        expect(fault).toHaveBeenCalledWith('SAVEPOINT observed_write');
      } finally { fault.mockRestore(); }
    });
    expect(paths).toEqual([search, article]); expect(await current()).toEqual(before); expect(await observations()).toEqual([]);
    expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
  });

  it('an ordinary live content write failure after a restrictive GET remains a per-page failure', async () => {
    label('no-ai'); page.version.number++; page.body!.storage!.value = '<p>not published</p>';
    const before = await current(), start = await cursor();
    await query(`CREATE SEQUENCE content_fault;
      CREATE FUNCTION fail_content_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM 1 / (nextval('content_fault') - 1); RETURN NEW; END $$;
      CREATE TRIGGER fail_content_write BEFORE UPDATE OF body_storage ON pages FOR EACH ROW EXECUTE FUNCTION fail_content_write()`);
    try {
      await walk(admin);
      expect((await query('SELECT is_called FROM content_fault')).rows).toEqual([{ is_called: true }]);
      expect(await current()).toEqual(before); expect(await history()).toEqual([]); expect(await observations()).toEqual([]);
      expect(paths).toEqual([search, article, attachments, content]);
      expect(await cursor()).not.toEqual(start); expect(completed).toHaveBeenCalledOnce();
    } finally { await query('DROP TRIGGER fail_content_write ON pages; DROP FUNCTION fail_content_write(); DROP SEQUENCE content_fault'); }
  });

  it('a restrictive fresh publication with a busy creator parent still defers and permits listing', async () => {
    const parent = 'creator-parent';
    await query('UPDATE pages SET confluence_id=$1 WHERE id=$2', [parent, id]);
    page.ancestors = [{ id: parent, title: 'Parent' }]; listed.push(parent); label('no-ai');
    const digest = (s: string) => createHash('sha256').update(s).digest('hex');
    const effect = { effectClass: 'remote', parentPageId: id, parentConfluenceId: parent, spaceKey: SPACE,
      titleSha256: digest(page.title), storageSha256: digest(page.body!.storage!.value), initialPolicy: 'none', initialLabels: ['no-ai'] };
    await query(`INSERT INTO page_write_intents (id, runtime_id, actor_id, kind, page_ids, revisions, recovery_mode,
        effect, effect_started_at, remote_effect_started_at, remote_effects_completed_at, remote_terminal_result)
      SELECT gen_random_uuid(),$2,$3,'pages.create.confluence',ARRAY[id],jsonb_build_object(id::text,jsonb_build_object(
        'contentRevision',content_revision::text,'lifecycleRevision',lifecycle_revision::text)),'remote_terminal_only',
        $4,NOW(),NOW(),NOW(),jsonb_build_object('accepted',true,'confluenceId',$5::text,'expectedVersion',1)
      FROM pages WHERE id=$1`, [id, await insertTestRuntime(), admin, effect, RAW]);
    const start = await cursor(), before = await current();
    const holder = await getPool().connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM pages WHERE id=$1 FOR NO KEY UPDATE', [id]);
      await walk(admin);
      expect(paths).toEqual([search, article, attachments, content]);
      expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
      expect(await current()).toEqual(before);
      expect((await query('SELECT id FROM pages WHERE confluence_id=$1', [RAW])).rows).toEqual([]);
      expect(await observations()).toEqual([]);
    } finally { await holder.query('ROLLBACK'); holder.release(); }
  });

  it('does not use the first restrictive fold when the read under the provider pin fails', async () => {
    label('no-ai'); await setAiPolicyEnforcementForTest(false);
    await expect(visit(reader)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    const debt = await observations(), start = await cursor(), before = await current();
    label(); page.version.number++; // only the committed pending row makes the first fold restrictive
    await withPoolSetting('PG_POOL_MAX', '1', async () => {
      // Shadow the read only on the walker's session. The first SELECT sees
      // the real pending policy. Under the pin, the next one divides by zero;
      // its sequence increment survives rollback and witnesses that branch.
      await query(`CREATE TEMP SEQUENCE refold_fault;
        CREATE TEMP VIEW ai_policy_deferred_ingestion AS
          SELECT source, source_scope, source_id, applied_at,
            CASE WHEN EXISTS (SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND granted
              AND locktype='advisory' AND classid=${CONFLUENCE_BINDING_LOCK_KEY} AND objsubid=2)
            THEN (1 / (nextval('pg_temp.refold_fault') - 1))::text ELSE policy END AS policy
          FROM public.ai_policy_deferred_ingestion`);
      await expect(walk(reader)).rejects.toBeInstanceOf(ConfluenceObservationUnconfirmedError);
      expect((await query('SELECT is_called FROM pg_temp.refold_fault')).rows).toEqual([{ is_called: true }]);
    });
    expect(paths).toEqual([search, article]); expect(completed).not.toHaveBeenCalled();
    expect(await cursor()).toEqual(start); expect(await current()).toEqual(before);
    expect(await observations()).toEqual(debt);
  });

  it.each(['unchanged', 'unchanged overwrite', 'jump overwrite', 'runtime refusal'] as const)(
    '%s: keeps the tombstone and converges at none on an authorized listing without fetching the article', async branch => {
      const runtime = branch === 'runtime refusal' ? await insertPreexistingLegacyRuntime() : undefined;
      if (branch !== 'unchanged') {
        page.body!.storage!.value = '<p>changed upstream</p>';
        if (branch !== 'unchanged overwrite') page.version.number++;
        // Both content paths have real local history and lineage to protect.
        await query(`UPDATE pages SET last_synced=NOW()-interval '2 hours',local_modified_at=NOW(),local_modified_by=$2
          WHERE id=$1`, [id, admin]);
      }
      await query("UPDATE pages SET summary_text='original summary' WHERE id=$1", [id]);
      await query(`INSERT INTO page_collaborative_docs (page_id,doc_state) VALUES ($1,'\\x1234')`, [id]);
      await hide(); label('no-ai');
      await query(`INSERT INTO pages (confluence_id,space_key,title,deleted_at) VALUES ('clean',$1,'Clean',NOW()-interval '1 day')`, [SPACE]);
      listed.push('clean');
      const before = await current(); const start = await cursor();
      await walk(runtime ? admin : reader);
      expect(await current()).toEqual(before);
      expect(await history()).toEqual([]);
      expect(await observations()).toMatchObject([{ observed_by: runtime ? admin : reader, observed_revision: String(page.version.number),
        policy: 'none', applied_at: null, applied_page_id: null }]);
      const [debt] = await observations();
      expect((await query("SELECT deleted_at,ai_policy FROM pages WHERE confluence_id='clean'")).rows)
        .toEqual([{ deleted_at: null, ai_policy: 'all' }]);
      expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
      expect(paths).toEqual(branch === 'jump overwrite' || runtime ? [search, article, attachments, content] : [search, article, content]);

      modified = false; label(); if (runtime) await fenceTestRuntime(runtime);
      await walk(admin);
      expect(paths).toEqual([search, content]);
      expect(await current()).toMatchObject({ id, deleted_at: null, ai_policy: 'none', labels: ['no-ai'],
        ai_policy_revision: String(Number(before.ai_policy_revision) + 1), embedding_status: 'policy_blocked',
        summary_text: null, body_html: before.body_html, version: before.version, lineage: '1234' });
      expect(await history()).toEqual([]);
      expect(await observations()).toEqual([{ ...debt, applied_at: expect.any(Date), applied_page_id: id }]);
      expect(completed).toHaveBeenCalledOnce();
    });

  it('a purge fault after provisional restoration rolls back visibility and consumption', async () => {
    label('no-ai'); await hide(); await walk(reader);
    const before = await current(), debt = await observations(), start = await cursor();
    expect(debt).toMatchObject([{ policy: 'none', applied_at: null }]);
    modified = false; label();
    await query(`CREATE FUNCTION fail_list_purge() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      PERFORM pg_advisory_xact_lock(2180944); RAISE EXCEPTION 'purge fault'; END $$;
      CREATE TRIGGER fail_list_purge BEFORE DELETE ON page_embeddings FOR EACH STATEMENT EXECUTE FUNCTION fail_list_purge()`);
    try {
      await whileBlocked('SELECT pg_advisory_xact_lock(2180944)', [], async release => {
        expect(await current()).toEqual(before); expect(await observations()).toEqual(debt);
        await expect(release()).rejects.toMatchObject({ code: 'P0001' });
      });
      expect(await current()).toEqual(before); expect(await observations()).toEqual(debt);
      expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
    } finally { await query('DROP TRIGGER fail_list_purge ON page_embeddings; DROP FUNCTION fail_list_purge()'); }
  });

  it('does not run listing restoration if the observation from a refused overwrite fails at COMMIT', async () => {
    await hide(); label('no-ai'); page.body!.storage!.value = '<p>refused overwrite</p>';
    const before = await current(), start = await cursor();
    await query(`CREATE FUNCTION fail_refused_overwrite() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE CONSTRAINT TRIGGER fail_refused_overwrite
      AFTER INSERT ON ai_policy_deferred_ingestion DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_refused_overwrite()`);
    try {
      await expect(walk(reader)).rejects.toThrow('Could not confirm the deferred Confluence observation');
      expect(paths).toEqual([search, article]); expect(await current()).toEqual(before);
      expect(await observations()).toEqual([]); expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
    } finally { await query('DROP TRIGGER fail_refused_overwrite ON ai_policy_deferred_ingestion; DROP FUNCTION fail_refused_overwrite()'); }
  });

  it('uses the actual live policy, not a refusal estimated from the pre-GET policy', async () => {
    label('no-ai'); atGet = async () => {
      const result = await updatePageAiPolicies(admin, 'none', [{ pageId: id, expectedRevision: 0 }]);
      if (!result.ok) throw new Error('Could not set the fixture policy');
      await setAiPolicyEnforcementForTest(false);
    };
    await walk(reader);
    expect(await observations()).toEqual([]); expect(await current()).toMatchObject({ ai_policy: 'none', deleted_at: null });
    expect(completed).toHaveBeenCalledOnce();
  });

  it('classifies a late closed refusal after a formerly sufficient policy was relaxed and the row hidden', async () => {
    label('no-ai'); await visit(admin); await setAiPolicyEnforcementForTest(false);
    atGet = async () => {
      const result = await updatePageAiPolicies(admin, 'all', [{ pageId: id, expectedRevision: 1 }]);
      if (!result.ok) throw new Error('Could not relax the fixture policy');
      await hide();
    };
    const start = await cursor();
    await walk(reader);
    expect(await observations()).toMatchObject([{ observed_by: reader, policy: 'none', observed_revision: '1', applied_at: null }]);
    expect(await current()).toMatchObject({ ai_policy: 'all', deleted_at: expect.any(Date) });
    expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
  });

  describe.each([false, true])('late closed refusal on a live binding (consumed twin: %s)', consumed => {
    it.each(['unchanged', 'jump gate', 'final overwrite', 'final moved'] as const)(
      '%s: commits only ordinary rollout evidence; removing the label never reopens a twin', async branch => {
        label('no-ai');
        if (branch !== 'unchanged') page.version.number++;
        if (consumed) {
          await setAiPolicyEnforcementForTest(false);
          await expect(visit(admin)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
          await setAiPolicyEnforcementForTest(true);
          expect(await reconcileDeferredIngestionPolicy({ source: 'confluence', sourceScope: 'shared', sourceId: RAW,
            pageId: id, userId: admin })).toBe(1);
        } else {
          expect(await updatePageAiPolicies(admin, 'none', [{ pageId: id, expectedRevision: 0 }])).toMatchObject({ ok: true });
        }
        const previous = await observations();
        if (consumed) expect(previous).toMatchObject([{ applied_page_id: id, applied_at: expect.any(Date) }]);
        await setAiPolicyEnforcementForTest(false);
        await query(`INSERT INTO page_collaborative_docs (page_id,doc_state) VALUES ($1,'\\x1234')`, [id]);
        page.body!.storage!.value = '<p>incoming</p>';
        let relaxed = await current();
        const relax = async () => {
          expect(await updatePageAiPolicies(admin, 'all', [{ pageId: id, expectedRevision: 1 }])).toMatchObject({ ok: true });
          if (branch === 'final moved') await query('UPDATE pages SET remote_version=3 WHERE id=$1', [id]);
          relaxed = await current();
        };
        const final = branch.startsWith('final');
        if (final) atAttachments = relax; else atGet = relax;
        const start = await cursor();
        await walk(reader);
        expect(paths).toEqual(final ? [search, article, attachments, content] : [search, article, content]);
        expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
        expect(relaxed).toMatchObject({ id, deleted_at: null, ai_policy: 'all', lineage: '1234' });
        expect(await current()).toEqual(relaxed); expect(await history()).toEqual([]);
        expect((await query('SELECT * FROM pending_sync_versions')).rows).toEqual([]);
        const recorded = await observations();
        if (consumed) expect(recorded).toEqual(previous);
        else expect(recorded).toMatchObject([{ observed_by: reader, policy: 'none', observed_revision: String(page.version.number),
          applied_at: null, applied_page_id: null }]);

        atGet = atAttachments = undefined; label(); await setAiPolicyEnforcementForTest(true);
        await walk(admin);
        expect(await current()).toMatchObject({ id, deleted_at: null, ai_policy: consumed ? 'all' : 'none' });
        expect(await observations()).toEqual(consumed ? previous
          : [{ ...recorded[0], applied_page_id: id, applied_at: expect.any(Date) }]);
        expect(completed).toHaveBeenCalledOnce();
      });
  });

  it.each(['INSERT', 'COMMIT'])('a late stable observation fault at %s stops the walk before reconciliation', async fault => {
    label('no-ai'); await visit(admin); await setAiPolicyEnforcementForTest(false);
    atGet = async () => {
      expect(await updatePageAiPolicies(admin, 'all', [{ pageId: id, expectedRevision: 1 }])).toMatchObject({ ok: true });
    };
    const start = await cursor();
    await query(`CREATE FUNCTION fail_live_rollout() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$;
      CREATE ${fault === 'COMMIT' ? 'CONSTRAINT' : ''} TRIGGER fail_live_rollout AFTER INSERT ON ai_policy_deferred_ingestion
      ${fault === 'COMMIT' ? 'DEFERRABLE INITIALLY DEFERRED' : ''} FOR EACH ROW EXECUTE FUNCTION fail_live_rollout()`);
    try {
      await expect(walk(reader)).rejects.toThrow('Could not confirm the deferred Confluence observation');
      expect(await current()).toMatchObject({ id, ai_policy: 'all', deleted_at: null });
      expect(paths).toEqual([search, article]); expect(await observations()).toEqual([]);
      expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
    } finally { await query('DROP TRIGGER fail_live_rollout ON ai_policy_deferred_ingestion; DROP FUNCTION fail_live_rollout()'); }
  });

  it('preserves the stronger pending fold, not just the restrictive label on the live refusal', async () => {
    label('no-ai'); await setAiPolicyEnforcementForTest(false);
    await expect(visit(admin)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    const [previous] = await observations();
    await setAiPolicyEnforcementForTest(true);
    expect(await updatePageAiPolicies(admin, 'none', [{ pageId: id, expectedRevision: 0 }])).toMatchObject({ ok: true });
    await setAiPolicyEnforcementForTest(false); label('local-ai-only'); page.version.number++;
    atGet = async () => {
      expect(await updatePageAiPolicies(admin, 'all', [{ pageId: id, expectedRevision: 1 }])).toMatchObject({ ok: true });
    };
    const start = await cursor();
    await walk(reader);
    expect(await observations()).toEqual([previous, expect.objectContaining({ policy: 'none', observed_revision: '2',
      observed_by: reader, applied_page_id: null, applied_at: null })]);
    expect(await current()).toMatchObject({ ai_policy: 'all', deleted_at: null });
    expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
  });

  it('undoes an in-flight live overwrite if rollout closes at the policy publisher', async () => {
    await query(`INSERT INTO page_collaborative_docs (page_id,doc_state) VALUES ($1,'\\x1234')`, [id]);
    label('no-ai'); page.body!.storage!.value = '<p>incoming</p>'; page.version.number++;
    const before = await current(), start = await cursor();
    await query(`CREATE FUNCTION pause_live_overwrite() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(2180945); RETURN NEW; END $$;
      CREATE TRIGGER pause_live_overwrite BEFORE UPDATE OF body_storage ON pages FOR EACH ROW EXECUTE FUNCTION pause_live_overwrite()`);
    try {
      await whileBlocked('SELECT pg_advisory_xact_lock(2180945)', [], async release => {
        await setAiPolicyEnforcementForTest(false);
        await release();
      });
      expect(await current()).toEqual(before); expect(await history()).toEqual([]);
      expect(await observations()).toMatchObject([{ observed_by: admin, observed_revision: '2', policy: 'none', applied_at: null }]);
      expect(paths).toEqual([search, article, attachments, content]);
      expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
    } finally { await query('DROP TRIGGER pause_live_overwrite ON pages; DROP FUNCTION pause_live_overwrite()'); }
  });

  it.each(['stable', 'purged', 'rebound', 'hidden', 'commit fault'] as const)(
    'closed preflight: classifies a consumed twin on the actual %s binding', async branch => {
      label('no-ai'); await setAiPolicyEnforcementForTest(false);
      await expect(visit(reader)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
      await setAiPolicyEnforcementForTest(true); await visit(admin);
      const [applied] = await observations();
      expect(applied).toMatchObject({ applied_at: expect.any(Date), applied_page_id: id, observed_by: reader });
      expect(await updatePageAiPolicies(admin, 'all', [{ pageId: id, expectedRevision: 1 }])).toMatchObject({ ok: true });
      await setAiPolicyEnforcementForTest(false);
      const start = await cursor();
      atGet = async () => {
        if (branch === 'purged' || branch === 'commit fault') {
          await query("UPDATE pages SET deleted_at=NOW()-interval '31 days' WHERE id=$1", [id]);
          await __internal.purgeDeletedPages(gone, SPACE);
        } else if (branch === 'rebound') {
          await query('UPDATE pages SET confluence_id=$2 WHERE id=$1', [id, 'different']);
          await query('UPDATE pages SET confluence_id=$2 WHERE id=$1', [id, RAW]);
        } else if (branch === 'hidden') await hide();
        else await query("UPDATE pages SET title='Still the same binding', remote_version=3 WHERE id=$1", [id]);
      };
      if (branch === 'commit fault') await query(`CREATE FUNCTION fail_observation_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE CONSTRAINT TRIGGER fail_observation_commit
        AFTER UPDATE ON ai_policy_deferred_ingestion DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        WHEN (NEW.applied_at IS NULL) EXECUTE FUNCTION fail_observation_commit()`);
      try {
        if (branch === 'commit fault') await expect(walk(admin)).rejects.toThrow('Could not confirm the deferred Confluence observation');
        else await walk(admin);
        expect(await cursor()).toEqual(start); expect(completed).not.toHaveBeenCalled();
        expect((await query('SELECT * FROM pending_sync_versions')).rows).toEqual([]);
        expect(paths).not.toContain(attachments);
        if (branch === 'stable') {
          expect(await observations()).toEqual([applied]);
          expect(await current()).toMatchObject({ ai_policy: 'all', title: 'Still the same binding', remote_version: 3 });
        } else if (branch === 'commit fault') {
          expect(paths).not.toContain(content); // no listing after an unconfirmed commit
          expect(await observations()).toEqual([{ ...applied, applied_page_id: null }]);
        } else {
          const [pending] = await observations();
          expect(pending).toMatchObject({ id: applied.id, observed_by: admin, observed_revision: '1', policy: 'none',
            applied_at: null, applied_page_id: null });
          if (branch === 'purged') {
            expect(await current()).toBeUndefined(); atGet = undefined; label(); await setAiPolicyEnforcementForTest(true);
            await walk(admin);
            const replacement = (await query('SELECT id,ai_policy FROM pages WHERE confluence_id=$1', [RAW])).rows[0]!;
            expect(replacement.id).not.toBe(id); expect(replacement.ai_policy).toBe('none');
            expect(await observations()).toEqual([{ ...pending, applied_page_id: replacement.id, applied_at: expect.any(Date) }]);
          } else {
            expect(await current()).toMatchObject({ deleted_at: branch === 'hidden' ? expect.any(Date) : null,
              version: 1, ai_policy: 'all', title: 'Original' });
          }
        }
      } finally {
        if (branch === 'commit fault') await query('DROP TRIGGER fail_observation_commit ON ai_policy_deferred_ingestion; DROP FUNCTION fail_observation_commit()');
      }
    });

  it.each(['local-ai-only', undefined])('loss with a stronger pending aggregate records only the new labels (%s)', async name => {
    label('no-ai'); await setAiPolicyEnforcementForTest(false);
    await expect(visit(admin)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    const [first] = await observations(); label(name); page.version.number++;
    atGet = async () => { await hide(); };
    await walk(reader);
    const evidence = await observations();
    expect(evidence[0]).toEqual(first);
    expect(evidence.slice(1)).toEqual(name ? [expect.objectContaining({ policy: 'local_only', observed_revision: '2',
      observed_by: reader, applied_at: null })] : []);
    await walk(admin); expect(await observations()).toEqual(evidence); // a pending twin is not refreshed
    expect(await current()).toMatchObject({ ai_policy: 'all', deleted_at: expect.any(Date) });
  });

  it('keeps a sufficient closed observation pending and respects the grace period and a competing intent', async () => {
    label('no-ai'); await setAiPolicyEnforcementForTest(false);
    await expect(visit(reader)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    await setAiPolicyEnforcementForTest(true);
    expect(await updatePageAiPolicies(admin, 'none', [{ pageId: id, expectedRevision: 0 }])).toMatchObject({ ok: true });
    await hide(); modified = false; label(); const debt = await observations();
    const intent = await reservePageWriteIntent({ kind: 'pages.update.confluence', pageIds: [id], actorId: admin,
      effect: { effectClass: 'remote', confluenceId: RAW, expectedLocalVersion: 1, expectedRemoteVersion: 1 } });
    await walk(admin); expect((await current())!.deleted_at).not.toBeNull();
    expect(completed).toHaveBeenCalledOnce(); // listing-only refusal is not a global cursor hold
    await cancelPageWriteIntentBeforeEffect(intent);
    await query('UPDATE pages SET deleted_at=NOW() WHERE id=$1', [id]);
    await walk(admin); expect((await current())!.deleted_at).not.toBeNull(); expect(await observations()).toEqual(debt);
    await hide(); await setAiPolicyEnforcementForTest(false);
    await walk(reader); expect(await current()).toMatchObject({ ai_policy: 'none', deleted_at: null });
    expect(await observations()).toEqual(debt); expect(debt).toMatchObject([{ applied_at: null }]);
  });

  it('does not restore a later generation of the same listed raw ID and PK', async () => {
    await hide(); modified = false;
    await whileBlocked('SELECT pg_advisory_xact_lock($1,hashtext($2::text))', [CONFLUENCE_BINDING_LOCK_KEY, RAW], async release => {
      await query("UPDATE pages SET confluence_id='vacated' WHERE id=$1", [id]);
      await query('UPDATE pages SET confluence_id=$2 WHERE id=$1', [id, RAW]);
      await release();
    });
    expect(await current()).toMatchObject({ confluence_id: RAW, deleted_at: expect.any(Date) });
    expect(paths).toEqual([search, content]);
  });
});
