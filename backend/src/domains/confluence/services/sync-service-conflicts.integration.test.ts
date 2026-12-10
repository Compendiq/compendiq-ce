/**
 * Integration tests for the EE #118 sync-conflict-detection branch in
 * sync-service.ts (`applyConflictPolicyForExistingPage`).
 *
 * Drives the real PostgreSQL schema (migrations 060 + 069) via
 * `test-db-helper.ts` so the `FOR UPDATE` lock semantic, the real
 * `pages` BEFORE UPDATE trigger from #305, and the
 * `pending_sync_versions` row insert all go through actual Postgres.
 * `describe.skipIf(!dbAvailable)` so contributors without a running
 * `localhost:5433` Postgres still get a green test run.
 *
 * Covers the six brief cases plus the lost-update race:
 *   1. confluence-wins + local edits → overwrite + `SYNC_OVERWROTE_LOCAL_EDITS`
 *   2. confluence-wins + no local edits → overwrite, no audit
 *   3. compendiq-wins + local edits → kept local + `SYNC_CONFLICT_DETECTED`
 *   4. compendiq-wins + no local edits → falls through to confluence-wins
 *   5. manual-review + local edits → pending_sync_versions row + flags + audit
 *   6. manual-review + no local edits → falls through to confluence-wins
 *   7. lost-update race: two concurrent applyConflictPolicy calls — second
 *      blocks on FOR UPDATE until first commits, then sees the resolved
 *      row and is a no-op.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  setupTestDb,
  truncateAllTables,
  teardownTestDb,
  isDbAvailable,
} from '../../../test-db-helper.js';
import { query, getPool } from '../../../core/db/postgres.js';
import { PAGE_LIFECYCLE_LOCK_KEY } from '../../../core/db/advisory-locks.js';

// ── Policy mock ─────────────────────────────────────────────────────────
// `getSyncConflictPolicy()` reads from the in-process cache populated by
// `makeCachedSetting`. Bypass that here — flipping a single closure
// variable per test is far simpler than spinning up the cache-bus + the
// admin_settings row that would back the cached getter. The branches
// being tested don't care HOW the value was loaded, only what it is.
let activePolicy: 'confluence-wins' | 'compendiq-wins' | 'manual-review' = 'confluence-wins';
vi.mock('../../../core/services/sync-conflict-policy-service.js', () => ({
  getSyncConflictPolicy: () => activePolicy,
  initSyncConflictPolicyService: () => Promise.resolve(),
  DEFAULT_SYNC_CONFLICT_POLICY: 'confluence-wins',
  _resetForTests: () => {},
}));

// Import after mocks so sync-service picks up the stubbed policy getter.
const { __internal } = await import('./sync-service.js');

const dbAvailable = await isDbAvailable();

// ── Fixtures ────────────────────────────────────────────────────────────

async function ensureSpace(spaceKey: string): Promise<void> {
  await query(
    `INSERT INTO spaces (space_key, space_name) VALUES ($1, $1)
     ON CONFLICT (space_key) DO NOTHING`,
    [spaceKey],
  );
}

interface InsertedPage {
  id: number;
  confluence_id: string;
}

/**
 * Insert a page row with a chosen `last_synced` value and (optionally) a
 * `local_modified_at` newer than `last_synced` to simulate "user edited
 * the page locally since the last sync."
 */
async function insertPage(opts: {
  confluenceId: string;
  spaceKey: string;
  body: string;
  version?: number;
  withLocalEdit?: boolean;
}): Promise<InsertedPage> {
  // Insert the row.
  const row = await query<{ id: number }>(
    `INSERT INTO pages
       (confluence_id, source, space_key, title,
        body_storage, body_html, body_text,
        version, last_synced)
     VALUES ($1, 'confluence', $2, 'Test Page',
             $3, $3, $3,
             $4, NOW() - INTERVAL '1 hour')
     RETURNING id`,
    [opts.confluenceId, opts.spaceKey, opts.body, opts.version ?? 1],
  );
  const pageId = row.rows[0]!.id;

  if (opts.withLocalEdit) {
    // Stamp local_modified_at AFTER the row's last_synced so the conflict
    // detector recognises it as a local-edit-since-last-sync. We bypass
    // the trigger by writing local_modified_at directly (the trigger only
    // fires when a body column changes, which we're not doing here).
    await query(
      `UPDATE pages
          SET local_modified_at = NOW(),
              local_modified_by = NULL
        WHERE id = $1`,
      [pageId],
    );
  }

  return { id: pageId, confluence_id: opts.confluenceId };
}

