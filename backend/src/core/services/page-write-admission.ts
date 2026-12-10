import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { RedisClientType } from 'redis';
import { CONFLUENCE_BINDING_LOCK_KEY, PAGE_HIERARCHY_LOCK_ID, PAGE_LIFECYCLE_LOCK_KEY } from '../db/advisory-locks.js';
import { getPool, query } from '../db/postgres.js';
import { withoutRowContent } from '../db/sanitized-database-error.js';
import { logger } from '../utils/logger.js';
import { vitestIntOr } from '../utils/safe-int.js';
import { flushPageWriteInvalidations, withPagePublicationTransaction } from './page-write-invalidation.js';
import { getRedisClient } from './redis-cache.js';
import { PAGE_WRITER_ENFORCEMENT_VERSION } from './page-baseline-governance.js';
import { AI_POLICY_ENFORCEMENT_VERSION } from './ai-policy-runtime-guard.js';
import { lockDerivedAiPurgeGuard, PURGE_VECTOR_TABLES_LOCK } from './ai-policy-purge-guard.js';
import {
  capturePageWriterDeploymentIdentity,
  verifyLocalPageWriterTermination,
} from './page-writer-process-identity.js';

const MAX_PAGE_ID = 2_147_483_647;
export const MAX_EFFECT_BYTES = 32 * 1024;
const RECOVERY_HISTORY_MAX_ATTEMPTS = 32;
const RECOVERY_HISTORY_MAX_BYTES = 64 * 1024;
const KIND_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,99}$/;
type IntentEffectClass = 'local' | 'remote';
export type IntentRecoveryMode = 'local_verified' | 'remote_conditional' | 'remote_terminal_only';

type IntentPolicy = {
  effectClass: IntentEffectClass;
  recoveryMode: IntentRecoveryMode;
  targetMode?: 'hierarchy_reference';
  recoveryHierarchy?: 'exclusive';
};

/**
 * Security boundary: an intent kind fixes whether it mutates local or remote
 * state and which recovery claim is possible. Callers cannot relabel an
 * unversioned provider mutation as local or conditionally replayable.
 */
const INTENT_POLICIES = {
  'attachment.local.put': { effectClass: 'local', recoveryMode: 'local_verified' },
  'baseline.prepare': { effectClass: 'local', recoveryMode: 'local_verified' },
  'icon.image.delete': { effectClass: 'local', recoveryMode: 'local_verified' },
  'icon.image.put': { effectClass: 'local', recoveryMode: 'local_verified' },
  'icon.metadata.patch': { effectClass: 'local', recoveryMode: 'local_verified' },
  'import.notion.overwrite': { effectClass: 'local', recoveryMode: 'local_verified', recoveryHierarchy: 'exclusive' },
  'import.notion.placeholder.delete': { effectClass: 'local', recoveryMode: 'local_verified', recoveryHierarchy: 'exclusive' },
  'import.notion.publish': { effectClass: 'local', recoveryMode: 'local_verified', recoveryHierarchy: 'exclusive' },
  'import.notion.reparent': { effectClass: 'local', recoveryMode: 'local_verified', recoveryHierarchy: 'exclusive' },
  'pages.bulk.delete.local': { effectClass: 'local', recoveryMode: 'local_verified' },
  'pages.delete.local': { effectClass: 'local', recoveryMode: 'local_verified' },
  'pages.delete.standalone': { effectClass: 'local', recoveryMode: 'local_verified' },
  'pages.image.upload': { effectClass: 'local', recoveryMode: 'local_verified' },
  'pages.image.import.store': { effectClass: 'local', recoveryMode: 'local_verified' },
  'attachment.confluence.put': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
  'page.labels': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
  'page.relocate': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
  'pages.bulk.delete.remote': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
  'pages.bulk.replace_tags': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
  'pages.bulk.tags': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
  'pages.create.confluence': {
    effectClass: 'remote',
    recoveryMode: 'remote_terminal_only',
    targetMode: 'hierarchy_reference',
  },
  'pages.create.labels': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
  'pages.delete.confluence': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
  'pages.draft.publish.confluence': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
  'pages.update.confluence': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
  'page.ai_apply': { effectClass: 'remote', recoveryMode: 'remote_conditional' },
  'page.version_restore': { effectClass: 'remote', recoveryMode: 'remote_conditional' },
  'collab.commit.confluence': { effectClass: 'remote', recoveryMode: 'remote_conditional' },
  'collab.commit.confluence.media': { effectClass: 'remote', recoveryMode: 'remote_terminal_only' },
} as const satisfies Record<string, IntentPolicy>;

export type IntentKind = keyof typeof INTENT_POLICIES;

/** The intents `commitConfluencePage` reserves for exactly one page: that page's own collaborative Save (#1763). */
const COLLAB_COMMIT_INTENT_KINDS = ['collab.commit.confluence', 'collab.commit.confluence.media'] satisfies IntentKind[];

/**
 * How a collaboration-room step treats its page's own pending collaborative
 * Save (#1763). `proceed`: the step writes no protected page row (frame and
 * peer-update apply, owner and state reads, a room admission, a BYTEA seed),
 * so the Save does not fence it. `defer`: the step writes protected rows (the
 * room persist), so it stays fenced but refuses with `collab_commit_pending`
 * to be retried once the Save settles. Every other pending intent still
 * refuses with `page_write_busy`.
 */
export type OwnCollabCommit = 'proceed' | 'defer';

/**
 * The ONE intent shape with an empty target set (#280, migration 137): a
 * Confluence page created at the space root. It reserves no page row, so
 * its shape is pinned by the kind, a `null` parent, and the trusted initial
 * policy/labels it will write in the same transaction as the cache row.
 * Mirrors `page_write_intents_effect_policy_check`'s root branch.
 */
export function isRootCreateEffect(effect: Record<string, unknown>): boolean {
  return effect.parentPageId === null;
}

/** The durable root-create row: the only pending intent with no target page. */
function isRootCreateIntent(row: { kind: string; page_ids: readonly number[]; effect: Record<string, unknown> }): boolean {
  return row.kind === 'pages.create.confluence' && row.page_ids.length === 0 && isRootCreateEffect(row.effect);
}

function policyForIntent(kind: string, effect: Record<string, unknown>): IntentPolicy {
  if (!KIND_PATTERN.test(kind)) {
    throw new PageWriteError(400, 'invalid_intent_kind', 'Intent kind must be a stable namespaced identifier');
  }
  const policy = INTENT_POLICIES[kind as IntentKind] as IntentPolicy | undefined;
  if (!policy) {
    throw new PageWriteError(
      400,
      'unclassified_intent_kind',
      'The write intent kind has no closed effect and recovery policy',
    );
  }
  if (effect.effectClass !== policy.effectClass) {
    throw new PageWriteError(
      400,
      'intent_effect_class_mismatch',
      `Intent kind ${kind} requires effectClass ${policy.effectClass}`,
    );
  }
  if (policy.targetMode === 'hierarchy_reference' && (
    (isRootCreateEffect(effect)
      ? !(
          effect.parentConfluenceId === null &&
          (effect.initialPolicy === 'all' || effect.initialPolicy === 'local_only' || effect.initialPolicy === 'none') &&
          Array.isArray(effect.initialLabels) &&
          effect.initialLabels.length <= 50 &&
          effect.initialLabels.every((l) => typeof l === 'string')
        )
      : (
          typeof effect.parentPageId !== 'number' ||
          !Number.isSafeInteger(effect.parentPageId) ||
          effect.parentPageId <= 0
        )) ||
    (effect.parentConfluenceId !== null &&
      (typeof effect.parentConfluenceId !== 'string' || effect.parentConfluenceId.length === 0)) ||
    typeof effect.spaceKey !== 'string' ||
    effect.spaceKey.length === 0 ||
    typeof effect.titleSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(effect.titleSha256) ||
    typeof effect.storageSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(effect.storageSha256)
  )) {
    throw new PageWriteError(
      400,
      'invalid_hierarchy_reference_effect',
      'A child-creation intent must identify its parent and the intended upstream content',
    );
  }
  if (policy.recoveryMode === 'remote_conditional') {
    const parsedExpectedVersion = parseNonnegativeVersion(effect.expectedRemoteVersion);
    const digest = effect.intendedStateDigest;
    if (
      typeof effect.pageId !== 'number' ||
      !Number.isSafeInteger(effect.pageId) ||
      effect.pageId <= 0 ||
      typeof effect.confluenceId !== 'string' ||
      effect.confluenceId.length === 0 ||
      parsedExpectedVersion === null ||
      parsedExpectedVersion <= 0n ||
      typeof digest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(digest)
    ) {
      throw new PageWriteError(
        400,
        'invalid_conditional_effect',
        'Conditional remote intent metadata must durably identify the page, expected version, and intended digest',
      );
    }
  }
  return policy;
}


export class PageWriteError extends Error {
  readonly statusCode: number;
  readonly reason: string;

  constructor(statusCode: number, reason: string, message: string) {
    super(message);
    this.name = 'PageWriteError';
    this.statusCode = statusCode;
    this.reason = reason;
  }
}

/**
 * Quiescence waits this long for a full drain before it classifies what still
 * blocks it (#1934). The same order as a room's 30 s release-retry cap.
 */
export const PAGE_WRITER_QUIESCE_OWN_COMMIT_WAIT_MS = vitestIntOr('PAGE_WRITER_QUIESCE_OWN_COMMIT_WAIT_MS', 30_000);
/** End-to-end deadline of one classification: checkout, BEGIN, administrator lock, read and cleanup. */
export const PAGE_WRITER_QUIESCE_CLASSIFY_BUDGET_MS = vitestIntOr('PAGE_WRITER_QUIESCE_CLASSIFY_BUDGET_MS', 10_000);
/** From the bound on, durable state is re-read at least this often without a local change. */
export const PAGE_WRITER_QUIESCE_RECLASSIFY_MS = vitestIntOr('PAGE_WRITER_QUIESCE_RECLASSIFY_MS', 5_000);
export const RUNTIME_QUIESCE_BLOCKED_REASON = 'runtime_quiesce_blocked_by_collab_commit';
export const RUNTIME_QUIESCE_CLASSIFICATION_UNAVAILABLE_REASON = 'runtime_quiesce_classification_unavailable';

export type QuiesceBlockingIntent = { intentId: string; kind: string; pageIds: number[] };

/**
 * Quiescence cannot finish because every remaining blocker is a room admission
 * of this runtime held by its page's own unknown-outcome collaborative commit
 * (#1934). The gate stays closed; nothing was released, fenced or acknowledged.
 */
export class RuntimeQuiesceBlockedError extends PageWriteError {
  readonly blockingIntents: readonly QuiesceBlockingIntent[];

  constructor(blockingIntents: readonly QuiesceBlockingIntent[]) {
    super(
      409,
      RUNTIME_QUIESCE_BLOCKED_REASON,
      'This runtime cannot acknowledge quiescence while a collaborative room is held by its own '
        + 'collaborative Save whose outcome is unknown. Terminate the process and fence it with '
        + 'verified_local_termination, then reconcile the named intents.',
    );
    this.blockingIntents = blockingIntents;
  }
}

export const CONFLUENCE_CONTENT_PUBLICATION_KINDS = [
  'pages.update.confluence',
  'pages.draft.publish.confluence',
  'page.version_restore',
  'page.ai_apply',
  'collab.commit.confluence',
  'collab.commit.confluence.media',
] as const;

const confluenceContentPublicationKinds: ReadonlySet<string> = new Set(CONFLUENCE_CONTENT_PUBLICATION_KINDS);
export const SYNC_CONFLICT_PENDING_CODE = 'sync_conflict_pending';

/** Refuse provider publication while a manual-review conflict is unresolved. */
export async function assertNoPendingSyncConflict(pageIds: readonly number[], client?: PoolClient): Promise<void> {
  const read: typeof query = client ? client.query.bind(client) : query;
  const pending = await read(
    'SELECT 1 FROM pages WHERE id = ANY($1::int[]) AND conflict_pending IS TRUE LIMIT 1', [pageIds],
  );
  if (pending.rows.length > 0) {
    throw new PageWriteError(409, SYNC_CONFLICT_PENDING_CODE,
      'Resolve the pending Confluence sync conflict before publishing. Your local edits are still available.');
  }
}

/** A room persist refused only because its page's own collaborative Save has not settled (#1763). */
export function isCollabCommitPending(error: unknown): boolean {
  return error instanceof PageWriteError && error.reason === 'collab_commit_pending';
}

export type PageRevision = {
  contentRevision: string;
  lifecycleRevision: string;
};

export type PageWriteIntent = {
  id: string;
  runtimeId: string;
  pageIds: number[];
  revisions: Record<number, PageRevision>;
};

export type PageRuntimeAdmissionPurpose = 'collab_room' | 'collab_request';

export type PageRuntimeAdmission = {
  id: string;
  runtimeId: string;
  pageId: number;
  lifecycleRevision: string;
  purpose: PageRuntimeAdmissionPurpose;
};

export type RuntimeQuiescenceAcknowledgment = {
  runtimeId: string;
  acknowledgmentId: string;
  deploymentIdentity: {
    host: string;
    pid: number;
    startedAt: string;
  };
};

export type PageWriteRecoveryAuthorization = {
  actorId: string;
  reason: string;
  ipAddress?: string;
  userAgent?: string;
};

export type PageWriteReconciliationProof =
  | {
      kind: 'generated_labels_compensated';
      observedAt: string;
      reference: string;
      details: { compensationIntentId: string };
    }
  | {
      kind: 'local_bytes_verified';
      observedAt: string;
      reference: string;
      details: {
        syscallSettled: true;
        intendedStateDigest: string;
        observedStateDigest: string;
        intendedSize: number;
        observedSize: number;
      };
    }
  | {
      kind: 'local_effect_absence_verified';
      observedAt: string;
      reference: string;
      details: {
        syscallSettled: true;
        observedAbsent: true;
      };
    }
  | {
      kind: 'local_intended_absence_verified';
      observedAt: string;
      reference: string;
      details: {
        syscallSettled: true;
        observedAbsent: true;
        intendedIdentity: string;
      };
    }
  | {
      kind: 'remote_conditional_effect_converged';
      observedAt: string;
      reference: string;
      details: {
        recoveryAttempted: true;
        conditionalExpectedVersion: string;
        observedRemoteVersion: string;
        providerResult: 'applied' | 'historical_version_observed';
        intendedStateDigest: string;
        observedStateDigest: string;
      };
    }
  | {
      kind: 'remote_effect_not_started';
      observedAt: string;
      reference: string;
      details: {
        syscallSettled: true;
        remoteEffectStarted: false;
        observedAbsent: true;
      };
    }
  | {
      kind: 'remote_terminal_effect_verified';
      observedAt: string;
      reference: string;
      details: {
        remoteEffectsCompleted: true;
        terminalEvidence: string;
      };
    };

export type PageWriteRecoveryIntent = PageWriteIntent & {
  kind: string;
  actorId: string | null;
  effect: Record<string, unknown>;
  createdAt: string;
  recoveryMode: IntentRecoveryMode;
  deletedPageIds: number[];
  effectStartedAt: string | null;
  effectFinishedAt: string | null;
  remoteEffectStartedAt: string | null;
  remoteEffectsCompletedAt: string | null;
  recoveryStartedAt: string | null;
  remoteTerminalResult: Record<string, unknown> | null;
  cacheInvalidationPending: boolean;
  recoveryHistory: Record<string, unknown>[];
};

export type PageWriteIntentReconciler = (
  client: PoolClient,
  intent: PageWriteRecoveryIntent,
  binding?: ConfluenceBinding,
) => Promise<
  | {
      outcome: 'applied' | 'not_applied';
      proof: PageWriteReconciliationProof;
      result: unknown;
      /**
       * A side effect that must only become visible once the recovery
       * transaction has COMMITTED (e.g. the collaborative-room tombstone of a
       * recovered delete: 4404 is permanent). Awaited exactly once by
       * `reconcilePageWriteIntent` after the settlement is durable; never
       * invoked when the transaction rolls back or the settlement is refused.
       * It cannot undo the settlement, so its failure is logged, not rethrown.
       */
      afterCommit?: () => void | Promise<void>;
    }
  | {
      outcome: 'repair_required';
      observedState: 'staged_only' | 'partially_applied';
    }
>;

export type PageWriteIntentRepairer = (intent: PageWriteRecoveryIntent) => Promise<void>;

/**
 * A refusal that must come before recovery takes ownership of an intent
 * (#1953): this runtime cannot verify what the intent recorded, another one
 * can. `reconcilePageWriteIntent` runs it in the claim transaction on the
 * locked durable row, after the original runtime's fence, the page state and
 * the acting administrator were checked and before the claim is written. A
 * throw leaves the owner, `recovery_started_at` and the recovery history as
 * they were, so the other runtime still finds the intent with its fenced
 * owner. It reads the intent only: every other refusal is the reconciler's,
 * after the claim.
 */
export type PageWriteIntentPreflight = (intent: PageWriteRecoveryIntent) => void;

const intentReconcilers = new Map<IntentKind, PageWriteIntentReconciler>();
const intentRepairers = new Map<IntentKind, PageWriteIntentRepairer>();
const intentPreflights = new Map<IntentKind, PageWriteIntentPreflight>();
/** Kinds whose verifier can purge derived AI state; their settlement takes the guard first (#2153). */
const purgingIntentReconcilers = new Set<IntentKind>();
let generatedLabelCompensator: PageWriteIntentRepairer | undefined;
let canonicalLabelRepairer: PageWriteIntentRepairer | undefined;
let committedPolicyLabelDispatcher: PageWriteIntentRepairer | undefined;

export function registerCommittedPolicyLabelDispatcher(dispatcher: PageWriteIntentRepairer): void {
  if (committedPolicyLabelDispatcher) throw new PageWriteError(409, 'reconciler_already_registered', 'Policy label dispatcher is already registered');
  committedPolicyLabelDispatcher = dispatcher;
}

/** Trusted canonical-only recovery; never a general remote replay capability. */
export function registerCanonicalLabelRepairer(repairer: PageWriteIntentRepairer): void {
  if (canonicalLabelRepairer) throw new PageWriteError(409, 'reconciler_already_registered', 'Canonical label repair is already registered');
  canonicalLabelRepairer = repairer;
}

function isOrdinaryAcknowledgedLabelIntent(row: IntentRow): boolean {
  return ['page.labels', 'pages.bulk.tags', 'pages.bulk.replace_tags', 'pages.create.labels'].includes(row.kind)
    && row.recovery_mode === 'remote_terminal_only' && row.effect.effectClass === 'remote'
    && !Object.hasOwn(row.effect, 'autoTagStage') && row.page_ids.length === 1
    && row.actor_id !== null && row.remote_effect_started_at !== null
    && row.remote_effects_completed_at !== null;
}

/** Only the trusted generated-label reconciler may install this capability. */
export function registerGeneratedLabelCompensator(repairer: PageWriteIntentRepairer): void {
  if (generatedLabelCompensator) throw new PageWriteError(409, 'reconciler_already_registered', 'Generated label compensation is already registered');
  generatedLabelCompensator = repairer;
}

function isGeneratedLabelIntent(row: IntentRow): boolean {
  const stage = row.effect.autoTagStage as Record<string, unknown> | undefined;
  return row.kind === 'page.labels' && row.recovery_mode === 'remote_terminal_only'
    && row.effect.effectClass === 'remote' && row.page_ids.length === 1
    && row.effect.pageId === row.page_ids[0] && typeof row.effect.confluenceId === 'string'
    && row.actor_id !== null && !!stage && stage.usecase === 'auto_tag' && stage.userId === row.actor_id
    && typeof stage.model === 'string' && stage.model.length > 0;
}

function isAcknowledgedGeneratedLabelIntent(row: IntentRow): boolean {
  return isGeneratedLabelIntent(row)
    && row.remote_effect_started_at !== null && row.remote_effects_completed_at !== null;
}

/**
 * Register trusted server code for one closed intent kind. HTTP handlers must
 * never translate request bodies into proof objects or verifier callbacks.
 * `mayPurgeDerivedAiState` declares that the verifier can reach the AI-policy
 * primitive and so purge (#2153): its settlement transaction then takes the
 * `page_embeddings` guard first. Other kinds keep their transaction unchanged.
 */
export function registerPageWriteIntentReconciler(
  kind: IntentKind,
  reconciler: PageWriteIntentReconciler,
  repairer?: PageWriteIntentRepairer,
  options: { mayPurgeDerivedAiState?: boolean } = {},
): void {
  const policy = INTENT_POLICIES[kind];
  if (repairer && policy.recoveryMode !== 'local_verified') {
    throw new PageWriteError(400, 'intent_repair_not_local', 'Only local verified intents may register a repairer');
  }
  if (intentReconcilers.has(kind)) {
    throw new PageWriteError(409, 'reconciler_already_registered', `A reconciler is already registered for ${kind}`);
  }
  intentReconcilers.set(kind, reconciler);
  if (repairer) intentRepairers.set(kind, repairer);
  if (options.mayPurgeDerivedAiState) purgingIntentReconcilers.add(kind);
}

/** Register the {@link PageWriteIntentPreflight} of one closed intent kind. */
export function registerPageWriteIntentPreflight(kind: IntentKind, preflight: PageWriteIntentPreflight): void {
  if (intentPreflights.has(kind)) {
    throw new PageWriteError(409, 'reconciler_already_registered', `A preflight is already registered for ${kind}`);
  }
  intentPreflights.set(kind, preflight);
}

