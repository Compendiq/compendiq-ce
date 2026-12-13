import type { Job } from 'bullmq';
import { newAiOperation } from '../../../core/enterprise/ai-policy-hooks.js';
import { embeddingOperation, nextEmbeddingAttempt } from './embedding-operation.js';
import { allocateEmbeddingAttempt, nextExplicitEmbeddingAttempt } from './embedding-stage-operation.js';
import { emitUnresolvedDecision } from './ai-policy-admission.js';
import type { AiOperationContext } from '@compendiq/contracts';
import { query, getPool } from '../../../core/db/postgres.js';
import { columnTypeFor, HNSW_PARAMS } from '../../../core/db/vector-column-tier.js';
import { resolveUsecase } from './llm-provider-resolver.js';
import { generateEmbedding } from './openai-compatible-client.js';
import { captureEmbeddingArticle, claimEmbeddingArticle, embeddingArticleStage, settleEmbeddingArticle, validateEmbeddingSourceOnClient, validateEmbeddingPublicationOnClient, type EmbeddingArticle } from './embedding-article-stage.js';
import { admitArticleStage, ArticleStageRefusedError } from './article-stage-admission.js';
import { LlmHttpError } from './llm-http-error.js';
import {
  htmlToEmbeddingText,
  htmlToText,
  markdownToSnippetText,
} from '../../../core/services/content-converter.js';
import { logger } from '../../../core/utils/logger.js';
import { safeIntOr } from '../../../core/utils/safe-int.js';
import { invalidateGraphCache, acquireEmbeddingLock, releaseEmbeddingLock, refreshEmbeddingLock, isEmbeddingLocked, getRedisClient, listActiveEmbeddingLocks } from '../../../core/services/redis-cache.js';
import { getUserAccessibleSpaces } from '../../../core/services/rbac-service.js';
import { visiblePagesPredicate } from '../../../core/services/page-visibility.js';
import { authorizedPageIds } from '../../../core/services/authorized-pages.js';
import { CircuitBreakerOpenError, getProviderBreaker } from '../../../core/services/circuit-breaker.js';
import { getReembedHistoryRetention } from '../../../core/services/admin-settings-service.js';
import { runtimeShadowAverageColumns } from '../../../core/services/ai-policy-service.js';
import { enqueueJob } from '../../../core/services/queue-service.js';
import {
  getActiveShadowTarget,
  getShadowMigrationState,
  shadowStateFingerprint,
  shadowEpochFromClient,
} from './shadow-migration-service.js';
import { materializeDeterministicRelationships } from './deterministic-relationships.js';
import { RELATIONSHIP_ADVISORY_LOCK_ID } from '../../../core/db/advisory-locks.js';
import { toUserFacingEmbeddingError, EmbeddingDimensionMismatchError } from './embedding-error-message.js';
import { efSearchFor } from './hnsw-ef-search.js';
import { planDerivedChunks, type DerivedChunkMetadata } from './image-analysis-compose.js';
import { admitPageForProvider, publishCurrentAiPolicyBlock, isPersistableBlockReason, type AiPolicyBlockReason } from './ai-policy-admission.js';
import { recoverPolicyBlockedStage } from './ai-policy-worker-recovery.js';
import pgvector from 'pgvector';

/**
 * Article AI policy (SPEC-WORK-001): the dirty-page scan skips rows parked
 * `policy_blocked`, except a `provider_not_local` block, which is a fact
 * about the provider and is re-checked each pass (a locality declaration or
 * reassignment may have lifted it). A `policy_none` block is lifted only by
 * the policy write, which clears the status itself.
 */
export const EMBED_WORK_POLICY_SQL =
  `(embedding_status IS DISTINCT FROM 'policy_blocked')`;

/**
 * Pages `embedPage` parked in the current `processDirtyPages` run. A blocked
 * page is neither processed nor an error (the invariant the status counters
 * and the SSE stream must keep), so the loop consults this set to charge the
 * page to neither bucket. Module-level because `embedPage`'s public return
 * (`number` of chunks) is shared with the sync, route and test callers.
 */
const policyBlockedInRun = new Set<number>();

/**
 * Retryable admission refusal (`policy_unavailable` etc., #281 review): the
 * deployment, not the article, declined. The page is neither processed nor
 * failed in this run — it joins `policyBlockedInRun` so the loop charges it
 * to neither bucket — and the batch-wide `embedding` in-progress status is
 * reset so the row does not read as mid-flight between passes. No persistent
 * block reason is written: the row stays plainly dirty for the next pass.
 */
async function markEmbeddingAdmissionDeferred(article: Awaited<ReturnType<typeof captureEmbeddingArticle>>): Promise<void> {
  policyBlockedInRun.add(article.pageId);
  await settleEmbeddingArticle(article, async (client) => {
    await client.query(
      `UPDATE pages SET embedding_status = 'not_embedded', embedding_error = NULL
        WHERE id = $1 AND embedding_status = 'embedding'`,
      [article.pageId],
    );
  });
}

async function markEmbeddingPolicyBlocked(
  article: Awaited<ReturnType<typeof captureEmbeddingArticle>>, providerId: string, reason: AiPolicyBlockReason,
): Promise<void> {
  policyBlockedInRun.add(article.pageId);
  await publishCurrentAiPolicyBlock({ pageId: article.pageId, providerId,
    contentRevision: String(article.contentRevision), reason }, async (client) => {
    await validateEmbeddingSourceOnClient(client, article);
    const result = await client.query(
      `UPDATE pages SET embedding_status = 'policy_blocked', embedding_error = NULL, ai_policy_block_reason = $2
        WHERE id = $1 AND ai_policy_revision = $3 RETURNING id`,
      [article.pageId, reason, article.policyRevision],
    );
    return result.rows.length > 0;
  });
}

/**
 * The dimension the live `embedding` column accepts, or `null` when it cannot
 * be determined.
 *
 * `null` means "do not check" — an unreadable catalog must not stop embedding,
 * since the INSERT remains the backstop it has always been. `atttypmod` is
 * where pgvector keeps the declared width for both `vector` and `halfvec`, and
 * is -1 when the column is unqualified.
 */
async function liveEmbeddingDimensions(): Promise<number | null> {
  try {
    const r = await query<{ atttypmod: number }>(
      `SELECT atttypmod FROM pg_attribute
       WHERE attrelid = 'page_embeddings'::regclass AND attname = 'embedding'`,
    );
    const mod = r.rows[0]?.atttypmod;
    return mod === undefined || mod === null || mod < 0 ? null : Number(mod);
  } catch {
    return null;
  }
}

const CHUNK_SIZE = 500;          // ~500 tokens target
const CHUNK_OVERLAP = 50;        // ~50 token overlap
export const CHARS_PER_TOKEN = 3; // conservative estimate (code/tables can be 1–3 chars/token)
export const CHUNK_HARD_LIMIT = 6_000;  // absolute character ceiling (~1,500–2,000 tokens safety cap)

/** Delay between embedding pages to reduce LLM server pressure (ms). */
const INTER_PAGE_DELAY_MS = 200;

/** Max retries when circuit breaker is open before stopping the batch. */
const MAX_CIRCUIT_BREAKER_RETRIES = 3;

/** Consecutive non-circuit-breaker failures before pausing. */
const CONSECUTIVE_FAILURE_PAUSE_THRESHOLD = 10;

/** Pause duration after consecutive failures (ms). */
const CONSECUTIVE_FAILURE_PAUSE_MS = 30_000;

/** Extra wait time added after circuit breaker timeout to give server headroom (ms). */
const CIRCUIT_BREAKER_WAIT_BUFFER_MS = 1_000;

interface ChunkMetadata {
  page_title: string;
  section_title: string;
  space_key: string;
  confluence_id: string;
}

/**
 * Rows in `page_embeddings` carry one of two metadata shapes: the authored
 * one above, or the derived one (ADR-027 D9.4) whose `source` field is the
 * ONLY provenance marker anything downstream may read.
 */
type PageChunkMetadata = ChunkMetadata | DerivedChunkMetadata;

interface EmbeddingStatus {
  policyBlockedPages: number;
  policyBlockedReasons: { policy_none: number; provider_not_local: number; unknown: number };
  totalPages: number;
  embeddedPages: number;
  dirtyPages: number;
  totalEmbeddings: number;
  isProcessing: boolean;
  lastRunAt: string | null;
  model: string;
}

/** Redis key for the last time embedding processing started (any user). */
const EMBEDDING_LAST_RUN_KEY = 'embedding:last_run_at';

/** Read the last embedding run timestamp from Redis. Returns null if unavailable. */
async function getLastEmbeddingRunAt(): Promise<Date | null> {
  const redis = getRedisClient();
  if (!redis) return null;
  try {
    const val = await redis.get(EMBEDDING_LAST_RUN_KEY);
    return val ? new Date(val) : null;
  } catch (err) {
    logger.error({ err }, 'Failed to read lastEmbeddingRunAt from Redis');
    return null;
  }
}

/** Store the last embedding run timestamp in Redis. */
async function setLastEmbeddingRunAt(date: Date): Promise<void> {
  const redis = getRedisClient();
  if (!redis) return;
  try {
    await redis.set(EMBEDDING_LAST_RUN_KEY, date.toISOString());
  } catch (err) {
    logger.error({ err }, 'Failed to write lastEmbeddingRunAt to Redis');
  }
}

/** Progress event emitted during embedding processing. */
export interface EmbeddingProgressEvent {
  type: 'progress' | 'complete' | 'waiting' | 'paused';
  total: number;
  completed: number;
  failed: number;
  currentPage?: string;
  percentage: number;
  /** Only for 'waiting' type: reason for the wait */
  reason?: string;
  /** Only for 'complete' type: first N error descriptions */
  errors?: string[];
}


/**
 * Helper to detect if an error is a circuit breaker open error.
 */
export function isCircuitBreakerError(err: unknown): boolean {
  return err instanceof CircuitBreakerOpenError;
}

/**
 * Helper to detect HTTP 400 "input length exceeds context length" errors from
 * Ollama/OpenAI-compatible embedding endpoints.
 *
 * `generateEmbedding` throws `LlmHttpError` (#1185), whose `.message` is a
 * bare `generateEmbedding HTTP 400` — the provider's body lives on `.detail`
 * instead (see `llm-http-error.ts`). Branching on the typed `status`/`detail`
 * fields is a field read instead of re-parsing them back out of a string that
 * was only ever formatted for humans, and it keeps working now that the body
 * is no longer folded into the message.
 *
 * The message-based fallback below stays for any caller or test double that
 * still throws a plain `Error` with the pre-#1185 message shape.
 *
 * The `LlmHttpError` branch below must keep parity with the message-based
 * fallback's three terms, not just the first two: a bare `'context'` check
 * (PR #1214 review) is what catches OpenAI's machine code
 * `context_length_exceeded` (underscored — contains neither `'input length
 * exceeds'` nor `'context length'`) and prose like "exceeds the model's
 * context window". Dropping it flips those providers from skip-and-preserve
 * (#821/#867) to fail-the-page. The `LlmHttpError` branch is already gated on
 * `status === 400` (the check right below), the same gate the fallback's
 * third term applies via its own `'http 400'` substring check — its first two
 * terms carry no status gate at all — so a bare `'context'` here has the same
 * reach as that composite `('http 400' && 'context')` term. It subsumes
 * `'context length'`, so that term isn't repeated separately.
 */
export function isContextLengthError(err: unknown): boolean {
  if (err instanceof LlmHttpError) {
    if (err.status !== 400) return false;
    const detail = err.detail.toLowerCase();
    return detail.includes('input length exceeds') || detail.includes('context');
  }
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('input length exceeds') ||
    msg.includes('context length') ||
    (msg.includes('http 400') && msg.includes('context'))
  );
}

/**
 * Get the next retry time for the currently-resolved embedding provider's
 * circuit breaker. Returns the timestamp at which the breaker will allow a
 * probe request, or `null` when the breaker is closed (immediate retry) or
 * when no embedding provider could be resolved. Keyed by per-provider UUID
 * via `getProviderBreaker`.
 */
export async function getEmbedBreakerNextRetryTime(): Promise<number | null> {
  try {
    const { config } = await resolveUsecase('embedding');
    const breaker = getProviderBreaker(config.providerId);
    return breaker.getStatus().nextRetryTime;
  } catch {
    // No default embedding provider configured yet — caller should retry
    // immediately; we can't locate a breaker to wait on.
    return null;
  }
}

