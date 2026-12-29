import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../../../test-db-helper.js';
import { query } from '../../postgres.js';

const dbAvailable = await isDbAvailable();
const sql = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '171_space_grant_confluence_verification.sql'),
  'utf8',
);

async function role(name: string): Promise<number> {
  const r = await query<{ id: number }>(
    `INSERT INTO roles (name, display_name, permissions) VALUES ($1, $1, ARRAY['read']) RETURNING id`, [name],
  );
  return r.rows[0]!.id;
}

async function user(name: string, configured: boolean): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO users (username, password_hash, role) VALUES ($1, 'x', 'user') RETURNING id`, [name],
  );
  await query(
    `INSERT INTO user_settings (user_id, confluence_url, confluence_pat) VALUES ($1, $2, $2)`,
    [r.rows[0]!.id, configured ? 'set' : null],
  );
  return r.rows[0]!.id;
}

async function grant(spaceKey: string, principalType: string, principalId: string, roleId: number): Promise<number> {
  const r = await query<{ id: number }>(
    `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [spaceKey, principalType, principalId, roleId],
  );
  return r.rows[0]!.id;
}

describe.skipIf(!dbAvailable)('Migration 171 marks only existing own selections', () => {
  beforeAll(async () => { await setupTestDb(); });
  afterAll(async () => { await teardownTestDb(); });
  beforeEach(async () => { await truncateAllTables(); });

  it('leaves administrator, group, local-space and credential-less grants unmarked, and is repeatable', async () => {
    const editor = await role('editor');
    const viewer = await role('viewer');
    const alice = await user('alice', true);
    const bob = await user('bob', false);
    await query(`INSERT INTO spaces (space_key, space_name, source) VALUES ('LOCAL', 'Local', 'local')`);

    const selected = await grant('SELECTED', 'user', alice, editor);
    const byAdmin = await grant('ADMIN', 'user', alice, editor);
    await query(
      `INSERT INTO audit_log (action, resource_type, resource_id, metadata) VALUES ('ROLE_ASSIGNED', 'space', 'ADMIN', $1)`,
      [JSON.stringify({ assignmentId: byAdmin })],
    );
    const byEnterpriseAdmin = await grant('EE', 'user', alice, editor);
    await query(
      `INSERT INTO audit_log (action, resource_type, resource_id, metadata)
       VALUES ('ADMIN_ACTION', 'role_assignment', $1, '{"action":"assign_role"}')`,
      [String(byEnterpriseAdmin)],
    );
    await grant('VIEW', 'user', alice, viewer);
    await grant('LOCAL', 'user', alice, editor);
    await grant('GROUP', 'group', '7', editor);
    await grant('NOPAT', 'user', bob, editor);

    await query(sql);
    await query(sql);

    const marked = await query<{ id: number }>(
      'SELECT id FROM space_role_assignments WHERE confluence_verified_at IS NOT NULL',
    );
    expect(marked.rows.map((row) => row.id)).toEqual([selected]);
  });
});
