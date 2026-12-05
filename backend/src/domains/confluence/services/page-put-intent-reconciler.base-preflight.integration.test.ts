/**
 * #2146 — a pod of the release before this one meets a restore this release
 * reserved, in a rolling deployment.
 *
 * The previous release is represented by its own code: byte copies of
 * `page-put-intent-reconciler.ts` and `storage-derivation.ts` at the base
 * revision 9bb4b1d9 (`__fixtures__/base-9bb4b1d9/`, only import specifiers
 * re-pointed). That reconciler is registered with a second instance of the
 * write admission, as a second process would hold it: one admission instance
 * takes one preflight per kind, so the old pod and the current pod each refuse
 * or recover with their own registration and their own feature registry.
 *
 * The old pod does not know `pinned-inputs` or `restore-carriers` (nor
 * `empty-elements`). It must refuse such an intent before it takes ownership,
 * so that the current pod can still claim and settle it.
 */
import { createClient, type RedisClientType } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as currentAdmission from '../../../core/services/page-write-admission.js';
// Type only: the old pod loads its own instance of the copy at run time.
import type * as BaseRegistry from './__fixtures__/base-9bb4b1d9/storage-derivation.js';
import { reconcileRestoreCarriers } from '../../../core/services/confluence-carrier-recovery.js';
import { LEGACY_CARRIER_FIXTURES as LEGACY } from '../../../core/services/__fixtures__/confluence-carrier-legacy.js';
import {
  ALL_STORAGE_DERIVATION_FEATURES,
  STORAGE_DERIVATION_FEATURES,
  type StorageDerivationFeature,
} from '../../../core/services/storage-derivation.js';
import {
  expectRestoreFenced,
  expectRestoreRecoveredOnce,
  restoreDerivationStackAvailable,
  useRestoreDerivationHarness,
  type SeededRestore,
} from './__fixtures__/test-restore-derivation-contract.js';
import {
  AS_SAVED_RESTORE_DERIVATION_FEATURES,
  deriveRestoreStorageFromInputs,
  deriveVersionRestoreStorage,
} from './page-put-intent-reconciler.js';

const TARGET = LEGACY.code.legacyHtml;
const EVIDENCE = LEGACY.code.storage;
const LIVE = { previousStorage: '<p>Live</p>', storedBodyHtml: '<p>Live</p>' };
const BASE_NAMES = ['cell-align', 'link-kinds', 'nested-tasks'] as const;

const sorted = (features: Iterable<StorageDerivationFeature>): StorageDerivationFeature[] => [...features].sort();
const asSaved = (features: Iterable<StorageDerivationFeature>): string =>
  deriveVersionRestoreStorage(TARGET, { body_storage: LIVE.previousStorage, body_html: LIVE.storedBodyHtml }, new Set(features));

/** The three profiles a restore of this release can leave pending, and the bytes each reserved. */
const PROFILES = [
  {
    name: 'sent as saved',
    recorded: sorted(AS_SAVED_RESTORE_DERIVATION_FEATURES),
    reserved: (): string => asSaved(AS_SAVED_RESTORE_DERIVATION_FEATURES),
    pin: undefined,
  },
  {
    name: 'with recovered carriers',
    recorded: sorted(ALL_STORAGE_DERIVATION_FEATURES),
    reserved: (): string => deriveRestoreStorageFromInputs(
      reconcileRestoreCarriers({
        targetHtml: TARGET, evidenceStorage: EVIDENCE, confluenceId: 'any', spaceKey: 'REC', features: ALL_STORAGE_DERIVATION_FEATURES,
      }).html,
      { previousStorage: LIVE.previousStorage, legacyTasks: false },
      ALL_STORAGE_DERIVATION_FEATURES,
    ),
    pin: { evidenceStorage: EVIDENCE },
  },
  {
    // The only name the old pod lacks here is `pinned-inputs` itself.
    name: 'recording the base names and pinned-inputs only',
    recorded: sorted([...BASE_NAMES, 'pinned-inputs']),
    reserved: (): string => asSaved([...BASE_NAMES, 'pinned-inputs']),
    pin: undefined,
  },
] as const;

/** A second process of the previous release: its own admission instance with the base reconciler registered. */
interface OldPod {
  admission: typeof currentAdmission;
  registry: typeof BaseRegistry;
  close(): Promise<void>;
}