/**
 * Sleep helper.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Word-level fallback splitter. Splits `text` into chunks of at most `maxChars`
 * characters, breaking on whitespace boundaries. Used when paragraph splitting
 * still yields an oversized chunk (e.g. a single code block or minified JSON).
 */
export function splitByWords(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/);
  const result: string[] = [];
  let current = '';

  for (const word of words) {
    if (!word) continue;

    // If a single word exceeds maxChars, slice it by characters
    if (word.length > maxChars) {
      if (current) {
        result.push(current);
        current = '';
      }
      let start = 0;
      while (start < word.length) {
        let end = Math.min(start + maxChars, word.length);
        // Never split a surrogate pair: a slice ending on a lone high
        // surrogate stores U+FFFD and hands the provider a malformed token.
        const code = word.charCodeAt(end - 1);
        if (end < word.length && code >= 0xd800 && code <= 0xdbff) end--;
        result.push(word.slice(start, end));
        start = end;
      }
      continue;
    }

    const candidate = current ? current + ' ' + word : word;
    if (candidate.length > maxChars && current) {
      result.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }

  if (current) result.push(current);
  return result;
}

/**
 * Push a candidate chunk, applying CHUNK_HARD_LIMIT as an absolute ceiling.
 * If the candidate exceeds the limit, it is split further by words before
 * being appended to the output array.
 */
function pushChunk(
  chunks: Array<{ text: string; metadata: ChunkMetadata }>,
  text: string,
  metadata: ChunkMetadata,
): void {
  const trimmed = text.trim();
  if (!trimmed) return;

  if (trimmed.length <= CHUNK_HARD_LIMIT) {
    chunks.push({ text: trimmed, metadata });
  } else {
    // Word-level fallback for oversized chunks (code blocks, tables, etc.)
    for (const part of splitByWords(trimmed, CHUNK_HARD_LIMIT)) {
      if (part.trim()) chunks.push({ text: part.trim(), metadata });
    }
  }
}

/**
 * Per-line "part of a fenced code block" flags, used to keep both structural
 * splitters out of fences (#1265 review B1): a ```` ``` ```` block full of
 * YAML/shell comments must never fabricate sections, and a blank line inside
 * a fence is not a paragraph boundary. A fence closes on a line opening with
 * at least as many of the same fence character; an unclosed fence runs to the
 * end (CommonMark behaviour), which fails safe — no splits inside it.
 */
function fencedLineFlags(lines: string[]): boolean[] {
  const flags = new Array<boolean>(lines.length).fill(false);
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (!inFence) {
      if (m) {
        inFence = true;
        fenceChar = m[1]![0]!;
        fenceLen = m[1]!.length;
        flags[i] = true;
      }
    } else {
      flags[i] = true;
      if (m && m[1]![0] === fenceChar && m[1]!.length >= fenceLen) {
        inFence = false;
      }
    }
  }
  return flags;
}

/**
 * Split Markdown into sections at unfenced atx-heading lines. Each section
 * (except a headingless preamble) begins with its own heading line.
 */
function splitMarkdownSections(text: string): string[] {
  const lines = text.split('\n');
  const fenced = fencedLineFlags(lines);
  const sections: string[] = [];
  let current: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!fenced[i] && /^#{1,6}\s/.test(lines[i]!) && current.length > 0) {
      sections.push(current.join('\n'));
      current = [];
    }
    current.push(lines[i]!);
  }
  if (current.length) sections.push(current.join('\n'));
  return sections;
}

/** Fence-aware paragraph split: blank lines outside fences delimit. */
function splitMarkdownParagraphs(text: string): string[] {
  const lines = text.split('\n');
  const fenced = fencedLineFlags(lines);
  const paras: string[] = [];
  let current: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!fenced[i] && lines[i]!.trim() === '') {
      if (current.length) {
        paras.push(current.join('\n'));
        current = [];
      }
      continue;
    }
    current.push(lines[i]!);
  }
  if (current.length) paras.push(current.join('\n'));
  return paras;
}

/**
 * Split text into chunks, preferring heading/paragraph boundaries.
 *
 * Live behaviour since #1265 (the input is Markdown now — see
 * htmlToEmbeddingText; before that, whitespace-collapsed text made every
 * splitter below unreachable):
 * - sections start at unfenced atx headings (fence-aware — a `# comment`
 *   inside a code block is content, not a boundary);
 * - a section's title comes from its FIRST line only. The old `m`-flagged
 *   search could grab an in-fence comment from anywhere in a headingless
 *   section and present it as the section title in RAG context;
 * - consecutive small sections are PACKED into one chunk up to the target
 *   size, titled by the packed run's opening section — one-chunk-per-heading
 *   turned a 300-heading page into 301 rows, and a heading-only sliver into
 *   a chunk competing for a top-K slot (#1265 review M7). The later
 *   headings' text stays visible inside the chunk (`## …` lines survive);
 * - an oversized section still splits on (fence-aware) paragraph boundaries
 *   with word overlap, and pushChunk's CHUNK_HARD_LIMIT backstop is
 *   unchanged.
 */
export function chunkText(
  text: string,
  pageTitle: string,
  spaceKey: string,
  confluenceId: string,
  chunkSize = CHUNK_SIZE,
  chunkOverlap = CHUNK_OVERLAP,
): Array<{ text: string; metadata: ChunkMetadata }> {
  const maxChars = chunkSize * CHARS_PER_TOKEN;
  const overlapChars = chunkOverlap * CHARS_PER_TOKEN;
  const chunks: Array<{ text: string; metadata: ChunkMetadata }> = [];
  const makeMeta = (sectionTitle: string): ChunkMetadata => ({
    page_title: pageTitle,
    section_title: sectionTitle,
    space_key: spaceKey,
    confluence_id: confluenceId,
  });

  const sections = splitMarkdownSections(text);

  // Below this size a would-be chunk is a sliver — a bare heading line, a
  // one-line list stub — that embeds as title-shaped noise and competes for
  // a top-K slot with zero answerable content. Slivers are carried into the
  // neighbouring chunk instead of flushed alone (#1265 verification, 5).
  // Scaled with the target so a deliberately tiny chunkSize (tests; extreme
  // admin settings) still splits rather than being swallowed by the floor.
  const MIN_FLUSH_CHARS = Math.min(200, Math.ceil(maxChars / 4));

  // The last real heading seen — titles oversized-section chunks, and the
  // packed run that opens with each section.
  let runningTitle = pageTitle;
  let packed = '';
  let packedTitle = pageTitle;
  const flushPacked = () => {
    if (packed.trim()) pushChunk(chunks, packed, makeMeta(packedTitle));
    packed = '';
  };

  for (const section of sections) {
    const trimmed = section.trim();
    if (!trimmed) continue;

    // `.` stops at every line terminator (\n, \r, U+2028/9), so no explicit
    // end anchor — requiring `(?:\n|$)` made the match FAIL outright on CRLF
    // input ('# A\r\n'), silently reverting every section title to the page
    // title (#1266 review r2, M-3). Not reachable via embedPage (the HTML
    // parser normalises CRLF) but chunkText is exported.
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)/);
    // Chunk metadata must carry the heading's PROSE — the raw line is
    // turndown-escaped/decorated ("1\. Introduction", "**Bold** [x](url)")
    // and renders verbatim in citations and RAG context headers.
    if (headingMatch) {
      const flat = markdownToSnippetText(headingMatch[1]!);
      runningTitle = flat || headingMatch[1]!.trim();
    }

    if (trimmed.length > maxChars) {
      // A small pending pack (typically the previous sliver of prose) rides
      // into this section's first chunk instead of flushing as its own row.
      let currentChunk = '';
      if (packed && packed.length < MIN_FLUSH_CHARS) {
        currentChunk = packed;
        packed = '';
      } else {
        flushPacked();
      }
      const paragraphs = splitMarkdownParagraphs(trimmed);
      for (const para of paragraphs) {
        if (
          (currentChunk + '\n\n' + para).length > maxChars &&
          currentChunk.length >= MIN_FLUSH_CHARS
        ) {
          pushChunk(chunks, currentChunk, makeMeta(runningTitle));
          // Keep overlap from the end of the previous chunk. Slice the raw
          // character tail (starting at a whitespace boundary) rather than
          // re-joining words with spaces — a word-join flattened the line
          // structure of any code or table content it carried forward.
          // CONTRACT (#1270 N2): the next chunk is built as tail + a literal
          // paragraph break + para, and sibling-assembly's seam-trim
          // discriminator rests on that break — the seam-contract test in
          // sibling-assembly.test.ts binds the two modules; change the joiner
          // and that test fails loudly instead of the trim silently dying.
          // overlapChars <= 0 (an operator-legal setting, contracts min(0))
          // must carry nothing forward — currentChunk.slice(-0) === slice(0)
          // would otherwise hand the ENTIRE previous chunk to `tail` (#1271).
          // For overlapChars > 0 the tail + '\n\n' + para joiner stays
          // byte-identical to before (sibling-assembly's seam discriminator
          // rests on it).
          if (overlapChars > 0) {
            const tail = currentChunk.slice(-overlapChars);
            const firstBreak = tail.search(/\s/);
            currentChunk = (firstBreak >= 0 ? tail.slice(firstBreak + 1) : tail) + '\n\n' + para;
          } else {
            currentChunk = para;
          }
        } else {
          currentChunk = currentChunk ? currentChunk + '\n\n' + para : para;
        }
      }
      if (currentChunk.trim()) {
        pushChunk(chunks, currentChunk, makeMeta(runningTitle));
      }
      continue;
    }

    if (packed && packed.length + trimmed.length + 2 > maxChars && packed.length >= MIN_FLUSH_CHARS) {
      flushPacked();
    }
    if (!packed) packedTitle = runningTitle;
    packed = packed ? `${packed}\n\n${trimmed}` : trimmed;
  }
  flushPacked();

  return chunks;
}

/**
 * Read chunk settings from admin_settings table.
 * Falls back to module-level defaults if not found.
 */
export async function getAdminChunkSettings(): Promise<{ chunkSize: number; chunkOverlap: number }> {
  const result = await query<{ setting_key: string; setting_value: string }>(
    `SELECT setting_key, setting_value FROM admin_settings
     WHERE setting_key IN ('embedding_chunk_size', 'embedding_chunk_overlap')`,
  );

  const settings: Record<string, string> = {};
  for (const row of result.rows) {
    settings[row.setting_key] = row.setting_value;
  }

  // safeIntOr guards a NaN/garbage admin_settings value (plain `?? DEFAULT`
  // would let a NaN through). Overlap may legitimately be 0, so allow min 0.
  return {
    chunkSize: safeIntOr(settings['embedding_chunk_size'], CHUNK_SIZE),
    // Clamped at the contracts-schema max (512 tokens) where the value is
    // READ, not only where the panel writes it (#1270 review F14): a
    // direct-SQL overlap above the cap would put the real seam overlap
    // beyond sibling-assembly's SEAM_TRIM_WINDOW, silently reviving the
    // full-duplication defect m8 closed — the derived guard test in
    // sibling-assembly.test.ts holds only while this clamp does.
    chunkOverlap: Math.min(safeIntOr(settings['embedding_chunk_overlap'], CHUNK_OVERLAP, 0), 512),
  };
}

/**
 * Pages whose extracted plain text is shorter than this never embed:
 * embedPage settles them with zero `page_embeddings` rows and un-dirties
 * them. Exported so the coverage probe (#1117, rag-service.ts) can exclude
 * them from its denominator — counting the permanently-unembeddable would
 * make a corpus with a few structural stub pages read "degraded" forever.
 */
export const MIN_EMBEDDABLE_TEXT_CHARS = 20;

/**
 * #1714 — settle a page with nothing to embed (below the floor, or a
 * composition with no chunk) and clear the derived vector state an earlier,
 * longer version left, in the transaction that clears its dirty flag: the
 * chunk rows, the live and runtime-shadow averages, `embedded_at` and its
 * similarity edges in both directions — `purgeDerivedAiState`'s set.
 *
 * Fenced like publication. page_embeddings and pages are locked first (the
 * #1116 DDL order), then `settleEmbeddingArticle` takes the policy lock and the
 * page row and validates the claimed source. Under that row lock the snapshot
 * `content_revision` is checked exactly as publication checks it: a stale
 * snapshot rolls back, deleting nothing and leaving the new dirty flag raised.
 */
