/**
 * #2147: quote-aware expansion of self-closing tags in the forward pass (storage-derivation feature
 * `empty-elements`), the linear legacy expansion that replays recorded profiles, and the occurrence-level refusal
 * of link carriers only a pre-#2147 reading gives (design/2147-r3-addendum.md).
 *
 * Every storage literal below is fixed by hand with a raw `/>` where the case needs one. Expected write-backs are
 * hand-written writer-canonical literals (#1748 writes `>` as `&gt;` and `"` as `&quot;` and resources expanded);
 * byte identity is claimed only for canonical input, reader-tree equality otherwise. The pre-fix `body_html`
 * literals are what `confluenceToHtml` wrote at 9bb4b1d9, the converter before #2147.
 */
import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  _confluenceToHtmlWithForTest,
  _markLinkOccurrencesForTest,
  _storageExpansionsForTest,
  _storedLinkReadingsForTest,
  confluenceToHtml,
  confluenceToHtmlWithCarrierMarks,
  htmlToConfluence,
  measureStorageExpansion,
} from './content-converter.js';
import { confluenceLinkCarrierOf } from './confluence-link.js';
import {
  ConfluenceStorageRefusedError,
  readConfluenceStorage,
  type StorageElement,
} from './confluence-storage-reader.js';
import {
  ALL_STORAGE_DERIVATION_FEATURES,
  NO_STORAGE_DERIVATION_FEATURES,
  type StorageDerivationFeatures,
} from './storage-derivation.js';
import { STORAGE_READER_CORPUS } from './__fixtures__/storage-reader-corpus.js';
import { LEGACY_CARRIER_FIXTURES } from './__fixtures__/confluence-carrier-legacy.js';
import * as XHTML from './__fixtures__/confluence-xhtml.js';

const { expandEmptyElements, legacyExpandLinear } = _storageExpansionsForTest;
const ALL = ALL_STORAGE_DERIVATION_FEATURES;
/** The full set of the release before #2147. */
const PREVIOUS = new Set(['cell-align', 'link-kinds', 'nested-tasks']) as unknown as StorageDerivationFeatures;

/** The expression the legacy expansion replaces, kept here as the oracle. */
const LEGACY_TAGS = ['ri:user', 'ri:page', 'ri:attachment', 'ri:url', 'ac:emoticon', 'ac:parameter', 'ac:link'];
function legacyRegex(xhtml: string): string {
  let out = xhtml;
  for (const tag of LEGACY_TAGS) out = out.replace(new RegExp(`<${tag}((?:\\s+[^>/]*)?)\\s*/>`, 'g'), `<${tag}$1></${tag}>`);
  return out;
}

/** The storage reader's reading of `storage`: elements, attributes and text, without positions. */
function readerTree(storage: string): unknown {
  const read = readConfluenceStorage(storage);
  if (!read.ok) return read.reason;
  const node = (child: StorageElement | string): unknown => (typeof child === 'string'
    ? child
    : [child.name, child.attributes.map(({ name, value }) => [name, value]), child.children.map(node)]);
  return read.tree.root.children.map(node);
}

function refusal(save: () => string): string | null {
  try {
    save();
    return null;
  } catch (error) {
    if (error instanceof ConfluenceStorageRefusedError) return error.reason;
    throw error;
  }
}

const carriers = (html: string): string[] => [...new JSDOM(`<body>${html}</body>`).window.document.querySelectorAll('a')]
  .map((a) => confluenceLinkCarrierOf(a)).filter((carrier): carrier is string => carrier !== null);

const anchor = (value: string): string =>
  `<p><ac:link ac:anchor="${value}"><ac:plain-text-link-body><![CDATA[jump]]></ac:plain-text-link-body></ac:link></p>`;
/** A raw `/>` in the anchor: the legacy expansion cut it to `See ></ac:link> here`. */
const A = anchor('See /> here');
/** A genuine anchor whose value is exactly that cut value, canonically escaped. */
const C = anchor('See &gt;&lt;/ac:link&gt; here');
const PRE_FIX_C = '<p><a href="#confluence-anchor:See%20%3E%3C%2Fac%3Alink%3E%20here" data-confluence-link="anchor">jump</a></p>';
const edit = (html: string): string => `${html}<p>edit</p>`;

