import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  setupTestDb,
  truncateAllTables,
  teardownTestDb,
  isDbAvailable,
  usecaseCheckMigrations,
  laterFunctionRedefinitions,
} from '../../../../test-db-helper.js';
import { query, runMigrations } from '../../postgres.js';

const dbAvailable = await isDbAvailable();

const migrationsDir = path.dirname(fileURLToPath(import.meta.url)) + path.sep + '..';

/**
 * Undo the schema damage the pre-054 simulation cases below inflict on the
 * SHARED test database: force the affected migrations to re-run by deleting
 * their `_migrations` rows. Exported shape kept local — it is only ever the
 * cleanup, plus the regression test that pins it.
 */
async function repairSharedSchema(): Promise<void> {
  // Several cases below `DROP TABLE IF EXISTS llm_providers CASCADE` to
  // simulate the pre-054 world. That CASCADE also removes migration 087's
  // FK on llm_model_capabilities, and the runner will not rebuild it
  // because `_migrations` still lists 087 as applied — which silently
  // breaks every later CASCADE assertion against this shared test DB.
  // Force 087 to re-run so the constraint is back before the pool closes.
  await query(`DROP TABLE IF EXISTS llm_model_capabilities CASCADE`);
  // The same cases recreate llm_usecase_assignments from 054's original DDL,
  // silently reverting its usecase CHECK to the five original names (#1104 was
  // the first victim). Same fix, over every widener rather than a hardcoded
  // one — all of them are idempotent (`DROP CONSTRAINT IF EXISTS` + `ADD`).
  // Replaying only the widener that happened to be current when this file was
  // written would leave the constraint NARROWER than the schema, which is the
  // exact bug this comment used to describe for 090 — so the list is
  // `usecaseCheckMigrations()`, which lives in `test-db-helper.ts` because the
  // helper repairs the same constraint for every file (`restoreUsecaseCheck`)
  // and one definition of "which migrations write it" is enough.
  //
  // The rows go first: replaying the wideners in order means an OLDER one
  // briefly re-imposes its shorter list, and `ADD CONSTRAINT` validates
  // existing rows — so a row naming a use case a LATER migration introduced
  // aborts the replay. Content is not what this repairs, and every test file
  // seeds its own.
  await query(`TRUNCATE TABLE llm_usecase_assignments`);
  // The recreated llm_providers also lacks 135's locality / config-revision
  // columns and trigger (#280). Without them every later AI-policy admission
  // in this worker fails CLOSED as `policy_unavailable`, so summary/quality
  // workers leave pages `pending` for reasons unrelated to the file under
  // test. 135 is idempotent; replay it too — and 136 AFTER it: 135 defines a
  // regex-based `ai_policy_from_labels` that 136 replaces with the frozen
  // synonym table, so replaying 135 alone would silently revert label
  // semantics for every later suite in this worker (#280 review).
  // Replaying 135 and 136 also reinstalls their bodies of functions a LATER
  // migration rewrote (138's `ai_policy_apply_label`, called by product SQL);
  // those rewriters re-run after them, in order (#2053).
  const replayed = ['135_article_ai_policy.sql', '136_article_ai_policy_labels.sql'];
  await query(`DELETE FROM _migrations WHERE name = ANY($1::text[])`, [
    [
      '087_llm_model_capabilities.sql',
      ...replayed,
      ...replayed.flatMap((file) => laterFunctionRedefinitions(file)),
      ...usecaseCheckMigrations(),
    ],
  ]);
  await runMigrations();
  // The CASCADE also drops 115's inline FK on page_image_analyses, and 115's
  // `CREATE TABLE IF NOT EXISTS` would not restore it even if replayed (#2053).
  await query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'page_image_analyses_provider_id_fkey') THEN
      ALTER TABLE page_image_analyses ADD CONSTRAINT page_image_analyses_provider_id_fkey
        FOREIGN KEY (provider_id) REFERENCES llm_providers(id) ON DELETE SET NULL;
    END IF;
  END $$`);
}

describe.skipIf(!dbAvailable)('Migration 054 — multi LLM providers', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => {
    await repairSharedSchema();
    await teardownTestDb();
  });
  beforeEach(async () => { await truncateAllTables(); });

  async function seedLegacy(rows: Record<string, string>) {
    for (const [k, v] of Object.entries(rows)) {
      await query(
        `INSERT INTO admin_settings (setting_key, setting_value) VALUES ($1, $2)
         ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
        [k, v],
      );
    }
  }

  it('creates llm_providers and llm_usecase_assignments tables', async () => {
    const tables = await query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname='public'
       AND tablename IN ('llm_providers','llm_usecase_assignments')`,
    );
    expect(tables.rows.map(r => r.tablename).sort()).toEqual(
      ['llm_providers', 'llm_usecase_assignments'],
    );
  });

  it('enforces single default via partial unique index', async () => {
    const idx = await query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename='llm_providers'
         AND indexname='llm_providers_one_default'`,
    );
    expect(idx.rows).toHaveLength(1);
  });

  it('RESTRICTs delete of provider referenced by a use-case row', async () => {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO llm_providers (name, base_url, auth_type, verify_ssl, is_default)
       VALUES ('P1','http://x/v1','none',true,true) RETURNING id`,
    );
    const id = rows[0]!.id;
    await query(
      `INSERT INTO llm_usecase_assignments (usecase, provider_id, model)
       VALUES ('chat', $1, 'm1')`,
      [id],
    );
    await expect(
      query(`DELETE FROM llm_providers WHERE id=$1`, [id]),
    ).rejects.toThrow(/violates foreign key constraint/i);
  });

  it('seeds OpenAI provider from legacy admin_settings (true pre-054 path)', async () => {
    // Re-create a true pre-054 state: the CREATE TABLE statements in 054 are
    // IF NOT EXISTS, so the tables still exist after truncate. Drop them so the
    // migration re-runs its full body against the seeded legacy data.
    await seedLegacy({
      llm_provider: 'openai',
      openai_base_url: 'https://api.openai.com',
      openai_model: 'gpt-4o-mini',
    });
    const sql = await (await import('node:fs')).promises.readFile(
      new URL('../054_llm_providers.sql', import.meta.url), 'utf8',
    );
    await query(`DROP TABLE IF EXISTS llm_usecase_assignments CASCADE`);
    await query(`DROP TABLE IF EXISTS llm_providers CASCADE`);
    await query(sql);
    const providers = await query<{ name: string; default_model: string | null; is_default: boolean }>(
      `SELECT name, default_model, is_default FROM llm_providers ORDER BY name`,
    );
    expect(providers.rows).toEqual([
      expect.objectContaining({ name: 'OpenAI', default_model: 'gpt-4o-mini', is_default: true }),
    ]);
    const keys = await query<{ setting_key: string }>(
      `SELECT setting_key FROM admin_settings
       WHERE setting_key IN ('llm_provider','openai_base_url','openai_model')`,
    );
    expect(keys.rows).toEqual([]);
  });

  it('seeds Ollama provider with sentinel when legacy ollama_model present', async () => {
    await truncateAllTables();
    await seedLegacy({ llm_provider: 'ollama', ollama_model: 'qwen3:4b' });
    const sql = await (await import('node:fs')).promises.readFile(
      new URL('../054_llm_providers.sql', import.meta.url), 'utf8',
    );
    // Each pre-054 case must drop the tables first to simulate the real path.
    await query(`DROP TABLE IF EXISTS llm_usecase_assignments CASCADE`);
    await query(`DROP TABLE IF EXISTS llm_providers CASCADE`);
    await query(sql);
    const p = await query<{ name: string; base_url: string; default_model: string; is_default: boolean }>(
      `SELECT name, base_url, default_model, is_default FROM llm_providers`,
    );
    expect(p.rows).toEqual([
      { name: 'Ollama', base_url: 'http://localhost:11434/v1', default_model: 'qwen3:4b', is_default: true },
    ]);
  });

  it('does NOT seed Ollama on OpenAI-only legacy installs', async () => {
    await truncateAllTables();
    await seedLegacy({ llm_provider: 'openai', openai_model: 'gpt-4o' });
    const sql = await (await import('node:fs')).promises.readFile(
      new URL('../054_llm_providers.sql', import.meta.url), 'utf8',
    );
    // Each pre-054 case must drop the tables first to simulate the real path.
    await query(`DROP TABLE IF EXISTS llm_usecase_assignments CASCADE`);
    await query(`DROP TABLE IF EXISTS llm_providers CASCADE`);
    await query(sql);
    const p = await query<{ name: string }>(`SELECT name FROM llm_providers`);
    expect(p.rows.map(r => r.name)).toEqual(['OpenAI']);
  });

  it('seeds use-case rows from legacy per-use-case keys', async () => {
    await truncateAllTables();
    await seedLegacy({
      llm_provider: 'ollama',
      ollama_model: 'qwen3:4b',
      openai_base_url: 'https://api.openai.com',
      openai_model: 'gpt-4o',
      llm_usecase_summary_provider: 'openai',
      llm_usecase_summary_model: 'gpt-4o-mini',
      embedding_model: 'bge-m3',
    });
    const sql = await (await import('node:fs')).promises.readFile(
      new URL('../054_llm_providers.sql', import.meta.url), 'utf8',
    );
    // Each pre-054 case must drop the tables first to simulate the real path.
    await query(`DROP TABLE IF EXISTS llm_usecase_assignments CASCADE`);
    await query(`DROP TABLE IF EXISTS llm_providers CASCADE`);
    await query(sql);
    const assigns = await query<{ usecase: string; provider_name: string | null; model: string | null }>(
      `SELECT a.usecase, p.name AS provider_name, a.model
       FROM llm_usecase_assignments a
       LEFT JOIN llm_providers p ON p.id = a.provider_id
       ORDER BY a.usecase`,
    );
    expect(assigns.rows).toEqual([
      { usecase: 'embedding', provider_name: 'Ollama', model: 'bge-m3' },
      { usecase: 'summary', provider_name: 'OpenAI', model: 'gpt-4o-mini' },
    ]);
  });

  it('repairs the usecase CHECK to the NEWEST writer, not to a hardcoded one', async () => {
    // The cases above leave the shared database carrying 054's original
    // five-name CHECK. The repair in `afterAll` has to put every later
    // rewriter back — if it re-runs only the one that was current
    // when it was written, the constraint ends up narrower than the schema
    // and the *next* test file to assert on a newer use case fails for a
    // reason that has nothing to do with it (093 hit exactly this).
    //
    // The newest writer is no longer a widener: #1618's 118 drops and re-adds
    // the constraint WITHOUT `image_embedding`, so the repair must follow a
    // narrowing too.
    const rewriters = usecaseCheckMigrations();
    expect(rewriters.length).toBeGreaterThan(1); // 090, 093, 108, 115, 118 today

    // Names the newest writer admits — read from the migration rather than
    // listed here, so a future rewriter is covered without editing this test.
    const newest = fs.readFileSync(path.join(migrationsDir, rewriters[rewriters.length - 1]!), 'utf8');
    const listed = /CHECK\s*\(\s*usecase\s+IN\s*\(([^)]*)\)/i.exec(newest);
    expect(listed).not.toBeNull();
    const expected = [...listed![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    expect(expected).not.toContain('image_embedding');
    expect(expected).toContain('inline_completion');
    expect(expected).toContain('image_analysis');

    // Revert to 054's inline five — exactly the end state the pre-054 cases
    // above produce by recreating the table from 054's own DDL.
    await query(`ALTER TABLE llm_usecase_assignments DROP CONSTRAINT IF EXISTS llm_usecase_assignments_usecase_check`);
    await query(
      `ALTER TABLE llm_usecase_assignments ADD CONSTRAINT llm_usecase_assignments_usecase_check
         CHECK (usecase IN ('chat','summary','quality','auto_tag','embedding'))`,
    );

    await repairSharedSchema();

    for (const usecase of expected) {
      await query(
        `INSERT INTO llm_usecase_assignments (usecase, provider_id, model)
         VALUES ($1, NULL, 'm')
         ON CONFLICT (usecase) DO NOTHING`,
        [usecase],
      );
    }
    const { rows } = await query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM llm_usecase_assignments',
    );
    expect(rows[0]!.count).toBe(String(expected.length));
    await expect(
      query(`INSERT INTO llm_usecase_assignments (usecase) VALUES ('bogus')`),
    ).rejects.toThrow();
  });

  it('repairs the frozen AI policy label table (136) after replaying 135, not 135\'s regex reader', async () => {
    // Replaying 135 alone re-installs its regex-based `ai_policy_from_labels`
    // (which admits `ai-none`); the repair must end with 136's exact table.
    const sql135 = fs.readFileSync(path.join(migrationsDir, '135_article_ai_policy.sql'), 'utf8');
    await query(sql135);
    const reverted = await query<{ p: string }>(`SELECT ai_policy_from_labels(ARRAY['ai-none']) AS p`);
    expect(reverted.rows[0]!.p).toBe('none');

    await repairSharedSchema();

    const repaired = await query<{ fuzzy: string; exact: string }>(
      `SELECT ai_policy_from_labels(ARRAY['ai-none']) AS fuzzy, ai_policy_from_labels(ARRAY['no-ai']) AS exact`,
    );
    expect(repaired.rows[0]).toEqual({ fuzzy: 'all', exact: 'none' });
  });

  it('restores 138\'s ai_policy_apply_label and 115\'s provider FK, which the pre-054 cases and the 136 replay remove (#2053)', async () => {
    const fkDef = `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
                    WHERE conname = 'page_image_analyses_provider_id_fkey'`;
    const applyAll = `SELECT ai_policy_apply_label(ARRAY['x'], 'all') AS labels`;
    // The end state of the pre-054 cases: 136's body replayed over 138's, the FK cascaded away.
    await query(fs.readFileSync(path.join(migrationsDir, '136_article_ai_policy_labels.sql'), 'utf8'));
    await query(`ALTER TABLE page_image_analyses DROP CONSTRAINT IF EXISTS page_image_analyses_provider_id_fkey`);
    expect((await query<{ labels: string[] }>(applyAll)).rows[0]!.labels).toEqual(['x']);

    await repairSharedSchema();

    // 138: every policy, `all` included, gets its canonical reserved label.
    expect((await query<{ labels: string[] }>(applyAll)).rows[0]!.labels).toEqual(['x', 'all-ai']);
    expect((await query<{ def: string }>(fkDef)).rows.map((r) => r.def))
      .toEqual(['FOREIGN KEY (provider_id) REFERENCES llm_providers(id) ON DELETE SET NULL']);
  });
});
