import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PageDateFilterSchema, SearchHybridQuerySchema, type AiPolicyFilter, type PageSource } from '@compendiq/contracts';
import { query } from '../../core/db/postgres.js';
// Use the request-scoped memoised wrapper so the search route and downstream
// rag-service calls resolve the readable-space set once per request. See
// ADR-022.
import { getUserAccessibleSpacesMemoized as getUserAccessibleSpaces } from '../../core/services/rbac-service.js';
import { getFtsLanguage } from '../../core/services/fts-language.js';
import { chooseLexicalParser } from '../../core/utils/lexical-query.js';
import { visiblePagesPredicate } from '../../core/services/page-visibility.js';
import { restoreKeywordSnippets } from '../../core/services/search-snippet-restoration.js';
import { toPageIcon } from '../../core/services/page-icon.js';
import { freezeSummary } from '../../core/services/page-baseline-service.js';
import {
  vectorSearch,
  hybridSearch,
  recordSearchAnalytics,
  trackSearchAnalytics,
  getEmbeddingCoverage,
  deriveDegradedReason,
  type DegradedReason,
  type EmbeddingCoverage,
  type RetrievalMeta,
} from '../../domains/llm/services/rag-service.js';
import { computeRetrievalConfidence } from '../../domains/llm/services/retrieval-confidence.js';
import { getRagFetchWidth, RAG_FETCH_WIDTH_MAX } from '../../core/services/admin-settings-service.js';
import { markdownToSnippetText } from '../../core/services/content-converter.js';
import {
  escapeSnippetHtml,
  HEADLINE_ALT_OPTIONS_SQL,
  HEADLINE_OPTIONS_SQL,
  headlineNeedsAlternateSql,
  keywordHeadlineHtml,
  SNIPPET_MAX_CODE_POINTS,
  takeCodePoints,
} from '../../core/utils/snippet-html.js';
import { resolveUsecase } from '../../domains/llm/services/llm-provider-resolver.js';
import { generateEmbedding } from '../../domains/llm/services/openai-compatible-client.js';
import { formatQueryForEmbedding } from '../../domains/llm/services/query-instruction.js';
import { CircuitBreakerOpenError } from '../../core/services/circuit-breaker.js';
import { toUserFacingEmbeddingError } from '../../domains/llm/services/embedding-error-message.js';

/**
 * Fuzzy title similarity threshold for `pg_trgm` — **deliberately fixed, not a
 * setting (#1285)**.
 *
 * 0.3 is `pg_trgm`'s own `pg_trgm.similarity_threshold` GUC default, and that
 * is the whole reason this number cannot simply become an `admin_settings`
 * knob. The fuzzy-title query below is sargable *because* it filters on the
 * `%` operator (`cp.title % $1`), which lets the planner use the GIN index
 * `idx_pages_title_trgm` instead of a Seq Scan (#928) — and `%` compares
 * against the GUC, not against this constant. So the retained
 * `similarity(...)` threshold predicate is exact only while the two agree.
 *
 * Making it configurable therefore means changing the GUC too, and the two
 * ways to do that both cost more than the knob is worth: `SET LOCAL` inside a
 * transaction turns a single pooled `query()` into a checked-out client per
 * search, and a session-level `SET` would leak the value to every other user
 * of that connection. Meanwhile the `similarity()` threshold alone, with the
 * `%` filter removed, silently returns the Seq Scan the index exists to avoid.
 *
 * If a deployment genuinely needs a different threshold, the honest lever is
 * PostgreSQL's own: `ALTER DATABASE ... SET pg_trgm.similarity_threshold`,
 * with this constant changed to match in the same release. Anything else makes
 * the sargability claim above false. Stated for operators in
 * `docs/ADMIN-GUIDE.md` (Retrieval) and on the Retrieval panel's Keyword index
 * help text.
 */
const TRGM_SIMILARITY_THRESHOLD = 0.3;

/**
 * Full search query schema — extends the shared SearchHybridQuerySchema from
 * contracts with keyword-mode specific filter/pagination fields.
 */
const SearchQuerySchema = SearchHybridQuerySchema.extend({
  author: z.string().optional(),
  dateFrom: PageDateFilterSchema.optional(),
  dateTo: PageDateFilterSchema.optional(),
  tags: z.string().optional(),
  sort: z.enum(['relevance', 'modified', 'title']).default('relevance'),
  page: z.coerce.number().int().positive().default(1),
  includeFacets: z.preprocess((val) => val === 'false' || val === '0' ? false : val === undefined ? undefined : true, z.boolean().default(true)),
});

const LogSearchSchema = z.object({
  query: z.string().min(1).max(500),
  resultCount: z.number().int().min(0),
});

