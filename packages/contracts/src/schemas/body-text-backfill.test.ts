import { describe, expect, it } from 'vitest';
import {
  BODY_TEXT_BACKFILL_LIMITS,
  BodyTextBackfillConditionSchema,
  BodyTextBackfillCounterSchema,
  BodyTextBackfillListCoverageSchema,
  BodyTextBackfillOutcomeBasisSchema,
  BodyTextBackfillPageOutcomeSchema,
  BodyTextBackfillPagesQuerySchema,
  BodyTextBackfillPagesResponseSchema,
  BodyTextBackfillPassRefusedSchema,
  BodyTextBackfillPassStartedSchema,
  BodyTextBackfillReasonSchema,
  BodyTextBackfillStatusSchema,
  bodyTextBackfillPassRefusedStatus,
} from '../index.js';

// T2.10 (#2115): the contracts of the backfill's admin reads and of the pass request.

const UUID_A = '0b0e7a52-6a55-4a43-9a53-3f5c1f6b8a01';
const UUID_B = '7c4c9f0e-2f5d-4e0b-8d5a-9a0b1c2d3e4f';
const TIME = '2026-12-06T00:29:55.091Z';
const EARLIER = '2026-12-05T23:29:55.154Z';

const COUNTERS = [
  'repaired', 'current', 'diverged', 'no_ampersand', 'no_text', 'oversized', 'unevaluable',
  'frozen', 'baseline_referenced', 'paired_exempt', 'identity_conflict', 'unindexable',
  'owners', 'gone', 'busy', 'changed', 'page_too_large',
] as const;
const zeroCounters = Object.fromEntries(COUNTERS.map((key) => [key, 0]));

const state = {
  status: 'running', pass: 3, phase: 'scan', passStartedAt: TIME, firstCompletedAt: null, completedAt: null,
  nextFullPassAfter: null, progress: { cursor: 5120, highWater: 12400 },
  unresolved: { count: 1, overflow: false, sample: [7] }, tooLarge: 0,
  passTotals: zeroCounters, totals: zeroCounters, heartbeatAt: TIME, leaseExpiresAt: TIME,
};
const attempt = { attemptId: UUID_A, code: 'parser_heap_limit', phase: 'scan', failedAt: TIME, recordedAt: EARLIER };
const abnormal = { pass: 3, startedAt: EARLIER };
const status = {
  serverTime: TIME, condition: 'running', state, failedAttempts: [attempt],
  schedule: { intervalMinutes: 60, leaseMinutes: 15 },
};
const outcome = {
  pageId: 7, reason: 'page_too_large', pass: 2, copies: 201, correctedBytes: 2010,
  basis: { kind: 'size', affectedCopies: 201, correctedBytes: 2010 }, decidedAt: TIME,
  current: true, trashed: false, title: 'Guide', spaceKey: 'DOCS',
};
const pages = {
  items: [outcome], nextCursor: 7, total: 312,
  coverage: { status: 'complete', sincePass: 1, scannedPass: 2 }, serverTime: TIME,
};

