/**
 * #2111 — how `GET /api/search` (keyword mode) uses the snippet restoration:
 * one awaited call once rows, facets and total are in hand, whose fragments
 * replace the snippets of full-text rows only. The restoration itself is
 * mocked here; its behaviour is proven against real PostgreSQL in
 * `search-snippet-restoration.integration.test.ts`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { restoreKeywordSnippets } from '../../core/services/search-snippet-restoration.js';
import type * as RagService from '../../domains/llm/services/rag-service.js';
import { searchRoutes } from './search.js';

vi.mock('../../core/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../core/services/rbac-service.js', () => ({
  getUserAccessibleSpaces: vi.fn().mockResolvedValue(['DEV']),
  getUserAccessibleSpacesMemoized: vi.fn().mockResolvedValue(['DEV']),
  filterAccessiblePages: vi.fn(async (_user: unknown, ids: number[]) => new Set(ids)),
}));
vi.mock('../../core/services/search-snippet-restoration.js', () => ({
  restoreKeywordSnippets: vi.fn(),
}));
vi.mock('../../domains/llm/services/rag-service.js', async () => {
  const actual = await vi.importActual<typeof RagService>('../../domains/llm/services/rag-service.js');
  return {
    vectorSearch: vi.fn(),
    hybridSearch: vi.fn(),
    recordSearchAnalytics: vi.fn().mockResolvedValue(undefined),
    trackSearchAnalytics: vi.fn(),
    getEmbeddingCoverage: vi.fn(),
    deriveDegradedReason: actual.deriveDegradedReason,
    DEGRADED_COVERAGE_THRESHOLD: actual.DEGRADED_COVERAGE_THRESHOLD,
  };
});

/** What happened, in order: each statement when it is answered, the restoration when it is called. */
const events: string[] = [];
const mockQuery = vi.fn();
vi.mock('../../core/db/postgres.js', () => ({
  query: (sql: string, params?: unknown[]) => mockQuery(sql, params),
  getPool: vi.fn().mockReturnValue({}),
  runMigrations: vi.fn(),
  closePool: vi.fn(),
}));

const S = '\u0001';
const E = '\u0002';

const fullTextRow = (id: number, headline: string) => ({
  id,
  confluence_id: `page-${id}`,
  source: 'confluence',
  title: `Page ${id}`,
  space_key: 'DEV',
  author: null,
  last_modified_at: null,
  labels: [],
  rank: 1 / id,
  fuzzy: false,
  fuzzy_text: null,
  headline,
  headline_alternate: null,
  total_count: '3',
});
const fuzzyRow = (id: number, text: string) => ({
  ...fullTextRow(id, ''),
  fuzzy: true,
  fuzzy_text: text,
  headline: null,
});

const KEYWORD_ROWS = [
  fullTextRow(1, `Use   for a ${S}line${E} break`),
  fullTextRow(2, `Another   ${S}line${E}`),
  fuzzyRow(3, 'A <b> fuzzy title row'),
];
const FACET_ROWS = [{ facet: 'space', value: 'DEV', count: '3' }];

