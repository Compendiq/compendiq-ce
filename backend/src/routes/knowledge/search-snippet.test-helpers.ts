/**
 * Shared helpers for the keyword-snippet suites (#1964, #2111).
 *
 * The collapse oracle knows nothing about `ts_parse` or the restoration: it
 * only asks whether a new snippet becomes the snippet `dev` produced when
 * some `<…>` stretches of its text are put back to the one space PostgreSQL
 * emits for a tag.
 *
 * The two statement builders are verbatim copies of `search.ts` at base commit
 * `9bb4b1d9` (keyword statement `:660-713`, facet statement `:727-749`) for a
 * request without filters, `sort=relevance`. They are the control the route is
 * compared with: the mandatory answer must stay `dev`'s, text and parameters.
 */
import { JSDOM } from 'jsdom';
import { expect } from 'vitest';
import type { FtsLanguage } from '@compendiq/contracts';
import { query } from '../../core/db/postgres.js';
import { visiblePagesPredicate } from '../../core/services/page-visibility.js';
import type { LexicalParser } from '../../core/utils/lexical-query.js';
import {
  HEADLINE_ALT_OPTIONS_SQL,
  HEADLINE_OPTIONS_SQL,
  headlineNeedsAlternateSql,
  SNIPPET_MAX_CODE_POINTS,
} from '../../core/utils/snippet-html.js';

