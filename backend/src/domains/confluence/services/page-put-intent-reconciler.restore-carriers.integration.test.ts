/**
 * #2146 — replay of a restore from its pinned inputs, on real PostgreSQL,
 * Redis and a loopback Confluence.
 *
 * A restore reserved by this release records `pinned-inputs` and derives its
 * storage, at publication and in recovery, from the inputs pinned beside its
 * intent: the live row's storage and task shape, and for `restore-carriers`
 * Confluence's storage of the selected version. Every case below is a
 * dispatched intent whose request died before its answer was recorded, as the
 * harness seeds it, and is recovered by an operator.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { query } from '../../../core/db/postgres.js';
import { reconcileRestoreCarriers } from '../../../core/services/confluence-carrier-recovery.js';
import { _setForwardDerivationStepForTest, hasOnlyUncarriedTasks } from '../../../core/services/content-converter.js';
import type * as ContentConverter from '../../../core/services/content-converter.js';
import { LEGACY_CARRIER_FIXTURES as LEGACY } from '../../../core/services/__fixtures__/confluence-carrier-legacy.js';
import {
  ALL_STORAGE_DERIVATION_FEATURES,
  NO_STORAGE_DERIVATION_FEATURES,
  encodeStorageDerivationFeatures,
  type StorageDerivationFeature,
  type StorageDerivationFeatures,
} from '../../../core/services/storage-derivation.js';
import {
  expectRestoreFenced,
  expectRestoreRecoveredOnce,
  restoreDerivationStackAvailable,
  useRestoreDerivationHarness,
} from './__fixtures__/test-restore-derivation-contract.js';
import {
  AS_SAVED_RESTORE_DERIVATION_FEATURES,
  deriveRestoreStorageFromInputs,
  deriveVersionRestoreStorage,
} from './page-put-intent-reconciler.js';

/** The version being restored, as a sync before v0.10.0 stored it, and Confluence's storage of it. */
const TARGET = LEGACY.code.legacyHtml;
const EVIDENCE = LEGACY.code.storage;
const LIVE = { previousStorage: '<p>Live</p>', storedBodyHtml: '<p>Live</p>' };
const RECOVERED = encodeStorageDerivationFeatures(ALL_STORAGE_DERIVATION_FEATURES)!;
const AS_SAVED = encodeStorageDerivationFeatures(AS_SAVED_RESTORE_DERIVATION_FEATURES)!;
/** The four features of the release before this one: what its restores recorded. */
const PREVIOUS: StorageDerivationFeature[] = ['cell-align', 'empty-elements', 'link-kinds', 'nested-tasks'];

const withFeatures = (...names: StorageDerivationFeature[]): StorageDerivationFeatures => new Set(names);

/** What the route reserves for a restore that recovered carriers: reconcile, then write back. */
function recoveredStorage(
  features: StorageDerivationFeatures = ALL_STORAGE_DERIVATION_FEATURES,
  inputs = { previousStorage: LIVE.previousStorage, legacyTasks: false },
): string {
  const { html, changed } = reconcileRestoreCarriers({
    targetHtml: TARGET, evidenceStorage: EVIDENCE, confluenceId: 'any', spaceKey: 'REC', features,
  });
  expect(changed).toBe(true);
  return deriveRestoreStorageFromInputs(html, inputs, features);
}

const asSavedStorage = (features: StorageDerivationFeatures): string =>
  deriveVersionRestoreStorage(TARGET, { body_storage: LIVE.previousStorage, body_html: LIVE.storedBodyHtml }, features);

// The task shape of a live row is a parse of its whole body. The real function runs; the cases below read which
// bodies it was asked about.
vi.mock('../../../core/services/content-converter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ContentConverter>();
  return { ...actual, hasOnlyUncarriedTasks: vi.fn(actual.hasOnlyUncarriedTasks) };
});

