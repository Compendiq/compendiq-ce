/**
 * ee#354 — a queued incoming version records the binding incarnation it was
 * fetched for, and the scheduled sync's enqueue is fenced to the fetch.
 *
 * `syncPage` reads `pages.confluence_binding_generation` with its pre-GET
 * observation; `decideConflictPolicyOnClient` compares it with the locked row
 * before either queue-producing branch, and `queueIncomingVersionOnClient`
 * stores the locked, matched generation. A committed move away and back during
 * the GET (same primary key, same textual id, same provider counter) moves the
 * generation, so nothing is queued from that GET; an ordinary edit does not.
 *
 * Real PostgreSQL (migration 163 trigger included). Only the Confluence client
 * (a stub whose page GET can be held) and the sync-conflict policy getter are
 * replaced. Generations are seeded and read as text, never as JS numbers.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../../test-db-helper.js';
import { getPool, query } from '../../../core/db/postgres.js';
import { confluenceToHtml, htmlToText } from '../../../core/services/content-converter.js';
import type { ConfluenceClient, ConfluencePage } from './confluence-client.js';

let activePolicy: 'confluence-wins' | 'compendiq-wins' | 'manual-review' = 'manual-review';
vi.mock('../../../core/services/sync-conflict-policy-service.js', () => ({
  getSyncConflictPolicy: () => activePolicy,
  initSyncConflictPolicyService: () => Promise.resolve(),
  DEFAULT_SYNC_CONFLICT_POLICY: 'confluence-wins',
  _resetForTests: () => {},
}));

// Import after the mock so sync-service picks up the stubbed policy getter.
const { __internal, decideConflictPolicyOnClient } = await import('./sync-service.js');

const dbAvailable = await isDbAvailable();
const SPACE = 'BIND';
const CONFLUENCE_ID = '354001';
const UPSTREAM_STORAGE = '<p>Upstream body</p>';
const ABOVE_2_53 = '9007199254740993';
const ADJACENT_BELOW = '9007199254740992';

let actorId: string;

function upstreamPage(version: number, title = 'Bound page', storage = UPSTREAM_STORAGE): ConfluencePage {
  return {
    id: CONFLUENCE_ID, title, status: 'current', type: 'page',
    version: { number: version, when: '2026-12-01T10:00:00.000Z', by: { displayName: 'Alice' } },
    body: { storage: { value: storage } },
    ancestors: [],
    metadata: { labels: { results: [] } },
  };
}

/** A Confluence client whose page GET can be held until the test releases it. */
function heldClient(page: ConfluencePage) {
  let release!: () => void;
  let entered!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  const client = {
    getPage: async () => { entered(); await released; return page; },
    getPageAttachments: async () => ({ results: [] }),
    getPageRestrictions: async () => [],
    getPageAncestors: async () => [],
  } as unknown as ConfluenceClient;
  return { client, reached, release };
}

function openClient(page: ConfluencePage): ConfluenceClient {
  const { client, release } = heldClient(page);
  release();
  return client;
}

/**
 * Edited Confluence page under manual review: synced at `remote` an hour ago,
 * edited locally since. `generation` is seeded as text through INSERT (the only
 * path that takes an explicit value).
 */
async function seedEditedPage(opts: {
  remote: number; generation?: string; html?: string; text?: string; title?: string;
}): Promise<number> {
  const r = await query<{ id: number }>(
    `INSERT INTO pages
       (source, confluence_id, space_key, title, body_storage, body_html, body_text, version, remote_version,
        last_synced, local_modified_at, confluence_binding_generation)
     VALUES ('confluence', $1, $2, $3, $4, $4, $5, $6, $6,
             NOW() - INTERVAL '1 hour', NOW() - INTERVAL '5 minutes', $7::bigint)
     RETURNING id`,
    [CONFLUENCE_ID, SPACE, opts.title ?? 'Bound page', opts.html ?? '<p>Local edit</p>', opts.text ?? 'Local edit',
      opts.remote, opts.generation ?? '0'],
  );
  return r.rows[0]!.id;
}

async function runSync(client: ConfluenceClient): Promise<void> {
  const counts = { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 };
  await __internal.syncPage(client, actorId, SPACE, { id: CONFLUENCE_ID }, new Date(), new Map(), counts, randomUUID());
}

async function queued(pageId: number) {
  const r = await query<{ confluence_version: number; title: string | null; binding_generation: string | null }>(
    `SELECT confluence_version, title, binding_generation::text FROM pending_sync_versions
      WHERE page_id = $1 ORDER BY detected_at`,
    [pageId],
  );
  return r.rows;
}

async function pageState(pageId: number) {
  const r = await query<{
    id: number; confluence_id: string | null; remote_version: number | null; generation: string;
    conflict_pending: boolean; conflict_detected_at: Date | null;
  }>(
    `SELECT id, confluence_id, remote_version, confluence_binding_generation::text AS generation,
            conflict_pending, conflict_detected_at
       FROM pages WHERE id = $1`,
    [pageId],
  );
  return r.rows[0]!;
}

/** The committed relocation round trip: same PK, same textual id, same provider counter. */
async function moveAwayAndBack(pageId: number): Promise<void> {
  await query(`UPDATE pages SET source = 'standalone', confluence_id = NULL WHERE id = $1`, [pageId]);
  await query(`UPDATE pages SET source = 'confluence', confluence_id = $2 WHERE id = $1`, [pageId, CONFLUENCE_ID]);
}

