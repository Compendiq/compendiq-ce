/**
 * Admin visibility for the `body_text` backfill (#2115, #2116).
 *
 * Two read responses and the answers of the pass request. Neither read
 * carries page text. Only the state row describes the job. Recorded
 * failures and claims that lost contact are separate observations, not
 * evidence of who holds the lease. A list response is
 * complete in itself: its rows, its count, its coverage and its time come
 * from one snapshot.
 */
import { z } from 'zod';
import { PagePrimaryKeySchema } from './page-id.js';

/**
 * The two fixed whole-page limits (D12). A page with more copies to correct,
 * or more corrected text, than this is not repaired (`page_too_large`).
 */
export const BODY_TEXT_BACKFILL_LIMITS = Object.freeze({
  maxAffectedCopies: 200,
  maxCorrectedMib: 64,
});

const pageId = z.number().int().positive().max(2_147_483_647);
const nonNegative = z.number().int().nonnegative();
const timestamp = z.string().datetime();

/** Why a whole page was left unrepaired. */
export const BodyTextBackfillReasonSchema = z.enum([
  'paired_exempt', 'identity_conflict', 'unindexable', 'page_too_large',
]);
export type BodyTextBackfillReason = z.infer<typeof BodyTextBackfillReasonSchema>;

export const BodyTextBackfillCounterSchema = z.enum([
  'repaired', 'current', 'diverged', 'no_ampersand', 'no_text', 'oversized', 'unevaluable',
  'frozen', 'baseline_referenced', 'paired_exempt', 'identity_conflict', 'unindexable',
  'owners', 'gone', 'busy', 'changed', 'page_too_large',
]);
export type BodyTextBackfillCounterName = z.infer<typeof BodyTextBackfillCounterSchema>;

const counters = z.record(BodyTextBackfillCounterSchema, nonNegative);

/** What the job is, derived from the state row and its lease alone. */
export const BodyTextBackfillConditionSchema = z.enum([
  'invalid', 'not_started', 'running', 'stalled', 'paused', 'retrying', 'waiting', 'done',
]);
export type BodyTextBackfillCondition = z.infer<typeof BodyTextBackfillConditionSchema>;

/**
 * What a list response covers. `unknown`: the list is not known to match the
 * pages (no pass of a backend that maintains it has run, or another backend
 * has written the job state since). `partial`: such a pass is rebuilding it.
 * `complete`: every page has been visited since `sincePass`.
 */
export const BodyTextBackfillListCoverageSchema = z.object({
  status: z.enum(['unknown', 'partial', 'complete']),
  sincePass: z.number().int().positive().nullable(),
  scannedPass: z.number().int().positive().nullable(),
}).strict();
export type BodyTextBackfillListCoverage = z.infer<typeof BodyTextBackfillListCoverageSchema>;

/**
 * The id of a history row as PostgreSQL prints it (`page_versions.id::text`):
 * 8-4-4-4-12 lower-case hex digits. The column is a `uuid` with no rule on
 * its version or variant bits (a restored or imported row keeps its id), so
 * this is deliberately not `z.uuid()`, which accepts RFC 4122 patterns only.
 */
const snapshotId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** A copy of a page: one of its two page columns or a history row id. */
const copyName = z.union([z.enum(['published', 'draft']), snapshotId]);

export const BodyTextBackfillWitnessKindSchema = z.enum([
  'baseline_snapshot', 'text_only_snapshot', 'frozen_page_text', 'other_copy',
]);
export type BodyTextBackfillWitnessKind = z.infer<typeof BodyTextBackfillWitnessKindSchema>;

