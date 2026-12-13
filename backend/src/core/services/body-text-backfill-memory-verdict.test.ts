/**
 * The verdict of the `body_text` backfill memory evidence (#2117, design B
 * §4.1.8; PR #2178 review A, findings A4, A5, R2-A1 and R2-A3): what a
 * record needs to be a pass, and what the harness may repeat. The
 * memory figures below are from the native arm64 M1 records. W4b uses the
 * #2184 completion semantics; stored texts are cut down to a few copies.
 */
import { describe, expect, it } from 'vitest';
import {
  LAST_KEY, REPEAT_SUFFIX, gate, judge,
  type Input, type Judgement, type Manifest, type Observed, type Receipt,
} from '../../../scripts/backfill-memory/verdict.js';
import { initialBodyTextBackfillState } from './body-text-backfill.js';

const MIB = 1024 * 1024;
const LARGE_TEXT_BYTES = 7_864_319;
/** The largest ordinary copy of W4a–c (the copy that fills a window). */
const FILLER_TEXT_BYTES = 4_150_000;
/** The largest of the 190 history copies of W5. */
const W5_HISTORY_TEXT_BYTES = 270_530;

const done = (passTotals: Record<string, number>): Manifest['expect']['state'] => ({ status: 'done', pass: 1, tooLarge: 0, passTotals });
const noLoad = {
  heldAtLargeTransferBytes: null, largeTextBytes: null, largeTextTaken: null, largeUnevaluable: null,
  largeTransfers: 0, largestOtherTextBytes: null,
} as const;
const HEAP = { limitMib: 560, usedAtClaimMib: 161, peakUsedMib: 279, neededFreeMib: 224 };
const PARSER = { starts: 1, heapLimitMib: 304 };
const NO_PARSER = { starts: 0, heapLimitMib: null };
const LAST = `v:${LAST_KEY}`;
const HISTORY = ['v:00000000-0000-4000-8000-000000000001', 'v:00000000-0000-4000-8000-000000000002'];
/** The pass of W4b and W4c without their large pair: the ordinary copies repaired, the pair unevaluable. */
const WITHOUT_LAST_KEY = {
  refs: [LAST], terminal: { outcome: 'done' },
  state: done({ no_text: 1, no_ampersand: 1, repaired: 192, unevaluable: 1, owners: 1 }),
};

/**
 * The seeded copies of an input: a page, two history copies and the copies
 * of its large pair, with stand-ins for the md5 of a text as stored (`s:…`)
 * and as repaired (`r:…`).
 */
function copiesOf(input: Input): Manifest['copies'] {
  const repaired = HISTORY.map((ref) => ({ ref, md5: `r:${ref}` }));
  if (input === 'W0') return [];
  // The page is refused, so nothing is written; without the large pair the ordinary copies fit and are repaired.
  if (input === 'W4b') {
    return [
      { ref: 'p:1', md5: 's:p:1' }, ...HISTORY.map((ref) => ({ ref, md5: `s:${ref}`, md5IfLargeUnevaluable: `r:${ref}` })),
      { ref: LAST, md5: `s:${LAST}` },
    ];
  }
  if (input === 'W4c') return [{ ref: 'p:1', md5: 's:p:1' }, ...repaired, { ref: LAST, md5: `r:${LAST}`, md5IfLargeUnevaluable: `s:${LAST}` }];
  if (input === 'W5') {
    return [
      { ref: 'p:1', md5: 'r:p:1', md5IfLargeUnevaluable: 's:p:1' }, { ref: 'd:1', md5: 'r:d:1', md5IfLargeUnevaluable: 's:d:1' },
      ...repaired,
    ];
  }
  return [{ ref: 'p:1', md5: 's:p:1' }, ...repaired];
}

interface Fixture {
  largeHtmlMib: number | null;
  expect: Manifest['expect'];
  memoryPeakBytes: number;
  terminal: Record<string, unknown>;
  residual?: Record<string, unknown>[];
  /** `seq` of the state the run left (NEG: the whole document is `expect.stateDocument`). */
  seq?: number;
}

