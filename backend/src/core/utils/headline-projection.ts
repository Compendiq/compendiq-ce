/**
 * Pure helpers for restoring tag-shaped text in keyword snippets (#2111).
 *
 * PostgreSQL's `ts_headline` writes one space for every token its parser
 * classifies as a tag. `search-snippet-restoration.ts` finds the selected
 * passage in the `ts_parse` token stream and puts those tags back as text.
 * Everything here is a constant, a constant SQL fragment, or a decoder of
 * bytes PostgreSQL produced: no page or query text is interpreted.
 */

/** A body longer than this many bytes is never projected; its snippet stays PostgreSQL's. */
export const PROJECTION_MAX_BODY_BYTES = 65_536;

/**
 * A headline longer than this many UTF-16 code units (JavaScript `length`; a
 * character outside the BMP counts two) is never sent for restoration. A
 * headline is not bounded by `MaxWords`: a tag costs no word.
 */
export const PROJECTION_MAX_HEADLINE_UTF16_UNITS = 4_096;

/** A passage holding more tags than this keeps PostgreSQL's snippet. */
export const PROJECTION_MAX_TAGS = 64;

/** A passage whose tags total more than this many bytes keeps PostgreSQL's snippet. */
export const PROJECTION_MAX_TAG_BYTES = 4_096;

/**
 * SQL expression for the text of a tag with its `<`, `>` and the `/` of a
 * leading `</` blanked, same length: what `ts_headline` is given to mark the
 * words inside a restored tag. `tagExpr` is a column reference chosen by the
 * caller in code, never data.
 */
export function tagTextSql(tagExpr: string): string {
  return `translate(CASE WHEN left(${tagExpr}, 2) = '</' THEN '  ' || substr(${tagExpr}, 3) ELSE ${tagExpr} END, '<>', '  ')`;
}

const ITEM_OPERAND = 1;
const ITEM_OPERATOR = 2;
const OPERATOR_AND = 2;
const OPERATOR_OR = 3;

/**
 * Whether a query, in the binary form `tsquerysend` returns, consists of
 * positive terms only: at least one item, every operand unweighted and not a
 * prefix, every operator AND or OR. A negation, a phrase or distance operator
 * (compound words parse to one), a weight, a prefix, an unknown item, a
 * truncated buffer and trailing bytes are all "no".
 *
 * Layout (`tsquery.c`, `tsquerysend`): `int32` item count, then per item one
 * type byte; an operand is a weight byte, a prefix byte and a NUL-terminated
 * lexeme; an operator is one byte (1 NOT, 2 AND, 3 OR, 4 PHRASE followed by an
 * `int16` distance).
 *
 * `ts_headline` marks every word equal to any operand, a negated one and half
 * of a phrase included, so only this shape may add a highlight inside
 * restored text.
 */
export function isPositiveTermsQuery(binary: unknown): boolean {
  if (!Buffer.isBuffer(binary) || binary.length < 4) return false;
  const count = binary.readInt32BE(0);
  if (count < 1) return false;
  let at = 4;
  for (let item = 0; item < count; item++) {
    if (at >= binary.length) return false;
    const type = binary[at++];
    if (type === ITEM_OPERAND) {
      if (at + 2 > binary.length) return false;
      const weight = binary[at++];
      const prefix = binary[at++];
      const end = binary.indexOf(0, at);
      if (end < 0 || weight !== 0 || prefix !== 0) return false;
      at = end + 1;
    } else if (type === ITEM_OPERATOR) {
      const operator = binary[at++];
      if (operator !== OPERATOR_AND && operator !== OPERATOR_OR) return false;
    } else {
      return false;
    }
  }
  return at === binary.length;
}