/** What a whole-page decision rests on: copy names, ids and sizes only. */
export const BodyTextBackfillOutcomeBasisSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('witness'), witness: copyName, witnessKind: BodyTextBackfillWitnessKindSchema, member: copyName,
  }).strict(),
  z.object({ kind: z.literal('equal_text_split'), members: z.tuple([copyName, copyName]) }).strict(),
  z.object({ kind: z.literal('identity_slot'), slot: snapshotId }).strict(),
  z.object({ kind: z.literal('published_text') }).strict(),
  z.object({ kind: z.literal('size'), affectedCopies: nonNegative, correctedBytes: nonNegative }).strict(),
]);
export type BodyTextBackfillOutcomeBasis = z.infer<typeof BodyTextBackfillOutcomeBasisSchema>;

/**
 * One failed attempt. `failedAt` is the failing backend's own clock when it
 * logged the failure; `recordedAt` is the database's clock when the record
 * was stored. Either can be the later one.
 */
export const BodyTextBackfillFailedAttemptSchema = z.object({
  attemptId: z.uuid(),
  code: z.string().regex(/^[A-Za-z0-9_]{1,64}$/),
  phase: z.string().regex(/^[a-z_]{1,32}$/),
  failedAt: timestamp,
  recordedAt: timestamp,
}).strict();
export type BodyTextBackfillFailedAttempt = z.infer<typeof BodyTextBackfillFailedAttemptSchema>;

export const BodyTextBackfillStateSchema = z.object({
  status: z.enum(['new', 'idle', 'running', 'waiting', 'done']),
  pass: nonNegative,
  phase: z.enum(['scan', 'retry']),
  passStartedAt: timestamp.nullable(),
  firstCompletedAt: timestamp.nullable(),
  completedAt: timestamp.nullable(),
  nextFullPassAfter: timestamp.nullable(),
  progress: z.object({ cursor: nonNegative, highWater: nonNegative }).strict(),
  unresolved: z.object({ count: nonNegative, overflow: z.boolean(), sample: z.array(pageId).max(20) }).strict(),
  /** Pending over-limit count. On completion this clears; passTotals.page_too_large does not. */
  tooLarge: nonNegative,
  passTotals: counters,
  totals: counters,
  /** The latest state write of the run that holds the job; null unless `status` is `running`. */
  heartbeatAt: timestamp.nullable(),
  /** When that run's lease runs out without another write; null unless `status` is `running`. */
  leaseExpiresAt: timestamp.nullable(),
}).strict();
export type BodyTextBackfillStateView = z.infer<typeof BodyTextBackfillStateSchema>;

/** `GET /api/admin/body-text-backfill`. */
export const BodyTextBackfillStatusSchema = z.object({
  /** The database's clock at the read. */
  serverTime: timestamp,
  condition: BodyTextBackfillConditionSchema,
  /** Null when no state is stored or the stored state is not valid. */
  state: BodyTextBackfillStateSchema.nullable(),
  /**
   * The latest reported failure first, at most ten, visible for seven days
   * from recording. An empty array does not mean that no attempt failed.
   */
  failedAttempts: z.array(BodyTextBackfillFailedAttemptSchema).max(10),
  /** Unclosed attempts whose database session lock disappeared. Not proof of a crash. */
  abnormalAttempts: z.array(z.object({
    pass: z.number().int().positive(),
    startedAt: timestamp,
  }).strict()).min(1).max(10).optional(),
  schedule: z.object({ intervalMinutes: z.number().int().positive(), leaseMinutes: z.number().int().positive() }).strict(),
}).strict();
export type BodyTextBackfillStatus = z.infer<typeof BodyTextBackfillStatusSchema>;

/** Query of `GET /api/admin/body-text-backfill/pages`. */
export const BodyTextBackfillPagesQuerySchema = z.object({
  reason: BodyTextBackfillReasonSchema.optional(),
  /** Rows after this page id. */
  cursor: PagePrimaryKeySchema.optional(),
  limit: z.union([z.string().regex(/^\d+$/), z.number()])
    .pipe(z.coerce.number<string | number>().int().min(1).max(100))
    .default(50),
}).strict();
export type BodyTextBackfillPagesQuery = z.infer<typeof BodyTextBackfillPagesQuerySchema>;

