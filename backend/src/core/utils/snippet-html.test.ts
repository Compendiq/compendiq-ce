import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestDb, teardownTestDb, isDbAvailable } from '../../test-db-helper.js';
import { query } from '../db/postgres.js';
import {
  escapeSnippetHtml,
  HEADLINE_ALT_OPTIONS_SQL,
  HEADLINE_OPTIONS_SQL,
  headlineNeedsAlternateSql,
  keywordHeadlineHtml,
  restoredKeywordHeadlineHtml,
  takeCodePoints,
} from './snippet-html.js';

const S = '\u0001';
const E = '\u0002';
const AS = '\u0003';
const AE = '\u0004';

describe('escapeSnippetHtml (#1964)', () => {
  it('escapes the five HTML-significant characters', () => {
    expect(escapeSnippetHtml(`a&b<c>d"e'f`)).toBe('a&amp;b&lt;c&gt;d&quot;e&#39;f');
  });

  it('escapes text that already looks like an entity, so it renders as written', () => {
    expect(escapeSnippetHtml('Use &lt;br&gt; &amp;')).toBe('Use &amp;lt;br&amp;gt; &amp;amp;');
  });

  it('leaves every other character untouched, control characters included', () => {
    const text = `Ünïcödé — 日本語 \u{1F600}\t\n\\%_${S}${E}${AS}${AE}`;
    expect(escapeSnippetHtml(text)).toBe(text);
  });
});

describe('takeCodePoints (#1964)', () => {
  it('counts a supplementary character as one, never returning half of it', () => {
    const text = `${'a'.repeat(299)}😀z`;
    expect(takeCodePoints(text, 300)).toBe(`${'a'.repeat(299)}😀`);
    expect(takeCodePoints(text, 299)).toBe('a'.repeat(299));
  });

  it('returns shorter text unchanged and counts a lone surrogate as one', () => {
    expect(takeCodePoints('abc', 300)).toBe('abc');
    expect(takeCodePoints('a\ud83dbc', 2)).toBe('a\ud83d');
  });
});

describe('keywordHeadlineHtml without an alternate headline (#1964)', () => {
  it('turns balanced primary selectors into marks and escapes every other run once', () => {
    expect(keywordHeadlineHtml(`Use &lt;${S}br${E}&gt; for a ${S}line${E} <mark>x</mark> "q"`, null)).toBe(
      'Use &amp;lt;<mark>br</mark>&amp;gt; for a <mark>line</mark> &lt;mark&gt;x&lt;/mark&gt; &quot;q&quot;',
    );
  });

  it('keeps the alternate selector characters as text', () => {
    expect(keywordHeadlineHtml(`${AS}a${AE} ${S}b${E}`, null)).toBe(`${AS}a${AE} <mark>b</mark>`);
  });

  it.each([
    ['a nested start', `${S}a${S}b${E}c${E}`],
    ['a stop with no open mark', `a${E} ${S}b${E}`],
    ['a mark still open at the end', `${S}a${E} <b> ${S}c`],
    ['a late nested start after a valid prefix', `${S}a${E} & ${S}b${S}c${E}`],
  ])('emits the whole headline escaped, with no mark, for %s', (_case, headline) => {
    expect(keywordHeadlineHtml(headline, null)).toBe(escapeSnippetHtml(headline));
    expect(keywordHeadlineHtml(headline, null)).not.toContain('<mark>');
  });
});

describe('keywordHeadlineHtml with an alternate headline (#1964)', () => {
  it('marks only positions holding a primary selector in one output and the alternate in the other', () => {
    // Authored U+0001/U+0002 are identical in both outputs, so they are text.
    const headline = `${S}x${E} ${S}needle${E} and ${AS}`;
    const alternate = `${S}x${E} ${AS}needle${AE} and ${AS}`;
    expect(keywordHeadlineHtml(headline, alternate)).toBe(`${S}x${E} <mark>needle</mark> and ${AS}`);
  });

  it.each([['0001', S], ['0002', E], ['0003', AS], ['0004', AE]])('keeps authored U+%s as text when both outputs hold it', (_code, control) => {
    const headline = `a${control}b ${S}c${E}`;
    const alternate = `a${control}b ${AS}c${AE}`;
    expect(keywordHeadlineHtml(headline, alternate)).toBe(`a${control}b <mark>c</mark>`);
  });

  it.each([
    ['unequal lengths', `${S}a${E} b`, `${AS}a${AE} bc`],
    ['a disagreement other than a selector pair', `${S}a${E} b`, `${AS}a${AE} c`],
    ['the alternate selector in the primary output', `${AS}a${AE}`, `${S}a${E}`],
    ['start and stop crossed between the outputs', `${S}a${E}`, `${AE}a${AS}`],
    // An already rendered valid prefix must be discarded, not kept.
    ['a malformed late disagreement after a valid prefix', `${S}a${E} <i> & b X`, `${AS}a${AE} <i> & b Y`],
    ['a late nested start after a valid prefix', `${S}a${E} ${S}b${S}c${E}`, `${AS}a${AE} ${AS}b${AS}c${AE}`],
    ['a mark still open at the end', `${S}a${E} ${S}b`, `${AS}a${AE} ${AS}b`],
  ])('emits the primary headline escaped, with no mark, for %s', (_case, headline, alternate) => {
    expect(keywordHeadlineHtml(headline, alternate)).toBe(escapeSnippetHtml(headline));
    expect(keywordHeadlineHtml(headline, alternate)).not.toContain('<mark>');
  });
});

