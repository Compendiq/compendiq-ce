/**
 * #1953-2: the writer side of carrier recovery, without a database (design/1953.md §3.7, §3.8, §7, Z5, Z6). The
 * writers themselves are covered with real PostgreSQL in page-update, pages-draft, apply-improvement,
 * collab-persistence and pages-collab tests.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  carrierKindsStorageMayCarry,
  legacyCodeApplicationHolds,
  lockstepStoredBody,
  logCollabCarriersUnproven,
  logRestoreCarriers,
  logStoredCarriers,
  reconcileRestoreCarriers,
  reconcileStoredCarriers,
  restoreCarrierSummary,
  restoreCarrierWarning,
  restoreEvidenceExclusion,
  seededCarrierKinds,
  unverifiedRestoreWarning,
  type CarrierRow,
} from './confluence-carrier-recovery.js';
import { RestoreCarrierWarningSchema } from '@compendiq/contracts';
import { ALL_STORAGE_DERIVATION_FEATURES as ALL } from './storage-derivation.js';
import type { CarrierOutcome, CarrierReport } from './confluence-carrier-reconcile.js';
import { applyHtmlToYDoc, collabSeededCarrierKinds } from './collab-schema.js';
import { LEGACY_CARRIER_FIXTURES as F } from './__fixtures__/confluence-carrier-legacy.js';
import { CARRIER_RECONCILE_MAX_UNITS } from './confluence-carrier-reconcile.js';
import { logger } from '../utils/logger.js';

const LOG = 'Confluence carriers reconciled (#1953)';
const ALL_KINDS = ['macro.code', 'macro.status', 'macro.toc', 'link', 'emoticon'];

function row(overrides: Partial<CarrierRow> = {}): CarrierRow {
  return {
    source: 'confluence',
    body_html: F.ac1.legacyHtml,
    body_storage: F.ac1.storage,
    local_modified_at: null,
    confluence_id: 'page-1',
    space_key: 'OPS',
    has_collab_doc: false,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('lockstepStoredBody', () => {
  it('applies only to a Confluence row with storage and a stored body', () => {
    expect(lockstepStoredBody(row({ source: 'standalone' }))).toEqual({ applicable: false });
    expect(lockstepStoredBody(row({ body_storage: null }))).toEqual({ applicable: false });
    expect(lockstepStoredBody(row({ body_html: null }))).toEqual({ applicable: false });
    expect(lockstepStoredBody(row())).toEqual({ applicable: true, excluded: null });
  });

  it('names the first failing condition as the excluded reason', () => {
    expect(lockstepStoredBody(row({ local_modified_at: new Date(), has_collab_doc: true }))).toEqual({ applicable: true, excluded: 'local_modified' });
    expect(lockstepStoredBody(row({ has_collab_doc: true }))).toEqual({ applicable: true, excluded: 'collab_document' });
    expect(lockstepStoredBody(row({ body_html: `${F.ac1.legacyHtml}<div class="confluence-drawio"></div>` })))
      .toEqual({ applicable: true, excluded: 'drawio' });
  });

  it('CW-1: excludes a parsed draw.io wrapper element however its class is spelled, and nothing else', () => {
    const wrappers = [
      '<div class="confluence-drawio" data-diagram-name="A"></div>',
      '<div class="confluence&#45;drawio" data-diagram-name="A"></div>',
      '<div class="confluence&#x2d;drawio"></div>',
      '<div class="other  confluence-drawio"></div>',
    ];
    for (const wrapper of wrappers) {
      expect(lockstepStoredBody(row({ body_html: `${F.ac1.legacyHtml}${wrapper}` }))).toEqual({ applicable: true, excluded: 'drawio' });
    }
    const prose = [
      '<p>The confluence-drawio class is documented here</p>',
      '<pre><code>&lt;div class="confluence-drawio"&gt;</code></pre>',
      '<p title="confluence-drawio">x</p>',
      '<div class="confluence-drawio-legacy"></div>',
    ];
    for (const text of prose) {
      expect(lockstepStoredBody(row({ body_html: `${F.ac1.legacyHtml}${text}` }))).toEqual({ applicable: true, excluded: null });
    }
  });

  it('never parses a stored body past the length bound (§3.6 stage 0): the matcher answers bound instead', () => {
    const huge = `<div class="confluence-drawio"></div>${'x'.repeat(CARRIER_RECONCILE_MAX_UNITS)}`;
    expect(lockstepStoredBody(row({ body_html: huge }))).toEqual({ applicable: true, excluded: null });
    expect(reconcileStoredCarriers({ row: row({ body_html: huge }), targetHtml: huge }).report.outcome).toBe('bound');
  });

  it('CW-6: a small wrapper-bearing body with oversized storage or target is bound, never excluded, parsed or scanned', () => {
    const wrapped = `${F.ac1.legacyHtml}<div class="confluence-drawio"></div>`;
    const hugeStorage = `${F.ac1.storage}<p>${'x'.repeat(CARRIER_RECONCILE_MAX_UNITS)}</p>`;
    const hugeTarget = `${wrapped}<p>${'x'.repeat(CARRIER_RECONCILE_MAX_UNITS)}</p>`;
    expect(lockstepStoredBody(row({ body_html: wrapped, body_storage: hugeStorage }))).toEqual({ applicable: true, excluded: null });
    for (const [input, target] of [
      [row({ body_html: wrapped, body_storage: hugeStorage }), wrapped],
      [row({ body_html: wrapped }), hugeTarget],
      // An exclusion read from the row's columns waits for the bound too: no storage scan names its kinds.
      [row({ body_html: wrapped, local_modified_at: new Date() }), hugeTarget],
    ] as const) {
      const result = reconcileStoredCarriers({ row: input, targetHtml: target });
      expect(result).toMatchObject({ html: target, changed: false, applicable: true, excluded: null, kinds: [], report: { outcome: 'bound' } });
      expect(seededCarrierKinds(result)).toBeNull();
    }
  });
});

describe('reconcileStoredCarriers', () => {
  it('recovers on a lockstep row and reports the change', () => {
    const result = reconcileStoredCarriers({ row: row(), targetHtml: F.ac1.legacyHtml });
    expect(result).toMatchObject({ changed: true, applicable: true, excluded: null, report: { outcome: 'recovered' } });
    expect(result.html).not.toContain('data-cq-');
  });

  it('returns the target itself for an excluded row, with the kinds its storage may carry', () => {
    const target = F.ac1.legacyHtml;
    const result = reconcileStoredCarriers({ row: row({ has_collab_doc: true }), targetHtml: target });
    expect(result.html).toBe(target);
    expect(result).toMatchObject({ changed: false, excluded: 'collab_document', kinds: ALL_KINDS, report: { outcome: 'none' } });
  });

  it('returns the target itself for a row it does not apply to', () => {
    const target = '<p>x</p>';
    expect(reconcileStoredCarriers({ row: row({ source: 'standalone' }), targetHtml: target })).toMatchObject({
      html: target, changed: false, applicable: false, excluded: null, kinds: [],
    });
  });

  it('draws a fresh marker per call and stays deterministic in what it returns', () => {
    const first = reconcileStoredCarriers({ row: row(), targetHtml: F.ac1.legacyHtml });
    const second = reconcileStoredCarriers({ row: row(), targetHtml: F.ac1.legacyHtml });
    expect(second.html).toBe(first.html);
    expect(second.report).toEqual(first.report);
  });
});

describe('carrierKindsStorageMayCarry', () => {
  it('names nothing past the length bound and nothing for missing storage', () => {
    expect(carrierKindsStorageMayCarry(null)).toEqual([]);
    expect(carrierKindsStorageMayCarry(`<ac:emoticon ac:name="x" />${' '.repeat(CARRIER_RECONCILE_MAX_UNITS)}`)).toEqual([]);
    expect(carrierKindsStorageMayCarry('<p><ac:emoticon ac:name="x" /></p>')).toEqual(['emoticon']);
  });
});

describe('seededCarrierKinds (Z6, R7-6)', () => {
  it('names the kinds evaluated with no skipped record, and writes no key on a bound, a failure or an exclusion', () => {
    expect(seededCarrierKinds(reconcileStoredCarriers({ row: row(), targetHtml: F.ac1.legacyHtml })))
      .toEqual(['emoticon', 'link', 'macro.code', 'macro.status', 'macro.toc']);
    const skipped = reconcileStoredCarriers({
      row: row({ body_html: F.twoLookalikeLinks.legacyHtml, body_storage: F.twoLookalikeLinks.storage }),
      targetHtml: F.twoLookalikeLinks.legacyHtml,
    });
    expect(skipped.report.outcome).toBe('evaluated');
    expect(seededCarrierKinds(skipped)).toEqual(['emoticon', 'macro.code', 'macro.status', 'macro.toc']);
    const bound = reconcileStoredCarriers({
      row: row({ body_html: F.taskInTask.legacyHtml, body_storage: F.taskInTask.storage }),
      targetHtml: F.taskInTask.legacyHtml,
    });
    expect(bound.report.outcome).toBe('bound');
    expect(seededCarrierKinds(bound)).toBeNull();
    expect(seededCarrierKinds(reconcileStoredCarriers({ row: row({ local_modified_at: new Date() }), targetHtml: '' }))).toBeNull();
    expect(seededCarrierKinds(reconcileStoredCarriers({ row: row({ source: 'standalone' }), targetHtml: '' }))).toBeNull();
  });

  it('round-trips through the room key the seed writes', () => {
    const doc = new Y.Doc();
    applyHtmlToYDoc(doc, '<p>x</p>', { carrierKinds: ['macro.toc', 'emoticon'] });
    expect([...collabSeededCarrierKinds(doc)]).toEqual(['emoticon', 'macro.toc']);
    const bare = new Y.Doc();
    applyHtmlToYDoc(bare, '<p>x</p>');
    expect(collabSeededCarrierKinds(bare).size).toBe(0);
    expect(bare.getMap('compendiq.meta').has('confluenceCarriers')).toBe(false);
    doc.destroy();
    bare.destroy();
  });
});

describe('logStoredCarriers (§7: names and numbers only)', () => {
  const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter((call) => call[1] === LOG).map((call) => call[0]);

  it('writes counts for a reserved recovery, the outcome only for stale and refused, nothing for none', () => {
    const info = vi.spyOn(logger, 'info');
    const recovered = reconcileStoredCarriers({ row: row(), targetHtml: F.ac1.legacyHtml });
    logStoredCarriers({ pageId: 1, writer: 'put', result: recovered, final: 'reserved' });
    logStoredCarriers({ pageId: 1, writer: 'put', result: recovered, final: 'stale' });
    logStoredCarriers({ pageId: 1, writer: 'ai_apply', result: recovered, final: 'refused' });
    const none = reconcileStoredCarriers({ row: row({ body_storage: '<p>nothing</p>' }), targetHtml: '<p>x</p>' });
    logStoredCarriers({ pageId: 1, writer: 'put', result: none, final: 'reserved' });
    logStoredCarriers({ pageId: 1, writer: 'put', result: reconcileStoredCarriers({ row: row({ source: 'standalone' }), targetHtml: '' }), final: 'reserved' });
    expect(lines(info)).toEqual([
      { pageId: 1, writer: 'put', outcome: 'recovered', recovered: { emoticon: 2, 'macro.code': 1, 'macro.toc': 1, 'macro.status': 1, link: 3 }, skipped: {} },
      { pageId: 1, writer: 'put', outcome: 'stale' },
      { pageId: 1, writer: 'ai_apply', outcome: 'refused' },
    ]);
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/Main|ENG|a\.pdf|tick|My Page|data-cq-|linenumbers/);
  });

  it('discloses an excluded row only when its storage may carry something', () => {
    const info = vi.spyOn(logger, 'info');
    logStoredCarriers({ pageId: 2, writer: 'draft_publish', result: reconcileStoredCarriers({ row: row({ local_modified_at: new Date() }), targetHtml: '' }), final: 'reserved' });
    logStoredCarriers({
      pageId: 3, writer: 'draft_publish',
      result: reconcileStoredCarriers({ row: row({ local_modified_at: new Date(), body_storage: '<p>plain</p>' }), targetHtml: '' }),
      final: 'reserved',
    });
    expect(lines(info)).toEqual([{ pageId: 2, writer: 'draft_publish', excluded: 'local_modified', kinds: ALL_KINDS }]);
  });
});

describe('logCollabCarriersUnproven (D9 R2)', () => {
  const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter((call) => call[1] === 'collab.commit_carriers_unproven').map((call) => call[0]);

  it('names the kinds the storage may carry that the room key lacks; a forged key only silences the line', () => {
    const info = vi.spyOn(logger, 'info');
    logCollabCarriersUnproven(7, F.ac1.storage, new Set());
    logCollabCarriersUnproven(8, F.ac1.storage, new Set(['emoticon', 'macro.code', 'macro.status', 'macro.toc']));
    logCollabCarriersUnproven(9, F.ac1.storage, new Set(ALL_KINDS));
    logCollabCarriersUnproven(10, '<p>plain</p>', new Set());
    expect(lines(info)).toEqual([{ pageId: 7, kinds: ALL_KINDS }, { pageId: 8, kinds: ['link'] }]);
  });
});

describe('legacyCodeApplicationHolds (§3.7 step 3)', () => {
  const before = '<pre><code class="language-java">x</code></pre><p>m</p><pre><code class="language-java">x</code></pre>';
  /** `before` with `data-title="T"` on the `index`-th of its two code blocks. */
  const titled = (index: number): string => [
    index === 0 ? '<pre data-title="T">' : '<pre>', '<code class="language-java">x</code></pre><p>m</p>',
    index === 1 ? '<pre data-title="T">' : '<pre>', '<code class="language-java">x</code></pre>',
  ].join('');

  it('accepts exactly the reported operation', () => {
    expect(legacyCodeApplicationHolds(before, titled(0), [{ ordinal: 0, title: 'T', macroParams: null }])).toBe(true);
    expect(legacyCodeApplicationHolds(before, before, [])).toBe(true);
  });

  it('refuses an operation reported for one of two equal blocks while the other one was written (wrong-ordinal swap)', () => {
    expect(legacyCodeApplicationHolds(before, titled(1), [{ ordinal: 0, title: 'T', macroParams: null }])).toBe(false);
  });

  it('refuses an out-of-range, fractional, repeated, undefined-valued or empty operation', () => {
    const after = titled(0);
    for (const ops of [
      [{ ordinal: 2, title: 'T', macroParams: null }],
      [{ ordinal: 0.5, title: 'T', macroParams: null }],
      [{ ordinal: 0, title: 'T', macroParams: null }, { ordinal: 0, title: 'T', macroParams: null }],
      [{ ordinal: 0, title: 'T', macroParams: undefined as unknown as null }],
      [{ ordinal: 0, title: null, macroParams: null }],
    ]) {
      expect(legacyCodeApplicationHolds(before, after, ops)).toBe(false);
    }
  });

  it('refuses a change to a block or a pre no operation names', () => {
    expect(legacyCodeApplicationHolds(before, titled(0), [])).toBe(false);
    expect(legacyCodeApplicationHolds(before, before.replace('>x<', '>y<'), [])).toBe(false);
    const nested = '<pre><span><code>z</code></span></pre>';
    expect(legacyCodeApplicationHolds(nested, '<pre data-title="T"><span><code>z</code></span></pre>', [])).toBe(false);
  });
});

