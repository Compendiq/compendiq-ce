import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { expect } from 'vitest';
import { getPool, query } from '../../core/db/postgres.js';
import { PAGE_LIFECYCLE_LOCK_KEY } from '../../core/db/advisory-locks.js';
import { backendPid, seedEmbedding } from '../../core/services/ai-policy-lock-order.test-helpers.js';
import { confluenceToHtml, htmlToText } from '../../core/services/content-converter.js';
import { insertTestRuntime, waitWhilePending } from '../../test-db-helper.js';

export const creation = { raw: 'created-1', title: 'Created', storage: '<p>created</p>', space: 'LOCKS' };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const receipt = {
  accepted: true, confluenceId: creation.raw, expectedVersion: 1, observedConfluenceId: creation.raw, version: 1,
  titleSha256: sha(creation.title), storageSha256: sha(creation.storage),
};
export type Parent = { pageId: number; confluenceId: string };

export async function reserveChildId(): Promise<number> {
  return (await query<{ id: number }>("SELECT nextval(pg_get_serial_sequence('pages','id'))::integer AS id")).rows[0]!.id;
}

export async function seedSyncFirst(id: number, parent: Parent | null, policy: 'all' | 'local_only' | 'none' = 'all') {
  const html = confluenceToHtml(creation.storage, creation.raw, creation.space);
  const label = { all: 'all-ai', local_only: 'local-ai-only', none: 'no-ai' }[policy];
  await query(`INSERT INTO pages (id, confluence_id, title, body_storage, body_html, body_text, space_key,
      parent_id, version, remote_version, source, labels, ai_policy, ai_policy_revision, embedding_status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,1,'confluence',$9,$10,$11,$12)`,
  [id, creation.raw, creation.title, creation.storage, html, htmlToText(html), creation.space, parent?.confluenceId ?? null,
    ['walker', label], policy, policy === 'local_only' ? 1 : 0, policy === 'none' ? 'policy_blocked' : 'not_embedded']);
  if (policy !== 'none') await seedEmbedding(id);
}

export async function frozenCreate(actor: string, parent: Parent | null, terminal: Record<string, unknown> | null = receipt) {
  const runtime = await insertTestRuntime({ fenced: true });
  const { rows } = await query(`SELECT id, content_revision::text, lifecycle_revision::text FROM pages WHERE id=$1`, [parent?.pageId]);
  const id = randomUUID();
  await query(`INSERT INTO page_write_intents (id, runtime_id, kind, actor_id, page_ids, revisions,
      recovery_mode, effect, effect_started_at, remote_effect_started_at, remote_effects_completed_at, remote_terminal_result)
    VALUES ($1,$2,'pages.create.confluence',$3,$4,$5,'remote_terminal_only',$6,now(),now(),
      CASE WHEN $7::jsonb IS NOT NULL THEN now() END,$7)`,
  [id, runtime, actor, parent ? [parent.pageId] : [], JSON.stringify(Object.fromEntries(rows.map(r =>
    [r.id, { contentRevision: r.content_revision, lifecycleRevision: r.lifecycle_revision }]))),
  JSON.stringify({ effectClass: 'remote', parentPageId: parent?.pageId ?? null, parentConfluenceId: parent?.confluenceId ?? null,
    spaceKey: creation.space, titleSha256: receipt.titleSha256, storageSha256: receipt.storageSha256,
    initialPolicy: 'none', initialLabels: ['creator', 'no-ai'] }), terminal && JSON.stringify(terminal)]);
  return id;
}

export async function createJournal(probe = false) {
  const result = await query(`SELECT id, status, actor_id, page_ids, recovery_started_at IS NOT NULL AS claimed,
      remote_terminal_result AS receipt FROM page_write_intents WHERE kind='pages.create.confluence' ${probe ? 'FOR UPDATE NOWAIT' : ''}`);
  expect(result.rows).toHaveLength(1);
  return result.rows[0]!;
}

export async function debts() {
  return (await query(`SELECT id, actor_id, runtime_id, kind, status, page_ids, revisions, effect, remote_terminal_result
    FROM page_write_intents WHERE kind IN ('pages.create.labels','page.labels')`)).rows;
}

export async function evidence() {
  return (await query('SELECT payload FROM creation_policy_evidence')).rows.map(r => r.payload);
}

export async function policy(id: number) {
  return (await query(`SELECT labels, ai_policy, ai_policy_revision::integer AS revision FROM pages WHERE id=$1`, [id])).rows[0];
}

/** The backend queued on this exact two-int exclusive key, behind this particular holder. */
export async function waiter(operation: Promise<unknown>, blocker: number, key: number, id: number) {
  let pid = 0;
  await waitWhilePending(operation, `a waiter on ${key}/${id} behind PID ${blocker}`, async () => {
    const { rows } = await query<{ pid: number }>(`SELECT pid FROM pg_locks WHERE locktype='advisory'
      AND classid=$1 AND objid=$2 AND objsubid=2 AND mode='ExclusiveLock' AND NOT granted
      AND $3=ANY(pg_blocking_pids(pid))`, [key, id, blocker]);
    if (rows.length !== 1) return false;
    pid = rows[0]!.pid;
    return true;
  });
  return pid;
}

export async function expectLifecycleGranted(pid: number, id: number) {
  expect((await query(`SELECT pid FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND classid=$2
    AND objid=$3 AND objsubid=2 AND mode='ExclusiveLock' AND granted`, [pid, PAGE_LIFECYCLE_LOCK_KEY, id])).rows).toEqual([{ pid }]);
}

/** Session locks can be released one at a time; drain every operation after releasing all gates, even on failed assertions. */
export async function withGates(run: (gate: PoolClient, pid: number, track: <T>(p: Promise<T>) => Promise<T>) => Promise<void>) {
  const gate = await getPool().connect();
  const running: Promise<unknown>[] = [];
  try {
    await run(gate, await backendPid(gate), p => {
      running.push(p.catch(() => undefined));
      return p;
    });
  } finally {
    try { await gate.query('SELECT pg_advisory_unlock_all()'); } finally { gate.release(); }
    await Promise.all(running);
  }
}
