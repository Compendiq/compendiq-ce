/**
 * Verdict of one record of the `body_text` backfill memory evidence (#2117,
 * design B §4.1.8), and the gate over the records of a whole run. Pure: no
 * database and no file is read here; `seed.ts` collects the observations and
 * `scripts/backfill-memory-evidence.sh` drives both.
 *
 * A verdict rests on what was observed, never on what is absent: every
 * measurement an input needs must be present and well-formed (a non-negative
 * integer), an input that must not start a parser must report zero starts,
 * and an input with a last-key or large pair must report its hold and take.
 * A missing or malformed measurement is a failure, not a pass.
 *
 * Three kinds of finding are kept apart:
 *   failures  resources (OOM kill, restart, memory peak), missing or
 *             malformed measurements, a wrong whole-page result;
 *   invalid   the run did not carry the intended load, so it proves nothing
 *             about the budget (`invalid_fixture`, never a pass);
 *   repeat    the one `invalid` outcome the design lets the harness repeat
 *             with a smaller pair: the job itself reports the seeded large
 *             pair `unevaluable`. That is a result of its own, and it is
 *             judged like any other: the terminal line, the state, every
 *             stored text and the load measured before the parser answered
 *             must be exactly those of the pass without that pair. Only the
 *             text that was not taken is explained by it. A record is
 *             repeated only if it shows that result and nothing else, so a
 *             repeat never replaces a failure or another invalid load.
 */
import { isDeepStrictEqual } from 'node:util';
import { BODY_TEXT_BACKFILL_LIMITS } from '@compendiq/contracts';

const MIB = 1024 * 1024;
const BYTE_LIMIT = BODY_TEXT_BACKFILL_LIMITS.maxCorrectedMib * MIB;
/** Container memory limit of the evidence and the share of it a native run may reach. */
export const MEMORY_LIMIT_BYTES = 1024 * MIB;
const MEMORY_PEAK_MAX_BYTES = 0.9 * MEMORY_LIMIT_BYTES;
const PARSER_HEAP_MIB = 304;
const PARSER_HEAP_TOLERANCE_MIB = 16;
/** The history id of the pair that is read last (W4a–c). */
export const LAST_KEY = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
/** Suffix of the record of an input repeated with the smaller large pair. */
export const REPEAT_SUFFIX = '-large8';

export const INPUTS = ['W0', 'W1', 'W2', 'W3', 'W4a', 'W4b', 'W4c', 'W5', 'NEG'] as const;
export type Input = typeof INPUTS[number];

interface TerminalExpectation { outcome: string; code?: string }
/** Of the state document after the run: `status`, `pass`, `tooLarge` and the exact pass counters. */
interface StateExpectation { status: string; pass: number; tooLarge: number; passTotals: Record<string, number> }

export interface Manifest {
  input: Input;
  /** html size of the large evaluable pair, when the input has one. */
  largeHtmlMib: number | null;
  /**
   * Every stored text of the seeded pages: `p:<page>`, `d:<page>` or
   * `v:<uuid>`, with the md5 it must have after the pass.
   * `md5IfLargeUnevaluable`, where it differs: what the copy must hold after
   * a pass whose parser could not evaluate the large pair (for a copy of
   * that pair: could not evaluate this copy).
   */
  copies: { ref: string; md5: string; md5IfLargeUnevaluable?: string }[];
  expect: {
    terminal: TerminalExpectation;
    state: StateExpectation;
    /** The whole state document the run must leave, where the design names it (NEG: the neutral document of the bootstrap). */
    stateDocument?: Record<string, unknown>;
    parserStarted: boolean;
    /** Corrected bytes that must be held when the last-key pair is handed to the parser. */
    heldAtLargeTransferBytes: number | null;
    /**
     * Seeded pairs that are streamed to the parser alone (a column above the
     * large bound). The job counts a transfer when it begins, so the number
     * is the same whatever the parser answers.
     */
    largeTransfers: number;
    /** UTF-8 bytes of the corrected text of the large evaluable pair. */
    largeTextBytes: number | null;
    /** Whether that text must have been taken (`equal`) or refused before any transfer (`below`). */
    largeTextTaken: 'equal' | 'below' | null;
    /**
     * UTF-8 bytes of the largest corrected text among the copies that are
     * not of the large evaluable pair: the largest text taken by a pass that
     * takes no text of that pair (it was refused, or reported unevaluable).
     * Null when the input has no such pair.
     */
    largestOtherTextBytes: number | null;
    /**
     * The copies of the seeded large evaluable pair, and the result of a
     * pass whose parser could evaluate none of them; each one it did
     * evaluate counts as `repaired` instead of `unevaluable`. Null when the
     * input has no such pair.
     */
    largeUnevaluable: { refs: string[]; terminal: TerminalExpectation; state: StateExpectation } | null;
  };
}

