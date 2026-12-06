import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PageVersionRef, PageVersionSource } from '@compendiq/contracts';
import { PageWriteError } from './page-write-admission.js';
import { query } from '../db/postgres.js';
import { rethrowWithoutRowContent, sqlStateOf } from '../db/sanitized-database-error.js';
import { logger } from '../utils/logger.js';

export type { PageVersionSource } from '@compendiq/contracts';

/** The live article shadows exactly one history identity. */
export function livePageVersion(page: {
  source: string;
  version: number;
  remote_version: number | null;
  local_modified_at: Date | null;
}): PageVersionRef {
  return {
    versionNumber: page.version,
    source: page.source === 'confluence'
      && page.version === page.remote_version
      && page.local_modified_at === null
      ? 'confluence'
      : 'local',
  };
}

/**
 * Upsert Confluence version metadata (editedAt, author, message) for a page
 * version. Inserts a new metadata-only row when none exists and fills
 * missing metadata on conflict. Keep the title and body of every existing
 * snapshot. Idempotent.
 *
 * Lives in core so version-backfill (confluence domain) can call it without
 * crossing the domain boundary into knowledge.
 */
export async function upsertVersionMetadata(
  pageId: number,
  versionNumber: number,
  title: string,
  meta: { editedAt: string | Date | null; author: string | null; message: string | null },
): Promise<void> {
  // An existing row of this version can already hold a body and its storage digest (#2146).
  await query(
    `INSERT INTO page_versions (page_id, source, version_number, title, edited_at, author, message)
     VALUES ($1, 'confluence', $2, $3, $4, $5, $6)
     ON CONFLICT (page_id, source, version_number) DO UPDATE SET
       edited_at = COALESCE(page_versions.edited_at, EXCLUDED.edited_at),
       author    = COALESCE(page_versions.author, EXCLUDED.author),
       message   = COALESCE(page_versions.message, EXCLUDED.message)`,
    [pageId, versionNumber, title, meta.editedAt, meta.author, meta.message],
  ).catch(rethrowWithoutRowContent);
}

/** Version-list imports label title-less history with the row's own version number. */
export function isVersionPlaceholderTitle(title: string, versionNumber: number): boolean {
  return title === `v${versionNumber}`;
}

