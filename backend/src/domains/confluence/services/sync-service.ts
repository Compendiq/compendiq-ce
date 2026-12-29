import type { PoolClient } from 'pg';
import { ConfluenceObservationUnconfirmedError, observeIngestionAdmission, pendingIngestionPolicy, publishIngestionPolicyOnClient, recordDeferredIngestionOnClient } from '../../../core/services/ai-policy-deferred-ingestion.js';
import { randomUUID } from 'node:crypto';
import { materializeDrawioPreviews } from '../../../core/services/drawio-previews.js';
import { query, getPool } from '../../../core/db/postgres.js';
import { rethrowWithoutRowContent } from '../../../core/db/sanitized-database-error.js';
import {
  ConfluenceClient,
  ConfluencePage,
  ConfluenceSpace,
  ConfluenceRestriction,
  ConfluenceError,
} from './confluence-client.js';
import {
  getRestrictionChangeSet,
  restrictionRefreshIntervalMs,
  type RestrictionChangeSet,
} from './restriction-change-tracker.js';
import {
  applySpaceListing,
  expireUnverifiedSpaceGrants,
  loadManagedSpaceGrants,
  markSpaceGrantsUnverified,
} from './space-access-recheck.js';
import { confluenceToHtml, htmlToText } from '../../../core/services/content-converter.js';
import { syncDrawioAttachments, syncImageAttachments, cleanPageAttachments, getMissingAttachments } from './attachment-handler.js';
import { pruneVersionJumpAttachmentCache } from './version-jump-attachment-cleanup.js';
import { livePageVersion, saveVersionSnapshotByPageId, snapshotLocalVersionBeforeOverwrite } from '../../../core/services/version-snapshot.js';
import { processDirtyPages } from '../../llm/services/embedding-service.js';
import { getUserAccessibleSpaces } from '../../../core/services/rbac-service.js';
import { logAuditEvent } from '../../../core/services/audit-service.js';
import { discardPageIconForDeletedPage } from '../../../core/services/page-icon-store.js';
import { tombstoneCollabRoomAfterCommit } from '../../../core/services/collab-tombstone.js';
import { invalidateCollabDocAfterBodyWrite, isLiveCollabRoom } from '../../../core/services/collab-guard.js';
import { hintCollabDocRetired } from '../../../core/services/collab-room-service.js';
import { emitWebhookEvent } from '../../../core/services/webhook-emit-hook.js';
import { getSyncConflictPolicy, type SyncConflictPolicy } from '../../../core/services/sync-conflict-policy-service.js';
import { decryptPat } from '../../../core/utils/crypto.js';
import { addAllowedBaseUrlSilent } from '../../../core/utils/ssrf-guard.js';
import { logger } from '../../../core/utils/logger.js';
import { isFeatureEnabled } from '../../../core/enterprise/loader.js';
import { ENTERPRISE_FEATURES } from '../../../core/enterprise/features.js';
import {
  getRedisClient,
  recordAttachmentFailure,
  getAttachmentFailureCount,
  clearAttachmentFailures,
  MAX_ATTACHMENT_FAILURES as REDIS_MAX_ATTACHMENT_FAILURES,
} from '../../../core/services/redis-cache.js';
import { isConfluenceEnabled } from '../../../core/services/confluence-integration.js';
import {
  CONFLUENCE_CONTENT_PUBLICATION_KINDS,
  getPageWriterRuntimeId,
  PageWriteError,
  lockPageWriterRuntime,
  lockPageLifecycle,
  discoverPinnedConfluenceChild,
  pinConfluenceBinding,
  withPageWriteTransaction,
  lockPageWrites,
} from '../../../core/services/page-write-admission.js';
import { PAGE_HIERARCHY_LOCK_ID } from '../../../core/db/advisory-locks.js';
import {
  admitFreshConfluencePublication,
  initialPolicyFromEffect,
  FRESH_PUBLICATION_FENCE_ACTIVE_SQL,
  FreshPublicationDeferredError,
  resolveIngestionAiPolicy,
  admitAutomaticIngestionPolicy,
} from '../../../core/services/ai-policy-ingestion.js';
import { AiPolicyDeniedError, AiPolicyRefusalError, lockAiPolicyForPages, applyCanonicalAiPolicyLabel, policyFromLabels, purgeDerivedAiState, type AiPolicy } from '../../../core/services/ai-policy-service.js';
import { lockDerivedAiPurgeGuard } from '../../../core/services/ai-policy-purge-guard.js';
import { isAiPolicyRuntimeGuardError } from '../../../core/services/ai-policy-runtime-guard.js';

type AncestorRestrictionCache = Map<string, Promise<ConfluenceRestriction[]>>;

interface SyncStatus {
  userId: string;
  status: 'idle' | 'syncing' | 'embedding' | 'error';
  progress?: { current: number; total: number; space?: string };
  lastSynced?: Date;
  error?: string;
}

/** In-memory cache for sync statuses; Redis is the source of truth when available. */
const syncStatusesLocal = new Map<string, SyncStatus>();
let syncIntervalHandle: ReturnType<typeof setInterval> | null = null;

// ── Redis keys ────────────────────────────────────────────────────────────────
const SYNC_LOCK_KEY = 'sync:worker:lock';
const SYNC_LOCK_TTL = 600; // 10 min safety TTL
const SYNC_STATUS_PREFIX = 'sync:status:';
const SYNC_STATUS_TTL = 86_400; // 24 h

/**
 * Upper bound on the number of per-candidate `GET /content/{id}` confirmation
 * calls deletion reconciliation will issue in a single space sync (#706). A page
 * absent from one user's listing is confirmed gone with a direct fetch before we
 * soft-delete it, which keeps shared spaces correct (a 403/200 means "still there,
 * just not visible to this principal" — not deleted). When there are more
 * candidates than this, a persisted per-space cursor makes later cycles resume
 * after the last attempted row and wrap at the end (#1439). The cursor advances
 * for every confirmation outcome, so restricted or inconclusive rows cannot
 * permanently starve later candidates. Confirmation still prevents a mass false
 * delete: a 403/200 leaves the row in place.
 */
const MAX_DELETION_CONFIRMATIONS = 200;

/**
 * Grace window (seconds) before deletion reconciliation may REVIVE a locally
 * soft-deleted row whose page is present in the live Confluence listing again
 * (#766 review).
 *
 * Why revival exists: a page restored from the Confluence trash does NOT get a
 * new version (`lastmodified` is unchanged), so the incremental sync's
 * `lastmodified >=` CQL window never re-upserts it — without this cross-check
 * the local row would stay hidden until `purgeDeletedPages` hard-deletes it
 * (with all local enrichment) at 30 days. The upsert path only revives a row
 * when the page is modified upstream or a full sync (≥24h-stale `last_synced`)
 * happens to run.
 *
 * Why the grace window exists: the delete routes record their delete INTENT as
 * a soft-delete BEFORE calling Confluence (#766) — until that upstream DELETE
 * lands, the page is still in the live listing, so a reconciliation running
 * concurrently would see "soft-deleted locally but live upstream" and revive a
 * row that is mid-delete. Reviving only rows whose `deleted_at` is older than
 * this window keeps the in-flight intent untouched: the route's
 * Confluence call is bounded by the client's HTTP timeouts (30–120s), far
 * below this window. A genuine trash-restore is unaffected — its row was
 * soft-deleted in an earlier reconciliation cycle, so `deleted_at` is already
 * older than the window by the time an admin restores the page.
 */
const REVIVAL_GRACE_SECONDS = 15 * 60;

/**
 * Per-space dedupe window for deletion reconciliation (#706).
 *
 * Reconciliation is invoked once per (user × space) per sync cycle: a space
 * shared by N users would otherwise issue its `getAllPageIds` + per-candidate
 * confirmation fetches N times each cycle. This Redis `SET NX EX` guard lets the
 * FIRST run for a space within the window claim it, so the other users skip the
 * redundant work that cycle.
 *
 * Safety: this can only NARROW work — it never causes a missed or false delete.
 * A genuinely deleted page returns 404 to every principal, so whichever user
 * reaches the space first reconciles it; a page merely restricted from one user
 * is never a 404 and is never deleted regardless of who runs. When Redis is
 * unavailable the guard is a no-op and reconciliation runs per-user exactly as
 * before (still bounded by `MAX_DELETION_CONFIRMATIONS`).
 *
 * The window is kept comfortably below the sync interval so reconciliation still
 * runs at least once per cycle (a deletion surfaces within one normal cycle).
 */
const RECONCILE_DEDUPE_PREFIX = 'sync:reconcile:';
const RECONCILE_DEDUPE_TTL = Math.max(
  60,
  Math.floor(parseInt(process.env.SYNC_INTERVAL_MIN ?? '15', 10) * 60 * 0.8),
);