describe('the linear legacy expansion (#2147 r2 M9b)', () => {
  it('writes what the backtracking expression wrote, over random strings of the edge alphabet', () => {
    const alphabet = ['<ri:user', '<ac:link', '<ri:page', '<ac:parameter', '<ri:url', '<ac:emoticon', '<ri:attachment', ' ', '\t',
      '\n', '/', '>', '/>', '"', "'", 'a', '=', '<', '<!--', '-->', '\u00a0', '\u2028'];
    let seed = 2147;
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let i = 0; i < 50_000; i += 1) {
      let input = '';
      const length = 1 + next(24);
      for (let j = 0; j < length; j += 1) input += alphabet[next(alphabet.length)];
      expect(legacyExpandLinear(input), JSON.stringify(input)).toBe(legacyRegex(input));
    }
  });

  it.each([
    ['a value-less self-closing tag', '<ri:user/>'],
    ['white space before /> (kept)', '<ri:user ri:userkey="x" />'],
    ['a `/>` inside a quoted value (cut, as before)', '<ac:link ac:anchor="See /> here"/>'],
    ['a `/` in a value (left open, as before)', '<ri:url ri:value="https://x/y" />'],
    ['a longer name sharing the prefix', '<ri:username a="b"/><ac:link-body/>'],
    ['a comment (not skipped, as before)', '<!-- <ac:link ac:anchor="x"/> -->'],
    ['adjacent tags', '<ri:user ri:userkey="a"/><ri:user ri:userkey="b"/>'],
  ])('writes the bytes of the expression for %s', (_name, input) => {
    expect(legacyExpandLinear(input)).toBe(legacyRegex(input));
  });
});

