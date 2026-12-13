import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFLUENCE_BINDING_LOCK_KEY } from '../../../core/db/advisory-locks.js';
import { getPool, query } from '../../../core/db/postgres.js';
import { setAiPolicyEnforcementForTest } from '../../../core/services/ai-policy-activation.js';
import { backendPid, derivedState, PURGED, seedEmbedding } from '../../../core/services/ai-policy-lock-order.test-helpers.js';
import { updatePageAiPolicies } from '../../../core/services/ai-policy-service.js';
import { withPageWriteTransaction } from '../../../core/services/page-write-admission.js';
import { setRedisClient } from '../../../core/services/redis-cache.js';
import { _resetWebhookEmitHookForTests, setWebhookEmitHook, type WebhookEvent } from '../../../core/services/webhook-emit-hook.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables, waitWhilePending } from '../../../test-db-helper.js';
import { isRedisAvailable } from '../../../test-redis-helper.js';
import { ConfluenceError, type ConfluenceClient, type ConfluencePage } from './confluence-client.js';
import { __internal } from './sync-service.js';

const SPACE = 'REVIVAL_RACE';
const OTHER_SPACE = 'REVIVAL_OTHER';
const RAW = '002180';
const OTHER_RAW = '2180';
const NOT_LISTED = 'reader-private';
const TEST_LOCK = 2_180_204;
const BODY = '<p>Same body</p>';
const redis = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
const completed = vi.fn(async (_event: WebhookEvent) => {});
let observer: string;
let reader: string;
let admin: string;

function page(revision: number, labels: string[]): ConfluencePage {
  return { id: RAW, title: 'Same article', type: 'page', status: 'current', body: { storage: { value: BODY } },
    version: { number: revision, when: '2025-01-01T00:00:00Z' }, metadata: { labels: { results: labels.map(name => ({ name })) } } };
}

function provider(modified: ConfluencePage[], ids: string[], get: (id: string) => Promise<ConfluencePage>) {
  return {
    getModifiedPages: vi.fn(async () => modified), getAllPageIds: vi.fn(async () => new Set(ids)),
    getPage: vi.fn(get), getPageAttachments: vi.fn(async () => ({ results: [], start: 0, size: 0, limit: 25 })),
  };
}

type Provider = Pick<ConfluenceClient, 'getModifiedPages' | 'getAllPageIds' | 'getPage' | 'getPageAttachments'>;
function walk(api: Provider, who: string, space = SPACE) {
  return __internal.syncSpace(api as unknown as ConfluenceClient, who, space, undefined, new Date(), new Map(), randomUUID());
}

function visit(input: ConfluencePage, who: string) {
  const api = provider([input], [RAW], async () => input);
  return __internal.syncPage(api as unknown as ConfluenceClient, who, SPACE, input, new Date(), new Map(),
    { pagesCreated: 0, pagesDeleted: 0, pagesUpdated: 0 }, randomUUID());
}

async function hide() {
  const result = await query(`UPDATE pages SET deleted_at=now()-interval '1 hour' WHERE confluence_id=$1`, [RAW]);
  expect(result.rowCount).toBe(1);
}

async function article(raw = RAW) {
  return (await query(`SELECT id, title, body_html, version, remote_version, ai_policy, ai_policy_revision, labels,
    deleted_at FROM pages WHERE confluence_id=$1`, [raw])).rows[0]!;
}

async function observations() {
  return (await query(`SELECT id, source_id, observed_by, observed_revision, observed_at, policy, applied_at, applied_page_id
    FROM ai_policy_deferred_ingestion WHERE source='confluence' AND source_scope='shared' AND source_id=$1
    ORDER BY observed_revision`, [RAW])).rows;
}

async function cursor(space = SPACE) {
  return (await query<{ last_synced: Date }>('SELECT last_synced FROM spaces WHERE space_key=$1', [space])).rows[0]!.last_synced;
}

