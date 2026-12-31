/**
 * #2111 — keyword full-text snippets show tag-shaped text of the selected
 * passage as text. PostgreSQL still chooses the passage and the highlights;
 * the page vector also indexes words inside tags (#2183).
 *
 * Restoration is optional work after the mandatory answer (rows, facets,
 * total): it may only replace a snippet by its restored form, and no failure
 * inside it may change or fail a search `dev` answers.
 *
 * Real PostgreSQL, through `GET /api/search`, under `simple` and `english`.
 * Auth and the space list are controlled. `query` and `getPool` are
 * pass-throughs a test can observe or gate; they change no statement.
 * Functional cases substitute only the optional work's budgets (#2196).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import pg from 'pg';
import type { FtsLanguage } from '@compendiq/contracts';
import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../test-db-helper.js';
import { closePool, getPool, query } from '../../core/db/postgres.js';
import { getUserAccessibleSpaces } from '../../core/services/rbac-service.js';
import type * as RestorationLimits from '../../core/services/search-snippet-restoration-limits.js';
import { RESTORE_DEADLINE_MS, RESTORE_STATEMENT_TIMEOUT_MS } from '../../core/services/search-snippet-restoration-limits.js';
import {
  restorationStatementSql,
  restoreKeywordSnippets,
  RESTORATION_BEGIN_SQL,
  RESTORATION_END_SQL,
  RESTORATION_LIMITS_SQL,
} from '../../core/services/search-snippet-restoration.js';
import { isPositiveTermsQuery } from '../../core/utils/headline-projection.js';
import { chooseLexicalParser } from '../../core/utils/lexical-query.js';
import {
  HEADLINE_OPTIONS_SQL,
  keywordHeadlineHtml,
  restoredKeywordHeadlineHtml,
} from '../../core/utils/snippet-html.js';
import { flushSearchAnalytics } from '../../domains/llm/services/rag-service.js';
import type * as Postgres from '../../core/db/postgres.js';
import type * as RbacService from '../../core/services/rbac-service.js';
import type * as SnippetHtml from '../../core/utils/snippet-html.js';
import { searchRoutes } from './search.js';
import {
  BARE_AMPERSAND,
  collapseOntoReference,
  facetStatementCopy,
  keywordStatementCopy,
  keywordValuesCopy,
  parseFragment,
  referenceHeadline,
} from './search-snippet.test-helpers.js';

type QueryGate = (text: string, values: unknown[] | undefined, run: () => Promise<unknown>) => Promise<unknown>;

const hooks = vi.hoisted(() => ({
  productionLimits: false,
  /** The space list the route binds: what the 60 s cache would return. */
  spaces: ['DEV'] as string[],
  /** Observes or delays a statement sent through `query`; `run` sends it unchanged. */
  onQuery: null as QueryGate | null,
  /** Wraps the pool the route's restoration takes its connection from. */
  wrapPool: null as ((pool: unknown) => unknown) | null,
}));

// A CPU-starved runner can legitimately lose optional work. Give the route
// and direct calls headroom in this file only, including negative controls:
// an empty map must not stand in for a successful authorization check.
// The real SQL still takes the smaller of the cap and each session limit.
vi.mock('../../core/services/search-snippet-restoration-limits.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RestorationLimits>();
  return {
    get RESTORE_STATEMENT_TIMEOUT_MS() { return hooks.productionLimits ? actual.RESTORE_STATEMENT_TIMEOUT_MS : 10_000; },
    get RESTORE_DEADLINE_MS() { return hooks.productionLimits ? actual.RESTORE_DEADLINE_MS : 15_000; },
  };
});

vi.mock('../../core/services/rbac-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof RbacService>()),
  getUserAccessibleSpacesMemoized: vi.fn(async () => hooks.spaces),
}));
vi.mock('../../core/db/postgres.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Postgres>();
  return {
    ...actual,
    query: (text: string, values?: unknown[]) =>
      hooks.onQuery ? hooks.onQuery(text, values, () => actual.query(text, values)) : actual.query(text, values),
    getPool: () => (hooks.wrapPool ? hooks.wrapPool(actual.getPool()) : actual.getPool()),
  };
});
// The real renderer behind a spy, so one test can make it fail for one row.
vi.mock('../../core/utils/snippet-html.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SnippetHtml>();
  return { ...actual, restoredKeywordHeadlineHtml: vi.fn(actual.restoredKeywordHeadlineHtml) };
});

const dbAvailable = await isDbAvailable();

const isKeywordStatement = (text: string): boolean => text.startsWith('WITH fts AS (');
const isFacetStatement = (text: string): boolean => text.startsWith("SELECT 'space' AS facet");
const isRestorationStatement = (text: string): boolean => text.includes('ts_parse(');
/** The SQLSTATE of a refused statement. */
const sqlState = (error: unknown): string | undefined =>
  error instanceof pg.DatabaseError ? error.code : undefined;

const LOCK_PAGES = 'LOCK TABLE pages IN ACCESS EXCLUSIVE MODE';

/** Value and source of the three timeouts of a session, and its backend. */
const SESSION_LIMITS_SQL = `SELECT pg_backend_pid() AS pid,
  (SELECT string_agg(s.setting || ' (' || s.source || ')', ' / ' ORDER BY v.ord)
     FROM (VALUES ('statement_timeout', 1), ('lock_timeout', 2), ('idle_in_transaction_session_timeout', 3)) AS v(name, ord)
     JOIN pg_settings s USING (name)) AS limits`;
/** The three timeouts in force for the next statement. Reads no view, so it also answers under a strict resource policy. */
const EFFECTIVE_LIMITS_SQL = `SELECT current_setting('statement_timeout') AS statement,
  current_setting('lock_timeout') AS lock, current_setting('idle_in_transaction_session_timeout') AS idle`;
const IN_TRANSACTION_SQL = `SELECT count(*)::int AS n FROM pg_stat_activity
  WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`;

type Runner = Pick<pg.Pool, 'query'>;

async function sessionLimits(runner: Runner): Promise<{ pid: number; limits: string }> {
  return (await runner.query<{ pid: number; limits: string }>(SESSION_LIMITS_SQL)).rows[0]!;
}

/** `target` with some members replaced; every other member is the target's own. */
function passThrough<T extends object>(target: T, replaced: Record<string, unknown>): T {
  return new Proxy(target, {
    get(inner, property) {
      if (typeof property === 'string' && Object.hasOwn(replaced, property)) return replaced[property];
      const value: unknown = Reflect.get(inner, property, inner);
      return typeof value === 'function' ? value.bind(inner) : value;
    },
  });
}

interface WireEvent {
  event: 'sent' | 'answered' | 'failed';
  text: string;
  values?: unknown[];
  /** SQLSTATE of a failed statement, when the server gave one. */
  code?: string;
  client: pg.PoolClient;
}
type Intercept = (
  text: string,
  run: () => Promise<pg.QueryResult>,
  client: pg.PoolClient,
) => Promise<pg.QueryResult>;

interface ObservedPool {
  /** The pass-through, to hand to restoration. */
  pool: pg.Pool;
  /** Every statement sent on a connection checked out through it, when sent and when answered. */
  wire: WireEvent[];
  checkouts: pg.PoolClient[];
}

/**
 * A pass-through around a pool. `intercept` may act before, instead of or
 * after a statement; `client` replaces members of the checked-out client as
 * restoration sees it.
 */
function observedPool(
  pool: pg.Pool,
  options: { intercept?: Intercept; client?: Record<string, unknown> } = {},
): ObservedPool {
  const wire: WireEvent[] = [];
  const checkouts: pg.PoolClient[] = [];
  const observed = passThrough(pool, {
    connect: async () => {
      const client = await pool.connect();
      checkouts.push(client);
      return passThrough(client, {
        ...options.client,
        query: (text: string, values?: unknown[]) => {
          wire.push({ event: 'sent', text, values, client });
          const run = (): Promise<pg.QueryResult> => client.query(text, values);
          const pending = options.intercept ? options.intercept(text, run, client) : run();
          return pending.then(
            (answer) => {
              wire.push({ event: 'answered', text, client });
              return answer;
            },
            (error: unknown) => {
              wire.push({ event: 'failed', text, code: sqlState(error), client });
              throw error;
            },
          );
        },
      });
    },
  });
  return { pool: observed, wire, checkouts };
}

const sentTexts = (wire: WireEvent[]): string[] => wire.filter((entry) => entry.event === 'sent').map((entry) => entry.text);
const failureOf = (wire: WireEvent[]): string | undefined =>
  wire.find((entry) => entry.event === 'failed' && isRestorationStatement(entry.text))?.code;

function expectRestorationAnswered(wire: WireEvent[]): void {
  expect(wire.filter((entry) => entry.event === 'answered' && isRestorationStatement(entry.text))).toHaveLength(1);
}

/** Stop only JS time: a real PostgreSQL cancellation must not race the client's deadline. */
async function withProductionClock<T>(run: () => Promise<T>): Promise<T> {
  hooks.productionLimits = true;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldClearNativeTimers: true });
  try {
    expect([RESTORE_STATEMENT_TIMEOUT_MS, RESTORE_DEADLINE_MS]).toEqual([300, 400]);
    return await run();
  } finally {
    vi.useRealTimers();
    hooks.productionLimits = false;
  }
}