describe('expandEmptyElements (#2147)', () => {
  it.each([
    ['a parameterless macro', '<ac:structured-macro ac:name="toc" />', '<ac:structured-macro ac:name="toc" ></ac:structured-macro>'],
    ['a paragraph', '<p/><p>x</p>', '<p></p><p>x</p>'],
    ['a listed tag, to the bytes the legacy expansion wrote', '<ri:user ri:userkey="x" />', '<ri:user ri:userkey="x" ></ri:user>'],
    ['a `/>` in a double-quoted value', '<ac:link ac:anchor="See /> here"/>', '<ac:link ac:anchor="See /> here"></ac:link>'],
    ['a `/>` in a single-quoted value', "<ri:attachment ri:filename='a \"b\" /> c.pdf' />", "<ri:attachment ri:filename='a \"b\" /> c.pdf' ></ri:attachment>"],
    ['a `/` in a value', '<ri:url ri:value="https://x/y" />', '<ri:url ri:value="https://x/y" ></ri:url>'],
    ['an unquoted value, which holds a `/`', '<x a=b/><y a=b />', '<x a=b/><y a=b ></y>'],
    ['a stray `/` before the end', '<x / a="1"/>', '<x / a="1"></x>'],
    ['the name as written', '<AC:Task-Id/>', '<AC:Task-Id></AC:Task-Id>'],
  ])('expands %s', (_name, input, expanded) => {
    expect(expandEmptyElements(input)).toBe(expanded);
  });

  it.each([
    ['void elements in any case', '<p>a<br/>b<BR />c<img src="x"/><hr/></p>'],
    ['a comment', '<p>a<!-- <ac:link ac:anchor="x"/> --> b</p>'],
    ['comments ending at `--!>`, `<!-->` and `<!--->`', '<!-- <p/> --!><!--><!---><!-- a -- b <q/> -->'],
    ['a processing instruction to its first `>`', '<?x data="<p/>"?>'],
    ['a doctype and a bogus comment', '<!DOCTYPE x><![CDATA[a]]>'],
    ['style content', '<style>a<b/>c</style><p>x</p>'],
    ['textarea content, ended in any case', '<textarea><q/></TEXTAREA >'],
    ['an end tag whose attribute holds `/>`', '</p a="/>">'],
    ['text with a stray `<`', 'a < b and a <3 c'],
  ])('copies %s unchanged', (_name, input) => {
    expect(expandEmptyElements(input)).toBe(input);
  });

  it('expands a self-closing raw-text tag and opens no text content', () => {
    expect(expandEmptyElements('<style/><p/>')).toBe('<style></style><p></p>');
  });

  it('expands after an end tag that holds `/>` in a value and after text content', () => {
    expect(expandEmptyElements('</p a="/>"><q/>')).toBe('</p a="/>"><q></q>');
    expect(expandEmptyElements('<style><q/></style><q/>')).toBe('<style><q/></style><q></q>');
  });

  it.each([
    ['double-escaped script data', '<!--<script></script><p/>-->'],
    ['case-insensitive double-escape words', '<!--<ScRiPt ></sCrIpT ><p/>-->'],
    ['slash-delimited double-escape words', '<!--<script/></script/><p/>-->'],
    ['whitespace-delimited double-escape words', '<!--<script\t></script\n><p/>-->'],
    ['a longer word does not enter double-escaped data', '<!--<scriptx><p/>-->'],
    ['a non-delimiter does not enter double-escaped data', '<!--<script!><p/>-->'],
    ['a longer end word does not leave double-escaped data', '<!--<script></scriptx><p/></script><q/>-->'],
    ['a non-delimiter does not leave double-escaped data', '<!--<script></script!><p/></script><q/>-->'],
    ['less-than signs reconsumed in escaped data', '<!--<<script></script><p/>-->'],
    ['less-than signs reconsumed in double-escaped data', '<!--<script><</script><p/>-->'],
    ['dashes leave double-escaped data', '<!--<script>--><p/>'],
    ['a single dash stays double-escaped', '<!--<script>-></script><p/>-->'],
    ['a mismatched end tag stays escaped', '<!--</scripty><p/>-->'],
    ['an incomplete escape start stays script data', '<!-<p/>'],
  ])('preserves %s and expands the real following sibling', (_name, raw) => {
    const storage = `<script>${raw}</script><p/>`;
    expect(expandEmptyElements(storage)).toBe(`<script>${raw}</script><p></p>`);
    for (const html of [storage, expandEmptyElements(storage), confluenceToHtml(storage)]) {
      const doc = new JSDOM(`<body>${html}</body>`).window.document;
      const script = doc.querySelector('script')!;
      expect(script.textContent).toBe(raw);
      expect(script.nextElementSibling?.outerHTML).toBe('<p></p>');
    }
  });

  it('preserves the XML-readable double-escaped fixture through the actual converter', () => {
    const storage = '<script><!--<script></script><p/>--></script><p/>';
    expect(readConfluenceStorage(storage).ok).toBe(true);
    const doc = new JSDOM(`<body>${confluenceToHtml(storage)}</body>`).window.document;
    expect(doc.querySelector('script')?.textContent).toBe('<!--<script></script><p/>-->');
    expect(doc.querySelector('script')?.nextElementSibling?.outerHTML).toBe('<p></p>');
    for (const features of [PREVIOUS, NO_STORAGE_DERIVATION_FEATURES]) {
      expect(_confluenceToHtmlWithForTest(storage, features)).toBe('<script><!--<script></script><p/>--></script><p></p>');
    }
  });

  it.each(['style', 'xmp', 'iframe', 'noembed', 'noframes', 'textarea', 'title'])(
    'keeps %s text until its own end tag, without script escape states',
    (name) => {
      const raw = '<!--<script></script><p/>-->';
      const storage = `<${name}>${raw}</${name.toUpperCase()} ><p/>`;
      expect(expandEmptyElements(storage)).toBe(`<${name}>${raw}</${name.toUpperCase()} ><p></p>`);
      for (const html of [storage, expandEmptyElements(storage), confluenceToHtml(storage)]) {
        const doc = new JSDOM(`<body>${html}</body>`).window.document;
        const element = doc.querySelector(name)!;
        expect(element.textContent).toBe(raw);
        expect(element.nextElementSibling?.outerHTML).toBe('<p></p>');
      }
    },
  );

  it.each(['style', 'xmp', 'iframe', 'noembed', 'noframes', 'textarea', 'title'])(
    'closes %s at its first own end tag even after a comment and a nested-looking start tag',
    (name) => {
      const raw = `<!--/*<${name}>*/`;
      const storage = `<${name}>${raw}</${name}><p/>--><q/>`;
      expect(expandEmptyElements(storage)).toBe(`<${name}>${raw}</${name}><p></p>--><q></q>`);
      const original = new JSDOM(`<body>${storage}</body>`).window.document;
      expect(original.querySelector(name)?.textContent).toBe(raw);
      for (const html of [expandEmptyElements(storage), confluenceToHtml(storage)]) {
        const doc = new JSDOM(`<body>${html}</body>`).window.document;
        const element = doc.querySelector(name)!;
        expect(element.textContent).toBe(raw);
        expect(element.nextElementSibling?.outerHTML).toBe('<p></p>');
        expect(element.nextElementSibling?.nextElementSibling?.outerHTML).toBe('<q></q>');
      }
    },
  );

  it('treats noscript as markup in JSDOM with scripting disabled', () => {
    const storage = '<noscript><p/></noscript><q/>';
    const expanded = expandEmptyElements(storage);
    expect(expanded).toBe('<noscript><p></p></noscript><q></q>');
    const doc = new JSDOM(`<body>${expanded}</body>`).window.document;
    expect(doc.querySelector('noscript')?.innerHTML).toBe('<p></p>');
    expect(doc.querySelector('noscript')?.nextElementSibling?.outerHTML).toBe('<q></q>');
  });

  it('never expands plaintext and stops at it', () => {
    expect(expandEmptyElements('<p/><plaintext/><p/>')).toBe('<p></p><plaintext/><p/>');
    expect(expandEmptyElements('<p/><PLAINTEXT><p/>')).toBe('<p></p><PLAINTEXT><p/>');
  });

  it.each([
    ['an unterminated quote', '<p/><x a="b/><p/>'],
    ['an unterminated tag', '<p/><x a'],
    ['an unterminated comment', '<p/><!-- <q/>'],
    ['unterminated text content', '<p/><style><q/>'],
    ['unterminated double-escaped script data', '<p/><script><!--<script></script><q/>'],
  ])('copies the rest of %s as it is and does not throw', (_name, input) => {
    expect(expandEmptyElements(input)).toBe(`<p></p>${input.slice('<p/>'.length)}`);
  });
});

