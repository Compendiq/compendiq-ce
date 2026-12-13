/**
 * Data retention service.
 *
 * Cleans up append-only tables that grow unbounded:
 *   - audit_log       (time-based: default 365 days)
 *   - search_analytics (time-based: default 90 days)
 *   - error_log       (time-based: default 30 days)
 *   - page_versions   (age: default 90 days in CE; count: default 50 per page)
 *   - audit_log rows where action='ADMIN_ACCESS_DENIED' (#264): targeted
 *       time-based purge with an admin-configurable window (default 90d).
 *       Narrower than the umbrella audit_log sweep; rows that survive the
 *       narrow sweep still fall under the umbrella 365d policy.
 *   - standalone pages in the trash (soft-deleted) for more than 30 days —
 *       the Trash UI promises "purged after 30 days"; Confluence-synced pages
 *       have their own purge in sync-service (upstream re-confirmation).
 *   - webhook_deliveries (#1797): attempt ledger rows of terminal outbox
 *       items older than the admin-configurable window (default 90d).
 *   - job_history (#1760): every row is terminal (completed / failed), so
 *       rows older than the admin-configurable window (default 90d).
 *   - notifications (#1760): READ notifications older than the
 *       admin-configurable window (default 90d). Unread notifications are
 *       never deleted, whatever their age.
 *
 * Retention periods are configurable via environment variables:
 *   RETENTION_AUDIT_LOG_DAYS, RETENTION_SEARCH_ANALYTICS_DAYS,
 *   RETENTION_ERROR_LOG_DAYS, RETENTION_VERSIONS_MAX, RETENTION_PAGE_VERSIONS_DAYS,
 *   RETENTION_ADMIN_ACCESS_DENIED_DAYS (env fallback for the admin-configurable
 *   `admin_access_denied_retention_days` setting — consulted only when the DB
 *   row is absent), RETENTION_WEBHOOK_DELIVERIES_DAYS (same, for
 *   `webhook_deliveries_retention_days`), RETENTION_JOB_HISTORY_DAYS (same, for
 *   `job_history_retention_days`), RETENTION_NOTIFICATIONS_READ_DAYS (same, for
 *   `notifications_read_retention_days`).
 */

import type { PoolClient } from 'pg';
import { getPool } from '../db/postgres.js';
import { logger } from '../utils/logger.js';
import { safeIntOr } from '../utils/safe-int.js';
import {
  getAdminAccessDeniedRetentionDays,
  getPendingSyncVersionsRetentionDays,
  getWebhookDeliveriesRetentionDays,
  getJobHistoryRetentionDaysStrict,
  getNotificationsReadRetentionDaysStrict,
  getPageVersionsRetentionDaysStrict,
} from './admin-settings-service.js';
import { logAuditEvent } from './audit-service.js';
import { cleanupStandalonePageAttachmentDirs } from './standalone-attachment-cleanup.js';
import { withLocalAttachmentMutationLock } from './attachment-snapshot-lock.js';
import { getEnterpriseLoadState } from '../enterprise/loader.js';
import { inTransaction, lockPageLifecycle, PageWriteError } from './page-write-admission.js';

export const RETENTION_DEFAULTS: Record<string, number> = {
  audit_log: 365,          // days
  search_analytics: 90,    // days
  error_log: 30,           // days
  page_versions: 50,       // keep last N per page
};

/**
 * Run retention cleanup across all configured tables.
 * Returns a map of table name to number of deleted rows.
 */