/** Lua script: only delete the lock if the caller owns it (value matches). */
const RELEASE_LOCK_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/** Lua script: only extend the lock TTL if the caller still owns it (value matches). */
const RENEW_LOCK_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("expire", KEYS[1], ARGV[2]) else return 0 end`;

/**
 * Heartbeat interval (ms) at which a running sync re-extends its lock TTL.
 * TTL/3 gives two renewal chances before expiry so a single slow/dropped
 * heartbeat can't let the lock lapse mid-run (#906).
 */
const SYNC_LOCK_RENEW_INTERVAL_MS = Math.floor((SYNC_LOCK_TTL / 3) * 1000);

/**
 * Attempt to acquire the sync worker lock via Redis SET NX EX.
 * Returns a unique lock id if acquired, or null if already held.
 * Falls back to a generated id when Redis is unavailable.
 */
async function acquireSyncLock(): Promise<string | null> {
  const lockId = randomUUID();
  const redis = getRedisClient();
  if (!redis) {
    logger.warn('Redis not available for sync lock, proceeding without lock');
    return lockId;
  }
  try {
    const result = await redis.set(SYNC_LOCK_KEY, lockId, { NX: true, EX: SYNC_LOCK_TTL });
    return result !== null ? lockId : null;
  } catch (err) {
    logger.error({ err }, 'Failed to acquire sync lock');
    return null;
  }
}

/** Release the sync worker lock using Lua ownership check. */
async function releaseSyncLock(lockId: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis) return;
  try {
    await redis.eval(RELEASE_LOCK_SCRIPT, { keys: [SYNC_LOCK_KEY], arguments: [lockId] });
  } catch (err) {
    logger.error({ err }, 'Failed to release sync lock');
  }
}

/**
 * Re-extend the sync worker lock's TTL, but only while this caller still owns
 * it (Lua ownership check mirrors {@link releaseSyncLock}). A sync run that
 * outlasts the fixed {@link SYNC_LOCK_TTL} would otherwise let the lock expire
 * and a second worker start concurrently — this heartbeat keeps mutual
 * exclusion in force for the whole run (#906). Best-effort: a Redis hiccup is
 * logged and the run continues (the TTL is the safety net if renewals stop).
 */
async function renewSyncLock(lockId: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis) return;
  try {
    await redis.eval(RENEW_LOCK_SCRIPT, {
      keys: [SYNC_LOCK_KEY],
      arguments: [lockId, String(SYNC_LOCK_TTL)],
    });
  } catch (err) {
    logger.error({ err }, 'Failed to renew sync lock');
  }
}

/**
 * Is a sync run currently in flight anywhere in the deployment? (#1123)
 *
 * Reads the same Redis key {@link acquireSyncLock} sets — held by every sync
 * run, scheduled or manual (#1775) — so it observes the mutex without being
 * able to take or block it. Used by
 * `POST /api/pages/:id/relocate` to refuse to start while a sync is running:
 * relocate mutates `pages.source` / `confluence_id`, which the sync upsert
 * (`ON CONFLICT (confluence_id)`) and deletion reconciliation both key off,
 * and neither of those paths takes a lock a route could join.
 *
 * Fails OPEN (returns false) when Redis is unavailable or errors — without a
 * Redis client every sync, scheduled or manual, proceeds without the lock, so
 * refusing every relocate would be strictly worse than relying on the
 * ordering guarantees inside the relocate transaction.
 */
export async function isSyncRunning(): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis) return false;
  try {
    return (await redis.get(SYNC_LOCK_KEY)) !== null;
  } catch (err) {
    logger.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Sync-lock probe failed — treating as not running (fail-open)',
    );
    return false;
  }
}

/** Audit callbacks for {@link startManualSync}. */
interface ManualSyncHooks {
  /**
   * Awaited right after the claim, before the status flips to `syncing`. A
   * rejection aborts the start: the claim is released and the error propagates.
   */
  onStarted: () => Promise<void>;
  /** Awaited in the detached run once `syncUser` resolves, before the lock is released; skipped when it rejects. */
  onCompleted: () => Promise<void>;
}

/**
 * Start a manual sync (`POST /api/sync`) under the same deployment-global
 * `sync:worker:lock` the scheduler holds (#1775): while it runs, every other
 * sync — another user's manual run or a scheduled cycle — is refused or
 * skipped, and relocate's {@link isSyncRunning} guard sees it.
 *
 * The caller applies the per-user `syncing` check and the integration check
 * first, so a standalone user never takes the lock. Resolves `false` when the
 * claim is refused — another run holds the key, or the claim errors, the same
 * cases in which the scheduler skips its cycle — without touching the caller's
 * status or the audit log. Without a Redis client the run proceeds unlocked,
 * as scheduled runs do.
 *
 * Otherwise `onStarted` runs, the status flips to `syncing` (so the response
 * reflects it and the frontend starts polling), and `syncUser` is detached: the
 * lock is renewed every {@link SYNC_LOCK_RENEW_INTERVAL_MS} and released in the
 * run's `finally`, after `onCompleted` or after a failed run is logged. If
 * `onStarted` rejects, nothing has run yet: the claim is released and the
 * status is never touched.
 */
export async function startManualSync(userId: string, hooks: ManualSyncHooks): Promise<boolean> {
  const lockId = await acquireSyncLock();
  if (!lockId) return false;

  try {
    await hooks.onStarted();
  } catch (err) {
    await releaseSyncLock(lockId);
    throw err;
  }
  await setSyncStatus(userId, { userId, status: 'syncing' });

  // The heartbeat and the `finally` that clears it are created together, so
  // no await can strand a live interval.
  const heartbeat = setInterval(() => {
    void renewSyncLock(lockId);
  }, SYNC_LOCK_RENEW_INTERVAL_MS);
  void syncUser(userId)
    .then(() => hooks.onCompleted())
    .catch((err: unknown) => {
      logger.error({ err, userId }, 'Manual sync failed');
    })
    .finally(async () => {
      clearInterval(heartbeat);
      await releaseSyncLock(lockId);
    });
  return true;
}

const MAX_ATTACHMENT_FAILURES = REDIS_MAX_ATTACHMENT_FAILURES;

/** Page batch size for the missing-attachment retry pass — bounds peak heap (#888). */
const MISSING_ATTACHMENT_BATCH_SIZE = 500;

/** Clear all attachment failure counters for a page (delegates to Redis). */
async function clearPageFailures(pageId: string): Promise<void> {
  const redis = getRedisClient();
  await clearAttachmentFailures(redis, pageId);
}

/**
 * Try to claim deletion reconciliation for a space this cycle (#706).
 *
 * Returns `true` if this caller should run reconciliation now, `false` if another
 * run already claimed the space within `RECONCILE_DEDUPE_TTL`. When Redis is
 * unavailable (or errors) we fail OPEN — return `true` — so reconciliation still
 * runs; the dedupe is a best-effort optimisation, never a correctness gate.
 */
async function tryClaimSpaceReconcile(spaceKey: string): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis) return true;
  try {
    const result = await redis.set(`${RECONCILE_DEDUPE_PREFIX}${spaceKey}`, '1', {
      NX: true,
      EX: RECONCILE_DEDUPE_TTL,
    });
    return result === 'OK';
  } catch (err) {
    logger.debug(
      { spaceKey, err: err instanceof Error ? err.message : String(err) },
      'Reconcile dedupe claim failed — proceeding (fail-open)',
    );
    return true;
  }
}


/**
 * Get a ConfluenceClient for a user by decrypting their stored credentials.
 *
 * Returns `null` both when the integration is switched off and when it is on
 * but unconfigured — the two are NOT interchangeable for callers that must
 * keep serving the user locally; those ask `isConfluenceEnabled` as well.
 *
 * A caller already holding a transaction client may supply it so credential
 * resolution does not acquire another connection from the same pool.
 */
export async function getClientForUser(
  userId: string,
  dbClient?: PoolClient,
): Promise<ConfluenceClient | null> {
  const statement =
    'SELECT confluence_url, confluence_pat, confluence_enabled FROM user_settings WHERE user_id = $1';
  const result = dbClient
    ? await dbClient.query<{
        confluence_url: string | null;
        confluence_pat: string | null;
        confluence_enabled: boolean | null;
      }>(statement, [userId])
    : await query<{
        confluence_url: string | null;
        confluence_pat: string | null;
        confluence_enabled: boolean | null;
      }>(statement, [userId]);

  const row = result.rows[0];
  // Switched off → standalone mode, so nothing may leave the box. Compared to
  // `false` explicitly: credentials are retained across a toggle, and a falsy
  // check would also reject rows that simply carry no value for the column.
  if (row?.confluence_enabled === false) return null;
  if (!row?.confluence_url || !row?.confluence_pat) return null;

  const pat = decryptPat(row.confluence_pat);
  return new ConfluenceClient(row.confluence_url, pat);
}

/** Bookkeeping only: a failure here must not replace the sync's own error. */
async function startSpaceAccessGrace(userId: string): Promise<void> {
  await markSpaceGrantsUnverified(userId).catch((err) => {
    logger.error({ err, userId }, 'Could not record the failed space access check');
  });
}

/**
 * Sync all pages from a user's selected spaces.
 */
export async function syncUser(userId: string): Promise<void> {
  // Standalone mode (#1623): the integration is off, so a scheduled or manual
  // run has nothing to do. Credentials stay on the row, so this is not a
  // configuration problem — say so, and settle the status back to idle.
  if (!(await isConfluenceEnabled(userId))) {
    logger.info({ userId }, 'Confluence integration disabled, skipping sync (standalone mode)');
    await setSyncStatus(userId, { userId, status: 'idle' });
    return;
  }

  let client: ConfluenceClient | null;
  try {
    client = await getClientForUser(userId);
  } catch (err) {
    // An unreadable stored token cannot prove access any more than an outage can.
    await startSpaceAccessGrace(userId);
    throw err;
  }
  if (!client) {
    logger.warn({ userId }, 'No Confluence credentials configured, skipping sync');
    await setSyncStatus(userId, { userId, status: 'idle' });
    return;
  }

  // Read accessible spaces from RBAC
  let spaces = await getUserAccessibleSpaces(userId);
  if (spaces.length === 0) {
    logger.info({ userId }, 'No spaces selected, skipping sync');
    await setSyncStatus(userId, { userId, status: 'idle' });
    return;
  }

  await setSyncStatus(userId, { userId, status: 'syncing' });

  // Per-run state for the per-page restriction sync (EE #112 Phase C). Shared
  // across every space/page processed in this sync run so:
  //   - each successful mirror can stamp its page and ACEs with
  //     `syncRunStartedAt` so the sweep can detect omitted ACEs;
  //   - repeated restriction fetches against the same ancestor page (common
  //     when siblings share a parent) collapse into a single HTTP call.
  // Both are inert when `RAG_PERMISSION_ENFORCEMENT` is disabled — the
  // restriction branch short-circuits before writing to the cache or the DB.
  const syncRunStartedAt = new Date();
  const ancestorCache: AncestorRestrictionCache = new Map();

  // Audit-log-driven restriction-change detection (perf). When RAG permission
  // enforcement is on, ask the Confluence audit log which pages' restrictions
  // changed so `syncPageRestrictions` can skip the per-page fetch for the rest.
  // Fails safe to a full re-fetch on any uncertainty (no admin access on the
  // sync token, retention gap, audit error). Inert in CE / un-flagged EE.
  const mirrorRestrictions = isFeatureEnabled(
    ENTERPRISE_FEATURES.RAG_PERMISSION_ENFORCEMENT,
  );
  const restrictionChangeSet: RestrictionChangeSet = mirrorRestrictions
    ? await getRestrictionChangeSet(client, Date.now())
    : { mode: 'full' };

  // Sync run id (Compendiq/compendiq-ee#118). Stamped onto every
  // `pending_sync_versions` row inserted during this run so the conflict-
  // resolution UI / retention sweep can group rows by run ("the 12
  // conflicts detected during yesterday's 14:00 sync"). One UUID per
  // syncUser invocation across all spaces — a sync run is logically the
  // user's invocation, not the per-space loop.
  const syncRunId = randomUUID();

  try {
    // Fetch all spaces once to avoid redundant API calls per space
    const managedGrants = await loadManagedSpaceGrants(userId);
    let allSpaces: ConfluenceSpace[];
    try {
      allSpaces = await client.getAllSpaces();
    } catch (err) {
      await startSpaceAccessGrace(userId);
      throw err;
    }
    const lostSpaces = await applySpaceListing(
      client, userId, managedGrants, new Set(allSpaces.map((s) => s.key)),
    );
    if (lostSpaces.length > 0) {
      // Re-read: a group or administrator may still grant the space.
      spaces = await getUserAccessibleSpaces(userId);
      if (spaces.length === 0) {
        await setSyncStatus(userId, { userId, status: 'idle' });
        return;
      }
    }
    const spacesByKey = new Map(allSpaces.map((s) => [s.key, s]));

    // A space-specific upstream failure must not block refresh in other
    // spaces. Keep the first failure as the outcome, and still sweep confirmed
    // stale ACEs before reporting it (#1771).
    const walkedSpaces: string[] = [];
    let walkFailure: { error: unknown } | undefined;
    for (const spaceKey of spaces) {
      try {
        await syncSpace(
          client,
          userId,
          spaceKey,
          spacesByKey.get(spaceKey),
          syncRunStartedAt,
          ancestorCache,
          syncRunId,
          restrictionChangeSet,
        );
        walkedSpaces.push(spaceKey);
      } catch (error) {
        if (walkFailure) logger.warn({ err: error, userId, spaceKey }, 'Additional Confluence space walk failed');
        walkFailure ??= { error };
        if (!mirrorRestrictions || !(error instanceof ConfluenceError) || error.statusCode === 401) break;
      }
    }
    if (mirrorRestrictions && walkedSpaces.length > 0) {
      try {
        await refreshDuePageRestrictions(client, userId, walkedSpaces, syncRunStartedAt);
      } catch (error) {
        if (!walkFailure) walkFailure = { error };
        else logger.error({ err: error, userId }, 'Confluence restriction refresh failed after a failed space walk');
      }
    }

    // The persisted mirror stamp is enough to finish a sweep left incomplete
    // by a failed run without waiting for another restriction read.
    if (mirrorRestrictions) {
      try {
        await sweepStaleConfluenceAces(spaces);
      } catch (sweepError) {
        // After a failed walk the walk error is the run's outcome; a sweep
        // failure on top of it is logged rather than allowed to mask it.
        if (!walkFailure) throw sweepError;
        logger.error({ err: sweepError, userId }, 'Stale Confluence ACE sweep failed after a failed space walk');
      }
    }
    if (walkFailure) throw walkFailure.error;

    // Set status to 'embedding' while processing dirty pages
    await setSyncStatus(userId, {
      userId,
      status: 'embedding',
      lastSynced: new Date(),
    });

    // The ADR-027 analysis worker (#1616) is NOT kicked here: its BullMQ
    // repeat (`image-analysis`, queue-service.ts; the interval worker when
    // BullMQ is off) is its one scheduled cadence. A per-user kick beside the
    // repeat made N+1 lease contests per cycle, each a sweep + reconcile read.

    // Trigger embedding for dirty pages; update status when complete
    processDirtyPages(userId).then(async ({ processed, errors }) => {
      if (processed > 0 || errors > 0) {
        logger.info({ userId, processed, errors }, 'Post-sync embedding completed');
      }
      await setSyncStatus(userId, {
        userId,
        status: 'idle',
        lastSynced: new Date(),
      });
    }).catch(async (err) => {
      logger.error({ err, userId }, 'Post-sync embedding failed');
      await setSyncStatus(userId, {
        userId,
        status: 'idle',
        lastSynced: new Date(),
      });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    logger.error({ err, userId }, 'Sync failed');
    await setSyncStatus(userId, { userId, status: 'error', error: message });
    throw err;
  }
}

/**
 * Per-space counters for the `sync.completed` webhook event (#114).
 * Mutated in-place by `syncPage` / `detectDeletedPages` so the totals visible
 * to `emitWebhookEvent` cover every page touched in this sync run for this
 * space.
 */
interface SyncSpaceCounts {
  pagesCreated: number;
  pagesUpdated: number;
  pagesDeleted: number;
  /** Any withheld publication holds this walk's cursor and completion webhook. */
  pagesDeferred?: number;
}

async function syncSpace(
  client: ConfluenceClient,
  userId: string,
  spaceKey: string,
  space: ConfluenceSpace | undefined,
  syncRunStartedAt: Date,
  ancestorCache: AncestorRestrictionCache,
  syncRunId: string,
  changeSet: RestrictionChangeSet = { mode: 'full' },
): Promise<void> {
  const spaceStartedAt = Date.now();
  const counts: SyncSpaceCounts = { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 };

  logger.info({ userId, spaceKey }, 'Syncing space');

  // Upsert shared space metadata (no user_id).
  // #860: do NOT stamp last_synced here — the incremental-vs-full decision
  // below reads it, and stamping NOW() every upsert forces every already-synced
  // space into the incremental branch forever (killing the ≥24h full-sync
  // backstop). Only the end-of-sync UPDATE (~line 438) advances last_synced,
  // and only after a successful run.
  if (space) {
    const homepageId = space.homepage?.id ?? null;
    await query(
      `INSERT INTO spaces (space_key, space_name, homepage_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (space_key)
       DO UPDATE SET space_name = $2, homepage_id = $3`,
      [spaceKey, space.name, homepageId],
    );
  }

  // Check last sync time for incremental sync (global, not per-user)
  const lastSyncResult = await query<{ last_synced: Date }>(
    'SELECT last_synced FROM spaces WHERE space_key = $1',
    [spaceKey],
  );
  const lastSynced = lastSyncResult.rows[0]?.last_synced;

  let pages: ConfluencePage[];
  if (lastSynced && (Date.now() - lastSynced.getTime()) < 24 * 60 * 60 * 1000) {
    // Incremental: only modified pages
    pages = await client.getModifiedPages(lastSynced, spaceKey);
    logger.info({ userId, spaceKey, modified: pages.length }, 'Incremental sync');
  } else {
    // Full sync
    pages = await client.getAllPagesInSpace(spaceKey);
    logger.info({ userId, spaceKey, total: pages.length }, 'Full sync');
  }

  // Track progress
  const total = pages.length;
  // Count pages skipped due to non-fatal per-page fetch/convert failures (#822).
  let pagesFailed = 0;
  for (let i = 0; i < pages.length; i++) {
    await setSyncStatus(userId, {
      userId,
      status: 'syncing',
      progress: { current: i + 1, total, space: spaceKey },
    });

    const page = pages[i]!;
    // Per-page isolation (#822): a page deleted/restricted between the space
    // listing and its individual `getPage` (404/403), or content that makes
    // `confluenceToHtml`/`getPage` throw, must not abort the whole user's sync
    // run. Log, count, and continue so the remaining pages, deletion
    // reconciliation, and the space `last_synced` update still happen. A 404
    // needs no special handling here — `detectDeletedPages` below fetches an
    // authoritative id list and soft-deletes confirmed-gone pages.
    //
    // A revoked PAT (401) or an unconfirmed restrictive observation stops
    // this walk: the live-ID listing cannot recover the missing policy.
    try {
      await syncPage(client, userId, spaceKey, page, syncRunStartedAt, ancestorCache, counts, syncRunId, changeSet);
    } catch (err) {
      if (err instanceof ConfluenceObservationUnconfirmedError || (err instanceof ConfluenceError && err.statusCode === 401)) {
        throw err;
      }
      if (err instanceof FreshPublicationDeferredError) {
        counts.pagesDeferred = (counts.pagesDeferred ?? 0) + 1;
        logger.info(
          { userId, spaceKey, pageId: page.id, reason: err.reason },
          'Confluence page publication deferred',
        );
        continue;
      }
      pagesFailed++;
      logger.warn(
        {
          err,
          userId,
          spaceKey,
          pageId: page.id,
          status: err instanceof ConfluenceError ? err.statusCode : undefined,
        },
        'Page sync failed — skipping page and continuing sync',
      );
    }
  }

  if (pagesFailed > 0) {
    logger.warn({ userId, spaceKey, pagesFailed, total }, 'Space sync completed with per-page failures');
  }

  // During incremental sync, also check for pages with missing attachments
  // that weren't in the modified list. This catches pages whose content
  // was synced previously but attachment downloads failed.
  if (lastSynced && (Date.now() - lastSynced.getTime()) < 24 * 60 * 60 * 1000) {
    await syncMissingAttachments(client, userId, spaceKey, syncRunStartedAt, ancestorCache, counts, syncRunId, changeSet);
  }

  // Reconcile pages deleted in Confluence (#706). Runs on every sync — including
  // incremental — so deletions surface within a normal sync cycle rather than only
  // on the ≥24h full-sync window. `detectDeletedPages` fetches its own authoritative
  // id list from Confluence (the incremental `pages` list only holds *modified*
  // pages, so it can't be used to infer deletions) and confirms each candidate is
  // genuinely gone before soft-deleting, which makes it safe in shared spaces.
  // It also revives soft-deleted rows that are live upstream again (e.g. restored
  // from the Confluence trash — see the revival cross-check, #766 review).
  await detectDeletedPages(client, userId, spaceKey, counts);

  // Purge pages that have been soft-deleted for more than 30 days, re-confirming
  // each is still gone upstream first (purge is irreversible — #766 review).
  await purgeDeletedPages(client, spaceKey);

  // Update space sync timestamp (shared table).
  //
  // #281 first-publication fence: the cursor is shared by every principal
  // syncing this space, and an acknowledged page can be moved into ANY space
  // before its lost acknowledgment is settled. The UPDATE therefore
  // re-checks the global fence in the same statement (not the walker's
  // earlier in-memory view): while any dispatched outbound creation is
  // unbound, or when this run withheld an import, `last_synced` stays where
  // it was so the next cycle re-walks the window. An empty listing seen by
  // a user without access does not advance it either.
  const deferred = counts.pagesDeferred ?? 0;
  const cursor = deferred > 0
    ? { rowCount: 0 }
    : await query(
      `UPDATE spaces SET last_synced = NOW()
        WHERE space_key = $1 AND NOT ${FRESH_PUBLICATION_FENCE_ACTIVE_SQL}`,
      [spaceKey],
    );
  if ((cursor.rowCount ?? 0) === 0) {
    logger.warn(
      { userId, spaceKey, pagesDeferred: deferred, pagesCreated: counts.pagesCreated },
      'Space sync did not complete: Confluence publication deferred, cursor held',
    );
    return;
  }

  // Emit sync.completed webhook for this space (#114). Aggregate counters
  // mean receivers don't need per-page page.created/updated/deleted from
  // sync (those would double-fire alongside this event).
  emitWebhookEvent({
    eventType: 'sync.completed',
    payload: {
      spaceKey,
      pagesCreated: counts.pagesCreated,
      pagesUpdated: counts.pagesUpdated,
      pagesDeleted: counts.pagesDeleted,
      durationMs: Date.now() - spaceStartedAt,
      completedAt: new Date().toISOString(),
    },
  });
}

/**
 * #853: converge the local row for a Confluence page that the per-page fetch
 * reports as no longer live — trashed (200 `status: 'trashed'`) or gone (404).
 * Confluence DC's DELETE trashes rather than purges, so a page can be trashed
 * upstream between the moment a listing captured it as `current` and the moment
 * `syncPage` fetches it (e.g. a user clicks Delete mid-sync). Letting `syncPage`
 * fall through to its upsert would clear `deleted_at` and resurrect the just-
 * deleted article (regression of #766). Instead we soft-delete the local row —
 * the same terminal state `detectDeletedPages` produces — so every list/tree/
 * search query (all filter `deleted_at IS NULL`) hides it and `purgeDeletedPages`
 * converges it. Only a row we have not already soft-deleted is touched, so an
 * in-flight delete-route intent is left exactly as it is.
 */
async function softDeleteVanishedPage(
  confluenceId: string,
  spaceKey: string,
  counts: SyncSpaceCounts,
  reason: string,
): Promise<void> {
  const res = await query<{ id: number }>(
    "UPDATE pages SET deleted_at = NOW() WHERE source = 'confluence' AND confluence_id = $1 AND deleted_at IS NULL RETURNING id",
    [confluenceId],
  );
  if ((res.rowCount ?? 0) > 0) {
    for (const row of res.rows) {
      await tombstoneCollabRoomAfterCommit(row.id);
    }
    counts.pagesDeleted++;
    // Attachment dirs are keyed by confluence_id.
    await cleanPageAttachments(confluenceId);
    await clearPageFailures(confluenceId);
    logger.info(
      { spaceKey, confluenceId, reason },
      'Sync skipped upsert of a non-current Confluence page and soft-deleted the local row (#853)',
    );
  } else {
    logger.debug(
      { spaceKey, confluenceId, reason },
      'Sync skipped upsert of a non-current Confluence page; no live local row to soft-delete (#853)',
    );
  }
}

/** Withhold content: the transaction is still read-only, or its attempted
 * tombstone overwrite can be fully undone while retaining the binding locks. */
const lostBinding = Symbol('lost Confluence binding');

function isClosedRolloutRefusal(err: unknown): boolean {
  return (err instanceof FreshPublicationDeferredError && err.reason === 'ai_policy_enforcement_unavailable')
    || (err instanceof AiPolicyRefusalError && err.body.error === 'ai_policy_enforcement_unavailable');
}

function isRevivalPolicyRefusal(err: unknown): boolean {
  return isAiPolicyRuntimeGuardError(err)
    || isClosedRolloutRefusal(err)
    || err instanceof AiPolicyDeniedError
    || (err instanceof AiPolicyRefusalError && err.body.error === 'ai_policy_denied')
    || (err instanceof PageWriteError && err.reason === 'page_not_found');
}

type ObservationReason = 'rollout' | 'binding_lost';

/** Only guard binding planning and the savepoint that can preserve an
 * observation. A known deferral (e.g. a busy creator parent) stays deferred;
 * an indeterminate plan must not fall through to listing-based revival. */
function confirmPublicationStep<T>(step: Promise<T>, restrictive = true): Promise<T> {
  if (!restrictive) return step;
  return step.catch((err: unknown) => {
    if (err instanceof FreshPublicationDeferredError) throw err;
    throw new ConfluenceObservationUnconfirmedError();
  });
}

/** The scheduled owner already holds the provider pin and the tuple lock.
 * Keep both across rollback of any queue, history, content or policy writes. */
async function protectLiveObservation(
  client: PoolClient, observed: ConflictPolicyInput['observed'],
  row: Pick<ConflictPolicyRow, 'deleted_at' | 'confluence_binding_generation' | 'ai_policy'>, labels: readonly string[],
): Promise<ObservationReason | undefined> {
  if (!observed || row.deleted_at !== null || row.ai_policy === 'none' || policyFromLabels(labels) === 'all') return;
  await confirmPublicationStep(client.query('SAVEPOINT observed_write'));
  return row.confluence_binding_generation === observed.confluence_binding_generation ? 'rollout' : 'binding_lost';
}

async function deferObservedBinding(
  client: PoolClient, confluenceId: string, version: number, labels: readonly string[], userId: string,
  reason: ObservationReason, undoWrite = false,
): Promise<never> {
  try {
    if (undoWrite) await client.query('ROLLBACK TO SAVEPOINT observed_write');
    const observation = { source: 'confluence' as const, sourceScope: 'shared', sourceId: confluenceId,
      observedRevision: String(version), userId, policy: policyFromLabels(labels) };
    // Rollout preserves the pending fold, but a lost binding carries only
    // what this GET actually witnessed. Only the latter can reopen a twin.
    if (reason === 'rollout') observation.policy = await pendingIngestionPolicy(client, observation);
    if (observation.policy !== 'all') await recordDeferredIngestionOnClient(client, observation, reason);
    await client.query('COMMIT');
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new ConfluenceObservationUnconfirmedError();
  }
  throw new FreshPublicationDeferredError(confluenceId, reason === 'rollout' ? 'ai_policy_enforcement_unavailable' : reason);
}

async function planWalkerPublication(client: PoolClient, confluenceId: string, initiallyFresh: boolean) {
  const binding = await discoverPinnedConfluenceChild(client, confluenceId);
  // Unlocked hints, not a grant. Re-read the ordered journal cohort only
  // after its referenced tuples are stable, in a separate RC statement.
  const hints = initiallyFresh && !binding.existing
    ? (await client.query<{ id: number }>(
      `SELECT DISTINCT unnest(page_ids) AS id FROM page_write_intents
       WHERE status='pending' AND kind='pages.create.confluence' AND remote_effect_started_at IS NOT NULL
         AND remote_terminal_result->>'confluenceId'=$1`, [confluenceId],
    )).rows.map((r) => r.id) : [];
  await lockPageLifecycle(client, [...hints, binding.childId]);
  let lockedParentIds: Set<number> | undefined;
  if (initiallyFresh && !binding.existing) {
    // Even an empty plan must reject a late journal naming a parent.
    lockedParentIds = new Set();
    if (hints.length) {
      try {
        const parents = await client.query<{ id: number }>(
          'SELECT id FROM pages WHERE id=ANY($1::int[]) ORDER BY id FOR SHARE NOWAIT', [hints]);
        for (const parent of parents.rows) lockedParentIds.add(parent.id);
      } catch (err) {
        // Bulk revival/soft-delete can visit tuples without lifecycle locks
        // or numeric order. Never wait on one while holding another.
        if (err && typeof err === 'object' && 'code' in err && err.code === '55P03') {
          throw new FreshPublicationDeferredError(confluenceId, 'creator_parent_changed');
        }
        throw err;
      }
    }
  }
  return { binding, lockedParentIds };
}

async function syncPage(
  client: ConfluenceClient,
  userId: string,
  spaceKey: string,
  pageSummary: Pick<ConfluencePage, 'id'>,
  syncRunStartedAt: Date,
  ancestorCache: AncestorRestrictionCache,
  counts: SyncSpaceCounts,
  syncRunId: string,
  changeSet: RestrictionChangeSet = { mode: 'full' },
): Promise<void> {
  // Fetch full page content. A page can be trashed upstream between the moment
  // a listing captured it as `current` and this per-page fetch — e.g. a user
  // clicks Delete in Compendiq while a sync is walking the space (#853,
  // regression of #766). Confluence DC's DELETE trashes rather than purges;
  // depending on the DC version the fetch then answers either 200 with
  // `status: 'trashed'` (some versions still serve trashed content on a direct
  // GET) or 404 (the default status=current filter no longer matches). In BOTH
  // cases the page must NOT be re-materialised — the upsert below clears
  // `deleted_at`, which would resurrect the article the user just deleted. So
  // soft-delete the local row and skip the upsert. Only a definitive 404 is
  // swallowed; any other fetch error (401/403/5xx/network) is a genuine failure
  // and is re-thrown so a transient problem is never mistaken for a deletion.
  // Capture the provider counter before the GET so a concurrent receipt or
  // sync can invalidate this observation, even when healing moves down. The
  // binding generation (ee#354) fences the enqueue to the binding this GET was
  // made for: a move away and back during the GET moves it, an edit does not.
  const existing = await query<{
    id: number;
    source: string;
    version: number;
    remote_version: number | null;
    confluence_binding_generation: string;
    ai_policy: AiPolicy;
  }>(
    `SELECT id, source, version, remote_version,
            confluence_binding_generation::text AS confluence_binding_generation, ai_policy
       FROM pages
      WHERE confluence_id = $1`,
    [pageSummary.id],
  );
  let page: ConfluencePage;
  try {
    page = await client.getPage(pageSummary.id);
  } catch (err) {
    if (err instanceof ConfluenceError && err.statusCode === 404) {
      await softDeleteVanishedPage(pageSummary.id, spaceKey, counts, 'gone (404)');
      return;
    }
    throw err;
  }
  if (page.status === 'trashed') {
    await softDeleteVanishedPage(page.id, spaceKey, counts, 'trashed (200)');
    return;
  }
  const bodyStorage = page.body?.storage?.value ?? '';

  // Resolve previews against cached bytes rather than the attachment name.
  const convertedHtml = confluenceToHtml(bodyStorage, page.id, spaceKey);
  let preview = await materializeDrawioPreviews(convertedHtml, page.id);
  let bodyHtml = preview.html;
  let bodyText = htmlToText(bodyHtml);

  // Extract metadata
  const labels = page.metadata?.labels?.results?.map((l) => l.name) ?? [];
  const parentId = page.ancestors?.length ? page.ancestors[page.ancestors.length - 1]!.id : null;
  const author = page.version?.by?.displayName ?? null;
  const lastModified = page.version?.when ? new Date(page.version.when) : new Date();

  // An old Confluence identifier does not transfer ownership of a local article.
  // Refuse before attachment cleanup/download, snapshots, or any inbound write.
  const observed = existing.rows[0];
  if (observed && observed.source !== 'confluence') return;
  const observedPolicy = observed ? policyFromLabels(labels)
    : await resolveIngestionAiPolicy({ userId, spaceKey, labels });
  // A deferred restriction survives later upstream removal. This transaction
  // commits only the observation, never the refused article snapshot.
  const restrictiveObservation = await observeIngestionAdmission({
    source: 'confluence', sourceScope: 'shared', sourceId: page.id,
    observedRevision: String(page.version.number), userId, policy: observedPolicy,
  }, async (preflight, pendingPolicy) => {
    if (observed) {
      try {
        admitAutomaticIngestionPolicy({ identity: page.id, currentPolicy: observed.ai_policy, candidate: pendingPolicy });
      } catch (err) {
        if (!(err instanceof FreshPublicationDeferredError) || err.reason !== 'ai_policy_enforcement_unavailable') throw err;
        // Only a closed refusal needs proof of the pre-GET binding. The
        // restrictive fold pinned this key before any journal or lifecycle.
        type Binding = { ai_policy: AiPolicy; deleted_at: Date | null };
        let binding: Binding | undefined;
        try {
          await lockPageLifecycle(preflight, [observed.id]);
          const locked = await preflight.query<Binding>(
            `SELECT ai_policy, deleted_at FROM pages WHERE id=$1 AND source='confluence' AND confluence_id=$2
               AND confluence_binding_generation=$3::bigint FOR SHARE`,
            [observed.id, page.id, observed.confluence_binding_generation]);
          binding = locked.rows[0];
        } catch {
          // A failed read is not a missing tuple. Neither recorder is justified.
          throw new ConfluenceObservationUnconfirmedError();
        }
        if (!binding || binding.deleted_at !== null) throw new FreshPublicationDeferredError(page.id, 'binding_lost');
        admitAutomaticIngestionPolicy({ identity: page.id, currentPolicy: binding.ai_policy, candidate: pendingPolicy });
      }
    } else {
      await admitFreshConfluencePublication(preflight, {
        confluenceId: page.id, resolvedPolicy: pendingPolicy, labels,
        snapshot: { spaceKey, parentId, title: page.title, storage: bodyStorage, version: page.version.number },
      });
    }
    return pendingPolicy !== 'all';
  });

  if (observed && (observed.remote_version ?? observed.version) >= page.version.number) {
    // Page content hasn't changed, but check if all expected attachments are cached.
    // Previous syncs may have failed to download some/all attachments (transient errors).
    // Compare expected filenames (from XHTML) against files on disk, per-file.
    const missing = (await getMissingAttachments(page.id, bodyStorage, spaceKey))
      .filter((filename) => !preview.missing.includes(filename));
    const diagramMissing = preview.missing.length > 0 || preview.missingSources.length > 0;

    if (missing.length > 0 || diagramMissing) {
      const redis = getRedisClient();
      // Filter out attachments that have exceeded the failure threshold
      const retriableChecks = await Promise.all(
        missing.map(async (f) => ({
          filename: f,
          count: await getAttachmentFailureCount(redis, page.id, f),
        })),
      );
      const retriable = retriableChecks
        .filter((c) => c.count < MAX_ATTACHMENT_FAILURES)
        .map((c) => c.filename);

      if (retriable.length > 0 || diagramMissing) {
        logger.info({ pageId: page.id, missing: retriable.length, diagramMissing }, 'Page unchanged but some attachments missing — re-syncing');
        const { results: attachments } = await client.getPageAttachments(page.id);
        await syncDrawioAttachments(client, userId, page.id, bodyStorage, attachments);
        await syncImageAttachments(client, userId, page.id, bodyStorage, attachments, spaceKey);
        preview = await materializeDrawioPreviews(convertedHtml, page.id);
        bodyHtml = preview.html;
        bodyText = htmlToText(bodyHtml);

        // Track which are still missing
        const stillMissing = new Set(await getMissingAttachments(page.id, bodyStorage, spaceKey));
        for (const f of retriable) {
          if (stillMissing.has(f)) {
            await recordAttachmentFailure(redis, page.id, f);
            const count = await getAttachmentFailureCount(redis, page.id, f);
            if (count >= MAX_ATTACHMENT_FAILURES) {
              logger.warn(
                { pageId: page.id, filename: f, failures: count },
                'Attachment permanently failed — skipping until TTL expiry',
              );
            }
          }
          // No explicit delete needed: Redis keys expire via TTL
        }
      }
    }

    // Labels and deferred policy intent are independent of body/version drift,
    // so the held-client publisher runs even when attachments and text are
    // current. It runs after the retry above so a newly downloaded draw.io
    // source or preview is published in the same conflict-policy pass; the
    // publisher re-tests the body under its row lock and never overwrites
    // local edits.
    const conflictOutcome = await applyConflictPolicyForExistingPage({
      userId, confluenceId: page.id, confluenceVersion: page.version.number,
      title: page.title, bodyStorage, bodyHtml, bodyText, parentId,
      labels, author, lastModified, syncRunId, counts, observed,
    }, restrictiveObservation);

    // Version-unchanged branch: still re-evaluate restrictions. They can
    // change independently of page content (an admin adds/removes a user
    // from the read list without editing the page). Safe/cheap because
    // `syncPageRestrictions` short-circuits on the feature flag.
    await syncPageRestrictions(client, page, syncRunStartedAt, ancestorCache, changeSet);
    // #2091: a held overwrite still published the policy and restrictions
    // above; only now does the page count as failed.
    if (conflictOutcome?.refused) throw conflictOutcome.refused;
    return;
  }

  // #1772: an existing row behind the upstream version is decided under the
  // sync-conflict policy BEFORE its attachment cache is cleaned or anything is
  // downloaded. A kept or queued local edit ends the inbound work here.
  let versionJumpDecision: AppliedConflictDecision | null = null;
  if (existing.rows.length > 0) {
    const gate = await gateVersionJumpByConflictPolicy({
      userId, title: page.title, confluenceId: page.id, confluenceVersion: page.version.number,
      bodyStorage, bodyHtml, bodyText, labels, syncRunId, observed,
    });
    if (gate.kind === 'held') {
      await syncPageRestrictions(client, page, syncRunStartedAt, ancestorCache, changeSet);
      return;
    }
    versionJumpDecision = gate.decision;
  }
  const overwritesLocalEdit = versionJumpDecision?.kind === 'apply_incoming' && versionJumpDecision.hasLocalEdits;

  // Clear stale attachment cache when an existing page has a new version,
  // so updated diagrams/images are re-downloaded rather than served from cache.
  if (existing.rows.length > 0) {
    // Selective (#1773): what the incoming body references goes, so it is
    // fetched fresh, and so does what nothing references; a file only the
    // draft, the local body or the version history still names stays.
    await pruneVersionJumpAttachmentCache({
      pageId: existing.rows[0]!.id,
      attachmentKey: page.id,
      incomingStorage: bodyStorage,
      spaceKey,
    });
    // Reset failure tracking — new version may have fixed broken attachments
    await clearPageFailures(page.id);
  }

  // Fetch attachments once and sync after version guard to avoid API calls for unchanged pages
  const { results: attachments } = await client.getPageAttachments(page.id);
  await syncDrawioAttachments(client, userId, page.id, bodyStorage, attachments);
  await syncImageAttachments(client, userId, page.id, bodyStorage, attachments, spaceKey);
  preview = await materializeDrawioPreviews(convertedHtml, page.id);
  bodyHtml = preview.html;
  bodyText = htmlToText(bodyHtml);

  // A successful content update restores pages previously soft-deleted upstream.
  const wasFreshCreate = existing.rows.length === 0;
  // SPEC-WORK-002: a fresh row takes the stricter of the creation-default
  // hook and the incoming labels; an existing row only ever tightens (the
  // existing-row branch consults labels and never relaxes).
  const ingestionPolicy = await resolveIngestionAiPolicy({ userId, spaceKey, labels });
  // #281 first-publication fence. Decided on the SAME transaction as the
  // publication statement and AFTER the upstream snapshot: an outbound
  // create whose remote phase has started is durable before its HTTP call,
  // so any page this snapshot can contain is already visible as dispatched.
  // Unbound → defer (global, every space); bound to this exact id → seed no
  // looser than the creator's durable statement with its canonical labels.
  // An existing row never borrows a journal's creation authority.
  let creationPolicy = ingestionPolicy;
  let seededLabels = labels;
  let admittedCurrentPolicy: AiPolicy | null = null;
  let automaticFreshPublication = false;
  let snapshotPreserved = false;
  let movedSinceDecision: { lockedVersion: number } | null = null;
  // The existing row this transaction publishes the incoming body onto (#2034).
  let publishedExistingPageId: number | null = null;
  let tombstoneWrite = false;
  let liveRefusal: ObservationReason | undefined;
  const txClient = await getPool().connect();
  type UpsertRow = { id: number; ai_policy: string };
  let upsert: { rowCount: number | null; rows: UpsertRow[] };
  try {
    await txClient.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    // First lock, before even the binding lookup: publication can purge (#2153).
    await lockDerivedAiPurgeGuard(txClient);
    const { binding, lockedParentIds } = await confirmPublicationStep(
      planWalkerPublication(txClient, page.id, !observed), restrictiveObservation,
    );
    await lockAiPolicyForPages(txClient, [binding.childId]);
    {
      const current = await txClient.query<{
        id: number; source: string; deleted_at: Date | null;
        ai_policy: AiPolicy; version: number; remote_version: number | null; baseline_id: string | null;
        local_modified_at: Date | null;
        confluence_binding_generation: string;
        title: string; body_html: string | null; body_text: string | null;
      }>(
        `SELECT id, source, deleted_at, ai_policy, version, remote_version, baseline_id, local_modified_at, title, body_html, body_text,
                confluence_binding_generation::text
           FROM pages WHERE confluence_id = $1 AND id = $2 FOR UPDATE`,
        [page.id, binding.childId],
      );
      // #1772: a writer that committed after the policy decision (e.g. a local
      // save while attachments downloaded) moved a version counter or the local edit marker,
      // or the row is gone. This run never decided on that state, so it writes
      // no content; the next walk decides on it. The AI policy this walk
      // observed is still published (tighten-only), as on every other exit, so
      // a restrictive label removed upstream before that walk is not lost.
      const locked = current.rows[0];
      const decided = versionJumpDecision?.row;
      if ((binding.existing && !locked) || (locked && locked.source !== 'confluence')
        || (observed && observed.id !== locked?.id)) throw lostBinding;
      if (locked && locked.deleted_at !== null && observed
        && locked.confluence_binding_generation !== observed.confluence_binding_generation) throw lostBinding;
      if (locked) liveRefusal = await protectLiveObservation(txClient, observed, locked, labels);
      const pending = locked && await pendingConfluencePublication(txClient, locked.id);
      if (locked && (locked.baseline_id || pending || !observed || (decided && (
        locked.version !== decided.version || locked.remote_version !== decided.remote_version
        || (locked.local_modified_at?.getTime() ?? null) !== (decided.local_modified_at?.getTime() ?? null)
      )))) {
        if (locked.deleted_at !== null) throw lostBinding;
        movedSinceDecision = { lockedVersion: locked.version };
        if (locked.baseline_id && !pending && locked.id === decided?.id
          && locked.remote_version === decided.remote_version) {
          await recordConfluenceVersionObservation(txClient, locked.id, page.version.number);
        }
        await publishIngestionPolicyOnClient(txClient, {
          source: 'confluence', sourceScope: 'shared', sourceId: page.id, pageId: locked.id, userId,
          candidate: admitAutomaticIngestionPolicy({
            identity: page.id, currentPolicy: locked.ai_policy, candidate: policyFromLabels(labels),
          }),
        });
      } else if (locked) {
        publishedExistingPageId = locked.id;
        if (locked.deleted_at !== null) {
          tombstoneWrite = true;
          await txClient.query('SAVEPOINT observed_write');
        }
        if (overwritesLocalEdit) {
          try {
            await snapshotLocalVersionBeforeOverwrite(txClient, locked, 'local');
            snapshotPreserved = true;
          } catch (err) {
            if (tombstoneWrite && err instanceof PageWriteError && err.reason === 'local_edit_snapshot_conflict') throw lostBinding;
            logger.warn(
              { err, pageId: page.id, localVersion: locked.version,
                reason: err instanceof PageWriteError ? err.reason : 'local_edit_snapshot_failed' },
              'Version-jump overwrite refused because the local edit could not be saved to history',
            );
            throw err;
          }
        } else if (versionJumpDecision) {
          snapshotPreserved = await saveVersionSnapshotByPageId(
            locked.id, locked.version, locked.title, locked.body_html, locked.body_text,
            livePageVersion(locked).source, txClient,
          );
        }
        admittedCurrentPolicy = locked.ai_policy;
        creationPolicy = admitAutomaticIngestionPolicy({
          identity: page.id, currentPolicy: locked.ai_policy, candidate: policyFromLabels(labels),
        });
        seededLabels = applyCanonicalAiPolicyLabel(labels, creationPolicy);
      } else {
        const admitted = await admitFreshConfluencePublication(txClient, {
          confluenceId: page.id, resolvedPolicy: ingestionPolicy, labels, lockedParentIds,
          snapshot: { spaceKey, parentId, title: page.title, storage: bodyStorage, version: page.version.number },
        });
        creationPolicy = admitted.policy;
        seededLabels = admitted.labels;
        // A validated creator journal has its own recovery authority. Ordinary
        // ingestion must instead start neutral and use the shared publisher,
        // including any durable observations left by an earlier closed rollout.
        // Admission above validated the exact remote snapshot, actor and
        // referenced parent revisions/authority. Finish each acknowledged
        // command through the same publisher as journal recovery: it inserts
        // neutral, then atomically applies policy, revision, purge and evidence.
        // Never attribute the creator's command to the unrelated sync walker.
        for (const intent of admitted.creators) {
          const { publishCreatedConfluencePage } = await import('./ordinary-page-write-reconciler.js');
          const published = await publishCreatedConfluencePage(txClient, {
            confluenceId: page.id, spaceKey, parentConfluenceId: parentId,
            title: page.title, storage: bodyStorage, version: page.version.number,
            actorId: intent.actor_id, recoveryIntentId: intent.id,
            ...initialPolicyFromEffect(intent.effect),
          }, binding);
          // Later members see the first member's exact row, not a fresh slot.
          binding.existing = true;
          admittedCurrentPolicy = published.aiPolicy;
        }
        automaticFreshPublication = admitted.creators.length === 0;
      }
    }
    if (movedSinceDecision) {
      // No content write; COMMIT keeps only the AI-policy publication above.
      await txClient.query('COMMIT').catch(rethrowWithoutRowContent);
      upsert = { rowCount: 0, rows: [] };
    } else {
      const values = [binding.childId, page.id, page.title, bodyStorage, bodyHtml, bodyText,
        page.version.number, parentId, automaticFreshPublication ? applyCanonicalAiPolicyLabel(seededLabels, 'all') : seededLabels,
        author, lastModified];
      // Both dirty flags follow the body; `none` stays parked. Only the exact
      // locked row may be restored or overwritten. A fresh insert never
      // adopts a conflict as an existing row.
      upsert = automaticFreshPublication
        ? await txClient.query<UpsertRow>(
          `INSERT INTO pages
             (id, confluence_id, title, body_storage, body_html, body_text, version, remote_version,
              parent_id, labels, author, last_modified_at, space_key, embedding_dirty, image_analysis_dirty, summary_status, ai_policy)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10,$11,$12,TRUE,TRUE,'pending','all')
           ON CONFLICT (confluence_id) WHERE confluence_id IS NOT NULL DO NOTHING
           RETURNING id, ai_policy`, [...values, spaceKey])
        : await txClient.query<UpsertRow>(
          `UPDATE pages SET title = $3, body_storage = $4, body_html = $5, body_text = $6,
             version = GREATEST(version + $13::integer, $7), remote_version = $7,
             parent_id = $8, labels = ai_policy_apply_label($9, ai_policy),
             author = $10, last_modified_at = $11, last_synced = NOW(),
             embedding_dirty = TRUE, image_analysis_dirty = TRUE,
             summary_status = CASE WHEN ai_policy = 'none' THEN summary_status ELSE 'pending' END,
             local_modified_at = NULL, local_modified_by = NULL, deleted_at = NULL
           WHERE id = $1 AND confluence_id = $2 AND source = 'confluence' AND ai_policy = $12
           RETURNING id, ai_policy`, [...values, admittedCurrentPolicy, Number(snapshotPreserved)]);
      if ((upsert.rowCount ?? 0) === 0) {
        throw new FreshPublicationDeferredError(page.id, 'unbound_create');
      }
      // #2034 (amendment A8): the accepted publication onto an existing row
      // ends that page's collaborative lineage in this transaction, under the
      // lifecycle lock taken above, whether or not a room is live. From this
      // COMMIT a room of the previous generation updates no row and so cannot
      // write `body_html` over the published version. Keyed on the decision
      // above and the exact row the statement updated (that row was locked
      // before the statement, so its id in the result means it was updated); a
      // fresh create and the creator-journal branch have no previous generation.
      if (!upsert.rows.some((row) => row.id === publishedExistingPageId)) {
        publishedExistingPageId = null;
      }
      if (publishedExistingPageId !== null) {
        await invalidateCollabDocAfterBodyWrite(publishedExistingPageId, txClient);
      }
      if (automaticFreshPublication || admittedCurrentPolicy !== null) {
        for (const inserted of upsert.rows) {
          const published = await publishIngestionPolicyOnClient(txClient, {
            source: 'confluence', sourceScope: 'shared', sourceId: page.id,
            pageId: inserted.id, userId, candidate: creationPolicy,
          });
          inserted.ai_policy = published.policy;
        }
      }
      const restricted = upsert.rows.filter((row) => row.ai_policy === 'none').map((row) => row.id);
      if (restricted.length) await purgeDerivedAiState(txClient, restricted);
      await txClient.query('COMMIT').catch(rethrowWithoutRowContent);
    }
  } catch (err) {
    if (err === lostBinding || (tombstoneWrite && isRevivalPolicyRefusal(err))) {
      return await deferObservedBinding(txClient, page.id, page.version.number, labels, userId, 'binding_lost', tombstoneWrite);
    }
    if (liveRefusal && isClosedRolloutRefusal(err)) {
      return await deferObservedBinding(txClient, page.id, page.version.number, labels, userId, liveRefusal, true);
    }
    await txClient.query('ROLLBACK').catch(() => undefined);
    if (tombstoneWrite) throw new ConfluenceObservationUnconfirmedError();
    // #1881 N24: the migration-151 guard refused the restriction because a
    // pre-#1881 writer is still active. That is a refused tightening, not a
    // page failure: the snapshot is withheld and re-walked once that runtime
    // is fenced, exactly like a closed rollout defers it.
    if (isAiPolicyRuntimeGuardError(err)) {
      throw new FreshPublicationDeferredError(page.id, 'ai_policy_enforcement_unavailable');
    }
    throw err;
  } finally {
    txClient.release();
  }
  if (movedSinceDecision) {
    logger.info(
      { pageId: page.id, decidedVersion: versionJumpDecision?.row.version, lockedVersion: movedSinceDecision.lockedVersion },
      'Version-jump write skipped: the row changed after its conflict-policy decision (#1772)',
    );
    await syncPageRestrictions(client, page, syncRunStartedAt, ancestorCache, changeSet);
    return;
  }
  if ((upsert.rowCount ?? 0) === 0) return;
  if (wasFreshCreate) {
    counts.pagesCreated++;
  } else {
    counts.pagesUpdated++;
    // #1772: SYNC_OVERWROTE_LOCAL_EDITS iff this upsert replaced a local edit
    // the policy let the incoming version win over.
    if (versionJumpDecision) {
      await recordConflictPolicyAudit(versionJumpDecision, { confluenceId: page.id, syncRunId, actorUserId: null });
    }
  }
  // The lineage ended with the publication's COMMIT. This only prompts rooms of
  // the previous generation to retire now rather than at their next boundary.
  if (publishedExistingPageId !== null) await hintCollabDocRetired(publishedExistingPageId);

  // Sync Confluence view restrictions → access_control_entries. Runs after
  // the page upsert so `pages.id` is guaranteed to exist (the ACE foreign
  // key on `resource_id` points at that SERIAL). No-op when the
  // `RAG_PERMISSION_ENFORCEMENT` feature flag is off.
  await syncPageRestrictions(client, page, syncRunStartedAt, ancestorCache, changeSet);
}

// ─────────────────────────────────────────────────────────────────────────
//  Conflict-detection branch (Compendiq/compendiq-ee#118)
// ─────────────────────────────────────────────────────────────────────────

/** What the conflict-policy decision needs from one inbound Confluence page. */
export interface ConflictPolicyInput {
  confluenceId: string;
  /** Incoming Confluence version (`page.version.number`) — recorded on
   *  the queued pending-version row so the resolution UI knows which
   *  upstream version the stashed content reflects. */
  confluenceVersion: number;
  title: string;
  bodyStorage: string;
  bodyHtml: string;
  bodyText: string;
  /** Upstream label names; only their AI-policy reading is admitted here. */
  labels: string[];
  /** Stamped on a queued `pending_sync_versions` row and in the audit metadata. */
  syncRunId: string;
  /** Provider counter and binding generation (canonical text of the BIGINT)
   *  read before the fetch by the scheduled walk. */
  observed?: { id: number; remote_version: number | null; confluence_binding_generation: string };
}

/** The target row as read under `FOR UPDATE`, before any write by this transaction. */
export interface ConflictPolicyRow {
  id: number;
  version: number;
  remote_version: number | null;
  baseline_id: string | null;
  deleted_at: Date | null;
  title: string;
  body_html: string;
  body_text: string;
  local_modified_at: Date | null;
  last_synced: Date | null;
  ai_policy: AiPolicy;
  /** `pages.confluence_binding_generation` as canonical text (lossless BIGINT). */
  confluence_binding_generation: string;
}

export type ConflictPolicyOutcome =
  | 'unchanged'
  | 'live_collab_hold'
  | 'frozen_hold'
  | 'stale_observation'
  | 'queued_for_review'
  | 'kept_local'
  | 'apply_incoming';

export type ConflictPolicyDecision =
  | { kind: 'missing' }
  | {
    kind: ConflictPolicyOutcome;
    row: ConflictPolicyRow;
    /** The `getSyncConflictPolicy()` value this decision used. */
    policy: SyncConflictPolicy;
    /** `local_modified_at > last_synced`, both non-null. */
    hasLocalEdits: boolean;
    admittedPolicy: AiPolicy;
    admittedLabels: string[];
  };

interface ApplyConflictPolicyArgs extends ConflictPolicyInput {
  /** Required for any policy move; legacy internal neutral saves remain inert. */
  userId?: string;
  parentId: string | null;
  author: string | null;
  lastModified: Date;
  counts: SyncSpaceCounts;
}

/** Record a provider observation without rewriting body, title or edit markers.
 * The caller holds the page row lock. Frozen rows can heal only at or below
 * their local version because raising it would change the protected revision.
 */
export async function recordConfluenceVersionObservation(
  client: PoolClient,
  pageId: number,
  version: number,
): Promise<void> {
  await client.query(
    `UPDATE pages
        SET remote_version = $2, version = GREATEST(version, $2)
      WHERE id = $1 AND source = 'confluence'
        AND (baseline_id IS NULL OR $2 <= version)
        AND (remote_version IS DISTINCT FROM $2 OR version < $2)`,
    [pageId, version],
  );
}

// During an outbound PUT, the ordinary/conditional reconciler owns the
// provider counter. A walk that sees its still-unsettled receipt must defer.
async function pendingConfluencePublication(client: PoolClient, pageId: number): Promise<string | null> {
  const result = await client.query<{ id: string }>(
    `SELECT id FROM page_write_intents
      WHERE status = 'pending' AND page_ids @> ARRAY[$1]::integer[]
        AND kind = ANY($2::text[])
      LIMIT 1`,
    [pageId, CONFLUENCE_CONTENT_PUBLICATION_KINDS],
  );
  const intentId = result.rows[0]?.id ?? null;
  if (intentId !== null) {
    logger.info({ pageId, intentId }, 'Scheduled Confluence sync deferred while publication is pending');
  }
  return intentId;
}

/**
 * Each observation stacks a snapshot until an administrator resolves the
 * conflict. The row records the locked page's binding generation (ee#354), so a
 * resolver can tell whether the page is still bound as it was when queued.
 */
async function queueIncomingVersionOnClient(
  client: PoolClient,
  row: Pick<ConflictPolicyRow, 'id' | 'confluence_binding_generation'>,
  input: ConflictPolicyInput,
): Promise<void> {
  await client.query(
    `INSERT INTO pending_sync_versions
       (page_id, confluence_version, title, body_storage, body_html, body_text, sync_run_id, binding_generation)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint)`,
    [
      row.id, input.confluenceVersion, input.title, input.bodyStorage, input.bodyHtml, input.bodyText,
      input.syncRunId, row.confluence_binding_generation,
    ],
  );
  await client.query(
    `UPDATE pages SET conflict_pending = TRUE, conflict_detected_at = NOW() WHERE id = $1`,
    [row.id],
  );
}

/**
 * Decide how the active sync-conflict policy treats one inbound Confluence
 * body for an existing page, on the CALLER's open transaction
 * (Compendiq/compendiq-ee#118).
 *
 * The caller owns the connection and BEGIN / COMMIT / ROLLBACK. The AI-policy
 * and lifecycle locks and the `SELECT … FOR UPDATE` below run on that same client and are
 * held until the caller's COMMIT. That closes the lost-update race the EE
 * #118 reviewer flagged: two concurrent writers on the same page would
 * otherwise both read the same `local_modified_at` snapshot, both decide
 * (independently) to overwrite the local row, and the second commit silently
 * clobbers the first (or vice-versa). With `FOR UPDATE`, the second caller
 * blocks until the first commits and then sees the post-write state — its
 * conflict check now reflects the resolved row and either short-circuits
 * ('unchanged') or queues a fresh pending_sync_versions row reflecting the
 * new truth. A caller that already holds both locks re-acquires them at no
 * cost; outside a transaction they would be dropped at once.
 *
 * Outcomes, first match wins:
 *   - 'missing': no `source = 'confluence'` row any more.
 *   - 'stale_observation': the provider counter or the binding generation
 *     changed after the fetch began, or a pending Confluence publication owns
 *     the counter. Nothing is queued and no flag is set.
 *   - 'frozen_hold': only an observation at or below the local number can land.
 *   - 'unchanged': the stored body already equals the incoming one.
 *   - 'live_collab_hold': a live collab room and the remote version did not
 *     move (snapshot-HTML drift is a false conflict).
 *   - 'queued_for_review': 'manual-review' with `local_modified_at >
 *     last_synced`. Inserts the full incoming Confluence content into
 *     `pending_sync_versions`, flips `pages.conflict_pending = TRUE` and
 *     stamps `pages.conflict_detected_at = NOW()` — the only writes made
 *     here. The live row stays unchanged.
 *   - 'kept_local': 'compendiq-wins' with local edits; the live row stays.
 *   - 'apply_incoming': 'confluence-wins' (default), or a non-default policy
 *     with no local edits — there's nothing local to preserve, so the
 *     incoming change should land and the queue isn't padded with
 *     non-conflicts.
 *
 * Never writes the body, publishes the AI policy or audits. For every outcome
 * but 'missing' the caller publishes the policy once on the same transaction;
 * on 'apply_incoming' it writes the incoming content itself; after COMMIT it
 * calls `recordConflictPolicyAudit`. When it replaced the body it also deletes
 * the page's collaborative row before that COMMIT and sends
 * `hintCollabDocRetired` after it (#2034).
 *
 * Test coverage lives in `sync-service-conflicts.integration.test.ts`.
 */
export async function decideConflictPolicyOnClient(
  client: PoolClient,
  input: ConflictPolicyInput,
  onLocked?: (row: ConflictPolicyRow) => Promise<void>,
): Promise<ConflictPolicyDecision> {
  const policy = getSyncConflictPolicy();

  const target = await client.query<{ id: number }>(
    `SELECT id FROM pages WHERE confluence_id = $1 AND source = 'confluence'`, [input.confluenceId],
  );
  if (!target.rows[0]) return { kind: 'missing' };
  if (input.observed && input.observed.id !== target.rows[0].id) return { kind: 'missing' };
  await lockPageLifecycle(client, target.rows.map((page) => page.id));
  await lockAiPolicyForPages(client, target.rows.map((page) => page.id));

  // Re-read the row inside the lock. The outer SELECT (in `syncPage`)
  // was unlocked because we couldn't know yet whether to take the lock
  // — taking it on every page would serialise the entire sync against
  // every other write to `pages` (editor saves, AI write-backs).
  // Locking only when we've established htmlChanged keeps the lock
  // window tight: we hold it for one SELECT + one UPDATE / INSERT.
  const locked = await client.query<ConflictPolicyRow>(
    `SELECT id, version, remote_version, baseline_id, deleted_at, title, body_html, body_text, local_modified_at, last_synced, ai_policy,
            confluence_binding_generation::text AS confluence_binding_generation
       FROM pages
      WHERE confluence_id = $1 AND id = $2 AND source = 'confluence'
      FOR UPDATE`,
    [input.confluenceId, target.rows[0].id],
  );

  const row = locked.rows[0];
  // Page disappeared between the outer SELECT and the lock acquisition
  // (e.g. a concurrent DELETE or hard purge), or another row took the
  // Confluence id meanwhile. Only a later walk may use the new binding.
  if (!row) return { kind: 'missing' };
  if (onLocked) await onLocked(row);

  let admittedPolicy: AiPolicy;
  try {
    admittedPolicy = admitAutomaticIngestionPolicy({
      identity: input.confluenceId, currentPolicy: row.ai_policy, candidate: policyFromLabels(input.labels),
    });
  } catch (err) {
    // The cached preflight could admit a stricter old policy. A later
    // refusal cannot treat a hidden or rebound row as a stable live target.
    if (err instanceof FreshPublicationDeferredError && input.observed
      && (row.deleted_at !== null || row.confluence_binding_generation !== input.observed.confluence_binding_generation)) {
      return { kind: 'missing' };
    }
    throw err;
  }
  const admittedLabels = applyCanonicalAiPolicyLabel(input.labels, admittedPolicy);
  const hasLocalEdits =
    row.local_modified_at !== null
    && row.last_synced !== null
    && row.local_modified_at.getTime() > row.last_synced.getTime();
  const decided = (kind: ConflictPolicyOutcome): ConflictPolicyDecision => ({
    kind, row, policy, hasLocalEdits, admittedPolicy, admittedLabels,
  });

  // Before both queue-producing branches (the body branch below and the
  // version-jump title-only branch, which acts only on this function's
  // 'unchanged'). Generations compare as canonical BIGINT text.
  if (input.observed && (
    row.remote_version !== input.observed.remote_version
    || row.confluence_binding_generation !== input.observed.confluence_binding_generation
  )) return decided('stale_observation');
  if (await pendingConfluencePublication(client, row.id)) return decided('stale_observation');
  if (row.baseline_id != null) return decided('frozen_hold');

  // Re-test htmlChanged inside the lock. A concurrent syncPage on the
  // same page may have already applied the incoming version; in that
  // case our outer-SELECT snapshot is stale and the work is done.
  if (row.body_html === input.bodyHtml && row.body_text === input.bodyText) {
    return decided('unchanged');
  }

  // Live collab: snapshot HTML is not byte-identical to the last Confluence
  // conversion, so htmlChanged is a false conflict unless the remote version
  // actually moved. Skip confluence-wins overwrite of the CRDT session.
  if (await isLiveCollabRoom(row.id) && input.confluenceVersion <= (row.remote_version ?? row.version)) {
    return decided('live_collab_hold');
  }

  // Three-way branch on policy.
  if (policy === 'manual-review' && hasLocalEdits) {
    if (row.deleted_at !== null) return { kind: 'missing' };
    await queueIncomingVersionOnClient(client, row, input);
    return decided('queued_for_review');
  }

  // Keep the local row, do NOT apply the incoming Confluence content.
  // Content conflict preference is not permission to ignore AI policy:
  // the caller still publishes it.
  if (policy === 'compendiq-wins' && hasLocalEdits) return decided('kept_local');

  return decided('apply_incoming');
}

/**
 * Audit a committed `decideConflictPolicyOnClient` outcome. Call it only after
 * the outcome's writes committed. logAuditEvent never throws and writes on its
 * own connection, so the row is independent of any later step. No event for
 * routine inbound sync (no local edits): it would be log-noise.
 */
export async function recordConflictPolicyAudit(
  decision: ConflictPolicyDecision,
  context: { confluenceId: string; syncRunId: string; actorUserId: string | null },
): Promise<void> {
  if (decision.kind === 'queued_for_review' || decision.kind === 'kept_local') {
    await logAuditEvent(
      context.actorUserId,
      'SYNC_CONFLICT_DETECTED',
      'page',
      String(decision.row.id),
      {
        confluence_id: context.confluenceId,
        policy: decision.policy,
        resolution: decision.kind,
        sync_run_id: context.syncRunId,
      },
    );
    return;
  }
  if (decision.kind === 'apply_incoming' && decision.hasLocalEdits) {
    await logAuditEvent(
      context.actorUserId,
      'SYNC_OVERWROTE_LOCAL_EDITS',
      'page',
      String(decision.row.id),
      {
        confluence_id: context.confluenceId,
        policy: decision.policy,
        local_modified_at: decision.row.local_modified_at?.toISOString() ?? null,
        last_synced: decision.row.last_synced?.toISOString() ?? null,
        sync_run_id: context.syncRunId,
      },
    );
  }
}

/**
 * The scheduled sync's conflict-policy caller (`syncPage`, version-unchanged
 * branch): runs `decideConflictPolicyOnClient` in its own transaction and
 * applies the incoming content when the decision lets it land.
 *
 * Three policy branches:
 *   - 'confluence-wins' (default): apply the incoming Confluence content
 *     to the live row, exactly as before #118. If `local_modified_at >
 *     last_synced` we additionally emit `SYNC_OVERWROTE_LOCAL_EDITS` so
 *     the audit trail records that we discarded an unpublished local
 *     edit. No event when there were no local edits — that path is
 *     simply "routine inbound sync."
 *   - 'compendiq-wins': skip the inbound write, leaving the local row
 *     intact, and emit `SYNC_CONFLICT_DETECTED` with
 *     `{ resolution: 'kept_local' }`. Without local edits it falls through
 *     to confluence-wins behaviour.
 *   - 'manual-review': the decision queues the incoming version and we
 *     emit `SYNC_CONFLICT_DETECTED`; the live row stays unchanged. Without
 *     local edits it falls through to confluence-wins as well.
 *
 * #2091: an overwrite of a local edit first saves it to Local history (the
 * helper the version jump and Re-sync use) and moves `version` on by one.
 * When that copy cannot be stored the page is held like `kept_local` (content,
 * title, version and markers untouched; observation and tighten-only AI policy
 * still commit) and `refused` carries a content-free error for the caller to
 * throw once restriction sync has run.
 */
async function applyConflictPolicyForExistingPage(
  args: ApplyConflictPolicyArgs,
  restrictiveObservation = policyFromLabels(args.labels) !== 'all',
): Promise<{ refused: PageWriteError } | undefined> {
  const pool = getPool();
  const conn = await pool.connect();
  let tombstoneWrite = false;
  let liveRefusal: ObservationReason | undefined;
  try {
    await conn.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    // Every outcome but 'missing' publishes the AI policy, which can purge;
    // the `page_embeddings` guard is this transaction's first lock (#2153).
    await lockDerivedAiPurgeGuard(conn);
    await confirmPublicationStep(pinConfluenceBinding(conn, args.confluenceId), restrictiveObservation);

    const decision = await decideConflictPolicyOnClient(conn, args, async row => {
      liveRefusal = await protectLiveObservation(conn, args.observed, row, args.labels);
    });
    if (decision.kind === 'missing') throw lostBinding;

    const { row, admittedPolicy, admittedLabels } = decision;
    const auditContext = { confluenceId: args.confluenceId, syncRunId: args.syncRunId, actorUserId: null };

    if (decision.kind !== 'apply_incoming') {
      // A content overwrite may revive this exact row; a policy-only visit
      // cannot. Keep this observation without changing the tombstone.
      if (row.deleted_at !== null) throw lostBinding;
      if (decision.kind !== 'stale_observation') {
        await recordConfluenceVersionObservation(conn, row.id, args.confluenceVersion);
      }
      // The live row keeps its content; the AI policy is still published.
      await publishIngestionPolicyOnClient(conn, {
        source: 'confluence', sourceScope: 'shared', sourceId: args.confluenceId,
        pageId: row.id, userId: args.userId ?? '', candidate: admittedPolicy,
      });
      await conn.query('COMMIT');

      // Awaited OUTSIDE the transaction: the audit row hits the audit_log on
      // its own connection, independent of our commit/abort — the conflict
      // was detected, full stop, regardless of any later step.
      await recordConflictPolicyAudit(decision, auditContext);
      return undefined;
    }

    if (row.deleted_at !== null) {
      tombstoneWrite = true;
      await conn.query('SAVEPOINT observed_write');
    }
    const overwritesLocalEdit = decision.hasLocalEdits;
    if (overwritesLocalEdit) {
      // Taken after the decision's lifecycle, AI-policy and row locks, so a
      // rollback undoes only the snapshot, never the policy decision.
      await conn.query('SAVEPOINT local_edit_snapshot');
      try {
        await snapshotLocalVersionBeforeOverwrite(conn, row, 'local');
      } catch (err) {
        await conn.query('ROLLBACK TO SAVEPOINT local_edit_snapshot');
        if (tombstoneWrite) throw lostBinding;
        // Held like kept_local: content stays, observation and policy still land.
        await recordConfluenceVersionObservation(conn, row.id, args.confluenceVersion);
        await publishIngestionPolicyOnClient(conn, {
          source: 'confluence', sourceScope: 'shared', sourceId: args.confluenceId,
          pageId: row.id, userId: args.userId ?? '', candidate: admittedPolicy,
        });
        await conn.query('COMMIT');
        // Fixed classification only: a PostgreSQL error's DETAIL can quote the row.
        const reason = err instanceof PageWriteError ? err.reason : 'local_edit_snapshot_failed';
        const sqlState = typeof (err as { code?: unknown } | null)?.code === 'string'
          && /^[0-9A-Z]{5}$/.test((err as { code: string }).code) ? (err as { code: string }).code : undefined;
        logger.warn(
          { pageId: args.confluenceId, localVersion: row.version, reason, sqlState },
          'Version-unchanged overwrite refused because the local edit could not be saved to history',
        );
        return {
          refused: new PageWriteError(
            409, reason,
            `The local edit of version ${row.version} could not be saved to the page's version history, so the Confluence overwrite was held`,
          ),
        };
      }
    }

    // Default (confluence-wins, OR a non-default policy with no local
    // edits to preserve). Apply the incoming Confluence content, then
    // emit `SYNC_OVERWROTE_LOCAL_EDITS` only when we actually overwrote
    // a local edit — the no-local-edits path is routine sync, not a
    // conflict, and would be log-noise if every inbound update audited.
    await conn.query(
      `UPDATE pages
       SET title = $2,
           body_storage = $3,
           body_html = $4,
           body_text = $5,
           parent_id = $6,
           labels = $7,
           author = $8,
           last_modified_at = $9,
           remote_version = $10,
           -- +1 only when the local edit was just saved as history (#2091): the
           -- live identity moves off local:<version> so that copy stays
           -- non-current and a stale editor is refused by version.
           version = GREATEST(version + $11::integer, $10),
           last_synced = NOW(),
           -- Gate on BOTH text and html drift (#1265): the embedding input
           -- is Markdown derived from body_html now, so html-only changes
           -- (heading levels, links, task state, converter upgrades) must
           -- re-embed even when the flattened body_text is identical.
           embedding_dirty = CASE
             WHEN body_text IS DISTINCT FROM $5
               OR body_html IS DISTINCT FROM $4 THEN TRUE
             ELSE embedding_dirty
           END,
           -- ADR-027 D4 — gated on the HTML alone, because that is where the
           -- img src attributes live. A body_text-only change (whitespace the
           -- flattener treats differently) cannot move an image, and dirtying
           -- on it would re-scan pages whose pictures are provably identical.
           image_analysis_dirty = CASE
             WHEN body_html IS DISTINCT FROM $4 THEN TRUE
             ELSE image_analysis_dirty
           END,
           summary_status = CASE
             WHEN body_text IS DISTINCT FROM $5
               OR body_html IS DISTINCT FROM $4 THEN 'pending'
             ELSE summary_status
           END,
           -- Clear local-edit markers (#305): the page is now back in
           -- sync with the upstream Confluence version. The BEFORE
           -- UPDATE trigger on pages only stamps when the caller leaves
           -- local_modified_by non-null or local_modified_at unchanged;
           -- setting both to NULL here suppresses the stamp.
           local_modified_at = NULL,
           local_modified_by = NULL,
           deleted_at = NULL
       WHERE confluence_id = $1 AND source = 'confluence'`,
      [
        args.confluenceId,
        args.title,
        args.bodyStorage,
        args.bodyHtml,
        args.bodyText,
        args.parentId,
        applyCanonicalAiPolicyLabel(admittedLabels, row.ai_policy),
        args.author,
        args.lastModified,
        args.confluenceVersion,
        Number(overwritesLocalEdit),
      ],
    );
    const published = await publishIngestionPolicyOnClient(conn, {
      source: 'confluence', sourceScope: 'shared', sourceId: args.confluenceId,
      pageId: row.id, userId: args.userId ?? '', candidate: admittedPolicy,
    });
    if (published.policy === 'none') await purgeDerivedAiState(conn, [row.id]);
    // #2034 (amendment A8): this accepted publication ends the page's
    // collaborative lineage in the same transaction, under the lifecycle lock
    // the decision took, whether or not a room is live.
    await invalidateCollabDocAfterBodyWrite(row.id, conn);
    await conn.query('COMMIT');
    tombstoneWrite = false;
    args.counts.pagesUpdated++;
    // Only a prompt: rooms of the previous generation are already fenced.
    await hintCollabDocRetired(row.id);

    await recordConflictPolicyAudit(decision, auditContext);
    return undefined;
  } catch (err) {
    if (err === lostBinding || (tombstoneWrite && isRevivalPolicyRefusal(err))) {
      return await deferObservedBinding(conn, args.confluenceId, args.confluenceVersion, args.labels, args.userId ?? '', 'binding_lost', tombstoneWrite);
    }
    if (liveRefusal && isClosedRolloutRefusal(err)) {
      return await deferObservedBinding(conn, args.confluenceId, args.confluenceVersion, args.labels, args.userId ?? '', liveRefusal, true);
    }
    try { await conn.query('ROLLBACK'); } catch { /* ignore */ }
    if (tombstoneWrite) throw new ConfluenceObservationUnconfirmedError();
    // #1881 N24: see the fresh-publication path above — a guard-refused
    // tightening of an existing row is deferred, not failed, so the cursor
    // holds and the snapshot is re-walked once the old runtime is fenced.
    if (isAiPolicyRuntimeGuardError(err)) {
      throw new FreshPublicationDeferredError(args.confluenceId, 'ai_policy_enforcement_unavailable');
    }
    throw err;
  } finally {
    conn.release();
  }
}

