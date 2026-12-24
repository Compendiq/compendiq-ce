import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

/**
 * #2221: a read of JSDOM-serialised HTML that bypasses `core/services/html-serialization.ts` changes stored and sent
 * bytes. The rule sees the common forms only; `html-serialization-boundaries.test.ts` holds the bytes themselves.
 * Lints synthetic source, like `eslint-boundaries.test.ts`; nothing is written to disk.
 */
const backendDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: backendDir, overrideConfigFile: 'eslint.config.js' });

async function reports(source: string, filePath = 'src/core/services/__probe.ts'): Promise<number> {
  const results = await eslint.lintText(source, { filePath });
  const messages = results.flatMap((result) => result.messages);
  expect(messages.filter((message) => message.fatal)).toEqual([]);
  return messages.filter((message) => message.ruleId === 'no-restricted-syntax').length;
}

const PURIFY = "import DOMPurify from 'isomorphic-dompurify';\n";

describe('the html-serialization lint guard (#2221)', () => {
  it.each([
    ['a property read', 'export const f = (el: Element) => el.innerHTML;'],
    ['a read of outerHTML', 'export const f = (el: Element) => el.outerHTML.length;'],
    ['a computed read', "export const f = (el: Element) => el['innerHTML'];"],
    ['a read by a template-literal key', 'export const f = (el: Element) => el[`innerHTML`];'],
    ['a destructured read', 'export const f = (el: Element) => { const { innerHTML } = el; return innerHTML; };'],
    ['a destructured parameter', 'export const f = ({ outerHTML: html }: Element) => html;'],
    ['a read that is assigned', 'export const f = (a: Element, b: Element) => { a.innerHTML = b.innerHTML; };'],
    ['a compound assignment, which reads first', "export const f = (el: Element) => { el.innerHTML += 'x'; };"],
    ['the parse5 serialiser', "import { serialize } from 'parse5';\nexport const f = serialize;"],
    ['the parse5 serialiser under another name', "import { serializeOuter as s } from 'parse5';\nexport const f = s;"],
    ['a parse5 namespace import', "import * as parse5 from 'parse5';\nexport const f = parse5.serialize;"],
    ['a DOMPurify string', `${PURIFY}export const f = (html: string) => DOMPurify.sanitize(html, { ALLOWED_TAGS: ['p'] });`],
    ['a DOMPurify string by RETURN_DOM: false', `${PURIFY}export const f = (html: string) => DOMPurify.sanitize(html, { RETURN_DOM: false });`],
  ])('reports %s once', async (_name, source) => {
    expect(await reports(source)).toBe(1);
  });

  it.each([
    ['an assignment', "export const f = (el: Element) => { el.innerHTML = '<p></p>'; };"],
    ['an assignment by a template-literal key', "export const f = (el: Element) => { el[`innerHTML`] = '<p></p>'; };"],
    ['another parse5 import', "import { parseFragment } from 'parse5';\nexport const f = parseFragment;"],
    ['a DOMPurify document', `${PURIFY}export const f = (html: string) => DOMPurify.sanitize(html, { RETURN_DOM: true });`],
  ])('accepts %s', async (_name, source) => {
    expect(await reports(source)).toBe(0);
  });

  it('covers the Notion converter, which has a config block of its own, and not test helpers', async () => {
    const read = 'export const f = (el: Element) => el.innerHTML;';
    expect(await reports(read, 'src/domains/knowledge/services/notion-block-converter.ts')).toBe(1);
    expect(await reports(read, 'src/routes/knowledge/search-snippet.test-helpers.ts')).toBe(0);
  });
});