const SuggestionsQuerySchema = z.object({
  q: z.string().min(1).max(200),
});

/**
 * Generate a query embedding for `mode=semantic`.
 *
 * Only that mode: `mode=hybrid` delegates to `hybridSearch`, which resolves the
 * provider and embeds the question itself. That split is why the #1114
 * instruction prefix has to be applied in both places — see the call below.
 *
 * Errors are handled separately by where they originate, because they carry
 * very different disclosure risk:
 *
 * - `resolveUsecase` is a DB lookup and can also throw app-authored text
 *   naming an internal provider UUID or the existence of an EE org policy
 *   (see llm-provider-resolver.ts). Its failures are always rethrown so
 *   app.ts's global handler answers a sanitized 500 — never shown to the
 *   caller.
 * - `generateEmbedding` actually calls the embedding provider. A
 *   `CircuitBreakerOpenError` there becomes a 503 with retry-shortly
 *   semantics (mirrors llm-ask.ts's hybridSearch handling). Any other
 *   failure is a genuine embedding-provider error, categorized through
 *   `toUserFacingEmbeddingError` into a fixed, non-sensitive message —
 *   never the raw `err.message`.
 * - A provider can also "succeed" with an empty (or missing) embeddings
 *   array. That is not an exception, so it does not hit the catch above,
 *   but returning `null` for it is indistinguishable from this function's
 *   own "already replied" sentinel — the caller would return having sent
 *   nothing, a 200 with an empty body. Treated as a failed embedding: a 502
 *   with a fixed constant message (there is no error object here, so
 *   nothing is interpolated and `toUserFacingEmbeddingError` does not apply).
 */
async function generateSearchEmbedding(
  request: FastifyRequest,
  q: string,
  modeName: string,
  reply: FastifyReply,
): Promise<number[] | null> {
  let resolved: Awaited<ReturnType<typeof resolveUsecase>>;
  try {
    resolved = await resolveUsecase('embedding');
  } catch (err) {
    request.log.error({ err }, `Failed to resolve embedding provider for ${modeName} search`);
    throw err;
  }

  try {
    // #1114: instruction-aware models (Qwen3) want a preamble on the QUERY and
    // nothing on the document. This route is the app's SECOND query-side
    // embedding call — `rag-service.ts`'s vector leg is the other, and it is
    // the one `mode=hybrid` reaches. `mode=semantic` embeds here instead, so it
    // needs the asymmetry applied independently or a user picking Semantic on
    // the Pages search bar silently gets the un-prefixed, lower-recall query.
    //
    // Keyed off the RESOLVED model exactly as the vector leg is, so it turns on
    // at a swap and off at a rollback with no separate setting; a no-op for
    // every model that is not instruction-aware, which is why it runs
    // unconditionally rather than behind a second flag that could drift.
    // `query-instruction.test.ts` enumerates both query sites and every
    // document site, and asserts on the CALL's arguments rather than on the
    // file, so neither half can be added or dropped unnoticed — and dropping
    // the wrapper here while leaving the import behind is red, not green.
    const embeddings = await generateEmbedding(
      resolved.config, resolved.model, formatQueryForEmbedding(resolved.model, q), { kind: 'non_article', purpose: 'user_query' },
    );
    const embedding = embeddings[0];
    // `!embedding` alone would miss a zero-length inner vector ([[]]) — an
    // empty array is truthy in JS — so check length explicitly too.
    if (!embedding || embedding.length === 0) {
      request.log.error({ modeName }, `Embedding provider returned no result for ${modeName} search`);
      reply.status(502).send({
        error: 'EmbeddingFailed',
        message: 'Embedding generation returned no result.',
        statusCode: 502,
      });
      return null;
    }
    return embedding;
  } catch (err) {
    if (err instanceof CircuitBreakerOpenError) {
      reply.status(503).send({
        error: 'LLM service temporarily unavailable',
        message: 'The AI service circuit breaker is open. Please try again later.',
        statusCode: 503,
      });
      return null;
    }
    request.log.error({ err }, `Embedding generation failed for ${modeName} search`);
    reply.status(502).send({
      error: 'EmbeddingFailed',
      message: toUserFacingEmbeddingError(err),
      statusCode: 502,
    });
    return null;
  }
}

/**
 * Read current source and lifecycle metadata, never infer it from retrieved
 * chunks. Semantic and hybrid modes reuse RAG retrieval, which is space-level
 * by design (ADR-022/ADR-023); this page-search surface authorizes each
 * returned row with the caller-bound list definition, so a restricted page
 * the caller may not read drops out here exactly as it does in keyword mode.
 */