describe.skipIf(!dbAvailable)('scheduled sync enqueue is fenced to the binding it fetched for (ee#354)', () => {
  beforeAll(async () => { await setupTestDb(); }, 30_000);
  afterAll(async () => { await teardownTestDb(); });

  beforeEach(async () => {
    await truncateAllTables();
    activePolicy = 'manual-review';
    await query(`INSERT INTO spaces (space_key, space_name) VALUES ($1, $1) ON CONFLICT (space_key) DO NOTHING`, [SPACE]);
    const user = await query<{ id: string }>(
      `INSERT INTO users (username, password_hash, role) VALUES ('binding-sync', 'unused', 'user') RETURNING id`,
    );
    actorId = user.rows[0]!.id;
  });

  it('queues with the live generation (canonical text above 2^53)', async () => {
    const pageId = await seedEditedPage({ remote: 3, generation: ABOVE_2_53 });

    await runSync(openClient(upstreamPage(3)));

    expect(await queued(pageId)).toEqual([{ confluence_version: 3, title: 'Bound page', binding_generation: ABOVE_2_53 }]);
    expect((await pageState(pageId)).conflict_pending).toBe(true);
  });

  it('held GET across a committed move away and back: nothing queued, flag clear; a fresh GET queues the current generation', async () => {
    const pageId = await seedEditedPage({ remote: 3 });
    const held = heldClient(upstreamPage(3));

    const sync = runSync(held.client);
    await held.reached;
    await moveAwayAndBack(pageId);
    const moved = await pageState(pageId);
    // Same PK, same textual id, same provider counter: only the generation tells.
    expect(moved).toMatchObject({ id: pageId, confluence_id: CONFLUENCE_ID, remote_version: 3, generation: '2' });
    held.release();
    await sync;

    expect(await queued(pageId)).toEqual([]);
    expect(await pageState(pageId)).toMatchObject({ conflict_pending: false, conflict_detected_at: null });

    await runSync(openClient(upstreamPage(3)));
    expect(await queued(pageId)).toEqual([{ confluence_version: 3, title: 'Bound page', binding_generation: '2' }]);
    expect((await pageState(pageId)).conflict_pending).toBe(true);
  });

  it('held GET across an ordinary local edit still queues, with the unchanged generation', async () => {
    const pageId = await seedEditedPage({ remote: 3, generation: '5' });
    const held = heldClient(upstreamPage(3));

    const sync = runSync(held.client);
    await held.reached;
    await query(
      `UPDATE pages SET body_html = '<p>Edited again</p>', body_text = 'Edited again', title = 'Renamed locally',
              version = version + 1, local_modified_at = NOW()
        WHERE id = $1`,
      [pageId],
    );
    held.release();
    await sync;

    expect(await queued(pageId)).toEqual([{ confluence_version: 3, title: 'Bound page', binding_generation: '5' }]);
    expect((await pageState(pageId)).conflict_pending).toBe(true);
  });

  it('version jump, title-only branch: a move during the held GET queues nothing; a fresh GET queues', async () => {
    // The local body equals the incoming one; only the title was edited, so
    // the version-jump gate's title-only branch is the queue producer.
    const html = confluenceToHtml(UPSTREAM_STORAGE, CONFLUENCE_ID, SPACE);
    const pageId = await seedEditedPage({ remote: 3, html, text: htmlToText(html), title: 'Local title' });
    const held = heldClient(upstreamPage(4, 'Upstream title'));

    const sync = runSync(held.client);
    await held.reached;
    await moveAwayAndBack(pageId);
    held.release();
    await sync;

    expect(await queued(pageId)).toEqual([]);
    expect(await pageState(pageId)).toMatchObject({ remote_version: 3, conflict_pending: false });

    await runSync(openClient(upstreamPage(4, 'Upstream title')));
    expect(await queued(pageId)).toEqual([{ confluence_version: 4, title: 'Upstream title', binding_generation: '2' }]);
  });

  it('compares generations losslessly: an adjacent value above 2^53 is refused, the bound one queues', async () => {
    const pageId = await seedEditedPage({ remote: 3, generation: ABOVE_2_53 });
    const input = {
      confluenceId: CONFLUENCE_ID, confluenceVersion: 3, title: 'Bound page',
      bodyStorage: UPSTREAM_STORAGE, bodyHtml: '<p>Upstream body</p>', bodyText: 'Upstream body',
      labels: [], syncRunId: randomUUID(),
    };
    const decide = async (generation: string) => {
      const conn = await getPool().connect();
      try {
        await conn.query('BEGIN');
        const decision = await decideConflictPolicyOnClient(conn, {
          ...input, observed: { id: pageId, remote_version: 3, confluence_binding_generation: generation },
        });
        await conn.query('COMMIT');
        return decision.kind;
      } catch (err) {
        await conn.query('ROLLBACK');
        throw err;
      } finally {
        conn.release();
      }
    };

    expect(await decide(ADJACENT_BELOW)).toBe('stale_observation');
    expect(await queued(pageId)).toEqual([]);
    expect((await pageState(pageId)).conflict_pending).toBe(false);

    expect(await decide(ABOVE_2_53)).toBe('queued_for_review');
    expect(await queued(pageId)).toEqual([{ confluence_version: 3, title: 'Bound page', binding_generation: ABOVE_2_53 }]);
  });
});
