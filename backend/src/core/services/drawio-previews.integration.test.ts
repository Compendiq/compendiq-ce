import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool, query } from '../db/postgres.js';
import { isDbAvailable, setupTestDb, teardownTestDb, truncateAllTables } from '../../test-db-helper.js';
import { publishSavedDrawioPreviews } from './drawio-previews.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);

const dbAvailable = await isDbAvailable();

describe.skipIf(!dbAvailable)('publishSavedDrawioPreviews (#2221)', () => {
  let directory = '';

  beforeAll(async () => {
    await setupTestDb();
    directory = await mkdtemp(path.join(tmpdir(), 'drawio-previews-'));
    await writeFile(path.join(directory, 'flow.png'), PNG);
  });
  beforeEach(async () => {
    await truncateAllTables();
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
    await teardownTestDb();
  });

  // The expected body is what the release before parse5 8.1 stored for the same page.
  it('stores the page with brackets in its attributes as they were', async () => {
    const { rows: [page] } = await query<{ id: number }>(
      `INSERT INTO pages (title, space_key, body_html, page_type, source, visibility)
       VALUES ('Flow', '__local__', $1, 'page', 'standalone', 'shared') RETURNING id`,
      ['<p title="a > b &amp; <c>">x</p><div class="confluence-drawio" data-diagram-name="flow"'
        + ' data-drawio-source="/api/local-attachments/1/flow.drawio" data-drawio-xml="<mxfile/>"></div>'],
    );
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await publishSavedDrawioPreviews(client, page!.id, [
        { filename: 'flow.png', path: path.join(directory, 'flow.png'), url: '/api/local-attachments/1/flow.png' },
      ]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const { rows: [stored] } = await query<{ body_html: string }>('SELECT body_html FROM pages WHERE id = $1', [page!.id]);
    expect(stored!.body_html).toBe(
      '<p title="a > b &amp; <c>">x</p><div class="confluence-drawio" data-diagram-name="flow"'
        + ' data-drawio-source="/api/local-attachments/1/flow.drawio" data-drawio-xml="<mxfile/>">'
        + '<img src="/api/local-attachments/1/flow.png" alt="Draw.io diagram: flow"></div>',
    );
  });
});