export type PageWriteRecoveryState = {
  intents: PageWriteRecoveryIntent[];
  admissions: Array<{
    id: string;
    runtimeId: string;
    pageId: number;
    actorId: string | null;
    lifecycleRevision: string;
    admittedAt: string;
  }>;
  runtimes: Array<{
    runtimeId: string;
    deploymentIdentity: Record<string, unknown>;
    startedAt: string;
    quiescedAt: string | null;
    upgradeRetiredAt: string | null;
    acknowledgmentId: string | null;
    fencedAt: string | null;
    fenceReason: string | null;
  }>;
  truncated: {
    intents: boolean;
    admissions: boolean;
    runtimes: boolean;
  };
};

type PageStateRow = {
  id: number;
  content_revision: string;
  lifecycle_revision: string;
  baseline_id: string | null;
};

type IntentRow = {
  id: string;
  runtime_id: string;
  kind: string;
  actor_id: string | null;
  page_ids: number[];
  revisions: Record<string, PageRevision>;
  deleted_page_ids: number[];
  recovery_mode: IntentRecoveryMode;
  effect: Record<string, unknown>;
  effect_started_at: Date | null;
  effect_finished_at: Date | null;
  remote_effect_started_at: Date | null;
  remote_effects_completed_at: Date | null;
  remote_terminal_result: Record<string, unknown> | null;
  recovery_started_at: Date | null;
  cache_invalidation_pending: boolean;
  recovery_history: Record<string, unknown>[];
  status: string;
  created_at: Date;
};

type AdmissionRow = {
  id: string;
  runtime_id: string;
  page_id: number;
  actor_id: string | null;
  lifecycle_revision: string;
  purpose: PageRuntimeAdmissionPurpose | 'legacy';
  admitted_at: Date;
  released_at: Date | null;
};

const processRuntimeId = randomUUID();
const processDeploymentIdentity = capturePageWriterDeploymentIdentity();
let processRuntimeRegistration: Promise<string> | undefined;
function publicDeploymentIdentity(identity: unknown): { host?: string; pid?: number; startedAt?: string } {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return {};
  const value = identity as Record<string, unknown>;
  return {
    ...(typeof value.host === 'string' ? { host: value.host } : {}),
    ...(typeof value.pid === 'number' ? { pid: value.pid } : {}),
    ...(typeof value.startedAt === 'string' ? { startedAt: value.startedAt } : {}),
  };
}
let processAcceptingEffects = true;
let localOperationCount = 0;
const localIntentEffects = new Map<
  string,
  'reserved' | 'reserved_uncommitted' | 'running' | 'succeeded' | 'failed'
>();
const localIntentRecoveryModes = new Map<string, IntentRecoveryMode>();
const localIntentFailedRemotePhases = new Set<string>();
const localAdmissions = new Set<string>();
const deferredRequestReleases = new Map<string, PageRuntimeAdmission>();
let deferredRequestReleaseTimer: NodeJS.Timeout | undefined;
const localRecoveries = new Map<string, 'running' | 'failed'>();
const localRecoveryAdmins = new Map<string, string>();
// Woken on every change of `localBlockerGeneration`; each waiter re-checks.
const localBlockerWaiters = new Set<() => void>();
// Incremented at every transition that can change quiescence's view of what
// blocks this runtime: operation start/finish, admission add/release and
// intent effect state changes (#1934).
let localBlockerGeneration = 0;

// Successful phases are continuations, not terminal work: only settlement
// releases their ownership. Failed effects may drain because their durable
// pending intent remains the recovery fence; no-start reservations are
// cancelled atomically with the runtime acknowledgment below.
function localRuntimeDrained(): boolean {
  if (localOperationCount !== 0 || localAdmissions.size !== 0) return false;
  for (const state of localIntentEffects.values()) {
    if (state === 'running' || state === 'succeeded') return false;
  }
  return true;
}

function localBlockersChanged(): void {
  localBlockerGeneration += 1;
  for (const wake of localBlockerWaiters) wake();
  localBlockerWaiters.clear();
}

function setLocalIntentEffect(
  intentId: string,
  state: 'reserved' | 'reserved_uncommitted' | 'running' | 'succeeded' | 'failed',
): void {
  localIntentEffects.set(intentId, state);
  localBlockersChanged();
}

function deleteLocalIntentEffect(intentId: string): void {
  if (localIntentEffects.delete(intentId)) localBlockersChanged();
}

function beginLocalOperation(allowWhileQuiescing: boolean): void {
  if (!allowWhileQuiescing && !processAcceptingEffects) {
    throw new PageWriteError(
      409,
      'runtime_quiescing',
      'This runtime has closed its admission and external-effect gate',
    );
  }
  localOperationCount += 1;
  localBlockersChanged();
}

function finishLocalOperation(): void {
  localOperationCount -= 1;
  localBlockersChanged();
}

/** Test-only: quiescence requests currently parked on a local blocker change. */
export function _pageWriterQuiescenceWaitersForTest(): number {
  return localBlockerWaiters.size;
}

/**
 * The blocking intents when every remaining local blocker is a `collab_room`
 * admission of this runtime on a page whose own collaborative commit of this
 * runtime has an unknown outcome (#1934), otherwise null. Such an intent is a
 * sufficient blocker of the room's protected flush; this does not claim it is
 * the only possible cause. The administrator is rechecked at this disclosure
 * point. One end-to-end deadline covers checkout, BEGIN, the administrator
 * lock, the read and cleanup; on expiry the lease is destroyed, not awaited,
 * and a lease that arrives later runs no SQL. An outcome observed after the
 * monotonic cutoff is discarded even when the deadline timer has not run yet.
 */
async function classifyQuiescenceBlockers(
  runtimeId: string,
  actorId: string,
): Promise<QuiesceBlockingIntent[] | null> {
  if (localOperationCount !== 0 || localAdmissions.size === 0) return null;
  for (const state of localIntentEffects.values()) {
    if (state === 'running' || state === 'succeeded') return null;
  }
  const admissionIds = [...localAdmissions];
  const unavailable = new PageWriteError(
    503,
    RUNTIME_QUIESCE_CLASSIFICATION_UNAVAILABLE_REASON,
    'The runtime could not determine what blocks its quiescence; the gate stays closed. Retry the request.',
  );
  const controller = new AbortController();
  // The backend's ES lib predates `Promise.withResolvers`.
  const expired = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(unavailable), { once: true });
  });
  const cutoff = performance.now() + PAGE_WRITER_QUIESCE_CLASSIFY_BUDGET_MS;
  const deadline = setTimeout(() => controller.abort(unavailable), PAGE_WRITER_QUIESCE_CLASSIFY_BUDGET_MS);
  const read = withPagePublicationTransaction(async (client) => {
    await assertActiveRecoveryAdmin(client, actorId);
    const rows = await client.query<{
      admission_id: string;
      intent_id: string | null;
      kind: string | null;
      page_ids: number[] | null;
    }>(
      `SELECT a.id AS admission_id, i.id AS intent_id, i.kind, i.page_ids
         FROM page_runtime_admissions a
         LEFT JOIN page_write_intents i
           ON i.runtime_id = a.runtime_id
          AND i.status = 'pending'
          AND i.kind = ANY($3::text[])
          AND i.page_ids = ARRAY[a.page_id]
          AND i.remote_effect_started_at IS NOT NULL
          AND i.remote_terminal_result IS NULL
        WHERE a.id = ANY($1::uuid[])
          AND a.runtime_id = $2
          AND a.purpose = 'collab_room'
          AND a.released_at IS NULL`,
      [admissionIds, runtimeId, COLLAB_COMMIT_INTENT_KINDS],
    );
    return rows.rows;
  }, controller.signal);
  // The race below may abandon this transaction; its late outcome is ignored.
  read.catch(() => undefined);
  let rows: Awaited<typeof read>;
  try {
    rows = await Promise.race([read, expired]);
  } catch (error) {
    if (performance.now() >= cutoff) throw unavailable;
    if (error instanceof PageWriteError && error.reason === 'recovery_admin_required') throw error;
    if (error !== unavailable) {
      logger.warn({ err: error, runtimeId }, 'page-writer quiescence: blocker classification failed');
    }
    throw unavailable;
  } finally {
    clearTimeout(deadline);
  }
  if (performance.now() >= cutoff) throw unavailable;
  const blocked = new Set<string>();
  const intents = new Map<string, QuiesceBlockingIntent>();
  for (const row of rows) {
    if (row.intent_id === null || row.kind === null || row.page_ids === null) continue;
    blocked.add(row.admission_id);
    intents.set(row.intent_id, { intentId: row.intent_id, kind: row.kind, pageIds: row.page_ids });
  }
  if (admissionIds.some((id) => !blocked.has(id))) return null;
  return [...intents.values()].sort((left, right) => left.intentId.localeCompare(right.intentId));
}

/**
 * Wait for a full drain (#1934). Until the bound only a drain ends the wait.
 * From the bound on, the remaining blockers are classified at the bound, on
 * every local blocker change and every re-classification interval; a result
 * is discarded when the generation moved while it was read. A full drain
 * always wins, also over a classification that has just completed or failed.
 * Any other set of blockers keeps today's unbounded wait.
 */
async function waitForQuiescentRuntime(runtimeId: string, actorId: string): Promise<void> {
  if (localRuntimeDrained()) return;
  let boundReached = false;
  let reclassifyDue = false;
  let classifiedGeneration: number | undefined;
  let reclassifyTimer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;
  const signal = () => {
    const pending = wake;
    if (!pending) return;
    wake = undefined;
    localBlockerWaiters.delete(pending);
    pending();
  };
  const boundTimer = setTimeout(() => {
    boundReached = true;
    signal();
  }, PAGE_WRITER_QUIESCE_OWN_COMMIT_WAIT_MS);
  try {
    while (!localRuntimeDrained()) {
      if (boundReached && (reclassifyDue || classifiedGeneration !== localBlockerGeneration)) {
        reclassifyDue = false;
        clearTimeout(reclassifyTimer);
        const generation = localBlockerGeneration;
        let blockingIntents: QuiesceBlockingIntent[] | null;
        try {
          blockingIntents = await classifyQuiescenceBlockers(runtimeId, actorId);
        } catch (error) {
          if (localRuntimeDrained()) return;
          if (generation !== localBlockerGeneration) continue;
          throw error;
        }
        if (localRuntimeDrained()) return;
        if (generation !== localBlockerGeneration) continue;
        if (blockingIntents) {
          logger.warn(
            { runtimeId, blockingIntents },
            'page-writer quiescence refused: room admissions held by their own unknown-outcome collaborative commit',
          );
          throw new RuntimeQuiesceBlockedError(blockingIntents);
        }
        classifiedGeneration = generation;
        reclassifyTimer = setTimeout(() => {
          reclassifyDue = true;
          signal();
        }, PAGE_WRITER_QUIESCE_RECLASSIFY_MS);
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
        localBlockerWaiters.add(resolve);
      });
      wake = undefined;
    }
  } finally {
    clearTimeout(boundTimer);
    clearTimeout(reclassifyTimer);
    if (wake) localBlockerWaiters.delete(wake);
  }
}

/** Tracks drain only; the caller must still acquire durable epoch and resource guards. */
export async function withPageWriterOperation<T>(operation: () => Promise<T>): Promise<T> {
  beginLocalOperation(false);
  try {
    return await operation();
  } finally {
    finishLocalOperation();
  }
}

function normalizePageIds(pageIds: readonly number[], allowEmpty = false): number[] {
  if (!allowEmpty && pageIds.length === 0) {
    throw new PageWriteError(400, 'invalid_page_ids', 'At least one page id is required');
  }
  const normalized = [...new Set(pageIds)];
  for (const pageId of normalized) {
    if (!Number.isInteger(pageId) || pageId <= 0 || pageId > MAX_PAGE_ID) {
      throw new PageWriteError(400, 'invalid_page_ids', 'Page ids must be positive 32-bit integers');
    }
  }
  return normalized.sort((a, b) => a - b);
}