/** Hold delivery, not execution, of the real statement. Include setup time in the deadline. */
async function atRestorationDeadline<T>(pool: pg.Pool, start: (observed: pg.Pool) => Promise<T>): Promise<T> {
  const before = await sessionLimits(pool);
  const sent = Promise.withResolvers<void>();
  const deliver = Promise.withResolvers<void>();
  let statement: Promise<pg.QueryResult> | undefined;
  const observed = observedPool(pool, {
    intercept: async (text, run) => {
      const answer = run();
      if (text === RESTORATION_BEGIN_SQL) vi.advanceTimersByTime(100);
      if (isRestorationStatement(text)) {
        // Destruction can reject the in-flight query before the gate opens.
        statement = answer;
        statement.catch(() => undefined);
        sent.resolve();
        await deliver.promise;
      }
      return answer;
    },
  });
  const result = await withProductionClock(async () => {
    let settled = false;
    const pending = start(observed.pool).finally(() => { settled = true; });
    try {
      await Promise.race([sent.promise, pending]);
      expect(sentTexts(observed.wire).filter(isRestorationStatement)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(299);
      expect(settled).toBe(false);
      expect([pool.totalCount, pool.idleCount]).toEqual([1, 0]);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect([pool.totalCount, pool.idleCount]).toEqual([0, 0]);
      return await pending;
    } finally {
      deliver.resolve();
      await Promise.allSettled([pending, statement]);
    }
  });
  expect(sentTexts(observed.wire)).not.toContain(RESTORATION_END_SQL);
  expect((await sessionLimits(pool)).pid).not.toBe(before.pid);
  return result;
}

/** The columns of a keyword statement row the tests read. */
interface KeywordRow {
  id: number;
  source: string;
  space_key: string | null;
  title: string;
  fuzzy: boolean;
  headline: string | null;
  headline_alternate: string | null;
  total_count: string;
}

/** A real delay: the wait is for the platform (a late socket event, a held lock), not for code under test. */
const realDelay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface SearchItem {
  id: number;
  title: string;
  snippet: string;
  [field: string]: unknown;
}
interface SearchBody {
  items: SearchItem[];
  total: number;
  facets: Record<string, Array<{ value: string; count: number }>>;
  [field: string]: unknown;
}

function withoutSnippets(body: SearchBody): unknown {
  return { ...body, items: body.items.map((item) => ({ ...item, snippet: null })) };
}

describe.skipIf(!dbAvailable).each(['simple', 'english'] as const)(
  'keyword snippets show tag-shaped text of the passage (#2111), fts_language=%s',
  (lang: FtsLanguage) => {
    let app: FastifyInstance;
    let userId: string;

    beforeAll(async () => {
      await setupTestDb();
      app = Fastify({ logger: false });
      await app.register(sensible);
      app.decorate('authenticate', async (request: { userId: string }) => {
        request.userId = userId;
      });
      await app.register(searchRoutes, { prefix: '/api' });
      await app.ready();
    }, 30_000);

    afterAll(async () => {
      await flushSearchAnalytics();
      await app.close();
      await teardownTestDb();
    });

    beforeEach(async () => {
      hooks.productionLimits = false;
      hooks.onQuery = null;
      hooks.wrapPool = null;
      hooks.spaces = ['DEV'];
      vi.mocked(restoredKeywordHeadlineHtml).mockClear();
      await flushSearchAnalytics();
      await truncateAllTables();
      // The trigger and the route both read this row; pages are seeded after it.
      await query("INSERT INTO admin_settings (setting_key, setting_value, updated_at) VALUES ('fts_language', $1, NOW())", [lang]);
      const user = await query<{ id: string }>(
        "INSERT INTO users (username, email, password_hash, role) VALUES ('restoration', 'restoration@test', 'x', 'user') RETURNING id",
      );
      userId = user.rows[0]!.id;
      await query('INSERT INTO user_settings (user_id, confluence_enabled) VALUES ($1, FALSE)', [userId]);
      await query("INSERT INTO spaces (space_key, space_name) VALUES ('DEV', 'Development')");
    });

    async function seedPage(title: string, bodyText: string | null): Promise<number> {
      const page = await query<{ id: number }>(
        `INSERT INTO pages (confluence_id, source, space_key, title, body_text, body_storage, body_html, visibility, created_by_user_id)
         VALUES (NULL, 'standalone', 'DEV', $1, $2, '', '', 'shared', $3) RETURNING id`,
        [title, bodyText, userId],
      );
      return page.rows[0]!.id;
    }

    async function search(q: string, params = '&includeFacets=false'): Promise<SearchBody> {
      const response = await app.inject({
        method: 'GET',
        url: `/api/search?q=${encodeURIComponent(q)}&mode=keyword${params}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json<SearchBody>();
      for (const item of body.items) {
        expect(typeof item.snippet).toBe('string');
        expect(item.snippet).not.toMatch(BARE_AMPERSAND);
      }
      return body;
    }

    /** The one snippet a search returns. */
    async function snippetFor(q: string): Promise<string> {
      const body = await search(q);
      expect(body.items).toHaveLength(1);
      return body.items[0]!.snippet;
    }

    /** The parsed `dev` snippet for this body and query: PostgreSQL's headline, tags as one space. */
    async function devSnippet(body: string, q: string) {
      return referenceHeadline(body, q, lang, chooseLexicalParser(q));
    }

    /** The test database's own name, as an identifier. */
    async function databaseIdentifier(): Promise<string> {
      const result = await query<{ name: string }>('SELECT quote_ident(current_database()) AS name');
      return result.rows[0]!.name;
    }

    /**
     * Run `run` with database-level settings in force on new connections.
     * The database must carry no setting of these names beforehand: only then
     * does the `RESET` below put back what was there.
     */
    async function withDatabaseSettings(settings: Record<string, string>, run: () => Promise<void>): Promise<void> {
      const database = await databaseIdentifier();
      const carried = await query<{ setting: string }>(
        `SELECT unnest(s.setconfig) AS setting
           FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
          WHERE d.datname = current_database()`,
      );
      for (const name of Object.keys(settings)) {
        expect(carried.rows.filter((row) => row.setting.startsWith(`${name}=`))).toEqual([]);
      }
      try {
        for (const [name, value] of Object.entries(settings)) {
          await query(`ALTER DATABASE ${database} SET ${name} = '${value}'`);
        }
        await closePool();
        await run();
      } finally {
        for (const name of Object.keys(settings)) {
          await query(`ALTER DATABASE ${database} RESET ${name}`);
        }
        await closePool();
      }
    }

    /** A connection of the test's own, outside the pool, without a lock timeout. */
    async function ownClient(options?: string): Promise<pg.Client> {
      const client = new pg.Client({ connectionString: process.env.POSTGRES_URL, ...(options ? { options } : {}) });
      client.on('error', () => undefined);
      await client.connect();
      await client.query('SET lock_timeout = 0');
      return client;
    }

    const ownPools: pg.Pool[] = [];

    afterEach(async () => {
      hooks.onQuery = null;
      hooks.wrapPool = null;
      for (const pool of ownPools.splice(0)) await pool.end().catch(() => undefined);
    });

    /**
     * A pool of the test's own with one connection already open: restoration
     * takes a connection only when one is idle.
     */
    async function ownPool(max = 1, options?: string): Promise<pg.Pool> {
      const pool = new pg.Pool({ connectionString: process.env.POSTGRES_URL, max, ...(options ? { options } : {}) });
      pool.on('error', () => undefined);
      ownPools.push(pool);
      await pool.query('SELECT 1');
      return pool;
    }

    /** The rows of the keyword statement (base copy) for `q`, bound with the given space list. */
    async function keywordRows(
      q: string,
      options: { spaces?: string[]; caller?: string; runner?: Runner } = {},
    ): Promise<KeywordRow[]> {
      const result = await (options.runner ?? getPool()).query<KeywordRow>(
        keywordStatementCopy(lang, chooseLexicalParser(q)),
        keywordValuesCopy(q, options.spaces ?? hooks.spaces, options.caller ?? userId),
      );
      return result.rows;
    }

    const contextFor = (q: string, caller = userId) => ({ ftsLang: lang, parser: chooseLexicalParser(q), q, userId: caller });

    /** The snippet `dev` shows for a keyword row. */
    const devHtml = (row: KeywordRow): string => keywordHeadlineHtml(row.headline ?? '', row.headline_alternate);

    async function insertUser(name: string, role: 'user' | 'admin' = 'user'): Promise<string> {
      const user = await query<{ id: string }>(
        "INSERT INTO users (username, email, password_hash, role) VALUES ($1, $2, 'x', $3) RETURNING id",
        [name, `${name}@test`, role],
      );
      return user.rows[0]!.id;
    }

    async function seedConfluencePage(title: string, body: string, space: string, inheritPerms = true): Promise<number> {
      const page = await query<{ id: number }>(
        `INSERT INTO pages (confluence_id, source, space_key, title, body_text, body_storage, body_html, inherit_perms)
         VALUES ($1, 'confluence', $2, $3, $4, '', '', $5) RETURNING id`,
        [`c-${title}`, space, title, body, inheritPerms],
      );
      return page.rows[0]!.id;
    }

    async function readerRole(): Promise<number> {
      const role = await query<{ id: number }>(
        "INSERT INTO roles (name, display_name, permissions) VALUES ('restoration-reader', 'Reader', ARRAY['read']) RETURNING id",
      );
      return role.rows[0]!.id;
    }

    async function grantSpace(space: string, type: 'user' | 'group', principal: string, roleId: number): Promise<void> {
      await query(
        'INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id) VALUES ($1, $2, $3, $4)',
        [space, type, principal, roleId],
      );
    }

    /** The caller's space list as the resolver reads it now: what the route's 60 s cache keeps serving. */
    async function resolvedSpaces(caller: string): Promise<string[]> {
      const client = await getPool().connect();
      try {
        return await getUserAccessibleSpaces(caller, client);
      } finally {
        client.release();
      }
    }

    /** No session of this database is left inside a transaction. */
    async function expectNoOpenTransaction(): Promise<void> {
      await expect.poll(async () => (await query<{ n: number }>(IN_TRANSACTION_SQL)).rows[0]!.n, { timeout: 5_000 }).toBe(0);
    }

    /** Records what would otherwise end the process while a connection is being ended by the server. */
    function watchProcess(): { crashes: unknown[]; stop(): void } {
      const crashes: unknown[] = [];
      const record = (error: unknown): void => {
        crashes.push(error);
      };
      process.on('uncaughtException', record);
      process.on('unhandledRejection', record);
      return {
        crashes,
        stop() {
          process.off('uncaughtException', record);
          process.off('unhandledRejection', record);
        },
      };
    }

    /**
     * Negative control, never product code: the four statements on whatever
     * the pool hands out, without the idle test (design r6, review R6-1).
     */
    async function restoreWithoutIdleTest(pool: pg.Pool, rows: KeywordRow[], q: string, caller: string) {
      const restored = new Map<number, string>();
      const notices: Array<string | undefined> = [];
      const client = await pool.connect();
      const onNotice = (notice: { code?: string }): void => {
        notices.push(notice.code);
      };
      client.on('notice', onNotice);
      try {
        await client.query(RESTORATION_BEGIN_SQL);
        await client.query(RESTORATION_LIMITS_SQL, [RESTORE_STATEMENT_TIMEOUT_MS, RESTORE_DEADLINE_MS]);
        const spaceKeys = [...new Set(rows.filter((row) => row.source === 'confluence').map((row) => row.space_key))];
        const answer = await client.query(restorationStatementSql(lang, chooseLexicalParser(q)), [
          q, spaceKeys, caller, rows.map((row) => row.id), rows.map((row) => row.headline),
        ]);
        for (const row of answer.rows) {
          const headline = rows.find((candidate) => candidate.id === row.id)!.headline!;
          const html = restoredKeywordHeadlineHtml(headline, row.passage, row.tags, row.tag_headlines, isPositiveTermsQuery(row.query_binary));
          if (html !== null) restored.set(row.id, html);
        }
      } finally {
        await client.query(RESTORATION_END_SQL).catch(() => undefined);
        client.off('notice', onNotice);
        client.release();
      }
      return { restored, notices };
    }

    const filler = 'ordinary introduction '.repeat(35);

    describe('T2 named cases', () => {
      it('leaves a snippet without tag-shaped text exactly as it was: /docs beside the quoted URL', async () => {
        await seedPage('Formatting notes', `${filler}See "https://example.com/docs" for the manual at the end`);
        expect(await snippetFor('/docs')).toBe(
          'introduction ordinary introduction ordinary introduction See &quot;https://example.com<mark>/docs</mark>&quot; for the manual at the end',
        );
      });

      it.each([
        ['./config after <br>', 'Open<br>./config and edit it', './config', 'Open&lt;br&gt;<mark>./config</mark> and edit it'],
        ['a phrase across <br>', 'alpha <br> bravo', '"alpha bravo"', '<mark>alpha</mark> &lt;br&gt; <mark>bravo</mark>'],
        ['an exclusion: only the positive term is marked', 'alpha <br> bravo', 'alpha -absent', '<mark>alpha</mark> &lt;br&gt; bravo'],
        [
          'the passage words also inside an earlier comment: the later stretch, no comment text',
          '<!-- alpha bravo charlie --> filler one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen. Then alpha <b> bravo charlie ends',
          'charlie',
          'seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen. Then alpha &lt;b&gt; bravo <mark>charlie</mark> ends',
        ],
      ])('%s', async (_case, body, q, expected) => {
        await seedPage('Formatting notes', body);
        const html = await snippetFor(q);
        expect(html).toBe(expected);
        expect(parseFragment(html).unexpected).toEqual([]);
      });

      it('restores the later <br> when the headline text is copied verbatim into an earlier comment (review R1-3)', async () => {
        const base = `${filler}alpha <br> bravo tail`;
        const reference = await devSnippet(base, '"alpha bravo"');
        // The first raw occurrence of the headline text is inside the comment.
        const body = `<!-- ${reference.text} --> ${base}`;
        expect(body.indexOf(reference.text)).toBe(5);
        expect((await devSnippet(body, '"alpha bravo"')).text).toBe(reference.text);
        await seedPage('Formatting notes', body);

        const html = await snippetFor('"alpha bravo"');
        expect(html).toBe(
          `${'ordinary introduction '.repeat(6)}<mark>alpha</mark> &lt;br&gt; <mark>bravo</mark> tail`,
        );
        expect(html).not.toContain('--');
        const collapsed = collapseOntoReference(parseFragment(html), reference);
        expect(collapsed).toEqual({ stretches: ['<br>'], outsideMarks: reference.marks, insideMarks: [] });
      });
    });

    describe('T6 tag words participate in keyword search (#2183)', () => {
      it('finds <br> by itself, without counting private or trashed hits in rows or facets', async () => {
        const id = await seedPage('Formatting notes', 'Use <br> for a line break');
        const privateId = await seedPage('Private notes', 'secret <br>');
        const trashedId = await seedPage('Deleted notes', 'deleted <br>');
        await query("UPDATE pages SET visibility = 'private', created_by_user_id = NULL WHERE id = $1", [privateId]);
        await query('UPDATE pages SET deleted_at = now() WHERE id = $1', [trashedId]);
        const body = await search('br', '');
        expect(body.total).toBe(1);
        expect(body.items).toMatchObject([{ id, snippet: 'Use &lt;<mark>br</mark>&gt; for a line break' }]);
        expect(body.facets.spaces).toEqual([{ value: 'DEV', count: 1 }]);
      });

      it('matches a tag name and a dotted attribute value without rendering markup', async () => {
        const text = 'See <property name="hibernate.dialect"> for details';
        await seedPage('Configuration notes', text);
        for (const term of ['property', 'hibernate.dialect']) {
          const html = await snippetFor(term);
          expect(html).toContain(`<mark>${term}</mark>`);
          expect(parseFragment(html)).toMatchObject({ text, unexpected: [] });
        }
      });

      it('excludes a tag hit with NOT, preserves the ordinary phrase and creates no new phrase', async () => {
        const id = await seedPage('Formatting notes', 'alpha <br> bravo');
        expect((await search('alpha -br')).total).toBe(0);
        expect((await search('"alpha bravo"')).items.map((item) => item.id)).toEqual([id]);
        expect((await search('"alpha br"')).total).toBe(0);
        expect((await search('"br bravo"')).total).toBe(0);
      });
    });

    describe('T5 the mandatory statements are sent as on dev', () => {
      it('sends the keyword and the facet statement with the base text and parameters', async () => {
        await seedPage('Formatting notes', 'Use <br> for a line break');
        const sent: Array<{ text: string; values: unknown[] | undefined }> = [];
        hooks.onQuery = (text, values, run) => {
          if (isKeywordStatement(text) || isFacetStatement(text)) sent.push({ text, values });
          return run();
        };
        const body = await search('line', '');
        expect(body.items).toHaveLength(1);
        const parser = chooseLexicalParser('line');
        expect(sent).toHaveLength(2);
        expect(sent.find((statement) => isKeywordStatement(statement.text))).toEqual({
          text: keywordStatementCopy(lang, parser),
          values: keywordValuesCopy('line', ['DEV'], userId, 10),
        });
        expect(sent.find((statement) => isFacetStatement(statement.text))).toEqual({
          text: facetStatementCopy(lang, parser),
          values: ['line', ['DEV'], userId],
        });
      });
    });

    describe('T7 restoration is optional: a resource policy that refuses it', () => {
      it('answers the same search with the dev snippet under work_mem 1MB and temp_file_limit 0 (review R2-3)', async () => {
        const text = `<b> ${'a '.repeat(32760)}`;
        expect(Buffer.byteLength(text)).toBe(65_524);
        await seedPage('policycase', text);

        // Control, default policy: the tag is restored. It proves the policy,
        // not the fixture, removes the restoration below.
        const control = await search('policycase', '');
        expect(control.items).toHaveLength(1);
        expect(control.items[0]!.snippet.startsWith('&lt;b&gt; a a')).toBe(true);

        await withDatabaseSettings({ work_mem: '1MB', temp_file_limit: '0' }, async () => {
          const observed = observedPool(getPool());
          hooks.wrapPool = () => observed.pool;
          const refused = await search('policycase', '');
          expect(failureOf(observed.wire)).toBe('53400');
          expect(withoutSnippets(refused)).toEqual(withoutSnippets(control));
          const parsed = parseFragment(refused.items[0]!.snippet);
          expect(parsed.unexpected).toEqual([]);
          expect({ text: parsed.text, marks: parsed.marks }).toEqual(await devSnippet(text, 'policycase'));
        });
      });
    });

    describe('T9 the keyword statement answers wherever dev answers (review R3-1)', () => {
      const POLICY = '-c work_mem=64kB -c temp_file_limit=0';
      const fixtureBody = (lastWordLength: number): string =>
        `<b> ${Array.from({ length: 14 }, (_, index) => String.fromCharCode(97 + index).repeat(100)).join(' ')} ${'z'.repeat(lastWordLength)}`;

      it('answers at the spill boundary with dev rows, and restores under the default policy', async () => {
        const ids: number[] = [];
        for (let index = 0; index < 20; index++) {
          ids.push(await seedPage(`needle ${String(index).padStart(2, '0')}`, fixtureBody(100)));
        }
        const parser = chooseLexicalParser('needle');
        const values = keywordValuesCopy('needle', ['DEV'], userId);
        // The boundary moves with the plan, and the plan with the statistics.
        const setBodies = async (lastWordLength: number): Promise<void> => {
          await query('UPDATE pages SET body_text = $1 WHERE id = ANY($2::int[])', [fixtureBody(lastWordLength), ids]);
          await query('VACUUM ANALYZE pages');
        };
        const policy = await ownClient(POLICY);
        try {
          const answered = async (widened: boolean): Promise<pg.QueryResult | unknown> => {
            try {
              return await policy.query(keywordStatementCopy(lang, parser, widened), values);
            } catch (error) {
              return sqlState(error);
            }
          };
          const answers = async (lastWordLength: number): Promise<boolean> => {
            await setBodies(lastWordLength);
            return typeof (await answered(false)) !== 'string';
          };

          // Largest L the base statement answers under the policy.
          let low = 100;
          let high = 1_200;
          expect(await answers(low)).toBe(true);
          expect(await answers(high)).toBe(false);
          while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (await answers(middle)) low = middle;
            else high = middle - 1;
          }
          await setBodies(low);

          // The fixture sits on the boundary: two more columns are refused here.
          const control = await answered(false);
          expect(typeof control).not.toBe('string');
          expect(await answered(true)).toBe('53400');
          const controlRows = (control as pg.QueryResult).rows as Array<Record<string, unknown>>;
          expect(controlRows).toHaveLength(20);

          let atBoundary: SearchBody | undefined;
          await withDatabaseSettings({ work_mem: '64kB', temp_file_limit: '0' }, async () => {
            atBoundary = await search('needle', '&includeFacets=false&limit=20');
          });
          expect(atBoundary!.total).toBe(Number(controlRows[0]!.total_count));
          expect(
            atBoundary!.items.map((item) => ({
              id: item.id,
              confluenceId: item.confluenceId,
              source: item.source,
              title: item.title,
              spaceKey: item.spaceKey,
              author: item.author,
              lastModifiedAt: item.lastModifiedAt,
              labels: item.labels,
              rank: item.rank,
            })),
          ).toEqual(
            controlRows.map((row) => ({
              id: row.id,
              confluenceId: row.confluence_id,
              source: row.source,
              title: row.title,
              spaceKey: row.space_key,
              author: row.author,
              lastModifiedAt: row.last_modified_at,
              labels: row.labels,
              rank: row.rank,
            })),
          );

          // Positive control, default policy, same L: passing the boundary by never restoring fails here.
          const restored = await search('needle', '&includeFacets=false&limit=20');
          expect(withoutSnippets(restored)).toEqual(withoutSnippets(atBoundary!));
          expect(restored.items.map((item) => item.snippet.startsWith('&lt;b&gt; aaaa'))).toEqual(Array(20).fill(true));
        } finally {
          await policy.end();
        }
      }, 120_000);
    });

    describe('T10 the whole mandatory answer (review R4-1)', () => {
      /** Sessions other than `observer`'s that are in a transaction, or hold or await a lock on `pages`. */
      async function leftBehind(observer: pg.Client): Promise<{ in_transaction: number; page_locks: number }> {
        const result = await observer.query<{ in_transaction: number; page_locks: number }>(
          `SELECT (SELECT count(*)::int FROM pg_stat_activity
                    WHERE datname = current_database() AND pid <> pg_backend_pid()
                      AND state LIKE 'idle in transaction%') AS in_transaction,
                  (SELECT count(*)::int FROM pg_locks
                    WHERE relation = 'pages'::regclass AND pid <> pg_backend_pid()) AS page_locks`,
        );
        return result.rows[0]!;
      }

      /**
       * One search with facets. `afterKeyword` runs once the keyword statement
       * has answered while the facet statement is still withheld;
       * `afterFacets` runs once the facet statement has answered, before its
       * rows reach the route.
       */
      async function scheduledSearch(schedule: {
        afterKeyword?: () => Promise<void>;
        afterFacets?: () => Promise<void>;
      }) {
        let keywordAnswered!: () => void;
        const keyword = new Promise<void>((resolve) => { keywordAnswered = resolve; });
        hooks.onQuery = async (text, _values, run) => {
          if (isKeywordStatement(text)) {
            try {
              return await run();
            } finally {
              keywordAnswered();
            }
          }
          if (!isFacetStatement(text)) return run();
          await keyword;
          await schedule.afterKeyword?.();
          const facets = await run();
          await schedule.afterFacets?.();
          return facets;
        };
        return app.inject({ method: 'GET', url: '/api/search?q=line&mode=keyword' });
      }

      it('answers with dev rows and facets while an exclusive lock is requested between rows and facets, and restores', async () => {
        await seedPage('Formatting notes', 'Use <br> for a line break');
        await query("UPDATE pages SET labels = '{howto}', author = 'ada'");
        const maintenance = await ownClient();
        try {
          await withDatabaseSettings({ lock_timeout: '25ms' }, async () => {
            const control = await search('line', '');
            expect(control.facets).toEqual({
              spaces: [{ value: 'DEV', count: 1 }],
              authors: [{ value: 'ada', count: 1 }],
              tags: [{ value: 'howto', count: 1 }],
            });

            let observed: { in_transaction: number; page_locks: number } | undefined;
            const response = await scheduledSearch({
              afterKeyword: async () => {
                // NOWAIT proves immediate grant without timing the runner.
                await maintenance.query('BEGIN');
                await maintenance.query(`${LOCK_PAGES} NOWAIT`);
                await maintenance.query('COMMIT');
                observed = await leftBehind(maintenance);
              },
            });
            expect(response.statusCode, response.body).toBe(200);
            expect(observed).toEqual({ in_transaction: 0, page_locks: 0 });
            const body = response.json<SearchBody>();
            expect(withoutSnippets(body)).toEqual(withoutSnippets(control));
            expect(body.items[0]!.snippet).toBe('Use &lt;br&gt; for a <mark>line</mark> break');
          });
        } finally {
          await maintenance.end();
        }
      });

      it('negative control: a transaction left open after the keyword statement loses the facets on the same schedule', async () => {
        await seedPage('Formatting notes', 'Use <br> for a line break');
        const parser = chooseLexicalParser('line');
        const maintenance = await ownClient();
        const holder = await ownClient();
        try {
          await withDatabaseSettings({ lock_timeout: '25ms' }, async () => {
            await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
            const rows = await holder.query(keywordStatementCopy(lang, parser), keywordValuesCopy('line', ['DEV'], userId));
            expect(rows.rowCount).toBe(1);
            const pid = (await maintenance.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
            await maintenance.query('BEGIN');
            const locked = maintenance.query(LOCK_PAGES);
            await expect.poll(
              async () => (await holder.query('SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted', [pid])).rowCount,
              { timeout: 5_000, interval: 5 },
            ).toBe(1);
            await expect(query(facetStatementCopy(lang, parser), ['line', ['DEV'], userId])).rejects.toMatchObject({
              code: '55P03',
            });
            await holder.query('ROLLBACK');
            await locked;
            await maintenance.query('COMMIT');
          });
        } finally {
          await holder.end();
          await maintenance.end();
        }
      });

      it('answers with dev snippets while the lock blocks restoration (55P03)', async () => {
        await seedPage('Formatting notes', 'Use <br> for a line break');
        await query("UPDATE pages SET labels = '{howto}', author = 'ada'");
        const maintenance = await ownClient();
        try {
          await withDatabaseSettings({ lock_timeout: '25ms' }, async () => {
            const control = await search('line', '');
            expect(control.items[0]!.snippet).toBe('Use &lt;br&gt; for a <mark>line</mark> break');
            const reference = await devSnippet('Use <br> for a line break', 'line');
            const observed = observedPool(getPool());
            hooks.wrapPool = () => observed.pool;
            try {
              const response = await withProductionClock(() => scheduledSearch({
                afterFacets: async () => {
                  await maintenance.query('BEGIN');
                  await maintenance.query(LOCK_PAGES);
                },
              }));
              // A fallback without ever trying the locked statement is not evidence.
              expect(failureOf(observed.wire)).toBe('55P03');
              expect(response.statusCode, response.body).toBe(200);
              const body = response.json<SearchBody>();
              expect(withoutSnippets(body)).toEqual(withoutSnippets(control));
              expect(body.items[0]!.snippet).toBe('Use   for a <mark>line</mark> break');
              const parsed = parseFragment(body.items[0]!.snippet);
              expect({ text: parsed.text, marks: parsed.marks }).toEqual(reference);
            } finally {
              await maintenance.query('ROLLBACK');
              hooks.onQuery = null;
              hooks.wrapPool = null;
            }
          });
        } finally {
          await maintenance.end();
        }
      });

      it('returns the complete fallback response at 400 ms when restoration has not answered', async () => {
        await seedPage('Formatting notes', 'Use <br> for a line break');
        await query("UPDATE pages SET labels = '{howto}', author = 'ada'");
        const control = await search('line', '');
        expect(control.items[0]!.snippet).toBe('Use &lt;br&gt; for a <mark>line</mark> break');
        const body = await atRestorationDeadline(await ownPool(), (pool) => {
          hooks.wrapPool = () => pool;
          return search('line', '');
        });
        expect(withoutSnippets(body)).toEqual(withoutSnippets(control));
        expect(body.items[0]!.snippet).toBe('Use   for a <mark>line</mark> break');
      });

      it('does not mask a real facet failure: the request fails as on dev', async () => {
        await seedPage('Formatting notes', 'Use <br> for a line break');
        const maintenance = await ownClient();
        try {
          await withDatabaseSettings({ lock_timeout: '25ms' }, async () => {
            const response = await scheduledSearch({
              afterKeyword: async () => {
                await maintenance.query('BEGIN');
                await maintenance.query(LOCK_PAGES);
              },
            });
            await maintenance.query('ROLLBACK');
            hooks.onQuery = null;
            expect(response.statusCode).toBe(500);
            expect(response.json<{ code?: string }>().code).toBe('55P03');
          });
        } finally {
          await maintenance.end();
        }
      });
    });

    describe('T1 parity with the dev headline, and presence', () => {
      /**
       * A text whose every word and tag occurs once. `isTag` decides which of
       * its 60 positions hold a tag; `needle` and `marker` are ordinary words.
       */
      const distinctText = (label: string, isTag: (position: number) => boolean, glue = ' '): string => {
        const tokens: string[] = [];
        for (let position = 0; position < 60; position++) {
          if (position === 20) tokens.push('needle');
          if (position === 45) tokens.push('marker');
          tokens.push(isTag(position) ? `<${label}t${position}>` : `${label}w${position}`);
        }
        return tokens.join(glue);
      };
      const corpus: Array<{ body: string; distinct: boolean }> = [
        { distinct: true, body: distinctText('da', () => false) },
        { distinct: true, body: distinctText('db', (position) => position % 3 === 1) },
        { distinct: true, body: distinctText('dc', (position) => position % 7 === 1) },
        { distinct: true, body: distinctText('dd', (position) => position < 5) },
        { distinct: true, body: distinctText('de', (position) => position > 55) },
        { distinct: true, body: distinctText('df', (position) => position % 2 === 1, '') },
        { distinct: true, body: distinctText('dg', (position) => position === 21 || position === 44) },
        { distinct: false, body: `${filler}See "https://example.com/docs" <br> for the manual at the end` },
        { distinct: false, body: 'Install <pkg> my-widget version 3.14 on x86-64 then run needle <br/> twice a day' },
        { distinct: false, body: 'Fish &amp; chips <b>needle</b> &lt;not a tag&gt; from AT&T and marker' },
        { distinct: false, body: `${'x'.repeat(2048)} <i> needle <b> end of the long token case` },
        { distinct: false, body: '<!-- hidden needle --> visible <b> needle text with a marker behind it' },
        { distinct: false, body: '<!DOCTYPE html> needle <html lang="en"> marker in a document shell' },
        { distinct: false, body: 'Click <a href="https://x.example/p?q=1" title="a>b"> needle </a> marker here' },
        { distinct: false, body: '<start> needle one two three four five six seven eight nine ten eleven twelve thirteen <end>' },
        { distinct: false, body: 'needle <br> needle <br> needle <br> the same stretch three times' },
      ];
      // `positive`: only then may a mark appear inside restored text.
      const queries: Array<[string, boolean]> = [
        ['needle', true],
        ['marker', true],
        ['needle or marker', true],
        ['needle marker', true],
        ['needle -marker', false],
        ['marker -needle', false],
        ['"needle text"', false],
        ['corpus', true],
        ['corpus or dbt4', true],
        ['corpus -dbt4', false],
        ['/docs', true],
        ['my-widget', false],
        ['widget or pkg', true],
        ['3.14', true],
      ];

      it('collapses onto the dev headline for every row, and restores exactly where the passage holds a tag', async () => {
        const texts = new Map<number, { body: string; distinct: boolean }>();
        for (const [index, text] of corpus.entries()) {
          // Every title holds `corpus`: that query is a title-only hit on every page.
          texts.set(await seedPage(`corpus ${String(index).padStart(2, '0')}`, text.body), text);
        }
        let needed = 0;
        let markedInside = 0;
        for (const [q, positive] of queries) {
          const matching = await query<{ id: number }>(
            `SELECT id FROM pages WHERE tsv @@ ${chooseLexicalParser(q)}('${lang}', $1)`,
            [q],
          );
          const fullText = new Set(matching.rows.map((row) => row.id));
          const seen = new Set<number>();
          for (let page = 1; ; page++) {
            const body = await search(q, `&includeFacets=false&limit=20&page=${page}`);
            for (const item of body.items) {
              seen.add(item.id);
              // A typo-tolerant title row is cut from the stored text; it has no headline.
              if (!fullText.has(item.id)) continue;
              const text = texts.get(item.id)!;
              const where = `${q} / ${item.title}`;
              const parsed = parseFragment(item.snippet);
              expect(parsed.unexpected, where).toEqual([]);
              const reference = await devSnippet(text.body, q);
              const collapsed = collapseOntoReference(parsed, reference);
              expect(collapsed, where).not.toBeNull();
              expect(collapsed!.outsideMarks, where).toEqual(reference.marks);
              if (!positive) expect(collapsed!.insideMarks, where).toEqual([]);
              markedInside += collapsed!.insideMarks.length;
              if (text.distinct) {
                // I0: the dev headline is a verbatim stretch of the body exactly when its passage holds no tag.
                const holdsTag = !text.body.includes(reference.text);
                expect(collapsed!.stretches.length > 0, where).toBe(holdsTag);
                if (holdsTag) needed++;
              }
            }
            if (page * 20 >= body.total) break;
          }
          expect([...fullText].filter((id) => !seen.has(id)), q).toEqual([]);
        }
        // The corpus exercises both: restorations, and marks inside restored text.
        expect(needed).toBeGreaterThan(20);
        expect(markedInside).toBeGreaterThan(0);
      }, 120_000);
    });

    describe('T3 fallbacks keep exactly the dev snippet', () => {
      /** The route's snippet and the dev snippet of the one row `q` returns. */
      async function shownAndDev(q: string): Promise<{ shown: string; dev: string; headline: string }> {
        const rows = await keywordRows(q);
        expect(rows).toHaveLength(1);
        return { shown: await snippetFor(q), dev: devHtml(rows[0]!), headline: rows[0]!.headline ?? '' };
      }
      const numbered = (count: number, prefix = 'w'): string =>
        Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`).join(' ');

      it('keeps it when the passage occurs twice in the token stream with a different tag in each copy (C3)', async () => {
        const id = await seedPage('Formatting notes', `needle one <b> two ${numbered(34)} and later needle one <i> two ${numbered(34)}`);
        const ambiguous = await shownAndDev('needle');
        expect(ambiguous.shown).toBe(ambiguous.dev);
        expect(ambiguous.dev.startsWith('<mark>needle</mark> one   two w1 w2')).toBe(true);

        // Control: with different words in the second copy the passage is unique and the tag is shown.
        await query('UPDATE pages SET body_text = $1 WHERE id = $2', [
          `needle one <b> two ${numbered(34)} and later needle one <i> two ${numbered(34, 'x')}`,
          id,
        ]);
        const unique = await shownAndDev('needle');
        expect(unique.shown).toBe(unique.dev.replace('one   two', 'one &lt;b&gt; two'));
      });

      it('keeps the alternate-selector path for a body holding U+0001 (C2)', async () => {
        await seedPage('Formatting notes', 'before \u0001 needle <br> after');
        const { shown, dev } = await shownAndDev('needle');
        expect(shown).toBe(dev);
        expect(shown).toBe('before \u0001 <mark>needle</mark>   after');
      });

      it('restores a body of 65,536 bytes and keeps the dev snippet at 65,537 (C1)', async () => {
        const sized = (bytes: number): string => `needle <br> start ${'word '.repeat(14_000)}`.slice(0, bytes);
        const id = await seedPage('Formatting notes', sized(65_536));
        const atCap = await shownAndDev('needle');
        expect(atCap.dev.startsWith('<mark>needle</mark>   start word')).toBe(true);
        expect(atCap.shown).toBe(atCap.dev.replace('</mark>   start', '</mark> &lt;br&gt; start'));

        await query('UPDATE pages SET body_text = $1 WHERE id = $2', [sized(65_537), id]);
        const over = await shownAndDev('needle');
        expect(over.shown).toBe(over.dev);
        expect(over.dev).toBe(atCap.dev);
      });

      it('restores 64 tags in a passage and keeps the dev snippet for 65 (C5)', async () => {
        const withTags = (count: number): string => `needle ${'<i> '.repeat(count)}${numbered(20)}`;
        const id = await seedPage('Formatting notes', withTags(64));
        const atCap = await shownAndDev('needle');
        expect(atCap.shown.match(/&lt;i&gt;/g)).toHaveLength(64);
        expect(collapseOntoReference(parseFragment(atCap.shown), parseFragment(atCap.dev))?.stretches).toEqual(Array(64).fill('<i>'));

        await query('UPDATE pages SET body_text = $1 WHERE id = $2', [withTags(65), id]);
        const over = await shownAndDev('needle');
        expect(over.shown).toBe(over.dev);
        expect(over.shown).not.toContain('&lt;');
      });

      it('restores 4,000 bytes of tags in a passage and keeps the dev snippet for 5,000 (C5)', async () => {
        const tag = `<a ${'x'.repeat(996)}>`;
        const withTags = (count: number): string => `needle ${`${tag} `.repeat(count)}${numbered(20)}`;
        const id = await seedPage('Formatting notes', withTags(4));
        const within = await shownAndDev('needle');
        expect(collapseOntoReference(parseFragment(within.shown), parseFragment(within.dev))?.stretches).toEqual(Array(4).fill(tag));

        await query('UPDATE pages SET body_text = $1 WHERE id = $2', [withTags(5), id]);
        const over = await shownAndDev('needle');
        expect(over.shown).toBe(over.dev);
      });

      it('keeps the dev snippet for a small body whose headline is longer than the headline cap (C7)', async () => {
        await seedPage('needle page', '<br>'.repeat(5_000));
        const { shown, dev, headline } = await shownAndDev('needle');
        expect(headline).toHaveLength(5_000);
        expect(shown).toBe(dev);
        expect(shown).toBe(' '.repeat(5_000));
      });

      it('leaves a typo-tolerant title row as it is', async () => {
        await seedPage('Snippet Escaping Handbook', 'Example: <script>alert("x")</script> is blocked');
        expect(await snippetFor('Snippet Escapng Handbok')).toBe(
          'Example: &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; is blocked',
        );
      });

      it('counts the headline cap in UTF-16 code units (review R5-7)', async () => {
        const face = '\u{1F642}';
        // `count` characters in groups of 240 separated by ` <br> ` (a longer run is one
        // token PostgreSQL drops), then `end`; each full stop adds one unit.
        const build = (count: number, stops: number, character = face): string => {
          const groups: string[] = [];
          for (let left = count; left > 0; left -= 240) groups.push(character.repeat(Math.min(240, left)));
          groups[0] = '.'.repeat(stops) + groups[0]!;
          return `${groups.join(' <br> ')} <br> end`;
        };
        const id = await seedPage('unitcase', build(2_000, 0));
        const measure = async (body: string) => {
          await query('UPDATE pages SET body_text = $1 WHERE id = $2', [body, id]);
          const { shown, dev, headline } = await shownAndDev('end');
          return { units: headline.length, restored: shown !== dev, tags: shown.match(/&lt;br&gt;/g)?.length ?? 0 };
        };

        // The largest count whose headline fits the cap, then full stops up to exactly 4,096 units.
        let count = 2_000;
        while ((await measure(build(count + 1, 0))).units <= 4_096) {
          count++;
          expect(count).toBeLessThan(2_200);
        }
        const stops = 4_096 - (await measure(build(count, 0))).units;
        expect(stops).toBeGreaterThanOrEqual(0);

        expect(await measure(build(count, stops))).toEqual({ units: 4_096, restored: true, tags: 9 });
        expect(await measure(build(count, stops + 1))).toEqual({ units: 4_097, restored: false, tags: 0 });
        expect(await measure(build(count + 1, stops))).toEqual({ units: 4_098, restored: false, tags: 0 });
        // The same characters in the BMP: one unit each, far below the cap.
        const bmp = await measure(build(count, stops, '\u263A'));
        expect(bmp).toEqual({ units: 4_096 - count, restored: true, tags: 9 });
        // Review R5-7's fixture: 2,435 PostgreSQL characters, 4,835 units.
        const reviewer = Array.from({ length: 10 }, () => `${face.repeat(240)} <br> `).join('') + 'end';
        expect(await measure(reviewer)).toEqual({ units: 4_835, restored: false, tags: 0 });
      }, 120_000);
    });

    describe('T4 which query shapes may mark a word inside restored text', () => {
      it.each([
        ['br or line', 'Use <br> for a line break', 'Use &lt;<mark>br</mark>&gt; for a <mark>line</mark> break'],
        [
          'line break',
          'A <line> tag, then a line break',
          'A &lt;<mark>line</mark>&gt; tag, then a <mark>line</mark> <mark>break</mark>',
        ],
      ])('positive terms mark inside the tag: %j', async (q, body, expected) => {
        await seedPage('Formatting notes', body);
        expect(await snippetFor(q)).toBe(expected);
      });

      it('marks inside the tag for the plainto fallback of a query with more than 8 hyphens', async () => {
        const q = 'a-b-c-d-e-f-g-h-i-j br line';
        expect(chooseLexicalParser(q)).toBe('plainto_tsquery');
        const body = 'Use <br> for a line break';
        // The compound is in the title; the body supplies both br and line.
        await seedPage('a-b-c-d-e-f-g-h-i-j', body);
        const reference = await devSnippet(body, q);
        expect(collapseOntoReference(parseFragment(await snippetFor(q)), reference)).toEqual({
          stretches: ['<br>'],
          outsideMarks: reference.marks,
          insideMarks: ['br'],
        });
      });

      it.each([
        ['a negation', 'line -zzz', 'Use <line> for a line break', 'Use &lt;line&gt; for a <mark>line</mark> break'],
        [
          'a phrase',
          '"line break"',
          'Use <line> for a line break',
          'Use &lt;line&gt; for a <mark>line</mark> <mark>break</mark>',
        ],
      ])('%s restores the tag without a mark', async (_shape, q, body, expected) => {
        await seedPage('Formatting notes', body);
        expect(await snippetFor(q)).toBe(expected);
      });

      it('a compound word restores the tag without a mark', async () => {
        const body = 'Use <my-widget> for my-widget things';
        await seedPage('Formatting notes', body);
        const reference = await devSnippet(body, 'my-widget');
        expect(reference.marks.length).toBeGreaterThan(0);
        expect(collapseOntoReference(parseFragment(await snippetFor('my-widget')), reference)).toEqual({
          stretches: ['<my-widget>'],
          outsideMarks: reference.marks,
          insideMarks: [],
        });
      });
    });

    describe('T5 what restoration executes, counted at run time', () => {
      const COUNTS = 'snippet_restoration_counts';
      /** A wrapper with the built-in's signature and volatility that reports its call and the bytes of its first text argument. */
      const wrapper = (name: string, args: string, returns: string, body: string): string =>
        `CREATE OR REPLACE FUNCTION ${COUNTS}.${name}(${args}) RETURNS ${returns} LANGUAGE plpgsql IMMUTABLE AS $f$ BEGIN ${body} END $f$;`;
      const WRAPPERS = `CREATE SCHEMA IF NOT EXISTS ${COUNTS};
        ${wrapper('translate', 'text, text, text', 'text', `RAISE NOTICE 'call translate %', octet_length($1); RETURN pg_catalog.translate($1, $2, $3);`)}
        ${wrapper('strpos', 'text, text', 'integer', `RAISE NOTICE 'call strpos %', octet_length($1); RETURN pg_catalog.strpos($1, $2);`)}
        ${wrapper('replace', 'text, text, text', 'text', `RAISE NOTICE 'call replace %', octet_length($1); RETURN pg_catalog.replace($1, $2, $3);`)}
        ${wrapper('substr', 'text, integer', 'text', `RAISE NOTICE 'call substr %', octet_length($1); RETURN pg_catalog.substr($1, $2);`)}
        ${wrapper('substr', 'text, integer, integer', 'text', `RAISE NOTICE 'call substr %', octet_length($1); RETURN pg_catalog.substr($1, $2, $3);`)}
        ${wrapper('"left"', 'text, integer', 'text', `RAISE NOTICE 'call left %', octet_length($1); RETURN pg_catalog."left"($1, $2);`)}
        ${wrapper('char_length', 'text', 'integer', `RAISE NOTICE 'call char_length %', octet_length($1); RETURN pg_catalog.char_length($1);`)}
        ${wrapper('ts_headline', 'regconfig, text, tsquery, text', 'text', `RAISE NOTICE 'call ts_headline_% %', CASE WHEN $4 LIKE 'HighlightAll%' THEN 'tag' ELSE 'fence' END, octet_length($2); RETURN pg_catalog.ts_headline($1, $2, $3, $4);`)}
        CREATE OR REPLACE FUNCTION ${COUNTS}.ts_parse(parser_oid oid, document text, OUT tokid integer, OUT token text)
          RETURNS SETOF record LANGUAGE plpgsql IMMUTABLE AS $f$
          BEGIN RAISE NOTICE 'call ts_parse %', octet_length(document); RETURN QUERY SELECT * FROM pg_catalog.ts_parse(parser_oid, document); END $f$;`;

      it('runs nothing before the size gate, the fence once per body within the cap, the parse once per body past the fence', async () => {
        const words = (count: number): string => Array.from({ length: count }, (_, index) => `w${index}`).join(' ');
        const pages: Record<string, string> = {
          // A typo-tolerant title row: the title is similar to the query, not equal.
          'countcaze fuzzy': 'a fuzzy <br> row',
          // 360,000 bytes, title-only hit: a headline of 90,000 units (review R2-2).
          'countcase long headline': '<br>'.repeat(90_000),
          'countcase oversize': `countword <br> start ${words(12_000)}`,
          'countcase at the cap': `countword <br> start ${'word '.repeat(14_000)}`.slice(0, 65_536),
          'countcase headline cap': '<br>'.repeat(5_000),
          'countcase no lt': `countword plain start ${words(100)}`,
          'countcase selector': `countword <br> with \u0001 inside ${words(20)}`,
          'countcase changed': `countword <br> one ${words(20)}`,
          'countcase small': 'countword <br> start and a few more words to fill the passage',
          'countcase two tags': 'countword <i> second <b> body with two tags in its opening words here',
        };
        const ids: Record<string, number> = {};
        for (const [title, body] of Object.entries(pages)) ids[title] = await seedPage(title, body);
        expect(Buffer.byteLength(pages['countcase oversize']!)).toBeGreaterThan(65_536);
        expect(Buffer.byteLength(pages['countcase at the cap']!)).toBe(65_536);

        const rows = await keywordRows('countcase');
        expect(rows).toHaveLength(10);
        const row = (title: string): KeywordRow => rows.find((candidate) => candidate.id === ids[title])!;
        expect(row('countcaze fuzzy').fuzzy).toBe(true);
        expect(row('countcase long headline').headline).toHaveLength(90_000);
        expect(row('countcase headline cap').headline).toHaveLength(5_000);
        expect(row('countcase selector').headline_alternate).not.toBeNull();
        // Edited after the keyword statement answered: its headline is no longer the first one.
        await query("UPDATE pages SET body_text = replace(body_text, ' one ', ' two ') WHERE id = $1", [ids['countcase changed']]);

        const calls: Record<string, { count: number; largest: number; sum: number }> = {};
        await query(WRAPPERS);
        try {
          // Connections of this pool resolve the eight functions to the wrappers.
          const counting = await ownPool(1, `-c search_path=${COUNTS},pg_catalog,public`);
          counting.on('connect', (client) => {
            client.on('notice', (notice) => {
              const call = /^call (\w+) (\d+)$/.exec(notice.message ?? '');
              if (!call) return;
              const entry = (calls[call[1]!] ??= { count: 0, largest: 0, sum: 0 });
              entry.count++;
              entry.largest = Math.max(entry.largest, Number(call[2]));
              entry.sum += Number(call[2]);
            });
          });
          // The warm-up connection predates the listener: replace it.
          const warm = await counting.connect();
          warm.release(true);
          await counting.query('SELECT 1');
          for (const name of Object.keys(calls)) delete calls[name];

          const observed = observedPool(counting);
          const restored = await restoreKeywordSnippets(rows, contextFor('countcase'), observed.pool);

          // Not sent at all: the typo-tolerant row, both long headlines, the body with a selector character.
          const sent = observed.wire.find((entry) => entry.event === 'sent' && isRestorationStatement(entry.text))!;
          expect(sent.values![3]).toEqual(
            rows
              .map((candidate) => candidate.id)
              .filter((id) =>
                ['countcase oversize', 'countcase at the cap', 'countcase no lt', 'countcase changed', 'countcase small', 'countcase two tags']
                  .map((title) => ids[title])
                  .includes(id),
              ),
          );
          expect([...restored.keys()].sort()).toEqual(
            [ids['countcase at the cap'], ids['countcase small'], ids['countcase two tags']].sort(),
          );
          expect(restored.get(ids['countcase two tags']!)).toBe(
            'countword &lt;i&gt; second &lt;b&gt; body with two tags in its opening words here',
          );

          // No function receives more than the cap, whatever the bodies hold.
          expect(Object.keys(calls).sort()).toEqual(
            ['char_length', 'left', 'replace', 'strpos', 'substr', 'translate', 'ts_headline_fence', 'ts_headline_tag', 'ts_parse'],
          );
          for (const [name, entry] of Object.entries(calls)) expect(entry.largest, name).toBeLessThanOrEqual(65_536);
          // The fence: once per body that passes the gate (at the cap, changed, small, two tags).
          expect(calls.ts_headline_fence).toMatchObject({ count: 4, largest: 65_536 });
          // The parse: once per body that passes the fence; the changed body has a fence call and no parse.
          expect(calls.ts_parse).toMatchObject({ count: 3, largest: 65_536 });
          expect(calls.ts_parse!.sum).toBe(
            65_536 + Buffer.byteLength(pages['countcase small']!) + Buffer.byteLength(pages['countcase two tags']!),
          );
          expect(calls.ts_headline_fence!.sum).toBeLessThanOrEqual(20 * 65_536);
          // One tag headline per restored tag: 1 + 1 + 2.
          expect(calls.ts_headline_tag).toMatchObject({ count: 4, largest: 4 });
        } finally {
          await query(`DROP SCHEMA IF EXISTS ${COUNTS} CASCADE`);
        }
      }, 60_000);

      it('sends BEGIN READ ONLY, the limits, the statement and ROLLBACK after the mandatory answer, one at a time on one connection', async () => {
        await seedPage('Formatting notes', 'Use <br> for a line break');
        const order: string[] = [];
        const nameOf = (text: string): string =>
          isKeywordStatement(text) ? 'keyword'
            : isFacetStatement(text) ? 'facets'
              : isRestorationStatement(text) ? 'restoration'
                : text === RESTORATION_LIMITS_SQL ? 'limits'
                  : text;
        hooks.onQuery = async (text, _values, run) => {
          if (!isKeywordStatement(text) && !isFacetStatement(text)) return run();
          try {
            return await run();
          } finally {
            order.push(`answered ${nameOf(text)}`);
          }
        };
        let observed: ObservedPool | undefined;
        hooks.wrapPool = (pool) => {
          observed ??= observedPool(pool as pg.Pool, {
            intercept: async (text, run) => {
              order.push(`sent ${nameOf(text)}`);
              try {
                return await run();
              } finally {
                order.push(`answered ${nameOf(text)}`);
              }
            },
          });
          return observed.pool;
        };

        const body = await search('line', '');
        hooks.wrapPool = null;
        hooks.onQuery = null;

        expect(body.items[0]!.snippet).toBe('Use &lt;br&gt; for a <mark>line</mark> break');
        expect(order.slice(0, 2).sort()).toEqual(['answered facets', 'answered keyword']);
        expect(order.slice(2)).toEqual([
          'sent BEGIN READ ONLY', 'answered BEGIN READ ONLY',
          'sent limits', 'answered limits',
          'sent restoration', 'answered restoration',
          'sent ROLLBACK', 'answered ROLLBACK',
        ]);
        const texts = sentTexts(observed!.wire);
        expect(texts).toEqual([
          RESTORATION_BEGIN_SQL,
          RESTORATION_LIMITS_SQL,
          restorationStatementSql(lang, chooseLexicalParser('line')),
          RESTORATION_END_SQL,
        ]);
        expect(observed!.checkouts).toHaveLength(1);
        expect(new Set(observed!.wire.map((entry) => entry.client)).size).toBe(1);
        // Never a commit, a session-level setting or a reset.
        for (const text of texts) {
          expect(text).not.toMatch(/\bCOMMIT\b|\bRESET\b|^\s*SET\b|set_config\([^)]*,\s*false\s*\)/i);
        }
      });

      it('takes no connection and sends nothing when no row is preselected', async () => {
        await seedPage('Snippet Escaping Handbook', 'Example: <script>alert("x")</script> is blocked');
        let observed: ObservedPool | undefined;
        hooks.wrapPool = (pool) => {
          observed ??= observedPool(pool as pg.Pool);
          return observed.pool;
        };
        // A typo-tolerant title row only, then no row at all.
        const fuzzy = await search('Snippet Escapng Handbok');
        const none = await search('zzzzqqq');
        hooks.wrapPool = null;
        expect(fuzzy.items).toHaveLength(1);
        expect(none.items).toHaveLength(0);
        expect(observed).toBeDefined();
        expect(observed!.checkouts).toEqual([]);
        expect(observed!.wire).toEqual([]);
      });
    });

    describe('T7 restoration is optional: failures inside it (service level)', () => {
      const Q = 'servicecase';
      const restoredHtml = (index: number): string => `Use &lt;br&gt; for a line break ${index}`;

      /** Three restorable title hits, and what must hold after every case. */
      async function serviceFixture() {
        const ids: number[] = [];
        for (let index = 0; index < 3; index++) ids.push(await seedPage(`${Q} ${index}`, `Use <br> for a line break ${index}`));
        const rows = await keywordRows(Q);
        expect(rows.map((row) => row.id)).toEqual(ids);
        const handedIn = structuredClone(rows);
        const afterwards = async (pool: pg.Pool): Promise<void> => {
          // The rows are the keyword statement's, the pool answers, nothing is left in a transaction.
          expect(rows).toEqual(handedIn);
          expect((await pool.query<{ one: number }>('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
          await expectNoOpenTransaction();
        };
        return { ids, rows, afterwards };
      }
      const allRestored = (ids: number[]): Array<[number, string]> => ids.map((id, index) => [id, restoredHtml(index)]);

      /** Wait until the backend `pid` is blocked on a lock. */
      async function untilWaitingForLock(pid: number): Promise<void> {
        await expect.poll(
          async () => (await query('SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = $2', [pid, 'Lock'])).rowCount,
          { timeout: 5_000, interval: 5 },
        ).toBe(1);
      }

      it('restores on a clean session, holding no lock on pages before the statement', async () => {
        const { ids, rows, afterwards } = await serviceFixture();
        const pool = await ownPool();
        let locksBefore: number | undefined;
        const observed = observedPool(pool, {
          intercept: async (text, run, client) => {
            if (isRestorationStatement(text)) {
              const held = await client.query<{ n: number }>(
                "SELECT count(*)::int AS n FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation' AND relation = 'pages'::regclass",
              );
              locksBefore = held.rows[0]!.n;
            }
            return run();
          },
        });
        const restored = await restoreKeywordSnippets(rows, contextFor(Q), observed.pool);
        expect([...restored]).toEqual(allRestored(ids));
        expect(locksBefore).toBe(0);
        expect(pool.totalCount).toBe(1);
        await afterwards(pool);
      });

      it('ends the statement at 300 ms when it has to wait for a lock, rolls back and returns the connection', async () => {
        const { rows, afterwards } = await serviceFixture();
        const pool = await ownPool();
        const holder = await ownClient();
        try {
          await holder.query('BEGIN');
          await holder.query(LOCK_PAGES);
          let limits: unknown;
          const observed = observedPool(pool, {
            intercept: async (text, run, client) => {
              if (isRestorationStatement(text)) limits = (await client.query(EFFECTIVE_LIMITS_SQL)).rows[0];
              return run();
            },
          });
          const restored = await withProductionClock(() => restoreKeywordSnippets(rows, contextFor(Q), observed.pool));
          await holder.query('ROLLBACK');

          expect(restored.size).toBe(0);
          expect(failureOf(observed.wire)).toBe('57014');
          expect(limits).toEqual({ statement: '300ms', lock: '0', idle: '400ms' });
          expect(observed.wire.at(-1)).toMatchObject({ event: 'answered', text: RESTORATION_END_SQL });
          expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
          await afterwards(pool);
        } finally {
          await holder.end();
        }
      });

      it('returns at the 400 ms deadline when an answer is withheld, and destroys the connection', async () => {
        const { rows, afterwards } = await serviceFixture();
        const pool = await ownPool();
        const restored = await atRestorationDeadline(pool, (observed) => restoreKeywordSnippets(rows, contextFor(Q), observed));
        expect(restored.size).toBe(0);
        await afterwards(pool);
      });

      it.each([
        ['its backend is terminated', undefined],
        ['transaction_timeout ends it (25P04)', '-c transaction_timeout=100'],
      ])('survives a session the server ends while the statement waits: %s', async (_case, options) => {
        const { rows, afterwards } = await serviceFixture();
        const pool = await ownPool(1, options);
        const holder = await ownClient();
        const watch = watchProcess();
        try {
          const observed = observedPool(pool, {
            intercept: async (text, run, client) => {
              if (!isRestorationStatement(text)) return run();
              const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
              await holder.query('BEGIN');
              await holder.query(LOCK_PAGES);
              const pending = run();
              pending.catch(() => undefined);
              if (!options) {
                await untilWaitingForLock(pid);
                await query('SELECT pg_terminate_backend($1)', [pid]);
              }
              return pending;
            },
          });
          const restored = await restoreKeywordSnippets(rows, contextFor(Q), observed.pool);
          await holder.query('ROLLBACK');
          // The connection's own `error` event follows the statement's rejection.
          await realDelay(50);

          expect(restored.size).toBe(0);
          expect(pool.totalCount).toBe(0);
          expect(watch.crashes).toEqual([]);
          await afterwards(pool);
        } finally {
          watch.stop();
          await holder.end();
        }
      });

      it('sends ROLLBACK and returns the connection when the statement is rejected', async () => {
        const { rows, afterwards } = await serviceFixture();
        const pool = await ownPool();
        const observed = observedPool(pool, {
          intercept: (text, run) => (isRestorationStatement(text) ? Promise.reject(new Error('refused by the test')) : run()),
        });
        const restored = await restoreKeywordSnippets(rows, contextFor(Q), observed.pool);

        expect(restored.size).toBe(0);
        expect(observed.wire.map((entry) => `${entry.event} ${isRestorationStatement(entry.text) ? 'R' : entry.text === RESTORATION_LIMITS_SQL ? 'limits' : entry.text}`)).toEqual([
          'sent BEGIN READ ONLY', 'answered BEGIN READ ONLY',
          'sent limits', 'answered limits',
          'sent R', 'failed R',
          'sent ROLLBACK', 'answered ROLLBACK',
        ]);
        expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
        await afterwards(pool);
      });

      it('destroys the connection when the answer to ROLLBACK does not arrive', async () => {
        const { rows, afterwards } = await serviceFixture();
        const pool = await ownPool();
        const before = await sessionLimits(pool);
        const observed = observedPool(pool, {
          intercept: async (text, run) => {
            const answer = await run();
            if (text === RESTORATION_END_SQL) throw new Error('answer lost by the test');
            return answer;
          },
        });
        await restoreKeywordSnippets(rows, contextFor(Q), observed.pool);

        // Never idle again: the pool holds no connection, and the next borrower gets another backend.
        expect([pool.totalCount, pool.idleCount]).toEqual([0, 0]);
        expect((await sessionLimits(pool)).pid).not.toBe(before.pid);
        await afterwards(pool);
      });

      it('restores the other rows when the renderer fails for one', async () => {
        const { ids, rows, afterwards } = await serviceFixture();
        const pool = await ownPool();
        vi.mocked(restoredKeywordHeadlineHtml).mockImplementationOnce(() => {
          throw new Error('renderer failure for one row');
        });
        const restored = await restoreKeywordSnippets(rows, contextFor(Q), pool);
        expect([...restored]).toEqual(allRestored(ids).slice(1));
        await afterwards(pool);
      });

      it('issues nothing while a request waits for the pool, or when no connection is idle', async () => {
        const { rows, afterwards } = await serviceFixture();
        const pool = await ownPool();
        const observed = observedPool(pool);

        const blocker = await pool.connect();
        const waiter = pool.query('SELECT 1');
        expect(pool.waitingCount).toBe(1);
        expect((await restoreKeywordSnippets(rows, contextFor(Q), observed.pool)).size).toBe(0);
        expect(pool.waitingCount).toBe(1);
        blocker.release();
        await waiter;

        const busy = await pool.connect();
        expect([pool.idleCount, pool.waitingCount]).toEqual([0, 0]);
        expect((await restoreKeywordSnippets(rows, contextFor(Q), observed.pool)).size).toBe(0);
        expect(pool.waitingCount).toBe(0);
        busy.release();

        expect(observed.checkouts).toEqual([]);
        expect(observed.wire).toEqual([]);
        await afterwards(pool);
      });

      describe('limits, and what the connection carries afterwards (reviews R3-3, R5-1)', () => {
        interface LimitsCase {
          name: string;
          /** Connection options of the pool: the session defaults. */
          options?: string;
          /** Database-level settings; absent from the process environment. */
          database?: Record<string, string>;
          /** Session-level `SET`s on the pooled connection. */
          sets?: string[];
          /** statement / lock / idle-in-transaction timeout of the session, value and source. */
          session: string;
          /** The three timeouts inside restoration's transaction. */
          inside: { statement: string; lock: string; idle: string };
        }
        const cases: LimitsCase[] = [
          {
            name: 'nothing configured (all disabled)',
            session: '0 (default) / 0 (default) / 0 (default)',
            inside: { statement: '300ms', lock: '0', idle: '400ms' },
          },
          {
            name: 'a database setting of 200 ms and a lock timeout of 12 ms',
            database: { statement_timeout: '200ms', lock_timeout: '12ms' },
            session: '200 (database) / 12 (database) / 0 (default)',
            inside: { statement: '200ms', lock: '12ms', idle: '400ms' },
          },
          {
            name: 'a connection option of 2 s and a lock timeout of 1 s',
            options: '-c statement_timeout=2000 -c lock_timeout=1000',
            session: '2000 (client) / 1000 (client) / 0 (default)',
            inside: { statement: '300ms', lock: '1s', idle: '400ms' },
          },
          {
            name: 'a session SET of 200 ms over a disabled default (review R5-1)',
            sets: ["SET statement_timeout = '200ms'"],
            session: '200 (session) / 0 (default) / 0 (default)',
            inside: { statement: '200ms', lock: '0', idle: '400ms' },
          },
          {
            name: 'a session SET of 2 s over a connection option of 100 ms, idle-in-transaction SET to 50 ms',
            options: '-c statement_timeout=100',
            sets: ["SET statement_timeout = '2s'", "SET idle_in_transaction_session_timeout = '50ms'"],
            session: '2000 (session) / 0 (default) / 50 (session)',
            inside: { statement: '300ms', lock: '0', idle: '50ms' },
          },
          {
            name: 'a session SET 0 over a database default of 45 ms',
            database: { statement_timeout: '45ms' },
            sets: ['SET statement_timeout = 0'],
            session: '0 (session) / 0 (default) / 0 (default)',
            inside: { statement: '300ms', lock: '0', idle: '400ms' },
          },
          {
            name: 'exactly at the caps',
            options: '-c statement_timeout=300 -c idle_in_transaction_session_timeout=400',
            session: '300 (client) / 0 (default) / 400 (client)',
            inside: { statement: '300ms', lock: '0', idle: '400ms' },
          },
          {
            name: 'one above the caps',
            options: '-c statement_timeout=301 -c idle_in_transaction_session_timeout=401',
            session: '301 (client) / 0 (default) / 401 (client)',
            inside: { statement: '300ms', lock: '0', idle: '400ms' },
          },
          {
            name: 'one below the caps',
            options: '-c statement_timeout=299 -c idle_in_transaction_session_timeout=399',
            session: '299 (client) / 0 (default) / 399 (client)',
            inside: { statement: '299ms', lock: '0', idle: '399ms' },
          },
        ];

        it.each(cases)('applies the production limits locally: $name', async ({ options, database, sets, session, inside }) => {
          const ids: number[] = [];
          for (let index = 0; index < 3; index++) ids.push(await seedPage(`${Q} ${index}`, `Use <br> for a line break ${index}`));
          // Read before any limit applies: a keyword search on a busy machine can outlast the short ones (#2232).
          const rows = await keywordRows(Q);
          expect(rows.map((row) => row.id)).toEqual(ids);
          const scenario = async (): Promise<void> => {
            const pool = await ownPool(1, options);
            for (const set of sets ?? []) await pool.query(set);
            const before = await sessionLimits(pool);
            expect(before.limits).toBe(session);
            let seen: unknown;
            const observed = observedPool(pool, {
              intercept: async (text, run, client) => {
                if (isRestorationStatement(text)) seen = (await client.query(EFFECTIVE_LIMITS_SQL)).rows[0];
                return run();
              },
            });
            const restored = await withProductionClock(() => restoreKeywordSnippets(rows, contextFor(Q), observed.pool));
            expect(observed.wire.find((event) => event.text === RESTORATION_LIMITS_SQL)?.values).toEqual([300, 400]);
            expect(seen).toEqual(inside);
            // The same connection, back in the pool: value and source as before.
            expect(await sessionLimits(pool)).toEqual(before);
            expect(observed.wire.at(-1)).toMatchObject({ event: 'answered', text: 'ROLLBACK' });
            // Only a witnessed server cancellation may preclude the positive
            // result here. The independent cases below always require it.
            if (failureOf(observed.wire) === '57014') expect(restored.size).toBe(0);
            else expect([...restored]).toEqual(allRestored(ids));
          };
          if (database) await withDatabaseSettings(database, scenario);
          else await scenario();
        });

        // Fresh sessions, not overrides on the short-lived sessions above.
        // Exercise both sides of each functional cap as well as the exact
        // boundary, with no dependence on a subsecond positive result.
        it.each([
          ['disabled', '', []],
          ['longer client setting', '-c statement_timeout=20000 -c lock_timeout=1000', []],
          ['session overrides client', '-c statement_timeout=5000', ['SET statement_timeout = 20000', 'SET idle_in_transaction_session_timeout = 5000']],
          ['disabled over a default', '-c statement_timeout=5000', ['SET statement_timeout = 0']],
          ['at caps', '-c statement_timeout=10000 -c idle_in_transaction_session_timeout=15000', []],
          ['above caps', '-c statement_timeout=10001 -c idle_in_transaction_session_timeout=15001', []],
          ['below caps', '-c statement_timeout=9999 -c idle_in_transaction_session_timeout=14999', []],
        ] as const)('restores all snippets in order: %s', async (_case, options, sets) => {
          const { ids, rows, afterwards } = await serviceFixture();
          const pool = await ownPool(1, options);
          for (const set of sets) await pool.query(set);
          const before = await sessionLimits(pool);
          const restored = await restoreKeywordSnippets(rows, contextFor(Q), pool);
          expect([...restored]).toEqual(allRestored(ids));
          expect(await sessionLimits(pool)).toEqual(before);
          await afterwards(pool);
        });

        it('gives the next borrower the 45 ms the session carried; a session-level lower-and-RESET does not (review R5-1)', async () => {
          const { ids, rows } = await serviceFixture();
          const sleep = 'SELECT pg_sleep(0.08)';

          const pool = await ownPool();
          await pool.query("SET statement_timeout = '45ms'");
          const observed = observedPool(pool);
          const restored = await withProductionClock(() => restoreKeywordSnippets(rows, contextFor(Q), observed.pool));
          if (failureOf(observed.wire) === '57014') expect(restored.size).toBe(0);
          else expect([...restored]).toEqual(allRestored(ids));
          await expect(pool.query(sleep)).rejects.toMatchObject({ code: '57014' });

          // Negative control, never product code: design r5's form on the same kind of session.
          const control = await ownPool();
          await control.query("SET statement_timeout = '45ms'");
          const client = await control.connect();
          try {
            await client.query(
              `SELECT set_config('statement_timeout', LEAST(GREATEST((extract(epoch FROM current_setting('statement_timeout')::interval) * 1000)::bigint, 1), $1::bigint)::text, false)`,
              [RESTORE_STATEMENT_TIMEOUT_MS],
            );
            await client.query(restorationStatementSql(lang, chooseLexicalParser(Q)), [
              Q, [], userId, rows.map((row) => row.id), rows.map((row) => row.headline),
            ]).catch((error: unknown) => {
              // RESET loses the policy even if the short session limit fired.
              if (sqlState(error) !== '57014') throw error;
            });
            await client.query('RESET statement_timeout');
          } finally {
            client.release();
          }
          // RESET restored the session default, not the 45 ms: the connection came back weaker.
          expect((await sessionLimits(control)).limits).toBe('0 (default) / 0 (default) / 0 (default)');
          await expect(control.query(sleep)).resolves.toBeDefined();
        });

        it.each([
          ['57014', ["SET statement_timeout = '2s'", "SET lock_timeout = '1s'"]],
          ['55P03', ["SET statement_timeout = '2s'", "SET lock_timeout = '12ms'"]],
        ])('returns the connection with its own limits after the statement failed with %s', async (code, sets) => {
          const { rows, afterwards } = await serviceFixture();
          const pool = await ownPool();
          for (const set of sets) await pool.query(set);
          const before = await sessionLimits(pool);
          const holder = await ownClient();
          try {
            await holder.query('BEGIN');
            await holder.query(LOCK_PAGES);
            const observed = observedPool(pool);
            const restored = await withProductionClock(() => restoreKeywordSnippets(rows, contextFor(Q), observed.pool));
            await holder.query('ROLLBACK');
            expect(restored.size).toBe(0);
            expect(failureOf(observed.wire)).toBe(code);
            expect(observed.wire.at(-1)).toMatchObject({ event: 'answered', text: 'ROLLBACK' });
            expect(await sessionLimits(pool)).toEqual(before);
            await afterwards(pool);
          } finally {
            await holder.end();
          }
        });

        it('returns the connection with its own limits after the statement was refused with 53400 (review R2-3)', async () => {
          await seedPage(`${Q} policy`, `<b> ${'a '.repeat(32_760)}`);
          const pool = await ownPool(1, '-c work_mem=1MB -c temp_file_limit=0');
          await pool.query("SET statement_timeout = '2s'");
          const pid = (await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
          const before = (await pool.query(EFFECTIVE_LIMITS_SQL)).rows[0];
          expect(before).toEqual({ statement: '2s', lock: '0', idle: '0' });
          const rows = await keywordRows(Q, { runner: pool });
          expect(rows).toHaveLength(1);
          const observed = observedPool(pool);

          const restored = await restoreKeywordSnippets(rows, contextFor(Q), observed.pool);

          expect(restored.size).toBe(0);
          expect(failureOf(observed.wire)).toBe('53400');
          expect(observed.wire.at(-1)).toMatchObject({ event: 'answered', text: RESTORATION_END_SQL });
          expect((await pool.query(EFFECTIVE_LIMITS_SQL)).rows[0]).toEqual(before);
          expect((await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid).toBe(pid);
          await expectNoOpenTransaction();
        });
      });
    });

    /** One Confluence page in space SPC that `caller` reads through the way named by `kind`. */
    async function accessFixture(kind: 'direct' | 'group' | 'admin', inheritPerms = true) {
      await query("INSERT INTO spaces (space_key, space_name) VALUES ('SPC', 'Space')");
      const caller = await insertUser(`access-${kind}`, kind === 'admin' ? 'admin' : 'user');
      const roleId = await readerRole();
      if (kind === 'direct') await grantSpace('SPC', 'user', caller, roleId);
      if (kind === 'group') {
        const group = await query<{ id: number }>("INSERT INTO groups (name) VALUES ('restoration-group') RETURNING id");
        await query('INSERT INTO group_memberships (group_id, user_id) VALUES ($1, $2)', [group.rows[0]!.id, caller]);
        await grantSpace('SPC', 'group', String(group.rows[0]!.id), roleId);
      }
      const pageId = await seedConfluencePage('accesscase', 'Use <br> for a line break', 'SPC', inheritPerms);
      if (!inheritPerms) {
        await query(
          `INSERT INTO access_control_entries (resource_type, resource_id, principal_type, principal_id, permission)
           VALUES ('page', $1, 'user', $2, 'read')`,
          [pageId, caller],
        );
      }
      return { caller, pageId, roleId };
    }
    const ACCESS_Q = 'line';
    const ACCESS_RESTORED = 'Use &lt;br&gt; for a <mark>line</mark> break';
    const REVOKE_SPACE = "DELETE FROM space_role_assignments WHERE space_key = 'SPC'";

    describe('T7 a checkout that is not idle on the server (review R6-1)', () => {
      const FRESH = '0 (default) / 0 (default) / 0 (default)';
      /** The reviewer's checkout: a read-only repeatable-read transaction whose snapshot exists, with a transaction-local timeout. */
      const snapshotLeak = async (client: pg.PoolClient): Promise<void> => {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await client.query('SELECT count(*) FROM pages');
        // Even the deliberately unsafe positive controls below must fit the
        // leaked transaction's own limit: restoration never raises it.
        await client.query("SET LOCAL statement_timeout = '5s'");
      };
      const toHr = "UPDATE pages SET body_text = 'Use <hr> for a line break'";

      interface Schedule {
        /** What the previous user of the connection left on it, awaited before the release. */
        leak?: (client: pg.PoolClient) => Promise<void>;
        /** A statement the previous user sent and did not await before the release. */
        outstanding?: string;
        /** Committed by another connection after the leak, before the keyword statement. */
        change?: string;
        /** Members of the checked-out client replaced as restoration sees it. */
        client?: Record<string, unknown>;
        form: 'restoration' | 'without the idle test';
      }

      interface Outcome {
        restored: Map<number, string>;
        /** SQLSTATEs of the notices the connection received (negative controls only). */
        notices: Array<string | undefined>;
        rows: KeywordRow[];
        handedIn: KeywordRow[];
        pool: pg.Pool;
        /** The leaked session, before anything was left on it. */
        before: { pid: number; limits: string };
        wire: WireEvent[];
      }

      /**
       * Restoration has a pool of ONE connection. The keyword rows are captured
       * on another connection after the change, bound with the space list read
       * before it.
       */
      async function run(schedule: Schedule): Promise<Outcome> {
        const { caller } = await accessFixture('direct');
        const spaces = await resolvedSpaces(caller);
        expect(spaces).toEqual(['SPC']);
        const pool = await ownPool();
        const leaked = await pool.connect();
        const before = await sessionLimits(leaked);
        await schedule.leak?.(leaked);
        leaked.release();
        if (schedule.change) await query(schedule.change);
        const rows = await keywordRows(ACCESS_Q, { spaces, caller });
        expect(rows).toHaveLength(1);
        const handedIn = structuredClone(rows);
        if (schedule.outstanding) {
          // Released while its previous user's statement is on the wire; restoration follows in the same tick.
          const again = await pool.connect();
          again.query(schedule.outstanding).catch(() => undefined);
          again.release();
        }
        if (schedule.form === 'without the idle test') {
          const control = await restoreWithoutIdleTest(pool, rows, ACCESS_Q, caller);
          return { ...control, rows, pool, before, wire: [], handedIn };
        }
        const observed = observedPool(pool, { client: schedule.client });
        const restored = await restoreKeywordSnippets(rows, contextFor(ACCESS_Q, caller), observed.pool);
        return { restored, notices: [], rows, pool, before, wire: observed.wire, handedIn };
      }

      /** Declined: nothing sent, nothing restored, the client destroyed and its session gone, the next borrower on a fresh one. */
      async function expectDeclined(outcome: Outcome): Promise<void> {
        expect(outcome.wire).toEqual([]);
        expect(outcome.restored.size).toBe(0);
        expect(outcome.rows).toEqual(outcome.handedIn);
        expect(devHtml(outcome.rows[0]!)).toBe('Use   for a <mark>line</mark> break');
        expect(outcome.pool.totalCount).toBe(0);
        await expect.poll(
          async () => (await query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [outcome.before.pid])).rowCount,
          { timeout: 5_000 },
        ).toBe(0);
        const next = await sessionLimits(outcome.pool);
        expect(next.pid).not.toBe(outcome.before.pid);
        expect(next.limits).toBe(FRESH);
        await expectNoOpenTransaction();
      }

      it('controls on a clean session: restored with the grant, not restored without it', async () => {
        const granted = await run({ form: 'restoration' });
        expect([...granted.restored.values()]).toEqual([ACCESS_RESTORED]);
        expect(sentTexts(granted.wire)).toHaveLength(4);
        expect((await sessionLimits(granted.pool)).pid).toBe(granted.before.pid);

        await truncateAllTables();
        const revoked = await run({ change: REVOKE_SPACE, form: 'restoration' });
        expect(revoked.restored.size).toBe(0);
        expect(sentTexts(revoked.wire)).toHaveLength(4);
        expectRestorationAnswered(revoked.wire);
      });

      it.each<[string, Omit<Schedule, 'form'>]>([
        ['(a) an open snapshot older than a removed grant', { leak: snapshotLeak, change: REVOKE_SPACE }],
        ['(b) an open snapshot older than a changed body', { leak: snapshotLeak, change: toHr }],
        ['(d) a bare BEGIN', { leak: async (client) => { await client.query('BEGIN'); } }],
        [
          '(e) an aborted transaction',
          { leak: async (client) => { await client.query('BEGIN'); await client.query('SELECT 1/0').catch(() => undefined); } },
        ],
        ['(f) a BEGIN sent and not awaited before the release', { outstanding: 'BEGIN' }],
        ['(g) a client without getTransactionStatus', { client: { getTransactionStatus: undefined } }],
      ])('declines and destroys the client: %s', async (_case, schedule) => {
        const watch = watchProcess();
        try {
          await expectDeclined(await run({ ...schedule, form: 'restoration' }));
          await realDelay(20);
          expect(watch.crashes).toEqual([]);
        } finally {
          watch.stop();
        }
      });

      it('declines and destroys the client: (c) an open transaction with an uncommitted write, which is not committed', async () => {
        const outcome = await run({
          leak: async (client) => {
            await client.query('BEGIN');
            await client.query("INSERT INTO spaces (space_key, space_name) VALUES ('LEAKED', 'uncommitted')");
          },
          form: 'restoration',
        });
        await expectDeclined(outcome);
        expect((await query("SELECT 1 FROM spaces WHERE space_key = 'LEAKED'")).rowCount).toBe(0);
      });

      it('negative control (a): without the idle test a caller whose grant was removed is shown the tag', async () => {
        const outcome = await run({ leak: snapshotLeak, change: REVOKE_SPACE, form: 'without the idle test' });
        expect([...outcome.restored.values()]).toEqual([ACCESS_RESTORED]);
      });

      it('negative control (b): without the idle test a page that holds <hr> is shown with <br>', async () => {
        const outcome = await run({ leak: snapshotLeak, change: toHr, form: 'without the idle test' });
        expect([...outcome.restored.values()]).toEqual([ACCESS_RESTORED]);
        expect((await query<{ body_text: string }>('SELECT body_text FROM pages')).rows).toEqual([
          { body_text: 'Use <hr> for a line break' },
        ]);
      });

      it('negative control (f): without the idle test the four statements run inside the outstanding transaction', async () => {
        const outcome = await run({ outstanding: 'BEGIN', form: 'without the idle test' });
        expect([...outcome.restored.values()]).toEqual([ACCESS_RESTORED]);
        // "there is already a transaction in progress"
        expect(outcome.notices).toContain('25001');
      });

      it('gives the next borrower the database policy after a leaked transaction that had disabled it', async () => {
        // The fixture and the keyword search run under this limit too, so it must outlast them on a busy machine (#2232).
        await withDatabaseSettings({ statement_timeout: '5s' }, async () => {
          const outcome = await run({
            leak: async (client) => {
              await client.query('BEGIN');
              await client.query('SET LOCAL statement_timeout = 0');
            },
            form: 'restoration',
          });
          expect(outcome.wire).toEqual([]);
          expect(outcome.restored.size).toBe(0);
          expect(outcome.pool.totalCount).toBe(0);
          const next = await sessionLimits(outcome.pool);
          expect(next.pid).not.toBe(outcome.before.pid);
          expect(next.limits).toBe('5000 (database) / 0 (default) / 0 (default)');
          await expect(outcome.pool.query('SELECT pg_sleep(20)')).rejects.toMatchObject({ code: '57014' });
        });
      });
    });

    describe('T8 the fence and access (service level)', () => {
      const tail = Array.from({ length: 30 }, (_, index) => `w${index}`).join(' ');

      it('restores only where the headline of the page as read is still the first headline', async () => {
        const other = await insertUser('fence-owner');
        const names = ['untouched', 'tag', 'far', 'word', 'earlier', 'trashed', 'hidden'] as const;
        const ids = {} as Record<(typeof names)[number], number>;
        for (const name of names) ids[name] = await seedPage(`fencecase ${name}`, `alpha <br> bravo ${name} ${tail}`);
        const rows = await keywordRows('alpha');
        expect(rows).toHaveLength(7);
        const handedIn = structuredClone(rows);
        const row = (name: (typeof names)[number]): KeywordRow => rows.find((candidate) => candidate.id === ids[name])!;
        for (const name of names) {
          expect(devHtml(row(name)).startsWith(`<mark>alpha</mark>   bravo ${name} w0 w1 `), name).toBe(true);
        }

        // Committed after the keyword statement answered.
        // Inside the passage, headline identical:
        await query("UPDATE pages SET body_text = replace(body_text, '<br>', '<hr>') WHERE id = $1", [ids.tag]);
        // Outside the passage:
        await query("UPDATE pages SET body_text = body_text || ' <i> appended far after the passage' WHERE id = $1", [ids.far]);
        // A word of the passage:
        await query("UPDATE pages SET body_text = replace(body_text, 'bravo', 'charlie') WHERE id = $1", [ids.word]);
        // The query word inserted before the passage; the old passage text still occurs, once, further down:
        await query("UPDATE pages SET body_text = 'alpha first <b> ' || $2 || ' and later ' || body_text WHERE id = $1", [ids.earlier, tail]);
        await query('UPDATE pages SET deleted_at = NOW() WHERE id = $1', [ids.trashed]);
        await query("UPDATE pages SET visibility = 'private', created_by_user_id = $2 WHERE id = $1", [ids.hidden, other]);
        const earlier = (await query<{ body_text: string }>('SELECT body_text FROM pages WHERE id = $1', [ids.earlier])).rows[0]!.body_text;
        expect(earlier.split('alpha <br> bravo earlier w0 w1')).toHaveLength(2);

        const restored = await restoreKeywordSnippets(rows, contextFor('alpha'));

        expect(rows).toEqual(handedIn);
        const shown = (name: (typeof names)[number], tag: string): string =>
          devHtml(row(name)).replace('<mark>alpha</mark>   bravo', `<mark>alpha</mark> ${tag} bravo`);
        expect(Object.fromEntries(names.map((name) => [name, restored.get(ids[name]) ?? null]))).toEqual({
          untouched: shown('untouched', '&lt;br&gt;'),
          // The accepted reading: a change that leaves the headline identical is shown with the current tag text.
          tag: shown('tag', '&lt;hr&gt;'),
          far: shown('far', '&lt;br&gt;'),
          // Every change of the headline, and a page trashed or hidden, keeps the first snippet.
          word: null,
          earlier: null,
          trashed: null,
          hidden: null,
        });
      });

      it('is a statement about the headline, not that the page would be found again (review R5-6)', async () => {
        const id = await seedPage('titleonlyword report', `alpha <br> bravo ${tail}`);
        const rows = await keywordRows('titleonlyword');
        expect(rows).toHaveLength(1);
        expect(rows[0]!.fuzzy).toBe(false);

        // The only hit was the title: after this the page no longer matches the query.
        await query("UPDATE pages SET title = 'unrelated', body_text = replace(body_text, '<br>', '<hr>') WHERE id = $1", [id]);
        const restored = await restoreKeywordSnippets(rows, contextFor('titleonlyword'));

        // An allowed split-snapshot result: restored with the current tag under the first statement's title.
        expect(restored.get(id)).toBe(devHtml(rows[0]!).replace('alpha   bravo', 'alpha &lt;hr&gt; bravo'));
        expect(rows[0]!.title).toBe('titleonlyword report');
        const now = await query<{ same_headline: boolean }>(
          `SELECT ts_headline('${lang}', body_text, ${chooseLexicalParser('titleonlyword')}('${lang}', $2), ${HEADLINE_OPTIONS_SQL}) = $3 AS same_headline
             FROM pages WHERE id = $1`,
          [id, 'titleonlyword', rows[0]!.headline],
        );
        expect(now.rows).toEqual([{ same_headline: true }]);
        const afterwards = await search('titleonlyword');
        expect([afterwards.total, afterwards.items]).toEqual([0, []]);
      });

      it('sends only the candidate\'s own space key for the access check, whatever the caller holds', async () => {
        const { caller, roleId } = await accessFixture('direct');
        await query("INSERT INTO spaces (space_key, space_name) SELECT 'OTHER' || g, 'x' FROM generate_series(1, 512) g");
        await query(
          "INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id) SELECT 'OTHER' || g, 'user', $1, $2 FROM generate_series(1, 512) g",
          [caller, roleId],
        );
        const spaces = await resolvedSpaces(caller);
        expect(spaces).toHaveLength(513);
        const rows = await keywordRows(ACCESS_Q, { spaces, caller });
        const observed = observedPool(await ownPool());

        const restored = await restoreKeywordSnippets(rows, contextFor(ACCESS_Q, caller), observed.pool);

        expect([...restored.values()]).toEqual([ACCESS_RESTORED]);
        const sent = observed.wire.filter((entry) => entry.event === 'sent');
        expect(sent.map((entry) => entry.text)).toEqual([
          RESTORATION_BEGIN_SQL,
          RESTORATION_LIMITS_SQL,
          restorationStatementSql(lang, chooseLexicalParser(ACCESS_Q)),
          RESTORATION_END_SQL,
        ]);
        expect(sent[2]!.values).toEqual([ACCESS_Q, ['SPC'], caller, [rows[0]!.id], [rows[0]!.headline]]);
      });

      it.each<[string, 'direct' | 'group' | 'admin', boolean, (caller: string) => [string, unknown[]]]>([
        ["the caller's direct assignment is deleted", 'direct', true, () => [REVOKE_SPACE, []]],
        ['the group membership is deleted', 'group', true, () => ['DELETE FROM group_memberships', []]],
        ["the group's assignment is deleted", 'group', true, () => [REVOKE_SPACE, []]],
        [
          'an administrator without an assignment is demoted',
          'admin',
          true,
          (caller) => ["UPDATE users SET role = 'user' WHERE id = $1", [caller]],
        ],
        ['the account is deactivated', 'direct', true, (caller) => ['UPDATE users SET deactivated_at = NOW() WHERE id = $1', [caller]]],
        [
          "the caller's page ACE of a restricted page is deleted",
          'direct',
          false,
          () => ["DELETE FROM access_control_entries WHERE resource_type = 'page'", []],
        ],
      ])('keeps the first snippet once %s, without any change to the page', async (_case, kind, inheritPerms, change) => {
        const { caller, pageId } = await accessFixture(kind, inheritPerms);
        const spaces = await resolvedSpaces(caller);
        const rows = await keywordRows(ACCESS_Q, { spaces, caller });
        expect(rows.map((row) => row.id)).toEqual([pageId]);
        const revision = async (): Promise<string> =>
          (await query<{ revision: string }>('SELECT content_revision::text AS revision FROM pages WHERE id = $1', [pageId])).rows[0]!.revision;
        const before = await revision();

        // Control, nothing changed: restored.
        expect([...(await restoreKeywordSnippets(rows, contextFor(ACCESS_Q, caller))).values()]).toEqual([ACCESS_RESTORED]);

        const [text, values] = change(caller);
        expect((await query(text, values)).rowCount).toBe(1);
        const observed = observedPool(getPool());
        const restored = await restoreKeywordSnippets(rows, contextFor(ACCESS_Q, caller), observed.pool);
        expectRestorationAnswered(observed.wire);

        expect(restored.size).toBe(0);
        expect(devHtml(rows[0]!)).toBe('Use   for a <mark>line</mark> break');
        // The list the keyword statement was run with still names the space, and the page is untouched.
        expect(spaces).toContain('SPC');
        expect(await revision()).toBe(before);
      });

      it('through the route: a grant removed while the cached list still names the space keeps the dev snippet', async () => {
        await query("INSERT INTO spaces (space_key, space_name) VALUES ('SPC', 'Space')");
        await grantSpace('SPC', 'user', userId, await readerRole());
        const pageId = await seedConfluencePage('accesscase', 'Use <br> for a line break', 'SPC');
        hooks.spaces = await resolvedSpaces(userId);
        expect(hooks.spaces).toEqual(['SPC']);

        const granted = await search(ACCESS_Q);
        expect(granted.items.map((item) => [item.id, item.snippet])).toEqual([[pageId, ACCESS_RESTORED]]);

        await query(REVOKE_SPACE);
        const observed = observedPool(getPool());
        hooks.wrapPool = () => observed.pool;
        const revoked = await search(ACCESS_Q);
        expectRestorationAnswered(observed.wire);
        // The row is returned as on dev (the list is the cached one); its snippet is the dev snippet.
        expect(withoutSnippets(revoked)).toEqual(withoutSnippets(granted));
        expect(revoked.items[0]!.snippet).toBe('Use   for a <mark>line</mark> break');
      });
    });
  },
);