/** Every `&` in a fragment must open one complete entity of the escape mapping. */
export const BARE_AMPERSAND = /&(?!(?:amp|lt|gt|quot|#39);)/;

/** Reference selectors for the dev-style headline; never present in a fixture. */
const REF_START = '\uE000';
const REF_STOP = '\uE001';

export interface Highlighted {
  text: string;
  /** [start, end) UTF-16 offsets of each mark in `text`. */
  marks: Array<[number, number]>;
}

/** Parse the emitted HTML once; record anything other than an attribute-free, text-only `mark`. */
export function parseFragment(html: string): Highlighted & { unexpected: string[] } {
  const fragment = JSDOM.fragment(html);
  let text = '';
  const marks: Array<[number, number]> = [];
  const unexpected: string[] = [];
  for (const node of Array.from(fragment.childNodes)) {
    if (node.nodeType === 3) {
      text += node.textContent ?? '';
      continue;
    }
    const element = node as Element;
    if (
      node.nodeType !== 1 ||
      element.tagName !== 'MARK' ||
      element.attributes.length > 0 ||
      Array.from(element.childNodes).some((child) => child.nodeType !== 3)
    ) {
      unexpected.push(element.outerHTML ?? String(node.nodeType));
    }
    const start = text.length;
    text += node.textContent ?? '';
    marks.push([start, text.length]);
  }
  return { text, marks, unexpected };
}

/**
 * The headline `dev` produced for this body and query, with a selector pair
 * absent from the fixture instead of `<mark>`, decoded to text and mark offsets.
 */
export async function referenceHeadline(
  body: string,
  search: string,
  lang: FtsLanguage,
  parser: LexicalParser,
): Promise<Highlighted> {
  expect(body.includes(REF_START) || body.includes(REF_STOP)).toBe(false);
  const result = await query<{ headline: string }>(
    `SELECT ts_headline('${lang}', $1::text, ${parser}('${lang}', $2),
                        'MaxWords=30, MinWords=15, StartSel=' || chr(57344) || ', StopSel=' || chr(57345)) AS headline`,
    [body, search],
  );
  // HTML parsing normalises line endings; compare like with like.
  const headline = result.rows[0]!.headline.replace(/\r\n?/g, '\n');
  let text = '';
  let start = -1;
  const marks: Array<[number, number]> = [];
  for (const char of headline) {
    if (char === REF_START) start = text.length;
    else if (char === REF_STOP) marks.push([start, text.length]);
    else text += char;
  }
  return { text, marks };
}

export interface Collapse {
  /** The `<…>` stretches of the new text that stand where the reference has one space, in order. */
  stretches: string[];
  /** Marks of the new text that lie outside every stretch, at their offsets in the reference text. */
  outsideMarks: Array<[number, number]>;
  /** Text of each mark that lies wholly inside a stretch, in order. */
  insideMarks: string[];
}

/**
 * Can `next` be turned into `reference` by putting one space in place of some
 * `<…>` stretches of its text (backtracking over the closing `>`)? `null` when
 * it cannot, or when a mark straddles the edge of a stretch.
 */
export function collapseOntoReference(next: Highlighted, reference: Highlighted): Collapse | null {
  const dead = new Set<number>();
  const spans: Array<[number, number]> = [];
  const walk = (referenceStart: number, nextStart: number): boolean => {
    let i = referenceStart;
    let j = nextStart;
    while (i < reference.text.length && j < next.text.length && reference.text[i] === next.text[j]) {
      i++;
      j++;
    }
    if (i === reference.text.length && j === next.text.length) return true;
    const key = i * (next.text.length + 1) + j;
    if (dead.has(key)) return false;
    if (reference.text[i] === ' ' && next.text[j] === '<') {
      for (let close = next.text.indexOf('>', j + 1); close >= 0; close = next.text.indexOf('>', close + 1)) {
        spans.push([j, close + 1]);
        if (walk(i + 1, close + 1)) return true;
        spans.pop();
      }
    }
    dead.add(key);
    return false;
  };
  if (!walk(0, 0)) return null;

  const outsideMarks: Array<[number, number]> = [];
  const insideMarks: string[] = [];
  /** Offset in the reference of an offset of `next` that lies outside every stretch. */
  const toReference = (offset: number): number =>
    offset - spans.reduce((removed, [start, end]) => (end <= offset ? removed + (end - start - 1) : removed), 0);
  for (const [start, end] of next.marks) {
    const inside = spans.some(([spanStart, spanEnd]) => start >= spanStart && end <= spanEnd);
    const apart = spans.every(([spanStart, spanEnd]) => end <= spanStart || start >= spanEnd);
    if (inside) insideMarks.push(next.text.slice(start, end));
    else if (apart) outsideMarks.push([toReference(start), toReference(end)]);
    else return null;
  }
  return { stretches: spans.map(([start, end]) => next.text.slice(start, end)), outsideMarks, insideMarks };
}

/** Parameters of the keyword statement copy: `$4` trigram threshold, `$5` limit, `$6` offset. */
export function keywordValuesCopy(q: string, spaces: string[], userId: string, limit = 20, offset = 0): unknown[] {
  return [q, spaces, userId, 0.3, limit, offset];
}

/** The filter conjuncts of a request without filters: none. */
const NO_FILTERS = '';

/**
 * `search.ts:660-713` at `9bb4b1d9`, a request without filters, `sort=relevance`.
 * `widened` adds the two columns design r3 had added, before the last column
 * (review R3-1): the control that shows a fixture sits on the spill boundary.
 */
export function keywordStatementCopy(ftsLang: FtsLanguage, parser: LexicalParser, widened = false): string {
  const whereClause = [
    `cp.tsv @@ ${parser}('${ftsLang}', $1)`,
    visiblePagesPredicate(2, 3),
    'cp.deleted_at IS NULL',
  ].join(' AND ');
  const orderClause = 'hits.fuzzy, hits.rank DESC, hits.id';
  const widening = widened
    ? `cp.content_revision::text AS content_revision,
              CASE WHEN hits.fuzzy THEN FALSE
                   WHEN octet_length(cp.body_text) > 65536 THEN FALSE
                   ELSE COALESCE(strpos(cp.body_text, '<') > 0, FALSE) END AS restore_candidate,
              `
    : '';
  return `WITH fts AS (
         SELECT cp.id, cp.title, cp.last_modified_at,
                ts_rank(cp.tsv, ${parser}('${ftsLang}', $1)) AS rank,
                FALSE AS fuzzy
         FROM pages cp
         WHERE ${whereClause}
       ),
       trgm AS (
         SELECT cp.id, cp.title, cp.last_modified_at,
                similarity(cp.title, $1) AS rank,
                TRUE AS fuzzy
         FROM pages cp
         -- cp.title % $1 is the sargable pg_trgm operator: it lets the planner use
         -- the GIN index idx_pages_title_trgm (Bitmap Index Scan) instead of a Seq
         -- Scan. The % operator uses pg_trgm's default 0.3 threshold, which matches
         -- TRGM_SIMILARITY_THRESHOLD, so the retained similarity() threshold check
         -- stays exact without changing which rows match. The keyword filters are
         -- extra conjuncts and the anti-join against fts sits above the index
         -- scan: they narrow the % candidates, never replace the operator.
         WHERE cp.title % $1
           AND similarity(cp.title, $1) > $4
           AND cp.title IS NOT NULL
           AND ${visiblePagesPredicate(2, 3)}
           AND cp.deleted_at IS NULL
           ${NO_FILTERS}
           AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = cp.id)
       ),
       paged AS (
         SELECT hits.*, COUNT(*) OVER() AS total_count
         FROM (SELECT * FROM fts UNION ALL SELECT * FROM trgm) hits
         ORDER BY ${orderClause}
         LIMIT $5 OFFSET $6
       )
       SELECT cp.id, cp.confluence_id, cp.source, cp.title, cp.space_key, cp.author,
              cp.last_modified_at, cp.labels, cp.icon_kind, cp.icon_value, cp.icon_color, cp.icon_filled,
              cp.baseline_id, cp.frozen_version, hits.rank, hits.fuzzy,
              -- #1964: snippet text only; the route renders the HTML fragment. Fuzzy
              -- rows take the first characters of the stored text. Full-text rows
              -- keep PostgreSQL's headline over the unmodified body, with
              -- one-character selectors; the alternate pair is requested only when
              -- the body itself contains a primary selector character.
              CASE WHEN hits.fuzzy
                   THEN substring(COALESCE(cp.body_text, ''), 1, ${SNIPPET_MAX_CODE_POINTS})
              END AS fuzzy_text,
              CASE WHEN NOT hits.fuzzy
                   THEN ts_headline('${ftsLang}', COALESCE(cp.body_text, ''), ${parser}('${ftsLang}', $1),
                                    ${HEADLINE_OPTIONS_SQL})
              END AS headline,
              CASE WHEN NOT hits.fuzzy AND ${headlineNeedsAlternateSql("COALESCE(cp.body_text, '')")}
                   THEN ts_headline('${ftsLang}', COALESCE(cp.body_text, ''), ${parser}('${ftsLang}', $1),
                                    ${HEADLINE_ALT_OPTIONS_SQL})
              END AS headline_alternate,
              ${widening}hits.total_count
       FROM paged hits
       JOIN pages cp ON cp.id = hits.id
       ORDER BY ${orderClause}`;
}

/** The AI-policy conjunct of a request without that filter: none. */
const NO_POLICY_CLAUSE = '';

/** `search.ts:727-749` at `9bb4b1d9`, a request without an AI-policy filter. Parameters: `[q, spaces, userId]`. */
export function facetStatementCopy(ftsLang: FtsLanguage, parser: LexicalParser): string {
  return `SELECT 'space' AS facet, cp.space_key AS value, COUNT(*)::TEXT AS count
           FROM pages cp
           WHERE cp.tsv @@ ${parser}('${ftsLang}', $1)
             AND ${visiblePagesPredicate(2, 3)}
             AND cp.deleted_at IS NULL
             AND cp.space_key IS NOT NULL
             ${NO_POLICY_CLAUSE}
           GROUP BY cp.space_key
           UNION ALL
           SELECT 'author' AS facet, cp.author AS value, COUNT(*)::TEXT AS count
           FROM pages cp
           WHERE cp.tsv @@ ${parser}('${ftsLang}', $1)
             AND ${visiblePagesPredicate(2, 3)}
             AND cp.deleted_at IS NULL
             AND cp.author IS NOT NULL
             ${NO_POLICY_CLAUSE}
           GROUP BY cp.author
           UNION ALL
           SELECT 'tag' AS facet, tag AS value, COUNT(*)::TEXT AS count
           FROM pages cp
           CROSS JOIN unnest(cp.labels) AS tag
           WHERE cp.tsv @@ ${parser}('${ftsLang}', $1)
             AND ${visiblePagesPredicate(2, 3)}
             AND cp.deleted_at IS NULL
             ${NO_POLICY_CLAUSE}
           GROUP BY tag`;
}
