/**
 * Resumable `body_text` backfill (#1965, design r12).
 *
 * Rows written before #1735 hold the twice-decoded text of their own HTML.
 * This job finds copies whose stored text is exactly the frozen pre-#1940
 * derivation of their HTML and differs from the current one, and rewrites
 * them with the current derivation: `pages.body_text`, `pages.draft_body_text`
 * and `page_versions.body_text`, live and trashed pages alike.
 *
 * A page (with its history) is an *owner*, repaired as a whole in one
 * transaction or not at all (D11). Observation (Open, scan, body loads) runs
 * in short read-only transactions; every parse runs in a separate parser
 * process (`body-text-backfill-parser.ts`); the closing transaction re-verifies
 * everything it relies on under the page-writer admission locks, the page row
 * `FOR UPDATE` and row locks on the history rows a writer could change, then
 * decides the whole-page refusals (witness, equal-text split, D9 unindexable,
 * D13 identity conflict) and writes all affected copies or none.
 *
 * Progress lives in one `admin_settings` row (`body_text_backfill_1735`)
 * whose owner/seq fence every state write. The job's own statements target
 * the three text columns only; triggers derive `tsv`, `content_revision`,
 * the operation resets and, on rows with a local edit, `local_modified_at`.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHeapStatistics } from 'node:v8';
import pg, { type PoolClient } from 'pg';
import { z } from 'zod';
import {
  BODY_TEXT_BACKFILL_LIMITS as BODY_TEXT_BACKFILL_PAGE_LIMITS,
  BodyTextBackfillOutcomeBasisSchema,
  type BodyTextBackfillCondition,
  type BodyTextBackfillOutcomeBasis,
  type BodyTextBackfillPageOutcome,
  type BodyTextBackfillPagesResponse,
  type BodyTextBackfillReason,
  type BodyTextBackfillStatus,
  type BodyTextBackfillWitnessKind,
} from '@compendiq/contracts';
import { BODY_TEXT_BACKFILL_FAILED_ATTEMPTS_LOCK_ID } from '../db/advisory-locks.js';
import { getPool } from '../db/postgres.js';
import { logger } from '../utils/logger.js';
import { BackfillWitness, closeBackfillAttempt, missingBackfillWitnesses } from './body-text-backfill-witness.js';
import {
  PARSER_CHUNK_UNITS,
  PARSER_PROCESS_MARKER,
  PARSER_PROTOCOL,
  sha256Hex,
  textChunks,
  type PairInput,
  type PairMetadata,
  type PairResult,
} from './body-text-backfill-parser.js';
import {
  PageWriteError,
  lockPageLifecycle,
  lockPageWrites,
  withPageWriterOperation,
} from './page-write-admission.js';
import { livePageVersion } from './version-snapshot.js';

export const BODY_TEXT_BACKFILL_STATE_KEY = 'body_text_backfill_1735';
export const BODY_TEXT_BACKFILL_QUEUE = 'body-text-backfill';
export const BODY_TEXT_BACKFILL_INTERVAL_MS = 60 * 60 * 1000;
const LEGACY_FIRST_RUN_DELAY_MS = 30_000;

const MIB = 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Every bound of the job. Tests shrink some of them; production uses the defaults. */
export interface BodyTextBackfillLimits {
  /** D10: a column above this is never loaded. */
  ceilingBytes: number;
  /** D4: a column above this is parsed alone. */
  largeColumnBytes: number;
  /** Bodies per ordinary parser request. */
  windowBytes: number;
  /** Body bytes one statement may touch. */
  statementBytes: number;
  /** History rows per keyset read. */
  scanRows: number;
  /** D12: more copies to correct than this refuses the page. */
  maxAffectedCopies: number;
  /** D12: more corrected text than this refuses the page. */
  maxCorrectedBytes: number;
  requestTimeoutMs: number;
  handshakeTimeoutMs: number;
  heartbeatMs: number;
  leaseMs: number;
  transientListMax: number;
  lockTimeoutMs: number;
  statementTimeoutMs: number;
  transactionTimeoutMs: number;
  /** `--max-old-space-size` of the parser process. */
  parserOldGenerationMb: number;
  /** `--max-semi-space-size` of the parser process (V8 reserves three semi-spaces). */
  parserSemiSpaceMb: number;
  /** Characters one slice statement of a streamed pair reads. */
  streamSliceChars: number;
}

export const BODY_TEXT_BACKFILL_LIMITS: Readonly<BodyTextBackfillLimits> = Object.freeze({
  ceilingBytes: 32 * MIB,
  largeColumnBytes: 4 * MIB,
  windowBytes: 8 * MIB,
  statementBytes: 32 * MIB,
  scanRows: 1000,
  // The two D12 limits live in the contracts package: the admin panel names the same numbers.
  maxAffectedCopies: BODY_TEXT_BACKFILL_PAGE_LIMITS.maxAffectedCopies,
  maxCorrectedBytes: BODY_TEXT_BACKFILL_PAGE_LIMITS.maxCorrectedMib * MIB,
  requestTimeoutMs: 240_000,
  handshakeTimeoutMs: 30_000,
  heartbeatMs: 60_000,
  leaseMs: 15 * 60 * 1000,
  transientListMax: 200,
  lockTimeoutMs: 5_000,
  statementTimeoutMs: 10_000,
  transactionTimeoutMs: 30_000,
  parserOldGenerationMb: 256,
  parserSemiSpaceMb: 16,
  streamSliceChars: 1_048_576,
});

const SAMPLE_SIZE = 20;
/** Allowed gap between the announced parser heap limit and old + 3 × semi. */
const PARSER_HEAP_TOLERANCE_MB = 16;
/**
 * Free V8 heap the backend needs before a run may claim (design B §4.1.6):
 * twice the D12 byte limit (corrected text is held as two-byte strings) plus
 * 64 MiB for the text being received and 32 MiB margin. A constant: it is
 * derived from the production limit, never from a scaled test limit.
 */
export const BODY_TEXT_BACKFILL_NEEDED_FREE_HEAP_MIB = 2 * (BODY_TEXT_BACKFILL_LIMITS.maxCorrectedBytes / MIB) + 96;
/** History rows per write statement: two parameters each, far below the protocol's 65,535. */
const WRITE_ROWS_MAX = 30_000;
const OVERFLOW_BACKOFF_START_MS = HOUR_MS;
const OVERFLOW_BACKOFF_MAX_MS = DAY_MS;
const FIRST_RECHECK_MS = DAY_MS;
const LATER_RECHECK_MS = 30 * DAY_MS;
const SUMMARY_MAX = 500;

/** The built-in pair a fresh parser must classify before any row is sent. */
const CANARY = {
  html: '<p>&amp;lt;br&amp;gt;</p>',
  text: '<br>',
  corrected: '&lt;br&gt;',
};

// ─── Counters ────────────────────────────────────────────────────────────────

const COPY_REASONS = [
  'repaired', 'current', 'diverged', 'no_ampersand', 'no_text', 'oversized', 'unevaluable',
  'frozen', 'baseline_referenced', 'paired_exempt', 'identity_conflict', 'unindexable',
] as const;
const OWNER_COUNTERS = ['owners', 'gone', 'busy', 'changed', 'page_too_large'] as const;
const COUNTERS = [...COPY_REASONS, ...OWNER_COUNTERS] as const;
export type BodyTextBackfillCounter = typeof COUNTERS[number];
type Counts = Partial<Record<BodyTextBackfillCounter, number>>;

function addCounts(target: Counts, delta: Counts): void {
  for (const [key, value] of Object.entries(delta) as [BodyTextBackfillCounter, number][]) {
    if (value) target[key] = (target[key] ?? 0) + value;
  }
}

// ─── State document ──────────────────────────────────────────────────────────

const isoTimestamp = z.string().refine((value) => !Number.isNaN(Date.parse(value)));
const pageId = z.number().int().positive().max(2_147_483_647);
const counterRecord = z.partialRecord(z.enum(COUNTERS), z.number().int().nonnegative());

const StateSchema = z.object({
  v: z.literal(1),
  status: z.enum(['new', 'idle', 'running', 'waiting', 'done']),
  owner: z.uuid().nullable(),
  lastOwner: z.uuid().nullable(),
  seq: z.number().int().nonnegative(),
  pass: z.number().int().nonnegative(),
  passStartedAt: isoTimestamp.nullable(),
  highWater: z.number().int().nonnegative(),
  phase: z.enum(['scan', 'retry']),
  cursor: z.number().int().nonnegative(),
  unresolved: z.object({
    ids: z.array(pageId),
    overflow: z.boolean(),
    count: z.number().int().nonnegative(),
    sample: z.array(pageId).max(SAMPLE_SIZE),
  }).strict(),
  tooLarge: z.number().int().nonnegative(),
  nextFullPassAfter: isoTimestamp.nullable(),
  overflowBackoffMs: z.number().int().positive().nullable(),
  firstCompletedAt: isoTimestamp.nullable(),
  completedAt: isoTimestamp.nullable(),
  passTotals: counterRecord,
  totals: counterRecord,
}).strict();

export type BodyTextBackfillState = z.infer<typeof StateSchema>;

/** The neutral document the bootstrap inserts before any claim. */
export function initialBodyTextBackfillState(): BodyTextBackfillState {
  return {
    v: 1, status: 'new', owner: null, lastOwner: null, seq: 0, pass: 0, passStartedAt: null,
    highWater: 0, phase: 'scan', cursor: 0,
    unresolved: { ids: [], overflow: false, count: 0, sample: [] },
    tooLarge: 0, nextFullPassAfter: null, overflowBackoffMs: null,
    firstCompletedAt: null, completedAt: null, passTotals: {}, totals: {},
  };
}

/**
 * Parse and validate the state document. `listMax` is the transient-list
 * bound of the run reading it (the production bound unless a test scales it):
 * an exact list never exceeds it and an overflow always does.
 */
function parseState(raw: string, listMax: number): BodyTextBackfillState {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new BodyTextBackfillError('state_invalid', 'state', null);
  }
  const parsed = StateSchema.safeParse(json);
  if (!parsed.success || !reachable(parsed.data, listMax)) throw new BodyTextBackfillError('state_invalid', 'state', null);
  return parsed.data;
}

/** Strictly ascending page ids inside the pass horizon. */
function ascendingWithin(ids: number[], highWater: number): boolean {
  return ids.every((id, index) => id >= 1 && id <= highWater && (index === 0 || id > ids[index - 1]!));
}

/** Every counter of a record is zero (an empty record included). */
function allZero(counts: Counts): boolean {
  return Object.values(counts).every((value) => value === 0);
}

/**
 * The invariants a completion relies on (F7): only status/owner/phase
 * combinations the job itself writes (the end-of-pass table included), the
 * cursor within the horizon, counters and timestamps as its writers move
 * them, and a transient record that is either an exact sorted unique list
 * within its bound or an overflow beyond the bound with a consistent sample.
 * Every status, `new` included, runs every check (no early acceptance).
 */
function reachable(doc: BodyTextBackfillState, listMax: number): boolean {
  const list = doc.unresolved;
  const empty = !list.overflow && list.ids.length === 0 && list.count === 0 && list.sample.length === 0;
  if ((doc.owner !== null) !== (doc.status === 'running')) return false;
  if (doc.cursor > doc.highWater) return false;
  // Both completion stamps are written together and never cleared. Their
  // order is not checked: they are database wall-clock times, and a clock
  // stepping back between two completions is legitimate.
  if ((doc.completedAt === null) !== (doc.firstCompletedAt === null)) return false;
  // Every claim advances seq; a fresh pass advances seq and pass together.
  if (doc.seq < doc.pass) return false;
  // Pass counters are part of lifetime counts. A completed pass clears the pending count only.
  for (const [key, value] of Object.entries(doc.passTotals) as [BodyTextBackfillCounter, number][]) {
    if (value > (doc.totals[key] ?? 0)) return false;
  }
  if (doc.tooLarge > (doc.passTotals.page_too_large ?? 0)) return false;
  if (doc.status === 'new') {
    // Only the canonical pre-claim document the bootstrap writes.
    if (doc.seq !== 0 || doc.pass !== 0 || doc.lastOwner !== null || doc.passStartedAt !== null) return false;
    if (doc.highWater !== 0 || doc.phase !== 'scan' || doc.cursor !== 0 || !empty || doc.tooLarge !== 0) return false;
    if (doc.nextFullPassAfter !== null || doc.overflowBackoffMs !== null || doc.completedAt !== null) return false;
    if (!allZero(doc.passTotals) || !allZero(doc.totals)) return false;
  } else if (doc.seq < 1 || doc.pass < 1 || doc.passStartedAt === null) {
    return false;
  }
  if (doc.status === 'done') {
    if (doc.phase !== 'scan' || doc.cursor !== 0 || !empty || doc.tooLarge !== 0) return false;
    if (doc.nextFullPassAfter === null || doc.completedAt === null) return false;
  }
  if (doc.status === 'waiting') {
    if (doc.phase !== 'scan' || doc.cursor !== 0 || doc.nextFullPassAfter === null) return false;
    // Pre-#2184 releases also wrote `waiting` for an empty list beside a
    // too-large owner. Keep that shape readable until its next pass is due.
    if (!list.overflow && (!empty || doc.tooLarge === 0)) return false;
  }
  if (doc.phase === 'retry' && (list.overflow || (doc.status !== 'idle' && doc.status !== 'running'))) return false;
  // During a scan an owner joins the list only as the cursor moves past it.
  const visitedLimit = doc.phase === 'scan' && (doc.status === 'idle' || doc.status === 'running') ? doc.cursor : doc.highWater;
  if (!list.overflow) {
    if (list.ids.length > listMax || list.count !== list.ids.length) return false;
    if (!ascendingWithin(list.ids, visitedLimit)) return false;
    const sample = list.ids.slice(0, SAMPLE_SIZE);
    return list.sample.length === sample.length && list.sample.every((id, index) => id === sample[index]);
  }
  return list.ids.length === 0 && list.count > listMax && list.sample.length === Math.min(list.count, SAMPLE_SIZE)
    && ascendingWithin(list.sample, visitedLimit);
}

// ─── Errors ──────────────────────────────────────────────────────────────────

/** The only error that leaves the job: a fixed code, the phase and the owner id. */
export class BodyTextBackfillError extends Error {
  readonly code: string;
  readonly phase: string;
  readonly ownerId: number | null;
  /** The run's sanitized summary, for the terminal log line. */
  summary?: BodyTextBackfillSummary;

  constructor(code: string, phase: string, ownerId: number | null) {
    super(`body_text backfill ${code} (phase ${phase}, owner ${ownerId ?? '-'})`);
    this.name = 'BodyTextBackfillError';
    this.code = code;
    this.phase = phase;
    this.ownerId = ownerId;
  }
}

/** The stop latch tripped; the run ends `interrupted` without counting anything in flight. */
class StopSignal extends Error {
  override readonly name = 'StopSignal';
}

/** A run failure: the run ends `interrupted` with a fixed code; nothing in flight is counted. */
class RunInterrupted extends Error {
  override readonly name = 'RunInterrupted';

  constructor(readonly code: string) {
    super(code);
  }
}

/** A connection-level failure: the outcome of the open transaction is unknown to the client. */
class ConnectionLost extends Error {
  override readonly name = 'ConnectionLost';
}

/** Outcome of one owner that does not close it. */
class OwnerUnresolved extends Error {
  override readonly name = 'OwnerUnresolved';
  /** Where the D12 check stopped for a `page_too_large` refusal: stored and logged once its checkpoint commits. */
  detail?: { affectedCopies: number; correctedBytes: number };

  constructor(readonly reason: 'busy' | 'changed' | 'gone' | 'page_too_large') {
    super(reason);
  }
}

/**
 * The outcome row of a `page_too_large` checkpoint could not be written: the
 * page row is locked past the deadline (`busy`) or the page is deleted
 * (`gone`). The checkpoint is rolled back and repeated as that reason.
 */
class OutcomeRefused extends Error {
  override readonly name = 'OutcomeRefused';

  constructor(readonly reason: 'busy' | 'gone') {
    super(reason);
  }
}

/**
 * The SQLSTATE of an error answer of the server. Decided by where the error
 * comes from, not by the shape of its `code`: Node's own transport errors
 * (`EPIPE`) carry five upper-case characters too and are no answer at all.
 */
function sqlState(error: unknown): string | undefined {
  return error instanceof pg.DatabaseError && typeof error.code === 'string' ? error.code : undefined;
}

/**
 * A failed COMMIT: an error answer from the server (an SQLSTATE, e.g. the
 * FATAL of a terminated session) refused the transaction; a connection that
 * closed or failed without any answer (a transport error included) lost the
 * acknowledgment. Diagnostic only: both are settled by the reconciliation
 * read.
 */
function commitAnswerLost(error: unknown): boolean {
  return sqlState(error) === undefined;
}

/** A refusal by a deadline or lock wait: transient, the owner is `busy`. */
function isBusyState(state: string | undefined): boolean {
  return state === '55P03' || state === '57014' || state === '40P01' || state === '40001';
}

/**
 * The session is gone (terminated backend, transaction deadline, network):
 * the connection is unusable and the outcome of its open transaction unknown
 * to the client. pg network failures carry no SQLSTATE.
 */
function isConnectionError(error: unknown): boolean {
  const state = sqlState(error);
  if (state) return state.startsWith('08') || state.startsWith('57P') || state === '25P04';
  if (!(error instanceof Error) || error.name !== 'Error') return false;
  const code = (error as NodeJS.ErrnoException).code;
  return /Connection terminated|terminated unexpectedly|Client has encountered a connection error/i.test(error.message)
    || code === 'ECONNRESET' || code === 'EPIPE';
}

// ─── Options, hooks, summary ─────────────────────────────────────────────────

export type BodyTextBackfillStep =
  | 'claim' | 'heartbeat' | 'close' | 'fenced_close' | 'checkpoint' | 'release' | 'failure_record';

export interface BodyTextBackfillHooks {
  atOpen?(ownerId: number): Promise<void> | void;
  afterScan?(ownerId: number, info: { affected: number }): Promise<void> | void;
  beforeAdmission?(ownerId: number, client: PoolClient): Promise<void> | void;
  afterAdmission?(ownerId: number, client: PoolClient): Promise<void> | void;
  afterPageLock?(ownerId: number, client: PoolClient): Promise<void> | void;
  afterDrain?(ownerId: number, client: PoolClient): Promise<void> | void;
  afterMembersLocked?(ownerId: number, client: PoolClient): Promise<void> | void;
  afterDecision?(ownerId: number, client: PoolClient, decision: string): Promise<void> | void;
  beforeCommit?(step: BodyTextBackfillStep, ownerId: number | null, client: PoolClient): Promise<void> | void;
  beforeParserRequest?(ownerId: number, keys: string[]): Promise<void> | void;
  /** Every statement that touches body bytes, with the bytes it may touch. */
  onStatement?(info: { kind: string; ownerId: number; bytes: number }): Promise<void> | void;
  /** Every pair handed to the parser: an ordinary pair once loaded, a streamed pair once transferred. */
  onLoad?(info: { ownerId: number; key: string; htmlBytes: number; textBytes: number }): void;
  /** Every slice of a streamed pair, as it is read and before it is forwarded. */
  onStreamSlice?(info: {
    ownerId: number; key: string; field: 'html' | 'text'; from: number; units: number; bytes: number;
  }): Promise<void> | void;
  /** A failed invocation, after its terminal line and before a connection is asked for its record. */
  beforeFailureRecord?(attemptId: string): Promise<void> | void;
  /** An uncertain claim (its connection was lost around COMMIT), before its reconciliation read. */
  beforeClaimReconciliation?(): Promise<void> | void;
}