export type Verdict = 'pass' | 'fail' | 'timeout' | 'invalid_fixture' | 'invalid_negative_case';

/** What the harness collected of one run; nothing in it is trusted to be present or well-formed. */
export interface Observed {
  input: Input;
  largeHtmlMib: number | null;
  expect: Manifest['expect'];
  emulated: boolean;
  wait: 'finished' | 'timeout' | 'container_exited';
  /** `docker inspect` of the backend container. */
  inspect: { oomKilled?: unknown; restartCount?: unknown; exitCode?: unknown };
  /** `/sys/fs/cgroup/memory.events`. */
  memoryEvents: Record<string, unknown>;
  /** `/sys/fs/cgroup/memory.peak`. */
  memoryPeakBytes: unknown;
  /** The job's terminal line (`body_text backfill run finished`); null when it logged none. */
  terminal: Record<string, unknown> | null;
  /** The job's residual lines (`body_text backfill residual`). */
  residual: Record<string, unknown>[];
  /** The seeded copies (`Manifest.copies`). */
  copies: Manifest['copies'];
  /** The md5 of every text now stored, by the same references; null for a text that is NULL. */
  stored: Record<string, string | null>;
  /** The state document the run left; null when there is none. */
  state: Record<string, unknown> | null;
}

export interface ParserNumbers { starts: number; heapLimitMib: number | null }
export interface HeldNumbers {
  maxCorrectedBytes: number; maxCorrectedBytesAtLargeTransfer: number; largeTransfers: number; largestTextTakenBytes: number;
}
export interface HeapNumbers { limitMib: number; usedAtClaimMib: number | null; peakUsedMib: number | null; neededFreeMib: number }

export interface Judgement {
  verdict: Verdict;
  failures: string[];
  invalid: string[];
  /** The record is `invalid_fixture` only because the job reports the seeded large pair `unevaluable`: repeat once with the smaller pair. */
  repeat: boolean;
  /** Stored texts that differ from what the judged result names, and a differing number of copies. */
  mismatches: string[];
  /** The typed numbers of the terminal line; null where they are absent or malformed. */
  parser: ParserNumbers | null;
  held: HeldNumbers | null;
  parentHeap: HeapNumbers | null;
}