// #2146: a version restore recovers from Confluence's storage of the selected version.
describe('reconcileRestoreCarriers (#2146)', () => {
  const restoreOf = (fixture: { storage: string; legacyHtml: string }, targetHtml = fixture.legacyHtml) =>
    reconcileRestoreCarriers({ targetHtml, evidenceStorage: fixture.storage, confluenceId: 'page-1', spaceKey: 'OPS', features: ALL });

  it.each(['ac1', 'code', 'statusToc', 'pageLink'] as const)(
    'recovers what a PUT of the unedited %s row recovers from the same inputs',
    (name) => {
      const fixture = F[name];
      const put = reconcileStoredCarriers({ row: row({ body_html: fixture.legacyHtml, body_storage: fixture.storage }), targetHtml: fixture.legacyHtml });
      const restored = restoreOf(fixture);
      expect(put.changed).toBe(true);
      expect(restored).toEqual({ html: put.html, changed: true, report: put.report });
    },
  );

  it('has no gate on the live row: the evidence is of the selected version, not of the page', () => {
    // A PUT refuses the same pair for a locally modified row; the restore's evidence is not that row.
    const excluded = reconcileStoredCarriers({ row: row({ local_modified_at: new Date() }), targetHtml: F.ac1.legacyHtml });
    expect(excluded).toMatchObject({ changed: false, excluded: 'local_modified' });
    expect(restoreOf(F.ac1).changed).toBe(true);
  });

  it('requires the storage to explain the whole version, where a PUT does not', () => {
    const edited = F.code.legacyHtml.replace('<p>Intro</p>', '<p>Intro, edited</p>');
    expect(reconcileStoredCarriers({ row: row({ body_html: edited, body_storage: F.code.storage }), targetHtml: edited }).changed).toBe(true);
    expect(restoreOf(F.code, edited)).toMatchObject({ html: edited, changed: false, report: { outcome: 'target_unexplained' } });
  });

  it('derives with the set it is given: a replay under the recorded set gets the recorded HTML', () => {
    const recorded = new Set([...ALL].filter((feature) => feature !== 'empty-elements'));
    const underRecorded = reconcileRestoreCarriers({
      targetHtml: F.code.legacyHtml, evidenceStorage: F.code.storage, confluenceId: 'page-1', spaceKey: 'OPS', features: recorded,
    });
    expect(underRecorded.html).toBe(restoreOf(F.code).html);
    expect(underRecorded.changed).toBe(true);
  });

  it('draws its own marker and returns the same HTML every time', () => {
    const random = vi.spyOn(Math, 'random');
    expect(restoreOf(F.ac1).html).toBe(restoreOf(F.ac1).html);
    expect(restoreOf(F.ac1).html).not.toContain('data-cq-');
    expect(random).not.toHaveBeenCalled();
  });
});

