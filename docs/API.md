# Compendiq API Reference

Compendiq provides a RESTful API built on Fastify 5 with auto-generated interactive documentation.

## Interactive API Documentation

The backend serves interactive Swagger UI documentation at:

```
http://localhost:3051/api/docs
```

This is the primary API reference. It is auto-generated from route schemas using `@fastify/swagger` and `@fastify/swagger-ui`, and is always up to date with the running server.

> **Note:** Swagger UI is only served in non-production environments. It is disabled when `NODE_ENV=production` to avoid exposing the full API schema.

## Authentication

All endpoints except `/api/health` and `/api/auth/*` require a valid JWT Bearer token.

Include the token in the `Authorization` header:

```
Authorization: Bearer <access-token>
```

Access tokens are obtained via the login endpoint and have a configurable expiry (default: 1 hour). Use the refresh endpoint to obtain new access tokens without re-authenticating.

## API Groups

| Prefix | Description |
|--------|-------------|
| `GET /api/health` | Health checks (live, ready, start probes) |
| `POST /api/auth/*` | Authentication (register, login, refresh, logout) |
| `GET/PUT /api/settings` | User settings (Confluence URL, PAT, model selection) |
| `GET /api/settings/drawio-url` | Authenticated reading-view override: `drawioEmbedUrl` is a URL string or `""` for the bundled `/drawio/` editor. Admin settings return `null` when unset; send `null` to `PUT /api/admin/settings` to reset, not an empty string. |
| `GET/PUT/DELETE /api/notion/connection` | Notion internal integration token (`hasToken` only; secret never returned) |
| `GET /api/notion/tree` | Authenticated Notion workspace tree (pages **and** databases selectable; a database carries `recommendedMode` `table`/`pages` plus `rowContent`, `isWiki`, `rowCount`, `columns`; Board layouts and other unsupported types carry `skipReason`; Board cards remain selectable articles) |
| `POST /api/notion/import` | Start a one-shot import of selected Notion pages and databases as standalone pages (202 `{ status: 'importing' }`; `databaseModes` picks `skip`/`table`/`pages` per database). Results are not on this response. |
| `GET /api/notion/import/status` | Background import job (`idle` / `importing` / `complete` with per-item success / skip / fail / already_imported plus `importedAs` `page`/`article`/`table` / `error`) |
| `GET/POST/PUT/DELETE /api/pages/*` | Page CRUD, versions, tags, embeddings, duplicates, export/import |
| `GET /api/spaces` | Confluence space listing and selection |
| `POST /api/sync` | Manual sync trigger |
| `POST /api/llm/*` | LLM operations (improve, generate, summarize, ask, PDF extract) |
| `GET /api/embeddings/status` | Embedding pipeline status |
| `GET/POST/PUT/DELETE /api/templates/*` | Knowledge base templates (personal + admin-global) |
| `GET/POST /api/comments/*` | Page comments |
| `GET /api/analytics/*` | Content analytics and search analytics |
| `GET/POST /api/verification/*` | Page verification/review workflow |
| `GET/POST /api/notifications/*` | User notifications |
| `GET/POST /api/admin/*` | Admin operations (key rotation, audit log, LLM settings, OIDC, RBAC) |

Use the `source` in a successful `POST /api/pages` response to build the
page link. For `standalone`, `id` is the local primary key. For `confluence`,
`id` remains the opaque Confluence content ID, even when it looks numeric.
Use the optional numeric `localPageId` for `/pages/:id` and `GET /api/pages/:id`.
It identifies the committed page and is returned only when the caller's
current read access can be confirmed. Older servers also omit it. Without
that key, open the Library instead of guessing a URL or repeating the POST.

For standalone `POST /api/pages`, `parentId` accepts a numeric page PK
(including zero-padded decimal text) or an exact Confluence content ID.
The Confluence text arm supports large and opaque IDs without int4 coercion.
Creation stores the resolved parent's source-aware key: its PK as text for a
standalone parent, its Confluence content ID for a Confluence parent. For a
visible, unambiguous parent, detail retains that stored key while tree and
breadcrumb projections identify the parent by its internal numeric PK.
Omitting `parentId` creates a NULL-parent root. Explicit empty text is rejected
before lookup, even beside an existing empty Confluence identity; explicit
JSON null remains a schema 400. Missing, deleted or ambiguous supplied parents
return the same generic 400 `Parent page not found`, without collision details.
The same-local-space check, ownership-agnostic parent validation and separate
cascade owner/source guards are unchanged. Existing padded parent rows are not
repaired by this new-creation fix.

### Ordered Getting Started saves

**Upgrade prerequisite for every deployment.** Stop admission to old
backends. Without user traffic, finish recovery of pending restores,
relocations and creations on the current release. Drain requests and jobs,
end database sessions and transactions, and stop and fence every old
backend **before starting the upgrade or running migration 171**, not just
before the first settings write. Include the last recovery process and
stamp-aware writers from before #2231 or recovery support (#2237). Neither shutdown grace nor the
migration lock proves that writers have stopped. Admit only fixed writers,
even for untagged traffic; upgrade readers before clients opt in. Mixed
clients are supported, mixed writers are not.

