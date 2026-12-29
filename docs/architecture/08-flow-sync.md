# 8. Confluence Sync Flow

End-to-end flow for ordinary Confluence ingestion into the local Postgres +
pgvector store. It is triggered manually (`POST /api/sync`) or by the
in-process scheduler only while the acting user's integration is on.
This flow does not create, refresh or accept immutable-baseline candidates.

## Sequence

```mermaid
sequenceDiagram
    autonumber
    participant T as Trigger<br/>(scheduler / API)
    participant S as sync-service
    participant CI as core/confluence-integration
    participant R as Redis (lock + status)
    participant CL as confluence-client
    participant CF as Confluence DC
    participant CC as content-converter
    participant AH as attachment-handler
    participant DB as Postgres (pages)
    participant ES as embedding-service
    participant OL as Ollama (/embed)
    participant IW as image-analysis-worker
    participant AS as attachment-store
    participant VL as vision model (/chat/completions)

    T->>S: startManualSync(userId) via POST /api/sync, or runScheduledSync() via the scheduler
    Note over T,S: POST /api/sync, in the route before startManualSync claims the lock: own status syncing → 409, integration off → 200 Confluence integration is disabled (#35;1775)
    S->>CI: isConfluenceEnabled(userId)
    alt explicit confluence_enabled = false
        CI-->>S: false
        S-->>T: idle#59; no lock, credentials or provider call
    else no row or enabled
        CI-->>S: true
        S->>R: SETEX NX sync:worker:lock (TTL 600s)
    alt already locked
        R-->>S: nil
        S-->>T: scheduler skips the cycle#59; API answers 409 with message and status, status and audit untouched
    else acquired
        R-->>S: OK
        Note over S,R: Heartbeat every TTL/3 (200s): EXPIRE sync:worker:lock 600<br/>if still owned, so long runs never let the lock lapse (#35;906)
        S->>DB: SELECT user_settings (decrypt PAT)
        S->>CL: getSpaces(pat)
        CL->>CF: GET /rest/api/space
        CF-->>CL: spaces
        CL-->>S: spaces (filtered to selected_spaces)

        loop for each page (recursively, parent-child)
            S->>CL: getPage(pageId)
            CL->>CF: GET /rest/api/content/{id}?expand=body.storage,version,children
            CF-->>CL: XHTML body + metadata
            CL-->>S: page
            S->>CC: confluenceToHtml(XHTML)
            CC-->>S: body_html + body_text
            opt incoming number exceeds pages.remote_version (#35;1772)
                S->>DB: BEGIN#59; lifecycle + AI-policy locks + SELECT … FOR UPDATE (source = 'confluence')<br/>stale if counter or binding generation moved since the pre-GET read (ee#35;354)<br/>conflict policy + local_modified_at > last_synced
                alt local edit under compendiq-wins / manual-review
                    opt manual-review
                        S->>DB: INSERT pending_sync_versions (title, bodies, binding_generation), SET conflict_pending
                    end
                    S->>DB: Set remote_version and advance local counter if needed#59; COMMIT
                    S->>DB: audit SYNC_CONFLICT_DETECTED (kept_local / queued_for_review)
                    Note over S,DB: no attachment cleanup, download, snapshot or upsert#59;<br/>restriction sync still runs
                else incoming wins (confluence-wins, or no local edit)
                    S->>DB: COMMIT (nothing written)#59; cleanup + download follow,<br/>then the row is rechecked in the upsert transaction
                end
            end
            S->>AH: downloadAttachments(page)
            Note over S,AH: version jump on an existing row (#35;1773): before downloading, the cache is pruned —<br/>files the incoming body references (fetched fresh) or no local source references go#59;<br/>files only body_html / draft / page_versions name (pasted images) stay
            AH->>CF: GET attachments
            AH->>AH: write to ATTACHMENTS_DIR
            AH->>DB: on a real DOWNLOAD only:<br/>SET image_analysis_dirty = true (ADR-027 D4)
            S->>DB: BEGIN + recheck current row FOR UPDATE
            alt row moved since version-jump decision
                S->>DB: COMMIT AI-policy publication only
            else local edit cannot be snapshotted (#35;2037)
                S->>DB: ROLLBACK
                Note over S,DB: Count a page failure and retry on the next walk
            else publication proceeds
                opt version jump overwrites a local edit
                    S->>DB: Store local edit in page_versions with source=local
                end
                opt routine version jump
                    S->>DB: Try saving history within a savepoint
                end
                S->>DB: INSERT/UPDATE pages<br/>SET remote_version = incoming<br/>SET version = GREATEST(version + snapshot increment, incoming)<br/>SET embedding_dirty = true, image_analysis_dirty = true
                S->>DB: COMMIT
                opt local edit overwritten
                    S->>DB: Audit SYNC_OVERWROTE_LOCAL_EDITS
                end
            end
            S->>R: HSET sync:status:{user} progress
        end

        Note over S,DB: Deletion reconciliation (#35;706) — every sync, incremental too
        S->>CL: getAllPageIds(spaceKey)
        CL->>CF: GET /rest/api/content?spaceKey=… (ids only, no expand)
        CF-->>CL: authoritative live id set
        CL-->>S: liveIds
        S->>DB: Select expired Confluence tombstones in this space that are in liveIds
        loop per listed tombstone
            S->>DB: Pin raw ID, admit exact page, recheck binding and grace under lock
            S->>DB: Restore with pending AI policy as sync user, or leave hidden
        end
        S->>DB: SELECT confluence_id FROM pages<br/>WHERE space_key=… AND source='confluence' AND deleted_at IS NULL
        loop per candidate (local row absent from liveIds)
            S->>CL: getPage(confluenceId) — confirm gone
            CL->>CF: GET /rest/api/content/{id}
            alt 404 or 200 status:"trashed" (deleted — #35;766)
                CF-->>S: 404 / 200 trashed
                S->>DB: UPDATE pages SET deleted_at = NOW()<br/>WHERE source='confluence'
            else 200 current / 403 (still there / not visible to this principal)
                CF-->>S: 200 current / 403
                Note over S: leave row in place (shared-space safe)
            end
        end
        opt EE rag_permission_enforcement with successfully walked spaces (#35;1919)
            S->>DB: SELECT up to 100 overdue restricted Confluence pages<br/>in those spaces, applying the sync user's retry delays
            S->>CL: Re-read restrictions and required ancestors, bypassing audit skip
            CL->>CF: GET page restrictions via rate limiter
            S->>DB: Mirror successful reads with pass start stamp, or record failed refresh for user and page
        end
        opt EE rag_permission_enforcement — once per run, including failed walks (#35;859, #35;1771)
            S->>DB: DELETE source='confluence' page ACEs older than their last successful mirror stamp<br/>in the run's spaces, including unfinished sweeps from earlier runs
        end

        S->>R: DEL sync:worker:lock if still owned, in finally (API: the finally of the detached run)
        S-->>T: done
    end
    end

    Note over ES,OL: Embedding worker (separate loop)
    ES->>DB: SELECT dirty pages and content_revision LIMIT N
    loop per page
        ES->>ES: chunk(htmlToEmbeddingText(body_html))<br/>Markdown, fence-aware, section-packed (#35;1265)
        ES->>OL: POST /api/embeddings, resolved model<br/>bare chunk text, no query prefix (#35;1329)
        OL-->>ES: vector at the model's probed width
        ES->>DB: Lock page, verify source content_revision<br/>(moved revision tolerated if title and body_html still match)
        alt embedded text still current
            ES->>DB: Replace page_embeddings and clear dirty if image revision matches
        else title or body changed
            ES->>DB: Roll back, retaining old chunks and newer dirty state
        end
    end

    Note over IW,VL: Image analysis worker (#35;1616, ADR-027 D13) — its OWN repeatable job<br/>on the sync cadence, own worker lock, no-op when image_analysis is unassigned<br/>(#35;1618 stage 2 retired #35;1115 P2's image-EMBEDDING worker)
    IW->>DB: SELECT pages WHERE image_analysis_dirty = true LIMIT N
    loop per page
        IW->>IW: enumerate body_html img src<br/>store follows the URL PREFIX
        IW->>AS: resolveAttachmentBytes(page, source, key)
        AS-->>IW: bytes + sniffed format (or null)
        alt unsupported / too large / oversized / missing
            IW->>IW: skip and COUNT — never resize (D10)
        else content hash + identity unchanged
            IW->>IW: reuse the existing analysis, no request
        else
            IW->>VL: POST /chat/completions (image_url part)
            VL-->>IW: bounded description text
            IW->>DB: UPSERT page_image_analyses
        end
    end
    IW->>DB: reconcile away rows the body no longer references
    IW->>DB: UPDATE pages SET image_analysis_dirty = false<br/>only when nothing FAILED
    Note over IW,ES: the derived text becomes page_embeddings rows with<br/>metadata.source = 'image_analysis' on the next embedPage
```

## Triggers

| Trigger | Source | Cadence |
|---------|--------|---------|
| Manual sync | `POST /api/sync` → `startManualSync` | on demand; answers 409 while any run holds `sync:worker:lock` |
| Scheduled sync | In-process sync scheduler in `backend/src/index.ts` (`startQueueWorkers`) | every `SYNC_INTERVAL_MIN` (default 15 min) |
| Webhook (future) | not yet implemented | — |

## Concurrency & safety

- **One canonical integration reader.** `core/services/confluence-integration.ts`
  owns `isConfluenceEnabled`. Only a persisted `false` means off; a missing
  settings row means enabled and a read failure propagates rather than being
  interpreted as standalone mode. Ordinary sync and read-only capability
  checks never lock the settings row. `lockSettings = true` is reserved for
  baseline mutation/activation transactions that must hold an existing
  explicit-off row stable through commit.