function samePageIds(left: readonly number[], right: readonly number[]): boolean {
  // Both sides may be empty only for the root create intent (migration 137);
  // the durable CHECK refuses an empty set for every other kind.
  const a = normalizePageIds(left, true);
  const b = normalizePageIds(right, true);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function asIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
function parseNonnegativeVersion(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}


function cloneBoundedObject(value: Record<string, unknown>, field: string): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new PageWriteError(400, `invalid_${field}`, `${field} must be a JSON object`);
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new PageWriteError(400, `invalid_${field}`, `${field} must be JSON serializable`);
  }
  if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > MAX_EFFECT_BYTES) {
    throw new PageWriteError(400, `invalid_${field}`, `${field} exceeds the durable metadata limit`);
  }
  const parsed: unknown = JSON.parse(encoded);
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new PageWriteError(400, `invalid_${field}`, `${field} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function revisionsForRows(rows: readonly PageStateRow[]): Record<number, PageRevision> {
  return Object.fromEntries(
    rows.map((row) => [
      row.id,
      {
        contentRevision: String(row.content_revision),
        lifecycleRevision: String(row.lifecycle_revision),
      },
    ]),
  );
}

function intentFromRow(row: IntentRow): PageWriteIntent {
  const revisions = Object.fromEntries(
    Object.entries(row.revisions).map(([pageId, revision]) => [Number(pageId), revision]),
  );
  return {
    id: row.id,
    runtimeId: row.runtime_id,
    pageIds: [...row.page_ids].sort((a, b) => a - b),
    revisions,
  };
}

function recoveryIntentFromRow(row: IntentRow): PageWriteRecoveryIntent {
  return {
    ...intentFromRow(row),
    kind: row.kind,
    actorId: row.actor_id,
    recoveryMode: row.recovery_mode,
    effect: row.effect,
    deletedPageIds: [...row.deleted_page_ids].sort((a, b) => a - b),
    effectStartedAt: row.effect_started_at ? asIso(row.effect_started_at) : null,
    effectFinishedAt: row.effect_finished_at ? asIso(row.effect_finished_at) : null,
    remoteEffectStartedAt: row.remote_effect_started_at ? asIso(row.remote_effect_started_at) : null,
    remoteEffectsCompletedAt: row.remote_effects_completed_at
      ? asIso(row.remote_effects_completed_at)
      : null,
    recoveryStartedAt: row.recovery_started_at ? asIso(row.recovery_started_at) : null,
    remoteTerminalResult: row.remote_terminal_result,
    cacheInvalidationPending: row.cache_invalidation_pending,
    recoveryHistory: row.recovery_history,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * One READ COMMITTED transaction of a page write. An error the PostgreSQL
 * server reported leaves it without the server's text (#2146,
 * `withoutRowContent`): the operation's statements, the settlement of an
 * intent (whose trigger deletes a restore's pinned inputs) and COMMIT can
 * all report a row of page content, and what leaves here goes to the request
 * logger and the error record. The SQLSTATE and the schema identifiers are
 * kept; a `PageWriteError`, a driver error and a socket error pass as they
 * are. A COMMIT that failed stays a failure with an unknown outcome.
 */
export async function inTransaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  let discard: Error | undefined;
  let began = false;
  // pg rejects the active query AND emits an error on a checked-out client.
  // Preserve that failure for the caller and discard its unusable connection.
  const recordConnectionError = (error: Error) => { discard = error; };
  client.on('error', recordConnectionError);
  try {
    // Pinned, not the database or role default: every caller locks first and
    // reads after the lock, so each statement needs a snapshot taken after
    // the lock it waited for. Under REPEATABLE READ the snapshot would date
    // from the first statement, before the page lifecycle lock (#2127).
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    began = true;
    const result = await operation(client);
    if (discard) throw discard;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (began && !discard) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        discard = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
      }
    }
    throw withoutRowContent(error);
  } finally {
    client.release(discard);
    client.off('error', recordConnectionError);
  }
}

async function assertActiveRecoveryAdmin(client: PoolClient, actorId: string): Promise<void> {
  const actor = await client.query(
    `SELECT 1
       FROM users
      WHERE id = $1
        AND role = 'admin'
        AND deactivated_at IS NULL
      FOR SHARE`,
    [actorId],
  );
  if (actor.rowCount !== 1) {
    throw new PageWriteError(
      403,
      'recovery_admin_required',
      'An active system administrator is required.',
    );
  }
}

async function assertRecoveryAdminForIntent(
  client: PoolClient,
  intent: PageWriteIntent,
): Promise<void> {
  const recoveryAdminId = localRecoveryAdmins.get(intent.id);
  if (recoveryAdminId !== undefined) {
    await assertActiveRecoveryAdmin(client, recoveryAdminId);
  }
}

async function registerRuntimeOnClient(client: PoolClient, runtimeId: string): Promise<void> {
  if (runtimeId.length === 0 || runtimeId.length > 200) {
    throw new PageWriteError(400, 'invalid_runtime_id', 'Runtime id is invalid');
  }
  // Both protocol versions this build enforces are declared at registration:
  // the protected-writer protocol (#276, migration 124) and the article AI
  // policy protocol (#1881, migration 151). Each has a BEFORE INSERT guard
  // that refuses an older version once its feature is active.
  await client.query(
    `INSERT INTO page_writer_runtimes
       (runtime_id, deployment_identity, enforcement_version, ai_policy_enforcement_version)
     VALUES ($1, $2::jsonb, $3, $4)
     ON CONFLICT (runtime_id) DO NOTHING`,
    [
      runtimeId,
      JSON.stringify(await processDeploymentIdentity),
      PAGE_WRITER_ENFORCEMENT_VERSION,
      AI_POLICY_ENFORCEMENT_VERSION,
    ],
  );
  const result = await client.query<{
    fenced_at: Date | null;
    quiesced_at: Date | null;
  }>(
    `SELECT fenced_at, quiesced_at
       FROM page_writer_runtimes
      WHERE runtime_id = $1`,
    [runtimeId],
  );
  if (result.rows[0]?.fenced_at) {
    throw new PageWriteError(409, 'runtime_fenced', 'This writer runtime has been permanently fenced');
  }
  if (result.rows[0]?.quiesced_at) {
    throw new PageWriteError(409, 'runtime_quiesced', 'This writer runtime has acknowledged quiescence');
  }
}

async function registerRuntime(runtimeId: string): Promise<void> {
  await inTransaction((client) => registerRuntimeOnClient(client, runtimeId));
}

async function assertRuntimeActive(client: PoolClient, runtimeId: string): Promise<void> {
  const result = await client.query<{ fenced_at: Date | null; quiesced_at: Date | null }>(
    `SELECT fenced_at, quiesced_at
       FROM page_writer_runtimes
      WHERE runtime_id = $1
      FOR SHARE`,
    [runtimeId],
  );
  if (!result.rows[0]) {
    throw new PageWriteError(409, 'runtime_unknown', 'The writer runtime is not registered');
  }
  if (result.rows[0].fenced_at) {
    throw new PageWriteError(409, 'runtime_fenced', 'This writer runtime has been permanently fenced');
  }
  if (result.rows[0].quiesced_at) {
    throw new PageWriteError(409, 'runtime_quiesced', 'This writer runtime has acknowledged quiescence');
  }
}

/**
 * Lock the named current-process epoch before caller-owned lifecycle
 * transactions. New lifecycle decisions opt into the local admission gate;
 * continuations already admitted by an intent may finish during quiescence.
 * The SHARE lock makes the durable acknowledgment wait for either transaction.
 * Re-entering on one transaction is safe, so later intent reservation reuses it.
 */
export async function lockPageWriterRuntime(
  client: PoolClient,
  runtimeId: string,
  options?: { newAdmission?: boolean },
): Promise<void> {
  if (runtimeId !== processRuntimeId) {
    throw new PageWriteError(409, 'runtime_mismatch', 'Only the current process epoch may be locked');
  }
  if (options?.newAdmission) beginLocalOperation(false);
  try {
    await registerRuntimeOnClient(client, runtimeId);
    await assertRuntimeActive(client, runtimeId);
  } finally {
    if (options?.newAdmission) finishLocalOperation();
  }
}

async function loadPageStates(
  client: PoolClient,
  pageIds: readonly number[],
  allowDurablyDeleted = false,
  allowEmpty = false,
): Promise<PageStateRow[]> {
  // `allowEmpty` is for recovery of the one empty-target intent shape (the
  // root Confluence create, migration 137); every admission path still
  // requires at least one page id.
  const ids = normalizePageIds(pageIds, allowEmpty);
  const result = await client.query<PageStateRow>(
    `SELECT id, content_revision::text, lifecycle_revision::text, baseline_id
       FROM pages
      WHERE id = ANY($1::integer[])
      ORDER BY id`,
    [ids],
  );
  if (!allowDurablyDeleted && result.rows.length !== ids.length) {
    throw new PageWriteError(404, 'page_not_found', 'One or more pages no longer exist');
  }
  return result.rows;
}

function assertEditable(rows: readonly PageStateRow[]): void {
  if (rows.some((row) => row.baseline_id !== null)) {
    throw new PageWriteError(423, 'page_is_frozen', 'Protected page content is frozen');
  }
}

function assertIntentTargetState(rows: readonly PageStateRow[], intent: IntentRow): void {
  if (policyForIntent(intent.kind, intent.effect).targetMode !== 'hierarchy_reference') {
    assertEditable(rows);
    return;
  }
  if (rows.length !== intent.page_ids.length) {
    throw new PageWriteError(409, 'hierarchy_reference_missing', 'The referenced parent no longer exists');
  }
}

function assertHierarchyReferenceUnchanged(rows: readonly PageStateRow[], intent: IntentRow): void {
  if (policyForIntent(intent.kind, intent.effect).targetMode !== 'hierarchy_reference') return;
  assertIntentTargetState(rows, intent);
  assertExpectedRevisions(rows, intent.revisions);
}

function assertExpectedRevisions(
  rows: readonly PageStateRow[],
  expected: Readonly<Record<number, PageRevision>>,
): void {
  for (const row of rows) {
    const revision = expected[row.id];
    if (!revision) {
      throw new PageWriteError(409, 'stale_content_revision', 'The write intent does not cover every page');
    }
    if (String(row.lifecycle_revision) !== String(revision.lifecycleRevision)) {
      throw new PageWriteError(409, 'stale_lifecycle', 'The page lifecycle changed after admission');
    }
    if (String(row.content_revision) !== String(revision.contentRevision)) {
      throw new PageWriteError(409, 'stale_content_revision', 'The page content changed after admission');
    }
  }
}

async function loadPendingIntentForUpdate(client: PoolClient, intent: PageWriteIntent): Promise<IntentRow> {
  const result = await client.query<IntentRow>(
    `SELECT id, runtime_id, kind, actor_id, page_ids, revisions, deleted_page_ids, recovery_mode,
            effect, effect_started_at, effect_finished_at, remote_effect_started_at, recovery_started_at,
            remote_effects_completed_at, remote_terminal_result, cache_invalidation_pending,
            recovery_history, status, created_at
       FROM page_write_intents
      WHERE id = $1
      FOR UPDATE`,
    [intent.id],
  );
  const row = result.rows[0];
  if (!row || row.status !== 'pending') {
    throw new PageWriteError(409, 'intent_not_pending', 'The write intent is no longer pending');
  }
  if (row.runtime_id !== intent.runtimeId || !samePageIds(row.page_ids, intent.pageIds)) {
    throw new PageWriteError(409, 'intent_token_mismatch', 'The write intent token does not match durable state');
  }
  const durable = intentFromRow(row);
  for (const pageId of durable.pageIds) {
    const supplied = intent.revisions[pageId];
    const stored = durable.revisions[pageId];
    if (
      !supplied ||
      !stored ||
      supplied.contentRevision !== stored.contentRevision ||
      supplied.lifecycleRevision !== stored.lifecycleRevision
    ) {
      throw new PageWriteError(409, 'intent_token_mismatch', 'The write intent revision does not match durable state');
    }
  }
  return row;
}

async function assertNoCompetingIntent(
  client: PoolClient,
  pageIds: readonly number[],
  exceptId?: string,
  ownCollabCommit?: OwnCollabCommit,
): Promise<void> {
  if (pageIds.length === 0) return;
  const ids = normalizePageIds(pageIds);
  // A foreign row sorts first (false < true), so this one row decides.
  const result = await client.query<{ own_collab_commit: boolean }>(
    `SELECT kind = ANY($3::text[]) AND page_ids = $1::integer[] AS own_collab_commit
       FROM page_write_intents
      WHERE status = 'pending'
        AND page_ids && $1::integer[]
        AND ($2::uuid IS NULL OR id <> $2::uuid)
      ORDER BY own_collab_commit
      LIMIT 1`,
    [ids, exceptId ?? null, COLLAB_COMMIT_INTENT_KINDS],
  );
  const competing = result.rows[0];
  if (!competing) return;
  if (ownCollabCommit !== undefined && competing.own_collab_commit) {
    if (ownCollabCommit === 'proceed') return;
    throw new PageWriteError(409, 'collab_commit_pending', "The page's own collaborative Save has not settled");
  }
  throw new PageWriteError(409, 'page_write_busy', 'Another external page write is unresolved');
}

/**
 * Guard a freshly resolved, unchanged hierarchy parent against an admitted
 * destructive component. The caller already holds hierarchy SHARE and must
 * validate the parent's existence/identity on this transaction. A frozen
 * parent is not itself a mutation target merely because a child is added.
 */
export async function assertPageHierarchyParentsAvailable(
  client: PoolClient,
  parentIds: readonly number[],
): Promise<void> {
  await assertNoCompetingIntent(client, normalizePageIds(parentIds, true));
}

/** Acquire hierarchy SHARE, then per-page lifecycle locks in ascending order. */
export async function lockPageLifecycle(
  client: PoolClient,
  pageIds: readonly number[],
  options: { tryLock?: boolean } = {},
): Promise<void> {
  const ids = normalizePageIds(pageIds, true);
  if (options.tryLock) {
    const hierarchy = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock_shared($1) AS acquired',
      [PAGE_HIERARCHY_LOCK_ID],
    );
    if (hierarchy.rows[0]?.acquired !== true) {
      throw new PageWriteError(409, 'freeze_busy', 'A subtree mutation is currently committing');
    }
  } else {
    await client.query('SELECT pg_advisory_xact_lock_shared($1)', [PAGE_HIERARCHY_LOCK_ID]);
  }
  for (const pageId of ids) {
    if (options.tryLock) {
      const result = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock($1, $2) AS acquired',
        [PAGE_LIFECYCLE_LOCK_KEY, pageId],
      );
      if (result.rows[0]?.acquired !== true) {
        throw new PageWriteError(409, 'freeze_busy', 'A protected page write is currently committing');
      }
    } else {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        PAGE_LIFECYCLE_LOCK_KEY,
        pageId,
      ]);
    }
  }
}

export type ConfluenceChildPlan = { kind: 'create'; confluenceId: string; childId: number; existing: boolean };
export type ConfluenceBinding = ConfluenceChildPlan | { kind: 'relocate'; confluenceId: string };
type BindingRequest = Pick<ConfluenceBinding, 'kind' | 'confluenceId'>;

/** Pin before discovery: an uncommitted installer must not look like a free key.
 * The later statement's READ COMMITTED snapshot sees the winner of this wait. */
export async function pinConfluenceBinding(client: PoolClient, confluenceId: string): Promise<void> {
  await lockPageLifecycle(client, []);
  await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [CONFLUENCE_BINDING_LOCK_KEY, confluenceId]);
}

export async function discoverPinnedConfluenceChild(
  client: PoolClient, confluenceId: string,
): Promise<ConfluenceChildPlan> {
  await pinConfluenceBinding(client, confluenceId);
  const { rows: [row] } = await client.query<{ id: number }>(
    'SELECT id FROM pages WHERE confluence_id = $1', [confluenceId],
  );
  const childId = row?.id ?? (await client.query<{ id: number }>(
    "SELECT nextval(pg_get_serial_sequence('pages', 'id'))::integer AS id",
  )).rows[0]!.id;
  return { kind: 'create', confluenceId, childId, existing: row !== undefined };
}

export async function planConfluencePublication(
  client: PoolClient, confluenceId: string, parentIds: readonly number[],
): Promise<ConfluenceChildPlan> {
  const binding = await discoverPinnedConfluenceChild(client, confluenceId);
  await lockPageLifecycle(client, [...parentIds, binding.childId]);
  return binding;
}

async function lockPublicationLifecycle(
  client: PoolClient, pageIds: readonly number[], request?: BindingRequest,
): Promise<ConfluenceBinding | undefined> {
  if (request?.kind === 'create') return planConfluencePublication(client, request.confluenceId, pageIds);
  if (request) await pinConfluenceBinding(client, request.confluenceId);
  await lockPageLifecycle(client, pageIds);
  if (request) return { kind: 'relocate', confluenceId: request.confluenceId };
}

type WriteLockOptions = {
  intent?: PageWriteIntent;
  admission?: PageRuntimeAdmission;
  hierarchyExclusive?: boolean;
  ownCollabCommit?: OwnCollabCommit;
};

/**
 * Lock and validate a protected write on the same client that will execute it.
 * The caller must already have opened a transaction and must not acquire any
 * collaboration, attachment, move, or page-row lock before calling this.
 * `ownCollabCommit` is for collaboration-room steps on one page only (#1763);
 * see `OwnCollabCommit`.
 */
export async function lockPageWrites(
  client: PoolClient,
  pageIds: readonly number[],
  options: WriteLockOptions = {},
): Promise<void> {
  await lockPageWritesAndBinding(client, pageIds, options);
}

async function lockPageWritesAndBinding(
  client: PoolClient, pageIds: readonly number[], options: WriteLockOptions, request?: BindingRequest,
): Promise<ConfluenceBinding | undefined> {
  if (options.intent && options.admission) {
    throw new PageWriteError(400, 'invalid_write_admission', 'A write cannot use two admission tokens');
  }
  const ids = normalizePageIds(pageIds, true);
  if (options.ownCollabCommit && (options.intent || options.hierarchyExclusive || ids.length !== 1)) {
    throw new PageWriteError(
      400,
      'invalid_write_admission',
      'Only a single-page collaboration-room step may pass its own collaborative Save',
    );
  }
  const tokenRuntimeId = options.intent?.runtimeId ?? options.admission?.runtimeId;
  if (tokenRuntimeId !== processRuntimeId) {
    // Tokenless SQL still belongs to this process epoch. Keep its row locked
    // through the caller's transaction so a fence cannot overtake its commit.
    beginLocalOperation(tokenRuntimeId !== undefined);
    try {
      await lockPageWriterRuntime(client, processRuntimeId);
    } finally {
      finishLocalOperation();
    }
  }
  if (ids.length === 0 && options.admission) {
    throw new PageWriteError(400, 'invalid_page_ids', 'An admission token cannot cover an empty page set');
  }
  if (options.intent) await assertRuntimeActive(client, options.intent.runtimeId);
  if (options.admission) await assertRuntimeActive(client, options.admission.runtimeId);
  if (options.hierarchyExclusive) {
    await client.query('SELECT pg_advisory_xact_lock($1)', [PAGE_HIERARCHY_LOCK_ID]);
  }
  const binding = await lockPublicationLifecycle(client, ids, request);
  if (ids.length === 0) {
    if (!options.intent) return;
    // The only token with no page rows is the root create intent (#280,
    // migration 137). Its durable row is still locked and validated so a
    // forged empty token cannot pass as an arbitrary pending intent.
    const durable = await loadPendingIntentForUpdate(client, options.intent);
    if (durable.kind !== 'pages.create.confluence' || !isRootCreateEffect(durable.effect)) {
      throw new PageWriteError(400, 'invalid_page_ids', 'An admission token cannot cover an empty page set');
    }
    return binding;
  }
  if (options.intent) {
    const durable = await loadPendingIntentForUpdate(client, options.intent);
    const rows = await loadPageStates(client, ids, true);
    const liveIds = new Set(rows.map((row) => row.id));
    const missingIds = ids.filter((pageId) => !liveIds.has(pageId));
    const durablyDeleted = [...durable.deleted_page_ids].sort((a, b) => a - b);
    if (
      missingIds.length !== durablyDeleted.length ||
      missingIds.some((pageId, index) => pageId !== durablyDeleted[index])
    ) {
      throw new PageWriteError(
        409,
        'intent_deletion_tombstone_mismatch',
        'A missing page was not deleted by this durable write intent',
      );
    }
    assertIntentTargetState(rows, durable);
    // Runtime epoch was locked before the page lifecycle lock.
    assertExpectedRevisions(rows, intentFromRow(durable).revisions);
    await assertNoCompetingIntent(client, ids, durable.id);
    return binding;
  }

  const rows = await loadPageStates(client, ids);
  assertEditable(rows);
  if (options.admission) {
    const admission = options.admission;
    if (ids.length !== 1 || ids[0] !== admission.pageId) {
      throw new PageWriteError(409, 'admission_token_mismatch', 'The room admission covers a different page');
    }
    const result = await client.query<AdmissionRow>(
      `SELECT id, runtime_id, page_id, actor_id, purpose, lifecycle_revision::text, admitted_at, released_at
         FROM page_runtime_admissions
        WHERE id = $1
        FOR UPDATE`,
      [admission.id],
    );
    const stored = result.rows[0];
    if (
      !stored ||
      stored.released_at ||
      stored.runtime_id !== admission.runtimeId ||
      stored.page_id !== admission.pageId ||
      stored.purpose !== admission.purpose ||
      String(stored.lifecycle_revision) !== admission.lifecycleRevision
    ) {
      throw new PageWriteError(409, 'admission_token_mismatch', 'The writable room admission is stale');
    }
    // Runtime epoch was locked before the page lifecycle lock.
    if (String(rows[0]!.lifecycle_revision) !== admission.lifecycleRevision) {
      throw new PageWriteError(409, 'stale_lifecycle', 'The page lifecycle changed after room admission');
    }
    await assertNoCompetingIntent(client, ids, undefined, options.ownCollabCommit);
    return;
  }

  await assertNoCompetingIntent(client, ids, undefined, options.ownCollabCommit);
}

/**
 * The transaction helpers below take `mayPurgeDerivedAiState` (#2153): the
 * caller's statement that its callback can reach `purgeDerivedAiState`
 * (`applyAiPolicyOnClient`, `applyPageLabelsOnClient`,
 * `publishIngestionPolicyOnClient`). The transaction then takes the
 * `page_embeddings` guard as its first statement after BEGIN, before the
 * runtime row and every advisory lock (`ai-policy-purge-guard.ts`). Off by
 * default: a caller that does not opt in, including the Enterprise cascade on
 * `withPageHierarchyWriteTransaction`, gets exactly the transaction it had.
 */

/** Policy-only supersession may obsolete an acknowledged generated label effect.
 * Ordinary writes and unacknowledged remote effects retain their existing fence.
 * Rebase only recovery's row token; the retained AI stage is never rewritten.
 *
 * `purgesDerivedAiState` is the caller's statement that this write deletes
 * the pages' derived AI state (a target policy of `none`, which purges
 * whenever it commits). It then takes `page_embeddings` and `pages` in ROW
 * EXCLUSIVE mode as the transaction's first lock (#1981, #2153), before the
 * runtime row, the lifecycle locks and the AI-policy key: the write waits
 * for the vectors holding nothing, so it never holds a `pages` lock while
 * queueing behind the #1116 DDL (40P01), and a running index build does not
 * make other work on the page wait for it. Other writes skip it, so they
 * never wait out a `CREATE INDEX` on the vectors.
 */
export async function withAiPolicyWriteTransaction<T>(
  pageIds: readonly number[], operation: (client: PoolClient) => Promise<T>,
  options: { replacesPolicyLabelDebt?: boolean; purgesDerivedAiState?: boolean } = {},
): Promise<T> {
  const { replacesPolicyLabelDebt = false, purgesDerivedAiState = false } = options;
  return withPageWriterOperation(() => inTransaction(async (client) => {
    if (purgesDerivedAiState) await client.query(PURGE_VECTOR_TABLES_LOCK);
    await lockPageWriterRuntime(client, processRuntimeId);
    await lockPageLifecycle(client, pageIds);
    assertEditable(await loadPageStates(client, pageIds));
    const pending = await client.query<IntentRow>(
      `SELECT * FROM page_write_intents WHERE status = 'pending' AND page_ids && $1::int[] ORDER BY id FOR UPDATE`,
      [normalizePageIds(pageIds)],
    );
    const supersedableLabels = (row: IntentRow) => replacesPolicyLabelDebt && row.kind === 'pages.create.labels'
      && row.effect.localPolicyCommitted === true && row.remote_effect_started_at === null
      && row.recovery_started_at === null;
    if (pending.rows.some((row) => !supersedableLabels(row) && (!isGeneratedLabelIntent(row)
      || row.remote_effect_started_at === null || row.recovery_started_at !== null))) {
      throw new PageWriteError(409, 'page_write_busy', 'Another external page write is unresolved');
    }
    // Retirement rolls back with a refused CAS; the callback reserves fresh debt.
    for (const row of pending.rows.filter(supersedableLabels)) {
      await client.query(`UPDATE page_write_intents SET status = 'cancelled', settled_at = NOW(),
        settlement_reason = 'policy_target_superseded', settlement_proof = '{"assertion":"no_remote_io_began"}'::jsonb
        WHERE id = $1`, [row.id]);
    }
    const before = await client.query<{ id: number; ai_policy: string }>(
      'SELECT id, ai_policy FROM pages WHERE id = ANY($1::int[])', [pageIds]);
    const result = await operation(client);
    const after = await client.query<{ id: number; ai_policy: string }>(
      'SELECT id, ai_policy FROM pages WHERE id = ANY($1::int[])', [pageIds]);
    const rank = (policy: string) => ['all', 'local_only', 'none'].indexOf(policy);
    for (const row of pending.rows.filter((row) => !supersedableLabels(row))) {
      const oldPolicy = before.rows.find((page) => page.id === row.page_ids[0])!.ai_policy;
      const newPolicy = after.rows.find((page) => page.id === row.page_ids[0])!.ai_policy;
      if (rank(oldPolicy) < 0 || rank(newPolicy) <= rank(oldPolicy)) {
        throw new PageWriteError(409, 'page_write_busy', 'Only a restriction may supersede generated work');
      }
      await client.query(`INSERT INTO page_generated_label_supersessions
        (intent_id, runtime_id, original_revisions, original_effect, effect_started_at)
        SELECT id, runtime_id, revisions, effect, effect_started_at FROM page_write_intents
        WHERE id = $1 ON CONFLICT (intent_id) DO NOTHING`, [row.id]);
      const revisions = revisionsForRows(await loadPageStates(client, row.page_ids));
      await client.query('UPDATE page_write_intents SET revisions = $2::jsonb WHERE id = $1',
        [row.id, JSON.stringify(revisions)]);
    }
    return result;
  }));
}

export async function withPageWriteTransaction<T>(
  pageIds: readonly number[],
  operation: (client: PoolClient) => Promise<T>,
  options: {
    intent?: PageWriteIntent;
    admission?: PageRuntimeAdmission;
    ownCollabCommit?: OwnCollabCommit;
    mayPurgeDerivedAiState?: boolean;
  } = {},
): Promise<T> {
  const { mayPurgeDerivedAiState = false, ...admission } = options;
  beginLocalOperation(admission.intent !== undefined || admission.admission !== undefined);
  try {
    return await inTransaction(async (client) => {
      if (mayPurgeDerivedAiState) await lockDerivedAiPurgeGuard(client);
      await lockPageWrites(client, pageIds, admission);
      return operation(client);
    });
  } finally {
    finishLocalOperation();
  }
}

/**
 * Read under the page lifecycle lock without admitting a write: no runtime,
 * editability or pending-intent check. For decisions that must be serialized
 * with every writer of the page but change nothing themselves.
 */
export async function withPageLifecycleRead<T>(
  pageId: number,
  read: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return inTransaction(async (client) => {
    await lockPageLifecycle(client, [pageId]);
    return read(client);
  });
}

/**
 * Plan an exact hierarchy component before taking any page lifecycle locks.
 * The callback must then reserve or lock every affected page on this client;
 * the hierarchy fence alone does not authorize a content mutation.
 */
export async function withPageHierarchyWriteTransaction<T>(
  operation: (client: PoolClient) => Promise<T>,
  options: { mayPurgeDerivedAiState?: boolean } = {},
): Promise<T> {
  beginLocalOperation(false);
  try {
    return await inTransaction(async (client) => {
      if (options.mayPurgeDerivedAiState) await lockDerivedAiPurgeGuard(client);
      await lockPageWriterRuntime(client, processRuntimeId);
      await client.query('SELECT pg_advisory_xact_lock($1)', [PAGE_HIERARCHY_LOCK_ID]);
      return operation(client);
    });
  } finally {
    finishLocalOperation();
  }
}

export type PageWriteIntentInput = {
  pageIds: readonly number[];
  kind: string;
  actorId?: string;
  effect: Record<string, unknown>;
  /** Phased work must not adopt a newer content/lifecycle epoch between steps. */
  expectedRevisions?: Readonly<Record<number, PageRevision>>;
};

async function reservePageWriteIntentOnClient(
  client: PoolClient,
  input: PageWriteIntentInput,
  runtimeId: string,
): Promise<PageWriteIntent> {
  const effect = cloneBoundedObject(input.effect, 'intent_effect');
  const policy = policyForIntent(input.kind, effect);
  const hierarchyReference = policy.targetMode === 'hierarchy_reference';
  const rootCreate = hierarchyReference && isRootCreateEffect(effect);
  const pageIds = normalizePageIds(input.pageIds, rootCreate);
  if (rootCreate && pageIds.length !== 0) {
    throw new PageWriteError(
      400,
      'hierarchy_reference_mismatch',
      'A root-creation intent reserves no page row',
    );
  }
  if (hierarchyReference && !rootCreate && (pageIds.length !== 1 || pageIds[0] !== effect.parentPageId)) {
    throw new PageWriteError(
      400,
      'hierarchy_reference_mismatch',
      'A child-creation intent must reserve exactly its unchanged parent',
    );
  }
  await registerRuntimeOnClient(client, runtimeId);
  await assertRuntimeActive(client, runtimeId);
  if (hierarchyReference) await lockPageLifecycle(client, pageIds);
  else await lockPageWrites(client, pageIds);
  const rows = rootCreate ? [] : await loadPageStates(client, pageIds);
  if (hierarchyReference) await assertNoCompetingIntent(client, pageIds);
  if (input.expectedRevisions) assertExpectedRevisions(rows, input.expectedRevisions);
  // Scheduled and bulk observations queue conflicts under the same lifecycle
  // lock. Check before creating the durable intent or doing provider work.
  if (confluenceContentPublicationKinds.has(input.kind)) await assertNoPendingSyncConflict(pageIds, client);
  const revisions = revisionsForRows(rows);
  const id = randomUUID();
  await client.query(
    `INSERT INTO page_write_intents
       (id, runtime_id, kind, actor_id, page_ids, revisions, recovery_mode, effect)
     VALUES ($1, $2, $3, $4, $5::integer[], $6::jsonb, $7, $8::jsonb)`,
    [
      id,
      runtimeId,
      input.kind,
      input.actorId ?? null,
      pageIds,
      JSON.stringify(revisions),
      policy.recoveryMode,
      JSON.stringify(effect),
    ],
  );
  return { id, runtimeId, pageIds, revisions };
}

/**
 * Reserve an intent inside a caller-owned transaction. The caller must acquire
 * no page-row or subsystem lock before the lifecycle lock. Runtime registration
 * uses this same client, so this helper never checks out another pooled client
 * while the caller holds the lifecycle lock.
 *
 * The returned token becomes executable only after the caller commits.
 * runPageWriteIntentEffect synchronously claims the local gate and then adopts
 * the committed durable row before invoking any supplied I/O callback.
 */
export async function reservePageWriteIntentInTransaction(
  client: PoolClient,
  input: PageWriteIntentInput,
): Promise<PageWriteIntent> {
  beginLocalOperation(false);
  try {
    const intent = await reservePageWriteIntentOnClient(client, input, processRuntimeId);
    setLocalIntentEffect(intent.id, 'reserved_uncommitted');
    localIntentRecoveryModes.set(
      intent.id,
      INTENT_POLICIES[input.kind as IntentKind].recoveryMode,
    );
    return intent;
  } finally {
    finishLocalOperation();
  }
}

export async function reservePageWriteIntent(
  input: PageWriteIntentInput,
): Promise<PageWriteIntent> {
  beginLocalOperation(false);
  try {
    const runtimeId = await getPageWriterRuntimeId();
    const intent = await inTransaction((client) => reservePageWriteIntentOnClient(client, input, runtimeId));
    setLocalIntentEffect(intent.id, 'reserved');
    localIntentRecoveryModes.set(
      intent.id,
      INTENT_POLICIES[input.kind as IntentKind].recoveryMode,
    );
    return intent;
  } finally {
    finishLocalOperation();
  }
}

export type PageWriteIntentPhase<T> =
  | { kind: 'local' }
  | {
      kind: 'remote';
      completesRemoteWork: boolean;
      terminalResult?: (result: T) => Record<string, unknown>;
    };

async function markPageWriteIntentEffectStarted<T>(
  intent: PageWriteIntent,
  phase: PageWriteIntentPhase<T>,
): Promise<IntentRow> {
  return inTransaction(async (client) => {
    await lockPageWrites(client, intent.pageIds, { intent });
    await assertRecoveryAdminForIntent(client, intent);
    const durable = await loadPendingIntentForUpdate(client, intent);
    if (phase.kind === 'remote' && durable.remote_effects_completed_at !== null) {
      throw new PageWriteError(
        409,
        'remote_work_already_completed',
        'No remote phase may start after all declared remote work completed',
      );
    }
    // A remote phase of a collaborative commit also writes its dispatch lease
    // (#2132), but never after a loss is recorded. The WHERE is unchanged: a
    // lost lease refuses no phase start.
    await client.query(
      `UPDATE page_write_intents
          SET effect_started_at = COALESCE(effect_started_at, NOW()),
              effect_finished_at = NULL,
              remote_effect_started_at = CASE
                WHEN $2::boolean THEN COALESCE(remote_effect_started_at, NOW())
                ELSE remote_effect_started_at
              END,
              remote_effect_lease_expires_at = CASE
                WHEN $2::boolean AND kind = ANY($3::text[]) AND remote_effect_lease_lost_at IS NULL
                  THEN clock_timestamp() + $4::integer * interval '1 millisecond'
                ELSE remote_effect_lease_expires_at
              END
        WHERE id = $1 AND status = 'pending'`,
      [intent.id, phase.kind === 'remote', COLLAB_COMMIT_INTENT_KINDS, collabCommitLeaseTtlMs()],
    );
    return durable;
  });
}

async function markPageWriteIntentEffectFinished<T>(
  intent: PageWriteIntent,
  phase: PageWriteIntentPhase<T>,
  result: T,
  started: IntentRow,
): Promise<void> {
  const terminalResult =
    phase.kind === 'remote' && phase.completesRemoteWork
      ? cloneBoundedObject(
          phase.terminalResult?.(result) ?? {},
          'remote_terminal_result',
        )
      : null;
  await inTransaction(async (client) => {
    await assertRuntimeActive(client, intent.runtimeId);
    await lockPageLifecycle(client, intent.pageIds);
    // This is not an exported completion bypass. Only the original running
    // callback can supply the snapshot obtained by the successful start gate.
    const superseded = phase.kind === 'remote' && phase.completesRemoteWork
      && intent.runtimeId === processRuntimeId && localIntentEffects.get(intent.id) === 'running'
      && started.actor_id !== null
      && isGeneratedLabelIntent(started)
      ? await client.query(`SELECT 1 FROM page_generated_label_supersessions s
          JOIN page_write_intents i ON i.id = s.intent_id
          WHERE s.intent_id = $1 AND s.runtime_id = $2 AND i.runtime_id = s.runtime_id
            AND s.original_revisions = $3::jsonb AND s.original_effect = $4::jsonb
            AND i.effect = s.original_effect AND i.actor_id = $5
            AND i.effect_started_at = s.effect_started_at
            AND i.status = 'pending' AND i.recovery_started_at IS NULL
            AND i.remote_effect_started_at IS NOT NULL AND i.remote_effects_completed_at IS NULL
            AND i.remote_terminal_result IS NULL
          FOR UPDATE OF i`, [intent.id, intent.runtimeId, JSON.stringify(intent.revisions),
        JSON.stringify(started.effect), started.actor_id]) : null;
    if (superseded?.rowCount !== 1) await lockPageWrites(client, intent.pageIds, { intent });
    await assertRecoveryAdminForIntent(client, intent);
    const updated = await client.query(
      `UPDATE page_write_intents
          SET effect_finished_at = NOW(),
              remote_effects_completed_at = CASE
                WHEN $2::boolean THEN NOW()
                ELSE remote_effects_completed_at
              END,
              remote_terminal_result = CASE
                WHEN $2::boolean THEN $3::jsonb
                ELSE remote_terminal_result
              END
        WHERE id = $1
          AND status = 'pending'
          AND effect_started_at IS NOT NULL
          AND (NOT $2::boolean OR remote_effect_started_at IS NOT NULL)`,
      [
        intent.id,
        phase.kind === 'remote' && phase.completesRemoteWork,
        JSON.stringify(terminalResult),
      ],
    );
    if (updated.rowCount !== 1) {
      throw new PageWriteError(409, 'intent_not_pending', 'The write intent was settled concurrently');
    }
  });
}

/**
 * Mandatory gate around one declared local or remote phase. A local phase can
 * stage bytes, but only a remote phase records durable dispatch. The final
 * remote callback alone records all-remote-work completion; later local
 * publication phases preserve that proof.
 */
export async function runPageWriteIntentEffect<T>(
  intent: PageWriteIntent,
  phase: PageWriteIntentPhase<T>,
  operation: () => Promise<T>,
): Promise<T> {
  if (intent.runtimeId !== processRuntimeId) {
    throw new PageWriteError(409, 'intent_runtime_mismatch', 'Only the owning runtime may execute an effect');
  }
  const state = localIntentEffects.get(intent.id);
  // A successful phase keeps ownership of its admitted continuation. Closing
  // the gate refuses a first effect or retry, but not the next declared phase.
  beginLocalOperation(state === 'succeeded');
  let needsDurableAdoption = false;
  try {
    if (state === 'running') {
      throw new PageWriteError(409, 'intent_effect_state', 'The intent effect is already running');
    }
    if (state === 'failed' && localIntentFailedRemotePhases.has(intent.id)) {
      throw new PageWriteError(
        409,
        'intent_outcome_unknown',
        'A remote mutation with an unknown outcome cannot be reissued by the original runtime',
      );
    }
    needsDurableAdoption = state === undefined || state === 'reserved_uncommitted';
    // Registration happens synchronously before the first await. Quiescence
    // therefore sees and drains the start marker and effect together.
    setLocalIntentEffect(intent.id, 'running');
  } finally {
    finishLocalOperation();
  }
  try {
    const durable = await markPageWriteIntentEffectStarted(intent, phase);
    if (needsDurableAdoption) {
      localIntentRecoveryModes.set(intent.id, durable.recovery_mode);
    }
    if (phase.kind === 'remote' && COLLAB_COMMIT_INTENT_KINDS.some((kind) => kind === durable.kind)) {
      startCollabCommitLeaseRenewal(intent);
    }
    const result = await operation();
    await markPageWriteIntentEffectFinished(intent, phase, result, durable);
    if (phase.kind === 'remote' && phase.completesRemoteWork) stopCollabCommitLeaseRenewal(intent.id);
    setLocalIntentEffect(intent.id, 'succeeded');
    localIntentFailedRemotePhases.delete(intent.id);
    return result;
  } catch (error) {
    if (phase.kind === 'remote') {
      // A failed remote phase is never reissued: its lease is no longer renewed.
      stopCollabCommitLeaseRenewal(intent.id);
      localIntentFailedRemotePhases.add(intent.id);
    }
    if (needsDurableAdoption && localIntentRecoveryModes.get(intent.id) === undefined) {
      deleteLocalIntentEffect(intent.id);
      localIntentFailedRemotePhases.delete(intent.id);
    } else {
      setLocalIntentEffect(intent.id, 'failed');
    }
    throw error;
  }
}

export type GeneratedLabelRequest = { before: string[]; after: string[] };

/** Called only inside the original running phase. Receipts certify I/O, not
 * permission to publish; every subsequent request still needs fresh authority. */
export async function runGeneratedLabelRequest(
  intent: PageWriteIntent,
  requestIndex: number,
  request: GeneratedLabelRequest,
  preflight: (client: PoolClient) => Promise<void>,
  dispatch: () => Promise<void>,
): Promise<void> {
  if (intent.runtimeId !== processRuntimeId || localIntentEffects.get(intent.id) !== 'running'
    || !Number.isSafeInteger(requestIndex) || requestIndex < 0) {
    throw new PageWriteError(409, 'intent_effect_state', 'Generated request requires its running original writer');
  }
  const descriptor = cloneBoundedObject(request, 'generated_request');
  const started = await inTransaction(async (client) => {
    await lockPageWrites(client, intent.pageIds, { intent });
    const durable = await loadPendingIntentForUpdate(client, intent);
    if (!isGeneratedLabelIntent(durable) || durable.recovery_started_at !== null) {
      throw new PageWriteError(409, 'intent_effect_state', 'Not an original generated-label phase');
    }
    await preflight(client);
    const previous = await client.query<{ request_index: number; acknowledged_at: Date | null; request: GeneratedLabelRequest }>(
      'SELECT request_index, acknowledged_at, request FROM page_generated_label_requests WHERE intent_id = $1 ORDER BY request_index', [intent.id]);
    if (previous.rows.length !== requestIndex || previous.rows.some((row, index) => row.request_index !== index || !row.acknowledged_at)
      || (requestIndex > 0 && JSON.stringify(previous.rows[requestIndex - 1]!.request.after) !== JSON.stringify(request.before))) {
      throw new PageWriteError(409, 'intent_outcome_unknown', 'Generated request sequence is not an acknowledged prefix');
    }
    await client.query(`INSERT INTO page_generated_label_requests
      (intent_id, request_index, runtime_id, actor_id, original_revisions, original_effect, request)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb)`,
    [intent.id, requestIndex, intent.runtimeId, durable.actor_id, JSON.stringify(intent.revisions), JSON.stringify(durable.effect), JSON.stringify(descriptor)]);
    return durable;
  });
  await dispatch();
  // Only this callback can acknowledge its exact dispatched request. A policy
  // supersession may change the row token but never these immutable identities.
  await inTransaction(async (client) => {
    await assertRuntimeActive(client, intent.runtimeId);
    await lockPageLifecycle(client, intent.pageIds);
    const updated = await client.query(`UPDATE page_generated_label_requests r SET acknowledged_at = NOW()
      FROM page_write_intents i WHERE r.intent_id = $1 AND r.request_index = $2
        AND r.runtime_id = $3 AND r.actor_id = $4 AND r.original_effect = $5::jsonb
        AND r.original_revisions = $6::jsonb AND r.request = $7::jsonb
        AND r.acknowledged_at IS NULL AND i.id = r.intent_id AND i.runtime_id = r.runtime_id
        AND i.actor_id = r.actor_id AND i.effect = r.original_effect
        AND i.status = 'pending' AND i.recovery_started_at IS NULL
        AND (i.revisions = r.original_revisions OR EXISTS (
          SELECT 1 FROM page_generated_label_supersessions s WHERE s.intent_id = i.id
            AND s.runtime_id = r.runtime_id AND s.original_revisions = r.original_revisions
            AND s.original_effect = r.original_effect AND s.effect_started_at = i.effect_started_at))`,
    [intent.id, requestIndex, intent.runtimeId, started.actor_id, JSON.stringify(started.effect), JSON.stringify(intent.revisions), JSON.stringify(descriptor)]);
    if (updated.rowCount !== 1) throw new PageWriteError(409, 'intent_token_mismatch', 'Generated request acknowledgment lost ownership');
  });
}

/** NULL means no complete known prefix, never an inferred successful request. */
export async function acknowledgedGeneratedLabelPrefix(
  client: Pick<PoolClient, 'query'>, intentId: string,
): Promise<GeneratedLabelRequest | null> {
  const result = await client.query<{ request_index: number; acknowledged_at: Date | null; request: GeneratedLabelRequest; bound: boolean }>(
    `SELECT r.request_index, r.acknowledged_at, r.request,
            (r.actor_id = i.actor_id AND r.original_effect = i.effect
              AND r.runtime_id = first.runtime_id AND r.original_revisions = first.original_revisions
              AND r.original_effect = first.original_effect) AS bound
       FROM page_generated_label_requests r JOIN page_write_intents i ON i.id = r.intent_id
       JOIN page_generated_label_requests first ON first.intent_id = r.intent_id AND first.request_index = 0
      WHERE r.intent_id = $1 ORDER BY r.request_index`, [intentId]);
  if (!result.rows.length || result.rows.some((row, index) => row.request_index !== index || !row.acknowledged_at
    || row.bound !== true || (index > 0 && JSON.stringify(result.rows[index - 1]!.request.after) !== JSON.stringify(row.request.before)))) return null;
  return { before: result.rows[0]!.request.before, after: result.rows[result.rows.length - 1]!.request.after };
}

export async function completePageWriteIntent<T>(
  intent: PageWriteIntent,
  operation: (client: PoolClient, binding?: ConfluenceChildPlan) => Promise<T>,
  options?: { hierarchyExclusive?: boolean; mayPurgeDerivedAiState?: boolean;
    createPublication?: { confluenceId: string; version: number; titleSha256: string; storageSha256: string } },
): Promise<T> {
  beginLocalOperation(true);
  try {
    const result = await inTransaction(async (client) => {
      if (options?.mayPurgeDerivedAiState) await lockDerivedAiPurgeGuard(client);
      const binding = await lockPageWritesAndBinding(client, intent.pageIds, { intent, hierarchyExclusive: options?.hierarchyExclusive },
        options?.createPublication && { kind: 'create', confluenceId: options.createPublication.confluenceId });
      const durable = await loadPendingIntentForUpdate(client, intent);
      const effectClass = durable.effect.effectClass;
      const effectState = localIntentEffects.get(intent.id);
      if (
        effectState === 'running' ||
        effectState === 'failed' ||
        ((effectClass === 'remote' || durable.kind === 'baseline.prepare') &&
          (durable.runtime_id !== processRuntimeId || effectState !== 'succeeded')) ||
        (effectClass === 'remote' && durable.remote_effects_completed_at === null)
      ) {
        throw new PageWriteError(
          409,
          'effect_not_terminal',
          'The owning runtime has not observed durable completion of every required effect',
        );
      }
      const publication = options?.createPublication;
      const receipt = durable.remote_terminal_result;
      if (publication && (durable.kind !== 'pages.create.confluence' || receipt?.accepted !== true
        || typeof publication.confluenceId !== 'string' || publication.confluenceId.length === 0 || receipt.confluenceId !== publication.confluenceId
        || !Number.isSafeInteger(publication.version) || publication.version < 1 || receipt.expectedVersion !== publication.version
        || (receipt.observedConfluenceId !== undefined && receipt.observedConfluenceId !== publication.confluenceId)
        || (receipt.version !== undefined && receipt.version !== publication.version)
        || (receipt.titleSha256 !== undefined && receipt.titleSha256 !== publication.titleSha256)
        || (receipt.storageSha256 !== undefined && receipt.storageSha256 !== publication.storageSha256))) {
        throw new PageWriteError(409, 'intent_terminal_evidence_mismatch', 'The creation receipt does not match the acknowledged publication');
      }
      const value = await operation(client, binding?.kind === 'create' ? binding : undefined);
      const finalRows = await client.query<PageStateRow>(
        `SELECT id, content_revision::text, lifecycle_revision::text, baseline_id
           FROM pages WHERE id = ANY($1::integer[]) ORDER BY id`,
        [normalizePageIds(intent.pageIds, true)],
      );
      assertHierarchyReferenceUnchanged(finalRows.rows, durable);
      const settlementProof = effectClass === 'remote'
        ? {
            kind: 'owning_runtime_terminal_response',
            recoveryMode: durable.recovery_mode,
            completedByRuntime: processRuntimeId,
            finalRevisions: revisionsForRows(finalRows.rows),
          }
        : { finalRevisions: revisionsForRows(finalRows.rows) };
      const settled = await client.query<{ cache_invalidation_pending: boolean }>(
        `UPDATE page_write_intents
            SET status = 'completed', settled_at = NOW(), settlement_reason = 'effect_committed',
                settlement_proof = $2::jsonb
          WHERE id = $1 AND status = 'pending'
        RETURNING cache_invalidation_pending`,
        [intent.id, JSON.stringify(settlementProof)],
      );
      if (settled.rowCount !== 1) {
        throw new PageWriteError(409, 'intent_not_pending', 'The write intent was settled concurrently');
      }
      return {
        value,
        invalidationPending: settled.rows[0]?.cache_invalidation_pending === true,
      };
    });
    deleteLocalIntentEffect(intent.id);
    localIntentRecoveryModes.delete(intent.id);
    localIntentFailedRemotePhases.delete(intent.id);
    if (result.invalidationPending) {
      await flushPageWriteInvalidations(intent.id).catch(() => undefined);
    }
    return result.value;
  } catch (error) {
    // COMMIT can succeed before its response is lost. Re-read the durable row
    // so that exact terminal evidence releases local ownership; any unreadable
    // or still-pending result stays tracked and keeps quiescence blocked.
    try {
      const durable = await getPool().query<{
        status: string;
        cache_invalidation_pending: boolean;
        generated_terminal: boolean;
      }>(
        `SELECT status, cache_invalidation_pending,
                (kind = 'page.labels' AND effect ? 'autoTagStage'
                  AND remote_effects_completed_at IS NOT NULL) AS generated_terminal
           FROM page_write_intents
          WHERE id = $1 AND runtime_id = $2`,
        [intent.id, intent.runtimeId],
      );
      if (durable.rows[0]?.status === 'pending' && durable.rows[0].generated_terminal) {
        setLocalIntentEffect(intent.id, 'failed');
      }
      if (durable.rows[0]?.status === 'completed') {
        deleteLocalIntentEffect(intent.id);
        localIntentRecoveryModes.delete(intent.id);
        localIntentFailedRemotePhases.delete(intent.id);
        if (durable.rows[0].cache_invalidation_pending) {
          await flushPageWriteInvalidations(intent.id).catch(() => undefined);
        }
      }
    } catch {
      // Uncertainty must retain ownership.
    }
    throw error;
  } finally {
    finishLocalOperation();
  }
}

export async function cancelPageWriteIntentBeforeEffect(intent: PageWriteIntent): Promise<void> {
  beginLocalOperation(true);
  try {
    const localState = localIntentEffects.get(intent.id);
    if (
      intent.runtimeId !== processRuntimeId ||
      (localState !== 'reserved' && localState !== 'reserved_uncommitted')
    ) {
      throw new PageWriteError(
        409,
        'effect_may_have_started',
        'Only the owning runtime may cancel a locally reserved effect that never started',
      );
    }
    await inTransaction(async (client) => {
      await lockPageWrites(client, intent.pageIds, { intent });
      const settled = await client.query(
        `UPDATE page_write_intents
            SET status = 'cancelled', settled_at = NOW(), settlement_reason = 'before_effect',
                settlement_proof = '{"assertion":"no_io_began"}'::jsonb
          WHERE id = $1 AND status = 'pending'
            AND effect_started_at IS NULL AND recovery_started_at IS NULL`,
        [intent.id],
      );
      if (settled.rowCount !== 1) {
        throw new PageWriteError(409, 'intent_not_pending', 'The write intent was settled concurrently');
      }
    });
    deleteLocalIntentEffect(intent.id);
    localIntentRecoveryModes.delete(intent.id);
    localIntentFailedRemotePhases.delete(intent.id);
  } finally {
    finishLocalOperation();
  }
}

/**
 * Forget a reservation whose transaction is known to have rolled back (#2146).
 * The caller reserved with {@link reservePageWriteIntentInTransaction} and its
 * transaction ended without COMMIT ever being sent, so no intent row exists
 * and nothing else would remove the process-local entries. Never call this
 * after a COMMIT that failed: its outcome is unknown and the durable intent
 * may exist. An intent in any other local state is left alone.
 */
export function releaseRolledBackPageWriteIntent(intent: PageWriteIntent): void {
  if (localIntentEffects.get(intent.id) !== 'reserved_uncommitted') return;
  deleteLocalIntentEffect(intent.id);
  localIntentRecoveryModes.delete(intent.id);
}

/** Tests: the intents this process holds a local entry for. */
export function _localIntentEntriesForTest(): { effects: Record<string, string>; recoveryModes: string[] } {
  return { effects: Object.fromEntries(localIntentEffects), recoveryModes: [...localIntentRecoveryModes.keys()] };
}

/**
 * Advance SQL state on a caller-owned transaction. The caller retains its
 * checked-out connection and adopts returned revisions only after COMMIT is
 * acknowledged. This lets deletion hold its attachment snapshot barrier from
 * before the SQL commit through subsequent file cleanup, in the correct lock
 * order. External work still belongs inside runPageWriteIntentEffect.
 */
export async function advancePageWriteIntentInTransaction<T>(
  client: PoolClient,
  intent: PageWriteIntent,
  operation: (client: PoolClient, binding?: ConfluenceBinding) => Promise<T>,
  options?: { assignConfluenceId: string | null },
): Promise<{ result: T; revisions: Record<number, PageRevision> }> {
  const binding = await lockPageWritesAndBinding(client, intent.pageIds, { intent },
    options?.assignConfluenceId == null ? undefined : { kind: 'relocate', confluenceId: options.assignConfluenceId });
  await assertRecoveryAdminForIntent(client, intent);
  const durable = await loadPendingIntentForUpdate(client, intent);
  const result = await operation(client, binding);
  const rows = await loadPageStates(client, intent.pageIds, true);
  assertHierarchyReferenceUnchanged(rows, durable);
  const liveIds = new Set(rows.map((row) => row.id));
  const deletedPageIds = intent.pageIds.filter((pageId) => !liveIds.has(pageId));
  const revisions = {
    ...intent.revisions,
    ...revisionsForRows(rows),
  };
  const updated = await client.query(
    `UPDATE page_write_intents
        SET revisions = $2::jsonb, deleted_page_ids = $3::integer[],
            effect_started_at = COALESCE(effect_started_at, NOW())
      WHERE id = $1 AND status = 'pending'`,
    [intent.id, JSON.stringify(revisions), deletedPageIds],
  );
  if (updated.rowCount !== 1) {
    throw new PageWriteError(409, 'intent_not_pending', 'The write intent was settled concurrently');
  }
  return { result, revisions };
}

/** SQL progress starts owned work; only the enclosing effect gate can certify I/O completion. */
export async function advancePageWriteIntent<T>(
  intent: PageWriteIntent,
  operation: (client: PoolClient, binding?: ConfluenceBinding) => Promise<T>,
  options?: { assignConfluenceId: string | null },
): Promise<T> {
  beginLocalOperation(true);
  try {
    const committed = await inTransaction((client) =>
      advancePageWriteIntentInTransaction(client, intent, operation, options));
    intent.revisions = committed.revisions;
    return committed.result;
  } finally {
    finishLocalOperation();
  }
}

export type PageRuntimeAdmissionOptions = {
  /**
   * Runs inside the admission transaction, after its locks and before the
   * admission row is inserted. A throw rolls the admission back, so no
   * admission exists afterwards.
   */
  precondition?: (client: PoolClient) => Promise<void>;
};

export async function admitPageRuntime(
  pageId: number,
  actorId: string,
  purpose: PageRuntimeAdmissionPurpose,
  runtimeId?: string,
  options: PageRuntimeAdmissionOptions = {},
): Promise<PageRuntimeAdmission> {
  beginLocalOperation(false);
  try {
    const id = runtimeId ?? (await getPageWriterRuntimeId());
    if (runtimeId) await registerRuntime(runtimeId);
    const admission = await inTransaction(async (client) => {
      await assertRuntimeActive(client, id);
      // A room admission does not wait for its page's own collaborative Save;
      // a request admission (another Save) does (#1763).
      await lockPageWrites(client, [pageId], purpose === 'collab_room' ? { ownCollabCommit: 'proceed' } : {});
      const rows = await loadPageStates(client, [pageId]);
      await options.precondition?.(client);
      const admissionId = randomUUID();
      const lifecycleRevision = String(rows[0]!.lifecycle_revision);
      await client.query(
        `INSERT INTO page_runtime_admissions
           (id, runtime_id, page_id, actor_id, lifecycle_revision, purpose)
         VALUES ($1, $2, $3, $4, $5::bigint, $6)`,
        [admissionId, id, pageId, actorId, lifecycleRevision, purpose],
      );
      return { id: admissionId, runtimeId: id, pageId, lifecycleRevision, purpose };
    });
    localAdmissions.add(admission.id);
    localBlockersChanged();
    return admission;
  } finally {
    finishLocalOperation();
  }
}

export async function releasePageRuntime(admission: PageRuntimeAdmission): Promise<void> {
  await releaseRuntimeAdmission(admission);
}

/**
 * Release a room admission whose page was hard-deleted (#1922). Its last
 * flush has no row to write, so `releasePageRuntime`'s successful-flush
 * precondition can never hold. Only the server's own proof counts: the page
 * row is re-read inside the release transaction, after the runtime and
 * lifecycle locks. Resolves `false`, releasing nothing, when the row exists;
 * a failed proof rejects. Never call this on a caller's claim of deletion.
 */
export async function releasePageRuntimeForDeletedPage(admission: PageRuntimeAdmission): Promise<boolean> {
  if (admission.purpose !== 'collab_room') {
    throw new PageWriteError(
      400, 'invalid_admission_purpose', 'Only a collaboration room admission is released for a deleted page',
    );
  }
  return releaseRuntimeAdmission(admission, async (client) => {
    const page = await client.query('SELECT 1 FROM pages WHERE id = $1', [admission.pageId]);
    return page.rowCount === 0;
  });
}

/**
 * Shared release transaction. `releasable`, when given, runs after the token
 * checks under the same locks; `false` keeps the admission and resolves
 * `false`.
 */
async function releaseRuntimeAdmission(
  admission: PageRuntimeAdmission,
  releasable?: (client: PoolClient) => Promise<boolean>,
): Promise<boolean> {
  beginLocalOperation(true);
  try {
    let released: boolean;
    try {
      released = await inTransaction(async (client) => {
        await assertRuntimeActive(client, admission.runtimeId);
        await lockPageLifecycle(client, [admission.pageId]);
        const result = await client.query<AdmissionRow>(
          `SELECT id, runtime_id, page_id, actor_id, purpose, lifecycle_revision::text, admitted_at, released_at
             FROM page_runtime_admissions WHERE id = $1 FOR UPDATE`,
          [admission.id],
        );
        const stored = result.rows[0];
        if (!stored) {
          throw new PageWriteError(409, 'admission_token_mismatch', 'The writable room admission is unknown');
        }
        if (
          stored.runtime_id !== admission.runtimeId ||
          stored.page_id !== admission.pageId ||
          stored.purpose !== admission.purpose ||
          String(stored.lifecycle_revision) !== admission.lifecycleRevision
        ) {
          throw new PageWriteError(409, 'admission_token_mismatch', 'The writable room admission token is stale');
        }
        if (releasable && !(await releasable(client))) return false;
        if (stored.released_at) return true;
        // Runtime epoch was locked before the page lifecycle lock.
        await client.query(
          `UPDATE page_runtime_admissions
              SET released_at = NOW(), release_kind = 'clean_disconnect'
            WHERE id = $1 AND released_at IS NULL`,
          [admission.id],
        );
        return true;
      });
    } catch (error) {
      // COMMIT may have landed even when its response did not. Only this exact
      // released tuple confirms cleanup; an unreadable or active row does not.
      const confirmed = await getPool().query(
        `SELECT 1 FROM page_runtime_admissions
          WHERE id = $1 AND runtime_id = $2 AND page_id = $3
            AND lifecycle_revision = $4::bigint AND purpose = $5 AND released_at IS NOT NULL`,
        [admission.id, admission.runtimeId, admission.pageId, admission.lifecycleRevision, admission.purpose],
      ).then((result) => result.rowCount === 1).catch(() => false);
      if (!confirmed) throw error;
      released = true;
    }
    if (released && localAdmissions.delete(admission.id)) localBlockersChanged();
    return released;
  } finally {
    finishLocalOperation();
  }
}

/**
 * Retain cleanup for a finished HTTP request's distinct admission. Never use
 * this for a room admission: a room can still have writers or pending flushes.
 */
export function deferPageRequestAdmissionRelease(admission: PageRuntimeAdmission): void {
  if (admission.purpose !== 'collab_request') {
    throw new PageWriteError(
      400, 'invalid_admission_purpose', 'Deferred request cleanup cannot retire a shared room admission',
    );
  }
  deferredRequestReleases.set(admission.id, admission);
  if (deferredRequestReleaseTimer) return;
  deferredRequestReleaseTimer = setTimeout(async () => {
    for (const [id, pending] of deferredRequestReleases) {
      try {
        await releasePageRuntime(pending);
        deferredRequestReleases.delete(id);
      } catch {
        // The request already reported its own outcome. The durable admission
        // and local drain ownership stay intact until cleanup is confirmed.
      }
    }
    deferredRequestReleaseTimer = undefined;
    const next = deferredRequestReleases.values().next().value;
    if (next) deferPageRequestAdmissionRelease(next);
  }, 1_000);
  deferredRequestReleaseTimer.unref();
}

/*
 * A collaborative Save whose remote phase ended after dispatch without a
 * terminal result (#2035), or whose owner stopped renewing its dispatch lease
 * (#2132). Its intent stays pending and only reconciliation can settle it;
 * until then the page's room accepts no writable frame and no writable join.
 * Everything in this section only removes write authority: the marker, the
 * latches, the cue, the lease and its loss never settle, cancel or release
 * anything.
 */

const COLLAB_COMMIT_MARKER_ATTEMPTS = 3;
const COLLAB_COMMIT_LATCH_READ_MS = 250;
/**
 * Extra rounds one fence may spend between its transactions, each a Redis
 * latch lookup or a loss decision, for intents that keep changing meanwhile.
 */
const COLLAB_COMMIT_LATCH_LOOKUPS = 3;
/** Members of a page's latch set one prune looks at; the rest wait for the next prune. */
const COLLAB_COMMIT_LATCH_PRUNE_MEMBERS = 32;
const INTENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Deadline of one marker transaction, of its proof read, of each Redis latch
 * write, of each cue publication and of each loss decision (#2132). The
 * marker transaction and its proof read each have their own, so the three
 * immediate attempts can take up to six deadlines before the Redis latch is
 * written.
 */
export function collabCommitDeadlineMs(): number {
  return vitestIntOr('COLLAB_COMMIT_MARKER_DEADLINE_MS', 5_000);
}

/*
 * The dispatch lease (#2132), on the PostgreSQL clock. T: every lease write
 * sets `clock_timestamp() + T`. R: the delay from the end of one renewal
 * attempt to the start of the next. D: the deadline of one renewal attempt.
 * D < R and R + D ≤ T / 3 is a margin of the schedule, not a promise that the
 * owner's timers run. Read per call; production always gets the fallback.
 */
export function collabCommitLeaseTtlMs(): number {
  return vitestIntOr('COLLAB_COMMIT_LEASE_TTL_MS', 30_000);
}

export function collabCommitLeaseRenewMs(): number {
  return vitestIntOr('COLLAB_COMMIT_LEASE_RENEW_MS', 5_000);
}

export function collabCommitLeaseRenewDeadlineMs(): number {
  return vitestIntOr('COLLAB_COMMIT_LEASE_RENEW_DEADLINE_MS', 2_000);
}

/**
 * Delay before background marker retry `attempt` (from 0): 1 s
 * (`COLLAB_COMMIT_MARKER_RETRY_MS`, read per call so a test can change it),
 * doubling, capped at 30 s.
 */
function collabCommitMarkerRetryDelayMs(attempt: number): number {
  return Math.min(vitestIntOr('COLLAB_COMMIT_MARKER_RETRY_MS', 1_000) * 2 ** attempt, 30_000);
}

/**
 * Redis set of the intents of a page whose commit failed after dispatch while
 * their durable marker is not recorded. A set, not a value: a late write for
 * an earlier intent can only add its own member, never replace a later one's.
 */
export function collabCommitUnknownKey(pageId: number): string {
  return `collab:commit-unknown:${pageId}`;
}

export type CollabCommitState =
  | { state: 'none' }
  | { state: 'in_flight' | 'lease_expired' | 'unknown'; intentId: string };

/**
 * Durable state of a page's own collaborative commit, in one read. The intent
 * in question is the pending `collab.commit.confluence[.media]` of exactly this
 * page whose remote effect started and has no terminal result, or has one
 * recorded after the loss of its dispatch lease (#2132): a receipt that
 * arrives after a recorded loss does not re-open writing (P3). `none`: there
 * is no such intent. `unknown`: its owner marked the remote phase failed, a
 * recovery claimed it, the loss of its lease is recorded, or its owning
 * runtime is fenced or quiesced. `lease_expired`: none of these, and its
 * lease is at or before `clock_timestamp()`; this alone refuses nothing, the
 * caller decides the loss first. `in_flight` otherwise, also for a lease that
 * a process without #2132 left NULL: a healthy Save looks exactly like this.
 *
 * A caller that decides on the answer holds the page lifecycle lock on
 * `client`: the marker, the loss decision, every settlement and every join's
 * final step take it.
 */
export async function readCollabCommitState(client: PoolClient, pageId: number): Promise<CollabCommitState> {
  const result = await client.query<{ id: string; unknown: boolean; lease_expired: boolean }>(
    `SELECT i.id::text,
            (i.remote_effect_failed_at IS NOT NULL
              OR i.recovery_started_at IS NOT NULL
              OR i.remote_effect_lease_lost_at IS NOT NULL
              OR r.fenced_at IS NOT NULL
              OR r.quiesced_at IS NOT NULL) AS unknown,
            COALESCE(i.remote_effect_lease_expires_at <= clock_timestamp(), FALSE) AS lease_expired
       FROM page_write_intents i
       JOIN page_writer_runtimes r ON r.runtime_id = i.runtime_id
      WHERE i.status = 'pending'
        AND i.kind = ANY($2::text[])
        AND i.page_ids = ARRAY[$1]::integer[]
        AND i.remote_effect_started_at IS NOT NULL
        AND (i.remote_terminal_result IS NULL OR i.remote_effect_lease_lost_at IS NOT NULL)
      ORDER BY i.created_at, i.id
      LIMIT 1`,
    [pageId, COLLAB_COMMIT_INTENT_KINDS],
  );
  const row = result.rows[0];
  if (!row) return { state: 'none' };
  if (row.unknown) return { state: 'unknown', intentId: row.id };
  return { state: row.lease_expired ? 'lease_expired' : 'in_flight', intentId: row.id };
}

/** The page's own collaborative commit is unknown: nothing is applied and no join is admitted writable. */
export class CollabCommitUnknownError extends PageWriteError {
  readonly intentId: string;
  /** This very call recorded the loss of the intent's dispatch lease (#2132): it publishes the cue. */
  readonly leaseLossRecorded: boolean;

  constructor(intentId: string, leaseLossRecorded = false) {
    super(409, 'collab_commit_unknown', "The page's own collaborative Save has an unknown outcome");
    this.intentId = intentId;
    this.leaseLossRecorded = leaseLossRecorded;
  }
}

export function isCollabCommitUnknown(error: unknown): error is CollabCommitUnknownError {
  return error instanceof CollabCommitUnknownError;
}

/** Ends a fenced transaction so the Redis latch can be read outside every lock. */
class CollabCommitLatchLookupDue extends Error {
  readonly intentId: string;

  constructor(intentId: string) {
    super('The shared latch of a collaborative commit in flight must be read outside the transaction');
    this.intentId = intentId;
  }
}

/** Ends a fenced transaction without effect so the loss of an expired dispatch lease can be decided (#2132). */
class CollabCommitLeaseLossDue extends Error {
  readonly intentId: string;

  constructor(intentId: string) {
    super('The expired dispatch lease of a collaborative commit must be decided outside the transaction');
    this.intentId = intentId;
  }
}

/** The intents whose outcome this process declared unknown and has not yet proven durable. */
const localUnknownCollabCommits = new Set<string>();

/**
 * The latches that raise `in_flight` to `unknown` on one process while the
 * durable marker is missing. A latch names one intent and is ignored for any
 * other, so it can never outlive the commit it was set for.
 */
export type CollabCommitLatches = {
  /** This process declared the intent's outcome unknown (the owner's process-local set). */
  locallyUnknown: (intentId: string) => boolean;
  /**
   * Whether `collab:commit-unknown:<pageId>` names the intent. Absent,
   * unreadable and timed out are all `false`.
   */
  sharedLatchNames: (pageId: number, intentId: string) => Promise<boolean>;
};

/** What a room keeps of a cue or of a positive shared-latch read. */
export type CollabCommitRoomLatch = { unknownCommitIntentId: string | null };

/**
 * One Redis command with a real deadline. At the deadline the await is
 * abandoned and the command is aborted: one still queued in the client (a
 * connection that is down or reconnecting) is removed and never sent later.
 * One already written to the socket cannot be recalled, so every command sent
 * through here must be safe to arrive late.
 */
export async function withRedisCommandDeadline<T>(
  redis: RedisClientType,
  deadlineMs: number,
  command: (redis: RedisClientType) => Promise<T>,
): Promise<T> {
  const abort = new AbortController();
  const answer = command(redis.withAbortSignal(abort.signal) as RedisClientType);
  answer.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error('Redis did not answer in time'));
    }, deadlineMs);
    timer.unref();
  });
  try {
    return await Promise.race([answer, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

async function sharedCollabCommitLatchNames(pageId: number, intentId: string): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis) return false;
  try {
    return Number(await withRedisCommandDeadline(
      redis,
      COLLAB_COMMIT_LATCH_READ_MS,
      (client) => client.sIsMember(collabCommitUnknownKey(pageId), intentId),
    )) === 1;
  } catch {
    return false;
  }
}

export const processCollabCommitLatches: CollabCommitLatches = {
  locallyUnknown: (intentId) => localUnknownCollabCommits.has(intentId),
  sharedLatchNames: sharedCollabCommitLatchNames,
};

/**
 * Run `transaction` so that it decides on the effective state of the page's
 * own collaborative commit. `transaction` must call `assertKnown` on its
 * client while that client holds the page lifecycle lock and before it applies
 * or admits anything; it runs again after a shared-latch read or a loss
 * decision, so nothing before that call may have an effect.
 *
 * Effective state = durable state, raised from `in_flight` to `unknown` when
 * the process-local set, the room latch or the Redis key names the same
 * intent. The Redis key is read outside any transaction, bounded, and only
 * when the durable read answered `in_flight` and no other latch matched: the
 * transaction ends without an effect, the key is read, and the transaction
 * runs again. That sample, positive or negative, is bound to the intent it was
 * read for; a different intent in the next transaction starts over. A positive
 * sample stays as the room latch until the durable read shows another intent
 * or none.
 *
 * An expired dispatch lease (`lease_expired`, #2132) refuses nothing by
 * itself, and the process and room latches still refuse first. The
 * transaction ends without an effect, the serialized loss decision runs, and
 * the transaction runs again: it reads a recorded loss as `unknown`, or the
 * outcome that won against it (a receipt or settlement: `none`; a renewal or
 * later phase start: `in_flight`). A loss decision that cannot complete fails
 * the call as 503 `collab_state_unavailable`: neither a grant nor a latch.
 * Every extra round, lookup or loss decision, counts against
 * `COLLAB_COMMIT_LATCH_LOOKUPS`.
 *
 * Throws `CollabCommitUnknownError` when the effective state is `unknown`;
 * its `leaseLossRecorded` is true only when this call recorded the loss of
 * that intent.
 */
export async function withCollabCommitKnown<T>(
  pageId: number,
  room: CollabCommitRoomLatch,
  transaction: (assertKnown: (client: PoolClient) => Promise<void>) => Promise<T>,
  latches: CollabCommitLatches = processCollabCommitLatches,
): Promise<T> {
  const stateUnavailable = (): PageWriteError => new PageWriteError(
    503,
    'collab_state_unavailable',
    "The state of the page's own collaborative Save kept changing and could not be confirmed",
  );
  let sample: { intentId: string; latched: boolean } | null = null;
  let lossRecordedFor: string | null = null;
  for (let lookups = 0; ; lookups += 1) {
    const bound = sample;
    const assertKnown = async (client: PoolClient): Promise<void> => {
      const durable = await readCollabCommitState(client, pageId);
      if (durable.state === 'none') {
        room.unknownCommitIntentId = null;
        return;
      }
      if (room.unknownCommitIntentId !== null && room.unknownCommitIntentId !== durable.intentId) {
        room.unknownCommitIntentId = null;
      }
      if (
        durable.state === 'unknown'
        || latches.locallyUnknown(durable.intentId)
        || room.unknownCommitIntentId === durable.intentId
      ) throw new CollabCommitUnknownError(durable.intentId, lossRecordedFor === durable.intentId);
      if (durable.state === 'lease_expired') throw new CollabCommitLeaseLossDue(durable.intentId);
      if (bound?.intentId !== durable.intentId) throw new CollabCommitLatchLookupDue(durable.intentId);
      if (!bound.latched) return;
      room.unknownCommitIntentId = durable.intentId;
      throw new CollabCommitUnknownError(durable.intentId);
    };
    try {
      return await transaction(assertKnown);
    } catch (error) {
      if (error instanceof CollabCommitLeaseLossDue) {
        if (lookups >= COLLAB_COMMIT_LATCH_LOOKUPS) throw stateUnavailable();
        try {
          if (await decideCollabCommitLeaseLoss(pageId, error.intentId)) lossRecordedFor = error.intentId;
        } catch (cause) {
          logger.warn({ err: cause, pageId, intentId: error.intentId }, 'collab.commit_lease_decision_failed');
          throw stateUnavailable();
        }
        continue;
      }
      if (!(error instanceof CollabCommitLatchLookupDue)) throw error;
      if (lookups >= COLLAB_COMMIT_LATCH_LOOKUPS) throw stateUnavailable();
      sample = {
        intentId: error.intentId,
        latched: await latches.sharedLatchNames(pageId, error.intentId),
      };
    }
  }
}

/** What a bounded transaction rejects with when it did not answer before its deadline. */
type BoundedTransactionUnavailable = { reason: string; message: string };

const MARKER_UNAVAILABLE: BoundedTransactionUnavailable = {
  reason: 'collab_commit_marker_unavailable',
  message: 'The collaborative commit marker was not answered before its deadline',
};

/** Internal to the renewal and the loss decision: logged, or mapped to `collab_state_unavailable`. */
const LEASE_UNAVAILABLE: BoundedTransactionUnavailable = {
  reason: 'collab_commit_lease_unavailable',
  message: 'The dispatch lease of the collaborative Save was not answered before its deadline',
};

/**
 * One transaction with a deadline that covers pool checkout, every lock wait
 * and COMMIT. An attempt that has not answered by then is abandoned, never
 * awaited: its connection is destroyed, so PostgreSQL rolls back what had not
 * committed. A COMMIT whose answer was lost is found by the caller's next read.
 *
 * READ COMMITTED whatever the database default (#2132): each statement reads
 * after the lock it waited for. The server also ends the session once it sat
 * idle in the open transaction for the deadline, which frees its row and
 * advisory locks when the client vanished without the server noticing; a
 * statement in progress is bounded by the lock and statement timeouts, and a
 * COMMIT the server received commits whatever happens to its answer.
 */
async function inBoundedTransaction<T>(
  deadlineMs: number,
  operation: (client: PoolClient) => Promise<T>,
  unavailable: BoundedTransactionUnavailable = MARKER_UNAVAILABLE,
): Promise<T> {
  let client: PoolClient | undefined;
  let abandoned = false;
  let released = false;
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      if (client && !released) {
        released = true;
        client.release(true);
      }
      reject(new PageWriteError(503, unavailable.reason, unavailable.message));
    }, deadlineMs);
    timer.unref();
  });
  const attempt = (async (): Promise<T> => {
    const checkedOut = await getPool().connect();
    // A destroyed or broken connection also emits `error` on its client.
    const ignoreConnectionError = (): void => undefined;
    checkedOut.on('error', ignoreConnectionError);
    client = checkedOut;
    let broken = false;
    try {
      if (abandoned) throw new Error('The bounded transaction was abandoned before it began');
      await checkedOut.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      // The server gives up a lock wait, a statement and an idle open
      // transaction at the same deadline.
      await checkedOut.query(`SET LOCAL lock_timeout = '${Number(deadlineMs)}ms'`);
      await checkedOut.query(`SET LOCAL statement_timeout = '${Number(deadlineMs)}ms'`);
      await checkedOut.query(`SET LOCAL idle_in_transaction_session_timeout = '${Number(deadlineMs)}ms'`);
      const result = await operation(checkedOut);
      await checkedOut.query('COMMIT');
      return result;
    } catch (error) {
      if (!released) {
        try {
          await checkedOut.query('ROLLBACK');
        } catch {
          broken = true;
        }
      }
      throw error;
    } finally {
      if (!released) {
        released = true;
        checkedOut.off('error', ignoreConnectionError);
        checkedOut.release(broken ? true : undefined);
      }
    }
  })();
  attempt.catch(() => undefined);
  try {
    return await Promise.race([attempt, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The serialized loss decision of an expired dispatch lease (#2132). True
 * when this call recorded the loss; false when the intent no longer matched
 * (a renewal or later phase start revived the lease, a receipt or settlement
 * won, or another decision recorded the loss first); the caller's next read
 * tells which. Throws when it could not complete.
 *
 * Lock order: the deciding runtime's row (share, which must be neither fenced
 * nor quiesced), hierarchy share, the page lifecycle lock, then the intent
 * row, which the UPDATE locks and re-checks on its newest version. The owner's
 * runtime is not read: the lease is no fence of the owner. Not a local
 * operation: the runtime row lock already orders a loss before or after a
 * quiescence acknowledgement or fence of the deciding epoch, and a loss
 * settles nothing that a drain would wait for.
 */
async function decideCollabCommitLeaseLoss(pageId: number, intentId: string): Promise<boolean> {
  const decided = await inBoundedTransaction(collabCommitDeadlineMs(), async (client) => {
    await lockPageWriterRuntime(client, processRuntimeId);
    await lockPageLifecycle(client, [pageId]);
    return client.query<{ lease_expires_at: Date; lost_at: Date }>(
      `UPDATE page_write_intents
          SET remote_effect_lease_lost_at = clock_timestamp()
        WHERE id = $1
          AND page_ids = ARRAY[$2]::integer[]
          AND kind = ANY($3::text[])
          AND status = 'pending'
          AND remote_effect_started_at IS NOT NULL
          AND remote_terminal_result IS NULL
          AND remote_effect_lease_lost_at IS NULL
          AND remote_effect_lease_expires_at <= clock_timestamp()
        RETURNING remote_effect_lease_expires_at AS lease_expires_at, remote_effect_lease_lost_at AS lost_at`,
      [intentId, pageId, COLLAB_COMMIT_INTENT_KINDS],
    );
  }, LEASE_UNAVAILABLE);
  const lost = decided.rows[0];
  if (!lost) return false;
  logger.warn(
    { pageId, intentId, leaseExpiresAt: lost.lease_expires_at, lostAt: lost.lost_at },
    'collab.commit_lease_lost',
  );
  return true;
}

/*
 * The owner's renewal of a dispatch lease (#2132). A chain of attempts per
 * intent, each started R after the previous one ended, so attempts never
 * overlap. It is not a local operation and is never awaited by the Save: it
 * holds no drain, takes no page lock, and nothing of the Save waits for it.
 */
type CollabCommitLease = {
  intent: PageWriteIntent;
  timer: NodeJS.Timeout | null;
  stopped: boolean;
};

const collabCommitLeases = new Map<string, CollabCommitLease>();
/** Renewal attempts in flight. Tracked apart from the leases: a stop deletes the lease, not its attempt. */
const collabCommitLeaseAttempts = new Set<Promise<void>>();

/**
 * One renewal: a single-row UPDATE that takes only that row's lock and fires
 * no trigger. No unexpired requirement: an expired lease without a recorded
 * loss may still be renewed, because no refusal rests on it.
 */
function collabCommitLeaseRenewal(intent: PageWriteIntent): { text: string; values: unknown[] } {
  return {
    text: `UPDATE page_write_intents
          SET remote_effect_lease_expires_at = clock_timestamp() + $3::integer * interval '1 millisecond'
        WHERE id = $1
          AND runtime_id = $2
          AND status = 'pending'
          AND kind = ANY($4::text[])
          AND remote_effect_started_at IS NOT NULL
          AND remote_terminal_result IS NULL
          AND remote_effect_failed_at IS NULL
          AND recovery_started_at IS NULL
          AND remote_effect_lease_lost_at IS NULL`,
    values: [intent.id, intent.runtimeId, collabCommitLeaseTtlMs(), COLLAB_COMMIT_INTENT_KINDS],
  };
}

/** Idempotent while a chain runs, so a later media phase keeps it. After a stop, a later phase starts a new chain. */
function startCollabCommitLeaseRenewal(intent: PageWriteIntent): void {
  if (collabCommitLeases.has(intent.id)) return;
  const lease: CollabCommitLease = { intent, timer: null, stopped: false };
  collabCommitLeases.set(intent.id, lease);
  scheduleCollabCommitLeaseRenewal(lease);
}

function scheduleCollabCommitLeaseRenewal(lease: CollabCommitLease): void {
  if (lease.stopped) return;
  lease.timer = setTimeout(() => {
    lease.timer = null;
    const attempt = renewCollabCommitLease(lease);
    collabCommitLeaseAttempts.add(attempt);
    void attempt.finally(() => collabCommitLeaseAttempts.delete(attempt));
  }, collabCommitLeaseRenewMs());
  lease.timer.unref();
}

/** Synchronous: an attempt in flight finishes and schedules nothing more. */
function stopCollabCommitLease(lease: CollabCommitLease): void {
  lease.stopped = true;
  clearTimeout(lease.timer ?? undefined);
  lease.timer = null;
  if (collabCommitLeases.get(lease.intent.id) === lease) collabCommitLeases.delete(lease.intent.id);
}

function stopCollabCommitLeaseRenewal(intentId: string): void {
  const lease = collabCommitLeases.get(intentId);
  if (lease) stopCollabCommitLease(lease);
}

async function renewCollabCommitLease(lease: CollabCommitLease): Promise<void> {
  if (lease.stopped) return;
  const { intent } = lease;
  const pageId = intent.pageIds[0];
  try {
    const statement = collabCommitLeaseRenewal(intent);
    const renewed = await inBoundedTransaction(
      collabCommitLeaseRenewDeadlineMs(),
      (client) => client.query(statement.text, statement.values),
      LEASE_UNAVAILABLE,
    );
    if (renewed.rowCount === 1) {
      scheduleCollabCommitLeaseRenewal(lease);
      return;
    }
  } catch (error) {
    // Deadline, connection, lock or statement timeout: the Save is not touched.
    logger.warn({ err: error, intentId: intent.id, pageId }, 'collab.commit_lease_renewal_failed');
    scheduleCollabCommitLeaseRenewal(lease);
    return;
  }
  // The intent no longer has a lease to renew. One read, for the log only.
  stopCollabCommitLease(lease);
  try {
    const row = await inBoundedTransaction(collabCommitLeaseRenewDeadlineMs(), (client) => client.query<{
      status: string;
      lost_at: Date | null;
    }>(
      'SELECT status, remote_effect_lease_lost_at AS lost_at FROM page_write_intents WHERE id = $1',
      [intent.id],
    ), LEASE_UNAVAILABLE);
    const current = row.rows[0];
    if (current?.status === 'pending' && current.lost_at) {
      logger.warn({ intentId: intent.id, pageId, lostAt: current.lost_at }, 'collab.commit_lease_renewal_refused');
      return;
    }
    logger.debug({ intentId: intent.id, pageId, status: current?.status ?? null }, 'collab.commit_lease_renewal_ended');
  } catch (error) {
    logger.debug({ err: error, intentId: intent.id, pageId }, 'collab.commit_lease_renewal_ended');
  }
}

/** The intents whose lease renewal chain runs, and the renewal attempts in flight. */
export function _collabCommitLeaseRenewalsForTest(): { running: string[]; inFlight: number } {
  return { running: [...collabCommitLeases.keys()], inFlight: collabCommitLeaseAttempts.size };
}

/** The exact renewal statement for `intent`, so a test can run it in a transaction it controls. */
export function _collabCommitLeaseRenewalStatementForTest(intent: PageWriteIntent): { text: string; values: unknown[] } {
  return collabCommitLeaseRenewal(intent);
}

type CollabCommitMarkerOutcome =
  /** The committed row carries the marker. */
  | 'marked'
  /** The intent settled or is not, or no longer, this runtime's dispatched commit without a terminal result. */
  | 'obsolete';

/**
 * One marker attempt and its proof. Lock order: runtime epoch, page lifecycle,
 * then the intent row; the runtime row is never locked after the lifecycle.
 * The UPDATE matches the exact intent in the exact state the marker describes,
 * so a repeat changes nothing, and the outcome is taken from a fresh read of
 * the committed row, never from the transaction's own answer: that covers a
 * COMMIT whose acknowledgment was lost. Rejects while the marker is neither
 * proven nor moot.
 */
async function attemptCollabCommitMarker(intent: PageWriteIntent): Promise<CollabCommitMarkerOutcome> {
  const deadlineMs = collabCommitDeadlineMs();
  beginLocalOperation(true);
  try {
    let failure: unknown = null;
    try {
      await inBoundedTransaction(deadlineMs, async (client) => {
        const runtime = await client.query<{ fenced_at: Date | null; quiesced_at: Date | null }>(
          `SELECT fenced_at, quiesced_at
             FROM page_writer_runtimes
            WHERE runtime_id = $1
            FOR SHARE`,
          [intent.runtimeId],
        );
        // A fenced or quiesced epoch writes nothing more. Its row already
        // makes every reader see this commit as unknown.
        if (!runtime.rows[0] || runtime.rows[0].fenced_at || runtime.rows[0].quiesced_at) return;
        await lockPageLifecycle(client, intent.pageIds);
        await client.query(
          `UPDATE page_write_intents
              SET remote_effect_failed_at = NOW()
            WHERE id = $1
              AND runtime_id = $2
              AND kind = ANY($3::text[])
              AND page_ids = $4::integer[]
              AND status = 'pending'
              AND remote_effect_started_at IS NOT NULL
              AND remote_terminal_result IS NULL
              AND remote_effect_failed_at IS NULL`,
          [intent.id, intent.runtimeId, COLLAB_COMMIT_INTENT_KINDS, intent.pageIds],
        );
      });
    } catch (error) {
      failure = error;
    }
    const proof = await inBoundedTransaction(deadlineMs, (client) => client.query<{
      status: string;
      runtime_id: string;
      own_commit: boolean;
      started: boolean;
      terminal: boolean;
      marked: boolean;
      retired: boolean;
    }>(
      `SELECT i.status, i.runtime_id,
              (i.kind = ANY($2::text[]) AND i.page_ids = $3::integer[]) AS own_commit,
              i.remote_effect_started_at IS NOT NULL AS started,
              i.remote_terminal_result IS NOT NULL AS terminal,
              i.remote_effect_failed_at IS NOT NULL AS marked,
              (r.fenced_at IS NOT NULL OR r.quiesced_at IS NOT NULL) AS retired
         FROM page_write_intents i
         JOIN page_writer_runtimes r ON r.runtime_id = i.runtime_id
        WHERE i.id = $1`,
      [intent.id, COLLAB_COMMIT_INTENT_KINDS, intent.pageIds],
    ));
    const row = proof.rows[0];
    // Identity first: the row must still be this runtime's commit of this page.
    if (
      !row || row.status !== 'pending' || !row.own_commit || row.runtime_id !== intent.runtimeId
    ) return 'obsolete';
    if (row.marked) return 'marked';
    if (!row.started || row.terminal || row.retired) return 'obsolete';
    throw failure ?? new PageWriteError(
      409,
      'collab_commit_marker_unavailable',
      'The collaborative commit marker was not recorded',
    );
  } finally {
    finishLocalOperation();
  }
}

type UnknownCollabCommit = {
  intent: PageWriteIntent;
  publishCue: () => void;
  /** `pending` until the marker is proven or has nothing left to describe. */
  outcome: 'pending' | CollabCommitMarkerOutcome;
  /** A write of the Redis latch was attempted; it may have landed without an answer. */
  sharedLatchAttempted: boolean;
  sharedLatchConfirmed: boolean;
  retryAttempt: number;
  retryTimer: NodeJS.Timeout | null;
  /**
   * The Save route attempted the release of its request admission, whether
   * that succeeded or was deferred. No cue is published before, also not by a
   * background retry.
   */
  cueGateOpen: boolean;
  /** The declaration was withdrawn; whatever it still has in flight does nothing more. */
  cancelled: boolean;
};

/** Declarations whose marker is not settled yet; the background retry keeps them for the life of the process. */
const unknownCollabCommits = new Map<string, UnknownCollabCommit>();
/** Marker work in flight (immediate attempts or one background retry), by declaration. */
const unknownCollabCommitRuns = new Map<Promise<void>, UnknownCollabCommit>();

function isWithdrawn(owner: UnknownCollabCommit): boolean {
  return owner.cancelled || unknownCollabCommits.get(owner.intent.id) !== owner;
}

function trackUnknownCollabCommitRun(owner: UnknownCollabCommit, run: Promise<void>): Promise<void> {
  unknownCollabCommitRuns.set(run, owner);
  void run.finally(() => unknownCollabCommitRuns.delete(run)).catch(() => undefined);
  return run;
}

function cueUnknownCollabCommit(owner: UnknownCollabCommit): void {
  if (owner.cancelled || !owner.cueGateOpen) return;
  try {
    owner.publishCue();
  } catch (error) {
    logger.warn({ err: error, intentId: owner.intent.id }, 'collab.commit_unknown_cue_failed');
  }
}

/**
 * Best effort: without the marker, this member is how another process learns
 * of the failed commit. It is added to a set, so a write that arrives late,
 * after a later Save of the page latched its own intent, replaces nothing.
 */
async function writeSharedCollabCommitLatch(owner: UnknownCollabCommit): Promise<void> {
  owner.sharedLatchAttempted = true;
  try {
    const redis = getRedisClient();
    if (!redis) throw new Error('Redis is not available');
    await withRedisCommandDeadline(
      redis,
      collabCommitDeadlineMs(),
      (client) => client.sAdd(collabCommitUnknownKey(owner.intent.pageIds[0]!), owner.intent.id),
    );
    owner.sharedLatchConfirmed = true;
  } catch (error) {
    logger.warn({ err: error, intentId: owner.intent.id }, 'collab.commit_unknown_latch_failed');
  }
}

/** Removes this intent's member only: a later intent's latch under the same key is never touched. */
async function releaseSharedCollabCommitLatch(owner: UnknownCollabCommit): Promise<void> {
  if (!owner.sharedLatchAttempted) return;
  try {
    const redis = getRedisClient();
    if (!redis) throw new Error('Redis is not available');
    await withRedisCommandDeadline(
      redis,
      collabCommitDeadlineMs(),
      (client) => client.sRem(collabCommitUnknownKey(owner.intent.pageIds[0]!), owner.intent.id),
    );
  } catch (error) {
    // A leftover member names a marked or settled intent and is ignored by every reader.
    logger.debug({ err: error, intentId: owner.intent.id }, 'collab.commit_unknown_latch_release_failed');
  }
}

/**
 * Reclaims members of a page's latch set that the durable state proves
 * obsolete: their intent is settled, or no such intent exists. Each owner
 * removes only its own member, so a member whose owner stopped after the
 * write, or whose write landed after the owner's cleanup, would otherwise
 * stay for good. An intent never returns to `pending`, so a member removed
 * here can never be the current one again. The member of a pending intent
 * stays, however long its marker is delayed.
 *
 * Runs where an owner has just read the committed intent row, so PostgreSQL
 * answers. Best effort and bounded: one sample of the set, one read, one
 * removal.
 */
async function pruneSharedCollabCommitLatches(pageId: number): Promise<void> {
  try {
    const redis = getRedisClient();
    if (!redis) return;
    const key = collabCommitUnknownKey(pageId);
    const members = await withRedisCommandDeadline(
      redis,
      COLLAB_COMMIT_LATCH_READ_MS,
      (client) => client.sRandMemberCount(key, COLLAB_COMMIT_LATCH_PRUNE_MEMBERS),
    );
    if (members.length === 0) return;
    const intentIds = members.filter((member) => INTENT_ID_PATTERN.test(member));
    const pending = new Set<string>();
    if (intentIds.length > 0) {
      const rows = await inBoundedTransaction(collabCommitDeadlineMs(), (client) => client.query<{ id: string }>(
        `SELECT id FROM page_write_intents WHERE id = ANY($1::uuid[]) AND status = 'pending'`,
        [intentIds],
      ));
      for (const row of rows.rows) pending.add(row.id);
    }
    const obsolete = members.filter((member) => !pending.has(member.toLowerCase()));
    if (obsolete.length === 0) return;
    await withRedisCommandDeadline(redis, collabCommitDeadlineMs(), (client) => client.sRem(key, obsolete));
  } catch (error) {
    // Nothing was reclaimed. A stale member is ignored by every reader.
    logger.debug({ err: error, pageId }, 'collab.commit_unknown_latch_prune_failed');
  }
}

/** One marker attempt; true once nothing is left to record. */
async function settleUnknownCollabCommitMarker(owner: UnknownCollabCommit): Promise<boolean> {
  let outcome: CollabCommitMarkerOutcome;
  try {
    outcome = await attemptCollabCommitMarker(owner.intent);
  } catch (error) {
    logger.warn({ err: error, intentId: owner.intent.id }, 'collab.commit_unknown_marker_failed');
    return false;
  }
  if (owner.cancelled) return true;
  owner.outcome = outcome;
  if (outcome === 'marked' && localIntentEffects.get(owner.intent.id) === 'succeeded') {
    // A finished upload phase whose next phase can no longer run. With the
    // marker proven, the original runtime neither reissues it nor keeps its
    // drain gate closed for it. The intent stays pending; a `running` effect
    // is never touched.
    localIntentFailedRemotePhases.add(owner.intent.id);
    setLocalIntentEffect(owner.intent.id, 'failed');
  }
  // The committed row now answers for itself. The Redis member goes first and
  // the process latch last, so this process is never the one without a latch.
  await releaseSharedCollabCommitLatch(owner);
  if (owner.cancelled) return true;
  unknownCollabCommits.delete(owner.intent.id);
  localUnknownCollabCommits.delete(owner.intent.id);
  logger.info({ intentId: owner.intent.id, pageId: owner.intent.pageIds[0], outcome }, 'collab.commit_unknown_marker');
  // Leftovers of earlier Saves of this page, whose owners could not remove
  // them. Not awaited by the caller: the Save's answer and a late cue do not
  // wait for it. A reset does.
  void trackUnknownCollabCommitRun(owner, pruneSharedCollabCommitLatches(owner.intent.pageIds[0]!));
  return true;
}

function scheduleUnknownCollabCommitRetry(owner: UnknownCollabCommit): void {
  const delayMs = collabCommitMarkerRetryDelayMs(owner.retryAttempt);
  owner.retryAttempt += 1;
  owner.retryTimer = setTimeout(() => {
    owner.retryTimer = null;
    void trackUnknownCollabCommitRun(owner, retryUnknownCollabCommitMarker(owner));
  }, delayMs);
  owner.retryTimer.unref();
}

async function retryUnknownCollabCommitMarker(owner: UnknownCollabCommit): Promise<void> {
  if (isWithdrawn(owner)) return;
  // Without the marker the cue is the only prompt another process gets.
  cueUnknownCollabCommit(owner);
  if (await settleUnknownCollabCommitMarker(owner)) {
    if (owner.outcome === 'marked') cueUnknownCollabCommit(owner);
    return;
  }
  if (isWithdrawn(owner)) return;
  if (!owner.sharedLatchConfirmed) await writeSharedCollabCommitLatch(owner);
  if (isWithdrawn(owner)) return;
  scheduleUnknownCollabCommitRetry(owner);
}

async function recordUnknownCollabCommitMarker(owner: UnknownCollabCommit): Promise<void> {
  for (let attempt = 0; attempt < COLLAB_COMMIT_MARKER_ATTEMPTS; attempt += 1) {
    if (await settleUnknownCollabCommitMarker(owner)) return;
    if (isWithdrawn(owner)) return;
  }
  await writeSharedCollabCommitLatch(owner);
  if (!isWithdrawn(owner)) scheduleUnknownCollabCommitRetry(owner);
}

export type CollabCommitUnknownDeclaration = {
  /**
   * Record the durable marker: up to three immediate attempts, each with its
   * own deadline. Without a proven marker the Redis latch is written and the
   * attempts continue in the background, with capped backoff, for the life of
   * the process. Never rejects.
   */
  record: () => Promise<void>;
  /**
   * Open the cue gate and publish the cue. The Save route calls this once its
   * request-admission release was attempted, whether that succeeded or was
   * deferred. Until then nothing is published, also not by a background
   * retry; a marker that was proven meanwhile is announced here.
   */
  announce: () => void;
};

/**
 * The owning runtime's own remote phase of a collaborative commit ended
 * without a terminal result. Synchronously, before the first await of the
 * caller, every fence of this process treats `intent` as unknown, and the
 * intent's dispatch lease is no longer renewed (#2132), also for an orphaned
 * upload continuation.
 *
 * `publishCue` must not block: once `announce` opened the gate it is repeated
 * on every background retry and once more after a late marker success.
 */
export function declareCollabCommitUnknown(
  intent: PageWriteIntent,
  publishCue: () => void,
): CollabCommitUnknownDeclaration {
  localUnknownCollabCommits.add(intent.id);
  stopCollabCommitLeaseRenewal(intent.id);
  const owner: UnknownCollabCommit = unknownCollabCommits.get(intent.id) ?? {
    intent,
    publishCue,
    outcome: 'pending',
    sharedLatchAttempted: false,
    sharedLatchConfirmed: false,
    retryAttempt: 0,
    retryTimer: null,
    cueGateOpen: false,
    cancelled: false,
  };
  unknownCollabCommits.set(intent.id, owner);
  return {
    record: async () => {
      if (owner.outcome !== 'pending' || owner.retryTimer) return;
      await trackUnknownCollabCommitRun(owner, recordUnknownCollabCommitMarker(owner));
    },
    announce: () => {
      owner.cueGateOpen = true;
      if (owner.outcome !== 'obsolete') cueUnknownCollabCommit(owner);
    },
  };
}

/**
 * Whether this runtime's drain gate still waits for the intent's own effect:
 * one that is running, or a finished phase whose continuation it still owns.
 */
export function pageWriteIntentHoldsDrain(intentId: string): boolean {
  const state = localIntentEffects.get(intentId);
  return state === 'running' || state === 'succeeded';
}

/**
 * Withdraw every declaration and stop every lease renewal, and wait for the
 * marker work and renewal attempts that were in flight: afterwards nothing of
 * an earlier test publishes a cue, schedules a retry or a renewal, or writes
 * to PostgreSQL or Redis.
 */
export async function _resetCollabCommitUnknownForTest(): Promise<void> {
  for (const owner of [...unknownCollabCommits.values(), ...unknownCollabCommitRuns.values()]) {
    owner.cancelled = true;
    clearTimeout(owner.retryTimer ?? undefined);
    owner.retryTimer = null;
  }
  unknownCollabCommits.clear();
  localUnknownCollabCommits.clear();
  for (const lease of [...collabCommitLeases.values()]) stopCollabCommitLease(lease);
  await Promise.allSettled([...unknownCollabCommitRuns.keys(), ...collabCommitLeaseAttempts]);
}

export async function getPageWriterRuntimeId(): Promise<string> {
  if (!processRuntimeRegistration) {
    processRuntimeRegistration = registerRuntime(processRuntimeId)
      .then(() => processRuntimeId)
      .catch((error) => {
        processRuntimeRegistration = undefined;
        throw error;
      });
  }
  return processRuntimeRegistration;
}

/**
 * Close this process epoch's external-effect/admission gate, drain all work it
 * can still start, and durably acknowledge quiescence.  This is intentionally
 * irreversible for the process lifetime.
 */
export async function quiescePageWriterRuntime(
  authorization: PageWriteRecoveryAuthorization,
): Promise<RuntimeQuiescenceAcknowledgment> {
  const reason = authorization.reason.trim();
  if (reason.length < 10 || authorization.reason.length > 1000) {
    throw new PageWriteError(
      400,
      'invalid_quiescence_reason',
      'Runtime quiescence reason must be 10 to 1000 characters',
    );
  }
  const runtimeId = await getPageWriterRuntimeId();

  // Refuse an epoch this process must not drain before closing the local gate:
  // closing it is irreversible, and `waitForQuiescentRuntime` can never finish
  // once an upgrade-retired epoch's admissions can no longer be released. The
  // transaction below re-reads this state under the runtime row lock.
  const durableState = await getPool().query<{
    fenced_at: Date | null;
    quiesced_at: Date | null;
    quiescence_ack: string | null;
  }>(
    `SELECT fenced_at, quiesced_at, quiescence_ack
       FROM page_writer_runtimes
      WHERE runtime_id = $1`,
    [runtimeId],
  );
  if (!durableState.rows[0]) {
    throw new PageWriteError(409, 'runtime_unknown', 'The writer runtime is not registered');
  }
  if (durableState.rows[0].fenced_at) {
    throw new PageWriteError(409, 'runtime_fenced', 'This writer runtime has been permanently fenced');
  }
  if (durableState.rows[0].quiesced_at && !durableState.rows[0].quiescence_ack) {
    throw new PageWriteError(
      409,
      'runtime_upgrade_retired',
      'This writer epoch was retired by a schema upgrade and has no owner acknowledgment',
    );
  }

  // Accept and durably record the retirement request while the actor's admin
  // row is SHARE-locked. Only a committed request may close the process gate.
  await inTransaction(async (client) => {
    await assertActiveRecoveryAdmin(client, authorization.actorId);
    await client.query(
      `INSERT INTO audit_log
         (user_id, action, resource_type, resource_id, metadata, ip_address, user_agent)
       VALUES ($1, 'ADMIN_ACTION', 'page_writer_runtime', $2, $3::jsonb, $4, $5)`,
      [
        authorization.actorId,
        runtimeId,
        JSON.stringify({ action: 'page_writer_quiesce_requested', reason }),
        authorization.ipAddress ?? null,
        authorization.userAgent ?? null,
      ],
    );
  });

  processAcceptingEffects = false;
  await waitForQuiescentRuntime(runtimeId, authorization.actorId);

  const acknowledgmentId = await inTransaction(async (client) => {
    const current = await client.query<{
      fenced_at: Date | null;
      quiesced_at: Date | null;
      quiescence_ack: string | null;
    }>(
      `SELECT fenced_at, quiesced_at, quiescence_ack
         FROM page_writer_runtimes
        WHERE runtime_id = $1
        FOR UPDATE`,
      [runtimeId],
    );
    if (!current.rows[0]) {
      throw new PageWriteError(409, 'runtime_unknown', 'The writer runtime is not registered');
    }
    if (current.rows[0].fenced_at) {
      throw new PageWriteError(409, 'runtime_fenced', 'This writer runtime has been permanently fenced');
    }
    // A schema upgrade can close an epoch's gate without an owner
    // acknowledgment (`upgrade_retired_at`, migration 151b). Never answer with
    // an acknowledgment that was not stored: the owner_ack fence that follows
    // would fail, after this call had claimed success.
    if (current.rows[0].quiesced_at && !current.rows[0].quiescence_ack) {
      throw new PageWriteError(
        409,
        'runtime_upgrade_retired',
        'This writer epoch was retired by a schema upgrade and has no owner acknowledgment',
      );
    }
    const activeAdmissions = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM page_runtime_admissions
          WHERE runtime_id = $1 AND released_at IS NULL
       ) AS exists`,
      [runtimeId],
    );
    if (activeAdmissions.rows[0]?.exists) {
      throw new PageWriteError(
        409,
        'runtime_admissions_active',
        'The runtime cannot acknowledge quiescence while a writable admission remains',
      );
    }
    // The runtime UPDATE lock excludes every effect-start marker while this
    // transaction cancels only DB-proven no-start reservations. In particular,
    // an intent reserved by a caller-owned transaction cannot commit behind
    // this check and become executable after the acknowledgment.
    const noStartTargets = await client.query<{ page_id: number }>(
      `SELECT DISTINCT page_id
         FROM (
           SELECT unnest(page_ids) AS page_id
             FROM page_write_intents
            WHERE runtime_id = $1
              AND status = 'pending'
              AND effect_started_at IS NULL
              AND recovery_started_at IS NULL
         ) targets
        ORDER BY page_id`,
      [runtimeId],
    );
    if (noStartTargets.rows.length > 0) {
      await lockPageLifecycle(client, noStartTargets.rows.map((target) => target.page_id));
    }
    // The actor may have been demoted or deactivated while this process
    // drained. Hold the user row through cancellation and acknowledgment.
    await assertActiveRecoveryAdmin(client, authorization.actorId);
    await client.query(
      `UPDATE page_write_intents
          SET status = 'cancelled', settled_at = NOW(), settled_by = $2,
              settlement_reason = 'before_effect',
              settlement_proof = '{"assertion":"no_io_began"}'::jsonb
        WHERE runtime_id = $1
          AND status = 'pending'
          AND effect_started_at IS NULL
          AND recovery_started_at IS NULL`,
      [runtimeId, authorization.actorId],
    );
    if (current.rows[0].quiescence_ack) return current.rows[0].quiescence_ack;
    const ack = randomUUID();
    const acknowledged = await client.query(
      `UPDATE page_writer_runtimes
          SET quiesced_at = NOW(), quiescence_ack = $2
        WHERE runtime_id = $1 AND quiesced_at IS NULL`,
      [runtimeId, ack],
    );
    if (acknowledged.rowCount !== 1) {
      throw new PageWriteError(
        409,
        'runtime_quiescence_conflict',
        'The runtime retired before this acknowledgment was stored',
      );
    }
    return ack;
  });
  return {
    runtimeId,
    acknowledgmentId,
    deploymentIdentity: publicDeploymentIdentity(await processDeploymentIdentity) as {
      host: string;
      pid: number;
      startedAt: string;
    },
  };
}