**After any guide recovery, never roll back to a build without recovery
support (#2237).** Even a stamp-aware #2231 server strictly parses the
stamp and rejects the retained recovery marker. For affected accounts,
`GET /api/settings` omits `guideStamp` and writes with `dismissed` or
`completedAt` fail with 409 `guide_state_invalid`. The current web app
requires a valid stamp and never falls back to untagged choices. A milestone-only patch
leaves the marker intact. Keep old writers fenced and roll forward to
recovery-capable readers and writers. Never strip metadata or assume
traffic has drained.

Even without recovery, stamp-aware writers predating #2231 can hide a
reopened guide. Never roll back to a stamp-unaware writer over stamped
data: its merge could reopen an automatically hidden guide without
updating the stamp, or leave a plausible but wrong pair. Not all
interference is detectable. If writers overlap, quiesce
writes until affected rows **and outstanding client orders** are verified
and reconciled, or use a separately approved consistent restore with stale
retries fenced. Do not reset metadata or infer repairs.

**Separate opt-in gate.** Retire old tabs and offline producers for the
account. Prohibit replays and positively drain or fence outstanding untagged
traffic at ingress, in proxies and queues, and on backend servers, including
in-flight transactions. A timeout, storage wipe, GET or migration lock proves
no such drain. Recovery fences ordered requests, not untagged writes or
independent devices. Verify the actual synced CE revision of any other
distribution before separate opt-in; never mix its older writers into the fleet.

Primary `GET /api/settings` returns `onboardingState.dismissed` and, when supported
and readable, a top-level `guideStamp: {userId, epoch, order, automatic}`
from the same authenticated settings row. Missing stamp means unavailable,
not order zero. Old rows without metadata start at `(0,0,false)` with
their original visibility. Compare only for the same account, then compare
`(epoch, order, automatic)` lexicographically, false before true. Ignore
older snapshots even if the booleans match; reject inconsistent visibility
at the same stamp. Neither timestamps nor reply order determine authority.

Run one ordered producer per signed-in account. On reset or account change
retire the old generation, callbacks and unsent packets. Start a fresh GET
with the independently known signed-in UUID and generation captured at
issuance. At acceptance and again atomically before journaling or using the
result, require that same live generation, same signed-in account and valid
stamp with its `userId` equal to that UUID. A missing, malformed or foreign
stamp authorizes nothing: no journal change, order, attempt, fallback or
write. Equal epochs, a switch away and back, a refreshed bearer and a later
PUT do not establish ownership. Require a new valid read. Recheck ownership
after every asynchronous step and compare the live generation, current
intent and pending request before sending or processing a reply.

With intact issued history, **before any await or send**, reserve
`max(localIssued, observedOrder) + 1` synchronously
in action order per account and epoch, even when choosing the initial or
current value. Durably save each pending payload and advance the high-water
mark before sending. Serialize storage or use atomic max and distinct
pending entries so reversed saves cannot lower the mark or lose another
choice. Never reuse an order or retag a retry, including after token refresh.
On reload combine a fresh authenticated GET with the saved high-water mark.
Abandon older-epoch manual choices, but replay earned completion for that
same account with its original base, timestamp and flags. Never replay
across accounts. Without trustworthy issued history, use recovery below.

Opt in on `PUT /api/settings` with **only** `onboardingState`, containing:

- Recovery (first use or lost history): wait for an explicit choice, even
  if equal to the display. Send `dismissed: D` and `guideAction: {kind:
  "recover", expectedUserId: U, baseEpoch: E, attemptId: T}`. Use the
  post-retirement GET epoch, not its order. `T` is the lowercase account
  UUID, canonical decimal epoch, `1` for dismissed or `0` for open and a
  fresh lowercase UUIDv4, joined with colons. No flags, completion, order,
  marker or other fields. This identifier correlates replies; it grants
  no access. Initialization itself must not send a choice.
- Choice: `dismissed` (boolean) and `guideAction: {kind: "choice",
  expectedUserId, epoch, order}`. Counters are nonnegative safe JSON integers;
  choice order is positive. Gaps through 1,000,000 above the current order
  are allowed. Stop at exhaustion; never wrap.
- Completion: `completedAt` (ISO UTC), `dismissed: true` and `guideAction:
  {kind: "completion", expectedUserId, base: {epoch, order, automatic}}`.
  Capture the base at the earning observation, not on delivery or retry.
  Optional earned `firstAiQueryMade`, `shortcutsModalViewed` and
  `pageCreatedOrEdited` may be `true` only.

The nested tag makes an old strict server reject an ordered request.
Malformed or mixed envelopes and client-supplied stamps are 400.
`expectedUserId` is a UUID precondition, never a row selector. A different
bearer account gets 409 `{code: "guide_account_mismatch"}` without state.
Other ordered requests can return 409 `guide_future` (future epoch or
completion base) or `guide_order_gap` (choice too far ahead).

Recovery rechecks the active account and role, then locks the existing
settings row. It never creates one; missing or corrupt state gives 409
`guide_state_invalid`. At epoch `E` it commits the choice and `(E+1,0,false)`
together, regardless of intervening order changes. All earlier ordered
packets now lose, even if still in transit. Recovery receipts contain only
`{outcome, userId, attemptId, dismissed, stamp}`. The stamp contains only
`epoch`, `order`, `automatic`; visibility and stamp describe that decision,
not necessarily the latest state at delivery. Only the submitted attempt is
echoed. Validate status, shape, account, exact outstanding attempt, outcome,
stamp and choice together:

- 200 `recovered` or `recovery_retry`: original commit or exact replay.
  Require `(E+1,0,false)` and `D`. Durably enter that epoch with issued
  order zero before numbering any queued choices.
- 409 `recovery_stale`: a different recovery holds the immediate successor
  `(E+1,0,false)`, proving this attempt lost. Only for the still-current
  intent, atomically replace that exact pending request once with a fresh
  attempt based on the winner's epoch. Persist before sending. Duplicate
  replies cannot replace it again. If superseded, only the newer queued
  choice may start its own recovery after a fresh read.
- 409 `recovery_displaced`: no current proof either way, for example after
  another manual save. Retire the attempt; **never rebase it**. Neither
  matching visibility nor a GET confirms a lost reply.

Capture intent synchronously and persist the account, generation, intent
and immutable request atomically before sending. Fail closed on storage
failure. While recovery is pending, queue or coalesce later choices without
orders; preserve them through confirmation. Never speculate on a successor
epoch. On restart with a surviving attempt or an ambiguous reply, retry only
the same bytes. Total loss erases the intent: wait for another explicit
choice. Never correct on reload or downgrade on rejection by an older server.

Choice receipts contain only `{outcome, userId, dismissed, stamp}`; `stamp`
has the three comparison fields. A higher current-epoch choice commits
`(epoch, order, false)` and returns 200 `applied`, even for an unchanged
boolean. It attests only to that commit. An exact current manual repeat
returns 200 `retry`; the opposite value at that order returns 409 `conflict`.
An older choice, including one displaced by an automatic hide at its order,
returns 409 `superseded` with the current pair. None of these repeats writes
again. Failed or zero-row writes never confirm a choice. Lost replies or
commit acknowledgments do not prove rollback: retry the unchanged payload.
An unacknowledged commit can persist without its best-effort audit event.
If the retry changes nothing, it does not write or backfill the audit.

A 200 `completion` receipt adds `completion: "recorded" | "already_present"`
and `hide: "applied" | "skipped"`. The server records the first non-null
completion and merges earned progress even when it skips hiding the guide.
It hides only on that first completion, with an exact base **and no stored
`dismissed` key**. GET shows both an absent key and a saved `false` as
visible. Even a matching base after reload preserves an explicit open
(including pre-stamp `false`) or dismissal. A stale base also skips hiding.
Skipping leaves the visibility and stamp unchanged, so repeating the current
manual choice at its original order still returns `retry`. A hide changes
only the stamp's last component to true, leaving the next choice available.
No earlier or later timestamp, or `null`, replaces the first time. A valid
completion replay returns `already_present` and `skipped` with the current
pair. A future base is refused even if completion is already recorded.

The current web app uses ordered visibility and completion saves. A reload
retains only the account’s issued-order fence, not permission to resume a
previous login’s attempts. After a fresh read, another manual save requires
a new explicit choice. Untagged clients keep sparse mixed settings and
`{message: "Settings updated"}` on success. Manual
visibility advances the epoch and resets order and automatic, even
for a same-value choice. An untagged non-null completion with `dismissed:
true` is automatic instead: it hides on ordinary first graduation, but not
after an explicit reopen (including pre-stamp stored false). Earning before
reopen with delayed delivery and earning after reopen look identical, so
both stay open. In either mode progress is retained; integration, PAT and
space eligibility checks are unchanged.

For tagged and untagged saves, invalid stored guide state gives 409
`guide_state_invalid` when the patch includes `dismissed` or `completedAt`
(even `completedAt: null`). Recovery or an untagged manual choice that must
advance an already maximal epoch gives 409 `guide_epoch_exhausted`. Exact
recovery replay at the maximum remains valid.
Milestone-only patches and unrelated settings skip both checks.

When an untagged save combines `dismissed` or `completedAt` with other
settings, authorization precedes guide preflight. Checking a nonempty
`selectedSpaces` can add the **already configured** Confluence origin to
the allowlist and broadcast it to other backends, even if the save is
refused. An empty selection needs no such check. A guide refusal or read
failure at preflight stops the whole save before applying the requested
changes, including registering a replacement origin, removing the old one
or changing grants and invalidating their caches.

Preflight does not reserve the row. The server decides again under lock.
A concurrent change after preflight or a later database failure can leave
external grant, cache and allowlist changes in place.

### Closing a progress stream

- `POST /api/embeddings/process` and `POST /api/embeddings/retry-failed` report on a shared backlog. Once the scan starts (or failed pages are reset), closing the stream stops progress delivery, not indexing.
- An SSE response whose observer stays connected ends with exactly one terminal event, `complete` or `error`, and nothing after it. The 409 pre-check, the `retry-failed` JSON answer for `reset: 0` and an observer that has disconnected are outside that guarantee. When the scan is skipped because another embedding lease is active (or the caller's own lock could not be acquired, or a global re-embed is running), the stream is `started` followed by `{ "type": "error", "error": <fixed message>, "alreadyProcessing": true, "done": true }`; no counts are sent and no user or lease holder is named. A return without any result ends with the generic `error` `Embedding processing ended without a result`. For `POST /api/embeddings/retry-failed` the reset was already committed, but this request did not start a scan; the rows are not reserved, so another active scanner may already be processing them.
- `POST /api/embeddings/force-embed-tree` is request-scoped. Closing its stream lets the current Confluence request or admitted embedding finish, but does not fetch another child listing or continuation page.
- `GET /api/pages/bulk/:jobId/progress` doubles as the bulk cancellation control. Closing a live stream requests cancellation at the next chunk boundary, even if its POST has not started yet. A server-ended stream (done, already cancelled, a backend shutdown, or stream error) does **not** request cancellation. If the observer loses its Redis subscription, the stream ends with `event: error`. Open a new GET with the same job ID to replay stored progress; do not restart the POST.

### Page presence

- `GET /api/pages/:id/presence` is an SSE stream of the page's viewer list. It has no lifetime of its own: it ends when the client disconnects or when the backend shuts down. On shutdown the backend ends it with a normal end of stream (no error); clients reconnect with backoff, as after any other end of stream. Other request-owned streams (LLM answers, embedding runs, backup download) are drained, not cut, on shutdown.
- `POST /api/pages/:id/presence/heartbeat` is limited to **30 requests per minute per authenticated user**, counted per backend process. The bucket is shared by that user's tabs and pages, and users behind one address (NAT, a reverse proxy) do not share it. It replaces the global per-address bucket on this route; it does not add to it. Exceeding it returns `429 Too Many Requests`.

### Routine probes the SPA sends on every page view (#2133)

The browser logs every non-2xx answer as a console error, so the probes below answer 200 on a default install.

- `GET /api/llm/usecase-default?usecase=<use case>` answers `200` with the resolved `{ usecase, providerId, providerName, model, vision }`, and `404` when nothing resolves **or** the resolver fails. With the opt-in `unassigned=empty` query parameter (the SPA always sends it) an authoritatively unassigned use case answers `200 { usecase, providerId: null, providerName: null, model: null, vision: null }` (all four values `null`, never a mix), and a resolver failure answers a fixed `503 { "error": "The use case could not be resolved right now. Try again shortly." }` with no provider or driver text. A caller that reads `model === null` as "nothing assigned" also works against an older backend, which ignores the parameter and answers `404`. Any other value of `unassigned` is `400`. Authentication is required.
- `GET /api/client-inference/policy` requires authentication. On the community edition it answers `200 { "active": false, "mode": "allowed", "allowedModels": [], "enforceWebGpuOnly": false }` (no organization policy); with the enterprise plugin loaded its own route answers. The SPA treats a response that is not a whole policy as a failure and fails closed.
- `GET /api/admin/license` is unchanged: administrators only (`401` without a token, `403` for other users) on every edition. The SPA reads the public `edition` from `GET /api/auth/login-page-config` and does not send this request on a community deployment for a logged-out or non-admin caller.

### Standalone Trash and restore (#1742)

`GET /api/pages/trash` lists only the caller's deleted standalone articles.
Every item retains its existing fields and ISO dates and adds REQUIRED
`spaceKey: string | null` (the raw stored key) and `spaceMissing: boolean`.
Missing-space articles remain listed. NULL and historical `__local__` are
valid virtual roots, so `spaceMissing` is false for both; an existing
Confluence container is also not missing. These fields are snapshot hints,
not a restore reservation or permission to show a target picker.

`POST /api/pages/:id/restore` accepts a positive integer page PK
(1–2147483647; decimal URL padding is accepted), not a Confluence identifier.
Ordinary restore needs no body; `{}` is equivalent. Success remains
`{"id":42,"title":"Trashed note","restored":true}`; an already-live owned
standalone article returns `restored:false`, without repair or new effects.
Explicit null/scalar/array bodies and null/numeric/empty target fields are
validation400s. Unknown object fields strip; raw target keys are not trimmed
or case-folded.

If the root's real space M is absent, a bodyless request returns exactly:

```json
{"statusCode":409,"error":"Conflict","reason":"restore_space_missing","message":"The space \"M\" no longer exists. Choose a space to restore into.","missingSpaceKey":"M","canChooseTarget":true}
```

Only this current true response permits a deliberate retry with
`{"targetSpaceKey":"EXISTING_LOCAL_KEY"}` or
`{"targetSpaceKey":"__local__"}`. The latter stores NULL. Local containers
are not restricted to their creator. No target is guessed/created and no
automatic request retry occurs. Stored NULL/`__local__` and existing stored
spaces allow omitted or identical effective targets only; they cannot be
moved by restore. An existing Confluence container preserves ordinary
standalone restore but is not a valid rehome destination.

Only authorized same-trash-batch rows carrying M are rekeyed, atomically with
untrash in one statement. Every other retained nonvirtual space must exist.
If another batch key N is missing, the entire restore refuses, including
after selecting a valid root target:

```json
{"statusCode":409,"error":"Conflict","reason":"restore_space_missing","message":"The space \"N\" for another page in this trash batch no longer exists. This batch cannot be restored by choosing a target for this page.","missingSpaceKey":"N","canChooseTarget":false}
```

`canChooseTarget` is a REQUIRED boolean on every missing-space refusal,
assigned from that transaction's current refusal state. False has no root
target remedy. Clients must show the current message and not open/reopen a
picker for false, absent or malformed flags. Never infer permission from
cached list metadata, message parsing or historical key equality: another
client may restore/rehome/retrash between attempts. A new explicit bodyless
request may legitimately return true for a different current root state.
Bulk reports both missing-space states without retry loops.

The other new semantic refusals use the same existing route envelope:

```json
{"statusCode":400,"error":"ValidationError","reason":"restore_target_not_applicable","message":"A restore target can only be chosen when the stored space no longer exists."}
```

```json
{"statusCode":409,"error":"Conflict","reason":"restore_target_space_invalid","message":"The selected restore space is unavailable. Choose an existing local space."}
```

Unknown/deleted/nonlocal targets share the generic invalid-target response
without exposing target source/owner/title or access. Missing keys describe
only the authorized owner's standalone batch, not foreign/traversal pages.
Existing owner/source/ancestor/import/ambiguity/frozen/pending refusals retain
their precedence and envelopes; old PageWriteError bodies may omit message.
No new wrapper, reason beyond these three, general move/repair, purge or
Confluence-sourced-row behavior is introduced.

Actual rehome detaches only the restored root when its unique resolved LIVE
direct parent is in a different effective space; child links, paths/depths
and non-actionable/unresolved parents stay unchanged. Restore holds all
existing final spaces FOR SHARE through commit; local deletion locks its row
FOR UPDATE before counting/deleting. Deletion still refuses only live pages,
not trash; a concurrent loser refuses instead of producing a live orphan.
`PAGE_RESTORED` audit adds raw `targetSpaceKey` (including `__local__`) and
`missingSpaceKey` only for actual rehome; padded URL resource identity stays
raw. Audit restoredCount uses actual updated rows, not a new response field.

### Version restore (#2146)

`POST /api/pages/:id/versions/:version/restore?source=local|confluence`
answers `{ id, title, version, restoredFrom, source, pushedToConfluence }`
(`RestoreVersionResponseSchema`). A restore that was sent to Confluence may
add `carrierWarning`; a local restore never does, and an older backend never
sends it.

```json
{ "status": "partial", "reason": "unmatched",
  "details": [{ "kind": "link", "count": 2 }] }
```

- `partial` / `unmatched`: the version's own Confluence storage was read and
  some details could not be attached. `details` lists, per kind (`macro.code`,
  `macro.status`, `macro.toc`, `link`, `emoticon`), how many were left as
  saved.
- `unverified`: the version was sent exactly as saved because it could not be
  checked. `details` is always empty. `reason` is one of `no_provenance` (the
  snapshot was stored without a record of its storage, which includes every
  snapshot from before this release and every Local one),
  `provenance_mismatch`, `evidence_unavailable`, `evidence_unreadable`,
  `too_large`, `unsupported_content`.

The restore succeeded in every case; the field describes what the restored
content may lack. A restore whose inputs are known not to have been recorded,
because the failure came before the reservation was committed, answers 503
`The restore could not be prepared. Nothing was changed; try again.` When the
commit of that reservation itself fails, the server cannot tell whether it
was recorded: the request gets the ordinary 500 `Internal Server Error`,
which does not establish that a retry is safe. This route answers 500 for
other failures as well.

When Confluence refuses or fails a request of a restore (the PUT, the read
that confirms it, the read of a version's body), the route answers with the
status it used before and a fixed `message` that names the HTTP status only:
`Confluence API error: HTTP 400. Confluence refused the request; what it
answered is not shown for this operation.` (4xx), `Confluence API error: HTTP
502. Confluence could not process the request; …` (a 5xx other than 500), or
`Confluence API returned non-JSON response (HTTP 200); what it answered is not
shown for this operation.` An upstream 500 is answered like every other 500:
`Internal Server Error`, with no provider sentence in the response. So is a
request that ended without a readable answer (a reply that is not HTTP, a
body that is cut off, a dropped connection, a timeout). Confluence's own text
can quote the content that was sent, so it is neither returned nor logged for
a restore. 401, 403 and 404 keep their existing messages. Other page writes
are unchanged.

A restore follows no redirect, because what it sends is bound to the
Confluence address of the connection. When that address answers the first
request of a restore with a redirect, the route answers 409 before anything
is reserved or any update is sent: `The Confluence address stored for this
connection answers with a redirect. Version restores do not follow redirects.
No update was sent and the live page was not changed. The connection must be
set to the final Confluence address; ask an administrator if you cannot
change it.` Where the redirect
points is never returned. A redirect that first appears on the update itself
or after it is answered with the ordinary 500, and the restore then stays
unfinished until an administrator recovers it.

### Duplicate lookup

`GET /api/pages/:id/duplicates` accepts a standalone page's internal numeric ID
or a Confluence page's content ID. Both the source and candidates use the
caller's page visibility, including restrictions; inaccessible, deleted,
missing, or visibly ambiguous sources return an empty `duplicates` array.
Standalone rows' historical Confluence IDs are not source identifiers.
`GET /api/admin/duplicates` scans the same caller-visible corpus, but its
pair cap and average-to-average scoring differ from the per-page candidate scan.

### Rebuilding the keyword index

Authenticated administrators can read the effective `ftsLanguage` with
`GET /api/admin/settings`. A `simple` fallback does not repair an invalid stored value.
Including it in `PUT /api/admin/settings` (JSON, e.g. `{"ftsLanguage":"simple"}`)
rebuilds every page and chunk synchronously even for the current value.
An unsupported language returns `400`; success returns `200`. A database
rebuild refusal returns `503` and rolls back the language and both indexes,
not other settings saved earlier in the request. A proxy timeout is not a
rollback. See [the upgrade procedure](ADMIN-GUIDE.md#keyword-index-language-fts_language).

### Search text repair status (#2115)

Two read-only routes for administrators (`401` without a token, `403` for
other users, the shared admin rate limit). They describe the background job
that corrects search text stored by versions before 0.10.0. Neither starts,
claims or repairs anything, and neither returns page text.

**`GET /api/admin/body-text-backfill`** returns

| Field | Content |
|---|---|
| `serverTime` | the database's clock at the read |
| `condition` | what the job is, from its stored state alone: `not_started`, `running`, `stalled` (claimed, and no progress reported for 15 minutes), `paused` (a pass is unfinished and continues at the next hourly run), `retrying` (the pass is retrying pages that were busy), `waiting`, `done`, or `invalid` (the stored state is not valid; the job does not run) |
| `state` | `null` when no state is stored or it is invalid; otherwise `status`, `pass`, `phase`, `passStartedAt`, `firstCompletedAt`, `completedAt`, `nextFullPassAfter`, `progress { cursor, highWater }` (page ids), `unresolved { count, overflow, sample }` (at most 20 page ids), `tooLarge`, `passTotals` and `totals` (17 counters each), and `heartbeatAt` and `leaseExpiresAt`, both `null` unless `status` is `running` |
| `failedAttempts` | at most ten records, the latest reported failure first: `attemptId`, `code` and `phase` (fixed identifiers), `failedAt`, `recordedAt` |
| `abnormalAttempts` | optional array, omitted when empty: at most ten `{ pass, startedAt }` records, newest database start first (positive pass number, ISO timestamp); no attempt id, PID or lock key |
| `schedule` | `intervalMinutes` (60) and `leaseMinutes` (15) |

`done` means no transient work remains. It clears the pending `tooLarge`
count, **not** `passTotals.page_too_large`, lifetime `totals` or listed
exceptions. An over-limit pass schedules a full check 24 hours after
`passStartedAt` or at an earlier carried deadline. Older `waiting` states
with only over-limit pages remain valid until due. Protected `paired_exempt`
copies can remain listed indefinitely. Neither reason grants a repair override.

Only the state determines the lease. Neither array orders an event against
the state. Of the ten failures retained by reported `failedAt` (backend
clock, uncorrected across replicas), only those with `recordedAt` less than
168 hours old by database time are returned. `failedAt` can be later than
`recordedAt`.

`abnormalAttempts` reports still-open claims whose observation session lock
was missing, not confirmed deaths. A disconnect alone suffices; a recorded
failure suppresses the same attempt. Visibility lasts less than 168 hours
from `startedAt`, or longer while the validated state names that owner,
even if stalled. No claim evidence exists before claim or for older writers.
An absent array does not prove success. Older status servers omit the field;
strict clients must accept the optional field before rollout.

**`GET /api/admin/body-text-backfill/pages`** lists the pages a pass left
unrepaired as a whole. Query: `reason` (`paired_exempt`, `identity_conflict`,
`unindexable` or `page_too_large`), `cursor` (a page id: rows after it) and
`limit` (1 to 100, default 50); any other value or parameter is a `400`.

```json
{
  "items": [{
    "pageId": 4711, "reason": "page_too_large", "pass": 3, "copies": 201, "correctedBytes": 3250585,
    "basis": { "kind": "size", "affectedCopies": 201, "correctedBytes": 3250585 },
    "decidedAt": "2026-12-05T14:02:10.114Z", "current": true,
    "trashed": false, "title": "Release notes", "spaceKey": "DOCS"
  }],
  "nextCursor": 4711,
  "total": 312,
  "coverage": { "status": "complete", "sincePass": 2, "scannedPass": 3 },
  "serverTime": "2026-12-05T14:02:11.120Z"
}
```

One response is complete in itself: its rows, `total`, `coverage` and
`serverTime` come from one snapshot, and a client should show one response at
a time rather than combine two.

- `total` counts the rows of the filter whatever the cursor. A response with
  no `items` and a `total` above 0 is not an empty list: the rows after the
  cursor were repaired or removed since the cursor was issued. A request
  without a cursor shows the rows that remain.
- `coverage.status` says whether the list is known to match the pages:
  `complete`, `partial` (a pass is rebuilding the list) or `unknown` (no pass
  of this version has run yet, or a backend of an older version has run the
  job since the list was written). `sincePass` and `scannedPass` are the
  stored pass numbers behind it and are meaningful only when the status is
  not `unknown`. A row with `current: false` was decided before the series of
  passes that the coverage describes and may be out of date.
- For `page_too_large`, `copies` and `correctedBytes` are where the check of
  the page stopped (the first copy over a limit included), not the page's
  totals. For the other reasons `correctedBytes` is `null`.
- `basis` names what the decision rests on, by copy name (`published`,
  `draft` or a history row id) and size only: `witness` (with `witnessKind`
  `baseline_snapshot`, `text_only_snapshot`, `frozen_page_text` or
  `other_copy`), `equal_text_split`, `identity_slot`, `published_text`, `size`.
  `frozen_page_text` identifies a matching frozen published or draft field,
  not a baseline link, even when the affected copy is a history row.
  Only `baseline_snapshot` confirms a permanently protected linked witness.
- `title` and `spaceKey` are returned for pages that are not in the trash. A
  page in the trash is listed with `trashed: true` and both `null`.

**`POST /api/admin/body-text-backfill/pass`** (#2116; no body; the same
refusals and rate limit, audited) requests a new full pass. Nothing is
queued: the backend that receives the request starts the pass itself and
answers what became of **this request's own claim**. It writes no page text
by itself and repeats nothing; a client sends it once and does not repeat it
on any answer.

| Status | Body | Meaning |
|---|---|---|
| `202` | `{ "started": true, "pass": 4 }` | The request's claim of fresh pass 4 committed. Nothing about how the pass ends |
| `409` | `{ "code": "pass_not_started", "reason": … }` | No claim of the request committed: `lease_held` (the claim found the job owned under a lease that had not run out when the claim began), `local_run_active` (this backend process is already inside a run of the job; nothing was attempted), `state_invalid`, `parent_heap_limit`, `claim_failed` |
| `503` | `{ "code": "pass_not_started", "reason": … }` | The same, interrupted or refused: `stopped`, `pool_unavailable`, `state_timeout`, `connection_lost`, `claim_transaction_refused`, `claim_acknowledgment_lost` |
| `503` | `{ "code": "pass_unknown", "reason": … }` | Whether a pass started is not known: `reconciliation_failed`, `state_moved`, or `still_deciding` (the claim had not settled within 60 seconds; it is not cancelled) |

A refusal counts only under the status of its row: the same body under
another status is not an answer of this endpoint, and a client reads it as an
unrecognised answer (it still does not repeat the request). No answer says
who holds the job now, and none reports a running pass.
`lease_held` and `local_run_active` state what the request found, not what
is true afterwards: read `GET /api/admin/body-text-backfill` after every
answer. After `pass_unknown`, do not request again while the status shows a
running pass; a pass that started and that no backend is running is taken
over by an hourly run once its 15-minute lease has ended.

## Example Requests

### Health Check

```bash
curl http://localhost:3051/api/health
```

Anonymous and non-admin response (HTTP 200 when ready, 503 otherwise):

```json
{
  "status": "ok"
}
```

An authenticated administrator also receives service checks, provider name,
build information and uptime. The bundled web origin also accepts `/health`,
`/health/live`, `/health/ready` and `/health/start` as aliases of the matching
`/api/health` routes. Use the `/api` paths when calling the backend directly.

### Register a User

```bash
curl -X POST http://localhost:3051/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "username": "admin",
    "email": "admin@example.com",
    "password": "your-secure-password"
  }'
```

Response:

```json
{
  "user": {
    "id": "uuid",
    "username": "admin",
    "email": "admin@example.com",
    "role": "admin"
  },
  "accessToken": "eyJhbG...",
  "refreshToken": "eyJhbG..."
}
```

### Login

```bash
curl -X POST http://localhost:3051/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "username": "admin",
    "password": "your-secure-password"
  }'
```

### Refresh Token

```bash
curl -X POST http://localhost:3051/api/auth/refresh \
  -H "Content-Type: application/json" \
  -d '{
    "refreshToken": "eyJhbG..."
  }'
```

#### Session, logout and setup statuses

The refresh token travels in the HttpOnly `kb_refresh` cookie. Besides `200`
(`201` for register and setup-admin):

| Status | Route | Meaning |
|--------|-------|---------|
| `400` | logout | A body was supplied that is not a JSON object (for example JSON `""`, a multipart form or non-empty text), or `expectedUserId` is not a UUID string (see [Logout request body](#logout-request-body)). Nothing was done. |
| `401` | login | Wrong credentials or a deactivated account. |
| `401` | refresh | No cookie (`No refresh token`), or the presented token is the reason (`Invalid refresh token`): it is not a well-formed compact JWT, fails verification (signature, expiry, issuer, algorithm other than HS256, not a refresh token, malformed `sub`/`jti`/`family`), or names an unknown, reused or revoked token, or a missing or deactivated user. Sign in again. |
| `403` `registration_disabled` | register | Self-registration is closed. A read that lost its database connection never produces this answer. |
| `409` with `"code": "logout_account_mismatch"` | logout | The request named an account (`expectedUserId`) and a presented, verified bearer token or refresh cookie names another one. Nothing was revoked or audited and the cookie was kept. |
| `409` | register, setup-admin | The username or email is taken, or (setup-admin) an administrator already exists. |
| `429` | login, register, setup-admin, setup-status | Rate limited. |
| `503` with `"code": "refresh_busy"` | refresh | The rotation timed out and was rolled back. The same cookie is still valid; retrying is safe. |
| `503` with `"code": "logout_busy"` | logout | Sign-out is not confirmed and the cookie was kept: the revocation hit its deadline (nothing was revoked), or a database connection failure prevented the cookie lookup or the revocation. If the connection was lost while the revocation committed, the session may already be revoked; a later refresh then answers `401`. Retry manually; the web app offers **Retry** and keeps the user signed in. |
| `503` without `code` | login, refresh, register, setup-admin, setup-status | The request could not be served right now. When the handler itself had no database connection, the body is `{"error":"ServiceUnavailableError","message":"Service temporarily unavailable","statusCode":503}` and no cookie is set. Other layers answer an unmarked `503` on these URLs with a different body, for example the client-version check (`"error": "ai_policy_unavailable"`) or a proxy. |
| `500` | login, refresh, register, setup-admin, setup-status | Any other server error (masked body). From refresh, the route sets or clears no cookie and revokes nothing. |

Do not rely on a particular body for an unmarked `503`, and do not read the
missing `code` as "safe to retry": only `refresh_busy` promises a rollback.
From refresh, an unmarked `503` does not say the session is gone, and it does
not promise that nothing happened: when the connection is lost while the
rotation commits, the server cannot know the outcome. Keep the session and do
not retry automatically with the same cookie. A later attempt (the web app
makes one on reload) either succeeds, or answers `401` if the earlier rotation
had committed.

The same caveat applies to register and setup-admin: their unmarked `503`
does not say whether the account was created. What matters is whether
PostgreSQL committed the account, not when the connection was lost:

- **Committed**: the account exists. Try signing in. Registering again answers
  `409`, or `403 registration_disabled` once the first administrator exists on
  a closed deployment; setup-admin answers `409`. A connection failure at the
  refresh-token insert, after the account creation committed, is always this
  case.
- **Not committed** (for example the connection was refused, or lost before
  COMMIT was sent): no account exists. Once the database is reachable again,
  and if the request is still allowed (registration open or still in
  bootstrap, no administrator yet for setup-admin), the same request creates
  the account.

A connection lost while waiting for the answer to COMMIT does not tell which
of the two happened, so try signing in first.

`GET /api/auth/registration-policy` keeps answering `200` during a database
outage (registration reported as closed).

Logout answers the marked `503` when a connection failure prevented the lookup
or the revocation. Other faults there (a non-connection database error, a
configuration fault) keep the legacy best-effort `200` with the cookie
cleared, so a `200` is not proof that every token was revoked.

#### Logout request body

`POST /api/auth/logout` takes an optional JSON body that names the account
the sign-out is for (#2179):

```bash
curl -X POST http://localhost:3051/api/auth/logout \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer eyJhbG..." \
  --cookie "kb_refresh=eyJhbG..." \
  -d '{ "expectedUserId": "0b9f8a3e-5c1d-4e2a-9f3b-7c6d5e4f3a2b" }'
```

- **Unbound** (no body, a zero-byte `text/plain` body, or a JSON object without
  `expectedUserId`): the legacy behaviour, unchanged. The subject is the
  valid bearer's account, else the refresh cookie's; all of its refresh
  tokens are revoked and the presented cookie is cleared. This keeps the
  legacy exposure: with a bearer of one account and the cookie of another,
  the bearer's account is signed out and the other account's cookie is
  cleared; with only another account's cookie, that account is signed out.
- **Bound** (`expectedUserId` is a UUID): the account is a precondition only.
  It never names the subject, is no secret, and is not a CSRF defence (the
  CORS allow-list, the `HttpOnly`/`SameSite=Lax` cookie and the JSON boundary
  are unchanged). Each presented credential is verified once: the bearer as
  an access token, the cookie by signature, algorithm, issuer, `typ`, expiry
  and claim shape, without database access. A credential that fails
  verification names nobody; its unverified claims neither refuse nor
  authorize anything. Account ids are compared as UUIDs, regardless of
  letter case.
  - A verified bearer or cookie of another account: `409` with
    `"code": "logout_account_mismatch"` and a fixed message that names no
    account.
  - Otherwise, a valid bearer of the named account: all of that account's
    refresh tokens are revoked (no reuse handling runs for the cookie),
    cookie cleared, `200`.
  - Otherwise, a cookie of the named account: a live token signs the account
    out as above; an unknown token revokes nothing; a revoked token is
    reuse, which revokes and reports that token's own family only. Cookie
    cleared, `200`.
  - Otherwise (no accepted credential): nothing is revoked or audited; the
    unusable or absent cookie is still cleared; `200`.
  - The `logout_busy` and best-effort rules above apply to a bound request
    that is not refused.
- Any other body: `400`, nothing done. Whether a body was supplied is read
  from the request's framing and `Content-Type`, not from the decoded value.
  A JSON body (`application/json`) must be an object, so JSON `null`, an
  array, a string (`""` included) or a number is refused, as is an
  `expectedUserId` that is not a UUID string. Non-empty text and every
  `multipart/form-data` request (with or without fields, also an empty one)
  are refused as well. A media type the server has no parser for is
  answered with `415` before the route runs. The web app never falls back to
  a second, unbound request.

Bounds of the refusal:

- It is decided before the logout handler's first database access, so it is
  a deterministic `409` also during a database outage. Global middleware
  (request logging, rate limiting, the client-version check) is unchanged.
- "Nothing changed" means no session, audit or cookie effect: no
  revocation, no token lookup, no reuse-driven family revocation, no audit
  row and no `Set-Cookie`. The route logs one fixed line that carries the
  request's correlation id and no user id; request and error logging and
  rate accounting are unchanged.
- It tells the holder of the presented credentials whether their **signed
  subject** equals `expectedUserId`, also for an unknown or revoked refresh
  token (which `/api/auth/refresh` does not disclose). It tells nothing about
  any other account and is no account-existence lookup.
- It covers the credentials **presented on that request**. A `Set-Cookie`
  that clears `kb_refresh` is not a conditional delete: a cookie another flow
  installs after the request was sent and before its successful answer
  arrives (for example the Enterprise OIDC callback navigation, which the web
  app's cookie lock does not serialize) is still replaced.
- Deploy the server first, or together with the web app. An older server
  ignores the body and answers as for an unbound request, so a newer web app
  gets no server-side binding from it.

### Download an article PDF

`POST /api/pages/:id/export/pdf` returns `application/pdf` for a visible page.
Its `Content-Disposition` gives the Unicode download name in `filename*` and
a diacritic-folded ASCII alternative in `filename`. For example, **Guía:
instalación** downloads as `guía-instalación.pdf` or `guia-instalacion.pdf`.
Both stems are limited to 150 UTF-8 bytes; an empty stem becomes `article-<id>`.
Invisible Unicode selectors do not count toward a name: **❤️** downloads as
`article-<id>.pdf`. Combining marks in names such as **उपयोग** are retained.
The batch endpoint `POST /api/pages/export/pdf` still returns `kb-export.pdf`.

### List Pages

```bash
curl http://localhost:3051/api/pages \
  -H "Authorization: Bearer <access-token>"
```

The optional `visibility=private` or `visibility=shared` query parameter
narrows the caller-visible rows by their stored visibility, including
Confluence rows. It applies to the total and to search's substring fallback as
well as the returned items. Omitting it leaves visibility unfiltered; access
rules still apply in every case. Filter-based bulk selection uses the same
visibility condition.

#### Page date filters

`dateFrom` and `dateTo` on page lists, search requests and filter-mode bulk
operations share this exact supported ISO/RFC3339-style profile:

- A valid proleptic-Gregorian `YYYY-MM-DD` date, with four-digit year
  **0001–9999** and zero-padded month/day.
- Or `YYYY-MM-DDTHH:mm:ss[.fraction](Z|+HH:mm|-HH:mm)`, with the same calendar
  rule, uppercase **T/Z**, mandatory seconds, local hours **00–23**,
  minutes/seconds **00–59**, and an optional **1–6 digit** fraction.
  Signed UTC offsets require a colon, hours **00–15** and minutes **00–59**
  (maximum magnitude **15:59**). `Z`, `+00:00` and `-00:00` are all accepted.
  Brackets and parentheses here describe the grammar, not literal input.

Values stay raw strings: no trimming, timezone normalization or rounding.
Encode a positive offset's `+` as `%2B` in URLs; for example,
`dateFrom=2025-06-15T12:00:00%2B05:30`.
Bounds remain inclusive `>=` / `<=` timestamp comparisons. A date-only value
means midnight in the PostgreSQL session TimeZone, not necessarily UTC:
`dateTo=2025-06-15` includes exact midnight and earlier, but excludes later
times that day. Equal date-only bounds match midnight alone; individually
valid reversed bounds remain accepted and return an empty selection.
Visibility, trash rules, count-drift checks and raw cache identity are unchanged.

Invalid/out-of-profile inputs fail with `400 ValidationError` before date-filter
SQL or bulk selection/effects. Omitted fields are allowed; explicit empty or
whitespace strings, year0000/extended years, naive/minute-only/lowercase or
space-separated timestamps, compact offsets, named zones, leap seconds,24:00,
PostgreSQL keywords (`now`, `today`, `epoch`, `infinity`) and fractions longer
than six digits are unsupported. This is not acceptance of every RFC3339 or
PostgreSQL date spelling.

**Compatibility choice (#1738):** malformed dates previously reached PostgreSQL
and could return500, but not every new400 replaces a500. Previously parseable
out-of-profile inputs could succeed200 or reach CountDrift409; another
precondition could already return400 (for example, bulk sync with Confluence
disabled). PostgreSQL could round a seven-digit bulk-delete bound and select
and trash a row under the existing drift tolerance. Such bounds are now
rejected, not silently rounded; the valid-filter count-drift behavior is unchanged.

### Bulk quality and bulk sync responses (#1984)

`POST /api/pages/bulk/quality` and `POST /api/pages/bulk/sync` answer
`{ succeeded, failed, errors }`. With `ids`, every element of `ids` as
submitted gets exactly one outcome, so `succeeded + failed` equals
`ids.length`: a repeated id, or two names for one page (`7` and `007`, a
page's id and its own Confluence id), counts once per occurrence, and each
failed occurrence has its own `errors` line. Not-found and ambiguous ids are
failures. The work runs once per page: one update, and for sync one logical
Confluence `getPage` per eligible Confluence page (the client's transient GET
retries still apply). With `filter` there are no requested ids; the unit is
each page the selection returned, and the sum equals that number (not
`expectedCount`).

A page trashed between selection and update is a failure on quality
(`Page <id> not found`). Bulk sync only re-syncs Confluence pages. A resolved
page without a Confluence id, which previously appeared in neither count,
fails with `Page <id>: not a Confluence page, nothing to re-sync` and is never
sent to Confluence. A standalone page that kept a historical Confluence id was
already refused by the source check before any request and still is. A failed
page's `errors` line carries a bounded public reason (a fixed page-write or
AI-policy description, or the upstream HTTP status), never upstream response
text. The server warning includes a bounded diagnostic excerpt. `POST
/api/pages/bulk/embed` and the other bulk
routes keep counting unique pages plus rejected inputs.

### Get a Page

```bash
curl http://localhost:3051/api/pages/<page-id> \
  -H "Authorization: Bearer <access-token>"
```

The reply carries `editBase`, which describes the `title` and `bodyHtml` of
that same reply:

```json
{ "editBase": { "contentRevision": "20", "contentDigest": "<64 lowercase hex characters>" } }
```

`contentRevision` is the row's content revision as a decimal string (a 64-bit
counter, never a JSON number). `contentDigest` is the SHA-256 of the UTF-8
title, one zero byte, and the UTF-8 `bodyHtml`. The separate top-level
`contentRevision` of the lifecycle fields is read later and is not a
substitute.

### Update a Page

```bash
curl -X PUT http://localhost:3051/api/pages/<page-id> \
  -H "Authorization: Bearer <access-token>" -H "Content-Type: application/json" \
  -d '{"title":"Runbook","bodyHtml":"<p>New text</p>","version":13,
       "editBase":{"contentRevision":"20","contentDigest":"<from the read>"}}'
```

`version` and `editBase` are both optional and say what the edit was based on.
The save answers **409** `Page has been modified since you loaded it. Please
refresh and try again.` when

- `version` is lower than the page's current version, or
- `editBase` is sent, the page's content revision differs from
  `editBase.contentRevision` **and** its title or body differs from the digest
  (#2175).

The second rule catches a Confluence sync or Re-sync that replaced the content
without raising the local version. A write that moved only the revision (tags,
icon, attachments) is not a conflict, and content that was changed back saves.
A request without `editBase` is tested on the version alone, as before. With
`editBase`, access to the page is decided before either conflict is reported,
so a caller the page denies gets that denial (403) and never a 409. A
malformed `editBase` is a 400.
`editBase` is compared, never trusted: it grants nothing.

A successful reply is `{ id, title, version, source, editBase }`. Its
`editBase` describes the row as stored, which for a Confluence page can differ
from the submitted title and body (Confluence's own form is stored), and it is
the base to send with the next save of the same editing session. A client that
sent `editBase` and receives a success without a valid one (a backend replica
of the previous release during a rolling update), or cannot read the
successful response body, must read the page again and start a new editing
session before it saves again. The write may already have committed; keep the
draft rather than retrying from its pre-save base.

### Article Connections

`GET /api/pages/:id/connections` returns the article's `linked`, `section`, and
`related` groups. IDs on this endpoint are numeric `pages.id` values, serialized
as strings. Each item contains `pageId`, `title`, and a `reasons` array:

| Persisted type | Evidence on the response |
|---|---|
| `explicit_link` | `direction`: `incoming` or `outgoing`, verified against the current link content |
| `parent_child` | `direction`: `parent` or `child`, verified against the current hierarchy |
| `embedding_similarity` | The persisted numeric `score` |
| `label_overlap` | Actual shared `labels` and the persisted numeric `score` |

Related recommendations contain at most five unique targets, ranked by their
highest persisted evidence score, then numeric page ID. Reciprocal similarity
rows contribute one target with the maximum score. Direct and hierarchy targets
are not repeated as semantic recommendations. An empty response contains three
empty arrays; unavailable source pages return 404. Source and target visibility
checks precede recommendation ranking.

Deterministic relationship materialization is independent of embeddings. Page
mutations invalidate deterministic evidence in the database; the authorized
Connections and focused-local-graph read paths settle pending materialization
through the shared engine before returning results. Unchanged reads do not
rebuild the corpus, and failures are reported rather than converted to empty
groups. Semantic scores are not rewritten by deterministic-only work.

`POST /api/pages/:id/connections/events` collects authenticated panel usage:

```json
{"event":"impression","visitId":"f72f706e-a3b4-46cb-91f0-926558a03d68"}
```

The other event bodies are `{"event":"graph_launch","visitId":"<uuid>"}` and
`{"event":"connection_click","visitId":"<uuid>","targetPageId":"42","group":"related"}`.
The group is `linked`, `section`, or `related`. Requests use the shared strict
`ConnectionEventSchema`; successful collection returns `{"recorded":true}`.
Never send titles, labels, relationship explanations, scores, or article bodies
as analytics metadata. See the administrator guide for impression semantics and
the four-week adoption review.

### Search Pages

```bash
curl "http://localhost:3051/api/search?q=deployment&mode=hybrid" \
  -H "Authorization: Bearer <access-token>"
```

In `mode=keyword`, `items` pages one deduplicated list of full-text matches and
typo-tolerant title matches. No page holds more than `limit` items, each result
appears on exactly one page, and `total` counts the whole list on every page
(`totalPages` is `ceil(total / limit)`). A `page` past the last returns no items
and the same `total`. `sort=relevance` lists full-text matches by text rank,
then title-only matches by similarity; `sort=modified` and `sort=title` order
both together. The page id breaks ties.

Every search item includes `source: "standalone" | "confluence"`, taken from
the current page record in every search mode and fallback path. A named
`spaceKey` or historical `confluenceId` does not determine provenance.

Every item's `snippet` is always a string holding an HTML-safe fragment, in
every mode (keyword full-text, keyword typo-tolerant title, semantic, hybrid).
For keyword rows (full-text and typo-tolerant title) it is empty when the page
has no body text. Semantic and hybrid snippets come from the matched chunk, so
they can be non-empty for a page whose `body_text` is empty (for example an
image-only page with descriptive alt text).

1. **Text is text.** Every character of the excerpt passes once through one
   mapping (`&`, `<`, `>`, `"`, `'` become `&amp;`, `&lt;`, `&gt;`, `&quot;`,
   `&#39;`); authored `<mark>`, `<script>`, entities, quotes and control
   characters arrive escaped and render as written. The only markup is
   `<mark>`/`</mark>` where PostgreSQL highlighted a match, without
   attributes and never nested. Render it as HTML through a sanitizer that
   allows only `mark`, or strip the two tags and decode the five entities for
   plain text.
2. **Keyword full-text snippets are PostgreSQL's.** They keep the passage and
   highlights `ts_headline` selects over the unmodified page text (up to 30
   words, a limit on words, not characters; punctuation at the excerpt's edges
   can be clipped), including a partial or no highlight when the page matched
   through its title.
3. **Tag-shaped text inside the passage is shown as text.** For the page text
   `Use <br> for a line break` searched for `line`, the snippet is
   `Use &lt;br&gt; for a <mark>line</mark> break`. This is a best-effort step
   after the search itself: it is limited to 400 ms and never fails a search
   or changes its rows, their order or the total. The snippet omits such text
   as before (`Use   for a <mark>line</mark> break`) when the text cannot be
   placed with certainty (the same passage text occurs twice in the page, the
   page text is longer than 65,536 bytes or contains U+0001 or U+0002, the
   passage is longer than 4,096 UTF-16 code units, or it holds more than 64
   such tags or more than 4,096 bytes of them), when the page was trashed or
   hidden from the caller in the meantime, when it was changed so that the
   passage or its highlights for the query differ, or when the step does not
   finish. A change that leaves passage and highlights identical is shown with
   the page's current tag text; the result row itself is the one the search
   found and is not searched again. Marks inside such text appear only for
   queries made of plain terms (no `-`, no quotes, no compound words such as
   `my-widget`).
4. **Full-text matches need not have highlights.** With `simple`, `br` finds
   `alpha <br>` and `alpha -br` excludes it from the page full-text arm,
   not necessarily the separate typo-tolerant title results. Words from
   literal tag tokens in title or search text have no positions: they cannot
   supply part or all of a multiword phrase. Existing positions, including
   those of ordinary words on either side, are unchanged. The extra terms
   are [bounded](ADMIN-GUIDE.md#keyword-index-language-fts_language) and
   do not change the chunk index or snippet selection. Typo-tolerant
   title snippets (the first 300 characters of the page text) and semantic and
   hybrid snippets (the first 300 characters of the matched chunk, flattened
   from Markdown) can display such text when it falls in the excerpt, but never
   add a highlight for it. Both cuts count Unicode code points and happen
   before escaping.

In `mode=keyword`, `spaceKey`, `author`, `dateFrom`, `dateTo`, `tags` and
`aiPolicy` apply to every returned item, including typo-tolerant title
matches.

`dateFrom`/`dateTo` are validated against the [page date-filter profile](#page-date-filters)
in every search mode. Applying those bounds to results remains keyword-mode
behavior; this does not add date filtering to semantic/hybrid retrieval.

### Readiness Probe (for Kubernetes / Docker)

```bash
curl http://localhost:3051/api/health/ready
```

Readiness returns only `status`, even for administrators. Both PostgreSQL
and Redis must be available for HTTP 200:

```json
{
  "status": "ok"
}
```

If one is unavailable, the probe returns HTTP 503 with `{"status":"degraded"}`;
if both are unavailable, it returns HTTP 503 with `{"status":"error"}`.
For administrator diagnostics, use [`GET /api/health`](#health-check).

## Rate Limiting

The API enforces rate limiting:

- **Global:** 300 requests per minute per IP (default; configurable by admins)
- **Presence heartbeat:** 30 requests per minute per authenticated user, instead of the global bucket (see *Page presence*)
- **Admin endpoints:** stricter limits
- **LLM endpoints:** stricter limits (due to resource intensity)

Exceeding the rate limit returns `429 Too Many Requests`.

## Error Responses

A common error response is:

```json
{
  "statusCode": 400,
  "error": "Bad Request",
  "message": "Description of what went wrong"
}
```

For [Ordered Getting Started saves](#ordered-getting-started-saves), a
409 `guide_*` refusal contains only `{code}`. The 409 `superseded` and
`conflict` responses instead carry a choice receipt with the current
visibility and stamp. Neither format applies to input validation,
authentication or permission errors.

Common status codes:

| Code | Meaning |
|------|---------|
| `400` | Bad Request -- invalid input |
| `401` | Unauthorized -- missing or invalid token |
| `403` | Forbidden -- insufficient permissions |
| `404` | Not Found |
| `429` | Too Many Requests -- rate limited |
| `500` | Internal Server Error |
| `503` | Service Unavailable -- dependency down |
