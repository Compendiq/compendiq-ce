import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { legacyCodeApplicationHolds, reconcileRestoreCarriers } from './core/services/confluence-carrier-recovery.js';
import { materializeConfluenceUrlLinks } from './core/services/confluence-link.js';
import {
  assignTaskIds,
  confluenceToHtml,
  convertImproveOutput,
  htmlToConfluence,
  htmlToEmbeddingText,
  htmlToMarkdown,
  htmlToText,
  markdownToHtml,
  protectMedia,
  restoreMedia,
} from './core/services/content-converter.js';
import { materializeDrawioPreviews } from './core/services/drawio-previews.js';
import { renderBaselineBodyHtml } from './core/services/page-baseline-manifest.js';
import { ALL_STORAGE_DERIVATION_FEATURES } from './core/services/storage-derivation.js';
import { planLocalImagesForConfluence } from './domains/confluence/services/pasted-image-uploader.js';
import { convertNotionBlocks } from './domains/knowledge/services/notion-block-converter.js';
import { rewriteAttachmentRefs } from './domains/knowledge/services/page-relocate-service.js';
import { pagesImportRoutes } from './routes/knowledge/pages-import.js';

/**
 * #2221: HTML this backend serialises keeps the bytes parse5 8.0.1 gave. This file pins the bytes at each boundary whose
 * output depends on them; lint guards the rest. The expected strings were taken from the release before the parser
 * update; one that fails means a read bypasses `innerHtmlOf` / `outerHtmlOf`. `publishSavedDrawioPreviews` is covered in
 * `drawio-previews.integration.test.ts`.
 */

// The attachment root must be set before the import graph reads it.
const { attachmentsRoot, originalAttachmentsRoot } = await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const attachmentsRoot = join(tmpdir(), `html-serialization-${globalThis.crypto.randomUUID()}`);
  const originalAttachmentsRoot = process.env.ATTACHMENTS_DIR;
  process.env.ATTACHMENTS_DIR = attachmentsRoot;
  return { attachmentsRoot, originalAttachmentsRoot };
});

/** One attribute as an editor may write it, as this backend stores it, and with every bracket escaped. */
const IN = 'title="a > b &amp; &lt;c&gt;"';
const OUT = 'title="a > b &amp; <c>"';
const ESCAPED = 'title="a &gt; b &amp; &lt;c&gt;"';
const NONCE = '0123456789abcdef';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);

function notion(blocks: Parameters<typeof convertNotionBlocks>[0]): string {
  return convertNotionBlocks(blocks, { localPageId: 42 }).bodyHtml;
}

function notionText(content: string) {
  return { type: 'text', text: { content, link: null }, plain_text: content, href: null };
}

let app: FastifyInstance;

async function importPreview(markdown: string): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/api/pages/import/preview', payload: { markdown } });
  expect(response.statusCode).toBe(200);
  return z.object({ bodyHtml: z.string() }).parse(response.json()).bodyHtml;
}