describe.skipIf(!restoreDerivationStackAvailable)('replay of a restore from its pinned inputs (#2146)', () => {
  const harness = useRestoreDerivationHarness();

  afterEach(() => {
    _setForwardDerivationStepForTest(undefined);
  });

  it('the two derivations differ: the recovered one carries the title the saved version lost', () => {
    expect(recoveredStorage()).toContain('<ac:parameter ac:name="title">Main</ac:parameter>');
    expect(asSavedStorage(AS_SAVED_RESTORE_DERIVATION_FEATURES)).not.toContain('ac:name="title"');
  });

  describe('a restore that recovered carriers (`pinned-inputs` and `restore-carriers`)', () => {
    it('is published once from the pinned evidence, without another PUT, and its pin is removed', async () => {
      const seeded = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: recoveredStorage(), recordedFeatures: RECOVERED, pin: { evidenceStorage: EVIDENCE },
      });
      expect(await harness.pin(seeded.intentId)).toMatchObject({
        previous_storage: LIVE.previousStorage, evidence_storage: EVIDENCE, evidence_destination_sha256: harness.destinationId,
      });

      await expectRestoreRecoveredOnce(harness, seeded, recoveredStorage());

      expect(await harness.pin(seeded.intentId)).toBeUndefined();
      // Recovery read the accepted version; it asked for nothing else.
      expect(harness.confluence.requests.map((request) => request.operation)).toEqual(['read']);
    });

    it('stops before any provider read when its pin is missing: the recovered bytes cannot be reproduced', async () => {
      const seeded = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: recoveredStorage(), recordedFeatures: RECOVERED, pin: null,
      });

      await expectRestoreFenced(harness, seeded, 'intent_restore_evidence_unavailable');

      expect(harness.confluence.requests).toEqual([]);
    });

    it('stops before any provider read when its pin holds no evidence', async () => {
      const seeded = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: recoveredStorage(), recordedFeatures: RECOVERED, pin: null,
      });
      await query(
        `INSERT INTO page_restore_recovery_inputs (intent_id, previous_storage, legacy_tasks) VALUES ($1, $2, FALSE)`,
        [seeded.intentId, LIVE.previousStorage],
      );

      await expectRestoreFenced(harness, seeded, 'intent_restore_evidence_unavailable');

      expect(harness.confluence.requests).toEqual([]);
    });

    it.each([
      ['another destination', async (): Promise<string> => 'b'.repeat(64)],
      ['a connection URL that has no identity', async (): Promise<string> => {
        await query(`UPDATE user_settings SET confluence_url = confluence_url || '?tenant=other' WHERE user_id = $1`, [harness.actorId]);
        return harness.destinationId;
      }],
    ])('refuses %s before any provider read, and settles nothing', async (_name, arrange) => {
      const evidenceDestination = await arrange();
      const seeded = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: recoveredStorage(), recordedFeatures: RECOVERED,
        pin: { evidenceStorage: EVIDENCE, evidenceDestination },
      });

      await expectRestoreFenced(harness, seeded, 'intent_restore_destination_changed');

      expect(harness.confluence.requests).toEqual([]);
      expect(await harness.pin(seeded.intentId)).toBeDefined();
    });

    it('does not publish when the pinned evidence no longer reproduces the digest: page, history, pin and collaborative document stay', async () => {
      const seeded = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: recoveredStorage(), recordedFeatures: RECOVERED,
        pin: { evidenceStorage: EVIDENCE.replace('>Main<', '>Another title<') },
      });
      await query(`INSERT INTO page_collaborative_docs (page_id, doc_state) VALUES ($1, '\\x01'::bytea)`, [seeded.pageId]);
      const before = {
        history: (await query('SELECT * FROM page_versions WHERE page_id = $1 ORDER BY id', [seeded.pageId])).rows,
        pin: await harness.pin(seeded.intentId),
        owner: await harness.intentOwnership(seeded.intentId),
      };

      await expectRestoreFenced(harness, seeded, 'intent_restore_target_changed');

      expect((await query('SELECT * FROM page_versions WHERE page_id = $1 ORDER BY id', [seeded.pageId])).rows).toEqual(before.history);
      expect(await harness.pin(seeded.intentId)).toEqual(before.pin);
      expect((await query('SELECT 1 FROM page_collaborative_docs WHERE page_id = $1', [seeded.pageId])).rowCount).toBe(1);
      // This refusal comes after the claim: the claim itself is committed, the publication is not.
      const after = await harness.intentOwnership(seeded.intentId);
      expect(before.owner).toMatchObject({ recoveryStarted: false, attempts: [] });
      expect(after.recoveryStarted).toBe(true);
      expect(after.attempts).toEqual([expect.objectContaining({ attemptKind: 'runtime_transfer' })]);
      expect(after.runtimeId).not.toBe(before.owner.runtimeId);
    });

    it('does not accept the version as saved in place of the recovered bytes', async () => {
      // Evidence that recovers nothing: the replay derives the version as saved, which is not what was reserved.
      const seeded = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: recoveredStorage(), recordedFeatures: RECOVERED, pin: { evidenceStorage: '' },
      });
      await expectRestoreFenced(harness, seeded, 'intent_restore_target_changed');
    });

    it('is never recorded without `pinned-inputs`: such metadata is invalid, whatever is pinned', async () => {
      const seeded = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: recoveredStorage(),
        recordedFeatures: [...PREVIOUS, 'restore-carriers'], pin: null,
      });
      await expectRestoreFenced(harness, seeded, 'intent_recovery_metadata_invalid');
      expect(harness.confluence.requests).toEqual([]);
    });
  });

  describe('a restore that sent the version as saved (`pinned-inputs` only)', () => {
    // A version whose tasks carry no id, restored over a live page whose storage holds the ids Confluence has (#1751).
    const TASKS = '<ul data-type="taskList"><li data-type="taskItem" data-checked="true">Ship it</li>'
      + '<li data-type="taskItem" data-checked="false">Write docs</li></ul>';
    const taskStorage = (id: string): string =>
      `<ac:task-list><ac:task><ac:task-id>${id}</ac:task-id><ac:task-status>incomplete</ac:task-status>`
      + '<ac:task-body>Ship it</ac:task-body></ac:task></ac:task-list>';
    const RESERVED_INPUTS = { previousStorage: taskStorage('794464'), legacyTasks: false };
    /** The live row by the time the recovery runs: other task ids than the ones the restore was reserved with. */
    const LATER_LIVE = { previousStorage: taskStorage('111111'), storedBodyHtml: '<p>Edited since</p>' };

    it('derives from the pinned inputs, not from what the live row holds by then', async () => {
      const reserved = deriveRestoreStorageFromInputs(TASKS, RESERVED_INPUTS, AS_SAVED_RESTORE_DERIVATION_FEATURES);
      // The same derivation from the live row, as an intent without the pin is replayed, gives other bytes.
      const fromLiveRow = deriveVersionRestoreStorage(
        TASKS, { body_storage: LATER_LIVE.previousStorage, body_html: LATER_LIVE.storedBodyHtml }, AS_SAVED_RESTORE_DERIVATION_FEATURES,
      );
      expect(reserved).toContain('<ac:task-id>794464</ac:task-id>');
      expect(fromLiveRow).not.toBe(reserved);

      const seeded = await harness.seedRestore({
        ...LATER_LIVE, targetHtml: TASKS, reservedStorage: reserved, recordedFeatures: AS_SAVED, pin: RESERVED_INPUTS,
      });
      expect(await harness.pin(seeded.intentId)).toEqual({
        previous_storage: RESERVED_INPUTS.previousStorage, legacy_tasks: false,
        evidence_version: null, evidence_storage: null, evidence_destination_sha256: null, evidence_space_key: null,
      });

      await expectRestoreRecoveredOnce(harness, seeded, reserved);
      expect(await harness.pin(seeded.intentId)).toBeUndefined();
    });

    it('refuses the bytes the live row would derive when the pin says otherwise', async () => {
      const fromLiveRow = deriveVersionRestoreStorage(
        TASKS, { body_storage: LATER_LIVE.previousStorage, body_html: LATER_LIVE.storedBodyHtml }, AS_SAVED_RESTORE_DERIVATION_FEATURES,
      );
      const seeded = await harness.seedRestore({
        ...LATER_LIVE, targetHtml: TASKS, reservedStorage: fromLiveRow, recordedFeatures: AS_SAVED, pin: RESERVED_INPUTS,
      });
      await expectRestoreFenced(harness, seeded, 'intent_restore_target_changed');
    });

    it('with its pin missing, is published only if the live row still derives the exact reserved bytes', async () => {
      const reserved = asSavedStorage(AS_SAVED_RESTORE_DERIVATION_FEATURES);
      const reproducible = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: reserved, recordedFeatures: AS_SAVED, pin: null,
      });
      await expectRestoreRecoveredOnce(harness, reproducible, reserved);
    });

    it('with its pin missing and a live row that derives other bytes, stops before publication', async () => {
      const reserved = deriveRestoreStorageFromInputs(TASKS, RESERVED_INPUTS, AS_SAVED_RESTORE_DERIVATION_FEATURES);
      const seeded = await harness.seedRestore({
        ...LATER_LIVE, targetHtml: TASKS, reservedStorage: reserved, recordedFeatures: AS_SAVED, pin: null,
      });
      await expectRestoreFenced(harness, seeded, 'intent_restore_evidence_unavailable');
    });
  });

  describe('a restore reserved before the feature', () => {
    it.each([
      ['no recorded set', undefined, NO_STORAGE_DERIVATION_FEATURES],
      ['the full set of the previous release', PREVIOUS, withFeatures(...PREVIOUS)],
      ['a partial set', ['cell-align', 'nested-tasks'], withFeatures('cell-align', 'nested-tasks')],
    ] as const)('with %s keeps its original derivation: the live row, as saved, and no pin is read', async (_name, recorded, features) => {
      const reserved = asSavedStorage(features);
      const seeded = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: reserved, recordedFeatures: recorded === undefined ? undefined : [...recorded],
      });
      // A pin with evidence that would recover the title stands beside the intent; this path must not read it.
      await query(
        `INSERT INTO page_restore_recovery_inputs
           (intent_id, previous_storage, legacy_tasks, evidence_version, evidence_storage, evidence_destination_sha256)
         VALUES ($1, '<p>Not the live row</p>', TRUE, 2, $2, $3)`,
        [seeded.intentId, EVIDENCE, harness.destinationId],
      );

      await expectRestoreRecoveredOnce(harness, seeded, reserved);

      expect(reserved).not.toContain('ac:name="title"');
    });

    it('is not published with recovered carriers, although the evidence is at hand', async () => {
      const seeded = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: recoveredStorage(), recordedFeatures: PREVIOUS,
      });
      await query(
        `INSERT INTO page_restore_recovery_inputs
           (intent_id, previous_storage, legacy_tasks, evidence_version, evidence_storage, evidence_destination_sha256)
         VALUES ($1, $2, FALSE, 2, $3, $4)`,
        [seeded.intentId, LIVE.previousStorage, EVIDENCE, harness.destinationId],
      );
      await expectRestoreFenced(harness, seeded, 'intent_restore_target_changed');
    });
  });

  describe('the live row’s task shape is parsed only where the live row is the input (review C06)', () => {
    // The live body by the time the recovery runs: a task list whose items carry no id, the shape that makes the
    // derivation parse it, beside storage that holds the ids Confluence has.
    const LIVE_TASKS_HTML = '<ul data-type="taskList"><li data-type="taskItem" data-checked="false">Live task</li></ul>';
    const LIVE_TASKS = {
      previousStorage: '<ac:task-list><ac:task><ac:task-id>424242</ac:task-id><ac:task-status>incomplete</ac:task-status>'
        + '<ac:task-body>Live task</ac:task-body></ac:task></ac:task-list>',
      storedBodyHtml: LIVE_TASKS_HTML,
    };
    /** What the restore pinned when it was reserved: the row as it was then, without tasks. */
    const PINNED = { previousStorage: LIVE.previousStorage, legacyTasks: false };
    const taskShapeReads = (): unknown[] => vi.mocked(hasOnlyUncarriedTasks).mock.calls.map(([html]) => html);

    it.each([
      ['sent as saved', AS_SAVED, () => asSavedStorage(AS_SAVED_RESTORE_DERIVATION_FEATURES), {}],
      ['with recovered carriers', RECOVERED, () => recoveredStorage(), { evidenceStorage: EVIDENCE }],
    ] as const)('a restore %s whose pin is present is published without parsing the live body', async (_name, recorded, storage, evidence) => {
      const reserved = storage();
      const seeded = await harness.seedRestore({
        ...LIVE_TASKS, targetHtml: TARGET, reservedStorage: reserved, recordedFeatures: recorded, pin: { ...PINNED, ...evidence },
      });
      vi.mocked(hasOnlyUncarriedTasks).mockClear();

      await expectRestoreRecoveredOnce(harness, seeded, reserved);

      expect(taskShapeReads()).toEqual([]);
    });

    it('a restore reserved before the feature still derives from the live row, task shape included', async () => {
      const features = withFeatures(...PREVIOUS);
      const reserved = deriveVersionRestoreStorage(
        TARGET, { body_storage: LIVE_TASKS.previousStorage, body_html: LIVE_TASKS_HTML }, features,
      );
      const seeded = await harness.seedRestore({
        ...LIVE_TASKS, targetHtml: TARGET, reservedStorage: reserved, recordedFeatures: PREVIOUS,
      });
      vi.mocked(hasOnlyUncarriedTasks).mockClear();

      await expectRestoreRecoveredOnce(harness, seeded, reserved);

      expect(taskShapeReads()).toEqual([LIVE_TASKS_HTML]);
    });

    it('an as-saved restore whose pin is missing still derives from the live row, task shape included', async () => {
      const reserved = deriveVersionRestoreStorage(
        TARGET, { body_storage: LIVE_TASKS.previousStorage, body_html: LIVE_TASKS_HTML }, AS_SAVED_RESTORE_DERIVATION_FEATURES,
      );
      const seeded = await harness.seedRestore({
        ...LIVE_TASKS, targetHtml: TARGET, reservedStorage: reserved, recordedFeatures: AS_SAVED, pin: null,
      });
      vi.mocked(hasOnlyUncarriedTasks).mockClear();

      await expectRestoreRecoveredOnce(harness, seeded, reserved);

      expect(taskShapeReads()).toEqual([LIVE_TASKS_HTML]);
    });
  });

  describe('the recorded set reaches the recovery itself', () => {
    // A stand-in for a forward-conversion feature: gated on one registered name, it rewrites the title parameter
    // the pass reads, so the two readings of the evidence differ and the matcher recovers only without it.
    const standIn = (): void => _setForwardDerivationStepForTest((doc, features) => {
      if (!features.has('cell-align')) return;
      for (const parameter of doc.querySelectorAll('*')) {
        if (parameter.localName === 'ac:parameter' && parameter.getAttribute('ac:name') === 'title') {
          parameter.textContent += ' (stand-in)';
        }
      }
    });
    const without = withFeatures('empty-elements', 'link-kinds', 'nested-tasks', 'pinned-inputs', 'restore-carriers');

    it('recovers under the recorded set and not under the set of this release', async () => {
      standIn();
      const underRecorded = reconcileRestoreCarriers({
        targetHtml: TARGET, evidenceStorage: EVIDENCE, confluenceId: 'any', spaceKey: 'REC', features: without,
      });
      const underAll = reconcileRestoreCarriers({
        targetHtml: TARGET, evidenceStorage: EVIDENCE, confluenceId: 'any', spaceKey: 'REC', features: ALL_STORAGE_DERIVATION_FEATURES,
      });
      expect(underRecorded.changed).toBe(true);
      expect(underAll).toMatchObject({ html: TARGET, changed: false });
      const reserved = deriveRestoreStorageFromInputs(underRecorded.html, { previousStorage: LIVE.previousStorage, legacyTasks: false }, without);

      const recorded = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: reserved, recordedFeatures: encodeStorageDerivationFeatures(without),
        pin: { evidenceStorage: EVIDENCE },
      });
      await expectRestoreRecoveredOnce(harness, recorded, reserved);

      // The same bytes recorded under every feature are not reproduced: the step of `cell-align` runs there.
      const underRelease = await harness.seedRestore({
        ...LIVE, targetHtml: TARGET, reservedStorage: reserved, recordedFeatures: RECOVERED, pin: { evidenceStorage: EVIDENCE },
      });
      await expectRestoreFenced(harness, underRelease, 'intent_restore_target_changed');
    });
  });

  it('a name this runtime does not register is refused before the claim, beside the new names too', async () => {
    const seeded = await harness.seedRestore({
      ...LIVE, targetHtml: TARGET, reservedStorage: recoveredStorage(),
      recordedFeatures: [...RECOVERED, 'zz-later-feature'].sort(), pin: null,
    });
    const reserved = await harness.intentOwnership(seeded.intentId);

    await expectRestoreFenced(harness, seeded, 'intent_restore_derivation_unsupported');

    expect(await harness.intentOwnership(seeded.intentId)).toEqual(reserved);
    expect(reserved).toMatchObject({ recoveryStarted: false, attempts: [] });
    expect(harness.confluence.requests).toEqual([]);
  });
});