export interface BodyTextBackfillOptions {
  /** Start a fresh full pass now (test/scheduler option). */
  restart?: boolean;
  hooks?: BodyTextBackfillHooks;
  limits?: Partial<BodyTextBackfillLimits>;
  /** Test seam: another parser entry (a `file:` URL; anything else fails the handshake). */
  parserEntry?: URL;
  /** Test seam: the V8 heap figures the free-heap rule reads. */
  heapStatistics?: HeapReader;
  /** Test seam: the process clock a failed invocation reads for its record. */
  now?: () => Date;
  /**
   * Test seam: run as a backend without #2115 does. State writes only: no
   * outcome, coverage, open-attempt or failed-attempt row is written.
   */
  legacyWriter?: boolean;
}

export type BodyTextBackfillOutcome =
  | 'already_running' | 'already_completed' | 'waiting' | 'idle' | 'retry' | 'done' | 'interrupted';

export interface BodyTextBackfillSummary {
  outcome: BodyTextBackfillOutcome;
  runId: string;
  pass: number;
  phase: 'scan' | 'retry';
  /** Counter deltas committed by this run. */
  counts: Counts;
  bytesLoaded: number;
  interruptCode?: string;
  /** The backend's V8 heap, in MiB (numbers only). `usedAtClaimMib` is null when no claim would have written. */
  parentHeap?: { limitMib: number; usedAtClaimMib: number | null; peakUsedMib: number | null; neededFreeMib: number };
  /** Parser processes started by this run and the heap limit the latest announced (null: none started). */
  parser?: { starts: number; heapLimitMib: number | null };
  /**
   * Corrected text held by the backend, in UTF-8 bytes: the affected copies
   * of the owner in work, the staged texts of the running parser request and
   * the parts received of the text in transfer.
   */
  held?: {
    maxCorrectedBytes: number;
    /** Largest amount held at the moment a streamed pair was handed to the parser. */
    maxCorrectedBytesAtLargeTransfer: number;
    largeTransfers: number;
    largestTextTakenBytes: number;
  };
}

// ─── Module state (stop latch, in-flight run, legacy timers) ─────────────────

let stopLatched = false;
let activeRun: Promise<BodyTextBackfillSummary> | null = null;
let activeParser: BodyTextBackfillParser | null = null;
let legacyFirstTimer: NodeJS.Timeout | null = null;
let legacyInterval: NodeJS.Timeout | null = null;

// ─── Parser process client ───────────────────────────────────────────────────

export type HeapReader = () => { heap_size_limit: number; used_heap_size: number };

/** A request-level failure of the parser process (deadline, exit, channel); never a run failure by itself. */
class ParserFailure extends Error {
  override readonly name = 'ParserFailure';

  constructor(readonly reason: 'timeout' | 'transfer_timeout' | 'ended' | 'channel' | 'terminated') {
    super(reason);
  }
}

/** The compiled job loads the compiled parser; source runs (tsx, vitest) load the TypeScript entry. */
export function bodyTextBackfillParserEntry(): URL {
  const self = import.meta.url;
  return new URL(self.endsWith('.ts') ? './body-text-backfill-parser.ts' : './body-text-backfill-parser.js', self);
}

export interface ParserLaunch {
  command: string;
  args: string[];
  options: SpawnOptions & { cwd: string; env: NodeJS.ProcessEnv };
}

/**
 * The parser's command line (design B §4.1.1). `spawn`, not `fork`: nothing
 * of the backend's `execArgv` is copied, and the environment is replaced, so
 * neither a V8 flag nor `NODE_OPTIONS` of the backend reaches the parser and
 * its heap bound is the one written here. The application supplies
 * `NODE_ENV` only (the logger a parser import pulls in reads it): no database
 * URL, secret, proxy or telemetry variable. No shell; the two numbers are
 * integers from the job's limits. Throws for an entry that is not a file.
 */
export function parserLaunch(
  entry: URL,
  limits: Pick<BodyTextBackfillLimits, 'parserOldGenerationMb' | 'parserSemiSpaceMb'>,
  parentEnv: NodeJS.ProcessEnv,
): ParserLaunch {
  const path = fileURLToPath(entry);
  return {
    command: process.execPath,
    args: [
      `--max-old-space-size=${assertInteger(limits.parserOldGenerationMb)}`,
      `--max-semi-space-size=${assertInteger(limits.parserSemiSpaceMb)}`,
      // Source runs (tsx dev, vitest) load the TypeScript entry through tsx,
      // resolved from the working directory below; the compiled entry beside
      // the compiled job needs nothing.
      ...(path.endsWith('.ts') ? ['--import', 'tsx'] : []),
      path, PARSER_PROCESS_MARKER,
    ],
    options: {
      cwd: dirname(path),
      env: parentEnv.NODE_ENV === undefined ? {} : { NODE_ENV: parentEnv.NODE_ENV },
      // Nothing the parser writes goes anywhere; the fourth descriptor is the IPC channel.
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      // V8 serializer: strings keep their exact UTF-16 code units.
      serialization: 'advanced',
    },
  };
}

/**
 * One parser process. `ended` settles exactly once, by the first of `exit`,
 * `close`, or an `error` of a child that never started (such a child emits
 * `error` and `close` and no `exit`). Every wait on the child is registered
 * in `waiting`: a failure, a deadline or a termination rejects them all at
 * once and never waits for a send the child no longer reads (a late send
 * callback then settles nothing).
 */
class ParserChild {
  readonly ended: Promise<void>;
  private hasEnded = false;
  private failure: ParserFailure | null = null;
  private receiver: ((message: unknown) => void) | null = null;
  private readonly waiting = new Set<(error: Error) => void>();

  constructor(private readonly child: ChildProcess, onUnsolicited: () => void) {
    this.ended = new Promise((resolve) => {
      const end = () => {
        this.fail(new ParserFailure('ended'));
        if (this.hasEnded) return;
        this.hasEnded = true;
        resolve();
      };
      child.once('exit', end);
      child.once('close', end);
      child.on('error', () => {
        if (child.pid === undefined) end();
        else this.fail(new ParserFailure('channel'));
      });
    });
    child.on('disconnect', () => { this.fail(new ParserFailure('channel')); });
    child.on('message', (message: unknown) => {
      if (this.receiver) this.receiver(message);
      // A message nobody waits for breaks the protocol (one of a failed child is ignored).
      else if (!this.failure) onUnsolicited();
    });
  }

  /** The process id; undefined for a child that never started. */
  get pid(): number | undefined {
    return this.child.pid;
  }

  /** SIGKILL, only for a child that started and has not ended. */
  kill(): void {
    if (!this.hasEnded && this.child.pid !== undefined) this.child.kill('SIGKILL');
  }

  /** The first failure rejects everything that waits on the child, now and later. */
  fail(failure: ParserFailure): void {
    if (this.failure) return;
    this.failure = failure;
    this.receiver = null;
    for (const reject of [...this.waiting]) reject(failure);
  }

  private guard<T>(start: (resolve: (value: T) => void, reject: (error: Error) => void) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.failure) {
        reject(this.failure);
        return;
      }
      const fail = (error: Error) => {
        this.waiting.delete(fail);
        reject(error);
      };
      this.waiting.add(fail);
      start((value) => {
        this.waiting.delete(fail);
        resolve(value);
      }, fail);
    });
  }

  /** Resolves once the message was written to the channel (back-pressure: one message at a time). */
  send(message: unknown): Promise<void> {
    return this.guard<void>((resolve, reject) => {
      try {
        this.child.send(message as Parameters<ChildProcess['send']>[0], (error) => {
          if (error) reject(new ParserFailure('channel'));
          else resolve();
        });
      } catch {
        reject(new ParserFailure('channel'));
      }
    });
  }

  /**
   * Wait for messages. `read` sees each one synchronously as it arrives: it
   * returns a value to finish, `undefined` to keep waiting, or throws to
   * reject (nothing of a refused message is retained).
   */
  receive<T>(read: (message: unknown) => T | undefined): Promise<T> {
    return this.guard<T>((resolve, reject) => {
      this.receiver = (message) => {
        let value: T | undefined;
        try {
          value = read(message);
        } catch (error) {
          this.receiver = null;
          reject(error as Error);
          return;
        }
        if (value === undefined) return;
        this.receiver = null;
        resolve(value);
      };
    });
  }

  /**
   * Work that is only worth its result while the child lives (a transfer
   * into it). It settles with `work`, or rejects with the child's failure
   * the moment that occurs, whatever `work` awaits itself (a database answer
   * that never arrives): `signal` is aborted in the same step, so `work`
   * gives up what it holds, and whatever it settles with later is dropped.
   */
  during<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.failure) {
        reject(this.failure);
        return;
      }
      const abandon = new AbortController();
      const fail = (error: Error) => {
        this.waiting.delete(fail);
        abandon.abort(error);
        reject(error);
      };
      this.waiting.add(fail);
      work(abandon.signal).then(
        (value) => {
          this.waiting.delete(fail);
          resolve(value);
        },
        (error: Error) => {
          this.waiting.delete(fail);
          reject(error);
        },
      );
    });
  }
}

/** What a parser request reports while it runs; every callback is synchronous. */
export interface ParserProbe {
  /** D12 over the announced sizes, before any text is taken; throws to refuse the request. */
  admit?(metadata: readonly PairMetadata[]): void;
  /** Corrected bytes the request holds: its staged texts plus the parts received of the text in transfer. */
  onHeld?(bytes: number): void;
  /** One corrected text was taken completely. */
  onTaken?(bytes: number): void;
}

/** Forwards one piece of a pair's html or stored text to the parser, in parts. */
export type ParserSink = (field: 'html' | 'text', text: string) => Promise<void>;

/**
 * The transfer of one streamed pair. `abandoned` is aborted when the parser
 * process fails while the transfer runs (its deadline, an exit, a stop): the
 * transfer must then give up its connection at once and do nothing more.
 */
export type ParserTransfer = (sink: ParserSink, abandoned: AbortSignal) => Promise<void>;

const SHA256_HEX = /^[a-f0-9]{64}$/;

function hasExactKeys(value: object, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

/**
 * The `result` message of a request (protocol 2): one entry per sent key, in
 * order; `current`, `diverged` and `unevaluable` carry nothing else; an
 * `affected` entry carries its two digests and the size of its corrected
 * text, and no text. Anything else is a protocol violation.
 */
function readMetadata(message: unknown, requestId: number, keys: readonly string[]): PairMetadata[] {
  const answer = message as { type?: unknown; requestId?: unknown; results?: unknown } | null;
  if (
    !answer || answer.type !== 'result' || answer.requestId !== requestId
    || !Array.isArray(answer.results) || answer.results.length !== keys.length
  ) {
    throw new RunInterrupted('parser_protocol');
  }
  const results = answer.results as PairMetadata[];
  results.forEach((result, index) => {
    let valid = false;
    if (result && typeof result === 'object' && result.key === keys[index]) {
      if (result.outcome === 'affected') {
        const { correctedUnits: units, correctedBytes: bytes } = result;
        valid = hasExactKeys(result, ['key', 'outcome', 'htmlSha256', 'textSha256', 'correctedUnits', 'correctedBytes'])
          && SHA256_HEX.test(result.htmlSha256) && SHA256_HEX.test(result.textSha256)
          && Number.isSafeInteger(units) && Number.isSafeInteger(bytes)
          && units >= 0 && units <= bytes && bytes <= 3 * units;
      } else {
        valid = (result.outcome === 'current' || result.outcome === 'diverged' || result.outcome === 'unevaluable')
          && hasExactKeys(result, ['key', 'outcome']);
      }
    }
    if (!valid) throw new RunInterrupted('parser_protocol');
  });
  return results;
}

/**
 * The job's side of the parser process (design B §4.1.2–§4.1.3): a fresh
 * process must announce `ready` with its heap limit and classify the canary
 * pair before any row is sent; one request at a time; a failed request
 * discards the process, and the next request starts and proves a new one.
 *
 * A request sends its pairs in parts, then `classify`; the answer names
 * sizes only. `probe.admit` decides D12 over those sizes, and only then is
 * each corrected text taken, part by part, never beyond its announced size.
 * The texts are returned together when the last one has ended: a request
 * that fails at any point returns nothing.
 */
export class BodyTextBackfillParser {
  private child: ParserChild | null = null;
  /** The end of the latest child that was terminated; a replacement waits for it. */
  private draining: Promise<void> = Promise.resolve();
  private healthy = false;
  private protocolBroken = false;
  private nextRequestId = 1;
  /** Parser processes this client started. */
  starts = 0;
  /** The heap limit the latest parser process announced, in MiB. */
  heapLimitMib: number | null = null;

  /** Process id of the parser this client holds right now (diagnostics and tests). */
  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  constructor(
    private readonly limits: BodyTextBackfillLimits,
    private readonly entry: URL = bodyTextBackfillParserEntry(),
  ) {}

  /**
   * Ends the parser process and resolves once it is gone (and its memory
   * with it): for a child that never started, one that runs, one that has
   * ended, and a second call alike. The client stays usable: the next
   * request starts a new process unless the stop latch is set.
   */
  async terminate(): Promise<void> {
    const child = this.child;
    if (child) {
      this.child = null;
      this.healthy = false;
      child.fail(new ParserFailure('terminated'));
      child.kill();
      this.draining = child.ended;
    }
    await this.draining;
  }

  /**
   * The bound this process must actually run under: V8 sizes the heap as
   * old space + three semi-spaces. The parser's command line sets both, so
   * another announced limit means the runtime did not honour it; the
   * handshake then refuses to parse under an unknown bound.
   */
  private expectedHeapMb(): number {
    return this.limits.parserOldGenerationMb + 3 * this.limits.parserSemiSpaceMb;
  }

  private assertUsable(): void {
    if (stopLatched) throw new StopSignal();
    if (this.protocolBroken) throw new RunInterrupted('parser_protocol');
  }

  /** A deadline fails the child: every wait on it rejects, also a send the child never reads. */
  private arm(child: ParserChild, timeoutMs: number, reason: 'timeout' | 'transfer_timeout'): () => void {
    const timer = setTimeout(() => {
      child.fail(new ParserFailure(reason));
      child.kill();
    }, timeoutMs);
    return () => { clearTimeout(timer); };
  }

  /** Start a process, wait for `ready`, then prove it with the canary pair. */
  private async handshake(): Promise<ParserChild> {
    // The previous process is gone before a replacement exists.
    await this.terminate();
    this.assertUsable();
    let child: ParserChild;
    try {
      const launch = parserLaunch(this.entry, this.limits, process.env);
      child = new ParserChild(spawn(launch.command, launch.args, launch.options), () => { this.protocolBroken = true; });
    } catch {
      throw new RunInterrupted('parser_unavailable');
    }
    this.child = child;
    this.starts += 1;
    let disarm = this.arm(child, this.limits.handshakeTimeoutMs, 'timeout');
    try {
      const { ready } = await child.receive((message) => ({ ready: message }));
      disarm();
      this.assertUsable();
      const announced = ready as { type?: unknown; protocol?: unknown; heapSizeLimitMb?: unknown } | null;
      if (
        announced?.type !== 'ready' || announced.protocol !== PARSER_PROTOCOL
        || typeof announced.heapSizeLimitMb !== 'number'
      ) {
        throw new RunInterrupted('parser_protocol');
      }
      this.heapLimitMib = announced.heapSizeLimitMb;
      if (Math.abs(announced.heapSizeLimitMb - this.expectedHeapMb()) > PARSER_HEAP_TOLERANCE_MB) {
        throw new RunInterrupted('parser_heap_limit');
      }
      disarm = this.arm(child, this.limits.handshakeTimeoutMs, 'timeout');
      const requestId = this.nextRequestId++;
      const canary = { key: 'canary', html: CANARY.html, text: CANARY.text };
      const [answer] = await this.settle(child, requestId, await this.sendPairs(child, requestId, [canary]), {});
      this.assertUsable();
      if (
        answer?.outcome !== 'affected' || answer.corrected !== CANARY.corrected
        || answer.htmlSha256 !== sha256Hex(CANARY.html) || answer.textSha256 !== sha256Hex(CANARY.text)
      ) {
        throw new RunInterrupted('parser_unavailable');
      }
      this.healthy = true;
      return child;
    } catch (error) {
      await this.terminate();
      if (stopLatched) throw new StopSignal();
      if (error instanceof RunInterrupted || error instanceof StopSignal) throw error;
      throw new RunInterrupted('parser_unavailable');
    } finally {
      disarm();
    }
  }

  /** Send loaded pairs in parts (per pair its html, then its text); returns what `classify` announces. */
  private async sendPairs(
    child: ParserChild, requestId: number, pairs: readonly PairInput[],
  ): Promise<{ key: string; htmlUnits: number; textUnits: number }[]> {
    let index = 0;
    for (const pair of pairs) {
      for (const field of ['html', 'text'] as const) {
        for (const data of textChunks(pair[field])) {
          await child.send({ type: 'part', requestId, index, field, data });
          index += 1;
        }
      }
    }
    return pairs.map((pair) => ({ key: pair.key, htmlUnits: pair.html.length, textUnits: pair.text.length }));
  }

  /**
   * One corrected text. The allowance is enforced on every part before the
   * part is retained: the client never holds more of a text than its
   * metadata announced (and D12 admitted), whatever the parser sends.
   */
  private async take(
    child: ParserChild, requestId: number, entry: Extract<PairMetadata, { outcome: 'affected' }>,
    onPart: (receivedBytes: number) => void,
  ): Promise<string> {
    const parts: string[] = [];
    let units = 0;
    let bytes = 0;
    const [taken] = await Promise.all([
      child.receive<{ text: string }>((message) => {
        const part = message as {
          type?: unknown; requestId?: unknown; key?: unknown; field?: unknown; index?: unknown; data?: unknown;
        } | null;
        if (!part || part.requestId !== requestId || part.key !== entry.key) throw new RunInterrupted('parser_protocol');
        if (part.type === 'end') {
          if (units !== entry.correctedUnits || bytes !== entry.correctedBytes) throw new RunInterrupted('parser_protocol');
          return { text: parts.length === 1 ? parts[0]! : parts.join('') };
        }
        const data = part.data;
        if (
          part.type !== 'part' || part.field !== 'corrected' || part.index !== parts.length
          || typeof data !== 'string' || data.length < 1 || data.length > PARSER_CHUNK_UNITS
        ) {
          throw new RunInterrupted('parser_protocol');
        }
        const partBytes = Buffer.byteLength(data, 'utf8');
        if (units + data.length > entry.correctedUnits || bytes + partBytes > entry.correctedBytes) {
          throw new RunInterrupted('parser_protocol');
        }
        parts.push(data);
        units += data.length;
        bytes += partBytes;
        onPart(bytes);
        return undefined;
      }),
      child.send({ type: 'take', requestId, key: entry.key }),
    ]);
    return taken.text;
  }

  /**
   * `classify`, the metadata, D12 over it, then the takes in window order.
   * The taken texts are staged here and returned only when the last one has
   * ended, so a caller publishes a request as a whole or not at all.
   */
  private async settle(
    child: ParserChild, requestId: number, pairs: { key: string; htmlUnits: number; textUnits: number }[],
    probe: ParserProbe,
  ): Promise<PairResult[]> {
    const [answer] = await Promise.all([
      child.receive((message) => ({ message })),
      child.send({ type: 'classify', requestId, pairs }),
    ]);
    const metadata = readMetadata(answer.message, requestId, pairs.map((pair) => pair.key));
    // Before any take: a refused request never transfers a text.
    probe.admit?.(metadata);
    const results: PairResult[] = [];
    let staged = 0;
    for (const entry of metadata) {
      if (entry.outcome !== 'affected') {
        results.push(entry);
        continue;
      }
      const corrected = await this.take(child, requestId, entry, (received) => { probe.onHeld?.(staged + received); });
      staged += entry.correctedBytes;
      probe.onTaken?.(entry.correctedBytes);
      results.push({
        key: entry.key, outcome: 'affected', corrected, htmlSha256: entry.htmlSha256, textSha256: entry.textSha256,
      });
    }
    return results;
  }

  /** A request did not complete: the process is discarded first, then the failure is classified. */
  private async discard(error: unknown): Promise<null> {
    await this.terminate();
    if (stopLatched) throw new StopSignal();
    if (this.protocolBroken || error instanceof RunInterrupted) {
      throw error instanceof RunInterrupted ? error : new RunInterrupted('parser_protocol');
    }
    if (error instanceof ParserFailure) return null;
    // A refusal by `probe.admit`, or a failure of the caller's own transfer.
    throw error;
  }

  /**
   * One request of loaded pairs, under one deadline that covers the sends,
   * the result and every take. `null` = the request failed (time limit,
   * crash, memory limit, channel) on a process that had passed the canary;
   * the process is gone and nothing of the request was returned.
   */
  async classify(pairs: PairInput[], probe: ParserProbe = {}): Promise<PairResult[] | null> {
    this.assertUsable();
    const child = this.healthy && this.child ? this.child : await this.handshake();
    const requestId = this.nextRequestId++;
    const disarm = this.arm(child, this.limits.requestTimeoutMs, 'timeout');
    try {
      const results = await this.settle(child, requestId, await this.sendPairs(child, requestId, pairs), probe);
      this.assertUsable();
      return results;
    } catch (error) {
      return await this.discard(error);
    } finally {
      disarm();
    }
  }

  /**
   * One pair that the caller forwards piece by piece through `transfer`'s
   * sink (the pair is never held here). Two deadlines: the transfer deadline
   * covers `transfer` itself, whatever it awaits; its expiry returns
   * `'transfer_expired'`, which says nothing about the pair. The request
   * deadline then runs from `classify`. A transfer is never awaited beyond
   * the failure of its process: it is abandoned through its signal. Whatever
   * `transfer` throws is rethrown once the process is discarded.
   */
  async classifyStreamed(
    key: string, transfer: ParserTransfer, probe: ParserProbe = {},
  ): Promise<PairResult[] | null | 'transfer_expired'> {
    this.assertUsable();
    const child = this.healthy && this.child ? this.child : await this.handshake();
    const requestId = this.nextRequestId++;
    const units = { html: 0, text: 0 };
    let index = 0;
    let disarm = this.arm(child, this.limits.transactionTimeoutMs, 'transfer_timeout');
    try {
      await child.during((abandoned) => transfer(async (field, text) => {
        for (const data of textChunks(text)) {
          await child.send({ type: 'part', requestId, index, field, data });
          index += 1;
          units[field] += data.length;
        }
      }, abandoned));
      disarm();
      disarm = this.arm(child, this.limits.requestTimeoutMs, 'timeout');
      const results = await this.settle(child, requestId, [{ key, htmlUnits: units.html, textUnits: units.text }], probe);
      this.assertUsable();
      return results;
    } catch (error) {
      if (error instanceof ParserFailure && error.reason === 'transfer_timeout') {
        await this.terminate();
        if (stopLatched) throw new StopSignal();
        return 'transfer_expired';
      }
      return await this.discard(error);
    } finally {
      disarm();
    }
  }
}

// ─── Transactions ────────────────────────────────────────────────────────────

type TxMode = 'read_committed' | 'snapshot_read_only' | 'read_only';

interface RunMemory {
  parentHeap: NonNullable<BodyTextBackfillSummary['parentHeap']>;
  parser: NonNullable<BodyTextBackfillSummary['parser']>;
  held: NonNullable<BodyTextBackfillSummary['held']>;
}

interface RunContext {
  runId: string;
  seq: number;
  doc: BodyTextBackfillState;
  limits: BodyTextBackfillLimits;
  hooks: BodyTextBackfillHooks;
  pgVersion: number;
  lastStateWriteAt: number;
  parser: BodyTextBackfillParser;
  counts: Counts;
  bytesLoaded: number;
  heap: HeapReader;
  memory: RunMemory;
  /** False for the legacy writer seam: only the state document is maintained. */
  maintainTables: boolean;
}

/** Record the backend's used heap at a point where the job holds the most. */
function sampleHeap(ctx: RunContext): void {
  const used = ctx.heap().used_heap_size / MIB;
  const heap = ctx.memory.parentHeap;
  if (heap.peakUsedMib === null || used > heap.peakUsedMib) heap.peakUsedMib = Math.round(used);
}

/** Record the corrected bytes the backend holds right now (A, staged texts, parts in transfer). */
function noteHeld(ctx: RunContext, bytes: number): void {
  const held = ctx.memory.held;
  if (bytes > held.maxCorrectedBytes) held.maxCorrectedBytes = bytes;
  sampleHeap(ctx);
}

function assertInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid limit');
  return value;
}