describe.skipIf(!restoreDerivationStackAvailable)('a pod of the previous release refuses a restore of this one before the claim (#2146)', () => {
  // The current pod: this file's static module graph, where the harness registers the current reconciler.
  const harness = useRestoreDerivationHarness();
  let oldPod: OldPod;
  let oldPodCache: RedisClientType;

  beforeAll(async () => {
    // A fresh module graph for the old pod. Dynamic imports only: the copies must load the admission of that
    // graph, not the one this file imported statically.
    vi.resetModules();
    const admission = await import('../../../core/services/page-write-admission.js');
    const registry = await import('./__fixtures__/base-9bb4b1d9/storage-derivation.js');
    const reconciler = await import('./__fixtures__/base-9bb4b1d9/page-put-intent-reconciler.js');
    const governance = await import('../../../core/services/page-baseline-governance.js');
    const redisCache = await import('../../../core/services/redis-cache.js');
    const postgres = await import('../../../core/db/postgres.js');
    governance.registerPageBaselineEnforcementReadiness();
    oldPodCache = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
    await oldPodCache.connect();
    redisCache.setRedisClient(oldPodCache);
    reconciler.registerConfluencePagePutIntentReconcilers();
    oldPod = {
      admission,
      registry,
      close: async () => {
        governance.setPageBaselineReadinessProvider(null);
        if (oldPodCache.isOpen) await oldPodCache.quit();
        await postgres.closePool();
      },
    };
  }, 60_000);

  afterAll(async () => {
    await oldPod?.close();
  });

  const recoverOnOldPod = (seeded: SeededRestore) => oldPod.admission.reconcilePageWriteIntent(seeded.intentId, {
    actorId: harness.adminId,
    reason: 'A pod of the previous release tries to recover the restore',
  });

  it('holds two separate admissions, each with one registration for the restore kind', () => {
    expect(oldPod.admission).not.toBe(currentAdmission);
    expect(oldPod.admission.PageWriteError).not.toBe(currentAdmission.PageWriteError);
    // One instance takes one preflight per kind: had the base copy registered with the current admission, or the
    // current reconciler with the old pod's, the second registration would have been refused like these.
    for (const admission of [currentAdmission, oldPod.admission]) {
      expect(() => admission.registerPageWriteIntentPreflight('page.version_restore', () => undefined))
        .toThrow(expect.objectContaining({ reason: 'reconciler_already_registered' }));
    }
  });

  it('the base registry knows three names and reads every profile of this release as unknown', () => {
    expect([...oldPod.registry.STORAGE_DERIVATION_FEATURES].sort()).toEqual([...BASE_NAMES]);
    expect(STORAGE_DERIVATION_FEATURES).toEqual(
      ['cell-align', 'nested-tasks', 'link-kinds', 'empty-elements', 'pinned-inputs', 'restore-carriers'],
    );
    expect(oldPod.registry.decodeStorageDerivationFeatures([...BASE_NAMES])).toMatchObject({ ok: true });
    for (const profile of PROFILES) {
      expect(oldPod.registry.decodeStorageDerivationFeatures(profile.recorded)).toEqual({ ok: false, reason: 'unknown' });
    }
  });

  it('the old pod is a working recoverer: it settles a restore that recorded its own three names', async () => {
    const reserved = asSaved(BASE_NAMES);
    const seeded = await harness.seedRestore({ ...LIVE, targetHtml: TARGET, reservedStorage: reserved, recordedFeatures: [...BASE_NAMES] });

    await expect(recoverOnOldPod(seeded)).resolves.toEqual({ intentId: seeded.intentId, status: 'reconciled_applied' });

    expect((await harness.page(seeded.pageId)).body_storage).toBe(reserved);
    expect(harness.confluence.sent('update')).toHaveLength(0);
  });

  it.each(PROFILES)('refuses a restore $name before the claim; the current pod then settles it', async (profile) => {
    const reserved = profile.reserved();
    const seeded = await harness.seedRestore({
      ...LIVE, targetHtml: TARGET, reservedStorage: reserved, recordedFeatures: [...profile.recorded], pin: profile.pin,
    });
    const before = { owner: await harness.intentOwnership(seeded.intentId), page: await harness.page(seeded.pageId), pin: await harness.pin(seeded.intentId) };
    expect(before.owner).toMatchObject({ ownerFenced: true, recoveryStarted: false, attempts: [] });
    expect(before.pin).toBeDefined();

    const refusal = await recoverOnOldPod(seeded).then(() => null, (error: unknown) => error);

    // Raised by the old pod's own admission, from the base copy's preflight.
    expect(refusal).toBeInstanceOf(oldPod.admission.PageWriteError);
    expect(refusal).not.toBeInstanceOf(currentAdmission.PageWriteError);
    expect(refusal).toMatchObject({ statusCode: 409, reason: 'intent_restore_derivation_unsupported' });
    // Before the claim: owner, recovery marker and history are as reserved, and nothing was asked of Confluence.
    expect(await harness.intentOwnership(seeded.intentId)).toEqual(before.owner);
    expect(await harness.intentStatus(seeded.intentId)).toBe('pending');
    expect(await harness.page(seeded.pageId)).toEqual(before.page);
    expect(await harness.pin(seeded.intentId)).toEqual(before.pin);
    expect(harness.confluence.requests).toEqual([]);

    // The current pod claims it from the fenced runtime of the request and settles it without another PUT.
    await expectRestoreRecoveredOnce(harness, seeded, reserved);
    const settled = await harness.intentOwnership(seeded.intentId);
    expect(settled.attempts).toEqual([
      expect.objectContaining({ attemptKind: 'runtime_transfer', fromRuntimeId: before.owner.runtimeId }),
    ]);
    expect(await harness.pin(seeded.intentId)).toBeUndefined();
  });

  it('the current pod refuses a name it lacks the same way, before its own claim', async () => {
    const seeded = await harness.seedRestore({
      ...LIVE, targetHtml: TARGET, reservedStorage: asSaved(AS_SAVED_RESTORE_DERIVATION_FEATURES),
      recordedFeatures: [...sorted(AS_SAVED_RESTORE_DERIVATION_FEATURES), 'zz-later-feature'], pin: null,
    });
    const reserved = await harness.intentOwnership(seeded.intentId);
    await expectRestoreFenced(harness, seeded, 'intent_restore_derivation_unsupported');
    expect(await harness.intentOwnership(seeded.intentId)).toEqual(reserved);
  });
});
