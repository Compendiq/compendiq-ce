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
 *             pair `unevaluable`. Only a record with no failure of its own
 *             is repeated, so a repeat never replaces an independent failure.
 */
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

export interface Manifest {
  input: Input;
  /** html size of the large evaluable pair, when the input has one. */
  largeHtmlMib: number | null;
  /** Every stored text of the seeded pages: `p:<page>`, `d:<page>` or `v:<uuid>`, with the md5 it must have after the pass. */
  copies: { ref: string; md5: string }[];
  expect: {
    terminal: { outcome: string; code?: string };
    /** The state document after the run: `status`, `pass`, `tooLarge` and the exact pass counters. */
    state: { status: string; pass: number; tooLarge: number; passTotals: Record<string, number> };
    parserStarted: boolean;
    /** Corrected bytes that must be held when the last-key pair is handed to the parser. */
    heldAtLargeTransferBytes: number | null;
    /** UTF-8 bytes of the corrected text of the large evaluable pair. */
    largeTextBytes: number | null;
    /** Whether that text must have been taken (`equal`) or refused before any transfer (`below`). */
    largeTextTaken: 'equal' | 'below' | null;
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
  /** Stored texts that differ from the seed's expectation. */
  mismatches: string[];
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

  // ── The one repeatable outcome: the job itself says the seeded large pair was unevaluable.
  const largeUnevaluable = !negative && want.largeTextBytes !== null && residual.some((line) => (
    line.kind === 'observation' && line.reason === 'unevaluable'
    && (input === 'W5' ? line.column === 'published' || line.column === 'draft' : line.versionId === LAST_KEY)
  ));
  if (largeUnevaluable) {
    invalid.push(`the large pair (${String(observed.largeHtmlMib)} MiB of html) came back unevaluable; its whole-page result and load were not judged`);
  } else {
    // ── The whole-page result, copy by copy, and the state the pass left.
    if (terminal) {
      const wantTerminal = want.terminal;
      if (terminal.outcome !== wantTerminal.outcome || (wantTerminal.code !== undefined && terminal.code !== wantTerminal.code)) {
        failures.push(`terminal line is ${String(terminal.outcome)}${terminal.code ? `/${String(terminal.code)}` : ''}, expected ${wantTerminal.outcome}${wantTerminal.code ? `/${wantTerminal.code}` : ''}`);
      }
    }
    const { mismatches } = observed;
    if (mismatches.length > 0) {
      failures.push(`stored texts differ from the expectation: ${mismatches.slice(0, 5).join(', ')}${mismatches.length > 5 ? ', …' : ''}`);
    }
    const passTotals = (state?.passTotals ?? {}) as Record<string, unknown>;
    const nonZero = Object.entries(passTotals).filter(([, value]) => value !== 0).sort();
    if (
      state === null || state.status !== want.state.status || state.pass !== want.state.pass
      || state.tooLarge !== want.state.tooLarge || state.owner !== null
      || JSON.stringify(nonZero) !== JSON.stringify(Object.entries(want.state.passTotals).sort())
    ) {
      failures.push(`state is ${JSON.stringify(state && { status: state.status, pass: state.pass, tooLarge: state.tooLarge, owner: state.owner, passTotals })}`);
    }
    if (negative && state?.seq !== 0) failures.push(`the state row was written (seq ${String(state?.seq)})`);

    // ── A record is valid only if the job's own numbers show the intended load.
    if (held) {
      const intended = want.heldAtLargeTransferBytes;
      if (intended !== null && (held.largeTransfers < 1 || held.maxCorrectedBytesAtLargeTransfer < 0.98 * intended)) {
        invalid.push(`held ${held.maxCorrectedBytesAtLargeTransfer} bytes at the large transfer (${held.largeTransfers} large transfers), intended ${intended}`);
      }
      const large = want.largeTextBytes;
      if (want.largeTextTaken !== null && large === null) {
        invalid.push('the manifest names no size for the large text');
      } else if (want.largeTextTaken === 'equal' && held.largestTextTakenBytes !== large) {
        invalid.push(`largest text taken is ${held.largestTextTakenBytes} bytes, the seeded large text has ${String(large)}`);
      } else if (want.largeTextTaken === 'below' && large !== null) {
        if (held.largestTextTakenBytes >= large) {
          invalid.push(`a text of ${held.largestTextTakenBytes} bytes was taken although the large text had to be refused`);
        }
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
  return { verdict, failures, invalid, repeat: verdict === 'invalid_fixture' && largeUnevaluable, parser, held, parentHeap };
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