describe('restoreEvidenceExclusion (#2146: no evidence is read for these targets)', () => {
  const digest = 'a'.repeat(64);

  it('lets a Confluence snapshot with a digest, within the bound and without a diagram, be checked', () => {
    expect(restoreEvidenceExclusion({ source: 'confluence', sourceStorageSha256: digest, bodyHtml: F.code.legacyHtml })).toBeNull();
    expect(restoreEvidenceExclusion({ source: 'confluence', sourceStorageSha256: digest, bodyHtml: '' })).toBeNull();
  });

  it('answers the first reason that holds, in the order of the table', () => {
    const drawio = '<div class="confluence-drawio"></div>';
    const oversized = 'x'.repeat(CARRIER_RECONCILE_MAX_UNITS + 1);
    expect(restoreEvidenceExclusion({ source: 'local', sourceStorageSha256: null, bodyHtml: `${drawio}${oversized}` })).toBe('no_provenance');
    expect(restoreEvidenceExclusion({ source: 'confluence', sourceStorageSha256: null, bodyHtml: drawio })).toBe('no_provenance');
    // The bound is checked before the body is parsed for a diagram.
    expect(restoreEvidenceExclusion({ source: 'confluence', sourceStorageSha256: digest, bodyHtml: `${drawio}${oversized}` })).toBe('too_large');
    expect(restoreEvidenceExclusion({ source: 'confluence', sourceStorageSha256: digest, bodyHtml: 'x'.repeat(CARRIER_RECONCILE_MAX_UNITS) })).toBeNull();
    expect(restoreEvidenceExclusion({ source: 'confluence', sourceStorageSha256: digest, bodyHtml: drawio })).toBe('unsupported_content');
  });
});

