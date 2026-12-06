import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  confluenceToHtml,
  hasOnlyUncarriedTasks,
  htmlToConfluence,
  htmlToText,
  SILENT_PARSER_CONSOLE,
} from '../../../core/services/content-converter.js';
import { materializeDrawioPreviews } from '../../../core/services/drawio-previews.js';
import { invalidateCollabDocAfterBodyWrite } from '../../../core/services/collab-guard.js';
import { enqueuePageWriteInvalidation } from '../../../core/services/page-write-invalidation.js';
import { getUserAccessibleSpaces } from '../../../core/services/rbac-service.js';
import {
  isVersionPlaceholderTitle,
  livePageVersion,
  readCoResidentStorage,
  utf8Sha256,
  type PageVersionSource,
} from '../../../core/services/version-snapshot.js';
import { rethrowWithoutRowContent } from '../../../core/db/sanitized-database-error.js';
import {
  PageWriteError,
  registerPageWriteIntentPreflight,
  registerPageWriteIntentReconciler,
  type PageWriteIntentPreflight,
  type PageWriteIntentReconciler,
  type PageWriteRecoveryIntent,
} from '../../../core/services/page-write-admission.js';
import { reconcileRestoreCarriers } from '../../../core/services/confluence-carrier-recovery.js';
import {
  ALL_STORAGE_DERIVATION_FEATURES,
  decodeStorageDerivationFeatures,
  encodeStorageDerivationFeatures,
  NO_STORAGE_DERIVATION_FEATURES,
  STORAGE_DERIVATION_EFFECT_KEY,
  type StorageDerivationFeatures,
} from '../../../core/services/storage-derivation.js';
import { ConfluenceStorageRefusedError } from '../../../core/services/confluence-storage-reader.js';
import { getClientForUser } from './sync-service.js';

interface PagePutState {
  pageId: number;
  confluenceId: string;
  title: string;
  bodyStorage: string;
  expectedRemoteVersion: number;
}

type PublicationKindState =
  | {
      kind: 'page.ai_apply';
      improvementId: string | null;
    }
  | {
      kind: 'page.version_restore';
      targetVersion: number;
      targetSource?: PageVersionSource;
      /** The storage-derivation features the restore was reserved with (#1953). */
      derivationFeatures: StorageDerivationFeatures;
    };

export type ConfluencePagePutPublication = PublicationKindState & {
  actorId: string;
  pageId: number;
  confluenceId: string;
  expectedRemoteVersion: number;
  expectedLocalVersion: number;
  intendedStateDigest: string;
  effect: Record<string, unknown>;
};

interface ObservedPagePut {
  confluenceId: unknown;
  title: unknown;
  bodyStorage: unknown;
  remoteVersion: unknown;
}

