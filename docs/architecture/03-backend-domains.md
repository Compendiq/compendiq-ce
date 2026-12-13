# 3. Backend Domains (C4 Level 3 — Components)

Zooms into the `backend` container. The code is organized by domain with
imports enforced by `eslint-plugin-boundaries` (see
`backend/eslint.config.js`).

## Domain map

```mermaid
flowchart LR
    subgraph routes["routes/ (HTTP entry points)"]
        direction TB
        rF["foundation<br/>health, auth, settings,<br/>admin, page-write recovery,<br/>admin-embedding-locks,<br/>admin-body-text-backfill (#2115),<br/>ai-policy-activation (#1881),<br/>backup admin + public download,<br/>rbac, notifications, setup"]
        rC["confluence<br/>spaces, sync, attachments"]
        rL["llm<br/>llm-ask (SSE), improve, generate,<br/>summarize, diagram, conversations,<br/>inline-completion, embeddings,<br/>embedding-shadow, models,<br/>admin, pdf, prepare-image"]
        rK["knowledge<br/>pages CRUD, baselines, relocate,<br/>versions, tags, embeddings,<br/>duplicates, pinned, templates,<br/>comments, search, analytics,<br/>export/import, notion connection,<br/>tree/import, pages-collab (WS gateway)"]
    end

    subgraph domains["domains/"]
        direction TB
        dC["<b>confluence</b><br/>confluence-client<br/>sync-service<br/>attachment-handler (download/cache)<br/>attachment-sweep-service (#1349 orphan sweep)<br/>subpage-context<br/>sync-overview-service"]
        dL["<b>llm</b><br/>openai-compatible-client<br/>inline-completion-client<br/>llm-provider-service<br/>llm-provider-resolver<br/>llm-provider-bootstrap<br/>embedding-service<br/>shadow-migration-service<br/>shadow-compare-service<br/>rag-service<br/>retrieval-confidence<br/>sibling-assembly<br/>identifier-shortcircuit<br/>rerank-client<br/>llm-cache + cache-bus<br/>vision-probe<br/>model-capabilities<br/>image-analysis-client<br/>image-analysis-worker<br/>image-analysis-compose<br/>image-intake<br/>retrieved-images<br/>lexical-chunk-resolution<br/>derived-provenance<br/>page-identity"]
        dK["<b>knowledge</b><br/>auto-tagger<br/>quality-worker<br/>summary-worker<br/>version-tracker<br/>duplicate-detector<br/>page-relocate-service<br/>notion-client<br/>notion-token-service<br/>notion-tree<br/>notion-block-converter<br/>notion-import-service (#1459)<br/>notion-import-job"]
    end

    subgraph core["core/ (infrastructure)"]
        direction TB
        cDB["db/ — pg pool, migrations,<br/>vector-column-tier, with-lock-retry,<br/>page lifecycle advisory namespace"]
        cPlug["plugins/ — auth, correlation-id, redis,<br/>legacy-client-guard (#1881)"]
        cSvc["services/ — redis-cache, audit,<br/>error-tracker, content-converter,<br/>circuit-breaker, image-references,<br/>rbac, notifications, pdf,<br/>admin-settings, version-snapshot,<br/>sse-stream-limiter, queue-service,<br/>data-retention, rate-limit,<br/>ssrf-allowlist-bus, admin-user-service,<br/>image-validator, image-staging,<br/>local-attachment-service, attachment-store,<br/>page-icon-store, standalone-attachment-cleanup,<br/>image-analysis-dirty, confluence-integration,<br/>page-write-admission,<br/>page-baseline-manifest/service/outbox/governance,<br/>ai-policy-service/activation/runtime-guard,<br/>backup-service/stream/manifest/restore,<br/>backup-settings/S3/worker/export-ticket,<br/>collab-room-service/persistence/schema,<br/>collab-flag/tombstone/guard"]
        cUtil["utils/ — crypto (AES-GCM),<br/>logger (pino), sanitize-llm-input,<br/>ssrf-guard, tls-config, llm-config"]
        cEnt["enterprise/ — types, noop,<br/>loader, features"]
    end

    rF --> core
    rC --> core
    rC --> dC
    rL --> core
    rL --> dL
    rL --> dC
    rK --> core
    rK --> dK
    rK --> dL
    rK --> dC

    dC --> core
    dC --> dL
    dL --> core
    dK --> core
    dK --> dL
    dK --> dC
```

### Article AI policy — label writers, lock order, sub-page provenance (#281)

The sub-page producer requires `contentRevision` on both `PageContent` and
`IncludedPageRef`, decoded with canonical `asRevision` from the same SELECT
as title, body, policy and policy revision. Invalid metadata fails closed.
Only formatted descendants contribute refs (including truncated bodies).
`llm-ask` preserves those tuples and validates them at consumption, never
replaces them with current revisions. It reads the root title/body and policy
metadata coherently and adds the root ref even without a retrieval hit.
Conflicting duplicate readings refuse pre-SSE; compatible duplicates may
collapse. Root restrictions therefore invalidate history grounded on an
unindexed root. See [RAG chat flow](09-flow-rag-chat.md) for refusal semantics.

`pages.ai_policy` has one mutation primitive, `applyAiPolicyOnClient`
(`core/services/ai-policy-service.ts`), and every writer that can move it
runs on the transaction it already holds:

- **Label writers** (`PUT /labels`, `apply-tags`, `/pages/bulk/tag`,
  `/pages/bulk/replace-tags`, `pages.create.labels`, the auto-tagger and the
  Confluence `page.labels` recovery reconciler) call
  `applyPageLabelsOnClient`, which re-plans the label/policy outcome from the
  **locked** row via `planLabelPolicyChange`. Only a reserved label that is
  *newly added* (no current label names the same policy) expresses intent: a
  restrictive one tightens, `all-ai` (or a looser label) is an explicit
  relaxation that needs `canMutateAiPolicy` (403 `ai_policy_not_authorized`).
  A label carried over from the current set is inert, so a page relaxed by the
  policy endpoint is never re-tightened by an unrelated label edit. Dropping
  the canonical label of the current restrictive policy restores it. A
  contradiction (422 `ai_policy_label_conflict`) is judged only among
  **newly stated** policies — two *new* distinct identities in one write
  (`no-ai` + `ai-local-only` on a page carrying neither). A carried label is
  not a command: one fresh reserved label beside a carried one is that fresh
  policy (`all` + carried `no-ai` + fresh `ai-local-only` ⇒ `local_only`;
  `local_only` + carried `ai-local-only` + fresh `no-ai` ⇒ `none`), and the
  carried label collapses onto the fresh canonical label. A row whose stored
  labels already disagree (relaxed to `all` with `no-ai` and `ai-local-only`
  left behind) stays writable for an ordinary tag and is never a 422 on its
  own.
  Remote-backed routes plan from the admitted row **before** the provider
  call, so neither a contradiction nor an unauthorized relaxation reaches
  Confluence, and the *planned* set is what Confluence receives. Bulk routes
  re-plan on admission and refuse (409 `stale_content_revision`) if the
  plan moved; on completion every Confluence-backed writer compares the
  set the primitive stored with the set it published and answers 409
  `ai_policy_label_diverged` if a concurrent authoritative policy write
  made them differ. The later policy stands; the mirror is never rewritten
  remotely to match and is never claimed as applied.
- **First publication** of a created Confluence page carries the creator's
  admitted policy: `POST /pages` resolves `initialLabels` (planned) and
  `initialPolicy` (`resolveCreationAiPolicy`, stricter of default, choice
  and labels) **before** any effect, stores both in the
  `pages.create.confluence` intent effect, and `publishCreatedConfluencePage`
  inserts `labels` and `ai_policy` in the same INSERT. Recovery reads them
  through `initialPolicyFromEffect` (409 `intent_recovery_metadata_invalid`
  when malformed; never looser than the labels it names), so neither an
  undispatched label step nor a replayed create leaves the page at `all`.
  When the row already exists (a replay, or the sync walker imported the
  acknowledged page before the creator's local publication — the labels
  step runs *after* publication, so such a sync-first row lands at the
  ingestion default), identity (source, space, parent, title, storage,
  body, version) must match **exactly** or the publication is refused with
  409 `intent_local_identity_changed` and nothing moves. An exact match
  that is *stricter* than `initialPolicy` is a later authoritative tighten
  and is accepted untouched; an exact match that is *looser* is tightened
  to `initialPolicy` through `applyAiPolicyOnClient` (attributed to the
  creator, with the canonical label stored and the derived purge/re-queue
  in the same transaction). Events (`policy_changed`) are returned as `changes` and
  emitted only after COMMIT; the delete reconcilers (remote and local) return an
  `afterCommit` side effect to close collaborative rooms.
- **Lock order**: runtime epoch → hierarchy → per-page lifecycle →
  `lockAiPolicyForPages` (advisory `AI_POLICY_LOCK_NAMESPACE`, ids ascending)
  → `pages` row `FOR UPDATE`. Callers that lock the row themselves
  (`loadAuthorizedContentWriteState`) take the policy lock first. A
  transaction that can purge derived AI state locks `page_embeddings` as its
  first statement, before the runtime epoch, every advisory lock and every
  read: the #1116 DDL order (#1981, #2153). `updatePageAiPolicies` to `none`
  takes `LOCK TABLE page_embeddings, pages IN ROW EXCLUSIVE MODE`; the other
  owners (label writers, ingestion and sync, create publication, purging
  recovery reconcilers, deferred reconciliation, a page save requesting
  `none`) take `LOCK TABLE page_embeddings IN ACCESS SHARE MODE` through
  `mayPurgeDerivedAiState` on the BEGIN-owning helper or
  `lockDerivedAiPurgeGuard`, and the purge's `DELETE` takes ROW EXCLUSIVE.
  Non-purging policy writes and ordinary saves take no `page_embeddings`
  lock; the Enterprise cascade keeps its order until it opts in.
- **Events** (`policy_changed`) are returned as `changes` and emitted only
  after COMMIT. A reconciler's applied/not-applied result may carry an
  `afterCommit` side effect; `reconcilePageWriteIntent` awaits it strictly
  after its settlement transaction resolves, never on rollback, and logs a
  failure instead of failing the already-settled recovery (the remote and
  local delete reconcilers close collaborative rooms this way, the page ids
  independently and concurrently via `Promise.allSettled`). An explicit
  re-assertion of the same `all`/`local_only`
  policy bumps the revision and emits, but re-queues no derived work; only
  a real move re-queues, and `none` always purges.
  An undispatched label intent is settled by restoring `priorLabels` only;
  prior labels are never reinterpreted as a policy command. A dispatched one
  re-plans from the row as it is **now**; if that plan no longer matches the
  labels Confluence holds, recovery answers 409
  `intent_terminal_evidence_mismatch` and the intent stays pending.