/** Called by freeze while it holds the page lifecycle lock. */
export async function assertPageFreezeIdle(client: PoolClient, pageId: number): Promise<void> {
  const [intent, admission] = await Promise.all([
    client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM page_write_intents
          WHERE status = 'pending' AND page_ids && ARRAY[$1]::integer[]
       ) AS exists`,
      [pageId],
    ),
    client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM page_runtime_admissions
          WHERE page_id = $1 AND released_at IS NULL
       ) AS exists`,
      [pageId],
    ),
  ]);
  if (intent.rows[0]?.exists || admission.rows[0]?.exists) {
    throw new PageWriteError(409, 'freeze_busy', 'The page has an active writer or unresolved effect');
  }
}

export type PageWriterFenceRequest = {
  runtimeId: string;
  actorId: string;
  reason: string;
} & (
  | { mode: 'owner_ack'; acknowledgmentId: string }
  | { mode: 'durable_no_started_effects' }
  | { mode: 'verified_local_termination' }
);

/**
 * Permanently fence one writer epoch. Owner acknowledgement is the graceful
 * path. A crashed runtime without started work can instead be fenced from
 * server-owned durable evidence: the runtime row is locked before its page
 * lifecycle locks, so either an effect-start/reservation commits first and is
 * observed here, or this fence commits first and the late writer is refused.
 * A started effect additionally requires independently verified local process
 * death; its intent remains pending for the kind-specific reconciler.
 */
