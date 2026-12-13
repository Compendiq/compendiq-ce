import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import pg, { type Pool } from 'pg';
import { FTS_LANGUAGES, type FtsLanguage } from '@compendiq/contracts';
import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../test-db-helper.js';
import { getPool, query } from '../db/postgres.js';
import type { LexicalParser } from '../utils/lexical-query.js';
import { logger } from '../utils/logger.js';
import { getUserAccessibleSpaces } from './rbac-service.js';
import { RESTORE_DEADLINE_MS, RESTORE_STATEMENT_TIMEOUT_MS } from './search-snippet-restoration-limits.js';
import {
  currentSpaceAccessSql,
  restorationStatementSql,
  restoreKeywordSnippets,
  RESTORATION_BEGIN_SQL,
  RESTORATION_END_SQL,
  RESTORATION_LIMITS_SQL,
  type KeywordSnippetRow,
} from './search-snippet-restoration.js';

vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const PARSERS: LexicalParser[] = ['websearch_to_tsquery', 'plainto_tsquery'];
const placeholders = (text: string): string[] => [...new Set(text.match(/\$\d+/g) ?? [])].sort();

describe('restoration statement builders (#2111, U3)', () => {
  it('interpolate nothing but the allow-listed language and the parser', () => {
    const template = restorationStatementSql('simple', 'websearch_to_tsquery')
      .replaceAll("'simple'", "'<language>'")
      .replaceAll('websearch_to_tsquery', '<parser>');
    for (const lang of FTS_LANGUAGES) {
      for (const parser of PARSERS) {
        const text = restorationStatementSql(lang, parser);
        expect(text.replaceAll(`'${lang}'`, "'<language>'").replaceAll(parser, '<parser>'), `${lang} ${parser}`).toBe(template);
        expect(placeholders(text)).toEqual(['$1', '$2', '$3', '$4', '$5']);
      }
    }
  });

  it.each(["simple'); DROP TABLE pages; --", 'klingon', ''])('refuse a language outside the allow-list: %j', (lang) => {
    expect(() => restorationStatementSql(lang as FtsLanguage, 'websearch_to_tsquery')).toThrow(/allow-list/);
  });

  it('refuse a parser other than the two the route chooses between', () => {
    expect(() => restorationStatementSql('simple', 'to_tsquery' as LexicalParser)).toThrow(/parser/);
  });

  it('keep the limits transaction-local and free of interpolation', () => {
    expect(placeholders(RESTORATION_LIMITS_SQL)).toEqual(['$1', '$2']);
    const calls = RESTORATION_LIMITS_SQL.match(/set_config\([^)]*\)/g) ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/,\s*true\)$/);
    expect(RESTORATION_LIMITS_SQL).not.toMatch(/\bfalse\b|\bSET\b|\bRESET\b|lock_timeout|\bFROM\s+pg_settings\b/i);
    expect([RESTORATION_BEGIN_SQL, RESTORATION_END_SQL]).toEqual(['BEGIN READ ONLY', 'ROLLBACK']);
  });

  it('put every added step behind the gate, in order: size, content, fence, parse', () => {
    const text = restorationStatementSql('simple', 'websearch_to_tsquery');
    const at = (needle: string): number => {
      expect(text.split(needle), needle).toHaveLength(2);
      return text.indexOf(needle);
    };
    const count = (needle: string): number => text.split(needle).length - 1;

    // The gate: the size arm of the CASE precedes every function that reads content.
    const sizeArm = at('CASE WHEN octet_length(cp.body_text) > 65536 THEN FALSE');
    const gateEnd = text.indexOf('OFFSET 0', sizeArm);
    expect(text.indexOf('strpos(cp.body_text')).toBeGreaterThan(sizeArm);
    // The body column is read inside the gate only: its output column, the size test, three content tests.
    expect(count('cp.body_text')).toBe(5);
    expect(text.lastIndexOf('cp.body_text')).toBeLessThan(gateEnd);

    // The fence reads the gate's output and nothing else reads it.
    const fence = at("WHERE ts_headline('simple', g.body, websearch_to_tsquery('simple', $1),");
    expect(fence).toBeGreaterThan(gateEnd);
    expect(count('g.body')).toBe(2);
    expect(at('SELECT g.body AS body')).toBeLessThan(fence);

    // The parse reads the fence's output and nothing else reads it.
    const parse = at('FROM ts_parse(3722, f.body)');
    expect(parse).toBeGreaterThan(fence);
    expect(count('f.body')).toBe(1);

    // The headline parameter: bound once, used in the fence and after the parse only.
    expect(count('$5')).toBe(1);
    expect(count('c.headline')).toBe(2);
    expect(at('= c.headline')).toBeGreaterThan(fence);
    expect(at('= c.headline')).toBeLessThan(parse);
    expect(at('translate(c.headline')).toBeGreaterThan(parse);
  });
});

