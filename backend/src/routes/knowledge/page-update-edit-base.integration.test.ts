/**
 * #2175 — `PUT /pages/:id` is fenced on the content the editor started from,
 * beside the version number.
 *
 * An inbound Confluence write that stores no snapshot leaves `pages.version`
 * where it is when that number is already at or above the incoming one, so the
 * old `version < current` test passes a save that was based on the replaced
 * body. The editor now returns the `editBase` it read; the save is refused
 * when the row's `content_revision` moved AND its title/body digest differs.
 *
 * Real PostgreSQL and the real routes and sync writers. The only fake is
 * Confluence, served over HTTP from this file. Fixture = the issue's
 * reproduction: local `version = 13`, `remote_version = 8`, no local edit.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { PageEditBaseSchema, UpdatePageResponseSchema, type PageEditBase } from '@compendiq/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { query } from '../../core/db/postgres.js';
import { htmlToText } from '../../core/services/content-converter.js';
import {
  _resetForTests as resetSyncConflictPolicy,
} from '../../core/services/sync-conflict-policy-service.js';
import { encryptPat } from '../../core/utils/crypto.js';
import { ConfluenceClient } from '../../domains/confluence/services/confluence-client.js';
import { setRateLimit } from '../../domains/confluence/services/confluence-rate-limiter.js';
import { __internal as sync } from '../../domains/confluence/services/sync-service.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';
import { buildKnowledgeTestApp, insertLocalSpace, insertStandalonePage, insertUser } from './pages.test-helpers.js';
import { pagesCrudRoutes } from './pages-crud.js';

const dbAvailable = await isDbAvailable();

const CONFLICT = { error: 'Page has been modified since you loaded it. Please refresh and try again.' };

interface UpstreamPage { title: string; version: number; storage: string }
const upstream = new Map<string, UpstreamPage>();
/** Every page PUT the provider received. A refused save must add none. */
let providerPuts: string[] = [];
const server = createServer(async (request, response) => {
  const segments = new URL(request.url ?? '/', 'http://confluence.test').pathname.split('/');
  response.setHeader('content-type', 'application/json');
  if (request.method === 'GET' && segments.at(-1) === 'attachment') {
    response.end(JSON.stringify({ results: [], size: 0, _links: {} }));
    return;
  }
  const id = segments.at(-1) ?? '';
  const page = upstream.get(id);
  if (request.method === 'PUT' && page) {
    providerPuts.push(id);
    let bytes = '';
    for await (const chunk of request) bytes += String(chunk);
    const sent = JSON.parse(bytes);
    if (sent.version.number !== page.version + 1) {
      response.writeHead(409).end(JSON.stringify({ message: 'Confluence requires its next version' }));
      return;
    }
    // The provider stores its own form of what it was sent: the title with
    // collapsed whitespace, and its own spelling inside the storage.
    page.title = String(sent.title).replace(/\s+/g, ' ').trim();
    page.storage = String(sent.body.storage.value).replaceAll('colour', 'color');
    page.version = sent.version.number;
    response.end(JSON.stringify({
      id, type: 'page', status: 'current', title: page.title,
      version: { number: page.version }, body: { storage: { value: page.storage } },
    }));
    return;
  }
  if (request.method !== 'GET' || !page) {
    response.statusCode = 404;
    response.end('{}');
    return;
  }
  response.end(JSON.stringify({
    id, title: page.title, type: 'page', status: 'current',
    version: { number: page.version }, body: { storage: { value: page.storage } },
    ancestors: [], metadata: { labels: { results: [] } },
  }));
});

const P = { confluenceId: '9101', title: 'Page P', base: '<p>P v8</p>', upstream: '<p>P upstream v9</p>' };
const STALE_EDIT = '<p>EDITOR TEXT BASED ON v8</p>';
/**
 * Syntactically valid, and describes no row: a revision no fixture reaches
 * (a new row starts at 0, so '0' would equal it and never be stale) and a
 * digest of nothing.
 */
const FOREIGN_BASE: PageEditBase = { contentRevision: '9007199254740993', contentDigest: 'a'.repeat(64) };

interface PageRow {
  title: string;
  body_html: string;
  body_storage: string | null;
  version: number;
  remote_version: number | null;
  content_revision: string;
  labels: string[];
  visibility: string;
  local_modified_at: Date | null;
}