async function settleUnembeddablePage(
  article: EmbeddingArticle,
  snapshot: { pageId: number; pageTitle: string; bodyHtml: string; contentRevision: string; imageRevision: number },
): Promise<boolean> {
  const { pageId } = snapshot;
  return settleEmbeddingArticle(article, async (client) => {
    // The publication fence's SQL and predicate (CLAUDE.md): a moved revision
    // only rejects when the title or body_html differ from the locked row.
    const source = await client.query<{ content_revision: string; title: string; body_html: string | null }>(
      'SELECT content_revision::text, title, body_html FROM pages WHERE id = $1 FOR UPDATE',
      [pageId],
    );
    const current = source.rows[0];
    if (current?.content_revision !== snapshot.contentRevision
      && (current === undefined || current.title !== snapshot.pageTitle || current.body_html !== snapshot.bodyHtml)) {
      logger.info({ pageId }, 'Page content changed before the settle — nothing cleared');
      throw new ArticleStageRefusedError();
    }
    const shadowAverages = (await runtimeShadowAverageColumns(client))
      .map((column) => `, ${column} = NULL`).join('');
    // ADR-027 D6.3 on the settle path too: an analysis committing between
    // `planDerivedChunks` and this write re-raised `embedding_dirty` with a
    // new revision; clearing it unconditionally would hide that page from the
    // next pass until another writer touched it. Same guard as the embed write.
    await client.query(
      `UPDATE pages SET embedding_dirty = FALSE,
              embedding_status = 'not_embedded', embedding_error = NULL,
              embedded_at = NULL, page_avg_embedding = NULL${shadowAverages}
        WHERE id = $1 AND image_analysis_revision = $2`,
      [pageId, snapshot.imageRevision],
    );
    await client.query('DELETE FROM page_embeddings WHERE page_id = $1', [pageId]);
    // Similarity edges are a persisted derivative of the average just cleared,
    // in both directions; label/link edges are authored facts and stay.
    await client.query(
      `DELETE FROM page_relationships
        WHERE relationship_type = 'embedding_similarity' AND (page_id_1 = $1 OR page_id_2 = $1)`,
      [pageId],
    );
  }, { lockVectorTables: true });
}

/**
 * Embed a single page's content.
 * Tables are shared (no user_id); access control is at the query layer.
 * @param pageId - The integer primary key of the page in the `pages` table (pages.id)
 */