describe('the expansions stay linear (#2147 r2 M9b)', () => {
  it('reads a 3 MB tag a bounded number of times per character, in both expansions and the comparison', () => {
    const n = 1_000_000;
    const input = `<p><ac:link${' '.repeat(n)}ac:anchor="${'a '.repeat(n)}"></ac:link></p>`;
    const work = measureStorageExpansion(input);
    expect(work.newVisited).toBeLessThanOrEqual(2 * input.length);
    expect(work.legacyVisited).toBeLessThanOrEqual(8 * input.length);
    expect(work.compared).toBeLessThanOrEqual(input.length + 1);
  });

  it('bounds the legacy expansion by its seven passes on every listed tag followed by long white space', () => {
    const input = LEGACY_TAGS.map((tag) => `<${tag}${' '.repeat(50_000)}a="/>"`).join('').repeat(4);
    const work = measureStorageExpansion(input);
    expect(work.legacyVisited).toBeLessThanOrEqual(14 * input.length);
    expect(work.newVisited).toBeLessThanOrEqual(2 * input.length);
  });

  it.each([
    '<!--<script></script><p/>-->',
    '<!--<scriptx></scriptx><p/>-->',
    '<!--<script></scriptx></script!><<p/></script>-->',
    '<!-<<!--<ScRiPt/><!--x</ScRiPt/>-->',
  ])('bounds script-state scanning and leaves its raw text unchanged: %s', (raw) => {
    const input = `<script>${raw.repeat(10_000)}</script><p/>`;
    expect(expandEmptyElements(input)).toBe(`<script>${raw.repeat(10_000)}</script><p></p>`);
    const work = measureStorageExpansion(input);
    expect(work.newVisited).toBeLessThanOrEqual(2 * input.length);
    expect(work.legacyVisited).toBeLessThanOrEqual(14 * input.length);
    expect(work.compared).toBeLessThanOrEqual(input.length + 1);
  });

  it('converts the whitespace run that took the expression 14.9 s', () => {
    const input = `<p><ac:link${' '.repeat(4_000)}ac:anchor="x"><ac:plain-text-link-body><![CDATA[y]]></ac:plain-text-link-body></ac:link></p>`;
    expect(confluenceToHtml(input)).toBe('<p><a href="#confluence-anchor:x" data-confluence-link="anchor">y</a></p>');
  });
});

