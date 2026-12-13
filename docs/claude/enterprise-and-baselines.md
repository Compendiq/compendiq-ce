# Enterprise and Baselines

Moved verbatim from `CLAUDE.md`. Paths are relative to the repository root.

## Shared Enterprise Backup Surface

`BackupKmsCard` and `BackupObjectLockCard` belong to the shared CE frontend,
runtime-gated by valid Enterprise plus `enterprise_backup_dr`; do not move
them into an unpublished EE frontend overlay. Keep `kmsEnabled` distinct from
`hasMasterKey`, with absent optional status fields remaining unsupported/off.
Cloud credentials never enter these forms. Object Lock saves are partial and
must preserve unrelated S3 drafts; KMS test/rotation acts on saved settings only.

## Enterprise Model Policy and Audit Hooks

`core/services/client-model-asset-policy.ts` is the inert CE boundary for
EE public-hub checks, verified browser downloads and registry discovery.
Check the policy at every outbound hub fetch, not by URL spelling at routing.
Registered-but-invalid assets must fail closed, never fall through to local
copies. A verified asset's `dispose()` runs exactly once: for a streamed GET
only after the body stream has ended or been destroyed (completion, client
abort, stream error), and immediately for responses without a body (HEAD, 304,
416). The download route registers GET and HEAD explicitly (Fastify's implicit
HEAD would drain the stream), never opens a stream for HEAD, ignores Range on
HEAD, and opts out of compression so Content-Length and Content-Range stay
truthful (#1793).

Summarize, Diagram and Quality use the shared SSE audit lifecycle. Inline
completion reports provider usage (estimates if absent) without plaintext.
Cache replays do not represent new inference. EE composes department metering
once with its selected audit writer; do not also charge inside persistence.
Department text fallback must not rewrite embedding, rerank or image analysis.
`model_governance` belongs to the shared report contract and frontend, gated
by backend availability. Supplied artifact observations and current-registry
checksum agreement are not execution or air-gap attestation; never infer an
observation from a model name or invent missing browser audit coverage.

## Article AI Policy Activation

The enforcement switch for restrictive article AI policies is CE-owned and
licence-independent: one `ai_policy_activation_state` row, changed by an
active system administrator through `PUT /api/admin/ai-policy/activation`,
cached per process in `core/services/ai-policy-activation.ts` and reloaded
from PostgreSQL on the `ai_policy:activation:changed` bus signal, reconnect
and a 30 s poll. `isAiPolicyEnforcementAvailable()` delegates to that cache;
no `EnterprisePlugin` hook, env flag or licence opens or closes it, and
admission never reads it (stored restrictions are enforced in both states).
Enabling refuses with named blockers (active version-0 runtimes,
unacknowledged legacy browser sessions) and is reversible; the one-way door
is on binaries: the registration trigger refuses a new active version-0
runtime while the switch is on or any restriction exists, and the tightening
trigger refuses a stricter `ai_policy` while a version-0 runtime is active.
Tests that need an open switch write the real row
(`setAiPolicyEnforcementForTest` / `setAiPolicyEnforcementEnabled`), never a
plugin spy; tests that insert runtimes use `insertTestRuntime` (current
versions by default, `legacy: true` deliberately). Design and operator
procedure: `docs/architecture/article-ai-policy-activation.md`.

## Immutable Page Baselines

`core/services/page-baseline-service.ts` owns the CE lifecycle; the canonical
manifest, retained storage and distributed writer admission also live in
`core`, not in a route or an EE domain. The manifest is the versioned, framed
UTF-8 array produced by its canonical encoder. Never concatenate fields, sort
with a locale, normalize persisted HTML, or include a retained filesystem path
in the digest. Retained media are exclusive verified copies, not hard links or
a fallback to the live attachment store. Authorize every source page before
inspecting its files, and stream the same file descriptor that was verified.
Only root-relative attachment route prefixes identify internal media; an
external URL containing that route in its path, query or fragment is not local.
A `#confluence-attachment:` link names the page's own attachment by its
percent-encoded filename (#1748, `core/services/confluence-link.ts`); one whose
parameters name another page or blog post as the attachment's container is not
this page's media. A reference written before #1748 keeps its old decoding,
unless it also parses as the #1748 grammar (a filename ending in a valid
`?name=value` list): a new freeze reads that one by the grammar, as the
write-back does, while rendering a baseline frozen before #1748 falls back to
the old decoding when the grammar reading is not in its inventory.
Install the protected-page trigger in migration 121, after `baseline_id` exists,
so independently committed migration 120 does not break legacy writes.

Writer lock order is runtime epoch, sorted lifecycle locks, then subsystem and
page locks, then, for restrictive policy writes, activation-state `FOR SHARE`
(taken by the migration-151 tightening trigger after the writer's page
locks). A transaction that can purge derived AI state takes `page_embeddings`
as its first lock, before the runtime epoch, every advisory lock and every
read (#1981, #2153): a direct policy write to `none`
(`withAiPolicyWriteTransaction` with `purgesDerivedAiState`) takes
`page_embeddings, pages` in ROW EXCLUSIVE mode; every other owner that can
reach the primitive (label writers, ingestion, sync, create publication and
recovery, deferred reconciliation, a page save requesting `none`) takes
`page_embeddings` in ACCESS SHARE mode, and a purge takes ROW EXCLUSIVE through
its `DELETE`. The helpers that own BEGIN opt in with `mayPurgeDerivedAiState`
(`core/services/ai-policy-purge-guard.ts`); the default is off, so the
Enterprise cascade on `withPageHierarchyWriteTransaction` keeps its order
until EE passes the option. Other policy writes and ordinary saves take no
lock on `page_embeddings`. A durable intent precedes
external mutation; its effect gate must finish before settlement. Unknown
outcomes stay pending without TTL expiry; the collaborative dispatch lease
expires write authority, never the intent (#2132).
`inTransaction` (#2127) and `inBoundedTransaction` (#2132) in
`page-write-admission.ts` begin `BEGIN ISOLATION LEVEL READ COMMITTED` whatever
the database or role default: their callers lock first and read after the
lock, so every statement must take its snapshot after the lock it waited for.
`inBoundedTransaction` also sets `idle_in_transaction_session_timeout` to its
deadline, so the server ends a session whose client vanished between
statements. A transaction a caller opens on its own client keeps the database
default; a fence or write-authority decision starts through the admission
helpers and reads after its lifecycle lock.
A pending collaborative commit (`collab.commit.confluence[.media]`) is transient
only for its own room's steps that write no protected page row
(`ownCollabCommit: 'proceed'`: frames, peer updates, state reads, joins). The
room's persists wait for it (`'defer'` answers `collab_commit_pending`) and run
again on the successful commit's `pages_version` cue, the next edit, or the
last-writer release, which retries. Every other writer, including a second
Save, and every other pending intent keep `page_write_busy` (#1763).
That transience is for a Save in flight only (#2035). When the commit route's
own remote phase ends without a terminal result, the outcome is unknown and
the room fails closed: the route adds the intent to the process-local set
before its first await, records the failure marker
(`page_write_intents.remote_effect_failed_at`, migration 160; exact-match
update, proof read, lock order runtime row, page lifecycle, intent row), and
publishes a cue only after its request-admission
release was attempted: background retries record and latch but stay silent
until the route opens the declaration's gate (`announce()`). The Redis latch
is a set of intent ids, so a late write cannot replace another Save's member;
send its commands and the cue through `withRedisCommandDeadline`, which
removes a still-queued command at the deadline, never through a bare
`Promise.race`. Members are reclaimed only when durable state proves them
obsolete (intent settled or absent), in a bounded sample after an owner's
failure marker work ends; never give the key a TTL or delete a pending
intent's member. The route's 409 `confluence_modified` carries `saveOutcome`
(`not_dispatched` or `unknown`); on `unknown` the saving tab enters the
`commit_unknown` read-only draft from the answer alone
(`declareCommitUnknown`). Frames, the room-admission `precondition` and the
final step of `attachSocket` assert the effective state (durable state plus
the process, room and Redis latches for the same intent) on their
lifecycle-locked client; `writable_admission` is written only inside that
final fenced transaction. The failure marker, the latches and the cue never
settle, cancel or release anything, and reconciliation does not read the
failure marker. A proven failure marker retires only a finished upload phase
whose next phase cannot run; never touch a `running` effect. Peer replication
and room loads keep `'proceed'`. A dispatched Save also carries a lease
(`remote_effect_lease_expires_at`, migration 162, `clock_timestamp()` plus
30 s, set by the dispatch and later phase starts and renewed every 5 s by the
owner, which never refuses its own phases). A decision that reads it expired
does not refuse on the time alone: in its own bounded transaction it locks
its own runtime row `FOR SHARE` (neither fenced nor quiesced), then the page
lifecycle, then the intent row, and records `remote_effect_lease_lost_at`
only if the intent is still pending, dispatched, without receipt or loss, and
unrenewed; then it reads again. Only a committed loss reads `unknown`; it is
final (trigger) and keeps the Save `unknown` while pending, also after a
receipt. A Save with neither marker nor loss reads `in_flight`, and one
dispatched by a process without #2132 (NULL lease) stays so until its runtime
is fenced or quiesced. The lease and its loss settle, cancel and release
nothing; reconciliation, fencing, quiescence, admission release and no-start
cancellation never read them; never set or clear either by hand. Older code
ignores a loss, and code without #2127 recovers `collab.commit.confluence[.media]`,
`pages.update.confluence` and `pages.draft.publish.confluence` without ending
the lineage; every other kind is handled the same. So a downgrade below
migration 162 first settles every pending intent of those four kinds,
dispatched or not, on a version with #2132 (the runbook's downgrade
procedure; release check 1 does not cover all of them). Otherwise
collaborative editing stays off and the older fleet is not started: the
recovery route does not depend on the editing switch, so an older process
could still reconcile such an intent without ending the lineage.
Editing off does not stop new intents of those kinds (the Save route and the
editor's page save ignore the switch, and a Save request holding its
`collab_request` admission dispatches later): that procedure stops every
serving process (database sessions ended), settles through a maintenance
process that takes no user traffic, and runs the final checks with no process
of that version running.
Wherever admissions are drain evidence, count `collab_request` as well as
`collab_room`.
Recovery requires server-observed fencing evidence, never a caller's assertion,
a missing heartbeat or a force-clear; the dispatch lease and its loss are not
recovery evidence. A read-only HTTP fetch needs no durable
mutation intent: capture current authority and revisions, then check the same
pair under admission before the final SQL write.
Successful effect phases keep their continuation owned until final settlement;
quiescence must not acknowledge a gap between staging and remote/activation
work. It refuses new work, not an already-started intent's next phase. Only a
proven committed settlement releases that ownership after a commit error.
Effect phases explicitly distinguish local staging from remote dispatch. Keep
the remote-start and all-remote-complete markers across later local phases;
local filesystem work is never evidence that Confluence was contacted.
Known terminal remote work may be published locally by its registered kind's
reconciler. Unversioned work without a terminal result stays pending.
An applied recovery of a collaborative Save or an editor PUT also deletes the
page's `page_collaborative_docs` row in the publishing transaction
(collab-init after the lifecycle lock, before the page row lock) and starts
`hintCollabDocRetired` after COMMIT without awaiting it (#2127);
`reconciled_not_applied`, a Save that never dispatched and the Save route keep
the lineage.
Claim every recovery on the current active runtime before invoking any verifier,
with a durable `recovery_started_at` marker and local drain ownership covering
verification through settlement/publication. No-start fencing must inspect that
marker too. A fully failed callback may retry on the same owner; concurrent
callbacks and recovery on a quiesced/fenced process are refused.
Retain local retry eligibility after a successful claim UPDATE, before awaiting
COMMIT: its acknowledgment can be lost after ownership committed. The next
attempt still checks durable ownership, so a real rollback cannot bypass the
original-runtime fence. Handle checked-out pg client errors and discard broken
connections; an unacknowledged transaction fails to its caller, never as an
uncaught event.
Recovery administration is checked on the mutation client at fencing, claim,
verification, repair and settlement. Quiescence authorizes and audits before
closing the gate, then rechecks after draining; revocation leaves the gate
closed but cannot produce an acknowledgment. Original-writer authority remains
a separate check. When every remaining blocker is a room admission held by its
page's own unknown-outcome collaborative Save of this runtime, quiescence
answers `409 runtime_quiesce_blocked_by_collab_commit` with the intent ids after
its 30 s bound (#1934); it never releases, fences or acknowledges, and any
other blocker keeps the unbounded wait.
Every accepted recovery attempt, including a same-runtime retry by a different
admin, records that actor and reason before callbacks. Quiescence cancellation
records the acting admin in `settled_by`, not the original writer.
The history's 32-entry / 64 KiB bound is per segment, never a lifetime attempt
cap. Archive a full segment atomically before claiming the next attempt;
`page_write_recovery_history_segments` is append-only and retains every actor
and reason. Keep the latest attempt in-row for current-owner cleanup checks.
Ordinary, Apply and restore PUT replies retain bounded acknowledgment before readback;
never invent returned body fingerprints from the request or lose known success
because a later GET failed. Current authority, source identity, integration mode
and credentials are re-read at each admitted remote phase.
Publishing intents carry expected local and provider versions. Recovery
accepts the legacy single-counter form. On a frozen Confluence page, a fetch
may heal `remote_version` at or below the local revision without advancing
`content_revision`. The Enterprise **Take Confluence** resolver (ee#354) sets
`remote_version` to the queued number and keeps `version` monotonic
(`GREATEST(version + snapshot increment, incoming)`), storing a local edit
first with `snapshotLocalVersionBeforeOverwrite`. It applies a queue row only
to the binding it was queued for: it refuses with 409 and writes nothing for
a trashed page, a page no longer sourced from Confluence, or a queued
`binding_generation` that is NULL or differs from
`pages.confluence_binding_generation` (migration 163, whose trigger advances
it on every `source`/`confluence_id` change). Compare generations as text or
in SQL, never as JavaScript numbers. Keep local and discard stay unchanged.
See `docs/architecture/08-flow-sync.md`.
Version restore checks its optional optimistic version against the live page row
held by `FOR UPDATE`, before adding the superseded snapshot or mutating content.
Omitting the version remains an unconditional restore; protected-page admission
still precedes the row lock and refuses frozen content.
The first attachment upload resolves authority inside the remote callback too;
an earlier client preflight is not dispatch authority. Notion media carries its
original owner and normalized source-ID binding through normal publication and
recovery. Generic shared-page edit permission must not replace that identity.
Icon publication always checks current page access, even with inherited perms.
Conditional E+1 recovery is read-only at Confluence, not locally: the same
kind-owned publisher used by normal completion must commit verified authored
state and exact AI/restore metadata before settling the intent. A missing or
deactivated original actor, missing metadata or conflicting history stays pending.
Normal and recovered publication invalidate the collaborative document in the
same SQL transaction and enqueue cache invalidation on that exact intent.
Flush after a proven commit; Redis failure leaves durable work for the existing
outbox worker, not a failed response for an already-committed page. Provider
lookups inside a locked transaction use its client, never a second pool lease.
SQL-only page changes use the transactional per-page cache publication queue;
hard deletion must not erase its row. Coalescing must retain the existing queue
row's lock until the new writer commits: `ON CONFLICT DO NOTHING` lets an older
delivery erase a newer, still-uncommitted privacy change. Generation-checked cache fills cannot
reinstate data invalidated while they were loading. Outbox shutdown must cancel
database checkout/lock waits as well as Redis work, with no SQL from a late lease.
Relocation's exact original state lives in its operation-owned preparation,
not the generic intent metadata; keep it through failed recovery and remove it
with settlement. Never delete a known-successful upstream creation as
compensation for a failed local phase.
Preparation persistence itself is a gated local effect. With exact unchanged
local identity/revisions and no remote-start marker, an active recovery admin
can discard a to-Confluence preparation even after the original actor loses
authority, credentials or its account. A NULL live actor link is permitted
only for that exact no-remote-start cleanup, never publication or to-local
rollback. With no local cutover, recovery leaves current ACLs untouched.
After a cutover, restore the snapshot only from the still-empty cutover ACL,
serializing the check and write with ordinary grant/revoke statements using
the ACE relation lock **before the page row lock**, matching restriction sync.
A changed ACL must refuse rather than be overwritten.

The authored rollback payload includes exact `original_notion_page_id`, NULL
and spelling included. Successful local and Confluence publication require
current token NULL in addition to existing content/owner/child/receipt fences.
A rollback is not successful publication: exact legacy Confluence compensation
may restore nonNULL metadata, ignored by the standalone-only import policy.
A structurally original/no-cutover recovery restores only repaired token
metadata and preserves current grants; token mismatch never decides phase.
Existing ACE-before-page locking and cutover-ACL refusals remain authoritative.
Keep uncertain effects, preparation, receipts/capacity, deferred-ingestion,
collaborative-document and attachment fences intact. See the runbook's
one-time152 upgrade-retirement section before deploying this snapshot schema:
migration 151b retires the pre-upgrade epochs automatically (fenced when no
effect was dispatched, quiesced and marked otherwise), and started unknown
intents still need a termination-verified fence.

Local delete recovery uses exact tombstones and retries committed cleanup
without repeating deletion. It closes the deleted pages' collaborative rooms
(4404 `committed_delete`, every pod) from `afterCommit` too. The page ids run
independently and concurrently (`Promise.allSettled`, each rejection logged),
never inside the settlement transaction: that holds the page lifecycle lock a
writable room's final flush takes.
Remote delete recovery completes the normal delete's room closure: its
reconciler destroys the row inside the settlement transaction and closes
collaborative rooms (4404 `committed_delete`, every pod) from `afterCommit`,
after COMMIT. `afterCommit` never runs on rollback (no 4404 is sent and
`collab:active` is kept; the retry closes the room); its failure is logged, never
a failed recovery of a settled intent. Accepted residual for both: a crash
between COMMIT and the close, or a COMMIT whose acknowledgment is lost (the
reconcile rejects without running `afterCommit`, the intent is already settled),
is not retried and a later reconcile does not close the room (a durable outbox is
out of scope): sockets close on disconnect and a fresh join answers 4404.
A writable room admission is released only after a successful flush, a
server-proven fence, `doc_reset`/lifecycle retirement, the one-time upgrade
retirement, or (#1922) a flush that
failed with `page_not_found` for a page whose row the release transaction
re-proves absent after runtime → lifecycle locking. Never widen that to other
404s, other flush errors or a caller's claim of deletion.
Persist the create identity and each upload receipt before further provider work.
Bound receipt capacity by the admitted inventory, not a fixed aggregate that can
fail after valid uploads; the generic terminal result binds a count and ordered
digest instead of duplicating the array. Pasted-image receipts are positional
accepted markers matched to the immutable plan; provider attachment versions
are metadata, never byte attestation. Compact readbacks re-resolve credentials.
The final ordinary attachment receipt and all-remote-complete marker commit
atomically; a complete receipt set must survive interruption of its wrapper.

Creation defaults off. #276 registers the readiness provider and protected
writer enforcement version `1` at application startup. Activation succeeds
only when every active registered runtime is version `1`, the activation GET
reports `deploymentReady: true` with no blockers, and the acting administrator's
Confluence integration is explicitly off. `incompatible_page_writer_runtime`,
`protected_writer_enforcement_not_registered`, and
`deployment_readiness_unavailable` all fail closed; readiness is not service
discovery, so operators must deploy and drain every HTTP, collaboration, job,
sync and maintenance writer before activation. Once creation is enabled or any
published baseline exists, migration 124 refuses a runtime on an older protocol.

New preview/freeze and future governed proposal/approval require both
`pages.source = 'standalone'` and the acting user's persisted
`confluence_enabled = false`. The exact eligibility denials are
`standalone_article_required` and `confluence_integration_enabled`. A missing
settings row is enabled and a failed read is not off. Page provenance is
authoritative: a historical `confluence_id`, space key or credentials cannot
make a Confluence-origin row eligible, and ordinary sync must not claim a
standalone row that merely carries a historical `confluence_id`.

Eligibility and activation do not weaken existing enforcement. Published
baseline bytes and history survive page/actor deletion; a frozen page remains
protected if creation is disabled or Confluence is re-enabled. Re-enabling
never thaws, removes evidence or replays a write. Authorized thaw,
history/evidence reads, and baseline attachment export/download are independent
of creation and integration mode; attachment reads still verify the retained
descriptor, containment, size and SHA-256 before streaming. Manual signatory
text is not authenticated approval. An already-frozen request returns 423,
never success for unrecorded assertions.

Collaborative Save posts a bounded base64 Yjs Snapshot containing clocks **and
the delete set**, not document content. The server obtains a freshly correlated
cross-process room snapshot, rechecks the exact active-owner set, transport
generation, lifecycle and current authority, and refuses if the Save-start
snapshot is not covered. A Confluence commit pins the lifecycle through the
Save's own request admission (`collab_request`) and the local and remote
version, never a `content_revision` read before the snapshot, because the
room's own 2 s persist may land during the provider read (#1762). A successful
acknowledgment covers only that captured
snapshot; later local edits keep the editor open. Dirty connected and offline
drafts are navigation/unload guarded. Lifecycle/freeze/permission/document loss
disconnects the provider but keeps an inert recoverable Y.Doc with **Download
draft** and explicitly confirmed **Open current version**; thaw or reconnect
never automatically replays that blocked draft.
Before the first sync no draft exists: the editor shows one reason-specific
join message (Retry for `rate_limited` after the upgrade window and for an
interrupted join), never that banner or **Download draft**, and Save stays
blocked (#1895).

A Confluence collaborative commit that uploaded pasted images then marks them
in the live room (an in-place Yjs transaction on the owning pod) and in
`page_collaborative_docs`, after its intent settles and before its
`pages_version` control, never through `doc_reset` (#1764).
It marks the task ids it wrote the same way (`markWrittenTaskIds`, bus kind
`task_ids`), and that transaction also sets `confluenceTaskIds` in the document's
`compendiq.meta` Y.Map (#1751).

`page_collaborative_docs.doc_epoch` is the only authority on a collaborative
document's lineage (#2034): database-generated at the seed insert, constant
for the life of the row, ended by deleting the row. Nothing in the `Y.Doc`
carries it. A room never inserts or upserts the row: persist, merge and
post-Save marks name the epoch they hold and answer `collab_lineage_changed`
before touching `pages.body_html`; client frames, peer updates, state dumps
and dump answers assert the row's current epoch on their lifecycle-fenced
client first, because two rooms can agree on a superseded epoch. A room is
retired only on that authoritative mismatch, through
`closeRoomSockets(room, 1001, 'doc_reset')` after the failing transaction
ended; never await the persist chain or take room ownership from inside it,
the bus queue or a frame handler (schedule it). Bus messages of another
generation and the retire hint are prompts to re-read the row, never reasons.
That re-read also reads the `pages` row: a hard delete cascades the
collaborative row, and a page proven absent gets the committed-delete teardown
(`closeRoomSockets(room, 4404, 'committed_delete')`, the tombstone's own call),
never `doc_reset`.
A join that would be writable and makes a malformed declaration, or declares
another `expectedDocEpoch` than the row's, is refused (`doc_reset`, `1001
doc_reset`, not attached, no admission kept): first without locks, again as
the `precondition` of `admitPageRuntime`, and once more after a provisional
room loaded, seeded or adopted its document, because that happens in a later
transaction. A declared join is writable only in a room whose `docEpoch`
equals the declaration. A stale heap the join finds is retired first and the
join restarts once; a frozen page gets no epoch decision. The empty-document
marker `expectedDocEmpty=1` (an unpinned client whose `Y.Doc` holds nothing; a
first join) names no epoch: it is never a mismatch, goes through the same
points, and its writable join is `lineageVerified` like a declared one. The
marker together with `expectedDocEpoch`, or any other marker value, is
malformed. The server cannot check the claim; it grants nothing a writer does
not already have, and exists so that joins that send neither parameter (old
bundles, partially synced tabs) stay unverified. An undeclared join is admitted
and never `lineageVerified`. The fenced final step of `attachSocket` repeats
the current-epoch assertion and, for a declared epoch, the comparison in the
transaction that writes `writable_admission` (#2035); the empty-document
marker (`expectedDocEmpty`) has no epoch to compare there, and
`lineageVerified` is set only in that step. That step sends the server
SyncStep1 (#1928) only to a verified writer whose join declared
`docReplaySafe=1`, the client capability of a bundle that never pins or
replays bytes from before a first sync; it is not a permission, and any other
value is malformed like the declaration. Do not
reintroduce an in-place replacement of the row, a process-wide reset flag or a
pre-commit freeze. Details: `docs/architecture/12-realtime-collaboration.md`.

Page Save is single-flight per editing session. Claim the flight synchronously
before draw.io draining (the first await), and release it after success or
failure so a later intentional retry remains possible. The button, editor
callback and `Ctrl`/`Cmd`+`S` all share that flight; do not move the guard into
mutation pending state or the collaborative branch. Its state-backed pending
UI must survive discard and retained `/pages/:id` resets: while an older Save
is unresolved, read mode shows `Finishing save…` and cannot open another
editing session whose Save would be dropped. Do not turn this into a page-wide
navigation or mutation lock; existing navigation, deletion, and sibling
inspector behavior remain independent.

Subtree delete/restore/bulk cascades expand the exact authorized
standalone-owner mutation component under the hierarchy fence. A frozen root is
`423 page_is_frozen`; an authorized frozen descendant is
`409 subtree_contains_frozen_page` with only `blockedCount`. Traversal crosses
deleted, synced and foreign-owned intermediates, but rows outside the authorized
component neither block nor leak.

Publication abandons other prepared previews of that page in the same commit;
guarded cleanup releases only their unpublished bytes and capacity.
For the same page and acting user, re-preview also reclaims a `preparing`
reservation whose `baseline.prepare` intent is durably `cancelled`, has
`settled_at`, and has neither a local nor a remote effect-start marker.
Commit abandonment first, then use the existing guarded cleanup to remove only
that unpublished UUID and release its stored capacity exactly once before
fresh admission. Only `prepared` rows are reusable. Cleanup failure propagates:
the failing reservation remains abandoned, retryable and charged; no replacement
is admitted by that failed preview. Pending or started preparations never expire
by age or heartbeat; uncertain outcomes stay pending.
A durable governed marker still vetoes direct manual freeze when EE is
unavailable. It never prevents authorized audited thaw, including a manual
baseline frozen before that policy was enabled. #278 signing/governance and
#277's full baseline UI are not implemented in this slice.
Operations, capacity, retention and recovery:
`docs/runbooks/immutable-page-baselines.md`.

Webhook administration distinguishes an unreadable list from a successful
empty response. A failed refresh retains cached subscriptions with a stale
notice; retry uses `useNoticeRetry` so focus survives pending and recovery.
Keep the runtime feature gate and signing notice intact.
`useNoticeRetry` lives in `frontend/src/shared/hooks/use-notice-retry.ts`;
all settings and administration consumers import that one shared definition,
not the former settings-panel path.