export async function runRetentionCleanup(): Promise<Record<string, number>> {
  const pool = getPool();
  const results: Record<string, number> = {};

  // Time-based retention for audit_log, search_analytics, error_log
  for (const [table, days] of Object.entries(RETENTION_DEFAULTS)) {
    if (table === 'page_versions') continue;

    const envKey = `RETENTION_${table.toUpperCase()}_DAYS`;
    // #828: safeIntOr (not bare parseInt) so a typo'd env value (e.g.
    // RETENTION_AUDIT_LOG_DAYS=foo) falls back to the documented default rather
    // than yielding NaN — a NaN bind makes the DELETE raise every cycle, which
    // silently disables the sweep and lets the table grow unbounded.
    const retentionDays = safeIntOr(process.env[envKey], days, 1);

    try {
      const { rowCount } = await pool.query(
        `DELETE FROM ${table} WHERE created_at < NOW() - INTERVAL '1 day' * $1`,
        [retentionDays],
      );
      results[table] = rowCount ?? 0;
      if (results[table] > 0) {
        logger.info({ table, deleted: results[table], retentionDays }, 'Retention cleanup completed');
      }
      // #307 P0d + review Finding #4: emit RETENTION_PRUNED for EVERY prune
      // cycle, including zero-row ones. Compliance report 6 (Data Retention
      // Attestation) reads this event; without a heartbeat the auditor
      // cannot distinguish "we ran retention in April, nothing matched"
      // from "retention didn't run in April". rows_pruned: 0 is a valid
      // attestation — it proves the cron ran.
      await logAuditEvent(
        null,
        'RETENTION_PRUNED',
        'table',
        table,
        { table, rows_pruned: results[table], retention_days: retentionDays },
      );
    } catch (err) {
      logger.error({ err, table }, 'Retention cleanup failed for table');
      results[table] = 0;
    }
  }

  // Targeted retention for ADMIN_ACCESS_DENIED audit rows (#264).
  // Runs after the umbrella `audit_log: 365 days` sweep above; rows that
  // survived the umbrella AND are older than the (narrower) admin-configured
  // window AND have action='ADMIN_ACCESS_DENIED' are purged here.
  // Scoped by action so the umbrella retention policy for every other audit
  // action remains independently tunable.
  results['audit_log_admin_access_denied'] = await runAdminAccessDeniedRetention();

  // Standalone trash purge (UX review): hard-delete standalone pages whose
  // soft-delete is older than the 30-day window the Trash UI promises.
  results['pages_standalone_trash'] = await purgeExpiredStandalonePages();

  // pending_sync_versions retention (Compendiq/compendiq-ee#118).
  // Drains the conflict-pending queue of rows that nobody resolved and are
  // older than the admin-configured window. Resolution deletes rows
  // synchronously, so this sweep only catches genuinely-abandoned
  // conflicts. The associated `pages.conflict_pending` flag is recomputed
  // after the delete so the conflicts list page no longer surfaces a row
  // whose pending versions have all been pruned.
  results['pending_sync_versions'] = await runPendingSyncVersionsRetention();

  // Webhook delivery-attempt ledger retention (#1797). Terminal-outbox
  // items only; never touches webhook_outbox itself.
  results['webhook_deliveries'] = await runWebhookDeliveriesRetention();

  results.page_versions = await runPageVersionsRetention();

  // job_history and read-notification retention (#1760). Run after the
  // sweeps above; each is independent and never throws, so a failure here
  // cannot change another sweep's result.
  results['job_history'] = await runJobHistoryRetention();
  results['notifications_read'] = await runReadNotificationsRetention();

  return results;
}

/**
 * Purge `audit_log` rows with `action = 'ADMIN_ACCESS_DENIED'` that are older
 * than the admin-configured retention window (days).
 *
 * Issue #264. Batched (LIMIT 10_000) to avoid long DELETE locks on large audit
 * tables — ~10 req/s of brute-forced admin attempts produces ~860k rows/day,
 * so an unbatched DELETE of months of data could hold the table for minutes.
 * Parameterised SQL only.
 *
 * Intentionally scoped to a single `action` — does NOT touch rows with other
 * action values, preserving whatever umbrella policy governs them (the
 * `audit_log: 365 days` entry in `RETENTION_DEFAULTS` continues to apply to
 * every audit action separately).
 *
 * Returns the total number of rows deleted across all batches. Never throws
 * (errors are logged and the promise resolves).
 */
const ADMIN_ACCESS_DENIED_PURGE_BATCH_SIZE = 10_000;