function spaceCompletions(space = SPACE) {
  return completed.mock.calls.filter(([{ eventType, payload }]) => eventType === 'sync.completed' && payload !== null
    && typeof payload === 'object' && 'spaceKey' in payload && payload.spaceKey === space);
}

// A blocking edge alone could be a row, the hierarchy or an unrelated advisory lock.
// Match the exact two-int key in this DB as well as the blocker PID at each link.
async function waitingPid(run: Promise<unknown>, blocker: number, namespace: number, key: number) {
  let pid = 0;
  await waitWhilePending(run, `waiter on (${namespace},${key}) behind backend ${blocker}`, async () => {
    const r = await query<{ pid: number }>(`SELECT l.pid FROM pg_locks l
      WHERE l.locktype='advisory' AND NOT l.granted AND l.mode='ExclusiveLock' AND l.objsubid=2
        AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND l.classid=$2::int::oid AND l.objid=$3::int::oid AND $1=ANY(pg_blocking_pids(l.pid))`,
    [blocker, namespace, key]);
    pid = r.rows[0]?.pid ?? 0;
    return pid !== 0;
  });
  return pid;
}

// Both contenders are full walks of the SAME space: last_synced is shared. Pause
// the listing at its independent, non-destructive 403 confirmation *after* the
// revival transaction. Then only the producer could have advanced the cursor.
async function contend<T>(first: 'producer' | 'listing', writer: Provider, listingActor: string,
  inspectParked: () => Promise<T>) {
  const evidenceFirst = first === 'producer';
  const table = evidenceFirst ? 'ai_policy_deferred_ingestion' : 'pages';
  const event = evidenceFirst ? 'INSERT' : 'UPDATE OF deleted_at';
  const predicate = evidenceFirst ? `NEW.source_id='${RAW}'` : `OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL AND NEW.confluence_id='${RAW}'`;
  const start = await cursor();
  const allowCursor = Promise.withResolvers<void>();
  const listing = provider([], [RAW], async id => {
    if (id !== NOT_LISTED) throw new Error(`Unexpected listing GET: ${id}`);
    await allowCursor.promise;
    throw new ConfluenceError('Forbidden', 403);
  });
  const jobs: Promise<void>[] = [];
  function track(job: Promise<void>) {
    jobs.push(job);
    void job.catch(() => undefined); // drained below even when a wait witness fails
    return job;
  }
  await query(`CREATE FUNCTION hold_revival_race() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(${TEST_LOCK},1); RETURN NEW; END $$;
    CREATE TRIGGER hold_revival_race AFTER ${event} ON ${table} FOR EACH ROW WHEN (${predicate}) EXECUTE FUNCTION hold_revival_race()`);
  const gate = await getPool().connect();
  try {
    await gate.query('BEGIN');
    await gate.query('SELECT pg_advisory_xact_lock($1,1)', [TEST_LOCK]);
    const gatePid = await backendPid(gate);
    const lead = track(evidenceFirst ? walk(writer, observer) : walk(listing, listingActor));
    const holder = await waitingPid(lead, gatePid, TEST_LOCK, 1);
    const follow = track(evidenceFirst ? walk(listing, listingActor) : walk(writer, observer));
    const hash = (await gate.query<{ hash: number }>('SELECT hashtext($1) AS hash', [RAW])).rows[0]!.hash;
    await waitingPid(follow, holder, CONFLUENCE_BINDING_LOCK_KEY, hash);
    expect(await cursor()).toEqual(start);
    expect(spaceCompletions()).toHaveLength(0);
    const parked = await inspectParked();

    // Another actual, eligible listing of a different opaque ID can commit
    // WHILE this candidate is parked. A numeric normalization/global lock fails.
    const other = provider([], [OTHER_RAW], async () => { throw new Error('Unexpected GET'); });
    const independent = track(walk(other, admin, OTHER_SPACE));
    let finished = false;
    void independent.then(() => { finished = true; }, () => { finished = true; });
    await waitWhilePending(lead, 'unrelated reconciliation to finish', async () => finished);
    await independent;
    expect(await article(OTHER_RAW)).toMatchObject({ deleted_at: null, ai_policy: 'all' });
    expect(spaceCompletions(OTHER_SPACE)).toHaveLength(1);
    expect(other.getPage).not.toHaveBeenCalled();

    await gate.query('ROLLBACK');
    await (evidenceFirst ? lead : follow);
    expect(await cursor()).toEqual(start);
    expect(spaceCompletions()).toHaveLength(0);
    allowCursor.resolve();
    await (evidenceFirst ? follow : lead);
    expect((await cursor()).getTime()).toBeGreaterThan(start.getTime());
    expect(spaceCompletions()).toHaveLength(1);
    expect(listing.getPage.mock.calls).toEqual([[NOT_LISTED]]);
    expect(listing.getAllPageIds.mock.calls).toHaveLength(1);
    expect(vi.mocked(writer.getPage).mock.calls).toEqual([[RAW]]);
    expect(writer.getPageAttachments).not.toHaveBeenCalled();
    return parked;
  } finally {
    allowCursor.resolve();
    await gate.query('ROLLBACK');
    gate.release();
    await Promise.allSettled(jobs);
    await query(`DROP TRIGGER hold_revival_race ON ${table}; DROP FUNCTION hold_revival_race()`);
  }
}