describe('restoreCarrierWarning and restoreCarrierSummary (#2146)', () => {
  const report = (outcome: CarrierOutcome, extra: Partial<CarrierReport> = {}): CarrierReport => ({
    outcome,
    recovered: {},
    skipped: {},
    codeOps: [],
    droppedLinkAttributes: 0,
    work: { nodes: 0, passes: 0, projectedUnits: 0, keyUnits: 0, spliceUnits: 0, containment: 0 },
    ...extra,
  });

  it('has nothing to say when nothing was left out', () => {
    expect(restoreCarrierWarning(report('none'))).toBeNull();
    expect(restoreCarrierWarning(report('recovered', { recovered: { 'macro.code': 2 } }))).toBeNull();
    // A detail the version already carries is not a detail left out.
    expect(restoreCarrierWarning(report('evaluated', { skipped: { link: { carried: 3 } } }))).toBeNull();
  });

  it('counts, per kind and in registry order, the records left out for any reason but carried', () => {
    const warning = restoreCarrierWarning(report('recovered', {
      recovered: { 'macro.code': 1 },
      skipped: {
        emoticon: { boundary: 1 },
        link: { ambiguous: 2, carried: 5, changed: 1 },
        'macro.status': { carried: 1 },
        'macro.code': { unsupported: 1 },
      },
    }));
    expect(warning).toEqual({
      status: 'partial',
      reason: 'unmatched',
      details: [{ kind: 'macro.code', count: 1 }, { kind: 'link', count: 3 }, { kind: 'emoticon', count: 1 }],
    });
    expect(RestoreCarrierWarningSchema.parse(warning)).toEqual(warning);
  });

  it.each([
    ['target_unexplained', 'provenance_mismatch'],
    ['bound', 'evidence_unreadable'],
    ['storage_unreadable', 'evidence_unreadable'],
    ['storage_reading_differs', 'evidence_unreadable'],
    ['storage_unconvertible', 'evidence_unreadable'],
    ['failed', 'evidence_unreadable'],
  ] as const)('answers unverified without kinds or counts for the abstaining outcome %s', (outcome, reason) => {
    // Counts an abstaining matcher happens to hold are not a claim about the version.
    const warning = restoreCarrierWarning(report(outcome, { skipped: { link: { ambiguous: 2 } }, recovered: { emoticon: 1 } }));
    expect(warning).toEqual({ status: 'unverified', reason, details: [] });
    expect(RestoreCarrierWarningSchema.parse(warning)).toEqual(warning);
  });

  it('builds every unverified warning the schema accepts', () => {
    for (const reason of ['no_provenance', 'provenance_mismatch', 'evidence_unavailable', 'evidence_unreadable', 'too_large', 'unsupported_content'] as const) {
      expect(RestoreCarrierWarningSchema.parse(unverifiedRestoreWarning(reason))).toEqual({ status: 'unverified', reason, details: [] });
    }
  });

  it('summarises what was sent and what was left out, in names and numbers', () => {
    const mixed = report('recovered', { recovered: { emoticon: 1 }, skipped: { link: { ambiguous: 2, carried: 1 } } });
    expect(restoreCarrierSummary('ok', mixed, true)).toEqual({
      evidence: 'ok', outcome: 'recovered', recovered: { emoticon: 1 }, unrecovered: { link: 2 },
    });
    // The write-back refused the recovered HTML: nothing of it was sent.
    expect(restoreCarrierSummary('ok', mixed, false)).toEqual({
      evidence: 'ok', outcome: 'recovered', recovered: {}, unrecovered: { link: 2 },
    });
    expect(restoreCarrierSummary('not_found', null, false)).toEqual({ evidence: 'not_found', recovered: {}, unrecovered: {} });
    expect(restoreCarrierSummary('ok', report('target_unexplained', { skipped: { link: { ambiguous: 2 } } }), false))
      .toEqual({ evidence: 'ok', outcome: 'target_unexplained', recovered: {}, unrecovered: {} });
  });

  it('writes one line with the summary and the writer name', () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    logRestoreCarriers(7, restoreCarrierSummary('digest_mismatch', null, false));
    expect(info.mock.calls).toEqual([[
      { pageId: 7, writer: 'version_restore', evidence: 'digest_mismatch', recovered: {}, unrecovered: {} }, LOG,
    ]]);
  });
});