/** One turn of the event loop: whatever was started before it has had the chance to run. */
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('GET /api/search keyword mode and the snippet restoration (#2111)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(sensible);
    app.decorate('authenticate', async (request: { userId: string }) => {
      request.userId = 'test-user-id';
    });
    await app.register(searchRoutes, { prefix: '/api' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    events.length = 0;
    vi.mocked(restoreKeywordSnippets).mockReset();
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('AS facet')) {
        // The facets answer after the keyword rows.
        await nextTurn();
        events.push('facets');
        return { rows: FACET_ROWS };
      }
      if (sql.includes('ts_rank')) {
        const [limit, offset] = (params ?? []).slice(-2) as [number, number];
        if (offset > 0) {
          events.push('keyword');
          return { rows: [] };
        }
        if (limit === 1) {
          await nextTurn();
          events.push('count');
          return { rows: KEYWORD_ROWS.slice(0, 1) };
        }
        events.push('keyword');
        return { rows: KEYWORD_ROWS };
      }
      return { rows: [] };
    });
  });

  it('awaits the restoration once, after the keyword rows and the facets, and maps its fragments', async () => {
    vi.mocked(restoreKeywordSnippets).mockImplementation(async () => {
      events.push('restoration');
      await nextTurn();
      // A fragment for the fuzzy row must never be used: that row has no headline.
      return new Map([
        [1, 'Use &lt;br&gt; for a <mark>line</mark> break'],
        [3, 'never shown'],
      ]);
    });

    const response = await app.inject({ method: 'GET', url: '/api/search?q=line&mode=keyword' });

    expect(response.statusCode, response.body).toBe(200);
    expect(events).toEqual(['keyword', 'facets', 'restoration']);
    expect(vi.mocked(restoreKeywordSnippets).mock.calls).toEqual([
      [KEYWORD_ROWS, { ftsLang: 'simple', parser: 'websearch_to_tsquery', q: 'line', userId: 'test-user-id' }],
    ]);
    const body = response.json<{ items: Array<{ id: number; snippet: string }>; total: number; facets: unknown }>();
    expect(body.items.map((item) => [item.id, item.snippet])).toEqual([
      [1, 'Use &lt;br&gt; for a <mark>line</mark> break'],
      [2, 'Another   <mark>line</mark>'],
      [3, 'A &lt;b&gt; fuzzy title row'],
    ]);
    expect(body.total).toBe(3);
    expect(body.facets).toEqual({ spaces: [{ value: 'DEV', count: 3 }], authors: [], tags: [] });
  });

  it('starts the restoration only after the count re-read of a page past the last', async () => {
    vi.mocked(restoreKeywordSnippets).mockImplementation(async () => {
      events.push('restoration');
      return new Map();
    });

    const response = await app.inject({ method: 'GET', url: '/api/search?q=line&mode=keyword&page=9' });

    expect(response.statusCode, response.body).toBe(200);
    expect(events).toEqual(['keyword', 'facets', 'count', 'restoration']);
    expect(vi.mocked(restoreKeywordSnippets).mock.calls[0]![0]).toEqual([]);
    expect(response.json<{ items: unknown[]; total: number }>()).toMatchObject({ items: [], total: 3 });
  });

  it('returns the mandatory answer with the dev snippets when the restoration returns none', async () => {
    vi.mocked(restoreKeywordSnippets).mockResolvedValue(new Map());
    const declined = await app.inject({ method: 'GET', url: '/api/search?q=line&mode=keyword' });
    expect(declined.statusCode, declined.body).toBe(200);
    expect(declined.json<{ items: Array<{ snippet: string }> }>().items.map((item) => item.snippet)).toEqual([
      'Use   for a <mark>line</mark> break',
      'Another   <mark>line</mark>',
      'A &lt;b&gt; fuzzy title row',
    ]);

    // Every field but the restored snippet is the same answer.
    vi.mocked(restoreKeywordSnippets).mockResolvedValue(new Map([[1, 'Use &lt;br&gt; for a <mark>line</mark> break']]));
    const restored = await app.inject({ method: 'GET', url: '/api/search?q=line&mode=keyword' });
    const withoutFirstSnippet = (body: { items: Array<{ snippet: string }> }) => ({
      ...body,
      items: body.items.map((item, index) => (index === 0 ? { ...item, snippet: null } : item)),
    });
    expect(withoutFirstSnippet(restored.json())).toEqual(withoutFirstSnippet(declined.json()));
  });

  it('does not start the restoration when the keyword statement or the facets fail', async () => {
    for (const failing of ['ts_rank', 'AS facet']) {
      vi.mocked(restoreKeywordSnippets).mockClear();
      mockQuery.mockImplementation(async (sql: string) => {
        if (sql.includes(failing)) throw Object.assign(new Error('refused'), { code: '55P03' });
        return { rows: sql.includes('ts_rank') ? KEYWORD_ROWS : [] };
      });
      const response = await app.inject({ method: 'GET', url: '/api/search?q=line&mode=keyword' });
      expect(response.statusCode).toBe(500);
      expect(restoreKeywordSnippets).not.toHaveBeenCalled();
    }
  });
});
