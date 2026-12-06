/**
 * The verdict of the `body_text` backfill memory evidence (#2117, design B
 * §4.1.8; PR #2178 review A, findings A4 and A5): what a record needs to be
 * a pass, and what the harness may repeat. The observations below are the
 * numbers of the native arm64 M1 records, one per input.
 */
import { describe, expect, it } from 'vitest';
import {
  LAST_KEY, REPEAT_SUFFIX, gate, judge,
  type Input, type Manifest, type Observed, type Receipt,
} from '../../../scripts/backfill-memory/verdict.js';

const MIB = 1024 * 1024;
const LARGE_TEXT_BYTES = 7_864_319;

const done = (passTotals: Record<string, number>): Manifest['expect']['state'] => ({ status: 'done', pass: 1, tooLarge: 0, passTotals });
const noLoad = { heldAtLargeTransferBytes: null, largeTextBytes: null, largeTextTaken: null } as const;
const HEAP = { limitMib: 560, usedAtClaimMib: 161, peakUsedMib: 279, neededFreeMib: 224 };
const PARSER = { starts: 1, heapLimitMib: 304 };
const NO_PARSER = { starts: 0, heapLimitMib: null };

interface Fixture {
  largeHtmlMib: number | null;
  expect: Manifest['expect'];
  memoryPeakBytes: number;
  terminal: Record<string, unknown>;
  residual?: Record<string, unknown>[];
  seq: number;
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
    expect: { terminal: { outcome: 'done' }, state: done({ no_text: 1, unevaluable: 1, owners: 1 }), parserStarted: true, ...noLoad },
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
      parserStarted: true, heldAtLargeTransferBytes: 67_039_050, largeTextBytes: null, largeTextTaken: null,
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
      terminal: { outcome: 'waiting' }, state: { status: 'waiting', pass: 1, tooLarge: 1, passTotals: { page_too_large: 1 } },
      parserStarted: true, heldAtLargeTransferBytes: 63_897_590, largeTextBytes: LARGE_TEXT_BYTES, largeTextTaken: 'below',
    },
    terminal: {
      outcome: 'waiting', parentHeap: HEAP, parser: PARSER,
      held: { maxCorrectedBytes: 63_897_590, maxCorrectedBytesAtLargeTransfer: 63_897_590, largeTransfers: 1, largestTextTakenBytes: 4_150_000 },
    },
    residual: [{ kind: 'decision', reason: 'page_too_large', affectedCopies: 192, correctedBytes: 71_761_909 }],
  },
  W4c: {
    largeHtmlMib: 10, memoryPeakBytes: 784_478_208, seq: 3,
    expect: {
      terminal: { outcome: 'done' }, state: done({ no_text: 1, no_ampersand: 1, repaired: 193, owners: 1 }),
      parserStarted: true, heldAtLargeTransferBytes: 58_654_540, largeTextBytes: LARGE_TEXT_BYTES, largeTextTaken: 'equal',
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
      parserStarted: true, heldAtLargeTransferBytes: null, largeTextBytes: LARGE_TEXT_BYTES, largeTextTaken: 'equal',
    },
    terminal: {
      outcome: 'done', parentHeap: HEAP, parser: PARSER,
      held: { maxCorrectedBytes: 67_104_768, maxCorrectedBytesAtLargeTransfer: LARGE_TEXT_BYTES, largeTransfers: 2, largestTextTakenBytes: LARGE_TEXT_BYTES },
    },
  },
  NEG: {
    largeHtmlMib: null, memoryPeakBytes: 232_775_680, seq: 0,
    expect: {
      terminal: { outcome: 'failed', code: 'parent_heap_limit' }, state: { status: 'new', pass: 0, tooLarge: 0, passTotals: {} },
      parserStarted: false, ...noLoad,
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
  return {
    input, largeHtmlMib: fixture.largeHtmlMib, expect: fixture.expect, emulated: false, wait: 'finished',
    inspect: { oomKilled: false, restartCount: 0, exitCode: 0 },
    memoryEvents: { low: 0, high: 0, max: 0, oom: 0, oom_kill: 0 },
    memoryPeakBytes: fixture.memoryPeakBytes,
    terminal: fixture.terminal, residual: fixture.residual ?? [], mismatches: [],
    state: { ...fixture.expect.state, owner: null, seq: fixture.seq },
  };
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
      const taken = judge(withTerminal('W4b', (terminal) => { terminal.held!.largestTextTakenBytes = LARGE_TEXT_BYTES; }));
      expect(taken).toMatchObject({ verdict: 'invalid_fixture', repeat: false });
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
        .toEqual(['the state row was written (seq 1)']);
    });

    it('no terminal line, a timeout and a wrong whole-page result stay what they were', () => {
      expect(judge({ ...observed('W2'), terminal: null, wait: 'container_exited', inspect: { oomKilled: false, restartCount: 0, exitCode: 137 } }))
        .toMatchObject({ verdict: 'fail', failures: [expect.stringContaining('no terminal line of the job (container container_exited, exit code 137)')] });
      expect(judge({ ...observed('W2'), wait: 'timeout' }).verdict).toBe('timeout');
      expect(judge({ ...observed('W2'), mismatches: ['v:1', 'v:2'] })).toMatchObject({
        verdict: 'fail', failures: ['stored texts differ from the expectation: v:1, v:2'],
      });
      expect(judge({ ...observed('W2'), state: { ...observed('W2').state, owner: 'a-run' } }).verdict).toBe('fail');
      expect(judge(withTerminal('W2', (terminal) => { (terminal as Record<string, unknown>).outcome = 'retry'; })).failures)
        .toEqual(['terminal line is retry, expected done']);
    });
  });

  describe('A5: only the job\'s own report of an unevaluable large pair is repeated, and never over a failure of its own', () => {
    /** The run of an input whose seeded large pair the parser could not evaluate. */
    function largeUnevaluable(input: 'W4b' | 'W4c' | 'W5'): Observed {
      const record = observed(input);
      const copy = { htmlBytes: 10 * MIB, textBytes: LARGE_TEXT_BYTES };
      if (input === 'W5') {
        record.residual = [
          { kind: 'observation', reason: 'unevaluable', column: 'published', ...copy },
          { kind: 'observation', reason: 'unevaluable', column: 'draft', ...copy },
        ];
        record.state = { status: 'done', pass: 1, tooLarge: 0, owner: null, seq: 3, passTotals: { repaired: 190, unevaluable: 2, owners: 1 } };
        record.mismatches = ['p:1', 'd:1'];
      } else {
        // The other copies fit the limit without the large text: they are repaired and nothing is refused.
        record.residual = [{ kind: 'observation', reason: 'unevaluable', versionId: LAST_KEY, ...copy }];
        record.state = {
          status: 'done', pass: 1, tooLarge: 0, owner: null, seq: 3,
          passTotals: { no_text: 1, no_ampersand: 1, repaired: 192, unevaluable: 1, owners: 1 },
        };
        record.mismatches = input === 'W4b' ? Array.from({ length: 192 }, (_unused, index) => `v:${index}`) : [`v:${LAST_KEY}`];
      }
      record.terminal = {
        ...record.terminal, outcome: 'done',
        held: { ...(record.terminal!.held as object), largestTextTakenBytes: 4_150_000 },
      };
      return record;
    }

    it.each(['W4b', 'W4c', 'W5'] as const)('%s with a genuinely unevaluable large pair is invalid_fixture and repeated: its consequences are not failures', (input) => {
      expect(judge(largeUnevaluable(input))).toEqual(expect.objectContaining({
        verdict: 'invalid_fixture', repeat: true, failures: [],
        invalid: ['the large pair (10 MiB of html) came back unevaluable; its whole-page result and load were not judged'],
      }));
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
