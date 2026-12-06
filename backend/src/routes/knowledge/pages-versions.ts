import type { PoolClient } from 'pg';
import { FastifyInstance } from 'fastify';
import { query } from '../../core/db/postgres.js';
import { isVersionPlaceholderTitle, livePageVersion, utf8Sha256 } from '../../core/services/version-snapshot.js';
import {
  getVersionHistory,
  getVersion,
  getSemanticDiff,
  restoreVersion,
  type RestoreResult,
} from '../../domains/knowledge/services/version-tracker.js';
import { getUserAccessibleSpaces, userCanAccessPage, userCanEditPage } from '../../core/services/rbac-service.js';
import { visiblePagesPredicate } from '../../core/services/page-visibility.js';
import { isConfluenceEnabled } from '../../core/services/confluence-integration.js';
import { getClientForUser } from '../../domains/confluence/services/sync-service.js';
import { type ConfluenceClient } from '../../domains/confluence/services/confluence-client.js';
import { ConfluenceRedirectError } from '../../domains/confluence/services/confluence-withheld-error.js';
import { CONFLUENCE_DISABLED_MESSAGE } from '../../domains/confluence/services/standalone-mode.js';
import {
  AS_SAVED_RESTORE_DERIVATION_FEATURES,
  deriveRestoreStorageFromInputs,
  describeConfluencePagePut,
  publishConfluencePagePut,
  registerConfluencePagePutIntentReconcilers,
  restoreDerivationInputs,
} from '../../domains/confluence/services/page-put-intent-reconciler.js';
import { ALL_STORAGE_DERIVATION_FEATURES, type StorageDerivationFeatures } from '../../core/services/storage-derivation.js';
import { CARRIER_RECONCILE_MAX_UNITS } from '../../core/services/confluence-carrier-reconcile.js';
import {
  logRestoreCarriers,
  reconcileRestoreCarriers,
  restoreCarrierSummary,
  restoreCarrierWarning,
  restoreEvidenceExclusion,
  unverifiedRestoreWarning,
  type RestoreCarrierSummary,
} from '../../core/services/confluence-carrier-recovery.js';
import { ConfluenceStorageRefusedError } from '../../core/services/confluence-storage-reader.js';
import {
  confirmPagePublication,
  pagePublicationReceipt,
} from '../../domains/confluence/services/ordinary-page-write-reconciler.js';
import {
  backfillVersionHistory,
  getHistoricalBody,
} from '../../domains/confluence/services/version-backfill.js';
import { logAuditEvent } from '../../core/services/audit-service.js';
import { sqlStateOf } from '../../core/db/sanitized-database-error.js';
import { logger } from '../../core/utils/logger.js';
import { emitWebhookEvent } from '../../core/services/webhook-emit-hook.js';
import { RedisCache } from '../../core/services/redis-cache.js';
import { toPageIdInt4 } from '../../core/utils/page-id-text.js';
import { invalidateCollabDocAfterBodyWrite, rejectIfLiveCollabRoom } from '../../core/services/collab-guard.js';
import {
  assertNoPendingSyncConflict,
  cancelPageWriteIntentBeforeEffect,
  completePageWriteIntent,
  getPageWriterRuntimeId,
  inTransaction,
  lockPageLifecycle,
  lockPageWriterRuntime,
  PageWriteError,
  releaseRolledBackPageWriteIntent,
  reservePageWriteIntentInTransaction,
  runPageWriteIntentEffect,
  withPageWriteTransaction,
  type PageWriteIntent,
} from '../../core/services/page-write-admission.js';
import {
  RestoreVersionSchema,
  RestoreVersionResponseSchema,
  PageVersionsResponseSchema,
  PageVersionDetailSchema,
  PageVersionSourceSchema,
  PageSemanticDiffRequestSchema,
  type PageVersionSource,
  type RestoreCarrierWarning,
  type VersionBackfillStatus,
} from '@compendiq/contracts';
import { z } from 'zod';

const IdParamSchema = z.object({ id: z.string().min(1) });
const VersionParamSchema = z.object({ id: z.string().min(1), version: z.coerce.number().int().positive() });
const VersionSourceQuerySchema = z.object({ source: PageVersionSourceSchema.optional() });

function versionSource(fastify: FastifyInstance, page: PageContext, query: unknown): PageVersionSource {
  const { source } = VersionSourceQuerySchema.parse(query);
  if (source === undefined && page.source === 'confluence') {
    throw fastify.httpErrors.badRequest('Version source is required for Confluence pages');
  }
  return source ?? 'local';
}

const RESTORE_STALE_MESSAGE =
  'Page has been modified since you loaded it. Please refresh and try again.';

function throwPublicRestoreError(fastify: FastifyInstance, error: unknown): never {
  if (error instanceof PageWriteError && error.reason === 'current_version') {
    throw fastify.httpErrors.badRequest(error.message);
  }
  if (error instanceof PageWriteError && error.reason === 'stale_content_revision') {
    throw fastify.httpErrors.conflict(RESTORE_STALE_MESSAGE);
  }
  throw error;
}

