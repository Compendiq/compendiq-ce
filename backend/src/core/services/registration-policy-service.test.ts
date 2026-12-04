import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import {
  setupTestDb,
  truncateAllTables,
  teardownTestDb,
  isDbAvailable,
} from '../../test-db-helper.js';
import { query } from '../db/postgres.js';
import { isDatabaseConnectionUnavailableError } from '../db/database-connection-errors.js';
import {
  getRegistrationMode,
  getEffectiveRegistrationPolicy,
  SYSTEM_USER_ID,
} from './registration-policy-service.js';

/**
 * Issue #1051 — registration-policy service, against the REAL Postgres so the
 * SQL (admin_settings read + sentinel-excluding admin count) is exercised
 * end-to-end. `truncateAllTables` wipes the seeded sentinel too, so every test
 * that needs it re-inserts the `__system__` row explicitly.
 */

const dbAvailable = await isDbAvailable();

async function setMode(mode: string): Promise<void> {
  await query(
    `INSERT INTO admin_settings (setting_key, setting_value, updated_at)
     VALUES ('registration_mode', $1, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = $1, updated_at = NOW()`,
    [mode],
  );
}

async function insertSentinel(): Promise<void> {
  await query(
    `INSERT INTO users (id, username, password_hash, role)
     VALUES ($1, '__system__', 'nologin', 'admin')
     ON CONFLICT (id) DO NOTHING`,
    [SYSTEM_USER_ID],
  );
}

async function insertRealAdmin(username = 'real_admin'): Promise<void> {
  await query(
    `INSERT INTO users (username, password_hash, role) VALUES ($1, 'fakehash', 'admin')`,
    [username],
  );
}

describe.skipIf(!dbAvailable)('registration-policy-service (#1051)', () => {
  beforeAll(async () => {
    await setupTestDb();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
  });

  describe('getRegistrationMode', () => {
    it("defaults to 'closed' when the row is absent", async () => {
      expect(await getRegistrationMode()).toBe('closed');
    });

    it("returns 'open' when the stored value is 'open'", async () => {
      await setMode('open');
      expect(await getRegistrationMode()).toBe('open');
    });

    it("returns 'closed' when the stored value is 'closed'", async () => {
      await setMode('closed');
      expect(await getRegistrationMode()).toBe('closed');
    });

    it("returns 'closed' for an unrecognised/garbage value (fail safe)", async () => {
      await setMode('invite');
      expect(await getRegistrationMode()).toBe('closed');
    });
  });

  describe('getEffectiveRegistrationPolicy', () => {
    it('allows registration during bootstrap — only the sentinel exists — regardless of a closed mode', async () => {
      await insertSentinel();
      await setMode('closed');
      const policy = await getEffectiveRegistrationPolicy();
      expect(policy).toEqual({ mode: 'closed', allowRegistration: true, bootstrap: true });
    });

    it('allows registration during bootstrap with no users at all (unset mode)', async () => {
      const policy = await getEffectiveRegistrationPolicy();
      expect(policy).toEqual({ mode: 'closed', allowRegistration: true, bootstrap: true });
    });

    it('disallows registration when a real admin exists and the mode is unset (default closed)', async () => {
      await insertSentinel();
      await insertRealAdmin();
      const policy = await getEffectiveRegistrationPolicy();
      expect(policy).toEqual({ mode: 'closed', allowRegistration: false, bootstrap: false });
    });

    it('disallows registration when a real admin exists and the mode is closed', async () => {
      await insertRealAdmin();
      await setMode('closed');
      const policy = await getEffectiveRegistrationPolicy();
      expect(policy).toEqual({ mode: 'closed', allowRegistration: false, bootstrap: false });
    });

    it("allows registration when a real admin exists and the mode is 'open'", async () => {
      await insertSentinel();
      await insertRealAdmin();
      await setMode('open');
      const policy = await getEffectiveRegistrationPolicy();
      expect(policy).toEqual({ mode: 'open', allowRegistration: true, bootstrap: false });
    });

    it('does not treat the sentinel as a real admin (sentinel-exclusion guard)', async () => {
      // Only the sentinel admin — must still be considered bootstrap.
      await insertSentinel();
      await setMode('closed');
      const policy = await getEffectiveRegistrationPolicy();
      expect(policy.allowRegistration).toBe(true);
    });
  });

  // #2154: the register path asks for connection errors; every other read
  // failure keeps its fallback. Each fault is a real connection: a role
  // without one table's privilege (42501), or a terminated backend.
  describe('read failures with propagateConnectionErrors (#2154)', () => {
    /** A client connected as a fresh role that may only SELECT from `table`; the role is dropped afterwards. */
    async function withClientReading<T>(
      table: 'users' | 'admin_settings',
      operation: (client: pg.Client) => Promise<T>,
    ): Promise<T> {
      const role = `${process.env.TEST_DATABASE_NAMESPACE ?? 'kbtest'}_policy_${randomBytes(6).toString('hex')}`;
      const password = randomBytes(12).toString('hex');
      await query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
      await query(`GRANT SELECT ON ${table} TO ${role}`);
      const url = new URL(process.env.POSTGRES_URL!);
      url.username = role;
      url.password = password;
      const client = new pg.Client({ connectionString: url.toString() });
      try {
        await client.connect();
        return await operation(client);
      } finally {
        await client.end().catch(() => {});
        await query(`REVOKE ALL ON ${table} FROM ${role}`);
        await query(`DROP ROLE IF EXISTS ${role}`);
      }
    }

    it('a mode read refused by the server (42501) still counts as closed', async () => {
      await insertRealAdmin();
      await setMode('open');

      const policy = await withClientReading('users', (client) =>
        getEffectiveRegistrationPolicy(client, { propagateConnectionErrors: true }));

      expect(policy).toEqual({ mode: 'closed', bootstrap: false, allowRegistration: false });
    });

    it('an admin-count read refused by the server (42501) still counts as "an admin exists"', async () => {
      await setMode('closed');

      const policy = await withClientReading('admin_settings', (client) =>
        getEffectiveRegistrationPolicy(client, { propagateConnectionErrors: true }));

      expect(policy).toEqual({ mode: 'closed', bootstrap: false, allowRegistration: false });
    });

    it('a read on a terminated connection rejects with the connection error only when asked; otherwise both fallbacks apply', async () => {
      const client = new pg.Client({ connectionString: process.env.POSTGRES_URL! });
      client.on('error', () => {});
      await client.connect();
      try {
        const ended = Promise.withResolvers<void>();
        client.once('end', ended.resolve);
        const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await query('SELECT pg_terminate_backend($1)', [pid]);
        await ended.promise;

        const rejected = await getEffectiveRegistrationPolicy(client, { propagateConnectionErrors: true })
          .then(() => null, (error: unknown) => error);
        expect(isDatabaseConnectionUnavailableError(rejected)).toBe(true);
        expect(await getEffectiveRegistrationPolicy(client)).toEqual({
          mode: 'closed',
          bootstrap: false,
          allowRegistration: false,
        });
      } finally {
        await client.end().catch(() => {});
      }
    });
  });
});