- **Sub-page context** (`domains/confluence/services/subpage-context.ts`):
  a provider-bound caller passes `policyContext { providerId, usecase,
  expectedConfigRevision, expectedLocality }` — the last two straight from
  its own `AiPolicyAdmission`. The walk binds the provider once and fails
  closed (`SubPagePolicyError`) if its `config_revision` moved
  (`ai_policy_provider_revision_mismatch`) **or** its effective locality
  (local only when declared against the current revision) differs from the
  admitted one (`ai_policy_provider_locality_mismatch` — a locality
  declaration does not move `config_revision`, so the revision alone cannot
  see it). Each descendant is decided with `decideAiPolicyAdmission` from
  the same row that supplied the body; the walk reports `includedPageRefs`
  (id, policy, policy revision) and `excludedByPolicy`. Excluded pages still
  count toward `MAX_SUB_PAGES`.
  A provider the walk cannot describe — no `llm_providers` row any more, a
  read failure, or metadata that does not decode — is
  `ai_policy_unavailable` (`SubPagePolicyError.retryable === true`): a fact
  about the deployment, distinct from the two mismatches (#282 maps
  mismatches to 409 and `ai_policy_unavailable` to 503, both before any SSE
  stream opens). No default locality and no sentinel revision are ever
  substituted.
- **One effective-locality decoder** (`decodeProviderMetadata` /
  `loadProviderMetadata` in `domains/llm/services/ai-policy-admission.ts`,
  reading `PROVIDER_METADATA_COLUMNS`): `effectiveLocality` is `local` only
  when the row says `local`, `locality_declared_by` still names an existing
  administrator (the FK is `ON DELETE SET NULL` — a deleted declarer leaves
  an unaccountable declaration, which reads `external`), the declaration is
  dated, and `locality_config_revision = config_revision`. The decoder
  returns `null` for a missing row or invalid metadata (non-integer
  revision, unknown locality, `local` without its declaration columns).
  `admitPageForProvider`, the admitted binding's `locality`, the provider
  DTO's and `getProviderLocality`'s `localConfirmed`, the sub-page walk and
  the shadow-migration policy-straggler count all consume it, so no two
  surfaces can disagree about "local".
- **Admission fails closed on provider metadata**: `admitPageForProvider`
  refuses with the retryable `policy_unavailable` (one `blocked` event, no
  provider call) when the policy/provider state cannot be read, when the
  provider has no row, or when its metadata does not decode — under
  **every** policy, `all` included. Precedence: unreadable state →
  `policy_unavailable`; page gone → `not_found`; `none` → `policy_none`;
  then the metadata decision. `admitPageForUsecase` maps a resolver that
  throws (nothing configured, assignment pointing at a deleted provider,
  undecryptable key) to the same `policy_unavailable`; a resolver answering
  `null` for a dedicated stage stays `stage_disabled`. Neither retryable
  reason is ever written to `*.ai_policy_block_reason` (the CHECK admits
  only `policy_none` / `provider_not_local`): the summary, quality, image
  and embedding workers leave such rows in their pending/dirty state for
  the next pass.

### Article AI policy — schema, provider locality, core endpoints (#280)

```mermaid
flowchart LR
    subgraph wire["frozen wire contract (@compendiq/contracts ai-policy.ts)"]
        direction TB
        putOne["PUT /pages/:id/ai-policy<br/>{ aiPolicy, expectedRevision? }"]
        putBulk["POST /pages/bulk/ai-policy<br/>{ aiPolicy, items[{ pageId, expectedRevision? }] }"]
        crud["POST /pages { aiPolicy? }<br/>PUT /pages/:id { aiPolicy?, expectedRevision? } (both or neither)"]
        detail["GET /pages/:id → aiPolicy, aiPolicyRevision,<br/>canChangeAiPolicy, aiPolicyActivation"]
        activation["GET/PUT /admin/ai-policy/activation (#1881)<br/>{ enabled, acknowledgeLegacyClients? }"]
    end
    subgraph svc["core/services/ai-policy-service.ts"]
        direction TB
        upd["updatePageAiPolicies<br/>(all-or-nothing)"]
        prim["applyAiPolicyOnClient<br/>(single mutation primitive)"]
        creation["resolveCreationAiPolicy<br/>stricter of hook default, choice, labels"]
        avail["isAiPolicyEnforcementAvailable<br/>→ ai-policy-activation.ts process cache"]
    end
    subgraph adm["domains/llm/services/ai-policy-admission.ts"]
        direction TB
        byUsecase["admitPageForUsecase<br/>rerank / inline_completion / image_analysis use their<br/>dedicated resolvers; unassigned = stage_disabled"]
        byProvider["admitPageForProvider<br/>missing page = not_found; unreadable state = policy_unavailable;<br/>none decided before the provider is read"]
        decide["decideAiPolicyAdmission (pure)"]
    end
    putOne --> upd
    putBulk --> upd
    crud --> prim
    upd --> prim
    crud --> creation
    byUsecase --> byProvider --> decide
    prim --> events["emitAiPolicyEvent (inert CE sink)"]
    byProvider --> events
    activation --> switch["core/services/ai-policy-activation.ts<br/>setAiPolicyEnforcementEnabled / readiness"]
    switch --> avail
    upd --> avail
    creation --> avail
```

- **Values.** Stored and wire value: `all | local_only | none`. `no_ai` is
  accepted as *input* (`AiPolicyInputSchema`) and normalised to `none`; it is
  never stored or returned. Labels are consulted at creation only, by the
  frozen table in migration 136 / `AI_POLICY_LABEL_SYNONYMS`.
- **Responses** are `{ pageId, aiPolicy, aiPolicyRevision }` (bulk:
  `{ items: [...] }`). **Errors**: 404 for a page the caller cannot see,
  403 `ai_policy_denied`, 409 `ai_policy_conflict` with
  `reason: 'stale_revision'`, 422 `ai_policy_label_conflict` (an explicit
  `aiPolicy` on create contradicting a reserved label), 409
  `ai_policy_enforcement_unavailable` (restrictive value while the
  enforcement switch is off, or `reason: 'incompatible_runtime_active'`
  when a version-0 runtime is still registered; the detail's
  `aiPolicyActivation` reports `active | foundation_only`), 503
  `ai_policy_unavailable`.