describe('forward and write-back with empty-elements (#2147)', () => {
  // §3 byte oracle: storage with a raw `/>` in both quote styles, its writer-canonical write-back and its targets.
  it.each([
    [
      'page, `"…"`',
      '<p>See <ac:link><ri:page ri:content-title="CI /> CD" ri:space-key="OPS" /><ac:plain-text-link-body><![CDATA[runbook]]></ac:plain-text-link-body></ac:link> now.</p>',
      '<p>See <ac:link><ri:page ri:content-title="CI /&gt; CD" ri:space-key="OPS"></ri:page><ac:plain-text-link-body><![CDATA[runbook]]></ac:plain-text-link-body></ac:link> now.</p>',
    ],
    [
      "attachment, `'…\"…\"…'`",
      "<p>Get <ac:link><ri:attachment ri:filename='a \"b\" /> c.pdf' /></ac:link> now.</p>",
      '<p>Get <ac:link><ri:attachment ri:filename="a &quot;b&quot; /&gt; c.pdf"></ri:attachment></ac:link> now.</p>',
    ],
    [
      'anchor, `"…"`',
      '<p>Jump <ac:link ac:anchor="See /> here"><ac:plain-text-link-body><![CDATA[there]]></ac:plain-text-link-body></ac:link> now.</p>',
      '<p>Jump <ac:link ac:anchor="See /&gt; here"><ac:plain-text-link-body><![CDATA[there]]></ac:plain-text-link-body></ac:link> now.</p>',
    ],
    [
      "anchor, a `'` inside `\"…\"`",
      `<p>Jump <ac:link ac:anchor="it's /> x"><ac:plain-text-link-body><![CDATA[there]]></ac:plain-text-link-body></ac:link> now.</p>`,
      `<p>Jump <ac:link ac:anchor="it's /&gt; x"><ac:plain-text-link-body><![CDATA[there]]></ac:plain-text-link-body></ac:link> now.</p>`,
    ],
  ])('writes back a %s link with its target', (_name, storage, canonical) => {
    const written = htmlToConfluence(confluenceToHtml(storage), { previousStorage: storage });
    expect(written).toBe(canonical);
    expect(readerTree(written)).toEqual(readerTree(storage));
    // Canonical input is written back byte for byte.
    expect(htmlToConfluence(confluenceToHtml(canonical), { previousStorage: canonical })).toBe(canonical);
  });

  it('keeps the corrupted reading under the previous profile and the empty set', () => {
    for (const set of [PREVIOUS, NO_STORAGE_DERIVATION_FEATURES]) {
      expect(_confluenceToHtmlWithForTest(A, set)).toBe(
        '<p><a href="#confluence-anchor:See%20%3E%3C%2Fac%3Alink%3E%20here" data-confluence-link="anchor">jump</a></p>',
      );
    }
    expect(confluenceToHtml(A)).toBe('<p><a href="#confluence-anchor:See%20%2F%3E%20here" data-confluence-link="anchor">jump</a></p>');
  });

  it.each([
    ['a parameterless toc', '<ac:structured-macro ac:name="toc" /><p>after</p><h1>H</h1>'],
    ['an empty paragraph before a code macro',
      '<p /><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[a <b/> c]]></ac:plain-text-body></ac:structured-macro><p>after</p>'],
    ['a blog post, a space and a URL with a body', '<p><ac:link><ri:blog-post ri:content-title="News" ri:posting-day="2024/05/01" />'
      + '<ac:plain-text-link-body><![CDATA[b]]></ac:plain-text-link-body></ac:link> <ac:link><ri:space ri:space-key="ENG" />'
      + '<ac:plain-text-link-body><![CDATA[s]]></ac:plain-text-link-body></ac:link> <ac:link><ri:url ri:value="https://example.com/x" />'
      + '<ac:plain-text-link-body><![CDATA[u]]></ac:plain-text-link-body></ac:link></p><p>after</p>'],
    ['an emoticon with a `/` in a value', '<p>a <ac:emoticon ac:name="smile" ac:emoji-fallback="a/b" /> b</p><p>after</p>'],
  ])('keeps the siblings after %s, in order', (_name, storage) => {
    const written = htmlToConfluence(confluenceToHtml(storage), { previousStorage: storage });
    const order = (s: string): string[] => [...s.matchAll(/<(p|h1|ac:structured-macro|ac:link|ac:emoticon)\b/g)].map((m) => m[1]!);
    expect(order(written)).toEqual(order(storage));
    expect(written).toContain('<p>after</p>');
  });

  it('loses the siblings of a self-closing toc without the feature, as the release before did', () => {
    const storage = '<ac:structured-macro ac:name="toc" /><p>after</p>';
    expect(_confluenceToHtmlWithForTest(storage, PREVIOUS)).not.toContain('after');
    expect(confluenceToHtml(storage)).toContain('<p>after</p>');
  });

  it('reads a self-closing stored task id as an empty element', () => {
    const storage = '<ac:task-list><ac:task><ac:task-id/><ac:task-status>incomplete</ac:task-status><ac:task-body>Alpha</ac:task-body></ac:task></ac:task-list><p>after</p>';
    expect(confluenceToHtml(storage)).toContain('<p>after</p>');
  });

  it('leaves CDATA, comments and raw text holding `/>` as the reader reads them', () => {
    const storage = '<p>a<!-- <ac:link ac:anchor="x"/> --> b</p><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[<x/> /> "q"]]></ac:plain-text-body></ac:structured-macro>';
    expect(confluenceToHtml(storage)).toContain('<!-- <ac:link ac:anchor="x"/> -->');
    expect(confluenceToHtml(storage)).toContain('&lt;x/&gt; /&gt; "q"');
    expect(_confluenceToHtmlWithForTest(storage, PREVIOUS)).toContain('<!-- <ac:link ac:anchor="x"></ac:link> -->');
  });

  it('does not double void elements', () => {
    expect(htmlToConfluence(confluenceToHtml('<p>a<br/>b<BR/>c</p>'))).toBe('<p>a<br />b<br />c</p>');
  });

  it.each([
    ['an unterminated quote', '<p a="b/>x'],
    ['a stray `<`', '<p>a < b</p>'],
  ])('converts %s without throwing', (_name, storage) => {
    expect(() => confluenceToHtml(storage)).not.toThrow();
  });
});