function digestOf(row: Pick<PageRow, 'title' | 'body_html'>): string {
  return createHash('sha256').update(row.title).update('\0').update(row.body_html).digest('hex');
}

describe.skipIf(!dbAvailable)('PUT /pages/:id edit-base fence (#2175)', () => {
  let app: FastifyInstance;
  let client: ConfluenceClient;
  let userId: string;
  let pId: number;

  const bulkSync = (ids: string[]) =>
    app.inject({ method: 'POST', url: '/api/pages/bulk/sync', payload: { ids } });

  const put = (id: number, payload: Record<string, unknown>) =>
    app.inject({ method: 'PUT', url: `/api/pages/${id}`, payload });

  /** What the editor reads when it opens: the detail and the base it carries. */
  async function openEditor(id: number) {
    const response = await app.inject({ method: 'GET', url: `/api/pages/${id}` });
    expect(response.statusCode, response.body).toBe(200);
    const detail = response.json() as { title: string; bodyHtml: string; version: number; editBase: unknown };
    return { ...detail, editBase: PageEditBaseSchema.parse(detail.editBase) };
  }

  async function scheduledSync(asUser = userId): Promise<void> {
    const counts = { pagesCreated: 0, pagesUpdated: 0, pagesDeleted: 0 };
    await sync.syncPage(client, asUser, 'DEV', { id: P.confluenceId }, new Date(), new Map(), counts,
      crypto.randomUUID());
  }

  async function pageRow(id: number): Promise<PageRow> {
    const result = await query<PageRow>(
      `SELECT title, body_html, body_storage, version, remote_version, content_revision::text AS content_revision,
              labels, visibility, local_modified_at
         FROM pages WHERE id = $1`,
      [id],
    );
    return result.rows[0]!;
  }

  async function versionsOf(id: number) {
    return (await query<{ source: string; version_number: number; body_html: string | null }>(
      'SELECT source, version_number, body_html FROM page_versions WHERE page_id = $1 ORDER BY version_number, source',
      [id],
    )).rows;
  }

  async function intentsOf(id: number) {
    return (await query<{ id: string; status: string }>(
      'SELECT id::text AS id, status FROM page_write_intents WHERE $1 = ANY(page_ids) ORDER BY id',
      [id],
    )).rows;
  }

  /** Everything a refused save must leave exactly as it was. */
  async function observable(id: number) {
    return {
      row: await pageRow(id),
      history: await versionsOf(id),
      intents: await intentsOf(id),
      providerPuts: [...providerPuts],
      upstream: structuredClone(upstream.get(P.confluenceId)),
    };
  }

  beforeAll(async () => {
    await setupTestDb();
    const listening = Promise.withResolvers<void>();
    server.once('error', listening.reject);
    server.listen(0, '127.0.0.1', listening.resolve);
    await listening.promise;
    client = new ConfluenceClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'test-pat');
    setRateLimit(600);
    app = await buildKnowledgeTestApp(() => userId, async (instance) => {
      await instance.register(pagesCrudRoutes, { prefix: '/api' });
    });
  });

  beforeEach(async () => {
    await truncateAllTables();
    resetSyncConflictPolicy();
    upstream.clear();
    providerPuts = [];
    userId = await insertUser('alice');
    await query("INSERT INTO spaces (space_key, space_name, source) VALUES ('DEV', 'Development', 'confluence')");
    const role = (await query<{ id: number }>(
      "INSERT INTO roles (name, display_name, permissions) VALUES ('edit-base-editor', 'Editor', ARRAY['read','edit']) RETURNING id",
    )).rows[0]!;
    await query(
      "INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id) VALUES ('DEV', 'user', $1, $2)",
      [userId, role.id],
    );
    await query(
      `INSERT INTO user_settings (user_id, confluence_url, confluence_pat, confluence_enabled)
       VALUES ($1, $2, $3, TRUE)`,
      [userId, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, encryptPat('test-pat')],
    );
    // The issue's precondition: an earlier overwrite left the local counter
    // above Confluence's, and the page carries no unpublished local edit.
    pId = (await query<{ id: number }>(
      `INSERT INTO pages (confluence_id, source, space_key, title, body_storage, body_html, body_text,
                          version, remote_version, last_synced, inherit_perms)
       VALUES ($1, 'confluence', 'DEV', $2, $3, $3, $4, 13, 8, NOW() - INTERVAL '1 hour', TRUE)
       RETURNING id`,
      [P.confluenceId, P.title, P.base, htmlToText(P.base)],
    )).rows[0]!.id;
    upstream.set(P.confluenceId, { title: P.title, version: 8, storage: P.base });
  });

  afterEach(() => {
    resetSyncConflictPolicy();
  });

  afterAll(async () => {
    await app.close();
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close((error) => (error ? closed.reject(error) : closed.resolve()));
    await closed.promise;
    setRateLimit(60);
    await teardownTestDb();
  });

  it('the detail read carries the base of the title and body in the same reply', async () => {
    const opened = await openEditor(pId);
    const row = await pageRow(pId);
    expect(opened).toMatchObject({ title: row.title, bodyHtml: row.body_html, version: 13 });
    expect(opened.editBase).toEqual({ contentRevision: row.content_revision, contentDigest: digestOf(row) });
  });

  describe.each([
    ['Bulk Re-sync', async () => {
      expect((await bulkSync([P.confluenceId])).json()).toEqual({ succeeded: 1, failed: 0, errors: [] });
    }, async () => undefined, true],
    // The routine snapshot of a version jump inserts nothing when the slot of
    // the live version is already taken, so the local number does not move.
    ['the scheduled version jump', () => scheduledSync(), async () => {
      await query(
        `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
         VALUES ($1, 'local', 13, $2, $3, $4)`,
        [pId, P.title, P.base, htmlToText(P.base)],
      );
    }, true],
    // Confluence's v9 was observed while its content was held; the next walk
    // applies it through the version-unchanged branch. That branch leaves a
    // row alone whose body already matches, so it never applies a title alone.
    ['the scheduled version-unchanged write', () => scheduledSync(), async () => {
      await query('UPDATE pages SET remote_version = 9 WHERE id = $1', [pId]);
    }, false],
  ] as const)('an inbound overwrite by %s that keeps the local version', (_path, inbound, arrange, appliesTitleAlone) => {
    async function overwriteAfterOpening(incoming: Partial<UpstreamPage> = {}) {
      await arrange();
      const opened = await openEditor(pId);
      const historyBefore = await versionsOf(pId);
      upstream.set(P.confluenceId, { title: P.title, version: 9, storage: P.upstream, ...incoming });
      await inbound();
      // No local edit: nothing was snapshotted and the local number stayed.
      expect(await versionsOf(pId)).toEqual(historyBefore);
      expect(await pageRow(pId)).toMatchObject({
        version: 13, remote_version: 9, local_modified_at: null,
        title: incoming.title ?? P.title, body_html: incoming.storage ?? P.upstream,
      });
      return opened;
    }

    it('refuses the save of an editor opened before it, without a provider call or an intent', async () => {
      const opened = await overwriteAfterOpening();
      const before = await observable(pId);

      const refused = await put(pId, {
        title: opened.title, bodyHtml: STALE_EDIT, version: opened.version, editBase: opened.editBase,
      });

      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toEqual(CONFLICT);
      expect(await observable(pId)).toEqual(before);
      expect(before.providerPuts).toEqual([]);
      expect(before.intents).toEqual([]);
    });

    // Registered only for the writers that apply a title on its own.
    if (appliesTitleAlone) {
      it('refuses it when only the title changed upstream', async () => {
        const opened = await overwriteAfterOpening({ title: 'Renamed upstream', storage: P.base });
        const before = await observable(pId);

        const refused = await put(pId, {
          title: opened.title, bodyHtml: STALE_EDIT, version: opened.version, editBase: opened.editBase,
        });

        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json()).toEqual(CONFLICT);
        expect(await observable(pId)).toEqual(before);
      });
    }

    it('still publishes the same save without an edit base (clients that predate the field)', async () => {
      const opened = await overwriteAfterOpening();

      const published = await put(pId, { title: opened.title, bodyHtml: STALE_EDIT, version: opened.version });

      // The version fence alone passes it: this is the reported loss, and the
      // answer a request without `editBase` keeps.
      expect(published.statusCode, published.body).toBe(200);
      expect(await pageRow(pId)).toMatchObject({ body_html: STALE_EDIT, version: 14, remote_version: 10 });
      expect(upstream.get(P.confluenceId)).toMatchObject({ version: 10, storage: STALE_EDIT });
    });
  });

  // #2091 and #2175 together: an overwrite that replaces a local edit stores
  // it and moves the local number, so the version fence alone refuses the
  // editor that still holds the edit, whether or not its client sends a base.
  it.each([
    ['a client that predates the edit base', false],
    ['a client that sends its edit base', true],
  ] as const)('refuses %s after a scheduled overwrite stored its local edit', async (_client, sendsBase) => {
    const localEdit = '<p>Edited while the integration was off</p>';
    await query(
      `UPDATE pages SET body_html = $2, body_text = $3, version = 14, local_modified_at = NOW()
        WHERE id = $1`,
      [pId, localEdit, htmlToText(localEdit)],
    );
    const opened = await openEditor(pId);
    expect(opened).toMatchObject({ bodyHtml: localEdit, version: 14 });

    // Confluence did not move (still v8): the version-unchanged branch.
    await scheduledSync();

    expect(await pageRow(pId)).toMatchObject({
      body_html: P.base, version: 15, remote_version: 8, local_modified_at: null,
    });
    expect(await versionsOf(pId)).toEqual([{ source: 'local', version_number: 14, body_html: localEdit }]);
    const before = await observable(pId);

    const refused = await put(pId, {
      title: opened.title, bodyHtml: STALE_EDIT, version: opened.version,
      ...(sendsBase ? { editBase: opened.editBase } : {}),
    });

    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toEqual(CONFLICT);
    expect(await observable(pId)).toEqual(before);
    expect(before.providerPuts).toEqual([]);
    expect(before.intents).toEqual([]);
  });

  it('saves after an inbound refresh that moved the revision and left the title and body as they were', async () => {
    const opened = await openEditor(pId);
    // Confluence's v9 changed nothing the editor shows (a label or a property).
    upstream.set(P.confluenceId, { title: P.title, version: 9, storage: P.base });
    expect((await bulkSync([P.confluenceId])).json()).toEqual({ succeeded: 1, failed: 0, errors: [] });
    const refreshed = await pageRow(pId);
    expect(refreshed).toMatchObject({ version: 13, remote_version: 9 });
    expect(refreshed.content_revision).not.toBe(opened.editBase.contentRevision);
    expect(digestOf(refreshed)).toBe(opened.editBase.contentDigest);

    const saved = await put(pId, {
      title: opened.title, bodyHtml: '<p>MY EDIT</p>', version: opened.version, editBase: opened.editBase,
    });

    expect(saved.statusCode, saved.body).toBe(200);
    expect(await pageRow(pId)).toMatchObject({ body_html: '<p>MY EDIT</p>', version: 14, remote_version: 10 });
  });

  it('saves an unchanged page, and the reply carries the base of the next save even when Confluence normalized it', async () => {
    const opened = await openEditor(pId);

    const first = await put(pId, {
      title: '  Page   P renamed ', bodyHtml: '<p>My colour</p>', version: opened.version, editBase: opened.editBase,
    });

    expect(first.statusCode, first.body).toBe(200);
    const reply = UpdatePageResponseSchema.parse(first.json());
    const stored = await pageRow(pId);
    // The row holds Confluence's form, not the submitted bytes.
    expect(stored).toMatchObject({ title: 'Page P renamed', body_html: '<p>My color</p>', version: 14 });
    expect(reply).toMatchObject({ title: '  Page   P renamed ', version: 14 });
    expect(reply.editBase).toEqual({ contentRevision: stored.content_revision, contentDigest: digestOf(stored) });
    expect((await openEditor(pId)).editBase).toEqual(reply.editBase);

    // The session's next save is based on its own write.
    const second = await put(pId, {
      title: stored.title, bodyHtml: '<p>Second edit</p>', version: reply.version, editBase: reply.editBase,
    });
    expect(second.statusCode, second.body).toBe(200);
    expect(await pageRow(pId)).toMatchObject({ body_html: '<p>Second edit</p>', version: 15 });
    expect(providerPuts).toHaveLength(2);
  });

  it.each([
    // What the attachment writers do (local-attachment-service, the Confluence attachment route).
    ['an attachment upload', 'UPDATE pages SET content_revision = content_revision + 1 WHERE id = $1'],
    ['a label write', "UPDATE pages SET labels = ARRAY['ops'] WHERE id = $1"],
    ['an icon change', "UPDATE pages SET icon_kind = 'emoji', icon_value = '📄' WHERE id = $1"],
  ])('saves when %s moved the revision and the content is the same', async (_writer, statement) => {
    const opened = await openEditor(pId);
    await query(statement, [pId]);
    expect((await pageRow(pId)).content_revision).not.toBe(opened.editBase.contentRevision);

    const saved = await put(pId, {
      title: opened.title, bodyHtml: '<p>MY EDIT</p>', version: opened.version, editBase: opened.editBase,
    });

    expect(saved.statusCode, saved.body).toBe(200);
    expect(await pageRow(pId)).toMatchObject({ body_html: '<p>MY EDIT</p>', version: 14 });
  });

  it('saves when the content was changed and changed back', async () => {
    const opened = await openEditor(pId);
    await query("UPDATE pages SET body_html = '<p>interim</p>' WHERE id = $1", [pId]);
    await query('UPDATE pages SET body_html = $2 WHERE id = $1', [pId, P.base]);
    expect((await pageRow(pId)).content_revision).not.toBe(opened.editBase.contentRevision);

    const saved = await put(pId, {
      title: opened.title, bodyHtml: '<p>MY EDIT</p>', version: opened.version, editBase: opened.editBase,
    });

    expect(saved.statusCode, saved.body).toBe(200);
  });

  describe('local write path', () => {
    it('refuses a stale save of a synced page whose editor has the integration off', async () => {
      await query('UPDATE user_settings SET confluence_enabled = FALSE WHERE user_id = $1', [userId]);
      const opened = await openEditor(pId);
      // Another user's sync applies Confluence's v9; no local edit, so the
      // local number stays 13.
      const carol = await insertUser('carol');
      upstream.set(P.confluenceId, { title: P.title, version: 9, storage: P.upstream });
      await query('UPDATE pages SET remote_version = 9 WHERE id = $1', [pId]);
      await scheduledSync(carol);
      expect(await pageRow(pId)).toMatchObject({ version: 13, body_html: P.upstream, local_modified_at: null });
      const before = await observable(pId);

      const refused = await put(pId, {
        title: opened.title, bodyHtml: STALE_EDIT, version: opened.version, editBase: opened.editBase,
      });

      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toEqual(CONFLICT);
      expect(await observable(pId)).toEqual(before);
      expect(providerPuts).toEqual([]);
    });

    it('saves a standalone page, answers the base of the next save, and refuses a base from before a foreign write', async () => {
      await insertLocalSpace('LOCAL', userId);
      const id = await insertStandalonePage('Note', 'shared', userId, 'LOCAL');
      const opened = await openEditor(id);

      const first = await put(id, {
        title: 'Note', bodyHtml: '<p>first</p>', version: opened.version, editBase: opened.editBase,
      });
      expect(first.statusCode, first.body).toBe(200);
      const reply = UpdatePageResponseSchema.parse(first.json());
      const stored = await pageRow(id);
      expect(reply.editBase).toEqual({ contentRevision: stored.content_revision, contentDigest: digestOf(stored) });
      expect((await openEditor(id)).editBase).toEqual(reply.editBase);

      // A writer that replaces the body and keeps the version.
      await query("UPDATE pages SET body_html = '<p>foreign</p>', body_text = 'foreign' WHERE id = $1", [id]);
      const refused = await put(id, {
        title: 'Note', bodyHtml: '<p>second</p>', version: reply.version, editBase: reply.editBase,
      });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toEqual(CONFLICT);
      expect(await pageRow(id)).toMatchObject({ body_html: '<p>foreign</p>', version: reply.version });
    });

    it('applies a visibility-only request with a stale base, because it writes no content', async () => {
      await insertLocalSpace('LOCAL', userId);
      const id = await insertStandalonePage('Note', 'shared', userId, 'LOCAL');
      const opened = await openEditor(id);
      await query("UPDATE pages SET body_html = '<p>foreign</p>', body_text = 'foreign' WHERE id = $1", [id]);

      const response = await put(id, {
        title: 'Note', bodyHtml: '<p>foreign</p>', visibility: 'private', version: opened.version,
        editBase: opened.editBase,
      });

      expect(response.statusCode, response.body).toBe(200);
      const row = await pageRow(id);
      expect(row).toMatchObject({ body_html: '<p>foreign</p>', visibility: 'private', version: opened.version });
      // The answered base describes the row that was left in place.
      expect(UpdatePageResponseSchema.parse(response.json()).editBase)
        .toEqual({ contentRevision: row.content_revision, contentDigest: digestOf(row) });
    });
  });

  describe('authority precedes both stale answers', () => {
    it.each([
      ['a stale edit base', { version: 13, editBase: FOREIGN_BASE }],
      ['a stale version and a stale edit base', { version: 1, editBase: FOREIGN_BASE }],
    ])('answers 403 to a caller without space access who sends %s', async (_case, base) => {
      await query('DELETE FROM space_role_assignments WHERE principal_id = $1', [userId]);
      const before = await observable(pId);

      const denied = await put(pId, { title: P.title, bodyHtml: STALE_EDIT, ...base });

      expect(denied.statusCode, denied.body).toBe(403);
      expect(await observable(pId)).toEqual(before);
    });

    describe.each([
      ['the Confluence path', true],
      ['the local path (integration off)', false],
    ])('a space member the page itself denies, on %s', (_path, confluenceEnabled) => {
      beforeEach(async () => {
        await query('UPDATE user_settings SET confluence_enabled = $2 WHERE user_id = $1', [userId, confluenceEnabled]);
        // Restricted to others: the page has its own entries and none names this user.
        await query('UPDATE pages SET inherit_perms = FALSE WHERE id = $1', [pId]);
      });

      it.each([
        ['a stale edit base', { version: 13, editBase: FOREIGN_BASE }],
        ['a stale version and a stale edit base', { version: 1, editBase: FOREIGN_BASE }],
      ])('is answered 403 for %s, never a conflict', async (_case, base) => {
        const before = await observable(pId);
        // The base is stale for this row: without the early authorization the answer would be the 409.
        expect(before.row.content_revision).not.toBe(FOREIGN_BASE.contentRevision);

        const denied = await put(pId, { title: P.title, bodyHtml: STALE_EDIT, ...base });

        expect(denied.statusCode, denied.body).toBe(403);
        expect(denied.json()).not.toEqual(CONFLICT);
        expect(await observable(pId)).toEqual(before);
        expect(providerPuts).toEqual([]);
        expect(before.intents).toEqual([]);
      });

      // The base is compared, never trusted: presenting the row's exact
      // current base admits nobody.
      it('is answered 403 for the current edit base, which saves once the page admits the caller', async () => {
        const row = await pageRow(pId);
        const current = {
          title: P.title, bodyHtml: '<p>MY EDIT</p>', version: row.version,
          editBase: { contentRevision: row.content_revision, contentDigest: digestOf(row) },
        };
        const before = await observable(pId);

        const denied = await put(pId, current);

        expect(denied.statusCode, denied.body).toBe(403);
        expect(await observable(pId)).toEqual(before);
        expect(providerPuts).toEqual([]);

        // `inherit_perms` is not a protected column: the same base still describes the row.
        await query('UPDATE pages SET inherit_perms = TRUE WHERE id = $1', [pId]);
        const admitted = await put(pId, current);
        expect(admitted.statusCode, admitted.body).toBe(200);
        expect(await pageRow(pId)).toMatchObject({ body_html: '<p>MY EDIT</p>', version: 14 });
      });
    });

    it('keeps the previous order for a request without an edit base', async () => {
      await query('UPDATE pages SET inherit_perms = FALSE WHERE id = $1', [pId]);

      const response = await put(pId, { title: P.title, bodyHtml: STALE_EDIT, version: 1 });

      // Unchanged: on the Confluence path the version test still precedes the
      // page-level authorization when the field is absent.
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toEqual(CONFLICT);
      expect(providerPuts).toEqual([]);
    });
  });

  it.each([
    ['a numeric revision', { contentRevision: 7, contentDigest: 'a'.repeat(64) }],
    ['an upper-case digest', { contentRevision: '7', contentDigest: 'A'.repeat(64) }],
    ['an unknown key', { ...FOREIGN_BASE, version: 13 }],
    ['null', null],
  ])('answers 400 to a malformed edit base: %s', async (_case, editBase) => {
    const before = await observable(pId);

    const response = await put(pId, { title: P.title, bodyHtml: STALE_EDIT, version: 13, editBase });

    expect(response.statusCode, response.body).toBe(400);
    expect(await observable(pId)).toEqual(before);
  });
});