export interface ConfluencePagePutPublicationResult {
  pageId: number;
  title: string;
  newVersion: number;
  bodyHtml: string;
  bodyText: string;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMMON_EFFECT_KEYS = [
  'effectClass',
  'pageId',
  'confluenceId',
  'expectedRemoteVersion',
  'intendedStateDigest',
] as const;

export function confluencePagePutDigest(state: PagePutState): string {
  return createHash('sha256').update(JSON.stringify({
    pageId: state.pageId,
    confluenceId: state.confluenceId,
    title: state.title,
    bodyStorage: state.bodyStorage,
    expectedRemoteVersion: state.expectedRemoteVersion,
  })).digest('hex');
}

/**
 * The storage a version restore sends to Confluence for the historical
 * `targetHtml` (#1953). The route derives it to reserve the intent, and
 * publication derives it again, in the request and in recovery, with the
 * features the intent recorded: one function, so the two cannot drift.
 * `stored` is the live page row; its tasks keep the ids Confluence has (#1751).
 */
export function deriveVersionRestoreStorage(
  targetHtml: string,
  stored: { body_storage: string | null | undefined; body_html: string | null | undefined },
  features: StorageDerivationFeatures,
): string {
  return deriveRestoreStorageFromInputs(targetHtml, restoreDerivationInputs(stored), features);
}

/**
 * What a restore derivation takes from the live page row (#2146): the storage
 * whose task ids it keeps (#1751) and whether the row's tasks are the legacy
 * shape. A new restore pins these with its intent (`pinned-inputs`), so a
 * replay derives from them and not from whatever the row holds by then.
 */
export interface RestoreDerivationInputs {
  previousStorage: string | null | undefined;
  legacyTasks: boolean;
}

export function restoreDerivationInputs(
  stored: { body_storage: string | null | undefined; body_html: string | null | undefined },
): RestoreDerivationInputs {
  return { previousStorage: stored.body_storage, legacyTasks: hasOnlyUncarriedTasks(stored.body_html) };
}

/** The write-back of a restore from its inputs alone: `html` is the historical HTML, as saved or with recovered carriers. */
export function deriveRestoreStorageFromInputs(
  html: string,
  inputs: RestoreDerivationInputs,
  features: StorageDerivationFeatures,
): string {
  return htmlToConfluence(html, {
    previousStorage: inputs.previousStorage,
    legacyTasks: inputs.legacyTasks,
    derivationFeatures: features,
    // #2147: a historical link the live storage no longer holds cannot be verified against it.
    refuseUnverifiedLinkTargets: true,
  });
}

/**
 * The set a new restore records when it sends the version as saved (#2146):
 * every registered feature but `restore-carriers`, which is recorded only
 * when recovery changed the HTML and its evidence is pinned.
 */
export const AS_SAVED_RESTORE_DERIVATION_FEATURES: StorageDerivationFeatures = new Set(
  [...ALL_STORAGE_DERIVATION_FEATURES].filter((feature) => feature !== 'restore-carriers'),
);

/** The pinned inputs of a restore intent (`page_restore_recovery_inputs`, migration 167). */
interface RestoreRecoveryPin {
  previous_storage: string | null;
  legacy_tasks: boolean;
  evidence_storage: string | null;
  evidence_space_key: string | null;
}

/**
 * Build the durable descriptor shared by the ordinary completion and crash
 * recovery paths. Authored title/body are used only to derive the digest and
 * are deliberately absent from the persisted effect. A restore records the
 * names of the storage-derivation features its storage was derived with, and
 * no key while none is in force (#1953).
 */
export function describeConfluencePagePut(
  input: PagePutState & { actorId: string; expectedLocalVersion: number } & (
    Extract<PublicationKindState, { kind: 'page.ai_apply' }>
    | {
        kind: 'page.version_restore';
        targetVersion: number;
        targetSource: PageVersionSource;
        derivationFeatures: StorageDerivationFeatures;
      }
  ),
): ConfluencePagePutPublication {
  const intendedStateDigest = confluencePagePutDigest(input);
  const common = {
    actorId: input.actorId,
    pageId: input.pageId,
    confluenceId: input.confluenceId,
    expectedRemoteVersion: input.expectedRemoteVersion,
    expectedLocalVersion: input.expectedLocalVersion,
    intendedStateDigest,
  };
  const effectCommon = {
    effectClass: 'remote',
    pageId: input.pageId,
    confluenceId: input.confluenceId,
    expectedRemoteVersion: String(input.expectedRemoteVersion),
    expectedLocalVersion: input.expectedLocalVersion,
    intendedStateDigest,
  };
  if (input.kind === 'page.ai_apply') {
    return {
      ...common,
      kind: input.kind,
      improvementId: input.improvementId,
      effect: { ...effectCommon, improvementId: input.improvementId },
    };
  }
  const recordedFeatures = encodeStorageDerivationFeatures(input.derivationFeatures);
  return {
    ...common,
    kind: input.kind,
    targetVersion: input.targetVersion,
    targetSource: input.targetSource,
    derivationFeatures: input.derivationFeatures,
    effect: {
      ...effectCommon,
      targetVersion: input.targetVersion,
      targetSource: input.targetSource,
      ...(recordedFeatures ? { [STORAGE_DERIVATION_EFFECT_KEY]: recordedFeatures } : {}),
    },
  };
}

function publicationFromRecoveryIntent(
  intent: PageWriteRecoveryIntent,
): ConfluencePagePutPublication {
  const effect = intent.effect;
  const pageId = effect.pageId;
  const confluenceId = effect.confluenceId;
  const expectedRemoteVersionText = effect.expectedRemoteVersion;
  const intendedStateDigest = effect.intendedStateDigest;
  const expectedRemoteVersion =
    typeof expectedRemoteVersionText === 'string' && /^[1-9]\d*$/.test(expectedRemoteVersionText)
      ? Number(expectedRemoteVersionText)
      : Number.NaN;
  const hasLocalVersion = Object.hasOwn(effect, 'expectedLocalVersion');
  const expectedLocalVersion = hasLocalVersion ? effect.expectedLocalVersion : expectedRemoteVersion;
  const commonValid =
    effect.effectClass === 'remote'
    && typeof pageId === 'number' && Number.isSafeInteger(pageId) && pageId > 0
    && typeof confluenceId === 'string' && confluenceId.length > 0
    && Number.isSafeInteger(expectedRemoteVersion)
    && expectedRemoteVersion >= 1
    && expectedRemoteVersion < Number.MAX_SAFE_INTEGER
    && typeof expectedLocalVersion === 'number'
    && Number.isSafeInteger(expectedLocalVersion)
    && expectedLocalVersion >= expectedRemoteVersion
    && typeof intendedStateDigest === 'string'
    && /^[a-f0-9]{64}$/.test(intendedStateDigest)
    && intent.pageIds.length === 1
    && intent.pageIds[0] === pageId
    && intent.actorId !== null;
  if (!commonValid) {
    throw new PageWriteError(
      409,
      'intent_recovery_metadata_invalid',
      'The conditional page update intent lacks trusted recovery metadata',
    );
  }

  const common = {
    actorId: intent.actorId!,
    pageId: pageId as number,
    confluenceId: confluenceId as string,
    expectedRemoteVersion,
    expectedLocalVersion,
    intendedStateDigest: intendedStateDigest as string,
    effect,
  };
  if (
    intent.kind === 'page.ai_apply'
    && Object.keys(effect).length === COMMON_EFFECT_KEYS.length + 1 + Number(hasLocalVersion)
    && COMMON_EFFECT_KEYS.every((key) => Object.hasOwn(effect, key))
    && Object.hasOwn(effect, 'improvementId')
    && (effect.improvementId === null
      || (typeof effect.improvementId === 'string' && UUID_PATTERN.test(effect.improvementId)))
  ) {
    return { ...common, kind: intent.kind, improvementId: effect.improvementId as string | null };
  }
  const hasTargetSource = Object.hasOwn(effect, 'targetSource');
  const targetSource = effect.targetSource;
  // #1953: an intent without the record was reserved before the first
  // storage-derivation feature and is recovered with none, never with the
  // features of this release.
  const hasDerivationFeatures = Object.hasOwn(effect, STORAGE_DERIVATION_EFFECT_KEY);
  const derivation = hasDerivationFeatures
    ? decodeStorageDerivationFeatures(effect[STORAGE_DERIVATION_EFFECT_KEY])
    : { ok: true as const, features: NO_STORAGE_DERIVATION_FEATURES };
  if (
    intent.kind === 'page.version_restore'
    && typeof effect.targetVersion === 'number'
    && Object.keys(effect).length === COMMON_EFFECT_KEYS.length + 1
      + Number(hasLocalVersion) + Number(hasTargetSource) + Number(hasDerivationFeatures)
    && COMMON_EFFECT_KEYS.every((key) => Object.hasOwn(effect, key))
    && (hasTargetSource
      ? (targetSource === 'local' || targetSource === 'confluence')
      : effect.targetVersion !== expectedLocalVersion)
    && Number.isSafeInteger(effect.targetVersion)
    && effect.targetVersion > 0
    // #2146: recovered carriers are derived from pinned inputs only, so the
    // one name without the other was never recorded by a restore.
    && (derivation.ok
      ? !derivation.features.has('restore-carriers') || derivation.features.has('pinned-inputs')
      : derivation.reason === 'unknown')
  ) {
    if (!derivation.ok) {
      // Reserved by a release that registers a feature this one does not.
      // Its storage cannot be derived here; a runtime that knows the feature
      // recovers it. The preflight below raises this before the claim.
      throw new PageWriteError(
        409,
        'intent_restore_derivation_unsupported',
        'The restore intent records a storage-derivation feature this runtime does not implement',
      );
    }
    return {
      ...common, kind: intent.kind, targetVersion: effect.targetVersion,
      ...(targetSource === 'confluence' || targetSource === 'local' ? { targetSource } : {}),
      derivationFeatures: derivation.features,
    };
  }
  throw new PageWriteError(
    409,
    'intent_recovery_metadata_invalid',
    `The ${intent.kind} intent lacks its exact local publication identity`,
  );
}

/**
 * Publish one proven Confluence E+1 response into local authored state.
 *
 * Both the request path and recovery use this function, so a reconciled
 * remote success cannot settle without the same page/history/status commit as
 * an uninterrupted request. The caller's transaction owns intent settlement.
 */
export async function publishConfluencePagePut(
  dbClient: PoolClient,
  publication: ConfluencePagePutPublication,
  observed: ObservedPagePut,
  intentId: string,
): Promise<ConfluencePagePutPublicationResult> {
  const acceptedVersion = publication.expectedRemoteVersion + 1;
  if (
    typeof observed.confluenceId !== 'string'
    || observed.confluenceId !== publication.confluenceId
    || typeof observed.title !== 'string'
    || typeof observed.bodyStorage !== 'string'
    || typeof observed.remoteVersion !== 'number'
    || !Number.isSafeInteger(observed.remoteVersion)
    || observed.remoteVersion !== acceptedVersion
    || confluencePagePutDigest({
      pageId: publication.pageId,
      confluenceId: publication.confluenceId,
      title: observed.title,
      bodyStorage: observed.bodyStorage,
      expectedRemoteVersion: publication.expectedRemoteVersion,
    }) !== publication.intendedStateDigest
  ) {
    throw new PageWriteError(
      409,
      'intent_remote_observation_mismatch',
      'The accepted Confluence version does not match the durable intended page state',
    );
  }
  // Admission already holds the page lifecycle lock. Collaboration init must
  // be fenced before taking the page row lock so a recovered body write cannot
  // leave persisted editor bytes for the previous authored body.
  // #2146: the pre-restore snapshot records which storage its HTML was stored
  // with, and the collaborative document is part of that answer, so it is
  // read before the invalidation removes it.
  const coResident = publication.kind === 'page.version_restore'
    ? await readCoResidentStorage(dbClient, publication.pageId)
    : null;
  await invalidateCollabDocAfterBodyWrite(publication.pageId, dbClient);

  const pageResult = await dbClient.query<{
    version: number;
    remote_version: number | null;
    local_modified_at: Date | null;
    title: string;
    body_html: string | null;
    body_text: string | null;
    body_storage: string | null;
    source: string;
    confluence_id: string | null;
    space_key: string | null;
  }>(
    `SELECT version, remote_version, local_modified_at, title, body_html, body_text, body_storage, source, confluence_id, space_key
       FROM pages
      WHERE id = $1 AND deleted_at IS NULL
      FOR UPDATE`,
    [publication.pageId],
  );
  const page = pageResult.rows[0];
  if (
    !page
    || page.source !== 'confluence'
    || page.confluence_id !== publication.confluenceId
    || page.version !== publication.expectedLocalVersion
    || (page.remote_version ?? page.version) !== publication.expectedRemoteVersion
  ) {
    throw new PageWriteError(
      409,
      'intent_local_publication_stale',
      'The local page revision, source, or Confluence identity changed before publication',
    );
  }
  const actor = await dbClient.query(
    'SELECT 1 FROM users WHERE id = $1 AND deactivated_at IS NULL',
    [publication.actorId],
  );
  if (actor.rows.length !== 1) {
    throw new PageWriteError(
      409,
      'intent_actor_authority_unavailable',
      'The original writer is no longer active, so local publication requires operator repair',
    );
  }

  if (publication.kind === 'page.version_restore') {
    if (page.space_key) {
      const spaces = await getUserAccessibleSpaces(publication.actorId, dbClient);
      if (!spaces.includes(page.space_key)) {
        throw new PageWriteError(
          409,
          'intent_actor_authority_unavailable',
          'The original writer no longer has access to the restored page',
        );
      }
    }
    const live = livePageVersion(page);
    if (publication.targetSource === live.source && publication.targetVersion === live.versionNumber) {
      throw new PageWriteError(409, 'intent_restore_target_changed', 'The selected restore version is now current');
    }
    const targetResult = await dbClient.query<{
      title: string;
      body_html: string | null;
    }>(
      `SELECT title, body_html
         FROM page_versions
        WHERE page_id = $1 AND version_number = $2 AND ($3::text IS NULL OR source = $3)
        ORDER BY (source = 'confluence') DESC LIMIT 1`,
      [publication.pageId, publication.targetVersion, publication.targetSource ?? null],
    );
    const target = targetResult.rows[0];
    if (!target || target.body_html === null) {
      throw new PageWriteError(
        409,
        'intent_restore_target_unavailable',
        `Historical version ${publication.targetVersion} is unavailable for local publication`,
      );
    }
    // The digest covers the storage derived from the historical row and the
    // effective title, not the row itself: a row rewritten to other HTML that
    // derives the same storage is accepted here (the write-back is not
    // injective, e.g. it drops a generated figure index). The route compares
    // the row's id, title and HTML before the provider PUT. The derivation
    // uses the features the intent recorded, once (#1953).
    //
    // #2146: an intent that records `pinned-inputs` is derived from the
    // inputs pinned with it, not from the live row, and one that also
    // records `restore-carriers` recovers its carriers from the pinned
    // evidence first. An intent that records neither takes the path it
    // always took. A pin can be missing only by operator action: then an
    // as-saved restore is accepted if the live row still derives the exact
    // reserved bytes, and nothing else is. Only those two paths read the
    // live row's inputs: its task shape is a parse of the whole live body,
    // which a pinned replay must not pay for under the page lock.
    const features = publication.derivationFeatures;
    const recovers = features.has('restore-carriers');
    let pinnedInputs: RestoreDerivationInputs | null = null;
    let targetHtml = target.body_html;
    let unreproducible: 'intent_restore_target_changed' | 'intent_restore_evidence_unavailable' = 'intent_restore_target_changed';
    if (features.has('pinned-inputs')) {
      const pinned = await dbClient.query<RestoreRecoveryPin>(
        `SELECT previous_storage, legacy_tasks, evidence_storage, evidence_space_key
           FROM page_restore_recovery_inputs WHERE intent_id = $1`,
        [intentId],
      );
      const pin = pinned.rows[0];
      if (!pin) {
        if (recovers) throw restoreEvidenceUnavailable();
        unreproducible = 'intent_restore_evidence_unavailable';
      } else {
        pinnedInputs = { previousStorage: pin.previous_storage, legacyTasks: pin.legacy_tasks };
        if (recovers) {
          if (pin.evidence_storage === null) throw restoreEvidenceUnavailable();
          targetHtml = reconcileRestoreCarriers({
            targetHtml,
            evidenceStorage: pin.evidence_storage,
            confluenceId: publication.confluenceId,
            spaceKey: pin.evidence_space_key,
            features,
          }).html;
        }
      }
    }
    const inputs = pinnedInputs ?? restoreDerivationInputs(page);
    const notReproduced = (): PageWriteError => (unreproducible === 'intent_restore_evidence_unavailable'
      ? restoreEvidenceUnavailable()
      : new PageWriteError(
        409,
        'intent_restore_target_changed',
        `Historical version ${publication.targetVersion} no longer matches the durable restore intent`,
      ));
    let targetStorage: string;
    try {
      targetStorage = deriveRestoreStorageFromInputs(targetHtml, inputs, features);
    } catch (error) {
      // #1955: the route derived this storage to reserve the intent, so a
      // derivation that is refused now is one whose inputs changed since.
      // Only the write-back's own typed refusal is read that way; any other
      // error propagates, and nothing is derived again under another set.
      if (!(error instanceof ConfluenceStorageRefusedError)) throw error;
      throw notReproduced();
    }
    const targetDigest = confluencePagePutDigest({
      pageId: publication.pageId,
      confluenceId: publication.confluenceId,
      title: isVersionPlaceholderTitle(target.title, publication.targetVersion) ? page.title : target.title,
      bodyStorage: targetStorage,
      expectedRemoteVersion: publication.expectedRemoteVersion,
    });
    if (targetDigest !== publication.intendedStateDigest) throw notReproduced();

    const snapshotSource = live.source;
    // Only for the HTML the digest stood beside, and only in the Confluence namespace.
    const snapshotStorageDigest = snapshotSource === 'confluence' && coResident !== null
      && page.body_html !== null && utf8Sha256(page.body_html) === coResident.htmlSha256
      ? coResident.storageSha256
      : null;
    const inserted = await dbClient.query(
      `INSERT INTO page_versions
         (page_id, source, version_number, title, body_html, body_text, synced_at, source_storage_sha256)
       VALUES ($1, $6, $2, $3, $4, $5, NOW(), $7)
       ON CONFLICT (page_id, source, version_number) DO NOTHING
       RETURNING id`,
      [publication.pageId, page.version, page.title, page.body_html, page.body_text, snapshotSource, snapshotStorageDigest],
    ).catch(rethrowWithoutRowContent);
    if (inserted.rowCount !== 1) {
      // Backfill can reserve the live version number with a placeholder.
      // Lock the history row before checking its title so a concurrent body
      // fill or snapshot write cannot change which row we are completing.
      const existing = await dbClient.query<{ title: string }>(
        `SELECT title FROM page_versions WHERE page_id = $1 AND source = $3 AND version_number = $2 FOR UPDATE`,
        [publication.pageId, page.version, snapshotSource],
      );
      const existingTitle = existing.rows[0]?.title;
      const hasPlaceholderTitle = snapshotSource === 'confluence'
        && existingTitle !== undefined && isVersionPlaceholderTitle(existingTitle, page.version);
      const completed = await dbClient.query(
        `UPDATE page_versions
            SET title = $3,
                -- #2146: only the body this statement fills gains a digest.
                source_storage_sha256 = CASE WHEN body_html IS NULL THEN $8 ELSE source_storage_sha256 END,
                body_html = COALESCE(body_html, $4),
                body_text = COALESCE(body_text, $5),
                synced_at = COALESCE(synced_at, NOW())
          WHERE page_id = $1
            AND source = $7
            AND version_number = $2
            AND (title = $3 OR ($6::boolean AND body_html IS NULL))
            AND (body_html IS NULL OR body_html = $4)
            AND (body_text IS NULL OR body_text = $5)
        RETURNING id`,
        [
          publication.pageId, page.version, page.title, page.body_html, page.body_text, hasPlaceholderTitle,
          snapshotSource, snapshotStorageDigest,
        ],
      ).catch(rethrowWithoutRowContent);
      if (completed.rowCount !== 1) {
        throw new PageWriteError(
          409,
          'intent_restore_history_unavailable',
          'The pre-restore local version cannot be recorded without overwriting unrelated history',
        );
      }
    }
  } else if (publication.improvementId !== null) {
    const improvement = await dbClient.query<{
      user_id: string;
      page_id: number;
      status: string;
    }>(
      `SELECT user_id, page_id, status
         FROM llm_improvements
        WHERE id = $1
        FOR UPDATE`,
      [publication.improvementId],
    );
    const linked = improvement.rows[0];
    if (
      !linked
      || linked.user_id !== publication.actorId
      || linked.page_id !== publication.pageId
      || !['streaming', 'completed'].includes(linked.status)
    ) {
      throw new PageWriteError(
        409,
        'intent_ai_improvement_unavailable',
        'The exact AI improvement linked to this write is unavailable or no longer applicable',
      );
    }
  }

  let bodyHtml: string;
  let bodyText: string;
  try {
    bodyHtml = (await materializeDrawioPreviews(
      confluenceToHtml(observed.bodyStorage, publication.confluenceId, page.space_key ?? ''),
      publication.confluenceId,
    )).html;
    bodyText = htmlToText(bodyHtml, SILENT_PARSER_CONSOLE);
  } catch {
    throw new PageWriteError(
      409,
      'intent_local_conversion_failed',
      'The proven Confluence page could not be converted for local publication',
    );
  }

  const updated = await dbClient.query<{ version: number }>(
    `UPDATE pages SET
       title = $2, body_storage = $3, body_html = $4, body_text = $5,
       version = GREATEST(version + 1, $6), remote_version = $6, last_modified_at = NOW(), last_synced = NOW(),
       embedding_dirty = TRUE,
       image_analysis_dirty = CASE
         WHEN body_html IS DISTINCT FROM $4 THEN TRUE
         ELSE image_analysis_dirty
       END,
       embedding_status = 'not_embedded', embedded_at = NULL,
       local_modified_at = NULL, local_modified_by = NULL
     WHERE id = $1
       AND version = $7
       AND source = 'confluence'
       AND confluence_id = $8
     RETURNING version`,
    [
      publication.pageId,
      observed.title,
      observed.bodyStorage,
      bodyHtml,
      bodyText,
      acceptedVersion,
      publication.expectedLocalVersion,
      publication.confluenceId,
    ],
  );
  if (updated.rowCount !== 1) {
    throw new PageWriteError(
      409,
      'intent_local_publication_stale',
      'The local page changed before the proven Confluence state could be published',
    );
  }

  if (publication.kind === 'page.ai_apply' && publication.improvementId !== null) {
    const marked = await dbClient.query(
      `UPDATE llm_improvements
          SET status = 'applied'
        WHERE id = $1
          AND user_id = $2
          AND page_id = $3
          AND status IN ('streaming', 'completed')`,
      [publication.improvementId, publication.actorId, publication.pageId],
    );
    if (marked.rowCount !== 1) {
      throw new PageWriteError(
        409,
        'intent_ai_improvement_unavailable',
        'The exact AI improvement could not be marked applied atomically',
      );
    }
  }
  await enqueuePageWriteInvalidation(dbClient, intentId);

  return {
    pageId: publication.pageId,
    title: observed.title,
    newVersion: updated.rows[0]!.version,
    bodyHtml,
    bodyText,
  };
}

function restoreEvidenceUnavailable(): PageWriteError {
  return new PageWriteError(
    409,
    'intent_restore_evidence_unavailable',
    'The inputs pinned for this restore are unavailable, so the storage it reserved cannot be reproduced',
  );
}

/**
 * Refuse a restore whose recorded storage-derivation features this runtime
 * does not register before recovery takes ownership of it (#1953): the intent
 * keeps its fenced owner, so a runtime of the reserving release can still
 * claim and settle it. This is the parse the reconciler repeats after the
 * claim, and only this refusal is raised here; every other one keeps its
 * place after the claim.
 */
const refuseUnsupportedRestoreDerivation: PageWriteIntentPreflight = (intent) => {
  try {
    publicationFromRecoveryIntent(intent);
  } catch (error) {
    if (error instanceof PageWriteError && error.reason === 'intent_restore_derivation_unsupported') throw error;
  }
};

const reconcilePagePut: PageWriteIntentReconciler = async (dbClient, intent) => {
  const publication = publicationFromRecoveryIntent(intent);
  const actorClient = await getClientForUser(publication.actorId, dbClient);
  if (!actorClient) {
    throw new PageWriteError(409, 'intent_actor_credentials_unavailable', 'The original writer credentials are unavailable for reconciliation');
  }
  // #2146: the observations of a restore read the storage it sent, which can hold what it
  // recovered from the evidence; their answers are reported by status and class only.
  const confluence = publication.kind === 'page.version_restore' ? actorClient.withResponseTextWithheld() : actorClient;
  // #2146: a restore that recovered carriers read its evidence from one
  // destination. Before anything is observed, the writer's connection must
  // still lead there; otherwise another server's page would be compared with
  // this intent and could settle it either way.
  if (publication.kind === 'page.version_restore' && publication.derivationFeatures.has('restore-carriers')) {
    const pinned = await dbClient.query<{ evidence_destination_sha256: string | null }>(
      'SELECT evidence_destination_sha256 FROM page_restore_recovery_inputs WHERE intent_id = $1',
      [intent.id],
    );
    const destination = pinned.rows[0]?.evidence_destination_sha256 ?? null;
    if (destination === null) throw restoreEvidenceUnavailable();
    if (confluence.destinationId !== destination) {
      throw new PageWriteError(
        409,
        'intent_restore_destination_changed',
        'The Confluence connection of the original writer no longer leads to the destination this restore was read from',
      );
    }
  }

  const current = await confluence.getPage(publication.confluenceId);
  const currentVersion = current.version?.number;
  if (
    typeof currentVersion !== 'number'
    || !Number.isSafeInteger(currentVersion)
    || currentVersion <= publication.expectedRemoteVersion
  ) {
    throw new PageWriteError(409, 'intent_remote_outcome_unknown', 'The conditional update may still land; the intent must remain pending');
  }

  const acceptedVersion = publication.expectedRemoteVersion + 1;
  const observed = currentVersion === acceptedVersion
    ? current
    : await confluence.getHistoricalPage(publication.confluenceId, acceptedVersion);
  const observedStorage = observed.body?.storage?.value;
  if (
    typeof observed.id !== 'string'
    || observed.id !== publication.confluenceId
    || observed.version?.number !== acceptedVersion
    || typeof observedStorage !== 'string'
    || typeof observed.title !== 'string'
  ) {
    throw new PageWriteError(409, 'intent_remote_observation_incomplete', 'The exact accepted page version could not be read');
  }
  const observedStateDigest = confluencePagePutDigest({
    pageId: publication.pageId,
    confluenceId: publication.confluenceId,
    title: observed.title,
    bodyStorage: observedStorage,
    expectedRemoteVersion: publication.expectedRemoteVersion,
  });
  const matches = observedStateDigest === publication.intendedStateDigest;
  if (matches) {
    await publishConfluencePagePut(dbClient, publication, {
      confluenceId: observed.id,
      title: observed.title,
      bodyStorage: observedStorage,
      remoteVersion: acceptedVersion,
    }, intent.id);
  }

  return {
    outcome: matches ? 'applied' as const : 'not_applied' as const,
    proof: {
      kind: 'remote_conditional_effect_converged' as const,
      observedAt: new Date().toISOString(),
      reference: `confluence-page:${publication.confluenceId}:version:${acceptedVersion}`,
      details: {
        recoveryAttempted: true as const,
        conditionalExpectedVersion: String(publication.expectedRemoteVersion),
        observedRemoteVersion: String(acceptedVersion),
        providerResult: matches && currentVersion === acceptedVersion
          ? 'applied' as const
          : 'historical_version_observed' as const,
        intendedStateDigest: publication.intendedStateDigest,
        observedStateDigest,
      },
    },
    result: {
      outcome: matches ? 'reconciled' : 'aborted',
      pageId: publication.pageId,
      confluenceId: publication.confluenceId,
      observedVersion: acceptedVersion,
    },
  };
};

let registered = false;

export function registerConfluencePagePutIntentReconcilers(): void {
  if (registered) return;
  registerPageWriteIntentReconciler('page.ai_apply', reconcilePagePut);
  registerPageWriteIntentReconciler('page.version_restore', reconcilePagePut);
  registerPageWriteIntentPreflight('page.version_restore', refuseUnsupportedRestoreDerivation);
  registered = true;
}