- **Activation switch (#1881).** `aiPolicyActivation` and every tightening
  gate read `isAiPolicyEnforcementAvailable()`, which delegates to the
  process cache in `core/services/ai-policy-activation.ts`
  (`isAiPolicyEnforcementEnabledCached`, loaded from
  `ai_policy_activation_state` before routes and workers, reloaded on the
  `ai_policy:activation:changed` bus channel, on reconnect and by a 30 s
  poll). No enterprise hook participates: the switch is CE-owned and
  licence-independent. `routes/foundation/ai-policy-activation.ts` (core-only
  imports, admin rate limit) serves `GET /api/admin/ai-policy/activation`
  and `PUT` `{ enabled, acknowledgeLegacyClients? }` → 200 state, 409
  `ai_policy_activation_refused { blockers }`, 503
  `ai_policy_activation_busy`. `core/services/ai-policy-runtime-guard.ts`
  recognises the migration-151 trigger refusal (`55000`,
  `ai_policy_incompatible_runtime_active`) so routes map it to 409 and
  recovery/deferred ingestion keep the work pending.
  `core/plugins/legacy-client-guard.ts` is the global `onRequest`/`onSend`
  pair registered before CE routes and the EE plugin that observes or, while
  enabled, refuses (409 `client_reload_required`) session-issuing POSTs from
  browsers without `X-Compendiq-Client-Protocol`. The global label
  rename/delete in `routes/foundation/admin.ts` refuses reserved policy labels
  with 409 `ai_policy_reserved_label`. Mechanism, blockers and operator
  procedure: `article-ai-policy-activation.md`.
- **Create/update carry policy.** `POST /pages` resolves an explicit
  `aiPolicy` through `resolveCreationAiPolicy` and writes `labels` and
  `ai_policy` in the creating INSERT for standalone pages and in the
  `pages.create.confluence` intent effect for Confluence pages — including a
  space-root create, which migration 137 lets through the intent ledger with
  an empty target set and `parentPageId: null` (every `initialLabels`
  element must be a non-empty string ≤ 100 chars —
  `page_write_intent_initial_labels_valid`). A chosen creation policy is
  **authorised before any effect** by `canChoosePolicyAtCreation` (the
  hook's `canMutateAiPolicy` for the target space / standalone context, run
  inside the admission transaction): a creator who could not move the
  policy afterwards cannot pick it at birth (403 `ai_policy_denied`); a
  contradiction with a reserved initial label is 422
  `ai_policy_label_conflict` and a restrictive value on a foundation-only
  deployment 409 `ai_policy_enforcement_unavailable` — all before the
  standalone INSERT or the Confluence egress. `PUT /pages/:id` carries
  `aiPolicy` **only together with** `expectedRevision` (the same frozen key
  as the dedicated endpoint; `UpdatePageSchema` refuses one without the
  other), takes the policy lock before the row lock and applies the change
  through `applyAiPolicyOnClient` on the **same** transaction as the content
  write (local branch) or as the content-cache write of the completion
  transaction (Confluence branch). The Confluence branch authorises and
  CAS-checks the policy on the admitted row **before** egress, but the
  authoritative write happens after the remote acknowledgement, so a
  concurrent policy write in between is refused *there*: the content commit
  stands (it matches the Confluence version already acknowledged) and the
  response is the policy refusal body (409 `ai_policy_conflict`, 403
  `ai_policy_denied`, …) extended with `published: { id, title, version,
  source }` so the client learns both outcomes; the audit row carries
  `aiPolicyRefused`. Every refusal body on these routes is the same frozen
  shape the dedicated endpoint answers (`AiPolicyRefusalError` →
  `sendAiPolicyRefusal`), never Fastify's generic error envelope.
  `GET /pages/:id` computes `canChangeAiPolicy` with `canMutateAiPolicy`
  inside its read-only transaction.
- **Provider locality** is settable where providers are managed:
  `LlmProviderInputSchema.locality` on `POST/PATCH /api/llm/providers`
  (`createProvider(input, actorId)` / `updateProvider(id, patch, actorId)`)
  binds `locality_declared_by/at` and `locality_config_revision` in the same
  statement as any endpoint edit — for `local` **and** for an explicit
  `external` — so the migration-135 trigger keeps the declaration rather
  than resetting it; `declareProviderLocality` remains the revision-fenced
  path. A declaration is **actor-bound**: a locality value without an
  identified administrator is refused (401 `locality_actor_required`,
  `LocalityActorRequiredError`) and never persisted; a `local` row whose
  `locality_declared_by` is NULL is treated as undeclared by both the DTO
  (`localConfirmed: false`) and admission. The DTO exposes `locality`,
  `configRevision`, `localityDeclaredAt/By` and `localConfirmed` (declared
  local *by someone* at the current revision), plus a display-only
  `localityDeclaredByName` (#1882): the declarer's display name, else
  username, read in the same statement as the row (`DECLARER_NAME_SQL`, a
  data-modifying CTE on create/update) and `null` whenever the decoded
  declarer is. The admin UI shows it, never the UUID; the
  `/locality` state (`ProviderLocalityState`) still carries only the UUID.
- **Admission fails closed.** `admitPageForUsecase` routes `rerank`,
  `inline_completion` and `image_analysis` through their non-inheriting
  resolvers (ADR-021/027) — an unassigned stage is `stage_disabled`, never
  an admission against the default provider. `admitPageForProvider` opens
  its own read-only transaction; **any** failure to connect or to read the
  page or provider state (connection refused, missing locality columns,
  cancelled statement) is logged and refused as `policy_unavailable` —
  there is no savepoint that swallows a schema error into a synthesised
  "external at revision 0". `none` is decided from the page row before the
  provider is consulted. A provider id with **no row** (deleted between
  resolution and admission, or a resolver-level assignment that is not a
  persisted provider) carries no declaration and is undeclared external:
  `provider_not_local` under `local_only` — a persistable block the
  workers' per-pass re-check (`RECHECKABLE_BLOCK_SQL`) lifts once a
  declared-local provider is assigned — and admitted as external at
  revision 0 under `all`; nothing is ever inferred local. A missing page is `not_found`. `stage_disabled`
  and `policy_unavailable` are `retryable` deployment facts and are never
  persisted as an `ai_policy_block_reason` (`isPersistableBlockReason`);
  only `policy_none` and `provider_not_local` are. Every refusal — including
  `not_found`, `stage_disabled` and every `policy_unavailable` — is emitted
  as exactly one `blocked` event whose `reason` union
  (`core/enterprise/ai-policy-hooks.ts`) names all of them and whose
  `policy` is `null` when the page row could not be read.

### Quality and summary batch execution

```mermaid
flowchart LR
    schedule["BullMQ scheduler<br/>one active job per queue"] --> batch["knowledge workers<br/>processBatch / runSummaryBatch"]
    manual["Run Now / rescan / regeneration / legacy timer"] --> batch
    batch --> lease["Local guard + Redis worker lock<br/>600s TTL, renewed every 60s"]
    lease --> candidates["Recover orphaned work<br/>select bounded candidates"]
    candidates --> inference["Sequential provider requests"]
    inference --> pages["Persist article success, skip or failure"]
    pages --> result["Separate processed and error counts"]
    result --> history["BullMQ job_history<br/>any errors means failed batch"]
```

The exported batch entrypoints own the lease and `isProcessing` state, not
only the manual/timer wrappers. This prevents a scheduled run from reclaiming
an article still being processed by a manual run. A configured Redis acquisition
failure refuses the run; a deployment without a Redis client retains the local
guard. Lease loss stops the loop before the next article, and release compares
the ownership token. Batch size is `admin_settings.quality_batch_size` /
`summary_batch_size` (Settings → AI Models → Workers), read once at the start of each
batch; cadence stays on the interval env vars, and there is no automatic
backlog-draining loop. Operator recovery:
[Background Workers](../ADMIN-GUIDE.md#background-workers).

### Article Connections (#1314)

```mermaid
flowchart LR
    panel["Article Connections"] --> read["knowledge/pages-connections<br/>GET /pages/:id/connections"]
    read --> service["knowledge/page-connections-service"]
    service --> evidence["page_relationships<br/>persisted types and scores"]
    service --> materialize["Settle pending deterministic evidence"]
    changes["Page create / body / label / hierarchy / identity mutations"] --> dirty["DB-tracked pending page changes"]
    dirty --> materialize
    materialize --> engine["Shared deterministic relationship engine<br/>no embedding provider"]
    engine --> evidence
    service --> live["Current bodies, hierarchy and shared labels<br/>validate structural evidence"]
    service --> access["core/authorized-pages<br/>visibility + page-level RBAC"]
    panel --> collect["POST /pages/:id/connections/events"]
    collect --> access
    collect --> audit["core/audit-service<br/>durable collection, no content metadata"]
    audit --> store["audit_log<br/>unique user + article + visit impression"]
    panel --> local["Existing focused graph<br/>GET /pages/:id/graph/local?hops=2"]
    local --> listVisibility["Shared list visibility<br/>visible unique parent projection"]
    listVisibility --> materialize
```

Connection-panel authorization removes inaccessible source/target pages before
ranking. The focused graph uses the hierarchy list contract (assigned
Confluence spaces, shared standalone pages, and the caller's own private
standalone pages) plus page-level ACEs for `inherit_perms = false` Confluence
pages, through `authorizedPageIds`. It applies that set before traversal,
limits, and counts, so an unavailable intermediate cannot expose second-hop
neighbors, and an ACE-denied parent is treated as a hidden parent.
Missing, ambiguous, and inaccessible centers return the same caller-keyed empty
response. Focused-graph hierarchy links are derived from the caller-visible
vertex set for both traversal and edge output; node `parentId` is retained only
when both identifier arms resolve one visible parent. An inaccessible
identifier collision therefore cannot alter the focused response. Explicit
links and hierarchy do not depend on embeddings; current bodies and parent IDs
recover direction from canonical persisted pairs.
Recommendations remain bounded to five, ordered by persisted evidence score.

### Page hierarchy read authorization

```mermaid
flowchart LR
    caller["Authenticated caller"] --> visibility["Assigned Confluence spaces<br/>Shared standalone<br/>Own private standalone"]
    visibility --> restriction{"inherit_perms = FALSE?"}
    restriction -->|no| rows["Caller-visible page rows"]
    restriction -->|"yes: user or group ACE,<br/>or system admin"| rows
    visibility --> parents["Visible unambiguous parent rows"]
    rows --> projection["Tree / list / graph / pins / facets / search<br/>space page counts + home ids / sub-page context"]
    parents --> projection
    writes["Page + RBAC visibility writes"] --> generation["Per-user + global pages<br/>cache generation"]
    aceWrites["ACE + group membership rows<br/>(CE routes, sync, relocate, EE)"] --> queue["page_cache_invalidation_queue<br/>(migration 129 triggers)"]
    queue --> generation
    generation --> projection
```

Local-space access grants access to the space container, not to every
standalone page assigned to it. Every non-RAG page read — list and hierarchy
projections, search rows and facets, graphs, pins, counts, verification, and
sub-page LLM context — uses the shared caller-bound list definition
`visiblePagesPredicate`: Confluence pages in assigned spaces, shared
standalone pages, and the caller's own private standalone pages, plus the
page-restriction arm `userCanAccessPage` applies. A Confluence page with
`inherit_perms = FALSE` additionally needs a page ACE naming the caller
directly or through a group, in both editions. System
administrators are exempt from that restriction arm only, so their listings
are unchanged: restricted pages stay visible, other users' private standalone
pages stay hidden. Semantic and hybrid `/api/search` retrieve a pool of
`max(rag_fetch_width, 2 × limit)` pages, authorize all of it, then apply
`limit` (see `09-flow-rag-chat.md`). RAG retrieval is the one
exception: it uses the separately named space-level
`ragRetrievalPagesPredicate` and keeps ADR-023's
Enterprise-gated post-filter. Parent identity is projected only when the
direct parent is visible and its stored key identifies one live candidate.
Mixed-source parent/child links remain valid because the parent's source
determines its canonical stored key.

A visible child whose parent is not visible — another user's private page or
a restricted page without an ACE — is presented as a root (`parentId: null`);
this includes full, clustered, and focused graph nodes. The local tree
recomputes all descendant depths from that visible forest. Breadcrumbs retain
only the contiguous visible suffix, and descendant tree walks do not traverse
through an invisible or ambiguous node. `/has-children`
and `/children` answer a collision with an unreadable row like the detail
route (no children, status 200); 409 is reserved for collisions among
readable rows.

Hierarchy trees, lists and graphs use the generational `pages` cache namespace
with per-user keys. Page visibility, ownership, hierarchy, lifecycle and
`inherit_perms` writers invalidate that namespace. RBAC invalidation also
advances its generation, so role and group membership changes cannot reuse or
refill a pre-change projection. Each fill captures its generation before
reading RBAC inputs and gates access before serving a cached body, unless the
RBAC input is part of the cache key, as the space list is in `/pages/filters`.
Page ACE rows and group memberships behind
page ACEs are fenced in the database: migration 129 queues the affected pages
in the writer's own transaction, and the page publication worker drains the
queue with a namespace-wide generation bump. That covers writers that never
call CE cache code — Confluence restriction sync and its sweep, page
relocation, and the Enterprise bulk permission route; the CE admin ACE routes
additionally invalidate synchronously. Cache-key versioning prevents pre-fix
values surviving a deployment. `GET /api/spaces/local` and `GET /api/spaces`
combine mutable space metadata with caller-visible page counts and home-page
identity, so they remain uncached rather than pretending one of those two
independent invalidation domains covers both.

### Immutable page baselines (#275 foundation, #276 enforcement)

Immutable baselines and their #276 writer enforcement are CE `core` facilities
because every route/domain writer and every backend process must share one
serialization and readiness boundary. `routes/knowledge/page-baselines.ts`
exposes authenticated preview, freeze, thaw, current-page history and frozen
media reads; its baseline evidence/history and activation endpoints add a
system-admin gate. `routes/foundation/page-write-recovery.ts` is the separate
system-admin surface for runtime quiescence/fencing and intent reconciliation.
The split introduces no new domain edge: both route groups depend on `core`;
domains never import the route implementation.

```mermaid
flowchart TD
    writer["Protected SQL / file / remote writer"] --> runtime["Versioned runtime epoch row<br/>SHARE before page work"]
    runtime --> locks["Advisory xact locks<br/>namespace 279001, page ids ascending"]
    locks --> subsystem["Collaboration-init / attachment / move locks<br/>then pages rows"]
    subsystem --> sql["SQL-only: validate + mutate<br/>on the same PoolClient"]
    subsystem --> intent["File/remote: commit pending intent<br/>with revisions before I/O"]
    intent --> effect["runPageWriteIntentEffect<br/>durable started → effect → durable finished"]
    effect --> settle["complete or reconcile under<br/>the same locks and revision fence"]

    room["Writable collab room<br/>durable collab_room admission"] --> save["Save sends bounded Yjs Snapshot<br/>clocks + delete-set"]
    save --> owners["Read every active room owner<br/>exclude collab_request admission"]
    owners --> dumps["Correlated state_dump round<br/>request id + admission + lifecycle"]
    dumps --> fence["Re-read identical owner set<br/>and transport generation"]
    fence --> commitSnapshot["Fresh merged HTML + server Snapshot<br/>under current request admission"]
    commitSnapshot --> sql

    preview["Authorized freeze preview"] --> eligible["Standalone row + acting user's<br/>Confluence integration explicitly off"]
    eligible --> inspect["Source-aware manifest inspection<br/>authored fields + local/Confluence/icon bytes"]
    inspect --> reserve["Capacity row + preparing baseline<br/>+ baseline.prepare intent, one transaction"]
    reserve --> copy["Exclusive retained copy<br/>stream/hash/fsync/verify"]
    copy --> prepared["prepared baseline UUID/digest"]
    prepared --> freeze["Freeze: try locks; re-authorize,<br/>re-inspect sources, verify retained bytes"]
    freeze --> policyFence["Shared space policy fence<br/>namespace 279002, held through commit"]
    policyWrite["Audited policy INSERT / UPDATE<br/>exclusive namespace 279002 fence"] --> policyFence
    policyFence --> marker{"CE governance marker?"}
    marker -->|off| publish["Atomic publish"]
    marker -->|on| hook["Registered governance hook<br/>revalidates inside transaction"]
    hook --> publish
    publish --> state["pages live freeze state + lifecycle revision"]
    publish --> evidence["published baseline + page_versions reconciliation"]
    publish --> ledger["append-only history + audit + lifecycle outbox"]
    ledger --> delivery["post-commit cache/event/webhook retry"]
    sql["Committed page insert/update/delete<br/>including SQL-only writers"] --> cacheQueue["Per-page cache invalidation queue<br/>coalesced transactionally"]
    cacheQueue --> delivery
```

The lock order is runtime epoch row, sorted lifecycle locks, subsystem locks,
then page rows. Multi-page discovery is retried with the complete sorted set.
SQL-only writers hold the process epoch through their commit, not just external
writers. Freeze and thaw acquire it too and refuse a closed local admission gate.
They cannot commit after that epoch's durable quiescence or retirement. A freeze
additionally refuses (`409 freeze_busy`) while any page in its lock set has a
pending write intent or an unreleased runtime admission: a writable
collaborative room admission is a protected writer, so the freeze waits for the
editor to save and close instead of committing over them. Read-only viewers
hold no admission and do not block.
SQL-only writers check editability and mutate on the locking transaction.
Final freeze holds a shared space-policy fence after its page locks; policy
changes take the same fence exclusively and never acquire page locks. The
advisory fence covers an absent policy row as well as an existing one, so an
enable cannot slip between the final policy decision and publication. Policy
enablement and EE availability never block authorized audited thaw.
External writers first persist a closed-policy intent with the observed content
and lifecycle revisions. `runPageWriteIntentEffect` requires an explicit local
or remote phase and durably records dispatch and completion while the intent is
still pending. Local staging never claims that a remote mutation was dispatched.
The declared final remote phase records all-remote completion separately; later
local phases preserve that proof and any bounded server-owned terminal identity.
An intermediate SQL advance records started work but cannot certify external
completion. Only the effect gate may record it, and only then may
`completePageWriteIntent` settle the final SQL. A crash or uncertain response
remains pending until kind-owned reconciliation proves applied or not applied.
There is no timeout or `finally` force-clear.
Successful effect phases retain local ownership between stages until final SQL
settlement. Quiescence refuses new work but lets those admitted continuations
finish; it holds the runtime row before cancelling no-start reservations and
recording the acknowledgment. A failed/unproven final commit cannot manufacture
a drained state.
Every recovery attempt joins the recovering process's drain before its first
await. Before any verifier runs, it transfers durable ownership and stamps
`recovery_started_at`, retaining the original phase evidence. The callback,
local repair, settlement and publication all remain owned; a quiesced/fenced
process cannot begin recovery, and a crash requires fencing the new owner.
A fully failed attempt may retry on the same active process, never concurrently.

Confluence publishers use the provider counter `pages.remote_version` for
dispatch and record the local `pages.version` as the optimistic fence. Sync
and relocation update each counter according to its source. Bulk Re-sync
and scheduled version jumps use the shared core snapshot helper to preserve
overwritten edits as Local history in the same transaction as replacement.
An inbound replacement with a snapshot advances the live revision past the
saved one, even when the provider counter is lower.

Version History resolves each target by source and number. The semantic diff
passes historical row identities and digests to article admission. A live
input uses the fenced page content directly.

`domains/confluence/services/page-put-intent-reconciler.ts` owns one transactional
publisher for normal and recovered conditional page PUTs. Exact E+1 evidence
must update local authored content plus its original AI-improvement or restore
history metadata before the intent settles. Provider observation remains
read-only; local publication is not. Missing completion identity, revoked actor
state, conflicting history or conversion failure leaves recovery pending.
The publisher deletes stale collaborative document bytes transactionally, taking
the collaboration-init lock before the page row, and marks the exact intent's
`cache_invalidation_pending` flag. A page-table trigger separately coalesces
inserts, protected/lifecycle/security updates and deletes in
`page_cache_invalidation_queue`, covering SQL-only writes without an intent.
Queue IDs deliberately have no page FK, so deletion cannot erase delivery work.
Completion flushes after commit; the existing outbox poller retries both queues.
Global cache generations reject a fill begun before an invalidation, and
user-local generations isolate targeted invalidations. Redis failure retains
durable work, not a failed publication response. These deliveries fabricate no
lifecycle events. Publisher shutdown aborts both PostgreSQL checkout/lock waits
and Redis delivery; a late pool lease is released without executing SQL.

`ordinary-page-write-reconciler.ts` owns terminal-only CRUD recovery. A compact
successful page PUT is durably acknowledged before a separate provider read;
the receipt distinguishes command identity from fields actually returned.
Local publication requires an exact non-trashed provider page/version and any
returned fingerprints. Readback failure retains the acknowledgment and never
permits another mutation. Each admitted remote phase re-reads actor, page,
space authority and current integration settings/credentials on its held client.

Relocation keeps its operation-owned original bodies, authority, child IDs and
attachment receipts in `page_relocation_preparations`, not a bounded generic
intent payload. Terminal settlement removes that preparation transactionally.
A successful upstream creation is never compensated by deleting the created
page when a later local phase fails; its known result is recovered instead.

Writable room ownership is now end-to-end #276 enforcement, not a Redis
liveness claim. Every writable backend owns a durable `collab_room` admission;
the HTTP Save owns a separate `collab_request` admission and must collect all
room owners recorded in PostgreSQL. A correlated Redis dump round names the
request, lifecycle revision and exact admission IDs. The coordinator merges
each fenced owner dump, then re-reads the identical owner set and checks the
Redis transport generation before producing HTML and a server-side Yjs
Snapshot. Any missing, stale, quiesced/fenced or newly appearing owner fails
closed. Client Save supplies a bounded base64 Yjs Snapshot containing clocks
and the delete-set; the server refuses until its fresh distributed snapshot
includes both. Runtime fencing takes the runtime row for update before
discovering and locking the union of affected page IDs; accepted proof remains
limited to the owner's quiescence acknowledgment, durable proof that no effect
started, or independently verified local process termination.

Manifest v1 is the SHA-256 of canonical UTF-8 bytes for one fixed JSON array
tree; it preserves authored strings/nullability and sorts labels and attachment
identities by UTF-8 bytes. Media inventory covers internal URLs in authored
HTML, storage-format attachment references, Draw.io rendered/XML siblings and
image icons across the `local`, `confluence` and `icon` stores. Cross-page
references require fresh access to the authoritative owner before bytes are
read and again before retention; mutable owner pages join the sorted lock/intent
set, while an already-frozen foreign owner contributes its verified retained
copy. The source-aware page/parent/store identity is persisted rather than
inferred from a nullable Confluence ID. Frozen rendering rewrites only the
authorized projection to an exact baseline/media route; authored HTML
and manifest bytes remain unchanged.

Retained bytes live under the reserved
`ATTACHMENTS_DIR/page-baselines/<baseline UUID>/<attempt UUID>/` namespace.
Live orphan sweeps and page hard-delete cleanup cannot traverse or delete it.
The default limits are 512 media objects and 1 GiB per preparation, 50 GiB of
logical retained capacity, and 64 MiB of filesystem free-space reserve.
Reservations include in-progress copies; capacity failure evicts no published
evidence. Only a committed, abandoned, never-published preparation with terminal
or safely transferred intent state is eligible for guarded cleanup.

Publication atomically changes the prepared row to `published`, links the live
page, advances its lifecycle revision, reconciles (never overwrites) the
same-version `page_versions` snapshot in the `local` namespace, appends freeze history/audit, and enqueues
the lifecycle event. Thaw clears only live freeze fields and appends history
against the original baseline/version/digest; the baseline and retained bytes
remain. Current-page reads apply current visibility/RBAC and chronological
history redacts caller-reported signatory email. Once a page is deleted, its
nullable live links disappear and retained evidence/history is available only
through authenticated system-admin endpoints; immutable page identities, actor
display snapshots and original page IDs survive page or actor deletion.

The durable CE governance marker is independent of plugin/license state. When it
is enabled, manual publication is vetoed and a missing/failing hook denies
finalization. The hook is only an extension boundary here: #278's proposal,
approval, signing and archive workflow is not implemented by this slice, and no
caller-reported signatory is authenticated or signed evidence. Likewise #277
owns the full baseline-management UI.

New activation requires the acting system administrator's Confluence integration
to be explicitly off. Preview, freeze and future governed proposal/approval
additionally require `pages.source = 'standalone'`; a Confluence-origin row
remains ineligible even with integration off. Historical `confluence_id` values
never change page provenance. Missing settings and read failures never mean
“off”; mutation admission locks an existing explicit-off row through commit,
while capability reads are read-only and never request that lock. Re-enabling
integration neither thaws an existing baseline nor deletes retained evidence.
Existing frozen-page enforcement, authorized evidence reads/export/verification
and explicit audited thaw remain mode-independent.

Migration 121 still seeds `creation_enabled = false`, so activation is an
explicit system-admin operation. #276 now registers the readiness provider at
startup. It reports ready only when every active, non-quiesced runtime carries
the current `enforcement_version`; migration 124 also prevents an older runtime
from registering once creation is enabled or published evidence exists.
Operational activation, capacity, storage and recovery procedures are kept in
the canonical
[`immutable-page-baselines.md`](../runbooks/immutable-page-baselines.md)
runbook.


## ESLint-enforced boundary rules

Defined in `backend/eslint.config.js` with `eslint-plugin-boundaries`:

```mermaid
flowchart LR
    classDef core fill:#eef6ff,stroke:#4a90e2
    classDef llm fill:#fff4e5,stroke:#e5a23c
    classDef conf fill:#eefbe8,stroke:#4caf50
    classDef know fill:#f5eafd,stroke:#9b59b6
    classDef route fill:#fae8e8,stroke:#c0392b

    core[core]:::core
    llm[llm]:::llm
    conf[confluence]:::conf
    know[knowledge]:::know
    rF[routes/foundation]:::route
    rC[routes/confluence]:::route
    rL[routes/llm]:::route
    rK[routes/knowledge]:::route

    llm --> core
    conf --> core
    conf --> llm
    know --> core
    know --> llm
    know --> conf

    rF --> core
    rF --> llm
    rF --> conf
    rC --> core
    rC --> conf
    rL --> core
    rL --> llm
    rL --> conf
    rK --> core
    rK --> llm
    rK --> conf
    rK --> know
```

**Rules (mnemonic):**

- `core` imports **nothing** from domains/routes. It is pure infrastructure.
- `confluence` may use `llm` (for sync-time embedding).
- `llm` is self-contained (core only).
- `knowledge` is the integrator and may use all three other domains.
- `routes/foundation` may import `core` + `llm` + `confluence` — widened by
  #1347 (below) for the provider health check, list-models, the LLM
  concurrency/queue-depth admin knobs, the confidence-basis resolver
  (`admin.ts`, `health.ts`, `setup.ts`), and the Confluence connection
  test/sync overview (`settings.ts`). It does **not** import `knowledge`.
- `routes/confluence` may import `core` + `confluence`.
- `routes/llm` may import `core` + `llm` + `confluence` (sub-page context,
  `getClientForUser`) — this allowance predates #1347.
- `routes/knowledge` is the top-level aggregator and may import anything.

**Realtime collab (#1444).** Yjs, `y-protocols`, and the collab room/flag/guard/tombstone
helpers live in `core` plus the `GET /api/collab/:pageId` gateway in
`routes/knowledge`. Do **not** put Yjs in `domains/llm`. `assertNoLiveCollabRoom`
is in `core` so `routes/llm` can 409 Apply while a room is live (wired in a
later PR).

Adding a new import across these lines without updating the ESLint config is
a build failure — update the config *and* this diagram together.

**The rule above was not enforced for any route file until #1347.**
`boundaries/elements` patterned each route element as `src/routes/<x>/*`
(`mode: 'folder'`), which classifies a SUBFOLDER of that directory, not a
file sitting directly in it — and every route file lives directly in
`src/routes/<x>/`, so no route file ever matched an element and
`boundaries/dependencies` silently never fired for any of them. Domain
folders (`src/core`, `src/domains/*`) have no direct files today, which is
why *their* rules were already firing correctly. The fix is bare folder
patterns (`src/core`, `src/routes/foundation`, …), which `mode: 'folder'`
classifies whether the file is direct or nested, plus
`boundaries/no-unknown-files: error` so a file that maps to no element fails
lint outright instead of silently opting out of every rule (this caught
`src/telemetry-register.ts`, now mapped into the `app` element).
`backend/src/eslint-boundaries.test.ts` lints synthetic probe source through
ESLint's Node API to pin both directions — a disallowed cross-boundary
import fails, an allowed one does not — so a future config regression is a
red test rather than a silent no-op. Enforcing the rule as originally
written reported 7 real violations, all `routes/foundation` reaching into
`domains/llm`/`domains/confluence`; the allow-list above reflects the
widening decided in #1347 rather than re-homing those call sites (rejected
as an L-size change to route registration, out of scope for a lint fix).
`boundaries/no-unknown` (which flags an unresolvable *dependency target*,
not an unmapped source file) stays off — `@compendiq/contracts` resolves
outside `src/` and would be pure noise.

## Inline completion (#1417)

`routes/llm/llm-inline-completion.ts` is the authenticated, permission-checked
HTTP boundary for TipTap ghost text. It validates a small request contract,
sanitizes prefix, suffix, title, space key, and language independently, and
returns `204` when the `inline_completion` use case is unassigned. Unlike chat
and background jobs, the route does not emit a content-bearing LLM audit row;
it records only fixed-field aggregate counts in Redis.

`domains/llm/services/inline-completion-client.ts` is intentionally separate
from `openai-compatible-client.ts`. It keeps provider authentication, TLS,
OpenTelemetry, and the per-provider circuit breaker, but its undici request
bypasses the general LLM queue so a short editor completion cannot wait behind
a long generation. The request's disconnect signal is passed directly to
undici. Recognized coder models use a FIM prompt on `/completions`; other
models use `/chat/completions`. Both paths share the bounded-token, one-line
normalizer.

```mermaid
sequenceDiagram
    participant E as TipTap editor
    participant R as POST /api/llm/inline-completion
    participant P as Explicit provider assignment
    participant M as Model endpoint
    E->>R: bounded prefix/suffix + AbortSignal lifetime
    R->>P: resolveInlineCompletionUsecase()
    alt unassigned
        P-->>R: null
        R-->>E: 204 (ghost text off)
    else assigned
        P-->>R: provider + model
        R->>M: direct FIM or chat request
        M-->>R: short continuation
        R-->>E: sanitized one-line response
    end
```

This introduces no domain-boundary edge: the route still composes
`routes/llm → domains/llm + core`, and the client remains `llm → core`.

## Image input (#1154)

`core/services/image-validator.ts` (magic-byte sniffing, dimension ceilings)
and `core/services/image-staging.ts` (per-user Redis staging, content-addressed
by sha256) live in `core` because neither depends on an LLM concept — they are
generic upload-handling, the same layer `content-converter.ts` and
`document-extractor.ts` already occupy. `domains/llm/services/vision-probe.ts`
(sends a known-content image, judges the reply) and `model-capabilities.ts`
(persists/reads the verdict) live in `llm` because probing *is* an LLM
concern. Neither imports the two `core` image modules — that composition
happens one layer up, in `routes/llm`. Their only imports outside `domains/llm`
itself are `core/db/postgres.ts` and `core/utils/logger.ts`, well inside the
existing `llm → core` rule, so no new rule is needed.

`routes/llm/prepare-image.ts` composes the two `core` image modules alone
(validate, then stage). `resolveImagePart`, shared by `routes/llm/llm-generate.ts`
/ `llm-improve.ts` (defined in `routes/llm/_helpers.ts`), is what actually joins
`core` (`image-staging.ts`'s `loadStagedImage`) with `llm`
(`model-capabilities.ts`'s `getVisionCapability`) — the same `core` + `llm`
composition every other `routes/llm` file already does — so no new arrow, and
in particular no `llm → confluence` edge.

`domains/llm/services/shadow-migration-service.ts` (#1116) owns the
zero-downtime embedding-model change: it issues **runtime DDL** for the
`embedding_next` / `page_avg_embedding_next` shadow columns, runs the backfill
worker behind the `shadow-reembed` queue, and performs the rename-swap,
rollback and cleanup. Its arrows stay inside `llm → core`
(`core/db/postgres.ts`, `core/services/queue-service.ts`,
`core/services/redis-cache.ts` for the graph-cache invalidation,
`core/enterprise/loader.ts` for the org-policy precedence check). It also
reaches `embedding-service.ts` — its own domain sibling — through a **dynamic**
import, because `embedding-service` imports it for the dual-write and a static
edge would close the cycle at module-init time. `routes/llm/llm-embedding-shadow.ts`
is the admin surface (start / status / swap / rollback / cleanup / backfill),
`requireAdmin` on every route.

The guard it exports the other way round, `assertNoShadowMigration` /
`assertShadowRollbackWindowClear` in `embedding-service.ts`, is called from
`routes/knowledge/pages-crud.ts` and `routes/foundation/admin.ts` as well as
`routes/llm` — the same `routes/* → domains/llm` composition those files
already do for `processDirtyPages`.

`domains/llm/services/shadow-compare-service.ts` (#1260) runs during that
migration's `ready` window — the only time both models' vectors exist on the
same chunk rows. It samples the most frequent `search_analytics` queries
(`eval/analytics-query-sampler.ts`, ONE sampler shared with the production
benchmark so the two harnesses' normalisation cannot drift; only the ORDER
differs), embeds each query once per model with the #1114 instruction prefix
applied per model, and retrieves top-K pages from `embedding` and
`embedding_next` through `vectorSearch`'s allow-listed `column` option — the
same SQL, ACL predicate and `ef_search` discipline as the live probe, never a
sibling function. An unfilled candidate row must never enter the top-K —
`embedding_next` is nullable by construction, `NULL <=> $2` is NULL, and
`1 - null` is 1 in JS, i.e. a perfect match that would inflate every figure
computed from it. What guarantees that is the `distance !== null` filter in
JS, which also covers the LIVE column between a swap and its cleanup; the
shadow arm's `AND embedding_next IS NOT NULL` is a NARROWING beside it (ASC
ordering puts NULLs last, so such a row cannot displace a scored one under
the LIMIT), not the guarantee. A transient embedding or retrieval failure
costs its own query, not the run: the query is skipped, counted on the report
as `failedQueries`, and only a majority of failures fails the whole
comparison.

Run records reuse `retrieval_benchmark_runs` with
`config.kind = 'shadow-compare'`, through the SHARED
`eval/benchmark-run-lifecycle.ts` — insert, claim, progress + heartbeat,
complete, fail, the kind-aware stale sweep and the kind-guarded fetch, one
copy for both kinds. A comparison and a production benchmark exclude each
other on the 091 one-active index. Mode 2 judgements persist in
`embedding_compare_judgements` (migration 101), keyed by provider AND model on
each side AND by the JUDGE (`judged_by`, migration 109 / #1527 — the stored
page-id arrays carry the judging admin's visibility, so a key without it let
one admin overwrite another's evidence). The read collapses to ONE judgement
per query — `DISTINCT ON (query_hash) … ORDER BY query_hash, created_at DESC,
id DESC`, the newest judgement, taken whole — so one query stays one McNemar
trial while every judge's row survives on disk. The verdict is computed from
`eval/metrics.ts`
(`pairedSignificance`, `recallAtK`, `meanReciprocalRank`) — never re-derived;
the p-value floor counts the live/candidate PICKS, not ties. The admin surface
is five more routes on `routes/llm/llm-embedding-shadow.ts`
(`POST …/compare`, `GET …/compare` for the latest run, `GET …/compare/:id`,
`POST/GET …/compare/:id/judgements`), all `requireAdmin`, all scoped to the
admin who started the run, results carrying page ids and titles only.

## The image-embedding leg — RETIRED (#1115 P1–P4, removed by #1618 stage 2)

Six modules in `domains/llm/services`, two in `core/services` and two rules in
`core/db` implemented ADR-025's separate image vector space:
`vl-embedding-client.ts` (vLLM's chat-embeddings extension),
`image-embedding-probe.ts`, `image-embedding-index.ts` (the runtime DDL that
retyped `page_image_embeddings.embedding` to the probed width),
`image-embedding-service.ts` (`embedPageImages`, the `image_embedding_dirty`
backlog under `worker:lock:image-embedding-index`), `image-leg-search.ts` (the
third RRF leg) and `core/services/image-embedding-target-dimensions.ts` (the
MRL truncation width). **All of them are deleted** — migration 118 drops the
table, the column, the two `admin_settings` rows and the `image_embedding`
assignment — on the authorisation **"Remove it, nobody was using it in
production."**: unused in production plus maintenance burden, explicitly not a
measurement (ADR-027 A-5). `docs/runbooks/image-embedding-retirement.md` is
the cutover and its rollback.

Three things survive the deletion and are described below:

- **`core/services/image-analysis-dirty.ts`** — the same module, renamed with
  its column (`pages.image_analysis_dirty`, ADR-027 D6.2). It still exists in
  `core` for the same reason: `core` may not import a domain, and its
  ATTACHMENT-writer callers — the two sync attachment writers,
  `fetchAndCachePageImage`, `writeAttachmentCache`, `cleanPageAttachments`,
  `pruneVersionJumpAttachmentCache` (all `domains/confluence`) and
  `putLocalAttachment` (`core`) — include one
  that lives there. The **body** writers still do not go through it: each is
  already issuing an UPDATE (or INSERT) on the row and raises the column
  inline as one more clause — **unconditionally** where the statement rewrites
  the body wholesale (the sync upsert in `sync-service.ts`, both relocate
  directions in `page-relocate-service.ts`, both create arms in
  `routes/knowledge/pages-crud.ts`), and **gated on
  `body_html IS DISTINCT FROM $n`** so a title-only save costs nothing, on the
  edit paths (the conflict-policy update, the four `body_html` writers in
  `routes/knowledge/pages-crud.ts`, `restoreVersion` in
  `domains/knowledge/services/version-tracker.ts`, and both branches of
  `POST /llm/improvements/apply`). Audit the column, not this module's
  importers.
- **`core/services/image-references.ts`** — `extractImageReferencesFromHtml`
  reads the STORED body rather than Confluence's storage format, because a
  standalone page has no `body_storage` and a relocated one still carries a
  stale copy describing attachments its body no longer points at. The image
  analysis intake reads it exactly as the embedder did.
- **`retrieved-images.ts` (P4)** — the answer-time byte pick, rewired by
  #1617 to take its candidates from derived provenance; see below.


### Image analysis in the text index (ADR-027, #1616 — ingestion half)

The ADR-027 candidate's ingestion side lives in `domains/llm/services/`, all
of it `llm` → `core` only; the vision assignment, identity and client modules
it consumes are #1615's and reach it through one import point:

- **`image-analysis-provider.ts`** — a PURE re-export of #1615's
  `image-analysis-identity.ts` (the resolved and retained identity),
  `image-analysis-client.ts` (`analyzeImage` and its failure classing),
  `getImageAnalysisMaxOutputTokens` and the `@compendiq/contracts` payload
  types. It holds no logic: while the two packages were in flight it carried
  local stand-ins with the agreed signatures, and #1615's merge replaced every
  one of them.
- **`image-analysis-validity.ts`** — D5's ONE validity predicate
  (`validitySql` / `isValidAnalysisRow`) with the prompt and schema versions
  bound from code. With nothing retained the predicate is unsatisfiable, so a
  never-assigned instance composes and counts nothing.
- **`image-intake.ts`** — the raster intake both image pipelines share
  (resolve bytes, sniff, `MAX_IMAGE_BYTES` / `MAX_IMAGE_DIMENSION`, sha256),
  moved out of `image-embedding-service.ts` under #1616's ownership. Its
  outcomes separate the corpus from the disk: `skipped` (absent, unsupported,
  oversized, …) is a verdict, `unavailable` is a read failure that is NOT an
  absence (`EACCES`, `EIO`, …) and carries no skip reason.
- **`image-analysis-reconcile.ts`** — D4/D6.2: claim `image_analysis_dirty`
  BEFORE enumerating, upsert `page_image_analyses` rows from the body's
  current references (new → `pending`; changed hash → `pending`, fresh
  budget; gone → deleted; absent file → row kept, `missing` only when never
  rowed; unreadable file → no row for that reference, an existing one kept,
  the page's other references still written, the page left dirty and counted
  in the batch's `pagesFailed`; policy → `skipped`), and bump `image_analysis_revision` +
  `embedding_dirty` in one statement only when the VALID derived set changed
  (an `analyzed` row deleted, re-pended or skipped — D6.3); a new
  `pending`/`skipped` row bumps nothing.
- **`image-analysis-worker.ts`** — D13: `runImageAnalysisBatch()` on the
  #1612 pattern (`worker:lock:image-analysis`, 600 s / 60 s, `assertLockHeld`
  before every write, the last-run line included). Step 1 sweep (+ inverse
  `reused`, stale-failed return, `truncated:<ceiling>` re-open), step 2
  reconcile, step 3 analyze behind the three-term gate; a work row whose file
  is ABSENT at call time → `skipped (missing)`, out of the work window, one
  that is there but unreadable → `failed (unavailable:bytes)` with an attempt
  charged and never terminal; backoff
  `LEAST(15 min × 2^LEAST(attempts, 7), 24 h)` (clamped exponent),
  `IMAGE_ANALYSIS_MAX_ATTEMPTS` = 5, provider-status and uniform-rejection
  stops with re-probe; `retryFailedImageAnalyses`, `reanalyzeAllImages` (409
  under the one-active-run rule) and `readImageAnalysisLastRun` for #1618's
  card. Queue `image-analysis` (concurrency 1, sync cadence) in
  `core/services/queue-service.ts` is its one scheduled trigger; sync does
  not kick it.
- **`image-analysis-serialize.ts`** — D8's deterministic
  `serializeImageAnalysis(payload, context)` (fixed labels, bounded context
  lines, ≤ 3 parts over `CHUNK_HARD_LIMIT`) and `substantiveChars`.
- **`image-analysis-compose.ts`** — D9: `planDerivedChunks` reads the valid
  rows and the page's `image_analysis_revision`; `embedPage` appends them
  after every authored index with `metadata.source = 'image_analysis'` +
  provenance, excludes them from both page averages, dual-writes them under a
  shadow, and clears `embedding_dirty` only if the revision is unchanged.
- **`image-analysis-readiness.ts`** — the pure readiness function
  (`none | complete | partial | pending | failed | skipped`) and the corpus
  counts #1618 renders.
- **`lexical-chunk-resolution.ts`** (#1617) — D10's query-time SQL, as
  fragments rather than a second copy: the derived candidate arm
  (`MAX(ts_rank(chunk_tsv, q)) GROUP BY page_id`, carrying the caller's
  `ragRetrievalPagesPredicate`), the per-page `LATERAL` best-chunk resolution, and
  the mapper that turns its columns into `chunkText`/`chunkIndex`/
  `sectionTitle`/`derived`. `keywordSearch` and `lookupIdentifier` are its two
  callers and differ in ONE argument — the pin adopts the resolved chunk only
  on a real `chunk_tsv @@ q` hit (erratum #1617/Q1). One definition, the
  `image-analysis-validity.ts` precedent.
- **`derived-provenance.ts`** (#1617) — D9.4's `metadata` → `SearchResult.
  derived` reader (TOTAL and STRICT: a partial shape yields `undefined`, never
  a half-populated object, because D12 requires the four citation fields to
  travel together), the `(pageId, attachment_source, attachment_key)` dedup
  and its final-result-order ordering (array position, #1716), and
  `buildDerivedImageSources` — the D12 `kind: 'image'` citations, whose one
  batched `pages` read supplies the three
  columns `buildPageImageUrl` needs and which soft-fails to no citations
  rather than 500 an answerable turn. It is the only reader of that metadata:
  neither the route nor the byte pick touches raw `metadata`, and nothing on
  the query path joins `page_image_analyses`.
- **`page-identity.ts`** (#1617 review r1) — the memoized
  `(id, confluence_id, source)` reader both of the above need
  (`buildPageImageUrl` and `resolveAttachmentBytes` each require all three and
  refuse to infer `source`). `/llm/ask` builds ONE per request and hands it to
  the citation append and the byte pick, so a turn that cites a picture and
  shows it to the model takes one `pages` read, not two identical ones.
  No visibility predicate, deliberately: the ids come from retrieval, which
  already applied it (D14), so a reader must never be given a page id from a
  request.

`core/services/image-analysis-dirty.ts` and every inline `image_analysis_dirty`
writer raise the flag in the same statement; `rag-service.ts`'s
coverage query counts a page with a valid analysis and its sibling window never
crosses the authored/derived boundary. The FTS-language PUT rebuilds
`page_embeddings.chunk_tsv` in the same transaction as `pages.tsv`.

**`retrieved-images.ts` (P4, rewired by #1617)** turns the pictures the
answer's rows came from into `image_url` parts on the user turn:
`pickRetrievedImages` selects round-robin across pages with a byte-identity
dedupe, re-runs `validateImage` unforked and stops at a derived base64 budget.
Since #1617 its candidates come from `SearchResult.derived` through
`derived-provenance.ts` (ADR-027 D11) — so it imports no `ImageHit` and there
is no per-image score to order by: the carrying row's position in the final
result array decides (reranking and identifier pins included; #1716), then
`part`. #1617's whole-set fallback to ADR-025's `imageHits` is **gone** (#1618 stage
2 deleted it with the leg it read): a set with no derived provenance attaches
no picture, and the module names no legacy hit type at all. **The vision gate is the
CALLER's, not this module's** — `routes/llm/llm-ask.ts` reads the stored #1154
verdict and calls the pick only on an exact `true` (09's "Four gates, cheapest
first"). So the pick loads bytes unconditionally, and nothing that has not
already applied that gate may reach it. **It is a service because of the P0
guard, not despite it.** `resolveAttachmentBytes` applies no ACL and
`attachment-store.test.ts` fails if any file under `src/routes` names it, so
the read is legal only where retrieval has already applied
`ragRetrievalPagesPredicate` and the EE per-page filter — and that argument is what
the module boundary records. `routes/llm/llm-ask.ts` reaches
`pickRetrievedImages`, never the store.

`core/db/vector-column-tier.ts` (`columnTypeFor`, `HNSW_PARAMS`) and
`core/db/with-lock-retry.ts` are **moves, not additions**: the tiering rule was
stated identically in `shadow-migration-service.ts`, `embedding-service.ts` and
`eval/seed.ts`, and the bounded-lock DDL transaction lived in the first of
those. Both are now imported by all their callers, image path included. They are
in `core/db` because they are facts about Postgres and pgvector, not about LLMs,
and because `domains/llm` may import `core` and nothing else.

All arrows stay inside `llm → core`. Two admin surfaces, both `requireAdmin`
throughout: `routes/llm/llm-usecases.ts` owns the CONFIGURATION (the
probe-gated `image_analysis` assignment PUT), and
`routes/llm/llm-image-analysis.ts` owns the WORK (`GET
/admin/embedding/image-analysis` for the status the Embeddings-tab card renders,
plus `…/rescan` and `…/process`, both of which start a detached scan and answer
immediately — a corpus-wide run outlives every proxy timeout in the path).

**Nothing in `domains/llm/eval/` is part of the running server**, and the image
axis is five modules there — `images-axis.ts` (flag parsing and the run's
refusals), `seed-images.ts` (the corpus through the REAL intake),
`runner-images.ts` (both arms, paired), `images-metrics.ts` and
`images-report.ts` — plus `corpus-images.ts` for the manifest. They import the
same `hybridSearch` and `embedPageImages` the product runs, which is the point:
a harness with its own copy measures its own copy. Recipe and report fields:
`docs/runbooks/retrieval-eval.md`, "Image axis (`--images`)".

The ADR-027 arm axis (#1614 PR2) adds three modules beside them and two
entrypoints, still nothing the server loads: `arms.ts` (the `--arm B|C`
flag — arm A is refused like any unknown arm since #1618 stage 2 retired its
index — `ArmRunReportSchema`, the provenance the ADR refuses a report
without, `assertComparableArms` over the "Held fixed" list, the per-arm
evidence rule reading D11's `derived.attachmentKey`, the owner decisions
O1–O7 as constants, and the protocol's zero answer-image cap writer), `answers.ts` (one arm's answers through the real
`POST /api/llm/ask` — `buildApp()` + `inject`, `rag_answer_max_images = 0`,
SSE parsed — written arm-blinded with a structural key walk that refuses a
leak) and `judgments.ts` (`JudgmentRowSchema`, the blinded sheet merge with
its pre-judging hashes, the `--unblind` refusal until every item carries
exactly one judgment by one judge, and the paired verdict: McNemar exact,
the page-cluster bootstrap from `metrics.ts`, the one-sided margins and the
three-part decision rule, labelled single-judge). `runner-images.ts` gains
the single-arm `runArmEval`; `seed-images.ts` seeds the text half and the
attachment bytes only — the state both surviving arms start from. `scripts/run-arm-answers.ts` and
`scripts/judge-arms.ts` are the entrypoints; `eval/artifacts/1611/` is where
captured runs live (none yet — its README says why).

## Image analysis: assignment, identity and the inference client (#1615, ADR-027)

The candidate that replaces the leg above (ADR-027; epic #1611). #1615 lands the
configuration half — the use case, its probe-gated assignment, the retained
identity, the settings ceiling and the pure inference client — and nothing that
writes a `page_image_analyses` row (the worker, the reconcile and the sweep are
#1616's). Two modules in `domains/llm/services`, both `llm → core` only:

- **`image-analysis-identity.ts`** — the ONE place that hashes (ADR-027 D5):
  `computeIdentityHash({providerId, model, baseUrl})` =
  `sha256(providerId + '\n' + model + '\n' + baseUrl)`; `resolveImageAnalysisIdentity()`
  (the live assignment through `resolveImageAnalysisUsecase`, null when
  unassigned); `resolveCandidateImageAnalysisIdentity({providerId, model?})` (the
  PUT's resolution rule — assignment model, else `default_model`, else the typed
  `no_provider` / `no_model` refusal — shared with the scope preview so the two
  cannot disagree); the retained identity's read
  (`getRetainedImageAnalysisIdentity`, `admin_settings.image_analysis_identity`,
  JSON `{providerId, model, baseUrl, identityHash, assignedAt}`, never seeded)
  and its ONLY writer (`retainImageAnalysisIdentity`, D7: equal hash → resume,
  different → replace and count the analyzed rows that fail D5's validity
  predicate under the new one — `countRowsInvalidatedBy` /
  `reanalysisScopeFor`, both constants bound from code). It re-exports
  `IMAGE_ANALYSIS_PROMPT_VERSION` so the worker binds the predicate from one
  import.
- **`image-analysis-client.ts`** — `analyzeImage(...)`, pure: no row is read or
  written, no page context enters the prompt, nothing of the reply or the bytes
  is logged (D14). One chat completion through `chatCompletion()` (the
  `openai-compatible-client.ts` sibling of `chat()` that also answers
  `finish_reason` and `usage`; `chat()` is now a one-line wrapper over it) with
  `temperature: 0`, `max_tokens` = the ceiling, no `tools`, no
  `response_format`, the image as a `data:` URL. It validates the first JSON
  object of the reply against `imageAnalysisPayloadSchema(T)` from
  `@compendiq/contracts` and answers one of D8's six classes on failure —
  `malformed`, `refused` (matched against `REFUSAL_PATTERNS`, which live HERE
  and not in `sanitize-llm-input.ts`, ADR-027 erratum; on the bare reply when
  no JSON parsed, else on the parsed `description` BEFORE the substantive
  floor, so a polite wrapped refusal cannot pass as a description — never on
  `visibleText`, which transcribes the image, and only when nothing outside
  the description observed the image either, so a description OF a refusal
  or error screenshot with the transcription or the `structured` block beside
  it stays an analysis), `empty` (below the floor),
  `truncated` (with the ceiling), `rejected` (exactly 400/413/415/422, with
  the status) and `unavailable` (408, 429, 5xx and non-HTTP failures keep the
  batch running; every other 4xx is the provider-level default arm,
  `providerLevel: true`).
  `encodeImageAnalysisError` spells the row's `error` column
  (`truncated:8192`, `rejected:413`, `unavailable:405`). It refuses to post
  bytes at a provider whose `base_url` differs from the identity it was handed.
  `IMAGE_ANALYSIS_PROMPT_VERSION` is defined here, beside the prompt it versions.

`vision-probe.ts` / `model-capabilities.ts` gained an optional `timeoutMs`
(`refreshVisionCapability(providerId, model, { timeoutMs })`): the assignment PUT
runs the known-content probe synchronously inside an admin request and bounds it
at `vision-probe.ts`'s own `VISION_PROBE_TIMEOUT_MS`; the chat path's
fire-and-forget refresh is unchanged. `core/services/admin-settings-service.ts`
gained `getImageAnalysisMaxOutputTokens()` (`image_analysis_max_output_tokens`,
default 8192, range [4096, 16384], strict-shape read — an unparseable or
out-of-range row is the DEFAULT, never clamped — 60 s TTL, invalidated by the
admin PUT's key table), the ceiling the worker reads once per batch and the
client sizes the payload schema from.

Two admin surfaces, all `requireAdmin`. `routes/llm/llm-usecases.ts` owns the
CONFIGURATION: the pre-write probe branch in `PUT /admin/llm-usecases` (four
422 reasons — `no_provider`, `no_model`, `text_only`, `unconfirmed` — each
leaving the previous row AND the retained identity untouched; `true` pins the
resolved model, commits, then retains the identity and answers
`{ ok, reanalyzeRows }`), `GET /admin/llm-usecases/image_analysis/capability`
(`ImageAnalysisCapabilityDetailSchema`: the chat detail plus `identity`,
`identityDrift` — resolved hash ≠ retained hash, the state a provider
`base_url` edit produces — and, on the re-check only, `reanalyzeRows`),
`POST …/image_analysis/recheck` (D7's second writer: a `true` verdict on a
drifted identity adopts it; `false`/`null` touch nothing) and
`GET …/image_analysis/reanalysis-scope?providerId&model` (the D7 scope preview:
resolves by the PUT's rule, hashes, counts — no probe, no write, no call; 422
with the PUT's two resolution reasons, never the probe's). The new
**`routes/llm/llm-page-image-analyses.ts`** owns the D14 diagnostic:
`GET /admin/pages/:id/image-analyses[?payload=1]` — page visibility through
`visiblePagesPredicate` BEFORE any row is read (404 either way, so a shared
`content_hash` grants nothing), rows without `payload` unless asked, `error` as
the D8 class, and `valid` as D5's predicate evaluated against the retained
identity and the running constants.

**`routes/llm/llm-image-analysis.ts`** (#1618 stage 1) is the operator's
processing surface, `requireAdmin` + the admin rate limit, and it adds no SQL
of its own (`llm-image-index.ts`, which it was mounted beside, went with the
retired leg in stage 2) — it is four HTTP routes over
reads and actions #1616 shipped without one. `GET /admin/embedding/image-analysis`
(`ImageAnalysisStatusSchema`) composes `readImageAnalysisCorpusCounts()`, the
retained identity, `resolveImageAnalysisIdentity()`, `readImageAnalysisLastRun()`
and the worker lock into four facts none of which may be inferred from another:
assignment, retained identity, whether those agree
(`identityMatchesAssignment`, D13's third gate — `null` only when nothing is
assigned, because an unassigned instance is PAUSED, not mismatched), and the
last batch. `POST …/process`, `…/retry-failed` and `…/reanalyze-all` each kick
`runImageAnalysisBatch()` **detached** and report `started` / `alreadyRunning`
read from the lock BEFORE the kick: a batch is bounded by
`image_analysis_batch_size` (seeded 50) at up to 120 s per image, so awaiting it
would hold the request past every proxy timeout in the path. The two bulk
actions' row counts ARE awaited — one bounded statement each, and the count is
what the toast quotes. `reanalyzeAllImages()` owns the one-active-run rule it
shares with text Re-embed all and the #1116 shadow backfill and throws the 409;
the route does not restate it.

Migration `115_page_image_analyses.sql` (the ADR's SQL verbatim): the table,
the two indexes, the use-case CHECK re-added with `image_analysis`, the NULL
assignment row and the `image_analysis_max_output_tokens = '8192'` seed. The
worker-side columns (`pages.image_analysis_dirty` / `_revision`,
`page_embeddings.chunk_tsv`) are migration 116, #1616.

## Attachment bytes: one reader in `core`, the writers in `confluence` (#1115)

`core/services/attachment-store.ts` holds the path resolution and the READ half
of what used to be `domains/confluence/services/attachment-handler.ts`:
`safeAttachmentPath` and its traversal guards, `readAttachment`,
`attachmentCacheDir` / `listCachedAttachments` / `readCachedAttachmentFile`,
`getMimeType`, plus one new `resolveAttachmentBytes`. Everything that talks to
Confluence or writes to disk — `cacheAttachment`, the draw.io and cross-page
image sync, `writeAttachmentCache`, the relocate writers — stayed in the
confluence domain, which re-exports the moved names so its six importers did not
change.

**#1349 moved the DELETERS into `core` too, and the split runs by CALLER, not
by verb.** `attachment-store.ts` now also exports `attachmentsRootNow`,
`removeCachedAttachmentDirectory` / `removeCachedAttachmentFile` and
`ATTACHMENT_ROOT_RESERVED_DIRNAMES` (`local/`, `page-icons/`, and
`client-models/` for #1418 operator-supplied ONNX/Hunspell on the attachments
volume). `GET /api/models/client-assets` (`routes/llm/llm-client-assets.ts`,
authenticated `llm:query`) streams those files; there is no upload. Reserved
dirnames sit beside `local-attachment-service.ts`'s
`removeLocalAttachmentDirectory` / `removeLocalAttachmentFileForSweep` and
`page-icon-store.ts`'s `discardPageIconForDeletedPage`, because
`core/services/data-retention-service.ts` is one of the callers and `core` may
not import a domain — the sentence above is therefore no longer true of
*writes* in general: the sanctioned, path-validated removals for both stores
live in `core`, and so does `core/services/standalone-attachment-cleanup.ts`,
which is the event-driven half (a standalone hard delete or purge drops
`local/<pk>/` and `page-icons/<pk>/` unconditionally, and the shared-keyspace
`<pk>/` only when no page claims that `confluence_id` and the directory has
aged past a 5-minute grace, consulting no keep-set). What stayed in
`domains/confluence` is the *sweep*: `attachment-sweep-service.ts` needs
`getExpectedAttachmentFilenames` for the storage-format half of its global
keep-set — both `pages.body_storage` and, since #1525, the unpublished
`pages.draft_body_storage` — which is a Confluence-format parser, so composing
it in the domain is the only legal direction.
`routes/confluence/attachments-sweep.ts` is the
operator surface (`requireAdmin`, dry-run first); the card is Settings →
Knowledge → Spaces & Sync. Its rules are stated once in that module's header,
with the operator view in `docs/ADMIN-GUIDE.md` and the stores in
[`06-data-model.md`](./06-data-model.md).

**Why the split runs there.** `llm` may import `core` and nothing else, and
Phase 2's image-embedding worker (`domains/llm`) needs attachment bytes off
disk. Copying the resolver into `llm` would have produced a second
implementation of the traversal guard; hoisting it keeps one. The direction is
also the only legal one: `core → confluence` is forbidden, `confluence → core`
is what the domain already does.

**`resolveAttachmentBytes` is a SYSTEM read — no ACL, and that is a boundary,
not an omission.** It resolves either store from a page's identity and answers
bytes plus the sniffed format. Which store is the CALLER's decision and follows
the URL prefix in `body_html` — `/api/attachments/` is the Confluence cache,
`/api/local-attachments/` the local store, and both really occur there, because
`relocateToLocal` moves the bytes into the local store and persists the
rewritten body. Inside the Confluence cache the directory key is
`pages.source === 'confluence' && confluence_id ? confluence_id : String(id)`,
the same rule `parentKeyFor` and the paste/import writer use, which is why
`pageSource` is a required input rather than something inferred from a null
`confluence_id`. It exists for the embedding worker, which runs outside
any request, and for the answer path *after* retrieval has applied the
visibility predicate. Routes must keep using the gated readers —
`getLocalAttachment` (which calls `assertLocalPageAccess`) or `readAttachment`
behind `routes/confluence/attachments.ts`'s own page-access check. A test walks
`src/routes` and fails if any file there so much as names the function, so a
route added later inherits the rule rather than the bypass.

## Background workers

Content workers live inside `domains/*/services/`; the cross-cutting backup
worker lives in `core/services/backup-worker.ts`. All are started from
`backend/src/index.ts`. See [`08-flow-sync.md`](./08-flow-sync.md) and
[`09-flow-rag-chat.md`](./09-flow-rag-chat.md) for the content-worker runtime
behaviour, and the backup ownership map below for backup execution.

## Backup ownership (#1420)

Backup crosses PostgreSQL, Redis, the attachment filesystem, and public S3, so
its implementation belongs to `core/services` rather than to a content
domain. The foundation routes and standalone script only compose those
owners:

```mermaid
flowchart LR
    classDef core fill:#eef6ff,stroke:#4a90e2
    classDef route fill:#fae8e8,stroke:#c0392b
    classDef cli fill:#f5f5f5,stroke:#999,stroke-dasharray: 4 4

    rAdmin["routes/foundation/admin-backup.ts<br/>admin settings, ticket creation, enqueue"]:::route
    rDownload["routes/foundation/backup-download.ts<br/>public capability redemption"]:::route
    cTicket["core/services/backup-export-ticket.ts<br/>Redis TTL + atomic consume"]:::core
    cWorker["core/services/backup-worker.ts<br/>due check + forced run"]:::core
    cBackup["core/services/backup-service.ts<br/>lock, pg_dump stream, run history"]:::core
    cS3["core/services/backup-s3.ts<br/>public-only request transport"]:::core
    cArchive["core/services/backup-stream.ts<br/>+ backup-manifest.ts"]:::core
    cRestore["core/services/backup-restore.ts<br/>stage, validate, commit, rollback"]:::core
    cDb["core/db/postgres.ts<br/>pool + shipped migrations"]:::core
    cli["scripts/restore-backup.ts<br/>standalone process"]:::cli

    rAdmin --> cTicket
    rAdmin --> cBackup
    rDownload --> cTicket
    rDownload --> cBackup
    cWorker --> cBackup
    cBackup --> cS3
    cBackup --> cArchive
    cli --> cRestore
    cRestore --> cArchive
    cRestore --> cDb
```

`admin-backup.ts` remains authenticated and admin-gated. The separately
registered `backup-download.ts` route intentionally has no authentication
hook: it accepts only a syntactically valid 256-bit ticket and asks
`backup-export-ticket.ts` to consume it once. `backup-worker.ts` owns schedule
polling/forced execution, while `backup-service.ts` owns the cluster lock,
`pg_dump` lifecycle, encrypted stream creation, S3 run history, and S3
handoff.

Restore has no Fastify route. `scripts/restore-backup.ts` runs outside the
server, and `backup-restore.ts` exclusively owns its on-disk stage/validation
and commit/rollback phases. It reuses the archive implementation and uses
`core/db/postgres.ts` twice from the same standalone process: before staging
(dry-run included) it reads the target's newest `_migrations` row to refuse an
archive older than the target, and any read error refuses the restore (#1711);
after `pg_restore` succeeds it runs the shipped migrations and reconciles
interrupted backup runs.

## Article AI policy in workers (SPEC-WORK-001)

`pages.ai_policy` (`all` | `local_only` | `none`, migration 135) is the single
authority; every background worker that would send an article's content to a
model admits the page first, against the **concrete provider it is about to
call** — never through the use-case resolver when dispatch holds a different
provider.

```mermaid
flowchart LR
    subgraph admission["domains/llm/services/ai-policy-admission.ts"]
        A["admitPageForProvider(pageId, usecase, providerId, model)"]
        D["decideAiPolicyAdmission(policy, provider locality)"]
        A --> D
    end
    E[embedding-service: embedPage + shadow dual-write] --> A
    S[summary-worker: summarizePage] --> A
    Q[quality-worker: analyzePageQuality] --> A
    I[image-analysis-worker: analyze step] --> A
    M[shadow-migration-service: backfill] --> A
    D -- admit --> Call[provider call]
    D -- policy_none / provider_not_local --> B["status = 'policy_blocked'
    ai_policy_block_reason = reason
    no call, no attempt, no error"]
    subgraph policy["core/services/ai-policy-service.ts"]
        W[updatePageAiPolicies] --> P["purgeDerivedAiState (→ none):
        vectors, averages, summary, quality, image payloads"]
        W --> R["requeueDerivedAiState (relax / all→local_only):
        clear block, re-pend, raise dirty flags"]
    end
    Sync[confluence sync-service upsert landing on none] --> PP[purgeDerivedAiStateForPages] --> P
```

Rules the diagram encodes:

- **Blocked is a third outcome.** A policy-blocked page is counted neither as
  `processed` nor as an error; the `{processed, errors}` batch results are
  unchanged and the block is visible through the status columns
  (`*_status = 'policy_blocked'`, `ai_policy_block_reason`) and the status
  endpoints' `policyBlockedPages` / `policyBlocked` counts.
- **`policy_none` is lifted only by a policy write.** `provider_not_local` is
  re-checked every pass (`RECHECKABLE_BLOCK_SQL`): declaring the provider local
  at its current configuration revision is enough, no policy write needed.
  Admission clears a stale reason on success.
- **Unknown locality never authorizes `local_only`** — an unknown provider id,
  a provider table without locality columns, or a declaration against an older
  configuration revision all read as external or as unprovable; neither admits.
- **ONE decoder, `decodeProviderMetadata`**, answers every consumer of a
  provider's effective locality (admission, the admitted binding, the DTO's
  `localConfirmed`, `getProviderLocality`, the sub-page walk and the shadow
  straggler count), with three rules:
  1. **Revisions are non-negative SAFE integers** (`asRevision`): a number
     must satisfy `Number.isSafeInteger` (so `NaN`, `±Infinity`, negatives,
     fractions and 2^53+ are refused); a PG bigint string is compared
     textually against `Number.MAX_SAFE_INTEGER` before conversion, so
     `'9007199254740993'` or a 400-digit string is unprovable rather than
     rounded (or `Infinity`) into a false equality with the current revision.
  2. **`undefined` ≠ `null`.** A declaration column that was not selected is
     unprovable (`null` result → `policy_unavailable`); SQL NULL is a value.
     An external row with NULL declaration columns is a legitimate undeclared
     provider, and a `local` row whose declarer was deleted (`ON DELETE SET
     NULL`) decodes as effective `external` — no longer accountable — not as
     corrupt. A `local` row with NULL `locality_declared_at` or
     `locality_config_revision` violates the schema invariant and is unprovable.
  3. **Dates must be real**: a `Date` with NaN time or an unparseable string
     is unprovable, never silently treated as undeclared.
- **`none` purges in the policy write's transaction** under the same per-page
  advisory lock the shared admission read takes, so a worker mid-batch cannot
  commit a derived row after the policy flipped. The body, attachments, versions
  and FTS stay.
- **Ingestion** (`sync-service.ts`, `notion-import-service.ts`) can only
  tighten through labels (`TIGHTEN_ONLY_POLICY_SQL`); a page that lands on
  `none` through a label is purged through `purgeDerivedAiStateForPages`.
- **Shadow re-embed**: the dual-write and backfill admit against the
  candidate model separately from the live one; the swap refuses while
  policy-blocked stragglers remain (`docs/runbooks/shadow-reembed.md`).
- **An unreadable policy row is a block, not an admit.** `admitPageForProvider`
  validates `ai_policy` / `ai_policy_revision` as read; a value outside the
  enum or a non-numeric revision emits an early `blocked` event with reason
  `policy_unavailable` and refuses. Likewise `llm-provider-service`'s
  `rowToDto` never fabricates a locality: a provider row whose locality
  metadata does not decode throws `ProviderMetadataUnreadableError` (503)
  rather than answering `localConfirmed: false` with a made-up revision.

### Policy refusals on the page write routes (#280)

`routes/knowledge/page-ai-policy.ts` exports `sendAiPolicyRefusal`, the one
serializer for every refusal body in `AiPolicyRefusalBody`. Three rules the
routes in `pages-crud.ts` and `pages-tags.ts` follow:

- **One label-conflict error for every writer.** `planLabelPolicyChange`
  throws `AiPolicyLabelConflictError` — a `PageWriteError` (422,
  `ai_policy_label_conflict`) carrying the frozen `{ error, policies }` body.
  Page create, page update, `PUT /pages/:id/labels`, the bulk taggers and the
  auto-tagger all go through the same planner, so a label set naming two
  policies is refused identically wherever it is written. `isAiPolicyRefusal`
  is the predicate the page routes use to route both refusal classes to the
  serializer.
- **`aiPolicy` ⇄ `expectedRevision` pairing is the ROUTE's 422.**
  `UpdatePageSchema` accepts either field alone (shape-valid); `PUT /pages/:id`
  answers 422 `ai_policy_revision_required` with `missing` naming the absent
  half, using the contracts predicate `isAiPolicyUpdatePaired`. The global
  schema 400 would hide a policy contract behind a shape error.
- **Settlement after a Confluence publish.** A Confluence update's remote
  effect is irreversible, so once the upstream write has been acknowledged the
  route always commits the content row and the write-intent completion. If
  the local authority reload then finds the caller no longer authorized
  (403/404) or the explicit policy apply refuses (`AiPolicyRefusalError`, or a
  concealed `page_not_found` 404), the content stays published, the single
  post-commit block (collab invalidate, cache, audit with `aiPolicyRefused`
  / `settledAfterPublish`, `page.updated` webhook) still runs once, and the
  response is the refusal status with `published: true` so the client knows
  the content landed while the policy did not. A 409 stale lifecycle/content
  conflict still throws before commit — the ledger must see it. A concealed
  404 reveals neither title nor version.