const RECORDS: Record<Input, Fixture> = {
  W0: {
    largeHtmlMib: null, memoryPeakBytes: 292_524_032, seq: 2,
    expect: { terminal: { outcome: 'done' }, state: done({}), parserStarted: false, ...noLoad },
    terminal: {
      outcome: 'done', parentHeap: HEAP, parser: NO_PARSER,
      held: { maxCorrectedBytes: 0, maxCorrectedBytesAtLargeTransfer: 0, largeTransfers: 0, largestTextTakenBytes: 0 },
    },
  },
  W1: {
    largeHtmlMib: null, memoryPeakBytes: 648_335_360, seq: 3,
    expect: {
      terminal: { outcome: 'done' }, state: done({ no_text: 1, unevaluable: 1, owners: 1 }), parserStarted: true,
      ...noLoad, largeTransfers: 1,
    },
    terminal: {
      outcome: 'done', parentHeap: HEAP, parser: PARSER,
      held: { maxCorrectedBytes: 0, maxCorrectedBytesAtLargeTransfer: 0, largeTransfers: 1, largestTextTakenBytes: 0 },
    },
    residual: [{ kind: 'observation', reason: 'unevaluable', column: 'published', htmlBytes: 33_554_430, textBytes: 33_554_427 }],
  },
  W2: {
    largeHtmlMib: null, memoryPeakBytes: 774_328_320, seq: 3,
    expect: { terminal: { outcome: 'done' }, state: done({ no_text: 1, no_ampersand: 1, repaired: 200, owners: 1 }), parserStarted: true, ...noLoad },
    terminal: {
      outcome: 'done', parentHeap: HEAP, parser: PARSER,
      held: { maxCorrectedBytes: 67_104_768, maxCorrectedBytesAtLargeTransfer: 0, largeTransfers: 0, largestTextTakenBytes: 335_691 },
    },
  },
  W3: {
    largeHtmlMib: null, memoryPeakBytes: 570_830_848, seq: 3,
    expect: { terminal: { outcome: 'done' }, state: done({ no_text: 1, no_ampersand: 1, repaired: 16, owners: 1 }), parserStarted: true, ...noLoad },
    terminal: {
      outcome: 'done', parentHeap: HEAP, parser: PARSER,
      held: { maxCorrectedBytes: 4_160_000, maxCorrectedBytesAtLargeTransfer: 0, largeTransfers: 0, largestTextTakenBytes: 260_000 },
    },
  },
  W4a: {
    largeHtmlMib: null, memoryPeakBytes: 821_104_640, seq: 3,
    expect: {
      terminal: { outcome: 'done' }, state: done({ no_text: 1, no_ampersand: 1, repaired: 192, unevaluable: 1, owners: 1 }),
      parserStarted: true, heldAtLargeTransferBytes: 67_039_050, largeTextBytes: null, largeTextTaken: null, largeUnevaluable: null,
      largeTransfers: 1, largestOtherTextBytes: null,
    },
    terminal: {
      outcome: 'done', parentHeap: HEAP, parser: { starts: 2, heapLimitMib: 304 },
      held: { maxCorrectedBytes: 67_104_768, maxCorrectedBytesAtLargeTransfer: 67_039_050, largeTransfers: 1, largestTextTakenBytes: 4_150_000 },
    },
    // The 32 + 32 MiB pair of W4a is meant to be unevaluable: no large evaluable pair, nothing to repeat.
    residual: [{ kind: 'observation', reason: 'unevaluable', versionId: LAST_KEY, htmlBytes: 33_554_430, textBytes: 33_554_427 }],
  },
  W4b: {
    largeHtmlMib: 10, memoryPeakBytes: 768_331_776, seq: 3,
    expect: {
      terminal: { outcome: 'done' }, state: done({ page_too_large: 1 }),
      parserStarted: true, heldAtLargeTransferBytes: 63_897_590, largeTextBytes: LARGE_TEXT_BYTES, largeTextTaken: 'below',
      largeUnevaluable: WITHOUT_LAST_KEY, largeTransfers: 1, largestOtherTextBytes: FILLER_TEXT_BYTES,
    },
    terminal: {
      outcome: 'done', parentHeap: HEAP, parser: PARSER,
      held: { maxCorrectedBytes: 63_897_590, maxCorrectedBytesAtLargeTransfer: 63_897_590, largeTransfers: 1, largestTextTakenBytes: 4_150_000 },
    },
    residual: [{ kind: 'decision', reason: 'page_too_large', affectedCopies: 192, correctedBytes: 71_761_909 }],
  },
  W4c: {
    largeHtmlMib: 10, memoryPeakBytes: 784_478_208, seq: 3,
    expect: {
      terminal: { outcome: 'done' }, state: done({ no_text: 1, no_ampersand: 1, repaired: 193, owners: 1 }),
      parserStarted: true, heldAtLargeTransferBytes: 58_654_540, largeTextBytes: LARGE_TEXT_BYTES, largeTextTaken: 'equal',
      largeUnevaluable: WITHOUT_LAST_KEY, largeTransfers: 1, largestOtherTextBytes: FILLER_TEXT_BYTES,
    },
    terminal: {
      outcome: 'done', parentHeap: HEAP, parser: PARSER,
      held: { maxCorrectedBytes: 66_584_575, maxCorrectedBytesAtLargeTransfer: 58_654_540, largeTransfers: 1, largestTextTakenBytes: LARGE_TEXT_BYTES },
    },
  },
  W5: {
    largeHtmlMib: 10, memoryPeakBytes: 801_435_648, seq: 3,
    expect: {
      terminal: { outcome: 'done' }, state: done({ repaired: 192, owners: 1 }),
      largeUnevaluable: { refs: ['p:1', 'd:1'], terminal: { outcome: 'done' }, state: done({ repaired: 190, unevaluable: 2, owners: 1 }) },
      parserStarted: true, heldAtLargeTransferBytes: null, largeTextBytes: LARGE_TEXT_BYTES, largeTextTaken: 'equal',
      largeTransfers: 2, largestOtherTextBytes: W5_HISTORY_TEXT_BYTES,
    },
    terminal: {
      outcome: 'done', parentHeap: HEAP, parser: PARSER,
      held: { maxCorrectedBytes: 67_104_768, maxCorrectedBytesAtLargeTransfer: LARGE_TEXT_BYTES, largeTransfers: 2, largestTextTakenBytes: LARGE_TEXT_BYTES },
    },
  },
  NEG: {
    largeHtmlMib: null, memoryPeakBytes: 232_775_680,
    expect: {
      terminal: { outcome: 'failed', code: 'parent_heap_limit' }, state: { status: 'new', pass: 0, tooLarge: 0, passTotals: {} },
      stateDocument: initialBodyTextBackfillState(), parserStarted: false, ...noLoad,
    },
    terminal: {
      outcome: 'failed', code: 'parent_heap_limit', parser: NO_PARSER,
      parentHeap: { limitMib: 208, usedAtClaimMib: 141, peakUsedMib: 141, neededFreeMib: 224 },
      held: { maxCorrectedBytes: 0, maxCorrectedBytesAtLargeTransfer: 0, largeTransfers: 0, largestTextTakenBytes: 0 },
    },
  },
};

