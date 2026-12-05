import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestDb, teardownTestDb, isDbAvailable } from '../../test-db-helper.js';
import { query } from '../db/postgres.js';
import { isPositiveTermsQuery, tagTextSql } from './headline-projection.js';

const NOT = 1;
const AND = 2;
const OR = 3;
const PHRASE = 4;

/** One operand of a `tsquerysend` buffer. */
function operand(lexeme: string, weight = 0, prefix = 0): Buffer {
  return Buffer.concat([Buffer.from([1, weight, prefix]), Buffer.from(lexeme, 'utf8'), Buffer.from([0])]);
}

/** One operator of a `tsquerysend` buffer; PHRASE carries its distance. */
function operator(code: number, distance?: number): Buffer {
  if (distance === undefined) return Buffer.from([2, code]);
  const item = Buffer.alloc(4);
  item[0] = 2;
  item[1] = code;
  item.writeInt16BE(distance, 2);
  return item;
}

/** A `tsquerysend` buffer: item count, then the items. */
function tsquery(...items: Buffer[]): Buffer {
  const count = Buffer.alloc(4);
  count.writeInt32BE(items.length, 0);
  return Buffer.concat([count, ...items]);
}

describe('isPositiveTermsQuery (#2111)', () => {
  it.each([
    ['one term', tsquery(operand('br'))],
    ['a multi-byte term', tsquery(operand('zeilenumbrüche'))],
    ['AND of two terms', tsquery(operator(AND), operand('break'), operand('line'))],
    ['OR of two terms', tsquery(operator(OR), operand('line'), operand('br'))],
    ['AND nested in OR', tsquery(operator(OR), operand('c'), operator(AND), operand('b'), operand('a'))],
  ])('accepts %s', (_shape, binary) => {
    expect(isPositiveTermsQuery(binary)).toBe(true);
  });

  it.each([
    ['a negation', tsquery(operator(AND), operator(NOT), operand('br'), operand('alpha'))],
    ['a lone negation', tsquery(operator(NOT), operand('br'))],
    ['a phrase', tsquery(operator(PHRASE, 1), operand('bravo'), operand('alpha'))],
    ['a distance operator', tsquery(operator(PHRASE, 2), operand('widget'), operand('my'))],
    ['a weighted operand', tsquery(operand('br', 8))],
    ['a prefix operand', tsquery(operand('br', 0, 1))],
    ['an unknown operator', tsquery(operator(5), operand('b'), operand('a'))],
    ['an unknown item type', tsquery(Buffer.from([3, 0, 0, 0x62, 0]))],
    ['no item', tsquery()],
    ['a negative item count', Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff]), operand('br')])],
    ['an empty buffer', Buffer.alloc(0)],
    ['a buffer shorter than the count', Buffer.from([0, 0, 0])],
    ['a count larger than the items present', Buffer.concat([Buffer.from([0, 0, 0, 2]), operand('br')])],
    ['an operand cut before its flags', Buffer.from([0, 0, 0, 1, 1, 0])],
    ['an operand without its terminator', Buffer.from([0, 0, 0, 1, 1, 0, 0, 0x62, 0x72])],
    ['an operator cut before its code', Buffer.from([0, 0, 0, 1, 2])],
    ['trailing bytes after the last item', Buffer.concat([tsquery(operand('br')), Buffer.from([0])])],
    ['a second item beyond the count', Buffer.concat([tsquery(operand('br')), operand('line')])],
  ])('refuses %s', (_shape, binary) => {
    expect(isPositiveTermsQuery(binary)).toBe(false);
  });

  it.each([null, undefined, 'br', new Uint8Array([0, 0, 0, 1, 1, 0, 0, 0x62, 0])])(
    'refuses a value that is not a Buffer: %j',
    (value) => {
      expect(isPositiveTermsQuery(value)).toBe(false);
    },
  );
});

const dbAvailable = await isDbAvailable();

describe.skipIf(!dbAvailable)('query shapes as PostgreSQL sends them (#2111)', () => {
  beforeAll(async () => {
    await setupTestDb();
  }, 30_000);

  afterAll(async () => {
    await teardownTestDb();
  });

  async function shape(parser: 'websearch_to_tsquery' | 'plainto_tsquery', lang: string, q: string): Promise<boolean> {
    const result = await query<{ binary: Buffer }>(`SELECT tsquerysend(${parser}('${lang}', $1)) AS binary`, [q]);
    return isPositiveTermsQuery(result.rows[0]!.binary);
  }

  it.each(['simple', 'english', 'german'])('reads the measured shapes under %s', async (lang) => {
    for (const q of ['br', 'alpha or br', 'line break']) {
      expect(await shape('websearch_to_tsquery', lang, q), q).toBe(true);
    }
    for (const q of ['alpha -br', 'alpha or -br', '"alpha bravo"', 'my-widget', '-br']) {
      expect(await shape('websearch_to_tsquery', lang, q), q).toBe(false);
    }
    // plainto_tsquery joins every lexeme with AND, compound words included.
    for (const q of ['alpha -br', '"alpha bravo"', 'my-widget', 'a-b-c-d-e-f-g-h-i-j br line']) {
      expect(await shape('plainto_tsquery', lang, q), q).toBe(true);
    }
  });

  it('refuses a query that reduces to nothing', async () => {
    expect(await shape('websearch_to_tsquery', 'english', 'the')).toBe(false);
  });

  it('blanks the delimiters of a tag and keeps its length', async () => {
    const result = await query<{ tag: string; text: string }>(
      `SELECT u.tag, ${tagTextSql('u.tag')} AS text
         FROM unnest($1::text[]) AS u(tag)`,
      [['<br>', '</p>', '<a href="x>y">', '<!-- a/b -->', '</>', '<//x>']],
    );
    expect(result.rows).toEqual([
      { tag: '<br>', text: ' br ' },
      { tag: '</p>', text: '  p ' },
      { tag: '<a href="x>y">', text: ' a href="x y" ' },
      { tag: '<!-- a/b -->', text: ' !-- a/b -- ' },
      { tag: '</>', text: '   ' },
      { tag: '<//x>', text: '  /x ' },
    ]);
  });
});