async function beginTx(client: PoolClient, mode: TxMode, limits: BodyTextBackfillLimits, pgVersion: number): Promise<void> {
  const head = mode === 'read_committed'
    ? 'BEGIN ISOLATION LEVEL READ COMMITTED'
    : mode === 'snapshot_read_only'
      ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
      : 'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY';
  const parts = [
    head,
    `SET LOCAL lock_timeout = '${assertInteger(limits.lockTimeoutMs)}ms'`,
    `SET LOCAL statement_timeout = '${assertInteger(limits.statementTimeoutMs)}ms'`,
  ];
  if (pgVersion >= 170000) {
    parts.push(`SET LOCAL transaction_timeout = '${assertInteger(limits.transactionTimeoutMs)}ms'`);
  }
  await client.query(parts.join('; '));
}

/**
 * A checked-out client whose connection errors are recorded instead of
 * escaping as process events, released with `discard` when broken.
 *
 * With `abandoned`, the checkout ends the moment that signal is aborted,
 * whatever the operation awaits: the client is destroyed (pg closes the
 * socket under a statement in flight, and the session's transaction ends
 * with it) and never goes back to the pool. The operation must check the
 * signal after each of its own waits and not touch the client again.
 */
async function withClient<T>(
  operation: (client: PoolClient, broken: () => boolean) => Promise<T>,
  admission?: () => void,
  abandoned?: AbortSignal,
): Promise<T> {
  admission?.();
  let client: PoolClient;
  try {
    client = await getPool().connect();
  } catch {
    throw new OwnerUnresolved('busy');
  }
  try {
    // A checkout may have waited: re-check admission before any statement.
    admission?.();
    abandoned?.throwIfAborted();
  } catch (error) {
    client.release();
    throw error;
  }
  let discard: Error | undefined;
  const onError = (error: Error) => { discard = error; };
  client.on('error', onError);
  let released = false;
  const abandon = (): void => {
    // The destroyed client keeps its listener for whatever its socket still reports.
    released = true;
    client.release(new ConnectionLost('abandoned'));
  };
  abandoned?.addEventListener('abort', abandon, { once: true });
  try {
    return await operation(client, () => discard !== undefined);
  } catch (error) {
    // A lost connection (or an unknown COMMIT outcome) never goes back to the pool.
    if (!discard && (error instanceof ConnectionLost || isConnectionError(error))) {
      discard = error instanceof Error ? error : new Error('connection');
    }
    throw error;
  } finally {
    abandoned?.removeEventListener('abort', abandon);
    if (!released) {
      client.off('error', onError);
      client.release(discard);
    }
  }
}

