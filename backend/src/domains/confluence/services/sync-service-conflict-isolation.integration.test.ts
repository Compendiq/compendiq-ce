import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_LIFECYCLE_LOCK_KEY } from '../../../core/db/advisory-locks.js';
import { closePool, getPool, query } from '../../../core/db/postgres.js';
import { setAiPolicyEnforcementForTest } from '../../../core/services/ai-policy-activation.js';
import { backendPid } from '../../../core/services/ai-policy-lock-order.test-helpers.js';
import { setRedisClient } from '../../../core/services/redis-cache.js';
import { _resetWebhookEmitHookForTests, setWebhookEmitHook } from '../../../core/services/webhook-emit-hook.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables, waitWhilePending } from '../../../test-db-helper.js';
import { isRedisAvailable } from '../../../test-redis-helper.js';
import { ConfluenceError, type ConfluenceClient, type ConfluencePage } from './confluence-client.js';
import { __internal } from './sync-service.js';

const [dbAvailable, redisAvailable] = await Promise.all([isDbAvailable(), isRedisAvailable()]);

// Force the decision to take its snapshot before the hard purge. With an
// inherited REPEATABLE READ, FOR UPDATE can throw 40001 instead of returning
// no row. The walk would count a generic failure and stamp the shared cursor.
describe.skipIf(!dbAvailable || !redisAvailable)('scheduled conflict decisions after a concurrent purge', () => {
  const redis = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
  beforeAll(async () => {
    await setupTestDb();
    await redis.connect();
    setRedisClient(redis);
  });
  afterAll(async () => {
    setRedisClient(null);
    if (redis.isOpen) await redis.quit();
    await teardownTestDb();
  });

  describe.each(['repeatable read', 'read committed'])('pool default: %s', (isolation) => {
    beforeEach(async () => {
      // Rebuild only this test worker's pool. No role/database default and
      // no SET on a checked-out session that might not service the walker.
      await closePool();
      const url = new URL(process.env.POSTGRES_URL!);
      const previous = url.searchParams.get('options') ?? process.env.PGOPTIONS;
      url.searchParams.set('options', [previous, `-c default_transaction_isolation=${isolation.replace(' ', '\\ ')}`]
        .filter(Boolean).join(' '));
      vi.stubEnv('POSTGRES_URL', url.href);
      await truncateAllTables();
      await setAiPolicyEnforcementForTest(true);
    });
    afterEach(async () => {
      _resetWebhookEmitHookForTests();
      try {
        await setAiPolicyEnforcementForTest(false);
      } finally {
        await closePool();
        vi.unstubAllEnvs();
      }
    });

    it.each([{ owner: 'unchanged', revision: 5 }, { owner: 'jump', revision: 6 }])(
      '$owner keeps the cursor and retains only the fetched restriction', async ({ revision }) => {
        const raw = `opaque-${randomUUID()}`;
        const space = `ISO-${randomUUID()}`;
        const cursor = new Date(Date.now() - 60 * 60 * 1000);
        await query('INSERT INTO spaces (space_key, space_name, last_synced) VALUES ($1,$1,$2)', [space, cursor]);
        const actor = (await query<{ id: string }>(`INSERT INTO users (username,email,password_hash)
          VALUES ('observer','observer@test.invalid','x') RETURNING id`)).rows[0]!.id;
        await query(`WITH reader AS (
          INSERT INTO roles (name,display_name,permissions) VALUES ('viewer','Viewer',ARRAY['read']) RETURNING id
        ) INSERT INTO space_role_assignments (space_key,principal_type,principal_id,role_id)
          SELECT $1,'user',$2,id FROM reader`, [space, actor]);
        const oldId = (await query<{ id: number }>(`INSERT INTO pages
          (confluence_id,source,space_key,title,body_html,body_text,version,remote_version,deleted_at,ai_policy,labels)
          VALUES ($1,'confluence',$2,'Old','<p>old</p>','old',5,5,now()-interval '31 days','none',ARRAY['no-ai'])
          RETURNING id`, [raw, space])).rows[0]!.id;
        const page: ConfluencePage = {
          id: raw, title: 'Fetched', status: 'current', type: 'page',
          version: { number: revision, when: cursor.toISOString() }, body: { storage: { value: '<p>fetched</p>' } },
          metadata: { labels: { results: [{ name: 'local-ai-only' }] } },
        };
        const completed = vi.fn(async () => {});
        setWebhookEmitHook(completed);

        const holder = await getPool().connect();
        let walk: Promise<void> | undefined;
        try {
          // The holder stays checked out. This is the walker's session, not
          // a control connection with a different default: match its PID at
          // the real wait. No purge/observer pool queries until that witness.
          const session = await getPool().connect();
          let walkerPid: number;
          try {
            expect((await session.query('SHOW default_transaction_isolation')).rows)
              .toEqual([{ default_transaction_isolation: isolation }]);
            walkerPid = await backendPid(session);
          } finally { session.release(); }

          let gateHeld = false;
          const getPage = vi.fn(async () => {
            // syncPage has discovered the numeric binding before GET. It
            // still exists when this response returns and the decision runs.
            if (!gateHeld) {
              await holder.query('BEGIN ISOLATION LEVEL READ COMMITTED');
              await holder.query('SELECT pg_advisory_xact_lock($1,$2)', [PAGE_LIFECYCLE_LOCK_KEY, oldId]);
              gateHeld = true; // don't gate a replay; the final GET count must expose it
            }
            return page;
          });
          const provider = {
            getModifiedPages: vi.fn(async () => [{ ...page, metadata: undefined }]), getPage,
            getPageAttachments: vi.fn(async () => ({ results: [] })),
            getAllPageIds: vi.fn(async () => new Set([raw])),
          };
          walk = __internal.syncSpace(provider as unknown as ConfluenceClient, actor, space, undefined,
            new Date(), new Map(), randomUUID());
          await waitWhilePending(walk, 'the conflict owner waiting for the discovered page lifecycle', async () => {
            if (!gateHeld) return false;
            const { rowCount } = await holder.query(`SELECT 1 FROM pg_locks l
              WHERE pid=$1 AND pg_backend_pid()=ANY(pg_blocking_pids(l.pid)) AND NOT granted
                AND locktype='advisory' AND classid=$2 AND objid=$3 AND objsubid=2
                AND EXISTS (SELECT 1 FROM pg_locks g WHERE g.pid=l.pid AND g.granted
                  AND g.relation='page_embeddings'::regclass AND g.mode='AccessShareLock')`,
            [walkerPid, PAGE_LIFECYCLE_LOCK_KEY, oldId]);
            return rowCount === 1;
          });
          const oldRow = () => holder.query('SELECT id, ai_policy FROM pages WHERE confluence_id=$1', [raw]);
          expect((await oldRow()).rows).toEqual([{ id: oldId, ai_policy: 'none' }]);
          const confirmGone = vi.fn(async () => { throw new ConfluenceError('Gone', 404); });
          await __internal.purgeDeletedPages({ getPage: confirmGone } as unknown as ConfluenceClient, space);
          expect(confirmGone.mock.calls).toEqual([[raw]]);
          expect((await oldRow()).rows).toEqual([]); // committed while the numeric lock is still held
          await holder.query('COMMIT');
          await walk;

          expect(getPage.mock.calls).toEqual([[raw]]);
          expect(provider.getPageAttachments).not.toHaveBeenCalled();
          expect(provider.getModifiedPages.mock.calls).toEqual([[cursor, space]]);
          expect(provider.getAllPageIds.mock.calls).toEqual([[space]]);
          expect(completed).not.toHaveBeenCalled();
          expect((await holder.query('SELECT last_synced FROM spaces WHERE space_key=$1', [space])).rows)
            .toEqual([{ last_synced: cursor }]);
          expect((await oldRow()).rows).toEqual([]);
          expect((await holder.query('SELECT page_id FROM pending_sync_versions')).rows).toEqual([]);
          expect((await holder.query(`SELECT source, source_scope, source_id, policy, observed_revision,
            observed_by, applied_at, applied_page_id FROM ai_policy_deferred_ingestion`)).rows).toEqual([{
            source: 'confluence', source_scope: 'shared', source_id: raw, observed_revision: String(revision),
            observed_by: actor, policy: 'local_only', applied_at: null, applied_page_id: null,
          }]);
        } finally {
          // Release even on a failed wait, then drain the real walk before reset.
          await holder.query('ROLLBACK');
          holder.release();
          if (walk) await walk;
        }
      });
  });
});