/**
 * The answer to a restore whose Confluence address redirects (#2146). Fixed:
 * where the redirect points is received data and is never read. It claims
 * what holds in every case: no update was sent and the live page is as it
 * was. A history row known by its metadata only may have been filled by a
 * first read that was answered before a later one met the redirect.
 */
const RESTORE_REDIRECT_MESSAGE =
  'The Confluence address stored for this connection answers with a redirect. Version restores do not follow '
  + 'redirects. No update was sent and the live page was not changed. The connection must be set to the final '
  + 'Confluence address; ask an administrator if you cannot change it.';

/**
 * Refuse a restore that learned, before it reserved anything, that its
 * destination redirects (#2146). A redirect met later, on the PUT or after
 * it, leaves a dispatched intent of unknown outcome; met here it leaves no
 * intent and no update. `request` names which request of the restore was
 * answered 3xx.
 */
function refuseRedirectedRestore(
  fastify: FastifyInstance,
  pageId: number,
  request: 'lazy_fill' | 'evidence' | 'probe',
): never {
  logger.warn(
    { pageId, request, responseClass: 'redirect' },
    'Version restore refused: the Confluence address answers with a redirect',
  );
  throw fastify.httpErrors.conflict(RESTORE_REDIRECT_MESSAGE);
}

/**
 * #780: the underlying backfill error is rendered inside the Version History
 * dialog, so make it dialog-safe before embedding: collapse all whitespace
 * runs (incl. newlines) to single spaces, trim, and cap the length with an
 * ellipsis. Returns '' (no parenthesised suffix) when there is nothing usable.
 */
const BACKFILL_REASON_MAX_CHARS = 200;
function formatBackfillFailureReason(err: unknown): string {
  if (!(err instanceof Error) || !err.message) return '';
  const collapsed = err.message.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const capped =
    collapsed.length > BACKFILL_REASON_MAX_CHARS
      ? `${collapsed.slice(0, BACKFILL_REASON_MAX_CHARS).trimEnd()}…`
      : collapsed;
  return ` (${capped})`;
}

/** Resolved page identity + the fields needed for RBAC and Confluence push. */
interface PageContext {
  id: number;
  confluenceId: string | null;
  source: string;
  spaceKey: string | null;
  title: string;
  version: number;
  remoteVersion: number;
  liveSource: PageVersionSource;
  contentRevision: string;
  lifecycleRevision: string;
}

/**
 * `evidenceDestinationId` is set for a restore that recovered carriers from
 * evidence (#2146): the connection resolved here must lead to the destination
 * that evidence was read from, or nothing is sent or read back through it.
 */
async function currentRestoreClient(
  client: PoolClient,
  intent: PageWriteIntent,
  context: PageContext,
  userId: string,
  evidenceDestinationId: string | null,
): Promise<ConfluenceClient> {
  const actor = await client.query(
    'SELECT 1 FROM users WHERE id = $1 AND deactivated_at IS NULL',
    [userId],
  );
  if (actor.rowCount !== 1) {
    throw new PageWriteError(403, 'not_authorized', 'Not authorized to restore this page');
  }
  const page = await client.query<{
    version: number;
    remote_version: number | null;
    local_modified_at: Date | null;
    source: string;
    confluence_id: string | null;
    space_key: string | null;
    contentRevision: string;
    lifecycleRevision: string;
  }>(
    `SELECT version, remote_version, local_modified_at, source, confluence_id, space_key,
            content_revision::text AS "contentRevision",
            lifecycle_revision::text AS "lifecycleRevision"
       FROM pages
      WHERE id = $1 AND deleted_at IS NULL
      FOR UPDATE`,
    [context.id],
  );
  const current = page.rows[0];
  if (!current) throw new PageWriteError(404, 'page_not_found', 'Page not found');
  const admittedRevision = intent.revisions[context.id];
  if (
    !admittedRevision ||
    current.contentRevision !== admittedRevision.contentRevision ||
    current.lifecycleRevision !== admittedRevision.lifecycleRevision ||
    current.version !== context.version ||
    (current.remote_version ?? current.version) !== context.remoteVersion ||
    livePageVersion(current).source !== context.liveSource ||
    current.source !== 'confluence' ||
    current.confluence_id !== context.confluenceId
  ) {
    throw new PageWriteError(
      409,
      'stale_content_revision',
      'Page has been modified since you loaded it. Please refresh and try again.',
    );
  }
  const spaces = await getUserAccessibleSpaces(userId, client);
  if (
    !current.space_key ||
    !spaces.includes(current.space_key) ||
    !(await userCanAccessPage(userId, context.id, client))
  ) {
    throw new PageWriteError(403, 'not_authorized', 'Access denied to this space');
  }
  if (!(await isConfluenceEnabled(userId, client))) {
    throw new PageWriteError(
      409,
      'confluence_integration_disabled',
      CONFLUENCE_DISABLED_MESSAGE,
    );
  }
  const confluence = await getClientForUser(userId, client);
  if (!confluence || (evidenceDestinationId !== null && confluence.destinationId !== evidenceDestinationId)) {
    throw new PageWriteError(
      409,
      'confluence_connection_changed',
      'Confluence credentials changed before the remote write',
    );
  }
  // #2146: the PUT and its readback can be answered with what the restore recovered from the
  // evidence. Every provider call through this client reports a status and class, never the answer.
  return confluence.withResponseTextWithheld();
}