/** The observations of a valid record of `input`, as the harness hands them to `judge`. */
function observed(input: Input): Observed {
  const fixture = structuredClone(RECORDS[input]);
  const copies = copiesOf(input);
  return {
    input, largeHtmlMib: fixture.largeHtmlMib, expect: fixture.expect, emulated: false, wait: 'finished',
    inspect: { oomKilled: false, restartCount: 0, exitCode: 0 },
    memoryEvents: { low: 0, high: 0, max: 0, oom: 0, oom_kill: 0 },
    memoryPeakBytes: fixture.memoryPeakBytes,
    terminal: fixture.terminal, residual: fixture.residual ?? [],
    copies, stored: Object.fromEntries(copies.map((copy) => [copy.ref, copy.md5])),
    state: fixture.expect.stateDocument
      ? structuredClone(fixture.expect.stateDocument)
      : { ...fixture.expect.state, owner: null, seq: fixture.seq },
  };
}

/** `observed(input)` after `change`. */
function changed(input: Input, change: (record: Observed) => void): Observed {
  const record = observed(input);
  change(record);
  return record;
}

/** `observed(input)` with the object at `path` of the terminal line changed by `change`. */
function withTerminal(input: Input, change: (terminal: Record<string, Record<string, unknown> | undefined>) => void): Observed {
  const record = observed(input);
  change(record.terminal as Record<string, Record<string, unknown> | undefined>);
  return record;
}

const INPUTS = Object.keys(RECORDS) as Input[];
const POSITIVE = INPUTS.filter((input) => input !== 'NEG');