describe('restoredKeywordHeadlineHtml (#2111)', () => {
  /** Where PostgreSQL wrote one space for a tag, the projected passage holds this character. */
  const SLOT = '\u0001';

  it('puts a tag back as escaped text and keeps the marks of the headline', () => {
    expect(restoredKeywordHeadlineHtml(`Use   for a ${S}line${E} break`, `Use ${SLOT} for a line break`, ['<br>'], [' br '], false)).toBe(
      'Use &lt;br&gt; for a <mark>line</mark> break',
    );
  });

  it('escapes every character of a restored tag, quotes and ampersands included', () => {
    const tag = `<a href="x&y" title='q>r'>`;
    expect(restoredKeywordHeadlineHtml(`${S}go${E}  now`, `go${SLOT} now`, [tag], null, false)).toBe(
      '<mark>go</mark>&lt;a href=&quot;x&amp;y&quot; title=&#39;q&gt;r&#39;&gt; now',
    );
  });

  it('shows authored <script> and <mark> tags as text', () => {
    expect(
      restoredKeywordHeadlineHtml(
        `${S}Example${E}:  alert("x")  is blocked`,
        `Example: ${SLOT}alert("x")${SLOT} is blocked`,
        ['<script>', '</script>'],
        null,
        false,
      ),
    ).toBe('<mark>Example</mark>: &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; is blocked');
    expect(
      restoredKeywordHeadlineHtml(
        `${S}Wrap${E} the term in  important  tags`,
        `Wrap the term in ${SLOT}important${SLOT} tags`,
        ['<mark>', '</mark>'],
        [` ${S}mark${E} `, `  ${S}mark${E} `],
        false,
      ),
    ).toBe('<mark>Wrap</mark> the term in &lt;mark&gt;important&lt;/mark&gt; tags');
  });

  it('restores a tag at the start and at the end of the passage', () => {
    expect(restoredKeywordHeadlineHtml(` a ${S}b${E} `, `${SLOT}a b${SLOT}`, ['<i>', '</i>'], null, false)).toBe(
      '&lt;i&gt;a <mark>b</mark>&lt;/i&gt;',
    );
  });

  it('keeps characters outside the BMP around a tag slot intact', () => {
    const face = '\u{1F642}';
    expect(restoredKeywordHeadlineHtml(`${face} ${face}${S}end${E}`, `${face}${SLOT}${face}end`, ['<br>'], null, true)).toBe(
      `${face}&lt;br&gt;${face}<mark>end</mark>`,
    );
    // Half of a surrogate pair is not the pair.
    expect(restoredKeywordHeadlineHtml(`${face} x`, `\ud83d${SLOT}x`, ['<br>'], null, true)).toBeNull();
  });

  describe('marks inside a restored tag', () => {
    const headline = `Use   for a ${S}line${E} break`;
    const passage = `Use ${SLOT} for a line break`;

    it('takes them from the tag headline for a positive query', () => {
      expect(restoredKeywordHeadlineHtml(headline, passage, ['<br>'], [` ${S}br${E} `], true)).toBe(
        'Use &lt;<mark>br</mark>&gt; for a <mark>line</mark> break',
      );
    });

    it('never adds them for a query that is not positive', () => {
      expect(restoredKeywordHeadlineHtml(headline, passage, ['<br>'], [` ${S}br${E} `], false)).toBe(
        'Use &lt;br&gt; for a <mark>line</mark> break',
      );
    });

    it('accepts the blanked slash of a closing tag and several marks in one tag', () => {
      expect(
        restoredKeywordHeadlineHtml('a   b', `a ${SLOT} b`, ['</line-break>'], [`  ${S}line${E}-${S}break${E} `], true),
      ).toBe('a &lt;/<mark>line</mark>-<mark>break</mark>&gt; b');
      expect(
        restoredKeywordHeadlineHtml('a   b', `a ${SLOT} b`, ['<a b="c>d">'], [` a ${S}b${E}="c d" `], true),
      ).toBe('a &lt;a <mark>b</mark>=&quot;c&gt;d&quot;&gt; b');
    });

    it('uses each tag with its own headline, and none where the headline is missing', () => {
      expect(
        restoredKeywordHeadlineHtml(
          `a ${' '.repeat(3)} b`,
          `a ${SLOT} ${SLOT} b`,
          ['<br>', '<hr>'],
          [null, ` ${S}hr${E} `],
          true,
        ),
      ).toBe('a &lt;br&gt; &lt;<mark>hr</mark>&gt; b');
      expect(restoredKeywordHeadlineHtml('a   b', `a ${SLOT} b`, ['<br>'], [], true)).toBe('a &lt;br&gt; b');
      expect(restoredKeywordHeadlineHtml('a   b', `a ${SLOT} b`, ['<br>'], null, true)).toBe('a &lt;br&gt; b');
    });

    it.each([
      ['a character that differs from the tag', '<br>', ` ${S}bx${E} `],
      ['a space where the tag has an ordinary character', '<br>', ` ${S}b${E}  `],
      ['a space where the tag has a slash that was not blanked', '<a/b>', ` a ${S}b${E} `],
      ['text longer than the tag', '<br>', ` ${S}br${E}  `],
      ['text shorter than the tag', '<br>', ` ${S}br${E}`],
      ['a nested start', '<br>', ` ${S}b${S}r${E} `],
      ['a stop with no open mark', '<br>', ` br${E} `],
      ['a mark still open at the end', '<br>', ` ${S}br `],
      ['a compound word repeated by HighlightAll', '<br>', ` ${S}br${E}${S}br${E} `],
    ])('restores the tag without marks for %s', (_case, tag, tagHeadline) => {
      expect(restoredKeywordHeadlineHtml('a   b', `a ${SLOT} b`, [tag], [tagHeadline], true)).toBe(
        `a ${escapeSnippetHtml(tag)} b`,
      );
    });
  });

  it.each([
    ['a nested start', `${S}a${S}b${E} `, `ab${SLOT}`, ['<br>']],
    ['a stop with no open mark', `a${E}  b`, `a${SLOT} b`, ['<br>']],
    ['a mark still open at the end', `a ${S}b`, `a${SLOT}b`, ['<br>']],
    ['a character that differs from the passage', 'a   c', `a ${SLOT} b`, ['<br>']],
    ['a tag slot where the headline has no space', 'a x b', `a ${SLOT} b`, ['<br>']],
    ['a tag slot inside an open mark', `${S}a b${E}`, `a${SLOT}b`, ['<br>']],
    ['a tag slot with no tag left', `a ${' '.repeat(3)} b`, `a ${SLOT} ${SLOT} b`, ['<br>']],
    ['a tag that no slot consumes', 'a   b', `a ${SLOT} b`, ['<br>', '<hr>']],
    ['a headline longer than the passage', 'a   b c', `a ${SLOT} b`, ['<br>']],
    ['a passage longer than the headline', 'a   b', `a ${SLOT} b c`, ['<br>']],
  ])('returns null for %s', (_case, headline, passage, tags) => {
    expect(restoredKeywordHeadlineHtml(headline, passage, tags, null, true)).toBeNull();
  });

  it('renders a passage without tags exactly as keywordHeadlineHtml does', () => {
    const headline = `It's "quoted" & ${S}done${E}`;
    expect(restoredKeywordHeadlineHtml(headline, `It's "quoted" & done`, [], null, true)).toBe(
      keywordHeadlineHtml(headline, null),
    );
  });
});

