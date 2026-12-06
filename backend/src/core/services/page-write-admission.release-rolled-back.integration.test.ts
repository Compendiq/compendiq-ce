import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';
import { getPool, query } from '../db/postgres.js';
import {
  _localIntentEntriesForTest,
  cancelPageWriteIntentBeforeEffect,
  getPageWriterRuntimeId,
  lockPageLifecycle,
  lockPageWriterRuntime,
  pageWriteIntentHoldsDrain,
  releaseRolledBackPageWriteIntent,
  reservePageWriteIntent,
  reservePageWriteIntentInTransaction,
  type PageWriteIntent,
} from './page-write-admission.js';

const available = await isDbAvailable();

/**
 * #2146 — a reservation made inside a caller's transaction leaves entries in
 * this process's maps. When that transaction is known to have rolled back,
 * nothing settles them; `releaseRolledBackPageWriteIntent` removes exactly
 * those, and nothing of an intent that may exist.
 */
describe.skipIf(!available)('releaseRolledBackPageWriteIntent (#2146)', () => {
  let pageId = 0;

  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await teardownTestDb(); });
  beforeEach(async () => {
    await truncateAllTables();
    const page = await query<{ id: number }>(
      `INSERT INTO pages (space_key, title, body_html, body_text, version, source, embedding_dirty, embedding_status)
       VALUES ('TEST', 'Reserved page', '<p>v1</p>', 'v1', 1, 'standalone', FALSE, 'not_embedded') RETURNING id`,
    );
    pageId = page.rows[0]!.id;
  });

  const input = () => ({ pageIds: [pageId], kind: 'icon.metadata.patch', effect: { effectClass: 'local' } });

  async function reserveAndRollBack(): Promise<PageWriteIntent> {
    const runtimeId = await getPageWriterRuntimeId();
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await lockPageWriterRuntime(client, runtimeId);
      await lockPageLifecycle(client, [pageId]);
      const intent = await reservePageWriteIntentInTransaction(client, input());
      await client.query('ROLLBACK');
      return intent;
    } finally {
      client.release();
    }
  }

  it('removes the entries of a reservation that rolled back, however often that happens', async () => {
    const before = _localIntentEntriesForTest();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const intent = await reserveAndRollBack();
      expect(_localIntentEntriesForTest().effects[intent.id]).toBe('reserved_uncommitted');
      expect(_localIntentEntriesForTest().recoveryModes).toContain(intent.id);
      // As before the release existed, such an entry never held the runtime's drain.
      expect(pageWriteIntentHoldsDrain(intent.id)).toBe(false);

      releaseRolledBackPageWriteIntent(intent);
      releaseRolledBackPageWriteIntent(intent);
    }
    expect(_localIntentEntriesForTest()).toEqual(before);
    expect((await query('SELECT 1 FROM page_write_intents')).rowCount).toBe(0);
  });

  it('leaves a committed reservation alone: its intent exists and is settled the ordinary way', async () => {
    const intent = await reservePageWriteIntent(input());
    const entries = _localIntentEntriesForTest();
    expect(entries.effects[intent.id]).toBe('reserved');

    releaseRolledBackPageWriteIntent(intent);

    expect(_localIntentEntriesForTest()).toEqual(entries);
    await cancelPageWriteIntentBeforeEffect(intent);
    expect(_localIntentEntriesForTest().effects[intent.id]).toBeUndefined();
    expect((await query<{ status: string }>('SELECT status FROM page_write_intents WHERE id = $1', [intent.id])).rows)
      .toEqual([{ status: 'cancelled' }]);
  });
});