/** What a Confluence-mode restore sends and says about the carriers of its target (#2146). */
interface RestoreCarrierPlan {
  /** The historical HTML to derive: as saved, or with recovered carriers. */
  html: string;
  /** The evidence the recovered HTML came from; null unless recovery changed the HTML. */
  evidence: { storage: string; destinationId: string } | null;
  warning: RestoreCarrierWarning | null;
  summary: RestoreCarrierSummary;
  /**
   * Whether the evidence read reached Confluence: `not_sent` (a gate before
   * it, or no rate-limit token), `sent` (any answer or failure that is not a
   * redirect) or `redirect` (answered 3xx; the restore is refused).
   */
  evidenceRead: 'not_sent' | 'sent' | 'redirect';
}

/**
 * Decide whether the carriers of a restore target can be recovered (#2146),
 * as separate gates in this order: the snapshot was stored with the digest of
 * its storage; it is within the bound and holds no draw.io wrapper; the
 * actor's connection has a destination identity; one bounded read of that
 * exact version with the actor's own client answers; its storage has that
 * digest; and it explains the whole snapshot. A gate that does not hold sends
 * the version as saved and says so; nothing is reconstructed from the live
 * page. Never throws for a failed read and logs nothing.
 */
async function planRestoreCarriers(input: {
  confluence: ConfluenceClient;
  confluenceId: string;
  spaceKey: string | null;
  targetVersion: number;
  targetSource: PageVersionSource;
  /** Whether the target is the version Confluence currently serves. */
  targetIsRemoteCurrent: boolean;
  targetHtml: string;
  sourceStorageSha256: string | null;
}): Promise<RestoreCarrierPlan> {
  const { targetHtml } = input;
  const asSaved = (
    reason: Parameters<typeof unverifiedRestoreWarning>[0],
    evidence: string,
    evidenceRead: RestoreCarrierPlan['evidenceRead'] = 'not_sent',
  ): RestoreCarrierPlan => ({
    html: targetHtml,
    evidence: null,
    warning: unverifiedRestoreWarning(reason),
    summary: restoreCarrierSummary(evidence, null, false),
    evidenceRead,
  });
  const exclusion = restoreEvidenceExclusion({
    source: input.targetSource,
    sourceStorageSha256: input.sourceStorageSha256,
    bodyHtml: targetHtml,
  });
  if (exclusion) return asSaved(exclusion, exclusion);
  const destinationId = input.confluence.destinationId;
  if (destinationId === null) return asSaved('evidence_unavailable', 'no_destination');
  const read = await input.confluence.readStorageEvidence(input.confluenceId, input.targetVersion, {
    current: input.targetIsRemoteCurrent,
    maxStorageUnits: CARRIER_RECONCILE_MAX_UNITS,
  });
  // A redirect is for the caller to refuse; this plan of it is never used.
  if (read.class === 'redirect') return asSaved('evidence_unavailable', read.class, 'redirect');
  if (read.class !== 'ok') {
    return asSaved(
      read.class === 'too_large' ? 'too_large' : 'evidence_unavailable',
      read.class,
      read.class === 'quota_exhausted' ? 'not_sent' : 'sent',
    );
  }
  if (utf8Sha256(read.storage) !== input.sourceStorageSha256) return asSaved('provenance_mismatch', 'digest_mismatch', 'sent');
  const reconciled = reconcileRestoreCarriers({
    targetHtml,
    evidenceStorage: read.storage,
    confluenceId: input.confluenceId,
    spaceKey: input.spaceKey,
    features: ALL_STORAGE_DERIVATION_FEATURES,
  });
  return {
    html: reconciled.html,
    evidence: reconciled.changed ? { storage: read.storage, destinationId } : null,
    warning: restoreCarrierWarning(reconciled.report),
    summary: restoreCarrierSummary('ok', reconciled.report, reconciled.changed),
    evidenceRead: 'sent',
  };
}

/** The fixed failure of a reservation whose COMMIT failed: it replaces the database error wherever it is reported. */
const RESTORE_RESERVATION_UNKNOWN_MESSAGE = 'Version restore reservation has an unknown commit outcome';

