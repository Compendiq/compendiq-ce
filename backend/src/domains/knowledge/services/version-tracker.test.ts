import { createHash } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../../test-db-helper.js';
import { query } from '../../../core/db/postgres.js';
import {
  saveVersionSnapshot,
  saveVersionSnapshotByPageId,
  getVersionHistory,
  getVersion,
  restoreVersion,
  getSemanticDiff,
} from './version-tracker.js';
import * as versionBackfill from '../../confluence/services/version-backfill.js';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { createProvider } from '../../llm/services/llm-provider-service.js';

const dbAvailable = await isDbAvailable();

const TEST_SPACE = 'VT_SPACE';
const TEST_CONFLUENCE_ID = 'vt-page-1';

describe.skipIf(!dbAvailable)('VersionTracker', () => {
  let pageId: number;

  beforeAll(async () => {
    await setupTestDb();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();

    // Create the space
    await query(
      "INSERT INTO spaces (space_key, space_name) VALUES ($1, 'Version Test Space')",
      [TEST_SPACE],
    );

    // Create a page in the pages table (required FK for page_versions)
    const pageResult = await query<{ id: number }>(
      `INSERT INTO pages (confluence_id, space_key, title, body_html, body_text, version)
       VALUES ($1, $2, 'Test Page', '<p>Hello</p>', 'Hello', 1)
       RETURNING id`,
      [TEST_CONFLUENCE_ID, TEST_SPACE],
    );
    pageId = pageResult.rows[0].id;
  });

  describe('saveVersionSnapshot (confluence_id-keyed)', () => {
    it('should save a version snapshot resolved from confluence_id', async () => {
      await saveVersionSnapshot(TEST_CONFLUENCE_ID, 1, 'Test Page', '<p>Hello</p>', 'Hello');

      const result = await query<{ version_number: number; title: string }>(
        'SELECT version_number, title FROM page_versions WHERE page_id = $1',
        [pageId],
      );

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].version_number).toBe(1);
      expect(result.rows[0].title).toBe('Test Page');
    });

    it('should not fail on duplicate version (ON CONFLICT DO NOTHING)', async () => {
      await saveVersionSnapshot(TEST_CONFLUENCE_ID, 1, 'Test Page v1', '<p>Hello</p>', 'Hello');
      // Saving the same version again should not throw
      await saveVersionSnapshot(TEST_CONFLUENCE_ID, 1, 'Test Page v1 Updated', '<p>Updated</p>', 'Updated');

      const result = await query<{ title: string }>(
        'SELECT title FROM page_versions WHERE page_id = $1 AND version_number = $2',
        [pageId, 1],
      );

      // Should keep the original (DO NOTHING)
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].title).toBe('Test Page v1');
    });
  });

  describe('saveVersionSnapshotByPageId', () => {
    it('should save multiple versions for the same page by page_id', async () => {
      await saveVersionSnapshotByPageId(pageId, 1, 'Version 1', '<p>v1</p>', 'v1');
      await saveVersionSnapshotByPageId(pageId, 2, 'Version 2', '<p>v2</p>', 'v2');
      await saveVersionSnapshotByPageId(pageId, 3, 'Version 3', '<p>v3</p>', 'v3');

      const result = await query<{ version_number: number }>(
        'SELECT version_number FROM page_versions WHERE page_id = $1 ORDER BY version_number',
        [pageId],
      );

      expect(result.rows).toHaveLength(3);
      expect(result.rows.map((r) => r.version_number)).toEqual([1, 2, 3]);
    });
  });

  describe('getVersionHistory', () => {
    it('should return empty array for page with no versions', async () => {
      const versions = await getVersionHistory(pageId);
      expect(versions).toEqual([]);
    });

    it('should return versions in descending order', async () => {
      await saveVersionSnapshotByPageId(pageId, 1, 'V1', null, null);
      await saveVersionSnapshotByPageId(pageId, 2, 'V2', null, null);
      await saveVersionSnapshotByPageId(pageId, 3, 'V3', null, null);

      const versions = await getVersionHistory(pageId);

      expect(versions).toHaveLength(3);
      expect(versions[0].versionNumber).toBe(3);
      expect(versions[1].versionNumber).toBe(2);
      expect(versions[2].versionNumber).toBe(1);
    });

    it('prefers the current namespace for numeric reads and retains history from before relocation', async () => {
      await saveVersionSnapshotByPageId(pageId, 1, 'Confluence v1', null, null, 'confluence');
      await saveVersionSnapshotByPageId(pageId, 2, 'Confluence v2', null, null, 'confluence');
      await saveVersionSnapshotByPageId(pageId, 2, 'Local v2', null, null, 'local');

      await query(`UPDATE page_versions SET synced_at = '2026-01-01'::date
        + make_interval(days => version_number, hours => CASE WHEN source = 'local' THEN 1 ELSE 0 END)
        WHERE page_id = $1`, [pageId]);
      expect(await getVersion(pageId, 2)).toMatchObject({ source: 'confluence', title: 'Confluence v2' });
      expect(await getVersion(pageId, 2, { source: 'local' })).toMatchObject({ source: 'local', title: 'Local v2' });
      expect((await getVersionHistory(pageId)).map(({ source, title }) => ({ source, title }))).toEqual([
        { source: 'local', title: 'Local v2' },
        { source: 'confluence', title: 'Confluence v2' },
        { source: 'confluence', title: 'Confluence v1' },
      ]);

      await query("UPDATE pages SET source = 'standalone', confluence_id = NULL WHERE id = $1", [pageId]);
      expect(await getVersion(pageId, 2)).toMatchObject({ source: 'local', title: 'Local v2' });
      expect(await getVersion(pageId, 1)).toMatchObject({ source: 'confluence', title: 'Confluence v1' });
      expect((await getVersionHistory(pageId)).map(({ source, title }) => ({ source, title }))).toEqual([
        { source: 'local', title: 'Local v2' },
        { source: 'confluence', title: 'Confluence v2' },
        { source: 'confluence', title: 'Confluence v1' },
      ]);
    });

    it('should not include bodyHtml or bodyText in list response', async () => {
      await saveVersionSnapshotByPageId(pageId, 1, 'V1', '<p>body</p>', 'body');

      const versions = await getVersionHistory(pageId);

      expect(versions).toHaveLength(1);
      expect(versions[0]).toHaveProperty('versionNumber');
      expect(versions[0]).toHaveProperty('title');
      expect(versions[0]).toHaveProperty('syncedAt');
      expect(versions[0]).not.toHaveProperty('bodyHtml');
      expect(versions[0]).not.toHaveProperty('bodyText');
    });

    it('should surface history for standalone/local pages (no confluence_id)', async () => {
      const local = await query<{ id: number }>(
        `INSERT INTO pages (title, body_html, body_text, version, source, visibility)
         VALUES ('Local', '<p>x</p>', 'x', 1, 'standalone', 'shared')
         RETURNING id`,
      );
      const localId = local.rows[0].id;
      await saveVersionSnapshotByPageId(localId, 1, 'Local v1', '<p>x</p>', 'x');

      const versions = await getVersionHistory(localId);
      expect(versions).toHaveLength(1);
      expect(versions[0].confluenceId).toBeNull();
    });
  });

  describe('getVersion', () => {
    it('should return null for nonexistent version', async () => {
      const version = await getVersion(pageId, 999);
      expect(version).toBeNull();
    });

    it('should return full version content', async () => {
      await saveVersionSnapshotByPageId(pageId, 1, 'Test Title', '<p>HTML content</p>', 'Plain text');

      const version = await getVersion(pageId, 1);

      expect(version).not.toBeNull();
      expect(version!.versionNumber).toBe(1);
      expect(version!.title).toBe('Test Title');
      expect(version!.bodyHtml).toBe('<p>HTML content</p>');
      expect(version!.bodyText).toBe('Plain text');
      expect(version!.confluenceId).toBe(TEST_CONFLUENCE_ID);
    });

    it('should handle null body fields', async () => {
      await saveVersionSnapshotByPageId(pageId, 1, 'Title Only', null, null);

      const version = await getVersion(pageId, 1);

      expect(version).not.toBeNull();
      expect(version!.bodyHtml).toBeNull();
      expect(version!.bodyText).toBeNull();
    });
  });

  describe('restoreVersion', () => {
    it('returns null when the target version does not exist', async () => {
      const result = await restoreVersion(pageId, 42);
      expect(result).toBeNull();
    });

    it('snapshots the current live state before applying the old version', async () => {
      // Live page is at version 1 ("Test Page"). Seed an older snapshot v0-ish
      // is not possible (v1 is current); simulate prior history: page advanced
      // to v3 with new content, leaving v2 in history to restore.
      await query(
        `UPDATE pages SET version = 3, title = 'Current Title', body_html = '<p>current</p>', body_text = 'current' WHERE id = $1`,
        [pageId],
      );
      await saveVersionSnapshotByPageId(pageId, 2, 'Old Title', '<p>old body</p>', 'old body');

      const result = await restoreVersion(pageId, 2);

      expect(result).not.toBeNull();
      expect(result!.newVersion).toBe(4); // 3 + 1
      expect(result!.title).toBe('Old Title');
      expect(result!.bodyHtml).toBe('<p>old body</p>');

      // 1. The CURRENT live state (v3) is now snapshotted in history.
      const snap = await query<{ title: string; body_html: string }>(
        'SELECT title, body_html FROM page_versions WHERE page_id = $1 AND version_number = 3',
        [pageId],
      );
      expect(snap.rows).toHaveLength(1);
      expect(snap.rows[0].title).toBe('Current Title');

      // 2. The live page now holds the OLD content at the bumped version, and
      //    is marked dirty for re-embedding.
      const live = await query<{ version: number; title: string; body_html: string; body_text: string; embedding_dirty: boolean }>(
        'SELECT version, title, body_html, body_text, embedding_dirty FROM pages WHERE id = $1',
        [pageId],
      );
      expect(live.rows[0].version).toBe(4);
      expect(live.rows[0].title).toBe('Old Title');
      expect(live.rows[0].body_html).toBe('<p>old body</p>');
      expect(live.rows[0].body_text).toBe('old body');
      expect(live.rows[0].embedding_dirty).toBe(true);

      // 3. Older versions remain in history (non-destructive).
      const v2still = await query('SELECT 1 FROM page_versions WHERE page_id = $1 AND version_number = 2', [pageId]);
      expect(v2still.rows).toHaveLength(1);
    });

    /**
     * #1115 P2 (review r2) — restoring is a BODY write, so it moves images.
     *
     * A restore is the one app action whose entire purpose is to swap the body
     * for a different one, so it routinely adds and removes `<img>` elements —
     * and it performs no attachment write, so none of `image-analysis-dirty.ts`'s
     * callers fires either. Neither source recovers on the success path: a
     * standalone page is never touched by sync at all, and for a Confluence page
     * `pages-versions.ts` pushes the restored body upstream and writes back the
     * version Confluence returned, so the next `syncPage` takes the
     * version-unchanged branch and only the conflict-policy update (which needs
     * `htmlChanged`) would raise the flag — which after a clean
     * `htmlToConfluence`/`confluenceToHtml` round trip it does not.
     */
    it('raises image_analysis_dirty when the restore changes the body', async () => {
      await query(
        `UPDATE pages SET version = 3, body_html = '<p>a</p><img src="/api/attachments/1/pic.png">',
                          image_analysis_dirty = FALSE
           WHERE id = $1`,
        [pageId],
      );
      // The restored body drops the image — the case nothing else notices.
      await saveVersionSnapshotByPageId(pageId, 2, 'Test Page', '<p>a</p>', 'a');

      await restoreVersion(pageId, 2);

      const r = await query<{ image_analysis_dirty: boolean }>(
        'SELECT image_analysis_dirty FROM pages WHERE id = $1',
        [pageId],
      );
      expect(r.rows[0]).toEqual({ image_analysis_dirty: true });
    });

    it('leaves image_analysis_dirty alone for a title-only restore', async () => {
      // Gated on `body_html` alone: the `src` attributes live in the HTML, so a
      // restore that only moves the title cannot move an image, and re-scanning
      // its pictures is pure cost.
      await query(
        `UPDATE pages SET version = 3, title = 'Now', body_html = '<p>same</p>', body_text = 'same',
                          image_analysis_dirty = FALSE
           WHERE id = $1`,
        [pageId],
      );
      await saveVersionSnapshotByPageId(pageId, 2, 'Then', '<p>same</p>', 'same');

      await restoreVersion(pageId, 2);

      const r = await query<{ image_analysis_dirty: boolean; title: string }>(
        'SELECT image_analysis_dirty, title FROM pages WHERE id = $1',
        [pageId],
      );
      expect(r.rows[0]).toEqual({ title: 'Then', image_analysis_dirty: false });
    });

    it('derives body_text from body_html when the snapshot lacks body_text', async () => {
      await query(`UPDATE pages SET version = 2 WHERE id = $1`, [pageId]);
      await saveVersionSnapshotByPageId(pageId, 1, 'HTML Only', '<p>Hello <strong>world</strong></p>', null);

      const result = await restoreVersion(pageId, 1);

      expect(result).not.toBeNull();
      expect(result!.bodyText).toContain('Hello');
      expect(result!.bodyText).toContain('world');
    });

    // #722/#724 CRITICAL: a backfilled (metadata-only, body_html IS NULL) row
    // must NOT be restored as an empty body — that would blank the live page
    // (and, for Confluence pages, push an empty body upstream). The service is
    // the last line of defence: if the target body is still NULL it must throw
    // and leave the live `pages` row untouched.
    it('refuses to restore a metadata-only (NULL body) version and leaves the page unchanged', async () => {
      // Live page sits at version 3 with real content.
      await query(
        `UPDATE pages SET version = 3, title = 'Live Title', body_html = '<p>live body</p>', body_text = 'live body' WHERE id = $1`,
        [pageId],
      );
      // A backfilled version-2 row with metadata only — no body.
      await saveVersionSnapshotByPageId(pageId, 2, 'v2', null, null);

      await expect(restoreVersion(pageId, 2)).rejects.toThrow();

      // The live page must be completely untouched (no blanking, no version bump).
      const live = await query<{ version: number; title: string; body_html: string; body_text: string }>(
        'SELECT version, title, body_html, body_text FROM pages WHERE id = $1',
        [pageId],
      );
      expect(live.rows[0].version).toBe(3);
      expect(live.rows[0].title).toBe('Live Title');
      expect(live.rows[0].body_html).toBe('<p>live body</p>');
      expect(live.rows[0].body_text).toBe('live body');
    });

    // #2146: the row a local restore supersedes is stored with the digest of
    // its storage only while it is the page's Confluence version.
    it.each([
      ['a synced row', { locallyModified: false }, true],
      ['a locally modified row', { locallyModified: true }, false],
    ] as const)('snapshots %s with or without the digest of its storage', async (_name, row, recorded) => {
      const storage = '<p>live</p><ac:structured-macro ac:name="toc"/>';
      await query(
        `UPDATE pages SET source = 'confluence', version = 3, remote_version = 3, body_html = '<p>live</p>',
                body_storage = $2, local_modified_at = CASE WHEN $3::boolean THEN NOW() END
          WHERE id = $1`,
        [pageId, storage, row.locallyModified],
      );
      await saveVersionSnapshotByPageId(pageId, 2, 'Old Title', '<p>old body</p>', 'old body', 'confluence');

      await restoreVersion(pageId, 2, { source: 'confluence' });

      const snapshot = await query<{ source: string; source_storage_sha256: string | null }>(
        'SELECT source, source_storage_sha256 FROM page_versions WHERE page_id = $1 AND version_number = 3',
        [pageId],
      );
      expect(snapshot.rows).toEqual([{
        source: recorded ? 'confluence' : 'local',
        source_storage_sha256: recorded ? createHash('sha256').update(storage, 'utf8').digest('hex') : null,
      }]);
      expect((await getVersion(pageId, 3, { source: recorded ? 'confluence' : 'local' }))!.sourceStorageSha256)
        .toBe(snapshot.rows[0]!.source_storage_sha256);
      // The target, written without a transaction client, has none.
      expect((await getVersion(pageId, 2, { source: 'confluence' }))!.sourceStorageSha256).toBeNull();
    });
  });

  describe('getSemanticDiff', () => {
    it('lazy-fetches NULL bodies before diffing instead of comparing empty strings', async () => {
      // Live page is at v3. v1 and v2 are backfilled, metadata only (NULL body).
      await query(`UPDATE pages SET version = 3 WHERE id = $1`, [pageId]);
      await saveVersionSnapshotByPageId(pageId, 1, 'v1', null, null);
      await saveVersionSnapshotByPageId(pageId, 2, 'v2', null, null);

      // Mock the Confluence lazy-body helper (HTTP boundary) — it persists via
      // fillVersionBody and returns the resolved body.
      const getHistoricalBodySpy = vi
        .spyOn(versionBackfill, 'getHistoricalBody')
        .mockImplementation(async (pid, _cid, versionNumber) => {
          const bodyHtml = `<p>resolved v${versionNumber}</p>`;
          const bodyText = `resolved v${versionNumber}`;
          await query(
            `UPDATE page_versions SET body_html = $3, body_text = $4
               WHERE page_id = $1 AND version_number = $2 AND body_html IS NULL`,
            [pid, versionNumber, bodyHtml, bodyText],
          );
          return { bodyHtml, bodyText };
        });

      // Capture what is actually sent to the LLM.
      let userPromptSent = '';
      const actor = await query<{ id: string }>("INSERT INTO users (username, password_hash, role) VALUES ('version-admin', 'hash', 'admin') RETURNING id");
      const userId = actor.rows[0]!.id;
      const provider = await createProvider({ name: 'versions', baseUrl: 'http://versions.test/v1', authType: 'none', verifySsl: true, defaultModel: 'test-model' });
      await query("INSERT INTO llm_usecase_assignments (usecase, provider_id, model) VALUES ('chat', $1, 'test-model') ON CONFLICT (usecase) DO UPDATE SET provider_id = $1, model = 'test-model'", [provider.id]);
      const previous = getGlobalDispatcher();
      const agent = new MockAgent();
      agent.disableNetConnect();
      setGlobalDispatcher(agent);
      agent.get('http://versions.test').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, (options) => {
        userPromptSent = String(options.body);
        return { choices: [{ message: { content: 'diff result' } }] };
      });

      const fakeClient = {} as never;
      let diff: string;
      try {
        diff = await getSemanticDiff(pageId, { versionNumber: 1, source: 'confluence' }, { versionNumber: 2, source: 'confluence' }, 'test-model', 'vt-page-1', fakeClient, userId);
      } finally {
        setGlobalDispatcher(previous);
        await agent.close();
      }

      expect(diff).toBe('diff result');
      // Both versions were lazy-resolved at the HTTP boundary.
      expect(getHistoricalBodySpy).toHaveBeenCalledTimes(2);
      // The LLM prompt contains the resolved bodies, NOT empty strings.
      expect(userPromptSent).toContain('resolved v1');
      expect(userPromptSent).toContain('resolved v2');
      // And the bodies were persisted for next time.
      const persisted = await query<{ version_number: number; body_text: string }>(
        'SELECT version_number, body_text FROM page_versions WHERE page_id = $1 ORDER BY version_number',
        [pageId],
      );
      expect(persisted.rows.map((r) => r.body_text)).toEqual(['resolved v1', 'resolved v2']);

      getHistoricalBodySpy.mockRestore();
    });
  });
});