export async function fencePageWriterRuntime(
  input: PageWriterFenceRequest,
): Promise<{ unresolvedIntents: number }> {
  if (input.reason.trim().length < 10 || input.reason.length > 1000) {
    throw new PageWriteError(400, 'invalid_fence_reason', 'Runtime fence reason must be 10 to 1000 characters');
  }
  return inTransaction(async (client) => {
    const runtime = await client.query<{
      fenced_at: Date | null;
      quiescence_ack: string | null;
      deployment_identity: Record<string, unknown>;
    }>(
      `SELECT fenced_at, quiescence_ack::text, deployment_identity
         FROM page_writer_runtimes
        WHERE runtime_id = $1
        FOR UPDATE`,
      [input.runtimeId],
    );
    const row = runtime.rows[0];
    if (!row) {
      throw new PageWriteError(404, 'runtime_unknown', 'The writer runtime is not registered');
    }

    if (input.mode === 'owner_ack') {
      if (!row.quiescence_ack || row.quiescence_ack !== input.acknowledgmentId) {
        throw new PageWriteError(
          409,
          'runtime_not_quiesced',
          'The owning process has not acknowledged this exact quiescent epoch',
        );
      }
      const activeAdmissions = await client.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM page_runtime_admissions
            WHERE runtime_id = $1 AND released_at IS NULL
         ) AS exists`,
        [input.runtimeId],
      );
      if (activeAdmissions.rows[0]?.exists) {
        throw new PageWriteError(
          409,
          'runtime_admissions_active',
          'Durable writable admissions still prevent owner-acknowledged fencing',
        );
      }
    } else if (input.mode === 'durable_no_started_effects') {
      const started = await client.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM page_write_intents
            WHERE runtime_id = $1
              AND status = 'pending'
              AND (effect_started_at IS NOT NULL OR recovery_started_at IS NOT NULL)
         ) AS exists`,
        [input.runtimeId],
      );
      if (started.rows[0]?.exists) {
        throw new PageWriteError(
          409,
          'runtime_effects_started',
          'The runtime has started work; durable no-start evidence cannot fence it',
        );
      }
    } else if (!(await verifyLocalPageWriterTermination(row.deployment_identity))) {
      throw new PageWriteError(
        409,
        'runtime_termination_unverified',
        'This server cannot independently verify that the original local writer process terminated',
      );
    }

    const targetResult = await client.query<{ page_id: number }>(
      `SELECT DISTINCT page_id
         FROM (
           SELECT unnest(page_ids) AS page_id
             FROM page_write_intents
            WHERE runtime_id = $1 AND status = 'pending'
           UNION ALL
           SELECT page_id
             FROM page_runtime_admissions
            WHERE runtime_id = $1 AND released_at IS NULL
         ) targets
        ORDER BY page_id`,
      [input.runtimeId],
    );
    const targets = targetResult.rows.map((target) => target.page_id);
    if (targets.length > 0) await lockPageLifecycle(client, targets);
    await assertActiveRecoveryAdmin(client, input.actorId);

    if (!row.fenced_at) {
      const fenceProof =
        input.mode === 'owner_ack'
          ? {
              kind: 'owner_quiescence_ack',
              acknowledgmentId: input.acknowledgmentId,
              deploymentIdentity: publicDeploymentIdentity(row.deployment_identity),
            }
          : {
              kind: input.mode,
              deploymentIdentity: publicDeploymentIdentity(row.deployment_identity),
            };
      await client.query(
        `UPDATE page_writer_runtimes
            SET fenced_at = NOW(), fenced_by = $2, fence_reason = $3, fence_proof = $4::jsonb
          WHERE runtime_id = $1 AND fenced_at IS NULL`,
        [input.runtimeId, input.actorId, input.reason.trim(), JSON.stringify(fenceProof)],
      );
    }

    if (input.mode !== 'owner_ack') {
      await client.query(
        `UPDATE page_write_intents
            SET status = 'cancelled',
                settled_at = NOW(),
                settled_by = $2,
                settlement_reason = 'runtime_fenced_before_effect',
                settlement_proof = jsonb_build_object('assertion', $3::text)
          WHERE runtime_id = $1
            AND status = 'pending'
            AND effect_started_at IS NULL
            AND recovery_started_at IS NULL`,
        [input.runtimeId, input.actorId, input.mode],
      );
      await client.query(
        `UPDATE page_runtime_admissions
            SET released_at = NOW(), release_kind = 'runtime_fenced'
          WHERE runtime_id = $1 AND released_at IS NULL`,
        [input.runtimeId],
      );
    }

    const unresolved = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM page_write_intents
        WHERE runtime_id = $1 AND status = 'pending'`,
      [input.runtimeId],
    );
    return { unresolvedIntents: Number(unresolved.rows[0]?.count ?? '0') };
  });
}

/**
 * Run a reconciler's post-commit side effect. The settlement is already
 * durable, so — like the delete routes' per-id `Promise.allSettled` — a failure
 * must neither skip the rest of the publication nor report a settled intent as
 * a failed recovery.
 */
async function runAfterSettlement(
  intentId: string,
  afterCommit: (() => void | Promise<void>) | undefined,
): Promise<void> {
  if (!afterCommit) return;
  const [outcome] = await Promise.allSettled([Promise.resolve().then(afterCommit)]);
  if (outcome.status === 'rejected') {
    logger.warn(
      { err: outcome.reason, intentId },
      'page-write recovery: a post-settlement side effect failed after the intent settled',
    );
  }
}

/**
 * Reconcile an unknown I/O outcome after the original runtime has a
 * server-proven fence. The proof comes only from trusted server code registered
 * for the closed intent kind; HTTP callers can supply neither a verifier nor a
 * proof object.
 *
 * Remote conditional recovery is read-only: it observes exact provider
 * history at expected version E+1 and compares its canonical state digest.
 * Unversioned remote mutations are terminal-only and can never enter this
 * recovery path: losing durability after their response remains unresolved.
 */
export async function reconcilePageWriteIntent(
  intentId: string,
  authorization: Pick<PageWriteRecoveryAuthorization, 'actorId' | 'reason'>,
): Promise<{ intentId: string; status: 'reconciled_applied' | 'reconciled_not_applied' }> {
  const previousRecoveryState = localRecoveries.get(intentId);
  if (previousRecoveryState === 'running') {
    throw new PageWriteError(409, 'intent_recovery_running', 'This runtime is already reconciling the intent');
  }
  beginLocalOperation(false);
  localRecoveries.set(intentId, 'running');
  let recoveryClaimed = false;
  try {
    if (authorization.reason.trim().length < 10 || authorization.reason.length > 1000) {
      throw new PageWriteError(400, 'invalid_reconciliation_reason', 'Reconciliation reason must be 10 to 1000 characters');
    }
    localRecoveryAdmins.set(intentId, authorization.actorId);
    const discovered = await getPool().query<IntentRow>(
      `SELECT id, runtime_id, kind, actor_id, page_ids, revisions, deleted_page_ids, recovery_mode,
              effect, effect_started_at, effect_finished_at, remote_effect_started_at, recovery_started_at,
              remote_effects_completed_at, remote_terminal_result, cache_invalidation_pending,
              recovery_history, status, created_at
         FROM page_write_intents WHERE id = $1`,
      [intentId],
    );
    if (!discovered.rows[0]) {
      throw new PageWriteError(404, 'intent_not_found', 'The write intent does not exist');
    }
    const discoveredIntent = discovered.rows[0];
    const knownGeneratedPrefix = isGeneratedLabelIntent(discoveredIntent)
      && await acknowledgedGeneratedLabelPrefix(getPool(), intentId) !== null;
    if (
      discoveredIntent.recovery_mode === 'remote_terminal_only' &&
      discoveredIntent.remote_effect_started_at !== null &&
      discoveredIntent.remote_effects_completed_at === null && !knownGeneratedPrefix
    ) {
      throw new PageWriteError(
        409,
        'intent_outcome_unrecoverable',
        'The unversioned remote mutation has no durable terminal response and must remain unresolved',
      );
    }
    const verifier = intentReconcilers.get(discoveredIntent.kind as IntentKind);
    if (!verifier) {
      throw new PageWriteError(
        409,
        'intent_reconciler_unavailable',
        'No trusted server reconciler is registered for this intent kind',
      );
    }
    const token = intentFromRow(discovered.rows[0]);
  
    const currentRuntimeId = await getPageWriterRuntimeId();
    const retryingHere = token.runtimeId === currentRuntimeId && previousRecoveryState === 'failed';
    const recoveryToken = await inTransaction(async (client) => {
      await lockPageWriterRuntime(client, currentRuntimeId);
      if (!retryingHere) {
        const oldRuntime = await client.query<{ fenced_at: Date | null }>(
          `SELECT fenced_at FROM page_writer_runtimes WHERE runtime_id = $1 FOR SHARE`,
          [token.runtimeId],
        );
        if (!oldRuntime.rows[0]?.fenced_at) {
          throw new PageWriteError(409, 'runtime_not_safely_fenced', 'A server-proven original runtime fence is required');
        }
      }
      await lockPageLifecycle(client, token.pageIds);
      const durable = await loadPendingIntentForUpdate(client, token);
      const rows = await loadPageStates(client, durable.page_ids, true, isRootCreateIntent(durable));
      const liveIds = new Set(rows.map((row) => row.id));
      const missingIds = durable.page_ids
        .filter((pageId) => !liveIds.has(pageId))
        .sort((a, b) => a - b);
      const durablyDeleted = [...durable.deleted_page_ids].sort((a, b) => a - b);
      if (
        missingIds.length !== durablyDeleted.length ||
        missingIds.some((pageId, index) => pageId !== durablyDeleted[index])
      ) {
        throw new PageWriteError(
          409,
          'intent_deletion_tombstone_mismatch',
          'A missing page was not deleted by this durable write intent',
        );
      }
      assertIntentTargetState(rows, durable);
      assertExpectedRevisions(rows, intentFromRow(durable).revisions);
      await assertNoCompetingIntent(client, durable.page_ids, durable.id);
      await assertActiveRecoveryAdmin(client, authorization.actorId);
      // Every fence and authorization check above has passed and nothing is
      // written yet: a runtime that cannot verify this intent must not become
      // its owner, or the one that can would first need this epoch fenced.
      intentPreflights.get(durable.kind as IntentKind)?.(recoveryIntentFromRow(durable));
      // Commit the acting administrator before trusted verification or repair
      // can mutate external state. The current segment stays bounded for token
      // readers; a rollover archives the complete prior segment in this same
      // locked claim statement, so neither half can commit without the other.
      const claimed = await client.query<IntentRow>(
        `WITH recovery_attempt(value) AS MATERIALIZED (
           SELECT jsonb_build_object(
             'attemptKind', CASE WHEN $6::boolean THEN 'same_runtime_retry' ELSE 'runtime_transfer' END,
             'fromRuntimeId', $3::text,
             'toRuntimeId', $2::text,
             'attemptedAt', NOW(),
             'transferredAt', CASE WHEN $6::boolean THEN NULL ELSE NOW() END,
             'actorId', $4::text,
             'reason', $5::text,
             'observedState', 'verification_pending',
             'priorEffectStartedAt', i.effect_started_at,
             'priorEffectFinishedAt', i.effect_finished_at
           )
             FROM page_write_intents i
            WHERE i.id = $1
              AND i.runtime_id = $3
              AND i.status = 'pending'
         ),
         claim_plan AS MATERIALIZED (
           SELECT i.id,
                  i.recovery_history,
                  a.value AS recovery_attempt,
                  (
                    jsonb_array_length(i.recovery_history) + 1 > $7
                    OR octet_length(
                      (i.recovery_history || jsonb_build_array(a.value))::text
                    ) > $8
                  ) AS archive_required
             FROM page_write_intents i
             CROSS JOIN recovery_attempt a
            WHERE i.id = $1
              AND i.runtime_id = $3
              AND i.status = 'pending'
         ),
         archived AS (
           INSERT INTO page_write_recovery_history_segments (intent_id, recovery_history)
           SELECT id, recovery_history
             FROM claim_plan
            WHERE archive_required
           RETURNING intent_id
         )
         UPDATE page_write_intents i
            SET runtime_id = $2,
                recovery_started_at = COALESCE(i.recovery_started_at, NOW()),
                recovery_history = CASE
                  WHEN p.archive_required THEN jsonb_build_array(p.recovery_attempt)
                  ELSE p.recovery_history || jsonb_build_array(p.recovery_attempt)
                END
           FROM claim_plan p
          WHERE i.id = p.id
            AND (
              NOT p.archive_required
              OR EXISTS (SELECT 1 FROM archived WHERE intent_id = i.id)
            )
        RETURNING i.id, i.runtime_id, i.kind, i.actor_id, i.page_ids, i.revisions,
                  i.deleted_page_ids, i.recovery_mode, i.effect, i.effect_started_at,
                  i.effect_finished_at, i.recovery_started_at, i.remote_effect_started_at,
                  i.remote_effects_completed_at, i.remote_terminal_result,
                  i.cache_invalidation_pending, i.recovery_history, i.status, i.created_at`,
        [
          durable.id,
          currentRuntimeId,
          token.runtimeId,
          authorization.actorId,
          authorization.reason.trim(),
          retryingHere,
          RECOVERY_HISTORY_MAX_ATTEMPTS,
          RECOVERY_HISTORY_MAX_BYTES,
        ],
      );
      if (claimed.rowCount !== 1) {
        throw new PageWriteError(409, 'intent_transfer_conflict', 'The recovery intent was transferred concurrently');
      }
      // COMMIT may succeed while its acknowledgement is lost. Retain local
      // retry eligibility before awaiting it; a real rollback still leaves the
      // old durable owner, so the next attempt must take the fenced-transfer path.
      recoveryClaimed = true;
      return recoveryIntentFromRow(claimed.rows[0]!);
    });
    // The durable claim survives a connection loss or process death while a
    // verifier publishes files. Original phase markers remain evidence, not
    // invented starts; recovery_started_at independently prevents a no-start fence.
    const verifyAndSettle = (attemptToken: PageWriteIntent) => inTransaction(async (client) => {
      if (purgingIntentReconcilers.has(recoveryToken.kind as IntentKind)) await lockDerivedAiPurgeGuard(client);
      await lockPageWriterRuntime(client, currentRuntimeId);
      if (policyForIntent(recoveryToken.kind, recoveryToken.effect).recoveryHierarchy === 'exclusive') {
        // Recovery re-derives the complete affected component. Its topology
        // must stay fixed before any member's lifecycle lock is acquired.
        await client.query('SELECT pg_advisory_xact_lock($1)', [PAGE_HIERARCHY_LOCK_ID]);
      }
      let request: BindingRequest | undefined;
      if (recoveryToken.kind === 'pages.create.confluence' && recoveryToken.remoteEffectsCompletedAt !== null
        && typeof recoveryToken.remoteTerminalResult?.confluenceId === 'string') {
        request = { kind: 'create', confluenceId: recoveryToken.remoteTerminalResult.confluenceId };
      } else if (recoveryToken.kind === 'page.relocate') {
        // Unlocked hints only. The verifier checks the preparation, receipt and
        // exact pinned key again before either assignment.
        const { rows: [prep] } = await client.query<{ raw: string | null }>(
          `SELECT CASE WHEN direction = 'to_local' THEN original_confluence_id ELSE created_confluence_id END AS raw
             FROM page_relocation_preparations WHERE intent_id = $1
              AND ((direction = 'to_local' AND $2) OR (direction = 'to_confluence' AND $3))`,
          [recoveryToken.id, recoveryToken.remoteEffectStartedAt === null || recoveryToken.remoteTerminalResult?.outcome === 'live',
            recoveryToken.remoteTerminalResult?.outcome === 'committed'],
        );
        if (prep?.raw != null) request = { kind: 'relocate', confluenceId: prep.raw };
      }
      const binding = await lockPublicationLifecycle(client, attemptToken.pageIds, request);
      const durable = await loadPendingIntentForUpdate(client, attemptToken);
      if (binding && (binding.kind === 'create'
        ? durable.kind !== 'pages.create.confluence' || durable.remote_terminal_result?.confluenceId !== binding.confluenceId
        : durable.kind !== 'page.relocate')) {
        throw new PageWriteError(409, 'intent_terminal_evidence_mismatch', 'The recovery intent does not match the pinned binding');
      }
      const rows = await loadPageStates(client, durable.page_ids, true, isRootCreateIntent(durable));
      const liveIds = new Set(rows.map((row) => row.id));
      const missingIds = durable.page_ids
        .filter((pageId) => !liveIds.has(pageId))
        .sort((a, b) => a - b);
      const durablyDeleted = [...durable.deleted_page_ids].sort((a, b) => a - b);
      if (
        missingIds.length !== durablyDeleted.length ||
        missingIds.some((pageId, index) => pageId !== durablyDeleted[index])
      ) {
        throw new PageWriteError(
          409,
          'intent_deletion_tombstone_mismatch',
          'A missing page was not deleted by this durable write intent',
        );
      }
      assertIntentTargetState(rows, durable);
      assertExpectedRevisions(rows, intentFromRow(durable).revisions);
      await assertNoCompetingIntent(client, durable.page_ids, durable.id);
      await assertActiveRecoveryAdmin(client, authorization.actorId);
  
      const reconciled = await verifier(client, recoveryIntentFromRow(durable), binding);
      if (policyForIntent(durable.kind, durable.effect).targetMode === 'hierarchy_reference') {
        assertHierarchyReferenceUnchanged(
          await loadPageStates(client, durable.page_ids, true, isRootCreateIntent(durable)),
          durable,
        );
      }
      if (reconciled.outcome === 'repair_required') {
        if (durable.recovery_mode !== 'local_verified') {
          throw new PageWriteError(400, 'invalid_repair_verdict', 'Only local verified intents may require repair');
        }
        return {
          kind: 'repair_required' as const,
          observedState: reconciled.observedState,
          durable,
        };
      }
      const proof = cloneBoundedObject(
        reconciled.proof as unknown as Record<string, unknown>,
        'reconciliation_proof',
      ) as unknown as PageWriteReconciliationProof;
      const compensated = proof.kind === 'generated_labels_compensated'
        && (isAcknowledgedGeneratedLabelIntent(durable) || (isGeneratedLabelIntent(durable)
          && await acknowledgedGeneratedLabelPrefix(client, durable.id) !== null))
        && reconciled.outcome === 'not_applied'
        && proof.details.compensationIntentId === durable.id
        && (await client.query(`SELECT 1 FROM page_generated_label_compensations
          WHERE intent_id = $1 AND completed_at IS NOT NULL AND in_flight = FALSE`, [durable.id])).rowCount === 1;
      const proofKinds = [
        'generated_labels_compensated',
        'local_bytes_verified',
        'local_effect_absence_verified',
        'local_intended_absence_verified',
        'remote_conditional_effect_converged',
        'remote_effect_not_started',
        'remote_terminal_effect_verified',
      ];
      const details = (proof.details ?? {}) as unknown as Record<string, unknown>;
      const localBytesValid =
        proof.kind !== 'local_bytes_verified' ||
        (reconciled.outcome === 'applied' &&
          details.syscallSettled === true &&
          typeof details.intendedStateDigest === 'string' &&
          details.intendedStateDigest.length > 0 &&
          details.observedStateDigest === details.intendedStateDigest &&
          typeof details.intendedSize === 'number' &&
          Number.isSafeInteger(details.intendedSize) &&
          details.intendedSize >= 0 &&
          details.observedSize === details.intendedSize);
      const localAbsenceValid =
        proof.kind !== 'local_effect_absence_verified' ||
        (reconciled.outcome === 'not_applied' &&
          details.syscallSettled === true &&
          details.observedAbsent === true);
      const localIntendedAbsenceValid =
        proof.kind !== 'local_intended_absence_verified' ||
        (reconciled.outcome === 'applied' &&
          details.syscallSettled === true &&
          details.observedAbsent === true &&
          typeof details.intendedIdentity === 'string' &&
          details.intendedIdentity.length > 0);
      const expectedRemoteVersion = parseNonnegativeVersion(details.conditionalExpectedVersion);
      const observedRemoteVersion = parseNonnegativeVersion(details.observedRemoteVersion);
      const remoteBaseValid =
        details.recoveryAttempted === true &&
        expectedRemoteVersion !== null &&
        expectedRemoteVersion > 0n &&
        observedRemoteVersion !== null &&
        typeof details.intendedStateDigest === 'string' &&
        details.intendedStateDigest.length > 0 &&
        typeof details.observedStateDigest === 'string';
      const expectedResultVersion =
        expectedRemoteVersion === null ? null : expectedRemoteVersion + 1n;
      const observedExpectedResult =
        expectedResultVersion !== null && observedRemoteVersion === expectedResultVersion;
      const remoteAppliedValid =
        reconciled.outcome === 'applied' &&
        (details.providerResult === 'applied' ||
          details.providerResult === 'historical_version_observed') &&
        remoteBaseValid &&
        observedExpectedResult &&
        details.observedStateDigest === details.intendedStateDigest;
      const remoteNotAppliedValid =
        reconciled.outcome === 'not_applied' &&
        details.providerResult === 'historical_version_observed' &&
        remoteBaseValid &&
        observedExpectedResult &&
        details.observedStateDigest !== details.intendedStateDigest;
      const remoteDetailsValid =
        proof.kind !== 'remote_conditional_effect_converged' ||
        remoteAppliedValid ||
        remoteNotAppliedValid;
      const remoteNotStartedValid =
        proof.kind !== 'remote_effect_not_started' ||
        (reconciled.outcome === 'not_applied' &&
          durable.remote_effect_started_at === null &&
          durable.remote_effects_completed_at === null &&
          details.syscallSettled === true &&
          details.remoteEffectStarted === false &&
          details.observedAbsent === true);
      const remoteTerminalValid =
        proof.kind !== 'remote_terminal_effect_verified' ||
        ((reconciled.outcome === 'applied' || reconciled.outcome === 'not_applied') &&
          durable.remote_effect_started_at !== null &&
          durable.remote_effects_completed_at !== null &&
          details.remoteEffectsCompleted === true &&
          typeof details.terminalEvidence === 'string' &&
          details.terminalEvidence.length > 0);
      const proofMatchesRecoveryMode = compensated ||
        (durable.recovery_mode === 'remote_conditional' &&
          proof.kind === 'remote_conditional_effect_converged') ||
        (durable.recovery_mode === 'remote_terminal_only' &&
          ((durable.remote_effect_started_at === null &&
            proof.kind === 'remote_effect_not_started') ||
            (durable.remote_effects_completed_at !== null &&
              proof.kind === 'remote_terminal_effect_verified'))) ||
        (durable.recovery_mode === 'local_verified' &&
          (proof.kind === 'local_bytes_verified' ||
            proof.kind === 'local_effect_absence_verified' ||
            proof.kind === 'local_intended_absence_verified'));
      if (
        !proofKinds.includes(proof.kind) ||
        typeof proof.observedAt !== 'string' ||
        !Number.isFinite(Date.parse(proof.observedAt)) ||
        typeof proof.reference !== 'string' ||
        proof.reference.trim().length === 0 ||
        proof.reference.length > 1000 ||
        proof.details === null ||
        Array.isArray(proof.details) ||
        typeof proof.details !== 'object' ||
        !proofMatchesRecoveryMode ||
        !localBytesValid ||
        !localAbsenceValid ||
        !localIntendedAbsenceValid ||
        !remoteDetailsValid ||
        !remoteNotStartedValid ||
        !remoteTerminalValid
      ) {
        throw new PageWriteError(
          400,
          'invalid_reconciliation_proof',
          'The intent kind did not prove a converged or safely absent outcome',
        );
      }
      const status: 'reconciled_applied' | 'reconciled_not_applied' =
        reconciled.outcome === 'applied' ? 'reconciled_applied' : 'reconciled_not_applied';
      const settled = await client.query<{ cache_invalidation_pending: boolean }>(
        `UPDATE page_write_intents
            SET status = $2, settled_at = NOW(), settled_by = $3,
                settlement_reason = $4, settlement_proof = $5::jsonb
          WHERE id = $1 AND status = 'pending'
        RETURNING cache_invalidation_pending`,
        [
          durable.id,
          status,
          authorization.actorId,
          authorization.reason.trim(),
          JSON.stringify(proof),
        ],
      );
      if (settled.rowCount !== 1) {
        throw new PageWriteError(409, 'intent_not_pending', 'The write intent was settled concurrently');
      }
      return {
        kind: 'settled' as const,
        result: { intentId: durable.id, status },
        invalidationPending: settled.rows[0]?.cache_invalidation_pending === true,
        afterCommit: reconciled.afterCommit,
      };
    });
  
    if ((isAcknowledgedGeneratedLabelIntent(discoveredIntent) || knownGeneratedPrefix) && generatedLabelCompensator) {
      // The claim, original epoch fence and admin check above are durable.
      // The compensator journals its separate remote progress; it must never
      // reuse the original phase markers or overwrite the original receipt.
      await inTransaction(async (client) => {
        await lockPageWrites(client, recoveryToken.pageIds, { intent: recoveryToken });
        await assertActiveRecoveryAdmin(client, authorization.actorId);
      });
      await generatedLabelCompensator(recoveryToken);
    }
    if (isOrdinaryAcknowledgedLabelIntent(discoveredIntent) && canonicalLabelRepairer) {
      await canonicalLabelRepairer(recoveryToken);
    }
    if (recoveryToken.kind === 'pages.create.labels' && recoveryToken.effect.localPolicyCommitted === true
      && recoveryToken.remoteEffectStartedAt === null && committedPolicyLabelDispatcher) {
      // First dispatch only: unknown unversioned outcomes remain fenced above.
      await committedPolicyLabelDispatcher(recoveryToken);
    }
    const inspected = await verifyAndSettle(recoveryToken);
    if (inspected.kind === 'settled') {
      // `inTransaction` has resolved: the settlement is COMMITTED. Only now
      // may the verifier's deferred side effect run.
      await runAfterSettlement(recoveryToken.id, inspected.afterCommit);
      deleteLocalIntentEffect(recoveryToken.id);
      localIntentRecoveryModes.delete(recoveryToken.id);
      localIntentFailedRemotePhases.delete(recoveryToken.id);
      if (inspected.invalidationPending) {
        await flushPageWriteInvalidations(intentId).catch(() => undefined);
      }
      return inspected.result;
    }
  
    const repairer = intentRepairers.get(discoveredIntent.kind as IntentKind);
    if (!repairer) {
      throw new PageWriteError(
        409,
        'intent_repair_unavailable',
        'The trusted local verifier found partial state but no repairer is registered',
      );
    }

    // Do not dispatch trusted repair code from an authorization decision made
    // before verification. Repair transactions repeat this guard through the
    // effect-marker and advancePageWriteIntent boundaries without holding a
    // connection across filesystem work.
    await inTransaction((client) => assertActiveRecoveryAdmin(client, authorization.actorId));
  
    // Verification completed inside this admitted recovery. Its local repair
    // is a continuation, so an intervening quiesce waits rather than aborting it.
    setLocalIntentEffect(recoveryToken.id, 'succeeded');
    localIntentRecoveryModes.set(recoveryToken.id, 'local_verified');
    await runPageWriteIntentEffect(recoveryToken, { kind: 'local' }, () => repairer(recoveryToken));
    const repaired = await verifyAndSettle(recoveryToken);
    if (repaired.kind === 'repair_required') {
      throw new PageWriteError(
        409,
        'intent_repair_incomplete',
        'The trusted repair did not produce an exactly verifiable terminal state',
      );
    }
    await runAfterSettlement(recoveryToken.id, repaired.afterCommit);
    deleteLocalIntentEffect(recoveryToken.id);
    localIntentRecoveryModes.delete(recoveryToken.id);
    localIntentFailedRemotePhases.delete(recoveryToken.id);
    if (repaired.invalidationPending) {
      await flushPageWriteInvalidations(recoveryToken.id).catch(() => undefined);
    }
    return repaired.result;
  } catch (error) {
    if (recoveryClaimed && localIntentEffects.has(intentId)) setLocalIntentEffect(intentId, 'failed');
    if (recoveryClaimed || previousRecoveryState === 'failed') localRecoveries.set(intentId, 'failed');
    else localRecoveries.delete(intentId);
    throw error;
  } finally {
    if (localRecoveries.get(intentId) === 'running') localRecoveries.delete(intentId);
    localRecoveryAdmins.delete(intentId);
    finishLocalOperation();
  }
}

/** Admin-only routes may expose this bounded status; it never changes state. */
export async function getPageWriteRecoveryState(pageId?: number): Promise<PageWriteRecoveryState> {
  const pageFilter = pageId === undefined ? null : normalizePageIds([pageId]);
  const [intents, admissions, runtimes] = await Promise.all([
    getPool().query<IntentRow>(
      `SELECT id, runtime_id, kind, actor_id, page_ids, revisions, deleted_page_ids, recovery_mode,
              effect, effect_started_at, effect_finished_at, remote_effect_started_at, recovery_started_at,
              remote_effects_completed_at, remote_terminal_result, cache_invalidation_pending,
              recovery_history, status, created_at
         FROM page_write_intents
        WHERE status = 'pending'
          AND ($1::integer[] IS NULL OR page_ids && $1::integer[])
        ORDER BY created_at, id
        LIMIT 501`,
      [pageFilter],
    ),
    getPool().query<AdmissionRow>(
      `SELECT id, runtime_id, page_id, actor_id, lifecycle_revision::text, admitted_at, released_at
         FROM page_runtime_admissions
        WHERE released_at IS NULL
          AND ($1::integer[] IS NULL OR page_id = ANY($1::integer[]))
        ORDER BY admitted_at, id
        LIMIT 501`,
      [pageFilter],
    ),
    getPool().query<{
      runtime_id: string;
      deployment_identity: Record<string, unknown>;
      started_at: Date;
      quiesced_at: Date | null;
      quiescence_ack: string | null;
      upgrade_retired_at: Date | null;
      fenced_at: Date | null;
      fence_reason: string | null;
    }>(
      `SELECT runtime_id, deployment_identity, started_at, quiesced_at,
              quiescence_ack::text, upgrade_retired_at, fenced_at, fence_reason
         FROM page_writer_runtimes
        WHERE runtime_id IN (
          SELECT runtime_id
            FROM page_write_intents
           WHERE status = 'pending'
             AND ($1::integer[] IS NULL OR page_ids && $1::integer[])
          UNION
          SELECT runtime_id
            FROM page_runtime_admissions
           WHERE released_at IS NULL
             AND ($1::integer[] IS NULL OR page_id = ANY($1::integer[]))
        )
        ORDER BY started_at, runtime_id
        LIMIT 501`,
      [pageFilter],
    ),
  ]);
  return {
    intents: intents.rows.slice(0, 500).map(recoveryIntentFromRow),
    admissions: admissions.rows.slice(0, 500).map((row) => ({
      id: row.id,
      runtimeId: row.runtime_id,
      pageId: row.page_id,
      actorId: row.actor_id,
      lifecycleRevision: String(row.lifecycle_revision),
      admittedAt: asIso(row.admitted_at),
    })),
    runtimes: runtimes.rows.slice(0, 500).map((row) => ({
      runtimeId: row.runtime_id,
      deploymentIdentity: publicDeploymentIdentity(row.deployment_identity),
      startedAt: asIso(row.started_at),
      quiescedAt: row.quiesced_at ? asIso(row.quiesced_at) : null,
      upgradeRetiredAt: row.upgrade_retired_at ? asIso(row.upgrade_retired_at) : null,
      acknowledgmentId: row.quiescence_ack,
      fencedAt: row.fenced_at ? asIso(row.fenced_at) : null,
      fenceReason: row.fence_reason,
    })),
    truncated: {
      intents: intents.rows.length > 500,
      admissions: admissions.rows.length > 500,
      runtimes: runtimes.rows.length > 500,
    },
  };
}