/** A conflict-policy decision that found a Confluence-owned row. */
type AppliedConflictDecision = Exclude<ConflictPolicyDecision, { kind: 'missing' }>;

/** What the conflict policy does with a local edit (decideConflictPolicyOnClient's mapping). */
const LOCAL_EDIT_OUTCOME: Record<SyncConflictPolicy, ConflictPolicyOutcome> = {
  'confluence-wins': 'apply_incoming',
  'compendiq-wins': 'kept_local',
  'manual-review': 'queued_for_review',
};

/**
 * What `syncPage`'s version-jump branch may do after the policy decision (#1772):
 * A missing binding defers the page after committing the source observation.
 *   - 'held': the local row stays as it is on this walk (kept_local,
 *     queued_for_review, live_collab_hold, or the locked row is no longer
 *     behind upstream) — restriction sync only.
 *   - 'proceed': apply_incoming / unchanged with the locked row still behind
 *     upstream — clean + download, snapshot `decision.row`, upsert, audit.
 */
type VersionJumpGate =
  | { kind: 'held' }
  | { kind: 'proceed'; decision: AppliedConflictDecision };

/**
 * Decide an upstream version jump under the configured sync-conflict policy
 * BEFORE the page's attachment cache is cleaned or anything is downloaded
 * (#1772). One short transaction on its own connection: the AI-policy lock and
 * the `FOR UPDATE` re-read taken by `decideConflictPolicyOnClient` are released
 * at COMMIT, before any filesystem or HTTP work.
 *
 * kept_local / queued_for_review record only the counters, then audit after
 * COMMIT. A stale fetch defers to the writer that moved the provider counter.
 * Every outcome that ends here publishes the AI policy
 * once; on 'proceed' the upsert transaction publishes it beside the content.
 *
 * The helper compares bodies only. A local edit whose body already equals the
 * incoming one but whose title differs (a local rename) is still a local edit
 * on a version jump, so the policy decides it here exactly as for a diverged
 * body; a local save that changed neither stays a routine update.
 */
