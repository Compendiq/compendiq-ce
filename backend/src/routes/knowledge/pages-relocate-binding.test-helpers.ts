import { createHash, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { query } from '../../core/db/postgres.js';
import { PAGE_LIFECYCLE_LOCK_KEY } from '../../core/db/advisory-locks.js';
import { waitWhilePending } from '../../test-db-helper.js';

// The on-database protocol, shared by independent installers. No dependency on
// the publication planner or its input types.
export const bindingNamespace = 2_180_001;

export async function bindingKey(raw: string): Promise<number> {
  return (await query<{ key: number }>('SELECT hashtext($1::text) AS key', [raw])).rows[0]!.key;
}

/** Observe the actual backend and blocker, not just some waiter in the cluster. */
export async function blockedWriter(
  operation: Promise<unknown>, blocker: number, lock: { namespace: number; key: number } | 'transactionid',
): Promise<number> {
  let pid: number | undefined;
  await waitWhilePending(operation, `writer blocked by PID ${blocker} on ${JSON.stringify(lock)}`, async () => {
    const match = await query<{ pid: number }>(
      `SELECT pid FROM pg_locks WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid)) AND ${
        lock === 'transactionid' ? "locktype = 'transactionid'" :
          "locktype = 'advisory' AND objsubid = 2 AND classid = $2::int::oid AND objid = $3::int::oid"}`,
      lock === 'transactionid' ? [blocker] : [blocker, lock.namespace, lock.key],
    );
    pid = match.rows[0]?.pid;
    return pid !== undefined;
  });
  return pid!;
}

export async function expectBeforeLifecycleAndJournal(pid: number, intentId: string): Promise<void> {
  expect((await query(`SELECT objid FROM pg_locks WHERE pid = $1 AND locktype = 'advisory'
    AND classid = $2 AND objsubid = 2 AND granted`, [pid, PAGE_LIFECYCLE_LOCK_KEY])).rows).toEqual([]);
  // An independent NOWAIT statement (not a snapshot read) proves the waiting
  // completion did not take its own durable journal before the binding key.
  expect((await query('SELECT id FROM page_write_intents WHERE id = $1 FOR UPDATE NOWAIT', [intentId])).rowCount).toBe(1);
}

/** Seed the fenced, acknowledged create that can race a relocation assignment. */
export async function acknowledgedCreate(input: {
  actor: string; raw: string; parent?: { id: number; raw: string }; restrictive?: boolean;
}): Promise<string> {
  const runtime = `relocation-peer-${randomUUID()}`;
  await query(`INSERT INTO page_writer_runtimes (runtime_id, deployment_identity, fenced_at, fence_reason, fence_proof)
    VALUES ($1, '{"fixture":"terminated creator"}', NOW(), 'Verified termination of the creating runtime',
            '{"kind":"verified_local_termination"}')`, [runtime]);
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  return (await query<{ id: string }>(`INSERT INTO page_write_intents
    (runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect, effect_started_at,
     remote_effect_started_at, remote_effects_completed_at, remote_terminal_result)
    VALUES ($1, 'pages.create.confluence', $2, $3::int[],
            COALESCE((SELECT jsonb_object_agg(id, jsonb_build_object('contentRevision', content_revision::text,
              'lifecycleRevision', lifecycle_revision::text)) FROM pages WHERE id = ANY($3::int[])), '{}'),
            'remote_terminal_only', $4::jsonb, NOW(), NOW(), NOW(), $5::jsonb) RETURNING id`,
  [runtime, input.actor, input.parent ? [input.parent.id] : [], JSON.stringify({ effectClass: 'remote',
    parentPageId: input.parent?.id ?? null, parentConfluenceId: input.parent?.raw ?? null, spaceKey: 'CONF',
    titleSha256: sha('A'), storageSha256: sha('<p>body</p>'),
    initialPolicy: input.restrictive ? 'none' : 'all', initialLabels: [input.restrictive ? 'no-ai' : 'all-ai'],
  }), JSON.stringify({ accepted: true, confluenceId: input.raw, expectedVersion: 1 })])).rows[0]!.id;
}