/** One read-only observation statement in its own short transaction. */
async function observe<T extends Record<string, unknown>>(
  ctx: RunContext, mode: 'snapshot_read_only' | 'read_only', sql: string, params: unknown[],
): Promise<T[]> {
  await tick(ctx);
  try {
    return await withClient(async (client) => {
      await beginTx(client, mode, ctx.limits, ctx.pgVersion);
      try {
        const result = await client.query<T>(sql, params);
        await client.query('COMMIT');
        return result.rows;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }, assertNotStopped);
  } catch (error) {
    if (error instanceof OwnerUnresolved || error instanceof StopSignal || error instanceof RunInterrupted) throw error;
    // Observation commits nothing: a deadline, lock wait or lost connection
    // leaves the owner for a later attempt from Open.
    if (isBusyState(sqlState(error)) || isConnectionError(error)) throw new OwnerUnresolved('busy');
    throw error;
  }
}

interface LockedState {
  doc: BodyTextBackfillState;
  now: Date;
  updatedAt: Date;
  /** md5 of the stored row as this transaction found it (the coverage chain compares it). */
  md5: string;
}

async function readStateForUpdate(client: PoolClient, listMax: number): Promise<LockedState | null> {
  const result = await client.query<{ setting_value: string; updated_at: Date; now: Date; md5: string }>(
    `SELECT setting_value, updated_at, NOW() AS now, md5(setting_value) AS md5
       FROM admin_settings WHERE setting_key = $1 FOR UPDATE`,
    [BODY_TEXT_BACKFILL_STATE_KEY],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { doc: parseState(row.setting_value, listMax), now: row.now, updatedAt: row.updated_at, md5: row.md5 };
}

/** What a state write tells the list coverage (null: the legacy writer seam, which leaves it alone). */
interface CoverageWrite {
  /** md5 of the state row as the writing transaction found it under its lock. */
  foundMd5: string;
  /** This write is the claim of a fresh pass. */
  freshClaim: boolean;
  /** This write is a release that ends the pass's scan. */
  endsScan: boolean;
}

/**
 * The list coverage (#2115): one row, updated by every state write of a
 * backend that maintains the outcome list, after the state write and under
 * the same state row lock. The chain is intact when the stored md5 equals
 * the md5 of the state row the transaction found ($1): the previous state
 * write was then also made by such a backend. A fresh-pass claim ($3) keeps
 * an intact series or starts one at its pass ($4); any other write of a
 * broken chain clears both passes; a release that ends a scan ($5) inside a
 * series records the pass. Always: the md5 of the row just written ($2).
 */
const COVERAGE_SQL = `
  INSERT INTO body_text_backfill_list_coverage AS c (singleton, state_md5, since_pass, scanned_pass)
  VALUES (TRUE, $2, CASE WHEN $3::boolean THEN $4::integer END, NULL)
  ON CONFLICT (singleton) DO UPDATE SET state_md5 = EXCLUDED.state_md5,
    since_pass   = CASE WHEN c.state_md5 = $1 AND c.since_pass IS NOT NULL THEN c.since_pass WHEN $3::boolean THEN $4::integer END,
    scanned_pass = CASE WHEN c.state_md5 = $1 AND c.since_pass IS NOT NULL
                        THEN CASE WHEN $5::boolean THEN $4::integer ELSE c.scanned_pass END END`;

async function writeState(client: PoolClient, doc: BodyTextBackfillState, coverage: CoverageWrite | null): Promise<void> {
  const written = await client.query<{ md5: string }>(
    `UPDATE admin_settings SET setting_value = $2, updated_at = NOW() WHERE setting_key = $1
     RETURNING md5(setting_value) AS md5`,
    [BODY_TEXT_BACKFILL_STATE_KEY, JSON.stringify(StateSchema.parse(doc))],
  );
  const md5 = written.rows[0]?.md5;
  if (!coverage || md5 === undefined) return;
  await client.query(COVERAGE_SQL, [coverage.foundMd5, md5, coverage.freshClaim, doc.pass, coverage.endsScan]);
}

/** Read the state row `FOR UPDATE` and prove this run still owns it at `ctx.seq`. */
async function lockOwnState(ctx: RunContext, client: PoolClient): Promise<LockedState> {
  let state: LockedState | null;
  try {
    state = await readStateForUpdate(client, ctx.limits.transientListMax);
  } catch (error) {
    if (error instanceof BodyTextBackfillError) throw error;
    if (isBusyState(sqlState(error))) throw new RunInterrupted('state_timeout');
    throw error;
  }
  if (!state || state.doc.owner !== ctx.runId || state.doc.seq !== ctx.seq) throw new RunInterrupted('ownership_lost');
  return state;
}

/** Reconciliation read: writes nothing. 'committed' | 'not_committed'; anything else stops the run. */
async function reconcile(ctx: RunContext, expected: { owner: string | null; seq: number }): Promise<'committed' | 'not_committed'> {
  try {
    return await withClient(async (client) => {
      await beginTx(client, 'read_committed', ctx.limits, ctx.pgVersion);
      try {
        const state = await readStateForUpdate(client, ctx.limits.transientListMax);
        await client.query('ROLLBACK');
        if (!state) throw new RunInterrupted('ownership_lost');
        const { doc } = state;
        if (doc.seq === expected.seq && doc.owner === expected.owner
          && (expected.owner !== null || doc.lastOwner === ctx.runId)) return 'committed';
        if (doc.owner === ctx.runId && doc.seq === ctx.seq) return 'not_committed';
        throw new RunInterrupted('ownership_lost');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof RunInterrupted || error instanceof BodyTextBackfillError) throw error;
    throw new RunInterrupted('reconciliation_failed');
  }
}

interface FencedResult {
  doc: BodyTextBackfillState;
  /** Counter deltas the step commits (reported only once it is known committed). */
  delta: Counts;
  /** The step is a release that ends the pass's scan (list coverage). */
  endsScan?: boolean;
}

/** The step's COMMIT outcome was settled as not committed (§7 uncertain commit). */
class StepNotCommitted extends Error {
  override readonly name = 'StepNotCommitted';

  constructor(readonly reason: 'transaction_refused' | 'acknowledgment_lost') {
    super(reason);
  }
}

function assertNotStopped(): void {
  if (stopLatched) throw new StopSignal();
}

/**
 * A fenced transaction (§7): `admit` (the close's page-writer admission)
 * runs first, then the state row `FOR UPDATE` with ownership at `ctx.seq`,
 * then `body`, then `seq + 1` is written with its data and committed.
 * A connection-level failure anywhere (a transaction deadline ends the
 * session) is settled by the reconciliation read first: a step found
 * committed is applied, never redone. One found not committed is reported
 * with its cause — the session ended before COMMIT was sent (transaction
 * refused, e.g. the deadline) or during COMMIT (acknowledgment lost) — and
 * becomes `busy` for an owner step. Every step but the terminal release is
 * refused once the stop latch is set, also after a checkout that waited.
 */
async function fencedTransaction(
  ctx: RunContext, step: BodyTextBackfillStep, ownerId: number | null,
  body: (client: PoolClient, state: LockedState) => Promise<FencedResult>,
  admit?: (client: PoolClient) => Promise<void>,
): Promise<FencedResult> {
  const pending: { result?: FencedResult } = {};
  const apply = (result: FencedResult): FencedResult => {
    ctx.seq = result.doc.seq;
    ctx.doc = result.doc;
    ctx.lastStateWriteAt = performance.now();
    return result;
  };
  let acknowledgmentLost = false;
  try {
    return apply(await withClient(async (client, broken) => {
      try {
        await beginTx(client, 'read_committed', ctx.limits, ctx.pgVersion);
        await admit?.(client);
        const state = await lockOwnState(ctx, client);
        const { doc, delta, endsScan } = await body(client, state);
        const next = { ...doc, seq: ctx.seq + 1 };
        try {
          await writeState(client, next, ctx.maintainTables
            ? { foundMd5: state.md5, freshClaim: false, endsScan: endsScan === true } : null);
        } catch (error) {
          if (isBusyState(sqlState(error))) throw new RunInterrupted('state_timeout');
          throw error;
        }
        pending.result = { doc: next, delta };
        await ctx.hooks.beforeCommit?.(step, ownerId, client);
        if (broken()) throw new ConnectionLost('broken');
        try {
          await client.query('COMMIT');
        } catch (error) {
          if (!isConnectionError(error)) throw error;
          acknowledgmentLost = commitAnswerLost(error);
          throw new ConnectionLost('commit');
        }
        return pending.result;
      } catch (error) {
        if (error instanceof ConnectionLost || broken() || isConnectionError(error)) {
          throw error instanceof ConnectionLost ? error : new ConnectionLost('statement');
        }
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }, step === 'release' ? undefined : assertNotStopped));
  } catch (error) {
    if (!(error instanceof ConnectionLost)) throw error;
    const outcome = await reconcile(ctx, { owner: step === 'release' ? null : ctx.runId, seq: ctx.seq + 1 });
    if (outcome === 'committed' && pending.result) return apply(pending.result);
    if (outcome === 'committed') throw new RunInterrupted('reconciliation_failed');
    const cause = acknowledgmentLost ? 'acknowledgment_lost' : 'transaction_refused';
    logger.info({ job: 'body_text_backfill', pass: ctx.doc.pass, pageId: ownerId, step, cause },
      'body_text backfill step not committed');
    if (step === 'release') throw new StepNotCommitted(cause);
    throw new OwnerUnresolved('busy');
  }
}

/** Between statements and parser requests: stop latch, then the lease heartbeat. */
async function tick(ctx: RunContext): Promise<void> {
  if (stopLatched) throw new StopSignal();
  sampleHeap(ctx);
  // Eligibility uses a monotonic clock; the lease itself is judged on the database clock.
  if (performance.now() - ctx.lastStateWriteAt < ctx.limits.heartbeatMs) return;
  try {
    await fencedTransaction(ctx, 'heartbeat', null, async (_client, { doc }) => ({ doc, delta: {} }));
  } catch (error) {
    if (error instanceof OwnerUnresolved) throw new RunInterrupted('state_timeout');
    throw error;
  }
}

// ─── Owner observation ───────────────────────────────────────────────────────

type Column = 'published' | 'draft';
type CopyRef = { kind: 'page'; column: Column } | { kind: 'version'; id: string };

interface Affected {
  key: string;
  ref: CopyRef;
  htmlBytes: number;
  textBytes: number;
  htmlSha256: string;
  textSha256: string;
  corrected: string;
  correctedBytes: number;
}

interface Opened {
  pageId: number;
  c0: string;
  l0: string;
  version: number;
  frozen: boolean;
  cols: Record<Column, { htmlBytes: number | null; textBytes: number | null }>;
}

interface Observation {
  opened: Opened;
  affected: Affected[];
  correctedBytes: number;
  counts: Counts;
}

interface PendingPair {
  key: string;
  ref: CopyRef;
  htmlBytes: number;
  textBytes: number;
}

const PAGE_COLUMNS: Record<Column, { html: string; text: string }> = {
  published: { html: 'body_html', text: 'body_text' },
  draft: { html: 'draft_body_html', text: 'draft_body_text' },
};

function keyFor(ref: CopyRef): string {
  return ref.kind === 'page' ? `${ref.column === 'published' ? 'p' : 'd'}:` : `v:${ref.id}`;
}

function versionId(ref: CopyRef): string {
  if (ref.kind !== 'version') throw new Error('not a history copy');
  return ref.id;
}

function pageColumn(ref: CopyRef): Column {
  if (ref.kind !== 'page') throw new Error('not a page copy');
  return ref.column;
}

/** A copy's name in logs: the page column or the history row id. */
function copyName(ref: CopyRef): string {
  return ref.kind === 'page' ? ref.column : ref.id;
}

function count(counts: Counts, reason: BodyTextBackfillCounter, by = 1): void {
  counts[reason] = (counts[reason] ?? 0) + by;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Residual lines. `observation`: a per-copy scan reason as observed (no lock,
 * nothing recorded yet). `decision`: a whole-page outcome, logged only after
 * the transaction that records it is known committed.
 */
function logResidual(
  ctx: RunContext, ownerId: number, kind: 'observation' | 'decision', reason: string, detail: Record<string, unknown>,
): void {
  logger.warn(
    { job: 'body_text_backfill', pass: ctx.doc.pass, pageId: ownerId, kind, reason, ...detail },
    'body_text backfill residual',
  );
}

async function open(ctx: RunContext, ownerId: number): Promise<Opened | null> {
  await ctx.hooks.atOpen?.(ownerId);
  const rows = await observe<{
    c: string; l: string; version: number; frozen: boolean;
    phl: string | null; ptl: string | null; dhl: string | null; dtl: string | null;
  }>(ctx, 'snapshot_read_only',
    `SELECT content_revision::text AS c, lifecycle_revision::text AS l, version, baseline_id IS NOT NULL AS frozen,
            octet_length(body_html) AS phl, octet_length(body_text) AS ptl,
            octet_length(draft_body_html) AS dhl, octet_length(draft_body_text) AS dtl
       FROM pages WHERE id = $1`,
    [ownerId]);
  const row = rows[0];
  if (!row) return null;
  return {
    pageId: ownerId, c0: row.c, l0: row.l, version: row.version, frozen: row.frozen,
    cols: {
      published: { htmlBytes: toNumber(row.phl), textBytes: toNumber(row.ptl) },
      draft: { htmlBytes: toNumber(row.dhl), textBytes: toNumber(row.dtl) },
    },
  };
}

/** Group items into consecutive budgets; an item larger than the budget stands alone. */
function budgeted<T>(items: readonly T[], size: (item: T) => number, budget: number): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let used = 0;
  for (const item of items) {
    const bytes = size(item);
    if (current.length > 0 && used + bytes > budget) {
      groups.push(current);
      current = [];
      used = 0;
    }
    current.push(item);
    used += bytes;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

class OwnerScan {
  readonly affected: Affected[] = [];
  correctedBytes = 0;
  readonly counts: Counts = {};
  private readonly queue: PendingPair[] = [];
  private queuedBytes = 0;

  constructor(private readonly ctx: RunContext, readonly opened: Opened) {}

  private get ownerId(): number {
    return this.opened.pageId;
  }

  /**
   * D12, decided over a request's announced sizes before any of its texts is
   * taken: with A as it stands, each affected entry in window order counts
   * one copy and its corrected bytes, and the first one that crosses a limit
   * refuses the page. The detail counts the refused copy, as the limit does.
   */
  private reserve(metadata: readonly PairMetadata[]): void {
    let copies = this.affected.length;
    let bytes = this.correctedBytes;
    for (const entry of metadata) {
      if (entry.outcome !== 'affected') continue;
      copies += 1;
      bytes += entry.correctedBytes;
      if (copies > this.ctx.limits.maxAffectedCopies || bytes > this.ctx.limits.maxCorrectedBytes) {
        const refusal = new OwnerUnresolved('page_too_large');
        refusal.detail = { affectedCopies: copies, correctedBytes: bytes };
        throw refusal;
      }
    }
  }

  /** What every parser request of this owner reports: D12 first, then the bytes it holds. */
  private readonly probe: ParserProbe = {
    admit: (metadata) => { this.reserve(metadata); },
    onHeld: (bytes) => { noteHeld(this.ctx, this.correctedBytes + bytes); },
    onTaken: (bytes) => {
      const held = this.ctx.memory.held;
      if (bytes > held.largestTextTakenBytes) held.largestTextTakenBytes = bytes;
    },
  };

  /**
   * A pair with a column above the large bound is parsed alone and streamed
   * to the parser, never loaded here. So is a pair above the statement
   * budget: no pair reaches the parser from more than one statement outside
   * one snapshot.
   */
  private isStreamed(pair: PendingPair): boolean {
    const { largeColumnBytes, statementBytes } = this.ctx.limits;
    return pair.htmlBytes > largeColumnBytes || pair.textBytes > largeColumnBytes
      || pair.htmlBytes + pair.textBytes > statementBytes;
  }

  async enqueue(pair: PendingPair): Promise<void> {
    if (this.isStreamed(pair)) {
      await this.classifyStreamed(pair);
      return;
    }
    const bytes = pair.htmlBytes + pair.textBytes;
    if (this.queue.length > 0 && this.queuedBytes + bytes > this.ctx.limits.windowBytes) await this.flush();
    this.queue.push(pair);
    this.queuedBytes += bytes;
  }

  async flush(): Promise<void> {
    if (this.queue.length === 0) return;
    const window = this.queue.splice(0, this.queue.length);
    this.queuedBytes = 0;
    await this.classifyWindow(window);
  }

  private async statement(kind: string, bytes: number): Promise<void> {
    await this.ctx.hooks.onStatement?.({ kind, ownerId: this.ownerId, bytes });
  }

  /**
   * Load the bodies of an ordinary window under their SQL contract, each
   * pair by one statement; a pair that no longer matches makes the owner
   * `changed`.
   */
  private async load(pairs: PendingPair[]): Promise<PairInput[]> {
    const loaded = new Map<string, PairInput>();
    for (const pair of pairs) {
      if (pair.ref.kind !== 'page') continue;
      const column = PAGE_COLUMNS[pair.ref.column];
      await this.statement('load_page', pair.htmlBytes + pair.textBytes);
      const rows = await observe<{ html: string | null; text: string | null }>(this.ctx, 'read_only',
        `SELECT ${column.html} AS html, ${column.text} AS text
           FROM pages
          WHERE id = $1 AND baseline_id IS NULL
            AND octet_length(${column.html}) = $2 AND octet_length(${column.text}) = $3
            AND $2 <= $4 AND $3 <= $4`,
        [this.ownerId, pair.htmlBytes, pair.textBytes, this.ctx.limits.ceilingBytes]);
      const row = rows[0];
      if (!row) throw new OwnerUnresolved('changed');
      loaded.set(pair.key, { key: pair.key, html: row.html ?? '', text: row.text ?? '' });
    }
    const versionPairs = pairs.filter((pair) => pair.ref.kind === 'version');
    for (const group of budgeted(versionPairs, (pair) => pair.htmlBytes + pair.textBytes, this.ctx.limits.statementBytes)) {
      await this.loadVersions(group, loaded);
    }
    return pairs.map((pair) => {
      const input = loaded.get(pair.key);
      if (!input) throw new OwnerUnresolved('changed');
      return input;
    });
  }

  private async loadVersions(group: PendingPair[], loaded: Map<string, PairInput>): Promise<void> {
    await this.statement('load_versions', group.reduce((sum, pair) => sum + pair.htmlBytes + pair.textBytes, 0));
    const ids = group.map((pair) => versionId(pair.ref));
    const rows = await observe<{ id: string; html: string | null; text: string | null }>(this.ctx, 'read_only',
      `SELECT pv.id::text AS id, pv.body_html AS html, pv.body_text AS text
         FROM unnest($1::uuid[], $2::bigint[], $3::bigint[]) AS e(id, hl, tl)
         JOIN page_versions pv ON pv.id = e.id
        WHERE pv.page_id = $4
          AND octet_length(pv.body_html) = e.hl AND octet_length(pv.body_text) = e.tl
          AND e.hl <= $5 AND e.tl <= $5
          AND NOT EXISTS (SELECT 1 FROM page_baselines b WHERE b.version_snapshot_id = pv.id)`,
      [ids, group.map((pair) => pair.htmlBytes), group.map((pair) => pair.textBytes), this.ownerId,
        this.ctx.limits.ceilingBytes]);
    if (rows.length !== group.length) throw new OwnerUnresolved('changed');
    for (const row of rows) {
      const key = `v:${row.id}`;
      loaded.set(key, { key, html: row.html ?? '', text: row.text ?? '' });
    }
  }

  /**
   * Forward one pair to the parser in slices, html then text, without ever
   * holding a column here. Every slice statement runs on one connection in
   * one `REPEATABLE READ READ ONLY` transaction, so the parser classifies
   * one committed version of the row, complete (a snapshot takes no row lock
   * and delays no writer). Each statement repeats the row predicates of an
   * ordinary load; a row that does not match makes the owner `changed`. No
   * slice is kept after it was sent.
   *
   * `abandoned` ends the transfer from outside (its deadline, the end of the
   * parser): the connection is destroyed with its transaction at that
   * moment, also under a statement whose answer never arrives. Whatever this
   * function still awaited then finds the signal aborted when it resumes and
   * throws before it uses the connection, the sink or a hook again.
   */
  private async stream(pair: PendingPair, sink: ParserSink, abandoned: AbortSignal): Promise<void> {
    const { limits } = this.ctx;
    /** The slice statement of one column; its last two parameters are the position and the length. */
    const sliceOf = (field: 'html' | 'text'): { kind: string; sql: string; params: unknown[] } => {
      if (pair.ref.kind === 'page') {
        const column = PAGE_COLUMNS[pair.ref.column];
        return {
          kind: 'stream_page',
          sql: `SELECT substr(${column[field]}, $5, $6) AS slice
                  FROM pages
                 WHERE id = $1 AND baseline_id IS NULL
                   AND octet_length(${column.html}) = $2 AND octet_length(${column.text}) = $3
                   AND $2 <= $4 AND $3 <= $4`,
          params: [this.ownerId, pair.htmlBytes, pair.textBytes, limits.ceilingBytes],
        };
      }
      return {
        kind: 'stream_version',
        sql: `SELECT substr(pv.body_${field}, $6, $7) AS slice
                FROM page_versions pv
               WHERE pv.id = $1::uuid AND pv.page_id = $5
                 AND octet_length(pv.body_html) = $2 AND octet_length(pv.body_text) = $3
                 AND $2 <= $4 AND $3 <= $4
                 AND NOT EXISTS (SELECT 1 FROM page_baselines b WHERE b.version_snapshot_id = pv.id)`,
        params: [pair.ref.id, pair.htmlBytes, pair.textBytes, limits.ceilingBytes, this.ownerId],
      };
    };
    try {
      await withClient(async (client) => {
        await beginTx(client, 'snapshot_read_only', limits, this.ctx.pgVersion);
        try {
          abandoned.throwIfAborted();
          for (const field of ['html', 'text'] as const) {
            const { kind, sql, params } = sliceOf(field);
            const columnBytes = field === 'html' ? pair.htmlBytes : pair.textBytes;
            let from = 1;
            for (let read = 0; read < columnBytes; from += limits.streamSliceChars) {
              // A slice statement detoasts its column: it is reported with the column's bytes.
              await this.statement(kind, columnBytes);
              abandoned.throwIfAborted();
              const slice = (await client.query<{ slice: string | null }>(
                sql, [...params, from, limits.streamSliceChars],
              )).rows[0]?.slice;
              abandoned.throwIfAborted();
              if (!slice) throw new OwnerUnresolved('changed');
              const bytes = Buffer.byteLength(slice, 'utf8');
              read += bytes;
              if (read > columnBytes) throw new OwnerUnresolved('changed');
              await this.ctx.hooks.onStreamSlice?.({
                ownerId: this.ownerId, key: pair.key, field, from, units: slice.length, bytes,
              });
              abandoned.throwIfAborted();
              await sink(field, slice);
              abandoned.throwIfAborted();
            }
          }
          await client.query('COMMIT');
        } catch (error) {
          // An abandoned transfer has no connection any more: it went with its transaction.
          if (!abandoned.aborted) await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }, assertNotStopped, abandoned);
    } catch (error) {
      if (
        error instanceof OwnerUnresolved || error instanceof StopSignal || error instanceof RunInterrupted
        || error instanceof ParserFailure
      ) throw error;
      // The transfer commits nothing: a deadline, a lock wait or a lost
      // connection leaves the owner for a later attempt.
      if (isBusyState(sqlState(error)) || isConnectionError(error)) throw new OwnerUnresolved('busy');
      throw error;
    }
  }

  /** A pair was handed to the parser: counted once, never for a failed transfer or a repeated request. */
  private loaded(pair: PendingPair): void {
    this.ctx.bytesLoaded += pair.htmlBytes + pair.textBytes;
    this.ctx.hooks.onLoad?.({ ownerId: this.ownerId, key: pair.key, htmlBytes: pair.htmlBytes, textBytes: pair.textBytes });
  }

  /**
   * One streamed pair, alone and never repeated. The heartbeat is checked
   * before the snapshot, never inside it. A transfer that does not complete
   * in time says nothing about the copy: the owner is `busy`. A request that
   * fails once the pair is with the parser makes the copy `unevaluable`.
   */
  private async classifyStreamed(pair: PendingPair): Promise<void> {
    await tick(this.ctx);
    await this.ctx.hooks.beforeParserRequest?.(this.ownerId, [pair.key]);
    const held = this.ctx.memory.held;
    held.largeTransfers += 1;
    if (this.correctedBytes > held.maxCorrectedBytesAtLargeTransfer) {
      held.maxCorrectedBytesAtLargeTransfer = this.correctedBytes;
    }
    const results = await this.ctx.parser.classifyStreamed(pair.key, async (sink, abandoned) => {
      await this.stream(pair, sink, abandoned);
      // Never for a transfer that was given up, however late it returns.
      abandoned.throwIfAborted();
      this.loaded(pair);
    }, this.probe);
    if (results === 'transfer_expired') throw new OwnerUnresolved('busy');
    if (results) this.publish([pair], results);
    else this.unevaluable(pair);
  }

  private async classifyWindow(window: PendingPair[]): Promise<void> {
    const inputs = await this.load(window);
    for (const pair of window) this.loaded(pair);
    await tick(this.ctx);
    await this.ctx.hooks.beforeParserRequest?.(this.ownerId, window.map((pair) => pair.key));
    const results = await this.ctx.parser.classify(inputs, this.probe);
    if (results) {
      this.publish(window, results);
      return;
    }
    // The failed request published nothing: A, the counters and the residual
    // lines are as they were before the window.
    if (window.length === 1) {
      this.unevaluable(window[0]!);
      return;
    }
    // Request the same pairs again, each as a request of its own; a pair
    // that fails alone on a healthy parser is unevaluable.
    for (let index = 0; index < window.length; index += 1) {
      const pair = window[index]!;
      await tick(this.ctx);
      await this.ctx.hooks.beforeParserRequest?.(this.ownerId, [pair.key]);
      const single = await this.ctx.parser.classify([inputs[index]!], this.probe);
      if (single) this.publish([pair], single);
      else this.unevaluable(pair);
    }
  }

  private unevaluable(pair: PendingPair): void {
    count(this.counts, 'unevaluable');
    logResidual(this.ctx, this.ownerId, 'observation', 'unevaluable', describeCopy(pair));
  }

  /**
   * A completed request is published in one synchronous step, in window
   * order: members and bytes into A, the other outcomes into the counters,
   * the `unevaluable` lines. `reserve` admitted exactly these texts.
   */
  private publish(window: PendingPair[], results: PairResult[]): void {
    results.forEach((result, index) => {
      const pair = window[index]!;
      if (result.outcome === 'affected') {
        const correctedBytes = Buffer.byteLength(result.corrected, 'utf8');
        this.affected.push({
          key: pair.key, ref: pair.ref, htmlBytes: pair.htmlBytes, textBytes: pair.textBytes,
          htmlSha256: result.htmlSha256, textSha256: result.textSha256,
          corrected: result.corrected, correctedBytes,
        });
        this.correctedBytes += correctedBytes;
      } else if (result.outcome === 'unevaluable') {
        this.unevaluable(pair);
      } else {
        count(this.counts, result.outcome);
      }
    });
    noteHeld(this.ctx, this.correctedBytes);
  }

  /** Page columns: no_text → frozen → oversized → `&` flag → parser. */
  async scanPage(): Promise<void> {
    const candidates: PendingPair[] = [];
    for (const column of ['published', 'draft'] as const) {
      const { htmlBytes, textBytes } = this.opened.cols[column];
      if (htmlBytes === null || textBytes === null) {
        count(this.counts, 'no_text');
      } else if (this.opened.frozen) {
        count(this.counts, 'frozen');
      } else if (htmlBytes > this.ctx.limits.ceilingBytes || textBytes > this.ctx.limits.ceilingBytes) {
        count(this.counts, 'oversized');
        logResidual(this.ctx, this.ownerId, 'observation', 'oversized', { column, htmlBytes, textBytes });
      } else {
        candidates.push({ key: keyFor({ kind: 'page', column }), ref: { kind: 'page', column }, htmlBytes, textBytes });
      }
    }
    if (candidates.length === 0) return;
    const flags = new Map<string, boolean>();
    for (const group of budgeted(candidates, (pair) => pair.htmlBytes, this.ctx.limits.statementBytes)) {
      const want = (column: Column) => group.find((pair) => pageColumn(pair.ref) === column);
      const published = want('published');
      const draft = want('draft');
      await this.statement('ampersand_page', group.reduce((sum, pair) => sum + pair.htmlBytes, 0));
      // Like every byte-touching statement: both lengths rechecked, else changed.
      const rows = await observe<{ p: boolean | null; d: boolean | null }>(this.ctx, 'read_only',
        `SELECT CASE WHEN $2::bigint IS NOT NULL AND octet_length(body_html) = $2 AND octet_length(body_text) = $3
                     THEN strpos(body_html, '&') > 0 END AS p,
                CASE WHEN $4::bigint IS NOT NULL AND octet_length(draft_body_html) = $4
                          AND octet_length(draft_body_text) = $5
                     THEN strpos(draft_body_html, '&') > 0 END AS d
           FROM pages WHERE id = $1`,
        [this.ownerId, published?.htmlBytes ?? null, published?.textBytes ?? null,
          draft?.htmlBytes ?? null, draft?.textBytes ?? null]);
      const row = rows[0];
      if (!row) throw new OwnerUnresolved('changed');
      if (published) {
        if (row.p === null) throw new OwnerUnresolved('changed');
        flags.set(published.key, row.p);
      }
      if (draft) {
        if (row.d === null) throw new OwnerUnresolved('changed');
        flags.set(draft.key, row.d);
      }
    }
    for (const pair of candidates) {
      if (flags.get(pair.key)) await this.enqueue(pair);
      else count(this.counts, 'no_ampersand');
    }
  }

  /** History: keyset reads of ids, lengths and the link flag; no body access. */
  async scanHistory(): Promise<void> {
    // Keyset on the uuid column itself: no lower bound on the first read (the
    // nil UUID is a legal key), compared and ordered as uuid, never as text.
    let after: string | null = null;
    for (;;) {
      const rows: { id: string; hl: string | null; tl: string | null; linked: boolean }[] = await observe<{ id: string; hl: string | null; tl: string | null; linked: boolean }>(this.ctx, 'read_only',
        `SELECT pv.id::text AS id, octet_length(pv.body_html) AS hl, octet_length(pv.body_text) AS tl,
                EXISTS (SELECT 1 FROM page_baselines b WHERE b.version_snapshot_id = pv.id) AS linked
           FROM page_versions pv
          WHERE pv.page_id = $1 AND ($2::uuid IS NULL OR pv.id > $2::uuid)
          ORDER BY pv.id
          LIMIT $3`,
        [this.ownerId, after, this.ctx.limits.scanRows]);
      if (rows.length === 0) break;
      after = rows[rows.length - 1]!.id;
      const candidates: PendingPair[] = [];
      for (const row of rows) {
        const htmlBytes = toNumber(row.hl);
        const textBytes = toNumber(row.tl);
        // NULL html or NULL text: outside the job's rows, not counted.
        if (htmlBytes === null || textBytes === null) continue;
        if (row.linked) {
          count(this.counts, 'baseline_referenced');
        } else if (htmlBytes > this.ctx.limits.ceilingBytes || textBytes > this.ctx.limits.ceilingBytes) {
          count(this.counts, 'oversized');
          logResidual(this.ctx, this.ownerId, 'observation', 'oversized', { versionId: row.id, htmlBytes, textBytes });
        } else {
          const ref: CopyRef = { kind: 'version', id: row.id };
          candidates.push({ key: keyFor(ref), ref, htmlBytes, textBytes });
        }
      }
      for (const group of budgeted(candidates, (pair) => pair.htmlBytes, this.ctx.limits.statementBytes)) {
        await this.statement('ampersand_versions', group.reduce((sum, pair) => sum + pair.htmlBytes, 0));
        const flags = await observe<{ id: string; amp: boolean | null }>(this.ctx, 'read_only',
          `SELECT e.id::text AS id,
                  CASE WHEN octet_length(pv.body_html) = e.hl AND octet_length(pv.body_text) = e.tl
                            AND NOT EXISTS (SELECT 1 FROM page_baselines b WHERE b.version_snapshot_id = pv.id)
                       THEN strpos(pv.body_html, '&') > 0 END AS amp
             FROM unnest($1::uuid[], $2::bigint[], $3::bigint[]) AS e(id, hl, tl)
             JOIN page_versions pv ON pv.id = e.id AND pv.page_id = $4`,
          [group.map((pair) => versionId(pair.ref)), group.map((pair) => pair.htmlBytes),
            group.map((pair) => pair.textBytes), this.ownerId]);
        if (flags.length !== group.length) throw new OwnerUnresolved('changed');
        const byId = new Map(flags.map((flag) => [flag.id, flag.amp]));
        for (const pair of group) {
          const amp = byId.get(versionId(pair.ref));
          if (amp === null || amp === undefined) throw new OwnerUnresolved('changed');
          if (amp) await this.enqueue(pair);
          else count(this.counts, 'no_ampersand');
        }
      }
      await this.flush();
      if (rows.length < this.ctx.limits.scanRows) break;
    }
    await this.flush();
  }
}

function describeCopy(pair: PendingPair): Record<string, unknown> {
  return pair.ref.kind === 'page'
    ? { column: pair.ref.column, htmlBytes: pair.htmlBytes, textBytes: pair.textBytes }
    : { versionId: pair.ref.id, htmlBytes: pair.htmlBytes, textBytes: pair.textBytes };
}

async function observeOwner(ctx: RunContext, ownerId: number): Promise<Observation | null> {
  const opened = await open(ctx, ownerId);
  if (!opened) return null;
  const scan = new OwnerScan(ctx, opened);
  await scan.scanPage();
  await scan.scanHistory();
  await ctx.hooks.afterScan?.(ownerId, { affected: scan.affected.length });
  return { opened, affected: scan.affected, correctedBytes: scan.correctedBytes, counts: scan.counts };
}

// ─── The closing transaction (§6) ────────────────────────────────────────────

interface LockedPage {
  c: string;
  l: string;
  version: number;
  frozen: boolean;
  source: string;
  remote_version: number | null;
  has_modified_by: boolean;
  modified_at_null: boolean;
  phl: string | null;
  ptl: string | null;
  dhl: string | null;
  dtl: string | null;
}

type Decision = 'write' | 'paired_exempt' | 'identity_conflict' | 'unindexable';

const DIGEST = (column: string) => `encode(sha256(convert_to(${column}, 'UTF8')), 'hex')`;

class CloseTransaction {
  private readonly pageMembers: Map<Column, Affected>;
  private readonly versionMembers: Affected[];
  /** The rows or columns a whole-page refusal rests on (logged after commit). */
  evidence: Record<string, unknown> = {};
  /** The same, in the closed shape the outcome row stores. */
  basis: BodyTextBackfillOutcomeBasis | null = null;

  constructor(
    private readonly ctx: RunContext,
    private readonly client: PoolClient,
    private readonly observation: Observation,
  ) {
    this.pageMembers = new Map(observation.affected
      .filter((member) => member.ref.kind === 'page')
      .map((member) => [pageColumn(member.ref), member]));
    this.versionMembers = observation.affected.filter((member) => member.ref.kind === 'version');
  }

  private get ownerId(): number {
    return this.observation.opened.pageId;
  }

  private async statement(kind: string, bytes: number): Promise<void> {
    await this.ctx.hooks.onStatement?.({ kind, ownerId: this.ownerId, bytes });
  }

  private changed(): never {
    throw new OwnerUnresolved('changed');
  }

  /** Step 1: admission on this client. */
  async admit(): Promise<void> {
    if (!this.observation.opened.frozen) {
      await lockPageWrites(this.client, [this.ownerId]);
      return;
    }
    await lockPageWrites(this.client, []);
    await lockPageLifecycle(this.client, [this.ownerId]);
    const pending = await this.client.query(
      `SELECT 1 FROM page_write_intents WHERE status = 'pending' AND page_ids && ARRAY[$1]::integer[] LIMIT 1`,
      [this.ownerId],
    );
    if (pending.rows.length > 0) throw new PageWriteError(409, 'page_write_busy', 'Another external page write is unresolved');
  }

  /** Step 3: the page row FOR UPDATE, revisions and the page members' digests. */
  async lockPage(): Promise<LockedPage> {
    const result = await this.client.query<LockedPage>(
      `SELECT content_revision::text AS c, lifecycle_revision::text AS l, version, baseline_id IS NOT NULL AS frozen,
              source, remote_version, local_modified_by IS NOT NULL AS has_modified_by,
              local_modified_at IS NULL AS modified_at_null,
              octet_length(body_html) AS phl, octet_length(body_text) AS ptl,
              octet_length(draft_body_html) AS dhl, octet_length(draft_body_text) AS dtl
         FROM pages WHERE id = $1 FOR UPDATE`,
      [this.ownerId],
    );
    const page = result.rows[0];
    if (!page) throw new PageWriteError(404, 'page_not_found', 'One or more pages no longer exist');
    const opened = this.observation.opened;
    if (page.c !== opened.c0 || page.l !== opened.l0 || page.version !== opened.version || page.frozen !== opened.frozen) {
      this.changed();
    }
    for (const [column, member] of this.pageMembers) {
      const lengths = column === 'published' ? [page.phl, page.ptl] : [page.dhl, page.dtl];
      if (toNumber(lengths[0]) !== member.htmlBytes || toNumber(lengths[1]) !== member.textBytes) this.changed();
      const names = PAGE_COLUMNS[column];
      const parts = member.htmlBytes + member.textBytes <= this.ctx.limits.statementBytes
        ? [[names.html, names.text]] : [[names.html], [names.text]];
      const digests: Record<string, string> = {};
      for (const part of parts) {
        await this.statement('digest_page', part.reduce((sum, name) => sum
          + (name === names.html ? member.htmlBytes : member.textBytes), 0));
        const row = (await this.client.query<Record<string, string>>(
          `SELECT ${part.map((name) => `${DIGEST(name)} AS ${name}`).join(', ')} FROM pages WHERE id = $1`,
          [this.ownerId],
        )).rows[0];
        Object.assign(digests, row);
      }
      if (digests[names.html] !== member.htmlSha256 || digests[names.text] !== member.textSha256) this.changed();
    }
    return page;
  }

  /** Step 4: lock every row a lazy fill could change; constant-size result. */
  async drain(): Promise<void> {
    await this.client.query(
      `SELECT count(*) FROM (
         SELECT 1 FROM page_versions WHERE page_id = $1 AND body_html IS NULL FOR UPDATE NOWAIT
       ) AS l`,
      [this.ownerId],
    );
  }

  /** Step 5: the history members of A, FOR UPDATE NOWAIT, verified by id, digests and link. */
  async lockMembers(): Promise<void> {
    const singles = this.versionMembers.filter((m) => m.htmlBytes + m.textBytes > this.ctx.limits.statementBytes);
    const batched = this.versionMembers.filter((m) => m.htmlBytes + m.textBytes <= this.ctx.limits.statementBytes);
    const verify = async (group: Affected[], parts: ('html' | 'text')[]) => {
      await this.statement('lock_members', group.reduce((sum, m) => sum
        + (parts.includes('html') ? m.htmlBytes : 0) + (parts.includes('text') ? m.textBytes : 0), 0));
      const rows = (await this.client.query<{ id: string; h: string | null; t: string | null; linked: boolean }>(
        `SELECT pv.id::text AS id,
                ${parts.includes('html') ? DIGEST('pv.body_html') : 'NULL::text'} AS h,
                ${parts.includes('text') ? DIGEST('pv.body_text') : 'NULL::text'} AS t,
                EXISTS (SELECT 1 FROM page_baselines b WHERE b.version_snapshot_id = pv.id) AS linked
           FROM unnest($1::uuid[], $2::bigint[], $3::bigint[]) AS e(id, hl, tl)
           JOIN page_versions pv ON pv.id = e.id
          WHERE pv.page_id = $4 AND octet_length(pv.body_html) = e.hl AND octet_length(pv.body_text) = e.tl
          FOR UPDATE OF pv NOWAIT`,
        [group.map((m) => versionId(m.ref)), group.map((m) => m.htmlBytes), group.map((m) => m.textBytes),
          this.ownerId],
      )).rows;
      if (rows.length !== group.length) this.changed();
      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const member of group) {
        const row = byId.get(versionId(member.ref));
        if (!row || row.linked) this.changed();
        if (parts.includes('html') && row.h !== member.htmlSha256) this.changed();
        if (parts.includes('text') && row.t !== member.textSha256) this.changed();
      }
    };
    for (const group of budgeted(batched, (m) => m.htmlBytes + m.textBytes, this.ctx.limits.statementBytes)) {
      await verify(group, ['html', 'text']);
    }
    for (const member of singles) {
      await verify([member], ['html']);
      await verify([member], ['text']);
    }
  }

  /** Rule (b): equal stored text, different corrected text; records both members. */
  splitByEqualText(): boolean {
    const first = new Map<string, Affected>();
    for (const member of this.observation.affected) {
      const id = `${member.textBytes}:${member.textSha256}`;
      const seen = first.get(id);
      if (seen !== undefined && seen.corrected !== member.corrected) {
        this.evidence = { rule: 'b', members: [copyName(seen.ref), copyName(member.ref)] };
        this.basis = { kind: 'equal_text_split', members: [copyName(seen.ref), copyName(member.ref)] };
        return true;
      }
      if (!seen) first.set(id, member);
    }
    return false;
  }

  /** Rule (a): a copy outside A with stored text byte-equal to a member's. */
  async findWitness(page: LockedPage): Promise<boolean> {
    const memberTexts = new Map(this.observation.affected.map((m) => [`${m.textBytes}:${m.textSha256}`, copyName(m.ref)]));
    const lengths = [...new Set(this.observation.affected.map((m) => m.textBytes))];
    for (const column of ['published', 'draft'] as const) {
      if (this.pageMembers.has(column)) continue;
      const textBytes = toNumber(column === 'published' ? page.ptl : page.dtl);
      if (textBytes === null || !lengths.includes(textBytes)) continue;
      await this.statement('witness_page', textBytes);
      const row = (await this.client.query<{ t: string }>(
        `SELECT ${DIGEST(PAGE_COLUMNS[column].text)} AS t FROM pages WHERE id = $1`, [this.ownerId],
      )).rows[0];
      const member = row ? memberTexts.get(`${textBytes}:${row.t}`) : undefined;
      if (member !== undefined) {
        // A page column of a frozen page keeps its text by the freeze; any other page column is an ordinary copy.
        const witnessKind: BodyTextBackfillWitnessKind = page.frozen ? 'frozen_page_text' : 'other_copy';
        this.evidence = { rule: 'a', witness: column, witnessKind, member };
        this.basis = { kind: 'witness', witness: column, witnessKind, member };
        return true;
      }
    }
    const memberIds = this.versionMembers.map((m) => versionId(m.ref));
    // Same keyset rules as the scan: nullable first cursor, uuid comparison
    // and uuid order on the qualified column (the text alias would sort by
    // the database collation and could skip a witness at a window boundary).
    let after: string | null = null;
    for (;;) {
      const window: { id: string; tl: string }[] = (await this.client.query<{ id: string; tl: string }>(
        `SELECT pv.id::text AS id, octet_length(pv.body_text) AS tl
           FROM page_versions pv
          WHERE pv.page_id = $1 AND ($2::uuid IS NULL OR pv.id > $2::uuid) AND pv.body_text IS NOT NULL
            AND octet_length(pv.body_text) = ANY($3::bigint[]) AND NOT (pv.id = ANY($4::uuid[]))
          ORDER BY pv.id
          LIMIT $5`,
        [this.ownerId, after, lengths, memberIds, this.ctx.limits.scanRows],
      )).rows;
      if (window.length === 0) return false;
      after = window[window.length - 1]!.id;
      const candidates = window.map((row) => ({ id: row.id, tl: Number(row.tl) }));
      for (const group of budgeted(candidates, (row) => row.tl, this.ctx.limits.statementBytes)) {
        await this.statement('witness_versions', group.reduce((sum, row) => sum + row.tl, 0));
        const digests = (await this.client.query<{ id: string; tl: string; t: string | null }>(
          `SELECT e.id::text AS id, e.tl::text AS tl,
                  CASE WHEN octet_length(pv.body_text) = e.tl THEN ${DIGEST('pv.body_text')} END AS t
             FROM unnest($1::uuid[], $2::bigint[]) AS e(id, tl)
             JOIN page_versions pv ON pv.id = e.id AND pv.page_id = $3
            ORDER BY e.id`,
          [group.map((row) => row.id), group.map((row) => row.tl), this.ownerId],
        )).rows;
        for (const digest of digests) {
          if (digest.t === null || !memberTexts.has(`${digest.tl}:${digest.t}`)) continue;
          // The lock statement also says what kind of row the witness is:
          // two booleans, which name the remedy. No text leaves the database.
          const locked = await this.client.query<{ text_only: boolean; linked: boolean }>(
            `SELECT pv.body_html IS NULL AS text_only,
                    EXISTS (SELECT 1 FROM page_baselines b WHERE b.version_snapshot_id = pv.id) AS linked
               FROM page_versions pv
              WHERE pv.id = $1::uuid AND octet_length(pv.body_text) = $2 AND ${DIGEST('pv.body_text')} = $3
              FOR UPDATE OF pv NOWAIT`,
            [digest.id, Number(digest.tl), digest.t],
          );
          const row = locked.rows[0];
          if (row) {
            const member = memberTexts.get(`${digest.tl}:${digest.t}`)!;
            const witnessKind: BodyTextBackfillWitnessKind = row.linked
              ? 'baseline_snapshot' : row.text_only ? 'text_only_snapshot' : 'other_copy';
            this.evidence = { rule: 'a', witness: digest.id, witnessKind, member };
            this.basis = { kind: 'witness', witness: digest.id, witnessKind, member };
            return true;
          }
        }
      }
      if (window.length < this.ctx.limits.scanRows) return false;
    }
  }

  /** Rule (e), D13: the published write would move the snapshot identity onto an occupied key. */
  async identityConflict(page: LockedPage): Promise<boolean> {
    const published = this.pageMembers.get('published');
    if (!published) return false;
    const before = livePageVersion({
      source: page.source, version: page.version, remote_version: page.remote_version,
      local_modified_at: page.modified_at_null ? null : new Date(0),
    });
    // Rule A of migration 060 is the only way this write moves an input of
    // livePageVersion: the marker's NULL → non-NULL transition.
    const ruleA = page.has_modified_by && page.modified_at_null;
    const after = livePageVersion({
      source: page.source, version: page.version, remote_version: page.remote_version,
      local_modified_at: ruleA || !page.modified_at_null ? new Date(0) : null,
    });
    if (after.source === before.source && after.versionNumber === before.versionNumber) return false;
    // The slot's title is compared in the database: only the boolean leaves it.
    const slot = (await this.client.query<{
      id: string; same_title: boolean; hl: string | null; tl: string | null; linked: boolean;
    }>(
      `SELECT pv.id::text AS id, pv.title = p.title AS same_title,
              octet_length(pv.body_html) AS hl, octet_length(pv.body_text) AS tl,
              EXISTS (SELECT 1 FROM page_baselines b WHERE b.version_snapshot_id = pv.id) AS linked
         FROM page_versions pv JOIN pages p ON p.id = pv.page_id
        WHERE pv.page_id = $1 AND pv.source = $2 AND pv.version_number = $3
        FOR UPDATE OF pv NOWAIT`,
      [this.ownerId, after.source, after.versionNumber],
    )).rows[0];
    if (!slot) return false;
    this.evidence = { rule: 'e', column: 'published', slot: slot.id };
    this.basis = { kind: 'identity_slot', slot: slot.id };
    const hl = toNumber(slot.hl);
    const tl = toNumber(slot.tl);
    if (hl === null && tl === null) return !(slot.same_title && !slot.linked);
    if (!slot.same_title || hl !== published.htmlBytes) return true;
    await this.statement('identity_html', hl);
    const html = (await this.client.query<{ h: string }>(
      `SELECT ${DIGEST('body_html')} AS h FROM page_versions WHERE id = $1::uuid`, [slot.id],
    )).rows[0];
    if (html?.h !== published.htmlSha256) return true;
    const member = this.versionMembers.find((m) => versionId(m.ref) === slot.id);
    if (member) return member.corrected !== published.corrected;
    if (tl !== published.correctedBytes) return true;
    await this.statement('identity_text', tl);
    const text = (await this.client.query<{ t: string }>(
      `SELECT ${DIGEST('body_text')} AS t FROM page_versions WHERE id = $1::uuid`, [slot.id],
    )).rows[0];
    return text?.t !== sha256Hex(published.corrected);
  }

  /** Step 7: at most one page update, then the history members set-based. */
  async write(): Promise<'written' | 'unindexable'> {
    const published = this.pageMembers.get('published');
    const draft = this.pageMembers.get('draft');
    await this.client.query('SAVEPOINT body_text_backfill_page');
    if (published || draft) {
      const sql = published && draft
        ? 'UPDATE pages SET body_text = $2, draft_body_text = $3 WHERE id = $1'
        : published
          ? 'UPDATE pages SET body_text = $2 WHERE id = $1'
          : 'UPDATE pages SET draft_body_text = $2 WHERE id = $1';
      const params = published && draft
        ? [this.ownerId, published.corrected, draft.corrected]
        : [this.ownerId, (published ?? draft)!.corrected];
      await this.statement('write_page', (published?.correctedBytes ?? 0) + (draft?.correctedBytes ?? 0));
      try {
        const updated = await this.client.query(sql, params);
        if (updated.rowCount !== 1) this.changed();
      } catch (error) {
        // D9: identified by SQLSTATE and routine only (neither is translated).
        const routine = (error as { routine?: unknown }).routine;
        if (sqlState(error) === '54000' && routine === 'make_tsvector') {
          await this.client.query('ROLLBACK TO SAVEPOINT body_text_backfill_page');
          return 'unindexable';
        }
        throw error;
      }
    }
    const returned = new Set<string>();
    for (const budget of budgeted(this.versionMembers, (m) => m.correctedBytes, this.ctx.limits.statementBytes)) {
      for (let start = 0; start < budget.length; start += WRITE_ROWS_MAX) {
        const group = budget.slice(start, start + WRITE_ROWS_MAX);
        await this.statement('write_versions', group.reduce((sum, m) => sum + m.correctedBytes, 0));
        // One plain parameter per text, never an array of texts: the driver
        // builds an array parameter as one escaped literal in the heap, and
        // its size depends on the text (every `"` and `\` is escaped), so no
        // heap rule could bound that statement.
        const params: unknown[] = [];
        const values = group.map((member) => {
          params.push(versionId(member.ref), member.corrected);
          return `($${params.length - 1}::uuid, $${params.length}::text)`;
        });
        params.push(this.ownerId);
        const rows = (await this.client.query<{ id: string }>(
          `UPDATE page_versions pv SET body_text = v.t
             FROM (VALUES ${values.join(', ')}) AS v(id, t)
            WHERE pv.id = v.id AND pv.page_id = $${params.length}
            RETURNING pv.id::text AS id`,
          params,
        )).rows;
        for (const row of rows) returned.add(row.id);
      }
    }
    if (returned.size !== this.versionMembers.length
      || this.versionMembers.some((m) => !returned.has(versionId(m.ref)))) {
      this.changed();
    }
    return 'written';
  }

  /** Steps 3–7. */
  async run(): Promise<Decision> {
    const hooks = this.ctx.hooks;
    const page = await this.lockPage();
    await hooks.afterPageLock?.(this.ownerId, this.client);
    await this.drain();
    await hooks.afterDrain?.(this.ownerId, this.client);
    await this.lockMembers();
    await hooks.afterMembersLocked?.(this.ownerId, this.client);
    let decision: Decision = 'write';
    if (this.splitByEqualText() || await this.findWitness(page)) decision = 'paired_exempt';
    else if (await this.identityConflict(page)) decision = 'identity_conflict';
    await hooks.afterDecision?.(this.ownerId, this.client, decision);
    if (decision === 'write' && await this.write() === 'unindexable') decision = 'unindexable';
    return decision;
  }
}

// ─── Owner outcomes, recorded by fenced transactions ─────────────────────────

/** Move the cursor past `ownerId` (scan) or advance the retry position. */
function pastOwner(doc: BodyTextBackfillState, ownerId: number): BodyTextBackfillState {
  return { ...doc, cursor: ownerId };
}

function withoutTransient(doc: BodyTextBackfillState, ownerId: number): BodyTextBackfillState {
  if (doc.unresolved.overflow || !doc.unresolved.ids.includes(ownerId)) return doc;
  const ids = doc.unresolved.ids.filter((id) => id !== ownerId);
  return { ...doc, unresolved: { ...doc.unresolved, ids, count: ids.length, sample: ids.slice(0, SAMPLE_SIZE) } };
}

function withTransient(doc: BodyTextBackfillState, ownerId: number, max: number): BodyTextBackfillState {
  const current = doc.unresolved;
  if (current.overflow) {
    return {
      ...doc,
      unresolved: {
        ...current,
        count: current.count + 1,
        sample: current.sample.length < SAMPLE_SIZE ? [...current.sample, ownerId] : current.sample,
      },
    };
  }
  if (current.ids.includes(ownerId)) return doc;
  const ids = [...current.ids, ownerId].sort((a, b) => a - b);
  if (ids.length > max) {
    return { ...doc, unresolved: { ids: [], overflow: true, count: ids.length, sample: ids.slice(0, SAMPLE_SIZE) } };
  }
  return { ...doc, unresolved: { ids, overflow: false, count: ids.length, sample: ids.slice(0, SAMPLE_SIZE) } };
}

function withCounts(doc: BodyTextBackfillState, delta: Counts): BodyTextBackfillState {
  const passTotals = { ...doc.passTotals };
  const totals = { ...doc.totals };
  addCounts(passTotals, delta);
  addCounts(totals, delta);
  return { ...doc, passTotals, totals };
}

function progress(ctx: RunContext, ownerId: number | null, step: string, delta: Counts): void {
  addCounts(ctx.counts, delta);
  logger.info({
    job: 'body_text_backfill', pass: ctx.doc.pass, phase: ctx.doc.phase, pageId: ownerId, step,
    bytesLoaded: ctx.bytesLoaded, delta,
  }, 'body_text backfill progress');
}

/**
 * The outcome list (#2115): one row per page a pass decided not to repair as
 * a whole. Written and removed only in the body of the fenced transaction
 * that records the decision in the state row, after `lockOwnState`: one
 * COMMIT covers both, and a stale owner never reaches the write. Lock order:
 * … state row → page row → history rows → outcome row → coverage row.
 */
async function writeOutcome(
  ctx: RunContext, client: PoolClient, ownerId: number, pass: number,
  outcome: { reason: BodyTextBackfillReason; copies: number; correctedBytes: number | null; basis: BodyTextBackfillOutcomeBasis },
): Promise<void> {
  if (!ctx.maintainTables) return;
  await client.query(
    `INSERT INTO body_text_backfill_page_outcomes (page_id, reason, pass, copies, corrected_bytes, basis, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
     ON CONFLICT (page_id) DO UPDATE SET reason = EXCLUDED.reason, pass = EXCLUDED.pass, copies = EXCLUDED.copies,
       corrected_bytes = EXCLUDED.corrected_bytes, basis = EXCLUDED.basis, decided_at = EXCLUDED.decided_at`,
    [ownerId, outcome.reason, pass, outcome.copies, outcome.correctedBytes,
      JSON.stringify(BodyTextBackfillOutcomeBasisSchema.parse(outcome.basis))],
  );
}

/** The page was repaired, or has nothing to correct: it is no longer listed. */
async function deleteOutcome(ctx: RunContext, client: PoolClient, ownerId: number): Promise<void> {
  if (!ctx.maintainTables) return;
  await client.query('DELETE FROM body_text_backfill_page_outcomes WHERE page_id = $1', [ownerId]);
}

async function checkpointUnresolved(
  ctx: RunContext, ownerId: number, reason: OwnerUnresolved['reason'], detail?: OwnerUnresolved['detail'],
): Promise<void> {
  let committed: FencedResult;
  try {
    committed = await fencedTransaction(ctx, 'checkpoint', ownerId,
      (client, { doc, now }) => checkpointBody(ctx, client, ownerId, reason, detail, doc, now));
  } catch (error) {
    if (!(error instanceof OutcomeRefused)) throw error;
    // The page was not decided: the rolled-back checkpoint is repeated as a
    // plain one, which writes no outcome row.
    await checkpointUnresolved(ctx, ownerId, error.reason);
    return;
  }
  const { delta } = committed;
  progress(ctx, ownerId, Object.keys(delta)[0] ?? reason, delta);
  if (reason === 'page_too_large') logResidual(ctx, ownerId, 'decision', 'page_too_large', detail ?? {});
}

async function checkpointBody(
  ctx: RunContext, client: PoolClient, ownerId: number, reason: OwnerUnresolved['reason'],
  detail: OwnerUnresolved['detail'], doc: BodyTextBackfillState, now: Date,
): Promise<FencedResult> {
  const next = pastOwner(doc, ownerId);
  if (reason === 'gone') {
    // A trashed page still exists; only an absent row is gone.
    const exists = await client.query('SELECT 1 FROM pages WHERE id = $1', [ownerId]);
    if (exists.rows.length > 0) {
      return { doc: withCounts(withTransient(next, ownerId, ctx.limits.transientListMax), { changed: 1 }), delta: { changed: 1 } };
    }
    return { doc: withCounts(withoutTransient(next, ownerId), { gone: 1 }), delta: { gone: 1 } };
  }
  if (reason === 'page_too_large') {
    if (!detail) throw new Error('page_too_large without sizes');
    // The figures are where the check stopped (the crossing copy included),
    // not the page's totals. A new row's foreign-key check takes a key share
    // lock on the page: a page held `FOR UPDATE` past the lock deadline, or
    // deleted meanwhile, refuses the row, not the run.
    try {
      await writeOutcome(ctx, client, ownerId, doc.pass, {
        reason: 'page_too_large', copies: detail.affectedCopies, correctedBytes: detail.correctedBytes,
        basis: { kind: 'size', affectedCopies: detail.affectedCopies, correctedBytes: detail.correctedBytes },
      });
    } catch (error) {
      const state = sqlState(error);
      if (state === '55P03' || state === '57014' || state === '40P01') throw new OutcomeRefused('busy');
      if (state === '23503') throw new OutcomeRefused('gone');
      throw error;
    }
    // A refusal, not an exemption: counted once, never in the transient
    // list, and it schedules the daily full pass from this pass's start —
    // unless an earlier trigger is already stored (one an explicit restart
    // carried), which this checkpoint must not postpone.
    const passStart = Date.parse(doc.passStartedAt ?? now.toISOString());
    const refused = withoutTransient(next, ownerId);
    return {
      doc: withCounts({
        ...refused,
        tooLarge: refused.tooLarge + 1,
        nextFullPassAfter: earliest(refused.nextFullPassAfter, new Date(passStart + DAY_MS).toISOString()),
      }, { page_too_large: 1 }),
      delta: { page_too_large: 1 },
    };
  }
  return {
    doc: withCounts(withTransient(next, ownerId, ctx.limits.transientListMax), { [reason]: 1 }),
    delta: { [reason]: 1 },
  };
}

/** A empty: lock the page row FOR SHARE and close only if nothing moved since Open. */
async function fencedCloseEmpty(ctx: RunContext, observation: Observation): Promise<void> {
  const { opened } = observation;
  const delta: Counts = { ...observation.counts, owners: 1 };
  await fencedTransaction(ctx, 'fenced_close', opened.pageId, async (client, { doc }) => {
    let row: { c: string; l: string; version: number } | undefined;
    try {
      row = (await client.query<{ c: string; l: string; version: number }>(
        `SELECT content_revision::text AS c, lifecycle_revision::text AS l, version FROM pages WHERE id = $1 FOR SHARE`,
        [opened.pageId],
      )).rows[0];
    } catch (error) {
      // Contention on this page's row is the owner's, as in the closing
      // transaction (the state row is already locked: its timeouts stay run
      // failures). Rolled back, then recorded by a `busy` checkpoint.
      if (isBusyState(sqlState(error))) throw new OwnerUnresolved('busy');
      throw error;
    }
    if (!row) throw new OwnerUnresolved('gone');
    if (row.c !== opened.c0 || row.l !== opened.l0 || row.version !== opened.version) throw new OwnerUnresolved('changed');
    await deleteOutcome(ctx, client, opened.pageId);
    return { doc: withCounts(withoutTransient(pastOwner(doc, opened.pageId), opened.pageId), delta), delta };
  });
  progress(ctx, opened.pageId, 'closed', delta);
}

function mapAdmissionRefusal(error: PageWriteError): OwnerUnresolved | RunInterrupted {
  switch (error.reason) {
    case 'page_is_frozen':
      return new OwnerUnresolved('changed');
    case 'page_not_found':
      return new OwnerUnresolved('gone');
    case 'runtime_quiescing':
    case 'runtime_quiesced':
    case 'runtime_fenced':
    case 'runtime_unknown':
    case 'runtime_mismatch':
      return new RunInterrupted(error.reason);
    default:
      return new OwnerUnresolved('busy');
  }
}

/**
 * The closing transaction (§6) inside `withPageWriterOperation`, whose
 * `runtime_quiescing` refusal is thrown before a client is opened. Lock
 * order: epoch → hierarchy → lifecycle (admission) → state row → page row →
 * version rows → outcome row → coverage row.
 *
 * Before a close that holds more corrected text than one ordinary window,
 * the parser process is released: an idle healthy parser keeps hundreds of
 * MiB resident, and the write adds driver buffers on top of the texts held
 * here. The next parser request starts and proves a fresh process.
 */
async function closeOwner(ctx: RunContext, observation: Observation): Promise<void> {
  const ownerId = observation.opened.pageId;
  await tick(ctx);
  if (observation.correctedBytes > ctx.limits.windowBytes) await ctx.parser.terminate();
  let result: FencedResult;
  let decided: { decision: Decision; evidence: Record<string, unknown> } | undefined;
  try {
    result = await withPageWriterOperation(() => {
      let close: CloseTransaction | null = null;
      return fencedTransaction(ctx, 'close', ownerId, async (client, { doc }) => {
        const decision = await close!.run();
        decided = { decision, evidence: close!.evidence };
        // The D9 savepoint is rolled back before the decision is final, so the row is outside it.
        if (decision === 'write') {
          await deleteOutcome(ctx, client, ownerId);
        } else {
          const basis = decision === 'unindexable' ? { kind: 'published_text' as const } : close!.basis;
          if (!basis) throw new Error('whole-page decision without a basis');
          await writeOutcome(ctx, client, ownerId, doc.pass, {
            reason: decision, copies: observation.affected.length, correctedBytes: null, basis,
          });
        }
        const delta: Counts = { ...observation.counts, owners: 1 };
        count(delta, decision === 'write' ? 'repaired' : decision, observation.affected.length);
        return { doc: withCounts(withoutTransient(pastOwner(doc, ownerId), ownerId), delta), delta };
      }, async (client) => {
        await ctx.hooks.beforeAdmission?.(ownerId, client);
        close = new CloseTransaction(ctx, client, observation);
        await close.admit();
        await ctx.hooks.afterAdmission?.(ownerId, client);
      });
    });
  } catch (error) {
    if (error instanceof PageWriteError) throw mapAdmissionRefusal(error);
    if (isBusyState(sqlState(error))) throw new OwnerUnresolved('busy');
    throw error;
  }
  progress(ctx, ownerId, 'closed', result.delta);
  // A whole-page refusal is reported only now that its record is committed.
  if (decided && decided.decision !== 'write') {
    logResidual(ctx, ownerId, 'decision', decided.decision, {
      copies: observation.affected.length,
      ...(decided.decision === 'unindexable' ? { column: 'published' } : decided.evidence),
    });
  }
}

async function processOwner(ctx: RunContext, ownerId: number): Promise<void> {
  try {
    const observation = await observeOwner(ctx, ownerId);
    if (!observation) throw new OwnerUnresolved('gone');
    if (observation.affected.length === 0) await fencedCloseEmpty(ctx, observation);
    else await closeOwner(ctx, observation);
  } catch (error) {
    if (!(error instanceof OwnerUnresolved)) throw error;
    await checkpointUnresolved(ctx, ownerId, error.reason, error.detail);
  }
}

// ─── Claim, pass bookkeeping, release ───────────────────────────────────────

type Claim =
  | { kind: 'claimed'; doc: BodyTextBackfillState; fresh: boolean }
  /**
   * `moved`: seen by the reconciliation read of an uncertain claim, as a row
   * that is neither this claim's nor the one it replaced. Whether the claim
   * committed before that write is not known.
   */
  | { kind: 'already_running'; doc: BodyTextBackfillState; moved: boolean }
  | { kind: 'already_completed' | 'waiting'; doc: BodyTextBackfillState }
  | { kind: 'not_committed'; doc: BodyTextBackfillState | null; reason: 'transaction_refused' | 'acknowledgment_lost' };

/**
 * The reconciliation read of an uncertain claim ended without a verdict: the
 * claim wrote the state row and whether it committed is not known. `cause`
 * is the read's own error, which ends the invocation as it always did.
 */
class ClaimUnverified extends Error {
  override readonly name = 'ClaimUnverified';

  constructor(override readonly cause: unknown) {
    super('claim unverified');
  }
}

/** Read once per process; every later transaction can then set its whole-transaction deadline. */
let serverVersion: number | null = null;

/**
 * Open a bootstrap transaction (fast path, claim, claim reconciliation) with
 * the job's lock and statement deadlines, and its transaction deadline once
 * the server version is known. No bootstrap statement runs on a bare pool
 * query: an uncommitted first insert of the state key or a table lock can
 * only delay the job by its own deadlines.
 */
async function beginBootstrap(client: PoolClient, mode: 'read_committed' | 'read_only', limits: BodyTextBackfillLimits): Promise<number> {
  await beginTx(client, mode, limits, serverVersion ?? 0);
  if (serverVersion === null) {
    const version = Number((await client.query<{ v: string }>("SELECT current_setting('server_version_num') AS v")).rows[0]?.v ?? 0);
    serverVersion = version;
    if (version >= 170000) {
      await client.query(`SET LOCAL transaction_timeout = '${assertInteger(limits.transactionTimeoutMs)}ms'`);
    }
  }
  return serverVersion;
}

function due(doc: BodyTextBackfillState, now: Date): boolean {
  return doc.nextFullPassAfter !== null && Date.parse(doc.nextFullPassAfter) <= now.getTime();
}

/** Attempts for the idempotent first-row insert whose outcome was uncertain. */
const BOOTSTRAP_ATTEMPTS = 3;

/**
 * The bootstrap (§7): the `new` document is inserted with `ON CONFLICT DO
 * NOTHING` in its own committed, deadline-bounded transaction before any
 * claim. Idempotent, so an uncertain outcome (connection lost, also inside
 * COMMIT) is settled by repeating it: a repeat waits on the unique key for an
 * insert still committing, and a repeat that commits proves the row exists.
 */
async function ensureStateRow(limits: BodyTextBackfillLimits): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await withClient(async (client) => {
        await beginBootstrap(client, 'read_committed', limits);
        try {
          await client.query(
            `INSERT INTO admin_settings (setting_key, setting_value, updated_at) VALUES ($1, $2, NOW())
             ON CONFLICT (setting_key) DO NOTHING`,
            [BODY_TEXT_BACKFILL_STATE_KEY, JSON.stringify(initialBodyTextBackfillState())],
          );
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }, assertNotStopped);
      return;
    } catch (error) {
      if (!isConnectionError(error) || attempt >= BOOTSTRAP_ATTEMPTS) throw error;
    }
  }
}

/**
 * The claim (§7): the committed state row `FOR UPDATE` in one
 * deadline-bounded transaction. A connection lost around COMMIT is
 * reconciled by locking that row again, which waits for a COMMIT still in
 * flight: our run id at the attempted `seq` → claimed; the previously locked
 * owner and `seq` still there → not committed; anything else → another runner
 * holds it. The row's absence is never read as "not committed".
 *
 * A claim that would write first checks the backend's free V8 heap
 * (`parent_heap_limit`): the backend holds an owner's corrected texts
 * itself, and one that cannot would die on the same owner at every restart.
 * The refusal rolls back, so nothing is claimed. A precondition, not a
 * guarantee: other requests allocate after it.
 */
async function claim(
  runId: string, restart: boolean, limits: BodyTextBackfillLimits, hooks: BodyTextBackfillHooks,
  heap: HeapReader, memory: RunMemory, witness: BackfillWitness | null,
): Promise<Claim> {
  const attempted: { value?: { next: BodyTextBackfillState; previous: { owner: string | null; seq: number }; fresh: boolean } } = {};
  let acknowledgmentLost = false;
  const assertFreeHeap = () => {
    const { heap_size_limit: limit, used_heap_size: used } = heap();
    memory.parentHeap.usedAtClaimMib = Math.round(used / MIB);
    memory.parentHeap.peakUsedMib = memory.parentHeap.usedAtClaimMib;
    if (limit - used < BODY_TEXT_BACKFILL_NEEDED_FREE_HEAP_MIB * MIB) {
      throw new BodyTextBackfillError('parent_heap_limit', 'claim', null);
    }
  };
  try {
    return await withClient(async (client, broken) => {
      try {
        await beginBootstrap(client, 'read_committed', limits);
        // Validation barrier for every claim, a forced restart included: an
        // invalid document fails here and is never replaced.
        const state = await readStateForUpdate(client, limits.transientListMax);
        if (!state) throw new BodyTextBackfillError('state_invalid', 'claim', null);
        const { doc, now, updatedAt } = state;
        const live = doc.owner !== null && now.getTime() - updatedAt.getTime() < limits.leaseMs;
        const stale = doc.owner !== null && !live;
        const scanUnfinished = !(doc.status === 'done' || doc.status === 'waiting'
          || (doc.phase === 'retry' && (doc.status === 'idle' || (doc.status === 'running' && stale))));
        let next: BodyTextBackfillState;
        let fresh = false;
        if (live) {
          await client.query('ROLLBACK');
          return { kind: 'already_running', doc, moved: false };
        }
        const owed = due(doc, now) && !scanUnfinished;
        if (restart || owed || doc.status === 'new') {
          assertFreeHeap();
          const highWater = (await client.query<{ max: number | null }>('SELECT max(id) AS max FROM pages')).rows[0]?.max ?? 0;
          fresh = true;
          next = {
            ...doc, status: 'running', owner: runId, seq: doc.seq + 1, pass: doc.pass + 1,
            passStartedAt: now.toISOString(), highWater, phase: 'scan', cursor: 0,
            unresolved: { ids: [], overflow: false, count: 0, sample: [] }, tooLarge: 0, passTotals: {},
            // A due trigger is consumed by this pass. An explicit restart
            // before a stored, still-future trigger carries it: the re-check
            // it stands for is still owed after this pass (endOfPass keeps
            // the earlier of the two), also when this pass is interrupted.
            nextFullPassAfter: restart && !owed && doc.nextFullPassAfter !== null && !due(doc, now)
              ? doc.nextFullPassAfter : null,
          };
        } else if (doc.status === 'done' || doc.status === 'waiting') {
          await client.query('ROLLBACK');
          return { kind: doc.status === 'done' ? 'already_completed' : 'waiting', doc };
        } else {
          assertFreeHeap();
          next = { ...doc, status: 'running', owner: runId, seq: doc.seq + 1 };
        }
        attempted.value = { next, previous: { owner: doc.owner, seq: doc.seq }, fresh };
        await writeState(client, next, witness ? { foundMd5: state.md5, freshClaim: fresh, endsScan: false } : null);
        await witness?.record(client, runId, next.pass);
        await hooks.beforeCommit?.('claim', null, client);
        if (broken()) throw new ConnectionLost('broken');
        try {
          await client.query('COMMIT');
        } catch (error) {
          if (!isConnectionError(error)) throw error;
          acknowledgmentLost = commitAnswerLost(error);
          throw new ConnectionLost('commit');
        }
        return { kind: 'claimed', doc: next, fresh };
      } catch (error) {
        if (error instanceof ConnectionLost || broken() || isConnectionError(error)) {
          throw error instanceof ConnectionLost ? error : new ConnectionLost('statement');
        }
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }, assertNotStopped);
  } catch (error) {
    if (!(error instanceof ConnectionLost)) throw error;
    const reason = acknowledgmentLost ? 'acknowledgment_lost' : 'transaction_refused';
    const tried = attempted.value;
    if (!tried) return { kind: 'not_committed', doc: null, reason };
    await hooks.beforeClaimReconciliation?.();
    let current: BodyTextBackfillState;
    try {
      current = await reconcileClaim(limits);
    } catch (cause) {
      throw new ClaimUnverified(cause);
    }
    if (current.owner === runId && current.seq === tried.next.seq) {
      return { kind: 'claimed', doc: tried.next, fresh: tried.fresh };
    }
    if (current.owner === tried.previous.owner && current.seq === tried.previous.seq) {
      return { kind: 'not_committed', doc: current, reason };
    }
    return { kind: 'already_running', doc: current, moved: true };
  }
}

/**
 * Reconciliation read for an uncertain claim: the committed state row
 * `FOR UPDATE` under the lock deadline (so a COMMIT still in flight is
 * waited for), nothing written. A missing row or an expired deadline stops
 * the run without a verdict.
 */
async function reconcileClaim(limits: BodyTextBackfillLimits): Promise<BodyTextBackfillState> {
  let state: LockedState | null;
  try {
    state = await withClient(async (client) => {
      await beginBootstrap(client, 'read_committed', limits);
      try {
        const locked = await readStateForUpdate(client, limits.transientListMax);
        await client.query('ROLLBACK');
        return locked;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof BodyTextBackfillError) throw error;
    throw new RunInterrupted('reconciliation_failed');
  }
  if (!state) throw new RunInterrupted('reconciliation_failed');
  return state.doc;
}

function earliest(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(left) <= Date.parse(right) ? left : right;
}

/**
 * The end-of-pass table of §8. A trigger carried by an explicit restart
 * (still stored in `nextFullPassAfter`) is kept when it is earlier.
 */
function endOfPass(doc: BodyTextBackfillState, now: Date): BodyTextBackfillState {
  const daily = new Date(Date.parse(doc.passStartedAt ?? now.toISOString()) + DAY_MS).toISOString();
  const carried = doc.nextFullPassAfter;
  const transient = doc.unresolved;
  if (!transient.overflow && transient.ids.length === 0) {
    // Completion means no transient work remains, not that every page was
    // repaired. Retain the refusal in the list and counters and recheck daily.
    const recheck = doc.tooLarge > 0 ? daily
      : new Date(now.getTime() + (doc.firstCompletedAt === null ? FIRST_RECHECK_MS : LATER_RECHECK_MS)).toISOString();
    return {
      ...doc, status: 'done', phase: 'scan', cursor: 0, tooLarge: 0, overflowBackoffMs: null,
      completedAt: now.toISOString(),
      firstCompletedAt: doc.firstCompletedAt ?? now.toISOString(),
      nextFullPassAfter: earliest(recheck, carried),
    };
  }
  if (!transient.overflow) {
    return {
      ...doc, status: 'idle', phase: 'retry', cursor: 0,
      nextFullPassAfter: earliest(doc.tooLarge > 0 ? daily : null, carried),
    };
  }
  if (doc.tooLarge > 0) {
    return { ...doc, status: 'waiting', phase: 'scan', cursor: 0, nextFullPassAfter: earliest(daily, carried) };
  }
  const backoff = Math.min((doc.overflowBackoffMs ?? OVERFLOW_BACKOFF_START_MS / 2) * 2, OVERFLOW_BACKOFF_MAX_MS);
  return {
    ...doc, status: 'waiting', phase: 'scan', cursor: 0, overflowBackoffMs: backoff,
    nextFullPassAfter: earliest(new Date(now.getTime() + backoff).toISOString(), carried),
  };
}

/** Attempts for a terminal release that was settled as not committed while this run still owns the row. */
const RELEASE_ATTEMPTS = 3;

async function release(ctx: RunContext, finished: boolean, failing: boolean): Promise<BodyTextBackfillState> {
  const { doc } = await fencedTransaction(ctx, 'release', null, async (client, { doc: current, now }) => {
    // A failed pass may release the lease before its failure can be recorded.
    // Leave the evidence intact until that transaction commits.
    if (ctx.maintainTables && !failing) await closeBackfillAttempt(client, ctx.runId);
    const settled = finished ? endOfPass(current, now) : { ...current, status: 'idle' as const };
    // A finished scan moves the pass to retry, waiting or done: the list has then seen every page of it.
    return {
      doc: { ...settled, owner: null, lastOwner: ctx.runId }, delta: {},
      endsScan: finished && current.phase === 'scan',
    };
  });
  return doc;
}

async function nextOwnerId(ctx: RunContext): Promise<number | null> {
  // Checked before either branch: "no next owner" ends the pass only when
  // the run was not stopped (the retry branch reads no database to notice).
  if (stopLatched) throw new StopSignal();
  const { doc } = ctx;
  if (doc.phase === 'retry') return doc.unresolved.ids.find((id) => id > doc.cursor) ?? null;
  const rows = await observe<{ id: number }>(ctx, 'read_only',
    'SELECT id FROM pages WHERE id > $1 AND id <= $2 ORDER BY id LIMIT 1', [doc.cursor, doc.highWater]);
  return rows[0]?.id ?? null;
}

function outcomeOf(doc: BodyTextBackfillState): BodyTextBackfillOutcome {
  if (doc.status === 'done') return 'done';
  if (doc.status === 'waiting') return 'waiting';
  return doc.phase === 'retry' ? 'retry' : 'idle';
}

/** The ≤ 500-character result BullMQ stores in `job_history`. */
export function formatBodyTextBackfillSummary(summary: BodyTextBackfillSummary): string {
  const counts = COUNTERS.filter((key) => summary.counts[key]).map((key) => `${key}=${summary.counts[key]}`).join(' ');
  const text = `body_text backfill ${summary.outcome}${summary.interruptCode ? ` (${summary.interruptCode})` : ''}`
    + `; pass ${summary.pass} ${summary.phase}; ${counts || 'no changes'}; bytes ${summary.bytesLoaded}`;
  return text.length <= SUMMARY_MAX ? text : `${text.slice(0, SUMMARY_MAX - 1)}…`;
}

/**
 * The unlocked fast path: a tick on `done`/`waiting` with nothing due is one
 * settings read, in a read-only transaction bound by the job's deadlines. The
 * document is validated here too (an invalid one fails, never skipped).
 */
async function nothingDue(limits: BodyTextBackfillLimits): Promise<
  { doc: BodyTextBackfillState; kind: 'already_completed' | 'waiting' } | { kind: 'absent' } | null
> {
  const row = await withClient(async (client) => {
    await beginBootstrap(client, 'read_only', limits);
    try {
      const result = await client.query<{ setting_value: string; now: Date }>(
        'SELECT setting_value, NOW() AS now FROM admin_settings WHERE setting_key = $1',
        [BODY_TEXT_BACKFILL_STATE_KEY],
      );
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }, assertNotStopped);
  if (!row) return { kind: 'absent' };
  const doc = parseState(row.setting_value, limits.transientListMax);
  if ((doc.status === 'done' || doc.status === 'waiting') && !due(doc, row.now)) {
    return { doc, kind: doc.status === 'done' ? 'already_completed' : 'waiting' };
  }
  return null;
}

/** A failure before or around the claim: a fixed code; nothing was claimed. */
function bootstrapCode(error: unknown): string {
  if (error instanceof StopSignal) return 'stopped';
  if (error instanceof RunInterrupted) return error.code;
  if (error instanceof OwnerUnresolved) return 'pool_unavailable';
  if (isBusyState(sqlState(error))) return 'state_timeout';
  if (isConnectionError(error)) return 'connection_lost';
  return 'claim_failed';
}

/**
 * One invocation. `runId` is the invocation id: the claim's owner id, the id
 * of every summary and terminal line, and the id of a failed attempt's record.
 */
async function execute(
  options: BodyTextBackfillOptions, runId: string, witness: BackfillWitness | null, onClaim?: ClaimObserver,
): Promise<BodyTextBackfillSummary> {
  const limits: BodyTextBackfillLimits = { ...BODY_TEXT_BACKFILL_LIMITS, ...options.limits };
  const hooks = options.hooks ?? {};
  const restart = options.restart === true;
  const heap = options.heapStatistics ?? getHeapStatistics;
  const memory: RunMemory = {
    parentHeap: {
      limitMib: Math.round(heap().heap_size_limit / MIB), usedAtClaimMib: null, peakUsedMib: null,
      neededFreeMib: BODY_TEXT_BACKFILL_NEEDED_FREE_HEAP_MIB,
    },
    parser: { starts: 0, heapLimitMib: null },
    held: { maxCorrectedBytes: 0, maxCorrectedBytesAtLargeTransfer: 0, largeTransfers: 0, largestTextTakenBytes: 0 },
  };
  const empty = (outcome: BodyTextBackfillOutcome, doc: BodyTextBackfillState | null, interruptCode?: string): BodyTextBackfillSummary => ({
    outcome, runId, pass: doc?.pass ?? 0, phase: doc?.phase ?? 'scan', counts: {}, bytesLoaded: 0,
    ...(interruptCode ? { interruptCode } : {}),
    ...memory,
  });
  let claimed: Claim;
  try {
    assertNotStopped();
    // A restart skips the fast path but not validation: the claim reads and
    // validates the document before it would replace anything.
    const fast = restart ? { kind: 'absent' as const } : await nothingDue(limits);
    if (fast && fast.kind !== 'absent') return empty(fast.kind, fast.doc);
    if (fast) await ensureStateRow(limits);
    assertNotStopped();
    await witness?.open(limits);
    claimed = await claim(runId, restart, limits, hooks, heap, memory, witness);
  } catch (thrown) {
    // An uncertain claim without a verdict ends the invocation as its
    // reconciliation read's error does; only what a pass request hears differs.
    const unverified = thrown instanceof ClaimUnverified;
    const error: unknown = unverified ? thrown.cause : thrown;
    const refused = (reason: string): BodyTextBackfillPassResult => (
      unverified ? { result: 'unknown', reason: 'reconciliation_failed' } : { result: 'not_started', reason }
    );
    if (error instanceof BodyTextBackfillError) {
      // The heap figures of a refused claim belong on its terminal line.
      if (error.code === 'parent_heap_limit') error.summary = empty('interrupted', null, error.code);
      onClaim?.(refused(error.code));
      throw error;
    }
    const code = bootstrapCode(error);
    onClaim?.(refused(code));
    if (code === 'claim_failed') throw new BodyTextBackfillError(code, 'claim', null);
    return empty('interrupted', null, code);
  }
  if (claimed.kind === 'not_committed') {
    onClaim?.({ result: 'not_started', reason: `claim_${claimed.reason}` });
    return empty('interrupted', claimed.doc, `claim_${claimed.reason}`);
  }
  if (claimed.kind !== 'claimed') {
    // Of these, a restart can only find the job running: it claims whatever rests.
    if (claimed.kind === 'already_running') {
      onClaim?.(claimed.moved ? { result: 'unknown', reason: 'state_moved' } : { result: 'not_started', reason: 'lease_held' });
    }
    return empty(claimed.kind, claimed.doc);
  }
  onClaim?.({ result: 'started', pass: claimed.doc.pass });

  const parser = new BodyTextBackfillParser(limits, options.parserEntry);
  activeParser = parser;
  const ctx: RunContext = {
    runId, seq: claimed.doc.seq, doc: claimed.doc, limits, hooks, pgVersion: serverVersion ?? 0,
    lastStateWriteAt: performance.now(), parser, counts: {}, bytesLoaded: 0, heap, memory, maintainTables: witness !== null,
  };
  let finished = false;
  let interruptCode: string | undefined;
  let failure: BodyTextBackfillError | undefined;
  let ownerId: number | null = null;
  try {
    for (;;) {
      ownerId = await nextOwnerId(ctx);
      if (ownerId === null) break;
      await processOwner(ctx, ownerId);
    }
    finished = true;
  } catch (error) {
    if (error instanceof StopSignal) {
      interruptCode = 'stopped';
    } else if (error instanceof RunInterrupted) {
      interruptCode = error.code;
      failure = new BodyTextBackfillError(error.code, ctx.doc.phase, ownerId);
    } else if (error instanceof OwnerUnresolved) {
      // Only the next-owner read can surface here (its deadline expired).
      interruptCode = 'busy';
    } else if (error instanceof BodyTextBackfillError) {
      interruptCode = error.code;
      failure = error;
    } else {
      interruptCode = sqlState(error) ? `sql_${sqlState(error)}` : 'internal';
      failure = new BodyTextBackfillError(interruptCode, ctx.doc.phase, ownerId);
    }
  } finally {
    await parser.terminate();
    if (activeParser === parser) activeParser = null;
  }

  let releasedDoc = ctx.doc;
  if (interruptCode !== 'ownership_lost') {
    for (let attempt = 1; ; attempt += 1) {
      try {
        releasedDoc = await release(ctx, finished, failure !== undefined);
        break;
      } catch (error) {
        // Retried only while the reconciliation read proved this run still
        // owns the row at its sequence; never another owner's lease.
        if (error instanceof StepNotCommitted && attempt < RELEASE_ATTEMPTS) continue;
        interruptCode ??= error instanceof RunInterrupted ? error.code : 'release_failed';
        break;
      }
    }
  }
  memory.parser = {
    starts: parser.starts, heapLimitMib: parser.heapLimitMib === null ? null : Math.round(parser.heapLimitMib),
  };
  const summary: BodyTextBackfillSummary = {
    outcome: interruptCode ? 'interrupted' : outcomeOf(releasedDoc),
    runId, pass: releasedDoc.pass, phase: releasedDoc.phase, counts: ctx.counts, bytesLoaded: ctx.bytesLoaded,
    ...(interruptCode ? { interruptCode } : {}),
    ...memory,
  };
  if (failure) {
    failure.summary = summary;
    throw failure;
  }
  return summary;
}

/** One sanitized terminal line for every invocation, in both queue modes. */
function logTerminal(summary: BodyTextBackfillSummary, failure?: BodyTextBackfillError): void {
  if (failure) {
    logger.error({
      job: 'body_text_backfill', ...summary,
      outcome: 'failed', code: failure.code, failedPhase: failure.phase, failedPageId: failure.ownerId,
    }, 'body_text backfill run finished');
    return;
  }
  logger.info({ job: 'body_text_backfill', ...summary }, 'body_text backfill run finished');
}

/** Failed attempts kept (#2115): the ten with the latest reported failure time. */
const FAILED_ATTEMPTS_KEPT = 10;

/**
 * A failed attempt records itself (#2115): the fixed code and phase of its
 * terminal line, its invocation id and the time of that line on this
 * process's clock, stored as given; the database adds its own clock as
 * `recorded_at`. One transaction of its own, tried once, with the job's
 * ordinary deadlines. It takes the recorders' advisory lock first, so its
 * insert and prune see every committed record and the table holds at most
 * ten rows after every commit: the ten with the latest `failed_at`, whoever
 * recorded first (a late record of an earlier failure can remove itself and
 * nothing later).
 *
 * The record closes only this attempt's marker. It takes no lock on the
 * state row, and nothing in the claim, lease, release, coverage or a pass
 * request reads the record. Only the status read does.
 *
 * Never throws and never retries. A record known not to be written is logged
 * `failure_record_failed`; a COMMIT that got no answer may have committed or
 * not and is logged `failure_record_unconfirmed`. Nothing reconciles either.
 */
async function recordFailedAttempt(
  attempt: { attemptId: string; code: string; phase: string; failedAt: Date },
  limits: BodyTextBackfillLimits, hooks: BodyTextBackfillHooks,
): Promise<void> {
  let unconfirmed = false;
  try {
    await hooks.beforeFailureRecord?.(attempt.attemptId);
    await withClient(async (client, broken) => {
      try {
        await beginBootstrap(client, 'read_committed', limits);
        await client.query('SELECT pg_advisory_xact_lock($1)', [BODY_TEXT_BACKFILL_FAILED_ATTEMPTS_LOCK_ID]);
        await client.query(
          `INSERT INTO body_text_backfill_failed_attempts (attempt_id, code, phase, failed_at, recorded_at)
           VALUES ($1::uuid, $2, $3, $4::timestamptz, clock_timestamp())
           ON CONFLICT (attempt_id) DO NOTHING`,
          [attempt.attemptId, attempt.code, attempt.phase, attempt.failedAt.toISOString()],
        );
        await client.query(
          `DELETE FROM body_text_backfill_failed_attempts
            WHERE attempt_id IN (SELECT attempt_id FROM body_text_backfill_failed_attempts
                                  ORDER BY failed_at DESC, attempt_id DESC OFFSET $1)`,
          [FAILED_ATTEMPTS_KEPT],
        );
        await closeBackfillAttempt(client, attempt.attemptId);
        await hooks.beforeCommit?.('failure_record', null, client);
        if (broken()) throw new ConnectionLost('broken');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      try {
        await client.query('COMMIT');
      } catch (error) {
        // An error answer refused the transaction. No answer at all: it may have committed.
        if (!commitAnswerLost(error)) throw error;
        unconfirmed = true;
        throw new ConnectionLost('commit');
      }
    });
  } catch (error) {
    logger.warn({
      job: 'body_text_backfill', runId: attempt.attemptId,
      code: unconfirmed ? 'failure_record_unconfirmed' : 'failure_record_failed',
      sqlState: sqlState(error) ?? null,
    }, 'body_text backfill failure record');
  }
}

/**
 * The whole invocation: the run, its one terminal line and, when that line
 * says `failed`, the attempt's record. `activeRun` holds this promise, so a
 * stop waits for the record before the pool is closed.
 */
async function invoke(
  options: BodyTextBackfillOptions, invocationId: string, onClaim?: ClaimObserver,
): Promise<BodyTextBackfillSummary> {
  const witness = options.legacyWriter ? null : new BackfillWitness();
  try {
    const summary = await execute(options, invocationId, witness, onClaim);
    logTerminal(summary);
    return summary;
  } catch (error) {
    // Never let raw PostgreSQL or parser text leave the job.
    const failure = error instanceof BodyTextBackfillError
      ? error
      : new BodyTextBackfillError(sqlState(error) ? `sql_${sqlState(error)}` : 'internal', 'run', null);
    const summary = failure.summary ?? {
      outcome: 'interrupted' as const, runId: invocationId, pass: 0, phase: 'scan' as const, counts: {}, bytesLoaded: 0,
      interruptCode: failure.code,
    };
    // The time of the failed terminal line on this process's clock, taken
    // before any connection is asked for: records are ordered by it, however
    // late one is stored.
    const failedAt = options.now?.() ?? new Date();
    logTerminal(summary, failure);
    if (witness) {
      await recordFailedAttempt(
        { attemptId: invocationId, code: failure.code, phase: failure.phase, failedAt },
        { ...BODY_TEXT_BACKFILL_LIMITS, ...options.limits }, options.hooks ?? {},
      );
    }
    throw failure;
  } finally {
    await witness?.close();
  }
}

/**
 * One invocation of this process, which runs one at a time. `onClaim` hears
 * once what became of the invocation's own claim.
 */
async function start(options: BodyTextBackfillOptions, onClaim?: ClaimObserver): Promise<BodyTextBackfillSummary> {
  // The invocation id exists before anything else: every summary and every
  // terminal line carries it, a failure before the claim included.
  const invocationId = randomUUID();
  if (activeRun) {
    const summary: BodyTextBackfillSummary = {
      outcome: 'already_running', runId: invocationId, pass: 0, phase: 'scan', counts: {}, bytesLoaded: 0,
    };
    logTerminal(summary);
    onClaim?.({ result: 'not_started', reason: 'local_run_active' });
    return summary;
  }
  const run = invoke(options, invocationId, onClaim);
  activeRun = run;
  try {
    return await run;
  } finally {
    if (activeRun === run) activeRun = null;
  }
}

/**
 * Run the job once: claim (or resume) a pass, process owners until the pass
 * or the retry tick ends, release. One run per process at a time.
 */
export function runBodyTextBackfill(options: BodyTextBackfillOptions = {}): Promise<BodyTextBackfillSummary> {
  return start(options);
}

// ─── Requested pass (#2116) ──────────────────────────────────────────────────

/**
 * What became of a pass request's own claim. `started`: it committed fresh
 * pass `pass`. `not_started`: no claim of the request committed, for the
 * fixed reason. `unknown`: the claim wrote the state row and whether it
 * committed is not known. None of them says who holds the job now.
 */
export type BodyTextBackfillPassResult =
  | { result: 'started'; pass: number }
  | { result: 'not_started'; reason: string }
  | { result: 'unknown'; reason: 'reconciliation_failed' | 'state_moved' };

/** A pass request's answer: its claim's result, or that the claim had not settled in time (`settled` then tells). */
export type BodyTextBackfillPassAnswer =
  | BodyTextBackfillPassResult
  | { result: 'unknown'; reason: 'still_deciding'; settled: Promise<BodyTextBackfillPassResult> };

type ClaimObserver = (result: BodyTextBackfillPassResult) => void;

/** Longest wait of a pass request for its own claim, which has no single deadline of its own. */
const PASS_REQUEST_WAIT_MS = 60_000;

export interface BodyTextBackfillPassOptions extends Omit<BodyTextBackfillOptions, 'restart'> {
  /** Test seam: the longest wait for the request's own claim. */
  waitMs?: number;
}

/**
 * An administrator's request for a new full pass (#2116): one invocation
 * with the explicit-restart option, in this process, answered with what
 * became of its own claim. Nothing is enqueued, checked beforehand or
 * repeated, and no answer says who holds the lease.
 *
 * A process already inside a run answers `local_run_active` at once, before
 * any database read. A claim that has not settled within the wait is
 * answered `still_deciding` and is not cancelled: when it settles, its run
 * proceeds as if `started` had been answered, or ends.
 *
 * The invocation logs its own terminal line and records its own failure;
 * the request only consumes its rejection. `options` is a test seam; the
 * route passes none.
 */
export async function requestBodyTextBackfillPass(
  options: BodyTextBackfillPassOptions = {},
): Promise<BodyTextBackfillPassAnswer> {
  const { waitMs = PASS_REQUEST_WAIT_MS, ...runOptions } = options;
  const settled = new Promise<BodyTextBackfillPassResult>((resolve) => {
    void start({ ...runOptions, restart: true }, resolve).catch(() => undefined);
  });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
  const result = await Promise.race([settled, deadline]);
  clearTimeout(timer);
  return result ?? { result: 'unknown', reason: 'still_deciding', settled };
}

/**
 * BullMQ / legacy processor: returns the ≤ 500-character summary. `options`
 * is a test seam; the queue and the timer pass none.
 */
export async function processBodyTextBackfillJob(data: unknown, options: BodyTextBackfillOptions = {}): Promise<string> {
  const restart = (data as { restart?: unknown } | null)?.restart === true;
  return formatBodyTextBackfillSummary(await runBodyTextBackfill({ ...options, restart }));
}

// ─── Admin reads (#2115) ─────────────────────────────────────────────────────

function isoTime(value: Date | string): string {
  return new Date(value).toISOString();
}

/** Every counter by name, zero when the state document does not carry it. */
function fullCounts(counts: Counts): Record<BodyTextBackfillCounter, number> {
  return Object.fromEntries(COUNTERS.map((key) => [key, counts[key] ?? 0])) as Record<BodyTextBackfillCounter, number>;
}

/** What the job is, from the state document and its lease alone. */
function conditionOf(doc: BodyTextBackfillState, leaseLive: boolean): BodyTextBackfillCondition {
  switch (doc.status) {
    case 'new': return 'not_started';
    case 'running': return leaseLive ? 'running' : 'stalled';
    case 'waiting': return 'waiting';
    case 'done': return 'done';
    default: return doc.phase === 'retry' ? 'retrying' : 'paused';
  }
}

/**
 * First observe missing session locks. A normal release may commit after
 * that statement takes its snapshot but before it sees the disconnect.
 * Recheck only those ids with the state and failures in a fresh snapshot.
 * Neither read locks a row or changes the job. Only a validated owner can
 * keep an older observation visible; no observation decides the lease.
 */
export async function readBodyTextBackfillStatus(between?: () => Promise<void>): Promise<BodyTextBackfillStatus> {
  const pool = getPool();
  const missing = await missingBackfillWitnesses(pool);
  await between?.();
  const result = await pool.query<{
    setting_value: string | null;
    updated_at: Date | null;
    now: Date;
    failed_attempts: { attemptId: string; code: string; phase: string; failedAt: string; recordedAt: string }[];
    unclosed: { id: string; pass: number; startedAt: string; recent: boolean }[];
  }>(
    `SELECT s.setting_value, s.updated_at, NOW() AS now,
            (SELECT COALESCE(jsonb_agg(jsonb_build_object('attemptId', x.attempt_id, 'code', x.code, 'phase', x.phase,
                                                          'failedAt', x.failed_at, 'recordedAt', x.recorded_at)
                                       ORDER BY x.failed_at DESC, x.attempt_id DESC), '[]'::jsonb)
               FROM (SELECT attempt_id, code, phase, failed_at, recorded_at
                       FROM body_text_backfill_failed_attempts
                      WHERE recorded_at > NOW() - interval '168 hours'
                      ORDER BY failed_at DESC, attempt_id DESC LIMIT ${FAILED_ATTEMPTS_KEPT}) x) AS failed_attempts,
            (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                       'id', a.attempt_id, 'pass', a.pass, 'startedAt', a.started_at,
                       'recent', a.started_at > NOW() - interval '168 hours')
                     ORDER BY a.started_at DESC, a.attempt_id DESC), '[]'::jsonb)
               FROM body_text_backfill_open_attempts a
              WHERE a.attempt_id = ANY($2::uuid[])
                AND NOT EXISTS (SELECT 1 FROM body_text_backfill_failed_attempts f
                                 WHERE f.attempt_id = a.attempt_id)) AS unclosed
       FROM (SELECT 1) one
       LEFT JOIN admin_settings s ON s.setting_key = $1`,
    [BODY_TEXT_BACKFILL_STATE_KEY, missing],
  );
  const row = result.rows[0]!;
  const failedAttempts = row.failed_attempts.map((attempt) => ({
    attemptId: attempt.attemptId, code: attempt.code, phase: attempt.phase,
    failedAt: isoTime(attempt.failedAt), recordedAt: isoTime(attempt.recordedAt),
  }));
  const answer = (
    condition: BodyTextBackfillCondition, state: BodyTextBackfillStatus['state'], owner: string | null = null,
  ): BodyTextBackfillStatus => {
    const abnormalAttempts = row.unclosed
      .filter((attempt) => attempt.recent || attempt.id === owner)
      .map((attempt) => ({ pass: attempt.pass, startedAt: isoTime(attempt.startedAt) }));
    return {
      serverTime: row.now.toISOString(), condition, state, failedAttempts,
      ...(abnormalAttempts.length ? { abnormalAttempts } : {}),
      schedule: {
        intervalMinutes: BODY_TEXT_BACKFILL_INTERVAL_MS / 60_000,
        leaseMinutes: BODY_TEXT_BACKFILL_LIMITS.leaseMs / 60_000,
      },
    };
  };
  if (row.setting_value === null || row.updated_at === null) return answer('not_started', null);
  let doc: BodyTextBackfillState;
  try {
    doc = parseState(row.setting_value, BODY_TEXT_BACKFILL_LIMITS.transientListMax);
  } catch (error) {
    if (error instanceof BodyTextBackfillError) return answer('invalid', null);
    throw error;
  }
  const running = doc.status === 'running';
  const leaseExpires = row.updated_at.getTime() + BODY_TEXT_BACKFILL_LIMITS.leaseMs;
  return answer(conditionOf(doc, row.now.getTime() < leaseExpires), {
    status: doc.status, pass: doc.pass, phase: doc.phase,
    passStartedAt: doc.passStartedAt === null ? null : isoTime(doc.passStartedAt),
    firstCompletedAt: doc.firstCompletedAt === null ? null : isoTime(doc.firstCompletedAt),
    completedAt: doc.completedAt === null ? null : isoTime(doc.completedAt),
    nextFullPassAfter: doc.nextFullPassAfter === null ? null : isoTime(doc.nextFullPassAfter),
    progress: { cursor: doc.cursor, highWater: doc.highWater },
    unresolved: { count: doc.unresolved.count, overflow: doc.unresolved.overflow, sample: doc.unresolved.sample },
    tooLarge: doc.tooLarge,
    passTotals: fullCounts(doc.passTotals),
    totals: fullCounts(doc.totals),
    heartbeatAt: running ? row.updated_at.toISOString() : null,
    leaseExpiresAt: running ? new Date(leaseExpires).toISOString() : null,
  }, doc.owner);
}

export interface BodyTextBackfillPagesFilter {
  reason?: BodyTextBackfillReason;
  /** Rows after this page id. */
  cursor?: number;
  limit: number;
}

/**
 * One page of the outcome list. Two statements in one `REPEATABLE READ READ
 * ONLY` transaction, so the coverage, the count, the rows and the time are
 * one snapshot and the answer is complete in itself. `total` counts the rows
 * of the filter whatever the cursor: `items` can be empty while it is not,
 * when the rows after the cursor were repaired or purged since the cursor
 * was issued.
 *
 * A title and space key are returned for pages that are not in the trash
 * (the administrator-only, corpus-wide precedent of the analytics routes);
 * a trashed page is listed by id alone. No body, draft or history column is
 * read. `between` is a test seam between the two statements.
 */
export async function readBodyTextBackfillPages(
  filter: BodyTextBackfillPagesFilter, between?: () => Promise<void>,
): Promise<BodyTextBackfillPagesResponse> {
  const client = await getPool().connect();
  let discard: Error | undefined;
  // A checked-out client has no listener of the pool: without this one, a
  // connection that ends during the read is an unhandled `error` event of
  // the process, whatever becomes of the rejected statement.
  const onError = (error: Error): void => { discard ??= error; };
  client.on('error', onError);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const reason = filter.reason ?? null;
    const head = (await client.query<{
      coverage_chain_intact: boolean; coverage_since_pass: number | null; coverage_scanned_pass: number | null;
      now: Date; total: number;
    }>(
      `SELECT COALESCE(c.state_md5 = md5(s.setting_value), FALSE) AS coverage_chain_intact,
              c.since_pass AS coverage_since_pass, c.scanned_pass AS coverage_scanned_pass, NOW() AS now,
              (SELECT count(*) FROM body_text_backfill_page_outcomes o WHERE $2::text IS NULL OR o.reason = $2)::integer AS total
         FROM (SELECT 1) one
         LEFT JOIN admin_settings s ON s.setting_key = $1
         LEFT JOIN body_text_backfill_list_coverage c ON TRUE`,
      [BODY_TEXT_BACKFILL_STATE_KEY, reason],
    )).rows[0]!;
    await between?.();
    const rows = (await client.query<{
      page_id: number; reason: BodyTextBackfillReason; pass: number; copies: number; corrected_bytes: string | null;
      basis: BodyTextBackfillPageOutcome['basis']; decided_at: Date; is_current: boolean; trashed: boolean;
      title: string | null; space_key: string | null;
    }>(
      `SELECT o.page_id, o.reason, o.pass, o.copies, o.corrected_bytes, o.basis, o.decided_at,
              ($4::boolean AND o.pass >= $5::integer) IS TRUE AS is_current,
              p.deleted_at IS NOT NULL AS trashed,
              CASE WHEN p.deleted_at IS NULL THEN p.title END AS title,
              CASE WHEN p.deleted_at IS NULL THEN p.space_key END AS space_key
         FROM body_text_backfill_page_outcomes o JOIN pages p ON p.id = o.page_id
        WHERE o.page_id > $1 AND ($2::text IS NULL OR o.reason = $2)
        ORDER BY o.page_id LIMIT $3 + 1`,
      [filter.cursor ?? 0, reason, filter.limit, head.coverage_chain_intact, head.coverage_since_pass],
    )).rows;
    await client.query('COMMIT');
    const shown = rows.slice(0, filter.limit);
    const intact = head.coverage_chain_intact && head.coverage_since_pass !== null;
    return {
      items: shown.map((row) => ({
        pageId: row.page_id, reason: row.reason, pass: row.pass, copies: row.copies,
        correctedBytes: row.corrected_bytes === null ? null : Number(row.corrected_bytes),
        basis: row.basis, decidedAt: row.decided_at.toISOString(), current: row.is_current,
        trashed: row.trashed, title: row.title, spaceKey: row.space_key,
      })),
      nextCursor: rows.length > filter.limit ? shown[shown.length - 1]!.page_id : null,
      total: head.total,
      coverage: {
        status: !intact ? 'unknown' : head.coverage_scanned_pass === null ? 'partial' : 'complete',
        sincePass: head.coverage_since_pass, scannedPass: head.coverage_scanned_pass,
      },
      serverTime: head.now.toISOString(),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: Error) => { discard ??= rollbackError; });
    throw error;
  } finally {
    // A broken client is destroyed, never reused; it keeps the listener for whatever its socket still reports.
    if (!discard) client.off('error', onError);
    client.release(discard);
  }
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

/** Re-arm after a stop (start paths call this). */
export function armBodyTextBackfill(): void {
  stopLatched = false;
}

/**
 * Latch, clear legacy timers, terminate the parser process (not restarted;
 * awaited until it is gone, also when it never started) and await the
 * in-flight run. Called by `stopQueueWorkers()` in both modes before workers
 * or the pool close.
 */
export async function stopBodyTextBackfill(): Promise<void> {
  stopLatched = true;
  stopBodyTextBackfillWorker();
  const parser = activeParser;
  if (parser) await parser.terminate();
  const run = activeRun;
  if (run) await run.catch(() => undefined);
}

/**
 * Legacy (USE_BULLMQ=false): first run after 30 s, then hourly. `options` is
 * a test seam; the queue service passes none.
 */
export function startBodyTextBackfillWorker(
  intervalMs = BODY_TEXT_BACKFILL_INTERVAL_MS, firstDelayMs = LEGACY_FIRST_RUN_DELAY_MS,
  options: BodyTextBackfillOptions = {},
): void {
  stopBodyTextBackfillWorker();
  armBodyTextBackfill();
  const legacyTick = () => {
    // runBodyTextBackfill already logged this invocation's single terminal line
    // (a failure included); the timer only consumes the rejection.
    void processBodyTextBackfillJob({}, options).catch(() => undefined);
  };
  legacyFirstTimer = setTimeout(() => {
    legacyFirstTimer = null;
    legacyTick();
    legacyInterval = setInterval(legacyTick, intervalMs);
  }, firstDelayMs);
}

export function stopBodyTextBackfillWorker(): void {
  if (legacyFirstTimer) clearTimeout(legacyFirstTimer);
  if (legacyInterval) clearInterval(legacyInterval);
  legacyFirstTimer = null;
  legacyInterval = null;
}