async function gateVersionJumpByConflictPolicy(
  input: ConflictPolicyInput & { userId: string },
): Promise<VersionJumpGate> {
  const conn = await getPool().connect();
  let decision: ConflictPolicyDecision;
  let gate: VersionJumpGate;
  let liveRefusal: ObservationReason | undefined;
  try {
    await conn.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    // A held outcome publishes the AI policy, which can purge (#2153).
    await lockDerivedAiPurgeGuard(conn);
    if (policyFromLabels(input.labels) !== 'all') {
      await confirmPublicationStep(pinConfluenceBinding(conn, input.confluenceId));
    }
    decision = await decideConflictPolicyOnClient(conn, input, async row => {
      liveRefusal = await protectLiveObservation(conn, input.observed, row, input.labels);
    });
    const behind = decision.kind !== 'missing'
      && (decision.row.remote_version ?? decision.row.version) < input.confluenceVersion;
    if (behind && decision.kind === 'unchanged' && decision.hasLocalEdits && decision.row.title !== input.title) {
      decision = { ...decision, kind: LOCAL_EDIT_OUTCOME[decision.policy] };
      if (decision.kind === 'queued_for_review') {
        if (decision.row.deleted_at !== null) throw lostBinding;
        await queueIncomingVersionOnClient(conn, decision.row, input);
      }
    }
    if (decision.kind === 'missing') throw lostBinding;
    if (behind && (decision.kind === 'apply_incoming' || decision.kind === 'unchanged')) {
      gate = { kind: 'proceed', decision };
    } else {
      if (decision.row.deleted_at !== null) throw lostBinding;
      if (decision.kind !== 'stale_observation') {
        await recordConfluenceVersionObservation(conn, decision.row.id, input.confluenceVersion);
      }
      await publishIngestionPolicyOnClient(conn, {
        source: 'confluence', sourceScope: 'shared', sourceId: input.confluenceId,
        pageId: decision.row.id, userId: input.userId, candidate: decision.admittedPolicy,
      });
      gate = { kind: 'held' };
    }
    await conn.query('COMMIT');
  } catch (err) {
    if (err === lostBinding) return await deferObservedBinding(conn, input.confluenceId, input.confluenceVersion, input.labels, input.userId, 'binding_lost');
    if (liveRefusal && isClosedRolloutRefusal(err)) {
      return await deferObservedBinding(conn, input.confluenceId, input.confluenceVersion, input.labels, input.userId, liveRefusal, true);
    }
    try { await conn.query('ROLLBACK'); } catch { /* ignore */ }
    // #1881 N24: a guard-refused tightening is deferred, not failed — the same
    // mapping as applyConflictPolicyForExistingPage.
    if (isAiPolicyRuntimeGuardError(err)) {
      throw new FreshPublicationDeferredError(input.confluenceId, 'ai_policy_enforcement_unavailable');
    }
    throw err;
  } finally {
    conn.release();
  }
  // On its own connection after COMMIT. An 'apply_incoming' audit waits for
  // the upsert: nothing has been overwritten yet.
  if (decision.kind === 'kept_local' || decision.kind === 'queued_for_review') {
    await recordConflictPolicyAudit(decision, {
      confluenceId: input.confluenceId, syncRunId: input.syncRunId, actorUserId: null,
    });
  }
  return gate;
}

