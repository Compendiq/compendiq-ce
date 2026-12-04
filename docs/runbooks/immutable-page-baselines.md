# Immutable Page Baselines: Operations and Recovery

This runbook covers the Community Edition baseline lifecycle introduced by
#275 and the protected-writer enforcement completed by #276: the canonical
manifest, retained attachment copies, lifecycle evidence, activation and
eligibility gates, distributed writer fencing, collaborative-save recovery,
and conservative reconciliation of interrupted writes.

## Current release state

> **#276 enforcement is installed, but baseline creation remains default-off.**
> The application registers protected-writer enforcement version `1` at startup.
> A clean, single-version deployment can therefore report
> `deploymentReady: true` with no blockers, while the independent persisted
> `creationEnabled` flag remains `false` until an administrator explicitly
> activates it.

Activation is not a statement that every process in an arbitrary deployment
was discovered. Operators must deploy the enforcement build to every HTTP,
collaboration, job, sync, and maintenance writer runtime, drain older
runtimes, and verify the API state described below. The backend is
authoritative; do not bypass it with a direct database update.

**#277 ships the administration and article UI** in the unmodified shared CE
bundle: Settings → Governance → **Article baselines** carries the activation
control described below (with the deployment's readiness blockers in prose)
and, per space, the governance marker plus — under an Enterprise licence —
the approval roles and their holders. The article inspector's Details tab
carries the freeze/thaw controls, the retained baseline history and the
governed sign-off section. The HTTP APIs below remain authoritative and stay
usable directly; the UI adds no capability of its own and reads the same
server-computed capabilities.

Creation is still **default-off**, and nothing in the UI changes that: an
administrator has to enable it after the rollout below.

The dependent work remains deliberately separate:

- **#276 is installed here.** It supplies collaboration, sync, remote-write,
  purge, subtree/cascade, and cross-process writer enforcement plus deployment
  readiness.
- **#278** supplies governed proposals, approvals and signing in the Enterprise
  overlay. In a community deployment the governed section reports the workflow
  as unavailable and a governed space simply refuses a direct manual freeze.
- **#285** is a separate AI-policy project. A frozen page is not an AI-policy
  control, and this release does not add `no_ai` or `local_only` guarantees.

Do not describe this release as signed or certified, and do not read the
presence of the sign-off UI as evidence that a given baseline was approved:
`provenance` on the baseline is the only thing that says so.

## #276 eligibility and protected-writer enforcement

New preview and freeze operations require **both** of these facts at the final
admission transaction:

1. The row's authoritative `pages.source` is exactly `standalone`.
2. The acting user's `user_settings.confluence_enabled` is explicitly `false`.

The corresponding `409` denial reasons are
`standalone_article_required` and `confluence_integration_enabled`. A missing
settings row means enabled, and a settings read failure propagates; neither is
treated as explicit-off. Historical `confluence_id`, a space key, credentials,
or attachment metadata cannot make a non-standalone row eligible. Conversely,
ordinary Confluence sync remains an ordinary sync path and must not treat a
standalone row carrying a historical `confluence_id` as Confluence-origin.

The canonical toggle reader is
`core/services/confluence-integration.ts:isConfluenceEnabled`. Admission
mutations pass `lockSettings=true` only while holding their read-write
transaction so an existing explicit-off row stays locked through commit.
Read-only lifecycle/capability reads use the transaction client without that
lock. Direct callers must not re-query the column or infer the mode from a null
Confluence client.

Eligibility gates creation, not durable enforcement. A published baseline
continues to block protected updates and deletes when creation is disabled,
when the acting user later re-enables Confluence, and when governance features
are unavailable. Re-enabling the integration never thaws a page, replays a
write, or removes retained evidence. Authorized thaw, history/evidence reads,
and baseline attachment export/download remain independent of the current
integration mode and creation flag; the attachment read path still verifies
the retained descriptor, containment, size, and SHA-256 before streaming.

The database trigger is the final guard for protected page fields and deletion.
Application writers also take the runtime epoch and sorted lifecycle locks
before subsystem/page locks. Bulk Re-sync and scheduled version jumps store
the overwritten Local snapshot and advance the live revision in the same
transaction. Standalone delete, restore, and bulk cascades
expand the exact source-and-owner-authorized mutation component under the
hierarchy fence. A frozen root returns `423 page_is_frozen`; an authorized
frozen descendant returns `409 subtree_contains_frozen_page` with only
`blockedCount`, not the descendant's identity or title. The walk crosses
deleted, synced, and foreign-owned intermediates, but rows outside the
authorized standalone mutation set neither block the caller nor leak through
the refusal.

### Collaborative Save and recoverable drafts

`POST /api/pages/:id/collab/commit` accepts a bounded base64 Yjs Snapshot in
`expectedDocumentState` (maximum 1,048,576 characters within the route's 2 MiB
body limit). It is the Save-start state vector **and delete set**, not document
content. The server decodes it canonically and refuses malformed input as
`400 invalid_collab_snapshot`.

Before publication, the collaboration runtime:

1. verifies that Redis transport, the room object, lifecycle revision, writable
   admission, and transport generation are still current;
2. merges the persisted Yjs document, requests a correlated state dump from
   every other active room admission, and refuses on a missing or timed-out
   owner;
3. re-reads the exact owner set, merges persisted state again under admission,
   and only then snapshots HTML and the Yjs document; and
4. proves that the fresh snapshot covers every requested clock **and** the
   requested delete set.

An unconfirmed cross-process state is `503 collab_state_unavailable`; missing
Save-start edits are `409 collab_snapshot_not_received`. The final write
transaction rechecks page identity/lifecycle and current edit authority.
Identity changes return `409 collab_commit_identity_changed`, lost authority
returns `403 collab_commit_authority_changed`, and a frozen page returns
`423 page_is_frozen`.

A successful acknowledgment covers only the captured snapshot. If title,
labels, or the Yjs document changed while Save was in flight, the editor stays
open and reports that the captured version was saved; later local edits are not
discarded.

The editor treats transient offline state and lifecycle loss differently.
Same-lifecycle offline edits remain in the open tab, navigation and unload are
guarded while the collaborative draft is dirty, and Save stays blocked until a
writable connection returns. A freeze that committed, a lifecycle change,
permission loss, document reset, or deletion disconnects the provider and
leaves the existing Y.Doc mounted as an inert, recoverable draft. A freeze
refused with `freeze_busy` is not one of these: the editor keeps writing, and
the freezer is asked to try again after the writers save and close. It is not automatically
reconnected or replayed after a later thaw or reconnect. The recovery strip
offers **Download draft** and **Open current version**. The latter requires a
successful fresh page read before discarding the open draft and asks for
explicit confirmation; a failed read leaves the draft in place.

### Collaborative document epoch and rolling upgrades (#2034)

`page_collaborative_docs.doc_epoch` identifies a document lineage. A tab that
was away while a non-collaborative body write or an inbound Confluence
publication replaced the page declares the epoch it synced with when it
reconnects; the gateway answers `doc_reset` and closes `1001 doc_reset`
instead of admitting it, and the tab shows the same read-only draft with
**Download draft** and **Open current version**. Its document is never merged
into the rebuilt one, so the page body is not duplicated. The same happens to
every editor of a room whose row was replaced under it: the room is retired
and its admission is released without a flush (the published version stays as
it is); the log line is `collab.lineage_retired`, and a refused join logs
`collab.join_doc_reset`. A room write that finds its row gone answers
`collab_lineage_changed` (409) and changes nothing; this is not a writer to
recover, and no admission is retained by it.

An inbound publication (scheduled sync or bulk Re-sync replacing the body of an
existing page) now ends the collaborative lineage in the same transaction,
also while editors are connected. They keep their open documents as drafts;
nothing they typed after the last persist is written over the published
version. The conflict policy that decides whether the incoming version wins is
unchanged.

**Migration 159.** `ADD COLUMN doc_epoch UUID NOT NULL DEFAULT
gen_random_uuid()` uses a volatile default, which PostgreSQL cannot add as
metadata only: the statement rewrites `page_collaborative_docs` once under an
`ACCESS EXCLUSIVE` lock. The table holds one row per page that was edited
collaboratively, each with the full Yjs state, so the rewrite needs about the
table's size in free disk space and blocks collaborative loads and persists
for its duration. It runs at backend startup, before the process serves
requests. Check the size beforehand on a large installation:

```sql
SELECT pg_size_pretty(pg_total_relation_size('page_collaborative_docs'));
```

**Upgrade note.** Let connected editors save before the upgrade. A user whose
tab is offline or blocked downloads the draft before opening the current
version. Do not tell anyone to reload a tab that holds unsaved edits: a reload
discards them.

**Rolling-upgrade gate (several backend processes).** The epoch guarantees
hold when every collaboration-serving backend process runs this version. The
default deployment has one backend process, which restarts as a whole, and
needs no gate for the epoch; it still runs the release checks of the dispatch
lease once (*When the release checks run*, below). A process older than #2034
ignores the declaration, can still overwrite a collaborative row with an
unguarded upsert, and resets a document in place without changing its epoch,
so a deployment with several backend processes upgrades in this order:

1. Switch collaborative editing off in Settings.
2. The switch is cached per process and reaches other processes through the
   settings event. Call `GET /api/collab/config` on **each** old process
   directly, not through the load balancer, and require `enabled: false`. Stop
   a process that cannot be verified.
3. Replace the processes. New-version processes start with the switch off and
   accept no join. From now until step 4 is complete, reconcile no
   `collab.commit.confluence`, `collab.commit.confluence.media`,
   `pages.update.confluence` or `pages.draft.publish.confluence` intent (the
   kinds whose applied recovery ends the page's collaborative document on this
   version; the last two share one reconciler): the recovery route does not
   depend on the editing switch, and an older process would publish the
   recovered body without ending the page's collaborative document (#2127).
4. Only after **every old-version process has been stopped** and its database
   sessions have ended (no session of that process left in
   `pg_stat_activity`, or its runtime fenced through the recovery procedure
   below), confirm the drain from complete evidence, not from the capped
   recovery view:

   ```sql
   SELECT count(*) FROM page_runtime_admissions
    WHERE released_at IS NULL AND purpose IN ('collab_room', 'collab_request');
   ```

   must return 0, and no `collab:active:*` key may have members. A
   `collab_room` admission belongs to a room; a `collab_request` admission
   belongs to a collaborative Save request, which holds it from its snapshot
   until it answers. One that a stopped process left means that Save was still
   in progress. A new-version process may hold a `collab_request` admission
   while it answers a Save; it is released when that request ends, and such a
   Save carries a lease. A stopped process cannot finish a join that had
   already passed its flag check, nor a Save request; a config answer or an
   empty count taken while it still runs does not prove that. An admission
   left by a stopped process is handled by the existing recovery procedure
   (fence that runtime: this releases its admissions and cancels a
   reservation that never dispatched; a dispatched one is listed by step 5)
   and is never force-cleared. If that procedure answers
   `runtime_termination_unverified`, the gate stays closed and collaboration
   stays off.
5. Run the release checks of the dispatch lease (#2132), with collaborative
   editing still off. **Check 1 (gate condition): Saves without a lease that
   still grant write authority.** A dispatched collaborative Save recorded by
   a version without #2132 has no lease, and as long as it has no failure
   marker, no recovery claim and an active owning runtime, every room keeps
   granting write authority on its page:

   ```sql
   SELECT i.id, i.page_ids, i.runtime_id, i.remote_effect_started_at
     FROM page_write_intents i
     JOIN page_writer_runtimes r ON r.runtime_id = i.runtime_id
    WHERE i.status = 'pending'
      AND i.kind IN ('collab.commit.confluence', 'collab.commit.confluence.media')
      AND i.remote_effect_started_at IS NOT NULL
      AND i.remote_terminal_result IS NULL
      AND i.remote_effect_lease_expires_at IS NULL
      AND i.remote_effect_failed_at IS NULL
      AND i.recovery_started_at IS NULL
      AND r.fenced_at IS NULL AND r.quiesced_at IS NULL;
   ```

   It must return no row. Without a recovery claim, `runtime_id` is the
   original owner, which step 4 has stopped. Fence that runtime with
   *Independently verified local termination* (below); the row then reads as
   an unknown outcome and leaves this list. If the fence answers
   `runtime_termination_unverified`, the gate stays closed and collaboration
   stays off. Then reconcile the intent per *Reconciling a fenced intent*. A
   plain commit (`remote_conditional`) can be proven applied or not applied. A
   `.media` commit without a receipt is `remote_terminal_only` and answers
   `409 intent_outcome_unrecoverable`: it stays pending and fenced and its page
   stays read-only. That does not block the gate, and it is not permission to
   force a settlement. Never set a lease or a loss by hand.

   Listed separately, not a gate condition (they already read as unknown, so
   no room grants on their page), each following its existing procedure: rows
   with `remote_effect_failed_at` set; rows with `recovery_started_at` set,
   whose `runtime_id` is now the reconciling runtime (do not fence a healthy
   reconciling runtime for them; retry the reconciliation where it was
   claimed); rows whose runtime is fenced or quiesced.

   **Check 2 (gate condition)** is the rule of step 3: no reconciliation of
   these kinds until step 4 has confirmed that every older process stopped.
   The list of collaborative documents left behind an applied recovery
   (below) is informational.
6. Verify `GET /api/collab/config` on each new process and switch
   collaborative editing on.

**When the release checks run.** With several processes: in step 5. With a
single process: once, at the upgrade from a version without #2132, and again
after a downgrade below migration 162 and a re-upgrade. Before stopping the
old version, switch collaborative editing off and verify `GET
/api/collab/config` on it (steps 1 and 2). Start the new version, which starts
with editing off, run check 1, and reconcile none of these kinds before the old
process has stopped (check 2). Then switch editing on. Later restarts of a
version with #2132 need no check: it leases every Save it dispatches, and a
Save it leaves behind is covered by the lease. Release check 1 does not find
a Save whose lease was lost (its lease is set); a downgrade has its own
procedure (next paragraph).

**Downgrading below migration 162 (#2127, #2132).** The check below is
derived from what an older version does differently with work that is still
pending, kind by kind:

- **#2127.** On this version the applied recovery of
  `collab.commit.confluence`, `collab.commit.confluence.media`,
  `pages.update.confluence` and `pages.draft.publish.confluence` deletes the
  page's collaborative document in its publishing transaction. A version
  without #2127 publishes the recovered body and keeps that document, and the
  next room of the page persists it over the recovered body. Only an intent
  whose remote effect started can be recovered as applied.
- **#2132.** On this version a pending dispatched `collab.commit.confluence`
  or `.media` carries a lease, and a recorded loss keeps it an unknown outcome,
  also after its receipt. A version without #2132 ignores both. Without a
  receipt it still reads such a Save as unknown while an independent marker
  remains (its owning runtime fenced or quiesced, a failure marker, a
  recovery claim); when the recorded loss is the only one, it reads the Save
  as in flight, so rooms of the page can accept edits again. With a receipt
  it reads the Save as no Save at all, whatever else marks it, so the page
  opens for editing.
- **Every other intent kind**, and an intent of these four kinds that never
  started its remote effect, is fenced, cancelled, reconciled and read the
  same way by such a version: #2127 and #2132 change nothing else that an
  older version reads from pending work. Neither change needs anything more
  from the work that is already settled.

So a target without #2127 must not inherit any of the four kinds pending
with a started remote effect, and a target with #2127 but without #2132 must
not inherit either collaborative Save kind pending with a started remote
effect. The procedure applies one stricter rule to every target below
migration 162: when the older fleet starts, no intent of the four kinds is
pending at all (dispatched or not, with or without a receipt, a loss, a claim
or a fence), every one was settled on this version, and no process of this
version can still start or continue one. A target older than the release
before #2127 and #2132 can differ in more; the downgrade notes of every
release in between apply too (*One-time152 Notion identity snapshot upgrade*
forbids rolling an older binary back across that cutover at all).

Switching editing off does not stop new work of these kinds: the
collaborative Save route and the editor's page save do not depend on the
switch, and a Save request that already holds its `collab_request`
admission, still waiting for its first Confluence read, reserves and
dispatches its intent afterwards. Repeating a check while serving processes
still run, or waiting a while, does not drain them.

1. On this version, switch collaborative editing off and verify `GET
   /api/collab/config` on each process (gate steps 1 and 2 above).
2. Take every serving process of this version out of traffic and stop it.
   Each counts as stopped only when its database sessions have ended (no
   session of that process left in `pg_stat_activity`, as in gate step 4). A
   stopped process can neither start nor continue any page write.
3. Start one maintenance process of this version that takes no user traffic
   at all: not behind the load balancer, editing off, reached by
   administrators directly, and used only for the checks, fences and
   reconciliations below. No page edit, collaborative Save, draft publication
   or other page write goes through it.
4. Confirm the drain with the admission query of gate step 4: its count must
   be 0, and no `collab:active:*` key may have members. An admission that a
   stopped process left is released by fencing that runtime with
   *Independently verified local termination* (below), never by hand.
5. **Downgrade check (gate condition).** Every pending intent of the four
   kinds:

   ```sql
   SELECT i.id, i.kind, i.page_ids, i.runtime_id,
          i.effect_started_at, i.remote_effect_started_at,
          i.remote_terminal_result IS NOT NULL AS has_receipt,
          i.remote_effect_failed_at, i.recovery_started_at,
          i.remote_effect_lease_expires_at, i.remote_effect_lease_lost_at,
          r.fenced_at IS NOT NULL AS runtime_fenced, r.quiesced_at IS NOT NULL AS runtime_quiesced
     FROM page_write_intents i
     JOIN page_writer_runtimes r ON r.runtime_id = i.runtime_id
    WHERE i.status = 'pending'
      AND i.kind IN ('collab.commit.confluence', 'collab.commit.confluence.media',
                     'pages.update.confluence', 'pages.draft.publish.confluence');
   ```

   It must return no rows. Settle each listed intent through the maintenance
   process. Fence the owning runtime with *Independently verified local
   termination* unless it is fenced already: that fence cancels the runtime's
   intents whose effect never started. Reconcile every other row per
   *Reconciling a fenced intent*. A row with `recovery_started_at` set names
   the runtime that claimed it: if that is a stopped serving process, fence it
   the same way and reconcile through the maintenance process; if it is the
   maintenance process, retry there. Only that fence's cancellation or a
   verified reconciliation (`reconciled_applied` or `reconciled_not_applied`)
   settles a row.
6. If a listed intent cannot be settled safely (the fence answers
   `runtime_termination_unverified`, or a reconciliation answers
   `409 intent_outcome_unrecoverable`, for example a `.media` commit without a
   receipt), the gate stays closed: keep collaborative editing off and do not
   start the older fleet. Never set or clear a lease, a loss or a failure
   marker by hand, and never force a settlement to make the check pass.
7. Stop the maintenance process as well and confirm that its database
   sessions have ended. With no process of this version running, nothing can
   change these rows any more. Run the admission query of gate step 4 and the
   downgrade check directly against the database: the admission count must be
   0 and the downgrade check must return no rows. If either does not, start
   the maintenance process again and continue at step 4. Only then start the
   older fleet, which reads collaborative editing as off, and follow that
   version's runbook to switch it on.

Upgrading again later runs the release checks above once more.

**Migration 162 and long transactions.** Migration 162 adds two nullable
columns, two `NOT VALID` checks and a trigger to `page_write_intents`: no
rewrite and no scan, and `ACCESS EXCLUSIVE` only for that catalog change. The
migration runner sets no lock or statement timeout, so the migration waits for
every open transaction that touched the table, for example a reconciliation
that reads Confluence inside its verification, and while it waits every later
statement on the table queues behind it, protected page writes of older
processes included. Start the upgrade with no reconciliation running, check
`pg_stat_activity` for transactions older than a few seconds that touch
`page_write_intents`, and let them finish first. Validating the checks
(`ALTER TABLE page_write_intents VALIDATE CONSTRAINT …`) is optional and does
not block writes.

During an ungated mix no guarantee is given; the mixed-version table in
[`12-realtime-collaboration.md`](../architecture/12-realtime-collaboration.md)
describes what to expect.

**Collaborative documents left behind an applied recovery (#2127,
informational).** A recovery that an older version applied published the
recovered body and kept the page's collaborative document. The next writable
join on such a page loads that older document, and its persist can overwrite
the published body. This lists them:

```sql
SELECT i.id, i.kind, i.page_ids, i.settled_at, d.doc_epoch, d.updated_at
  FROM page_write_intents i
  JOIN page_collaborative_docs d ON d.page_id = i.page_ids[1]
 WHERE i.status = 'reconciled_applied'
   AND i.kind IN ('collab.commit.confluence', 'collab.commit.confluence.media',
                  'pages.update.confluence', 'pages.draft.publish.confluence')
   AND d.updated_at <= i.settled_at;
```

Such rows exist before and after the upgrade alike, so this is not a gate
condition. Record the listed pages; do not delete collaborative rows by hand.

## Trust and retention boundary

A published CE baseline is an immutable application record. It binds exact
stored article representations and referenced media to a SHA-256 digest and
keeps independent copies of those media. It is useful for detecting accidental
or unauthorized divergence through the application. It is **not** a WORM
system, a defense against a database/filesystem administrator who can replace
both evidence and digest, or authenticated identity attestation.

`manual_assertion` provenance means exactly that. `reportedSignatories` and
`reportedReference` on the manual freeze request are caller assertions; names,
emails, and references are not independent approvals. This release implements
no cryptographic signature or authenticated multi-party approval; those remain
#278 scope.

Published baselines and their freeze/thaw history have no product TTL, automatic
expiry, capacity eviction, baseline-delete API, or ordinary-retention deletion
path. Thaw makes the live page editable but does not alter or remove the old
baseline. A later freeze creates a new UUID and another retained copy. The
application-level retention promise does not protect against destruction of the
underlying database, attachment volume, encryption keys, or backups.

## Storage layout and database records

Retained bytes live below the ordinary attachment root:

```text
ATTACHMENTS_DIR/
  page-baselines/
    <baseline UUID>/
      <baseline UUID>/
        media/
          <internal media id>
```

The repeated UUID is the current exclusive preparation-attempt identity. The
media filename is an internal storage identity derived from the logical media
identity and filename; it is not the canonical attachment identity. Persisted
`retainedPath` is storage metadata and is deliberately excluded from the
canonical manifest.

Preparation creates directories with mode `0700` and files with mode `0600`,
uses exclusive creation, refuses symlinks, verifies source identity while the
file descriptor remains open, streams and hashes the copy, `fsync`s it, then
reopens and rehashes the destination. A retained copy must be a single-link
plain file and not a hard link to the mutable source. Publication does not occur
until all referenced copies pass verification.

The `page-baselines` root is reserved. The ordinary attachment orphan sweep and
page hard-delete cleanup must never traverse or remove it.

Migration 121 records:

- `page_baselines`: immutable authored fields, exact manifest bytes and digest,
  attachment inventory, preparation/publication state, actor display snapshots,
  and the live page link. States are `preparing`, `prepared`, `published`, and
  `abandoned`.
- `page_baseline_history`: append-only freeze/thaw entries with the original
  page ID, baseline ID, version, manifest digest, content and lifecycle
  revisions, reason, provenance, and immutable actor display name.
- `page_baseline_capacity`: the logical retained-byte reservation total.
- `page_baseline_feature_state`: creation activation and the activating admin
  snapshot.
- `page_lifecycle_outbox`: at-least-once delivery of lifecycle events after a
  committed transition.

Deleting a page or user nulls only designated live foreign keys. The baseline's
`original_page_id`, page identity, actor display snapshots, manifest, history,
and retained files remain. Deleting an ordinary `page_versions` row may null
`version_snapshot_id`; the baseline remains the authoritative snapshot. New
freeze snapshots use the `local` namespace. Migration 157 preserves existing
snapshot UUIDs and baseline links. Bulk Re-sync and scheduled version jumps
also store overwritten edits in Local history. Their shared snapshot helper
refuses to claim a baseline-linked row. If that prevents recording the local
edit, the overwrite fails and the edit stays live.

Migration 120 and migration 121 commit separately. The protected-write trigger
is installed by 121 only after `baseline_id` exists; legacy updates and deletes
remain usable in the interval. Neither migration invents historical approvals.

## Canonical manifest v1

The digest is lowercase SHA-256 over this exact array encoded once with
`JSON.stringify`, then UTF-8 with no BOM and no trailing newline:

```text
[
  "compendiq.article-baseline",
  1,
  baselineId,
  pageIdentity,
  version,
  contentRevision,
  title,
  bodyHtml,
  bodyStorage,
  bodyText,
  labels,
  parentIdentity,
  icon,
  attachments
]
```

Nested values are fixed arrays, not objects:

```text
pageIdentity   = ["page", source, decimalInternalId, confluenceId|null]
parentIdentity = null | ["parent", source, decimalInternalId,
                         confluenceId|null, storedParentKey]
icon           = null | ["icon", kind|null, value|null, color|null,
                         filled|null]
attachment     = [identity, store, pageKey, filename, size, mediaType, sha256]
```

`source` is `standalone` or `confluence`; `store` is `local`, `confluence`, or
`icon`. The attachment `identity` is SHA-256 over the same canonical encoder
applied to `[store,pageKey,filename]`. Labels and attachments are sorted by the
UTF-8 bytes of the label or attachment identity. Article and icon values retain
null versus empty string and false versus null. The encoder rejects objects,
non-integer numbers, unsafe integers, cycles, and malformed/unpaired UTF-16
instead of normalizing them. HTML and Unicode are not normalized; the original
persisted strings are bound as stored.

The manifest digest binds the inventory's logical identities, sizes, media
types, and byte digests. It does not include filesystem paths. This release has
no signature or external trust material that authenticates the database that
stores the manifest.

## Referenced-media coverage

Inspection starts from both `body_html` and `body_storage`:

- Only root-relative `/api/local-attachments/<page>/<file>` and
  `/api/attachments/<page-key>/<file>` prefixes identify internal files,
  including query or fragment suffixes. An external or protocol-relative URL
  containing such a route elsewhere remains external.
- Media URL attributes cover `audio[src]`, `embed[src]`, SVG `image[href]` and
  `image[xlink:href]`, `img[src|srcset]`, image inputs, `object[data]`,
  `source[src|srcset]`, `track[src]`, and `video[src|poster]`.
- `#confluence-attachment:<filename>` references are bound to the persisted
  source-aware page key. Since #1748 the filename is percent-encoded and may be
  followed by `?<attributes>`; one whose attributes name another page or blog
  post as the attachment's container is that page's attachment and is neither
  inspected nor rewritten from the HTML. A reference written before #1748 keeps
  its old decoding, unless it also parses as the #1748 grammar (a filename
  ending in a valid `?name=value` list): a new freeze reads that one by the
  grammar, and rendering a baseline frozen before #1748 falls back to the old
  decoding when the grammar reading is not in its inventory, so it still
  renders.
- Storage-format `ri:filename` references are included even when converted HTML
  no longer exposes them.
- Draw.io captures both the rendered PNG and its `.drawio` XML sibling, from
  storage macros and rendered `.confluence-drawio` elements.
- An uploaded image icon is included from `page-icons` and must have valid,
  readable bytes.
- Empty URLs and `data:` URLs are already inline/pinned. Any other external
  media URL in a media-bearing attribute is refused as
  `baseline_media_external_unpinned`; it is never silently omitted.

Missing, unreadable, unsafe, ambiguous, or changing files refuse preparation.
A cross-page media reference is inspected only after the actor can access the
owning page. If the foreign owner is already frozen, its verified retained bytes
are used; otherwise the foreign owner joins the sorted lifecycle lock and write
intent. Capturing accessible foreign media deliberately brings those bytes into
the new page's evidence scope.

### Configured limits

All values are byte counts or object counts and must be positive safe integers.
The current defaults are:

| Environment variable | Default | Meaning |
|---|---:|---|
| `PAGE_BASELINE_MAX_ATTACHMENTS` | `512` | Maximum referenced media objects in one baseline |
| `PAGE_BASELINE_MAX_BYTES` | `1073741824` (1 GiB) | Maximum total retained media bytes in one baseline |
| `PAGE_BASELINE_MAX_RETAINED_BYTES` | `53687091200` (50 GiB) | Logical cap across published evidence and active reservations |
| `PAGE_BASELINE_MIN_FREE_BYTES` | `67108864` (64 MiB) | Filesystem free-space reserve left after an admitted copy |

These limits apply to retained media bytes. The database also stores manifest
and authored representations. Lowering a limit does not prune old evidence; it
only causes later preparation to refuse. Invalid values fail baseline operations
with a configuration/storage error.

Capacity admission serializes on the singleton capacity row. It adds the new
reservation before copy and refuses when the logical retained total would exceed
`PAGE_BASELINE_MAX_RETAINED_BYTES`. It separately checks filesystem headroom.
Outstanding `preparing` reservations are subtracted from current free space
because some or all of their bytes may not yet exist; a partly copied
preparation is therefore conservatively counted both by `statfs` and by its
reservation. Immediately before copy it again requires the full copy size plus
the free-space reserve. `ENOSPC` and quota exhaustion return
`baseline_capacity_exceeded`; existing evidence is never evicted.

Read-only diagnosis:

```sql
SELECT reserved_bytes, updated_at
FROM page_baseline_capacity
WHERE singleton = TRUE;

SELECT status, count(*) AS baselines,
       sum(reserved_bytes) AS reserved_bytes,
       sum(total_bytes) AS media_bytes
FROM page_baselines
GROUP BY status
ORDER BY status;

SELECT id, original_page_id, status, reserved_bytes, prepared_at,
       abandoned_at, preparation_intent_id
FROM page_baselines
WHERE status IN ('preparing', 'prepared', 'abandoned')
ORDER BY prepared_at, id;
```

Compare these figures with free bytes on the filesystem that actually backs
`ATTACHMENTS_DIR`; container-layer free space is irrelevant when the attachment
volume is mounted elsewhere. Do not edit the capacity row to manufacture room.
Reconcile or safely clean eligible unpublished preparations instead.

## Preparation, reuse, publication, and abandonment

`GET /api/pages/:id/freeze-preview` is not a passive calculation. When creation
is enabled and deployment readiness is true, it performs a two-phase durable
preparation:

1. Under the writer-runtime and sorted lifecycle locks, it rechecks the active
   actor, page visibility, freeze authority, current page state, pending writers,
   and cross-page media access. Inspection hashes sources but writes no retained
   bytes.
2. It atomically stores a `preparing` row, logical capacity reservation, and
   local `baseline.prepare` write intent before filesystem I/O.
3. The intent's effect gate creates the exclusive retained namespace, streams
   and verifies every copy, and persists the effect-finished marker while the
   intent remains pending.
4. Completion reacquires the original revision locks, verifies retained bytes,
   changes the row to `prepared`, and settles the intent in the same
   transaction.

The response is:

```json
{
  "baselineId": "<uuid>",
  "pageId": 123,
  "version": 7,
  "contentRevision": "42",
  "manifestVersion": 1,
  "manifestDigest": "<64 lowercase hex>",
  "attachments": [
    {
      "identity": "<64 lowercase hex>",
      "store": "local",
      "pageKey": "123",
      "filename": "diagram.drawio",
      "size": 1024,
      "mediaType": "application/xml",
      "sha256": "<64 lowercase hex>"
    }
  ],
  "totalBytes": 1024
}
```

A retry by the same actor for the same content and lifecycle revisions reuses
the exact prepared UUID and retained bytes after re-inspection and verification.
It does not mint another directory or reservation. If the active preparation no
longer matches, it is first committed as `abandoned`; cleanup then removes only
that unpublished UUID namespace after its intent is terminal/quiescent and no
live or history row references it. The row and capacity reservation are removed
only after byte cleanup succeeds.

The maintenance poll marks a `prepared` row abandoned if its preparing actor or
live page link has been deleted. It also reclaims a `preparing` reservation
whose intent was durably cancelled before either local or remote effect-start:
reservation and effect-start are separate commits, so a crashed writer can leave
this state. Both use the same guarded byte cleanup and capacity release. It is
not a TTL collector; pending, started, published, referenced or malformed
preparations are not blindly removed.
Publishing a baseline atomically abandons the page's other prepared previews,
including another actor's preview. Maintenance removes their unpublished bytes
and releases their reservations through the same guards; it never evicts the
published baseline.

Publication uses the preview's values:

```http
POST /api/pages/123/freeze
Content-Type: application/json
Authorization: Bearer <token>

{
  "reason": "Approved persisted revision for release",
  "expectedContentRevision": "42",
  "expectedManifestDigest": "<64 lowercase hex>",
  "reportedSignatories": [
    { "displayName": "Release reviewer", "email": "reviewer@example.com" }
  ],
  "reportedReference": "change-123"
}
```

`reason` is 5–1000 trimmed characters, signatories are optional and limited to
20, and the optional reference is 1–500 trimmed characters. The service finds
the actor's matching prepared UUID; it does not allocate another. Under the
final lock it rechecks actor status, visibility, role/group/ACE authority,
content and lifecycle revisions, referenced source bytes, retained copies, and
the persisted governance marker. The page link, published baseline, exact
version snapshot reconciliation, history, audit row, and lifecycle outbox row
commit atomically. A stale preview or media change refuses publication.
An already-frozen page returns `423 page_is_frozen`, including an exact retry.
Changing the caller, reason or reported signatories cannot return success for
evidence that was not recorded.

While the freeze holds the page lifecycle locks it refuses with
`409 freeze_busy` if any locked page has a pending write intent or an
unreleased runtime admission (`assertPageFreezeIdle`). A writable collaborative
room admission is the common case: it exists from the moment an editor joins
write-enabled and is released only by a clean disconnect with a successful
flush, by a server-proven fence, or by one of the server-decided retirements
listed under *Diagnosing blocked writers*, such as a page proven hard-deleted
(#1922). Redis presence is not the authority, and a
read-only viewer holds no admission, so neither blocks. The refusal writes
nothing: no baseline, reservation, history or lifecycle event. The shared
client explains it as "someone is editing this article right now — ask them to
save and close, then try again", and the editor's Y.Doc stays mounted in their
tab. A governed finalization that meets the same condition records
`freeze_busy` on the approved proposal and is retried explicitly once the
writers have left; the approval itself is not lost.

Thaw requires the current baseline and lifecycle revision:

```http
POST /api/pages/123/unfreeze
Content-Type: application/json
Authorization: Bearer <token>

{
  "reason": "Reopen the article for a corrected revision",
  "expectedBaselineId": "<uuid>",
  "expectedLifecycleRevision": "43"
}
```

The reason is 10–1000 trimmed characters. Thaw clears only the live freeze
fields and advances lifecycle revision; it appends a `thaw` history row using
the original baseline version and digest. It never deletes or rewrites evidence
and never replays a local or remote write.

An enabled governance policy vetoes a new direct manual freeze, not an
authorized audited thaw. Thaw remains available regardless of the creation
flag or acting user's Confluence mode, when EE is unavailable, and when a
manual baseline predates the policy. Its historical provenance stays
`manual_assertion`; reopening never upgrades that assertion into approval.

## Activation and rollback gate

The admin activation state is available both in Settings → Governance →
**Article baselines** and over HTTP:

```http
GET /api/admin/page-baselines/activation
Authorization: Bearer <system-admin-token>
```

```json
{
  "creationEnabled": false,
  "deploymentReady": true,
  "blockers": [],
  "activatedAt": null,
  "activatedBy": null,
  "activatedByName": null
}
```

That is the expected default for a clean #276-only deployment: readiness is
available, but creation is still off. The readiness provider selects active
(not fenced and not quiesced) `page_writer_runtimes` and requires
`enforcement_version = 1`. Any other active version reports
`incompatible_page_writer_runtime`. A missing provider reports
`protected_writer_enforcement_not_registered`; an exception while reading
readiness reports `deployment_readiness_unavailable`. Do not work around a
blocker in the database or use a test-only readiness override.

Activation requires all of the following:

1. Back up PostgreSQL and the complete `ATTACHMENTS_DIR` together.
2. Deploy the #276 migrations and enforcement-version-`1` build to every HTTP,
   collaboration, job, sync, and maintenance process that can write pages or
   page media.
3. Stop and drain every older process and job image. Do not activate in a
   mixed-version cluster. Readiness checks registered runtime epochs; it is not
   service discovery for an unstarted, disconnected, or separately configured
   writer.
4. Resolve or conservatively retain every item returned by
   `GET /api/admin/page-write-recovery`; no admission or pending intent may be
   treated as expired.
5. Turn Confluence integration explicitly off for the system administrator
   making the activation request. A missing settings row is enabled, not off.
6. Confirm the activation GET returns `deploymentReady: true` with an empty
   `blockers` array, then enable creation:

```http
PUT /api/admin/page-baselines/activation
Content-Type: application/json
Authorization: Bearer <system-admin-token>

{ "creationEnabled": true }
```

Enabling while the acting administrator's integration is on returns
`409 confluence_integration_enabled`. Enabling while readiness is false returns
`409 deployment_not_ready`. The activation-row lock and runtime-registration
lock close the check/activation race. After creation is enabled—or after any
published baseline exists—migration 124 also refuses registration of an older
runtime that does not implement enforcement version `1`.

The same route with `false` disables **new** previews/finalizations. Once any
baseline exists, never roll back to a binary that lacks lock, read, retention,
or thaw enforcement. On an incident, disable creation and forward-fix while
preserving existing evidence. Disabling creation is not a thaw and does not
unlock frozen pages.

### Requiring approvals for a space

The CE governance marker is what makes a direct manual freeze refuse with
`governance_required` for every article in a space. It is persisted policy, so
it keeps refusing while an Enterprise licence is expired — there is no implicit
fallback to manual freezing, and turning it off is a separate audited
system-admin operation (`PAGE_GOVERNANCE_POLICY_CHANGED`).

```http
GET /api/admin/page-governance/:spaceKey/policy
PUT /api/admin/page-governance/:spaceKey/policy   { "enabled": true }
Authorization: Bearer <system-admin-token>
```

Both answer `{ spaceKey, enabled, policyRevision }`; `policyRevision` is null
until the space has a row, and every change increments it rather than
rewriting the previous revision. The same control is in the Article baselines
panel beside activation.

With the marker on and **no** Enterprise governance hook installed — a
community deployment, or an expired licence — the page's capability fields
report `governanceEnabled: true` with
`governanceProposalStatus: "unavailable"` and
`freezeDeniedReason: "governance_unavailable"`. That is a refusal, not a
fallback: the space stays unfreezable until the workflow is reachable again or
an administrator turns the marker off.

## Authority, access, and redaction

All routes authenticate. Enterprise ACL checks compose with these CE roles when
an Enterprise hook is installed.

| Operation | Required current authority |
|---|---|
| Preview or manual freeze | Active actor, current page visibility, `pages.source = 'standalone'`, the actor's Confluence integration explicitly off, and system admin, space `manage`, or owner of that standalone page |
| Thaw | Active actor, current page visibility, and system admin or space `manage`; standalone owner alone is insufficient; creation and Confluence mode do not gate it |
| Live page history | Active actor and current access to the existing, non-deleted page |
| Frozen page media | Active actor and current access to the existing page; exact original page, baseline UUID, and inventory identity must match |
| Activation | Active system admin whose Confluence integration is explicitly off when enabling |
| Deleted-source evidence and baseline attachment download | Active system admin, rechecked from PostgreSQL; creation and Confluence mode do not gate reads |
| Writer recovery, quiescence, fencing, reconciliation | Active system admin; page ownership or space administration is not sufficient |

Media publication uses current authority on its mutation client. Inherited
Confluence icon permissions do not bypass the page-access verdict. A Notion
media batch additionally retains the original owner and normalized Notion ID in
its durable descriptor; normal publication and recovery must match that import
identity, not merely generic shared-page edit permission.

Page-level history is chronological using an opaque `(created_at,id)` cursor:

```http
GET /api/pages/123/freeze-history?limit=25&cursor=<opaque>
```

`limit` defaults to 25 and is bounded to 1–100. It returns `entries` and
`nextCursor`. An ordinary authorized page reader can see the transition reason,
actor display snapshot, provenance, reported reference, and signatory display
names. Signatory emails are always removed from history responses.

The admin evidence route may include the caller-reported signatory email because
it returns the stored manual assertion:

```http
GET /api/admin/page-baselines/<baselineId>
GET /api/admin/page-baselines/<baselineId>/history?limit=25&cursor=<opaque>
GET /api/admin/page-baselines/<baselineId>/attachments/<attachmentIdentity>
```

Admin history still redacts signatory emails. Attachment download requires
exact persisted inventory membership and verifies the retained descriptor and
digest before streaming. A UUID or hash is never authorization.

After source-page deletion, `page_id` becomes null but evidence remains. The old
`/api/pages/:id/freeze-history` and
`/api/pages/:id/baselines/:baselineId/media/:identity` URLs return not found;
they cannot be used to recover deleted-source evidence. Only the active
system-admin baseline routes above remain available. Actor deletion similarly
nulls the actor ID while retaining the immutable display snapshot.

## Diagnosing blocked writers

Every recovery route below is admin-only and rechecks that the caller is an
active system administrator.
The service repeats that check on the transaction client at fence, recovery
claim, verification, repair and settlement boundaries; a prior route check is
not sufficient. Original-writer authority is checked separately where the
intent kind requires it.

Start with a read; it never changes state:

```http
GET /api/admin/page-write-recovery
GET /api/admin/page-write-recovery?pageId=123
Authorization: Bearer <system-admin-token>
```

The response is intentionally redacted. It never exposes effect descriptors,
authored payloads, actor IDs, or internal revision maps:

```json
{
  "limitPerCollection": 500,
  "truncated": {
    "intents": false,
    "admissions": false,
    "runtimes": false
  },
  "intents": [
    {
      "id": "<intent UUID>",
      "runtimeId": "<runtime UUID>",
      "pageIds": [123],
      "kind": "baseline.prepare",
      "createdAt": "2026-09-19T12:00:00.000Z",
      "effectStartedAt": "2026-09-19T12:00:01.000Z",
      "effectFinishedAt": null,
      "remoteEffectStartedAt": null,
      "remoteEffectsCompletedAt": null,
      "recoveryStartedAt": null,
      "recoveryMode": "local_verified"
    }
  ],
  "admissions": [
    {
      "id": "<admission UUID>",
      "runtimeId": "<runtime UUID>",
      "pageId": 123,
      "lifecycleRevision": "8",
      "admittedAt": "2026-09-19T11:59:00.000Z"
    }
  ],
  "runtimes": [
    {
      "runtimeId": "<runtime UUID>",
      "deploymentIdentity": {
        "host": "backend-0",
        "pid": 1,
        "startedAt": "2026-09-19T11:00:00.000Z"
      },
      "startedAt": "2026-09-19T11:00:00.000Z",
      "quiescedAt": null,
      "acknowledgmentId": null,
      "fencedAt": null,
      "fenceReason": null
    }
  ]
}
```

Each collection is independently limited to 500; inspect `truncated` before
assuming the response is complete. `effectStartedAt` means dispatch was durably
marked before I/O; `effectFinishedAt` means the registered callback returned.
`recoveryStartedAt` means the current runtime claimed verification/recovery
before invoking a callback. None of these timestamps proves what an external
system or filesystem ultimately contains. Only the intent-kind reconciler can
establish a terminal outcome.

A writable room admission remains active until a clean disconnect and successful
flush, or a server-proven runtime fence. Redis liveness, a missing heartbeat,
elapsed time, and process age do not expire it. A few intentional releases need
neither a flush nor a fence, and each is decided by the server:

- the room's retirement on `doc_reset` and on a lifecycle change (freeze or
  thaw), which end the room's document or its lifecycle revision and release
  without a final flush;
- the schema-upgrade retirement described under *One-time152 Notion identity
  snapshot upgrade* (`release_kind = 'upgrade_retired'`), which is justified by
  the write gate it closes in the same transaction;
- a page proven absent (#1922): when the room's final flush fails with
  `page_not_found`, the room re-reads the page inside its release transaction,
  after the runtime and page lifecycle locks, and releases the admission
  (`release_kind = 'clean_disconnect'`) only if the row is gone. A hard-deleted
  page has no row for the room's edits to land in. If the row is still there or
  the proof query fails, the admission is kept; no other flush failure, HTTP
  404 or caller's claim of deletion releases it.

The deleted-page exit releases only the room admission, never a write intent.
The delete's own intent (for example `pages.delete.standalone`,
`pages.delete.confluence` or `pages.bulk.delete.remote`) destroys the row
before it settles, so a room can release while that intent is still pending;
the intent settles, or stays pending for reconciliation, on its own path. Any
other pending intent on the
page refuses the protected delete paths before they destroy the row, so this
exit is no way around a competing pending intent. A flush that only waits for
the page's own pending collaborative Save (`collab.commit.confluence` or
`.media`) is not a failure: the room keeps the admission and retries the flush
and release once that Save settles, at once on its `pages_version` control and
otherwise on a retry that starts at 1 s and doubles to 30 s, so a successful
Save does not leave the page answering `409 collab_session_active` (#1763).
While such an intent stays pending the admission stays active.

**A collaborative Save that failed after dispatch, or whose process stopped
renewing it (#2035, #2132).** A Save whose Confluence write (an attachment
upload or the page update) ended without a terminal result leaves its intent
pending as an unknown outcome until it is reconciled. So does a Save whose
backend process died, lost its database connection or stalled while the Save
was dispatched: it stops renewing the Save's lease. The page's rooms then stop
accepting edits, because they could not persist them:

- *What editors see.* Every tab that could edit the page shows "This editing
  session is now read-only" with "A collaborative save of this page did not
  finish, and its result is unknown. Editing is paused until that save is
  resolved. Your open draft remains below and is not reapplied
  automatically.", **Download draft** and **Open current version**. Save is
  blocked. A user who opens the editor while the state holds sees the first
  two sentences and no draft. Edits typed after the failed Save are not
  persisted and not merged later; **Download draft** is how a user keeps them.
  Tell users to download the draft before they open the current version. The
  tab whose Save was answered 409 at that point goes to the same read-only
  draft on that answer, without waiting for the room to tell it. When the
  process running the Save stopped renewing it, the same read-only draft
  appears, and it stays after that Save succeeds, also in the tab that
  started the Save (whose success message appears as usual). A browser tab
  that still runs an older build of the editor may close that tab's draft on
  the success; do not advise reloading a tab that holds unsaved edits.
- *What ends it.* Only the intent leaving `pending`: reconcile it (below), or,
  for a Save whose process lost only its lease, that Save completing. Nothing
  else clears the state and no timer does. After settlement a newly opened
  editor is writable again if the user may still edit; tabs already on the
  read-only draft stay there until the user opens the current version. A
  reconciliation that finds the Save applied also ends the page's
  collaborative document (#2127): the next editor starts from the recovered
  page.
- *How to see it.* The intent carries the failure marker
  (`remote_effect_failed_at`, migration 160) or a recorded loss of its lease
  (`remote_effect_lease_lost_at`, migration 162). This also lists a pending
  intent with a receipt and a recorded loss, which stays an unknown outcome:

  ```sql
  SELECT id, kind, page_ids, runtime_id, remote_effect_started_at, remote_effect_failed_at,
         remote_terminal_result IS NOT NULL AS has_receipt,
         remote_effect_lease_expires_at, remote_effect_lease_lost_at,
         remote_effect_lease_expires_at <= clock_timestamp() AS lease_expired
    FROM page_write_intents
   WHERE status = 'pending'
     AND kind IN ('collab.commit.confluence', 'collab.commit.confluence.media')
     AND remote_effect_started_at IS NOT NULL
     AND (remote_terminal_result IS NULL OR remote_effect_lease_lost_at IS NOT NULL);
  ```

  The failure marker, the lease and its loss never settle, cancel or release
  anything, and reconciliation, fencing and quiescence do not read them. They
  are not evidence for a recovery. Do not set or clear any of them by hand; a
  database trigger refuses a change of a recorded loss.
- *The lease and its limits (#2132).* The process running a dispatched Save
  renews its lease every 5 s on the database clock; the lease runs 30 s past
  its last committed renewal. When it has run out, the next edit, join or
  periodic sync of an open editor on any process records the loss
  (`collab.commit_lease_lost` on that process) and is refused, unless the Save
  meanwhile recorded its receipt, settled or renewed. For a process that died
  or lost PostgreSQL that is at most 30 s after its last committed renewal.
  Editors that do nothing are told by the bus cue of the process that
  recorded the loss, or at their next edit. `collab.commit_lease_renewal_refused`
  on a living process means its lease was already lost while it was alive (a
  stall, an exhausted pool, a slow database): a false positive. Its Save
  continues and can still succeed; the page's editors then stay on their
  drafts, and newly opened editors are writable once it settles.
  `collab.commit_lease_renewal_failed` is a renewal that missed its 2 s
  deadline; the next one follows. A Save dispatched by a version without
  #2132 has no lease: it reads as in flight until its runtime is fenced or
  quiesced (release check 1 above). A downgrade below migration 162 can
  re-open a page whose Save lost its lease, once that Save has a receipt or
  when no independent marker remains: follow the downgrade procedure above
  first, which stops every serving process and settles every pending intent
  of the four lineage-ending kinds on this version.
- *Limits of the failure marker.* A living process that cannot reach
  PostgreSQL keeps retrying the failure marker (from 1 s, doubling to 30 s)
  and meanwhile refuses edits itself, tells the other processes over Redis
  (its intent id in the set `collab:commit-unknown:<pageId>`, and a bus cue),
  and logs `collab.commit_unknown_marker_failed`. The set is written after the
  first three failure marker attempts failed, which can take up to 30 s, and
  the cue after the Save's request cleanup was attempted. Both Redis commands
  give up at a 5 s deadline instead of waiting for a stalled connection
  (`collab.commit_unknown_latch_failed`,
  `collab.commit_unknown_cue_unpublished`) and are repeated by the next
  retry. A process that got neither the cue nor the key keeps accepting edits
  for that page until the failure marker commits or the Save's lease is lost,
  which the failed Save no longer renews. A backend process older than this
  change knows neither the failure marker nor the control: follow the
  rolling-upgrade gate above.
- *Leftover members of the Redis set.* `collab:commit-unknown:<pageId>` can
  keep the id of a Save that is long settled, when its process stopped
  before removing it. That is harmless: a member is only ever compared with
  the page's current pending Save. The next collaborative Save of the page
  that fails after dispatch removes members whose intent is settled or does
  not exist (up to 32 per failure marker); a page without such a Save keeps
  them, and the key has no expiry on purpose. To clean up by hand, remove only
  ids that are not `pending` in `page_write_intents` (`SREM`). Never delete
  the key or the id of a pending intent: while that Save's failure marker is
  not recorded, the member is what stops other processes from accepting edits.
- *Quiescence.* The room admission of such a page stays active behind the
  pending intent, and its release retries until the intent settles. With the
  failure marker recorded, the failed Save itself no longer holds its
  runtime's drain, also when it failed between an upload and the page update.
  A runtime that hosts no room of the page can therefore acknowledge
  quiescence. A runtime that hosts one cannot drain behind that room
  admission; when that is all that is left on it, quiescence there answers a
  definite `409 runtime_quiesce_blocked_by_collab_commit` (#1934, see
  *Quiescence blocked by its own collaborative Save* below). While the failure
  marker is not recorded, a Save that failed between its phases keeps holding
  the drain as before.

After reconciliation the outcome decides what happens to the page's open rooms
(#2127). **Applied:** the recovery deleted the page's collaborative document in
its publishing transaction, so every room of the page, on any runtime, is
retired with `doc_reset` at the retire hint or at its next edit, last-writer
flush or release retry, and never writes the old document over the recovered
body. Readers move to a read-only draft; writers already on the
`commit_unknown` draft keep it and get no second close. **Not applied:** rooms
of the page on other runtimes persist on their next edit, last-writer flush or
release retry, as before. The runtime that ran the Save
cannot get there while it hosts a room of that page. Reconciliation needs that
runtime fenced, and the room admission it holds behind the pending intent
keeps it from draining. When that is all that is left on that runtime (no
local operation or effect continuation running, and every room admission it
holds is on a page with its own such Save), quiescence there answers a
definite `409 runtime_quiesce_blocked_by_collab_commit` naming the blocking
intent once its wait bound has passed (#1934, see *Quiescence blocked by its
own collaborative Save* below); any other remaining blocker keeps the wait. It
never releases the admission and never acknowledges. Terminate that
process and fence it with independently verified local termination (below);
where that cannot be verified, the fence fails closed and the intent stays
pending. Edits that reached only its room while that Save was running then survive
only in the editors' open tabs. The server SyncStep1 (#1928) asks a reconnecting
tab for them only on a writable, lineage-verified join (a pinned epoch that
matches the page, or the empty-document marker of a tab that holds nothing)
whose browser bundle declares `docReplaySafe` (a bundle from before #1928 is
never asked), which a page whose commit is unknown never grants; a tab told `commit_unknown` keeps them as a read-only
draft with **Download draft** and does not reconnect. Any other flush failure
keeps the admission as before and schedules no retry.

## Runtime retirement and fencing

Runtime rows gate two activations. Besides the baseline `enforcement_version`,
migration 151 (#1881) records `ai_policy_enforcement_version` on every
`page_writer_runtimes` row; an active (not fenced, not quiesced) row at
version `0` — every row left by a pre-#1881 build — reports
`incompatible_ai_policy_runtime` on `GET /api/admin/ai-policy/activation` and
blocks the article AI policy switch until it is retired by one of the
procedures below. The choice matters for the legacy-client window: quiescing
a live old process sets its `quiesced_at`, which restarts the
`legacy_client_window_open` clock for one access-token lifetime (that process
may have issued browser sessions the new observer never saw); fencing a
long-dead row with `durable_no_started_effects` does not. Fence only rows
whose processes are verifiably gone; the bulk loop for many historical rows
is in `docs/architecture/article-ai-policy-activation.md`.

### Preferred: owning-process quiescence

Quiescence must reach the backend process that owns the displayed `runtimeId`.
A load-balanced request can hit another process and will return
`409 runtime_not_local`. Route directly to the owning pod/process (for example,
through its administrative service address or a port-forward) and send:

```http
POST /api/admin/page-write-recovery/runtime/quiesce
Content-Type: application/json
Authorization: Bearer <system-admin-token>

{
  "expectedRuntimeId": "<runtime UUID>",
  "reason": "Drain this writer before deployment replacement"
}
```

The reason is 10–1000 trimmed characters. The receiving process durably audits
the request, permanently closes its writer gate for that process lifetime,
waits for running effects, recovery callbacks and successful intent continuations
to settle, and cancels only proven pre-effect reservations. A successful staging phase is not
a drained writer: its admitted remote/activation phases may finish after the
gate closes, but no new request may start work. Cancellation and acknowledgment
hold the runtime row before lifecycle locks, including against a caller-owned
reservation transaction that has not committed yet.
The durable phase fields distinguish local staging from remote dispatch.
`remoteEffectStartedAt` is absent until a mutating provider phase is admitted;
`remoteEffectsCompletedAt` records the successful final remote phase, not merely
the most recent local stage. Subsequent file activation cannot erase that proof.

Close collaboration connections cleanly and let their flush/release finish.
An unproven final SQL settlement after a successful effect also retains local
ownership. If that continuation cannot finish, terminate the owner and use
independently verified termination; elapsed time does not make it drained.
Quiescence first authorizes and audits the request, then closes the gate.
It checks the administrator again after draining and before acknowledgment.
If that authority was revoked meanwhile, the response is 403 and no durable
acknowledgment is written; the process gate stays closed. An active system
administrator can retry to finish retirement.
Committed no-start cancellations record that administrator in `settled_by`;
the original writer remains `actor_id`.
A successful response is:

```json
{
  "runtimeId": "<runtime UUID>",
  "acknowledgmentId": "<ack UUID>",
  "deploymentIdentity": {
    "host": "backend-0",
    "pid": 1,
    "startedAt": "2026-09-19T11:00:00.000Z"
  }
}
```

Then persist the fence with the exact acknowledgment:

```http
POST /api/admin/page-write-recovery/runtimes/<runtimeId>/fence
Content-Type: application/json
Authorization: Bearer <system-admin-token>

{
  "mode": "owner_ack",
  "acknowledgmentId": "<ack UUID>",
  "reason": "Owning process drained and acknowledged this exact epoch"
}
```

The result is `{ "unresolvedIntents": <non-negative integer> }`. Remove or
restart the quiesced process before returning it to service; its writer gate is
intentionally irreversible for that process lifetime.

### Quiescence blocked by its own collaborative Save (#1934)

Quiescence waits up to 30 s for a full drain. Until then only a drain ends the
wait. From that bound on, the process classifies what still blocks it: at the
bound, on every change of its local work (an operation starts or finishes, an
admission is taken or released, an effect changes state) and at least every
5 s, re-reading the database each time. One classification has a 10 s
deadline covering the connection checkout, the administrator check, the read
and cleanup. A drain always wins: if the process is drained when a timer or a
classification completes, the request goes on to the normal acknowledgment.

The request answers `409` when nothing else runs (no local operation, no
running or successful effect continuation) and every remaining room admission
of this process is on a page whose own collaborative Save
(`collab.commit.confluence` or `.media`) of this process is still pending with
a dispatched remote call and no terminal result. Such an intent is enough to
keep the room's flush, and therefore its admission, from finishing. The body
names ids and kinds only:

```json
{
  "error": "PageWriteError",
  "reason": "runtime_quiesce_blocked_by_collab_commit",
  "code": "runtime_quiesce_blocked_by_collab_commit",
  "message": "…",
  "blockingIntents": [
    { "intentId": "<intent UUID>", "kind": "collab.commit.confluence", "pageIds": [42] }
  ],
  "runbook": "docs/runbooks/immutable-page-baselines.md"
}
```

With a responsive database it arrives at the bound; for a blocker set that
stays the same it arrives no later than 40 s (bound plus one classification).
No time is promised while the blockers keep changing, or while any other
blocker remains (a running operation, a foreign pending intent, an ordinary
flush failure on a page without such a Save): those keep the unbounded wait
described above. A running operation is waited for first; the `409` follows
its drain.

Two other refusals end the request without ids:

- `403 recovery_admin_required`: the administrator was demoted or deactivated
  after the request was accepted. The administrator is checked again before
  any id is disclosed.
- `503 runtime_quiesce_classification_unavailable`: the classification missed
  its deadline, its database read failed or its connection was lost (the
  broken connection is discarded). A result that arrives after the deadline is
  discarded, and a connection that arrives after the deadline runs no SQL.

In every refusal the writer gate stays closed (this process refuses every new
admission and effect with `409 runtime_quiescing`; an already admitted
continuation may still finish), no acknowledgment is written, and
the room admission and the intent stay exactly as they were: nothing is
released, fenced or force-cleared. Sending the request again re-audits it and
runs the same wait.

The way out of the `409`: terminate the process, fence it with
`verified_local_termination` (*Independently verified local termination*
below), then reconcile each named intent. For
`collab.commit.confluence.media` that does not unblock the page: the kind is
`remote_terminal_only`, so after a dispatched upload without a terminal result
reconciliation still answers `intent_outcome_unrecoverable` and the page stays
write-blocked. A Save that failed between an image upload and the page update
leaves a successful upload continuation. While its failure marker (#2035,
above) is not recorded, that continuation keeps quiescence waiting and the
case is not answered by this `409`. Once the marker is recorded the
continuation no longer holds the drain: a parked request re-checks at once and
answers this `409` naming the `.media` intent when only such room admissions
remain.

### Crashed process with no started effects

If the owner cannot answer and every pending intent for that epoch has both
`effectStartedAt: null` and `recoveryStartedAt: null`, request the server-verified
durable no-start fence:

```json
{
  "mode": "durable_no_started_effects",
  "reason": "Runtime is gone and durable state records no dispatched effect"
}
```

The server locks the runtime epoch, proves there is no pending started effect
or recovery marker, cancels only pre-effect intents, and releases its room
admissions. It returns `runtime_effects_started` if either kind of work started.
The reason is an audit explanation, not proof; callers cannot submit a proof object.
Migration 151b applies this same fence automatically to every such pre-upgrade
epoch while migration 152 is still pending (#2063); this endpoint remains the
manual route for any later crash.

### Independently verified local termination

For a started effect, `verified_local_termination` is available only where the
server can verify the original process in the same supported local kernel
scope. The durable runtime identity must carry Linux or Darwin boot identity,
PID namespace, host, PID, and process-start identity. The verifying server must
be on the same host, boot, and PID namespace and must observe either `ESRCH` or
a different process-start identity for a reused PID. Missing/hardened process
metadata, `EPERM`, another host or pod, or coarse identity that cannot distinguish
a reuse fails closed with `runtime_termination_unverified`.

```json
{
  "mode": "verified_local_termination",
  "reason": "Local kernel identity proves the original process is no longer running"
}
```

This proves only that the process died. It does not prove the outcome of an
already-dispatched file or remote request. Started intents remain pending for
kind-specific reconciliation.

Never use a heartbeat, Redis TTL, pod age, operator assertion, or a fabricated
acknowledgment as a fence. There is no force-clear endpoint.

### One-time152 Notion identity snapshot upgrade (#2063)

The upgrade retires the pre-upgrade writer epochs itself, so a killed or
restarted container no longer blocks startup with
`relocation_notion_upgrade_requires_retired_writers`. Migration
`151b_page_writer_upgrade_retirement.sql` runs immediately before152, in its own
transaction, and closes every epoch that still blocks152's guard:

- an epoch with **no dispatched effect** (no pending intent with
  `effect_started_at`/`recovery_started_at`) is fenced with the same
  `durable_no_started_effects` proof `fencePageWriterRuntime` writes; its
  pre-effect intents are cancelled and its room tokens released as
  `runtime_fenced`;
- an epoch that **did dispatch work** is only quiesced and marked
  `upgrade_retired_at` (no owner acknowledgment). Its started intents stay
  `pending`, and its room tokens are released as `upgrade_retired`. Without
  independently verified termination it must not be fenced — a fence is what
  authorises outcome recovery.

Both states close the durable write gate (`assertRuntimeActive`), so an old
process that is somehow still running is refused at its next write; the epoch
row itself is the barrier, because every writer takes it before any page lock.
Retirement happens only while152 is still unrecorded: installs whose
`_migrations` already recorded152 get the column/constraint schema but no
retirement, so a live replica of the running version is not cut.

Consequences and the remaining manual work:

1. **Scale old replicas to 0 before upgrading** if their unflushed
   collaborative-room edits matter. A still-live old replica loses its write
   gate and room admissions at the retirement; its editors' unflushed work stays
   only in their tabs (those tabs run an old bundle, which never sends
   `docReplaySafe`, and never pinned a document epoch on the old replica, so a
   reconnecting tab is not sent the server SyncStep1 that would ask for it
   again, #1928). Never
   restart an old image after the cutover: it would register a fresh active
   epoch the guard cannot distinguish from a live one.
2. **An epoch with dispatched unknown work still needs a termination-verified
   fence** before its intents can be reconciled:
   `POST /api/admin/page-write-recovery/runtimes/<runtimeId>/fence` with
   `verified_local_termination`. A recreated container has a different host,
   boot and PID namespace, so that mode is refused there; such pages stay
   write-blocked exactly as they were before the upgrade (an unversioned remote
   outcome is never invented). `owner_ack` cannot be used — there is no owner
   acknowledgment — and the pair CHECK rejects a fabricated one.
3. Migration152 then runs atomically under the existing migration/hierarchy/
   table locks: add nullable original token; backfill every retained preparation
   from its same immutable-token FK row; clear all Confluence metadata and only
   provenance-matching retained local cutovers; recreate the standalone-only
   normalized index. Other page fields/status/progress/ACL/receipts/files/
   capacity remain. An identity near-match is left alone, not a whole-upgrade
   classifier abort. Known out-of-band token edits invalidate the history
   proof: stop for investigation, not body/ACL guessing.
4. Applied152 is recorded and SKIPPED on subsequent normal startup. Do not
   replay its repair statements manually on every boot: exact compensated
   Confluence/nonNULL metadata is permitted and ignored by the source policy.
   Do not roll an old binary/image back into service after this snapshot cutover.
5. The retirement's DDL waits behind any in-flight transaction that names
   `page_writer_runtimes` or `page_runtime_admissions` (the runner has
   `lock_timeout = 0`). A long writer can therefore delay migration startup; it
   cannot deadlock with a gated writer, and an aborted retirement rolls back
   whole and is retried on the next boot. An independently started reader that
   names both tables (collab room owner scan, recovery listing) can form a
   two-table cycle with it; PostgreSQL does not guarantee which side is the
   victim, so either that request fails and is retried, or this boot's migration
   rolls back whole and the next boot retries it.
6. Each retired epoch writes one `PAGE_WRITER_UPGRADE_RETIREMENT` audit row
   (`user_id` NULL, `metadata.mode`, `metadata.startedIntents`) and the recovery
   listing shows `upgradeRetiredAt` beside a NULL `acknowledgmentId`.

## Reconciling a fenced intent

Reconciliation requires the original runtime to have a server-proven fence.
The request carries only an operator reason; the server selects the registered
closed-kind verifier and constructs proof from fresh observations:

```http
POST /api/admin/page-write-recovery/intents/<intentId>/reconcile
Content-Type: application/json
Authorization: Bearer <system-admin-token>

{ "reason": "Reconcile exact durable state after fencing the original writer" }
```

Success is one of:

```json
{ "intentId": "<uuid>", "status": "reconciled_applied" }
```

```json
{ "intentId": "<uuid>", "status": "reconciled_not_applied" }
```

The reason is 10–1000 trimmed characters. It is not a declaration of outcome.
The server also rechecks the original page set, deletion tombstones, exact
content/lifecycle revisions, editability, and absence of a competing intent.
Unexpected state remains pending.

The receiving process must still admit new work. It joins its local drain
before the first await, then claims the same intent UUID on its active runtime
and records `recoveryStartedAt` **before any verifier callback**. It preserves
the original revisions and local/remote phase evidence. Verification, local
repair, settlement and cache publication remain owned until they finish.
Quiescence cannot acknowledge while one of those callbacks can still write.

A simultaneous attempt on the same process is refused with
`intent_recovery_running`. Once an attempt has fully failed, that same active
process may retry it. If the recovering process crashes, the displayed
`runtimeId` now identifies the owner that must be fenced before another process
can continue. A quiesced or fenced process cannot start recovery; send the
request to an active replacement.
Every accepted attempt, including a same-runtime retry, appends its actual
administrator and reason before verifier or repair work. Failed attempts retain
that attribution even when a later administrator settles the intent. The
in-row history is a current segment, bounded to 32 entries and 64 KiB of
PostgreSQL JSONB text, not a lifetime attempt budget. Before another entry
would cross either bound, migration 122's
`page_write_recovery_history_segments` receives the complete previous segment
and the intent starts a new one in the same locked claim transaction.
Archived segments are append-only, retain actor identities after account
deletion, and prevent deletion of their parent intent. No accepted attempt is
discarded; a transient failure cannot permanently exhaust recovery attempts.
A lost claim-COMMIT acknowledgment still returns a failure and runs no verifier.
The same active process may retry a claim that actually committed; a claim that
rolled back still follows the original owner's verified-fence path. Every retry
rechecks durable ownership and current administration. Connection loss before
acknowledged completion fails the request and discards the broken connection,
rather than escaping as an unhandled client-error event.

A lost **settlement** acknowledgment is different: the connection drops at the
COMMIT that settles the intent, so the request fails although the settlement,
the local publication and, for a collaborative Save or an editor save, the end
of the page's collaborative document can all be durable. Nothing has to be
republished: rooms of the page find the ended document at their next boundary.
Read the intent row instead of inferring the outcome from a retry's answer:

```sql
SELECT status, settled_at, runtime_id FROM page_write_intents WHERE id = '<intentId>';
```

A retry on the same process answers `409 intent_not_pending`, on another
process `409 runtime_not_safely_fenced` (the claim moved the intent to the
first process), and during a running attempt `409 intent_recovery_running`;
none of these says whether the settlement committed.

### `local_verified`

A trusted verifier compares exact local bytes and metadata with the durable
intent. It may prove the intended state present, prove safe absence, or return a
partial state to a registered repairer. Both verification and repair execute
under the recovering runtime's claim described above; a new crash requires
fencing that new epoch. A remote-class intent needs the additional pre-remote
or known-terminal evidence described below before any local repair; it never
gains permission to replay a provider mutation.

For `baseline.prepare` specifically:

- A `prepared` row whose manifest bytes, attachment inventory, sizes, and every
  retained digest verify settles as applied.
- Exact retained bytes under a `preparing` row can be promoted by the trusted
  repair path and then settle as applied.
- Incomplete staged bytes cause the unpublished row to be committed
  `abandoned`; only then may its private directory be removed, the row deleted,
  and its capacity released, settling as not applied.
- An already abandoned preparation resumes the same cleanup without becoming
  publishable again.
- No row plus an absent exact UUID namespace can settle as not applied.
- Bytes without the matching durable reservation are inconsistent evidence;
  they remain pending for investigation rather than being deleted.

Repair rechecks current authority where the intent kind requires it. Do not
manually move, overwrite, or delete retained paths before reconciliation; that
can destroy the observation the verifier needs.

Local standalone, integration-off synced, and bulk hard-delete intents have
registered recovery. Exact deletion tombstones prove which rows committed;
cleanup retries attachments/icons and durable cache publication without
repeating the delete. Once the settlement commits, the deleted pages'
collaboration rooms are closed (4404 `committed_delete`), the page ids
independently and concurrently; a settlement that rolls back closes nothing, and
retrying the reconcile closes them. Not retried: a crash between the COMMIT and
that close, or a COMMIT whose acknowledgment is lost (the reconcile fails but
the intent is already settled, so a later reconcile does not close the rooms).
In both, open sockets close on disconnect and a fresh join answers 4404.
Partial or conflicting evidence stays pending. Once deletion is committed, an
active recovery administrator may finish cleanup even if the original writer is
no longer active.

### `remote_conditional`

Conditional recovery is read-only **at the provider**. The registered reconciler
reads the exact historical result version `E+1` and compares its canonical state
digest with the durable intended digest. An exact match publishes the verified
title, storage body, converted local bodies, local revision and the acknowledged
provider version in the same transaction
that settles the intent. Ordinary completion uses that same publisher. AI Apply
updates only its originally bound improvement record; restore preserves the
pre-restore snapshot and verifies the original history target. Missing or
conflicting completion metadata, unavailable history, a deactivated original
actor, conversion failure or failed local publication leaves the intent pending.
Publication also deletes stale persisted collaborative bytes in that transaction
and queues pages/search cache invalidation on the same intent. Delivery happens
after commit and retries through the existing outbox worker; a Redis outage does
not undo the publication or report the committed change as failed.
Normal Apply and restore also persist bounded provider acknowledgment before
confirming publication. Large replies never enter generic intent metadata.
A compact reply requires exact provider readback, with current authority,
integration mode and credentials re-resolved after admission and again before
readback. A failed read leaves the acknowledgment recoverable rather than
inventing body fingerprints from the submitted request.

A different historical state at `E+1` proves not applied and changes no local
authored state. A remote version that has not reached the expected result,
missing historical version, failed provider read or ambiguous response remains
pending. A successful HTTP status observed by a caller is not proof.

The closed policy assigns this mode only to remote writes with the required
conditional-version evidence, currently AI Apply and version restore. It does
not permit replaying the write during reconciliation.

New Version History restore intents also record the target snapshot's
`source`. When inspecting history for an intent, match page ID, source, and
version number. Legacy restore intents record only the target number.

A restore intent also records the storage-derivation features its storage was
derived with, as `derivationFeatures`: the registered names in ascending
order, and no key while no feature is in force. Recovery derives the restored
version's storage with exactly that record and compares it with
`intendedStateDigest`; an intent without the key was reserved before the first
feature and is derived with none. A value that is not such a list is
`intent_recovery_metadata_invalid`. The digest covers the derived storage and
the effective title, so `intent_restore_target_changed` reports a historical
row that now derives different storage or another title; the row's id, title
and HTML are compared before the provider PUT, not during recovery.

`intent_restore_derivation_unsupported` means the intent names a feature the
reconciling runtime does not register: a restore reserved by a newer release,
reconciled after a rollback or by a pod that has not been upgraded. That
runtime refuses **before it takes ownership**. The original runtime's fence,
the page state and the administrator are checked as for every reconcile, and
then nothing is written: the intent keeps its fenced `runtimeId`, gets no
`recoveryStartedAt` and no recovery attempt, and Confluence is neither read
nor written. Send the reconcile to a process of the release that reserved the
intent. Route to it directly; a load-balanced retry may reach the old pod
again and get the same answer.

A release older than this refusal does not know the key. It claims the intent
first and then answers `intent_recovery_metadata_invalid`, so the intent's
`runtimeId` is now that process, with a `runtime_transfer` entry in its
recovery history, and every other process answers
`409 runtime_not_safely_fenced`. Read the new owner from
`GET /api/admin/page-write-recovery`, retire it with *Runtime retirement and
fencing* (quiesce that process, then fence it with its acknowledgment), and
only then reconcile on a process of the reserving release. Never edit the
intent row to undo the claim, and never reconcile around an unfenced owner.

### `remote_terminal_only`

A fenced intent is not automatically an unknown remote outcome. The trusted
kind-specific recovery distinguishes three states:

- **No remote phase started.** A verifier may recover the exact local staging
  or safely remove it and settle not applied. The fenced epoch, recorded stage
  identity, current authority and observed local bytes remain required.
- **All remote phases completed successfully.** A durable server-owned terminal
  marker and the kind's bounded identity can support provider re-observation and
  the omitted local publication. This repairs a final local transaction failure
  without dispatching another provider mutation. Missing identities, changed
  authority, conflicting observations or an unsupported repair remain pending.
- **A remote phase started but its terminal outcome is unknown.** Reconciliation
  refuses with `409 intent_outcome_unrecoverable`; current values or replayed
  bytes cannot identify which side of the lost response committed after later
  remote changes.

A Confluence delete whose remote delete is known complete and observed absent
finishes the local hard delete, attachment/icon cleanup and cache publication in
the settlement transaction, then closes open collaborative rooms with 4404 after
COMMIT; a writable room then releases its admission once it proves the page row
gone (#1922). An undispatched one restores the hidden row and leaves its rooms open.

Ordinary page updates and draft publications record a successful PUT
acknowledgment before any follow-up GET. A compact reply is therefore not
discarded when readback fails. The receipt keeps command identity/version
separate from fields actually supplied by the provider; it never invents a
returned body fingerprint from the request. Publication requires the exact
expected, non-trashed provider version and agreement with all returned
fingerprints. A failed read can be retried through recovery without replaying
PUT; a conflicting version or trashed page stays pending.
For ordinary attachment uploads, the final per-file receipt and the
all-remote-complete marker commit atomically. An interruption before the outer
callback records completion therefore cannot strand a complete receipt set.
Partial sets and ambiguous acknowledgments still remain pending.
The first upload resolves current authority and credentials inside the remote
callback, just like every later sibling. Its earlier read-only preflight client
is never reused as dispatch authority after an admission wait.

Collaborative Confluence commits with pasted images use
`collab.commit.confluence.media` and an immutable ordered image plan. Recovery
requires one positional `{ accepted: true, filename, attachmentVersion? }`
receipt for every planned image plus the compatible page acknowledgment.
`attachmentVersion` is provider metadata; the marker proves only that the
upload returned a valid attachment object and is not provider byte attestation.
An incomplete, malformed, reordered, or mismatched set is
`intent_terminal_result_invalid`. The complete set is bounded against the
admitted inventory before dispatch and preserved durably for read-only recovery;
an unknown upload outcome is never replayed.

Remote phases recheck the original actor, source identity, page/space authority,
integration mode and current credentials after admission waits. Stored
credentials captured before the wait are not permission to send after the
integration is disabled or a PAT is rotated.

Relocation retains its exact original bodies, ownership/ACL state, child IDs
and attachment receipts in `page_relocation_preparations`. This is
operation-owned preparation, not a full document stuffed into generic intent
metadata. Failed recovery keeps it; terminal settlement removes it in the same
transaction. A known-successful upstream creation is not deleted to compensate
for a later local failure.
Preparation persistence is itself a gated local effect. Recovery distinguishes
an interrupted transaction that wrote no preparation from one that committed
the preparation before the next phase. With exact unchanged local identity and
revisions plus no remote-start marker, an active recovery administrator can
remove a to-Confluence preparation even after the original actor is revoked,
its connection is disabled, or its account is deleted and the intent's live
actor link becomes NULL. This covers both an interrupted preparation marker
and a committed preparation with no provider progress. No authored publication
is authorized by this cleanup. A to-local rollback or any remote-started
relocation still requires the original actor's current authority.
A to-local recovery that finds no local cutover leaves current page ACLs
untouched: intervening grants and revocations are not relocation effects.
After an actual cutover, recovery restores the snapshot only while the current
ACL remains the empty set produced by that cutover. It serializes that check
and restoration with ordinary ACL writers using a short
`SHARE ROW EXCLUSIVE` lock on `access_control_entries` **before locking the
page row**. Restriction refresh writes ACEs and then updates the page, so the
opposite order would deadlock. Changed ACLs refuse recovery rather than being
overwritten.
The acknowledged create ID is committed before readback or uploads; each
acknowledged attachment is committed before the next provider call. The receipt
array is bounded by the admitted inventory, while the generic terminal result
binds its count and ordered digest. It does not impose a new attachment-count
limit. Compact-create readbacks resolve current mode and credentials again.
With no remaining provider mutation, a failed readback can be retried read-only
after fencing the owner; an unknown later upload still cannot be replayed.

Original Notion NULL/spelling is captured and restored exactly. Applied
publication proves current NULL plus ALL existing receipts/content/ACL/child/
attachment fences. A proven-live rollback restores source/owner/token in ONE
root UPDATE before any destructive child/ACE/prepared-file cleanup; the
standalone index excludes its Confluence destination even if the former owner
has imported meanwhile. No original/no-cutover ACL is reapplied merely because
migration cleared metadata. Unknown provider outcome still remains pending;
known successful Confluence publication is never compensated to standalone.

A failure between a provider acknowledgment and that immediate receipt commit
can still leave the effect unknown. No subsequent work widens that unavoidable
durability window.

For the unknown case, keep the page blocked and preserve the intent/provider
evidence for a forward fix or provider-specific investigation. A success log,
elapsed time, process death or an operator's assertion is not the durable
terminal evidence. There is no safe force-clear.

## Cache publication and worker retirement

Page inserts, protected/lifecycle changes, visibility/ownership/inheritance
changes and hard deletes enqueue a coalesced per-page cache invalidation in the
committing SQL transaction. The queue has no page foreign key: deleting a page
must not delete the work needed to stop serving it. Intent-owned publications
also retain their terminal invalidation flag.

Coalescing retains the existing queue row's lock until the page writer commits,
without moving its original queue timestamp. `ON CONFLICT DO NOTHING` is not
equivalent: a worker could consume the older queue entry while a newer privacy
change is still uncommitted, leaving that change with no invalidation to deliver.

The outbox worker retries both sources. It clears delivery work only after real
pages/search cache invalidation succeeds; Redis failure neither loses the work
nor turns a committed page change into a failed publication. Generation-checked
cache fills cannot reinsert a snapshot whose generation was invalidated while
the query was loading. Global invalidation covers other readers; targeted
user invalidation does not evict unrelated users.

These queues and generation checks protect application reads; they are not a
claim that a production reverse proxy, CDN, browser cache, or separately
configured deployment cache invalidates immediately.

Shutdown cancels PostgreSQL pool checkout and lock waits as well as Redis
delivery. An acquired transaction is rolled back by destroying its connection;
a lease arriving after cancellation is returned without starting SQL. Pending
work remains available to the next worker. Do not clear queues manually to make
a shutdown or outage look complete.

## Backup and restore

A usable baseline backup requires **both** PostgreSQL and the complete
`ATTACHMENTS_DIR` from the same backup operation. PostgreSQL contains manifest
bytes, digests, inventory, history, actor snapshots, capacity state, and intent
recovery metadata; the attachment tree contains the exclusive retained copies.
A database-only dump loses the evidence bytes. A volume-only copy loses the
authoritative inventory and history.

The in-app encrypted backup recursively includes all of `ATTACHMENTS_DIR`, so
`page-baselines/` is included, and includes `pg_dump` from the exported database
snapshot. Prefer that path. For manual backups, stop application traffic and
writers while taking the database and volume copies; do not rely on an ordinary
attachment sweep or recreate retained files from mutable live attachments.

Restore the database and complete attachment tree together. After restore, use
the admin evidence route to obtain a published baseline and download each
inventory identity through the admin attachment route; reads verify the
persisted descriptor, exact path containment, size, and SHA-256 before streaming.
A missing or changed retained file is `baseline_storage_unavailable`, not a
reason to regenerate or silently fall back to the live attachment store.

Backups are the protection against storage loss; application permanence is not
a substitute for tested off-instance retention. #278 is not implemented in
this release, so this runbook defines no signing-key or trust-material backup
procedure and operators must not advertise one.