export async function embedPage(
  userId: string,
  pageId: number,
  pageTitle: string,
  spaceKey: string,
  bodyHtml: string,
  opts?: { chunkSize?: number; chunkOverlap?: number; article?: EmbeddingArticle; operation?: AiOperationContext; contentRevision?: string },
): Promise<number> {
  let operation = opts?.operation;
  // Allocate at the explicit request boundary, before validating its bytes.
  // A rejected capture consumes this attempt just like a rejected dispatch.
  let explicitAttempt: number | undefined;
  let article;
  if (operation) {
    const retainedOperation = operation;
    try {
      explicitAttempt = await allocateEmbeddingAttempt(pageId, operation, 'embedding',
        () => nextExplicitEmbeddingAttempt({ pageId }, retainedOperation));
    } catch {
      policyBlockedInRun.add(pageId);
      return 0;
    }
  }
  try {
    article = opts?.article ?? await captureEmbeddingArticle(pageId, pageTitle, spaceKey, bodyHtml);
    operation ??= await embeddingOperation(article);
  } catch (err) {
    await emitUnresolvedDecision(pageId, 'embedding', {
      operation: operation ?? newAiOperation('embedding', { kind: 'worker', id: 'embedding' }),
      stage: 'embedding', attempt: explicitAttempt ?? null,
    }, 'policy_unavailable');
    if (!(err instanceof ArticleStageRefusedError)) throw err;
    policyBlockedInRun.add(pageId);
    return 0;
  }
  const nextAttempt = async (stage = 'embedding', destination?: { providerId: string; model: string }) => {
    if (explicitAttempt !== undefined) {
      const attempt = explicitAttempt;
      explicitAttempt = undefined;
      return attempt;
    }
    return allocateEmbeddingAttempt(pageId, operation, stage,
      () => opts?.operation ? nextExplicitEmbeddingAttempt(article, operation) : nextEmbeddingAttempt(article, operation), destination);
  };
  // Markdown-shaped, structure-preserving (#1265): this is what makes
  // chunkText's heading/paragraph splitting live code — htmlToText's
  // whitespace collapse made every page <= CHUNK_HARD_LIMIT a single chunk.
  let plainText = htmlToEmbeddingText(bodyHtml, { pageId, pageTitle });
  // The embeddability floor is measured on the FLATTENED text, not the raw
  // Markdown: a bare `![diagram.png](/api/attachments/…)` clears 20 chars on
  // syntax alone, and image-only pages settled (never embedded) before
  // #1265 — a URL-only chunk is retrieval noise, not signal. Flattening
  // keeps alt text, so an image whose alt genuinely describes it still
  // embeds.
  if (markdownToSnippetText(plainText).length < MIN_EMBEDDABLE_TEXT_CHARS) {
    // Markdown can also come out SHORTER than the text form — macro
    // placeholders shrink ("[Children pages]" vs the longer rendered text) —
    // and the coverage probe counts pages by char_length(body_text). Settling
    // a page the probe still counts would hold coverage below 1.0 forever
    // (#1265 review M1), so fall back to the text form before settling: a
    // page the probe counts either embeds or is genuinely empty both ways.
    plainText = htmlToText(bodyHtml);
  }
  const authoredChars = plainText ? plainText.length : 0;

  // ADR-027 D9: the page's currently VALID image analyses, serialized with
  // the page's current context, composed AFTER the authored chunks. Read
  // before the floor: an image-only page with one substantive analysis is
  // embeddable (D9.5), so the floor is authored + substantive derived chars.
  // Pass String(pageId) as the confluenceId metadata field (cosmetic only; never queried)
  const derived = await planDerivedChunks(
    pageId,
    bodyHtml,
    { page_title: pageTitle, space_key: spaceKey, confluence_id: String(pageId) },
    CHUNK_HARD_LIMIT,
  );

  if (String(derived.revision) !== article.imageRevision) {
    policyBlockedInRun.add(pageId);
    return 0;
  }

  // Callers which already selected the page carry that same row's revision.
  // Other callers must bind their supplied source to a current database row;
  // reading a revision alone could bless an already-stale body. Bound before
  // the no-work branch: its settle deletes rows, so it fences on the same
  // snapshot as publication (#1714).
  let contentRevision = opts?.contentRevision;
  if (contentRevision === undefined) {
    const source = await query<{ content_revision: string }>(
      `SELECT content_revision::text FROM pages
       WHERE id = $1 AND body_html IS NOT DISTINCT FROM $2 AND title = $3`,
      [pageId, bodyHtml, pageTitle],
    );
    contentRevision = source.rows[0]?.content_revision;
    if (contentRevision === undefined) return 0;
  }

  const authored: Array<{ text: string; metadata: PageChunkMetadata }> =
    authoredChars >= MIN_EMBEDDABLE_TEXT_CHARS
      ? chunkText(plainText, pageTitle, spaceKey, String(pageId), opts?.chunkSize, opts?.chunkOverlap)
      : [];
  // Derived rows take `chunk_index = authoredCount + i` (D9.3): after every
  // authored index, allocated in this one composition, so `UNIQUE (page_id,
  // chunk_index)` cannot collide and sibling assembly's boundary holds.
  const chunks: Array<{ text: string; metadata: PageChunkMetadata }> = [...authored, ...derived.chunks];

  // Nothing to embed: below the floor, or (defensively) a composition with no
  // chunk. Both settle, and clear what an earlier, longer version left (#1714).
  if (authoredChars + derived.substantiveChars < MIN_EMBEDDABLE_TEXT_CHARS || chunks.length === 0) {
    // No inference is needed, but that is not permission to clear a stored
    // policy block or mark a prohibited article as successfully processed.
    if (article.policy === 'none') {
      policyBlockedInRun.add(pageId);
      return 0;
    }
    logger.debug({ pageId, pageTitle }, 'Skipping empty/short page for embedding');
    const settled = await settleUnembeddablePage(article, {
      pageId, pageTitle, bodyHtml, contentRevision, imageRevision: derived.revision,
    });
    if (!settled) policyBlockedInRun.add(pageId);
    return 0;
  }

  // Schema-epoch snapshot (#1116, review r1): taken BEFORE any model is
  // resolved or any vector generated, so it covers the entire generate
  // window. The write transaction re-checks it — a swap/rollback/abort that
  // lands anywhere in between aborts this embed instead of writing vectors
  // from one epoch into the columns of another.
  const shadowStateBefore = await getShadowMigrationState();
  const epochBefore = shadowStateFingerprint(shadowStateBefore);

  // ── Phase 1: Generate all embeddings in memory (no DB connection held) ──────
  // If the LLM call fails here, no transaction is opened and the old embeddings
  // remain intact in the database.
  const batchSize = 10;
  const allEmbeddings: Array<{ chunkIndex: number; text: string; embedding: number[]; metadata: PageChunkMetadata }> = [];
  // Tracks whether any batch was dropped because it exceeded the embedding
  // model's context length. Used to distinguish "page legitimately has no
  // embeddable content" from "every batch was skipped" so we never destroy
  // existing embeddings or falsely mark the page embedded in the latter case.
  let skippedBatches = false;

  // Resolve the `embedding` use-case once per page so we don't hit the
  // resolver cache on every batch. Rotating providers mid-page would mix
  // incompatible vectors in the same page's embeddings; resolving once
  // keeps all chunks of one page consistent.
  const firstAttempt = await nextAttempt();
  let resolved;
  try {
    resolved = await resolveUsecase('embedding');
  } catch {
    await emitUnresolvedDecision(pageId, 'embedding', { operation, stage: 'embedding', attempt: firstAttempt }, 'policy_unavailable');
    await markEmbeddingAdmissionDeferred(article);
    return 0;
  }
  const { config: embedConfig, model: embedModel } = resolved;

  // Article AI policy (SPEC-WORK-001): admit the page against the provider
  // dispatch is about to use, BEFORE the first vector is requested. A block
  // is neither a success nor a provider failure: the page is parked as
  // `policy_blocked` with the reason recorded, its existing vectors are left
  // untouched (a `none` page was already purged by the policy write), it
  // stays dirty for the next admitted pass, and no HTTP call is made.
  const admission = await admitPageForProvider(pageId, 'embedding', embedConfig.providerId, embedModel,
    { operation, stage: 'embedding', attempt: firstAttempt, preliminary: true });
  if (!admission.admitted) {
    if (admission.reason === 'not_found') return 0;
    if (!isPersistableBlockReason(admission.reason)) {
      // Fail-closed, retryable (#280): the deployment — not the article —
      // refused. The page stays dirty for the next pass; nothing is dispatched.
      // Accounted like a policy park (#281 review): neither processed nor
      // failed, and the batch's in-progress `embedding` status is handed
      // back so no row is left mid-flight across passes.
      await markEmbeddingAdmissionDeferred(article);
      logger.warn({ pageId, reason: admission.reason, providerId: embedConfig.providerId }, 'Embedding admission unavailable; page left dirty');
      return 0;
    }
    await markEmbeddingPolicyBlocked(article, embedConfig.providerId, admission.reason);
    logger.info({ pageId, reason: admission.reason, providerId: embedConfig.providerId }, 'Embedding blocked by article AI policy');
    return 0;
  }

  const liveStage = embeddingArticleStage(article, admission, 'embedding', operation);

  // #1114 pre-flight: the width the live `embedding` column will actually
  // accept. Without this, a model whose vectors are the wrong length is only
  // caught by pgvector at the Phase 2 INSERT — after every chunk of the page
  // has been embedded and paid for, and reported as an opaque type error
  // rather than "expected 1024, got 2560". The shadow dual-write below has had
  // this guard since its own review; the live path, which is the one a plain
  // model repoint goes through, never did.
  //
  // Deliberately NOT cached across pages. One indexed catalog lookup is noise
  // beside the page's embedding HTTP calls, whereas a TTL cache would keep
  // rejecting correct vectors for the length of its window after a swap
  // legitimately changes the column — failing closed on exactly the operation
  // this check exists to support.
  //
  // Resolved lazily, on the first batch that actually returns vectors: a page
  // whose every batch is skipped for context length produces nothing to check,
  // and must not spend a query proving it.
  let liveDimensions: number | null | undefined;

  for (let i = 0; i < chunks.length; i += batchSize) {
    const batch = chunks.slice(i, i + batchSize);
    const texts = batch.map((c) => c.text);

    try {
      const embeddings = await generateEmbedding(embedConfig, embedModel, texts, {
        kind: 'article', stage: { ...liveStage, context: { ...liveStage.context, attempt: i === 0 ? firstAttempt : await nextAttempt('embedding', { providerId: embedConfig.providerId, model: embedModel }) } },
      });

      // Checked before accumulating, so the failure names the model and both
      // widths instead of surfacing as a pgvector cast error many chunks later.
      if (liveDimensions === undefined) liveDimensions = await liveEmbeddingDimensions();
      if (liveDimensions !== null) {
        const wrong = embeddings.find((v) => Array.isArray(v) && v.length !== liveDimensions);
        if (wrong) {
          // A width mismatch has two very different causes and only one is an
          // operator error. A swap committing mid-generate legitimately retypes
          // the live column under vectors already produced for the old model —
          // that is the #1116 race, and the epoch recheck in Phase 2 handles it
          // far better than this can: it rolls back and re-dirties the page for
          // a clean post-swap embed, where throwing here would mark the page
          // failed and blame a model assignment that is about to become correct.
          // So the config error is raised only when the epoch has NOT moved.
          const epochNow = shadowStateFingerprint(await getShadowMigrationState());
          if (epochNow === epochBefore) {
            throw new EmbeddingDimensionMismatchError(embedModel, liveDimensions, wrong.length);
          }
          logger.info(
            { pageId, epochBefore, epochNow, expected: liveDimensions, received: wrong.length },
            'Vector width changed mid-embed (shadow swap) — deferring to the Phase 2 epoch recheck',
          );
        }
      }

      for (let j = 0; j < batch.length; j++) {
        allEmbeddings.push({
          chunkIndex: i + j,
          text: batch[j]!.text,
          embedding: embeddings[j]!,
          metadata: batch[j]!.metadata,
        });
      }
    } catch (err) {
      if (err instanceof ArticleStageRefusedError) {
        policyBlockedInRun.add(pageId);
        return 0;
      }
      // HTTP 400 "input length exceeds context length" — skip this batch and
      // continue so the rest of the page's chunks are still embedded.
      if (isContextLengthError(err)) {
        logger.warn(
          { pageId, batchOffset: i, batchSize: batch.length },
          'Skipping oversized embedding batch (context length exceeded)',
        );
        skippedBatches = true;
        continue;
      }
      logger.error({ err, pageId, batch: i }, 'Failed to embed batch');
      throw err;
    }
  }

  // If every batch was skipped for exceeding the context length, no embeddings
  // were produced. Do NOT enter Phase 2 — the unconditional DELETE there would
  // wipe the page's existing (good) embeddings and the UPDATE would falsely mark
  // the page 'embedded', silently dropping it from the RAG index. Instead leave
  // existing embeddings intact, mark the page failed and keep it dirty so a
  // future retry (or content change) can re-embed it.
  if (allEmbeddings.length === 0 && skippedBatches) {
    try {
      await admitArticleStage(liveStage.provenance, null, 'embedding', async (client) => {
        await validateEmbeddingPublicationOnClient(client, article, liveStage, embedModel);
        await client.query(
          `UPDATE pages SET embedding_status = 'failed', embedding_dirty = TRUE, embedding_error = $2
           WHERE id = $1`,
          [pageId, 'all chunk batches exceeded embedding context length'],
        );
      }, liveStage.context);
    } catch (err) {
      if (!(err instanceof ArticleStageRefusedError)) throw err;
      policyBlockedInRun.add(pageId);
      return 0;
    }
    logger.warn(
      { pageId, pageTitle },
      'All embedding batches exceeded context length — page left dirty, existing embeddings preserved',
    );
    return 0;
  }

  // ── Shadow dual-write (#1116) ────────────────────────────────────────────────
  // While a shadow migration is backfilling, embed the SAME chunk texts with
  // the shadow model too, so an edited page never goes stale in the shadow
  // column. A shadow failure must never fail the live embed — the row's
  // embedding_next stays NULL and the swap's straggler gate catches it.
  // Uses the epoch snapshot taken before Phase 1 — never a fresh read, which
  // would let a swap landing during the live-generate window go unnoticed.
  const shadowTarget = shadowStateBefore?.status === 'active' ? await getActiveShadowTarget().catch(() => null) : null;
  if (shadowStateBefore?.status === 'active' && !shadowTarget) {
    await emitUnresolvedDecision(pageId, 'embedding',
      { operation, stage: 'shadow_embedding', attempt: await nextAttempt('shadow_embedding') }, 'policy_unavailable');
  }
  let shadowEmbeddings: Array<number[] | null> | null = null;
  // The candidate provider is admitted SEPARATELY (SPEC-WORK-001): a
  // `local_only` page whose live provider is local must not be sent to an
  // external candidate just because a migration is running. A shadow block
  // leaves the row's `embedding_next` NULL — the swap gate reports it as a
  // policy straggler, apart from provider failures — and never fails the
  // live embed.
  const shadowAttempt = shadowTarget ? await nextAttempt('shadow_embedding',
    { providerId: shadowTarget.cfg.providerId, model: shadowTarget.model }) : 0;
  const shadowAdmission = shadowTarget
    ? await admitPageForProvider(pageId, 'embedding', shadowTarget.cfg.providerId, shadowTarget.model,
      { operation, stage: 'shadow_embedding', attempt: shadowAttempt, preliminary: true })
    : null;
  const shadowStage = shadowAdmission?.admitted
    ? embeddingArticleStage(article, shadowAdmission, 'shadow_embedding', operation) : null;
  const shadowAdmitted = shadowStage !== null;
  if (shadowTarget && !shadowAdmitted) {
    logger.info({ pageId, providerId: shadowTarget.cfg.providerId }, 'Shadow dual-write skipped — article AI policy does not admit the candidate provider');
  }
  if (shadowTarget && shadowStage && allEmbeddings.length > 0) {
    try {
      shadowEmbeddings = [];
      const shadowBatchSize = 10;
      for (let i = 0; i < allEmbeddings.length; i += shadowBatchSize) {
        const slice = allEmbeddings.slice(i, i + shadowBatchSize);
        const vectors = await generateEmbedding(
          shadowTarget.cfg,
          shadowTarget.model,
          slice.map((e) => e.text),
          { kind: 'article', stage: { ...shadowStage, context: { ...shadowStage.context, attempt: i === 0 ? shadowAttempt : await nextAttempt('shadow_embedding', { providerId: shadowTarget.cfg.providerId, model: shadowTarget.model }) } } },
        );
        for (let j = 0; j < slice.length; j++) shadowEmbeddings.push(vectors[j] ?? null);
      }
      // A provider that answers with the wrong vector length must count as a
      // shadow FAILURE, not poison the live INSERT below — a single
      // wrong-dimension value in the multi-row insert would fail the whole
      // page embed and break the promised live/shadow isolation (review r1).
      if (shadowEmbeddings.some((v) => v !== null && v.length !== shadowTarget.dimensions)) {
        logger.warn(
          { pageId, expected: shadowTarget.dimensions },
          'Shadow dual-write returned wrong-dimension vectors — treated as shadow failure, page left as straggler',
        );
        shadowEmbeddings = null;
      }
    } catch (err) {
      logger.warn({ err, pageId }, 'Shadow dual-write embed failed — live embed proceeds, page left as straggler');
      shadowEmbeddings = null;
    }
  }

  // ── Phase 2: Atomically replace old embeddings with new ones ─────────────────
  // All LLM work is done; now open a short-lived transaction so that concurrent
  // RAG queries never see an empty page_embeddings window.
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE page_embeddings, pages IN ROW EXCLUSIVE MODE');
    await validateEmbeddingPublicationOnClient(client, article, liveStage, embedModel);
    if (shadowStage && shadowEmbeddings && shadowTarget) {
      try {
        await validateEmbeddingPublicationOnClient(client, article, shadowStage, shadowTarget.model);
      } catch (err) {
        if (!(err instanceof ArticleStageRefusedError)) throw err;
        // Live source/provider locks are already held. A candidate-only change
        // invalidates its vectors, not valid live coverage. Epoch changes still
        // defer the entire publication below.
        shadowEmbeddings = null;
      }
    }
    await client.query('SAVEPOINT embedding_vectors');
    await client.query('DELETE FROM page_embeddings WHERE page_id = $1', [pageId]);
    // Schema-epoch recheck (review r1+r2): the vectors above were generated
    // against the models and columns of one migration epoch. The recheck runs
    // AFTER the DELETE on purpose — the DELETE's ROW EXCLUSIVE lock conflicts
    // with the migration DDL's ACCESS EXCLUSIVE, so by the time it returns,
    // any swap/revert/abort either committed BEFORE our lock grant (and this
    // read sees its new epoch → we abort) or is queued BEHIND this
    // transaction and cannot change the schema before we COMMIT. Rechecking
    // before the DELETE held no conflicting lock, so a DDL transaction
    // holding the table lock was invisible and its rename landed between the
    // recheck and the write (review r2).
    const epochNow = await shadowEpochFromClient(client);
    if (epochNow !== epochBefore) {
      // Undo vector deletion, not the validated article/provider locks.
      // A full rollback followed by a pool UPDATE could overwrite a newly
      // committed restriction or a successor worker's result.
      await client.query('ROLLBACK TO SAVEPOINT embedding_vectors');
      await client.query(
        `UPDATE pages SET embedding_dirty = TRUE, embedding_status = 'not_embedded', embedding_error = NULL WHERE id = $1`,
        [pageId],
      );
      await client.query('COMMIT');
      logger.warn(
        { pageId, epochBefore, epochNow },
        'Shadow-migration epoch changed mid-embed — page re-queued for a clean embed',
      );
      return 0;
    }

    // Lock the source row through publication. A concurrent content writer
    // either committed before this check or must wait until after our commit.
    //
    // `content_revision` advances on ANY protected column (migration 120:
    // draft autosaves, labels, sort_order, icons, parent_id, attachments…),
    // which is coarser than what this run embedded. Fencing on the revision
    // alone would discard valid vectors — and re-spend the provider call —
    // every time such a write landed during the round-trip; a page under
    // active draft autosave could be discarded indefinitely. So a moved
    // revision only trips the fence when the embedded inputs (title and
    // body_html — the same pair the fallback binding above identifies the
    // row by) differ from the row as it is NOW, under the lock.
    //
    // The #1782 contract still holds. A title/body edit that committed before
    // this SELECT is visible to it (FOR UPDATE reads the latest committed
    // version) and rolls back below. One issued after it blocks on the row
    // lock until our COMMIT, so the dirty flag it raises lands AFTER the
    // dirty-clearing UPDATE at the end of this transaction and is never
    // cleared by it. When the text is equal, the chunks describe the current
    // body, so clearing `embedding_dirty` is correct even if a non-text write
    // raised it; D6.3's image-revision guard below applies independently.
    const source = await client.query<{ content_revision: string; title: string; body_html: string | null }>(
      'SELECT content_revision::text, title, body_html FROM pages WHERE id = $1 FOR UPDATE',
      [pageId],
    );
    const current = source.rows[0];
    if (current?.content_revision !== contentRevision) {
      if (current === undefined || current.title !== pageTitle || current.body_html !== bodyHtml) {
        await client.query('ROLLBACK');
        logger.info({ pageId }, 'Page content changed mid-embed — discarding stale vectors');
        return 0;
      }
      logger.debug(
        { pageId, embeddedRevision: contentRevision, currentRevision: current.content_revision },
        'Page revision moved mid-embed without a text change — publishing',
      );
    }

    // Batch insert embeddings (50 rows per INSERT) instead of one-at-a-time.
    // 6 params per row x 50 = 300, well within PostgreSQL's 65535 parameter
    // limit. The embedding_next column only exists while a shadow migration
    // is active, so the column list is built per call.
    const INSERT_BATCH_SIZE = 50;
    const withShadow = shadowTarget !== null;
    for (let batchStart = 0; batchStart < allEmbeddings.length; batchStart += INSERT_BATCH_SIZE) {
      const batch = allEmbeddings.slice(batchStart, batchStart + INSERT_BATCH_SIZE);
      const values: unknown[] = [];
      const placeholders: string[] = [];
      let paramIdx = 1;

      for (let bi = 0; bi < batch.length; bi++) {
        const item = batch[bi]!;
        const cols = withShadow ? 6 : 5;
        placeholders.push(
          `(${Array.from({ length: cols }, (_, c) => `$${paramIdx + c}`).join(', ')})`,
        );
        values.push(pageId, item.chunkIndex, item.text, pgvector.toSql(item.embedding));
        if (withShadow) {
          const shadowVec = shadowEmbeddings?.[batchStart + bi] ?? null;
          values.push(shadowVec ? pgvector.toSql(shadowVec) : null);
        }
        values.push(JSON.stringify(item.metadata));
        paramIdx += cols;
      }

      await client.query(
        `INSERT INTO page_embeddings (page_id, chunk_index, chunk_text, embedding${withShadow ? ', embedding_next' : ''}, metadata)
         VALUES ${placeholders.join(', ')}`,
        values,
      );
    }

    // Materialize this page's average embedding for indexed kNN (#919). The
    // subquery sees the rows just inserted above (same transaction) and is a
    // single-page AVG — cheap — so the relationship computation no longer has
    // to AVG the whole page_embeddings table on every run.
    //
    // ADR-027 D2/D9.7: the averages measure AUTHORED prose only — a page of
    // screenshots must not drift toward every other screenshot page in
    // `computePageRelationships` and the duplicate detector — so derived rows
    // are excluded by `metadata.source`, the one provenance marker. An
    // image-only page therefore keeps a NULL average.
    //
    // ADR-027 D6.3: `embedding_dirty` is cleared ONLY if the page's
    // `image_analysis_revision` still equals the snapshot taken before the
    // vectors were generated. Otherwise the chunks are written (they are
    // current for the authored text) and the page stays dirty for a recompose
    // on the next pass — which spends no vision call. Neither worker can lose
    // the other's update.
    await client.query(
      `UPDATE pages SET embedding_dirty = CASE WHEN image_analysis_revision = $2 THEN FALSE ELSE embedding_dirty END,
              embedding_status = 'embedded', embedded_at = NOW(), embedding_error = NULL,
              page_avg_embedding = (SELECT AVG(embedding) FROM page_embeddings
                                     WHERE page_id = $1 AND (metadata->>'source') IS DISTINCT FROM 'image_analysis')
       WHERE id = $1`,
      [pageId, derived.revision],
    );

    if (withShadow) {
      // Shadow average only when every row carries a shadow vector — a
      // partial AVG would skew related-pages after the swap. The COUNT keeps
      // counting derived rows (D2): a derived row whose shadow embed failed
      // still blocks the average, exactly as an authored one does.
      await client.query(
        `UPDATE pages SET page_avg_embedding_next = (
           SELECT CASE WHEN COUNT(*) FILTER (WHERE embedding_next IS NULL) = 0
                       THEN AVG(embedding_next) FILTER (WHERE (metadata->>'source') IS DISTINCT FROM 'image_analysis') END
           FROM page_embeddings WHERE page_id = $1
         ) WHERE id = $1`,
        [pageId],
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof ArticleStageRefusedError) {
      policyBlockedInRun.add(pageId);
      return 0;
    }
    throw err;
  } finally {
    client.release();
  }

  logger.info({ pageId, pageTitle, chunks: allEmbeddings.length }, 'Page embedded');
  return allEmbeddings.length;
}