// ─────────────────────────────────────────────────────────────────────────
//  Per-page restriction sync (EE #112 Phase C)
// ─────────────────────────────────────────────────────────────────────────

/**
 * Compute the effective `read` restriction for a Confluence page.
 *
 * Confluence view restrictions are inherited DOWN the ancestor chain (unlike
 * edit restrictions). A page's OWN `read` restriction overrides anything
 * inherited; only when the page has no own read restriction do we walk its
 * ancestors nearest-first and use the first non-empty read restriction we
 * find. Returns `null` when nothing in the chain is restricted — i.e. the
 * page is effectively public.
 *
 * `ancestorCache` is shared across the whole sync run so siblings that share
 * a parent only fetch that parent's restrictions once.
 */
async function computeEffectivePageReadRestrictions(
  page: Pick<ConfluencePage, 'id'>,
  client: ConfluenceClient,
  ancestorCache: AncestorRestrictionCache,
  requireSuccessfulResponse = false,
): Promise<{
  users: Array<{ userKey: string; username: string }>;
  groups: Array<{ name: string }>;
  inheritedFromAncestor: string | null;
} | null> {
  const options = { requireSuccessfulResponse };
  const readCached = async (id: string) => {
    let read = ancestorCache.get(id);
    if (!read) {
      read = client.getPageRestrictions(id, options);
      ancestorCache.set(id, read);
    }
    return read.catch((error: unknown) => {
      // Share failed reads within the periodic batch as well as successes.
      if (!requireSuccessfulResponse) ancestorCache.delete(id);
      throw error;
    });
  };
  const own = requireSuccessfulResponse
    ? await readCached(page.id)
    : await client.getPageRestrictions(page.id, options);
  const ownRead = own.find((r) => r.operation === 'read');
  if (
    ownRead &&
    ownRead.restrictions.users.length + ownRead.restrictions.groups.length > 0
  ) {
    return {
      users: ownRead.restrictions.users.map((u) => ({ userKey: u.userKey, username: u.username })),
      groups: ownRead.restrictions.groups.map((g) => ({ name: g.name })),
      inheritedFromAncestor: null,
    };
  }

  // No own restriction — walk ancestors nearest-first. Confluence returns
  // ancestors root-first, so reverse to put the immediate parent at index 0.
  const ancestors = await client.getPageAncestors(page.id);
  for (const a of [...ancestors].reverse()) {
    const arestr = await readCached(a.id);
    const aread = arestr.find((r) => r.operation === 'read');
    if (aread && aread.restrictions.users.length + aread.restrictions.groups.length > 0) {
      return {
        users: aread.restrictions.users.map((u) => ({ userKey: u.userKey, username: u.username })),
        groups: aread.restrictions.groups.map((g) => ({ name: g.name })),
        inheritedFromAncestor: a.id,
      };
    }
  }

  return null;
}