async function getSearchPageMetadata(
  pageIds: number[],
  searchSpaces: string[],
  userId: string,
  aiPolicy?: AiPolicyFilter,
): Promise<Map<number, {
  source: PageSource;
  isFrozen: boolean;
  baselineId: string | null;
  frozenVersion: number | null;
}>> {
  if (pageIds.length === 0) return new Map();
  // #283: the Library AI-policy filter narrows the authorized set here for
  // the retrieval-backed modes, so the three modes agree on what the filter
  // means — an exact match on the stored policy. It is applied AFTER the
  // visibility predicate as a plain narrowing; it never widens access.
  const policyClause = aiPolicy ? 'AND cp.ai_policy = $4' : '';
  const { rows } = await query<{
    id: number;
    source: PageSource;
    baseline_id: string | null;
    frozen_version: number | null;
  }>(
    `SELECT cp.id, cp.source, cp.baseline_id, cp.frozen_version
       FROM pages cp
      WHERE cp.id = ANY($1::int[])
        AND ${visiblePagesPredicate(2, 3)}
        ${policyClause}`,
    aiPolicy ? [pageIds, searchSpaces, userId, aiPolicy] : [pageIds, searchSpaces, userId],
  );
  return new Map(rows.map((row) => [row.id, { source: row.source, ...freezeSummary(row) }]));
}

/**
 * Candidate pool, in pages, that semantic and hybrid page search retrieve
 * before authorization: `max(rag_fetch_width, 2 × limit)`, capped at
 * `RAG_FETCH_WIDTH_MAX`. Retrieval is space-level (ADR-022/ADR-023), so pages
 * the caller cannot read may rank inside the pool; the route authorizes the
 * whole pool and only then slices to `limit`. The pool always exceeds `limit`
 * by at least `limit` pages, so a response comes back short only when fewer
 * than `limit` readable pages rank inside the pool — i.e. when there are not
 * that many readable matches, or when more than `pool − limit` unreadable
 * pages rank above them.
 */
async function searchCandidatePool(limit: number): Promise<number> {
  return Math.min(Math.max(await getRagFetchWidth(), 2 * limit), RAG_FETCH_WIDTH_MAX);
}