async function runAdminAccessDeniedRetention(): Promise<number> {
  let days: number;
  try {
    days = await getAdminAccessDeniedRetentionDays();
  } catch (err) {
    logger.error({ err }, 'Failed to resolve admin_access_denied_retention_days; skipping purge');
    return 0;
  }

  const pool = getPool();
  let totalDeleted = 0;

  try {
    for (;;) {
      const { rowCount } = await pool.query(
        `DELETE FROM audit_log
           WHERE id IN (
             SELECT id FROM audit_log
              WHERE action = 'ADMIN_ACCESS_DENIED'
                AND created_at < NOW() - INTERVAL '1 day' * $1
              LIMIT $2
           )`,
        [days, ADMIN_ACCESS_DENIED_PURGE_BATCH_SIZE],
      );
      const n = rowCount ?? 0;
      totalDeleted += n;
      if (n > 0) {
        logger.debug(
          { batch: n, totalSoFar: totalDeleted, retentionDays: days },
          'ADMIN_ACCESS_DENIED retention batch deleted',
        );
      }
      // A short batch signals drained — break out rather than loop again on
      // a guaranteed-empty DELETE.
      if (n < ADMIN_ACCESS_DENIED_PURGE_BATCH_SIZE) break;
    }
    if (totalDeleted > 0) {
      logger.info(
        { deleted: totalDeleted, retentionDays: days },
        'ADMIN_ACCESS_DENIED retention cleanup completed',
      );
    }
    // #307 Finding #4: always emit (heartbeat) — compliance needs proof the
    // targeted sweep ran, even in months where it purged nothing.
    await logAuditEvent(
      null,
      'RETENTION_PRUNED',
      'table',
      'audit_log_admin_access_denied',
      {
        table: 'audit_log',
        action_scope: 'ADMIN_ACCESS_DENIED',
        rows_pruned: totalDeleted,
        retention_days: days,
      },
    );
  } catch (err) {
    logger.error({ err, retentionDays: days }, 'ADMIN_ACCESS_DENIED retention cleanup failed');
  }
  return totalDeleted;
}

/**
 * Days a soft-deleted standalone page survives in the trash before the
 * maintenance job hard-deletes it. The Trash UI's `autoPurgeAt` field
 * (GET /api/pages/trash) is computed from the same constant so the promise
 * shown to the user and the actual purge can never drift apart.
 */
export const STANDALONE_TRASH_RETENTION_DAYS = 30;

/**
 * Rows per DELETE batch — same backstop as the ADMIN_ACCESS_DENIED purge:
 * keeps lock time and WAL volume bounded if a huge backlog ever accumulates
 * (e.g. the maintenance job was disabled for months).
 */
const STANDALONE_TRASH_PURGE_BATCH_SIZE = 10_000;

/**
 * Hard-delete standalone pages whose soft-delete (`pages.deleted_at`) is older
 * than the 30-day trash window (UX review: the Trash UI promised "purged after
 * 30 days" but nothing ever purged standalone pages — the only purge was
 * Confluence-sync-scoped in sync-service's `purgeDeletedPages`, which this
 * deliberately does NOT touch: it stays `source = 'standalone'`-scoped, so
 * Confluence rows keep their upstream re-confirmation flow).
 *
 * Dependent rows (pinned_pages, page_embeddings, page_versions, comments,
 * local_attachments, page_relationships, …) are removed via their
 * `ON DELETE CASCADE` FKs on pages(id) — same contract the Confluence purge
 * relies on (migrations 030/033/034/036/064/069).
 *
 * Returns the number of pages deleted this run. Never throws (errors are
 * logged and the promise resolves with the count so far).
 */