describe('stale link carriers are refused per occurrence (#2147 r3)', () => {
  const PAGE = '<p>See <ac:link><ri:page ri:content-title="CI /> CD" ri:space-key="OPS" /><ac:plain-text-link-body><![CDATA[runbook]]></ac:plain-text-link-body></ac:link> now.</p>';
  const PAGE_PRE_FIX = '<p>See <a href="#confluence-page:CI%20%3E%3C%2Fri%3Apage%3E%20CD?ri:space-key=OPS" data-confluence-link="page">runbook</a> now.</p>';
  const ATTACHMENT = "<p>Get <ac:link><ri:attachment ri:filename='a \"b\" /> c.pdf' /></ac:link> now.</p>";
  const ATTACHMENT_PRE_FIX = '<p>Get <a href="#confluence-attachment:a%20%22b%22%20%3E%3C%2Fri%3Aattachment%3E%20c.pdf" data-confluence-link="attachment">a "b" &gt;&lt;/ri:attachment&gt; c.pdf</a> now.</p>';
  const ANCHOR_PRE_FIX = '<p><a href="#confluence-anchor:See%20%3E%3C%2Fac%3Alink%3E%20here" data-confluence-link="anchor">jump</a></p>';
  const CHAIN = anchor('x /> y /> z') + anchor('x &gt;&lt;&#47;ac:link&gt; y /> z');
  const CHAIN_PRE_FIX = '<p><a href="#confluence-anchor:x%20%3E%3C%2Fac%3Alink%3E%20y%20%2F%3E%20z" data-confluence-link="anchor">jump</a></p>'
    + '<p><a href="#confluence-anchor:x%20%3E%3C%2Fac%3Alink%3E%20y%20%3E%3C%2Fac%3Alink%3E%20z" data-confluence-link="anchor">jump</a></p>';
  const BALANCED = `${A}<ac:structured-macro ac:name="toc" />${C}`;
  const BALANCED_PRE_FIX = `${ANCHOR_PRE_FIX}<div class="confluence-toc">[Table of Contents]</div>`;
  const PI_DIVERGING = '<p>a <?x > <ac:link ac:anchor="q /> r"/> ?> b</p>';
  const PI_DIVERGING_PRE_FIX = '<p>a <!--?x --> <a href="#confluence-anchor:q%20%3E%3C%2Fac%3Alink%3E%20r" data-confluence-link="anchor">q &gt;&lt;/ac:link&gt; r</a> ?&gt; b</p>';
  const PI_EQUAL = '<p>a <?x > <ac:link ac:anchor="y"/> ?> b</p>';
  const PI_EQUAL_PRE_FIX = '<p>a <!--?x --> <a href="#confluence-anchor:y" data-confluence-link="anchor">y</a> ?&gt; b</p>';

  const save = (html: string, storage: string, features?: StorageDerivationFeatures) =>
    (): string => htmlToConfluence(html, { previousStorage: storage, derivationFeatures: features });

  it.each([
    ['page', PAGE, PAGE_PRE_FIX, 'CI /&gt; CD'],
    ['attachment', ATTACHMENT, ATTACHMENT_PRE_FIX, 'a &quot;b&quot; /&gt; c.pdf'],
    ['anchor', A, ANCHOR_PRE_FIX, 'See /&gt; here'],
    ['link a processing instruction holds, diverging', PI_DIVERGING, PI_DIVERGING_PRE_FIX, 'q /&gt; r'],
  ])('refuses an edit of the pre-fix body_html of a %s link and writes the target after a re-sync', (_name, storage, preFix, value) => {
    expect(refusal(save(edit(preFix), storage))).toBe('changed-link-target');
    const written = save(edit(confluenceToHtml(storage)), storage)();
    expect(written).toContain(value);
    expect(written).not.toContain('&gt;&lt;/');
  });

  it('saves a genuine escaped target, before and after a re-sync, and reads the legacy expansion for none of it', () => {
    expect(confluenceToHtml(C)).toBe(PRE_FIX_C);
    expect(save(edit(PRE_FIX_C), C)()).toBe(edit(C));
    expect(_storedLinkReadingsForTest(C, ALL)).toMatchObject({ divergentPasses: [], unsafe: [], legacyReadings: 0 });
  });

  it('saves a link a processing instruction holds when the two expansions agree (review r4 m4-1)', () => {
    expect(_storedLinkReadingsForTest(PI_EQUAL, ALL)).toMatchObject({ divergentPasses: [], unsafe: [], legacyReadings: 0 });
    expect(save(edit(PI_EQUAL_PRE_FIX), PI_EQUAL)()).toContain('ac:anchor="y"');
    // The diverging one has no stored occurrence: its legacy emission is untied, so unsafe.
    expect(_storedLinkReadingsForTest(PI_DIVERGING, ALL)).toMatchObject({
      divergentPasses: [0],
      unsafe: ['#confluence-anchor:q%20%3E%3C%2Fac%3Alink%3E%20r'],
      legacyReadings: 1,
    });
  });

  it.each([
    ['an anchor beside a genuine one with its cut value (r2 collision)', A + C, `${ANCHOR_PRE_FIX}${PRE_FIX_C}`],
    ['the B3-1 chain', CHAIN, CHAIN_PRE_FIX],
    ['the B3-1 balanced page, A, an empty toc, C', BALANCED, BALANCED_PRE_FIX],
  ])('refuses %s before and after a re-sync', (_name, storage, preFix) => {
    expect(refusal(save(edit(preFix), storage))).toBe('changed-link-target');
    expect(refusal(save(edit(confluenceToHtml(storage)), storage))).toBe('changed-link-target');
  });

  it('refuses the chain\'s surviving C2 when the second paragraph is deleted in the pre-fix editor', () => {
    const firstOnly = CHAIN_PRE_FIX.slice(0, CHAIN_PRE_FIX.indexOf('</p>') + 4);
    expect(carriers(firstOnly)).toEqual(['#confluence-anchor:x%20%3E%3C%2Fac%3Alink%3E%20y%20%2F%3E%20z']);
    expect(refusal(save(edit(firstOnly), CHAIN))).toBe('changed-link-target');
    expect(_storedLinkReadingsForTest(CHAIN, ALL).unsafe.sort()).toEqual([
      '#confluence-anchor:x%20%3E%3C%2Fac%3Alink%3E%20y%20%2F%3E%20z',
      '#confluence-anchor:x%20%3E%3C%2Fac%3Alink%3E%20y%20%3E%3C%2Fac%3Alink%3E%20z',
    ]);
  });

  it('treats every legacy emission of storage the reader stops on as unsafe when the expansions differ', () => {
    const deep = `${A}${'<div>'.repeat(1_100)}x${'</div>'.repeat(1_100)}`;
    expect(readConfluenceStorage(deep)).toMatchObject({ ok: false, reason: 'too-deep' });
    expect(_storedLinkReadingsForTest(deep, ALL).unsafe).toEqual(['#confluence-anchor:See%20%3E%3C%2Fac%3Alink%3E%20here']);
    expect(refusal(save(edit(confluenceToHtml(deep)), deep))).toBeNull();
    expect(refusal(save(edit(_confluenceToHtmlWithForTest(deep, PREVIOUS)), deep))).toBe('changed-link-target');
  });

  it('checks every pass: a `/>` only the second pass reads is caught', () => {
    // No stored tag is self-closing and the value is canonical, so the first pass's two expansions agree. The
    // nested panel is left raw for a second pass, and JSDOM serialised its parameter's `>` raw there.
    const storage = '<ac:structured-macro ac:name="info"><ac:rich-text-body><ac:structured-macro ac:name="info">'
      + '<ac:parameter ac:name="q /&gt; r"></ac:parameter>'
      + '<ac:rich-text-body><p>x</p></ac:rich-text-body></ac:structured-macro></ac:rich-text-body></ac:structured-macro>';
    expect(expandEmptyElements(storage)).toBe(legacyExpandLinear(storage));
    expect(_storedLinkReadingsForTest(storage, ALL).divergentPasses).toEqual([1]);
  });

  it('writes the old bytes, refusing nothing new, under the previous profile', () => {
    expect(save(edit(ANCHOR_PRE_FIX), A, PREVIOUS)()).toBe(
      '<p><ac:link ac:anchor="See &gt;&lt;/ac:link&gt; here"><ac:plain-text-link-body><![CDATA[jump]]></ac:plain-text-link-body></ac:link></p><p>edit</p>',
    );
    expect(save(edit(CHAIN_PRE_FIX), CHAIN, PREVIOUS)()).toBe(edit(
      '<p><ac:link ac:anchor="x &gt;&lt;/ac:link&gt; y /&gt; z"><ac:plain-text-link-body><![CDATA[jump]]></ac:plain-text-link-body></ac:link></p>'
      + '<p><ac:link ac:anchor="x &gt;&lt;/ac:link&gt; y &gt;&lt;/ac:link&gt; z"><ac:plain-text-link-body><![CDATA[jump]]></ac:plain-text-link-body></ac:link></p>',
    ));
  });

  it('refuses a stale ri:url carrier (the D19 regression) and writes the faithful one after a re-sync', () => {
    const storage = '<p><ac:link><ri:url ri:value="mailto:a/>b" /><ac:plain-text-link-body><![CDATA[u]]></ac:plain-text-link-body></ac:link> tail</p>';
    const preFix = '<p><a href="mailto:a></ri:url>b" class="#confluence-url:mailto%3Aa%3E%3C%2Fri%3Aurl%3Eb?body=plain" data-confluence-link="url">u</a> tail</p>';
    expect(refusal(save(edit(preFix), storage))).toBe('changed-link-target');
    expect(refusal(save(edit(preFix), storage, PREVIOUS))).toBe('changed-link-target');
    const written = save(edit(confluenceToHtml(storage)), storage)();
    expect(readerTree(written)).toEqual(readerTree(`${storage}<p>edit</p>`));
  });

  it('marks stored links inertly: the forward HTML of the corpus is the same with and without the marks', () => {
    const marker = 'data-cq-link-occurrence-0123456789abcdef';
    const storages = [
      ...STORAGE_READER_CORPUS.map((entry) => entry.storage),
      ...Object.values(LEGACY_CARRIER_FIXTURES).map((fixture) => fixture.storage),
      ...Object.values(XHTML).filter((value): value is string => typeof value === 'string'),
      A, C, CHAIN, BALANCED, PAGE, ATTACHMENT, PI_DIVERGING, PI_EQUAL,
    ];
    let links = 0;
    for (const storage of storages) {
      const marked = _markLinkOccurrencesForTest(storage, marker);
      if (marked === null || marked === storage) continue;
      links += marked.split(marker).length - 1;
      for (const set of [ALL, PREVIOUS]) {
        let plain: string;
        try {
          plain = _confluenceToHtmlWithForTest(storage, set);
        } catch {
          continue;
        }
        const read = _confluenceToHtmlWithForTest(marked, set).replace(new RegExp(` ${marker}="\\d+"`, 'g'), '');
        expect(read, storage).toBe(plain);
      }
    }
    expect(links).toBeGreaterThan(40);
  });
});