- **Redis lock (`sync:worker:lock`)** — one active sync per shared Redis
  namespace, across backend processes, whichever trigger started it. The
  scheduler (`runScheduledSync` / `startSyncWorker`) skips its cycle while the
  key is held. `POST /api/sync` claims it through `startManualSync` (#1775):
  after the caller's own-status check and the integration check comes an
  atomic `SET NX EX` claim, and only then is `SYNC_STARTED` written (if that fails,
  the claim is released and the status is left alone) and the status flipped to `syncing` — a refused claim answers
  `409 { message, status }` and leaves the status, the audit log and the
  holder's key untouched. The lock is **deployment-global, not per-user**:
  user B's manual sync is refused while user A's manual or scheduled run is
  active, and a running manual sync makes the scheduler skip its tick. The
  600s TTL acts as a dead-man's switch; ownership-checked heartbeat
  re-`EXPIRE`s the key every TTL/3 (200s) so a sync that outlasts one TTL
  can't lapse and admit a second concurrent worker (#906). The heartbeat is
  cleared alongside the lock release in `finally` — for a manual sync, the
  `finally` of the background run the route detaches, success or failure.
  Without a Redis client every trigger proceeds unlocked; a Redis error
  during the claim counts as held.
- **Per-user PAT scope** — each sync decrypts the PAT just-in-time, uses it
  for the duration of the run, and never logs it.
- **Source-aware ordinary sync.** The existing-row lookup checks `pages.source`
  before attachment cleanup/download, snapshots or any inbound write, and every
  later conflict/upsert mutation is limited to `source = 'confluence'`. An old
  `confluence_id` on a standalone row therefore never transfers ownership to
  sync. The protected-page database guard remains authoritative: an inbound
  body or lifecycle mutation cannot overwrite a frozen row. That enforcement
  and explicit thaw are independent of the user's current integration mode;
  re-enabling the integration does not auto-thaw or remove evidence.
- **Conflict policy on an upstream version jump (#1772).** When an existing
  `source = 'confluence'` row's `remote_version` is behind the fetched number, `syncPage`
  applies the sync-conflict policy *before* it cleans the page's attachment
  cache or downloads anything. One short transaction takes the lifecycle and AI-policy locks and
  `SELECT … FOR UPDATE` (`decideConflictPolicyOnClient`). A local edit
  (`local_modified_at > last_synced`) counts when the local body differs from
  Confluence's new version, and also when the bodies are equal but the local
  title differs (a local rename); a local save that left title and body equal to
  Confluence's new version is routine. With a local edit, `compendiq-wins` keeps
  the row (`SYNC_CONFLICT_DETECTED`, `kept_local`) and `manual-review` queues
  the incoming version (`pending_sync_versions`, `conflict_pending`,
  `queued_for_review`). Each queued row records the incoming title and bodies
  and the page's binding generation (ee#354, below). A rename-only conflict
  has an empty body diff. Showing the title difference requires the
  Enterprise API to return the queued title; *Take Confluence* writes it in
  the admitted page-write transaction, and a row with a NULL title keeps the
  local title. Neither policy
  cleans, downloads, snapshots, upserts or resets collaborative state, and
  restriction sync still runs. Otherwise (`confluence-wins`, or no local edit,
  which is a routine update with no audit) the cache is cleaned and
  re-downloaded before the upsert. The upsert re-reads the row under
  `FOR UPDATE` and skips the content write and snapshot if the row moved
  since the decision (for example, a local save during the download). It
  still publishes the AI policy observed on this walk. The gate fences the
  provider counter across the fetch. A concurrent sync or publishing intent
  leaves content and counter maintenance to the current writer.
  When Confluence wins over a local edit (#2037), the upsert transaction must
  store the locked row in `page_versions`. Scheduled sync and bulk Re-sync
  use the same helper: it can claim a body-less placeholder unless a baseline
  references it, and accepts an identical snapshot already stored. A conflicting
  snapshot or storage error rolls back the overwrite, counts the page as failed,
  and leaves it for the next walk. The same transaction deletes the page's
  `page_collaborative_docs` row (#2034): the publication and the end of the
  collaborative lineage commit together. `SYNC_OVERWROTE_LOCAL_EDITS` is
  written after commit and before the retire hint. The superseded version
  appears in Version History when its source and number differ from the live
  identity. Routine updates
  save history on a best-effort basis, including when a local save left the
  title and body equal to the incoming version.
  A kept or queued row records the upstream number. While the bodies differ,
  `compendiq-wins` audits again and `manual-review` queues another version
  on each fetch, through the version-unchanged branch if the counter stayed level. Incremental runs
  re-fetch pages modified upstream in the last 24 hours, and the
  missing-attachment retry re-walks a draw.io page on every incremental run
  (its stored storage renders differently from the kept local body), so such a
  page records the conflict twice per run inside that window and once per run
  after it, until the conflict is resolved. This is deliberate and matches the
  steady state for diverged local content at an unchanged upstream version.
- **No candidate side channel.** A normal Confluence fetch remains a normal
  sync. The unshipped frozen-Confluence capture/refresh/preview/accept/retention
  workflow and its EE adapter were removed; this flow must not recreate them.
- **SSRF guard** — `confluence-client` uses the shared SSRF guard from
  `core/utils/ssrf-guard.ts` to reject URLs pointing at loopback / link-local
  / metadata IPs. Each user-configured Confluence URL is added to a
  per-pod allowlist; mutations (add / remove via Settings → Confluence or
  LLM provider CRUD) are broadcast across pods over Redis pub/sub
  (`ssrf:allowlist:changed`) via `core/services/ssrf-allowlist-bus.ts` so
  multi-pod deployments stay coherent (issue #306).
- **TLS** — respects `CONFLUENCE_VERIFY_SSL` (default `true`) and
  `NODE_EXTRA_CA_CERTS` for self-signed internal CAs.
- **Idempotency** — Confluence rows upsert through the partial unique
  `confluence_id` key and mutate only `source = 'confluence'`; the upstream
  version guard prevents duplicate writes.
- **Distributed live collab rooms (#1448/#276).** `collab:active:{pageId}` is
  only liveness advice. Inbound sync — the scheduled run and the bulk refresh
  alike — skips snapshot-HTML drift unless the remote version is ahead of the
  last recorded `remote_version`; an advance applies the inbound HTML (unless the
  conflict policy keeps or queues a local edit, see above) and deletes the
  page's `page_collaborative_docs` row in that same transaction, ending the
  document lineage (`doc_epoch`, #2034) whether or not a room is live. From that
  COMMIT a room of the previous generation cannot write `body_html` again; the
  retire hint sent after the COMMIT makes it close its sockets with `doc_reset`
  / **1001** right away, and the next writable join seeds a new lineage from the
  published body (see `12-realtime-collaboration.md`). Collaborative commit
  instead takes durable lifecycle admissions, gathers a freshly correlated
  state dump from every PostgreSQL-recorded `collab_room` owner, and fences the
  Redis transport generation before publishing. For a Confluence-sourced page
  with integration on it GETs the remote version and compares it with `remote_version`. A mismatch
  is 409 `{ code: 'confluence_modified' }` with the room left live. With
  integration explicitly off, the same page commits locally and performs no
  Confluence call.
- **Timezone-safe incremental window (#858)** — `getModifiedPages` builds the
  `lastmodified >=` lower bound as a **minute-granular CQL datetime literal**
  (`yyyy/MM/dd HH:mm`, from the UTC wall-clock) widened by a **24h overlap
  margin**. CQL date/time literals are resolved in the Confluence instance's
  configured timezone (not UTC, and not exposed to us); the old bare-UTC-date
  bound silently dropped edits made near a UTC-day boundary on west-of-UTC
  instances, and the miss was permanent because the bound only advances forward.
  The 24h margin provably covers the full real-world offset range (−12h…+14h);
  over-fetching is a no-op because the `version` idempotency guard above skips
  the version-jump branch when the incoming number matches the recorded provider counter.
- **Relocate exclusion (#1123)** — `POST /api/pages/:id/relocate` refuses with
  `409` while `sync:worker:lock` is held, by a scheduled run or (since #1775) a
  manual one. It mutates `source` / `confluence_id`, which the upsert and
  deletion reconciliation both key off; see
  [Page relocate across the boundary](#page-relocate-across-the-boundary-1123).
- **Circuit breaker** — `core/services/circuit-breaker.ts` protects against
  runaway failure against a broken Confluence instance.
- **Per-page failure isolation (#822)** — the per-page loop in `syncSpace`
  wraps each `syncPage` in try/catch: a page deleted or restricted between the
  space listing and its `getPage` (404/403), or content that throws during
  conversion, is logged, counted (`pagesFailed`), and skipped so the remaining
  pages, deletion reconciliation, and the space `last_synced` update still run.
  Only a connection-fatal `ConfluenceError` (401 — revoked/expired PAT) rethrows
  to abort the whole run fast rather than grinding through every page.

## Local edits and the conflict policy (EE #118, #1779)

A page carries a local edit when `local_modified_at > last_synced` — an editor
save, an AI write-back or a draft publish, including every write made while
the integration was off. When an inbound Confluence body meets such a page,
the configured policy (`getSyncConflictPolicy()`, **Settings → Knowledge →
Spaces & Sync → Conflict policy**) decides through one function,
`decideConflictPolicyOnClient` in `sync-service.ts`, for the three writers
listed below. The function runs on the writer's own open transaction (the writer
owns `BEGIN`/`COMMIT`), takes the lifecycle and AI-policy locks, re-reads the row
`FOR UPDATE` (`source = 'confluence'` only) and returns one outcome, first
match wins:

| Outcome | When | What happens |
|---|---|---|
| `stale_observation` | another writer advanced or healed the provider counter, the page's binding generation moved since the pre-GET observation, or a Confluence PUT intent is pending | publish observed AI policy and defer content and version; nothing is queued and no flag is set |
| `frozen_hold` | live baseline attached | record an observation at or below the local version |
| `unchanged` | stored `body_html` and `body_text` equal the incoming ones | nothing to resolve |
| `live_collab_hold` | live collab room, upstream number at or below `remote_version` | counter-only observation for snapshot-HTML drift |
| `queued_for_review` | `manual-review` + local edit | incoming version queued in `pending_sync_versions`, `conflict_pending = TRUE`; `SYNC_CONFLICT_DETECTED` (`queued_for_review`) |
| `kept_local` | `compendiq-wins` + local edit | keep authored content and record observed counters; `SYNC_CONFLICT_DETECTED` (`kept_local`) |
| `apply_incoming` | `confluence-wins`, or no local edit | the writer stores the incoming body and clears the local-edit markers; `SYNC_OVERWROTE_LOCAL_EDITS` only when a local edit was overwritten |

The decision never writes the body, publishes the AI policy or audits by
itself; its only writes are the manual-review queue row and flags. The writer
publishes the policy once on the same transaction for every outcome, writes
the body for `apply_incoming` and, in that same transaction, deletes the page's
`page_collaborative_docs` row (#2034, keyed on the accepted publication and
the exact row it updated, so the unchanged bulk refresh keeps the row). After
COMMIT it calls `recordConflictPolicyAudit` and, only when it replaced the
body, `hintCollabDocRetired`, which prompts the page's rooms to re-read their
row and retire; the hint never fails the sync. Repeated runs
re-evaluate on purpose: a kept page is re-audited and a queued page stacks
another `pending_sync_versions` row on every run.

Callers:

- **Scheduled sync, version-unchanged branch**
  (`applyConflictPolicyForExistingPage`, its own transaction): `apply_incoming`
  with a local edit first stores the locked local version in the Local
  namespace through the shared helper (a `SAVEPOINT` taken after the decision's
  lifecycle, AI-policy and row locks), then sets `remote_version = incoming` and
  `version = GREATEST(version + 1, incoming)`; local 6, remote 5, incoming 5
  ends at version 7 with `local:6` in history. Without a local edit it keeps
  `GREATEST(version, incoming)` and writes no history.
  - A refusal (collision with different content, baseline-linked placeholder,
    or a SQL failure of the snapshot while the connection lives) rolls back
    only the savepoint. The page is held like `kept_local`: content, title,
    version, markers and history stay, the observation and tighten-only AI
    policy are committed, no audit is written, restriction sync still runs,
    and then the page counts as failed. The log carries a fixed `reason` and
    at most a SQLSTATE, never the database error.
- **Bulk refresh** (`POST /api/pages/bulk/sync`: a page's **Re-sync** and
  **Force re-sync**): inside `withPageWriteTransaction`, after
  `lockAiPolicyForPages` and `loadAuthorizedContentWriteState` re-checked the
  authority and revisions captured before the upstream GET.
  - `apply_incoming` and `unchanged`, each without a local edit, run the
    routine refresh. A local edit whose body already matches upstream (a
    title-only rename) is left alone, as in the scheduled version-unchanged
    branch.
  - Before it overwrites a local edit (`confluence-wins`), the route stores the
    local version in the Local namespace on the same transaction. It can
    claim an unlinked body-less Local row. A collision with different content
    refuses the page and appears in `errors` (HTTP 200, `failed` + 1).
  - The replacement sets `remote_version = incoming` and uses
    `GREATEST(version + 1, incoming)` when the edit was snapshotted.
    Otherwise it uses `GREATEST(version, incoming)`.
  - One `sync_run_id` per request stamps queued rows and audit metadata, and
    the audits carry the requesting user. Every committed outcome — kept,
    queued and held included — counts as `succeeded`; the
    `{ succeeded, failed, errors }` shape is unchanged.
- **Scheduled sync, version-jump branch** (Confluence's version ahead of the
  recorded provider counter; `gateVersionJumpByConflictPolicy`, #1772): decides in its own short
  transaction *before* the page's attachment cache is cleaned or anything is
  downloaded. On this branch a local edit whose body equals the incoming one
  but whose title differs (a local rename) is decided like a diverged body,
  and a locked row that is no longer behind upstream is left to the newer write.
  - `queued_for_review`, `kept_local` and held rows skip cleanup, download,
    snapshot and upsert; restriction sync still runs.
  - When incoming content wins, sync cleans and downloads attachments. The
    upsert transaction rechecks the page under `FOR UPDATE`. If the row moved,
    sync only publishes the observed AI policy. To overwrite a local edit,
    sync calls `snapshotLocalVersionBeforeOverwrite` on that transaction.
    If it cannot store the edit, sync rolls back and reports a page failure.
    Routine version jumps save best-effort history with a savepoint inside the
    transaction. A failed insert or history collision leaves that row untouched.
    The upsert records the incoming provider version and advances the local
    revision when a snapshot was preserved, using the same rule as bulk refresh.
  - The overwrite audit is written after the committed upsert and before the
    retire hint; counts change only after a committed upsert. A failed delete
    of the collaborative row rolls the whole publication back.

**Binding generation fence (ee#354, migration 163).** A page keeps its
primary key through relocation, trash is a soft delete, and the same textual
Confluence id can recur after a rebind, so equal ids do not prove which
binding a queued version belongs to. `pages.confluence_binding_generation`
(`BIGINT`, insert seed 0) is owned by the row-local trigger
`pages_confluence_binding_generation_guard`: any UPDATE that changes
`source` or `confluence_id` sets it to the old value plus one; any other
UPDATE naming it keeps the old value. It is not a protected column, so it
never moves `content_revision` by itself. Every enqueue is fenced to the
fetch it came from:

- The scheduled sync's pre-GET observation in `syncPage` reads the generation
  as text beside the provider counter. `decideConflictPolicyOnClient`
  compares it with the locked row before both queue-producing branches (the
  body branch and the version-jump title-only branch); a mismatch is
  `stale_observation`. Ordinary edits do not move the generation.
- Bulk refresh passes no observation: its `loadAuthorizedContentWriteState`
  recheck of `content_revision` and `lifecycle_revision` already fails when
  `source` or `confluence_id` changed during its GET.
- `queueIncomingVersionOnClient` stores the locked, matched generation in
  `pending_sync_versions.binding_generation`. NULL means the binding is
  unknown (queued before migration 163 or by an older process).

Generations are compared as canonical text or in SQL, never as JavaScript
numbers.

**Take Confluence (Enterprise resolver, ee#354).** Inside its admitted
page-write transaction the resolver locks the queue row and the live page row,
then refuses with 409 and writes nothing when the page is trashed
(`page_in_trash`), no longer a Confluence page (`page_source_changed`), the
queued generation is NULL (`conflict_binding_unknown`) or differs from the
live one (`conflict_binding_changed`). Otherwise, if the page has a local edit
(`local_modified_at > last_synced`), it stores that edit with
`snapshotLocalVersionBeforeOverwrite` (a collision answers
`local_edit_snapshot_conflict` and rolls everything back), then sets
`remote_version = incoming` and
`version = GREATEST(version + snapshot increment, incoming)` together with the
body and title. **Keep local** and discard are unchanged and remain the way to
drain refused rows. Conflicts queued before migration 163 stay refused for
Take Confluence.

**Local edit snapshots.** Bulk refresh, scheduled version jumps and scheduled version-unchanged overwrites use
the same transactional snapshot helper (#2037, #1918). A baseline-linked
placeholder is ineligible for reuse. Local edits saved by this helper appear
as non-current Local history immediately, even when Confluence is at or below
the edit's version number. The scheduled version-unchanged branch uses it too
(#2091), with the hold-and-fail refusal described above; a refused version jump
rolls back instead.

**Editor save fence (#2175).** An inbound write that saves no snapshot leaves
the local `version` level whenever it is already at or above the incoming
number: Bulk Re-sync and the scheduled version-unchanged write without a local
edit, and a scheduled version jump whose routine snapshot finds its history
slot taken. The version test of `PUT /api/pages/:id` cannot see such a write.
The editor therefore returns the `editBase` it read with the page
(`content_revision` plus a SHA-256 of title and `body_html`), and the save is
refused with the same 409 when the revision moved and the digest differs.
A write that moved only the revision (labels, icon, attachments, a
counter-only observation) is not a conflict. A request without `editBase`
keeps the version test alone.

### Counter-only observations for held and frozen pages (#1918)

The editor, Version History and stale-edit guards use the monotonic local
`pages.version`. Sync and Re-sync record Confluence's last observed
`pages.remote_version` in either direction, including unchanged content and
legacy rows backfilled with a too-high provider counter. An inbound number
above `remote_version` is a version jump even if it equals the local number.

For an editable page whose content the policy keeps or queues, one statement
under the row lock sets `remote_version = incoming` and
`version = GREATEST(version, incoming)`. Title, body and unpublished edit
markers stay in place. The write creates no history and leaves the embeddings
and collaborative document intact. A local counter advance still moves
`content_revision`, so a save based on the older local number gets the
normal stale-edit 409. The embedding publication fence compares title and
body when the revision changed.

A frozen page records observations at or below its local counter without
moving its content revision. It defers an ahead observation until the next
fetch after thaw. The Enterprise resolver keeps the same remote-counter rule
for **Take Confluence** (ee#354, above): frozen pages stay refused by
admission, and an applied entry records its queued number while the local
counter stays monotonic.

### Publish and recovery (#1918)

The editor, draft publish, Confluence version restore, collaborative commit
and Apply improvement send `remote_version + 1`. An acknowledgment advances
the local counter to `GREATEST(version + 1, acknowledged)` and records the
acknowledged provider number. A local-first draft already advanced the local
counter, so its receipt uses `GREATEST(version, acknowledged)`. New intents
carry both expected numbers. A manual-review queue blocks all five publishers
with `sync_conflict_pending` before provider work or intent reservation.
Compendiq wins permits the next publish to replace the observed upstream
version with the kept local edit. Recovery still accepts legacy single-counter
intents.

## Transport retries (#1776)

`ConfluenceClient`'s REST calls go through `fetch` → `withRetry`
(`confluence-client.ts`) and `downloadAttachment` through `withRetry`
directly: up to `maxAttempts` (default 3) attempts with exponential backoff,
where a 429's `Retry-After` replaces the computed delay. Whether a failed
attempt is re-sent depends on the HTTP method (`isTransientError(err, method)`):

| Method | 429 | 502 / 503 / 504 | `ECONNRESET`, `ETIMEDOUT`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_SOCKET`, `ECONNREFUSED` |
|---|---|---|---|
| GET / HEAD, including `downloadAttachment` | retry | retry | retry |
| POST / PUT / DELETE: `createPage`, `updatePage`, `deletePage`, `addLabels`, `removeLabel` | retry | **one attempt** | **one attempt** |

The client checks transport codes on the error, its cause and individual connection attempts in an `AggregateError`. It also recognises legacy messages containing `ECONNRESET`, `ETIMEDOUT` or `UND_ERR_CONNECT_TIMEOUT`.

- **A 429 is re-sent for every method.** Confluence (or its proxy) refused the
  request before processing it, so re-sending is safe; the Notion client
  applies the same rule.
- **A mutation's gateway status or dropped connection is surfaced, never
  re-sent.** Neither says whether Confluence applied the request. Re-sent, a
  create that had landed answered `400 A page with this title already exists`
  and an update that had landed `409 Version must be incremented`: definite
  errors for writes that succeeded, and a re-sent request can repeat its side
  effect. The caller now receives the original 5xx `ConfluenceError` or
  transport error. The page-write intent layer already treats any failed
  remote phase as an unknown outcome: the original runtime refuses to reissue
  it (`intent_outcome_unknown`) and the write-intent reconcilers settle it.
- Any other status (400, 401, 403, 404, 500, a non-JSON 2xx) is never retried,
  whatever the method. `updateAttachment` and the streamed
  `downloadAttachmentToFile` bypass `withRetry` and are never retried.

## Transport retry delays (#1778)

`ConfluenceClient.fetch` and `downloadAttachment` retry through `withRetry`
(`confluence-client.ts`), which sleeps between a failed attempt and the next.
That sleep runs outside the per-attempt request timeout
(`AbortSignal.timeout(30_000)` in `fetchOnce`), so it has bounds of its own:
`computeConfluenceRetryDelayMs` computes every sleep as

```text
min(max(retryAfterMs ?? baseDelay × 2^attempt, RETRY_DELAY_FLOOR_MS) + jitter(0–500 ms), RETRY_DELAY_CEILING_MS)
```

| Bound | Value | Why |
|---|---|---|
| `RETRY_DELAY_FLOOR_MS` | 1 s | One slot of the 60 RPM pacing (`acquireToken`) and the `baseDelay` default, so a `Retry-After: 0` or a tiny `baseDelay` cannot turn the ladder into a hot loop. |
| `RETRY_DELAY_CEILING_MS` | 30 s | The per-attempt request timeout, so no sleep outlasts what one request may take; uncapped, a `Retry-After: 3600` parks the call for an hour. |

- A 429's `Retry-After` replaces the backoff before the bounds apply, whether
  delay-seconds or an HTTP-date (`parseRetryAfter`); an HTTP-date far in the
  future is capped like any other value. An unparseable or negative value
  falls back to the backoff.
- The default backoff (1 s, 2 s, … plus jitter) lies inside the bounds and is
  unchanged; a step past 30 s is capped.
- **Deadline.** With the defaults (`maxAttempts` 3) a REST call through
  `fetch` ends within 2 sleeps × 30 s + 3 attempts × 30 s = **150 s**,
  whatever the server answers. Time queued for a rate-limit token
  (`acquireToken`) comes on top: it depends on the configured RPM and the
  requests in flight, not on any header. `downloadAttachment` sleeps within
  the same bounds; its attempts carry their own 60 s timeout per download-URL
  candidate. No caller passes an `AbortSignal` into `fetch`, so these bounds
  are the deadline of a retrying call.

## Deletion reconciliation (#706)

Pages removed in Confluence are reflected locally by `detectDeletedPages`, which
runs on **every** sync — incremental as well as the ≥24h full sync — so deletions
surface within a normal sync cycle rather than lingering until a rare full run.

- **Bounded cost.** The authoritative live id set comes from a dedicated cheap
  listing (`getAllPageIds`: ids only, no `expand`), so a candidate set is derived
  by set difference rather than re-fetching every page. The incremental
  modified-pages list can't be used for this — it only holds pages that changed.
- **Shared-space safety.** A page absent from one principal's listing is *not*
  assumed deleted (it may simply be restricted from that user). Each candidate is
  confirmed gone via a direct `GET /content/{id}` — a **404** *or* a **200 with
  `status: "trashed"`** — before its row is soft-deleted; a `200` (`current`) / `403`
  leaves the row untouched, so one user's restricted view can no longer nuke pages
  others can still see. Confirmation fetches are capped at
  `MAX_DELETION_CONFIRMATIONS`. `spaces.deletion_reconcile_cursor` records the
  last `pages.id` attempted; the next cycle resumes after it and wraps at the
  end (#1439). The cursor advances after every completed batch regardless of
  whether candidates were deleted, still current, or inconclusive, so surviving
  rows cannot permanently starve later candidates. It is written only after the
  batch finishes, making a crash repeat safe confirmation work rather than skip
  unprocessed rows. Per-candidate confirmation still prevents a mass false delete.
- **Trash counts as deleted (#766).** Confluence DC's `DELETE /rest/api/content/{id}`
  on a current page moves it to the space **Trash** rather than purging it, and —
  depending on the DC version — `GET /content/{id}` may still answer `200` with
  `status: "trashed"` instead of 404. #719 originally treated such a page as *still
  present*, which meant pages deleted via Compendiq's **own Delete button** (which
  trashes upstream) were never reconciled if a post-delete local failure left a row
  behind. Reconciliation now treats `trashed` as gone: trashed content is already
  absent from the live listing (only `current` content is listed), so a trashed
  confirmation can only mean "deleted", never "restricted from this principal".
  Restorability is preserved on the Compendiq side: the local row is *soft*-deleted
  and survives (hidden) for 30 days before `purgeDeletedPages` — mirroring the
  Confluence trash's own recoverability — and a page restored from the Confluence
  trash is revived locally by the reconciliation revival cross-check (below).
- **Revival cross-check (#766 review).** Restoring a page from the Confluence trash
  creates **no new version** (`lastmodified` is unchanged), so the incremental
  sync's `lastmodified >=` CQL window can miss it. After a successful live-ID
  listing, `detectDeletedPages` selects only expired Confluence tombstones for
  that space. Each restoration pins the opaque ID and locks and revalidates
  the original page and binding generation in a separate READ COMMITTED
  page-write transaction. With no active policy observations it only clears
  `deleted_at`. Otherwise the sync user must be able to publish the required
  policy: restoration, policy, derived-state purge and evidence commit
  together. A refused candidate stays hidden; other candidates still run.
  A later eligible listing can restore it without a modified page or a GET.
  If already strict enough, the row can be restored while activation is
  closed, but its observation is not consumed.
  Scheduled unchanged and version-jump decisions also use READ COMMITTED.
  A restrictive preflight pins the same key before reading journals or
  recording an observation. A closed refusal on the same live binding does
  not reopen a consumed observation; loss of the original binding records
  only the labels in this successful GET. If either policy-setter check denies
  a tightening during content revival, the transaction undoes content, history
  and collaborative changes before retaining that observation. A denial during
  listing leaves that candidate hidden without blocking the others. Neither
  path borrows the observer's credentials. The walk that deferred the content
  neither advances its cursor nor emits `sync.completed`, even if reconciliation
  later restores the row safely.
  **Grace window**: the delete routes record their delete *intent* as a soft-delete
  *before* calling Confluence — until that upstream DELETE lands, the page is still
  in the live listing, and a concurrent reconciliation would otherwise resurrect a
  row that is mid-delete. Only rows whose `deleted_at` is older than
  `REVIVAL_GRACE_SECONDS` (15 min — far above the Confluence client's 30–120s HTTP
  timeouts) are revived; a genuine trash-restore is unaffected because its row was
  soft-deleted in an earlier cycle, so the grace has long elapsed.
- **Per-cycle fan-out.** Reconciliation is invoked once per (user × space); a shared
  space would otherwise repeat the listing + confirmation fetches per user each cycle.
  A best-effort Redis `SET NX EX` guard (`sync:reconcile:{spaceKey}`) lets the first
  run per space claim the cycle and the rest skip. It fails open when Redis is absent
  (runs per-user, as before) and can only narrow work — a true deletion is 404 for
  every principal, so whoever reaches the space first reconciles it.
- **Soft delete + purge.** Reconciled rows are soft-deleted (`deleted_at`), then
  hard-purged after 30 days by `purgeDeletedPages`. A subsequent re-appearance in
  Confluence revives the row via the reconciliation revival cross-check above;
  `syncPage`'s upsert `ON CONFLICT … DO UPDATE` (and the version-mismatch update
  path) also set `deleted_at = NULL`, but only fire when the page is modified
  upstream or a full sync runs. **Purge re-confirms before the point of no
  return (#766 review)**: purge irreversibly destroys the row and all local
  enrichment (embeddings, version history via FK cascade), so each candidate is
  re-confirmed gone upstream (`GET /content/{id}` → 404 or `status: "trashed"`)
  first. A `200 current` answer skips the purge (the page exists upstream — left
  for reconciliation); an inconclusive answer (403/5xx/network) defers to a later
  cycle. Confirmations are capped at `MAX_DELETION_CONFIRMATIONS` per run, oldest
  first; a larger backlog converges over subsequent cycles. A purge that goes
  through returns `id, confluence_id` and, per row, drops the attachment cache
  (`cleanPageAttachments`, by `confluence_id`) **and** the uploaded page icon
  (`page-icons/<pages.id>/`, #1349) — the two stores are keyed differently, and
  the icon store is one nothing else ever collects from. See the unsync section
  below for why the icon delete always follows a committed `DELETE`.

The same 404-tolerance applies to **user-initiated delete** (`DELETE /api/pages/:id`
and the bulk path): if Confluence answers 404 the remote page is already gone, so
local cleanup proceeds and the delete succeeds instead of failing with
"Resource not found". Any non-404 error still surfaces (no silent data loss).

### User-initiated delete ordering (#766)

The delete routes used to call Confluence first and then run several separate
local statements with no transaction — any post-upstream failure stranded a
**live** local row whose Confluence counterpart was already gone, and nothing
converged it. The routes now order the work so the two stores can never diverge
visibly:

1. **Record the delete intent locally first** — soft-delete the row
   (`deleted_at = NOW()`, one atomic UPDATE). Every user-facing query filters
   `deleted_at IS NULL`, so the article disappears immediately.
2. **Call Confluence** (`DELETE /rest/api/content/{id}` — irreversible; trashes
   the page upstream).
3. **On upstream success or 404** — finish the hard local cleanup
   (`pinned_pages` + `pages`; embeddings/versions cascade via FK) inside **one**
   `BEGIN…COMMIT` on a dedicated pool client, deleting `RETURNING id`.
   Filesystem work follows, best-effort (it can't join the transaction), and
   the two stores follow **different** rules there: the attachment **cache** is
   cleaned either way (re-fetchable from Confluence, so orphaned files are the
   acceptable cost of a rollback), while the uploaded page **icon** is
   discarded only for the ids the COMMIT actually returned — see the unsync
   section below for why. That branch matters because step 3's `catch`
   deliberately does not re-throw.
4. **On upstream failure (non-404)** — clear the soft-delete (only if this
   request set it) and surface the error: **neither side changed**.

Failure containment: a crash between 1 and 2 leaves a hidden row for a page
that still exists upstream — the reconciliation revival cross-check restores it
once the soft-delete is older than the grace window (the sync upsert would also
restore it, but only if the page is modified upstream or a full sync runs).
A local failure after a successful upstream delete leaves at worst a hidden
soft-deleted row that `purgeDeletedPages` removes within the standard 30-day
window — never a live orphan. The bulk path applies the same shape per batch
(intent for all candidates up front, per-page restore for upstream failures,
one cleanup transaction for the upstream-deleted set).

## Listing pagination (#903, #1777)

Every multi-page Confluence listing in `confluence-client.ts` pages the same
way: spaces (`getAllSpaces`), the audit log (`getAuditRecords`), the
incremental CQL search (`getModifiedPages`), child pages (`getAllChildPages`),
a space's pages and page ids (`getAllPagesInSpace`, `getAllPageIds`), a page's
attachments (`getPageAttachments`) and its version list (`getPageVersions`).
Each one requests a `limit`, continues **only while the response carries
`_links.next`**, and advances `start` by the number of results that response
actually returned. Confluence DC may return fewer results than the
requested `limit` while more remain; the client relies only on `_links.next`
to detect pagination end, regardless of whether a page is full or partial.
Before #1777 the attachment list still stopped at the first
short page — a server capping responses at 25 cut a page's attachments to the
first 25, and sync then skipped every image or diagram whose attachment was not
in that list — and the version list advanced by the requested 100, so after a
short page it jumped to the next window and the Version History import lost
the versions in between.

A response without `_links.next` is the last page even when it is full, so no
extra request probes past it. An empty page also ends the loop (the guard
against a `next` link that never advances), and `getPageVersions` keeps its
1000-request cap for a `next` link that never ends. Whether the version
endpoint caps its page size in practice has not been verified against a real
instance; the rule is correct either way.

## Page restriction mirror and the stale-ACE sweep (EE, #859, #1771, #1919)

Only with the Enterprise `rag_permission_enforcement` flag; CE and unflagged
EE skip all of it (`syncPageRestrictions` and the sweep both short-circuit).

- **Mirror per re-read page.** Both branches of `syncPage` end in
  `syncPageRestrictions` (the incremental draw.io repair reuses `syncPage`).
  It resolves the page's effective read restriction — its own, else the
  nearest restricted ancestor, ancestors cached per run — and writes one
  `access_control_entries` row per mapped principal (`source='confluence'`,
  `synced_at` = content walk or periodic pass start; unmapped principals are
  skipped, implicit deny), with `pages.inherit_perms = FALSE` and
  `pages.restrictions_synced_at` = the same stamp in one transaction. An effectively public page gets
  `inherit_perms = TRUE` and the same stamp.
- **Walked is not always re-read.** The audit-log fast path (no `Permissions`
  event for the page in the covered window) and a failed restriction fetch
  leave `restrictions_synced_at` alone and only bump `synced_at` on entries
  belonging to the last confirmed mirror. An older overlapping run preserves
  a newer ACE timestamp during either path.
- **Sweep set (#1771).** Once at the end of the run,
  `sweepStaleConfluenceAces` deletes `source='confluence'` page rows whose
  `synced_at` is older than their page's last successful mirror. This removes
  de-listed principals and the Confluence ACEs of pages that returned to
  inherited space permissions.
- **A failed walk still sweeps.** When the walk throws (a revoked PAT, a
  failed listing, in the same space or a later one), `syncUser` runs the
  sweep before rethrowing, so the de-listings of the pages the run already
  re-read are applied; a sweep error after a failed walk is logged and the
  walk error stays the run's outcome. The next successful sweep for the space
  uses the stored mirror stamp to recover from an interrupted or failed sweep
  without another restriction read.
- **Everything else keeps its last mirror:** pages whose fetch failed or was
  deferred, pages outside the content walk and refresh pass, and pages removed
  upstream (soft-deleted, so hidden
  on every read surface; their rows grant nothing). Before #1771 the sweep aged
  out every stale row in the run's spaces, so the first incremental run after a
  full walk hid every unmodified restricted page from its readers.
- **Space bound (#859).** Pages outside the run's spaces are never swept, so
  one user's run cannot touch another user's spaces.
- **Mode per space, scope per page.** One run can walk one space fully and
  another incrementally; eligibility follows each page, never a run-level flag.
- **Periodic refresh and latency.** The restriction-only pass attempts at
  most 100 due restricted pages across successfully walked spaces. It selects
  oldest first using the later of the last successful mirror and that sync
  user's last failed attempt for the page (migration 156). It bypasses the
  audit skip and requires a successful restrictions response. Failed ancestor
  reads are shared across the batch. With readable restrictions
  and capacity under the cap, changes on these pages propagate within
  `RESTRICTION_REFRESH_INTERVAL_HOURS` (default 24 h) plus `SYNC_INTERVAL_MIN`
  (default 15 min). New restrictions on previously unrestricted pages still
  depend on the content walk.
- **No cache code.** ACE inserts and deletes are fenced in the database by the
  migration-129 trigger (page cache invalidation queue).

## Version history backfill (#722/#724)

Confluence version metadata (edit time, author, commit message) is not fetched
during the regular sync — only the latest body and version number are written.
Full version list import is **lazy-on-open**: when a user opens the Version History
dialog, `GET /api/pages/:id/versions` calls `backfillVersionHistory` which hits
`GET /rest/experimental/content/{id}/version?expand=by,message` and upserts each row
into the `confluence` namespace of `page_versions` via `upsertVersionMetadata`. A new row has a `vN` title
and no body. On conflict, the import fills missing edit time, author, and
message fields while preserving the existing title and body (#2038).
The experimental path is the only one Confluence **Data Center**
serves for the version list — on DC, `/rest/api/content/{id}/version` has no GET
collection (only DELETE of a single version), which used to 404 every backfill and
collapse the dialog to just the current version (#780). A 404/405 on the
experimental path falls back to the Cloud-style stable path for forward
compatibility; whichever path answers is reused for the remaining pagination pages,
which follow `_links.next` and advance by the number of versions each page
returned (see [Listing pagination](#listing-pagination-903-1777)). The historical body (`body_html`) for each old version is fetched even
lazily when a user previews, compares, or restores that version
(`GET /api/pages/:id/versions/:version` triggers `getHistoricalBody` when
`body_html IS NULL`). Both calls are best-effort: failures never fail the request,
so the dialog still opens. Since #763 the list endpoint additionally reports the
backfill outcome as `backfillStatus` (`ok` | `skipped_no_credentials` | `failed`,
plus a human-readable `backfillDetail`) so the UI can distinguish a complete
history from one whose Confluence import never ran (viewer has no stored PAT —
backfill uses the *viewing user's* credentials via `getClientForUser`) or failed.
For `failed`, the `backfillDetail` wording further distinguishes a client-construction
failure (stored credentials unusable, e.g. PAT decryption error — Confluence was
never contacted) from a failed Confluence import call; for the latter the underlying
Confluence error message is appended (whitespace-collapsed and truncated to ~200 chars
for the dialog) so it still shows *why* the import failed (#780).
The field is omitted for standalone pages, where no Confluence backfill applies.

The `edited_at` column holds the real Confluence edit timestamp; the existing
`synced_at` column records when Compendiq last ingested the row. The frontend
shows `edited_at` directly when present, and falls back to "Synced <syncedAt>"
to make clear the displayed time is a sync time, not the author's edit time (#724).

Version History shows the current row first, then snapshots in descending
`COALESCE(edited_at, synced_at)` order, with version number descending and
source ascending as tie-breakers. The live identity is `(confluence,
remote_version)` when both counters match and `local_modified_at` is NULL on
a Confluence page. Other live rows use `(local, version)`. The list hides
only a stored snapshot with the exact live identity.

Use `?source=local` or `?source=confluence` on detail and restore requests.
Confluence pages require it, and standalone pages default to Local. A
semantic diff takes two `{ source, versionNumber }` references as `v1` and
`v2`. It compares live bytes directly under the AI admission fence and pins
historical inputs to their saved snapshot IDs and digests. A Confluence
restore journals the selected source for crash recovery. Legacy pending
intents still look up the earlier numeric target.

A restore keeps the live title when the stored title is exactly `vN` for
the target's version number `N`. This applies to local restores and to the
title used for the Confluence PUT, its durable intent digest, and local
publication. Publication and crash recovery complete a body-less placeholder
at the superseded live version with the live title and body. Restore checks
the stored target title and body again before
dispatch. Other snapshot titles are restored along with the body. Older
rows already labeled `vN` use this same rule, since their original titles
are unavailable.

**Restore to Confluence: evidence, pin, replay (#2146).** A restore decides
its mode once. A local one contacts nothing, the lazy fill of a body-less
target included. A remote one runs in this order: lazy fill if the target has
no body (the fill stores the digest of the storage it converted); read the
snapshot and the live row (a moved `content_revision` answers 409); for a
snapshot stored with `source_storage_sha256`, one bounded
`readStorageEvidence` of exactly that version with the actor's client, before
any lock; admit it by digest and by the matcher's whole-version comparison,
recover carriers, derive the storage; in ONE transaction reserve the intent
and insert its `page_restore_recovery_inputs` row; recheck actor, revisions,
target row (digest included) and, when evidence was used, the connection's
destination under the lifecycle lock; PUT; read back through a connection to
the same destination; publish from the snapshot and the pin, which the
settlement trigger then removes. Any gate that does not hold sends the
version as saved and the reply carries `carrierWarning`. No request of a
remote restore follows a redirect (the evidence read, the lazy fill, the PUT,
the readback, the observations of recovery): a 3xx is not an answer of the
checked destination. Before the reservation it refuses the restore (409,
nothing reserved, no update sent): on the lazy fill, on the evidence read, or on the
one probe of the PUT's resource that a restore makes when it sent neither.
After it, on the PUT it is no receipt, and on a readback or an observation no
observation, so the intent stays pending and nothing is sent anywhere else.
Recovery of a
dispatched restore reads no evidence from Confluence: it derives from the
pin, and refuses a missing recovered pin or another destination before it
observes the provider. Age retention (#2118) and a restore serialise on the
page lifecycle lock: a pending restore intent makes the sweep skip the page;
a sweep that removes the target first makes the locked recheck answer 409
`restore_target_changed` before dispatch.

## Page relocate across the boundary (#1123)

`POST /api/pages/:id/relocate` moves a single article between a local space and
Confluence. It is **not** the same as `PUT /api/pages/:id/move`, which only
re-parents inside the local tree and never contacts Confluence.

Relocate is the only code path that mutates `pages.source` after insert. It
flips the **same row** — `page_embeddings`, `page_versions` and
`llm_improvements` are already on a universal integer `page_id` FK (migration
030), so a move must never be implemented as delete-and-recreate.

### Ordering — why each direction commits when it does

The hazard in both directions is `detectDeletedPages`, whose candidate query is
`WHERE space_key = $1 AND source = 'confluence' AND deleted_at IS NULL AND
confluence_id IS NOT NULL`. A Confluence-owned row whose `confluence_id` points
at a page that is not live gets **soft-deleted by the next sync**. The source
predicate is load-bearing: a standalone row carrying a historical
`confluence_id` is not adopted or reconciled by ordinary sync.

- **local → Confluence: create upstream first, commit source + id last.**
  In the window between the two, the row is still `source = 'standalone'` (and
  ordinarily has `confluence_id IS NULL`), so reconciliation cannot claim it.
  Committing an id the upstream create never produced is structurally
  impossible. If anything after the create fails — attachment upload, the
  transaction, an identifier collision — the just-created Confluence page is
  deleted again and **nothing local changed**.
- **Confluence → local: commit the local flip first, delete upstream after.**
  The transaction changes the row to `source = 'standalone'` and clears
  `confluence_id`, putting the article outside reconciliation's reach. The
  inverse order would leave a window in which a Confluence-owned row points at
  a trashed page, which reconciliation resolves by soft-deleting the article.
  If the upstream `DELETE` then fails, the outcome is confirmed with
  `getPage()` using the exact test reconciliation applies (404, or
  `status: 'trashed'` — DC trashes rather than purges). Only when the page is
  provably still **live** does a compensating transaction restore the pre-move
  state, so neither side changed.

Deleting the Confluence page is deliberate (product decision on #1123): a
detach-only move would leave the page live upstream and the next `syncSpace`
would re-import it as a second, duplicate `source='confluence'` row.

### `parent_id` rewrite

`parent_id` is a `TEXT` column whose meaning depends on the parent's `source`:
a child of a Confluence page stores the parent's `confluence_id`, a child of a
standalone page stores the parent's integer `id` as text. The tree CTE resolves
both arms with `p.parent_id = COALESCE(t.confluence_id, t.id::text)`.

A relocate changes which value is authoritative for the moved page, so **every
direct child's `parent_id` is rewritten in the same transaction**. Without it
the children silently detach — the dual-arm readers stop resolving them, and
the several single-arm readers drop them without an error. Edges *inside* the
subtree are between rows whose identity did not change and are left alone.
Children keep their own `source`, space and path; only the link is rewritten.

Because Confluence DC page ids are numeric strings, the new key can collide
with some other page's numeric `id` (or vice versa). The move refuses with
`409` rather than re-pointing a different page's children.

#### The `/move` half (#1166)

`PUT /api/pages/:id/move` is the other writer of this column, and the same rule
binds it: it stores the key of the parent it is moving *under*, derived from
that parent's `source` by the shared `parentKeyFor()` helper in
`page-relocate-service.ts`. It used to store the numeric id unconditionally,
and the next sync overwrote the column from the upstream ancestors, so nothing
ever surfaced the wrong value.

**There is no flavour that satisfies every reader**, and the fix should not be
described as if there were. The single arms are contradictory:
`embedding-service.ts` joins `parent.confluence_id = child.parent_id`, while
`pages-embeddings.ts` joins `p.parent_id = a.id::text`. Under a Confluence
parent, storing the parent's own key therefore **gains** `subpage-context.ts`
(sub-pages fed to the LLM) and `embedding-service.ts`, and **loses**
`pages-embeddings.ts` clustering.

That loss is *alignment*, not damage: a natively synced Confluence child is
absent from those clusters too, so after the fix a moved child behaves exactly
like its synced siblings rather than like a standalone page that happens to sit
under one. Anyone touching `pages-embeddings.ts` should read its `id::text`
join as "clusters standalone hierarchies only", which is what it has always
done.

Other consequences of the fix:

- **The parent is resolved against both arms** — `confluence_id = $1 OR
  id::text = $1` — so a caller may address the new parent by either identifier,
  the same latitude `GET /pages/:id/children` gives. That **parent** parameter
  is never cast to `int`: a Confluence id above 2^31 raises `22003` and aborts
  the statement (#1167). The cycle-check anchor then takes the *resolved*
  numeric `pages.id`, so it needs no dual arm of its own.
- **The moved page's own `:id` is validated, not widened.** It stays a bare
  `WHERE id = $1`, which casts the text parameter to int4 and therefore aborted
  the statement for anything that is not one: `PUT /api/pages/CONF-1/move` was a
  `22P02` and an `:id` above 2^31 a `22003`, both surfacing as `500`. The
  `IdParamSchema` in `local-spaces.ts` now refuses a non-int4 identifier up
  front, so those are `400 Invalid page ID` — a guard at the schema, so the
  three routes sharing it (`/move`, `/reorder`, `/breadcrumb`) are all covered
  and a fourth cannot reintroduce it. Deliberately **not** the dual-arm
  resolution the *parent* lookup uses: these address a local row by its primary
  key and the frontend sends exactly that, so accepting `confluence_id` here
  would change which pages they reach rather than fix an error.
- **An ambiguous identifier is refused with `409`, not resolved to a winner.**
  Picking one row settles the `path` and the stored key, but the value stored
  stays ambiguous and every reader resolves it against *both* arms — so the
  cycle guard would validate one candidate parent while readers follow the
  other. That is not hypothetical: it let a page become its own parent, after
  which the tree CTE returns it as its own descendant up to the recursion cap.
  `/move` therefore reuses relocate's `assertIdentifierUnambiguous`, including
  its deliberate counting of soft-deleted rows. Both the requested identifier
  and the stored key are checked, since they differ when a Confluence parent is
  addressed by its numeric id.
- **The response body and the `PAGE_MOVED` audit metadata echo the stored key,
  not the caller's input.** They differ exactly when the parent is
  Confluence-sourced, and echoing the input reported a link no reader resolves.

`/move` still **never contacts Confluence**: re-parenting is not pushed
upstream, and `ConfluenceClient.updatePage` sends no `ancestors` to do it with.
The corrected value therefore remains transient for Confluence-sourced children
— the next sync rewrites `parent_id` from upstream either way.

### Concurrency

- Relocate takes `PAGE_MOVE_ADVISORY_LOCK_ID` (`core/db/advisory-locks.ts`),
  the **same** transaction-scoped advisory lock as `PUT /pages/:id/move`, plus
  `SELECT … FOR UPDATE` on the row. The two must serialize: `/move` writes a
  `parent_id` in the flavour the parent has *now*, and relocate changes exactly
  that flavour.
- **Relocate is blocked by an in-flight sync; sync is never blocked by
  relocate.** The route refuses with `409` while `sync:worker:lock` is held
  (`isSyncRunning()`), which every sync run does — scheduled, or manual through
  `POST /api/sync` (#1775). The sync upsert and deletion reconciliation both key off
  `confluence_id` and run on unlocked pooled connections, so there is no lock a
  route could join; refusing for the duration of a run is cheap, whereas making
  the whole sync pipeline lockable is not.

  This is a **best-effort guard, not mutual exclusion.** The probe runs once at
  the start of the request, so a sync that begins mid-relocate is not excluded,
  and it fails **open** when Redis is unavailable (every sync, scheduled or
  manual, proceeds unlocked in that case, so refusing every relocate would be strictly
  worse). What actually protects the data is the commit ordering above: the
  worst outcome of a lost race is one junk row — a Confluence page re-imported
  as a second row — which is recoverable and self-healing, never a lost article.

### Gates

Three, all of which must pass: the dedicated global permission `pages:relocate`
(seeded by migration 086 onto `editor` and `space_admin` — CE has no admin UI
for granting permissions, so the seed is the only path), the same per-space
write check `POST /api/pages` applies on the Confluence side of the move, and
`userCanAccessPage` for the page itself. The permission is an *additional*
gate, never a bypass of space authorization.

The destructive confirmations are verified server-side against live state, not
taken on trust: a move to Confluence must echo the exact `page_versions` count
it is discarding, and a move to local must name the `confluence_id` and
`space_key` being deleted upstream. Both mismatch with `409`.

### The same collision, in bulk selection

Nothing to do with relocate's transaction, but the same ambiguity and the same
verdict, so the reasoning is recorded next to it rather than twice.

`resolveBulkSelection` (`core/services/bulk-page-selection.ts`) resolves each
supplied id against `pages.id` **and** `pages.confluence_id`, so that the wire
shape the UI sends — `confluence_id` for synced rows — addresses a page at all.
Because Confluence DC ids are numeric strings, one string can name two
different live pages, and the resolver refuses on the same principle relocate
does: an id naming two pages is reported as ambiguous and acted on by nobody,
never resolved to both and never to a chosen winner. Two deliberate differences,
both because the operations differ in shape:

- **Per id, not per request.** The bulk routes have a `failed`/`errors` channel
  and one bad id must not sink the batch (#1167); `/move` and relocate have a
  single target, so refusing the id and refusing the request are the same thing
  there.
- **Only live, in-scope rows compete.** Relocate counts soft-deleted rows
  because the `parent_id` it writes outlives the request and a restore puts the
  trashed row back in contention. The resolver acts within the request and every
  bulk route filters `deleted_at IS NULL`, so a trashed or out-of-scope row can
  never be a target — vetoing on one would refuse with no hazard behind it, and
  would disclose that a page exists outside the caller's spaces.

## Space unsync / removal (#721)

An admin can permanently remove a synced Confluence space from the local store via
`DELETE /api/spaces/:key`. The operation is **local-only** — it never contacts
Confluence. Sequence:

```mermaid
sequenceDiagram
    autonumber
    participant A as Admin (Settings UI)
    participant R as DELETE /api/spaces/:key
    participant SV as sync-service.unsyncSpace
    participant AH as attachment-handler
    participant PI as core/page-icon-store
    participant DB as Postgres

    A->>R: DELETE /api/spaces/:key (admin JWT)
    R->>R: isSystemAdmin guard (403 if not admin)
    R->>DB: SELECT source FROM spaces WHERE space_key = ?
    alt space not found
        DB-->>R: (empty)
        R-->>A: 404 Not Found
    else found
        DB-->>R: row
        R->>SV: unsyncSpace(spaceKey)
        SV->>DB: SELECT id FROM pages WHERE space_key = ?
        loop per page (best-effort, OUTSIDE the transaction)
            SV->>AH: cleanPageAttachments(pageId) — purge local files
        end
        SV->>DB: BEGIN
        SV->>DB: DELETE FROM pages WHERE space_key = ? RETURNING id<br/>(cascades → page_embeddings, page_versions)
        SV->>DB: DELETE FROM space_role_assignments WHERE space_key = ?
        SV->>DB: DELETE FROM oidc_group_role_mappings WHERE space_key = ?
        SV->>DB: UPDATE templates SET space_key = NULL WHERE space_key = ?
        SV->>DB: DELETE FROM spaces WHERE space_key = ?
        SV->>DB: COMMIT (ROLLBACK + re-throw on any error)
        loop per DELETED id (best-effort, AFTER the commit — #35;1349)
            SV->>PI: discardPageIconForDeletedPage(id) — rm page-icons/{id}/
        end
        SV-->>R: { pagesDeleted }
        R->>R: invalidateRbacCache + cache.invalidate(userId, 'spaces'/'pages')
        R->>R: logAuditEvent(SPACE_UNSYNCED)
        R-->>A: { key, deleted: true, pagesDeleted }
    end
```

Key properties:

- **Admin-gated** — `isSystemAdmin` check enforces system-admin role; non-admins receive 403.
- **Read-only against Confluence** — nothing is written or deleted in Confluence DC.
- **Atomic** — all row deletes/updates run inside a single `BEGIN…COMMIT` on one
  pooled client (same pattern as `postgres.ts`). On any error we `ROLLBACK` and
  re-throw, so a crash mid-purge can never leave a space half-removed.
- **Cascade** — `DELETE FROM pages` cascades to `page_embeddings` and `page_versions` via FK `ON DELETE CASCADE` (migration 030).
- **Uploaded page icons go too — but only after the COMMIT (#1349).** The icon
  store is a third tree under the same attachments root, keyed by `pages.id`
  whatever the page's source, and `cleanPageAttachments` never touches it; the
  #1349 orphan sweep is forbidden to walk it by name
  (`ATTACHMENT_ROOT_RESERVED_DIRNAMES`), so an event-driven delete is the only
  thing that ever collects a mark. It runs over the ids the `DELETE … RETURNING
  id` actually destroyed, **after** the commit rather than beside
  `cleanPageAttachments` before it: the attachment cache is re-fetchable from
  Confluence (so orphaned files are the acceptable cost of a rollback), while
  migration 095 persists only `icon_kind`/`icon_value` and the bytes have no
  second copy — deleting them ahead of the transaction would leave a ROLLBACK
  restoring every page row with `icon_kind = 'image'` pointing at nothing. Best
  effort and never fatal, like the cache cleanup. **All four call sites obey
  that one rule**: `purgeDeletedPages` removes the same directory for each
  expired soft-deleted page after its own committed `DELETE … RETURNING id,
  confluence_id`, and so do the user-initiated delete routes — single and bulk
  — over the ids their cleanup transaction returned. Those two are where the
  rule earns its keep: their `catch` logs and does **not** re-throw (the
  upstream delete already happened, so the request still succeeds), so a
  rolled-back cleanup leaves every row alive and soft-deleted with
  `icon_kind = 'image'` intact, and a discard on that branch would destroy the
  only copy of a live page's mark. Left alone it converges — the 30-day purge
  collects it after a delete that did commit.
- **Shadow dual-write (#1116)** — while a zero-downtime embedding-model change
  is backfilling, `embedPage` embeds each page's chunks with **both** models and
  writes `embedding` + `embedding_next` in the same insert (a shadow-provider
  failure never fails the live embed; the page is left as a straggler the swap
  gate refuses on). See `06-data-model.md`'s shadow-columns entry and
  `docs/runbooks/shadow-reembed.md`.
- **Orphan reconciliation** — several tables reference a space by plain `space_key`
  with **no** foreign key, so they survive the cascade. Within the same transaction
  `unsyncSpace` reconciles them so nothing dangles:
  - `space_role_assignments` (RBAC; also encodes the sync selection since
    `user_space_selections` was migrated into it and **dropped** in migration 040) —
    **DELETE** rows for the space.
  - `oidc_group_role_mappings` (OIDC group→space RBAC mapping, `space_key` nullable) —
    **DELETE** rows whose `space_key` matches; rows with `space_key IS NULL` are global
    and left untouched.
  - `templates` (may hold **user-authored** content, `space_key` nullable per
    migration 032) — **NULL the `space_key` (detach)** rather than delete, so
    unsyncing a space never silently destroys user work. The artifact is
    retained, just unscoped.
- **Attachment cleanup** — `cleanPageAttachments` is best-effort and runs per page
  **outside** the DB transaction; filesystem deletes can't be rolled back, so a
  cleanup failure is never fatal and never aborts the transaction. Worst case is a
  few orphaned files (preferable to dangling DB rows), which the #1349 sweep
  collects. Removing the whole directory is for paths that remove the page; a
  newer upstream version of a live page prunes selectively instead — see
  [Version-jump attachment cleanup (#1773)](#version-jump-attachment-cleanup-1773).
- **Audit** — every removal emits a `SPACE_UNSYNCED` audit event.
- **RBAC invalidation** — both the in-process RBAC cache and the per-user query cache are flushed so subsequent requests reflect the removal immediately.

## Spaces tab selection and `getSelectedSyncSpaces` (#721)

`GET /api/settings` previously returned `selectedSpaces` via `getUserAccessibleSpaces`,
which for system admins returned **all** spaces (not just those explicitly assigned via
editor role). From #721 onward, the settings endpoint calls `getSelectedSyncSpaces`
instead, which returns only spaces where the requesting user holds an explicit **editor**
role assignment (`space_role_assignments JOIN roles WHERE roles.name = 'editor'`).

This means the Spaces tab always reflects the admin's deliberate sync selection,
not the implicit "can see everything" fallback, and the Remove action correctly
removes a space from that selection.

**Write-side guard (#815).** When `PUT /api/settings` self-assigns the editor role
for the submitted `selectedSpaces`, it first intersects them against the spaces
reachable by the caller's **own** Confluence PAT (`getClientForUser().getAllSpaces()`,
the same set the picker `GET /api/spaces/available` offers). Keys the caller's PAT
cannot see are rejected (`403`), and a request with no configured PAT is rejected
(`400`). Without this check any authenticated user could insert an editor
`space_role_assignments` row for an arbitrary space and thereby read every
already-synced page in it, since `getUserAccessibleSpaces` derives a non-admin's
readable spaces solely from those rows. Deselection (an empty set, handled by the
DELETE path) is always safe and skips the PAT lookup. Cross-user space grants remain
the exclusive domain of the admin-managed RBAC routes.

### Rechecking self-selected spaces (`space-access-recheck.ts`)

A selection is stored with `confluence_verified_at` (migration 171), which marks
the grant as depending on Confluence. Each `syncUser` run rechecks these grants
before it walks the spaces:

```mermaid
flowchart TD
  A[Read marked grants] --> B{GET /space listing}
  B -- fails, any reason --> G[Set confluence_unverified_since if empty]
  B -- ok --> C{Space listed?}
  C -- yes --> V[Refresh verified_at, clear unverified_since]
  C -- no --> D{"GET /space/{key}"}
  D -- 200 --> V
  D -- 403 or 404 --> R[Delete grant, clear caches, audit]
  D -- other --> G
  G --> E{Older than 3 days after the scheduled cycle?}
  E -- yes --> R
  E -- no --> K[Keep access]
```

- The delete compares the `confluence_verified_at` read before the request, so a
  selection saved meanwhile survives.
- Expiry runs only after a scheduled cycle has tried every user. A backend that
  was down for days therefore asks Confluence before it removes anything.
- Grants without `confluence_verified_at` (administrator, group, OIDC) are never
  removed here. Standalone users are neither checked nor expired.

## Sync-overview read path (#887)

`GET /api/settings/sync-overview` (`getSyncOverview`) reports, per accessible
space, how many expected image / draw.io assets are cached on disk. It once
re-derived each page's expected filenames from raw XHTML on every request — the
overview query materialised the whole corpus's `body_storage` and then JSDOM-
parsed each body twice (`extractImageReferences` + `extractDrawioDiagramNames`),
so an admin on a large instance blocked the event loop for tens of seconds per
poll. Those filename sets are a pure function of `body_storage` + `space_key`, so
they are now persisted on `pages.expected_image_files` / `expected_drawio_files`
(migration 081) and reset to NULL by the `pages_expected_assets_invalidate`
BEFORE UPDATE trigger whenever `body_storage` changes. The overview query selects
the cached arrays instead of `body_storage`; a bounded (200/batch) lazy backfill
recomputes and persists only the still-NULL rows (legacy pages, or pages just
invalidated by a sync/edit) using the same extractors in that rare path. The
per-page `fs.access` cache checks stay at read time (attachment downloads change
cache state independently of page sync). The `SyncOverviewResponse` contract is
unchanged, so the frontend needs no change.

## The embedding call in that loop

Two things about the embedding worker's `ES → OL` round-trip in the sequence
above are load-bearing, and both used to be wrong in that diagram.

**The model is not `bge-m3`.** It is whatever `resolveUsecase('embedding')`
resolves to (ADR-021) — `bge-m3` at 1024 is only the bootstrap default, and
**Qwen3-Embedding-4B at 2560** is the measured recommendation for production
(#1114). The returned width is not a constant either: it is probed from the
model and drives the `page_embeddings.embedding` column type
(`vector(n)` ≤ 2000, `halfvec(n)` 2001–4000). See
[`06-data-model.md`](./06-data-model.md).

**The text this loop sends is bare, and that asymmetry is the point (#1329).**
Instruction-aware models (Qwen3's embedding family) are trained with a
preamble on the QUERY and nothing on the DOCUMENT. `query-instruction.ts`
therefore applies `Instruct: {task}\nQuery:{query}` on the query side — and
**never here**. `embedPage`, the shadow dual-write and the shadow backfill all
embed the chunk verbatim; a structural test (`query-instruction.test.ts`) fails
if any of them starts to prefix, because a wrongly prefixed document still
returns a plausible vector and no behavioural test would go red while retrieval
quietly degraded. The corollary is that the stored corpus is byte-identical
whether or not the prefix is active, so turning it on needs no re-embed. Query
side: see [`09-flow-rag-chat.md`](./09-flow-rag-chat.md) → Retrieval details.

**There are two query-side embedding calls, and both prefix (#1339, fixed in
#1335).** One is the RAG retrieval leg's `generateEmbedding` in
`rag-service.ts`, which serves `/llm/ask` and `/api/search?mode=hybrid` (that
mode delegates to `hybridSearch`). The other is `generateSearchEmbedding` in
`routes/knowledge/search.ts`, which embeds the query itself for
`/api/search?mode=semantic` instead of delegating, so it has to apply the
asymmetry independently. `mode=keyword` embeds nothing.

That second site shipped bare for two PRs — inert under the `bge-m3` default,
where the prefix is a no-op, and a silent retrieval regression the moment an
operator swapped to Qwen3 — and the structural guard could not see it: its
discovery roots were `domains/llm/services` and `domains/llm/eval`, so a caller
in `routes/` was outside its world and its "exactly one query-side call"
conclusion read as verified when it was merely unlooked-at. The guard now walks
all of `backend/src` **and** `backend/scripts` and asserts two-way set
equality: the files applying `formatQueryForEmbedding` must be exactly
`rag-service.ts` and `routes/knowledge/search.ts`, and every other
`generateEmbedding` caller must appear in a commented allow-list of non-query
embeds. A new embedding path can no longer inherit a policy by omission.

## The image index rides this cadence (#1115 P2)

The image worker is ADR-027's analysis worker, and it **has a repeatable job
of its own** on the sync cadence (`queue-service.ts`, queue `image-analysis`,
concurrency 1; the interval worker stands in when BullMQ is off). #1115 P2's
image-EMBEDDING worker, which was kicked fire-and-forget from `syncUser`'s
tail instead, was retired with the leg by #1618 stage 2. The price of one
cadence is latency: a page a sync writes waits up to one sync interval for its
first reconcile.

Several properties keep that cheap and safe on the instances that will never use
it — deliberately unnumbered, because the count was wrong the first time the
list grew and a reader who trusts it stops at the wrong bullet:

- **A no-op fast path before the inference.** `image_analysis` resolving to
  nothing — the default, and ADR-021's non-inheriting state — means the sweep
  and reconcile still run but no image byte leaves the host (ADR-027 D3). The "idle"
  notice is logged **once per process**, not once per tick, or it would be pure
  noise at whatever `SYNC_INTERVAL_MIN` is set to.
- **Its own lock key.** `worker:lock:image-analysis`, never the per-user
  `embedding:lock:*`: `processDirtyPages` backs off when it finds another holder
  of that key, so borrowing it would have silently blocked every text embed on
  the instance for the duration of an image scan.
- **The dirty flag is the queue AND the retry queue.** It clears only for a page
  whose scan had no failure, so an endpoint outage leaves exactly the affected
  pages queued for the next cadence. An unassigned leg clears nothing at all. A
  page whose write THROWS is counted (`pagesFailed`), left dirty and stepped
  past — a corpus scan must not be abortable by one page.
- **The lock renews on a timer, not at a page boundary.** A page may
  legitimately issue `rag_images_per_page_max` sequential VL requests — 20 × 120
  s against a 600 s TTL on the shipped defaults — so a count-based cadence lets
  the key lapse mid-run and a second scan start on the same backlog. Re-paced in
  *time* but still evaluated between pages, the hole is identical: the one page
  that can outlive the TTL is the one during which no page boundary occurs. So
  the holder-epoch guard is a `setInterval` at a third of the TTL, armed for the
  lifetime of the run and cleared in the same `finally` that releases the lock;
  it both renews and re-reads the holder, and the loop's between-pages check
  reads the flag it sets so a lost lock becomes a clean stand-down.
- **The sync kick is the only automatic trigger.** `syncUser` fire-and-forgets
  `processDirtyPageImages()` beside `processDirtyPages`; there is no repeatable
  job. On an instance with **no Confluence credentials** `runScheduledSync`
  never calls `syncUser` at all, so a local-only deployment's backlog drains
  only from the Embeddings card's **Process now** / **Re-scan all**.

The attachment writers close what P0 called the fact-base hole: sync's
**version-unchanged** branch re-downloads missing attachments without touching
the page row, so the page's images can change while `embedding_dirty` correctly
stays put. `syncImageAttachments` / `syncDrawioAttachments` raise
`image_analysis_dirty` there — but only on a real DOWNLOAD, because both
functions skip files already on disk and an unconditional flag would re-scan
every page carrying a diagram on every sync. `fetchAndCachePageImage` — the
per-request lazy fetch on `/api/attachments/:pageId/:filename` — raises it on
the same rule, because it is the recovery path for a `missing` skip: a skip is
terminal (the page still clears its flag), so nothing else would re-queue the
page once the bytes finally land. More go through the same module —
`writeAttachmentCache`, `putLocalAttachment` (which is why the module is in
`core`: `core` may not import a domain, and one of its callers lives there),
`cleanPageAttachments` and the version-jump cleanup
`pruneVersionJumpAttachmentCache`. A CLEANUP raising the flag looks backwards and is not:
it **re-queues the page for a re-read and never shrinks the index**, because the
reconcile's keep-set is the BODY's references and deleting cached files never
touches `body_html` — so every image comes back as a `missing` skip whose row is
deliberately kept.

**#1349's orphan sweep is the fourth caller of that module, and the only one
that also DELETES index rows.** A live `attachment-sweep-service` run removes
the `page_image_analyses` rows of the files it deleted — a safety net that
normally finds none, since a `missing` row's file is still referenced by a body
and is therefore in the sweep's global keep-set — and marks the affected pages
`image_analysis_dirty` through `markPageImagesDirty`, which now answers
`Promise<boolean>` (did the row move) so the run can report `pagesMarkedDirty`
rather than guess at it. Same reasoning as `cleanPageAttachments` above: the
flag re-queues a page for a re-read and never shrinks the index.

**Page-body writes raise it too, and not through that module.** Each sets the
column inline in an UPDATE (or INSERT) it already owns, in two flavours. The
sync upsert, both relocate directions and both `pages-crud.ts` create arms raise
it **unconditionally** — each is writing the body wholesale and there is nothing
to diff against. The conflict-policy update, the four `body_html` writers in
`routes/knowledge/pages-crud.ts` (the editor save, the app-side Confluence push,
publish-draft, the bulk refresh — which writes only when the conflict policy
lets the incoming body land, see
[Local edits and the conflict policy](#local-edits-and-the-conflict-policy-ee-118-1779)),
`restoreVersion` and both branches of
`POST /llm/improvements/apply` are **gated on `body_html IS DISTINCT FROM $n`**.
That gate is the whole point on the edit paths: `body_text` alone cannot move an
`img src`, and those paths are the *only* trigger for a page whose image was
DELETED — that writes no attachment at all, so without them the index keeps a
row for a picture the page no longer shows.

## Version-jump attachment cleanup (#1773)

When an existing Confluence page arrives with a newer upstream version,
`syncPage` prunes the page's cache directory `attachmentCacheDir(<confluence_id>)`
(`pruneVersionJumpAttachmentCache` in `version-jump-attachment-cleanup.ts`)
before it downloads anything. That directory is not only a Confluence cache:
images pasted or imported into the page's editor (`POST /api/pages/:id/images`,
`/images/import`) land there too under the same key (`imageAttachmentPageKey`),
and until the page is published they have no upstream copy. So the cleanup is
selective:

| Set | Read from | Effect |
|---|---|---|
| **incoming** | the new upstream `body_storage`: all `<ac:image>` references regardless of extension, draw.io `<name>.png` plus `<name>.drawio` and `<name>.drawio.png` for every diagram | removed **on purpose**: the downloaders skip a file already on disk and cached names carry no version, so a same-name attachment changed upstream would otherwise be served stale |
| **localKeep** | this page's `body_html`, `draft_body_html`, `body_storage`, `draft_body_storage` and its `page_versions.body_html` rows: `/api/attachments/…` URLs (`collectAttachmentUrlReferences`), draw.io wrappers' `data-diagram-name` (HTML written before 2026-10-28 has no `<name>.drawio` locator, Markdown-converted HTML no URL at all) and storage refs (`getExpectedAttachmentFilenames`); a diagram any of them names keeps all three files | kept, unless also incoming |

A cached file is removed when it is in *incoming* or not in *localKeep*; every
other file stays. The directory is listed first (regular files only: dot-files
such as draw.io classification receipts or an upload's staging file are never
cached files and are never touched), then the keep-set is read with two
per-page SELECTs (`pages` by id; `page_versions` by `page_id`, the rows that
carry a cache URL or a draw.io wrapper; never the #1349 corpus-wide keep-set),
then the selected files are removed one by one through
`removeCachedAttachmentFile` (`validateFilename` + containment). The Redis
failure counters and `markPageImagesDirtyByAttachmentKey` follow exactly as in
`cleanPageAttachments`. The delete is best-effort and outside any transaction:
an unreadable directory or a refused delete is logged at `warn` and the page
sync continues. The cleanup runs only when the conflict-policy gate (#1772)
applies the incoming version; a kept or queued local row leaves the cache
untouched. Paths that remove the page — a vanished or trashed page, deletion
reconciliation, the 30-day purge, unsync, the delete routes — still remove the
whole directory with `cleanPageAttachments`.

## Content pipeline hand-off

The `confluenceToHtml()` call produces `body_html` and `body_text`. The
same page is later converted to Markdown *at query time* when sent to the
LLM. See [`11-content-pipeline.md`](./11-content-pipeline.md).

## Key files

- `backend/src/domains/confluence/services/sync-service.ts` — `syncSpace`, `unsyncSpace`, `purgeDeletedPages`; `decideConflictPolicyOnClient` / `recordConflictPolicyAudit`, the conflict policy shared by the version-unchanged branch and the bulk refresh
- `backend/src/routes/knowledge/pages-crud.ts` — `POST /api/pages/bulk/sync`, the bulk refresh
- `backend/src/domains/confluence/services/confluence-client.ts`
- `backend/src/domains/confluence/services/attachment-handler.ts`
- `backend/src/domains/confluence/services/version-jump-attachment-cleanup.ts` — the selective cache cleanup on an upstream version jump (#1773)
- `backend/src/domains/confluence/services/attachment-sweep-service.ts` — the #1349 orphan sweep (keep-set, walk, live delete, index-row prune)
- `backend/src/routes/confluence/attachments-sweep.ts` — stats + dry-run/live sweep + status (all `requireAdmin`)
- `backend/src/core/services/standalone-attachment-cleanup.ts` — the event-driven half (hard delete / purge)
- `backend/src/core/services/page-icon-store.ts` — `discardPageIconForDeletedPage`, called after `unsyncSpace`'s and `purgeDeletedPages`' committed deletes
- `backend/src/domains/confluence/services/sync-overview-service.ts`
- `backend/src/domains/llm/services/embedding-service.ts`
- `backend/src/domains/llm/services/image-analysis-worker.ts` — `runImageAnalysisBatch` (#1616, ADR-027 D13)
- `backend/src/core/services/image-analysis-dirty.ts` — `pages.image_analysis_dirty` for the ATTACHMENT writers (the body writers raise it inline; see ADR-027)
- `backend/src/routes/llm/llm-image-analysis.ts` — status, process, retry-failed, reanalyze-all (all `requireAdmin`)
- `backend/src/routes/confluence/sync.ts` — `POST /api/sync` → `startManualSync` (claim, heartbeat, release in the run's `finally`)
- `backend/src/routes/confluence/spaces.ts` — `DELETE /api/spaces/:key` (unsync)
- `backend/src/routes/knowledge/pages-relocate.ts` — `POST /api/pages/:id/relocate` + preview
- `backend/src/domains/knowledge/services/page-relocate-service.ts` — the move transaction and ordering, and `parentKeyFor()`
- `backend/src/routes/knowledge/local-spaces.ts` — `PUT /api/pages/:id/move`, the other `parent_id` writer
- `backend/src/core/db/advisory-locks.ts` — `PAGE_MOVE_ADVISORY_LOCK_ID`, shared with `PUT /pages/:id/move`
- `backend/src/core/services/rbac-service.ts` — `getSelectedSyncSpaces` (explicit editor assignments)
- `frontend/src/features/settings/SpacesTab.tsx` — Remove action + empty-save guard
- `backend/src/core/services/ai-policy-ingestion.ts` — `resolveIngestionAiPolicy` / `TIGHTEN_ONLY_POLICY_SQL` (SPEC-WORK-001)
- `backend/src/core/services/ai-policy-service.ts` — `purgeDerivedAiStateForPages`, called by the upsert when a page lands on `none`

## Article AI policy at ingestion (SPEC-WORK-001)

The page upsert resolves `pages.ai_policy` with `TIGHTEN_ONLY_POLICY_SQL`:
Confluence labels (`ai-none`, `ai-local-only`, …) can only make an existing
page STRICTER, never relax a policy an editor set, and are never consulted
again after that write. The downstream marks are policy-aware:

- `summary_status` is re-pended on every content change EXCEPT for a page
  parked by `none` — its `policy_blocked` stays, because only a policy write
  lifts a `policy_none` block. `embedding_dirty` / `image_analysis_dirty` are
  raised as before; the workers' selects exclude `policy_none` rows and
  re-check `provider_not_local` ones every pass.
- When the upsert's `RETURNING ai_policy` is `none` (a label tightened it),
  the sync calls `purgeDerivedAiStateForPages([id])` — the same purge the
  interactive policy write performs, in its own transaction under the per-page
  advisory lock — so no vector, summary, score or image payload outlives the
  policy. Body, attachments and versions are kept.
- The Notion importer (`notion-import-service.ts`) uses the same helpers on
  insert and on reuse.

### First-publication fence (#281 review)

An app-side Confluence create (`pages.create.confluence`) states the page's
initial policy and canonical labels in its intent (`effect.initialPolicy` /
`effect.initialLabels`) BEFORE the HTTP dispatch; the intent's
`remote_terminal_result.confluenceId` binds that statement to the remote id
once the acknowledgment lands. The sync walker must not seed a fresh row for
that page from the walker's weaker ingestion default while the reply is
still outstanding — the article would be embedded and summarised against
the author's stated `none`/`local_only` until recovery caught up.

`admitFreshConfluencePublication` (`core/services/ai-policy-ingestion.ts`)
runs on the INSERT transaction of every fresh Confluence row:

- **Bound intents** seed the row with the stated policy, its canonical label
  merged into the remote label set, and the derived marks the policy
  implies. A pending intent acknowledged as a DIFFERENT id is inert for this
  row. "Bound" means a **validated** receipt — `boundConfluenceId` and its SQL
  twin `BOUND_CONFLUENCE_ID_SQL` apply the same rules the create reconciler's
  `confirmPagePublication` applies before it trusts a terminal result:
  `remote_effects_completed_at` set, non-empty string `confluenceId`,
  `accepted: true`, a safe integer `expectedVersion ≥ 1`, and any
  `observedConfluenceId` / `version` present agreeing with them. A bare id
  with `accepted: false`, `expectedVersion: 0`, a conflicting observed id or
  no completion timestamp is NOT a binding — such metadata can name an
  unrelated existing page and must never release the fence for it. The SQL
  twin checks JSON **type** before value, not `->>` text: an
  `observedConfluenceId` that is a JSON number `880001` or JSON `null` does
  not match the string command id `'880001'` (strict TS inequality), and
  `version` must be a JSON number numerically equal to `expectedVersion`.
  Foreground completion also compares the locked receipt with the actual
  returned ID/version and the title and storage it will publish. A compact
  success need not echo storage; a contradictory supplied fingerprint keeps
  the intent pending without a local publication, label debt or second POST.
  For a fresh journal-backed walk, the provider-key pin precedes discovery
  of parent lock hints. The walker takes the child's and all hinted parents'
  lifecycle locks in numeric order, then locks those parent tuples FOR SHARE
  without waiting. Only then does it read the ordered journal cohort and
  validate revisions and creator authority. A blocked tuple or an uncovered
  parent defers the walk; neither a hint nor a lock grants permission.
- **Unbound intents** (dispatched, no terminal result, a NULL
  `remote_terminal_result`, or a receipt that fails the validation above)
  are a GLOBAL fence: a fresh import whose resolved policy is WEAKER than
  any unbound statement is deferred in EVERY space and for EVERY principal.
  Space or title heuristics are deliberately not used — the acknowledged
  page may have been moved or renamed before the reply was lost, so only the
  exact id can clear it. The statement's strength is decoded exactly as
  `initialPolicyFromEffect` decodes it, in TypeScript and in the cursor
  SQL alike: `initialPolicy: 'all'` beside a restrictive label from the
  frozen synonym table (`no-ai`, `local-ai-only`, …) is a restrictive
  statement, and absent or malformed metadata is treated as `none`. Only a
  valid explicit `all` with no restrictive label fences nothing; an import
  already at least as strict as every unbound statement passes. Label
  trimming in the SQL uses the JavaScript `String.prototype.trim`
  whitespace class (`JS_TRIM_SQL`, all 25 ECMA-262 WhiteSpace/LineTerminator
  code points), not `btrim`'s space-only default, so `'no-ai\t'` or
  `'\u00a0No-AI'` is restrictive on both sides. `createIntentHoldsFence` is
  the exported TS form of the per-row cursor clause; the fence integration
  suite runs it and `FRESH_PUBLICATION_FENCE_ACTIVE_SQL` over the same
  stored rows (a decoder-parity table) and asserts both agree with the
  walker's actual admission outcome.
- A deferral is `FreshPublicationDeferredError`: `syncSpace` counts it in
  `pagesDeferred` (apart from `pagesFailed`), skips the row and continues
  the walk. The space cursor (`spaces.last_synced`) is NOT advanced while any
  deferral happened, and the cursor UPDATE itself is guarded by
  `FRESH_PUBLICATION_FENCE_ACTIVE_SQL` so an empty listing by another
  principal cannot advance it either; the run does not emit `sync.completed`.
  The next walk re-attempts the row; once the operator settles or recovery
  binds the intent, the import proceeds with the bound statement.
- If closed rollout refuses a restriction on the same live binding, the
  walker commits an ordinary deferred observation before reporting deferral,
  even when preflight passed before an administrator relaxed the policy.
  No refused content is published. A consumed observation at the same
  revision and policy stays consumed; it cannot undo that relaxation.
  If restrictive preflight cannot pin the provider ID, reread pending policy
  under that pin, or verify the binding on a closed refusal, the walk stops.
  The same applies after admission: an indeterminate provider pin at either
  conflict decision, final child/parent binding plan, or observation savepoint
  stops the walk before listing, cursor advance or `sync.completed`. No
  evidence is inferred and the GET is not repeated. A known busy creator parent
  still defers; ordinary page and attachment failures retain per-page isolation.
- If the exact binding disappears after a successful provider read, this
  walk also holds its cursor and emits no completion webhook. A fresh
  restrictive label is committed as a pending source observation even if
  the same tuple was previously consumed. Content-only loss records no
  policy. A later authorized visit enforces the pending restriction even if
  the label is gone. This is not a global space hold: without an unbound
  publication a different principal's empty walk can advance the shared
  cursor. Rediscovery of an unchanged page on the next walk is not guaranteed.

**Availability cost, by design:** a lost OR invalid acknowledgment holds
every weaker fresh import across all spaces until the pending intent is
settled — the reply stays `pending` indefinitely and no scheduler, journal
or migration expires it. Recovery (`reconcilePageWriteIntent`) accepts both
intent shapes `pages-crud.ts` reserves: a child create (one parent target)
and a ROOT create (empty targets, `parentPageId`/`parentConfluenceId` null;
space access re-checked for the original actor). The operator runbook is the
only other way out (`docs/runbooks/page-write-intents.md`).