export const DIRTY_PAGE_BATCH_SIZE = 100;

/**
 * System lock userId used by the reembed-all worker (plan §2.3/§2.4).
 * Not a real user — acts as a second distinct key in Redis so the same
 * locking primitive can coordinate BOTH per-user triggers and the global
 * reembed-all run, preventing overlap in either direction.
 */
export const REEMBED_ALL_LOCK_USER = '__reembed_all__';

/**
 * Check if embedding processing is already running for a user.
 *
 * Plan §2.4 — bidirectional gate: returns `true` whenever EITHER
 *   1. the user's own embedding lock is held, OR
 *   2. the reembed-all system lock is held.
 *
 * Route handlers (`/embeddings/process`, `/embeddings/retry-failed`) throw
 * 409 when this returns true — updating the 409 body text to mention the
 * global reembed is a one-liner in those handlers, not this predicate.
 */
export async function isProcessingUser(userId: string): Promise<boolean> {
  const [mine, reembedAll] = await Promise.all([
    isEmbeddingLocked(userId),
    isEmbeddingLocked(REEMBED_ALL_LOCK_USER),
  ]);
  return mine || reembedAll;
}

/**
 * Options for {@link processDirtyPages}.
 */
interface ProcessDirtyPagesOpts {
  /**
   * When set, the caller has already acquired `embedding:lock:${userId}` and
   * owns its lifecycle. In that case this function must NOT attempt a second
   * `acquireEmbeddingLock(userId)` (Redis SET NX EX would fail because the
   * key is held — see issue #257 / #261: `runReembedAllJob` acquires the
   * `__reembed_all__` lock before calling this function; without this flag,
   * the inner acquire short-circuits and every eligible page stays dirty),
   * and must NOT release the lock in the `finally` — the outer caller keeps
   * ownership and releases after post-embed hooks complete.
   */
  lockAlreadyHeld?: boolean;
}

/** Why `processDirtyPages` skipped the scan; the holder stays in the server log only. */
export type ProcessDirtyPagesBackoff = 'lock_unavailable' | 'reembed_all' | 'other_lease';

export interface ProcessDirtyPagesResult {
  processed: number;
  errors: number;
  alreadyProcessing?: boolean;
  /** Present exactly when `alreadyProcessing` is true. */
  backoff?: ProcessDirtyPagesBackoff;
}

/**
 * Process all dirty pages in batches with circuit breaker resilience.
 *
 * Pages are fetched in batches of DIRTY_PAGE_BATCH_SIZE using LIMIT/OFFSET.
 * When a CircuitBreakerOpenError is detected, instead of marking the page
 * as failed, the loop waits for the breaker to recover and retries.
 *
 * An optional `onProgress` callback receives progress events for SSE streaming.
 * The run itself is global (every dirty page), but the events go to `userId`:
 * a page title appears in `currentPage` or the error list only when that
 * user may read the page under `visiblePagesPredicate`, re-checked per batch.
 * Counts stay global because they describe the worker's whole queue.
 *
 * userId is used for the Redis embedding-lock and for that title check. The
 * embedding provider is resolved via resolveUsecase('embedding').
 */
