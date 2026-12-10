/**
 * #281 review — GLOBAL first-publication fence for the Confluence sync walker.
 *
 * A creator's restrictive create is dispatched to Confluence BEFORE its local
 * row exists; until the durable acknowledgment binds an exact `confluenceId`,
 * the admitted policy lives only in the pending `pages.create.confluence`
 * intent and NO heuristic (space, title, creator) can tell which fresh page
 * the walker sees is that creation. The walker therefore:
 *
 *   * DEFERS every weaker fresh import, in every space, while an unbound
 *     dispatched create (or outbound relocation) is pending — counted apart
 *     from failures, with the shared `spaces.last_synced` cursor held and no
 *     `sync.completed` emitted;
 *   * seeds a row bound by an exact acknowledged id no looser than the
 *     creator's durable statement, with its canonical label;
 *   * leaves unrelated bound ids and `all` statements inert.
 *
 * Real PostgreSQL; only the Confluence HTTP client is stubbed.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fenceTestRuntime,
  insertPreexistingLegacyRuntime,
  isDbAvailable,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  waitWhilePending,
} from '../../../test-db-helper.js';
import { getPool, query } from '../../../core/db/postgres.js';
import { CONFLUENCE_BINDING_LOCK_KEY, PAGE_LIFECYCLE_LOCK_KEY } from '../../../core/db/advisory-locks.js';
import { backendPid } from '../../../core/services/ai-policy-lock-order.test-helpers.js';
import { setWebhookEmitHook, _resetWebhookEmitHookForTests } from '../../../core/services/webhook-emit-hook.js';
import { updatePageAiPolicies, type AiPolicyMutationResult } from '../../../core/services/ai-policy-service.js';
import { reconcilePageWriteIntent } from '../../../core/services/page-write-admission.js';
import { registerOrdinaryPageWriteReconcilers } from './ordinary-page-write-reconciler.js';
import * as sync from './sync-service.js';
import { setAiPolicyEnforcementForTest } from '../../../core/services/ai-policy-activation.js';
import { PAGE_WRITER_ENFORCEMENT_VERSION } from '../../../core/services/page-baseline-governance.js';
import {
  boundConfluenceId,
  createIntentHoldsFence,
  FRESH_PUBLICATION_FENCE_ACTIVE_SQL,
  FreshPublicationDeferredError,
  resolveIngestionAiPolicy,
} from '../../../core/services/ai-policy-ingestion.js';
import { ConfluenceError, type ConfluenceClient, type ConfluencePage } from './confluence-client.js';
import { __internal } from './sync-service.js';

const dbAvailable = await isDbAvailable();
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

async function user(): Promise<string> {
  const n = randomUUID().slice(0, 8);
  const r = await query<{ id: string }>(
    `INSERT INTO users (username, email, password_hash, role) VALUES ($1, $2, 'x', 'admin') RETURNING id`,
    [`fp-${n}`, `fp-${n}@test.invalid`],
  );
  return r.rows[0]!.id;
}

/** A pending root create on a live runtime: dispatched; acknowledged only when `acknowledgedId` is given. */
async function pendingRootCreate(input: {
  actor: string; spaceKey: string; title: string; storage: string;
  initialPolicy: string; initialLabels: string[]; acknowledgedId?: string;
}): Promise<string> {
  const runtimeId = `creator-${randomUUID()}`;
  await query(
    `INSERT INTO page_writer_runtimes (runtime_id, deployment_identity, enforcement_version, ai_policy_enforcement_version)
     VALUES ($1, $2::jsonb, $3, 1)`,
    [runtimeId, JSON.stringify({ host: 'creator', pid: 1, startedAt: new Date().toISOString() }), PAGE_WRITER_ENFORCEMENT_VERSION],
  );
  const id = randomUUID();
  await query(
    `INSERT INTO page_write_intents
       (id, runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect,
        effect_started_at, remote_effect_started_at, remote_effects_completed_at, remote_terminal_result)
     VALUES ($1, $2, 'pages.create.confluence', $3, ARRAY[]::integer[], '{}'::jsonb, 'remote_terminal_only', $4::jsonb,
             NOW(), NOW(), CASE WHEN $5::text IS NULL THEN NULL ELSE NOW() END,
             CASE WHEN $5::text IS NULL THEN NULL ELSE jsonb_build_object('confluenceId', $5::text, 'accepted', TRUE, 'expectedVersion', 1) END)`,
    [
      id, runtimeId, input.actor,
      JSON.stringify({
        effectClass: 'remote', parentPageId: null, parentConfluenceId: null, spaceKey: input.spaceKey,
        titleSha256: sha(input.title), storageSha256: sha(input.storage),
        initialPolicy: input.initialPolicy, initialLabels: input.initialLabels,
      }),
      input.acknowledgedId ?? null,
    ],
  );
  return id;
}

async function bindAcknowledgment(intentId: string, confluenceId: string): Promise<void> {
  await query(
    `UPDATE page_write_intents
        SET remote_effects_completed_at = NOW(),
            remote_terminal_result = jsonb_build_object('confluenceId', $2::text, 'accepted', TRUE, 'expectedVersion', 1)
      WHERE id = $1`,
    [intentId, confluenceId],
  );
}

/** Malformed-journal fault injection: schema-valid but INVALID terminal metadata. */
async function injectInvalidReceipt(intentId: string, terminal: Record<string, unknown>): Promise<void> {
  await query(
    `UPDATE page_write_intents
        SET remote_effects_completed_at = NOW(), remote_terminal_result = $2::jsonb
      WHERE id = $1`,
    [intentId, JSON.stringify(terminal)],
  );
}

async function setEffectPolicy(intentId: string, initialPolicy: string, initialLabels: string[]): Promise<void> {
  await query(
    `UPDATE page_write_intents
        SET effect = effect || jsonb_build_object('initialPolicy', $2::text, 'initialLabels', $3::jsonb)
      WHERE id = $1`,
    [intentId, initialPolicy, JSON.stringify(initialLabels)],
  );
}

async function fenceActive(): Promise<boolean> {
  const r = await query<{ active: boolean }>(`SELECT ${FRESH_PUBLICATION_FENCE_ACTIVE_SQL} AS active`);
  return r.rows[0]!.active;
}

function remotePage(input: { id: string; title: string; storage: string; labels?: string[] }): ConfluencePage {
  return {
    id: input.id,
    title: input.title,
    status: 'current',
    version: { number: 1, when: '2026-10-13T00:00:00Z', by: { displayName: 'Creator' } },
    body: { storage: { value: input.storage } },
    metadata: { labels: { results: (input.labels ?? []).map((name) => ({ name })) } },
    ancestors: [],
  } as unknown as ConfluencePage;
}

function stubClient(pages: ConfluencePage[]): ConfluenceClient {
  return {
    getPage: async (id: string) => {
      const page = pages.find((p) => p.id === id);
      if (!page) throw new Error(`unexpected page ${id}`);
      return page;
    },
    getPageAttachments: async () => ({ results: [] }),
    getAllPagesInSpace: async () => pages,
    getModifiedPages: async () => pages,
    getAllPageIds: async () => new Set(pages.map((p) => p.id)),
  } as unknown as ConfluenceClient;
}

async function row(confluenceId: string) {
  const r = await query<{ ai_policy: string; labels: string[]; embedding_status: string }>(
    `SELECT ai_policy, labels, embedding_status FROM pages WHERE confluence_id = $1`,
    [confluenceId],
  );
  return r.rows[0];
}

async function lastSynced(spaceKey: string): Promise<Date | null> {
  const r = await query<{ last_synced: Date | null }>('SELECT last_synced FROM spaces WHERE space_key = $1', [spaceKey]);
  return r.rows[0]?.last_synced ?? null;
}

async function walkOne(userId: string, spaceKey: string, page: ConfluencePage) {
  const counts = { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 };
  await __internal.syncPage(stubClient([page]), userId, spaceKey, page, new Date(), new Map(), counts, randomUUID());
  return counts;
}

