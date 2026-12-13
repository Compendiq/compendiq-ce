/**
 * Restore derivation feature `empty-elements` (#2147, design/2147-r2-addendum.md §4) on real PostgreSQL, Redis and
 * a loopback Confluence (test-restore-derivation-contract.ts).
 *
 * The forward pass a restore runs over the live storage reads its stored tasks; a self-closing toc swallowed them
 * before #2147 and a raw `/>` in a stored anchor cut the task's text. A restore reserved before the feature, or
 * with the previous release's full set, derives the old bytes; one reserved with it derives the new ones. The
 * stale-carrier refusal runs only under the feature.
 */
import { describe, expect, it } from 'vitest';
import { STORAGE_DERIVATION_BASE_CORPUS } from '../../../core/services/__fixtures__/storage-derivation-base-corpus.js';
import { ConfluenceStorageRefusedError } from '../../../core/services/confluence-storage-reader.js';
import { confluenceToHtml } from '../../../core/services/content-converter.js';
import { ALL_STORAGE_DERIVATION_FEATURES, encodeStorageDerivationFeatures } from '../../../core/services/storage-derivation.js';
import {
  describeRestoreDerivationFeature,
  expectRestoreFenced,
  expectRestoreRecoveredOnce,
  restoreDerivationStackAvailable,
  useRestoreDerivationHarness,
} from './__fixtures__/test-restore-derivation-contract.js';
import { deriveVersionRestoreStorage } from './page-put-intent-reconciler.js';

const corpus = (name: string) => STORAGE_DERIVATION_BASE_CORPUS.find((entry) => entry.name === name)!;
/** The full set the release before #2147 recorded. */
const PREVIOUS = ['cell-align', 'link-kinds', 'nested-tasks'];

// The toc no longer swallows the stored task 7, so the id-less task takes its id.
describeRestoreDerivationFeature({
  feature: 'empty-elements',
  entry: corpus('empty-elements-toc-before-tasks'),
  featureStorage: '<ac:task-list><ac:task><ac:task-id>7</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Alpha</ac:task-body></ac:task></ac:task-list>',
});

// The stored anchor is read whole, so the task text matches the stored task 7.
describeRestoreDerivationFeature({
  feature: 'empty-elements',
  entry: corpus('empty-elements-task-anchor-raw'),
  featureStorage: '<ac:task-list><ac:task><ac:task-id>7</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Go <ac:link ac:anchor="See /&gt; here"></ac:link></ac:task-body></ac:task></ac:task-list>',
});

/** A stored `ri:url` whose value holds a raw `/>`, and the `body_html` the converter before #2147 wrote for it. */
const URL_STORAGE = '<p><ac:link><ri:url ri:value="mailto:a/>b" /><ac:plain-text-link-body><![CDATA[u]]></ac:plain-text-link-body></ac:link> tail</p>';
const URL_PRE_FIX_HTML = '<p><a href="mailto:a></ri:url>b" class="#confluence-url:mailto%3Aa%3E%3C%2Fri%3Aurl%3Eb?body=plain" data-confluence-link="url">u</a> tail</p>';