const QUERY_LINE = Buffer.from([0, 0, 0, 1, 1, 0, 0, 0x6c, 0x69, 0x6e, 0x65, 0]);
const RESTORABLE: KeywordSnippetRow = {
  id: 7,
  source: 'standalone',
  space_key: null,
  fuzzy: false,
  headline: 'Use   for a \u0001line\u0002 break',
  headline_alternate: null,
};
const ANSWER = {
  id: 7,
  passage: 'Use \u0001 for a line break',
  tags: ['<br>'],
  tag_headlines: [' br '],
  query_binary: QUERY_LINE,
};
const CONTEXT = { ftsLang: 'simple', parser: 'websearch_to_tsquery', q: 'line', userId: '00000000-0000-4000-8000-000000000001' } as const;

type Answer = (text: string) => Promise<{ rows: unknown[] }>;

/** A checked-out client as restoration sees it. */
interface StubClient {
  query: Mock<(text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>>;
  release: Mock<(destroy?: boolean) => void>;
  on: Mock;
  removeListener: Mock;
}

/** `state` is what the client reports about itself. */
function stubClient(state: Record<string, unknown>, answer: Answer = async (text) => ({
  rows: text.includes('ts_parse') ? [ANSWER] : [],
})): StubClient {
  return {
    ...state,
    query: vi.fn((text: string, _values?: unknown[]) => answer(text)),
    release: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  };
}

function stubPool(client: StubClient, counts: { waitingCount?: number; idleCount?: number } = { waitingCount: 0, idleCount: 1 }) {
  const pool = { ...counts, connect: vi.fn(async () => client) };
  return { pool, asPool: pool as unknown as Pool };
}

const IDLE = { readyForQuery: true, getTransactionStatus: () => 'I' };
const databaseError = (code: string): pg.DatabaseError => Object.assign(new pg.DatabaseError('refused', 7, 'error'), { code });

describe('restoreKeywordSnippets on a stub client (#2111, U3)', () => {
  beforeEach(() => {
    vi.mocked(logger.debug).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the four statements one after the other on an idle client and hands it back', async () => {
    const client = stubClient(IDLE);
    const { pool, asPool } = stubPool(client);
    const restored = await restoreKeywordSnippets([RESTORABLE], CONTEXT, asPool);

    expect([...restored]).toEqual([[7, 'Use &lt;br&gt; for a <mark>line</mark> break']]);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls).toEqual([
      [RESTORATION_BEGIN_SQL],
      [RESTORATION_LIMITS_SQL, [RESTORE_STATEMENT_TIMEOUT_MS, RESTORE_DEADLINE_MS]],
      [restorationStatementSql('simple', 'websearch_to_tsquery'), ['line', [], CONTEXT.userId, [7], [RESTORABLE.headline]]],
      [RESTORATION_END_SQL],
    ]);
    expect([RESTORE_STATEMENT_TIMEOUT_MS, RESTORE_DEADLINE_MS]).toEqual([300, 400]);
    expect(client.release.mock.calls).toEqual([[]]);
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it.each([
    ['inside a transaction', { readyForQuery: true, getTransactionStatus: () => 'T' }],
    ['inside a failed transaction', { readyForQuery: true, getTransactionStatus: () => 'E' }],
    ['with no status yet', { readyForQuery: true, getTransactionStatus: () => null }],
    ['with a statement outstanding', { readyForQuery: false, getTransactionStatus: () => 'I' }],
    ['without the status method', { readyForQuery: true }],
    ['without the readiness field', { getTransactionStatus: () => 'I' }],
  ])('sends nothing on a client %s and destroys it', async (_case, state) => {
    const client = stubClient(state);
    const { asPool } = stubPool(client);
    const restored = await restoreKeywordSnippets([RESTORABLE], CONTEXT, asPool);

    expect(restored.size).toBe(0);
    expect(client.query).not.toHaveBeenCalled();
    expect(client.release.mock.calls).toEqual([[true]]);
    expect(vi.mocked(logger.debug).mock.calls).toEqual([[{ reason: 'not_idle' }, expect.any(String)]]);
  });

  it.each<[string, Partial<KeywordSnippetRow>]>([
    ['a fuzzy-title row', { fuzzy: true }],
    ['a row without a headline', { headline: null }],
    ['an empty headline', { headline: '' }],
    ['a row with an alternate headline', { headline_alternate: 'Use   for a \u0003line\u0004 break' }],
    ['a headline of 4,097 UTF-16 code units', { headline: 'x'.repeat(4_097) }],
    ['a headline of 2,049 characters outside the BMP', { headline: '\u{1F642}'.repeat(2_049) }],
  ])('takes no connection for %s', async (_case, change) => {
    const client = stubClient(IDLE);
    const { pool, asPool } = stubPool(client);
    expect((await restoreKeywordSnippets([{ ...RESTORABLE, ...change }], CONTEXT, asPool)).size).toBe(0);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it.each([
    ['a request is waiting for a connection', { waitingCount: 1, idleCount: 1 }],
    ['no connection is idle', { waitingCount: 0, idleCount: 0 }],
    ['the pool reports no counts', {}],
  ])('takes no connection when %s', async (_case, counts) => {
    const { pool, asPool } = stubPool(stubClient(IDLE), counts);
    expect((await restoreKeywordSnippets([RESTORABLE], CONTEXT, asPool)).size).toBe(0);
    expect(pool.connect).not.toHaveBeenCalled();
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it('sends only preselected rows, a headline at the cap included, and each Confluence space key once', async () => {
    const atCap = '\u{1F642}'.repeat(2_048);
    const client = stubClient(IDLE, async () => ({ rows: [] }));
    const { asPool } = stubPool(client);
    await restoreKeywordSnippets(
      [
        { ...RESTORABLE, id: 1, source: 'confluence', space_key: 'OPS' },
        { ...RESTORABLE, id: 2, fuzzy: true, source: 'confluence', space_key: 'HIDDEN' },
        { ...RESTORABLE, id: 3, source: 'confluence', space_key: 'OPS' },
        { ...RESTORABLE, id: 4, source: 'standalone', space_key: 'LOCAL' },
        { ...RESTORABLE, id: 5, source: 'confluence', space_key: 'DEV', headline: atCap },
      ],
      CONTEXT,
      asPool,
    );
    expect(client.query.mock.calls[2]![1]).toEqual([
      'line',
      ['OPS', 'DEV'],
      CONTEXT.userId,
      [1, 3, 4, 5],
      [RESTORABLE.headline, RESTORABLE.headline, RESTORABLE.headline, atCap],
    ]);
  });

  it('keeps the dev snippets when the restoration statement is refused, and returns the connection after ROLLBACK', async () => {
    const client = stubClient(IDLE, async (text) => {
      if (text.includes('ts_parse')) throw databaseError('53400');
      return { rows: [] };
    });
    const { asPool } = stubPool(client);
    expect((await restoreKeywordSnippets([RESTORABLE], CONTEXT, asPool)).size).toBe(0);
    expect(client.query.mock.calls.map(([text]) => text).at(-1)).toBe(RESTORATION_END_SQL);
    expect(client.release.mock.calls).toEqual([[]]);
    expect(vi.mocked(logger.debug).mock.calls).toEqual([[{ reason: '53400' }, expect.any(String)]]);
  });

  it('does not send the restoration statement when BEGIN or the limits fail', async () => {
    for (const failing of [RESTORATION_BEGIN_SQL, RESTORATION_LIMITS_SQL]) {
      const client = stubClient(IDLE, async (text) => {
        if (text === failing) throw databaseError('25006');
        return { rows: [] };
      });
      const { asPool } = stubPool(client);
      expect((await restoreKeywordSnippets([RESTORABLE], CONTEXT, asPool)).size).toBe(0);
      const sent = client.query.mock.calls.map(([text]) => text);
      expect(sent.some((text) => text.includes('ts_parse'))).toBe(false);
      expect(sent.at(-1)).toBe(RESTORATION_END_SQL);
      expect(client.release.mock.calls).toEqual([[]]);
    }
  });

  it('destroys the connection when ROLLBACK is not answered', async () => {
    const client = stubClient(IDLE, async (text) => {
      if (text === RESTORATION_END_SQL) throw new Error('Connection terminated unexpectedly');
      return { rows: text.includes('ts_parse') ? [ANSWER] : [] };
    });
    const { asPool } = stubPool(client);
    // The statement answered, so its rows stand; the session's state is unknown.
    expect((await restoreKeywordSnippets([RESTORABLE], CONTEXT, asPool)).size).toBe(1);
    expect(client.release.mock.calls).toEqual([[true]]);
  });

  it('reports a failure without an SQLSTATE by a fixed word, never by its text', async () => {
    const client = stubClient(IDLE, async (text) => {
      if (text.includes('ts_parse')) throw new Error('secret page text in a driver message');
      return { rows: [] };
    });
    const { asPool } = stubPool(client);
    await restoreKeywordSnippets([RESTORABLE], CONTEXT, asPool);
    expect(vi.mocked(logger.debug).mock.calls).toEqual([[{ reason: 'error' }, expect.any(String)]]);
  });

  it('gives up at the deadline, destroys the connection and consumes the abandoned attempt', async () => {
    vi.useFakeTimers();
    let abandon!: (error: Error) => void;
    const client = stubClient(IDLE, (text) =>
      text.includes('ts_parse')
        ? new Promise((_resolve, reject) => { abandon = reject; })
        : Promise.resolve({ rows: [] }),
    );
    const { asPool } = stubPool(client);
    const pending = restoreKeywordSnippets([RESTORABLE], CONTEXT, asPool);
    await vi.advanceTimersByTimeAsync(RESTORE_DEADLINE_MS - 1);
    expect(client.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).size).toBe(0);
    expect(client.release.mock.calls).toEqual([[true]]);
    expect(vi.mocked(logger.debug).mock.calls).toEqual([[{ reason: 'deadline' }, expect.any(String)]]);

    // The destroyed connection rejects its statement later: nothing more is sent or released.
    abandon(new Error('Connection terminated'));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.query.mock.calls.map(([text]) => text)).not.toContain(RESTORATION_END_SQL);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('releases untouched an idle connection that arrives after the deadline', async () => {
    vi.useFakeTimers();
    const client = stubClient(IDLE);
    let arrive!: (value: typeof client) => void;
    const pool = { waitingCount: 0, idleCount: 1, connect: vi.fn(() => new Promise<typeof client>((resolve) => { arrive = resolve; })) };
    const pending = restoreKeywordSnippets([RESTORABLE], CONTEXT, pool as unknown as Pool);
    await vi.advanceTimersByTimeAsync(RESTORE_DEADLINE_MS);
    expect((await pending).size).toBe(0);
    arrive(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.query).not.toHaveBeenCalled();
    expect(client.release.mock.calls).toEqual([[]]);
  });

  it('leaves out only the row whose answer cannot be rendered', async () => {
    const client = stubClient(IDLE, async (text) => ({
      rows: text.includes('ts_parse')
        ? [
            { ...ANSWER, id: 1, tags: 'not an array' },
            { ...ANSWER, id: 2, passage: 'Use \u0001 for a line breakdown' },
            { ...ANSWER, id: 3 },
            { ...ANSWER, id: 99 },
          ]
        : [],
    }));
    const { asPool } = stubPool(client);
    const restored = await restoreKeywordSnippets(
      [1, 2, 3].map((id) => ({ ...RESTORABLE, id })),
      CONTEXT,
      asPool,
    );
    expect([...restored.keys()]).toEqual([3]);
  });
});

const dbAvailable = await isDbAvailable();

describe.skipIf(!dbAvailable)('currentSpaceAccessSql mirrors getUserAccessibleSpaces for one key (#2111, U4)', () => {
  beforeAll(async () => {
    await setupTestDb();
  }, 30_000);

  afterAll(async () => {
    await truncateAllTables();
    await teardownTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
  });

  async function insertUser(name: string, role: 'user' | 'admin' = 'user'): Promise<string> {
    const user = await query<{ id: string }>(
      "INSERT INTO users (username, email, password_hash, role) VALUES ($1, $2, 'x', $3) RETURNING id",
      [name, `${name}@test`, role],
    );
    return user.rows[0]!.id;
  }

  it('agrees with the resolver for every user and key, and denies where its cast would raise', async () => {
    await query(
      "INSERT INTO spaces (space_key, space_name) VALUES ('KNOWN', 'k'), ('DIRECT', 'd'), ('GROUP', 'g'), ('ZERO', 'z'), ('NOBODY', 'n')",
    );
    const users = {
      direct: await insertUser('u4-direct'),
      member: await insertUser('u4-member'),
      admin: await insertUser('u4-admin', 'admin'),
      adminAssigned: await insertUser('u4-admin-assigned', 'admin'),
      none: await insertUser('u4-none'),
      inactive: await insertUser('u4-inactive'),
    };
    const role = await query<{ id: number }>(
      "INSERT INTO roles (name, display_name, permissions) VALUES ('u4-reader', 'U4 reader', ARRAY['read']) RETURNING id",
    );
    const groups = await query<{ id: number }>("INSERT INTO groups (name) VALUES ('u4-g1'), ('u4-g2') RETURNING id");
    const [g1, g2] = groups.rows.map((row) => row.id) as [number, number];
    await query('INSERT INTO group_memberships (group_id, user_id) VALUES ($1, $3), ($2, $3)', [g1, g2, users.member]);
    const grant = (space: string, type: 'user' | 'group', principal: string) =>
      query(
        'INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id) VALUES ($1, $2, $3, $4)',
        [space, type, principal, role.rows[0]!.id],
      );
    await grant('DIRECT', 'user', users.direct);
    await grant('DIRECT', 'user', users.inactive);
    await grant('GROUP', 'group', String(g1));
    // Leading zeros name the same group.
    await grant('ZERO', 'group', `00${g2}`);
    // Assigned, but no `spaces` row yet.
    await grant('UNSYNCED', 'user', users.adminAssigned);
    // A group nobody is in.
    await grant('NOBODY', 'group', '4000000');
    await query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [users.inactive]);

    const keys = ['KNOWN', 'DIRECT', 'GROUP', 'ZERO', 'UNSYNCED', 'NOBODY', 'MISSING'];
    const inStatement = `SELECT k.key FROM unnest($1::text[]) AS k(key) WHERE ${currentSpaceAccessSql(2, 'k.key')}`;
    const client = await getPool().connect();
    try {
      const granted: Record<string, string[]> = {};
      for (const [name, id] of Object.entries(users)) {
        const resolver = await getUserAccessibleSpaces(id, client);
        const own = (await client.query<{ key: string }>(inStatement, [keys, id])).rows.map((row) => row.key);
        for (const key of keys) {
          expect(own.includes(key), `${name} ${key}`).toBe(resolver.includes(key));
        }
        granted[name] = keys.filter((key) => own.includes(key));
      }
      // The matrix is not vacuous: each way of holding a space grants it.
      expect(granted).toEqual({
        direct: ['DIRECT'],
        member: ['GROUP', 'ZERO'],
        admin: ['KNOWN', 'DIRECT', 'GROUP', 'ZERO', 'NOBODY'],
        adminAssigned: ['KNOWN', 'DIRECT', 'GROUP', 'ZERO', 'UNSYNCED', 'NOBODY'],
        none: [],
        inactive: ['DIRECT'],
      });

      // A group principal beyond int4: the resolver's own cast raises, the one-key check denies.
      await grant('BAD', 'group', '99999999999');
      await expect(getUserAccessibleSpaces(users.member, client)).rejects.toMatchObject({ code: '22003' });
      expect((await client.query<{ key: string }>(inStatement, [['BAD', 'GROUP'], users.member])).rows).toEqual([
        { key: 'GROUP' },
      ]);
    } finally {
      client.release();
    }
  });
});
