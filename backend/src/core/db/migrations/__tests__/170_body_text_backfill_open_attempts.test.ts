import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool } from '../../postgres.js';
import { isDbAvailable, setupTestDb, teardownTestDb } from '../../../../test-db-helper.js';

const available = await isDbAvailable();
const migration = readFileSync(new URL('../170_body_text_backfill_open_attempts.sql', import.meta.url), 'utf8');

describe.skipIf(!available)('migration 170: backfill claim witnesses', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await teardownTestDb(); });

  it('does not invent evidence for an older lease; a witness key cannot roll over and identify another session', async () => {
    const client = await getPool().connect();
    try {
      // Exercise the upgrade and exhaust only this transaction’s sequence.
      await client.query('BEGIN');
      await client.query('CREATE SCHEMA bt_upgrade');
      await client.query('SET LOCAL search_path = bt_upgrade');
      await client.query('CREATE TABLE admin_settings (LIKE public.admin_settings INCLUDING ALL)');
      const lease = (await client.query(
        `INSERT INTO admin_settings (setting_key, setting_value, updated_at)
         VALUES ('body_text_backfill_1735', '{"v":1,"status":"running"}', NOW()) RETURNING *`,
      )).rows;
      await client.query(migration);
      expect((await client.query('SELECT * FROM admin_settings')).rows).toEqual(lease);
      expect((await client.query('SELECT * FROM body_text_backfill_open_attempts')).rows).toEqual([]);
      const reserve = () => client.query<{ key: number }>(`SELECT nextval('body_text_backfill_witness_key')::integer AS key`);
      expect((await reserve()).rows[0]!.key).toBeGreaterThan(0);
      await client.query('ALTER SEQUENCE body_text_backfill_witness_key RESTART WITH 2147483647');
      expect((await reserve()).rows[0]!.key).toBe(2_147_483_647);
      await expect(reserve()).rejects.toMatchObject({ code: '2200H' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