export async function processDirtyPages(
  userId: string,
  onProgress?: (event: EmbeddingProgressEvent) => void,
  opts: ProcessDirtyPagesOpts = {},
): Promise<ProcessDirtyPagesResult> {
  // When the caller already holds the lock (e.g. runReembedAllJob for the
  // `__reembed_all__` system lock), skip re-acquire / release. The inner
  // SET NX EX would fail and we'd short-circuit without doing any work.
  // In that case, snapshot the already-stored lockId from Redis so the
  // holder-epoch guard (plan §2.10) can still detect a force-release or
  // re-acquire, and skip `releaseEmbeddingLock` in the `finally` block so
  // the outer caller keeps ownership.
  let lockId: string | null;
  if (opts.lockAlreadyHeld) {
    const redis = getRedisClient();
    lockId = redis ? await redis.get(`embedding:lock:${userId}`) : null;
  } else {
    lockId = await acquireEmbeddingLock(userId);
    if (!lockId) {
      logger.warn({ userId }, 'Embedding processing already in progress for user');
      return { processed: 0, errors: 0, alreadyProcessing: true, backoff: 'lock_unavailable' };
    }
    // Issue #823 — reembed-all interlock: the per-user lock says nothing about
    // the global `__reembed_all__` system lock. A running reembed-all marks
    // ALL pages `embedding_dirty = TRUE`, so a sync-triggered (or admin-route)
    // call here would launch a competing global dirty-page scan and redundantly
    // re-embed the same pages during the heaviest operation. After acquiring
    // our own lock, back off if the reembed-all lock is held. Acquire-then-check
    // composes safely with runReembedAllJob's post-acquire TOCTOU recheck: in a
    // simultaneous-start race both sides back off rather than run concurrently.
    // (runReembedAllJob's own call uses lockAlreadyHeld and never reaches here.)
    if (userId !== REEMBED_ALL_LOCK_USER && (await isEmbeddingLocked(REEMBED_ALL_LOCK_USER))) {
      await releaseEmbeddingLock(userId, lockId);
      logger.info({ userId }, 'Reembed-all in progress — skipping competing dirty-page scan');
      return { processed: 0, errors: 0, alreadyProcessing: true, backoff: 'reembed_all' };
    }
    // Issue #914 — cross-user interlock: the per-user lock only protects a
    // single user's key, but the dirty-page scan below is GLOBAL (it selects
    // every `embedding_dirty = TRUE` page, not just this user's). If another
    // user already holds their own embedding lock, launching a second scan here
    // would redundantly re-embed the same pages the other holder is already
    // working through. After acquiring our own lock, back off if any OTHER
    // holder exists. Mirrors runReembedAllJob's post-acquire recheck: in a
    // simultaneous-start race both sides back off and retry on the next cycle.
    if (userId !== REEMBED_ALL_LOCK_USER) {
      const otherHolders = (await listActiveEmbeddingLocks()).filter(
        (l) => l.userId !== userId && l.userId !== REEMBED_ALL_LOCK_USER,
      );
      if (otherHolders.length > 0) {
        await releaseEmbeddingLock(userId, lockId);
        logger.info(
          { userId, otherHolders: otherHolders.map((l) => l.userId) },
          'Another user is already embedding — skipping competing global dirty-page scan',
        );
        return { processed: 0, errors: 0, alreadyProcessing: true, backoff: 'other_lease' };
      }
    }
  }

  await setLastEmbeddingRunAt(new Date());

  let totalProcessed = 0;
  let totalErrors = 0;
  let consecutiveFailures = 0;
  const errorList: string[] = [];
  const processedPageIds: number[] = [];

  try {
    // Fetch global chunk settings from admin_settings
    const chunkOpts = await getAdminChunkSettings();
    const recoveryTarget = await resolveUsecase('embedding').catch(() => null);
    if (recoveryTarget) await recoverPolicyBlockedStage('embedding', recoveryTarget.config.providerId, DIRTY_PAGE_BATCH_SIZE);

    // Get total count for logging purposes (global, not per-user)
    // Exclude folder-type pages which have no content to embed
    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*) as count FROM pages WHERE embedding_dirty = TRUE AND body_html IS NOT NULL AND deleted_at IS NULL AND COALESCE(page_type, 'page') != 'folder' AND ${EMBED_WORK_POLICY_SQL}`,
    );
    const countRow = countResult.rows[0];
    if (!countRow) throw new Error('Expected a row from COUNT query');
    const totalDirty = parseInt(countRow.count, 10);
    logger.info({ userId, dirtyPages: totalDirty }, 'Processing dirty pages for embedding');

    if (totalDirty === 0) {
      // SSE consumers need a terminal event even when there is no work. Without
      // it the Workers UI sees only the initial "started" event, the stream
      // closes, and the action appears to have silently done nothing.
      onProgress?.({
        type: 'complete',
        total: 0,
        completed: 0,
        failed: 0,
        percentage: 100,
        errors: [],
      });
      return { processed: 0, errors: 0 };
    }

    // Offset advances by the number of pages from each batch that remain
    // `embedding_dirty = TRUE` afterwards (failures, plus pages whose every
    // chunk-batch exceeded the model's context window). Successfully embedded
    // pages clear the flag and drop out of the WHERE filter on their own.
    let offset = 0;
    let batchAborted = false;

    // Plan §2.10 — holder-epoch write-guard: every GUARD_CHECK_EVERY pages
    // re-read the Redis lock key and compare against the lockId we originally
    // acquired. If it's missing (force-released or expired) or mismatched
    // (re-acquired by another process), break the outer loop cleanly. The
    // `finally` block's `releaseEmbeddingLock` Lua is a no-op on mismatch, so
    // no duplicate/destructive release happens.
    const GUARD_CHECK_EVERY = 20;
    let pagesProcessedSinceGuardCheck = 0;

    for (;;) {
      if (batchAborted) break;

      // Guard check — evaluated at the top of each batch iteration so it
      // always runs before the next DB query block, and in the inner page
      // loop once GUARD_CHECK_EVERY is exceeded.
      if (pagesProcessedSinceGuardCheck >= GUARD_CHECK_EVERY) {
        const redis = getRedisClient();
        if (redis) {
          try {
            // Renew-if-mine: bump the lock TTL while we still own it (issue
            // #913) so a legitimately long run never expires mid-flight, and
            // read back the current holder to detect force-release / re-acquire.
            const stillMine = await refreshEmbeddingLock(userId, lockId);
            if (stillMine !== lockId) {
              logger.warn(
                { userId, expected: lockId, actual: stillMine },
                'Embedding lock was force-released or expired — aborting worker loop',
              );
              batchAborted = true;
              break;
            }
          } catch (err) {
            logger.error({ err, userId }, 'Holder-epoch guard GET failed — continuing');
          }
        }
        pagesProcessedSinceGuardCheck = 0;
      }

      const batch = await query<{
        id: number;
        confluence_id: string;
        title: string;
        space_key: string;
        body_html: string;
        content_revision: string;
      }>(
        `SELECT id, confluence_id, title, space_key, body_html, content_revision::text
         FROM pages
         WHERE embedding_dirty = TRUE AND body_html IS NOT NULL AND deleted_at IS NULL
           AND COALESCE(page_type, 'page') != 'folder'
           AND ${EMBED_WORK_POLICY_SQL}
         ORDER BY last_modified_at DESC
         LIMIT $1 OFFSET $2`,
        [DIRTY_PAGE_BATCH_SIZE, offset],
      );

      if (batch.rows.length === 0) break;

      // Pages from this batch that are still embedding_dirty = TRUE after
      // processing (errors + all-batches-skipped pages). Drives how far the
      // LIMIT/OFFSET window advances; see the `offset +=` note below.
      let batchRemainingDirty = 0;
      const batchTotal = totalDirty; // Use totalDirty for progress percentage

      // Selection is not a claim or an admission. Claim each live snapshot
      // immediately before work rather than overwriting a whole stale batch.
      const batchPageIds = batch.rows.map((p) => p.id);

      // The reembed-all system caller consumes counts only and is no user,
      // so it gets no titles at all.
      const readableIds = onProgress && userId !== REEMBED_ALL_LOCK_USER
        ? await authorizedPageIds(userId, batchPageIds)
        : new Set<number>();
      const errorEntry = (title: string | undefined, message: string) =>
        (title ? `${title}: ${message}` : message);

      for (const page of batch.rows) {
        const shownTitle = readableIds.has(page.id) ? page.title : undefined;
        // Holder-epoch guard (plan §2.10): re-read the lock key every
        // GUARD_CHECK_EVERY pages from inside the per-page loop too, so a
        // force-release mid-batch aborts quickly rather than after the
        // whole batch completes.
        if (pagesProcessedSinceGuardCheck >= GUARD_CHECK_EVERY) {
          const redis = getRedisClient();
          if (redis) {
            try {
              // Renew-if-mine: bump the lock TTL while we still own it (issue
            // #913) so a legitimately long run never expires mid-flight, and
            // read back the current holder to detect force-release / re-acquire.
            const stillMine = await refreshEmbeddingLock(userId, lockId);
              if (stillMine !== lockId) {
                logger.warn(
                  { userId, expected: lockId, actual: stillMine },
                  'Embedding lock was force-released or expired — aborting worker loop',
                );
                batchAborted = true;
                break; // exits the inner per-page loop
              }
            } catch (err) {
              logger.error({ err, userId }, 'Holder-epoch guard GET failed — continuing');
            }
          }
          pagesProcessedSinceGuardCheck = 0;
        }

        let article: EmbeddingArticle | null;
        try {
          article = await claimEmbeddingArticle(await captureEmbeddingArticle(page.id, page.title, page.space_key, page.body_html));
        } catch (err) {
          if (!(err instanceof ArticleStageRefusedError)) throw err;
          article = null;
        }
        if (!article) { batchRemainingDirty++; continue; }
        const workOpts = { ...chunkOpts, article, contentRevision: page.content_revision };
        const settleFailure = async (error: unknown): Promise<boolean> => settleEmbeddingArticle(article, async (client) => {
          await client.query(`UPDATE pages SET embedding_status = 'failed', embedding_error = $2 WHERE id = $1`,
            [page.id, toUserFacingEmbeddingError(error)]);
        });
        try {

          policyBlockedInRun.delete(page.id);
          const embeddedChunks = await embedPage(userId, page.id, page.title, page.space_key, page.body_html, workOpts);
          if (policyBlockedInRun.has(page.id)) {
            // Parked by the article AI policy: not a success, not a failure.
            // The row left the work predicate (or is re-checked next pass),
            // so the window advances past it exactly as for a still-dirty page.
            policyBlockedInRun.delete(page.id);
            batchRemainingDirty++;
            pagesProcessedSinceGuardCheck++;
            continue;
          }
          // embedPage returns 0 without throwing when every chunk-batch was
          // skipped for exceeding the context window — the page stays
          // embedding_dirty = TRUE, so it must be skipped past or the same
          // window is re-fetched forever. (An empty/short page also returns 0
          // but has already cleared its dirty flag; counting it here at worst
          // nudges a few still-dirty pages to the next cycle — self-correcting.)
          if (embeddedChunks === 0) batchRemainingDirty++;
          totalProcessed++;
          pagesProcessedSinceGuardCheck++;
          processedPageIds.push(page.id);
          consecutiveFailures = 0; // Reset on success

          // Report progress
          if (onProgress) {
            onProgress({
              type: 'progress',
              total: batchTotal,
              completed: totalProcessed,
              failed: totalErrors,
              currentPage: shownTitle,
              percentage: Math.round((totalProcessed + totalErrors) / batchTotal * 100),
            });
          }

          // Inter-page delay to reduce server pressure
          await sleep(INTER_PAGE_DELAY_MS);
        } catch (err) {
          // Circuit breaker open: wait for recovery instead of marking page as failed
          if (isCircuitBreakerError(err)) {
            let cbRetries = 0;
            let cbSuccess = false;

            while (cbRetries < MAX_CIRCUIT_BREAKER_RETRIES) {
              const nextRetry = await getEmbedBreakerNextRetryTime();
              const waitMs = nextRetry !== null
                ? Math.max(nextRetry - Date.now() + CIRCUIT_BREAKER_WAIT_BUFFER_MS, CIRCUIT_BREAKER_WAIT_BUFFER_MS)
                : CIRCUIT_BREAKER_WAIT_BUFFER_MS;

              logger.warn(
                { userId, pageId: page.id, waitMs, attempt: cbRetries + 1 },
                'Circuit breaker open, waiting for recovery...',
              );

              if (onProgress) {
                onProgress({
                  type: 'waiting',
                  total: batchTotal,
                  completed: totalProcessed,
                  failed: totalErrors,
                  currentPage: shownTitle,
                  percentage: Math.round((totalProcessed + totalErrors) / batchTotal * 100),
                  reason: `Circuit breaker open, waiting ${Math.round(waitMs / 1000)}s for recovery (attempt ${cbRetries + 1}/${MAX_CIRCUIT_BREAKER_RETRIES})`,
                });
              }

              await sleep(waitMs);
              cbRetries++;

              // Try embedding again
              try {
                policyBlockedInRun.delete(page.id);
                const embeddedChunks = await embedPage(userId, page.id, page.title, page.space_key, page.body_html, workOpts);
                if (policyBlockedInRun.has(page.id)) {
                  policyBlockedInRun.delete(page.id);
                  batchRemainingDirty++;
                  pagesProcessedSinceGuardCheck++;
                  cbSuccess = true;
                  break;
                }
                // See the note on the initial embedPage call: a 0 return means
                // every chunk-batch was skipped, leaving the page dirty.
                if (embeddedChunks === 0) batchRemainingDirty++;
                totalProcessed++;
                pagesProcessedSinceGuardCheck++;
                processedPageIds.push(page.id);
                consecutiveFailures = 0;
                cbSuccess = true;

                if (onProgress) {
                  onProgress({
                    type: 'progress',
                    total: batchTotal,
                    completed: totalProcessed,
                    failed: totalErrors,
                    currentPage: shownTitle,
                    percentage: Math.round((totalProcessed + totalErrors) / batchTotal * 100),
                  });
                }

                await sleep(INTER_PAGE_DELAY_MS);
                break; // Success, move to next page
              } catch (retryErr) {
                if (!isCircuitBreakerError(retryErr)) {
                  // Different error, mark as failed and move on. The raw provider
                  // text stays in the server log below; the user-facing column and
                  // SSE progress get a sanitized, category-based message only.
                  logger.error({ err: retryErr, pageId: page.id }, 'Failed to embed page after circuit breaker recovery');
                  if (!(await settleFailure(retryErr))) {
                    batchRemainingDirty++;
                    cbSuccess = true;
                    break;
                  }
                  totalErrors++;
                  batchRemainingDirty++;
                  consecutiveFailures++;
                  errorList.push(errorEntry(shownTitle, toUserFacingEmbeddingError(retryErr)));
                  cbSuccess = true; // Mark as handled (failed, but handled)
                  break;
                }
                // Still circuit breaker -- will loop to wait again
              }
            }

            // Exhausted circuit breaker retries -- stop the entire embedding job
            if (!cbSuccess) {
              logger.error(
                { userId, retriesExhausted: cbRetries },
                'Circuit breaker not recovering after max retries, stopping embedding batch',
              );
              batchAborted = true;
              break; // Exit the inner for loop
            }

            continue; // handled by circuit breaker path
          }

          // Non-circuit-breaker error: mark page as failed. The raw provider text
          // stays in the server log above; the user-facing column and SSE progress
          // get a sanitized, category-based message only.
          logger.error({ err, pageId: page.id }, 'Failed to embed page');
          if (!(await settleFailure(err))) {
            batchRemainingDirty++;
            continue;
          }
          totalErrors++;
          batchRemainingDirty++;
          pagesProcessedSinceGuardCheck++;
          consecutiveFailures++;
          errorList.push(errorEntry(shownTitle, toUserFacingEmbeddingError(err)));

          // Pause after too many consecutive failures to let the server recover
          if (consecutiveFailures >= CONSECUTIVE_FAILURE_PAUSE_THRESHOLD) {
            logger.warn(
              { userId, consecutiveFailures },
              `${consecutiveFailures} consecutive embedding failures, pausing for ${CONSECUTIVE_FAILURE_PAUSE_MS / 1000}s`,
            );

            if (onProgress) {
              onProgress({
                type: 'paused',
                total: batchTotal,
                completed: totalProcessed,
                failed: totalErrors,
                percentage: Math.round((totalProcessed + totalErrors) / batchTotal * 100),
                reason: `${consecutiveFailures} consecutive failures, pausing ${CONSECUTIVE_FAILURE_PAUSE_MS / 1000}s`,
              });
            }

            await sleep(CONSECUTIVE_FAILURE_PAUSE_MS);
            consecutiveFailures = 0; // Reset after pause
          }

          // Report progress even on failure
          if (onProgress) {
            onProgress({
              type: 'progress',
              total: batchTotal,
              completed: totalProcessed,
              failed: totalErrors,
              currentPage: shownTitle,
              percentage: Math.round((totalProcessed + totalErrors) / batchTotal * 100),
            });
          }
        } finally {
          // A refusal or exhausted breaker leaves work eligible, never stuck
          // in progress. A successor row/claim makes this a no-op.
          await settleEmbeddingArticle(article, async (client) => {
            await client.query(`UPDATE pages SET embedding_status = 'not_embedded', embedding_error = NULL
              WHERE id = $1 AND embedding_status = 'embedding'`, [page.id]);
          });
        }
      }

      // Advance the offset past every page from this batch that is still dirty,
      // so the next LIMIT/OFFSET window doesn't re-read them. That's the errored
      // pages plus the pages whose every chunk-batch was skipped for exceeding
      // the model's context window (embedPage returns 0 but leaves the page
      // embedding_dirty = TRUE). Counting only errors would livelock: an
      // all-skip page never throws, so a full batch of them would re-fetch the
      // same window forever. Successfully embedded pages clear the flag and drop
      // out of the WHERE filter on their own.
      offset += batchRemainingDirty;

      // If the batch was smaller than the batch size, we've reached the end
      if (batch.rows.length < DIRTY_PAGE_BATCH_SIZE) break;
    }

    // Send completion event
    if (onProgress) {
      onProgress({
        type: 'complete',
        total: totalDirty,
        completed: totalProcessed,
        failed: totalErrors,
        percentage: totalDirty > 0 ? Math.round((totalProcessed + totalErrors) / totalDirty * 100) : 100,
        errors: errorList.slice(0, 20),
      });
    }
  } finally {
    // Only release when we acquired the lock ourselves. When
    // `opts.lockAlreadyHeld` is set, the outer caller (e.g.
    // `runReembedAllJob`) owns the lock's lifecycle and will release after
    // post-embed hooks complete.
    if (!opts.lockAlreadyHeld && lockId) {
      await releaseEmbeddingLock(userId, lockId);
    }
  }

  // Post-embed hook: recompute nearest-neighbor relationships (incremental)
  if (totalProcessed > 0) {
    try {
      await computePageRelationships(processedPageIds);
      // Invalidate cached graph data so the next request reflects new
      // relationships. page_relationships is shared, so clear every user's
      // graph cache — not just this run's user (#915).
      await invalidateGraphCache();
    } catch (err) {
      logger.error({ err, userId }, 'Failed to compute page relationships after embedding');
    }
  }

  return { processed: totalProcessed, errors: totalErrors };
}

/**
 * Reset all failed embeddings back to 'not_embedded' so they can be retried.
 * Returns the number of pages reset.
 */
export async function resetFailedEmbeddings(): Promise<number> {
  const result = await query(
    `UPDATE pages
     SET embedding_dirty = TRUE, embedding_status = 'not_embedded', embedding_error = NULL
     WHERE embedding_status = 'failed' AND deleted_at IS NULL`,
  );

  const count = result.rowCount ?? 0;
  logger.info({ resetCount: count }, 'Reset failed embeddings for retry');
  return count;
}

/**
 * Compute nearest-neighbor page relationships using pgvector cosine similarity.
 * Uses average embedding per page, then finds top-K neighbors for each page.
 * Also computes label-overlap edges.
 * Tables are shared (no user_id).
 */
export async function computePageRelationships(changedPageIds?: number[]): Promise<number> {
  const TOP_K = 5;
  const SIMILARITY_THRESHOLD = 0.4; // cosine similarity (1 - cosine_distance) — lowered from 0.7 to surface more connections in small corpora

  // Resolved BEFORE the checkout, never between BEGIN and the SET LOCAL: on a
  // cache miss `efSearchFor` reads `admin_settings` on this same pool, and a
  // transaction that asks its own pool for a second connection while holding
  // one stalls for `connectionTimeoutMillis` under load — here inside a
  // 120s-`statement_timeout` transaction (review r1).
  const efSearch = await efSearchFor(TOP_K);

  // Semantic and deterministic writers share one transaction lock.
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL statement_timeout = 120000'); // 2 min max for relationship computation
    // Lock sources and possible neighbors before touching relationship rows.
    // Policy purge already owns its page row before deleting edges, so this
    // order prevents an old MVCC average from recreating a purged edge.
    await client.query('SELECT id FROM pages ORDER BY id FOR SHARE');
    await client.query('SELECT pg_advisory_xact_lock($1)', [RELATIONSHIP_ADVISORY_LOCK_ID]);
    // The LATERAL kNN below is served by idx_pages_page_avg_embedding_hnsw, so
    // it is governed by hnsw.ef_search exactly as the RAG vector leg is. Without
    // this it ran at PostgreSQL's default 40 while retrieval ran at >= 100 — one
    // corpus, two recall settings, and the lower one on the path that filters
    // AFTER the index scan (`deleted_at IS NULL`, `p2.id != s.page_id`,
    // `page_avg_embedding IS NOT NULL`), where every discarded row comes off the
    // returned budget. A shortfall here is silent: a neighbour the walk never
    // visits is an edge that never reaches page_relationships, so the graph and
    // the related-page suggestions are just thinner than they should be. This is
    // the SAME arithmetic vectorSearch uses (#1113 folded this path into its
    // tuning scope); TOP_K sits far below the floor, so it resolves to the
    // configured `rag_ef_search` floor today (#1285) and keeps its 2x headroom
    // if TOP_K is ever raised.
    await client.query(`SET LOCAL hnsw.ef_search = ${efSearch}`);

    // Delete only affected relationships when changedPageIds provided, otherwise full recompute
    if (changedPageIds && changedPageIds.length > 0) {
      // #916: embedding_similarity edges are DIRECTED — page_id_1 is the source
      // (a re-embedded page), page_id_2 its KNN neighbour. Only the source-side
      // edges are re-inserted below (LATERAL join keyed on a.page_id), so a
      // both-sides delete would drop reverse edges Y→X owned by an unchanged
      // page Y and never rebuild them. Scope this delete to the source side.
      await client.query(
        `DELETE FROM page_relationships
         WHERE relationship_type = 'embedding_similarity' AND page_id_1 = ANY($1)`,
        [changedPageIds],
      );
    } else {
      await client.query("DELETE FROM page_relationships WHERE relationship_type = 'embedding_similarity'");
    }

    // Compute embedding similarity edges using pgvector <=> operator.
    // The per-page average embedding is materialized on pages.page_avg_embedding
    // (migration 083) and served from an HNSW index, so each source page runs a
    // bounded top-K index probe instead of the old whole-table AVG + exact
    // pairwise scan that timed out at scale (#919). When changedPageIds is
    // provided only those pages are sources, so an incremental sync costs
    // O(changed) index probes.
    const useIncremental = changedPageIds && changedPageIds.length > 0;
    const similarityResult = await client.query<{ page_id_1: number; page_id_2: number; score: number }>(
      `WITH sources AS (
         SELECT p.id AS page_id, p.page_avg_embedding AS avg_embedding
         FROM pages p
         WHERE p.deleted_at IS NULL
           AND p.ai_policy IN ('all', 'local_only')
           AND p.page_avg_embedding IS NOT NULL
           AND ($3::int[] IS NULL OR p.id = ANY($3))
       ),
       neighbors AS (
         SELECT
           s.page_id AS page_id_1,
           b.id AS page_id_2,
           (1 - (s.avg_embedding <=> b.page_avg_embedding)) AS score
         FROM sources s
         CROSS JOIN LATERAL (
           SELECT p2.id, p2.page_avg_embedding
           FROM pages p2
           WHERE p2.deleted_at IS NULL
             AND p2.ai_policy IN ('all', 'local_only')
             AND p2.page_avg_embedding IS NOT NULL
             AND p2.id != s.page_id
           ORDER BY s.avg_embedding <=> p2.page_avg_embedding
           LIMIT $1
         ) b
         WHERE (1 - (s.avg_embedding <=> b.page_avg_embedding)) >= $2
       )
       INSERT INTO page_relationships (page_id_1, page_id_2, relationship_type, score)
       SELECT page_id_1, page_id_2, 'embedding_similarity', score
       FROM neighbors
       ON CONFLICT (page_id_1, page_id_2, relationship_type) DO UPDATE
         SET score = EXCLUDED.score, created_at = NOW()
       RETURNING page_id_1, page_id_2, score`,
      [TOP_K, SIMILARITY_THRESHOLD, useIncremental ? changedPageIds : null],
    );

    const deterministicEdges = await materializeDeterministicRelationships(
      client, useIncremental ? changedPageIds : null,
    );

    await client.query('COMMIT');

    const totalEdges = similarityResult.rows.length + deterministicEdges;
    logger.info(
      { embeddingSimilarity: similarityResult.rows.length, deterministicEdges },
      'Page relationships computed',
    );
    return totalEdges;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Get embedding status scoped to the pages the user can see — the same
 * predicate as the pages list route (tree additionally merges legacy
 * local-space keys):
 *   - Confluence pages from RBAC-accessible spaces
 *   - shared standalone articles (visible to all)
 *   - the caller's own private standalone articles
 * Keeps the dashboard KPI counts consistent with what the sidebar tree shows
 * (previously standalone articles never counted because only `space_key =
 * ANY(rbac spaces)` was applied, so regular users saw "0 total").
 */
export async function getEmbeddingStatus(userId: string): Promise<EmbeddingStatus> {
  const statusSpaces = await getUserAccessibleSpaces(userId);
  // Static SQL fragment shared by the four COUNT queries below; all user
  // input flows through the $1/$2 parameters.
  const visibleWhere = `${visiblePagesPredicate(1, 2)} AND cp.deleted_at IS NULL`;
  const visibleParams = [statusSpaces, userId];
  const [totalResult, dirtyResult, embeddingResult, embeddedPagesResult, isProcessing, resolvedEmbedding, lastRunAt] = await Promise.all([
    query<{ count: string; total: number; policy_none: number; provider_not_local: number; unknown: number }>(
      `SELECT COUNT(*) as count,
        COUNT(*) FILTER (WHERE cp.embedding_status = 'policy_blocked')::int AS total,
        COUNT(*) FILTER (WHERE cp.embedding_status = 'policy_blocked' AND cp.ai_policy = 'none')::int AS policy_none,
        COUNT(*) FILTER (WHERE cp.embedding_status = 'policy_blocked' AND cp.ai_policy = 'local_only')::int AS provider_not_local,
        COUNT(*) FILTER (WHERE cp.embedding_status = 'policy_blocked' AND cp.ai_policy NOT IN ('none','local_only'))::int AS unknown
       FROM pages cp WHERE ${visibleWhere}`,
      visibleParams,
    ),
    query<{ count: string }>(
      `SELECT COUNT(*) as count FROM pages cp
       WHERE ${visibleWhere}
         AND cp.embedding_dirty = TRUE`,
      visibleParams,
    ),
    query<{ count: string }>(
      `SELECT COUNT(*) as count FROM page_embeddings pe
       JOIN pages cp ON pe.page_id = cp.id
       WHERE ${visibleWhere}`,
      visibleParams,
    ),
    query<{ count: string }>(
      `SELECT COUNT(DISTINCT pe.page_id) as count FROM page_embeddings pe
       JOIN pages cp ON pe.page_id = cp.id
       WHERE ${visibleWhere}`,
      visibleParams,
    ),
    isEmbeddingLocked(userId),
    resolveUsecase('embedding').catch(() => null),
    getLastEmbeddingRunAt(),
  ]);

  const totalRow = totalResult.rows[0];
  const blockedRow = totalRow;
  const embeddedPagesRow = embeddedPagesResult.rows[0];
  const dirtyRow = dirtyResult.rows[0];
  const embeddingRow = embeddingResult.rows[0];
  if (!totalRow || !embeddedPagesRow || !dirtyRow || !embeddingRow) {
    throw new Error('Expected a row from COUNT query');
  }

  return {
    policyBlockedPages: blockedRow?.total ?? 0,
    policyBlockedReasons: { policy_none: blockedRow?.policy_none ?? 0,
      provider_not_local: blockedRow?.provider_not_local ?? 0, unknown: blockedRow?.unknown ?? 0 },
    totalPages: parseInt(totalRow.count, 10),
    embeddedPages: parseInt(embeddedPagesRow.count, 10),
    dirtyPages: parseInt(dirtyRow.count, 10),
    totalEmbeddings: parseInt(embeddingRow.count, 10),
    isProcessing,
    lastRunAt: lastRunAt ? lastRunAt.toISOString() : null,
    model: resolvedEmbedding?.model ?? '',
  };
}

/**
 * #1116 mutual exclusion for EVERY whole-corpus re-embed, whatever the
 * entrypoint. Round 7 guarded `enqueueReembedAll`; round 8 found three more
 * doors to the same room — `reEmbedAll()` (the embedding-rescan admin
 * routes) and the chunk-settings change that marks the whole corpus dirty.
 *
 * During `swapped` any of them replaces every row with one whose
 * `embedding_prev` is NULL, and the rollback that deletes NULL-vector rows
 * would then EMPTY the corpus rather than restore it — the exact opposite of
 * the runbook's promise. During `active` they race the backfill for the same
 * rows. The refusal carries a statusCode because these routes have no error
 * mapping of their own, so it answers 409 instead of a masked 500.
 */
export async function assertNoShadowMigration(): Promise<void> {
  await refuseDuringShadowMigration((status) => status !== null);
}

/**
 * The narrower guard, for BOUNDED user-initiated re-embeds — today
 * `POST /pages/bulk/embed`, which is authenticate-only and can dirty up to
 * 5000 pages. Those are harmless while the backfill runs, because `embedPage`
 * dual-writes both columns. After the swap they are not: the rows they write
 * have no `embedding_prev`, so a rollback re-dirties exactly those pages and
 * search loses them until the normal pipeline catches up — the rollback's
 * "old model serves again immediately" quietly stops being true for that
 * slice (review r9). Refusing in every state would block an ordinary,
 * non-admin action for a backfill window that can run for hours, so this one
 * refuses only inside the window it can actually damage.
 */
export async function assertShadowRollbackWindowClear(): Promise<void> {
  await refuseDuringShadowMigration((status) => status === 'swapped');
}

async function refuseDuringShadowMigration(
  refuses: (status: string | null) => boolean,
): Promise<void> {
  const state = await getShadowMigrationState();
  if (refuses(state?.status ?? null)) {
    const err = new Error(
      state?.status === 'swapped'
        ? 'A shadow embedding migration has swapped and is awaiting validation — re-embedding these pages now would drop them from the rollback. Try again once it is cleaned up or rolled back (#1116).'
        : 'A shadow migration is in progress — swap, roll it back or clean it up before re-embedding the corpus (#1116)',
    ) as Error & { statusCode: number };
    err.statusCode = 409;
    throw err;
  }
}

/**
 * Re-embed all pages (admin action).
 */
export async function reEmbedAll(): Promise<void> {
  await assertNoShadowMigration();
  // Issue #917 — do NOT wipe the whole index up front. `embedPage` atomically
  // replaces each page's embeddings inside its own transaction (Phase 2), so
  // marking every page dirty and re-embedding page by page shrinks-then-grows
  // the index incrementally and RAG vector search never sees an empty window.
  // A blanket `DELETE FROM page_embeddings` here would black out search for the
  // entire multi-hour run. This mirrors `runReembedAllJob`, which also relies
  // on per-page replacement rather than an up-front delete.
  // A `none` page has nothing to re-embed and must not be re-queued (its
  // status stays `policy_blocked`); admission would refuse it anyway, but
  // re-selecting it every run would be churn the status surfaces miscount.
  await query(`UPDATE pages SET embedding_dirty = TRUE, embedding_status = 'not_embedded', embedded_at = NULL, embedding_error = NULL WHERE ai_policy IN ('all', 'local_only') AND deleted_at IS NULL AND embedding_status IS DISTINCT FROM 'policy_blocked'`);
  logger.info('All pages marked dirty for incremental re-embedding');

  // Use a system user ID for provider selection (pick any active user with settings)
  const usersResult = await query<{ user_id: string }>(
    'SELECT user_id FROM user_settings WHERE confluence_url IS NOT NULL LIMIT 1',
  );
  const systemUserId = usersResult.rows[0]?.user_id ?? 'system';

  await processDirtyPages(systemUserId);
}

/**
 * Enqueue a re-embed job for all pages. When `newDimensions` is supplied it
 * atomically TRUNCATEs `page_embeddings`, rewrites the pgvector column type,
 * updates the `embedding_dimensions` admin setting, and rebuilds the HNSW
 * index before returning the job id.
 *
 * Plan §2.3: the BullMQ worker registered under the `reembed-all` queue
 * actually runs the embedding loop. Fixed `jobId='reembed-all'` + our
 * `enqueueJob` lazy-removal workaround gives "collapse concurrent POSTs,
 * re-run cleanly after completion" (issue #257 Q3).
 */
export async function enqueueReembedAll(
  opts: { newDimensions?: number } = {},
): Promise<string> {
  // Fixed id — concurrent POSTs collapse onto the same BullMQ record.
  const jobId = 'reembed-all';

  await assertNoShadowMigration();

  if (opts.newDimensions !== undefined) {
    // pgvector type args must be literal — validate strictly before interpolation.
    const n = Math.floor(opts.newDimensions);
    if (!Number.isFinite(n) || n < 1 || n > 16000) {
      throw new Error(
        `refused dimension change to non-integer or out-of-range value: ${opts.newDimensions}`,
      );
    }
    // pgvector index tiers, from the one shared statement of the rule
    // (`core/db/vector-column-tier.ts`, hoisted in #1115). Large open-source
    // models like qwen3-embedding:4b (2560) or :8b (4096) can't fit HNSW on
    // plain vector; falling back to halfvec or seq-scan keeps them usable.
    const { columnType, opclass } = columnTypeFor(n);
    // pages.page_avg_embedding (#919) must stay the same type/dimension as
    // page_embeddings.embedding so embedPage's `AVG(embedding)` assigns cleanly,
    // and its HNSW index uses the matching opclass.
    const indexSql = opclass
      ? `CREATE INDEX idx_page_embeddings_hnsw ON page_embeddings USING hnsw (embedding ${opclass}) ${HNSW_PARAMS}`
      : null;
    const avgIndexSql = opclass
      ? `CREATE INDEX idx_pages_page_avg_embedding_hnsw ON pages USING hnsw (page_avg_embedding ${opclass}) ${HNSW_PARAMS}`
      : null;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`TRUNCATE page_embeddings`);
      // Order matters — mirrors migration 048's DROP → ALTER → CREATE. If we
      // ALTER COLUMN TYPE while the old HNSW index (tied to the old opclass,
      // e.g. vector_cosine_ops) still exists, Postgres tries to rebuild the
      // index on the new type — which fails when (a) the new type is halfvec
      // and the opclass only accepts vector, or (b) the new dim is >2000.
      // Dropping the index first disentangles the ALTER from the rebuild.
      await client.query(`DROP INDEX IF EXISTS idx_page_embeddings_hnsw`);
      await client.query(`DROP INDEX IF EXISTS idx_pages_page_avg_embedding_hnsw`);
      await client.query(
        `ALTER TABLE page_embeddings ALTER COLUMN embedding TYPE ${columnType}`,
      );
      // Keep pages.page_avg_embedding in lockstep with the new dimension (#919).
      // page_embeddings was just truncated and every page is re-embedded below,
      // so discard the now stale/wrong-dimension averages with USING NULL.
      await client.query(
        `ALTER TABLE pages ALTER COLUMN page_avg_embedding TYPE ${columnType} USING NULL`,
      );
      await client.query(
        `INSERT INTO admin_settings (setting_key, setting_value, updated_at)
         VALUES ('embedding_dimensions', $1, NOW())
         ON CONFLICT (setting_key) DO UPDATE
           SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
        [String(n)],
      );
      if (indexSql) {
        await client.query(indexSql);
        if (avgIndexSql) await client.query(avgIndexSql);
      } else {
        logger.warn(
          { dimensions: n },
          'embedding dimensions exceed pgvector HNSW limit on halfvec (4000); skipping index. Vector queries will use sequential scan — expect slower retrieval on large knowledge bases.',
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  // Plan §2.3 Q2 — include currently-held per-user lock userIds as hints
  // in the job payload so the worker can surface them in its initial
  // "waiting-on-user-locks" progress event without a second Redis round-trip.
  const heldBy = (await listActiveEmbeddingLocks())
    .map((l) => l.userId)
    .filter((id) => id !== REEMBED_ALL_LOCK_USER);

  // Plan §2.3 Q4 — retention read per-enqueue so runtime admin changes take
  // effect on the next run (existing queued jobs carry the old retention).
  const retention = await getReembedHistoryRetention();

  await enqueueJob(
    'reembed-all',
    { triggeredAt: new Date().toISOString(), heldBy },
    { jobId, removeOnComplete: retention, removeOnFail: retention },
  );
  return jobId;
}

/**
 * BullMQ worker entry point — registered in `core/services/queue-service.ts`
 * (plan §2.2). Runs a global re-embed of every non-folder, non-deleted page.
 *
 * Coordination (plan §2.3 Q2):
 *   - Before starting, polls `listActiveEmbeddingLocks()` and waits (up to
 *     `REEMBED_WAIT_LOCKS_MS`, default 10 min) until no per-user locks are
 *     held. Emits `{ phase: 'waiting-on-user-locks', heldBy }` progress
 *     events so the admin UI can show who we're blocked on.
 *   - Acquires the system lock `embedding:lock:__reembed_all__`. While held,
 *     `isProcessingUser` returns true for ALL users — per-user triggers
 *     (`/embeddings/process`) see a 409 until the run completes.
 *
 * Idempotency (plan §2.3 Q3):
 *   - `enqueueReembedAll` uses the fixed jobId `reembed-all` +
 *     `enqueueJob`'s lazy-removal workaround so concurrent POSTs collapse
 *     and post-completion POSTs start a fresh run.
 *
 * Progress throttling (plan §2.3 / §6 acceptance):
 *   - The per-page `processDirtyPages` callback updates BullMQ progress
 *     every 100 pages (or on 100%).
 */
export async function runReembedAllJob(job: Job): Promise<string> {
  // Guard against a garbage env value: a NaN timeout makes the
  // `Date.now() - waitStart > WAIT_LOCKS_TIMEOUT_MS` check below always false,
  // so the wait loop would never time out (silent hang).
  const WAIT_LOCKS_TIMEOUT_MS = safeIntOr(process.env.REEMBED_WAIT_LOCKS_MS, 600_000);
  const POLL_INTERVAL_MS = 3_000;

  // Wait-on-locks loop — exit when no per-user lock (other than our own
  // system lock) remains, or timeout.
  const waitStart = Date.now();
  for (;;) {
    const held = (await listActiveEmbeddingLocks())
      .filter((l) => l.userId !== REEMBED_ALL_LOCK_USER)
      .map((l) => l.userId);
    if (held.length === 0) break;
    if (Date.now() - waitStart > WAIT_LOCKS_TIMEOUT_MS) {
      throw new Error(
        `reembed-all aborted: per-user embedding locks still held after ` +
        `${Math.round(WAIT_LOCKS_TIMEOUT_MS / 60_000)}m by: ${held.join(', ')}`,
      );
    }
    await job.updateProgress({
      phase: 'waiting-on-user-locks',
      heldBy: held,
      waitedMs: Date.now() - waitStart,
    });
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }

  const lockId = await acquireEmbeddingLock(REEMBED_ALL_LOCK_USER);
  if (!lockId) {
    // Lost the race between the wait-loop and acquire — another worker is
    // already running this job. Return a sentinel the admin UI can render.
    return 'already-running';
  }

  // Close the TOCTOU window between the wait-loop and the acquire above:
  // a user could have called `processDirtyPages` (taking their own
  // `embedding:lock:${userId}`) in the milliseconds between the loop's
  // final `held.length === 0` check and our `acquireEmbeddingLock`. If so,
  // two writers would now scan `pages WHERE embedding_dirty = TRUE` in
  // parallel. Release our system lock and return a sentinel so BullMQ's
  // retry policy (or a manual re-trigger) can re-enter the wait-loop
  // cleanly rather than running concurrently.
  const postAcquire = (await listActiveEmbeddingLocks()).filter(
    (l) => l.userId !== REEMBED_ALL_LOCK_USER,
  );
  if (postAcquire.length > 0) {
    await releaseEmbeddingLock(REEMBED_ALL_LOCK_USER, lockId);
    logger.warn(
      { heldBy: postAcquire.map((l) => l.userId) },
      'reembed-all: per-user lock appeared between wait-loop and acquire — releasing system lock and backing off',
    );
    return 'already-running';
  }

  try {
    // Mark every eligible page dirty (matches processDirtyPages' filter).
    await query(
      `UPDATE pages
          SET embedding_dirty = TRUE,
              embedding_status = 'not_embedded',
              embedded_at = NULL,
              embedding_error = NULL
        WHERE deleted_at IS NULL
          AND ai_policy IN ('all', 'local_only')
          AND embedding_status IS DISTINCT FROM 'policy_blocked'
          AND COALESCE(page_type, 'page') != 'folder'`,
    );

    const countRow = await query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM pages
        WHERE embedding_dirty = TRUE AND deleted_at IS NULL
          AND COALESCE(page_type, 'page') != 'folder'`,
    );
    const total = parseInt(countRow.rows[0]?.c ?? '0', 10);
    await job.updateProgress({ total, processed: 0, failed: 0, phase: 'started' });

    let processed = 0;
    let failed = 0;
    // `lockAlreadyHeld: true` — we already own the `__reembed_all__` lock
    // above. Without this, `processDirtyPages`'s inner `acquireEmbeddingLock`
    // would SET NX against the held key, fail, and short-circuit with
    // `alreadyProcessing: true`, marking every page dirty but embedding none.
    await processDirtyPages(
      REEMBED_ALL_LOCK_USER,
      (evt) => {
        if (evt.type === 'progress') {
          processed = evt.completed;
          failed = evt.failed;
          // Throttle: every 100 (processed + failed) pages, or on 100%.
          if ((processed + failed) % 100 === 0 || evt.percentage === 100) {
            void job.updateProgress({ total, processed, failed, phase: 'embedding' });
          }
        }
      },
      { lockAlreadyHeld: true },
    );

    await job.updateProgress({ total, processed, failed, phase: 'complete' });
    return `processed=${processed} failed=${failed} total=${total}`;
  } finally {
    await releaseEmbeddingLock(REEMBED_ALL_LOCK_USER, lockId);
  }
}