export async function purgeExpiredStandalonePages(): Promise<number> {
  let deleted = 0;

  try {
    for (;;) {
      // #1349: RETURNING id so the attachment directories can be removed too —
      // `local_attachments`' CASCADE removes rows, never files, so before this
      // every purge leaked `<pk>/` and `local/<pk>/` on disk forever.
      const { rowCount } = await withLocalAttachmentMutationLock(async (client) => {
        const result = await client.query<{ id: number }>(
          // Explicit `deleted_at IS NOT NULL` guard instead of relying on SQL
          // NULL-comparison semantics to protect live pages — matches the
          // Confluence purge in sync-service.
          `DELETE FROM pages
            WHERE id IN (
              SELECT id FROM pages
               WHERE source = 'standalone'
                 AND deleted_at IS NOT NULL
                 AND deleted_at < NOW() - INTERVAL '1 day' * $1
               LIMIT $2
            )
            RETURNING id`,
          [STANDALONE_TRASH_RETENTION_DAYS, STANDALONE_TRASH_PURGE_BATCH_SIZE],
        );
        // Best-effort per page, inside the batch loop so memory stays bounded.
        // The shared barrier remains held after the DELETE commits until every
        // related directory cleanup has completed.
        for (const row of result.rows ?? []) {
          await cleanupStandalonePageAttachmentDirs(row, client);
        }
        return result;
      });
      const n = rowCount ?? 0;
      deleted += n;
      // A short batch signals drained — break out rather than loop again on
      // a guaranteed-empty DELETE.
      if (n < STANDALONE_TRASH_PURGE_BATCH_SIZE) break;
    }
    if (deleted > 0) {
      logger.info(
        { deleted, retentionDays: STANDALONE_TRASH_RETENTION_DAYS },
        'Standalone trash purge completed',
      );
    }
    // Heartbeat audit row, including zero-row sweeps — see the umbrella loop
    // in runRetentionCleanup() for the compliance rationale (#307 Finding #4).
    await logAuditEvent(
      null,
      'RETENTION_PRUNED',
      'table',
      'pages_standalone_trash',
      {
        table: 'pages',
        source_scope: 'standalone',
        rows_pruned: deleted,
        retention_days: STANDALONE_TRASH_RETENTION_DAYS,
      },
    );
  } catch (err) {
    logger.error(
      { err, retentionDays: STANDALONE_TRASH_RETENTION_DAYS },
      'Standalone trash purge failed',
    );
  }

  return deleted;
}

/**
 * Prune `pending_sync_versions` rows older than the configured retention
 * window AND recompute `pages.conflict_pending` for any page whose queue
 * was just drained (Compendiq/compendiq-ee#118).
 *
 * The two-step "delete then recompute" approach mirrors how resolution
 * works at the EE service layer (delete the row, then `UPDATE pages SET
 * conflict_pending = EXISTS(...)`). We do it here too so an admin who
 * abandons a conflict doesn't see a stale `conflict_pending = TRUE` flag
 * on the conflicts list after the row was retention-pruned.
 *
 * #1796: both statements run in ONE transaction. As separate autocommits,
 * a failed recompute after a successful delete lost the affected page ids
 * for good — the next sweep found no pending rows and never repaired the
 * stale flag. Rolling the delete back keeps the pending row, so the next
 * sweep retries the whole unit.
 *
 * Emits a single `RETENTION_PRUNED` audit row with the count, including
 * zero-row sweeps (compliance heartbeat — see Finding #4 in the umbrella
 * loop). Never throws.
 */