describe.skipIf(!restoreDerivationStackAvailable)('restore derivation under recorded sets around empty-elements (#2147)', () => {
  const harness = useRestoreDerivationHarness();

  it.each(['empty-elements-toc-before-tasks', 'empty-elements-task-anchor-raw'])(
    'recovers %s reserved with the previous release\'s full set with the base bytes, once, without another PUT',
    async (name) => {
      const entry = corpus(name);
      const seeded = await harness.seedRestore({ ...entry, reservedStorage: entry.storage, recordedFeatures: PREVIOUS });
      await expectRestoreRecoveredOnce(harness, seeded, entry.storage);
    },
  );

  it('refuses a set naming a future feature before the claim, the owner untouched', async () => {
    const entry = corpus('empty-elements-toc-before-tasks');
    const seeded = await harness.seedRestore({
      ...entry,
      reservedStorage: entry.storage,
      recordedFeatures: [...(encodeStorageDerivationFeatures(ALL_STORAGE_DERIVATION_FEATURES) ?? []), 'zz-future-feature'],
    });
    const reserved = await harness.intentOwnership(seeded.intentId);
    await expectRestoreFenced(harness, seeded, 'intent_restore_derivation_unsupported');
    expect(await harness.intentOwnership(seeded.intentId)).toEqual(reserved);
    expect(reserved.recoveryStarted).toBe(false);
    expect(harness.confluence.requests).toHaveLength(0);
  });

  it('refuses the pre-fix carrier of a raw `/>` URL under both sets and recovers the re-synced target under the feature', async () => {
    const stale = { targetHtml: URL_PRE_FIX_HTML, previousStorage: URL_STORAGE, storedBodyHtml: URL_PRE_FIX_HTML };
    const derive = (targetHtml: string, features: readonly string[]) => deriveVersionRestoreStorage(
      targetHtml,
      { body_storage: URL_STORAGE, body_html: URL_PRE_FIX_HTML },
      new Set(features) as typeof ALL_STORAGE_DERIVATION_FEATURES,
    );
    // At reservation: D19 refuses it under the previous set, the occurrence rule under every feature.
    for (const features of [PREVIOUS, [...ALL_STORAGE_DERIVATION_FEATURES]]) {
      expect(() => derive(URL_PRE_FIX_HTML, features)).toThrow(ConfluenceStorageRefusedError);
    }
    // A restore recorded under the previous set that Confluence holds with that carrier stays fenced.
    const seeded = await harness.seedRestore({ ...stale, reservedStorage: '<p>reserved</p>', recordedFeatures: PREVIOUS });
    await expectRestoreFenced(harness, seeded, 'intent_restore_target_changed');

    const fresh = confluenceToHtml(URL_STORAGE);
    const faithful = derive(fresh, [...ALL_STORAGE_DERIVATION_FEATURES]);
    expect(faithful).toBe('<p><ac:link><ri:url ri:value="mailto:a/&gt;b"></ri:url><ac:plain-text-link-body><![CDATA[u]]></ac:plain-text-link-body></ac:link> tail</p>');
    const recovered = await harness.seedRestore({
      targetHtml: fresh,
      previousStorage: URL_STORAGE,
      storedBodyHtml: URL_PRE_FIX_HTML,
      reservedStorage: faithful,
      recordedFeatures: encodeStorageDerivationFeatures(ALL_STORAGE_DERIVATION_FEATURES),
    });
    await expectRestoreRecoveredOnce(harness, recovered, faithful);
  });

  it('replays a restore of the chain\'s C2 recorded under the previous set with its old bytes, and refuses it under the feature', async () => {
    const anchorLink = (value: string): string =>
      `<p><ac:link ac:anchor="${value}"><ac:plain-text-link-body><![CDATA[jump]]></ac:plain-text-link-body></ac:link></p>`;
    const chain = `${anchorLink('x /> y /> z')}${anchorLink('x &gt;&lt;&#47;ac:link&gt; y /> z')}`;
    // C2 as confluenceToHtml wrote it at 9bb4b1d9 for the chain's first anchor.
    const c2 = '<p><a href="#confluence-anchor:x%20%3E%3C%2Fac%3Alink%3E%20y%20%2F%3E%20z" data-confluence-link="anchor">jump</a></p>';
    const input = { targetHtml: c2, previousStorage: chain, storedBodyHtml: c2 };
    const old = '<p><ac:link ac:anchor="x &gt;&lt;/ac:link&gt; y /&gt; z"><ac:plain-text-link-body><![CDATA[jump]]></ac:plain-text-link-body></ac:link></p>';
    expect(deriveVersionRestoreStorage(c2, { body_storage: chain, body_html: c2 }, new Set(PREVIOUS) as typeof ALL_STORAGE_DERIVATION_FEATURES)).toBe(old);
    expect(() => deriveVersionRestoreStorage(c2, { body_storage: chain, body_html: c2 }, ALL_STORAGE_DERIVATION_FEATURES))
      .toThrow(ConfluenceStorageRefusedError);

    const seeded = await harness.seedRestore({ ...input, reservedStorage: old, recordedFeatures: PREVIOUS });
    await expectRestoreRecoveredOnce(harness, seeded, old);
    const refused = await harness.seedRestore({
      ...input,
      reservedStorage: old,
      recordedFeatures: encodeStorageDerivationFeatures(ALL_STORAGE_DERIVATION_FEATURES),
    });
    await expectRestoreFenced(harness, refused, 'intent_restore_target_changed');
  });
});