const available = (await isDbAvailable()) && (await isRedisAvailable());
describe.skipIf(!available)('scheduled Confluence observations versus listing-based revival (#2180)', () => {
  beforeAll(async () => {
    await setupTestDb();
    redis.on('error', () => {});
    await redis.connect();
    setRedisClient(redis);
  });
  afterAll(async () => {
    setRedisClient(null);
    await redis.quit();
    await teardownTestDb();
  });
  beforeEach(async () => {
    await truncateAllTables();
    await redis.del([`sync:reconcile:${SPACE}`, `sync:reconcile:${OTHER_SPACE}`]);
    await setAiPolicyEnforcementForTest(false);
    const users = await query<{ username: string; id: string }>(`INSERT INTO users(username,email,password_hash,role) VALUES
      ('producer','producer@test.invalid','x','admin'),('listing','listing@test.invalid','x','admin'),
      ('reader','reader@test.invalid','x','user') RETURNING username,id`);
    ({ producer: observer, listing: admin, reader } = Object.fromEntries(users.rows.map(u => [u.username, u.id])));
    await query(`INSERT INTO spaces(space_key,space_name,last_synced) SELECT k,k,now()-interval '2 hours' FROM unnest($1::text[]) k`, [[SPACE, OTHER_SPACE]]);
    await query(`WITH role AS (INSERT INTO roles(name,display_name,permissions) VALUES ('reader','Reader',ARRAY['read']) RETURNING id)
      INSERT INTO space_role_assignments(space_key,principal_type,principal_id,role_id) SELECT $1,'user',$2,id FROM role`, [SPACE, reader]);
    // Register the real writer epoch before racing (first ever registration is
    // not an independent-key operation). The 403-confirmation page stays live.
    await withPageWriteTransaction([], async c => {
      await c.query(`INSERT INTO pages(source,confluence_id,space_key,title,visibility,deleted_at) VALUES
        ('confluence',$1,$2,'Restricted listing','shared',NULL),('confluence',$3,$4,'Other','shared',now()-interval '1 hour')`,
      [NOT_LISTED, SPACE, OTHER_RAW, OTHER_SPACE]);
    });
    completed.mockClear();
    setWebhookEmitHook(completed);
  });
  afterEach(async () => {
    _resetWebhookEmitHookForTests();
    await setAiPolicyEnforcementForTest(false);
  });

  it.each(['existing loss', 'initially fresh closed preflight'] as const)('%s commits the first observation ahead of the waiting listing', async kind => {
    const loss = kind === 'existing loss';
    if (loss) {
      await visit(page(1, []), admin);
      await setAiPolicyEnforcementForTest(true);
    }
    const restrictive = page(1, ['no-ai']);
    const writer = provider([restrictive], [RAW, NOT_LISTED], async () => {
      // syncPage observed either this exact live binding, or no binding at all.
      // In the latter case an independent installer supplies the listing target
      // during the GET; the producer remains on its ordinary fresh preflight.
      if (!loss) await visit(page(1, []), admin);
      await hide();
      return restrictive;
    });
    const original = await contend('producer', writer, loss ? reader : admin, async () => {
      const original = await article();
      expect(original).toMatchObject({ deleted_at: expect.any(Date), ai_policy: 'all', body_html: BODY, version: 1 });
      expect(await observations()).toEqual([]); // the AFTER INSERT trigger holds the only row uncommitted
      return original;
    });
    // Open enforcement with an unauthorized lister, or a closed rollout even
    // with an administrator: neither may expose all or consume the new debt.
    expect(await article()).toEqual(original);
    const pending = await observations();
    expect(pending).toEqual([{ id: expect.any(String), source_id: RAW, policy: 'none', observed_revision: '1',
      observed_at: expect.any(Date), observed_by: observer, applied_at: null, applied_page_id: null }]);

    await seedEmbedding(original.id);
    await setAiPolicyEnforcementForTest(true);
    await redis.del(`sync:reconcile:${SPACE}`); // next eligible cycle
    const retry = provider([], [RAW, NOT_LISTED], async () => { throw new Error('Unexpected GET'); });
    await walk(retry, admin);
    expect(retry.getPage).not.toHaveBeenCalled();
    expect(await article()).toMatchObject({ id: original.id, deleted_at: null, labels: ['no-ai'], version: 1, body_html: BODY });
    expect(await derivedState(original.id)).toEqual(PURGED);
    expect(await observations()).toEqual([{ ...pending[0], applied_at: expect.any(Date), applied_page_id: original.id }]);
  });

  it('rechecks a now-live binding after listing wins: a consumed twin stays consumed, a new closed observation is pending', async () => {
    await visit(page(1, []), admin);
    const restrictive = page(1, ['no-ai']);
    await expect(visit(restrictive, admin)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    await setAiPolicyEnforcementForTest(true);
    await visit(restrictive, admin);
    const applied = await article();
    const consumed = await observations();
    expect(consumed).toMatchObject([{ observed_by: admin, policy: 'none', observed_revision: '1',
      applied_at: expect.any(Date), applied_page_id: applied.id }]);
    await expect(updatePageAiPolicies(admin, 'all', [{ pageId: applied.id, expectedRevision: Number(applied.ai_policy_revision) }]))
      .resolves.toMatchObject({ ok: true });
    await setAiPolicyEnforcementForTest(false);
    await hide();
    const hidden = await article();
    expect(hidden).toMatchObject({ id: applied.id, ai_policy: 'all', deleted_at: expect.any(Date) });
    const writer = provider([restrictive], [RAW, NOT_LISTED], async () => restrictive);
    await contend('listing', writer, admin, async () => {
      expect(await article()).toEqual(hidden); // provisional untrash is invisible
      expect(await observations()).toEqual(consumed);
    });
    const visible = { ...hidden, deleted_at: null };
    expect(await article()).toEqual(visible);
    expect(await observations()).toEqual(consumed); // DO NOTHING, not a binding-loss rearm

    const afterListing = await cursor();
    const distinct = page(2, ['no-ai']);
    await walk(provider([distinct], [RAW, NOT_LISTED], async () => distinct), observer);
    expect(await article()).toEqual(visible);
    expect(await observations()).toEqual([...consumed, { id: expect.any(String), source_id: RAW, policy: 'none',
      observed_revision: '2', observed_by: observer, observed_at: expect.any(Date), applied_at: null, applied_page_id: null }]);
    expect(await cursor()).toEqual(afterListing);
    expect(spaceCompletions()).toHaveLength(1);
  });
});