// The holder is independent of every production transaction. Always release
// it before draining the operations, including when a lock witness fails.
type HeldGate = { client: PoolClient; pid: number; track<T>(promise: Promise<T>): Promise<T> };
async function withGate(test: (gate: HeldGate) => Promise<void>) {
  const client = await getPool().connect();
  const jobs: Promise<unknown>[] = [];
  try {
    await client.query('BEGIN');
    await test({ client, pid: await backendPid(client), track<T>(promise: Promise<T>) {
      jobs.push(promise);
      void promise.catch(() => undefined);
      return promise;
    } });
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await Promise.allSettled(jobs);
  }
}

// A real walker's first INSERT of the gated page is invisible until released.
const INSERT_GATE = 2_180_098;
async function gatedInsert(rollback: boolean, test: (gate: HeldGate) => Promise<void>) {
  await query(`CREATE SEQUENCE fp_insert_attempt;
    CREATE FUNCTION fp_hold_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('fp_insert_attempt') = 1 THEN
        PERFORM pg_advisory_xact_lock(${INSERT_GATE});
        IF TG_ARGV[0] = 'rollback' THEN RAISE EXCEPTION 'first installer rolled back'; END IF;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER fp_hold_insert AFTER INSERT ON pages FOR EACH ROW WHEN (NEW.title = 'Gated')
      EXECUTE FUNCTION fp_hold_insert('${rollback ? 'rollback' : 'commit'}')`);
  try {
    await withGate(async (gate) => {
      await gate.client.query('SELECT pg_advisory_xact_lock($1)', [INSERT_GATE]);
      await test(gate);
    });
  } finally {
    await query('DROP TRIGGER fp_hold_insert ON pages; DROP FUNCTION fp_hold_insert(); DROP SEQUENCE fp_insert_attempt');
  }
}

async function waiter(operation: Promise<unknown>, blocker: number, key?: [number, number]): Promise<number> {
  let pid = 0;
  await waitWhilePending(operation, `a backend behind ${blocker} on ${key ?? 'a row'}`, async () => {
    const { rows } = await query<{ pid: number }>(
      `SELECT l.pid FROM pg_locks l WHERE NOT l.granted AND $1 = ANY(pg_blocking_pids(l.pid))
         AND (($2::integer IS NULL AND l.locktype = 'transactionid') OR
              (l.locktype = 'advisory' AND l.classid = $2::integer::oid AND l.objid = $3::integer::oid))`,
      [blocker, key?.[0] ?? null, key?.[1] ?? null],
    );
    pid = rows[0]?.pid ?? 0;
    return pid !== 0;
  });
  return pid;
}

async function lifecycleSet(pid: number): Promise<number[]> {
  return (await query<{ id: number }>(`SELECT objid::int AS id FROM pg_locks
    WHERE pid=$1 AND granted AND locktype='advisory' AND classid=$2 AND objsubid=2 ORDER BY objid`,
  [pid, PAGE_LIFECYCLE_LOCK_KEY])).rows.map((r) => r.id);
}

const PARENT = 2_180_099; // deliberately higher than a new child's serial PK
async function targetParent(page: ConfluencePage, id = PARENT, raw = 'parent-key') {
  await query(`INSERT INTO pages (id, confluence_id, source, space_key, title, visibility, version)
    VALUES ($1,$2,'confluence','FP','Parent','shared',1)`, [id, raw]);
  page.ancestors = [{ id: raw, title: 'Parent' }];
}

async function acknowledgedChild(creator: string, page: ConfluencePage, parent = PARENT) {
  const id = await pendingRootCreate({ actor: creator, spaceKey: 'FP', title: page.title, storage: page.body!.storage!.value,
    initialPolicy: 'none', initialLabels: ['no-ai'], acknowledgedId: page.id });
  await query(`UPDATE page_write_intents i SET page_ids=ARRAY[p.id],
    revisions=jsonb_build_object(p.id::text, jsonb_build_object('contentRevision',p.content_revision::text,
      'lifecycleRevision',p.lifecycle_revision::text)),
    effect=i.effect || jsonb_build_object('parentPageId',p.id,'parentConfluenceId',p.confluence_id)
    FROM pages p WHERE p.id=$1 AND i.id=$2`, [parent, id]);
  return id;
}

