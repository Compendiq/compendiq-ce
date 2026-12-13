import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { createClient } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { query } from '../../../core/db/postgres.js';
import { setAiPolicyEnforcementForTest } from '../../../core/services/ai-policy-activation.js';
import { PageWriteError } from '../../../core/services/page-write-admission.js';
import * as rbac from '../../../core/services/rbac-service.js';
import { setRedisClient } from '../../../core/services/redis-cache.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../../test-db-helper.js';
import { isRedisAvailable } from '../../../test-redis-helper.js';
import type { ConfluenceClient, ConfluencePage } from './confluence-client.js';
import { __internal } from './sync-service.js';

const SPACE = 'REVIVAL-ROLE';
const RAW = '0002180';
const CLEAN = '0002181';
const redis = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
let actor: string, observer: string, id: number;

function provider(modified: ConfluencePage[], listed: string[]) {
  return {
    getModifiedPages: async () => modified,
    getPage: vi.fn(async () => modified[0]!),
    getAllPageIds: vi.fn(async () => new Set(listed)),
    getPageAttachments: async () => ({ results: [], start: 0, size: 0, limit: 25 }),
  };
}
function walk(api: Pick<ConfluenceClient, 'getModifiedPages' | 'getPage' | 'getAllPageIds' | 'getPageAttachments'>) {
  return __internal.syncSpace(api as unknown as ConfluenceClient, actor, SPACE, undefined, new Date(), new Map(), randomUUID());
}
const article = async (raw = RAW) => (await query('SELECT * FROM pages WHERE confluence_id=$1', [raw])).rows[0]!;
const cursor = async () => (await query<{ last_synced: Date }>('SELECT last_synced FROM spaces WHERE space_key=$1', [SPACE])).rows[0]!.last_synced;
const observations = async () => (await query(`SELECT * FROM ai_policy_deferred_ingestion
  WHERE source='confluence' AND source_scope='shared' AND source_id=$1 ORDER BY observed_revision`, [RAW])).rows;

// Gate only the target setter's transactional edit reads, after real RBAC has answered.
// All reads (including read visibility and the second edit decision) use production SQL.
function gateEdit(afterRead: (client: PoolClient, attempt: number) => Promise<void>) {
  const read = rbac.userHasPermission;
  const decisions: boolean[] = [];
  vi.spyOn(rbac, 'userHasPermission').mockImplementation(async (...args) => {
    const allowed = await read(...args);
    const [user, permission, space, pageId, client] = args;
    if (client && user === actor && permission === 'edit' && space === SPACE && pageId === id) {
      decisions.push(allowed);
      await afterRead(client, decisions.length);
    }
    return allowed;
  });
  return decisions;
}

function revokeAfterFirstEdit() {
  return gateEdit(async (client, attempt) => {
    if (attempt !== 1) return;
    const setter = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    // Autocommit on another connection; leave the actor with an explicit read role.
    const changed = await query(`UPDATE space_role_assignments SET role_id=(SELECT id FROM roles WHERE name='race-reader')
      WHERE space_key=$1 AND principal_type='user' AND principal_id=$2 RETURNING pg_backend_pid() AS pid`, [SPACE, actor]);
    expect(changed.rows).toEqual([{ pid: expect.any(Number) }]);
    expect(changed.rows[0]!.pid).not.toBe(setter);
    expect(await rbac.userCanAccessPage(actor, id, client)).toBe(true);
  });
}

