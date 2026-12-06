import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as AdminSettingsModule from './admin-settings-service.js';

const mockPool = {
  query: vi.fn(),
};
let discoveredDeletes = 0;

vi.mock('../enterprise/loader.js', () => ({
  getEnterpriseLoadState: () => 'community',
}));

vi.mock('../db/postgres.js', () => ({
  getPool: () => ({
    query: async (sql: string, params: unknown[]) => {
      const result = await mockPool.query(sql, params);
      if (!sql.includes('WITH page_chunk')) return result;
      discoveredDeletes = result?.rowCount ?? 0;
      return { rows: discoveredDeletes ? [{ id: 1, candidate: true }] : [], rowCount: discoveredDeletes ? 1 : 0 };
    },
    connect: async () => ({
      on: vi.fn(), off: vi.fn(), release: vi.fn(),
      query: async (sql: string) => ({
        rows: sql.includes('RETURNING l.by_count')
          ? [{ total: discoveredDeletes, by_count: discoveredDeletes }]
          : [{ acquired: true }],
      }),
    }),
  }),
  query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
}));

vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// #264 — ADMIN_ACCESS_DENIED purge runs inside `runRetentionCleanup`; stub the
// getter to a known value so the mocked DELETE loop is deterministic.
vi.mock('./admin-settings-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof AdminSettingsModule>();
  return {
    getAdminAccessDeniedRetentionDays: vi.fn().mockResolvedValue(90),
    getWebhookDeliveriesRetentionDays: vi.fn().mockResolvedValue(90),
    // #1760: the real strict resolvers run over the mocked `query` above, so
    // the failed-read and env-fallback paths are the production ones.
    getJobHistoryRetentionDaysStrict: actual.getJobHistoryRetentionDaysStrict,
    getNotificationsReadRetentionDaysStrict: actual.getNotificationsReadRetentionDaysStrict,
    getPageVersionsRetentionDaysStrict: actual.getPageVersionsRetentionDaysStrict,
  };
});