/**
 * Mirror the effective Confluence read restriction for a single page into
 * `access_control_entries`. Gated by the `RAG_PERMISSION_ENFORCEMENT` feature
 * flag — CE builds and un-licensed EE builds skip the fetch and the DB write
 * entirely (preserves v0.3 behaviour exactly).
 *
 * Behaviour:
 *  - Effective restriction is null (no own restriction, no restricted
 *    ancestor): set `pages.inherit_perms = TRUE` and write no ACEs. The
 *    stale-sweep at the end of `syncUser` removes any leftover ACEs from a
 *    prior run.
 *  - Effective restriction is non-null: resolve each userKey/group name to
 *    Compendiq `users.id` / `groups.id`. Unmapped principals are SKIPPED and
 *    audited as `ACE_SYNC_SKIPPED_UNMAPPED_USER` — NOT persisted, because
 *    creating an ACE for an unknown principal would grant access to nobody
 *    (safer default: implicitly deny by omission). UPSERT each resolved
 *    principal and bump `synced_at` so the sweep preserves it. Set
 *    `pages.inherit_perms = FALSE` so `userCanAccessPage()` consults the
 *    page-level ACEs instead of the space-level roles.
 *
 * TODO(EE #112 Phase C): the plan's §1.4 conditional-fetch optimization
 * ("skip when `pages.metadata.restrictions.updated` hasn't changed since
 * `pages.last_synced`") is not wired. The `ConfluencePage` type in
 * `confluence-client.ts` does not expose the `metadata.restrictions.updated`
 * timestamp, and adding it requires changing both the type and the
 * `expand=` query string used by `getPage` / `getAllPagesInSpace` /
 * `getModifiedPages`. Out of scope for Phase C (the brief explicitly
 * forbids touching `confluence-client.ts`). Effect: one extra
 * `getPageRestrictions` call per page per sync run, plus potentially one
 * per ancestor. Bounded by the 60 RPM rate limiter and collapsed by the
 * `ancestorCache`; acceptable for v0.4, flagged here for the follow-up.
 *
 * On a `ConfluenceError` from `getPageRestrictions` / `getPageAncestors` we
 * log + continue — the sync run completes, this page's ACEs just aren't
 * written this round and the stale-sweep leaves any pre-existing ACEs
 * alone: `restrictions_synced_at` is not advanced, so the page is outside
 * this run's sweep set (#1771), and they stay authoritative until a later
 * successful sync rewrites them. Non-ConfluenceError exceptions propagate;
 * they indicate a bug or DB outage the caller must see.
 */
async function syncPageRestrictions(
  client: ConfluenceClient,
  page: Pick<ConfluencePage, 'id'>,
  syncRunStartedAt: Date,
  ancestorCache: AncestorRestrictionCache,
  changeSet: RestrictionChangeSet = { mode: 'full' },
  restrictionOnly = false,
): Promise<'failed' | void> {
  if (!isFeatureEnabled(ENTERPRISE_FEATURES.RAG_PERMISSION_ENFORCEMENT)) {
    return;
  }

  // Resolve the INTEGER `pages.id` for this Confluence page. The INSERT/
  // UPDATE paths in `syncPage` run before this call so the row is
  // guaranteed to exist. A missing row means the INSERT silently failed
  // upstream — log and bail rather than plough on with a bogus resource_id.
  const pageRow = await query<{ id: number; restrictions_synced_at: Date | null }>(
    `SELECT id, restrictions_synced_at FROM pages WHERE confluence_id = $1 AND source = 'confluence'`,
    [page.id],
  );
  if (pageRow.rows.length === 0) {
    logger.warn(
      { confluenceId: page.id },
      'Page restriction sync: pages row not found after upsert — skipping',
    );
    return;
  }
  const pageDbId = pageRow.rows[0]!.id;
  const restrictionsSyncedAt = pageRow.rows[0]!.restrictions_synced_at;
  // An older overlapping run can reach this touch after a newer mirror.
  const touchConfirmedAces = () => query(
    `UPDATE access_control_entries
        SET synced_at = GREATEST(synced_at, $1)
      WHERE resource_type = 'page' AND resource_id = $2 AND source = 'confluence'
        AND ($3::timestamptz IS NULL OR synced_at >= $3)`,
    [syncRunStartedAt, pageDbId, restrictionsSyncedAt],
  );

  // Audit-log-driven skip (perf): when the audit window confirms no restriction
  // change for this page since we last mirrored it (within the covered window),
  // skip the rate-limited Confluence fetch. Only touch ACEs that belong to the
  // last confirmed mirror so leftovers from an incomplete sweep stay stale.
  if (
    changeSet.mode === 'incremental' &&
    restrictionsSyncedAt !== null &&
    restrictionsSyncedAt.getTime() >= changeSet.windowStartMs &&
    !changeSet.changedPageIds.has(page.id)
  ) {
    await touchConfirmedAces();
    return;
  }

  let effective: Awaited<ReturnType<typeof computeEffectivePageReadRestrictions>>;
  try {
    effective = await computeEffectivePageReadRestrictions(page, client, ancestorCache, restrictionOnly);
  } catch (err) {
    if (err instanceof ConfluenceError) {
      logger.warn(
        {
          err: err.message,
          statusCode: err.statusCode,
          confluenceId: page.id,
          pageDbId,
        },
        'Failed to fetch Confluence restrictions for page — skipping this round; pre-existing ACEs untouched',
      );
      // The last successful mirror remains authoritative (#859, #1771).
      await touchConfirmedAces();
      return restrictionOnly ? 'failed' : undefined;
    }
    throw err;
  }

  if (effective === null) {
    // Page is effectively public: no own restriction, no ancestor
    // restriction. Flip `inherit_perms` back to TRUE — `userCanAccessPage`
    // will fall through to the space-level role check. No ACE writes; the
    // end-of-run sweep cleans up any leftover rows from a prior sync.
    await query(`UPDATE pages SET inherit_perms = TRUE, restrictions_synced_at = $2 WHERE id = $1`, [pageDbId, syncRunStartedAt]);
    return;
  }

  // Resolve principals → compendiq IDs. Unmapped = skip with audit; do NOT
  // write an ACE for a userKey/username that doesn't correspond to a
  // Compendiq user. Doing so would either fail the FK check or — worse —
  // silently grant access to nobody (UUID mismatch).
  const resolvedUsers: string[] = [];
  for (const u of effective.users) {
    const uid = await resolveConfluenceUser(u.userKey, u.username);
    if (uid === null) {
      await logAuditEvent(null, 'ACE_SYNC_SKIPPED_UNMAPPED_USER', 'page', String(pageDbId), {
        userKey: u.userKey,
        username: u.username,
        pageId: pageDbId,
        pageConfluenceId: page.id,
      });
      continue;
    }
    resolvedUsers.push(uid);
  }

  const resolvedGroups: number[] = [];
  for (const g of effective.groups) {
    const gid = await resolveConfluenceGroup(g.name);
    if (gid === null) {
      await logAuditEvent(null, 'ACE_SYNC_SKIPPED_UNMAPPED_USER', 'page', String(pageDbId), {
        groupName: g.name,
        pageId: pageDbId,
        pageConfluenceId: page.id,
      });
      continue;
    }
    resolvedGroups.push(gid);
  }

  // Open a short transaction so a crash mid-resolve doesn't leave a
  // half-written ACE set visible to the RAG post-filter. Both principal
  // tables (users, groups) are read-only here; the only writes are against
  // `access_control_entries` and `pages.inherit_perms`.
  const pool = getPool();
  const dbClient = await pool.connect();
  try {
    await dbClient.query('BEGIN');

    for (const uid of resolvedUsers) {
      await dbClient.query(
        `INSERT INTO access_control_entries
           (resource_type, resource_id, principal_type, principal_id,
            permission, source, synced_at)
         VALUES ('page', $1, 'user', $2, 'read', 'confluence', $3)
         ON CONFLICT (resource_type, resource_id, principal_type,
                      principal_id, permission)
         DO UPDATE SET synced_at = EXCLUDED.synced_at,
                       source = EXCLUDED.source`,
        [pageDbId, uid, syncRunStartedAt],
      );
    }
    for (const gid of resolvedGroups) {
      await dbClient.query(
        `INSERT INTO access_control_entries
           (resource_type, resource_id, principal_type, principal_id,
            permission, source, synced_at)
         VALUES ('page', $1, 'group', $2, 'read', 'confluence', $3)
         ON CONFLICT (resource_type, resource_id, principal_type,
                      principal_id, permission)
         DO UPDATE SET synced_at = EXCLUDED.synced_at,
                       source = EXCLUDED.source`,
        [pageDbId, String(gid), syncRunStartedAt],
      );
    }
    await dbClient.query(
      `UPDATE pages SET inherit_perms = FALSE, restrictions_synced_at = $2 WHERE id = $1`,
      [pageDbId, syncRunStartedAt],
    );
    await dbClient.query('COMMIT');
  } catch (err) {
    await dbClient.query('ROLLBACK').catch(() => {
      /* rollback failures are not actionable; original error already surfacing */
    });
    throw err;
  } finally {
    dbClient.release();
  }

  await logAuditEvent(null, 'ACE_SYNCED', 'page', String(pageDbId), {
    pageId: pageDbId,
    pageConfluenceId: page.id,
    userCount: resolvedUsers.length,
    groupCount: resolvedGroups.length,
    inheritedFromAncestor: effective.inheritedFromAncestor,
  });
}

const RESTRICTION_REFRESH_LIMIT = 100;

async function refreshDuePageRestrictions(
  client: ConfluenceClient,
  userId: string,
  spaceKeys: string[],
  syncRunStartedAt: Date,
): Promise<void> {
  const cutoff = new Date(Math.max(0, syncRunStartedAt.getTime() - restrictionRefreshIntervalMs()));
  const due = await query<{ id: number; confluence_id: string; failed_at: Date | null }>(
    `SELECT p.id, p.confluence_id, f.failed_at
       FROM pages p
       LEFT JOIN confluence_restriction_refresh_failures f ON f.page_id = p.id AND f.user_id = $2
      WHERE p.space_key = ANY($1) AND p.source = 'confluence' AND p.inherit_perms = FALSE
        AND p.deleted_at IS NULL AND p.confluence_id IS NOT NULL
        AND COALESCE(GREATEST(p.restrictions_synced_at, f.failed_at), '-infinity') <= $3
      ORDER BY GREATEST(p.restrictions_synced_at, f.failed_at) NULLS FIRST, p.id
      LIMIT $4`,
    [spaceKeys, userId, cutoff, RESTRICTION_REFRESH_LIMIT],
  );
  if (due.rows.length === 0) return;

  // Later than the content walk, whose audit skip may have bumped all the
  // page's existing ACEs to the run start without confirming its mirror.
  const refreshStartedAt = new Date(Math.max(Date.now(), syncRunStartedAt.getTime() + 1));
  // Keep ambiguous 404 responses from the content walk out of this cache.
  const ancestorCache: AncestorRestrictionCache = new Map();
  let failed = 0;
  for (const page of due.rows) {
    const result = await syncPageRestrictions(
      client, { id: page.confluence_id }, refreshStartedAt, ancestorCache, { mode: 'full' }, true,
    );
    if (result === 'failed') {
      failed++;
      await query(
        `INSERT INTO confluence_restriction_refresh_failures (user_id, page_id, failed_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, page_id) DO UPDATE SET failed_at = EXCLUDED.failed_at`,
        [userId, page.id, refreshStartedAt],
      );
    } else if (page.failed_at !== null) {
      await query(
        'DELETE FROM confluence_restriction_refresh_failures WHERE user_id = $1 AND page_id = $2',
        [userId, page.id],
      );
    }
  }
  logger.info({ attempted: due.rows.length, failed }, 'Periodic Confluence restriction refresh completed');
}