describe('the opt-in refusal of unverified link targets (#2147, writers without a stored storage)', () => {
  const corrupted = '<p><a href="#confluence-anchor:See%20%3E%3C%2Fac%3Alink%3E%20here" data-confluence-link="anchor">jump</a></p>';
  const page = '<p><a href="#confluence-page:CI%20%3E%3C%2Fri%3Apage%3E%20CD?ri:space-key=OPS" data-confluence-link="page">r</a></p>';
  const attachment = '<p><a href="#confluence-attachment:a%20%3E%3C%2Fri%3Aattachment%3E%20b.pdf" data-confluence-link="attachment">f</a></p>';
  // A genuine anchor written escaped; its decoded value holds the same closing tag.
  const genuine = C;
  const genuineHtml = PRE_FIX_C;

  it.each([
    ['an anchor', corrupted],
    ['a page title', page],
    ['an attachment filename', attachment],
  ])('refuses %s holding its closing tag without an origin, and nothing in creation', (_name, html) => {
    expect(refusal(() => htmlToConfluence(html, { refuseUnverifiedLinkTargets: true }))).toBe('unverified-link-target');
    expect(refusal(() => htmlToConfluence(html))).toBeNull();
  });

  it('refuses a genuine escaped target without an origin too: the signature cannot tell them apart', () => {
    expect(refusal(() => htmlToConfluence(genuineHtml, { refuseUnverifiedLinkTargets: true }))).toBe('unverified-link-target');
  });

  it('writes a genuine target the origin emits, byte for byte, and refuses one the origin does not hold', () => {
    expect(htmlToConfluence(genuineHtml, { previousStorage: genuine, refuseUnverifiedLinkTargets: true })).toBe(genuine);
    expect(refusal(() => htmlToConfluence(genuineHtml, { previousStorage: '<p>other</p>', refuseUnverifiedLinkTargets: true })))
      .toBe('unverified-link-target');
    // The corrupted carrier of a raw `/>` origin is refused by the stale rule first.
    expect(refusal(() => htmlToConfluence(corrupted, { previousStorage: A, refuseUnverifiedLinkTargets: true })))
      .toBe('changed-link-target');
  });

  it('examines only the primary target', () => {
    const secondary = '<p><a href="#confluence-page:Home?ri:space-key=A%3E%3C%2Fri%3Apage%3EB" data-confluence-link="page">h</a></p>';
    expect(refusal(() => htmlToConfluence(secondary, { refuseUnverifiedLinkTargets: true }))).toBeNull();
  });

  it('does nothing under a profile without empty-elements', () => {
    expect(refusal(() => htmlToConfluence(corrupted, { refuseUnverifiedLinkTargets: true, derivationFeatures: PREVIOUS }))).toBeNull();
  });
});