// #307 Finding #4: retention heartbeat test spy on audit-service emissions.
vi.mock('./audit-service.js', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

// #1349: the trash purge removes each purged page's attachment directories.
// The cleanup's own behaviour (both stores, the shared-keyspace guard) is
// covered in standalone-attachment-cleanup.integration.test.ts.
const mockCleanupDirs = vi.fn().mockResolvedValue(undefined);
vi.mock('./standalone-attachment-cleanup.js', () => ({
  cleanupStandalonePageAttachmentDirs: (...args: unknown[]) => mockCleanupDirs(...args),
}));

const mutationLockState = { active: false };
const mockWithAttachmentMutationLock = vi.fn();
vi.mock('./attachment-snapshot-lock.js', () => ({
  withLocalAttachmentMutationLock: (...args: unknown[]) => mockWithAttachmentMutationLock(...args),
}));

import {
  runRetentionCleanup,
  startRetentionWorker,
  stopRetentionWorker,
  RETENTION_DEFAULTS,
  STANDALONE_TRASH_RETENTION_DAYS,
} from './data-retention-service.js';
import { logAuditEvent as mockLogAuditEvent } from './audit-service.js';
import { query as mockSettingsQuery } from '../db/postgres.js';
import { logger } from '../utils/logger.js';

// pool.query call order inside runRetentionCleanup (pending_sync_versions is
// absent: its retention-days getter is not mocked above, so that sweep skips
// before touching the pool):
//   [0] audit_log  [1] search_analytics  [2] error_log
//   [3..] ADMIN_ACCESS_DENIED batches (#264)
//   [next] standalone trash purge (UX review)
//   [next] page_versions
//   [last two] job_history, then read notifications (#1760)

describe('data-retention-service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWithAttachmentMutationLock.mockImplementation(
      async (operation: (client: { query: typeof mockPool.query }) => Promise<unknown>) => {
        mutationLockState.active = true;
        try {
          return await operation({ query: mockPool.query });
        } finally {
          mutationLockState.active = false;
        }
      },
    );
  });

  afterEach(() => {
    stopRetentionWorker();
    // Clean up env var overrides
    delete process.env.RETENTION_AUDIT_LOG_DAYS;
    delete process.env.RETENTION_SEARCH_ANALYTICS_DAYS;
    delete process.env.RETENTION_ERROR_LOG_DAYS;
    delete process.env.RETENTION_VERSIONS_MAX;
  });

  describe('RETENTION_DEFAULTS', () => {
    it('exports sensible default retention periods', () => {
      expect(RETENTION_DEFAULTS.audit_log).toBe(365);
      expect(RETENTION_DEFAULTS.search_analytics).toBe(90);
      expect(RETENTION_DEFAULTS.error_log).toBe(30);
      expect(RETENTION_DEFAULTS.page_versions).toBe(50);
    });

    it('keeps the standalone trash window at the 30 days the Trash UI promises', () => {
      expect(STANDALONE_TRASH_RETENTION_DAYS).toBe(30);
    });
  });

  describe('runRetentionCleanup', () => {
    it('deletes old rows from time-based tables and excess page_versions', async () => {
      mockPool.query
        // audit_log
        .mockResolvedValueOnce({ rowCount: 10 })
        // search_analytics
        .mockResolvedValueOnce({ rowCount: 5 })
        // error_log
        .mockResolvedValueOnce({ rowCount: 3 })
        // ADMIN_ACCESS_DENIED targeted purge (#264) — short batch signals drained
        .mockResolvedValueOnce({ rowCount: 0 })
        // standalone trash purge
        .mockResolvedValueOnce({ rowCount: 4 })
        // webhook_deliveries (#1797)
        .mockResolvedValueOnce({ rowCount: 0 })
        // page_versions
        .mockResolvedValueOnce({ rowCount: 2 });

      const results = await runRetentionCleanup();

      expect(results.audit_log).toBe(10);
      expect(results.search_analytics).toBe(5);
      expect(results.error_log).toBe(3);
      expect(results.page_versions).toBe(2);
      expect(results.audit_log_admin_access_denied).toBe(0);
      expect(results.pages_standalone_trash).toBe(4);
    });

    it('uses parameterized queries for time-based tables', async () => {
      mockPool.query.mockResolvedValue({ rowCount: 0 });

      await runRetentionCleanup();

      // 3 umbrella time-based + 1 ADMIN_ACCESS_DENIED targeted
      // + 1 standalone trash purge + 1 webhook_deliveries + 1 count-based
      // + 1 job_history + 1 read notifications = 9
      expect(mockPool.query).toHaveBeenCalledTimes(9);

      // Verify audit_log uses default 365 days
      const auditCall = mockPool.query.mock.calls[0];
      expect(auditCall[0]).toContain('DELETE FROM audit_log');
      expect(auditCall[1]).toEqual([365]);

      // Verify search_analytics uses default 90 days
      const searchCall = mockPool.query.mock.calls[1];
      expect(searchCall[0]).toContain('DELETE FROM search_analytics');
      expect(searchCall[1]).toEqual([90]);

      // Verify error_log uses default 30 days
      const errorCall = mockPool.query.mock.calls[2];
      expect(errorCall[0]).toContain('DELETE FROM error_log');
      expect(errorCall[1]).toEqual([30]);

      // #264 — ADMIN_ACCESS_DENIED purge uses the getter value (stubbed to 90)
      // and the 10_000 batch size. Narrower than the umbrella sweep.
      const deniedCall = mockPool.query.mock.calls[3];
      expect(deniedCall[0]).toContain(`action = 'ADMIN_ACCESS_DENIED'`);
      expect(deniedCall[0]).toContain('LIMIT $2');
      expect(deniedCall[1]).toEqual([90, 10_000]);

      // Standalone trash purge is source-scoped, parameterized on the
      // 30-day window, and batched like the ADMIN_ACCESS_DENIED purge —
      // never touches Confluence-synced rows.
      const trashCall = mockPool.query.mock.calls[4];
      expect(trashCall[0]).toContain('DELETE FROM pages');
      expect(trashCall[0]).toContain(`source = 'standalone'`);
      expect(trashCall[0]).toContain('LIMIT $2');
      expect(trashCall[1]).toEqual([STANDALONE_TRASH_RETENTION_DAYS, 10_000]);
    });


    it('respects env var overrides', async () => {
      process.env.RETENTION_AUDIT_LOG_DAYS = '7';
      process.env.RETENTION_VERSIONS_MAX = '10';
      mockPool.query.mockResolvedValue({ rowCount: 0 });

      await runRetentionCleanup();

      // Audit log should use overridden value
      const auditCall = mockPool.query.mock.calls[0];
      expect(auditCall[1]).toEqual([7]);

      // page_versions should use overridden max (now at index 5)
      const versionsCall = mockPool.query.mock.calls[6];
      expect(versionsCall[1][1]).toBe(10);
    });

    it('falls back to documented defaults when a retention env var is non-numeric (#828)', async () => {
      // A typo'd value (e.g. RETENTION_AUDIT_LOG_DAYS=foo) must NOT flow into
      // the query as NaN — that makes Postgres raise and silently disables the
      // sweep, letting the table grow unbounded. safeIntOr falls back to the
      // documented default instead of NaN.
      process.env.RETENTION_AUDIT_LOG_DAYS = 'foo';
      process.env.RETENTION_VERSIONS_MAX = 'not-a-number';
      mockPool.query.mockResolvedValue({ rowCount: 0 });

      await runRetentionCleanup();

      // audit_log falls back to its 365-day default (not NaN).
      expect(mockPool.query.mock.calls[0]![1]).toEqual([365]);
      // page_versions falls back to its 50 default (not NaN).
      expect(mockPool.query.mock.calls[6]![1][1]).toBe(50);
    });

    it('handles query errors gracefully and returns 0 for failed tables', async () => {
      mockPool.query
        .mockRejectedValueOnce(new Error('table does not exist')) // audit_log
        .mockResolvedValueOnce({ rowCount: 5 })                    // search_analytics
        .mockResolvedValueOnce({ rowCount: 3 })                    // error_log
        .mockResolvedValueOnce({ rowCount: 0 })                    // ADMIN_ACCESS_DENIED (#264)
        .mockResolvedValueOnce({ rowCount: 0 })                    // standalone trash purge
        .mockResolvedValueOnce({ rowCount: 0 })                    // webhook_deliveries
        .mockResolvedValueOnce({ rowCount: 0 });                   // page_versions

      const results = await runRetentionCleanup();

      expect(results.audit_log).toBe(0);
      expect(results.search_analytics).toBe(5);
      expect(results.error_log).toBe(3);
      expect(results.page_versions).toBe(0);
      expect(results.audit_log_admin_access_denied).toBe(0);
      expect(results.pages_standalone_trash).toBe(0);
    });

    it('handles null rowCount gracefully', async () => {
      mockPool.query.mockResolvedValue({ rowCount: null });

      const results = await runRetentionCleanup();

      expect(results.audit_log).toBe(0);
      expect(results.search_analytics).toBe(0);
      expect(results.error_log).toBe(0);
      expect(results.page_versions).toBe(0);
      expect(results.audit_log_admin_access_denied).toBe(0);
      expect(results.pages_standalone_trash).toBe(0);
    });

    // ─── #264 — ADMIN_ACCESS_DENIED targeted purge ────────────────────────
    it('reports rows deleted by the ADMIN_ACCESS_DENIED purge', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 0 }) // audit_log
        .mockResolvedValueOnce({ rowCount: 0 }) // search_analytics
        .mockResolvedValueOnce({ rowCount: 0 }) // error_log
        .mockResolvedValueOnce({ rowCount: 42 }) // ADMIN_ACCESS_DENIED batch 1 (short — drained)
        .mockResolvedValueOnce({ rowCount: 0 }) // standalone trash purge
        .mockResolvedValueOnce({ rowCount: 0 }) // webhook_deliveries
        .mockResolvedValueOnce({ rowCount: 0 }); // page_versions

      const results = await runRetentionCleanup();
      expect(results.audit_log_admin_access_denied).toBe(42);
    });

    it('loops the ADMIN_ACCESS_DENIED purge in 10_000-row batches until drained', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 0 }) // audit_log
        .mockResolvedValueOnce({ rowCount: 0 }) // search_analytics
        .mockResolvedValueOnce({ rowCount: 0 }) // error_log
        .mockResolvedValueOnce({ rowCount: 10_000 }) // batch 1 full — loop again
        .mockResolvedValueOnce({ rowCount: 10_000 }) // batch 2 full — loop again
        .mockResolvedValueOnce({ rowCount: 1234 })  // batch 3 short — drained
        .mockResolvedValueOnce({ rowCount: 0 })     // standalone trash purge
        .mockResolvedValueOnce({ rowCount: 0 })     // webhook_deliveries
        .mockResolvedValueOnce({ rowCount: 0 });    // page_versions

      const results = await runRetentionCleanup();
      expect(results.audit_log_admin_access_denied).toBe(21_234);
    });

    it('swallows errors inside the ADMIN_ACCESS_DENIED purge and reports 0', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 0 }) // audit_log
        .mockResolvedValueOnce({ rowCount: 0 }) // search_analytics
        .mockResolvedValueOnce({ rowCount: 0 }) // error_log
        .mockRejectedValueOnce(new Error('lock timeout')) // ADMIN_ACCESS_DENIED
        .mockResolvedValueOnce({ rowCount: 7 }) // standalone trash purge
        .mockResolvedValueOnce({ rowCount: 0 }) // webhook_deliveries
        .mockResolvedValueOnce({ rowCount: 0 }); // page_versions

      const results = await runRetentionCleanup();
      expect(results.audit_log_admin_access_denied).toBe(0);
      // Adjacent sweeps still complete.
      expect(results.pages_standalone_trash).toBe(7);
      expect(results.page_versions).toBe(0);
    });

    // ─── Standalone trash purge (UX review) ──────────────────────────────
    it('loops standalone trash purge batches until a short batch signals drained', async () => {
      // #1349: the purge now RETURNING ids so it can remove the purged pages'
      // attachment directories — the mocks carry rows accordingly.
      const batch1 = Array.from({ length: 10_000 }, (_, i) => ({ id: i + 1 }));
      const batch2 = Array.from({ length: 7 }, (_, i) => ({ id: 20_000 + i }));
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 0 })      // audit_log
        .mockResolvedValueOnce({ rowCount: 0 })      // search_analytics
        .mockResolvedValueOnce({ rowCount: 0 })      // error_log
        .mockResolvedValueOnce({ rowCount: 0 })      // ADMIN_ACCESS_DENIED drained
        .mockResolvedValueOnce({ rowCount: 10_000, rows: batch1 }) // trash batch 1 full — loop again
        .mockResolvedValueOnce({ rowCount: 7, rows: batch2 })      // trash batch 2 short — drained
        .mockResolvedValueOnce({ rowCount: 0 })     // webhook_deliveries
        .mockResolvedValueOnce({ rowCount: 0 });     // page_versions

      const results = await runRetentionCleanup();
      expect(results.pages_standalone_trash).toBe(10_007);
      // page_versions still ran after the extra batch.
      expect(results.page_versions).toBe(0);
      // #1349: each purged page's attachment directories were cleaned.
      expect(mockCleanupDirs).toHaveBeenCalledTimes(10_007);
      expect(mockCleanupDirs).toHaveBeenCalledWith(
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(mockCleanupDirs).toHaveBeenCalledWith(
        expect.objectContaining({ id: 20_006 }),
        expect.anything(),
      );
    });

    it('holds the attachment barrier across each purge batch and its directory cleanup', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 42 }] })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 0 });
      mockCleanupDirs.mockImplementationOnce(async (
        _deletion: { id: number },
        client: unknown,
      ) => {
        expect(mutationLockState.active).toBe(true);
        expect(client).toEqual(expect.objectContaining({ query: mockPool.query }));
      });

      const results = await runRetentionCleanup();

      expect(results.pages_standalone_trash).toBe(1);
      expect(mockWithAttachmentMutationLock).toHaveBeenCalledTimes(1);
      expect(mockCleanupDirs).toHaveBeenCalledWith(
        expect.objectContaining({ id: 42 }),
        expect.anything(),
      );
    });

    it('swallows errors inside the standalone trash purge and reports 0', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 0 }) // audit_log
        .mockResolvedValueOnce({ rowCount: 0 }) // search_analytics
        .mockResolvedValueOnce({ rowCount: 0 }) // error_log
        .mockResolvedValueOnce({ rowCount: 0 }) // ADMIN_ACCESS_DENIED drained
        .mockRejectedValueOnce(new Error('lock timeout')) // standalone trash purge
        .mockResolvedValueOnce({ rowCount: 0 }) // webhook_deliveries
        .mockResolvedValueOnce({ rowCount: 2 }); // page_versions

      const results = await runRetentionCleanup();
      expect(results.pages_standalone_trash).toBe(0);
      // Adjacent sweeps still complete.
      expect(results.page_versions).toBe(2);
    });

    // ─── #1797 — webhook_deliveries attempt-ledger retention ──────────────
    it('prunes webhook_deliveries by attempted_at, scoped to terminal outbox items, parameterised and batched', async () => {
      mockPool.query.mockResolvedValue({ rowCount: 0 });

      await runRetentionCleanup();

      const webhookCall = mockPool.query.mock.calls[5];
      expect(webhookCall[0]).toContain('DELETE FROM webhook_deliveries');
      expect(webhookCall[0]).toContain('attempted_at <');
      expect(webhookCall[0]).toContain(`o.status IN ('done', 'dead')`);
      expect(webhookCall[0]).toContain('LIMIT $2');
      // Never touches the outbox table itself.
      expect(webhookCall[0]).not.toContain('DELETE FROM webhook_outbox');
      expect(webhookCall[1]).toEqual([90, 10_000]);
    });

    it('loops the webhook_deliveries purge in 10_000-row batches until a short batch', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 0 }) // audit_log
        .mockResolvedValueOnce({ rowCount: 0 }) // search_analytics
        .mockResolvedValueOnce({ rowCount: 0 }) // error_log
        .mockResolvedValueOnce({ rowCount: 0 }) // ADMIN_ACCESS_DENIED drained
        .mockResolvedValueOnce({ rowCount: 0 }) // standalone trash purge
        .mockResolvedValueOnce({ rowCount: 10_000 }) // webhook batch 1 full
        .mockResolvedValueOnce({ rowCount: 10_000 }) // webhook batch 2 full
        .mockResolvedValueOnce({ rowCount: 55 })     // webhook batch 3 short — drained
        .mockResolvedValueOnce({ rowCount: 0 });     // page_versions

      const results = await runRetentionCleanup();

      expect(results.webhook_deliveries).toBe(20_055);
      expect(results.page_versions).toBe(0);
    });

    it('swallows errors inside the webhook_deliveries purge and reports 0', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 0 }) // audit_log
        .mockResolvedValueOnce({ rowCount: 0 }) // search_analytics
        .mockResolvedValueOnce({ rowCount: 0 }) // error_log
        .mockResolvedValueOnce({ rowCount: 0 }) // ADMIN_ACCESS_DENIED drained
        .mockResolvedValueOnce({ rowCount: 0 }) // standalone trash purge
        .mockRejectedValueOnce(new Error('lock timeout')) // webhook_deliveries
        .mockResolvedValueOnce({ rowCount: 3 }); // page_versions

      const results = await runRetentionCleanup();

      expect(results.webhook_deliveries).toBe(0);
      expect(results.page_versions).toBe(3);
    });

    it('emits the RETENTION_PRUNED heartbeat for webhook_deliveries, including zero-row and non-zero runs', async () => {
      mockPool.query.mockResolvedValue({ rowCount: 0 });
      await runRetentionCleanup();

      const find = () =>
        (mockLogAuditEvent as ReturnType<typeof vi.fn>).mock.calls.find(
          (call) => call[1] === 'RETENTION_PRUNED' && (call[3] as string) === 'webhook_deliveries',
        );
      expect(find()).toBeDefined();
      expect(find()![4]).toEqual({ table: 'webhook_deliveries', rows_pruned: 0, retention_days: 90 });

      vi.clearAllMocks();
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 0 })
        .mockResolvedValueOnce({ rowCount: 12 })
        .mockResolvedValueOnce({ rowCount: 0 });
      await runRetentionCleanup();
      expect((find()![4] as Record<string, unknown>).rows_pruned).toBe(12);
    });

    // ─── #1760 — job_history and read-notification sweeps ────────────────
    describe('job_history and read-notification sweeps (#1760)', () => {
      type DeleteResult = { rowCount: number } | Error;
      /**
       * Answer each DELETE by its table (every other sweep reports zero rows).
       * `settings` maps an `admin_settings` key to the stored value, or to an
       * Error when that read fails. The REAL strict resolvers run over this
       * mocked query layer.
       */
      function mockDeletes(
        jobHistory: DeleteResult[],
        notifications: DeleteResult[],
        settings: Record<string, string | Error> = {},
      ) {
        (mockSettingsQuery as ReturnType<typeof vi.fn>).mockImplementation(
          async (_sql: string, params: unknown[]) => {
            const stored = settings[String(params[0])];
            if (stored instanceof Error) throw stored;
            return { rows: stored === undefined ? [] : [{ setting_value: stored }], rowCount: 1 };
          },
        );
        const queues = { job_history: [...jobHistory], notifications: [...notifications] };
        mockPool.query.mockImplementation(async (sql: string) => {
          const table = sql.includes('DELETE FROM job_history')
            ? 'job_history'
            : sql.includes('DELETE FROM notifications')
              ? 'notifications'
              : null;
          if (!table) return { rowCount: 0 };
          const next = queues[table].shift() ?? { rowCount: 0 };
          if (next instanceof Error) throw next;
          return next;
        });
      }

      afterEach(() => {
        delete process.env.RETENTION_JOB_HISTORY_DAYS;
        delete process.env.RETENTION_NOTIFICATIONS_READ_DAYS;
      });

      const heartbeats = (resourceId: string) =>
        (mockLogAuditEvent as ReturnType<typeof vi.fn>).mock.calls.filter(
          (call) => call[1] === 'RETENTION_PRUNED' && call[3] === resourceId,
        );
      const deleteCalls = (table: string) =>
        mockPool.query.mock.calls.filter(([sql]) => String(sql).includes(`DELETE FROM ${table}`));

      it('reports both results keys with the rows each sweep deleted', async () => {
        mockDeletes([{ rowCount: 7 }], [{ rowCount: 3 }]);

        const results = await runRetentionCleanup();

        expect(results.job_history).toBe(7);
        expect(results.notifications_read).toBe(3);
      });

      it('deletes by the resolved window in 10_000-row batches until a short batch', async () => {
        mockDeletes(
          [{ rowCount: 10_000 }, { rowCount: 10_000 }, { rowCount: 55 }],
          [{ rowCount: 10_000 }, { rowCount: 0 }],
        );

        const results = await runRetentionCleanup();

        expect(results.job_history).toBe(20_055);
        expect(results.notifications_read).toBe(10_000);
        expect(deleteCalls('job_history')).toHaveLength(3);
        expect(deleteCalls('notifications')).toHaveLength(2);
        for (const call of [...deleteCalls('job_history'), ...deleteCalls('notifications')]) {
          expect(call[1]).toEqual([90, 10_000]);
        }
      });

      it('emits one RETENTION_PRUNED heartbeat per sweep, zero-row runs included, naming the table twice', async () => {
        mockDeletes([], []);
        await runRetentionCleanup();

        expect(heartbeats('job_history')).toHaveLength(1);
        expect(heartbeats('job_history')[0]![2]).toBe('table');
        expect(heartbeats('job_history')[0]![4]).toEqual({
          table: 'job_history',
          rows_pruned: 0,
          retention_days: 90,
        });
        expect(heartbeats('notifications_read')).toHaveLength(1);
        expect(heartbeats('notifications_read')[0]![4]).toEqual({
          table: 'notifications_read',
          rows_pruned: 0,
          retention_days: 90,
        });

        vi.clearAllMocks();
        mockDeletes([{ rowCount: 12 }], [{ rowCount: 4 }]);
        await runRetentionCleanup();
        expect((heartbeats('job_history')[0]![4] as Record<string, unknown>).rows_pruned).toBe(12);
        expect((heartbeats('notifications_read')[0]![4] as Record<string, unknown>).rows_pruned).toBe(4);
      });

      it('uses each sweep\'s own admin_settings window', async () => {
        mockDeletes([], [], {
          job_history_retention_days: '30',
          notifications_read_retention_days: '400',
        });

        await runRetentionCleanup();

        expect(deleteCalls('job_history')[0]![1]).toEqual([30, 10_000]);
        expect(deleteCalls('notifications')[0]![1]).toEqual([400, 10_000]);
      });

      it('falls back to the env value, then to 90, while the setting row is absent', async () => {
        process.env.RETENTION_JOB_HISTORY_DAYS = '45';
        process.env.RETENTION_NOTIFICATIONS_READ_DAYS = '60';
        mockDeletes([], []);
        await runRetentionCleanup();
        expect(deleteCalls('job_history')[0]![1]).toEqual([45, 10_000]);
        expect(deleteCalls('notifications')[0]![1]).toEqual([60, 10_000]);

        delete process.env.RETENTION_JOB_HISTORY_DAYS;
        delete process.env.RETENTION_NOTIFICATIONS_READ_DAYS;
        vi.clearAllMocks();
        mockDeletes([], []);
        await runRetentionCleanup();
        expect(deleteCalls('job_history')[0]![1]).toEqual([90, 10_000]);
        expect(deleteCalls('notifications')[0]![1]).toEqual([90, 10_000]);
      });

      it('a failing delete is logged, keeps the rows already deleted, emits no heartbeat and never fails the run', async () => {
        mockDeletes([{ rowCount: 10_000 }, new Error('lock timeout')], [{ rowCount: 2 }]);

        const results = await runRetentionCleanup();

        expect(results.job_history).toBe(10_000);
        expect(heartbeats('job_history')).toHaveLength(0);
        // The later sweep still ran and was recorded.
        expect(results.notifications_read).toBe(2);
        expect(heartbeats('notifications_read')).toHaveLength(1);
      });

      it('a failing notifications delete does not change the earlier sweeps\' results', async () => {
        mockDeletes([{ rowCount: 5 }], [new Error('lock timeout')]);

        const results = await runRetentionCleanup();

        expect(results.notifications_read).toBe(0);
        expect(heartbeats('notifications_read')).toHaveLength(0);
        expect(results.job_history).toBe(5);
        expect(results.page_versions).toBe(0);
      });

      it('a failed settings read skips that sweep (no delete, no heartbeat, error logged) while every other sweep still runs', async () => {
        mockDeletes(
          [{ rowCount: 9 }],
          [{ rowCount: 2 }],
          { job_history_retention_days: new Error('connection reset') },
        );

        const results = await runRetentionCleanup();

        expect(results.job_history).toBe(0);
        expect(deleteCalls('job_history')).toHaveLength(0);
        expect(heartbeats('job_history')).toHaveLength(0);
        expect(vi.mocked(logger.error)).toHaveBeenCalled();
        // Later sweeps are unaffected.
        expect(results.notifications_read).toBe(2);
        expect(heartbeats('notifications_read')).toHaveLength(1);
        expect(deleteCalls('search_analytics')).toHaveLength(1);
        expect(mockPool.query.mock.calls.some(([sql]) => String(sql).includes('WITH page_chunk'))).toBe(true);
      });

      it('a failed read never falls back to the env value or 90: both sweeps skip, the run still completes', async () => {
        process.env.RETENTION_JOB_HISTORY_DAYS = '45';
        process.env.RETENTION_NOTIFICATIONS_READ_DAYS = '45';
        mockDeletes([{ rowCount: 9 }], [{ rowCount: 2 }], {
          job_history_retention_days: new Error('connection reset'),
          notifications_read_retention_days: new Error('connection reset'),
        });

        const results = await runRetentionCleanup();

        expect(results.job_history).toBe(0);
        expect(results.notifications_read).toBe(0);
        expect(deleteCalls('job_history')).toHaveLength(0);
        expect(deleteCalls('notifications')).toHaveLength(0);
        expect(heartbeats('job_history')).toHaveLength(0);
        expect(heartbeats('notifications_read')).toHaveLength(0);
        expect(deleteCalls('search_analytics')).toHaveLength(1);
      });
    });

    // ─── #307 Finding #4 — zero-row heartbeat attestation ────────────────
    it('emits RETENTION_PRUNED for each umbrella table even when zero rows are pruned', async () => {
      mockPool.query.mockResolvedValue({ rowCount: 0 });

      await runRetentionCleanup();

      const actions = (mockLogAuditEvent as ReturnType<typeof vi.fn>).mock.calls.map(
        (call) => call[1], // second arg is the action string
      );
      // Compliance requires a heartbeat per cycle. The three umbrella
      // time-based tables + page_versions + audit_log_admin_access_denied
      // all emit RETENTION_PRUNED so the auditor can tell "ran, nothing
      // matched" from "job didn't run".
      expect(actions.filter((a) => a === 'RETENTION_PRUNED').length).toBeGreaterThanOrEqual(3);

      // Each emission includes rows_pruned: 0 in metadata when nothing was pruned.
      const zeroCalls = (mockLogAuditEvent as ReturnType<typeof vi.fn>).mock.calls.filter(
        (call) => call[1] === 'RETENTION_PRUNED' && (call[4] as Record<string, unknown>).rows_pruned === 0,
      );
      expect(zeroCalls.length).toBeGreaterThanOrEqual(3);

      // The standalone trash purge emits its own heartbeat too.
      const trashCall = (mockLogAuditEvent as ReturnType<typeof vi.fn>).mock.calls.find(
        (call) => call[1] === 'RETENTION_PRUNED' && (call[3] as string) === 'pages_standalone_trash',
      );
      expect(trashCall).toBeDefined();
      expect((trashCall![4] as Record<string, unknown>).rows_pruned).toBe(0);
      expect((trashCall![4] as Record<string, unknown>).retention_days).toBe(
        STANDALONE_TRASH_RETENTION_DAYS,
      );
    });

    it('emits RETENTION_PRUNED with the actual non-zero rows_pruned value when rows are removed', async () => {
      mockPool.query
        .mockResolvedValueOnce({ rowCount: 10 }) // audit_log
        .mockResolvedValueOnce({ rowCount: 5 })  // search_analytics
        .mockResolvedValueOnce({ rowCount: 3 })  // error_log
        .mockResolvedValueOnce({ rowCount: 0 })  // ADMIN_ACCESS_DENIED drained
        .mockResolvedValueOnce({ rowCount: 0 })  // standalone trash purge
        .mockResolvedValueOnce({ rowCount: 0 })  // webhook_deliveries
        .mockResolvedValueOnce({ rowCount: 2 }); // page_versions

      await runRetentionCleanup();

      const auditLogCall = (mockLogAuditEvent as ReturnType<typeof vi.fn>).mock.calls.find(
        (call) => call[1] === 'RETENTION_PRUNED' && (call[3] as string) === 'audit_log',
      );
      expect(auditLogCall).toBeDefined();
      expect((auditLogCall![4] as Record<string, unknown>).rows_pruned).toBe(10);
    });
  });

  describe('worker lifecycle', () => {
    it('startRetentionWorker is idempotent (second call is no-op)', () => {
      vi.useFakeTimers();
      startRetentionWorker(1);
      startRetentionWorker(1); // second call should not create another interval
      vi.useRealTimers();
      stopRetentionWorker();
    });

    it('stopRetentionWorker clears the interval', () => {
      vi.useFakeTimers();
      startRetentionWorker(1);
      stopRetentionWorker();
      // Calling stop again should not throw
      stopRetentionWorker();
      vi.useRealTimers();
    });
  });
});