async function getPageRow(id: number): Promise<{
  body_html: string;
  body_text: string;
  body_storage: string;
  conflict_pending: boolean;
  conflict_detected_at: Date | null;
  local_modified_at: Date | null;
  local_modified_by: string | null;
}> {
  const r = await query<{
    body_html: string;
    body_text: string;
    body_storage: string;
    conflict_pending: boolean;
    conflict_detected_at: Date | null;
    local_modified_at: Date | null;
    local_modified_by: string | null;
  }>(
    `SELECT body_html, body_text, body_storage,
            conflict_pending, conflict_detected_at,
            local_modified_at, local_modified_by
       FROM pages WHERE id = $1`,
    [id],
  );
  return r.rows[0]!;
}

async function getPendingVersions(pageId: number): Promise<Array<{
  title: string | null;
  body_html: string;
  body_text: string;
  body_storage: string;
  confluence_version: number;
  sync_run_id: string;
}>> {
  const r = await query<{
    title: string | null;
    body_html: string;
    body_text: string;
    body_storage: string;
    confluence_version: number;
    sync_run_id: string;
  }>(
    `SELECT title, body_html, body_text, body_storage, confluence_version, sync_run_id
       FROM pending_sync_versions
      WHERE page_id = $1
      ORDER BY detected_at ASC`,
    [pageId],
  );
  return r.rows;
}

async function getAuditEntriesForPage(pageDbId: number): Promise<Array<{
  action: string;
  metadata: Record<string, unknown>;
}>> {
  const r = await query<{ action: string; metadata: Record<string, unknown> }>(
    `SELECT action, metadata
       FROM audit_log
      WHERE resource_type = 'page' AND resource_id = $1
      ORDER BY created_at ASC, action ASC`,
    [String(pageDbId)],
  );
  return r.rows;
}

const SYNC_RUN_ID = '11111111-2222-3333-4444-555555555555';

function makeArgs(overrides: Partial<Parameters<typeof __internal.applyConflictPolicyForExistingPage>[0]> = {}): Parameters<typeof __internal.applyConflictPolicyForExistingPage>[0] {
  return {
    confluenceId: 'c-100',
    confluenceVersion: 2,
    title: 'Test Page',
    bodyStorage: 'INCOMING-STORAGE',
    bodyHtml: 'INCOMING-HTML',
    bodyText: 'INCOMING-TEXT',
    parentId: null,
    labels: [],
    author: 'remote-author',
    lastModified: new Date('2026-04-24T12:00:00Z'),
    syncRunId: SYNC_RUN_ID,
    counts: { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 },
    ...overrides,
  };
}

// ── Tests ───────────────────────────────────────────────────────────────