/**
 * Resolve a Confluence userKey/username pair to a Compendiq `users.id`.
 *
 * Compendiq has no dedicated `confluence_user_key` column; the closest
 * invariant is `users.username`, which matches the Confluence username used
 * for PAT issuance and — for OIDC-provisioned users — the OIDC `preferred_username`.
 * Returns `null` when no user matches (callers skip + emit
 * `ACE_SYNC_SKIPPED_UNMAPPED_USER`).
 */
async function resolveConfluenceUser(
  _userKey: string,
  username: string,
): Promise<string | null> {
  const res = await query<{ id: string }>(
    `SELECT id FROM users WHERE username = $1`,
    [username],
  );
  return res.rows[0]?.id ?? null;
}

/**
 * Resolve a Confluence group name to a Compendiq `groups.id` (SERIAL). The
 * `groups.name` column is UNIQUE. Returns `null` when no group matches.
 */
async function resolveConfluenceGroup(name: string): Promise<number | null> {
  const res = await query<{ id: number }>(
    `SELECT id FROM groups WHERE name = $1`,
    [name],
  );
  return res.rows[0]?.id ?? null;
}

/**
 * Delete Confluence ACEs omitted by a successful mirror in the run's spaces.
 * The page stamp is durable, so a later run can finish the sweep. A skipped
 * or failed read keeps the confirmed mirror (#1771), and pages outside
 * `spaceKeys` are out of scope (#859).
 */
async function sweepStaleConfluenceAces(spaceKeys: string[]): Promise<void> {
  if (spaceKeys.length === 0) return;
  const res = await query(
    `DELETE FROM access_control_entries ace USING pages p
     WHERE ace.resource_type = 'page'
       AND ace.source = 'confluence'
       AND ace.resource_id = p.id
       AND p.space_key = ANY($1) AND p.source = 'confluence'
       AND p.restrictions_synced_at IS NOT NULL
       AND (ace.synced_at IS NULL OR ace.synced_at < p.restrictions_synced_at)`,
    [spaceKeys],
  );
  if (res.rowCount && res.rowCount > 0) {
    logger.info(
      { deleted: res.rowCount },
      'Stale Confluence ACEs swept',
    );
  }
}

/**
 * Find cached pages in a space that have missing attachment files and re-sync them.
 * This covers the gap where incremental sync skips unchanged pages whose
 * attachment downloads previously failed.
 *
 * Attachments that fail repeatedly (e.g. Confluence returns 500 for old files
 * with problematic filenames) are tracked via Redis and skipped
 * after MAX_ATTACHMENT_FAILURES consecutive failures to avoid log noise.
 */
async function syncMissingAttachments(
  client: ConfluenceClient,
  userId: string,
  spaceKey: string,
  syncRunStartedAt: Date = new Date(),
  ancestorCache: AncestorRestrictionCache = new Map(),
  counts: SyncSpaceCounts = { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 },
  syncRunId: string = 'attachment-repair',
  changeSet: RestrictionChangeSet = { mode: 'full' },
): Promise<void> {
  const redis = getRedisClient();

  let retried = 0;
  let offset = 0;
  for (;;) {
    // Only load pages whose XHTML actually references an attachment. `<ac:image`
    // covers both `<ri:attachment>` and external `<ri:url>` image forms; `drawio`
    // covers the drawio structured-macro. This cheap string pre-filter avoids
    // pulling every body into heap and JSDOM-parsing pages with no attachments
    // (#888). Batched LIMIT/OFFSET bounds peak memory on large spaces.
    const pagesResult = await query<{ confluence_id: string; body_storage: string; body_html: string }>(
      `SELECT confluence_id, body_storage, body_html FROM pages
       WHERE space_key = $1 AND source = 'confluence' AND deleted_at IS NULL
         AND body_storage IS NOT NULL
         AND (body_storage LIKE '%<ac:image%' OR body_storage LIKE '%drawio%')
       ORDER BY confluence_id
       LIMIT $2 OFFSET $3`,
      [spaceKey, MISSING_ATTACHMENT_BATCH_SIZE, offset],
    );

    if (pagesResult.rows.length === 0) break;

    for (const row of pagesResult.rows) {
      let missingDiagrams: string[] = [];
      if (row.body_storage.includes('drawio')) {
        const preview = await materializeDrawioPreviews(
          confluenceToHtml(row.body_storage, row.confluence_id, spaceKey), row.confluence_id,
        );
        missingDiagrams = preview.missing;
        if (preview.missing.length > 0 || preview.missingSources.length > 0 || preview.html !== row.body_html) {
          try {
            // Reuse the page's conflict policy when a newly available source or
            // preview changes its rendered body; never overwrite local edits here.
            await syncPage(client, userId, spaceKey, { id: row.confluence_id },
              syncRunStartedAt, ancestorCache, counts, syncRunId, changeSet);
          } catch (err) {
            if (err instanceof ConfluenceObservationUnconfirmedError) throw err;
            if (err instanceof FreshPublicationDeferredError) {
              counts.pagesDeferred = (counts.pagesDeferred ?? 0) + 1;
              continue;
            }
            logger.error({ err, pageId: row.confluence_id }, 'Failed to retry draw.io attachments');
          }
        }
      }
      const allMissing = (await getMissingAttachments(row.confluence_id, row.body_storage, spaceKey))
        .filter((filename) => !missingDiagrams.includes(filename));
      if (allMissing.length === 0) continue;

      // Filter out attachments that have exceeded the failure threshold
      const retriableChecks = await Promise.all(
        allMissing.map(async (f) => ({
          filename: f,
          count: await getAttachmentFailureCount(redis, row.confluence_id, f),
        })),
      );
      const retriable = retriableChecks
        .filter((c) => c.count < MAX_ATTACHMENT_FAILURES)
        .map((c) => c.filename);

      if (retriable.length === 0) continue;

      logger.info(
        { pageId: row.confluence_id, missing: retriable.length },
        'Retrying missing attachments for unchanged page',
      );

      try {
        const { results: attachments } = await client.getPageAttachments(row.confluence_id);
        await syncDrawioAttachments(client, userId, row.confluence_id, row.body_storage, attachments);
        await syncImageAttachments(client, userId, row.confluence_id, row.body_storage, attachments, spaceKey);

        // Check which are still missing and update failure counts
        const stillMissing = new Set(
          await getMissingAttachments(row.confluence_id, row.body_storage, spaceKey),
        );

        for (const f of retriable) {
          if (stillMissing.has(f)) {
            await recordAttachmentFailure(redis, row.confluence_id, f);
            const count = await getAttachmentFailureCount(redis, row.confluence_id, f);
            if (count >= MAX_ATTACHMENT_FAILURES) {
              logger.warn(
                { pageId: row.confluence_id, filename: f, failures: count },
                'Attachment permanently failed — skipping until TTL expiry',
              );
            }
          }
          // No explicit delete needed: Redis keys expire via TTL
        }

        retried++;
      } catch (err) {
        logger.error({ err, pageId: row.confluence_id }, 'Failed to retry missing attachments');
        // Count the failed attempt per filename (same key scheme and threshold
        // warning as the success path above) so a page whose attachment listing
        // or download keeps throwing stops being retried after
        // MAX_ATTACHMENT_FAILURES instead of every cycle.
        for (const f of retriable) {
          await recordAttachmentFailure(redis, row.confluence_id, f);
          const count = await getAttachmentFailureCount(redis, row.confluence_id, f);
          if (count >= MAX_ATTACHMENT_FAILURES) {
            logger.warn(
              { pageId: row.confluence_id, filename: f, failures: count },
              'Attachment permanently failed — skipping until TTL expiry',
            );
          }
        }
      }
    }

    if (pagesResult.rows.length < MISSING_ATTACHMENT_BATCH_SIZE) break;
    offset += MISSING_ATTACHMENT_BATCH_SIZE;
  }

  if (retried > 0) {
    logger.info({ spaceKey, retried }, 'Retried missing attachments for pages');
  }
}

type RevivalCandidate = { id: number; confluence_id: string; confluence_binding_generation: string };

/** One listed binding per transaction. An observation arriving first is
 * visible in a later RC statement; an observer arriving second sees the
 * committed restoration, not its provisional live row. */
async function reviveListedPage(candidate: RevivalCandidate, spaceKey: string, userId: string): Promise<boolean> {
  const { id, confluence_id: raw, confluence_binding_generation: generation } = candidate;
  try {
    return await withPageWriteTransaction([], async client => {
      await pinConfluenceBinding(client, raw);
      await lockPageWrites(client, [id]);
      await lockAiPolicyForPages(client, [id]);
      const target = await client.query(
        `SELECT id FROM pages WHERE id=$1 AND source='confluence' AND confluence_id=$2
           AND confluence_binding_generation=$3::bigint AND space_key=$4
           AND deleted_at < NOW() - make_interval(secs => $5) FOR UPDATE`,
        [id, raw, generation, spaceKey, REVIVAL_GRACE_SECONDS]);
      if (!target.rowCount) return false;
      const pending = await client.query(
        `SELECT 1 FROM ai_policy_deferred_ingestion WHERE source='confluence' AND source_scope='shared'
           AND source_id=$1 AND applied_at IS NULL LIMIT 1`, [raw]);
      await client.query('UPDATE pages SET deleted_at=NULL WHERE id=$1', [id]);
      if (pending.rowCount) {
        await publishIngestionPolicyOnClient(client, {
          source: 'confluence', sourceScope: 'shared', sourceId: raw, pageId: id, userId,
        });
      }
      return true;
    }, { mayPurgeDerivedAiState: true });
  } catch (err) {
    if (isRevivalPolicyRefusal(err) || (err instanceof PageWriteError
      && (err.reason === 'page_is_frozen' || err.reason === 'page_write_busy'))) return false;
    throw err;
  }
}

/**
 * Reconcile pages that were deleted in Confluence by soft-deleting their local
 * rows (#706), and REVIVE soft-deleted rows whose page is live upstream again
 * (#766 review — e.g. restored from the Confluence trash; restore creates no
 * new version, so only this cross-check converges it — the sync upsert revives
 * a row only when the page is also modified upstream or a full sync runs).
 *
 * Runs on every sync (incremental and full). The authoritative live id set comes
 * from a dedicated lightweight listing (`getAllPageIds`) rather than the modified-
 * pages list passed to the rest of the sync — during an incremental sync that list
 * only holds pages that changed, so absence from it tells us nothing about deletion.
 *
 * Shared-space correctness: rather than gating on "exactly one user owns the space"
 * (which meant shared-space deletions were never reconciled), each candidate — a
 * local page missing from this principal's listing — is confirmed genuinely gone via
 * a direct `GET /content/{id}` before we soft-delete it: a 404 **or** a 200 with
 * `status: 'trashed'` (#766 — Confluence DC's DELETE trashes rather than purges, and
 * some DC versions still serve trashed content on a direct GET) counts as gone. A page
 * that still exists but is merely hidden from this principal answers 200 `current`
 * or 403, so one user's restricted view can no longer nuke pages others can still
 * see. Confirmation fetches are capped at `MAX_DELETION_CONFIRMATIONS`; a
 * persisted per-space cursor resumes after every attempted row and wraps at the
 * end, so every candidate is eventually revisited without one batch starving
 * the rows behind it (#1439).
 *
 * Per-cycle fan-out: this runs once per (user × space). A shared space would
 * otherwise re-run the listing + confirmation fetches once per user each cycle, so
 * a best-effort Redis dedupe (`tryClaimSpaceReconcile`) lets the first run per space
 * claim the cycle and the rest skip. It fails open (runs) when Redis is absent, and
 * can only narrow work — see the dedupe constant's note for why it is delete-safe.
 */
async function detectDeletedPages(
  client: ConfluenceClient,
  userId: string,
  spaceKey: string,
  counts: SyncSpaceCounts,
): Promise<void> {
  // Dedupe the per-(user × space) fan-out within a sync cycle (#706). Fail-open.
  if (!(await tryClaimSpaceReconcile(spaceKey))) {
    logger.debug({ spaceKey }, 'Skipping deletion reconciliation: already reconciled this cycle');
    return;
  }

  // Authoritative set of ids Confluence still serves for this space (cheap listing).
  let liveIds: Set<string>;
  try {
    liveIds = await client.getAllPageIds(spaceKey);
  } catch (err) {
    // If we can't establish the live set we must not delete anything — bailing keeps
    // the local copy intact and lets a later sync reconcile once Confluence recovers.
    logger.warn(
      { spaceKey, err: err instanceof Error ? err.message : String(err) },
      'Skipping deletion reconciliation: failed to list live Confluence page ids',
    );
    return;
  }

  // Revival cross-check (#766 review): clear `deleted_at` for soft-deleted rows
  // whose page is back in the live listing — the page was restored from the
  // Confluence trash (or the earlier soft-delete was otherwise stale). The
  // incremental-sync upsert can NOT do this: a trash-restore creates no new
  // version, so the page never matches the `lastmodified >=` CQL window and is
  // never re-upserted; without this cross-check the hidden row would sit out
  // the 30-day clock and be hard-purged with all its local enrichment. The
  // grace window keeps an in-flight delete-route INTENT (soft-deleted seconds
  // ago, upstream DELETE not landed yet, page therefore still listed) from
  // being resurrected mid-delete — see `REVIVAL_GRACE_SECONDS`.
  const listed = await query<RevivalCandidate>(
    `SELECT id, confluence_id, confluence_binding_generation::text FROM pages
      WHERE space_key = $1 AND source = 'confluence'
        AND deleted_at < NOW() - make_interval(secs => $2)
        AND confluence_id = ANY($3::text[])`,
    [spaceKey, REVIVAL_GRACE_SECONDS, [...liveIds]],
  );
  const revived = [];
  for (const candidate of listed.rows) {
    if (await reviveListedPage(candidate, spaceKey, userId)) revived.push(candidate.confluence_id);
  }
  if (revived.length > 0) {
    logger.info(
      { spaceKey, revived },
      'Revived soft-deleted pages that are live in Confluence again (e.g. restored from trash)',
    );
  }

  // Only Confluence-origin rows belong to upstream deletion reconciliation.
  // A standalone article can retain a historical identifier; neither its live
  // state nor its trash state is controlled by the upstream page behind it.
  const existingResult = await query<{ id: number; confluence_id: string }>(
    `SELECT p.id, p.confluence_id
       FROM pages p
       LEFT JOIN spaces s ON s.space_key = p.space_key
      WHERE p.space_key = $1
        AND p.source = 'confluence'
        AND p.deleted_at IS NULL
        AND p.confluence_id IS NOT NULL
      ORDER BY
        CASE WHEN p.id > COALESCE(s.deletion_reconcile_cursor, 0) THEN 0 ELSE 1 END,
        p.id`,
    [spaceKey],
  );

  // Candidates: present locally, absent from this principal's live listing. Absence
  // alone is not proof of deletion (the page may be restricted from this principal),
  // so we confirm each via a direct fetch below.
  const candidates = existingResult.rows.filter(
    (row) => !liveIds.has(row.confluence_id),
  );

  if (candidates.length === 0) return;

  const batch = candidates.slice(0, MAX_DELETION_CONFIRMATIONS);
  if (candidates.length > MAX_DELETION_CONFIRMATIONS) {
    // Bound confirmation fetches this cycle; the remainder converges on later
    // runs. Confirmation still rejects a mass false delete (403/200 = leave in
    // place). Skipping the whole batch is what stalled space ITE at 431 (#1439).
    logger.warn(
      {
        spaceKey,
        candidates: candidates.length,
        cap: MAX_DELETION_CONFIRMATIONS,
        processing: batch.length,
      },
      'Capping deletion reconciliation this run; remaining candidates deferred to later cycles',
    );
  }

  for (const { confluence_id: confluenceId } of batch) {
    // Confirm the page is genuinely gone before soft-deleting. Two outcomes
    // count as "gone" (#706, #766):
    //   - 404: the content no longer exists for this DC (purged, or the DC
    //     version hides trashed content from a plain GET);
    //   - 200 with `status: 'trashed'`: Confluence DC's DELETE on a current
    //     page moves it to the space trash rather than purging it, and some
    //     DC versions still serve that trashed content on a direct GET. A
    //     trashed page is already absent from the live listing (only `current`
    //     content is listed), so a trashed answer here means the page was
    //     deleted — not restricted from this principal. Without this branch,
    //     pages deleted via Compendiq's own Delete button (which trashes
    //     upstream) would never be reconciled (#766).
    // Any other outcome means "still there / not visible to me" — leave it
    // untouched. The local soft-delete mirrors the trash's recoverability:
    // the row survives (hidden) for 30 days before `purgeDeletedPages`.
    try {
      const remote = await client.getPage(confluenceId);
      if (remote.status !== 'trashed') {
        // 200 current: page still exists for this principal — not deleted.
        continue;
      }
      // 200 trashed: fall through to the soft-delete below.
    } catch (err) {
      if (!(err instanceof ConfluenceError && err.statusCode === 404)) {
        // 403/401/5xx/network: inconclusive — do not delete.
        logger.debug(
          { spaceKey, confluenceId, status: err instanceof ConfluenceError ? err.statusCode : 'unknown' },
          'Deletion candidate not confirmed gone — leaving in place',
        );
        continue;
      }
    }

    logger.info({ spaceKey, confluenceId }, 'Soft-deleting page confirmed deleted in Confluence');
    const deleted = await query<{ id: number }>(
      "UPDATE pages SET deleted_at = NOW() WHERE source = 'confluence' AND confluence_id = $1 AND deleted_at IS NULL RETURNING id",
      [confluenceId],
    );
    if ((deleted.rowCount ?? 0) === 0) continue;
    for (const row of deleted.rows) {
      await tombstoneCollabRoomAfterCommit(row.id);
    }
    await cleanPageAttachments(confluenceId);
    await clearPageFailures(confluenceId);
    counts.pagesDeleted++;
  }

  // Persist only after the whole batch finishes. A crash before this point safely
  // repeats confirmation work; advancing for every completed outcome prevents
  // surviving 200/403 rows from monopolising the next cycle.
  await query(
    'UPDATE spaces SET deletion_reconcile_cursor = $2 WHERE space_key = $1',
    [spaceKey, batch[batch.length - 1]!.id],
  );
}