const dbAvailable = await isDbAvailable();

describe.skipIf(!dbAvailable)('headline SQL helpers in PostgreSQL (#1964)', () => {
  beforeAll(async () => {
    await setupTestDb();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  it('builds the option strings with the exact selector bytes', async () => {
    const result = await query<{ primary: string; alternate: string }>(
      `SELECT encode(convert_to(${HEADLINE_OPTIONS_SQL}, 'UTF8'), 'hex') AS primary,
              encode(convert_to(${HEADLINE_ALT_OPTIONS_SQL}, 'UTF8'), 'hex') AS alternate`,
    );
    const hex = (text: string) => Buffer.from(text, 'utf8').toString('hex');
    expect(result.rows[0]).toEqual({
      primary: hex(`MaxWords=30, MinWords=15, StartSel=${S}, StopSel=${E}`),
      alternate: hex(`MaxWords=30, MinWords=15, StartSel=${AS}, StopSel=${AE}`),
    });
  });

  it('asks for the alternate headline exactly when the text holds U+0001 or U+0002', async () => {
    const texts = ['plain', `a${S}b`, `a${E}b`, `a${AS}${AE}b`, ''];
    const result = await query<{ needs: boolean }>(
      `SELECT ${headlineNeedsAlternateSql('t.value')} AS needs
       FROM unnest($1::text[]) WITH ORDINALITY AS t(value, position)
       ORDER BY t.position`,
      [texts],
    );
    expect(result.rows.map((row) => row.needs)).toEqual([false, true, true, false, false]);
  });
});