describe('body_text backfill contracts (#2115)', () => {
  it('the two fixed limits are 200 copies and 64 MiB, and cannot be changed', () => {
    expect(BODY_TEXT_BACKFILL_LIMITS).toEqual({ maxAffectedCopies: 200, maxCorrectedMib: 64 });
    expect(Object.isFrozen(BODY_TEXT_BACKFILL_LIMITS)).toBe(true);
  });

  it('closed sets: four reasons, seventeen counters, eight conditions', () => {
    expect(BodyTextBackfillReasonSchema.options).toEqual(['paired_exempt', 'identity_conflict', 'unindexable', 'page_too_large']);
    expect(BodyTextBackfillCounterSchema.options).toEqual([...COUNTERS]);
    expect(BodyTextBackfillConditionSchema.options).toEqual([
      'invalid', 'not_started', 'running', 'stalled', 'paused', 'retrying', 'waiting', 'done',
    ]);
    expect(BodyTextBackfillReasonSchema.safeParse('oversized').success).toBe(false);
    expect(BodyTextBackfillConditionSchema.safeParse('failed').success).toBe(false);
  });

  describe('outcome basis', () => {
    it.each([
      ['a page-column witness', { kind: 'witness', witness: 'published', witnessKind: 'frozen_page_text', member: UUID_A }],
      ['a history witness', { kind: 'witness', witness: UUID_A, witnessKind: 'baseline_snapshot', member: 'draft' }],
      ['a text-only witness', { kind: 'witness', witness: UUID_A, witnessKind: 'text_only_snapshot', member: UUID_B }],
      ['another copy as witness', { kind: 'witness', witness: UUID_A, witnessKind: 'other_copy', member: 'published' }],
      ['an equal-text split', { kind: 'equal_text_split', members: ['published', UUID_A] }],
      ['an occupied identity slot', { kind: 'identity_slot', slot: UUID_A }],
      ['the published text', { kind: 'published_text' }],
      ['sizes', { kind: 'size', affectedCopies: 201, correctedBytes: 0 }],
    ])('accepts %s', (_label, basis) => {
      expect(BodyTextBackfillOutcomeBasisSchema.parse(basis)).toEqual(basis);
    });

    // PR review A3: `page_versions.id` is a PostgreSQL `uuid` with no rule on
    // its version or variant bits; a snapshot reference is whatever
    // `id::text` prints.
    it.each([
      '00000000-0000-0000-0000-000000000001', '12345678-9abc-def0-1234-56789abcdef0', 'ffffffff-ffff-ffff-ffff-fffffffffffe',
      '00000000-0000-0000-0000-000000000000',
    ])('accepts the history id %s in every position of a snapshot reference', (id) => {
      for (const basis of [
        { kind: 'witness', witness: id, witnessKind: 'text_only_snapshot', member: 'published' },
        { kind: 'witness', witness: 'draft', witnessKind: 'other_copy', member: id },
        { kind: 'equal_text_split', members: [id, 'published'] },
        { kind: 'identity_slot', slot: id },
      ]) expect(BodyTextBackfillOutcomeBasisSchema.parse(basis)).toEqual(basis);
    });

    it.each([
      ['upper case (never printed by PostgreSQL)', '00000000-0000-0000-0000-00000000000A'],
      ['no hyphens', '00000000000000000000000000000001'],
      ['braces', '{00000000-0000-0000-0000-000000000001}'],
      ['a short group', '00000000-0000-0000-0000-00000000001'],
      ['a trailing line break', '00000000-0000-0000-0000-000000000001\n'],
      ['text around an id', 'x00000000-0000-0000-0000-000000000001'],
    ])('rejects a snapshot reference that is not the canonical output: %s', (_label, id) => {
      expect(BodyTextBackfillOutcomeBasisSchema.safeParse({ kind: 'identity_slot', slot: id }).success).toBe(false);
      expect(BodyTextBackfillOutcomeBasisSchema.safeParse({
        kind: 'witness', witness: id, witnessKind: 'text_only_snapshot', member: 'published',
      }).success).toBe(false);
    });

    it.each([
      ['an unknown kind', { kind: 'note', text: 'free form' }],
      ['a free-form field beside a known shape', { kind: 'published_text', note: 'x' }],
      ['page text as a copy name', { kind: 'witness', witness: 'Use <br> here', witnessKind: 'other_copy', member: 'published' }],
      ['an unknown witness kind', { kind: 'witness', witness: UUID_A, witnessKind: 'retained', member: 'published' }],
      ['a witness without its kind', { kind: 'witness', witness: UUID_A, member: 'published' }],
      ['a split of three', { kind: 'equal_text_split', members: ['published', 'draft', UUID_A] }],
      ['a split of one', { kind: 'equal_text_split', members: ['published'] }],
      ['a slot that is not an id', { kind: 'identity_slot', slot: 'published' }],
      ['negative sizes', { kind: 'size', affectedCopies: -1, correctedBytes: 0 }],
      ['fractional sizes', { kind: 'size', affectedCopies: 1, correctedBytes: 0.5 }],
      ['sizes with a text beside them', { kind: 'size', affectedCopies: 1, correctedBytes: 1, sample: 'x' }],
    ])('rejects %s', (_label, basis) => {
      expect(BodyTextBackfillOutcomeBasisSchema.safeParse(basis).success).toBe(false);
    });
  });

  describe('status', () => {
    it('accepts a running state with a failed attempt whose failure time is the later of its two times', () => {
      expect(Date.parse(attempt.failedAt)).toBeGreaterThan(Date.parse(attempt.recordedAt));
      expect(BodyTextBackfillStatusSchema.parse(status)).toEqual(status);
    });

    it.each([
      ['no state and no record', { ...status, condition: 'not_started', state: null, failedAttempts: [] }],
      ['an invalid stored state with a record', { ...status, condition: 'invalid', state: null }],
      ['the neutral state before the first claim', {
        ...status, condition: 'not_started',
        state: { ...state, status: 'new', pass: 0, passStartedAt: null, heartbeatAt: null, leaseExpiresAt: null },
      }],
      ['ten records', { ...status, failedAttempts: Array.from({ length: 10 }, () => attempt) }],
      ['ten abnormal attempts beside a live lease', { ...status, abnormalAttempts: Array(10).fill(abnormal) }],
      ['a completed pass with refusals', {
        ...status, condition: 'done',
        state: {
          ...state, status: 'done', firstCompletedAt: TIME, completedAt: TIME, nextFullPassAfter: TIME,
          progress: { cursor: 0, highWater: 12400 }, unresolved: { count: 0, overflow: false, sample: [] },
          passTotals: { ...zeroCounters, page_too_large: 1 }, totals: { ...zeroCounters, page_too_large: 2 },
          heartbeatAt: null, leaseExpiresAt: null,
        },
      }],
    ])('accepts %s', (_label, value) => {
      expect(BodyTextBackfillStatusSchema.safeParse(value).success).toBe(true);
    });

    it.each([
      ['a field that relates a record to the state', { ...status, afterLastStateWrite: true }],
      ['a single last record', { ...status, lastFailedAttempt: attempt }],
      ['an overdue hint', { ...status, overdueSince: TIME }],
      ['a fact about the list', { ...status, listCoverage: { status: 'complete', sincePass: 1, scannedPass: 1 } }],
      ['a fact about the answering process', { ...status, process: { heapLimitMib: 560 } }],
      ['limits', { ...status, limits: BODY_TEXT_BACKFILL_LIMITS }],
      ['a digest', { ...status, state_md5: 'a'.repeat(32) }],
      ['the owner of the lease', { ...status, state: { ...state, owner: UUID_A } }],
      ['the state sequence', { ...status, state: { ...state, seq: 4 } }],
      ['the transient id list', { ...status, state: { ...state, unresolved: { ...state.unresolved, ids: [7] } } }],
      ['a sample above twenty ids', {
        ...status, state: { ...state, unresolved: { count: 21, overflow: false, sample: Array.from({ length: 21 }, (_, i) => i + 1) } },
      }],
      ['a counter record without every counter', { ...status, state: { ...state, totals: { repaired: 1 } } }],
      ['a counter outside the set', { ...status, state: { ...state, totals: { ...zeroCounters, failed: 1 } } }],
      ['an unknown condition', { ...status, condition: 'failed' }],
      ['eleven records', { ...status, failedAttempts: Array.from({ length: 11 }, () => attempt) }],
      ['an empty abnormal list instead of omission', { ...status, abnormalAttempts: [] }],
      ['eleven abnormal attempts', { ...status, abnormalAttempts: Array(11).fill(abnormal) }],
      ['an invalid pass', { ...status, abnormalAttempts: [{ ...abnormal, pass: 0 }] }],
      ['an invalid start', { ...status, abnormalAttempts: [{ ...abnormal, startedAt: 'yesterday' }] }],
      ['a witness PID', { ...status, abnormalAttempts: [{ ...abnormal, pid: 73 }] }],
      ['a lock key', { ...status, abnormalAttempts: [{ ...abnormal, witnessKey: 12 }] }],
      ['an owner id', { ...status, abnormalAttempts: [{ ...abnormal, attemptId: UUID_A }] }],
      ['a record with a message', { ...status, failedAttempts: [{ ...attempt, message: 'connection refused' }] }],
      ['a record with a run id', { ...status, failedAttempts: [{ ...attempt, run_id: UUID_A }] }],
      ['a record with a page', { ...status, failedAttempts: [{ ...attempt, pageId: 7 }] }],
      ['a code with text in it', { ...status, failedAttempts: [{ ...attempt, code: 'duplicate key value' }] }],
      ['a phase with digits', { ...status, failedAttempts: [{ ...attempt, phase: 'scan2' }] }],
      ['a time without a zone', { ...status, failedAttempts: [{ ...attempt, failedAt: '2026-12-06 00:29:55' }] }],
      ['no schedule', { ...status, schedule: undefined }],
    ])('rejects %s', (_label, value) => {
      expect(BodyTextBackfillStatusSchema.safeParse(value).success).toBe(false);
    });
  });

  describe('list query', () => {
    it('defaults to 50 rows without a reason or a cursor', () => {
      expect(BodyTextBackfillPagesQuerySchema.parse({})).toEqual({ limit: 50 });
    });

    it.each([
      ['query strings', { reason: 'unindexable', cursor: '0007', limit: '100' }, { reason: 'unindexable', cursor: 7, limit: 100 }],
      ['numbers', { cursor: 2_147_483_647, limit: 1 }, { cursor: 2_147_483_647, limit: 1 }],
    ])('parses %s', (_label, input, expected) => {
      expect(BodyTextBackfillPagesQuerySchema.parse(input)).toEqual(expected);
    });

    it.each([
      ['limit 0', { limit: '0' }],
      ['limit 101', { limit: '101' }],
      ['a fractional limit', { limit: '1.5' }],
      ['a limit that is not a number', { limit: 'all' }],
      ['an empty limit', { limit: '' }],
      ['a single-copy reason', { reason: 'unevaluable' }],
      ['an empty reason', { reason: '' }],
      ['cursor 0', { cursor: '0' }],
      ['a negative cursor', { cursor: '-1' }],
      ['a cursor above the page id range', { cursor: '2147483648' }],
      ['a cursor that is not a page id', { cursor: 'abc' }],
      ['an offset', { offset: '50' }],
    ])('rejects %s', (_label, input) => {
      expect(BodyTextBackfillPagesQuerySchema.safeParse(input).success).toBe(false);
    });
  });

  describe('list response', () => {
    it('accepts a page of rows, a page without rows beside a total above 0, and a trashed row without a title', () => {
      expect(BodyTextBackfillPagesResponseSchema.parse(pages)).toEqual(pages);
      expect(BodyTextBackfillPagesResponseSchema.safeParse({ ...pages, items: [], nextCursor: null, total: 1 }).success).toBe(true);
      expect(BodyTextBackfillPageOutcomeSchema.safeParse({
        ...outcome, reason: 'paired_exempt', correctedBytes: null, current: false, trashed: true, title: null, spaceKey: null,
        basis: { kind: 'witness', witness: UUID_A, witnessKind: 'text_only_snapshot', member: 'published' },
      }).success).toBe(true);
    });

    it.each([
      ['unknown', { status: 'unknown', sincePass: null, scannedPass: null }],
      ['partial', { status: 'partial', sincePass: 4, scannedPass: null }],
      ['complete', { status: 'complete', sincePass: 4, scannedPass: 5 }],
    ])('accepts coverage %s', (_label, coverage) => {
      expect(BodyTextBackfillListCoverageSchema.parse(coverage)).toEqual(coverage);
    });

    it.each([
      ['a response without coverage', { ...pages, coverage: undefined }],
      ['a response without its time', { ...pages, serverTime: undefined }],
      ['a response with a second list beside it', { ...pages, previous: [] }],
      ['an observation string', { ...pages, observation: 'x' }],
      ['a coverage status outside the set', { ...pages, coverage: { status: 'stale', sincePass: 1, scannedPass: 1 } }],
      ['a coverage digest', { ...pages, coverage: { ...pages.coverage, stateMd5: 'a'.repeat(32) } }],
      ['a row with page text', { ...pages, items: [{ ...outcome, bodyText: 'Use <br> here' }] }],
      ['a row with a snippet', { ...pages, items: [{ ...outcome, snippet: 'Use' }] }],
      ['a row with labels', { ...pages, items: [{ ...outcome, labels: ['keep'] }] }],
      ['a row without `current`', { ...pages, items: [{ ...outcome, current: undefined }] }],
      ['a row decided by pass 0', { ...pages, items: [{ ...outcome, pass: 0 }] }],
      ['a row with a single-copy reason', { ...pages, items: [{ ...outcome, reason: 'oversized' }] }],
      ['more than a hundred rows', { ...pages, items: Array.from({ length: 101 }, () => outcome) }],
    ])('rejects %s', (_label, value) => {
      expect(BodyTextBackfillPagesResponseSchema.safeParse(value).success).toBe(false);
    });
  });

  describe('pass request answers', () => {
    it('202 carries the pass that this request claimed', () => {
      expect(BodyTextBackfillPassStartedSchema.parse({ started: true, pass: 4 })).toEqual({ started: true, pass: 4 });
      expect(BodyTextBackfillPassStartedSchema.safeParse({ started: false, pass: 4 }).success).toBe(false);
      expect(BodyTextBackfillPassStartedSchema.safeParse({ started: true, pass: 0 }).success).toBe(false);
      expect(BodyTextBackfillPassStartedSchema.safeParse({ started: true, pass: 4, owner: UUID_A }).success).toBe(false);
    });

    it.each([
      'local_run_active', 'lease_held', 'state_invalid', 'parent_heap_limit', 'claim_failed', 'stopped',
      'pool_unavailable', 'state_timeout', 'connection_lost', 'claim_transaction_refused', 'claim_acknowledgment_lost',
    ])('pass_not_started accepts the reason %s', (reason) => {
      expect(BodyTextBackfillPassRefusedSchema.safeParse({ code: 'pass_not_started', reason }).success).toBe(true);
    });

    it.each(['reconciliation_failed', 'state_moved', 'still_deciding'])('pass_unknown accepts the reason %s', (reason) => {
      expect(BodyTextBackfillPassRefusedSchema.safeParse({ code: 'pass_unknown', reason }).success).toBe(true);
    });

    it.each([
      ['an answer that reports a running pass', { code: 'pass_running' }],
      ['pass_running as a reason', { code: 'pass_not_started', reason: 'pass_running' }],
      ['an unknown outcome reported as a non-start', { code: 'pass_not_started', reason: 'state_moved' }],
      ['a non-start reported as unknown', { code: 'pass_unknown', reason: 'lease_held' }],
      ['a refusal without a reason', { code: 'pass_not_started' }],
      ['a refusal that names the lease holder', { code: 'pass_not_started', reason: 'lease_held', owner: UUID_A }],
    ])('rejects %s', (_label, value) => {
      expect(BodyTextBackfillPassRefusedSchema.safeParse(value).success).toBe(false);
    });

    it('every refusal has one HTTP status: 409 for the five stated facts, 503 for an interrupted attempt and for every unknown outcome', () => {
      const statuses = (code: string, reasons: readonly string[]) => Object.fromEntries(reasons.map((reason) => [
        reason, bodyTextBackfillPassRefusedStatus(BodyTextBackfillPassRefusedSchema.parse({ code, reason })),
      ]));
      const [notStarted, unknown] = BodyTextBackfillPassRefusedSchema.options;
      expect(statuses('pass_not_started', notStarted.shape.reason.options)).toEqual({
        local_run_active: 409, lease_held: 409, state_invalid: 409, parent_heap_limit: 409, claim_failed: 409,
        stopped: 503, pool_unavailable: 503, state_timeout: 503, connection_lost: 503,
        claim_transaction_refused: 503, claim_acknowledgment_lost: 503,
      });
      expect(statuses('pass_unknown', unknown.shape.reason.options)).toEqual({
        reconciliation_failed: 503, state_moved: 503, still_deciding: 503,
      });
    });
  });
});