/**
 * Permanently remove pages that were soft-deleted more than 30 days ago.
 * page_embeddings are removed by CASCADE on the pages table FK.
 *
 * Purge is the point of no return — it irreversibly destroys the local row and
 * every piece of local enrichment hanging off it (embeddings, version history
 * via FK cascade). So before deleting, each candidate is RE-CONFIRMED gone
 * upstream with a direct `GET /content/{id}` (#766 review):
 *   - 404 or 200 `status: 'trashed'` → confirmed gone, purge proceeds;
 *   - 200 `status: 'current'`        → the page exists upstream (e.g. restored
 *     from the trash but hidden from this principal's listing, so the revival
 *     cross-check never saw it) — do NOT purge; the row stays soft-deleted for
 *     reconciliation to sort out;
 *   - anything else (403/5xx/network) → inconclusive — defer to a later cycle.
 * Rows without a `confluence_id` have no upstream to consult; for them the
 * 30-day local-trash window remains the only authority.
 *
 * Confirmation fetches are bounded per run: at most `MAX_DELETION_CONFIRMATIONS`
 * candidates (oldest first) are processed each cycle; a larger backlog converges
 * over subsequent cycles.
 */
async function purgeDeletedPages(client: ConfluenceClient, spaceKey: string): Promise<void> {
  const candidates = await query<{ id: number; confluence_id: string | null }>(
    `SELECT id, confluence_id FROM pages
      WHERE space_key = $1 AND deleted_at < NOW() - INTERVAL '30 days'
      ORDER BY deleted_at
      LIMIT $2`,
    [spaceKey, MAX_DELETION_CONFIRMATIONS],
  );
  if (candidates.rows.length === 0) return;

  const confirmedIds: number[] = [];
  for (const row of candidates.rows) {
    if (row.confluence_id === null) {
      confirmedIds.push(row.id);
      continue;
    }
    try {
      const remote = await client.getPage(row.confluence_id);
      if (remote.status === 'trashed') {
        confirmedIds.push(row.id);
      } else {
        logger.warn(
          { spaceKey, confluenceId: row.confluence_id },
          'Purge candidate still exists upstream (200 current) — skipping permanent delete',
        );
      }
    } catch (err) {
      if (err instanceof ConfluenceError && err.statusCode === 404) {
        confirmedIds.push(row.id);
      } else {
        logger.debug(
          { spaceKey, confluenceId: row.confluence_id, status: err instanceof ConfluenceError ? err.statusCode : 'unknown' },
          'Purge candidate not confirmed gone upstream — deferring to a later cycle',
        );
      }
    }
  }
  if (confirmedIds.length === 0) return;

  // Re-assert the 30-day precondition inside the DELETE: a row revived between
  // the SELECT and here has `deleted_at = NULL` and falls out of the predicate.
  // `id` is returned beside `confluence_id` because the two stores are keyed
  // differently: the attachment cache by `confluence_id`, the icon store by
  // `pages.id` (#1349 review r2).
  const result = await query<{ id: number; confluence_id: string | null }>(
    `DELETE FROM pages
      WHERE id = ANY($1::int[]) AND deleted_at < NOW() - INTERVAL '30 days'
      RETURNING id, confluence_id`,
    [confirmedIds],
  );
  if (result.rowCount && result.rowCount > 0) {
    for (const { id, confluence_id } of result.rows) {
      // Unconditional and first: the row is gone, and unlike the attachment
      // cache below this is the page's own content with no re-fetch behind it
      // — and the #1349 sweep is forbidden to walk that store, so nothing else
      // would ever collect it.
      await discardPageIconForDeletedPage({ id });
      await tombstoneCollabRoomAfterCommit(id);
      if (!confluence_id) continue;
      await cleanPageAttachments(confluence_id);
      await clearPageFailures(confluence_id);
    }
    logger.info({ spaceKey, purged: result.rowCount }, 'Purged expired soft-deleted pages');
  }
}

/**
 * #721: Remove a synced Confluence space and all of its local data. Read-only
 * against Confluence — only local rows/files are deleted.
 *
 * Atomicity (#721 review WARNING 1): all row deletes run inside a single
 * BEGIN…COMMIT on one pooled client. On any error we ROLLBACK and re-throw,
 * so a crash mid-purge can never leave a space half-removed.
 *
 * The runtime epoch, global hierarchy-exclusive fence, sorted lifecycle
 * locks, and page-write guards are all acquired before any row or file is
 * removed. A frozen page or unresolved intent therefore refuses the whole
 * operation before space configuration or attachment bytes are touched.
 * Attachment and icon cleanup runs only after the database commit.
 *
 * Deleting the `pages` rows cascades to `page_embeddings` and `page_versions`
 * (page_id FK ON DELETE CASCADE, migration 030).
 *
 * Orphaned space_key rows (#721 review WARNING 2): several tables reference a
 * space by plain `space_key` with NO foreign key, so they survive the cascade
 * and would dangle. Within the same transaction we therefore also reconcile:
 *   - `space_role_assignments` — RBAC, also encodes the sync selection
 *     (`user_space_selections` was migrated into this table and DROPPED in
 *     migration 040). DELETE: scoped entirely to the removed space.
 *   - `oidc_group_role_mappings` — OIDC group→space RBAC mapping (space_key
 *     nullable). DELETE only the rows whose `space_key` matches: a non-null
 *     space_key row exists solely to map a group into THIS space, so it is
 *     meaningless once the space is gone. Global rows (space_key IS NULL) are
 *     untouched.
 *   - `templates` — may hold USER-AUTHORED content and its `space_key` column
 *     is NULLABLE (migration 032). We do NOT destroy user work: we NULL
 *     `space_key` to DETACH the artifact from the removed space while retaining
 *     the row. Least-surprising option — a template authored against a space
 *     outlives the space, just unscoped.
 */
export async function unsyncSpace(spaceKey: string): Promise<{ pagesDeleted: number }> {
  const pool = getPool();
  const conn = await pool.connect();
  let deletedRows: Array<{ id: number; confluence_id: string | null }> = [];
  try {
    await conn.query('BEGIN');
    await lockPageWriterRuntime(conn, await getPageWriterRuntimeId());
    await conn.query('SELECT pg_advisory_xact_lock($1)', [PAGE_HIERARCHY_LOCK_ID]);
    const pages = await conn.query<{ id: number; confluence_id: string | null }>(
      'SELECT id, confluence_id FROM pages WHERE space_key = $1 ORDER BY id',
      [spaceKey],
    );
    await lockPageWrites(conn, pages.rows.map((page) => page.id));
    const del = await conn.query<{ id: number; confluence_id: string | null }>(
      'DELETE FROM pages WHERE space_key = $1 RETURNING id, confluence_id',
      [spaceKey],
    );
    deletedRows = del.rows;

    await conn.query('DELETE FROM space_role_assignments WHERE space_key = $1', [spaceKey]);
    await conn.query('DELETE FROM oidc_group_role_mappings WHERE space_key = $1', [spaceKey]);
    await conn.query('UPDATE templates SET space_key = NULL WHERE space_key = $1', [spaceKey]);
    await conn.query('DELETE FROM spaces WHERE space_key = $1', [spaceKey]);
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    conn.release();
  }

  for (const row of deletedRows) {
    const attachmentKey = row.confluence_id ?? String(row.id);
    await cleanPageAttachments(attachmentKey).catch((err) => {
      logger.warn({ err, pageId: row.id, attachmentKey, spaceKey }, 'unsyncSpace: attachment cleanup failed after commit');
    });
    await discardPageIconForDeletedPage({ id: row.id });
  }
  logger.info({ spaceKey, pagesDeleted: deletedRows.length }, 'unsyncSpace: purged synced space');
  return { pagesDeleted: deletedRows.length };
}

/**
 * Get sync status for a user.
 *
 * Reads from Redis first, then falls back to the in-memory cache, and finally
 * to the database (MAX(last_synced) across the user's RBAC-accessible spaces).
 * The result is always stored in both Redis and the in-memory cache.
 */
export async function getSyncStatus(userId: string): Promise<SyncStatus> {
  // 1. Try Redis
  const redis = getRedisClient();
  if (redis) {
    try {
      const raw = await redis.get(`${SYNC_STATUS_PREFIX}${userId}`);
      if (raw) {
        const parsed = JSON.parse(raw) as SyncStatus;
        // Revive lastSynced from string to Date
        if (parsed.lastSynced && typeof parsed.lastSynced === 'string') {
          parsed.lastSynced = new Date(parsed.lastSynced as string);
        }
        syncStatusesLocal.set(userId, parsed);
        return parsed;
      }
    } catch (err) {
      logger.error({ err, userId }, 'Failed to read sync status from Redis');
    }
  }

  // 2. Try in-memory cache
  const cached = syncStatusesLocal.get(userId);
  if (cached) return cached;

  // 3. Fall back to DB — find the most recent space sync for this user's spaces
  const result = await query<{ last_synced: Date | null }>(
    `SELECT MAX(s.last_synced) AS last_synced
     FROM spaces s
     INNER JOIN space_role_assignments sra
       ON sra.space_key = s.space_key
       AND sra.principal_type = 'user'
       AND sra.principal_id = $1`,
    [userId],
  );

  const lastSynced = result.rows[0]?.last_synced ?? undefined;
  const status: SyncStatus = { userId, status: 'idle', lastSynced };

  // Seed both caches
  syncStatusesLocal.set(userId, status);
  await setSyncStatus(userId, status);
  return status;
}

/**
 * Set sync status for a user.
 * Writes to both Redis (source of truth) and in-memory cache (fast reads).
 */
export async function setSyncStatus(userId: string, status: SyncStatus): Promise<void> {
  syncStatusesLocal.set(userId, status);
  const redis = getRedisClient();
  if (!redis) return;
  try {
    await redis.set(`${SYNC_STATUS_PREFIX}${userId}`, JSON.stringify(status), { EX: SYNC_STATUS_TTL });
  } catch (err) {
    logger.error({ err, userId }, 'Failed to write sync status to Redis');
  }
}

/**
 * Run a single scheduled sync cycle across all users.
 * Extracted from the setInterval callback for use by BullMQ workers.
 * Returns the number of users synced.
 */
export async function runScheduledSync(): Promise<number> {
  const lockId = await acquireSyncLock();
  if (!lockId) return 0;

  // Keep the lock alive for the whole run so long syncs don't let the fixed
  // TTL expire and admit a second concurrent worker (#906).
  const heartbeat = setInterval(() => {
    void renewSyncLock(lockId);
  }, SYNC_LOCK_RENEW_INTERVAL_MS);

  try {
    const users = await query<{ user_id: string }>(
      `SELECT DISTINCT us.user_id FROM user_settings us
       WHERE us.confluence_url IS NOT NULL AND us.confluence_pat IS NOT NULL
         AND us.confluence_enabled
         AND EXISTS (
           SELECT 1 FROM space_role_assignments sra
           WHERE sra.principal_type = 'user' AND sra.principal_id = us.user_id::TEXT
         )`,
    );

    for (const { user_id } of users.rows) {
      try {
        await syncUser(user_id);
      } catch (err) {
        logger.error({ err, userId: user_id }, 'Background sync failed for user');
      }
    }
    await expireUnverifiedSpaceGrants();
    return users.rows.length;
  } catch (err) {
    logger.error({ err }, 'Background sync worker error');
    return 0;
  } finally {
    clearInterval(heartbeat);
    await releaseSyncLock(lockId);
  }
}

/**
 * Start the background sync worker.
 */
export function startSyncWorker(intervalMinutes = 15): void {
  if (syncIntervalHandle) return;

  const intervalMs = intervalMinutes * 60 * 1000;

  syncIntervalHandle = setInterval(async () => {
    const lockId = await acquireSyncLock();
    if (!lockId) return; // another process holds the lock

    // Keep the lock alive for the whole run so long syncs don't let the fixed
    // TTL expire and admit a second concurrent worker (#906).
    const heartbeat = setInterval(() => {
      void renewSyncLock(lockId);
    }, SYNC_LOCK_RENEW_INTERVAL_MS);

    try {
      // Users with a configured, switched-on connection and RBAC space assignments
      const users = await query<{ user_id: string }>(
        `SELECT DISTINCT us.user_id FROM user_settings us
         WHERE us.confluence_url IS NOT NULL AND us.confluence_pat IS NOT NULL
           AND us.confluence_enabled
           AND EXISTS (
             SELECT 1 FROM space_role_assignments sra
             WHERE sra.principal_type = 'user' AND sra.principal_id = us.user_id::TEXT
           )`,
      );

      for (const { user_id } of users.rows) {
        try {
          await syncUser(user_id);
        } catch (err) {
          logger.error({ err, userId: user_id }, 'Background sync failed for user');
        }
      }
      await expireUnverifiedSpaceGrants();
    } catch (err) {
      logger.error({ err }, 'Background sync worker error');
    } finally {
      clearInterval(heartbeat);
      await releaseSyncLock(lockId);
    }
  }, intervalMs);

  logger.info({ intervalMinutes }, 'Background sync worker started');
}

/**
 * Stop the background sync worker.
 */
export function stopSyncWorker(): void {
  if (syncIntervalHandle) {
    clearInterval(syncIntervalHandle);
    syncIntervalHandle = null;
    logger.info('Background sync worker stopped');
  }
}

/**
 * Server-startup bootstrap: pre-populate the SSRF allowlist with all
 * Confluence URLs already stored in user_settings.
 *
 * This is best-effort — a database failure is logged as a warning and
 * startup continues. The ConfluenceClient constructor self-registers its
 * base URL on every sync cycle, so each sync will still work even if this
 * bootstrap query fails.
 *
 * Placed here for co-location with other Confluence credential queries;
 * it is not sync logic but startup sequence logic.
 */
export async function bootstrapSsrfAllowlist(): Promise<void> {
  try {
    const result = await query<{ confluence_url: string }>(
      'SELECT DISTINCT confluence_url FROM user_settings WHERE confluence_url IS NOT NULL',
    );
    for (const row of result.rows) {
      // Silent variant: bootstrap on every pod is expected; re-broadcasting
      // N add events on every startup would just be noise.
      addAllowedBaseUrlSilent(row.confluence_url);
    }
    logger.info({ count: result.rows.length }, 'SSRF allowlist bootstrapped from user_settings');
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Failed to bootstrap SSRF allowlist from user_settings — allowlist will be populated lazily on first sync',
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────
//  Test-only exports (EE #112 Phase C)
// ─────────────────────────────────────────────────────────────────────────
// These helpers stay private to the module for production callers — they
// are only invoked indirectly via `syncUser`/`syncPage`. The integration
// test file reaches into them directly so the test matrix (inheritance,
// ancestor cache, stale sweep, unmapped principals) can exercise each
// branch without spinning up an entire Confluence sync harness.
export const __internal = {
  syncPageRestrictions,
  sweepStaleConfluenceAces,
  computeEffectivePageReadRestrictions,
  // Exposed for the EE #118 conflict-detection integration tests so the
  // policy branches can be exercised directly against a real Postgres
  // (with the real `pending_sync_versions` table, the real `pages`
  // trigger from #305, and the real `FOR UPDATE` lock semantic) without
  // having to stub a Confluence client + attachment handler + version-
  // snapshot writer just to reach this branch via syncUser.
  applyConflictPolicyForExistingPage,
  // Exposed for the #706 deletion-reconciliation integration tests so the
  // live-id listing + per-candidate 404 confirmation + revival cross-check
  // can be exercised against a real Postgres (real `pages` rows, real
  // soft-delete + count tracking) with only the ConfluenceClient stubbed.
  detectDeletedPages,
  // Exposed for the #766 delete-atomicity integration tests: after a
  // post-upstream local failure the row is left soft-deleted, and the test
  // proves the standard sync lifecycle (30-day purge, with its upstream
  // gone-confirmation) converges it fully without driving an entire
  // syncSpace run.
  purgeDeletedPages,
  // Exposed for the #853 trashed-upsert integration tests: prove that a page
  // Confluence reports as trashed (200 `status: 'trashed'`) or gone (404) on
  // the per-page fetch is NOT re-materialised locally by the upsert path,
  // without having to drive an entire syncSpace/syncUser walk.
  syncPage,
  // Exercise incremental attachment recovery through the real page policy.
  syncMissingAttachments,
  // Exposed for the #860 incremental-vs-full decision test: prove that after a
  // completed sync the metadata upsert does not overwrite last_synced, so a
  // >24h-stale space still takes the full-sync branch (getAllPagesInSpace)
  // rather than the incremental one (getModifiedPages).
  syncSpace,
};