export async function searchRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', fastify.authenticate);

  // GET /api/search — Enhanced full-text search with facets, plus semantic/hybrid mode support.
  fastify.get('/search', async (request, reply) => {
    const params = SearchQuerySchema.parse(request.query);
    const { q, mode, spaceKey, author, dateFrom, dateTo, tags, sort, page, limit, includeFacets, aiPolicy } = params;
    const userId = request.userId;

    const searchSpaces = await getUserAccessibleSpaces(userId);
    const ftsLang = await getFtsLanguage();

    // ── Embeddings availability check (only needed for semantic/hybrid) ──────
    // Coverage-aware since #1117 stage 2: the old boolean EXISTS probe flipped
    // healthy the moment ONE visible page had an embedding row, so a re-embed
    // in progress (or a 1%-embedded corpus) looked identical to full coverage.
    // `embeddingCoverage`/`degradedReason` stay null in keyword mode — the
    // signal is unmeasured there, not healthy. This one probe reading is also
    // handed to hybridSearch below so a hybrid request never counts twice.
    //
    // The wire fields describe CORPUS state measured before retrieval ran. A
    // provider failing mid-request degrades that request only — hybridSearch
    // records it on the analytics row and its span; the response's
    // `degradedReason` deliberately does not flip for it.
    let hasEmbeddings = true;
    let effectiveMode = mode;
    let warning: string | undefined;
    let embeddingCoverage: number | null = null;
    let degradedReason: DegradedReason | null = null;
    let cov: EmbeddingCoverage | null = null;

    if (mode !== 'keyword') {
      // Best-effort, matching hybridSearch's own probe handling: a probe
      // failure degrades the *signal* to "unmeasured" (null), never the
      // search — the requested mode keeps running optimistically.
      cov = await getEmbeddingCoverage(userId).catch((err) => {
        request.log.warn({ err }, 'Embedding-coverage probe failed');
        return null;
      });
      if (cov) {
        embeddingCoverage = cov.coverage;
        degradedReason = deriveDegradedReason(false, cov);
        if (cov.embeddedPages === 0) {
          hasEmbeddings = false;
          effectiveMode = 'keyword';
          warning = 'No embeddings found — falling back to keyword search. Embed your pages to enable semantic search.';
        } else if (degradedReason === 'partial_embeddings') {
          // Keep the mode running — half a vector index still beats none — but
          // say so. The frontend banner keys on `degradedReason`, not this text.
          // Floor with an epsilon (0.29*100 is 28.999… in binary floating
          // point) and never claim 0% — that is the sibling no-embeddings
          // state's copy. Mirrors the PagesPage banner exactly.
          const pct = Math.floor(cov.coverage * 100 + 1e-9);
          warning = `Semantic search is degraded — ${pct === 0 ? 'less than 1%' : `${pct}%`} of pages are embedded. Results may be incomplete until embedding completes.`;
        }
      }
    }

    // ── Semantic mode ─────────────────────────────────────────────────────────
    // #1115 P3 — no image leg here, structurally rather than by a flag: this
    // branch calls `vectorSearch` directly and never reaches `hybridSearch`,
    // so there is nothing to switch off. That is the right answer as well as
    // the accidental one — `mode=semantic` means "the text vector index",
    // and fusing a second, cross-modal ranking into it would make the mode
    // name a lie. `search.test.ts` pins the STRUCTURAL fact — this branch
    // must never reach `hybridSearch` — so any refactor that routes it there
    // turns that test red, whether or not it also passes `imageLeg: false`.
    // The test is a stop sign rather than a constraint on the destination:
    // a refactor that genuinely needs `hybridSearch` here has to pass
    // `imageLeg: false` AND re-point that test at the option instead.
    if (effectiveMode === 'semantic') {
      const questionEmbedding = await generateSearchEmbedding(request, q, 'semantic', reply);
      if (!questionEmbedding) return;

      // Fetch width decoupled from return width here too (#1103). Since
      // #1106 the vector leg is page-denominated — `limit` counts distinct
      // pages and vectorSearch over-fetches raw chunk rows internally, so
      // the chunks-vs-pages under-delivery this comment used to describe is
      // resolved at the source. Widening is order-preserving in this mode —
      // cosine ordering is a stable prefix, so a deeper fetch can only
      // append pages after the ones a narrower fetch found, never reorder
      // them. (Exact while ef_search is constant: ef now covers the RAW
      // fetch, 8x the stage limit, so the constant range is stage limits
      // <= `rag_ef_search`/8 — 12 at the default floor of 100. Since
      // #1285 that floor is an admin_settings knob, so the range moves with
      // it rather than with a restart. Beyond it, a raised ef explores
      // more of the HNSW graph and can genuinely surface a nearer neighbour
      // above previous results — an accuracy improvement, not the RRF
      // dilution the hybrid path guards against.) The stage is the page
      // search candidate pool (see `searchCandidatePool`), not `limit`.
      const candidatePool = await searchCandidatePool(limit);
      // #1351: the Space filter now actually narrows semantic results — see
      // the matching note on vectorSearch. Previously this call ignored
      // `spaceKey` entirely, so a user scoping semantic search to one space
      // silently got answers from the whole accessible corpus.
      // #282: a page-search surface is read by a PERSON — the article AI
      // policy does not filter authored text here (a `none` page's derived
      // image text still never surfaces). Declared explicitly, because the
      // default is the strictest AI reading.
      const vectorResults = await vectorSearch(userId, questionEmbedding, candidatePool, { spaceKey, aiPolicy: { purpose: 'human' } });

      // Deduplicate by pageId (take best chunk per page). The wider fetch is
      // ranking headroom, not a bigger response: authorize the WHOLE deduped
      // pool first, then honour the caller's return width, so pages the
      // caller cannot read do not consume their result slots.
      const seen = new Set<number>();
      const deduped = vectorResults.filter((r) => {
        if (seen.has(r.pageId)) return false;
        seen.add(r.pageId);
        return true;
      });

      const metadata = await getSearchPageMetadata(deduped.map((r) => r.pageId), searchSpaces, userId, aiPolicy);
      // Pages removed since retrieval, or not readable by this caller, have no
      // canonical result to return.
      const returned = deduped.filter((r) => metadata.has(r.pageId)).slice(0, limit);

      // The row describes what this caller received: the authorized, sliced
      // set, never the pre-authorization pool.
      const maxScore = returned.length > 0 ? Math.max(...returned.map((r) => r.score)) : null;
      trackSearchAnalytics(userId, q, returned.length, maxScore, 'semantic', {
        degradedReason,
        embeddingCoverage,
        // #1284 — this is the page-search surface, and the #1105 refuse gate
        // is never consulted here. The row is labelled so the Retrieval
        // panel's confidence readout can exclude it; `confidence` stays
        // absent because no basis was computed, and a 0 would read as a
        // measured verdict rather than as nothing.
        surface: 'search',
      });

      const items = returned.map((r) => ({
        id: r.pageId,
        confluenceId: r.confluenceId,
        ...metadata.get(r.pageId)!,
        title: r.pageTitle,
        spaceKey: r.spaceKey,
        author: null as string | null,
        lastModifiedAt: null as Date | null,
        labels: [] as string[],
        // `rank` is the ordering quantity in whatever unit this mode produced
        // (cosine for semantic, RRF fusion for hybrid). `similarity` is the
        // cosine — the only field with one meaning across modes, and the only
        // one safe to render — or null when no vector leg contributed. Its
        // range is [-1,1], not [0,1]; see `SearchResult.vectorScore` in
        // rag-service.ts (#1117).
        rank: r.score,
        // chunk_text is Markdown-shaped since #1265; flatten for display, cut
        // at 300 code points, then escape (#1964): `snippet` is an HTML-safe
        // fragment in every mode.
        snippet: escapeSnippetHtml(takeCodePoints(markdownToSnippetText(r.chunkText), SNIPPET_MAX_CODE_POINTS)),
        score: r.score,
        similarity: r.vectorScore,
      }));

      return {
        items,
        total: items.length,
        page: 1,
        limit,
        totalPages: 1,
        facets: { spaces: [], authors: [], tags: [] },
        mode: effectiveMode,
        hasEmbeddings,
        warning,
        embeddingCoverage,
        degradedReason,
      };
    }

    // ── Hybrid mode ───────────────────────────────────────────────────────────
    // Delegates to rag-service's hybridSearch which handles embedding generation,
    // parallel vector + keyword search, RRF fusion, and deduplication internally.
    if (effectiveMode === 'hybrid') {
      let deduped;
      // Ask for the page-search candidate pool rather than `limit`, then
      // authorize the pool before slicing below, so pages the caller cannot
      // read do not consume their result slots (bound: `searchCandidatePool`).
      // Beyond `rag_fetch_width` the legs widen with it; fusion keeps a stable
      // head (`fuseWithStableHead`), so the widening never reorders the head.
      const candidatePool = await searchCandidatePool(limit);
      // hybridSearch's own analytics row would describe the pre-authorization
      // pool, so it is suppressed and the route records the returned set.
      const retrieval: { meta: RetrievalMeta | null } = { meta: null };
      try {
        // Hand over this request's coverage reading (null = probe failed) so
        // hybridSearch skips its own probe — one COUNT per request, and the
        // wire and analytics describe the same measurement.
        // #1351: spaceKey narrows both legs — see HybridSearchOptions.spaceKey.
        deduped = await hybridSearch(userId, q, candidatePool, cov, {
          spaceKey,
          // #282: human-read surface — see the semantic branch's note.
          aiPolicy: { purpose: 'human' },
          surface: 'search',
          recordAnalytics: false,
          onRetrievalMeta: (meta) => {
            retrieval.meta = meta;
          },
        });
      } catch (err) {
        if (err instanceof CircuitBreakerOpenError) {
          reply.status(503).send({
            error: 'LLM service temporarily unavailable',
            message: 'The AI service circuit breaker is open. Please try again later.',
            statusCode: 503,
          });
          return;
        }
        // hybridSearch (rag-service.ts) swallows its own embedding failures
        // internally and rethrows only CircuitBreakerOpenError, so anything
        // reaching here is predominantly a DATABASE error (keywordSearch,
        // the ACL post-filter, etc. — see the #1223 AI review call-graph
        // analysis). Never format err.message into the client-visible body:
        // log it server-side and let app.ts's global handler answer a
        // sanitized 500.
        request.log.error({ err }, 'Hybrid search failed');
        throw err;
      }

      const metadata = await getSearchPageMetadata(deduped.map((r) => r.pageId), searchSpaces, userId, aiPolicy);
      const returned = deduped.filter((r) => metadata.has(r.pageId)).slice(0, limit);

      // Same row hybridSearch would write — max fused score (pinned NEW rows
      // excluded), final search type, health caveat and the #1284
      // confidence — but over the set this caller received. This surface
      // never requests the rerank stage, so there is no rerank score. The
      // verdict is real, yet the surface never GATES on it, so the row is
      // labelled 'search' and the Retrieval readout leaves it out.
      const meta = retrieval.meta;
      const scoreRows = returned.filter(
        (r) => r.pinned === undefined || r.vectorScore !== null || r.keywordRank !== null,
      );
      const maxScore = scoreRows.length > 0 ? Math.max(...scoreRows.map((r) => r.score)) : null;
      const confidence = computeRetrievalConfidence(
        returned,
        meta ? meta.healthCaveat : degradedReason ?? (cov === null ? 'coverage_unknown' : null),
      );
      trackSearchAnalytics(userId, q, returned.length, maxScore, meta?.searchType ?? 'hybrid', {
        degradedReason: meta ? meta.degradedReason : degradedReason,
        embeddingCoverage: meta ? meta.embeddingCoverage : embeddingCoverage,
        confidence: confidence.score,
        confidenceBasis: confidence.basis,
        surface: 'search',
      });

      const items = returned.map((r) => ({
        id: r.pageId,
        confluenceId: r.confluenceId,
        ...metadata.get(r.pageId)!,
        title: r.pageTitle,
        spaceKey: r.spaceKey,
        author: null as string | null,
        lastModifiedAt: null as Date | null,
        labels: [] as string[],
        // Same three-field contract as the semantic branch above: `rank` orders,
        // `similarity` is the renderable cosine or null (#1117).
        rank: r.score,
        // Flatten, cut, then escape — same `snippet` contract as the semantic
        // branch above (#1964).
        snippet: escapeSnippetHtml(takeCodePoints(markdownToSnippetText(r.chunkText), SNIPPET_MAX_CODE_POINTS)),
        score: r.score,
        similarity: r.vectorScore,
      }));

      return {
        items,
        total: items.length,
        page: 1,
        limit,
        totalPages: 1,
        facets: { spaces: [], authors: [], tags: [] },
        mode: effectiveMode,
        hasEmbeddings,
        warning,
        embeddingCoverage,
        degradedReason,
      };
    }

    // ── Keyword mode (default) ────────────────────────────────────────────────
    const offset = (page - 1) * limit;
    const conditions: string[] = [];
    // $1 = search query, $2 = accessible space keys, $3 = userId for standalone access
    // $1 carries the RAW q for every path — the tsquery match, ts_rank,
    // ts_headline and the pg_trgm title query alike. #1110 does not rewrite
    // the query; it chooses which parser reads it, so there is no
    // sanitised-vs-raw asymmetry left to keep in step.
    const parser = chooseLexicalParser(q);
    const values: unknown[] = [q, searchSpaces, userId];
    let paramIndex = 4;

    // Base full-text search condition
    conditions.push(
      `cp.tsv @@ ${parser}('${ftsLang}', $1)`,
    );

    // Access control: RBAC-based space access for confluence pages; standalone pages
    // require shared visibility or ownership by the current user
    conditions.push(visiblePagesPredicate(2, 3));

    // Exclude soft-deleted pages
    conditions.push('cp.deleted_at IS NULL');

    // Optional filters — built ONCE and bound to BOTH keyword legs, the
    // full-text leg and the fuzzy-title leg of the one keyword statement
    // (#1740, #1741). Each predicate takes the next `$n` after the shared
    // $1..$3 and appends its value to `values`, the head of that statement's
    // parameters, so a fuzzy-title hit satisfies every active filter exactly
    // as a full-text hit does.
    const filters: string[] = [];
    if (spaceKey) {
      filters.push(`cp.space_key = $${paramIndex}`);
      values.push(spaceKey);
      paramIndex++;
    }

    if (author) {
      filters.push(`cp.author = $${paramIndex}`);
      values.push(author);
      paramIndex++;
    }

    if (dateFrom) {
      filters.push(`cp.last_modified_at >= $${paramIndex}`);
      values.push(dateFrom);
      paramIndex++;
    }

    if (dateTo) {
      filters.push(`cp.last_modified_at <= $${paramIndex}`);
      values.push(dateTo);
      paramIndex++;
    }

    if (tags) {
      const tagArray = tags.split(',').map((t) => t.trim()).filter(Boolean);
      if (tagArray.length > 0) {
        filters.push(`cp.labels @> $${paramIndex}::text[]`);
        values.push(tagArray);
        paramIndex++;
      }
    }

    // #283 Library AI-policy filter on the lexical path. An exact match on
    // the stored policy, ANDed like every other filter. Deliberately absent
    // from the base conditions: an UNFILTERED lexical search still finds a
    // `none`/`local_only` page the caller may read — the policy restricts AI
    // use, not reading or finding.
    if (aiPolicy) {
      filters.push(`cp.ai_policy = $${paramIndex}`);
      values.push(aiPolicy);
      paramIndex++;
    }

    const whereClause = [...conditions, ...filters].join(' AND ');

    // No JOIN needed — access control is handled via WHERE clause with RBAC space keys

    // Determine sort order: ONE order over the deduplicated union of both legs
    // (#1741), ending in the page id so consecutive LIMIT/OFFSET pages never
    // share or skip a row. `modified` and `title` interleave the legs.
    // `relevance` keeps their precedence, because ts_rank and trigram
    // similarity are not comparable scales: full-text hits by ts_rank first
    // (`fuzzy` FALSE sorts before TRUE), then fuzzy-only title hits by
    // similarity.
    let orderClause: string;
    switch (sort) {
      case 'modified':
        orderClause = 'hits.last_modified_at DESC NULLS LAST, hits.id';
        break;
      case 'title':
        orderClause = 'hits.title, hits.id';
        break;
      case 'relevance':
      default:
        orderClause = 'hits.fuzzy, hits.rank DESC, hits.id';
        break;
    }

    // One keyword statement (#1741): Path A (full text) and Path B (fuzzy
    // title via pg_trgm) are unioned first, and Path B drops every page Path A
    // already holds. Only the union is ordered, offset and limited, so a page
    // never exceeds `limit` and a page id lands on exactly one page.
    // COUNT(*) OVER() counts the deduplicated union, which saves a separate
    // count query. The legs carry only the keys the order needs; the page's
    // rows then join back to `pages` for their display columns and snippet, so
    // no body is buffered for the whole union and ts_headline runs for at most
    // `limit` rows however deep the page. Runs in parallel with the facets.
    const thresholdParamIndex = paramIndex;
    const limitParamIndex = paramIndex + 1;
    const offsetParamIndex = paramIndex + 2;

    const runKeywordQuery = (pageLimit: number, pageOffset: number) => query<{
      id: number;
      confluence_id: string;
      source: PageSource;
      baseline_id: string | null;
      frozen_version: number | null;
      title: string;
      space_key: string;
      author: string | null;
      last_modified_at: Date | null;
      labels: string[];
      rank: number;
      fuzzy: boolean;
      fuzzy_text: string | null;
      headline: string | null;
      headline_alternate: string | null;
      total_count: string;
      icon_kind: string | null;
      icon_value: string | null;
      icon_color: string | null;
      icon_filled: boolean | null;
    }>(
      `WITH fts AS (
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
           AND similarity(cp.title, $1) > $${thresholdParamIndex}
           AND cp.title IS NOT NULL
           AND ${visiblePagesPredicate(2, 3)}
           AND cp.deleted_at IS NULL
           ${filters.map((filter) => `AND ${filter}`).join(' ')}
           AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = cp.id)
       ),
       paged AS (
         SELECT hits.*, COUNT(*) OVER() AS total_count
         FROM (SELECT * FROM fts UNION ALL SELECT * FROM trgm) hits
         ORDER BY ${orderClause}
         LIMIT $${limitParamIndex} OFFSET $${offsetParamIndex}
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
              hits.total_count
       FROM paged hits
       JOIN pages cp ON cp.id = hits.id
       ORDER BY ${orderClause}`,
      [...values, TRGM_SIMILARITY_THRESHOLD, pageLimit, pageOffset],
    );
    const dataQueryPromise = runKeywordQuery(limit, offset);

    // Facet aggregation — opt-in via includeFacets (default: true).
    // Skipping facets avoids 3 UNION ALL subqueries when the caller doesn't need them.
    // #283: facets describe the FILTERED set when an AI-policy filter is
    // active, so a count never promises rows the list below will not show.
    const facetPolicyClause = aiPolicy ? 'AND cp.ai_policy = $4' : '';
    const facetQueryPromise = includeFacets
      ? query<{ facet: string; value: string; count: string }>(
          `SELECT 'space' AS facet, cp.space_key AS value, COUNT(*)::TEXT AS count
           FROM pages cp
           WHERE cp.tsv @@ ${parser}('${ftsLang}', $1)
             AND ${visiblePagesPredicate(2, 3)}
             AND cp.deleted_at IS NULL
             AND cp.space_key IS NOT NULL
             ${facetPolicyClause}
           GROUP BY cp.space_key
           UNION ALL
           SELECT 'author' AS facet, cp.author AS value, COUNT(*)::TEXT AS count
           FROM pages cp
           WHERE cp.tsv @@ ${parser}('${ftsLang}', $1)
             AND ${visiblePagesPredicate(2, 3)}
             AND cp.deleted_at IS NULL
             AND cp.author IS NOT NULL
             ${facetPolicyClause}
           GROUP BY cp.author
           UNION ALL
           SELECT 'tag' AS facet, tag AS value, COUNT(*)::TEXT AS count
           FROM pages cp
           CROSS JOIN unnest(cp.labels) AS tag
           WHERE cp.tsv @@ ${parser}('${ftsLang}', $1)
             AND ${visiblePagesPredicate(2, 3)}
             AND cp.deleted_at IS NULL
             ${facetPolicyClause}
           GROUP BY tag`,
          aiPolicy ? [q, searchSpaces, userId, aiPolicy] : [q, searchSpaces, userId],
        )
      : Promise.resolve({ rows: [] as Array<{ facet: string; value: string; count: string }> });

    // Execute both queries in parallel
    const [dataResult, facetResult] = await Promise.all([
      dataQueryPromise,
      facetQueryPromise,
    ]);

    // `total` is the size of the deduplicated union: COUNT(*) OVER() carries it
    // on every returned row. A page past the last returns no row to carry it,
    // so it re-reads the count from the union's first row and stays empty.
    let totalRow = dataResult.rows[0];
    if (!totalRow && offset > 0) {
      totalRow = (await runKeywordQuery(1, 0)).rows[0];
    }
    const total = totalRow ? parseInt(totalRow.total_count, 10) : 0;
    const totalPages = Math.ceil(total / limit);

    // #2111: optional work, started only now that rows, facets and total are
    // in hand. It never rejects and can only replace a snippet by its restored
    // form (tag-shaped text of the passage shown as text); a row it leaves out
    // keeps PostgreSQL's snippet. Nothing may be added to the statements above
    // for it, and nothing put around them.
    const restoredSnippets = await restoreKeywordSnippets(dataResult.rows, { ftsLang, parser, q, userId });

    // Every row maps to one item: the statement already deduplicated and paged
    // the union, and each page row reads author, lastModifiedAt and labels from
    // `pages` whichever leg found it.
    const items = dataResult.rows.map((row) => ({
      id: row.id,
      confluenceId: row.confluence_id,
      source: row.source,
      ...freezeSummary(row),
      title: row.title,
      spaceKey: row.space_key,
      author: row.author,
      lastModifiedAt: row.last_modified_at,
      labels: row.labels,
      rank: row.rank,
      // The row kind decides which projection is read: a fuzzy row never
      // reaches the headline decoder.
      snippet: row.fuzzy
        ? escapeSnippetHtml(row.fuzzy_text ?? '')
        : restoredSnippets.get(row.id) ?? keywordHeadlineHtml(row.headline ?? '', row.headline_alternate),
      icon: toPageIcon(row.icon_kind, row.icon_value, row.icon_color, row.icon_filled),
    }));

    const maxScore = items.length > 0 ? Math.max(...items.map((r) => r.rank)) : null;
    // A semantic/hybrid request downgraded here for zero coverage is the WORST
    // degradation state — during a re-embed window every hybrid search lands
    // on this line. Carry the measured signal onto the row (both fields are
    // null for a genuine keyword-mode request, whose probe never ran) or the
    // outage records as healthy user-chosen keyword searches.
    recordSearchAnalytics(userId, q, items.length, maxScore, 'keyword', {
      degradedReason,
      embeddingCoverage,
      // #1284 — page search, no confidence basis computed. See the semantic
      // writer above.
      surface: 'search',
    }).catch(() => {});

    // Parse facets from result
    const facets: Record<string, Array<{ value: string; count: number }>> = {
      spaces: [],
      authors: [],
      tags: [],
    };

    for (const row of facetResult.rows) {
      const entry = { value: row.value, count: parseInt(row.count, 10) };
      switch (row.facet) {
        case 'space':
          facets.spaces!.push(entry);
          break;
        case 'author':
          facets.authors!.push(entry);
          break;
        case 'tag':
          facets.tags!.push(entry);
          break;
      }
    }

    return {
      items,
      total,
      page,
      limit,
      totalPages,
      facets,
      mode: effectiveMode,
      hasEmbeddings,
      warning,
      embeddingCoverage,
      degradedReason,
    };
  });

  // POST /api/search/log — Log a search query for content gap detection
  fastify.post('/search/log', async (request) => {
    const body = LogSearchSchema.parse(request.body);

    await query(
      // #1284 — `surface` is a literal here for the same reason `search_type`
      // is: this endpoint files exactly one kind of row.
      `INSERT INTO search_analytics (user_id, query, result_count, search_type, surface)
       VALUES ($1, $2, $3, 'faceted', 'search')`,
      [request.userId, body.query, body.resultCount],
    );

    return { success: true };
  });

  // GET /api/search/suggestions — Autocomplete from popular recent queries
  fastify.get('/search/suggestions', async (request) => {
    const { q } = SuggestionsQuerySchema.parse(request.query);

    // Escape LIKE metacharacters (%, _, \) to prevent pattern injection
    const escapedQ = q.replace(/[%_\\]/g, '\\$&');

    const result = await query<{
      query_text: string;
      frequency: string;
    }>(
      `SELECT LOWER(TRIM(query)) AS query_text, COUNT(*) AS frequency
       FROM search_analytics
       WHERE user_id = $2
         AND LOWER(TRIM(query)) LIKE LOWER($1) || '%' ESCAPE '\\'
       GROUP BY LOWER(TRIM(query))
       ORDER BY COUNT(*) DESC
       LIMIT 10`,
      [escapedQ, request.userId],
    );

    return {
      suggestions: result.rows.map((row) => ({
        query: row.query_text,
        frequency: parseInt(row.frequency, 10),
      })),
    };
  });
}