async function runPendingSyncVersionsRetention(): Promise<number> {
  let days: number;
  try {
    days = await getPendingSyncVersionsRetentionDays();
  } catch (err) {
    logger.error(
      { err },
      'Failed to resolve pending_sync_versions_retention_days; skipping prune',
    );
    return 0;
  }

  const pool = getPool();
  let deleted = 0;
  let affectedPages = 0;

  // Acquire inside the try: a saturated/unreachable pool makes connect()
  // reject (connectionTimeoutMillis), and that must stay contained in this
  // sweep like every other failure — "Never throws".
  let client: PoolClient | null = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    // Capture the affected page_ids in the same statement so the followup
    // recompute targets only the rows we actually changed (no full-table
    // scan of `pages`). The CTE delete + RETURNING keeps both halves in
    // one round-trip.
    //
    // #744: the outer SELECT must NOT use DISTINCT — for a CTE query,
    // `rowCount` reflects the outer SELECT's command tag, so a DISTINCT
    // would report the number of distinct PAGES as the deleted-row count
    // (wrong compliance attestation). Return every deleted row and dedupe
    // page ids in JS instead.
    const result = await client.query<{ page_id: number }>(
      `WITH deleted AS (
         DELETE FROM pending_sync_versions
          WHERE detected_at < NOW() - INTERVAL '1 day' * $1
          RETURNING page_id
       )
       SELECT page_id FROM deleted`,
      [days],
    );

    deleted = result.rows.length;
    const affectedPageIds = [...new Set(result.rows.map((r) => r.page_id))];
    affectedPages = affectedPageIds.length;

    // Recompute `pages.conflict_pending` for any page whose queue was
    // just drained. We can't unconditionally set FALSE — a page may have
    // multiple pending versions and we may have only removed the oldest
    // one (rare but possible if conflicts pile up faster than the admin
    // resolves them).
    if (affectedPageIds.length > 0) {
      await client.query(
        `UPDATE pages
            SET conflict_pending = EXISTS (
                  SELECT 1 FROM pending_sync_versions
                   WHERE pending_sync_versions.page_id = pages.id
                ),
                conflict_detected_at = CASE
                  WHEN EXISTS (
                    SELECT 1 FROM pending_sync_versions
                     WHERE pending_sync_versions.page_id = pages.id
                  ) THEN conflict_detected_at
                  ELSE NULL
                END
          WHERE id = ANY($1::int[])`,
        [affectedPageIds],
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    logger.error(
      { err, retentionDays: days },
      'pending_sync_versions retention cleanup failed',
    );
    return 0;
  } finally {
    client?.release();
  }

  try {
    if (deleted > 0) {
      logger.info(
        { deleted, retentionDays: days, pages: affectedPages },
        'pending_sync_versions retention cleanup completed',
      );
    }

    // Heartbeat audit row — see umbrella loop comments for rationale.
    // Written after COMMIT: the attestation must describe a prune that
    // actually landed, and an audit write failure must not undo the prune.
    await logAuditEvent(
      null,
      'RETENTION_PRUNED',
      'table',
      'pending_sync_versions',
      {
        table: 'pending_sync_versions',
        rows_pruned: deleted,
        retention_days: days,
      },
    );
  } catch (err) {
    logger.error(
      { err, retentionDays: days },
      'pending_sync_versions retention heartbeat audit failed',
    );
  }

  return deleted;
}

// ── Scheduler ────────────────────────────────────────────────────────────────

let retentionIntervalHandle: ReturnType<typeof setInterval> | null = null;

/**
 * Start the daily retention cleanup scheduler.
 * Default interval: 24 hours.
 */
export function startRetentionWorker(intervalHours = 24): void {
  if (retentionIntervalHandle) return;

  const intervalMs = intervalHours * 60 * 60 * 1000;

  retentionIntervalHandle = setInterval(async () => {
    try {
      const results = await runRetentionCleanup();
      const totalDeleted = Object.values(results).reduce((a, b) => a + b, 0);
      if (totalDeleted > 0) {
        logger.info({ results }, 'Scheduled retention cleanup completed');
      }
    } catch (err) {
      logger.error({ err }, 'Scheduled retention cleanup error');
    }
  }, intervalMs);

  logger.info({ intervalHours }, 'Data retention worker started');
}

/**
 * Stop the retention cleanup scheduler.
 */
export function stopRetentionWorker(): void {
  if (retentionIntervalHandle) {
    clearInterval(retentionIntervalHandle);
    retentionIntervalHandle = null;
    logger.info('Data retention worker stopped');
  }
}

const WEBHOOK_DELIVERIES_PURGE_BATCH_SIZE = 10_000;

/**
 * Prune `webhook_deliveries` (the per-attempt delivery ledger, migration 068)
 * older than `webhook_deliveries_retention_days` (#1797).
 *
 * Only ledger rows whose outbox item is TERMINAL (`done` / `dead`) are
 * deleted: the delivery worker derives the next attempt number from
 * `COUNT(*) FROM webhook_deliveries WHERE outbox_id = $1`, so purging the
 * history of a `pending` / `dispatched` item would reset its retry budget.
 *
 * Never touches `webhook_outbox` — terminal-outbox retention is a separate,
 * unimplemented policy (see #1760 for the job_history / notifications sweep).
 *
 * Batched (LIMIT 10_000), parameterised, emits a RETENTION_PRUNED heartbeat
 * even for zero-row runs, never throws.
 */
async function runWebhookDeliveriesRetention(): Promise<number> {
  let days: number;
  try {
    days = await getWebhookDeliveriesRetentionDays();
  } catch (err) {
    logger.error({ err }, 'Failed to resolve webhook_deliveries_retention_days; skipping purge');
    return 0;
  }

  const pool = getPool();
  let totalDeleted = 0;

  try {
    for (;;) {
      const { rowCount } = await pool.query(
        `DELETE FROM webhook_deliveries
           WHERE id IN (
             SELECT d.id
               FROM webhook_deliveries d
               JOIN webhook_outbox o ON o.id = d.outbox_id
              WHERE d.attempted_at < NOW() - INTERVAL '1 day' * $1
                AND o.status IN ('done', 'dead')
              LIMIT $2
           )`,
        [days, WEBHOOK_DELIVERIES_PURGE_BATCH_SIZE],
      );
      const n = rowCount ?? 0;
      totalDeleted += n;
      if (n > 0) {
        logger.debug(
          { batch: n, totalSoFar: totalDeleted, retentionDays: days },
          'webhook_deliveries retention batch deleted',
        );
      }
      if (n < WEBHOOK_DELIVERIES_PURGE_BATCH_SIZE) break;
    }
    if (totalDeleted > 0) {
      logger.info(
        { deleted: totalDeleted, retentionDays: days },
        'webhook_deliveries retention cleanup completed',
      );
    }
    // #307 Finding #4: always emit (heartbeat), including zero-row runs.
    await logAuditEvent(
      null,
      'RETENTION_PRUNED',
      'table',
      'webhook_deliveries',
      {
        table: 'webhook_deliveries',
        rows_pruned: totalDeleted,
        retention_days: days,
      },
    );
  } catch (err) {
    logger.error({ err, retentionDays: days }, 'webhook_deliveries retention cleanup failed');
  }
  return totalDeleted;
}

const BATCHED_PURGE_SIZE = 10_000;

/**
 * One batched, age-based sweep over a table with an integer primary key.
 * `deleteSql` is a literal owned by this module: `$1` is the window in days,
 * `$2` the batch size, and the outer DELETE repeats the full predicate beside
 * `id IN (...)` so a row that changed between the subquery and the delete is
 * re-checked. Table names are never interpolated from input.
 *
 * Failure semantics mirror `runWebhookDeliveriesRetention`: an unreadable
 * setting skips the sweep (0); a failing delete is logged, returns the rows
 * deleted so far and emits no heartbeat; nothing here ever throws.
 */
async function runBatchedRetention(sweep: {
  /** Results key, heartbeat `resourceId` and `details.table`. */
  name: 'job_history' | 'notifications_read';
  settingKey: string;
  /** Strict resolver: rejects when the `admin_settings` read fails (row absent is not a failure). */
  getDays: () => Promise<number>;
  deleteSql: string;
}): Promise<number> {
  let days: number;
  try {
    days = await sweep.getDays();
  } catch (err) {
    logger.error({ err }, `Failed to resolve ${sweep.settingKey}; skipping purge`);
    return 0;
  }

  const pool = getPool();
  let totalDeleted = 0;

  try {
    for (;;) {
      const { rowCount } = await pool.query(sweep.deleteSql, [days, BATCHED_PURGE_SIZE]);
      const n = rowCount ?? 0;
      totalDeleted += n;
      if (n > 0) {
        logger.debug(
          { batch: n, totalSoFar: totalDeleted, retentionDays: days },
          `${sweep.name} retention batch deleted`,
        );
      }
      if (n < BATCHED_PURGE_SIZE) break;
    }
    if (totalDeleted > 0) {
      logger.info(
        { deleted: totalDeleted, retentionDays: days },
        `${sweep.name} retention cleanup completed`,
      );
    }
    // #307 Finding #4: always emit (heartbeat), including zero-row runs.
    await logAuditEvent(null, 'RETENTION_PRUNED', 'table', sweep.name, {
      table: sweep.name,
      rows_pruned: totalDeleted,
      retention_days: days,
    });
  } catch (err) {
    logger.error({ err, retentionDays: days }, `${sweep.name} retention cleanup failed`);
  }
  return totalDeleted;
}

/**
 * Prune `job_history` (the Postgres record of finished queue jobs, migration
 * 050) older than `job_history_retention_days` (#1760). Every row is terminal
 * (`completed` / `failed`), so eligibility is age alone.
 */
function runJobHistoryRetention(): Promise<number> {
  return runBatchedRetention({
    name: 'job_history',
    settingKey: 'job_history_retention_days',
    getDays: getJobHistoryRetentionDaysStrict,
    deleteSql: `DELETE FROM job_history
                 WHERE created_at < NOW() - INTERVAL '1 day' * $1
                   AND id IN (
                     SELECT id FROM job_history
                      WHERE created_at < NOW() - INTERVAL '1 day' * $1
                      LIMIT $2
                   )`,
  });
}

/**
 * Prune READ `notifications` older than `notifications_read_retention_days`
 * (#1760). Unread notifications are never deleted, whatever their age.
 */
function runReadNotificationsRetention(): Promise<number> {
  return runBatchedRetention({
    name: 'notifications_read',
    settingKey: 'notifications_read_retention_days',
    getDays: getNotificationsReadRetentionDaysStrict,
    deleteSql: `DELETE FROM notifications
                 WHERE is_read = TRUE
                   AND created_at < NOW() - INTERVAL '1 day' * $1
                   AND id IN (
                     SELECT id FROM notifications
                      WHERE is_read = TRUE
                        AND created_at < NOW() - INTERVAL '1 day' * $1
                      LIMIT $2
                   )`,
  });
}

/** Process eligibility only, not evidence that any particular sweep succeeded. */
export function getPageVersionsAgeRule(): {
  pageVersionsAgeRule: 'active' | 'inactive';
  pageVersionsAgeRuleReason?: 'enterprise' | 'enterprise_load_failed' | 'edition_unknown';
} {
  const state = getEnterpriseLoadState();
  if (state === 'community') return { pageVersionsAgeRule: 'active' };
  return {
    pageVersionsAgeRule: 'inactive',
    pageVersionsAgeRuleReason: state === 'enterprise'
      ? 'enterprise'
      : state === 'failed' ? 'enterprise_load_failed' : 'edition_unknown',
  };
}

/**
 * Discovery is advisory. Each destructive decision takes a fresh snapshot
 * under the writers' lifecycle fence, then locks only available history rows.
 */
export async function runPageVersionsRetention(): Promise<number> {
  const maxVersions = safeIntOr(process.env.RETENTION_VERSIONS_MAX, 50, 1);
  const eligibility = getPageVersionsAgeRule();
  let days: number | null = null;
  let skipped: string | undefined = eligibility.pageVersionsAgeRuleReason;
  if (eligibility.pageVersionsAgeRule === 'active') {
    try {
      days = await getPageVersionsRetentionDaysStrict();
    } catch {
      skipped = 'setting_unreadable';
    }
  }
  if (skipped) logger.warn({ age_rule_skipped: skipped }, 'Page versions age retention skipped');
  const cutoff = days === null ? null : new Date(Date.now() - days * 86_400_000);
  let total = 0;
  let byCount = 0;
  let pagesBusy = 0;
  let partial = false;
  let pageId: number | null = null;
  try {
    let cursor = 0;
    for (;;) {
      pageId = null;
      const chunk = await getPool().query<{ id: number; candidate: boolean }>(`
        WITH page_chunk AS MATERIALIZED (
          SELECT id FROM pages WHERE id > $1 ORDER BY id LIMIT 500
        ), ranked AS (
          SELECT pv.page_id, pv.synced_at, pv.edited_at,
                 pv.source = 'confluence' AND pv.body_html IS NULL AS bodyless,
                 ROW_NUMBER() OVER (
                   PARTITION BY pv.page_id
                   ORDER BY CASE WHEN pv.source = 'confluence' AND pv.body_html IS NULL
                                 THEN pv.edited_at ELSE COALESCE(pv.edited_at, pv.synced_at)
                            END DESC NULLS LAST, pv.version_number DESC, pv.source DESC
                 ) AS rn
            FROM page_versions pv JOIN page_chunk p ON p.id = pv.page_id
        )
        SELECT p.id, EXISTS (
          SELECT 1 FROM ranked r WHERE r.page_id = p.id
            AND (r.rn > $2 OR ($3::timestamptz IS NOT NULL AND NOT r.bodyless
                 AND GREATEST(r.synced_at, r.edited_at) < $3))
        ) AS candidate FROM page_chunk p ORDER BY p.id
      `, [cursor, maxVersions, cutoff]);
      for (const page of chunk.rows) {
        if (!page.candidate) continue;
        pageId = page.id;
        for (;;) {
          let deleted: { total: number; by_count: number };
          try {
            deleted = await inTransaction(async (client) => {
              await lockPageLifecycle(client, [page.id], { tryLock: true });
              const result = await client.query<{ total: number; by_count: number }>(`
                WITH ranked AS MATERIALIZED (
                  SELECT pv.id, pv.synced_at, pv.edited_at,
                         pv.body_html IS NOT NULL AS body_present,
                         ROW_NUMBER() OVER (
                           PARTITION BY pv.page_id
                           ORDER BY CASE WHEN pv.source = 'confluence' AND pv.body_html IS NULL
                                         THEN pv.edited_at ELSE COALESCE(pv.edited_at, pv.synced_at)
                                    END DESC NULLS LAST, pv.version_number DESC, pv.source DESC
                         ) AS rn
                    FROM page_versions pv WHERE pv.page_id = $1
                ), locked AS MATERIALIZED (
                  SELECT pv.id, r.synced_at, r.edited_at, r.body_present, r.rn > $2 AS by_count
                    FROM page_versions pv JOIN ranked r ON r.id = pv.id
                   WHERE NOT EXISTS (
                     SELECT 1 FROM page_write_intents i
                      WHERE i.status = 'pending' AND i.page_ids @> ARRAY[$1]::int[]
                   )
                     AND NOT EXISTS (
                       SELECT 1 FROM page_baselines baseline WHERE baseline.version_snapshot_id = pv.id
                     )
                     AND (r.rn > $2 OR ($3::timestamptz IS NOT NULL
                          AND NOT (pv.source = 'confluence' AND pv.body_html IS NULL)
                          AND GREATEST(pv.synced_at, pv.edited_at) < $3))
                     AND pv.synced_at IS NOT DISTINCT FROM r.synced_at
                     AND pv.edited_at IS NOT DISTINCT FROM r.edited_at
                     AND (pv.body_html IS NOT NULL) = r.body_present
                   ORDER BY pv.id LIMIT $4 FOR UPDATE OF pv SKIP LOCKED
                ), deleted AS (
                DELETE FROM page_versions pv USING locked l
                 WHERE pv.id = l.id
                   AND pv.synced_at IS NOT DISTINCT FROM l.synced_at
                   AND pv.edited_at IS NOT DISTINCT FROM l.edited_at
                   AND (pv.body_html IS NOT NULL) = l.body_present
                   AND NOT EXISTS (
                     SELECT 1 FROM page_baselines baseline WHERE baseline.version_snapshot_id = pv.id
                   )
                   AND (l.by_count OR ($3::timestamptz IS NOT NULL
                        AND NOT (pv.source = 'confluence' AND pv.body_html IS NULL)
                        AND GREATEST(pv.synced_at, pv.edited_at) < $3))
                RETURNING l.by_count
                )
                SELECT count(*)::int AS total,
                       count(*) FILTER (WHERE by_count)::int AS by_count FROM deleted
              `, [page.id, maxVersions, cutoff, BATCHED_PURGE_SIZE]);
              return result.rows[0]!;
            });
          } catch (error) {
            if (!(error instanceof PageWriteError) || error.reason !== 'freeze_busy') throw error;
            pagesBusy++;
            break;
          }
          // Count only acknowledged commits, never a transaction's tentative rows.
          total += deleted.total;
          byCount += deleted.by_count;
          if (deleted.total < BATCHED_PURGE_SIZE) break;
        }
      }
      if (chunk.rows.length < 500) break;
      cursor = chunk.rows[chunk.rows.length - 1]!.id;
    }
  } catch (error) {
    partial = true;
    const code = (error as { code?: unknown } | null)?.code;
    const sqlState = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
    logger.error({ pageId, sqlState }, 'Page versions retention cleanup failed');
  }
  if (total > 0) {
    logger.info(
      { deleted: total, maxVersions, retentionDays: days },
      'Page versions retention cleanup completed',
    );
  }
  await logAuditEvent(null, 'RETENTION_PRUNED', 'table', 'page_versions', {
    table: 'page_versions',
    rows_pruned: total,
    rows_pruned_by_age: total - byCount,
    rows_pruned_by_count: byCount,
    pages_skipped_busy: pagesBusy,
    retention_days: days,
    max_versions: maxVersions,
    ...(skipped ? { age_rule_skipped: skipped } : {}),
    ...(partial ? { partial: true } : {}),
  });
  return total;
}