/** A measurement that counts something: a non-negative integer, else null. */
function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function mib(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function readParser(value: unknown): ParserNumbers | null {
  const parser = value as { starts?: unknown; heapLimitMib?: unknown } | null | undefined;
  const starts = count(parser?.starts);
  if (!parser || typeof parser !== 'object' || starts === null) return null;
  if (parser.heapLimitMib !== null && mib(parser.heapLimitMib) === null) return null;
  return { starts, heapLimitMib: parser.heapLimitMib as number | null };
}

function readHeld(value: unknown): HeldNumbers | null {
  const held = value as Record<keyof HeldNumbers, unknown> | null | undefined;
  if (!held || typeof held !== 'object') return null;
  const maxCorrectedBytes = count(held.maxCorrectedBytes);
  const maxCorrectedBytesAtLargeTransfer = count(held.maxCorrectedBytesAtLargeTransfer);
  const largeTransfers = count(held.largeTransfers);
  const largestTextTakenBytes = count(held.largestTextTakenBytes);
  if (
    maxCorrectedBytes === null || maxCorrectedBytesAtLargeTransfer === null || largeTransfers === null
    || largestTextTakenBytes === null
  ) return null;
  return { maxCorrectedBytes, maxCorrectedBytesAtLargeTransfer, largeTransfers, largestTextTakenBytes };
}

function readHeap(value: unknown): HeapNumbers | null {
  const heap = value as Record<keyof HeapNumbers, unknown> | null | undefined;
  if (!heap || typeof heap !== 'object') return null;
  const limitMib = mib(heap.limitMib);
  const neededFreeMib = mib(heap.neededFreeMib);
  if (limitMib === null || neededFreeMib === null) return null;
  return {
    limitMib, neededFreeMib,
    usedAtClaimMib: mib(heap.usedAtClaimMib), peakUsedMib: mib(heap.peakUsedMib),
  };
}

/** The copy a residual line is about, as the manifest names it. */
function copyRef(line: Record<string, unknown>): string | null {
  if (typeof line.versionId === 'string') return `v:${line.versionId}`;
  if (line.column === 'published' || line.column === 'draft') return `${line.column === 'published' ? 'p' : 'd'}:${String(line.pageId)}`;
  return null;
}

export function judge(observed: Observed): Judgement {
  const { input, expect: want, terminal, residual, state } = observed;
  const negative = input === 'NEG';
  const failures: string[] = [];
  const invalid: string[] = [];

  // ── Resources: judged whatever the job decided, and never waived by a repeat.
  const oomKills = count(observed.memoryEvents.oom_kill);
  if (oomKills !== 0) failures.push(`oom_kill is ${String(observed.memoryEvents.oom_kill)}`);
  if (observed.inspect.oomKilled !== false) failures.push(`OOMKilled is ${String(observed.inspect.oomKilled)}`);
  if (observed.inspect.restartCount !== 0) failures.push(`RestartCount is ${String(observed.inspect.restartCount)}`);
  if (!observed.emulated && !negative) {
    const peak = count(observed.memoryPeakBytes);
    if (peak === null) failures.push(`memory.peak was not measured (${String(observed.memoryPeakBytes)})`);
    else if (peak > MEMORY_PEAK_MAX_BYTES) failures.push(`memory.peak is ${(peak / MIB).toFixed(1)} MiB, above 90 % of the limit`);
  }

  // ── The job's own numbers: required, and typed by what the input needs.
  let parser: ParserNumbers | null = null;
  let held: HeldNumbers | null = null;
  let parentHeap: HeapNumbers | null = null;
  if (terminal) {
    parser = readParser(terminal.parser);
    parentHeap = readHeap(terminal.parentHeap);
    held = readHeld(terminal.held);
    if (!parser) {
      failures.push('the terminal line reports no parser { starts, heapLimitMib }');
    } else if (!want.parserStarted) {
      // An observed zero: a missing number says nothing about whether a parser ran.
      if (parser.starts !== 0) failures.push(`parser.starts is ${parser.starts}, expected 0`);
    } else if (parser.starts < 1) {
      failures.push('parser.starts is 0, expected a started parser');
    } else if (parser.heapLimitMib === null || Math.abs(parser.heapLimitMib - PARSER_HEAP_MIB) > PARSER_HEAP_TOLERANCE_MIB) {
      failures.push(`the parser announced ${String(parser.heapLimitMib)} MiB`);
    }
    if (negative) {
      if (!parentHeap || !(parentHeap.limitMib < parentHeap.neededFreeMib)) {
        invalid.push(`the parent heap limit is ${String(parentHeap?.limitMib)} MiB, not below the need`);
      }
    } else if (!held) {
      failures.push('the terminal line reports no held { maxCorrectedBytes, maxCorrectedBytesAtLargeTransfer, largeTransfers, largestTextTakenBytes }');
    }
  }

  // ── Which result the pass must have left. The job itself may report copies
  // of the seeded large pair `unevaluable`; the page then has a result of its
  // own, which is judged in full: everything but those copies is as without them.
  const large = negative ? null : want.largeUnevaluable;
  const unevaluable = new Set(residual.flatMap((line) => {
    const ref = line.kind === 'observation' && line.reason === 'unevaluable' ? copyRef(line) : null;
    return ref !== null && large?.refs.includes(ref) ? [ref] : [];
  }));
  const without = large && unevaluable.size > 0 ? large : null;
  const evaluatedLarge = without ? without.refs.length - unevaluable.size : 0;
  const wantTerminal = without ? without.terminal : want.terminal;
  const wantState = without
    ? {
      ...without.state,
      passTotals: {
        ...without.state.passTotals,
        repaired: (without.state.passTotals.repaired ?? 0) + evaluatedLarge,
        unevaluable: (without.state.passTotals.unevaluable ?? 0) - evaluatedLarge,
      },
    }
    : want.state;

  // ── The whole-page result, copy by copy, and the state the pass left.
  if (terminal && (terminal.outcome !== wantTerminal.outcome || (wantTerminal.code !== undefined && terminal.code !== wantTerminal.code))) {
    failures.push(`terminal line is ${String(terminal.outcome)}${terminal.code ? `/${String(terminal.code)}` : ''}, expected ${wantTerminal.outcome}${wantTerminal.code ? `/${wantTerminal.code}` : ''}`);
  }
  const mismatches = observed.copies.filter((copy) => {
    // Without the pair: its unevaluable copies are untouched, and every other copy is as the manifest says for that pass.
    const otherwise = without && (unevaluable.has(copy.ref) || !without.refs.includes(copy.ref));
    return observed.stored[copy.ref] !== (otherwise ? copy.md5IfLargeUnevaluable ?? copy.md5 : copy.md5);
  }).map((copy) => copy.ref);
  const storedCopies = Object.keys(observed.stored).length;
  if (storedCopies !== observed.copies.length) mismatches.push(`stored copies: ${storedCopies}, seeded: ${observed.copies.length}`);
  if (mismatches.length > 0) {
    failures.push(`stored texts differ from the expectation: ${mismatches.slice(0, 5).join(', ')}${mismatches.length > 5 ? ', …' : ''}`);
  }
  if (want.stateDocument !== undefined) {
    // The document as a whole: a header that matches says nothing about the cursor, the phase or the owner history.
    const document = want.stateDocument;
    const differing = state && [...new Set([...Object.keys(document), ...Object.keys(state)])]
      .filter((key) => !isDeepStrictEqual(document[key], state[key])).sort();
    if (!differing) failures.push('there is no state row');
    else if (differing.length > 0) failures.push(`the state document differs from the expected one in ${differing.join(', ')}`);
  } else {
    const passTotals = (state?.passTotals ?? {}) as Record<string, unknown>;
    const nonZero = Object.entries(passTotals).filter(([, value]) => value !== 0).sort();
    if (
      state === null || state.status !== wantState.status || state.pass !== wantState.pass
      || state.tooLarge !== wantState.tooLarge || state.owner !== null
      || JSON.stringify(nonZero) !== JSON.stringify(Object.entries(wantState.passTotals).sort())
    ) {
      failures.push(`state is ${JSON.stringify(state && { status: state.status, pass: state.pass, tooLarge: state.tooLarge, owner: state.owner, passTotals })}`);
    }
  }

  // ── A record is valid only if the job's own numbers show the intended load.
  if (held) {
    // Both are measured when a transfer begins, so whatever the parser answered afterwards.
    if (held.largeTransfers !== want.largeTransfers) {
      invalid.push(`large transfers: ${held.largeTransfers}, seeded pairs that are streamed: ${want.largeTransfers}`);
    }
    const intended = want.heldAtLargeTransferBytes;
    if (intended !== null && held.maxCorrectedBytesAtLargeTransfer < 0.98 * intended) {
      invalid.push(`held ${held.maxCorrectedBytesAtLargeTransfer} bytes at the large transfer (${held.largeTransfers} large transfers), intended ${intended}`);
    }
    const largeBytes = want.largeTextBytes;
    const otherBytes = want.largestOtherTextBytes;
    // A text of the large pair was taken: as seeded, or by the copies the parser did evaluate.
    const largeTaken = without ? evaluatedLarge > 0 : want.largeTextTaken === 'equal';
    if (want.largeTextTaken !== null && (largeBytes === null || otherBytes === null)) {
      invalid.push('the manifest names no size for the large text, or none for the largest text beside it');
    } else if (want.largeTextTaken !== null && largeTaken && held.largestTextTakenBytes !== largeBytes) {
      invalid.push(`largest text taken is ${held.largestTextTakenBytes} bytes, the seeded large text has ${String(largeBytes)}`);
    } else if (want.largeTextTaken !== null && !largeTaken && held.largestTextTakenBytes !== otherBytes) {
      // A refused or unevaluable pair explains that its text was not taken, and nothing else:
      // the other copies were still classified, and their texts taken.
      invalid.push(`largest text taken is ${held.largestTextTakenBytes} bytes, expected ${String(otherBytes)}: the largest corrected text beside the large pair`);
    }
    if (!without && want.largeTextTaken === 'below') {
      // "Not taken" alone does not show a refusal: D12 must have counted the announced text.
      const refusedBytes = residual
        .filter((line) => line.kind === 'decision' && line.reason === 'page_too_large')
        .map((line) => count(line.correctedBytes))
        .find((bytes) => bytes !== null && bytes > BYTE_LIMIT);
      if (refusedBytes === undefined) {
        invalid.push('no page_too_large decision counts corrected bytes above the limit: the large text was not refused by its announced size');
      }
    }
  }

  // ── The one repeatable outcome: this record shows the pass without the
  // large pair, exactly, and nothing else is wrong with it.
  const repeatable = without !== null && failures.length === 0 && invalid.length === 0;
  if (without) {
    invalid.push(`the large pair (${String(observed.largeHtmlMib)} MiB of html) came back unevaluable: the record shows the pass without it, not the intended load`);
  }

  let verdict: Verdict;
  if (observed.wait === 'timeout') verdict = 'timeout';
  else if (!terminal) verdict = negative ? 'invalid_negative_case' : 'fail';
  else if (negative && invalid.length > 0) verdict = 'invalid_negative_case';
  else if (failures.length > 0) verdict = 'fail';
  else verdict = invalid.length > 0 ? 'invalid_fixture' : 'pass';
  if (!terminal) {
    failures.push(`no terminal line of the job (container ${observed.wait}, exit code ${String(observed.inspect.exitCode)})`);
  }
  return { verdict, failures, invalid, repeat: verdict === 'invalid_fixture' && repeatable, mismatches, parser, held, parentHeap };
}

/** What the gate reads of a stored record. */
export interface Receipt { verdict?: unknown; repeat?: unknown }

/**
 * The decision over a whole run, taken from the stored records alone. Every
 * expected record must exist and be `pass`; the only substitute is a record
 * marked `repeat` (see `judge`) whose repeat, stored under its own name, is
 * `pass`. Returns what is missing or not passed; empty means the gate holds.
 */
export function gate(expected: readonly string[], read: (name: string) => Receipt | null): string[] {
  const problems: string[] = [];
  if (expected.length === 0) problems.push('no record was expected: nothing was measured');
  for (const name of expected) {
    const first = read(name);
    if (!first) {
      problems.push(`${name}: no record`);
    } else if (first.verdict === 'pass') {
      continue;
    } else if (first.verdict === 'invalid_fixture' && first.repeat === true) {
      const repeat = read(`${name}${REPEAT_SUFFIX}`);
      if (!repeat) problems.push(`${name}: invalid_fixture, and no record of its repeat`);
      else if (repeat.verdict !== 'pass') problems.push(`${name}${REPEAT_SUFFIX}: ${String(repeat.verdict)}`);
    } else {
      problems.push(`${name}: ${String(first.verdict)}`);
    }
  }
  return problems;
}