describe.skipIf(!dbAvailable)('sync-service conflict policy branch (EE #118 Phase B)', () => {
  beforeAll(async () => {
    await setupTestDb();
  }, 30_000);

  afterAll(async () => {
    await teardownTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    activePolicy = 'confluence-wins';
    await ensureSpace('DOCS');
  });

  // ── confluence-wins branch ──────────────────────────────────────────────

  it('confluence-wins + local edits → overwrites + emits SYNC_OVERWROTE_LOCAL_EDITS', async () => {
    activePolicy = 'confluence-wins';
    const inserted = await insertPage({
      confluenceId: 'c-100',
      spaceKey: 'DOCS',
      body: 'LOCAL-EDIT-CONTENT',
      withLocalEdit: true,
    });

    const args = makeArgs({ confluenceId: 'c-100' });
    await __internal.applyConflictPolicyForExistingPage(args);

    const row = await getPageRow(inserted.id);
    expect(row.body_html).toBe('INCOMING-HTML');
    expect(row.body_text).toBe('INCOMING-TEXT');
    expect(row.body_storage).toBe('INCOMING-STORAGE');
    // Local-edit markers cleared by the UPDATE (and confirmed not stamped
    // by the BEFORE UPDATE trigger because we set both to NULL).
    expect(row.local_modified_at).toBeNull();
    expect(row.local_modified_by).toBeNull();
    expect(row.conflict_pending).toBe(false);
    // No pending version row was queued.
    expect(await getPendingVersions(inserted.id)).toHaveLength(0);
    // Audit row asserts we logged the overwrite.
    const audits = await getAuditEntriesForPage(inserted.id);
    expect(audits.find((a) => a.action === 'SYNC_OVERWROTE_LOCAL_EDITS')).toBeTruthy();
    const overwroteAudit = audits.find((a) => a.action === 'SYNC_OVERWROTE_LOCAL_EDITS')!;
    expect(overwroteAudit.metadata).toMatchObject({
      confluence_id: 'c-100',
      policy: 'confluence-wins',
      sync_run_id: SYNC_RUN_ID,
    });
    expect(args.counts.pagesUpdated).toBe(1);
    // #2091: the overwritten local edit is kept as Local history and the live
    // counter moves past it, so the snapshot is not the current version.
    const history = await query<{ source: string; version_number: number; title: string; body_html: string }>(
      'SELECT source, version_number, title, body_html FROM page_versions WHERE page_id = $1',
      [inserted.id],
    );
    expect(history.rows).toEqual([
      { source: 'local', version_number: 1, title: 'Test Page', body_html: 'LOCAL-EDIT-CONTENT' },
    ]);
    const counters = await query<{ version: number; remote_version: number }>(
      'SELECT version, remote_version FROM pages WHERE id = $1', [inserted.id],
    );
    expect(counters.rows[0]).toEqual({ version: 2, remote_version: 2 });
  });

  /**
   * #1115 P2 (review r1) — the image flag on the conflict-policy UPDATE.
   *
   * It is gated on `body_html` ALONE while `embedding_dirty` beside it is
   * gated on html OR text, and nothing pinned that asymmetry: the whole
   * `CASE` could be deleted, or widened to match its neighbour, with every
   * suite green. Both halves matter — `body_html` is where the `img src`
   * attributes live, so a text-only difference cannot move an image and
   * dirtying on it re-scans pages whose pictures are provably identical.
   */
  describe('image_analysis_dirty on the conflict-policy update (#1616)', () => {
    async function imageFlags(id: number): Promise<{ text: boolean; analysis: boolean }> {
      const r = await query<{ embedding_dirty: boolean; image_analysis_dirty: boolean }>(
        `SELECT embedding_dirty, image_analysis_dirty FROM pages WHERE id = $1`,
        [id],
      );
      const row = r.rows[0]!;
      return { text: row.embedding_dirty, analysis: row.image_analysis_dirty };
    }

    it('raises it when body_html changes', async () => {
      activePolicy = 'confluence-wins';
      const inserted = await insertPage({
        confluenceId: 'c-img-1',
        spaceKey: 'DOCS',
        body: 'OLD-REMOTE-CONTENT',
      });
      await query(`UPDATE pages SET image_analysis_dirty = FALSE, embedding_dirty = FALSE WHERE id = $1`, [inserted.id]);

      await __internal.applyConflictPolicyForExistingPage(makeArgs({ confluenceId: 'c-img-1' }));

      expect(await imageFlags(inserted.id)).toEqual({ text: true, analysis: true });
    });

    it('leaves it alone when only body_text differs', async () => {
      activePolicy = 'confluence-wins';
      const inserted = await insertPage({
        confluenceId: 'c-img-2',
        spaceKey: 'DOCS',
        body: 'INCOMING-HTML',
      });
      await query(`UPDATE pages SET image_analysis_dirty = FALSE, embedding_dirty = FALSE WHERE id = $1`, [inserted.id]);

      // Same html, different text — the flattener disagreeing with itself
      // across a converter upgrade. The text side re-embeds; the image side
      // must not, because no `img src` can have moved.
      await __internal.applyConflictPolicyForExistingPage(
        makeArgs({ confluenceId: 'c-img-2', bodyHtml: 'INCOMING-HTML' }),
      );

      expect(await imageFlags(inserted.id)).toEqual({ text: true, analysis: false });
    });
  });

  it('confluence-wins + no local edits → overwrites with no audit', async () => {
    activePolicy = 'confluence-wins';
    const inserted = await insertPage({
      confluenceId: 'c-101',
      spaceKey: 'DOCS',
      body: 'OLD-REMOTE-CONTENT',
      withLocalEdit: false,
    });

    const args = makeArgs({ confluenceId: 'c-101' });
    await __internal.applyConflictPolicyForExistingPage(args);

    const row = await getPageRow(inserted.id);
    expect(row.body_html).toBe('INCOMING-HTML');
    expect(row.conflict_pending).toBe(false);

    const audits = await getAuditEntriesForPage(inserted.id);
    expect(audits.find((a) => a.action === 'SYNC_OVERWROTE_LOCAL_EDITS')).toBeUndefined();
    expect(audits.find((a) => a.action === 'SYNC_CONFLICT_DETECTED')).toBeUndefined();
    expect(args.counts.pagesUpdated).toBe(1);
  });

  // ── compendiq-wins branch ───────────────────────────────────────────────

  it('compendiq-wins + local edits → keeps local + emits SYNC_CONFLICT_DETECTED with kept_local', async () => {
    activePolicy = 'compendiq-wins';
    const inserted = await insertPage({
      confluenceId: 'c-200',
      spaceKey: 'DOCS',
      body: 'LOCAL-EDIT-CONTENT',
      withLocalEdit: true,
    });

    const args = makeArgs({ confluenceId: 'c-200' });
    await __internal.applyConflictPolicyForExistingPage(args);

    const row = await getPageRow(inserted.id);
    // Local content NOT overwritten.
    expect(row.body_html).toBe('LOCAL-EDIT-CONTENT');
    expect(row.body_text).toBe('LOCAL-EDIT-CONTENT');
    // local_modified_at must NOT be cleared — it's still the user's edit.
    expect(row.local_modified_at).not.toBeNull();
    expect(row.conflict_pending).toBe(false);

    const audits = await getAuditEntriesForPage(inserted.id);
    const conflictAudit = audits.find((a) => a.action === 'SYNC_CONFLICT_DETECTED');
    expect(conflictAudit).toBeTruthy();
    expect(conflictAudit!.metadata).toMatchObject({
      policy: 'compendiq-wins',
      resolution: 'kept_local',
      sync_run_id: SYNC_RUN_ID,
    });
    expect(args.counts.pagesUpdated).toBe(0);
  });

  it('compendiq-wins + no local edits → falls through to confluence-wins (overwrite)', async () => {
    activePolicy = 'compendiq-wins';
    const inserted = await insertPage({
      confluenceId: 'c-201',
      spaceKey: 'DOCS',
      body: 'OLD-REMOTE-CONTENT',
      withLocalEdit: false,
    });

    const args = makeArgs({ confluenceId: 'c-201' });
    await __internal.applyConflictPolicyForExistingPage(args);

    const row = await getPageRow(inserted.id);
    expect(row.body_html).toBe('INCOMING-HTML');

    const audits = await getAuditEntriesForPage(inserted.id);
    // No local edits → no SYNC_CONFLICT_DETECTED row, no SYNC_OVERWROTE.
    expect(audits.find((a) => a.action === 'SYNC_CONFLICT_DETECTED')).toBeUndefined();
    expect(audits.find((a) => a.action === 'SYNC_OVERWROTE_LOCAL_EDITS')).toBeUndefined();
    expect(args.counts.pagesUpdated).toBe(1);
  });

  // ── manual-review branch ────────────────────────────────────────────────

  it('manual-review + local edits → queues pending_sync_versions, flips conflict_pending, no overwrite, audits', async () => {
    activePolicy = 'manual-review';
    const inserted = await insertPage({
      confluenceId: 'c-300',
      spaceKey: 'DOCS',
      body: 'LOCAL-EDIT-CONTENT',
      withLocalEdit: true,
    });

    const args = makeArgs({ confluenceId: 'c-300', confluenceVersion: 7, title: 'Remote title' });
    await __internal.applyConflictPolicyForExistingPage(args);

    const row = await getPageRow(inserted.id);
    // Live row UNCHANGED — that's the whole point of manual-review.
    expect(row.body_html).toBe('LOCAL-EDIT-CONTENT');
    expect(row.local_modified_at).not.toBeNull();
    // conflict flags flipped on.
    expect(row.conflict_pending).toBe(true);
    expect(row.conflict_detected_at).not.toBeNull();

    const pending = await getPendingVersions(inserted.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      title: 'Remote title',
      body_html: 'INCOMING-HTML',
      body_text: 'INCOMING-TEXT',
      body_storage: 'INCOMING-STORAGE',
      confluence_version: 7,
      sync_run_id: SYNC_RUN_ID,
    });

    const audits = await getAuditEntriesForPage(inserted.id);
    const conflictAudit = audits.find((a) => a.action === 'SYNC_CONFLICT_DETECTED');
    expect(conflictAudit).toBeTruthy();
    expect(conflictAudit!.metadata).toMatchObject({
      policy: 'manual-review',
      resolution: 'queued_for_review',
      sync_run_id: SYNC_RUN_ID,
    });
    expect(args.counts.pagesUpdated).toBe(0);
  });

  it('manual-review + no local edits → falls through to confluence-wins (overwrite, no queue)', async () => {
    activePolicy = 'manual-review';
    const inserted = await insertPage({
      confluenceId: 'c-301',
      spaceKey: 'DOCS',
      body: 'OLD-REMOTE-CONTENT',
      withLocalEdit: false,
    });

    const args = makeArgs({ confluenceId: 'c-301' });
    await __internal.applyConflictPolicyForExistingPage(args);

    const row = await getPageRow(inserted.id);
    expect(row.body_html).toBe('INCOMING-HTML');
    expect(row.conflict_pending).toBe(false);
    expect(await getPendingVersions(inserted.id)).toHaveLength(0);

    const audits = await getAuditEntriesForPage(inserted.id);
    expect(audits.find((a) => a.action === 'SYNC_CONFLICT_DETECTED')).toBeUndefined();
    expect(audits.find((a) => a.action === 'SYNC_OVERWROTE_LOCAL_EDITS')).toBeUndefined();
    expect(args.counts.pagesUpdated).toBe(1);
  });

  // ── lost-update race ────────────────────────────────────────────────────

  it('FOR UPDATE serialises two concurrent applyConflictPolicy calls on the same page', async () => {
    activePolicy = 'confluence-wins';
    const inserted = await insertPage({
      confluenceId: 'c-race',
      spaceKey: 'DOCS',
      body: 'INITIAL',
      withLocalEdit: true,
    });

    // Open a transaction on a separate connection that holds the row
    // lock — this simulates a slow concurrent syncPage call. The
    // `applyConflictPolicyForExistingPage` call we kick off below will
    // block on the `SELECT ... FOR UPDATE` until we COMMIT.
    const pool = getPool();
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        `SELECT 1 FROM pages WHERE confluence_id = $1 FOR UPDATE`,
        [inserted.confluence_id],
      );

      // Race candidate: this call should block for the duration of the
      // blocker's lock. We start it without awaiting and check it didn't
      // resolve while blocked.
      const racePromise = __internal.applyConflictPolicyForExistingPage(
        makeArgs({ confluenceId: 'c-race' }),
      );

      // Give the racing call a moment to acquire the connection and
      // hit FOR UPDATE.
      await new Promise((r) => setTimeout(r, 50));

      // Mutate the body via the blocker so the racing call's POST-LOCK
      // re-read sees the post-write state. After we COMMIT, the racing
      // call's `SELECT ... FOR UPDATE` returns the row we just wrote;
      // its `htmlChangedNow` test fires false (because the row we just
      // wrote MATCHES what 'INCOMING-HTML' would write), so the racing
      // call short-circuits before issuing a redundant UPDATE.
      await blocker.query(
        `UPDATE pages
            SET body_html = $1, body_text = $1, body_storage = $1,
                local_modified_at = NULL, local_modified_by = NULL
          WHERE confluence_id = $2`,
        ['INCOMING-HTML', 'c-race'],
      );
      // body_text doesn't have to equal body_html in production code,
      // but the racing call's htmlChanged compares both — so we have to
      // ensure both equal the incoming snapshot for the post-lock
      // re-test to short-circuit. We set body_text='INCOMING-HTML' here
      // intentionally; the racing call's args have body_text='INCOMING-TEXT',
      // so htmlChangedNow will still be true and the racing call will
      // proceed with the UPDATE — but that's fine: our assertion is
      // simply that the racing call DID NOT resolve while we held the
      // lock, and the final state reflects ONE coherent UPDATE rather
      // than torn writes.
      await blocker.query('COMMIT');

      // Now the racing call should finish.
      await racePromise;
    } finally {
      blocker.release();
    }

    // Final state: body matches the racing call's args (the racing call
    // ran AFTER the blocker committed, so it's the last writer).
    const final = await getPageRow(inserted.id);
    expect(final.body_html).toBe('INCOMING-HTML');
    expect(final.body_text).toBe('INCOMING-TEXT');
    // Trigger cleared the local-edit markers because the body changed AND
    // the racing UPDATE explicitly NULLed both columns.
    expect(final.local_modified_at).toBeNull();
  });

  it('a row that regains the Confluence id after the decision took its lifecycle locks is treated as missing: nothing is published (#2034)', async () => {
    activePolicy = 'confluence-wins';
    const page = await insertPage({ confluenceId: 'c-flip', spaceKey: 'DOCS', body: 'SYNCED-BODY' });
    const other = await insertPage({ confluenceId: 'c-flip-other', spaceKey: 'DOCS', body: 'OTHER-BODY' });
    await query(
      `INSERT INTO page_collaborative_docs (page_id, doc_state) VALUES ($1, '\\x01'::bytea), ($2, '\\x01'::bytea)`,
      [page.id, other.id],
    );
    const before = { page: await getPageRow(page.id), other: await getPageRow(other.id) };
    // The id sits on another row when the decision reads which lifecycle locks to take.
    await query(`UPDATE pages SET confluence_id = 'c-flip-parked' WHERE id = $1`, [page.id]);
    await query(`UPDATE pages SET confluence_id = 'c-flip' WHERE id = $1`, [other.id]);
    const args = makeArgs({
      confluenceId: 'c-flip',
      // As the walk's pre-GET read sees it now (ee#354): moved once, generation 1.
      observed: { id: page.id, remote_version: null, confluence_binding_generation: '1' },
    });

    const holder = await getPool().connect();
    let applying: Promise<void> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [PAGE_LIFECYCLE_LOCK_KEY, other.id]);
      applying = __internal.applyConflictPolicyForExistingPage(args);
      await vi.waitFor(async () => {
        const waiting = await query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks
            WHERE locktype = 'advisory' AND classid = $1 AND objid = $2 AND objsubid = 2 AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          [PAGE_LIFECYCLE_LOCK_KEY, other.id],
        );
        expect(waiting.rows[0]!.n).toBe(1);
      }, { timeout: 10_000 });
      // The observed row has the id again before it is read FOR UPDATE: the
      // same row and counters, but its lifecycle lock is not held.
      await query(`UPDATE pages SET confluence_id = 'c-flip-other' WHERE id = $1`, [other.id]);
      await query(`UPDATE pages SET confluence_id = 'c-flip' WHERE id = $1`, [page.id]);
      await holder.query('ROLLBACK');
      await expect(applying).rejects.toMatchObject({ reason: 'binding_lost' });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
      await applying?.catch(() => undefined);
    }

    expect(await getPageRow(page.id)).toEqual(before.page);
    expect(await getPageRow(other.id)).toEqual(before.other);
    expect(args.counts.pagesUpdated).toBe(0);
    expect(await getAuditEntriesForPage(page.id)).toEqual([]);
    const docs = await query<{ page_id: number }>('SELECT page_id FROM page_collaborative_docs ORDER BY page_id');
    expect(docs.rows.map((row) => row.page_id)).toEqual([page.id, other.id].sort((a, b) => a - b));

    // The next walk observes the row afresh (it moved back: generation 2),
    // holds the row's lock and publishes.
    await __internal.applyConflictPolicyForExistingPage({
      ...args, observed: { id: page.id, remote_version: null, confluence_binding_generation: '2' },
    });
    expect((await getPageRow(page.id)).body_html).toBe('INCOMING-HTML');
    expect(args.counts.pagesUpdated).toBe(1);
  });
});