/** Hex sha256 of a text as PostgreSQL hashes it (`sha256(convert_to(text, 'UTF8'))`). */
export function utf8Sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The row a storage digest may be taken from (#2146): a Confluence page with
 * storage, no local modification and no collaborative document, which is the
 * row a PUT trusts for carrier recovery (`lockstepStoredBody`).
 */
const CO_RESIDENT_STORAGE_ROW = `p.id = $1 AND p.source = 'confluence' AND p.confluence_id IS NOT NULL
   AND p.local_modified_at IS NULL AND p.body_storage IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM page_collaborative_docs d WHERE d.page_id = p.id)`;
const STORAGE_DIGEST_SQL = `encode(sha256(convert_to(p.body_storage, 'UTF8')), 'hex')`;

/**
 * `page_versions.source_storage_sha256` of a Confluence snapshot that stores
 * `bodyHtml` (#2146): the digest of the storage the live row holds beside
 * exactly that HTML, or null when the row is not such a pair. It says which
 * storage the HTML was stored with, nothing about how the HTML came to be.
 *
 * One statement on the caller's transaction, under the page lifecycle lock,
 * before the collaborative document is invalidated and before the page changes.
 */
export async function coResidentStorageDigest(
  client: PoolClient,
  pageId: number,
  bodyHtml: string,
): Promise<string | null> {
  const result = await client.query<{ digest: string }>(
    `SELECT ${STORAGE_DIGEST_SQL} AS digest FROM pages p WHERE ${CO_RESIDENT_STORAGE_ROW} AND p.body_html = $2`,
    [pageId, bodyHtml],
  );
  return result.rows[0]?.digest ?? null;
}

/**
 * {@link coResidentStorageDigest} for a writer that reads the HTML it will
 * snapshot only after it has invalidated the collaborative document: the
 * digest together with the digest of the HTML it stood beside, so the writer
 * uses it only for that HTML ({@link utf8Sha256} of the row it then locks).
 */
export async function readCoResidentStorage(
  client: PoolClient,
  pageId: number,
): Promise<{ storageSha256: string; htmlSha256: string } | null> {
  const result = await client.query<{ storageSha256: string; htmlSha256: string }>(
    `SELECT ${STORAGE_DIGEST_SQL} AS "storageSha256",
            encode(sha256(convert_to(p.body_html, 'UTF8')), 'hex') AS "htmlSha256"
       FROM pages p WHERE ${CO_RESIDENT_STORAGE_ROW} AND p.body_html IS NOT NULL`,
    [pageId],
  );
  return result.rows[0] ?? null;
}

/**
 * Fill in body_html / body_text for a version row that has no body yet
 * (metadata-only rows created by backfillVersionHistory). The WHERE clause
 * ensures we never overwrite an existing body. `storage` is the Confluence
 * storage the body was converted from; its digest is stored with the body
 * it fills (#2146), so a row that already had a body never gains one, and a
 * caller that states no storage records none. A database refusal rejects
 * without the row (`rethrowWithoutRowContent`).
 */
export async function fillVersionBody(
  pageId: number,
  versionNumber: number,
  bodyHtml: string,
  bodyText: string,
  storage: string | null = null,
): Promise<void> {
  await query(
    `UPDATE page_versions SET body_html = $3, body_text = $4, source_storage_sha256 = $5
       WHERE page_id = $1 AND source = 'confluence' AND version_number = $2 AND body_html IS NULL`,
    [pageId, versionNumber, bodyHtml, bodyText, storage === null ? null : utf8Sha256(storage)],
  ).catch(rethrowWithoutRowContent);
}

/**
 * Insert a version snapshot for a page given its internal integer `page_id`.
 *
 * `page_id` is the universal FK in `page_versions` (migration 030), so this
 * works for both Confluence-synced and standalone/local pages. Idempotent —
 * re-inserting an existing (page_id, source, version_number) is a no-op.
 *
 * This is ordinary best-effort history, never baseline evidence. A baseline
 * protects only the exact snapshot it explicitly links through
 * `page_baselines.version_snapshot_id`; inserting here creates no such link.
 * Returns true only when a new snapshot was inserted. With a transaction
 * client, a savepoint allows the caller to proceed after a history error.
 *
 * A `confluence` snapshot written on a transaction client records the digest
 * of its co-resident storage ({@link coResidentStorageDigest}, #2146); every
 * other call leaves the column NULL, as does an existing row.
 *
 * Lives in core so both the confluence and knowledge domains can use it
 * without violating domain boundary rules.
 */
export async function saveVersionSnapshotByPageId(
  pageId: number,
  versionNumber: number,
  title: string,
  bodyHtml: string | null,
  bodyText: string | null,
  source?: PageVersionSource,
  client?: PoolClient,
): Promise<boolean> {
  if (client) await client.query('SAVEPOINT routine_version_snapshot');
  try {
    const storageDigest = client && source === 'confluence' && bodyHtml !== null
      ? await coResidentStorageDigest(client, pageId, bodyHtml)
      : null;
    const sql =
      `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text, source_storage_sha256)
       SELECT id, COALESCE($6::text, CASE WHEN pages.source = 'confluence' THEN 'confluence' ELSE 'local' END),
              $2, $3, $4, $5, $7
         FROM pages WHERE id = $1
       ON CONFLICT (page_id, source, version_number) DO NOTHING`;
    const params = [pageId, versionNumber, title, bodyHtml, bodyText, source ?? null, storageDigest];
    const result = client ? await client.query(sql, params) : await query(sql, params);
    return result.rowCount === 1;
  } catch (err) {
    if (client) await client.query('ROLLBACK TO SAVEPOINT routine_version_snapshot').catch(rethrowWithoutRowContent);
    // The SQLSTATE only (#2146): a constraint failure's detail holds the row, its body and storage digest included.
    logger.error({ pageId, versionNumber, sqlState: sqlStateOf(err) }, 'Failed to save version snapshot');
    return false;
  } finally {
    if (client) await client.query('RELEASE SAVEPOINT routine_version_snapshot').catch(rethrowWithoutRowContent);
  }
}

/**
 * Save a version snapshot before updating a page, resolving from a
 * `confluence_id`.
 *
 * Resolves the confluence_id to the internal integer `page_id`, then delegates
 * to {@link saveVersionSnapshotByPageId}.
 */
export async function saveVersionSnapshot(
  confluenceId: string,
  versionNumber: number,
  title: string,
  bodyHtml: string | null,
  bodyText: string | null,
): Promise<void> {
  try {
    const pageResult = await query<{ id: number }>(
      'SELECT id FROM pages WHERE confluence_id = $1',
      [confluenceId],
    );
    if (pageResult.rows.length === 0) {
      logger.warn({ confluenceId, versionNumber }, 'Cannot save version snapshot: page not found');
      return;
    }
    await saveVersionSnapshotByPageId(
      pageResult.rows[0]!.id,
      versionNumber,
      title,
      bodyHtml,
      bodyText,
    );
  } catch (err) {
    // Never let version tracking break the sync flow
    logger.error({ err, confluenceId, versionNumber }, 'Failed to save version snapshot');
  }
}

/**
 * Preserve the locked local version before overwriting it. The caller must
 * hold the page row lock and use the same transaction for the snapshot and
 * overwrite, so both commit or roll back together.
 *
 * Claims a body-less history placeholder unless a baseline references it.
 * An existing identical snapshot is sufficient. Different content raises
 * local_edit_snapshot_conflict, and database errors propagate to the caller.
 */
export async function snapshotLocalVersionBeforeOverwrite(
  client: PoolClient,
  row: { id: number; version: number; title: string; body_html: string | null; body_text: string | null },
  source: PageVersionSource,
): Promise<void> {
  const stored = await client.query(
    `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
     VALUES ($1, $6, $2, $3, $4, $5)
     ON CONFLICT (page_id, source, version_number) DO UPDATE
       SET title = EXCLUDED.title, body_html = EXCLUDED.body_html,
           body_text = EXCLUDED.body_text, synced_at = NOW()
       WHERE page_versions.body_html IS NULL
         AND NOT EXISTS (SELECT 1 FROM page_baselines b WHERE b.version_snapshot_id = page_versions.id)`,
    [row.id, row.version, row.title, row.body_html, row.body_text, source],
  ).catch(rethrowWithoutRowContent);
  if ((stored.rowCount ?? 0) > 0) return;
  const preserved = await client.query(
    `SELECT 1 FROM page_versions
      WHERE page_id = $1 AND source = $6 AND version_number = $2 AND title IS NOT DISTINCT FROM $3
        AND body_html IS NOT DISTINCT FROM $4 AND body_text IS NOT DISTINCT FROM $5`,
    [row.id, row.version, row.title, row.body_html, row.body_text, source],
  );
  if (preserved.rowCount === 0) {
    throw new PageWriteError(
      409,
      'local_edit_snapshot_conflict',
      `Version ${row.version} in the page's version history already holds other content, so the local edit `
        + 'could not be stored there and was kept; saving the page with the Confluence integration off gives it a new version number',
    );
  }
}