describe('the carrier-marked conversion derives with the stated set (#2147 r2 M4)', () => {
  it('expands a comment only without empty-elements, and marks the same emoticon either way', () => {
    const storage = '<p>a<!-- <ac:link ac:anchor="x"/> --> b <ac:emoticon ac:name="smile" /></p>';
    const read = readConfluenceStorage(storage);
    if (!read.ok) throw new Error(read.reason);
    const marker = 'data-cq-0123456789abcdef0123456789abcdef';
    const convert = (features: StorageDerivationFeatures) => confluenceToHtmlWithCarrierMarks(storage, undefined, undefined, {
      tree: read.tree,
      marker,
      limits: { marks: 64, passes: 16, html: 1_000_000, work: 1_000_000 },
      features,
    });
    const all = convert(ALL);
    const previous = convert(PREVIOUS);
    if (!all.ok || !previous.ok) throw new Error('not converted');
    expect(all.html).toContain('<!-- <ac:link ac:anchor="x"/> -->');
    expect(previous.html).toContain('<!-- <ac:link ac:anchor="x"></ac:link> -->');
    for (const result of [all, previous]) {
      const marks: unknown[] = [...new JSDOM(`<body>${result.html}</body>`).window.document.querySelectorAll(`[${marker}]`)]
        .map((element) => JSON.parse(element.getAttribute(marker)!));
      expect(marks).toMatchObject([{ k: 'emoticon' }]);
    }
  });
});