describe('memory evidence verdict (#2117, design B §4.1.8)', () => {
  it.each(INPUTS)('the saved %s record is a pass with nothing to repeat', (input) => {
    expect(judge(observed(input))).toMatchObject({ verdict: 'pass', failures: [], invalid: [], repeat: false });
  });

  describe('A4: a required observation that is missing or malformed is never a pass', () => {
    it.each(POSITIVE)('%s without terminal.held', (input) => {
      const judged = judge(withTerminal(input, (terminal) => { delete terminal.held; }));
      expect(judged).toMatchObject({ verdict: 'fail', repeat: false });
      expect(judged.failures).toEqual([expect.stringContaining('reports no held')]);
    });

    it.each(INPUTS)('%s without terminal.parser (W0 and NEG: a missing number is not an observed zero)', (input) => {
      const judged = judge(withTerminal(input, (terminal) => { delete terminal.parser; }));
      expect(judged.verdict).toBe('fail');
      expect(judged.failures).toEqual([expect.stringContaining('reports no parser')]);
    });

    it.each(['W0', 'NEG'] as const)('%s whose parser started', (input) => {
      const judged = judge(withTerminal(input, (terminal) => { terminal.parser = { starts: 1, heapLimitMib: 304 }; }));
      expect(judged.verdict).toBe('fail');
      expect(judged.failures).toEqual(['parser.starts is 1, expected 0']);
    });

    it.each(['W1', 'W2', 'W3', 'W4a', 'W4b', 'W4c', 'W5'] as const)('%s whose parser never started, or announced another heap', (input) => {
      expect(judge(withTerminal(input, (terminal) => { terminal.parser = { starts: 0, heapLimitMib: null }; })).failures)
        .toContain('parser.starts is 0, expected a started parser');
      expect(judge(withTerminal(input, (terminal) => { terminal.parser = { starts: 1, heapLimitMib: 816 }; })).failures)
        .toEqual(['the parser announced 816 MiB']);
      expect(judge(withTerminal(input, (terminal) => { terminal.parser = { starts: 1, heapLimitMib: null }; })).failures)
        .toEqual(['the parser announced null MiB']);
    });

    it.each([
      ['a missing field', undefined], ['a negative number', -1], ['a fraction', 1.5], ['a string', '7864319'], ['NaN', Number.NaN],
      ['null', null],
    ])('a held number that is %s', (_label, value) => {
      for (const field of ['maxCorrectedBytes', 'maxCorrectedBytesAtLargeTransfer', 'largeTransfers', 'largestTextTakenBytes']) {
        const judged = judge(withTerminal('W4c', (terminal) => { terminal.held![field] = value; }));
        expect(judged.verdict, field).toBe('fail');
        expect(judged.failures, field).toEqual([expect.stringContaining('reports no held')]);
      }
    });

    it.each([['missing', undefined], ['negative', -1], ['a fraction', 0.5], ['a string', '0']])('parser.starts that is %s', (_label, value) => {
      for (const input of ['W0', 'W4c', 'NEG'] as const) {
        const judged = judge(withTerminal(input, (terminal) => { terminal.parser!.starts = value; }));
        expect(judged.verdict, input).toBe('fail');
        expect(judged.failures, input).toEqual([expect.stringContaining('reports no parser')]);
      }
    });

    it('resource measurements: a missing or malformed memory.peak, oom_kill, OOMKilled or RestartCount', () => {
      for (const peak of [Number.NaN, undefined, -1, '784478208']) {
        expect(judge({ ...observed('W4c'), memoryPeakBytes: peak })).toMatchObject({
          verdict: 'fail', failures: [expect.stringContaining('memory.peak was not measured')],
        });
      }
      expect(judge({ ...observed('W4c'), memoryEvents: {} }).failures).toEqual(['oom_kill is undefined']);
      expect(judge({ ...observed('W4c'), memoryEvents: { oom_kill: Number.NaN } }).failures).toEqual(['oom_kill is NaN']);
      expect(judge({ ...observed('W4c'), memoryEvents: { oom_kill: 1 } }).failures).toEqual(['oom_kill is 1']);
      expect(judge({ ...observed('W4c'), inspect: {} }).failures).toEqual(['OOMKilled is undefined', 'RestartCount is undefined']);
      expect(judge({ ...observed('NEG'), inspect: { oomKilled: true, restartCount: 1 } }).verdict).toBe('fail');
      // An emulated run is not judged on its peak (design B §4.1.8), a native one is.
      expect(judge({ ...observed('W4c'), emulated: true, memoryPeakBytes: Number.NaN }).verdict).toBe('pass');
    });

    it('a load witness that is present but does not show the intended load is invalid_fixture, final (not repeated)', () => {
      const underHeld = judge(withTerminal('W4c', (terminal) => { terminal.held!.maxCorrectedBytesAtLargeTransfer = 1_000; }));
      expect(underHeld).toMatchObject({ verdict: 'invalid_fixture', failures: [], repeat: false });
      const noTransfer = judge(withTerminal('W4a', (terminal) => { terminal.held!.largeTransfers = 0; }));
      expect(noTransfer).toMatchObject({ verdict: 'invalid_fixture', repeat: false });
      const notTaken = judge(withTerminal('W5', (terminal) => { terminal.held!.largestTextTakenBytes = 0; }));
      expect(notTaken).toMatchObject({
        verdict: 'invalid_fixture', repeat: false,
        invalid: [`largest text taken is 0 bytes, the seeded large text has ${LARGE_TEXT_BYTES}`],
      });
      // W4b: the large text is refused, so the largest text taken is the largest ordinary one, exactly.
      for (const bytes of [LARGE_TEXT_BYTES, 0, FILLER_TEXT_BYTES - 1, FILLER_TEXT_BYTES + 1]) {
        expect(judge(withTerminal('W4b', (terminal) => { terminal.held!.largestTextTakenBytes = bytes; })), String(bytes)).toMatchObject({
          verdict: 'invalid_fixture', repeat: false,
          invalid: [`largest text taken is ${bytes} bytes, expected ${FILLER_TEXT_BYTES}: the largest corrected text beside the large pair`],
        });
      }
    });

    it.each(POSITIVE)('%s: the number of large transfers is the number of seeded pairs that are streamed, exactly', (input) => {
      const seeded = RECORDS[input].expect.largeTransfers;
      for (const counted of [seeded + 1, seeded - 1].filter((value) => value >= 0)) {
        expect(judge(withTerminal(input, (terminal) => { terminal.held!.largeTransfers = counted; })), String(counted)).toMatchObject({
          verdict: 'invalid_fixture', repeat: false, failures: [],
          invalid: [`large transfers: ${counted}, seeded pairs that are streamed: ${seeded}`],
        });
      }
    });

    it('W4b: a completed pass must still count the refusal and clear its pending count', () => {
      for (const patch of [{ tooLarge: 1 }, { passTotals: {} }]) {
        const record = observed('W4b');
        Object.assign(record.state!, patch);
        expect(judge(record).verdict).toBe('fail');
      }
    });

    it('W4b: "no large text taken" without a page_too_large decision above the byte limit does not show a refusal', () => {
      for (const residual of [
        [],
        [{ kind: 'decision', reason: 'page_too_large', affectedCopies: 201, correctedBytes: 2_010 }],
        [{ kind: 'decision', reason: 'page_too_large', affectedCopies: 192 }],
        [{ kind: 'decision', reason: 'page_too_large', affectedCopies: 192, correctedBytes: 64 * MIB }],
      ]) {
        expect(judge({ ...observed('W4b'), residual })).toMatchObject({
          verdict: 'invalid_fixture', repeat: false, failures: [],
          invalid: [expect.stringContaining('was not refused by its announced size')],
        });
      }
    });

    it('the negative case: a heap limit not below the need, or no terminal line, is invalid_negative_case', () => {
      expect(judge(withTerminal('NEG', (terminal) => { terminal.parentHeap!.limitMib = 560; })).verdict).toBe('invalid_negative_case');
      expect(judge(withTerminal('NEG', (terminal) => { delete terminal.parentHeap; })).verdict).toBe('invalid_negative_case');
      expect(judge({ ...observed('NEG'), terminal: null, wait: 'container_exited' })).toMatchObject({
        verdict: 'invalid_negative_case', repeat: false,
      });
      expect(judge({ ...observed('NEG'), state: { ...observed('NEG').state, seq: 1 } }).failures)
        .toEqual(['the state document differs from the expected one in seq']);
    });

    it('no terminal line, a timeout and a wrong whole-page result stay what they were', () => {
      expect(judge({ ...observed('W2'), terminal: null, wait: 'container_exited', inspect: { oomKilled: false, restartCount: 0, exitCode: 137 } }))
        .toMatchObject({ verdict: 'fail', failures: [expect.stringContaining('no terminal line of the job (container container_exited, exit code 137)')] });
      expect(judge({ ...observed('W2'), wait: 'timeout' }).verdict).toBe('timeout');
      expect(judge(changed('W2', (record) => { record.stored[HISTORY[0]!] = `s:${HISTORY[0]}`; record.stored[HISTORY[1]!] = null; }))).toMatchObject({
        verdict: 'fail', failures: [`stored texts differ from the expectation: ${HISTORY[0]}, ${HISTORY[1]}`],
      });
      expect(judge(changed('W2', (record) => { delete record.stored[HISTORY[1]!]; }))).toMatchObject({
        verdict: 'fail', failures: [`stored texts differ from the expectation: ${HISTORY[1]}, stored copies: 2, seeded: 3`],
      });
      expect(judge(changed('W2', (record) => { record.stored['v:00000000-0000-4000-8000-000000000009'] = 'r:other'; }))).toMatchObject({
        verdict: 'fail', failures: ['stored texts differ from the expectation: stored copies: 4, seeded: 3'],
      });
      expect(judge({ ...observed('W2'), state: { ...observed('W2').state, owner: 'a-run' } }).verdict).toBe('fail');
      expect(judge(withTerminal('W2', (terminal) => { (terminal as Record<string, unknown>).outcome = 'retry'; })).failures)
        .toEqual(['terminal line is retry, expected done']);
    });

    describe('R2-A3: the negative case leaves exactly the neutral document of the bootstrap', () => {
      it.each([
        ['the cursor', { highWater: 100 }, 'highWater'],
        ['the scan position', { cursor: 5 }, 'cursor'],
        ['the phase', { phase: 'retry' }, 'phase'],
        ['the owner history', { lastOwner: '0b0e7a52-6a55-4a43-9a53-3f5c1f6b8a01' }, 'lastOwner'],
        ['an owner', { owner: '0b0e7a52-6a55-4a43-9a53-3f5c1f6b8a01' }, 'owner'],
        ['the totals', { totals: { repaired: 1 } }, 'totals'],
        ['the pass totals', { passTotals: { owners: 0 } }, 'passTotals'],
        ['the unresolved list', { unresolved: { ids: [7], overflow: false, count: 1, sample: [7] } }, 'unresolved'],
        ['a completion time', { completedAt: '2026-01-01T00:00:00.000Z' }, 'completedAt'],
        ['the review\'s example', { highWater: 100, phase: 'retry', lastOwner: '0b0e7a52-6a55-4a43-9a53-3f5c1f6b8a01' }, 'highWater, lastOwner, phase'],
        ['a field the document does not have', { note: 'x' }, 'note'],
        ['the sequence', { seq: 1 }, 'seq'],
        ['the header', { status: 'idle', pass: 1 }, 'pass, status'],
      ])('a state row that differs in %s alone is a failure, with the checked header and seq intact', (_label, difference, named) => {
        const judged = judge(changed('NEG', (record) => { Object.assign(record.state!, difference); }));
        expect(judged).toMatchObject({ verdict: 'fail', repeat: false, invalid: [] });
        expect(judged.failures).toEqual([`the state document differs from the expected one in ${named}`]);
      });

      it('a missing field, and no state row at all', () => {
        expect(judge(changed('NEG', (record) => { delete record.state!.nextFullPassAfter; })).failures)
          .toEqual(['the state document differs from the expected one in nextFullPassAfter']);
        expect(judge({ ...observed('NEG'), state: null })).toMatchObject({ verdict: 'fail', failures: ['there is no state row'] });
      });
    });
  });

  describe('A5: only the job\'s own report of an unevaluable large pair is repeated, and never over a failure of its own', () => {
    /** The run of an input whose seeded large pair the parser could not evaluate: the pass without that pair. */
    function largeUnevaluable(input: 'W4b' | 'W4c' | 'W5'): Observed {
      const record = observed(input);
      const copy = { pageId: 1, htmlBytes: 10 * MIB, textBytes: LARGE_TEXT_BYTES };
      if (input === 'W5') {
        record.residual = [
          { kind: 'observation', reason: 'unevaluable', column: 'published', ...copy },
          { kind: 'observation', reason: 'unevaluable', column: 'draft', ...copy },
        ];
        record.state = { status: 'done', pass: 1, tooLarge: 0, owner: null, seq: 3, passTotals: { repaired: 190, unevaluable: 2, owners: 1 } };
      } else {
        // The other copies fit the limit without the large text: they are repaired and nothing is refused.
        record.residual = [{ kind: 'observation', reason: 'unevaluable', versionId: LAST_KEY, ...copy }];
        record.state = {
          status: 'done', pass: 1, tooLarge: 0, owner: null, seq: 3,
          passTotals: { no_text: 1, no_ampersand: 1, repaired: 192, unevaluable: 1, owners: 1 },
        };
      }
      // The copies of the large pair are untouched; every other copy is repaired.
      record.stored = Object.fromEntries(record.copies.map(({ ref, md5, md5IfLargeUnevaluable }) => [ref, md5IfLargeUnevaluable ?? md5]));
      // Measured whatever the parser answered: the transfers as seeded; the largest text taken is the largest ordinary one.
      record.terminal = {
        ...record.terminal, outcome: 'done',
        held: { ...(record.terminal!.held as object), largestTextTakenBytes: input === 'W5' ? W5_HISTORY_TEXT_BYTES : FILLER_TEXT_BYTES },
      };
      return record;
    }
    /** W5 with one of its two large copies unevaluable: the other one is repaired, counted, and its text taken. */
    function oneOfTwo(unevaluable: 'published' | 'draft'): Observed {
      const record = largeUnevaluable('W5');
      const evaluated = unevaluable === 'published' ? 'd:1' : 'p:1';
      record.residual = record.residual.filter((line) => line.column === unevaluable);
      record.stored[evaluated] = `r:${evaluated}`;
      record.state!.passTotals = { repaired: 191, unevaluable: 1, owners: 1 };
      (record.terminal!.held as Record<string, number>).largestTextTakenBytes = LARGE_TEXT_BYTES;
      return record;
    }
    const UNEVALUABLE_NOTICE = 'the large pair (10 MiB of html) came back unevaluable: the record shows the pass without it, not the intended load';

    it.each(['W4b', 'W4c', 'W5'] as const)('%s with a genuinely unevaluable large pair, and exactly the pass without it, is invalid_fixture and repeated', (input) => {
      expect(judge(largeUnevaluable(input))).toEqual(expect.objectContaining({
        verdict: 'invalid_fixture', repeat: true, failures: [], invalid: [UNEVALUABLE_NOTICE], mismatches: [],
      }));
    });

    describe('R2-A1: the pass without the large pair is judged in full, one difference at a time', () => {
      const INPUTS_WITH_LARGE = ['W4b', 'W4c', 'W5'] as const;
      /** Not repeated, and not passed by a passing repeat either: the gate reads the first record. */
      function expectFinal(judged: Judgement, verdict: 'fail' | 'invalid_fixture', label: string): void {
        expect(judged, label).toMatchObject({ verdict, repeat: false });
        const name = 'M-M3-amd64-native-noflag-W4c';
        const stored: Record<string, Receipt> = { [name]: judged, [`${name}${REPEAT_SUFFIX}`]: { verdict: 'pass', repeat: false } };
        expect(gate([name], (record) => stored[record] ?? null), label).toEqual([`${name}: ${verdict}`]);
      }

      it.each([
        ['a terminal line that is failed / internal, not done', (record: Observed) => {
          record.terminal = { ...record.terminal, outcome: 'failed', code: 'internal' };
        }, 'terminal line is failed/internal, expected done'],
        ['a terminal line that is waiting', (record: Observed) => { record.terminal!.outcome = 'waiting'; }, 'terminal line is waiting, expected done'],
        ['no state row', (record: Observed) => { record.state = null; }, 'state is null'],
        ['a state that still has an owner', (record: Observed) => { record.state!.owner = 'a-run'; }, expect.stringContaining('"owner":"a-run"')],
        ['a state that is waiting with the page counted too large', (record: Observed) => {
          Object.assign(record.state!, { status: 'waiting', tooLarge: 1 });
        }, expect.stringContaining('"status":"waiting"')],
        ['pass counters with one copy fewer repaired', (record: Observed) => {
          (record.state!.passTotals as Record<string, number>).repaired -= 1;
        }, expect.stringContaining('"repaired":')],
        ['pass counters with a second unevaluable copy', (record: Observed) => {
          (record.state!.passTotals as Record<string, number>).unevaluable += 1;
        }, expect.stringContaining('"unevaluable":')],
        ['a seeded copy that is missing', (record: Observed) => { delete record.stored[HISTORY[0]!]; },
          expect.stringMatching(/^stored texts differ from the expectation: v:\S+0001, stored copies: \d, seeded: \d$/)],
        ['an ordinary copy that was not repaired', (record: Observed) => { record.stored[HISTORY[1]!] = `s:${HISTORY[1]}`; },
          `stored texts differ from the expectation: ${HISTORY[1]}`],
        ['a copy that is not among the seeded ones', (record: Observed) => { record.stored['v:00000000-0000-4000-8000-000000000009'] = 'r:other'; },
          expect.stringMatching(/^stored texts differ from the expectation: stored copies: \d, seeded: \d$/)],
      ])('%s is a failure, and the record is not repeated', (label, change, failure) => {
        for (const input of INPUTS_WITH_LARGE) {
          const record = largeUnevaluable(input);
          change(record);
          const judged = judge(record);
          expectFinal(judged, 'fail', `${input}: ${label}`);
          expect(judged.failures, input).toEqual([failure]);
          expect(judged.invalid, input).toEqual([UNEVALUABLE_NOTICE]);
        }
      });

      it('a copy of the large pair that was written although it is reported unevaluable is a failure', () => {
        for (const [input, ref] of [['W4b', LAST], ['W4c', LAST], ['W5', 'p:1'], ['W5', 'd:1']] as const) {
          const record = largeUnevaluable(input);
          record.stored[ref] = `r:${ref}`;
          const judged = judge(record);
          expectFinal(judged, 'fail', `${input} ${ref}`);
          expect(judged.failures, `${input} ${ref}`).toEqual([`stored texts differ from the expectation: ${ref}`]);
        }
      });

      it('the result the input was seeded for, beside an unevaluable line of its large pair, is a failure: the two contradict each other', () => {
        for (const input of INPUTS_WITH_LARGE) {
          const record = observed(input);
          record.residual = [...record.residual, { kind: 'observation', reason: 'unevaluable', pageId: 1, ...(input === 'W5' ? { column: 'draft' } : { versionId: LAST_KEY }) }];
          expectFinal(judge(record), 'fail', input);
        }
      });

      it.each([
        ['no corrected bytes held when the last-key transfer began', (held: Record<string, number>) => { held.maxCorrectedBytesAtLargeTransfer = 0; },
          expect.stringMatching(/^held 0 bytes at the large transfer \(1 large transfers\), intended \d+$/)],
        ['fewer bytes held than 98 % of the intended ones', (held: Record<string, number>) => { held.maxCorrectedBytesAtLargeTransfer = 50_000_000; },
          expect.stringMatching(/^held 50000000 bytes at the large transfer/)],
        ['no large transfer counted', (held: Record<string, number>) => { held.largeTransfers = 0; },
          'large transfers: 0, seeded pairs that are streamed: 1'],
      ])('%s: measured before the parser answered, so the load was not the intended one and the record is final', (label, change, notice) => {
        for (const input of ['W4b', 'W4c'] as const) {
          const record = largeUnevaluable(input);
          change(record.terminal!.held as Record<string, number>);
          const judged = judge(record);
          expectFinal(judged, 'invalid_fixture', `${input}: ${label}`);
          expect(judged, input).toMatchObject({ failures: [], invalid: [notice, UNEVALUABLE_NOTICE] });
        }
      });

      it('a text of the large size that was taken is not explained by an unevaluable pair', () => {
        for (const input of INPUTS_WITH_LARGE) {
          const record = largeUnevaluable(input);
          (record.terminal!.held as Record<string, number>).largestTextTakenBytes = LARGE_TEXT_BYTES;
          const judged = judge(record);
          expectFinal(judged, 'invalid_fixture', input);
          const other = input === 'W5' ? W5_HISTORY_TEXT_BYTES : FILLER_TEXT_BYTES;
          expect(judged.invalid, input).toEqual([
            `largest text taken is ${LARGE_TEXT_BYTES} bytes, expected ${other}: the largest corrected text beside the large pair`,
            UNEVALUABLE_NOTICE,
          ]);
        }
      });

      it('W5 with one of its two large copies unevaluable: the other one is repaired and was taken, and only that is repeated', () => {
        for (const column of ['published', 'draft'] as const) {
          expect(judge(oneOfTwo(column)), column).toMatchObject({ verdict: 'invalid_fixture', repeat: true, failures: [], invalid: [UNEVALUABLE_NOTICE] });
          // The copy that was evaluated must be repaired, counted, and its text taken.
          const unrepaired = oneOfTwo(column);
          unrepaired.stored[column === 'published' ? 'd:1' : 'p:1'] = `s:${column === 'published' ? 'd:1' : 'p:1'}`;
          expectFinal(judge(unrepaired), 'fail', `${column}: unrepaired`);
          const miscounted = oneOfTwo(column);
          miscounted.state!.passTotals = { repaired: 190, unevaluable: 2, owners: 1 };
          expectFinal(judge(miscounted), 'fail', `${column}: miscounted`);
          const notTaken = oneOfTwo(column);
          (notTaken.terminal!.held as Record<string, number>).largestTextTakenBytes = 335_691;
          expectFinal(judge(notTaken), 'invalid_fixture', `${column}: not taken`);
        }
      });

      it('an unevaluable line of a page column of another page is not the large pair', () => {
        const otherPage = largeUnevaluable('W5');
        otherPage.residual = otherPage.residual.map((line) => ({ ...line, pageId: 2 }));
        expect(judge(otherPage)).toMatchObject({ verdict: 'fail', repeat: false });
      });

      describe('R3-A1: what the parser\'s answer cannot change is judged for the pass without the large pair too', () => {
        const transfers = (seeded: number) => (counted: number) => `large transfers: ${counted}, seeded pairs that are streamed: ${seeded}`;
        const largest = (expected: number) => (taken: number) => (
          `largest text taken is ${taken} bytes, expected ${expected}: the largest corrected text beside the large pair`
        );

        it.each([
          // The three single changes of the review, then their neighbours.
          ['no large transfer although two large pairs were seeded', 'largeTransfers', 0, transfers(2)],
          ['one large transfer of the two', 'largeTransfers', 1, transfers(2)],
          ['no corrected text taken although 190 copies were repaired', 'largestTextTakenBytes', 0, largest(W5_HISTORY_TEXT_BYTES)],
          ['a third large transfer', 'largeTransfers', 3, transfers(2)],
          ['a largest text below the largest repaired copy', 'largestTextTakenBytes', W5_HISTORY_TEXT_BYTES - 130, largest(W5_HISTORY_TEXT_BYTES)],
          ['a largest text above the largest repaired copy', 'largestTextTakenBytes', FILLER_TEXT_BYTES, largest(W5_HISTORY_TEXT_BYTES)],
        ] as const)('W5 with both large copies unevaluable and %s is final, also beside a passing repeat', (label, field, value, notice) => {
          const record = largeUnevaluable('W5');
          (record.terminal!.held as Record<string, number>)[field] = value;
          const judged = judge(record);
          expectFinal(judged, 'invalid_fixture', label);
          expect(judged).toMatchObject({ failures: [], invalid: [notice(value), UNEVALUABLE_NOTICE], mismatches: [] });
        });

        it('W5 with one large copy unevaluable still needs both transfers: each pair was handed over before the parser answered', () => {
          for (const column of ['published', 'draft'] as const) {
            for (const counted of [0, 1, 3]) {
              const record = oneOfTwo(column);
              (record.terminal!.held as Record<string, number>).largeTransfers = counted;
              const judged = judge(record);
              expectFinal(judged, 'invalid_fixture', `${column}: ${counted}`);
              expect(judged.invalid, `${column}: ${counted}`).toEqual([transfers(2)(counted), UNEVALUABLE_NOTICE]);
            }
          }
        });

        it('W4b and W4c without their large pair: one transfer, and the largest text taken is the largest ordinary copy, exactly', () => {
          for (const input of ['W4b', 'W4c'] as const) {
            for (const counted of [0, 2]) {
              const record = largeUnevaluable(input);
              (record.terminal!.held as Record<string, number>).largeTransfers = counted;
              const judged = judge(record);
              expectFinal(judged, 'invalid_fixture', `${input}: ${counted} transfers`);
              expect(judged.invalid, `${input}: ${counted} transfers`).toEqual([transfers(1)(counted), UNEVALUABLE_NOTICE]);
            }
            for (const taken of [0, FILLER_TEXT_BYTES - 1, FILLER_TEXT_BYTES + 1]) {
              const record = largeUnevaluable(input);
              (record.terminal!.held as Record<string, number>).largestTextTakenBytes = taken;
              const judged = judge(record);
              expectFinal(judged, 'invalid_fixture', `${input}: ${taken} bytes`);
              expect(judged.invalid, `${input}: ${taken} bytes`).toEqual([largest(FILLER_TEXT_BYTES)(taken), UNEVALUABLE_NOTICE]);
            }
          }
        });

        it('an input with a large pair whose manifest names no largest other text is invalid, not passed', () => {
          for (const input of INPUTS_WITH_LARGE) {
            for (const record of [observed(input), largeUnevaluable(input)]) {
              record.expect.largestOtherTextBytes = null;
              expect(judge(record), input).toMatchObject({ verdict: 'invalid_fixture', repeat: false });
            }
          }
        });
      });
    });

    it('the mixed case of the review: W4c at 950 MiB with an unobserved large take is a failure, and is not repeated', () => {
      const record = withTerminal('W4c', (terminal) => { terminal.held!.largestTextTakenBytes = 0; });
      record.memoryPeakBytes = 950 * MIB;
      expect(judge(record)).toMatchObject({
        verdict: 'fail', repeat: false,
        failures: ['memory.peak is 950.0 MiB, above 90 % of the limit'],
        invalid: ['largest text taken is 0 bytes, the seeded large text has 7864319'],
      });
    });

    it.each([
      ['a memory peak above the budget', (record: Observed) => { record.memoryPeakBytes = 950 * MIB; }, 'memory.peak is 950.0 MiB, above 90 % of the limit'],
      ['an OOM kill', (record: Observed) => { record.memoryEvents = { oom_kill: 1 }; }, 'oom_kill is 1'],
      ['a restart', (record: Observed) => { record.inspect = { oomKilled: false, restartCount: 1 }; }, 'RestartCount is 1'],
      ['a parser with another heap', (record: Observed) => { record.terminal!.parser = { starts: 1, heapLimitMib: 816 }; }, 'the parser announced 816 MiB'],
      ['missing hold numbers', (record: Observed) => { delete record.terminal!.held; }, expect.stringContaining('reports no held')],
      ['a missing memory.peak', (record: Observed) => { record.memoryPeakBytes = Number.NaN; }, expect.stringContaining('memory.peak was not measured')],
    ])('an unevaluable large pair beside %s: the failure stands and nothing is repeated', (_label, change, failure) => {
      for (const input of ['W4b', 'W4c', 'W5'] as const) {
        const record = largeUnevaluable(input);
        change(record);
        const judged = judge(record);
        expect(judged, input).toMatchObject({ verdict: 'fail', repeat: false });
        expect(judged.failures, input).toEqual([failure]);
        expect(judged.invalid, input).toHaveLength(1);
      }
    });

    it('an unevaluable large pair that timed out, or logged no terminal line, is not repeated either', () => {
      expect(judge({ ...largeUnevaluable('W4c'), wait: 'timeout' })).toMatchObject({ verdict: 'timeout', repeat: false });
      expect(judge({ ...largeUnevaluable('W4c'), terminal: null })).toMatchObject({ verdict: 'fail', repeat: false });
    });

    it('an unevaluable line of another copy is not the large pair: the wrong result is a failure', () => {
      const record = largeUnevaluable('W4c');
      record.residual = [{ kind: 'observation', reason: 'unevaluable', versionId: '00000000-0000-4000-8000-000000000001' }];
      expect(judge(record)).toMatchObject({ verdict: 'fail', repeat: false });
      // W1 and W4a expect their 32 + 32 MiB pair unevaluable: that is their result, not a fixture to repeat.
      expect(judge(observed('W1'))).toMatchObject({ verdict: 'pass', repeat: false });
      expect(judge(observed('W4a'))).toMatchObject({ verdict: 'pass', repeat: false });
    });
  });

  describe('the gate over the stored records', () => {
    const NAMES = ['M-M3-amd64-native-noflag-W4b', 'M-M3-amd64-native-noflag-W4c', 'M-M3-amd64-native-argv160-NEG'];
    const reader = (records: Record<string, Receipt>) => (name: string) => records[name] ?? null;
    const pass = { verdict: 'pass', repeat: false };

    it('holds when every expected record passed', () => {
      expect(gate(NAMES, reader(Object.fromEntries(NAMES.map((name) => [name, pass]))))).toEqual([]);
    });

    it('fails for a missing record, for any record that is not pass, and when nothing was expected', () => {
      expect(gate(NAMES, reader({ [NAMES[0]!]: pass, [NAMES[2]!]: pass }))).toEqual([`${NAMES[1]}: no record`]);
      for (const verdict of ['fail', 'timeout', 'invalid_fixture', 'invalid_negative_case', undefined, 'PASS']) {
        expect(gate(NAMES, reader({ [NAMES[0]!]: pass, [NAMES[1]!]: { verdict, repeat: false }, [NAMES[2]!]: pass })))
          .toEqual([`${NAMES[1]}: ${String(verdict)}`]);
      }
      expect(gate([], reader({}))).toEqual(['no record was expected: nothing was measured']);
    });

    it('a repeated record counts only with its own passing record, and both stay on file', () => {
      const first = { verdict: 'invalid_fixture', repeat: true };
      const others = { [NAMES[0]!]: pass, [NAMES[2]!]: pass };
      const repeated = `${NAMES[1]}${REPEAT_SUFFIX}`;
      expect(gate(NAMES, reader({ ...others, [NAMES[1]!]: first, [repeated]: pass }))).toEqual([]);
      expect(gate(NAMES, reader({ ...others, [NAMES[1]!]: first }))).toEqual([`${NAMES[1]}: invalid_fixture, and no record of its repeat`]);
      expect(gate(NAMES, reader({ ...others, [NAMES[1]!]: first, [repeated]: { verdict: 'invalid_fixture', repeat: true } })))
        .toEqual([`${repeated}: invalid_fixture`]);
      // A failed first record is not rescued by a passing record under the repeat's name.
      expect(gate(NAMES, reader({ ...others, [NAMES[1]!]: { verdict: 'fail', repeat: false }, [repeated]: pass })))
        .toEqual([`${NAMES[1]}: fail`]);
    });
  });
});