export const BodyTextBackfillPageOutcomeSchema = z.object({
  pageId,
  reason: BodyTextBackfillReasonSchema,
  /** The pass that decided the page. */
  pass: z.number().int().positive(),
  /**
   * Copies to correct at the decision. For `page_too_large` this and
   * `correctedBytes` are where the check stopped, not the page's totals.
   */
  copies: nonNegative,
  correctedBytes: nonNegative.nullable(),
  basis: BodyTextBackfillOutcomeBasisSchema,
  decidedAt: timestamp,
  /** False: the row may have been overtaken by a backend that does not maintain the list. */
  current: z.boolean(),
  trashed: z.boolean(),
  /** Null for a page in the trash. */
  title: z.string().nullable(),
  /** Null for a page in the trash, and for a page without a space. */
  spaceKey: z.string().nullable(),
}).strict();
export type BodyTextBackfillPageOutcome = z.infer<typeof BodyTextBackfillPageOutcomeSchema>;

/**
 * `GET /api/admin/body-text-backfill/pages`. `total` counts the rows of the
 * filter whatever the cursor, so `items` can be empty while `total` is not:
 * the rows after the cursor were repaired or purged since it was issued.
 */
export const BodyTextBackfillPagesResponseSchema = z.object({
  items: z.array(BodyTextBackfillPageOutcomeSchema).max(100),
  nextCursor: pageId.nullable(),
  total: nonNegative,
  coverage: BodyTextBackfillListCoverageSchema,
  /** The database's clock at the read; for display only. */
  serverTime: timestamp,
}).strict();
export type BodyTextBackfillPagesResponse = z.infer<typeof BodyTextBackfillPagesResponseSchema>;

/** `POST /api/admin/body-text-backfill/pass`, 202: this request's claim of a fresh pass committed. */
export const BodyTextBackfillPassStartedSchema = z.object({
  started: z.literal(true),
  pass: z.number().int().positive(),
}).strict();
export type BodyTextBackfillPassStarted = z.infer<typeof BodyTextBackfillPassStartedSchema>;

/**
 * The other answers of the pass request. `pass_not_started`: no claim of the
 * request committed, for the stated reason. `pass_unknown`: the request's
 * claim wrote the job state and the outcome is not known. Neither says who
 * holds the job now.
 */
export const BodyTextBackfillPassRefusedSchema = z.discriminatedUnion('code', [
  z.object({
    code: z.literal('pass_not_started'),
    reason: z.enum([
      'local_run_active', 'lease_held', 'state_invalid', 'parent_heap_limit', 'claim_failed',
      'stopped', 'pool_unavailable', 'state_timeout', 'connection_lost',
      'claim_transaction_refused', 'claim_acknowledgment_lost',
    ]),
  }).strict(),
  z.object({
    code: z.literal('pass_unknown'),
    reason: z.enum(['reconciliation_failed', 'state_moved', 'still_deciding']),
  }).strict(),
]);
export type BodyTextBackfillPassRefused = z.infer<typeof BodyTextBackfillPassRefusedSchema>;

/** `pass_not_started` reasons that state a fact which repeating the request at once does not change. */
const PASS_CONFLICT_REASONS: ReadonlySet<string> = new Set([
  'local_run_active', 'lease_held', 'state_invalid', 'parent_heap_limit', 'claim_failed',
]);

/**
 * The HTTP status a refusal is answered with: 409 for a `pass_not_started`
 * that states such a fact; 503 for every other `pass_not_started` (the
 * attempt was interrupted or refused) and for every `pass_unknown`. The
 * server answers by this function, and a client reads a body as a refusal
 * only under the status it gives: the same body under another status is an
 * answer outside the contract.
 */
export function bodyTextBackfillPassRefusedStatus(refusal: BodyTextBackfillPassRefused): 409 | 503 {
  return refusal.code === 'pass_not_started' && PASS_CONFLICT_REASONS.has(refusal.reason) ? 409 : 503;
}