describe.skipIf(!dbAvailable)('sync walker first-publication fence (#281)', () => {
  beforeAll(async () => { await setupTestDb(); registerOrdinaryPageWriteReconcilers(); }, 30_000);
  afterAll(async () => { await teardownTestDb(); });
  beforeEach(async () => {
    await truncateAllTables();
    await query(`INSERT INTO spaces (space_key, space_name) VALUES ('FP', 'FP'), ('OTHER', 'OTHER')`);
  });

  it('defers a weaker fresh import in ANY space while a dispatched restrictive create is unbound', async () => {
    const creator = await user();
    const walker = await user();
    await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Secret plan', storage: '<p>restricted</p>',
      initialPolicy: 'none', initialLabels: ['no-ai'],
      // no acknowledgedId: the reply was lost
    });
    // A different space, a different title, a different principal: still fenced,
    // because the acknowledged page could have been moved before the reply.
    await expect(
      walkOne(walker, 'OTHER', remotePage({ id: 'cf-moved', title: 'Something else', storage: '<p>x</p>' })),
    ).rejects.toBeInstanceOf(FreshPublicationDeferredError);
    expect(await row('cf-moved')).toBeUndefined();
  });

  it('defers new restrictions while rollout is closed even when they satisfy the unbound fence', async () => {
    const creator = await user();
    await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Local plan', storage: '<p>l</p>',
      initialPolicy: 'local_only', initialLabels: ['ai-local-only'],
    });
    const page = remotePage({ id: 'cf-strict', title: 'Strict', storage: '<p>s</p>', labels: ['no-ai'] });
    const client = stubClient([page]);
    let attachmentCalls = 0;
    client.getPageAttachments = async () => { attachmentCalls++; return { results: [] }; };
    await expect(__internal.syncPage(client, creator, 'FP', page, new Date(), new Map(),
      { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 }, randomUUID()))
      .rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    expect(attachmentCalls).toBe(0);
    expect(await row('cf-strict')).toBeUndefined();
    await __internal.syncSpace(client, creator, 'FP', undefined, new Date(), new Map(), randomUUID());
    expect(await lastSynced('FP')).toBeNull();
  });

  it.each([1, 2])('defers existing snapshots at version %s without changing rows or advancing the cursor', async (version) => {
    const actor = await user();
    const page = remotePage({ id: 'cf-existing', title: 'Original', storage: '<p>original</p>' });
    await walkOne(actor, 'FP', page);
    const before = await query('SELECT * FROM pages WHERE confluence_id = $1', [page.id]);
    const incoming = remotePage({ id: page.id, title: 'Changed', storage: '<p>changed</p>', labels: ['ops', 'no-ai'] });
    incoming.version.number = version;
    await expect(walkOne(actor, 'FP', incoming)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    expect((await query('SELECT * FROM pages WHERE confluence_id = $1', [page.id])).rows).toEqual(before.rows);
    await __internal.syncSpace(stubClient([incoming]), actor, 'FP', undefined, new Date(), new Map(), randomUUID());
    expect(await lastSynced('FP')).toBeNull();
  });

  it('does not let a bound all journal authorize a new upstream restriction', async () => {
    const creator = await user();
    const page = remotePage({ id: 'cf-new-restriction', title: 'Original', storage: '<p>original</p>', labels: ['no-ai'] });
    await expect(walkOne(creator, 'FP', page))
      .rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Original', storage: '<p>original</p>',
      initialPolicy: 'all', initialLabels: ['all-ai'], acknowledgedId: page.id,
    });
    await expect(walkOne(creator, 'FP', page))
      .rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    expect(await row(page.id)).toBeUndefined();
  });

  it('seeds a row bound by the exact acknowledged id no looser than the durable statement, with its canonical label', async () => {
    const creator = await user();
    const storage = '<p>restricted body</p>';
    await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Secret plan', storage,
      initialPolicy: 'none', initialLabels: ['no-ai', 'ops'], acknowledgedId: 'cf-1',
    });
    // Same title, acknowledged as a DIFFERENT page: inert for cf-1.
    await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Secret plan', storage,
      initialPolicy: 'local_only', initialLabels: ['ai-local-only'], acknowledgedId: 'cf-other',
    });
    const counts = await walkOne(creator, 'FP', remotePage({ id: 'cf-1', title: 'Secret plan', storage, labels: ['team'] }));
    expect(counts.pagesCreated).toBe(1);
    const seeded = await row('cf-1');
    expect(seeded).toMatchObject({ ai_policy: 'none', embedding_status: 'policy_blocked' });
    expect([...seeded!.labels].sort()).toEqual(['no-ai', 'ops', 'team']);
  });

  it('does not borrow a bound policy for a substituted snapshot or inactive creator before attachment effects', async () => {
    const creator = await user();
    await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Original', storage: '<p>original</p>',
      initialPolicy: 'none', initialLabels: ['no-ai'], acknowledgedId: 'cf-bound',
    });
    const original = remotePage({ id: 'cf-bound', title: 'Original', storage: '<p>original</p>' });
    const variants = [
      { ...original, title: 'Substituted' },
      { ...original, body: { storage: { value: '<p>changed</p>' } } },
      { ...original, version: { ...original.version, number: 2 } },
      { ...original, ancestors: [{ id: 'different-parent' }] },
    ] as ConfluencePage[];
    for (const page of variants) {
      const client = stubClient([page]);
      let attachmentCalls = 0;
      client.getPageAttachments = async () => { attachmentCalls++; return { results: [] }; };
      await expect(__internal.syncPage(client, creator, 'FP', page, new Date(), new Map(),
        { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 }, randomUUID()))
        .rejects.toBeInstanceOf(FreshPublicationDeferredError);
      expect(attachmentCalls).toBe(0);
      expect(await row('cf-bound')).toBeUndefined();
    }
    await expect(walkOne(creator, 'OTHER', original)).rejects.toBeInstanceOf(FreshPublicationDeferredError);
    await query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [creator]);
    await expect(walkOne(creator, 'FP', original)).rejects.toBeInstanceOf(FreshPublicationDeferredError);
    expect(await row('cf-bound')).toBeUndefined();
  });

  it('does not turn contradictory bound journal labels into restrictive recovery authority', async () => {
    const creator = await user();
    const intentId = await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Legacy', storage: '<p>legacy</p>',
      initialPolicy: 'all', initialLabels: [], acknowledgedId: 'cf-legacy',
    });
    await setEffectPolicy(intentId, 'all', ['no-ai', 'local-ai-only']);
    const page = remotePage({ id: 'cf-legacy', title: 'Legacy', storage: '<p>legacy</p>' });
    const client = stubClient([page]);
    let attachmentCalls = 0;
    client.getPageAttachments = async () => { attachmentCalls++; return { results: [] }; };
    await expect(__internal.syncPage(client, creator, 'FP', page, new Date(), new Map(),
      { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 }, randomUUID()))
      .rejects.toMatchObject({ reason: 'unbound_create' });
    expect(attachmentCalls).toBe(0);
    expect(await row(page.id)).toBeUndefined();
  });

  it('boundConfluenceId accepts only a validated receipt (positive control + invalid shapes)', () => {
    const now = new Date();
    expect(boundConfluenceId({ confluenceId: 'cf-ok', accepted: true, expectedVersion: 1 }, now)).toBe('cf-ok');
    expect(boundConfluenceId(
      { confluenceId: 'cf-ok', accepted: true, expectedVersion: 1, observedConfluenceId: 'cf-ok', version: 1 }, now,
    )).toBe('cf-ok');
    // No completion timestamp: never bound regardless of the receipt body.
    expect(boundConfluenceId({ confluenceId: 'cf-ok', accepted: true, expectedVersion: 1 }, null)).toBeNull();
    expect(boundConfluenceId(null, now)).toBeNull();
    expect(boundConfluenceId({ confluenceId: '' , accepted: true, expectedVersion: 1 }, now)).toBeNull();
    expect(boundConfluenceId({ confluenceId: 'cf-x', accepted: false, expectedVersion: 0 }, now)).toBeNull();
    expect(boundConfluenceId({ confluenceId: 'cf-x', expectedVersion: 1 }, now)).toBeNull();
    expect(boundConfluenceId({ confluenceId: 'cf-x', accepted: true, expectedVersion: 0 }, now)).toBeNull();
    expect(boundConfluenceId({ confluenceId: 'cf-x', accepted: true, expectedVersion: 1.5 }, now)).toBeNull();
    expect(boundConfluenceId({ confluenceId: 'cf-x', accepted: true, expectedVersion: 1, observedConfluenceId: 'cf-y' }, now)).toBeNull();
    expect(boundConfluenceId({ confluenceId: 'cf-x', accepted: true, expectedVersion: 1, version: 2 }, now)).toBeNull();
  });

  it('invalid terminal metadata naming another existing page does NOT bind: the global fence and the cursor hold', async () => {
    const creator = await user();
    const other = await user();
    // An unrelated page that genuinely exists and is already imported.
    await walkOne(other, 'OTHER', remotePage({ id: 'cf-existing', title: 'Existing', storage: '<p>e</p>' }));
    expect(await row('cf-existing')).toBeDefined();

    const intentId = await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Secret plan', storage: '<p>r</p>',
      initialPolicy: 'none', initialLabels: ['no-ai'],
    });
    // Malformed-journal fault injection: schema-valid, invalid acknowledgment
    // (not accepted, version 0) pointing at the other page, with a completion
    // timestamp so migration-120 CHECK 5 admits it.
    await injectInvalidReceipt(intentId, { confluenceId: 'cf-existing', accepted: false, expectedVersion: 0 });
    expect(await fenceActive()).toBe(true);

    // Fresh-row admission: a weaker import is still deferred everywhere.
    const page = remotePage({ id: 'cf-new', title: 'Secret plan', storage: '<p>r</p>' });
    await expect(walkOne(creator, 'FP', page)).rejects.toBeInstanceOf(FreshPublicationDeferredError);
    expect(await row('cf-new')).toBeUndefined();

    // Cursor admission: another principal's EMPTY listing cannot advance.
    await __internal.syncSpace(stubClient([]), other, 'FP', undefined, new Date(), new Map(), randomUUID());
    expect(await lastSynced('FP')).toBeNull();

    // The unrelated page keeps its own policy: the invalid receipt is inert for it.
    const ingestionDefault = await resolveIngestionAiPolicy({ userId: other, spaceKey: 'OTHER', labels: [] });
    expect(await row('cf-existing')).toMatchObject({ ai_policy: ingestionDefault });

    // Positive control: a VALID receipt binds the exact id and releases the fence.
    await bindAcknowledgment(intentId, 'cf-new');
    expect(await fenceActive()).toBe(false);
    await __internal.syncSpace(stubClient([page]), creator, 'FP', undefined, new Date(), new Map(), randomUUID());
    expect(await row('cf-new')).toMatchObject({ ai_policy: 'none', labels: ['no-ai'] });
    expect(await lastSynced('FP')).not.toBeNull();
  });

  it('initialPolicy=all with a restrictive label is a restrictive statement for BOTH cursor and fresh-row admission', async () => {
    const creator = await user();
    const other = await user();
    const intentId = await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Plan', storage: '<p>r</p>',
      initialPolicy: 'all', initialLabels: ['no-ai'],
    });
    expect(await fenceActive()).toBe(true);
    const page = remotePage({ id: 'cf-all-noai', title: 'Plan', storage: '<p>r</p>' });
    await expect(walkOne(creator, 'FP', page)).rejects.toBeInstanceOf(FreshPublicationDeferredError);
    await __internal.syncSpace(stubClient([]), other, 'FP', undefined, new Date(), new Map(), randomUUID());
    expect(await lastSynced('FP')).toBeNull();

    // Non-string labels cannot exist durably: migration 137's
    // `page_write_intents_effect_policy_check` refuses them at the write.
    await expect(query(
      `UPDATE page_write_intents SET effect = effect || '{"initialPolicy":"all","initialLabels":[1]}'::jsonb WHERE id = $1`,
      [intentId],
    )).rejects.toMatchObject({ constraint: 'page_write_intents_effect_policy_check' });
    expect(await fenceActive()).toBe(true);

    // The frozen TS spelling `local-ai-only` (not in ai_policy_from_labels'
    // regex set) is restrictive for the cursor too.
    await setEffectPolicy(intentId, 'all', ['Local-AI-Only ']);
    expect(await fenceActive()).toBe(true);

    // A genuine `all` statement with no restrictive label is inert.
    await setEffectPolicy(intentId, 'all', ['ops']);
    expect(await fenceActive()).toBe(false);
    await __internal.syncSpace(stubClient([]), other, 'FP', undefined, new Date(), new Map(), randomUUID());
    expect(await lastSynced('FP')).not.toBeNull();
  });

  it('SQL cursor predicate and TS fresh-row decoder agree on every stored receipt/label shape (decoder-parity table)', async () => {
    const creator = await user();
    const other = await user();
    // 880001 is a genuinely existing, already-imported OTHER page.
    await walkOne(other, 'OTHER', remotePage({ id: '880001', title: 'Other', storage: '<p>o</p>' }));
    const intentId = await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Plan', storage: '<p>r</p>',
      initialPolicy: 'none', initialLabels: ['no-ai'],
    });

    type Case = { name: string; terminal: Record<string, unknown> | null; policy: string; labels: unknown[]; holds: boolean };
    const ok = { confluenceId: '880001', accepted: true, expectedVersion: 1 };
    const table: Case[] = [
      // Receipt identity: valid positive controls bind (fence released) …
      { name: 'valid minimal receipt', terminal: ok, policy: 'none', labels: ['no-ai'], holds: false },
      { name: 'valid full receipt', terminal: { ...ok, observedConfluenceId: '880001', version: 1 }, policy: 'none', labels: ['no-ai'], holds: false },
      { name: 'valid receipt, numeric-looking expectedVersion 2', terminal: { ...ok, expectedVersion: 2, version: 2 }, policy: 'none', labels: ['no-ai'], holds: false },
      // … malformed identities stay unbound.
      { name: 'observedConfluenceId as JSON number', terminal: { ...ok, observedConfluenceId: 880001 }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'observedConfluenceId as JSON null', terminal: { ...ok, observedConfluenceId: null }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'observedConfluenceId other page', terminal: { ...ok, observedConfluenceId: '880002' }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'version as JSON string', terminal: { ...ok, version: '1' }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'version mismatch', terminal: { ...ok, version: 2 }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'expectedVersion as string', terminal: { ...ok, expectedVersion: '1' }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'expectedVersion 0', terminal: { ...ok, expectedVersion: 0 }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'expectedVersion fractional', terminal: { ...ok, expectedVersion: 1.5 }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'expectedVersion unsafe', terminal: { ...ok, expectedVersion: 9007199254740992 }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'accepted false / version 0', terminal: { confluenceId: '880001', accepted: false, expectedVersion: 0 }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'accepted as string', terminal: { ...ok, accepted: 'true' }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'confluenceId as number', terminal: { ...ok, confluenceId: 880001 }, policy: 'none', labels: ['no-ai'], holds: true },
      { name: 'empty confluenceId', terminal: { ...ok, confluenceId: '' }, policy: 'none', labels: ['no-ai'], holds: true },
      // Label decoding on an unbound intent: restrictive spelling with any JS-trimmed whitespace holds.
      { name: 'all + no-ai', terminal: null, policy: 'all', labels: ['no-ai'], holds: true },
      { name: 'all + trailing TAB', terminal: null, policy: 'all', labels: ['no-ai\t'], holds: true },
      { name: 'all + leading NBSP + ideographic space', terminal: null, policy: 'all', labels: ['\u00a0No-AI\u3000'], holds: true },
      { name: 'all + CRLF', terminal: null, policy: 'all', labels: ['ai:none\r\n'], holds: true },
      { name: 'all + BOM', terminal: null, policy: 'all', labels: ['\ufefflocal_only'], holds: true },
      { name: 'all + inner space is an ordinary label', terminal: null, policy: 'all', labels: ['no -ai'], holds: false },
      { name: 'all + ordinary labels', terminal: null, policy: 'all', labels: ['ops', ' all-ai '], holds: false },
      { name: 'all + empty labels', terminal: null, policy: 'all', labels: [], holds: false },
      { name: 'local_only clean', terminal: null, policy: 'local_only', labels: [], holds: true },
    ];

    for (const c of table) {
      await query(
        `UPDATE page_write_intents
            SET effect = effect || jsonb_build_object('initialPolicy', $2::text, 'initialLabels', $3::jsonb),
                remote_terminal_result = $4::jsonb,
                remote_effects_completed_at = CASE WHEN $4::jsonb IS NULL THEN NULL ELSE NOW() END
          WHERE id = $1`,
        [intentId, c.policy, JSON.stringify(c.labels), c.terminal === null ? null : JSON.stringify(c.terminal)],
      );
      const stored = await query<{
        effect: Record<string, unknown>;
        remote_terminal_result: Record<string, unknown> | null;
        remote_effects_completed_at: Date | null;
      }>('SELECT effect, remote_terminal_result, remote_effects_completed_at FROM page_write_intents WHERE id = $1', [intentId]);
      const row0 = stored.rows[0]!;
      expect({ name: c.name, sql: await fenceActive() }).toEqual({ name: c.name, sql: c.holds });
      expect({ name: c.name, ts: createIntentHoldsFence(row0) }).toEqual({ name: c.name, ts: c.holds });
      // Fresh-row admission (walker) agrees with the cursor: an unrelated
      // weaker import is deferred iff the SQL predicate holds.
      const fresh = walkOne(creator, 'FP', remotePage({ id: `cf-${table.indexOf(c)}`, title: 'Fresh', storage: '<p>f</p>' }));
      if (c.holds) {
        await expect(fresh).rejects.toBeInstanceOf(FreshPublicationDeferredError);
        // Another principal's EMPTY listing cannot advance the shared cursor.
        await __internal.syncSpace(stubClient([]), other, 'FP', undefined, new Date(), new Map(), randomUUID());
        expect({ name: c.name, cursor: await lastSynced('FP') }).toEqual({ name: c.name, cursor: null });
      } else {
        await expect(fresh).resolves.toMatchObject({ pagesCreated: 1 });
      }
      // The unrelated existing page is never rewritten by any receipt shape.
      const unrelated = await row('880001');
      expect(unrelated!.ai_policy).toBe(await resolveIngestionAiPolicy({ userId: other, spaceKey: 'OTHER', labels: [] }));
    }
  });

  it('retains a deferred restriction when the upstream label is subsequently removed', async () => {
    const actor = await user();
    const page = remotePage({ id: 'cf-deferred', title: 'Deferred', storage: '<p>x</p>', labels: ['no-ai'] });
    await expect(walkOne(actor, 'FP', page)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    page.metadata!.labels!.results = [];
    page.version.number = 2;
    await expect(walkOne(actor, 'FP', page)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    const pending = await query(`SELECT policy, observed_revision, applied_at FROM ai_policy_deferred_ingestion
      WHERE source_id=$1 ORDER BY observed_revision`, [page.id]);
    expect(pending.rows).toEqual([
      { policy: 'none', observed_revision: '1', applied_at: null },
      { policy: 'none', observed_revision: '2', applied_at: null },
    ]);
    expect(await row(page.id)).toBeUndefined();
  });

  it('rolls back publication if the in-transaction derived-state purge fails', async () => {
    const actor = await user();
    await pendingRootCreate({ actor, spaceKey: 'FP', title: 'Atomic', storage: '<p>x</p>',
      initialPolicy: 'none', initialLabels: ['no-ai'], acknowledgedId: 'cf-atomic' });
    await query(`CREATE FUNCTION fail_policy_purge() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'purge fault'; END $$;
      CREATE TRIGGER fail_policy_purge BEFORE DELETE ON page_embeddings
      FOR EACH STATEMENT EXECUTE FUNCTION fail_policy_purge()`);
    try {
      await expect(walkOne(actor, 'FP', remotePage({ id: 'cf-atomic', title: 'Atomic', storage: '<p>x</p>' })))
        .rejects.toThrow('purge fault');
      expect(await row('cf-atomic')).toBeUndefined();
    } finally {
      await query('DROP TRIGGER fail_policy_purge ON page_embeddings; DROP FUNCTION fail_policy_purge()');
    }
    await walkOne(actor, 'FP', remotePage({ id: 'cf-atomic', title: 'Atomic', storage: '<p>x</p>' }));
    expect(await row('cf-atomic')).toMatchObject({ ai_policy: 'none', embedding_status: 'policy_blocked' });
  });

  it('rolls back a neutral fresh row when a restrictive observation arrives after preflight', async () => {
    const actor = await user();
    const page = remotePage({ id: 'cf-late-observation', title: 'Late', storage: '<p>x</p>' });
    const client = stubClient([page]);
    client.getPageAttachments = async () => {
      await query(`INSERT INTO ai_policy_deferred_ingestion
        (id, source, source_scope, source_id, observed_revision, policy, observed_by)
        VALUES ($1, 'confluence', 'shared', $2, 'earlier', 'none', $3)
        ON CONFLICT DO NOTHING`, [randomUUID(), page.id, actor]);
      return { results: [] };
    };
    await expect(__internal.syncPage(client, actor, 'FP', page, new Date(), new Map(),
      { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 }, randomUUID()))
      .rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
    expect(await row(page.id)).toBeUndefined();
    expect((await query(`SELECT applied_at, applied_page_id FROM ai_policy_deferred_ingestion
      WHERE source_id=$1`, [page.id])).rows).toEqual([{ applied_at: null, applied_page_id: null }]);
  });

  it('a page with no pending create is seeded by the ingestion rule alone', async () => {
    const creator = await user();
    await walkOne(creator, 'FP', remotePage({ id: 'cf-3', title: 'Ordinary', storage: '<p>x</p>' }));
    const ingestionDefault = await resolveIngestionAiPolicy({ userId: creator, spaceKey: 'FP', labels: [] });
    expect(await row('cf-3')).toMatchObject({ ai_policy: ingestionDefault, labels: ['all-ai'] });
  });

  it('a space walk counts the deferral apart from failures, holds the cursor, and resumes once the id is bound', async () => {
    const creator = await user();
    const intentId = await pendingRootCreate({
      actor: creator, spaceKey: 'FP', title: 'Secret plan', storage: '<p>r</p>',
      initialPolicy: 'none', initialLabels: ['no-ai'],
    });
    const page = remotePage({ id: 'cf-late', title: 'Secret plan', storage: '<p>r</p>' });
    await __internal.syncSpace(stubClient([page]), creator, 'FP', undefined, new Date(), new Map(), randomUUID());
    expect(await row('cf-late')).toBeUndefined();
    expect(await lastSynced('FP')).toBeNull();

    // An EMPTY listing by another principal still cannot advance the shared cursor.
    const other = await user();
    await __internal.syncSpace(stubClient([]), other, 'FP', undefined, new Date(), new Map(), randomUUID());
    expect(await lastSynced('FP')).toBeNull();

    await bindAcknowledgment(intentId, 'cf-late');
    await __internal.syncSpace(stubClient([page]), creator, 'FP', undefined, new Date(), new Map(), randomUUID());
    expect(await row('cf-late')).toMatchObject({ ai_policy: 'none', labels: ['no-ai'] });
    expect(await lastSynced('FP')).not.toBeNull();
  });

  it('defers a fresh restrictive import while an old runtime is active even with the switch on, and publishes it once fenced (#1881 N24)', async () => {
    const actor = await user();
    await setAiPolicyEnforcementForTest(true);
    try {
      // Registered before migration 151 installed the door (the upgrade case).
      const oldRuntime = await insertPreexistingLegacyRuntime();
      const page = remotePage({ id: 'cf-guarded', title: 'Guarded', storage: '<p>g</p>', labels: ['no-ai'] });
      await expect(walkOne(actor, 'FP', page)).rejects.toMatchObject({
        name: 'FreshPublicationDeferredError', reason: 'ai_policy_enforcement_unavailable',
      });
      expect(await row('cf-guarded')).toBeUndefined();

      await fenceTestRuntime(oldRuntime);
      await walkOne(actor, 'FP', page);
      expect(await row('cf-guarded')).toMatchObject({ ai_policy: 'none', labels: ['no-ai'] });
    } finally {
      await setAiPolicyEnforcementForTest(false);
    }
  });

  it.each([1, 2])('defers tightening an EXISTING row at version %s while an old runtime is active even with the switch on, and applies it once fenced (#1881 N24)', async (version) => {
    const actor = await user();
    await setAiPolicyEnforcementForTest(true);
    try {
      const page = remotePage({ id: 'cf-existing-guarded', title: 'Original', storage: '<p>original</p>' });
      await walkOne(actor, 'FP', page);
      const before = await query('SELECT * FROM pages WHERE confluence_id = $1', [page.id]);
      const oldRuntime = await insertPreexistingLegacyRuntime();
      const incoming = remotePage({ id: page.id, title: 'Changed', storage: '<p>changed</p>', labels: ['ops', 'no-ai'] });
      incoming.version.number = version;
      await expect(walkOne(actor, 'FP', incoming)).rejects.toMatchObject({
        name: 'FreshPublicationDeferredError', reason: 'ai_policy_enforcement_unavailable',
      });
      expect((await query('SELECT * FROM pages WHERE confluence_id = $1', [page.id])).rows).toEqual(before.rows);

      await fenceTestRuntime(oldRuntime);
      await walkOne(actor, 'FP', incoming);
      expect(await row(page.id)).toMatchObject({ ai_policy: 'none' });
    } finally {
      await setAiPolicyEnforcementForTest(false);
    }
  });

  it('revives only the matching trashed row when publishing an upstream version jump', async () => {
    const actor = await user();
    const page = remotePage({ id: 'restore-existing', title: 'Old', storage: '<p>old</p>' });
    await walkOne(actor, 'FP', page);
    const before = await query<{ id: number }>('UPDATE pages SET deleted_at=NOW() WHERE confluence_id=$1 RETURNING id', [page.id]);
    const incoming = remotePage({ id: page.id, title: 'Restored', storage: '<p>new</p>' });
    incoming.version.number = 2;
    await expect(walkOne(actor, 'FP', incoming)).resolves.toMatchObject({ pagesUpdated: 1, pagesCreated: 0 });
    expect((await query('SELECT id, deleted_at, title, body_storage, remote_version FROM pages WHERE confluence_id=$1',
      [page.id])).rows).toEqual([{ id: before.rows[0]!.id, deleted_at: null, title: 'Restored', body_storage: '<p>new</p>', remote_version: 2 }]);
  });

  it('refuses a malformed receipt naming this exact ID even when its policy does not hold the global fence', async () => {
    const actor = await user();
    const page = remotePage({ id: '123', title: 'Page', storage: '<p>same</p>' });
    const id = await pendingRootCreate({ actor, spaceKey: 'FP', title: page.title, storage: '<p>same</p>',
      initialPolicy: 'all', initialLabels: ['all-ai'] });
    for (const change of [{ accepted: false }, { confluenceId: 123 }, { observedConfluenceId: 'other' }, { titleSha256: sha('different') }]) {
      await injectInvalidReceipt(id, { confluenceId: page.id, expectedVersion: 1, accepted: true, ...change });
      await expect(walkOne(actor, 'FP', page)).rejects.toMatchObject({ reason: 'unbound_create' });
      expect(await row(page.id)).toBeUndefined();
    }
    expect((await query('SELECT id,status FROM page_write_intents')).rows).toEqual([{ id, status: 'pending' }]);
  });

  it('a late child is lifecycle-locked before journals; the parent-blocked bulk setter refuses and the newer body survives', async () => {
    const walker = await user();
    const creator = await user();
    const page = remotePage({ id: 'late-child', title: 'Incoming', storage: '<p>stale</p>', labels: ['no-ai'] });
    await targetParent(page);
    const intent = await acknowledgedChild(creator, page);
    await setAiPolicyEnforcementForTest(true);
    try {
      await withGate(async (gate) => {
        await gate.client.query('SELECT pg_advisory_xact_lock($1,$2)', [PAGE_LIFECYCLE_LOCK_KEY, PARENT]);
        const provider = stubClient([page]);
        let child = 0;
        let setterPid = 0;
        let setter!: Promise<AiPolicyMutationResult>;
        provider.getPageAttachments = async () => {
          const { rows } = await query<{ id: number }>(`INSERT INTO pages
            (confluence_id,source,space_key,title,body_storage,body_html,body_text,version,parent_id)
            VALUES ($1,'confluence','FP','Newer','<p>new</p>','<p>new</p>','new',3,'parent-key') RETURNING id`, [page.id]);
          child = rows[0]!.id;
          await query(`INSERT INTO ai_policy_deferred_ingestion (id,source,source_scope,source_id,observed_revision,policy,observed_by)
            VALUES ($1,'confluence','shared',$2,'1','none',$3)`, [randomUUID(), page.id, walker]);
          setter = gate.track(updatePageAiPolicies(creator, 'all', [PARENT, child].map((pageId) => ({ pageId, expectedRevision: 0 }))));
          setterPid = await waiter(setter, gate.pid, [PAGE_LIFECYCLE_LOCK_KEY, PARENT]);
          return { results: [] };
        };
        const counts = { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 };
        const run = gate.track(__internal.syncPage(provider, walker, 'FP', page, new Date(), new Map(), counts, randomUUID()));
        await waitWhilePending(run, 'setter holding the child', async () => setterPid !== 0);
        expect(await lifecycleSet(setterPid)).toEqual([child]);
        await waiter(run, setterPid, [PAGE_LIFECYCLE_LOCK_KEY, child]);
        await gate.client.query('SELECT id FROM page_write_intents WHERE id=$1 FOR UPDATE NOWAIT', [intent]);
        await gate.client.query('ROLLBACK');
        await expect(setter).resolves.toMatchObject({ ok: false, reason: 'page_write_busy' });
        await run;
        expect(counts).toMatchObject({ pagesCreated: 0, pagesUpdated: 0 });
        expect((await query('SELECT title,body_storage,version,ai_policy,ai_policy_revision FROM pages WHERE id=$1', [child])).rows)
          .toEqual([{ title: 'Newer', body_storage: '<p>new</p>', version: 3, ai_policy: 'none', ai_policy_revision: '1' }]);
        expect((await query('SELECT applied_page_id FROM ai_policy_deferred_ingestion WHERE source_id=$1', [page.id])).rows)
          .toEqual([{ applied_page_id: child }]);
        expect((await query('SELECT id,status FROM page_write_intents')).rows).toEqual([{ id: intent, status: 'pending' }]);
      });
    } finally { await setAiPolicyEnforcementForTest(false); }
  });

  it('a journal-backed child holds both lifecycle locks and the parent tuple through publication', async () => {
    const creator = await user();
    const page = remotePage({ id: 'fresh-bound', title: 'Gated', storage: '<p>x</p>' });
    await targetParent(page);
    const intent = await acknowledgedChild(creator, page);
    await gatedInsert(false, async (gate) => {
      const run = gate.track(walkOne(await user(), 'FP', page));
      const walkerPid = await waiter(run, gate.pid, [0, INSERT_GATE]);
      const setter = gate.track(updatePageAiPolicies(creator, 'all', [{ pageId: PARENT, expectedRevision: 0 }]));
      const setterPid = await waiter(setter, walkerPid, [PAGE_LIFECYCLE_LOCK_KEY, PARENT]);
      expect(await lifecycleSet(setterPid)).toEqual([]);
      // A writer bypassing the lifecycle (e.g. soft deletion) conflicts on
      // the tuple even for an update that would not change its key.
      await expect(query('SELECT id FROM pages WHERE id=$1 FOR NO KEY UPDATE NOWAIT', [PARENT]))
        .rejects.toMatchObject({ code: '55P03' });
      const lockedChildren = await lifecycleSet(walkerPid);
      await gate.client.query('ROLLBACK');
      await expect(run).resolves.toMatchObject({ pagesCreated: 1 });
      await expect(setter).resolves.toMatchObject({ ok: false, reason: 'page_write_busy' });
      const child = (await query('SELECT id, ai_policy, ai_policy_revision, labels FROM pages WHERE confluence_id=$1', [page.id])).rows[0]!;
      expect(lockedChildren).toEqual([child.id, PARENT]);
      expect(child).toMatchObject({ ai_policy: 'none', ai_policy_revision: '1', labels: ['no-ai'] });
      expect((await query('SELECT id,actor_id,status FROM page_write_intents')).rows).toEqual([{ id: intent, actor_id: creator, status: 'pending' }]);
    });
  });

  it('serializes an actual parent content jump behind a journal-backed child with a lower-numbered parent', async () => {
    const actor = await user();
    const page = remotePage({ id: 'child', title: 'Gated', storage: '<p>child</p>' });
    const parent = (await query<{ id: number }>("SELECT nextval(pg_get_serial_sequence('pages','id'))::int AS id")).rows[0]!.id;
    await targetParent(page, parent);
    const journal = await acknowledgedChild(actor, page, parent);
    const jump = remotePage({ id: 'parent-key', title: 'Parent v2', storage: '<p>changed</p>' });
    jump.version.number = 2;
    const provider = stubClient([page, jump]);
    const reads = vi.spyOn(provider, 'getPage');
    const walk = (item: ConfluencePage) => __internal.syncPage(provider, actor, 'FP', item, new Date(), new Map(),
      { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 }, randomUUID());
    await gatedInsert(false, async (gate) => {
      const childRun = gate.track(walk(page));
      const childPid = await waiter(childRun, gate.pid, [0, INSERT_GATE]);
      const parentRun = gate.track(walk(jump));
      await waiter(parentRun, childPid, [PAGE_LIFECYCLE_LOCK_KEY, parent]);
      expect((await query('SELECT title,version FROM pages WHERE id=$1', [parent])).rows).toEqual([{ title: 'Parent', version: 1 }]);
      const locks = await lifecycleSet(childPid);
      await gate.client.query('ROLLBACK');
      await Promise.all([childRun, parentRun]);
      const child = (await query('SELECT id, ai_policy, parent_id FROM pages WHERE confluence_id=$1', [page.id])).rows[0]!;
      expect(locks).toEqual([parent, child.id]);
      expect(child).toMatchObject({ ai_policy: 'none', parent_id: jump.id });
      expect((await query('SELECT title,remote_version FROM pages WHERE id=$1', [parent])).rows)
        .toEqual([{ title: jump.title, remote_version: 2 }]);
      expect((await query('SELECT id,status FROM page_write_intents')).rows).toEqual([{ id: journal, status: 'pending' }]);
      expect(reads.mock.calls).toEqual([[page.id], [jump.id]]);
    });
  });

  it('defers on a bypassing parent row writer and rechecks its committed revision on the next visit', async () => {
    const actor = await user();
    const page = remotePage({ id: 'child', title: 'Restricted', storage: '<p>child</p>' });
    await targetParent(page);
    const journal = await acknowledgedChild(actor, page);
    await withGate(async (gate) => {
      await gate.client.query('UPDATE pages SET title=$2 WHERE id=$1', [PARENT, 'changed']);
      await expect(walkOne(actor, 'FP', page)).rejects.toMatchObject({ reason: 'creator_parent_changed' });
      expect(await row(page.id)).toBeUndefined();
      await gate.client.query('COMMIT');
    });
    await expect(walkOne(actor, 'FP', page)).rejects.toMatchObject({ reason: 'unbound_create' });
    expect(await row(page.id)).toBeUndefined();
    expect((await query('SELECT id,status FROM page_write_intents')).rows).toEqual([{ id: journal, status: 'pending' }]);
  });

  it('refuses a valid late journal with an uncovered parent instead of taking that lifecycle after the journal', async () => {
    const actor = await user();
    const page = remotePage({ id: 'late-parent', title: 'Command', storage: '<p>child</p>' });
    const parent = (await query<{ id: number }>("SELECT nextval(pg_get_serial_sequence('pages','id'))::int AS id")).rows[0]!.id;
    await targetParent(page, parent);
    const child = parent + 1;
    await withGate(async (gate) => {
      await gate.client.query('SELECT pg_advisory_xact_lock($1,$2)', [PAGE_LIFECYCLE_LOCK_KEY, child]);
      const run = gate.track(walkOne(actor, 'FP', page));
      const walker = await waiter(run, gate.pid, [PAGE_LIFECYCLE_LOCK_KEY, child]);
      expect(await lifecycleSet(walker)).toEqual([]);
      const journal = await acknowledgedChild(actor, page, parent);
      await gate.client.query('ROLLBACK');
      await expect(run).rejects.toMatchObject({ reason: 'creator_parent_changed' });
      expect(await row(page.id)).toBeUndefined();
      expect((await query('SELECT id,status FROM page_write_intents')).rows).toEqual([{ id: journal, status: 'pending' }]);
    });
    await walkOne(actor, 'FP', page);
    expect(await row(page.id)).toMatchObject({ ai_policy: 'none', labels: ['no-ai'] });
  });

  it('retains a restriction on an unchanged-body visit that lost its live target, without reviving or updating the tombstone', async () => {
    const actor = await user();
    const page = remotePage({ id: 'soft-deleted', title: 'Unchanged', storage: '<p>same</p>' });
    await walkOne(actor, 'FP', page);
    await setAiPolicyEnforcementForTest(true);
    try {
      const provider = stubClient([page]);
      provider.getPage = async () => {
        await query('UPDATE pages SET deleted_at=NOW() WHERE confluence_id=$1', [page.id]);
        return { ...page, metadata: { labels: { results: [{ name: 'local-ai-only' }] } } };
      };
      await __internal.syncSpace(provider, actor, 'FP', undefined, new Date(), new Map(), randomUUID());
      expect(await lastSynced('FP')).toBeNull();
      expect((await query('SELECT ai_policy, deleted_at FROM pages WHERE confluence_id=$1', [page.id])).rows)
        .toEqual([{ ai_policy: 'all', deleted_at: expect.any(Date) }]);
      expect((await query('SELECT policy, applied_at FROM ai_policy_deferred_ingestion WHERE source_id=$1', [page.id])).rows)
        .toEqual([{ policy: 'local_only', applied_at: null }]);
    } finally { await setAiPolicyEnforcementForTest(false); }
  });

  it.each(['unchanged', 'jump decision', 'final', 'drawio repair', 'content only', 'recording failed'] as const)(
    'holds the space cursor across a supported purge: %s', async branch => {
      const actor = await user();
      const observer = await user();
      const page = remotePage({ id: 'old-source', title: 'Old page', storage: '<p>old</p>' });
      const provider = stubClient([page]);
      const deletes = stubClient([{ ...page, status: 'trashed' }]);
      const purge = async () => {
        await query("UPDATE pages SET deleted_at=now()-interval '31 days' WHERE confluence_id=$1", [page.id]);
        await __internal.purgeDeletedPages(deletes, 'FP');
      };
      const seen = () => query(`SELECT id, policy, observed_by, observed_revision, observed_at, applied_at, applied_page_id
        FROM ai_policy_deferred_ingestion WHERE source_id=$1`, [page.id]).then(r => r.rows);
      const completed = vi.fn(async () => {});
      const spaceWalk = (api: ConfluenceClient, who = observer) =>
        __internal.syncSpace(api, who, 'FP', undefined, new Date(), new Map(), randomUUID());
      await walkOne(actor, 'FP', page);
      page.metadata!.labels!.results = [{ name: 'no-ai' }];
      if (branch === 'final' || branch === 'jump decision') page.version.number = 2;
      if (branch === 'unchanged' || branch === 'jump decision') {
        // The unchanged case consumes this tuple; the jump leaves it pending.
        await setAiPolicyEnforcementForTest(false);
        await expect(walkOne(actor, 'FP', page)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
      }
      await setAiPolicyEnforcementForTest(true);
      setWebhookEmitHook(completed);
      try {
        if (branch === 'unchanged' || branch === 'content only') await walkOne(actor, 'FP', page);
        const oldId = (await query('SELECT id FROM pages WHERE confluence_id=$1', [page.id])).rows[0]!.id;
        const previous = await seen();
        if (branch === 'unchanged') {
          expect(previous).toMatchObject([{ observed_by: actor, applied_page_id: oldId, applied_at: expect.any(Date) }]);
          const denied = stubClient([page]);
          denied.getPage = async () => { throw new ConfluenceError('Forbidden', 403); };
          await expect(__internal.syncPage(denied, observer, 'FP', page, new Date(), new Map(),
            { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 }, randomUUID())).rejects.toMatchObject({ statusCode: 403 });
          expect(await seen()).toEqual(previous);
        }
        if (branch === 'content only') page.metadata!.labels!.results = []; // the old row itself remains `none`
        if (branch === 'drawio repair') {
          await query(`UPDATE pages SET body_storage=$2 WHERE id=$1`, [oldId,
            '<ac:structured-macro ac:name="drawio"><ac:parameter ac:name="diagramName">lost</ac:parameter></ac:structured-macro>']);
          provider.getModifiedPages = async () => [];
        }
        if (branch === 'recording failed') await query(`ALTER TABLE ai_policy_deferred_ingestion
          ADD CONSTRAINT fp_refuse_observation CHECK (source_id <> 'old-source')`);
        await query(`UPDATE spaces SET last_synced=now()-$1::interval WHERE space_key='FP'`,
          [branch === 'drawio repair' ? '1 hour' : '2 days']);
        const cursor = await lastSynced('FP');
        await withGate(async (gate) => {
          const waitForPlan = branch === 'final' || branch === 'jump decision';
          const lose = async () => {
            if (waitForPlan) await gate.client.query('SELECT pg_advisory_xact_lock($1,$2)', [PAGE_LIFECYCLE_LOCK_KEY, oldId]);
            else await purge();
          };
          const fetch = vi.spyOn(provider, 'getPage').mockImplementation(async () => {
            if (branch !== 'final') await lose();
            return page;
          });
          if (branch === 'final') provider.getPageAttachments = async () => { await lose(); return { results: [] }; };
          const walk = gate.track(spaceWalk(provider));
          if (waitForPlan) {
            await waiter(walk, gate.pid, [PAGE_LIFECYCLE_LOCK_KEY, oldId]);
            await purge(); // exact row disappears while the real walker waits
            await gate.client.query('ROLLBACK');
          }
          if (branch === 'recording failed') await expect(walk).rejects.toThrow('Could not confirm the deferred Confluence observation');
          else await walk;
          expect(fetch.mock.calls).toEqual([[page.id]]);
        });
        expect(await lastSynced('FP')).toEqual(cursor);
        expect(completed).not.toHaveBeenCalled();
        expect(await row(page.id)).toBeUndefined();
        if (branch === 'content only' || branch === 'recording failed') {
          expect(await seen()).toEqual([]);
          return;
        }
        const pending = await seen();
        expect(pending).toMatchObject([{ policy: 'none', observed_revision: String(page.version.number),
          applied_at: null, applied_page_id: null }]);
        if (branch === 'jump decision') expect(pending).toEqual(previous); // idempotent, including observer/time
        else expect(pending[0]!.observed_by).toBe(observer);
        if (branch === 'unchanged') {
          expect(pending[0]!.id).toBe(previous[0]!.id);
          expect(pending[0]!.observed_at.getTime()).toBeGreaterThan(previous[0]!.observed_at.getTime());
        }

        page.metadata!.labels!.results = [];
        // Other principals can advance this shared cursor. They cannot
        // consume the pending restriction without an authorized visit.
        await spaceWalk(stubClient([]), actor);
        expect((await lastSynced('FP'))!.getTime()).toBeGreaterThan(cursor!.getTime());
        expect(await seen()).toEqual(pending);
        if (branch === 'unchanged') {
          await setAiPolicyEnforcementForTest(false);
          await expect(walkOne(observer, 'FP', page)).rejects.toMatchObject({ reason: 'ai_policy_enforcement_unavailable' });
          expect(await seen()).toEqual(pending);
          expect(await row(page.id)).toBeUndefined();
          await setAiPolicyEnforcementForTest(true);
        }
        await spaceWalk(stubClient([page]));
        const replacement = (await query('SELECT id, ai_policy, labels FROM pages WHERE confluence_id=$1', [page.id])).rows[0]!;
        expect(replacement.id).not.toBe(oldId);
        expect(replacement).toMatchObject({ ai_policy: 'none', labels: ['no-ai'] });
        expect(await seen()).toMatchObject([{ id: pending[0]!.id, applied_at: expect.any(Date), applied_page_id: replacement.id }]);
        expect(completed.mock.calls).toHaveLength(2);
      } finally {
        if (branch === 'recording failed') await query('ALTER TABLE ai_policy_deferred_ingestion DROP CONSTRAINT IF EXISTS fp_refuse_observation');
        _resetWebhookEmitHookForTests();
        await setAiPolicyEnforcementForTest(false);
      }
    });

  it('uses only the validated cohort even if a second same-ID journal commits while the final ordered scan waits', async () => {
    const actor = await user();
    const page = remotePage({ id: 'cohort', title: 'This create', storage: '<p>ours</p>' });
    const valid = await pendingRootCreate({ actor, spaceKey: 'FP', title: page.title, storage: '<p>ours</p>',
      initialPolicy: 'all', initialLabels: ['all-ai'], acknowledgedId: page.id });
    await withGate(async (gate) => {
      const provider = stubClient([page]);
      provider.getPageAttachments = async () => {
        await gate.client.query('SELECT id FROM page_write_intents WHERE id=$1 FOR UPDATE', [valid]);
        return { results: [] };
      };
      const counts = { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 };
      const run = gate.track(__internal.syncPage(provider, actor, 'FP', page, new Date(), new Map(), counts, randomUUID()));
      await waiter(run, gate.pid);
      const late = await pendingRootCreate({ actor, spaceKey: 'FP', title: 'Another command', storage: '<p>different</p>',
        initialPolicy: 'none', initialLabels: ['no-ai'], acknowledgedId: page.id });
      await gate.client.query('ROLLBACK');
      await run;
      expect(counts.pagesCreated).toBe(1);
      expect(await row(page.id)).toMatchObject({ ai_policy: 'all', labels: ['all-ai'] });
      expect((await query('SELECT id FROM page_write_intents WHERE status=$1', ['pending'])).rows.map((r) => r.id).sort())
        .toEqual([valid, late].sort());
    });
  });

  it.each(['commit', 'rollback', 'rollback-denied'] as const)(
    'recovery queues behind an uncommitted walker binding before parent/journal acquisition: %s', async (outcome) => {
      const creator = await user();
      const admin = await user();
      const page = remotePage({ id: '00123', title: 'Gated', storage: '<p>exact</p>', labels: ['no-ai'] });
      await targetParent(page);
      const otherPage = remotePage({ id: '123', title: 'Independent', storage: '<p>other</p>' });
      const provider = stubClient([page, otherPage]);
      const fetch = vi.spyOn(provider, 'getPage');
      const actorClient = vi.spyOn(sync, 'getClientForUser').mockResolvedValue(provider);
      await setAiPolicyEnforcementForTest(true);
      try {
        await gatedInsert(outcome !== 'commit', async (gate) => {
          const install = gate.track(walkOne(admin, 'FP', page));
          const installerPid = await waiter(install, gate.pid, [0, INSERT_GATE]);
          const lockedChildren = await lifecycleSet(installerPid);
          const intent = await acknowledgedChild(creator, page);
          await fenceTestRuntime((await query('SELECT runtime_id FROM page_write_intents WHERE id=$1', [intent])).rows[0]!.runtime_id);
          const recover = gate.track(reconcilePageWriteIntent(intent, { actorId: admin, reason: 'Publish the interrupted create after fencing' }));
          const hash = (await query('SELECT hashtext($1) AS key', [page.id])).rows[0]!.key;
          const publisherPid = await waiter(recover, installerPid, [CONFLUENCE_BINDING_LOCK_KEY, hash]);
          expect(await lifecycleSet(publisherPid)).toEqual([]);
          await query('SELECT id FROM page_write_intents WHERE id=$1 FOR UPDATE NOWAIT', [intent]);
          expect(fetch).not.toHaveBeenCalled();
          // The two opaque IDs differ only by padding. A different parent can
          // settle while the first installer and its contender still wait.
          if (outcome === 'commit') {
            await targetParent(otherPage, PARENT + 1, 'other-parent');
            const other = await acknowledgedChild(admin, otherPage, PARENT + 1);
            await fenceTestRuntime((await query('SELECT runtime_id FROM page_write_intents WHERE id=$1', [other])).rows[0]!.runtime_id);
            let settled = false;
            const independent = gate.track(reconcilePageWriteIntent(other, { actorId: admin, reason: 'Recover an independent creation' })
              .finally(() => { settled = true; }));
            await waitWhilePending(install, 'the unrelated create to settle', async () => settled);
            await expect(independent).resolves.toMatchObject({ status: 'reconciled_applied' });
          }
          expect(await row(page.id)).toBeUndefined();
          if (outcome !== 'rollback') {
            await query(`UPDATE users SET role='user' WHERE id=$1`, [creator]);
            const { rows: [role] } = await query(`INSERT INTO roles(name,display_name,permissions)
              VALUES ('fp-reader','Read only',ARRAY['read']) RETURNING id`);
            await query(`INSERT INTO space_role_assignments(space_key,principal_type,principal_id,role_id)
              VALUES ('FP','user',$1,$2)`, [creator, role!.id]);
          }
          await gate.client.query('ROLLBACK');
          if (outcome === 'commit') await expect(install).resolves.toMatchObject({ pagesCreated: 1 });
          else await expect(install).rejects.toThrow('first installer rolled back');
          if (outcome === 'rollback-denied') {
            await expect(recover).rejects.toMatchObject({ statusCode: 403 });
            expect(await row(page.id)).toBeUndefined();
            expect((await query('SELECT id,status FROM page_write_intents')).rows).toEqual([{ id: intent, status: 'pending' }]);
          } else {
            await expect(recover).resolves.toMatchObject({ status: 'reconciled_applied' });
            const child = (await query('SELECT id,ai_policy_revision,labels FROM pages WHERE confluence_id=$1', [page.id])).rows[0]!;
            expect(lockedChildren.includes(child.id)).toBe(outcome === 'commit');
            expect(child).toMatchObject({ ai_policy_revision: '1', labels: ['no-ai'] });
            expect((await query(`SELECT actor_id,page_ids,status FROM page_write_intents WHERE kind='pages.create.labels'
              AND page_ids=ARRAY[$1]::int[]`, [child.id])).rows)
              .toEqual([{ actor_id: creator, page_ids: [child.id], status: 'pending' }]);
          }
          expect(fetch.mock.calls.filter(([id]) => id === page.id)).toEqual([[page.id]]);
        });
      } finally { actorClient.mockRestore(); await setAiPolicyEnforcementForTest(false); }
    });
});