const available = await isDbAvailable() && await isRedisAvailable();
describe.skipIf(!available)('Confluence revival after a setter loses edit but keeps read', () => {
  beforeAll(async () => {
    await setupTestDb();
    await redis.connect(); setRedisClient(redis);
  });
  afterAll(async () => {
    setRedisClient(null); await redis.quit(); await teardownTestDb();
  });
  beforeEach(async () => {
    await truncateAllTables();
    await redis.del(`sync:reconcile:${SPACE}`);
    await setAiPolicyEnforcementForTest(true);
    const users = await query<{ role: string; id: string }>(`INSERT INTO users(username,password_hash,role)
      VALUES ('setter','x','user'),('earlier-observer','x','admin') RETURNING role,id`);
    actor = users.rows.find(u => u.role === 'user')!.id;
    observer = users.rows.find(u => u.role === 'admin')!.id;
    await query(`INSERT INTO spaces(space_key,space_name,last_synced) VALUES ($1,$1,now()-interval '1 hour')`, [SPACE]);
    await query(`INSERT INTO roles(name,display_name,permissions) VALUES
      ('race-editor','Editor',ARRAY['read','edit']),('race-reader','Reader',ARRAY['read'])`);
    await query(`INSERT INTO space_role_assignments(space_key,principal_type,principal_id,role_id)
      SELECT $1,'user',$2,id FROM roles WHERE name='race-editor'`, [SPACE, actor]);
    const target = await query<{ id: number }>(`INSERT INTO pages(confluence_id,space_key,title,body_html,body_text,version,remote_version,deleted_at)
      VALUES ($1,$2,'Old','<p>old</p>','old',2,2,now()-interval '1 hour') RETURNING id`, [RAW, SPACE]);
    id = target.rows[0]!.id;
    // Stronger than the new GET: preserve this exact row, but never borrow its observer's authority
    // or substitute its folded policy for the restriction the new GET actually carried.
    await query(`INSERT INTO ai_policy_deferred_ingestion(id,source,source_scope,source_id,observed_revision,policy,observed_by)
      VALUES ($1,'confluence','shared',$2,'1','none',$3)`, [randomUUID(), RAW, observer]);
  });
  afterEach(async () => { vi.restoreAllMocks(); await setAiPolicyEnforcementForTest(false); });

  it.each([2, 3])('rolls back the content overwrite and retains the fetched restriction at version %i', async version => {
    const original = await article(), debt = await observations(), start = await cursor();
    const incoming: ConfluencePage = { id: RAW, type: 'page', status: 'current', title: 'Incoming',
      version: { number: version, when: '2026-01-01T00:00:00Z' }, body: { storage: { value: '<p>new</p>' } },
      metadata: { labels: { results: [{ name: 'local-ai-only' }] } } };
    const api = provider([incoming], []);
    const decisions = revokeAfterFirstEdit();
    await walk(api);
    expect(decisions).toEqual([true, false]);
    expect(api.getPage).toHaveBeenCalledExactlyOnceWith(RAW);
    expect(await article()).toEqual(original);
    expect((await query('SELECT version_number FROM page_versions WHERE page_id=$1', [id])).rows).toEqual([]);
    expect(await observations()).toEqual([...debt, expect.objectContaining({ policy: 'local_only', observed_by: actor,
      observed_revision: String(version), applied_at: null, applied_page_id: null })]);
    expect(await cursor()).toEqual(start);
  });

  it('skips only the denied listing candidate without consuming the previous observer’s debt', async () => {
    await query(`INSERT INTO pages(confluence_id,space_key,title,deleted_at) VALUES ($1,$2,'Clean',now()-interval '1 hour')`, [CLEAN, SPACE]);
    const original = await article(), debt = await observations();
    const api = provider([], [RAW, CLEAN]);
    const decisions = revokeAfterFirstEdit();
    await walk(api);
    expect(decisions).toEqual([true, false]);
    expect(api.getPage).not.toHaveBeenCalled();
    expect(await article()).toEqual(original);
    expect(await observations()).toEqual(debt);
    expect(await article(CLEAN)).toMatchObject({ deleted_at: null, ai_policy: 'all' });
  });

  it.each(['SQL failure', 'untyped denial'] as const)('propagates a second-check %s rather than skipping the candidate', async fault => {
    const original = await article(), debt = await observations(), start = await cursor();
    const other = new PageWriteError(403, 'ai_policy_not_authorized', 'Not the typed setter refusal');
    const decisions = gateEdit(async (client, attempt) => {
      if (attempt !== 2) return;
      if (fault === 'SQL failure') await client.query('SELECT 1/0');
      else throw other;
    });
    const outcome = expect(walk(provider([], [RAW]))).rejects;
    if (fault === 'SQL failure') await outcome.toMatchObject({ code: '22012' });
    else await outcome.toBe(other);
    expect(decisions).toEqual([true, true]);
    expect(await article()).toEqual(original);
    expect(await observations()).toEqual(debt);
    expect(await cursor()).toEqual(start);
  });
});