beforeAll(async () => {
  await mkdir(path.join(attachmentsRoot, '42'), { recursive: true });
  await writeFile(path.join(attachmentsRoot, '42', 'shot.png'), PNG);
  app = Fastify({ logger: false });
  await app.register(sensible);
  app.decorate('authenticate', async (request: { userId: string; username: string; userRole: string }) => {
    request.userId = 'test-user-id';
    request.username = 'testuser';
    request.userRole = 'user';
  });
  await app.register(pagesImportRoutes, { prefix: '/api' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await rm(attachmentsRoot, { recursive: true, force: true });
  if (originalAttachmentsRoot === undefined) delete process.env.ATTACHMENTS_DIR;
  else process.env.ATTACHMENTS_DIR = originalAttachmentsRoot;
});

const FROZEN_CODE = `<table><tbody><tr><td><pre ${IN} data-title="T"><code>a&#13;b</code></pre></td></tr></tbody></table>`;

const BOUNDARIES: ReadonlyArray<readonly [name: string, run: () => string | Promise<string>, expected: string]> = [
  ['confluenceToHtml', () => confluenceToHtml(`<p ${IN}>x</p>`), `<p ${OUT}>x</p>`],
  [
    'confluenceToHtml, a rebuilt panel body',
    () => confluenceToHtml(`<ac:structured-macro ac:name="info"><ac:rich-text-body><p ${IN}>x</p></ac:rich-text-body></ac:structured-macro>`),
    `<div class="panel-info"><p ${OUT}>x</p></div>`,
  ],
  [
    'confluenceToHtml, a link body',
    () => confluenceToHtml(`<p><ac:link><ri:page ri:content-title="Home" /><ac:link-body><em ${IN}>x</em></ac:link-body></ac:link></p>`),
    `<p><a href="#confluence-page:Home" data-confluence-link="page"><em ${OUT}>x</em></a></p>`,
  ],
  ['htmlToConfluence', () => htmlToConfluence(`<p ${IN}>x</p>`), `<p ${OUT}>x</p>`],
  [
    'assignTaskIds',
    () => assignTaskIds(`<p ${IN}>x</p><ul data-type="taskList"><li data-type="taskItem" data-checked="false">t</li></ul>`).html,
    `<p ${OUT}>x</p><ul data-type="taskList"><li data-type="taskItem" data-checked="false" data-task-id="1">t</li></ul>`,
  ],
  [
    'protectMedia, the body',
    () => protectMedia(`<p ${IN}>x</p><img src="/api/attachments/1/d.png">`).html,
    `<p ${OUT}>x</p> CQ_MEDIA_PLACEHOLDER_0 `,
  ],
  [
    'protectMedia, a medium',
    () => protectMedia(`<img src="/api/attachments/1/d.png" ${IN}>`).media[0]!.html,
    `<img src="/api/attachments/1/d.png" ${OUT}>`,
  ],
  [
    'protectMedia, a frozen code block',
    () => protectMedia(FROZEN_CODE).frozenCode[0]!.html,
    `<pre ${OUT} data-title="T"><code>a\rb</code></pre>`,
  ],
  [
    'protectMedia, a frozen code block with normalised line ends',
    () => protectMedia(FROZEN_CODE).frozenCode[0]!.lineEndForm!,
    `<pre ${OUT} data-title="T"><code>a\nb</code></pre>`,
  ],
  [
    'restoreMedia',
    () => {
      const guarded = protectMedia(`<p ${IN}>x</p><img src="/api/attachments/1/d.png" ${IN}>`);
      return restoreMedia(guarded.html, guarded.media);
    },
    `<p ${OUT}>x</p> <img src="/api/attachments/1/d.png" ${OUT}> `,
  ],
  [
    'convertImproveOutput, code metadata and a replayed block',
    async () => {
      const page = `<pre data-${IN}><code class="language-js">x()</code></pre>${FROZEN_CODE}<p>End</p>`;
      const suggestion = htmlToMarkdown(protectMedia(page, { codeNonce: NONCE }).html, { layoutTokens: true });
      return (await convertImproveOutput(page, suggestion, { provenance: 'code-meta', codeNonce: NONCE })).html;
    },
    `<pre data-${OUT}><code class="language-js">x()</code></pre>\n`
      + `<table><tbody><tr><td><pre ${OUT} data-title="T"><code>a\nb</code></pre></td></tr></tbody></table>\n\n<p>End</p>\n`,
  ],
  [
    'markdownToHtml, a draw.io fence',
    () => markdownToHtml('```drawio\n{"name":"a > b & <c>","xml":"<mxfile/>","src":"/api/attachments/1/d.png"}\n```'),
    '<div class="confluence-drawio" data-diagram-name="a > b &amp; <c>" data-drawio-xml="<mxfile/>"><img src="/api/attachments/1/d.png"></div>\n',
  ],
  // Turndown parses the string again and escapes with its own DOM, so only its text can be pinned here.
  [
    'htmlToEmbeddingText',
    () => htmlToEmbeddingText(`<table ${IN}><tbody><tr><td><table><tbody><tr><td ${IN}>1</td></tr></tbody></table></td></tr></tbody></table>`),
    `<table ${ESCAPED}><tbody><tr><td><table><tbody><tr><td ${ESCAPED}>1</td></tr></tbody></table></td></tr></tbody></table>`,
  ],
  [
    'materializeConfluenceUrlLinks',
    () => materializeConfluenceUrlLinks(`<p ${IN}><a href="#confluence-url:https%3A%2F%2Fexample.com%2Fx">l</a></p>`),
    `<p ${OUT}><a href="https://example.com/x" class="#confluence-url:https%3A%2F%2Fexample.com%2Fx">l</a></p>`,
  ],
  [
    'materializeDrawioPreviews',
    async () => (await materializeDrawioPreviews(`<p ${IN}>x</p><div class="confluence-drawio" data-diagram-name="a > b"></div>`, '42')).html,
    `<p ${OUT}>x</p><div class="confluence-drawio" data-diagram-name="a > b"><span class="drawio-preview-unavailable">Draw.io preview unavailable: a &gt; b</span></div>`,
  ],
  [
    'renderBaselineBodyHtml',
    () => renderBaselineBodyHtml(`<p ${IN}>x</p>`, 42, '0b9f4f0e-7c1e-4e57-9d1b-1b1f7a1e1a11', [], '9001'),
    `<p ${OUT}>x</p>`,
  ],
  [
    'reconcileRestoreCarriers, a spliced run and a spliced start tag',
    () => reconcileRestoreCarriers({
      targetHtml: `<p><em ${IN}>Done</em>  now</p><pre><code class="language-java">class A {}</code></pre>`,
      evidenceStorage: `<p><em ${ESCAPED}>Done</em> <ac:emoticon ac:name="tick" /> now</p>`
        + '<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">java</ac:parameter>'
        + '<ac:parameter ac:name="title">a &gt; b &amp; &lt;c&gt;</ac:parameter>'
        + '<ac:plain-text-body><![CDATA[class A {}]]></ac:plain-text-body></ac:structured-macro>',
      confluenceId: '9001',
      spaceKey: 'OPS',
      features: ALL_STORAGE_DERIVATION_FEATURES,
    }).html,
    `<p><em ${OUT}>Done</em> <span class="confluence-emoticon" data-emoticon-attrs="{&quot;ac:name&quot;:&quot;tick&quot;}" data-emoticon-label="✅" role="img" aria-label="tick"></span> now</p>`
      + `<pre data-${OUT}><code class="language-java">class A {}</code></pre>`,
  ],
  [
    'planLocalImagesForConfluence',
    async () => (await planLocalImagesForConfluence(`<p ${IN}>x</p><img src="/api/attachments/42/shot.png" ${IN}>`)).bodyHtml,
    `<p ${OUT}>x</p><img src="/api/attachments/42/shot.png" ${OUT} data-confluence-filename="shot.png" data-confluence-image-source="attachment">`,
  ],
  [
    'rewriteAttachmentRefs',
    () => rewriteAttachmentRefs(`<p ${IN}>x</p><a href="/api/attachments/42/a.pdf" ${IN}>f</a>`, ['/api/attachments/42/'], '/api/attachments/7/', true).html,
    `<p ${OUT}>x</p><a href="/api/attachments/7/a.pdf" ${OUT}>f</a>`,
  ],
  [
    'the Markdown import',
    () => importPreview('[l](https://example.com "a > b & <c>")'),
    `<p><a href="https://example.com" ${OUT}>l</a></p>\n`,
  ],
  [
    'the Notion import',
    () => notion([{
      object: 'block', id: 'i', type: 'image', has_children: false,
      image: { type: 'file', file: { url: 'https://files.example/a.png' }, caption: [notionText('a > b & <c>')] },
    }]),
    '<img src="/api/local-attachments/42/i-a.png" alt="a > b &amp; <c>">',
  ],
];

describe('serialised HTML keeps its bytes at every boundary (#2221)', () => {
  it.each(BOUNDARIES)('%s', async (_name, run, expected) => {
    expect(await run()).toBe(expected);
  });

  it('legacyCodeApplicationHolds compares both sides in one form', () => {
    const page = (attrs: string): string => `<div ${IN}><pre ${IN}>text</pre></div><pre${attrs}><code ${IN}>x()</code></pre>`;
    expect(legacyCodeApplicationHolds(page(''), page(` data-title="T"`), [{ ordinal: 0, title: 'T', macroParams: null }])).toBe(true);
  });
});

// GHSA-wp8c-jm64-5g84: parse5 before 8.1.1 threw RangeError on two low surrogates in a row. DOMPurify hides that error
// and returns an empty body, so the sanitizer cases assert the text.
describe('two low surrogates in a row are converted, not refused (GHSA-wp8c-jm64-5g84)', () => {
  const PAIR = '\uDC00\uDC00';
  const HTML = `<p title="${PAIR}">x${PAIR}</p>`;

  it.each<readonly [string, () => string | Promise<string>, string]>([
    ['confluenceToHtml', () => confluenceToHtml(HTML), HTML],
    ['htmlToConfluence', () => htmlToConfluence(HTML), HTML],
    ['htmlToText', () => htmlToText(HTML), `x${PAIR}`],
    [
      'assignTaskIds',
      () => assignTaskIds(`${HTML}<ul data-type="taskList"><li data-type="taskItem" data-checked="false">t</li></ul>`).html,
      `${HTML}<ul data-type="taskList"><li data-type="taskItem" data-checked="false" data-task-id="1">t</li></ul>`,
    ],
    ['protectMedia', () => protectMedia(HTML).html, HTML],
    // A paragraph that holds only a token is replaced as a whole.
    [
      'restoreMedia',
      () => restoreMedia(`${HTML}<p>CQ_MEDIA_PLACEHOLDER_0</p>`, [{ token: 'CQ_MEDIA_PLACEHOLDER_0', html: '<img src="/a.png">' }]),
      `${HTML}<img src="/a.png">`,
    ],
    ['the Markdown import', () => importPreview(`x${PAIR} **b**`), `<p>x${PAIR} <strong>b</strong></p>\n`],
    [
      'the Notion import',
      () => notion([{
        object: 'block', id: 'p', type: 'paragraph', has_children: false, paragraph: { rich_text: [notionText(`x${PAIR}`)] },
      }]),
      `<p>x${PAIR}</p>`,
    ],
  ])('%s', async (_name, run, expected) => {
    expect(await run()).toBe(expected);
  });
});
