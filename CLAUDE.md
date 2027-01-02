# CLAUDE.md

Guidance for Claude Code working in this repo. Codex and other AI tools also read this file via their fallback-filename config — keep it tool-agnostic.

## Project

**Compendiq** — AI knowledge-base app over Confluence Data Center, multi-LLM (Ollama, OpenAI-compatible). Confluence is **per-user optional**: with `user_settings.confluence_enabled` off the app runs standalone — every feature works against the local corpus and nothing syncs (#1623; see *Confluence Integration Toggle*). Monorepo: `backend/` (Fastify 5 + Postgres + Redis), `frontend/` (React 19 + Vite), `packages/contracts/` (shared Zod schemas).

Getting Started Guide keeps a mounted Pages search intact (#2227). Replay
can record completion without retiring the guide. Keep guide work scoped to
the originating login; see `docs/architecture/04-frontend-structure.md`.

Getting Started visibility (#2228) shares one committed settings snapshot
with its optional `guideStamp`. First completion records progress but hides
only without a stored `dismissed` key and, if tagged, with an exact base
(#2231). Even pre-stamp `false` is an explicit open. Stop admission and
finish pending page-write recovery on the current release. Drain and fence
all old backends, including the last recovery process and stamp-aware
pre-fix servers, **before starting the upgrade or migration 171**. Only
fixed writers may serve even legacy clients. Unaware rollback is unsafe;
pre-fix writers can still hide a reopened guide. Recovery (#2237) needs
one ordered producer, a live account-bound GET and an explicit choice.
Lock the active user before existing settings, never insert for recovery,
keep the last recovery marker private and confirm only after COMMIT. Retry
the same attempt; only proven stale, never displaced, permits replacement.
Fence even stamp-aware old writers. Separately retire untagged producers
and drain or fence their traffic before opt-in. See `docs/API.md`.

Trash distinguishes a failed read from a successful empty list. A failed
refresh retains cached results with a stale warning; retry keeps its control
mounted and focusable until the request settles, then rehomes orphaned focus.
Ordinary Restore is bodyless. Only the CURRENT `restore_space_missing`409
with `canChooseTarget === true` permits an explicit local-space/`__local__`
choice; false/missing/nonboolean means show the current refusal without a
picker. Trash `spaceKey`/`spaceMissing`, messages and previous refusal keys
are not authority. Rehome only the missing root key within its exact trash
batch; a different missing batch key fails closed. Never auto-retry or repair
already-live orphans; preserve the existing owner/source/ancestor guards.

Trending and content-quality analytics remain admin-only across the corpus.
Both exclude trashed pages in SQL; restoration makes the same historical
activity eligible again. See `docs/claude/pages-and-confluence.md`.

CE analytics PDFs use first-seen own column names across all rows. Preserve
homogeneous report layout, the original-row integrity hash and EE overlay.
Keep WinAnsi reports on Helvetica; analytics Noto bytes are fetched from the
frontend only on demand. A required font failure rejects before download.

Local space settings distinguish unresolved and failed list reads from an
authoritative missing key. A failed refetch retains the cached form and its
unsaved edits; keep form seeding once per space key, not per query result.

Scheduled version jumps, scheduled version-unchanged overwrites and bulk
Re-sync use the same history snapshot helper before overwriting local edits
(#2037, #1918, #2091). Store the edit in the
Local namespace under the page row lock in the caller's transaction. If a
snapshot is preserved, use `GREATEST(version + 1, incoming)` for the live
revision. Refuse collisions with different history and preserve baseline-linked
placeholders. A version jump whose title and body already match upstream
saves history on a best-effort basis. A refused version-unchanged overwrite
rolls back only its savepoint, holds the page, still commits the observation
and AI policy, runs restriction sync and then fails the page; log only the
fixed reason and SQLSTATE, never the database error.

A collaborative join that never synced is not a read-only draft (#1895):
until the first sync the editor shows one message per close reason (4403
`forbidden` and unknown reasons fail closed; `rate_limited` retries only after
the server's upgrade window), no draft banner or Download draft, and Save stays
blocked; after it every 4403 keeps the read-only draft, except that a
`rate_limited` one of a document with a pinned epoch also offers a manual
**Rejoin** after the upgrade window (#2036): editing returns only with a fresh
`writable_admission`, a `sync` of the attempt, the server's own SyncStep1 and a
proof that the server's whole state includes the draft, otherwise the draft
stays read-only. The gateway buffers
pre-live frames in order and never refuses them with 4403. `commit_unknown`
(the control, or close `1001 commit_unknown`) is a read-only reason of its
own: the page's own collaborative Save failed after dispatch, so the draft is
kept, nothing reconnects, and `writable_admission` is written only inside the
fenced final step of the join (#2035).

A dispatched collaborative Save carries a lease on the database clock
(#2132, migration 162): the owner sets `remote_effect_lease_expires_at`
(`clock_timestamp()` + 30 s) with the dispatch and later phase starts and
renews it every 5 s; it never refuses its own phases. A write-authority
decision that reads an expired lease does not refuse on the time alone: in
its own bounded transaction it locks and checks its own runtime row, then the
page lifecycle, then the intent row, and records
`remote_effect_lease_lost_at` only if the intent is still pending,
dispatched, without receipt and unrenewed; then it reads again and acts on
what won (a receipt, settlement or renewal grants, without a cue). Only a
committed loss establishes the lease-based `unknown`; it is final (trigger)
and keeps the Save `unknown` while pending, also after its receipt. The lease
and its loss remove write authority only: reconciliation, fencing,
quiescence, admission release and no-start cancellation never read them;
NULL (older process) reads as before. `inTransaction` and
`inBoundedTransaction` pin READ COMMITTED (`inBoundedTransaction` also sets
`idle_in_transaction_session_timeout` to its deadline); a transaction a
caller opens on its own client keeps the database default. A tab whose own
Save answers 200 after it was demoted keeps its read-only draft
(`readOnlyReasonOf`). A collaborative Save or editor PUT recovered as applied
deletes the page's `page_collaborative_docs` row in the publishing
transaction (lifecycle, then collab-init) and starts `hintCollabDocRetired`
after COMMIT without awaiting it (#2127); `not_applied` and the Save route
keep the lineage.

Source-of-truth docs:
- ADRs → `@docs/ARCHITECTURE-DECISIONS.md`
- Diagrams → `@docs/architecture/` (Mermaid; see its `README.md` for the code-area → diagram map)
- Enterprise design → `@docs/ENTERPRISE-ARCHITECTURE.md`

The graph landing picker distinguishes search failures from successful empty
results and retries the current query. Cached results may remain visible after
a refetch failure only for their own query key; the two-character threshold,
large-graph gate, and full-graph escape remain independent.

The single-article PDF response owns its download name (#1963). Both the
toolbar and inspector consume its UTF-8 `Content-Disposition`; missing or
malformed names use the legacy title fallback. See `docs/API.md`.

## Read these when relevant

- `docs/claude/ui-ux.md`: REQUIRED before any frontend or styling change.
- `docs/claude/testing-and-retrieval-eval.md`: REQUIRED before changing tests, the eval or shadow compare.
- `docs/claude/llm-and-rag.md`: REQUIRED before changing providers, retrieval or image analysis.
- `docs/claude/pages-and-confluence.md`: REQUIRED before changing trash, visibility, connections, search or the Confluence toggle.
- `docs/claude/content-pipeline.md`: REQUIRED before changing conversion, import, attachments, article PDF export, or the MCP docs sidecar/client.
  Successful relocation in either direction severs the Notion import binding;
  exact rollback retains its original value in operation-owned preparation.
- `docs/claude/enterprise-and-baselines.md`: REQUIRED before changing EE hooks, baselines or page writers.

The vendored image eval corpus (`eval/corpus-de-images/`, #2057) is canonical:
pinned rebuilds compare page text and Commons `sha1` exactly and byte-different
images by decoded pixels, accept upstream drift only as exact reviewed pairs in
`tools/eval-corpus-images/accepted-drift.json`, and never rewrite the corpus —
a failed run leaves its output in staging, and re-running cannot accept drift.
See `docs/claude/testing-and-retrieval-eval.md` and the tool README.

Article PDF exports share one printed-code-row budget across authorized batch
members. Reserve source rows before font selection and wrapped continuations
before storing them; never return a partial download (#1962).

## Mandatory Rules

1. **Tests required** for every change. Vitest everywhere; frontend uses jsdom + `@testing-library/react`. Backend DB tests hit real Postgres (port 5433 via `test-db-helper.ts`) — never mock the DB. PR Check runs backend tests without coverage (frontend is its own job); the aggregate floors in `backend/vitest.config.ts` are for local `npm run test:coverage`. Never use `--no-verify`.
   Installer and uninstaller paths (`--dir` / `INSTALL_DIR`) are anchored to
   the invocation directory before any `cd`; validation, Compose, writes and
   removal must use that same target, including symlink/`..` traversal (use
   physical `cd` without dereferencing the removal operand). Exercise actual
   scripts with removal intercepted (`scripts/install-path.test.sh`).
2. **Branch model.** Branch from `dev` as `feature/<desc>`. PRs target `dev`. Only `dev → main` may target `main`. If a PR accidentally targets `main`, retarget before merging.
3. **No secrets in commits.** No `.env`, PATs, API keys, JWT secrets, license keys.
4. **Ask when ambiguous** — don't guess at intent.
5. **Follow the ADRs.** Don't deviate without discussion.
6. **Diagrams are source-of-truth.** When a code change affects system structure (compose, domains, ESLint boundaries, table/FK migrations, auth/sync/RAG/license flows, content pipeline), update the matching `docs/architecture/*.md` in the same PR. If unsure which diagram applies, flag it in the PR description.
7. **Documentation research via Ref MCP.** When researching external library documentation, APIs, framework behavior, or technical specifications, use the `ref` MCP tools (`ref_search_documentation`, `ref_read_url`) whenever the tool is available.

Embedding publication must carry the `content_revision` of the exact page
snapshot supplied to the embedder and check it under a page-row lock before
replacing chunks, or before deleting them when a page settles with nothing to
embed. `content_revision` moves on any protected column, so a moved
revision only rejects the result when the embedded title or `body_html` differs
from the locked row; a stale result rolls back without clearing the new page's
dirty flag. Keep the separate image-analysis revision and schema-epoch fences.

A transaction that can reach `purgeDerivedAiState` takes `page_embeddings` as
its first lock, before the runtime row, every advisory lock and every read
(#1981, #2153): the direct policy write to `none` takes `page_embeddings,
pages` ROW EXCLUSIVE, every other owner opts in with `mayPurgeDerivedAiState`
(or `lockDerivedAiPurgeGuard` after its own BEGIN) for ACCESS SHARE. Saves and
policy writes that cannot purge take no lock on `page_embeddings`.

Notion imports carry the new placeholder's revisions **after** publishing its
admitted AI policy, read in the same transaction (#2181). A later edit must
still fence completion and cleanup; never refresh those revisions to make a
stale import succeed.

Confluence creation, sync and relocation must agree on who owns a provider
ID before publishing it locally (#2180). Pin the opaque Confluence ID before
discovering the child; take the parent and child's lifecycle locks in numeric
order before locking creation journals, AI policy or the child row. The pin
does not establish a receipt, grant authority, or replace a parent check.
Local publication must not repeat a remote create.
A scheduled walk that finally refuses a restrictive label on the same live
binding during closed rollout commits ordinary deferred evidence, not the
refused content. Only binding loss may reopen a consumed observation.
If restrictive preflight cannot confirm the binding, or a publication pin,
child/parent plan or observation savepoint fails for a known restriction,
stop the walk before listing reconciliation. Do not infer binding loss or
retry the GET. Parent `NOWAIT` contention is a deferral, not an unknown.
If either policy-setter check denies a revival, roll back the attempted
revival; preserve the fetched evidence on content visits, or keep the
listing candidate hidden and continue with the others.

Embedding progress streams do not own the global dirty scan (#2020): once
started, or once Retry has reset failed rows, finish it even if the observer
disconnects. Force-tree stops between discovery calls and pages. Closing a
live bulk progress GET requests cancellation; a server-ended stream does not.
A Redis subscriber gap ends that observer with a stream error, even during
history replay. A new GET can replay the stored progress; the job continues.
Both embedding streams write through one terminal gate (#2039): a back-off of
`processDirtyPages` (`backoff: lock_unavailable | reembed_all | other_lease`)
ends with one `error` event carrying `alreadyProcessing: true` and a fixed
message that names no user or holder; nothing is written after a terminal event.
The guarantee covers an SSE response whose observer stays connected (not the
409 pre-check, the `reset: 0` JSON answer or a disconnected observer), and a
terminal event counts only once its write returned.

The `body_text` backfill (#1965, `core/services/body-text-backfill.ts`) keeps
the pre-#1940 `he.decode(textContent)` derivation frozen in
`body-text-backfill-parser.ts`; never update it to the current converter, or
affected rows stop matching. A page's stored texts (published, draft, history)
are only ever rewritten together in one transaction under the page-writer
admission and row locks, or not at all; never repair one copy alone. Every
parse runs in the job's parser child process (#2117): its own command line
sets its heap (256 MiB old space) and its environment is `NODE_ENV` only, so
no V8 flag, `NODE_OPTIONS` or secret of the backend reaches it; 240 s per
request, canary handshake. It announces `ready` only once both parent-watchdog
threads run. Each thread kills the process when the backend is gone or the
other thread ends, without the main thread, which a synchronous parse
occupies; the main thread ends the process (exit code 3) when a thread cannot
start or it sees one end. Never reduce the watchdog to one thread or to
listeners on the main thread. Keep it a `spawn` with an explicit environment,
never `fork` or an inherited one. Columns above 32 MiB are never loaded; a
column above 4 MiB is streamed to the parser in slices inside one
`REPEATABLE READ READ ONLY` transaction, never held in the backend and never
read by separate transactions. That transfer belongs to its 30 s deadline and
to the parser's life: when either ends it is abandoned and its connection
closed at once, never awaited. Corrected texts are taken from the parser
only after the D12 limits admitted their announced sizes, and a parser
request is published as a whole or not at all. History texts are bound as
plain parameters, never as an array. The backend may run with
`--max-old-space-size`; a pass is claimed only with 224 MiB of free V8 heap
(`parent_heap_limit`, nothing claimed). What a pass leaves unrepaired is
stored for administrators (#2115, migration 168): outcome rows and the list
coverage row are written only inside the job's fenced transactions, and every
state write of the job updates the coverage row (a state write by anything
else reads as `unknown`, and its rows as not current). A failed attempt
records itself in a transaction of its own after it has ended, under its own
advisory lock; only the status read reads the record, which never decides or
describes the state or the lease. Records are kept per attempt (the ten
latest), ordered by the failure time the failing process reported, stored as
given; nothing orders a record against the state.
Migration 170 adds open claims with a dedicated session-lock witness.
Only the state grants authority. Revalidate missing locks against still-open
ids in a fresh snapshot; keep markers through failure until recording commits.
See `docs/architecture/11-content-pipeline.md` for expiry and pooling.
`done` permits listed exceptions: clear pending `tooLarge`, not the pass
count or daily recheck. Never bypass baseline or freeze protection.
`frozen_page_text` proves a frozen published or draft match, not a link.
Reassess after thaw; only `baseline_snapshot` proves a linked witness.
No repair override writes text (#2116): use an ordinary write or the
retention sweep, after which the next pass decides again, and the two D12
limits stay constants. A copy named in an outcome's basis is any PostgreSQL
`uuid` as `id::text` prints it, not only an RFC 4122 pattern. A requested pass (`POST
/api/admin/body-text-backfill/pass`) is claimed by the backend that receives
the request and nothing is enqueued; its answer says what became of that
request's own claim and never who holds the lease. The panel sends that POST
once, after a session check and outside `apiFetch`, whose 401 handler would
send it again. The route answers a refusal with the status
`bodyTextBackfillPassRefusedStatus` (contracts) gives it, and the panel reads
a refusal only under that status.

Backup archive members are connected with callback `pipeline`, never `.pipe()`
(#1709): a source error must reach the archive, not crash the process. Compose
the `pg_dump` chain synchronously after spawning it (a spawn failure arrives on
`process.nextTick`), and destroy open member chains when the encrypted stream closes.
The download route waits for the dump start signal before installing attachment headers; public dump errors never include stderr.

An S3 backup run is recorded `success` and `backup_last_run_at` is set as soon as
the upload completes (#1710); retention prune runs afterwards, outside the lock,
and its failure becomes `backup_runs.warning`, never a `failed` run. Keep every
post-success step non-throwing, and the run's `status`/`error` untouched.

`PUT /api/admin/smtp` persists first and applies second (#1761): parse, strip the
masked password, build the entries (including `encryptPat`), run the single
upsert, and only then call `updateSmtpConfig`. A failed save must leave the
live transport and the rows unchanged; keep any new step after the upsert.
After a save that wrote rows it awaits `reloadSmtpConfigFromDb('writer')` (if that
returns `false`, it applies the body again), audits, then fires
`publish('smtp:config:changed', {})` without awaiting it (#1757); every replica
re-reads the rows on that signal. Never put a setting on the bus. On every load an absent `smtp_secure` row uses `SMTP_SECURE`; a present row is true only for the stored string `true` (#2011).

Confluence retries transport failures only for GET and HEAD. Check undici and OS error codes through causes and aggregate connection attempts (#1916).

On Confluence version jumps, evict cache entries for every incoming image reference, including formats fetched on demand (#1915). Keep the eager download and sweep extension filters scoped to their existing pipelines.

## Build

```bash
npm install                         # root only — workspaces share one lockfile
npm run dev                         # backend + frontend
npm run build | lint | typecheck    # all workspaces
npm test                            # all suites
npm test -w backend                 # one workspace
cd backend && npx vitest run <file> # single file
npx playwright test                 # local E2E against an already-running stack; CI recipe below
docker compose -f docker/docker-compose.yml up -d   # pull GHCR; needs POSTGRES_PASSWORD + REDIS_PASSWORD in docker/.env
```

Independent backend test runs can set `TEST_DATABASE_NAMESPACE` and use
`--maxWorkers=1 --no-file-parallelism` for one namespaced worker database.
The default database names, Redis slots and pub/sub prefixes are unchanged;
serialize runs sharing Redis. See `docs/claude/testing-and-retrieval-eval.md`
for the namespace grammar and active-worker CREATE guard.

## Architecture

Domain-based backend with ESLint-enforced import boundaries (`eslint-plugin-boundaries`):

- `core` → no domain or route imports
- `confluence` → `core` + `llm` (sync embeddings)
- `llm` → `core` only
- `knowledge` → `core` + `llm` + `confluence`
- `routes/foundation` → `core` + `llm` + `confluence` (provider health/list-models, the LLM queue knobs, the confidence-basis resolver, and the Confluence connection test/sync overview — see #1347 below)
- `routes/confluence` → `core` + `confluence`
- `routes/llm` → `core` + `llm` + `confluence` (sub-page context, `getClientForUser` — this allowance predates #1347 and was already enforced once the rule started firing)
- `routes/knowledge` → `core` + `llm` + `confluence` + `knowledge` (the top-level aggregator — it may import any domain)

**The routes rule was inert until #1347.** `boundaries/elements` patterned each route element as `src/routes/<x>/*` with `mode: 'folder'`, which only classifies a SUBFOLDER of that directory — every route file lives directly in `src/routes/<x>/`, so none of them ever matched an element and `boundaries/dependencies` silently never applied to any route file (a `routes/foundation` file importing `domains/knowledge` passed `npm run lint` clean). Patterns are now bare folder paths (`src/core`, `src/routes/foundation`, …), which `mode: 'folder'` classifies whether the file sits directly in the folder or a subfolder of it. `boundaries/no-unknown-files: error` is on, so a `src/` file with no element mapping now fails lint outright — this is what caught `src/telemetry-register.ts`, added to the `app` element. `backend/src/eslint-boundaries.test.ts` pins both directions (a disallowed import fails, an allowed one and `no-unknown-files` behave as configured) by linting synthetic probe source through ESLint's Node API, so a config regression is a red test rather than a silent no-op. Once the rule actually fired, whole-tree lint reported 7 real violations, all `routes/foundation` reaching into `domains/llm`/`domains/confluence` for the reasons listed above — the allow-list above reflects that widening rather than re-homing those seven call sites (an L-size change to route registration, rejected as out of scope).

Layout: `backend/src/{core,domains/{confluence,llm,knowledge},routes/{foundation,confluence,llm,knowledge}}` + `frontend/src/{features,shared,stores,providers}` + `packages/contracts/`. Detailed structure → `docs/architecture/03-backend-domains.md` and `04-frontend-structure.md`.

Snapshot identity includes `page_versions.source` (#1918). Freeze writes
`local` snapshots. Import and lazy backfill use `confluence`. Version History
reads, restores, and compares with a source and version number. For detail and
restore requests without a source, standalone pages default to `local`.
For Confluence pages, `pages.remote_version` is the last observed or
acknowledged provider number. Publish sends its successor
and keeps the optimistic fence on the monotonic local `pages.version`.
Relocation recovery retains both counters (migration 158). Legacy inserts
with no snapshot source inherit the page's provenance. Keyed upserts use
`(page_id, source, version_number)`.

Version History import fills missing metadata and preserves existing
snapshot titles and bodies (#2038). For the exact `vN` label of the
target's version, restore uses the live title in both modes. Confluence
restore must use that title for dispatch, the durable digest, and
publication. Recheck the stored title and body before dispatch. Publication
and recovery use the live title when completing a body-less placeholder at
the superseded version.

A restore to Confluence recovers the carriers a saved version lost only from
Confluence's own storage of that version (#2146, migration 167), as separate
gates: the snapshot's `page_versions.source_storage_sha256` (written by the
writer that stored the HTML beside that storage; NULL for every older row,
Local rows and Enterprise archive re-inserts), one bounded read through
`readStorageEvidence` with the actor's client, digest equality, and the
matcher's whole-version check (`requireExplainedTarget`). A gate that does not
hold sends the version as saved with a `carrierWarning`; nothing is rebuilt
from the live page, and `unverified` names no kind or count. Every new remote
restore records `pinned-inputs` and inserts its `page_restore_recovery_inputs`
row in the intent's transaction; `restore-carriers` and the evidence columns
only when recovery changed the HTML. Replay derives from the pin; a missing
recovered pin or another `ConfluenceClient.destinationId` refuses before any
provider read, and an intent that records neither name keeps the live-row
path. The destination identity form is frozen. Inputs are pinned, not bytes:
for an intent that records `restore-carriers` the carrier matcher and the
forward conversion are replay-critical, so a change to what either produces
from the same inputs must be a new storage-derivation feature. Read serialised
HTML in `backend/src` only through `innerHtmlOf` / `outerHtmlOf`
(`core/services/html-serialization.ts`, #2221): dropping them changes stored
bytes and needs such a feature. A restore that
decided to stay local reads nothing from Confluence, the lazy history fill
included. See `docs/claude/content-pipeline.md`.

The sidebar's space-home projection detaches the configured homepage from its
actual parent before promoting its children to roots. Keep the original page
IDs for keyboard navigation, and retain the sole-homepage fallback (#1815).

`POST /api/pages` keeps the provider `id` for Confluence creates (#2199).
Only link to the committed `localPageId` after confirming the live binding,
current space grant and page visibility, including for a sync-first child.
An absent or unusable key means success without a link: open the Library,
never retry creation or treat a numeric provider ID as a PK. Standalone
creation still links by `id`.

Standalone creation stores the resolved parent's source-aware `parentKeyFor`
key, not raw request text (#1743). Parent resolution compares identifiers as
text; only the PK arm normalizes padding, never the Confluence content arm.
Reject explicit empty parent text before lookup; omission remains a NULL root.
Parent validation stays ownership-agnostic; `page-subtree.ts` retains its
separate source/owner guards. Existing padded parent rows are not repaired.
See `docs/claude/pages-and-confluence.md`.

Process caches re-read from Postgres on bus events, reconnects, polls or a
writer's own reload go through `createCoalescedReloader`
(`core/services/coalesced-reload.ts`, #1758): one read at a time, one coalesced
follow-up, synchronous `apply`, I/O side effects after the awaited reload.
Never assign such a cache straight from an awaited query again.

## Tech Stack (highlights, not a manifest)

Fastify 5 · pgvector (HNSW; `bge-m3` 1024-dim default, Qwen3-Embedding-4B 2560-dim `halfvec` measured/recommended — #1114) · BullMQ (toggleable via `USE_BULLMQ`) · jose / bcrypt · React 19 · TailwindCSS 4 · Radix · TanStack Query · TipTap v3 · Zustand · `turndown` + `jsdom` for content conversion · `pdf-lib` · `nodemailer`. Full deps in `package.json`.

## Security (Mandatory)

1. **PAT encryption** — Confluence PATs are AES-256-GCM with `PAT_ENCRYPTION_KEY`. Never store plaintext, never expose to frontend.
2. **Zero default secrets** — `NODE_ENV=production` MUST fail to start if `JWT_SECRET` or `PAT_ENCRYPTION_KEY` is default or < 32 chars.
3. **LLM safety** — sanitize user content before sending (prompt-injection guard in `core/utils/sanitize-llm-input.ts`); sanitize output before rendering.
4. **Validation** — Zod schemas from `@compendiq/contracts` on every API boundary. Parameterized SQL only.
   Page PK inputs use `PagePrimaryKeySchema`; legacy numeric-PK/Confluence routes
   use `toPageIdInt4` without changing the raw Confluence arm. Preserve each
   route's missing/denied response and existing ambiguity rules. Never int4-cap
   Confluence resource IDs or `CreatePageSchema.parentId`; see *Page identifier
   boundaries* in `docs/claude/pages-and-confluence.md`.
5. **Auth** — `fastify.authenticate` on every protected route. Public exceptions: `/api/health`, `/api/auth/*`. Access and refresh JWTs share `JWT_SECRET` and issuer, so purpose lives in the signed `typ` header: access `at+jwt`, refresh `rt+jwt`. `verifyToken()` is the only bearer verifier (HTTP, collab socket, logout) and requires `at+jwt`; the refresh decoder requires `rt+jwt` plus `jti` + `family`, with no exception for unmarked tokens (#1683). A new token kind signed with `JWT_SECRET` needs its own `typ` and verifier.
6. **Infra isolation** — Postgres / Redis / Ollama must not bind `0.0.0.0` in production. Use Docker internal networks.
7. **Query-string credentials** — the CE telemetry maintainer owns `REDACTED_SERVER_QUERY_PARAMS` in `backend/src/telemetry.ts` for both editions. When a CE or EE route accepts or redirects with a new credential or OAuth correlation parameter, update the list and the loopback server-span test in `telemetry.integration.test.ts`. Preserve the seven upstream defaults: `redactedQueryParamsServer` replaces them.

The vision probe treats closed inline reasoning with no visible answer as
unconfirmed, not text-only (#2021). Keep the verdict order and request options
in `docs/claude/llm-and-rag.md`.

**Page date filters (#1738).** Lists, search and bulk filters use the shared
contracts `PageDateFilterSchema`; invalid/out-of-profile dates return400 before
filter SQL. Keep raw strings, inclusive bounds and date-only `dateTo` at session
midnight, not end-of-day. Exact formats and compatibility restrictions:
`docs/API.md#page-date-filters`.

**Keyword snippet restoration (#2111).** Keyword snippets restore tag-shaped
text only through the `ts_parse` projection of
`core/services/search-snippet-restoration.ts`; any doubt keeps PostgreSQL's
snippet; marks inside restored text only for positive-term queries; never skip
the projection by searching the raw text. Restoration is optional work: one
statement, in its own short read-only transaction, after rows, facets and
total are in hand. Never add a column to the keyword statement for it and
never put a transaction around the keyword or facet statement. It sends
nothing unless the checked-out client is idle on the server (`readyForQuery`
and `getTransactionStatus() === 'I'`); a client that is not is destroyed,
never rolled back and reused. The statement restores a row only if, in its own
snapshot, the page is live, the caller may read it (its space check mirrors
`getUserAccessibleSpaces` for one key and is pinned to it by a test: change
both together) and `ts_headline` of the body it reads equals the first
headline byte for byte; that is a statement about the headline, not that the
page would be found again. Its limits are transaction-local
(`set_config(…, true)`), taken from the session's effective values and never
raised; never `SET`/`RESET` a pooled session for it. The transaction ends with
`ROLLBACK`, and a connection goes back to the pool only once that is answered.
Indexing is independent (#2183): migration 169 derives `pages.tsv` on
insert and assignment to title, body text or vector. Keep the ordinary
vector and its errors intact; only optional tag lexemes are positionless.
Keep the trigger invoker-only: denied access to optional work or the
helper itself must leave ordinary indexing available, never mask base errors.
Use the same `page_search_vector` for eval. Do not extend this to `chunk_tsv`.

**Invitation password hand-over (#1737, ee#313).** `POST /api/admin/users`
and the Enterprise bulk import send invitations through
`deliverAccountInvitation` (`core/services/invitation-delivery.ts`): one
awaited, never-rejecting decision bounded by `INVITATION_SEND_TIMEOUT_MS`
(15 s, not configurable), sent with `sendEmail(…, { sensitive: true })`, which
logs a fixed message and at most a known `transportCode` and an in-range
`smtpStatus` on failure, never the error. The generated `temporaryPassword` is
returned exactly when delivery is not confirmed; the `user_created` audit row
is written after the attempt with `invitationSent`. The password never reaches
a log or audit row. The bulk dialog sends the apply POST exactly once after a
session preflight, picks `/admin/users/bulk/import/v2` from the file, never
falls back, treats unrecognised answers as unknown, and keeps passwords in
component state only (no query or mutation cache).

**First-administrator bootstrap (#1661).** Migration 032's `__system__` admin
owns built-in templates but is never a real operator. Registration policy,
registration role assignment, setup status, and setup-admin creation all use
the same sentinel-excluding real-admin definition. `POST /api/auth/register`
and `POST /api/setup/admin` serialize the transition with the shared
`account-bootstrap-service.ts` transaction and users-table lock; never replace
it with a filtered count in either route. The user and default `user_settings`
row commit together. Registration keeps its pre-bcrypt policy probe for the
ordinary closed case, then rechecks under the lock so setup cannot close the
bootstrap window between policy and insert.

**Refresh-token rotation is a single-use transaction.** `/api/auth/refresh`
calls `rotateRefreshToken`: under the user's row lock it claims the presented
JTI with `UPDATE ... WHERE revoked = FALSE RETURNING` and inserts the
same-family successor before the same commit; a replay or concurrent loser
revokes the family. Family revocation and logout take the same lock (if the
5s lock wait or 10s statement deadline expires they run the UPDATE unlocked in
its own transaction with the same deadlines, then retry it once under the lock
so a stalled rotation's successor is still revoked; a session transaction idle
for 10s is terminated by PostgreSQL), and admin role change / deactivation
conflict with it by updating the users row. When both the locked revocation
and its fallback time out (`RefreshSessionBusyError`), nothing was revoked:
logout answers 503 with `code: "logout_busy"` and keeps the cookie, and
`logoutApi()` keeps client auth and rejects on that marked 503 only (an
unmarked proxy 503 still clears auth) so the user menu can offer a retry.
Since #2154 `logout_busy` means "sign-out is not confirmed": logout also
answers it, cookie kept, when a connection failure hits the cookie lookup
(including its reuse-driven family revocation), the primary revocation (then
no secondary attempt) or the secondary `revokeToken`; a revocation lost at
COMMIT may have committed. A non-connection fault there keeps the legacy
best-effort 200; never document every 200 as a confirmed revocation. A
sign-out attempt acts only while the tab shows the account that asked:
`logoutApi(expectedUserId)` compares inside the cookie lock before sending and
again after parsing the response, with no `await` before cleanup or the
rejection, and resolves `account_changed` without touching the other account;
`UserMenu` hands the confirmed id to `stores/sign-out-incomplete-store`, which
keeps the refusal on screen as one in-flow notice with Retry and Dismiss until
dismissed, signed out or the account leaves, and across a reload of that tab
(#2182; `docs/claude/ui-ux.md`). Since #2179 a logout may name its account:
an optional JSON body `{ expectedUserId }` (`LogoutRequestSchema`). A bound
request verifies the bearer (`verifyToken`) and decodes the cookie
(`decodeRefreshToken`) once, without database access, and when either names
another account answers 409 `logout_account_mismatch` before the handler's
first database call: no revocation, JTI lookup, reuse-driven family
revocation, audit row or `Set-Cookie`, one fixed log line without user ids.
The name is a precondition only, never the subject. Otherwise the bearer's
account, else the cookie's (`checkRefreshTokenJti` on the decoded payload), is
signed out as before. No body, a zero-byte `text/plain` body or a JSON object
without the field is the legacy path, unchanged (decided from the request's
framing and media type, not the decoded value); every other body, including
a JSON empty string and multipart, is 400, and a media type without a parser
gets Fastify's 415 before the handler; neither has any effect. `verifyRefreshToken`
stays decode + check for every other caller. `logoutApi` sends the field
whenever it has an account (one request, never a second unbound one) and
decides, in order: `account_changed`; marked `logout_busy` (the only
rejection); the marked 409, or a persisted blob with exactly
`isAuthenticated === true` and a valid id of another account, ⇒
`signed_out_locally`; else the cleanup of old. `signed_out_locally` publishes
no auth or logout effect (no blob write, broadcast, draft epoch, marker or
discard): it invalidates the tab's refresh work and raises a document-local
barrier (no refresh admission, no adoption, no auth persistence; obsolete
refresh work rejects with `RefreshInvalidatedError`, never `null`, clears
nothing, installs no fence), then clears memory; only a deliberate `setAuth`
whose answer passes `AuthResponseSchema` with a nonblank token lowers it (a
malformed one throws first and changes nothing). Every refresh consumer
captures `captureRefreshGeneration()` once at operation entry, before its
first await, and checks it before each later send of that same refresh or
retry operation (not all traffic of the hook: presence heartbeats and the
collab clean-restart timer keep their own guards), before a 401 admits a
refresh and again, synchronously, before it resends, uses the token or clears
auth; a snapshot taken behind the barrier never matches. The account's drafts and recent searches stay in its scope and a
reload boots from the persisted blob (accepted by the owner, 2026-12-06). The
versioned `logout` message carries the pre-clear `userId` and the draft epoch
is `v2:<userId>:<nonce>`; a tab of another account ignores both, while
unqualified ones stay commands. A blob event whose `oldValue` names another
account is ignored (a heuristic). Limits (unchanged from before): a cookie B
holds before B's tab publishes is not detected; expiry and applied logouts
still persist guest over another account's blob; the ordinary epoch still
drops every tab's pending autosave once; publication order and legacy bundles
are as before. See `docs/architecture/07-flow-auth.md` (Logout). Never
rebuild rotation from `verifyRefreshToken` + `revokeToken` +
`generateRefreshToken`. A rotation that cannot get, or loses, its database
connection (`isDatabaseConnectionUnavailableError`, the closed allow-list in
`core/db/database-connection-errors.ts`) answers an **unmarked** 503
`Service temporarily unavailable` (#2013): never `refresh_busy`, which
promises a rollback, and never 401, which says the session is gone. That one
answer covers two outcomes the server cannot tell apart: a refusal before the
claim or a certain rollback (nothing consumed, the same cookie works once a
connection is available), and a connection lost at COMMIT (the rotation or a
revocation may have committed, so a later reload may get 401 by the reuse
rule). The route sets no cookie, retries nothing and revokes nothing there.
Login answers the same 503 for a connection-class failure of its own user
lookup or refresh-token insert; every other database error stays 500. The
message is fixed: a 503 body is sent unmasked, so never put driver text in
it. Deadline codes, class 28 and TLS errors are deliberately not in the
list; widening it or adding a public `code` is a design change. Register
(both policy reads, the bootstrap transaction, the refresh-token insert),
setup-admin and setup-status answer the same unmarked 503 (#2154); the
never-throwing policy reads keep their fallbacks for every other caller and
error. The bootstrap transaction (`withSerializedUserBootstrap`) listens for
its client's `error` for the whole checkout, discards a client whose
connection failed or that could not roll back, and rejects with a
non-connection `DatabaseError` (e.g. `23505`) first, else the captured
connection error. A missing refresh cookie answers 401 `No refresh token`;
for a presented cookie, refresh answers 401 only for `RefreshTokenRejectedError`
(a malformed compact JWS checked before the verifier, a `jose` rejection of
the HS256-pinned verifier, malformed `typ`/`sub`/`jti`/`family` claims
checked before SQL, unknown JTI, missing or deactivated
user, reuse); any other error is the masked 500, with no cookie set and
nothing revoked by the route. The OIDC exchange handler is not changed.
In the SPA every request that presents or sets the
refresh cookie (refresh, login, register, setup-admin, OIDC exchange, logout)
goes through `withAuthCookieLock` (Web Locks, IndexedDB lease on plain HTTP);
it is not re-entrant, so hold it around the request only.
`refreshAccessTokenOnce()` resolves `null` only when the session is gone
(then `clearAuth()`). It retries only the backend's marked busy 503
(`REFRESH_BUSY_CODE`, `code: "refresh_busy"`), taking the lock per attempt and
adopting a sibling tab's token on each acquisition; network errors and other
5xx/408/429 are never retried (the rotation may have committed). Successful
refresh bodies must pass `AuthResponseSchema` and contain a nonblank access
token before `setAuth` mutates, persists or broadcasts anything (#1800).
Unreadable bodies, invalid JSON and invalid success shapes (including JSON
`null`) reject with `RefreshUnavailableError`, just like other indeterminate
outcomes — callers must keep auth state on that rejection. The shared helper
retains that failure for the unchanged auth-state snapshot: query retries,
polling, focus/reconnect refetches, remounts and timers must not replay the
cookie. Query retry and presence/collab reconnect distinguish `retrySafe`
(exhausted marked busy only); indeterminate reconnects park until a replacement
token arrives for the same account, preserving the collaborative draft.
A new auth state (including a sibling's valid token) releases the local fence;
an older rejected flight must not fence that newer state. Explicit reload
starts a new attempt; preserve unsaved work first. No timeout clears the fence.

**Editor drafts are per-account (GHSA-r652-53hc-h6jh).** Local editor drafts
live in `localStorage`, shared by every account in the browser. Build and
access draft keys only through `frontend/src/shared/lib/editor-drafts.ts`
(`draft:u:<userId>:<key>`); nothing reads or writes a draft without a
signed-in user. Legacy unscoped `draft:*` keys are purged and never imported.
The New Page form keeps its body under `new-page` and its title, space key and
parent id under a second per-user key, `new-page:meta` (JSON
`{title, spaceKey, parentId}`; unknown fields are ignored), built and read only
through `editor-drafts.ts`.
An explicit sign-out (`logoutApi()` resolving `signed_out`, after the
`logout_busy` check) discards the user's drafts and fences pending writes via
the sign-out epoch and the per-user signed-out marker (cleared by `setAuth`);
non-explicit session loss (`clearAuth()` on expiry or a failed refresh) and a
foreign-session end (`signed_out_locally`, #2179) keep them for the same user.
Command-palette recent searches follow the same rules through
`frontend/src/shared/lib/recent-searches.ts`
(`compendiq-recent-searches:u:<userId>`; legacy `kb-recent-searches` purged,
never imported; deleted by `logoutApi()` on explicit sign-out). Any new
per-user content kept in web storage and shown back in the UI belongs to the
same class: scope it by user id the same way.

Command-palette page results are bound to the exact query that produced them.
Changing the input clears both the prior result and selection immediately; the
pending state covers debounce as well as the request. Preserve the sequence
guard for out-of-order responses and only select a result after it resolves.

**Draw.io (#2233).** Keep the reading-view override empty by default:
`GET /api/settings/drawio-url` returns an empty string for the bundled
same-origin `/drawio/` editor. Admin settings use `null` to clear it.
The article editor always uses the bundle. Keep `frame-src 'self'` by
default; external editors need operator opt-in (see `docs/ADMIN-GUIDE.md`).

**Ordinary page saves are based on the editing session (#1746).**
`PageViewPage` sends the `PUT /pages/:id` `version` from `editBaseVersionRef`,
never from the live `['pages', id]` query that focus, remount and invalidation
refetches move mid-edit. It is captured, with the title it describes, where a
session seeds the editor (Edit, Restore draft, Edit published version) and is
replaced only by that session's own successful PUT (`useUpdatePage` validates
the returned version against `UpdatePageSchema`); a 409, `confluence_modified`
or any other failure keeps it, so a stale draft is refused until the user
reconciles it (Reload, then Restore draft or Edit published version). The
server's `version < current` rule and the collaborative commit are unchanged.

**Edit base beside the version (#2175).** An inbound write that stores no
snapshot keeps `pages.version`, so the session also holds the `editBase` of
the detail that seeded it (`contentRevision` + SHA-256 of title ‖ NUL ‖
`body_html`, built by `core/services/page-edit-base.ts` from the same row read
as the body, never from the lifecycle `contentRevision`). `PUT /pages/:id`
refuses with the same 409 only when the revision moved **and** the digest
differs; absent `editBase` = version fence only, byte for byte. With the field,
page authority (space and `userCanAccessPage`) precedes both stale answers.
The session base has three states (`PageEditBaseState` in `use-pages.ts`):
`unprotected` (detail without the field), `protected`, `unconfirmed`. An
unconfirmed session sends no content PUT and shows the conflict notice; only a
new session ends it. A protected PUT whose reply has no valid successor makes
the session unconfirmed, whatever the label write did: never reuse the base
from before the session's own write. `useUpdatePage` marks the optimistic
cache entry unconfirmed until the next detail read and never copies the
reply's base into it (a Confluence save stores normalized bytes); `DiagramMode`
follows the same states. Collab commit, AI Apply and restore are unchanged.

## Writer upgrade retirement (#2063)

Migration `151b_page_writer_upgrade_retirement.sql` retires every pre-upgrade
writer epoch before the one-time `152` cutover, so a container killed without a
graceful quiesce cannot wedge startup with
`relocation_notion_upgrade_requires_retired_writers`. Epochs with no dispatched
effect get the `durable_no_started_effects` fence; epochs that dispatched work
are only quiesced and marked `upgrade_retired_at` (no fabricated owner
acknowledgment) and keep their started intents pending, so recovery still
requires a termination-verified fence. The retirement DML runs only while `152`
is unrecorded; the column/constraint DDL runs everywhere. `quiescePageWriterRuntime`
refuses (409 `runtime_upgrade_retired`) before touching its irreversible local
gate. Do not add a fourth fence kind or let `reconcilePageWriteIntent` accept a
fence that does not prove drain or termination.

## Enterprise (Open-Core)

CE is this repo. EE lives in the private `Compendiq/compendiq-ee` repo and ships as `@compendiq/enterprise` (loaded dynamically via `core/enterprise/loader.ts`, falls back to `noop.ts`). Both editions ship the **same unmodified CE frontend image** — no EE frontend bundle, no build-time SPA patching. Enterprise UI is gated at runtime via `useEnterprise().isEnterprise`, derived from `/api/admin/license` (`edition !== 'community' && valid === true`).

CE-side extension points (must remain inert in community mode):
- Types/loader/noop/feature flags → `backend/src/core/enterprise/`
- Frontend context/hook → `frontend/src/shared/enterprise/`
- Always-rendered UI surfaces (state-driven, not conditionally compiled): `LicenseStatusCard`, `OidcSettingsPage`, `OidcCallbackPage`. Never probe for an EE frontend script. License key-entry form renders only when the API response includes `canUpdate: true` (EE adds it; CE noop omits it).
- LLM audit hook contract → `backend/src/domains/llm/services/llm-audit-hook.ts`

The CE fallback `GET /api/admin/license` route registers **only** when `enterprise.version === 'community'` to avoid duplicate-route errors when EE registers its own.

The shared nginx edge proxies `/scim/v2` and its descendants before the
asset regex. Prepend `/_edge/v1` to the original request target exactly;
never probe or fall back to the public route. Reject whole SCIM dot
segments before location selection and normalized-only namespace matches
with 400, without forwarding. Only the backend decides license and authorization;
`/api/admin/scim/` stays on the API proxy. Alias only `/health`, `/health/live`,
`/health/ready` and `/health/start` to their `/api` counterparts. Match
the original path literally and preserve the query. Reject invalid probes
before location selection and normalized-only matches in the probe location,
both with 404 and no forwarding. Run the Docker HTTP tests with
`npx vitest run --config scripts/vitest.config.ts scripts/nginx.test.ts`.

`buildApp()` installs the error handler before `enterprise.registerRoutes()`
(Compendiq/compendiq-ee#379): a route takes the handler that exists when
Fastify processes its registration (at the next awaited `register` or at
`ready()`), so a route registered ahead of the handler answers through
Fastify's default one, which applies none of the app's rules. Keep the handler
ahead of the enterprise bootstrap and of the route registrations;
`app.enterprise-error-handler.test.ts` pins it.

**Article AI policy activation (#1881)** is CE-owned and licence-independent:
the `ai_policy_activation_state` row, changed only through
`PUT /api/admin/ai-policy/activation`, decides whether restrictive policies
can be chosen; admission never reads it and a lapsed licence never closes it.
Never reintroduce a plugin activation hook or env flag for it. See
`docs/claude/enterprise-and-baselines.md` and
`docs/architecture/article-ai-policy-activation.md`.

Baseline re-preview reclaims only the acting user's durably cancelled,
settled, no-effect preparations through core's committed-abandonment cleanup.
Only prepared rows are reusable; pending work and writer admission are never
cleared or bypassed to retry. See `docs/claude/enterprise-and-baselines.md`.

Restore refuses an archive older than the target database (#1711). Restore
entry points must call `restoreBackup`, which reads the target level; a direct
`stageAndValidateBackup` call checks it only when given `targetMigration` (the
Enterprise DR verifier validates without restoring). A target-read error never
counts as an empty database.

License format: `ATM-{tier}-{seats}-{expiryYYYYMMDD}-{licenseId}.{ed25519SignatureBase64url}` (v2; v1 omits `licenseId`). Persisted in `admin_settings` under key `license_key`. Full design in `docs/ENTERPRISE-ARCHITECTURE.md`.

**Access Control user caches (#1809).** `['admin', 'users']` stores the
`/admin/users` envelope; approver pickers select its `users` array without
changing the cached shape. `/users` is a distinct RBAC list under the child key
`['admin', 'users', 'rbac']`. User lifecycle and bulk mutations invalidate the
`['admin', 'users']` prefix so both lists refresh; do not merge their endpoints
or store arrays under the envelope key.

## Versioning

SemVer, pre-1.0. Single source of truth: **root `package.json` `"version"`**. Backend reads at startup (`core/utils/version.ts` → `APP_VERSION`); frontend injects `__APP_VERSION__` via Vite `define`; mcp-docs reads its own.

Feature PRs to `dev` → no bump. Release (`dev → main`) → bump all five `package.json`s (root, backend, frontend, packages/contracts, mcp-docs), merge, tag `vX.Y.Z`. Patch = bug, minor = feature or pre-1.0 breaking, major = `1.0.0` when production-ready.

Release images: the `v*` tag push runs `.github/workflows/docker-build.yml`, which builds each image natively per architecture (amd64 on `ubuntu-latest`, arm64 on `ubuntu-24.04-arm`; never QEMU — emulated arm64 `npm ci` hangs or dies with `Illegal instruction`), pushes by digest and merges one multi-arch index via the reusable `docker-image.yml`. Branch pushes (`dev`, `main`) stay amd64-only. To republish an existing release without moving its tag: `gh workflow run docker-build.yml --ref dev -f tag=vX.Y.Z -f images=all` (or e.g. `images=mcp-docs`); a rebuild only moves `latest` if it is the newest stable tag.

Installer-generated Compose pins the four Compendiq images to amd64 for `dev`
and mutable `latest` (a main build can replace a multi-arch latest). ARM needs
working amd64 emulation for those tags. Other tags are unpinned for native
selection; an older release without the daemon architecture still fails to pull.
Postgres and Redis remain unpinned.

## Dependencies

- `npm install` from repo root only — workspaces require a single root lockfile.
- `pino-pretty` is a devDependency (excluded from production images).
- Pin majors for framework deps (React 19, Fastify 5, TipTap v3).
- **Root override `"vite": "^8.3.7"`** (the floor of GHSA-p4f5-76q4-ffq7, #2216, so no fresh resolution can select a vulnerable vite) unifies the whole tree on a single vite 8 (frontend + vitest + `@tailwindcss/vite` must not split versions). The app runs **vite 8 with `@vitejs/plugin-react` 6.x** — these move together: vite 8's `rolldown` transform contract breaks plugin-react 5.x's native react-refresh wrapper in the dev server (`Missing field moduleType`, #800), so never downgrade one without the other. Rolldown also dropped the **object** form of `build.rollupOptions.output.manualChunks` — it must be the **function** form (see `frontend/vite.config.ts`).
- **Happy DOM 21 override (#1708):** `@tiptap/html` 3.30.5 still peers on `^20.8.9`. Keep root `"happy-dom": "^21.0.4"` until TipTap accepts the patched major, or npm retains vulnerable 20.x beside backend's 21.x. Verify `collab-schema-parity.test.ts` and the production HTML/Yjs roundtrip when changing it; do not re-enable CSS or iframe loading.
- **BullMQ 6 treats `ioredis` as an optional peer**, so the backend declares it directly although no source file imports it. Never remove it, and keep it resolvable from bullmq's install location: otherwise every queue and worker fails to connect at runtime. Guards: `backend/src/bullmq-ioredis-peer.test.ts`, the PR Check step "Verify prod-deps hoist runtime-critical packages to root" and the runtime-image smoke step in `.github/workflows/docker-build.yml`. ioredis 5.x is the verified line; a major bump needs the queue integration tests and a start of the built backend.

## Code Quality

Readability first. Explicit over clever. ESLint flat config per workspace; TS strict. PRs that change behavior must update the relevant `docs/`, `.env.example`, and this file.

## Environment

Bundled SearXNG starts with the stack but must not contact outside services
at startup (#2234). Keep release tracker rules independent of cache expiry
and discover radio servers only on demand. Preserve admin opt-in without
a restart on token-configured stacks and offline rebuilds from released
images. See `docs/claude/content-pipeline.md`.

With Enterprise `rag_permission_enforcement`, sync rechecks already
restricted Confluence pages on `RESTRICTION_REFRESH_INTERVAL_HOURS` (default
24), independent of content edits or the audit window. Keep selection scoped
to successfully walked spaces. A failed fetch preserves the successful
mirror and delays the retry for that sync user only. Sweep against each
page's last successful mirror stamp so a later run can finish an incomplete
sweep without a new read.

Full reference is `.env.example`. Keys you must set:

- `JWT_SECRET` — 32+ chars, required
- `PAT_ENCRYPTION_KEY` — 32+ chars, required
- `MCP_DOCS_TOKEN` — 32+ random characters for production web docs, never a
  sample value. Check the trusted destination first: the saved Admin MCP Docs
  URL overrides `MCP_DOCS_URL`. See `docs/architecture/05-deployment.md`.
- `POSTGRES_URL`, `REDIS_URL`
- `POSTGRES_PASSWORD`, `REDIS_PASSWORD` — required by docker compose (no defaults; URL-safe values, e.g. `openssl rand -hex 24`)

Tunable defaults (override only with reason): `EMBEDDING_DIMENSIONS=1024`, `USE_BULLMQ=true`, `SYNC_INTERVAL_MIN=15`, `LLM_CONCURRENCY=4`, `LLM_MAX_QUEUE_DEPTH=50`, `LLM_STREAM_TIMEOUT_MS=300000`, `LLM_CACHE_TTL=3600`, `QUALITY_CHECK_INTERVAL_MINUTES=60`, `SUMMARY_CHECK_INTERVAL_MINUTES=60`, `CONFLUENCE_RATE_LIMIT_RPM=60`, `SHUTDOWN_TIMEOUT_MS=50000` (keep below container stop grace period). TLS escape hatches: `LLM_VERIFY_SSL`, `CONFLUENCE_VERIFY_SSL`, `NODE_EXTRA_CA_CERTS`. Observability: `OTEL_ENABLED`, `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT`. SMTP: `SMTP_*` (also configurable via admin UI).

**Corporate CA trust (#1819).** Base Compose does not mount a host CA file.
For private upstreams, layer `docker/docker-compose.corporate-ca.yml` and set
`HOST_CA_BUNDLE_PATH` to an existing readable PEM. The backend adds that PEM
to Node roots and the image system bundle; it must not replace public trust or
disable certificate/hostname verification. Recreate the backend after changing
the PEM or override. Existing deployments using the old automatic mount must
explicitly opt in; `CONTAINER_CA_BUNDLE_PATH` is no longer used.

Quality/Summary batch entrypoints own their local guard, Redis lease and
`isProcessing` state for every caller, including BullMQ. Do not put locking
back only in timer/manual wrappers: scheduled runs would reclaim live rows.
Their `{processed, errors}` counts exclude failures from processed; deliberate
skips may count as processed. BullMQ marks batches with errors as failed.
Run Now is one bounded batch, not a backlog drain; model identifiers must match
what the configured provider actually serves.
Batch sizes live in `admin_settings.quality_batch_size` / `summary_batch_size`,
edited under Settings → AI Models → Workers; the former batch-size env vars
are ignored. The controls preserve edits made during a save, distinguish
unreadable settings from cached settings, and retain Retry focus through
recovery. Use the shared `nm-input` treatment, not structural border tokens.

**Retention sweeps (#1760, #2118).** `job_history` and **read** notifications
use their strict 90-day windows ([7, 3650]); unread notifications never expire.
`page_versions_retention_days` uses the same row → env → 90 cascade (invalid
or empty is not off). Only confirmed `community` loader state permits age
deletion; Enterprise, failed and unloaded states keep the count cap only.
A failed setting read skips age only. Age is `GREATEST(synced_at, edited_at)`,
with no floor, including Local overwrite snapshots; body-less Confluence rows
are age-exempt, not count-exempt. Both limits protect baseline links and
pending-intent pages. Discover advisory candidates, then re-decide under
`inTransaction` and the lifecycle try-lock; only `freeze_busy` means skip.
Lock available history rows before limiting, and recheck their timestamps,
body presence and baseline links; changed inputs defer this statement only.
Emit one `RETENTION_PRUNED` heartbeat including committed counts and `partial`
on a later failure. Upgrade requires previous-release producers stopped and
their database sessions ended, not an empty statement search.

**Rate limits soft-fail (#1755).** `getRateLimits()` never rejects: on a failed
or slow (> 1 s) settings read it serves the last loaded limits, else the
defaults (auth floor kept), with one read per retry window and an abandon rule
for reads that never settle. Keep `/api/health/live` free of I/O and exempt
from rate limiting (`config: { rateLimit: false }`); the other health probes
do I/O and stay rate limited.

**Observer streams end at shutdown (#2134).** The presence SSE and the
bulk-progress SSE have no lifetime of their own; each registers an `end` with
the per-app `app.shutdownStreams` registry (`core/services/shutdown-streams.ts`)
and `buildApp()` ends them from a `preClose` hook, so `app.close()` is not held
until `SHUTDOWN_TIMEOUT_MS`. Registration on a closing registry ends the
stream synchronously: its cleanup must be safe to run before `register`
returns. Never use `forceCloseConnections` or destroy sockets; request-owned
streams (LLM SSE, embedding runs, backup download) drain (ADR-024). A
bulk-progress stream ended this way is server-ended and never cancels its job
(#2020).

**Presence heartbeat and routine probes (#2133).** The heartbeat limit is 30
per minute per authenticated user per process (its `keyGenerator`), not per
address. `GET /llm/usecase-default` answers an unassigned use case with 200
and an all-null tuple only when the caller sends `unassigned=empty` (a
resolver failure is then a fixed 503); without the parameter the legacy
answers are unchanged, so older bundles see no difference. CE serves the
inactive `GET /api/client-inference/policy` behind `authenticate`; the browser
fails closed on a malformed policy. `GET /api/admin/license` stays admin-only
on CE: on a `community` deployment (public `login-page-config` edition) the
SPA does not send it for logged-out or non-admin callers; an administrator
and an enterprise or unknown edition request it as before.

**Removed (do not revive): `FTS_LANGUAGE`** — the keyword-index language lives in `admin_settings.fts_language`, edited in Settings → AI Models → Retrieval; the env var was inert on every migrated instance because migration 049 seeds that row before any request, so the fallback it fed was unreachable, and a leftover value is now reported as ignored at startup. The allow-list is `FTS_LANGUAGES` in `packages/contracts` and stays **closed**: search SQL interpolates the chosen name. It is not one of the Retrieval panel's nine cheap knobs — saving it re-indexes every page and chunk inside the request. See `docs/architecture/09-flow-rag-chat.md` and `docs/ADMIN-GUIDE.md`.

OIDC/SSO is EE-only.