export async function pagesVersionRoutes(fastify: FastifyInstance) {
  registerConfluencePagePutIntentReconcilers();
  fastify.addHook('onRequest', fastify.authenticate);

  const cache = new RedisCache(fastify.redis);

  /**
   * Resolve the `:id` route param (numeric PK or legacy confluence_id) to a
   * live page the caller may read under the list definition
   * (`visiblePagesPredicate`: space access, standalone ownership or sharing,
   * and page restrictions).
   *
   * Returns `null` when the page doesn't exist OR the caller may not read it,
   * so an unreadable page is indistinguishable from a missing one.
   */
  async function resolveAndAuthorize(userId: string, id: string): Promise<PageContext | null> {
    const primaryKey = toPageIdInt4(id);
    const accessibleSpaces = await getUserAccessibleSpaces(userId);
    const result = await query<{
      id: number;
      confluence_id: string | null;
      space_key: string | null;
      source: string;
      title: string;
      version: number;
      remote_version: number | null;
      local_modified_at: Date | null;
      contentRevision: string;
      lifecycleRevision: string;
    }>(
      `SELECT cp.id, cp.confluence_id, cp.space_key, cp.source,
              cp.version, cp.remote_version, cp.local_modified_at, cp.title,
              cp.content_revision::text AS "contentRevision",
              cp.lifecycle_revision::text AS "lifecycleRevision"
         FROM pages cp
        WHERE ${primaryKey !== null ? 'cp.id = $1' : 'cp.confluence_id = $1'}
          AND cp.deleted_at IS NULL
          AND ${visiblePagesPredicate(2, 3)}`,
      [primaryKey ?? id, accessibleSpaces, userId],
    );
    if (result.rows.length === 0) return null;
    const page = result.rows[0]!;

    return {
      id: page.id,
      confluenceId: page.confluence_id,
      source: page.source,
      spaceKey: page.space_key,
      title: page.title,
      version: page.version,
      remoteVersion: page.remote_version ?? page.version,
      liveSource: livePageVersion(page).source,
      contentRevision: page.contentRevision,
      lifecycleRevision: page.lifecycleRevision,
    };
  }

  // GET /api/pages/:id/versions - list version history
  fastify.get('/pages/:id/versions', async (request) => {
    const { id } = IdParamSchema.parse(request.params);
    const userId = request.userId;

    const ctx = await resolveAndAuthorize(userId, id);
    if (!ctx) return PageVersionsResponseSchema.parse({ versions: [], pageId: id });

    // #722: Best-effort backfill of Confluence version list on dialog open.
    // #763: the outcome is surfaced as `backfillStatus` so the UI can tell
    // "history is complete" from "historical import never ran / failed"
    // instead of silently rendering an incomplete list. Stays undefined for
    // standalone pages, where no Confluence backfill applies.
    let backfillStatus: VersionBackfillStatus | undefined;
    let backfillDetail: string | undefined;
    if (ctx.source === 'confluence' && ctx.confluenceId && !(await isConfluenceEnabled(userId))) {
      // #1623: Confluence off = standalone mode. The import is not supposed to
      // run, so it is answered BEFORE `getClientForUser` — no credential
      // lookup, no PAT decryption, nothing contacted. This is a deliberate
      // choice rather than a configuration gap, which is why it is its own
      // status and why the detail never asks for a URL or a PAT: the page
      // keeps its local history and stays fully usable.
      backfillStatus = 'skipped_confluence_off';
      backfillDetail =
        'The Confluence integration is off, so historical versions were not imported — the history below is this page’s local history.';
    } else if (ctx.source === 'confluence' && ctx.confluenceId) {
      // Two distinct failure paths: constructing the client (stored-credential
      // lookup / PAT decryption) throwing means Confluence was never contacted,
      // so the detail points at the stored credentials rather than the import.
      let client: Awaited<ReturnType<typeof getClientForUser>> = null;
      try {
        client = await getClientForUser(userId);
      } catch (err) {
        backfillStatus = 'failed';
        backfillDetail =
          'Your stored Confluence credentials could not be used, so historical versions were not imported — the list below may be incomplete. Re-save your PAT in Settings → Confluence.';
        request.log.warn({ err, pageId: id }, '#763: version backfill skipped (Confluence client construction failed)');
      }
      if (client) {
        try {
          await backfillVersionHistory(ctx.id, ctx.confluenceId, client);
          backfillStatus = 'ok';
        } catch (err) {
          backfillStatus = 'failed';
          // #780: include the underlying Confluence error so the dialog shows
          // WHY the import failed (e.g. endpoint missing, permissions) instead
          // of a bare generic hint that leaves the user guessing. Sanitized
          // (single-line, length-capped) for the dialog surface.
          const reason = formatBackfillFailureReason(err);
          backfillDetail =
            `Importing historical versions from Confluence failed — the list below may be incomplete.${reason}`;
          request.log.warn({ err, pageId: id }, '#722: version backfill failed (Confluence unavailable)');
        }
      } else if (backfillStatus === undefined) {
        backfillStatus = 'skipped_no_credentials';
        backfillDetail =
          'No Confluence credentials are configured for your account, so historical versions could not be imported. Add your Confluence URL and PAT in Settings → Confluence.';
      }
    }

    const versions = await getVersionHistory(ctx.id);

    // Also include the current live version (not stored in page_versions until
    // it's superseded), surfaced as `isCurrent`.
    const currentResult = await query<{
      version: number;
      source: string;
      remote_version: number | null;
      local_modified_at: Date | null;
      title: string;
      last_modified_at: Date | null;
    }>(
      'SELECT version, source, remote_version, local_modified_at, title, last_modified_at FROM pages WHERE id = $1 AND deleted_at IS NULL',
      [ctx.id],
    );

    const currentVersion = currentResult.rows[0]
      ? {
          ...livePageVersion(currentResult.rows[0]),
          title: currentResult.rows[0].title,
          // #724: use real last_modified_at; null means never synced — don't substitute now()
          editedAt: currentResult.rows[0].last_modified_at?.toISOString() ?? null,
          syncedAt: currentResult.rows[0].last_modified_at?.toISOString() ?? null,
          author: null,
          message: null,
          isCurrent: true,
        }
      : null;

    // The live row shadows only the snapshot in the same namespace and number.
    const historical = versions.filter(
      (v) => !currentVersion || v.versionNumber !== currentVersion.versionNumber || v.source !== currentVersion.source,
    );

    return PageVersionsResponseSchema.parse({
      versions: [
        ...(currentVersion ? [currentVersion] : []),
        ...historical.map((v) => ({
          versionNumber: v.versionNumber,
          source: v.source,
          title: v.title,
          editedAt: v.editedAt?.toISOString() ?? null,
          syncedAt: v.syncedAt.toISOString(),
          author: v.author ?? null,
          message: v.message ?? null,
          isCurrent: false,
        })),
      ],
      pageId: id,
      backfillStatus,
      backfillDetail,
    });
  });

  // GET /api/pages/:id/versions/:version - get specific version
  fastify.get('/pages/:id/versions/:version', async (request) => {
    const { id, version: versionNum } = VersionParamSchema.parse(request.params);
    const userId = request.userId;

    const ctx = await resolveAndAuthorize(userId, id);
    if (!ctx) throw fastify.httpErrors.notFound('Page not found');
    const source = versionSource(fastify, ctx, request.query);

    // Check if requesting current version
    const currentResult = await query<{
      version: number;
      source: string;
      remote_version: number | null;
      local_modified_at: Date | null;
      title: string;
      body_html: string;
      body_text: string;
    }>(
      'SELECT version, source, remote_version, local_modified_at, title, body_html, body_text FROM pages WHERE id = $1 AND deleted_at IS NULL',
      [ctx.id],
    );

    const current = currentResult.rows[0];
    const live = current && livePageVersion(current);
    if (current && live?.source === source && live.versionNumber === versionNum) {
      return PageVersionDetailSchema.parse({
        confluenceId: ctx.confluenceId,
        ...live,
        title: current.title,
        bodyHtml: current.body_html,
        bodyText: current.body_text,
        isCurrent: true,
      });
    }

    // Get from version history
    const pageVersion = await getVersion(ctx.id, versionNum, { source });
    if (!pageVersion) {
      throw fastify.httpErrors.notFound(`Version ${versionNum} not found`);
    }

    // #722: Lazy-fetch the historical body from Confluence if we stored only metadata.
    let { bodyHtml, bodyText } = pageVersion;
    if (bodyHtml === null && source === 'confluence' && ctx.source === 'confluence' && ctx.confluenceId) {
      try {
        const client = await getClientForUser(userId);
        if (client) {
          const fetched = await getHistoricalBody(ctx.id, ctx.confluenceId, versionNum, client);
          bodyHtml = fetched.bodyHtml;
          bodyText = fetched.bodyText;
        }
      } catch (err) {
        request.log.warn({ err, pageId: id, version: versionNum }, '#722: lazy body fetch failed');
      }
    }

    return PageVersionDetailSchema.parse({
      confluenceId: pageVersion.confluenceId,
      versionNumber: pageVersion.versionNumber,
      source: pageVersion.source,
      title: pageVersion.title,
      bodyHtml,
      bodyText,
      editedAt: pageVersion.editedAt?.toISOString() ?? null,
      syncedAt: pageVersion.syncedAt?.toISOString() ?? null,
      author: pageVersion.author,
      message: pageVersion.message,
      isCurrent: false,
    });
  });

  // POST /api/pages/:id/versions/semantic-diff - AI-generated diff between two versions
  fastify.post('/pages/:id/versions/semantic-diff', async (request) => {
    const { id } = IdParamSchema.parse(request.params);
    const userId = request.userId;
    // `model` is an optional client override. When omitted, getSemanticDiff
    // resolves the `chat` use-case server-side (ADR-021) — we deliberately do
    // NOT inject a hardcoded legacy default here, which would otherwise force a
    // model the configured provider may not host (issue #718 / PR #725 regression).
    const ctx = await resolveAndAuthorize(userId, id);
    if (!ctx) throw fastify.httpErrors.notFound('Page not found');
    const { v1, v2, model } = PageSemanticDiffRequestSchema.parse(request.body);

    // #722/#724: pass the Confluence client so getSemanticDiff can lazily fetch
    // bodies for backfilled (metadata-only) versions — otherwise they diff as
    // empty strings and the LLM reports "all content removed".
    let client: Awaited<ReturnType<typeof getClientForUser>> | null = null;
    if (ctx.source === 'confluence' && ctx.confluenceId) {
      try {
        client = await getClientForUser(userId);
      } catch (err) {
        request.log.warn({ err, pageId: id }, '#722: semantic-diff client unavailable');
      }
    }

    const diff = await getSemanticDiff(ctx.id, v1, v2, model, ctx.confluenceId, client, userId);
    return { diff, v1, v2, pageId: id };
  });

  // POST /api/pages/:id/versions/:version/restore - revert to an older version
  //
  // Confluence-style, non-destructive: the current live state becomes ordinary
  // history and the target becomes a NEW live version. A Confluence-sourced
  // restore writes upstream first under a durable intent, then atomically
  // adopts the accepted version locally; an unknown remote outcome never
  // advances local authored state or clears the intent. RBAC + the
  // optimistic-version guard mirror PUT /pages/:id.
  fastify.post('/pages/:id/versions/:version/restore', async (request) => {
    const { id, version: targetVersion } = VersionParamSchema.parse(request.params);
    const { version: expectedVersion } = RestoreVersionSchema.parse(request.body ?? {});
    const userId = request.userId;

    const ctx = await resolveAndAuthorize(userId, id);
    if (!ctx) throw fastify.httpErrors.notFound('Page not found');
    const targetSource = versionSource(fastify, ctx, request.query);

    // #1623: the local write has no Confluence-side authority, so it applies
    // the PUT /pages/:id rule itself — page access AND edit rights (a role on
    // the page's space, plus an ACE on a restricted page) — here, before the
    // collab-room 409, and again under the page fence. A caller's own
    // integration toggle must not skip the page authority
    // `currentRestoreClient` re-checks remotely.
    const staysLocal = ctx.source !== 'confluence' || !(await isConfluenceEnabled(userId));
    const canWritePageLocally = async (client?: PoolClient): Promise<boolean> =>
      (await userCanAccessPage(userId, ctx.id, client))
      && (await userCanEditPage(userId, ctx.id, client));
    if (staysLocal && !(await canWritePageLocally())) {
      throw fastify.httpErrors.forbidden('Not authorized to edit this page');
    }

    // Preserve the existing early UX error. The durable admission check below
    // is authoritative and closes the cross-process/freeze race.
    await rejectIfLiveCollabRoom(ctx.id, (m) => fastify.httpErrors.conflict(m));

    // A lazy Confluence read also counts as provider work during a restore.
    if (!staysLocal) await assertNoPendingSyncConflict([ctx.id]);

    if (targetVersion === ctx.version && targetSource === ctx.liveSource) {
      throw fastify.httpErrors.badRequest('Cannot restore the current version');
    }

    // Metadata-only history rows may be filled by a remote READ. Analysis and
    // historical reads remain available while frozen; no authored state is
    // mutated here, and restore admission still happens before any remote write.
    // #2146: only for a request that decided above to go to Confluence. The
    // client resolution reads the integration toggle again, so without this
    // a request already committed to local mode could contact Confluence
    // when the integration is switched on in between.
    const targetBody = staysLocal ? null : await getVersion(ctx.id, targetVersion, { source: targetSource });
    // Whether a request of this restore reached Confluence before the reservation (#2146).
    let lazyFillSent = false;
    if (targetBody?.bodyHtml === null && targetSource === 'confluence' && ctx.source === 'confluence' && ctx.confluenceId) {
      const historyClient = await getClientForUser(userId);
      if (historyClient) {
        // #2146: as for the PUT below, the answer of this read is not reported.
        await getHistoricalBody(ctx.id, ctx.confluenceId, targetVersion, historyClient.withResponseTextWithheld())
          .catch((error: unknown) => {
            if (error instanceof ConfluenceRedirectError) refuseRedirectedRestore(fastify, ctx.id, 'lazy_fill');
            throw error;
          });
        lazyFillSent = true;
      }
    }

    let pushedToConfluence = false;
    let result: RestoreResult | null;
    let carriers: RestoreCarrierPlan | null = null;

    if (staysLocal) {
      try {
        result = await withPageWriteTransaction([ctx.id], async (client) => {
          const actor = await client.query(
            'SELECT 1 FROM users WHERE id = $1 AND deactivated_at IS NULL',
            [userId],
          );
          if (actor.rowCount !== 1 || !(await canWritePageLocally(client))) {
            throw fastify.httpErrors.forbidden('Not authorized to edit this page');
          }
          return restoreVersion(ctx.id, targetVersion, {
            client,
            actorId: userId,
            expectedVersion,
            source: targetSource,
          });
        });
      } catch (error) {
        throwPublicRestoreError(fastify, error);
      }
    } else {
      if (!ctx.confluenceId) throw fastify.httpErrors.badRequest('Page is missing confluence_id');
      // Preserve the existing early configuration error. The admitted resolver
      // below re-reads mode and credentials from its held transaction.
      const evidenceClient = await getClientForUser(userId);
      if (!evidenceClient) {
        throw fastify.httpErrors.badRequest('Confluence not configured');
      }

      const intendedHistorical = await getVersion(ctx.id, targetVersion, { source: targetSource });
      if (!intendedHistorical) {
        throw fastify.httpErrors.notFound(`Version ${targetVersion} not found`);
      }
      if (intendedHistorical.bodyHtml === null) {
        throw fastify.httpErrors.conflict('Historical version body is unavailable');
      }
      // #1751: tasks keep the ids Confluence has. #2146: that storage and the
      // row's task shape are pinned with the intent, so they must be those of
      // the revision the intent reserves; publication derives from the pin.
      const current = await query<{
        body_storage: string | null;
        body_html: string | null;
        space_key: string | null;
        contentRevision: string;
      }>(
        `SELECT body_storage, body_html, space_key, content_revision::text AS "contentRevision"
           FROM pages WHERE id = $1 AND deleted_at IS NULL`,
        [ctx.id],
      );
      const live = current.rows[0];
      if (!live || live.contentRevision !== ctx.contentRevision) {
        throw fastify.httpErrors.conflict(RESTORE_STALE_MESSAGE);
      }
      const inputs = restoreDerivationInputs(live);
      // #2146: carriers the saved version lost are recovered only from
      // Confluence's own storage of that version, read once, before any lock
      // and before the intent.
      const plan = await planRestoreCarriers({
        confluence: evidenceClient,
        confluenceId: ctx.confluenceId,
        spaceKey: live.space_key,
        targetVersion,
        targetSource,
        targetIsRemoteCurrent: targetSource === 'confluence' && targetVersion === ctx.remoteVersion,
        targetHtml: intendedHistorical.bodyHtml,
        sourceStorageSha256: intendedHistorical.sourceStorageSha256,
      });
      // #2146: an address that redirects is refused here, before anything is
      // reserved or sent. The lazy fill above and the evidence read have
      // asked already when they were sent; a restore that sent neither asks
      // once, for the resource its PUT goes to.
      if (plan.evidenceRead === 'redirect') refuseRedirectedRestore(fastify, ctx.id, 'evidence');
      if (
        !lazyFillSent && plan.evidenceRead === 'not_sent'
        && await evidenceClient.withResponseTextWithheld().answersWithRedirect(ctx.confluenceId)
      ) {
        refuseRedirectedRestore(fastify, ctx.id, 'probe');
      }
      // #1953: the intent records the storage-derivation features in force
      // here, and publication derives with that record. `restore-carriers` is
      // recorded, and the evidence pinned, only when recovery changed the HTML.
      let derivationFeatures: StorageDerivationFeatures = AS_SAVED_RESTORE_DERIVATION_FEATURES;
      let recoveredStorage: string | null = null;
      if (plan.evidence) {
        try {
          recoveredStorage = deriveRestoreStorageFromInputs(plan.html, inputs, ALL_STORAGE_DERIVATION_FEATURES);
          derivationFeatures = ALL_STORAGE_DERIVATION_FEATURES;
        } catch (error) {
          // The write-back refuses the recovered HTML: fall back to the
          // version as saved, which must derive on its own or the restore
          // fails as it always did.
          if (!(error instanceof ConfluenceStorageRefusedError)) throw error;
        }
      }
      carriers = recoveredStorage !== null || !plan.evidence
        ? plan
        : {
          ...plan,
          html: intendedHistorical.bodyHtml,
          evidence: null,
          warning: unverifiedRestoreWarning('evidence_unreadable'),
          summary: { ...plan.summary, recovered: {} },
        };
      const pinnedEvidence = carriers.evidence;
      const storageBody = recoveredStorage
        ?? deriveRestoreStorageFromInputs(intendedHistorical.bodyHtml, inputs, derivationFeatures);
      // The live title comes from the same read as the revision pinned by
      // the intent. Placeholder restores keep that title through publication.
      const restoredTitle = isVersionPlaceholderTitle(intendedHistorical.title, targetVersion)
        ? ctx.title
        : intendedHistorical.title;
      const publication = describeConfluencePagePut({
        kind: 'page.version_restore',
        actorId: userId,
        pageId: ctx.id,
        confluenceId: ctx.confluenceId,
        title: restoredTitle,
        bodyStorage: storageBody,
        expectedRemoteVersion: ctx.remoteVersion,
        expectedLocalVersion: ctx.version,
        targetVersion,
        targetSource,
        derivationFeatures,
      });
      // The intent and its pinned inputs commit together or not at all.
      const runtimeId = await getPageWriterRuntimeId();
      let reserved: PageWriteIntent | null = null;
      let commitMayHaveBeenSent = false;
      let pinWriteFailure: string | null = null;
      let intent: PageWriteIntent;
      try {
        intent = await inTransaction(async (reservationClient) => {
          await lockPageWriterRuntime(reservationClient, runtimeId);
          await lockPageLifecycle(reservationClient, [ctx.id]);
          const reservation = await reservePageWriteIntentInTransaction(reservationClient, {
            pageIds: [ctx.id],
            kind: publication.kind,
            actorId: userId,
            expectedRevisions: {
              [ctx.id]: {
                contentRevision: ctx.contentRevision,
                lifecycleRevision: ctx.lifecycleRevision,
              },
            },
            effect: publication.effect,
          });
          reserved = reservation;
          try {
            await reservationClient.query(
              `INSERT INTO page_restore_recovery_inputs
                 (intent_id, previous_storage, legacy_tasks,
                  evidence_version, evidence_storage, evidence_destination_sha256, evidence_space_key)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [
                reservation.id,
                live.body_storage,
                inputs.legacyTasks,
                pinnedEvidence ? targetVersion : null,
                pinnedEvidence?.storage ?? null,
                pinnedEvidence?.destinationId ?? null,
                pinnedEvidence ? live.space_key : null,
              ],
            );
          } catch (error) {
            pinWriteFailure = sqlStateOf(error);
            throw error;
          }
          commitMayHaveBeenSent = true;
          return reservation;
        });
      } catch (error) {
        // Without a COMMIT the reservation is known to be gone, so its
        // process-local entries are released. After a COMMIT that failed the
        // intent may exist, and they stay.
        if (reserved && !commitMayHaveBeenSent) releaseRolledBackPageWriteIntent(reserved);
        if (pinWriteFailure !== null) {
          // The SQLSTATE only: a constraint failure's detail holds the row.
          logger.error(
            { pageId: ctx.id, reason: 'restore_pin_write_failed', sqlState: pinWriteFailure },
            'Version restore could not pin its derivation inputs',
          );
          throw fastify.httpErrors.serviceUnavailable('The restore could not be prepared. Nothing was changed; try again.');
        }
        if (commitMayHaveBeenSent) {
          // A deferred constraint or trigger reports at COMMIT, and its error
          // can hold the pinned row as the INSERT's does. Whether the intent
          // exists is not known here, so the failure claims neither a
          // rollback nor a retry and carries the SQLSTATE only.
          logger.error(
            { pageId: ctx.id, reason: 'restore_reservation_commit_unknown', sqlState: sqlStateOf(error) },
            RESTORE_RESERVATION_UNKNOWN_MESSAGE,
          );
          throw fastify.httpErrors.internalServerError(RESTORE_RESERVATION_UNKNOWN_MESSAGE);
        }
        throw error;
      }
      logRestoreCarriers(ctx.id, carriers.summary);
      const evidenceDestinationId = pinnedEvidence?.destinationId ?? null;

      let admittedClient: ConfluenceClient;
      try {
        admittedClient = await withPageWriteTransaction([ctx.id], async (lockedClient) => {
          const confluence = await currentRestoreClient(lockedClient, intent, ctx, userId, evidenceDestinationId);
          if (expectedVersion !== undefined && expectedVersion < ctx.version) {
            throw new PageWriteError(
              409,
              'stale_content_revision',
              'Page has been modified since you loaded it. Please refresh and try again.',
            );
          }
          const historical = await getVersion(ctx.id, targetVersion, { source: targetSource, client: lockedClient });
          // Compare both stored values even when two different titles would
          // produce the same effective title.
          if (
            !historical ||
            historical.id !== intendedHistorical.id ||
            historical.bodyHtml !== intendedHistorical.bodyHtml ||
            historical.title !== intendedHistorical.title ||
            historical.sourceStorageSha256 !== intendedHistorical.sourceStorageSha256
          ) {
            throw new PageWriteError(
              409,
              'restore_target_changed',
              'Historical version changed before restore could begin',
            );
          }
          return confluence;
        }, { intent });
      } catch (error) {
        await cancelPageWriteIntentBeforeEffect(intent);
        throwPublicRestoreError(fastify, error);
      }

      // Store only the bounded acknowledgment receipt. Compact successful
      // responses are confirmed after the terminal marker is durable, so a
      // failed readback leaves recovery proof and never permits a second PUT.
      const publicationResult = await runPageWriteIntentEffect(
        intent,
        {
          kind: 'remote',
          completesRemoteWork: true,
          terminalResult: (remote) => remote.receipt,
        },
        async () => {
          const page = await admittedClient.updatePage(
            ctx.confluenceId!,
            restoredTitle,
            storageBody,
            ctx.remoteVersion,
          );
          return {
            page,
            receipt: pagePublicationReceipt(ctx.confluenceId!, ctx.remoteVersion + 1, page),
          };
        },
      );
      const confirmed = await withPageWriteTransaction([ctx.id], async (lockedClient) => {
        const currentClient = await currentRestoreClient(lockedClient, intent, ctx, userId, evidenceDestinationId);
        return confirmPagePublication(
          currentClient,
          publicationResult.receipt,
          publicationResult.page,
        );
      }, { intent });
      result = await completePageWriteIntent(intent, (lockedClient) =>
        publishConfluencePagePut(lockedClient, publication, {
          confluenceId: confirmed.id,
          title: confirmed.title,
          bodyStorage: confirmed.body.storage.value,
          remoteVersion: confirmed.version.number,
        }, intent.id),
      );
      pushedToConfluence = true;
    }

    if (!result) throw fastify.httpErrors.notFound(`Version ${targetVersion} not found`);
    if (!pushedToConfluence) {
      await invalidateCollabDocAfterBodyWrite(ctx.id);
      await cache.invalidate(userId, 'pages');
    }

    await logAuditEvent(userId, 'PAGE_VERSION_RESTORED', 'page', String(ctx.id), {
      restoredFrom: targetVersion,
      restoredFromSource: targetSource,
      newVersion: result.newVersion,
      title: result.title,
      source: ctx.source,
      pushedToConfluence,
      // #2146: fixed names and counts; never a digest, a destination or content.
      ...(carriers ? { carriers: carriers.summary } : {}),
    }, request);

    emitWebhookEvent({
      eventType: 'page.updated',
      payload: {
        pageId: ctx.id,
        title: result.title,
        spaceKey: ctx.spaceKey,
        updatedAt: new Date().toISOString(),
      },
    });

    return RestoreVersionResponseSchema.parse({
      id: ctx.id,
      title: result.title,
      version: result.newVersion,
      restoredFrom: targetVersion,
      source: ctx.source,
      pushedToConfluence,
      ...(carriers?.warning ? { carrierWarning: carriers.warning } : {}),
    });
  });
}
