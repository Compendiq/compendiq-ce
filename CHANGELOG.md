# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- **Space access now ends when Confluence access ends.** At each sync, Compendiq checks that a user can still see the spaces they selected in Confluence, and removes access to those they cannot. If Confluence cannot be reached or rejects the token, access stays for 3 days and then ends. Access given by an administrator or a group is not affected, and users in standalone mode are not checked. See the [Admin Guide](docs/ADMIN-GUIDE.md#space-access-follows-confluence).

  **Upgrade note:** existing editor access of users with Confluence credentials is treated as their own selection unless the audit log shows an administrator assigned it. Stop all old backends before starting the new version.

- **Seven dependencies with published advisories are updated (#2215, #2216, #2217, #2218, #2222, #2223, #2224).** They are vite 8.4.5 (GHSA-p4f5-76q4-ffq7, development and build tooling), semver 7.8.6 (GHSA-rfgr-cjwv-66j6), mammoth 1.12.3 for `.docx` import (GHSA-fp33-4hh4-xjj5), cron-parser 5.10.7 with BullMQ 6.9.0 (GHSA-r9w7-75q6-r884), es-toolkit 1.54.0 in the browser bundle (GHSA-mc5p-3gj7-h877), hono 4.13.28 in the backend and the MCP docs sidecar (GHSA-fchq-xxfc-3c5m), and the build-time postcss-selector-parser 7.1.8 (GHSA-67xj-gfww-g738). Before mammoth 1.12.3 a signed-in user could block the backend process by uploading a crafted `.docx` (#2217). BullMQ 6 no longer installs `ioredis` itself, so it is now a direct backend dependency.

  **Upgrade note: BullMQ 5 to 6 needs no Redis migration.** An upgrade, a rollback and a mixed fleet of 5.x and 6.x replicas on one Redis were rehearsed without a duplicate scheduler iteration or a lost schedule. Upstream BullMQ does not state whether mixed fleets are supported.

- **The HTML parser parse5 is updated to 8.1.1 in the backend and the MCP docs sidecar (#2221).** This fixes GHSA-wp8c-jm64-5g84. A page with two unpaired low surrogates in a row could not be converted or imported; it now is, with the text kept. Stored pages and the content sent to Confluence keep their format.

  **Upgrade note: settle pending page writes first.** The new parser reads some rare HTML differently, for example an encoded carriage return (`&#13;`) between table tags, four or more identical formatting elements nested inside one of the same name with other attributes, or `template` content in SVG. The next sync may update such a page once. Before upgrading, drain the old backend with the quiescence procedure and reconcile every pending page write (restores, relocations, creations) on the current release; `GET /api/admin/page-write-recovery` lists them. Otherwise recovery of such a page can be refused with 409 `intent_restore_target_changed`, `intent_terminal_evidence_mismatch` or `intent_local_identity_changed`. The page then stays blocked locally, although Confluence already holds the version of a restore, and can only be recovered on the previous release after fencing the new backend, which has not been rehearsed. Steps: [Admin Guide](docs/ADMIN-GUIDE.md#before-the-upgrade-to-parse5-81-settle-pending-page-writes-2221).

### Changed

- **The settings API can fence older Getting Started choices after loss of local history (#2237).** One signed-in ordered client can recover its next explicit choice and retry a lost reply without guessing from the displayed value. The web app still sends untagged saves. Fence all old backends before the upgrade or migration 171, then separately drain or fence untagged traffic before relying on ordering. After any guide recovery, never roll back to a server without #2237. Even the stamp-aware #2231 server rejects the retained recovery marker: affected settings GETs omit `guideStamp` and saves with `dismissed` or `completedAt` (including **Dismiss guide**) fail with 409 `guide_state_invalid`. Keep old writers fenced and roll forward to recovery-capable readers and writers. Never strip metadata. See the [API guide](docs/API.md#ordered-getting-started-saves).

- **Getting Started visibility saves can be ordered and confirmed (#2228).** `PUT /api/settings` accepts an optional `onboardingState.guideAction` and confirms the committed visibility and order. `GET /api/settings` can return a `guideStamp`. The web app still sends untagged saves: ordinary first completion hides the guide, but an explicit reopen keeps the completed checklist visible until **Dismiss guide**. For all clients, the first non-null `completedAt` is kept; even `null` no longer clears it.

  **Upgrade note: no mixed backend writers.** Stop, drain and remove all old writers before **any** upgraded settings write. Never roll back to old writers over stamped data. See the [Admin Guide](docs/ADMIN-GUIDE.md#upgrade-procedure).

### Fixed

- **Recording completion keeps a reopened Getting Started guide open (#2231).** Even when a tagged completion matches the latest visibility stamp after reload, the server preserves the saved choice. First completion still hides the guide when no choice was saved. Stop all old backends, including the last recovery process and stamp-aware servers from before this fix, before starting the upgrade or migration 171.

## [0.11.1] - 2026-12-14

### Fixed

- **Bundled web search starts cleanly without a public contact (#2208).** Wikipedia and OpenStreetMap stay off until an admin saves a public HTTPS contact page under **Settings → System → Integrations → SearXNG**. Changing or clearing the address briefly restarts search. Search providers may receive the address in request headers.
- Direct search requests and health checks no longer trigger missing client IP errors. Requests from trusted proxies still require a forwarded client address.

**Upgrade:** Update the Compose file alongside the images to enable the shared `searxng-config` volume. If you set `SEARXNG_URL`, manage the contact on that search service instead.

## [0.11.0] - 2026-12-13

### Added

- **Restoring a version to Confluence recovers details an older sync left out, and says when it could not (#2146).** Code block titles and options, status and table of contents options, emoticons and link targets that a version saved before v0.10.0 does not hold are recovered from Confluence's own copy of that version when Compendiq can prove they belong to it. Otherwise the version is restored exactly as saved and the restore notification says which details were left out, or that the version could not be checked. Versions saved before this release, and Local versions, have no record to check against and are restored as saved with that notice. The restore reply gains an optional `carrierWarning`. A restore that stays local never contacts Confluence, also when the integration is switched on while the request runs. Migration `167` adds `page_versions.source_storage_sha256` and the `page_restore_recovery_inputs` table, which holds page content until its restore settles and is part of a backup. A backend of the previous release refuses to recover a restore reserved by this one (`intent_restore_derivation_unsupported`) and leaves it for a backend of this release.

- **Page-write failures and version restores report less of what the database and Confluence said (#2146).** A database error in a page-write transaction is logged and recorded with its SQLSTATE and the constraint, table and column it names; the server's own text, which can quote the row, is no longer written and stays in the PostgreSQL server log. With `OTEL_ENABLED`, a PostgreSQL span that ends in error exports a fixed status message. When Confluence refuses a version restore, the message shows the HTTP status and a fixed sentence instead of Confluence's reason, which is in Confluence's own log; other Confluence errors are unchanged.

  **Upgrade note: version restores to Confluence follow no redirect.** If the Confluence address stored for a connection only works through a redirect (for example `http://` that redirects to `https://`, or a moved context path), a version restore is now refused with a message that says so; no update is sent and the live page is not changed. Store the final address under Settings → Confluence. Other Confluence requests still follow redirects. A restore of a version that has no stored record to check against makes one extra read of the page before it is sent.

- **Stored page versions now expire by age in Community Edition (#2118).** Versions older than the window are removed by the daily maintenance run. The default is 90 days (range 7–3650); on Community, set `RETENTION_PAGE_VERSIONS_DAYS` before the first run after the upgrade, or use `PUT /api/admin/settings` with `{"pageVersionsRetentionDays": N}`. The *Retention windows* screen under **Settings → Governance → Data & Compliance → Retention** belongs to the Enterprise Data & Compliance area: the page-version window is shown there but not applied. A value of 0 does not switch the rule off. Age counts from when Compendiq stored a version, or from its Confluence edit time if that is later. Local versions are included and cannot be recovered once removed, and a page's only stored version can expire. Kept whatever their age: versions a frozen baseline refers to, every version of a page with an unfinished write, and Confluence history entries whose content was never downloaded. The per-page limit (`RETENTION_VERSIONS_MAX`, default 50) still applies, and it now also leaves pages with an unfinished write alone. On Enterprise the age of page versions is governed by the Page Versions policy under Data Retention Policies.

  **Upgrade notes.** The first maintenance run after the upgrade removes every version older than the window, so set the window first if 90 days is too short. Before starting this release, stop every backend of the previous release (its timers and background workers run in that process) and make sure it cannot reconnect, then confirm that the application's database role has no session left in `pg_stat_activity` other than your own. If you cannot tell old sessions apart, stop all backends for the upgrade. A previous-release backend that is still connected can prune the history a pending restore or a frozen baseline depends on, and the migration of this release waits behind its delete. A restore that was already pending at the upgrade and whose version was pruned before it stays refused (`intent_restore_target_unavailable`). Run the same edition on every backend that shares a database. Details and the session query: ADMIN-GUIDE, "Background Job Queue (BullMQ)", `page_versions_retention_days`.

- Article PDFs print and preserve Armenian, Georgian (including Mtavruli), and text symbols such as ✔ ✘ ☑ ➜ ❤ in searchable text. Fonts are bundled and loaded on demand; shaping, bidirectional text and emoji rendering remain deferred (#1970, #2033).

- **Bulk user import hands over passwords whose invitation email was not confirmed (Enterprise, Compendiq/compendiq-ee#313).** Each invited row (no `initialPassword`, `sendInvitation=true`) now gets its invitation email attempted, waiting at most 15 seconds per email. When an email is not confirmed as sent, the import dialog shows that user's CSV row, username and temporary password once, with an optional plaintext CSV download, and asks before it closes. One import can invite at most 50 users; a larger file is refused before anything is written. If the server's answer does not reach the browser, the dialog says the result is unknown and that accounts may have been created, and nothing is retried. A browser tab loaded before this version must be reloaded to import invited rows.

- **Administrators can read what the search text repair job is doing and which pages it left unrepaired (#2115).** `GET /api/admin/body-text-backfill` returns the job's condition (not started, running, no progress, paused, retrying, waiting, complete, or a stored state that is not valid) and the ten latest failed attempts, each with a fixed code and the times it failed and was recorded; a run that ended with `parser_heap_limit`, `state_invalid` or another failure is now visible there, in both queue modes, and no longer only in the backend log. `GET /api/admin/body-text-backfill/pages` lists the pages a pass left as they are, with the reason and, for pages that are not in the trash, the title; each answer says whether the list is known to match the pages, which it is not until a pass of this version has run after the upgrade. Neither route returns page text, and both are for administrators only. A settings panel for them follows separately. See *Search text repair* in `docs/ADMIN-GUIDE.md`.

- **Administrators can request a new pass of the search text repair job, and every reason a page is left unrepaired now has a documented way out (#2116).** `POST /api/admin/body-text-backfill/pass` starts a full pass in the backend that receives the request, so a page is checked again without waiting for the job's own schedule (a day after a pass that listed a too-large page, otherwise up to 30 days). It answers `202` with the pass number when this request started the pass, `409` or `503` `pass_not_started` with a fixed reason when it did not (for example because a run holds the job), and `503` `pass_unknown` when the backend could not confirm it; no answer says which backend holds the job. Requests are audited. The Admin Guide lists, per reason, what changes a listed page: keeping fewer versions for `page_too_large` (`RETENTION_VERSIONS_MAX` and, on Community Edition, the age window of #2118 are each one value for the whole installation; the two limits of 200 copies and 64 MiB stay fixed, and a page still over a limit has no remedy of its own), an ordinary save for `identity_conflict` and `unindexable`, and nothing through the job for a page held by a baseline-linked version or a frozen page. No remedy writes search text directly: the next pass checks the page again and decides.

- **Administrators can read the search text repair job and request a pass in the app (#2115, #2116).** Settings → AI Models → Search text repair shows what the job is, the failed attempts it recorded (each with the time the backend reported and the time the database stored it), the pages left unrepaired with a link to each page and what changes it, and a button to request a new pass. The list is read only on your own action and says when it was read; it says when it may not match the pages.

### Documentation

- [Accepted ADR-028](docs/ARCHITECTURE-DECISIONS.md#adr-028-complex-text-in-pdf-exports) selects PDFKit for a future article PDF writer. Article and analytics exports are unchanged (#2033).

### Changed

- Running the workspace development tools now requires Node.js 22.19.0 or later. `npm run lighthouse` writes reports to `.lighthouseci/reports/` instead of uploading them to public storage (#2059).
- Updated React Router and the TypeScript lint toolchain to pick up their routing and glob-matching security fixes (#2058, #2165, #2166).
- CE maintainers review newly selected npm releases for a minimum age of 24 hours and verify their registry integrity. Ordinary installs from the lockfile have no automatic cooldown (#2060).
- Server HTTP spans redact credential-bearing Enterprise query parameters in the application; this does not require a collector rule (#2060).
- Collaborative editing closes unresponsive connections after two unanswered heartbeat probes so a dead tab cannot keep a room active indefinitely (#2168).

- The page-write transactions that start through the two page-write admission helpers now always run at the READ COMMITTED isolation level, also on a database whose default is stricter: the general helper since #2127, and the bounded helper that records a collaborative Save's failure marker, renews its lease and decides its loss since #2132. The bounded helper also lets the server end a transaction that sat idle for its deadline. Transactions that other code opens on its own connection keep the database default. On a default PostgreSQL installation nothing changes.

- The backend container's default memory limit is 2048m instead of 1024m (`BACKEND_MEM_LIMIT`). 1024m is documented as the minimum. An existing `BACKEND_MEM_LIMIT` in `.env` keeps its value. The documented minimum host RAM is 6 GB instead of 4 GB.

- Developer tooling, eval image-corpus builder (#2057): pinned rebuilds compare a rebuilt image whose bytes differ from the committed one by its decoded pixels, so a byte difference alone is no longer a mismatch (Pillow's bundled zlib differs between macOS and Linux), refuse there image encodings the builder does not write (alpha, transparency, 16-bit, animation), accept reviewed upstream drift only as exact pairs in `tools/eval-corpus-images/accepted-drift.json`, refuse an uncommitted or inconsistent corpus, and never write the corpus: a failed run leaves its output in `corpus-de-images.staging/`. Every writing run refuses a corpus, staging or `.previous` path that is a symbolic link, overlaps another, or is the same directory under another name. `--update` replaces an existing corpus only when git shows no modified, untracked or ignored file under it both before fetching and at promotion, refuses without usable git, and moves the replaced corpus to `corpus-de-images.previous/` instead of deleting it; an over-budget `--update` still exits 1 after promotion, and when it replaced a corpus it is undone by restoring from `.previous` (a first build has nothing to restore). PR Check now runs the builder's offline Python tests (job `Eval corpus tools`), which the 0.9.x soupsieve entry said no workflow did; the builder itself is online, and every rebuild fetches from Wikimedia. The vendored corpus, its labels and the fixture digest are unchanged.

- A failed invitation email no longer writes the SMTP error to the server log; the log line names only a known transport code and SMTP status, if any (#1737, Compendiq/compendiq-ee#313).

### Fixed

- Enterprise administrators no longer see a false warning that the Enterprise UI is disabled when loading the app.

- **Routes registered by the Enterprise plugin answer errors through the application's error handler, like every other route (Compendiq/compendiq-ee#379).** The handler is now installed before the Enterprise plugin registers its routes. On those routes, invalid input is answered `400` with `error: "ValidationError"` naming the field, the `error` field uses the application's names (`ConflictError`, `ForbiddenError`), an error's `code` is sent only if it is one of the public codes, and server errors are recorded in the error log. Community routes are unchanged.

- **Sign-out that the server could not confirm now stays on screen as a notice with Retry and Dismiss, also after a reload, instead of a 4-second toast (#2182).**

- **Keyword search snippets show tag-shaped text (#2111).** A page whose text reads `Use <br> for a line break` was shown as `Use   for a line break` in keyword results. The snippet now shows such text as written wherever it can be placed with certainty in the passage PostgreSQL selected; the passage and its highlights are unchanged. This is done after the search itself, for at most 400 ms, and never fails or changes a search: a page longer than 65,536 bytes of text, a passage that occurs twice, a page changed, trashed or hidden in that moment, or a busy database keep the previous snippet. A word inside such text is highlighted only for queries made of plain terms. Words inside tag-shaped text are still not searchable: `br` alone does not find that page, and `-br` does not exclude it. See `docs/API.md`.

- **The `body_text` repair job now runs on a backend started with Node's `--max-old-space-size` (#2117).** On such a backend (the flag itself or `NODE_OPTIONS`) the job refused to parse and repaired no page. It now parses in a separate process whose memory bound does not depend on the backend's settings and which receives none of the backend's secrets. To start a pass the job needs 224 MiB of free JavaScript heap in the backend; with less it logs `parent_heap_limit` and changes nothing. A page at the job's limits (200 history copies with 64 MiB of corrected text, also beside a column of 32 MiB) is now processed with a peak of about 800 MiB of the backend container's memory instead of about 970 MiB, measured in the production image under the 1,024 MiB minimum on arm64. History texts are sent to the database as separate values, so the memory a repair needs no longer depends on how many quotation marks or backslashes the texts contain.

- **`POST /api/embeddings/process` and `/api/embeddings/retry-failed` end an open SSE response with one terminal event (#2039).** When the scan backed off because another embedding lease or a global re-embed was active, the stream ended after `started` with no outcome. It now ends with an `error` event (`alreadyProcessing: true`) carrying a fixed message, and a stream never carries more than one terminal event. The 409 pre-check, the `reset: 0` JSON answer and a disconnected observer are unchanged. Lease and interlock behaviour is unchanged.

- **A database outage is reported as an outage on sign-out, registration and first-admin setup (#2154).** While the backend has no database connection, `POST /api/auth/register`, `POST /api/setup/admin` and `GET /api/health/setup-status` answer `503 Service temporarily unavailable` instead of `500` or `403 registration_disabled`, and the backend keeps running when the connection drops during a registration or setup request. Sign-out no longer pretends to succeed: it answers `503 logout_busy`, keeps the session cookie, and the user menu says sign-out did not complete and offers **Retry**, which signs out once the database is back. A sign-out and its Retry act only for the account that asked; if another account reached the tab meanwhile, nothing is sent or cleared for it. A refresh that fails for a server-side reason other than a lost connection answers `500` instead of `401`, so it no longer signs the user out; refresh tokens that are not a well-formed compact JWT, declare another algorithm than HS256 or carry malformed identifiers are rejected with `401` before any database access. The registration or setup `503` does not say whether the account was created: if PostgreSQL committed it before the connection was lost, the account exists (try signing in; registering again is refused); if it did not commit, the same request succeeds once the database is back and registration or setup is still allowed. A lost answer to the commit does not tell which, so try signing in first; a failure at the later refresh-token insert happens after the account was committed.

- **An editor opened before a Confluence sync can no longer save over what the sync brought in (#2175).** A sync or Re-sync of a page without a local edit replaces its title and text but leaves the local version number unchanged when that number is already at or above Confluence's. The save checked only that number, so it published the older text to Confluence as the next version and the upstream change was lost in both places. The editor now also sends back a fingerprint of the title and text it opened, and the save is refused with *Version conflict detected* when the page no longer holds that title and text; **Reload** keeps the draft as before. Tag, icon and attachment changes do not cause a conflict. `GET /api/pages/:id` and the `PUT` reply carry the new optional `editBase` field; API clients that do not send it keep the version check alone. During a rolling update the check applies once the page was opened on this release and the save is handled by a backend of this release.

- **A scheduled sync no longer discards a local edit without a Version History copy when Confluence's version has not changed (#2091).** When the Confluence-wins policy replaces a local edit and the page's Confluence version equals the last synced one (for example after a standalone period, or while an upstream edit is still inside the 24-hour re-fetch window), sync now stores the edit as **Local** history and moves the page's version number past it, as Re-sync and an upstream version jump already do. If the copy cannot be stored, the page keeps its edit, still receives its AI policy and restriction updates, and counts as a failed page in the sync log. Pages without a local edit are refreshed as before.

- **Links whose target holds `/>` keep their target, and content after a self-closing macro or paragraph is kept (#2147).** Reading Confluence storage, a `/>` inside a quoted link target (a page title, an attachment filename, an anchor) no longer cuts the target short, and an empty element written as `<x/>` (a table of contents, an empty paragraph, any macro without parameters) no longer swallows the content after it. Saving such a page now writes the target Confluence holds. A page that was synced before this release keeps its old reading until its next sync; until then a save that would send a target cut short is refused with a message to sync the page (or, when the same text also is another link's genuine target, to edit the link in Confluence). Page relocation and version restore also refuse a page, attachment or anchor link whose target ends an element the way a cut target does, unless the live page holds that very link. **Not healed:** content an earlier reading already dropped from a page synced before this release (for example the blocks after a self-closing table of contents) is still missing until the page is re-synced, and a save before that deletes it in Confluence. Converting storage with a long run of spaces inside a tag no longer takes seconds. Version restores reserved before this release are recovered with the bytes they were reserved with.

- **Take Confluence no longer applies a queued version to a page whose Confluence binding changed (Enterprise, Compendiq/compendiq-ee#354).** Each queued conflict version now records the page's Confluence binding. Take Confluence refuses, without changing anything, when the page is in the trash, is no longer a Confluence page, or was moved or re-bound since the version was queued, even to the same Confluence page ID. When it applies a version, it first saves a local edit in Version history and records the queued Confluence version, so the next publish sends the right version number. **Upgrade note:** conflicts queued before this upgrade cannot be applied with Take Confluence; their content stays visible for manual reconciliation and Keep local removes them. During a rolling backend update, hold Take Confluence until replicas running the previous version have drained.

- **A collaborative Save recovered as applied is no longer overwritten by the next editing session (#2127).** Reconciling such a Save, or an editor save of a Confluence page, now ends the page's collaborative document in the same transaction. Open editors of that session keep their text as a read-only draft with **Download draft**; the next editor starts from the published page. Reconciliation sends the notification to open editors after it has committed and does not wait for it; its answer still waits for the usual page-cache invalidation.

- **Editors can no longer keep changing a page once the backend process running its collaborative Save has stopped renewing that Save for 30 seconds (#2132)**, for example because the process died, lost its database connection or stalled. Their next edit, join or periodic sync is refused, unless the Save has finished meanwhile, and the page shows the read-only draft of a Save whose result is unknown until the Save settles or an administrator reconciles it. The Save itself is never stopped by this and completes if it can. A Save that keeps renewing keeps the page editable however long it runs. A tab that was switched to the read-only draft keeps it even when its own Save then succeeds; opening the current version starts a new session, which is editable if the user may still edit the page. Saves started by a version without this change are not covered; see the upgrade checks in the immutable-page baselines runbook.

- **Backend shutdown no longer waits for open page-presence and bulk-progress streams (#2134).** With a page open in any browser tab, a stop or restart waited the whole shutdown deadline (`SHUTDOWN_TIMEOUT_MS`, 50 s by default) and exited with code 1 before the database pools were closed. These streams are now ended when shutdown begins, the browser reconnects by itself, and the process exits 0. A bulk job whose progress stream is ended this way keeps running. AI answer streams, embedding runs and backup downloads are still allowed to finish, as before.

- **The page-presence heartbeat limit is counted per signed-in user instead of per client address (#2133).** Several users behind one address or reverse proxy shared one budget of 30 heartbeats per minute and got `429`, so presence entries could flicker. Each user now has that budget; it is shared by the user's tabs and pages.

- **A default Community install no longer logs browser console errors from routine requests (#2133).** `GET /api/llm/usecase-default` answers an unassigned use case with `200` and null values when asked with `unassigned=empty` (the app does; requests without the parameter are answered as before), the Community backend answers `GET /api/client-inference/policy` with the inactive policy instead of `404`, and the app no longer sends `GET /api/admin/license` for logged-out or non-admin users on the Community edition. The license route itself is unchanged and stays administrator-only.

- A vision check that receives completed inline `<think>` reasoning without a visible answer now leaves image support unconfirmed. Use Re-check to test again. An empty `stop` completion with only a separate `reasoning_content` field still counts as text-only (#2021).

- **SMTP `secure` follows `SMTP_SECURE` when no `smtp_secure` row is stored (#2011).** Previously, once any other `smtp_*` row existed (for example after saving only the host), `secure` was `false` on every load even with `SMTP_SECURE=true`, so a save that did not include `secure` silently dropped implicit TLS. Behaviour change at boot: a deployment that sets `SMTP_SECURE=true`, has at least one stored `smtp_*` row and no `smtp_secure` row now connects with implicit TLS (it connected without it before). A stored `smtp_secure` row still wins in both directions; saving from the admin UI always writes it. Set the row to `false` (save with the TLS toggle off) if the server only offers STARTTLS.

- **Bulk quality and bulk sync now report every requested id (#1984).** `succeeded + failed` equals the number of submitted ids (the number of selected pages in filter mode). A page trashed between selection and update fails on quality with `Page <id> not found`; a page without a Confluence id in a bulk sync, which was dropped from both counts, fails with `Page <id>: not a Confluence page, nothing to re-sync`. A repeated id or two names for one page count once per occurrence; the work still runs once per page. A failed sync page's error line now carries a bounded reason (page-write refusal or upstream HTTP status) instead of the raw upstream message. Bulk embed and the other bulk routes are unchanged.

- **A backup download returns a JSON 503 without an attachment when `pg_dump` fails before producing output (#2004).** The response gives the cause without exposing stderr. A failure after bytes reach the client still cuts the download off.

- **Setting a page's AI policy to `none` no longer risks a deadlock with an embedding-model migration step (#1981).** The policy write read and row-locked `pages` before it deleted the page's vectors from `page_embeddings`, while the shadow migration's start, swap, abort, rollback and cleanup lock `page_embeddings` first and then `pages`; the two could block each other and PostgreSQL aborted one side (`40P01`), which could fail the policy change with a 500. A policy write to `none` now locks `page_embeddings` and then `pages` (ROW EXCLUSIVE, as embedding publication does) before it first touches `pages`. Changes to `all` or `local_only` take no additional lock on `page_embeddings`. Other paths that can delete derived AI state (page saves and label writers that land on `none`, Confluence sync, deferred ingestion) are unchanged.

- **Page saves, label writes, Confluence sync, Notion import and recovery that remove a page's derived AI state no longer risk a deadlock with an embedding-model migration step (#2153).** These writes locked `pages` (a read or a row lock) before they deleted the page's vectors, while the shadow migration's start, swap, abort, rollback and cleanup lock `page_embeddings` first and then `pages`; PostgreSQL could abort the write with `40P01`. Every write that can remove derived AI state now locks `page_embeddings` before anything else; a policy change to `none` (#1981) takes that lock first too. While a migration step holds or waits for its exclusive lock on the vectors, such a write waits at that first step: the step's five-second timeout applies per lock acquisition attempt, and once the step obtains the lock the write can wait until the step's transaction ends. Ordinary saves and policy changes to `all` or `local_only` take no lock on `page_embeddings`. The first lock of the other writes is compatible with a running index build, so they wait for the build only when they delete vectors; a policy change to `none` waits for the build before it checks the page or authority (even if it is then refused), and a write that starts after a migration step has queued behind the build waits behind that step. The Enterprise policy cascade keeps its previous order until it adopts the same lock.

- **A database outage no longer signs users out on reload, and sign-in answers 503 instead of 500 (#2013).** While the backend has no database connection for the request (PostgreSQL stopped or unreachable, a connection refused for capacity, or the backend's own pool exhausted), `POST /api/auth/refresh` used to answer `401`, which the web app reads as "session gone", and `POST /api/auth/login` answered `500`. Both now answer `503` with the fixed message `Service temporarily unavailable` and no `code`. The web app keeps the session on that answer and does not present the cookie again until the page is reloaded; a reload after the database is back restores the session without signing in. Rate limiting on sign-in is unchanged. One limit: when the connection is lost at the instant a refresh is committed, the server cannot know the outcome and answers the same `503`; the next reload may then ask for a new sign-in. Sign-out, registration, first-admin setup and SSO sign-in keep their previous behaviour during an outage.

- **The first save of a Confluence page synced before v0.10.0 keeps its code titles and options, status and table-of-contents parameters, page, attachment and anchor link targets, and emoticons (#1953).** Such a page stored its HTML without them, so a Save, a draft publish or an AI Improve Accept deleted them in Confluence. These writers now take each one back from the page's stored Confluence storage, but only where it is proven to be the same element at the same place, unchanged by the edit and not already set. A collaborative room opened for the first time after the upgrade is seeded with them. Each writer logs `Confluence carriers reconciled (#1953)` with counts only. Not recovered (maintainer decision D9): version restore; a collaborative Save from a room created before the upgrade, which logs `collab.commit_carriers_unproven`; pages edited locally, pages with a collaborative document or a draw.io diagram; empty, repeated or ambiguous blocks. Other limits: a page whose storage the two readers read differently anywhere (for example a self-closing table of contents, or a blog-post, space, shortcut, content-entity or URL link with a body) recovers nothing, nor does a page with nested task lists. A container whose child blocks were added, removed or reordered recovers nothing inside it. A link is recovered only when no other link shows the same label or goes to the same target, and only while its own anchor is still there. If a room appears or the page is edited during a Save, the Save answers 409 and its retry writes without recovery. An AI Improve Accept whose recovered value spells the suggestion's own placeholder code is refused (422) before anything is sent. **Re-sync**, **Pull from Confluence…** or **Force Re-sync All** restore the carriers to the stored HTML while Confluence still holds them; after a save that wrote the page without them, only Confluence's page history does. No migration or backfill runs: nothing changes for a page until one of these writers saves it, and reverting the release leaves already-published pages readable and editable as they are.

- **A code block's title and options survive AI Improve (#1958).** On Improve, a code or Mermaid block with a title (`data-title`) or other options (`linenumbers`, `collapse`, `theme`, … in `data-macro-params`) carries them in a `[[[CODE-META …]]]` line the model echoes above the fence, also when the block opens a panel or a task item, and the whole block stays inside that panel or task. On Accept they are given back from the page's stored body, never from the echo, and only to a block whose language and code the model left exactly as they were; an edited, added, duplicated or swapped block is saved without them, and two blocks with the same language and code keep them only when both carry the same ones. Blocks that cannot travel this way (in a table cell, blank, over a bound, past 1,000 per page) are frozen and kept as they are, under placeholder tokens that carry a random code made for each suggestion, so text a page writes itself can never stand in for them; image and macro placeholders keep the numbers they had, and in suggestions made after this update no placeholder is read as the start of a longer word. When the model drops, repeats, moves or quotes such a block's placeholder, the suggestion is refused instead of losing or duplicating the block or saving the placeholder in the page's text (run AI Improve again, or edit the page), and text that is not a stored AI Improve suggestion is refused on a page with such blocks. An answer that Accept would refuse is never cached, and a cached answer is checked against the page again before it is shown, so running AI Improve again asks the AI anew. **Suggestions made before this update** (stored ones you have not applied yet) are refused on a page that has any code block with a title or options: run AI Improve again. On other pages they apply exactly as before. Accept now names the suggestion you selected, and only that one is marked applied. A media placeholder spelled inside a code sample is no longer replaced with the medium; media whose placeholder the model moved into a discarded container (an index block, a summary, a status badge, …) is appended instead of being lost; and a stray `[[[CODE-META …]]]` the model put into a heading or a sentence is removed without the words around it. Confluence and standalone pages alike. Database migration 161 records which version of AI Improve produced a stored suggestion and its code.

- **Confluence links to a space, a blog post, a shortcut, a content id and a URL survive an edit (#1955).** These `ac:link` kinds (`ri:space`, `ri:blog-post`, `ri:shortcut`, `ri:content-entity`, `ri:url`) were imported as plain text, so the next Save, restore or Improve deleted the link in Confluence. They are now links in Compendiq and are written back with their attributes and body; a target spelled with `&lang;` or `&rang;` keeps the character Confluence stores. A Save that would write one of these links back with a different target than Confluence holds (for example a stored value with a literal `/>` inside it, or a line break in a title inside an info panel) is refused with **422** before anything is sent; edit the link in Confluence and sync the page. A `ri:url` link to an `http:`, `https:` or `mailto:` address opens that address; the other kinds do not navigate inside Compendiq. A page synced before this release shows these links as text until it is synced from Confluence again.

- **A Confluence link whose body is an image survives an edit (#1954).** The editor used to lift the image out of its paragraph and drop the link, so the next Save deleted it in Confluence. The image now carries its link (`href`, and for a web `ri:url` link its class carrier) in the editor, read mode and collaborative documents, and the Save writes the `ac:link` back around the `ac:image`. The image still moves out of its paragraph as any image does, so a link body holding several images, or an image and text, becomes one link per piece. Read mode now uses the editor's image schema, so copying an image out of read mode keeps which Confluence attachment or external image it is; a linked image follows its link there instead of opening the zoom view. Links already lost in a collaborative room come back after a re-sync of the page.

- **A Confluence link around inline code stays one link (#1954).** The editor's inline code excluded every other mark, so a link whose text was code lost its link on Save, and a link mixing code and text was split into two links around the code. Inline code now excludes only itself in the editor, read mode and collaborative documents, so the link stays on the code; bold, italic and the other marks can now be applied to inline code too. A linked code span is `` [`code`](link) `` in Markdown; linked code that itself holds a backtick is written as escaped link text in the Markdown used for quality scores, tags, version summaries and diagrams. AI Improve, sub-pages included, sees and applies linked code exactly as before, with its existing limits (see #723).

- **A Confluence link holding a line break stays one link through a collaborative Save (#1954).** Collaborative documents keep formatting on text only, so the line break lost the link and the Save wrote two links in its place. The room's HTML now joins the two halves of a link around one or more line breaks when they carry exactly the same link, so Confluence gets one link again; links to different targets are never joined. Two deliberately separate links to the same target separated only by a line break become one after a collaborative session, and a line break at the very start or end of a link stays outside it.

- RTF extraction drops ignorable `{\*\…}` destinations it does not keep, so bookmark names, `HYPERLINK "url"` field codes and TextEdit's `;;` colour-table residue no longer reach the extracted text; a hyperlink keeps its visible result text, and text-box text (`\shpinst`, `\shptxt`) is kept without its shape properties (#1967).

- **Markdown import keeps GFM table column alignment, and an aligned table survives the editor and the Confluence write-back (#1956).** The import sanitiser dropped the `align` attribute marked emits for `:---`, `:---:` and `---:` columns. It now keeps `align` on `th`/`td` only, with `left`, `center` or `right`, and `style` and every `data-*` attribute stay stripped. `tableCell` and `tableHeader` carry an `align` attribute in the collaborative and the frontend schemas and render it as `align="…"` (header cells included, through a stylesheet rule). Confluence write-back writes `style="text-align: …;"` on the cell and `confluenceToHtml` reads it back, byte for byte for a cell that already carries it; an ambiguous style (duplicate, quoted, custom property, upper-case property, a priority other than a lower-case `!important`, a bracket, brace or unbalanced parenthesis) is never read and never rewritten. AI Improve is unchanged: alignment survives it as far as the stock GFM table rule expresses it, per column from the header row; when that rule emits a GFM table, a body cell aligned differently from its column header takes the header's alignment on Accept (a table it keeps as raw HTML, such as an editor table, keeps each cell's own alignment on an unchanged answer), and what that rule mangled before (a pipe inside a cell, a table inside a panel) it still mangles. Every other Markdown conversion is unchanged. The restore storage derivation records this as the `cell-align` feature.

- A Save of a Confluence page no longer uploads the cached draw.io preview PNG of its diagrams (collaborative Save and `PUT /api/pages/:id`): `planLocalImagesForConfluence` skips every image inside a `.confluence-drawio` wrapper, so a page with only diagrams reserves `collab.commit.confluence` instead of `.media`, adds no attachment version, and a missing cached preview no longer refuses the Save with `pasted_image_unavailable` (#1935).

- RTF extraction takes the file's bytes (`rtfToText(bytes: Uint8Array)`), so already-decoded text can no longer be corrupted by the UTF-8 re-decode. A raw non-ASCII character after a backslash or inside a `\ucN` fallback is skipped whole instead of leaving U+FFFD, and the cp949 private-use rows `C9`/`FE` are documented (#1960).

- Recovering a local delete (`pages.delete.standalone`, `pages.delete.local`, `pages.bulk.delete.local`) no longer hangs when the reconciling pod hosts a writable collaborative room: the 4404 `committed_delete` close now runs after the settlement COMMIT instead of inside the transaction that holds the page lifecycle lock. A rolled-back settlement closes nothing and keeps `collab:active`, so the administrator's retry closes the room; one failing room close no longer skips the other pages of a standalone multi-page delete. A crash between the COMMIT and the close, or a COMMIT whose acknowledgment is lost, is not retried: open sockets close on disconnect and a fresh join answers 4404 (#1923).

- RTF extraction keeps line breaks written as a backslash followed by a newline (`\`+LF, CR or CRLF), as TextEdit and `textutil` write every paragraph, instead of running the lines together (#1966).

- Hard-deleting a page with an open collaborative editor no longer leaves its writable room admission open: after the 4404 `committed_delete` close, a peer pod's tombstone, the last writer's disconnect or a deferred release retry, the room releases the admission once the release transaction proves the page row gone, so the page id stops answering `409 collab_session_active` and the hosting runtime can drain for quiescence. Any other flush failure still keeps the admission (#1922).

- Wide article PDF tables no longer wrap fitting carried header text twice per band; text placement and borders are unchanged (#1959).

- Runtime quiescence no longer waits forever when its only blockers are collaborative rooms held by their page's own Save whose Confluence write failed after dispatch: after a 30 s bound `POST /api/admin/page-write-recovery/runtime/quiesce` answers `409 runtime_quiesce_blocked_by_collab_commit` naming the intents, `403` if the administrator lost authority, or `503 runtime_quiesce_classification_unavailable` if the check could not finish. The gate stays closed and nothing is released or acknowledged; terminate the process and fence it with `verified_local_termination` (#1934).

- Article PDFs print imported table captions above the first row and separate words in adjacent paragraphs, list items, line breaks and nested cells (#1969).
- ODT files written with the standard prefixes no longer return text that was deleted under change tracking; inserted text is kept (#1968).
- ODT files that bind the OpenDocument namespaces to other prefixes or use a default namespace now extract their text, and text deleted under change tracking stays out under any prefix (#2113).
- RTF extraction no longer turns a source line wrap into a line break: a paragraph that LibreOffice wraps in the file extracts on one line; `\par`, `\line` and a backslash before a line break still break (#2112).
- Article PDF downloads keep non-Latin titles and accents in the filename, from both the read toolbar and the inspector (#1963). A title with no usable characters saves as `article-<id>.pdf`.
- Analytics PDFs include columns introduced by later rows, with wide column sets continued on additional pages (#1961).
- Search result snippets are HTML-safe in every search mode (#1964): escaped examples such as `&lt;br&gt;` show as written instead of decoded, and markup-like page text never renders as markup. Keyword snippets keep PostgreSQL's passage and highlights, and show tag-shaped text such as `<br>` where it can be placed with certainty in that passage (#2111); typo-tolerant title, semantic and hybrid snippets show it as text and are cut at 300 characters without splitting one.
- Analytics PDFs preserve covered Cyrillic, Greek, Chinese, Japanese, Korean and symbols with on-demand local fonts. Missing fonts stop the download; nonprinting joiners appear as `?` with a cover notice only if printed (#2032).

- Article PDF exports that exceed 1,000 printed code rows now return HTTP 413 instead of risking a backend crash. The limit includes wrapped rows and applies across the whole batch (#1962).

- After the first sync, a collaborative-editing close for a turned-off feature, a per-account connection limit or a server that stopped accepting changes now says so in the read-only draft banner instead of "The page or your access changed". The draft, **Download draft**, **Open current version** and the blocked Save are unchanged, and a feature turned off mid-session refreshes the collaboration config so reopening the editor edits normally. (#1927)

- Stored search text written before the #1735 fix (an escaped `&amp;lt;br&amp;gt;` stored as `<br>`) is corrected by a resumable background job, so keyword search and search snippets, which read that stored text, find what the page shows (#1965); how snippets are displayed is not changed here. It runs once per hour until complete, then re-checks after 24 hours and every 30 days; each page is corrected with its draft and history in one step or left as it is, and pages it leaves are counted in the job log. Correcting a page's published or draft text gives it a new content revision, so its summary, quality and embedding work may run again; correcting only its history does not.

- Saving a page in the editor now sends only the tag changes made in that editing session, so tags another client, an admin rename or a Confluence sync changed meanwhile are no longer reverted, and an untouched session no longer counts as unsaved after such a change (#1931). Where both sides changed the same tag, the later write wins.

- Bulk Re-sync and scheduled Confluence version jumps keep overwritten edits in Local version history (#1918). The entry is available to preview and restore immediately, even when Confluence's version is equal or lower.

- A collaborative editing tab that reconnects after its page was replaced (an ordinary save, a version restore, an AI apply or an incoming Confluence version) no longer merges the rebuilt page into its old document (#2034). Each collaborative document now has a server-owned epoch; a tab that returns with another one gets the read-only draft with **Download draft** instead of write access, so the page body cannot be duplicated. A tab says on every connection which document it holds: the epoch it synced with or, while it has loaded nothing yet (when it opens a page), that it holds none. A browser bundle from before the upgrade says neither and connects as before; so does a tab whose first load was interrupted after it had already applied or retained updates, until its first completed load. An incoming Confluence version that replaces a page ends its open collaborative session in the same step: that session can no longer write an older snapshot over the new version, and its editors keep their drafts. **Upgrade note:** migration 159 rewrites `page_collaborative_docs` once at startup. Let connected editors save before upgrading; a user whose tab is offline or blocked downloads the draft before opening the current version. A deployment with several backend processes switches collaborative editing off for the upgrade (rolling-upgrade gate in `docs/runbooks/immutable-page-baselines.md`).

- **Upgrade note for #1918.** Reload any open Compendiq tabs after upgrading. A tab still running the old frontend bundle receives HTTP 400 on Confluence version preview and restore, and on semantic diff, until it reloads.

- **A collaborative Save whose result is unknown now pauses editing instead of collecting edits that cannot be saved (#2035).** When a collaborative Save to Confluence fails after the request was sent (an attachment upload, the page update, or Confluence answering 409 at that point), nobody can tell whether Confluence applied it until the Save is reconciled. Until now the page's editors kept typing into a session that could no longer persist anything, and were not told. Once the page's editing room detects the unknown result, its editors get the read-only draft with "A collaborative save of this page did not finish, and its result is unknown. Editing is paused until that save is resolved.", **Download draft** and **Open current version**; from then on that room accepts no further edits and admits new editors read-only until the Save is reconciled, after which opening the editor works as before. Detection is not instant for every editor: the backend process that ran the Save refuses edits at once, and other backend processes follow when its notice or the recorded failure reaches them, which takes longer while PostgreSQL or Redis is slow or unreachable. Edits typed after the failed Save are still not saved: download the draft before opening the current version. The 409 answer for that case keeps `code: "confluence_modified"` and its version fields, adds `saveOutcome: "unknown"` (`"not_dispatched"` for the version check before the Save was sent), and no longer says the session is still open; the tab that issued the Save goes to the read-only draft on that answer alone. Migration 160 adds `page_write_intents.remote_effect_failed_at`; it records the failure and never settles or releases anything. A backend process that died during the Save, or one older than this change, cannot record it, so its page keeps accepting edits until that process's writer runtime is fenced or quiesced; deployments with several backend processes upgrade through the rolling-upgrade gate in the immutable-page baselines runbook.

- Version History distinguishes Local and Confluence versions that share a number. Preview, comparison, and restore use the source shown next to the version (#1918).

- **Edits that only the tab still holds reach the collaborative session after a reconnect (#1928).** A change the server refused while it could not confirm the write (closed `1001 collab_validation_unavailable`), and an edit made while the tab was disconnected after it had loaded the page, were never sent again, so a later collaborative Save answered "Some edits have not reached the server" however often it was retried. When a tab of the upgraded editor joins with the document lineage it already holds, or opens the page saying it holds no document yet, the server now asks it once, directly after admitting it as a writer, for everything the session lacks; the reply goes through the same write checks as any edit, and for a tab that has just opened the page it is normally empty. The editor now starts a fresh, empty collaborative document when a connection that had already received part of the page drops before the page finished loading, so text from a page version that was replaced meanwhile can never be sent into the new session; nothing typed is lost, because the editor accepts no input before the page has loaded. The editor says on every connection that it follows this rule (`docReplaySafe=1`), and only such tabs are asked: a tab still running an earlier editor (which could hold text from a replaced version) is admitted as before and never asked, so its refused or offline edits are not collected, as before this change. Read-only, refused, demoted and `commit_unknown` connections and a tab that says neither which document it holds nor that it holds none (a browser bundle from before the document lineage, a tab that holds content without a pinned lineage, or any tab served by an older backend) are not asked either. The server's answer to a verified writer's own request for the session state is sent under the same write fence, whichever editor it runs; requests from readers and from tabs that said neither are answered as before. A larger reply than the pre-join buffer is accepted up to the existing 10 MiB WebSocket limit.

- Confluence publishing uses the last observed provider version even after local edits advanced the Compendiq revision (#1918). A fetch heals legacy counters in either direction.

- **A rate-limited collaborative draft can be rejoined (#2036).** After a 4403 `rate_limited` once the page had loaded, the editor kept the draft read-only for good. It now also offers **Rejoin**, available one full upgrade window after the refusal. Rejoin reconnects the same draft to the page's live session and restores editing only after the server is confirmed to hold everything the draft holds: a fresh write admission, the server's own request for the draft's changes (#1928) and a check of the server's whole state against the draft. If that cannot be confirmed (a dropped connection, a gateway that never asks for the draft, or no proof within 10 seconds), the draft stays read-only, the status says "We could not confirm that the server has your draft, so editing stays paused. You can press Rejoin again." and Rejoin stays available. If the server refuses (access lost, page replaced or deleted, a save of unknown outcome, session expired), the draft stays read-only with the banner for that reason and Rejoin goes away (an expired session shows "The page or your access changed. Your open draft remains below and is not reapplied automatically."); another rate limit restarts the one-minute wait. **Download draft** and **Open current version** stay in place throughout, and Download draft always saves what the editor shows at that moment. Rejoining merges the server's changes into the open page, which can remove text you typed offline (for example when someone deleted the paragraph meanwhile), as in any collaborative editor. Only `rate_limited` is offered Rejoin, only for a document that pinned its epoch (#2034), and nothing rejoins automatically; `forbidden`, `flag_off`, `readonly` and unknown reasons keep the read-only draft without it. If the session token expired while you were away, the attempt refreshes it once, for the same account only, and carries on without another press; a second expiry in the same attempt, no session left or another account keeps the read-only draft, and a refresh that gets no answer within 30 seconds ends the attempt unconfirmed with Rejoin available again. During an attempt the session makes no other automatic reconnect.

- **Confluence reader removals propagate without a page edit (#1919).** With Enterprise per-page RAG permission enforcement enabled, sync periodically re-reads restrictions on already restricted pages. Successful reads remove stale grants from page views, search and RAG, and failed reads preserve the last mirror. The default interval is 24 hours, configurable with `RESTRICTION_REFRESH_INTERVAL_HOURS`.

- Manual-review sync conflicts now retain the incoming Confluence title with each queued version (#1917). Displaying and applying that title requires Enterprise resolver support (Compendiq/compendiq-ee#315).

- **Version History preserves snapshot titles (#2038).** Import fills missing edit metadata. Restoring a version labeled with its own version number, such as `v6` for version 6, restores the body and keeps the page's current title in both local and Confluence mode.

- **Forced-colors mode no longer draws a permanent focus box on non-interactive targets (#2047).** `nm-focus-ring` set `outline: 2px solid transparent` at rest and coloured it only on `:focus-visible`; Windows High Contrast / `forced-colors: active` repaints transparent outlines in a system colour, so headings, regions and paragraphs that receive programmatic focus (`tabIndex={-1}`, e.g. the article title) showed a stray outline at rest. The utility now removes its resting outline under `forced-colors` and paints a `2px` `CanvasText` ring on `:focus-visible`, so keyboard focus stays visible on every target while nothing is outlined at rest. Paper and Graphite are unchanged.

- **Scheduled Confluence version jumps preserve local edits (#2037).** When Confluence wins a conflict, sync saves the local title and body to Version History in the same transaction as the overwrite. Sync keeps the edit and reports a page failure if the snapshot cannot be stored.

- **A version restore interrupted across an upgrade is recovered with the storage derivation it was reserved with (#1953).** Publishing a restore derives the Confluence storage of the historical version again and compares it with the digest in the write intent; a release that changed that derivation could not reproduce the digest of a restore reserved before it, and the intent stayed pending although Confluence had accepted the write. A restore intent now records the named storage-derivation features in force (`derivationFeatures`, written only when one is), and recovery derives with exactly that record; an intent without it is recovered with the derivation before the first feature. A process whose release does not register a recorded feature answers 409 `intent_restore_derivation_unsupported` before it takes ownership of the intent: the fenced owner, the recovery history and Confluence are untouched, so a process of the reserving release can still reconcile it. A release older than this change claims such an intent before refusing it; `docs/runbooks/immutable-page-baselines.md` describes fencing that owner first. The registered features are `cell-align` (#1956), `link-kinds` (#1955) and `nested-tasks` (#1957).

- **Confluence subtasks are imported once, nested under their parent task (#1957).** A task list inside a task body used to arrive twice: raw inside its parent and again beside it, so the editor showed the raw text and a save wrote a duplicate task to Confluence. It now becomes a nested task list in its parent, with every task id and status at its depth, and writes back unchanged. Lists placed in a list but not in a task body stay flat as before. A page whose task lists nest deeper than 32 levels (counting every task list the page holds, including any inside a macro) is converted, given task ids and saved exactly as before this release by every writer (sync, save, draft publish, collaborative Save), so it keeps the duplicated shape. Pages synced before this release keep their duplicated body until the next sync; AI Improve still flattens nested tasks.

- **A task whose body holds a block macro keeps its text and the macro in the editor (#1957).** Both editor schemas read a task's content the way write-back does (TipTap's checkbox label and content `div` only in exactly that shape), so a toc, panel or other block in a task or subtask no longer replaces the whole task, and a task body that opens with a block stays in its task.

### Security

- **Sign-out is bound to its account (#2179).** `POST /api/auth/logout` accepts an optional JSON body `{ "expectedUserId": "<uuid>" }`, and the web app now sends it. When the bearer token or refresh cookie presented with such a request belongs to another account, the server refuses with `409` and `"code": "logout_account_mismatch"` and changes nothing: no session is revoked, nothing is audited and the cookie is kept; the refusal does not depend on the database and is also answered during an outage. A body that is not a JSON object, or an `expectedUserId` that is not a UUID, is answered with `400`. Requests without the field behave as before. Deploy the backend before, or together with, a web app that sends the field.

  On that refusal, or when the browser's saved session already names another account, the tab that asked ends only its own session: it shows the sign-in page, stops refreshing until someone signs in there, and announces nothing to other tabs, so the other account stays signed in. The cross-tab sign-out message and the shared draft sign-out signal now name their account, and a tab showing another account ignores them. Accepted behaviour: after such a tab-only end the signed-out user's drafts and recent searches stay stored under that user, the user's other tabs stay signed in, and a reload shows whichever user the saved session names (it can show the signed-out user again when the session cannot be refreshed). An ordinary sign-out still removes drafts and recent searches. Limits: a sign-in that has not yet reached the saved session is not detected, and tabs of older builds still act on any sign-out.

- **AI Improve cannot add or change a code macro's title or options (#1958).** The echoed values are validated (a JSON object of at most 16 string values of at most 1,024 characters, at most 4,096 bytes; a title of at most 1,024 characters) and still never written: a bound block gets the stored values. Model-written code markup outside a fence or a plain `pre` (a placeholder named `code`, raw macro markup) is refused before conversion, also in a suggestion made before this update, and the storage that would be written (for a standalone page, its two publication projections) is read as XML: a code macro that is not in the writer's exact shape, or whose metadata the page does not account for, refuses the Accept with 422 `unapproved-code-macro` before any intent, upload or write. A standalone page whose publication projection the storage reader cannot read can no longer Accept an Improve result until it is edited. Accepting on a Confluence page first checks, under a lock on the page and without the permission cache, that the user may still edit it and that it has not changed: a revoked space permission answers 403 and a changed page 409 before the suggestion is looked at.

- **A Confluence URL link that is not a web address is never an active link, and is only written back where Confluence already holds it (#1955).** A `ri:url` value such as `javascript:`, `data:` or a relative path is kept as an inert fragment in Compendiq, never as an `href`. On write-back such a link is kept only where the page's stored Confluence body holds the same link in the same place or with the same text, and nothing else stored there could be its source; anywhere else it becomes the text it shows. The check reads the exact body about to be sent as XML, the format of Confluence storage. A body that may still carry such a link, cannot be read while it may contain one, or cannot be checked within its work limit is refused with **422** before anything is sent or stored; no link is dropped because checking it was costly. To save, remove the link or the markup around it, or edit the page in Confluence.

- **`ws` raised to 8.23.1 and 7.5.14, `cross-spawn` to 7.1.2 (#2168, #2169).** `ws` before 8.23.0, and its 7.x line before 7.5.14, buffered its automatic Pong replies without limit, so a peer that floods Ping frames and stops reading could exhaust the process's memory (GHSA-37g9-w4hg-h9qr). The backend serves the collaborative-editing WebSocket with this package; its own minimum is now `^8.23.0`, and the copies under `@fastify/websocket`, `happy-dom` and the Lighthouse CI chain moved with it. `cross-spawn` before 7.1.0 let a crafted argument run commands when it started a batch file on Windows (GHSA-ghv9-86vm-4v8m). It is installed through the MCP SDK and ESLint, in the root lockfile and in the `mcp-docs` sidecar; no first-party code calls it and the images run on Linux.

## [0.10.0] - 2026-11-19

### Added

- **Retention for job history and read notifications (#1760):** the daily
  retention sweep now deletes `job_history` rows and **read** notifications
  older than two new admin-configurable windows,
  `job_history_retention_days` and `notifications_read_retention_days`
  (default 90, range 7–3650, migration 154, env fallbacks
  `RETENTION_JOB_HISTORY_DAYS` / `RETENTION_NOTIFICATIONS_READ_DAYS`, exposed
  as `jobHistoryRetentionDays` / `notificationsReadRetentionDays` in
  `GET`/`PUT /api/admin/settings` and as two rows under Settings → Governance
  → Data & Compliance → Retention → *Retention windows*). Each sweep deletes in
  batches of 10 000 and writes a `RETENTION_PRUNED` audit row per run, zero-row
  runs included. Unread notifications are never deleted, whatever their age.
  **Upgrade note:** migration 154 seeds both windows at 90 days, so the first
  daily sweep after upgrading deletes `job_history` rows and read
  notifications older than 90 days. To keep more, insert the two
  `admin_settings` rows before upgrading (`ON CONFLICT DO NOTHING` keeps them)
  or set the windows with `PUT /api/admin/settings` right after upgrading and
  before the first sweep; the previous version ignores these fields, and the
  env variables apply only while the row is absent. The windows also apply to
  restored data: after a restore, the next sweep deletes restored rows older
  than the window.

- **Webhook delivery-ledger retention control (#1875):** Settings → Governance →
  Data & Compliance → Retention gains a *Retention windows* section with a
  **Webhook delivery attempts retention** field for
  `webhookDeliveriesRetentionDays`, validated like the contract (whole days,
  7–3650) and saved alone through `PUT /api/admin/settings`, so it never
  changes another setting. It renders outside the Enterprise policy matrix and
  is not tied to the webhook feature, because the sweep keeps pruning existing
  ledger rows after webhooks are switched off.

### Changed

- **MCP docs cache entries are bounded (#1770):** the `mcp-docs` sidecar now
  stores at most the first 100,000 characters of a fetched document per cache
  entry instead of the whole download (up to 5 MiB, more once JSON-escaped),
  so large documents no longer eat into the Redis memory shared with the job
  queues. Returned text is unchanged: a first page of up to 100,000 characters
  is still served from the cache, and a `start_index` read beyond the stored
  part fetches the document again (`Cached: false`) instead of returning less
  text. `list_cached` still reports the full length. Existing entries stay
  readable and expire on their TTL.
- **Admin access-denied retention control (#1875):** now sits in the shared
  *Retention windows* section: empty, fractional and out-of-range values are
  rejected inline instead of being sent, Enter saves, a failed save keeps the
  typed value and shows the server's reason inline (previously a toast), and
  an unreadable settings response shows a Retry notice instead of a
  fabricated 90-day value.
- **Web-search query limit enforced at the API (#1767):** `searchQuery` on
  `POST /api/llm/ask|generate|improve|summarize` now accepts at most 200
  characters and 30 words (trimmed, non-empty) — the limits the mcp-docs
  `search_web` tool already enforced. Longer, over-worded or blank queries are
  rejected with `400 ValidationError` naming `searchQuery` instead of being
  accepted and then silently yielding no web sources. **Breaking for direct
  API callers** that sent 201–500-character queries (the contract previously
  allowed 500); the web UI only sends `searchWeb: true` and is unaffected.
  Derived default queries are unchanged.

### Fixed

- **A killed deployment no longer blocks startup at migration 152 (#2063):**
  the backend previously could not start when upgrading to a build containing
  `152_relocation_notion_identity.sql` if the previous process had been killed
  without a graceful quiesce. The migration's pre-cutover guard refuses any
  unretired writer epoch or unreleased room admission, and the replacement
  container can neither obtain the owner's acknowledgment nor prove local
  termination (a recreated container has a different host, boot and PID
  namespace), so it failed with
  `relocation_notion_upgrade_requires_retired_writers` on every start and needed
  manual SQL. New migration `151b_page_writer_upgrade_retirement.sql` runs
  immediately before 152 and retires every pre-upgrade epoch itself: epochs with
  no dispatched effect are fenced with the existing server-verified
  `durable_no_started_effects` proof (pre-effect intents cancelled, room tokens
  released as `runtime_fenced`), and epochs that dispatched work are quiesced
  and marked `upgrade_retired_at` without inventing an owner acknowledgment
  (started intents stay pending, room tokens released as `upgrade_retired`).
  Both close the database-enforced write gate, so an old live replica is refused
  at its next write. Retirement runs only while 152 is still unrecorded, so
  installs that already applied it get the schema without cutting a live
  replica. `POST /api/admin/page-write-recovery/runtime/quiesce` now refuses
  (`409 runtime_upgrade_retired`) before closing its irreversible local gate,
  the recovery listing exposes `upgradeRetiredAt`, and each retired epoch writes
  one `PAGE_WRITER_UPGRADE_RETIREMENT` audit row. Scale old replicas to 0 first
  if their unflushed collaborative edits matter; started unknown remote work
  still needs a termination-verified fence before reconciliation.

- **Governed sign-off matches the Enterprise workflow (#277):** a final
  approval that froze the article answered `status: 'finalized'`, which the
  shared contract did not list, so the panel reported "Refused:
  request_failed." after a freeze that had happened. `finalized` is now both
  a proposal status and a page-detail `governanceProposalStatus`: the page
  detail names the proposal whose approvals froze its current baseline, and
  the panel says the approvals froze the article and lists the votes as a
  record with no controls. A frozen article no longer offers **Request
  approval** (the server refused it with `page_is_frozen`). A final vote
  whose freeze failed (`approved` with a `finalizeError` reason slug) shows
  the retry instead of a refusal; older prose errors are shown as written. A
  lapsed `document_sign_off_governance` licence is reported as
  `governance_license_required` (new approval denial reason, distinct from
  `governance_unavailable`) and switches the panel to the licence notice
  without further governance requests until the licence changes or, for a
  refused proposal read, a later read succeeds. Governed writes now refresh
  the page and proposal after a refusal too, and the finalize-path refusals
  (`finalize_failed`, `duplicate_approval`, `approval_required`,
  `approver_not_distinct`, `governance_evidence_incomplete`,
  `governance_policy_changed`, `stale_lifecycle`) have their own wording.
  After a successful freeze or thaw confirmed from the keyboard, focus now
  lands on the Document lifecycle heading instead of the page body, and in
  forced-colors mode that heading no longer shows a permanent outline box.
  A frozen article no longer offers writes the server refuses: page icon
  editing, Auto-tag, `Move to Confluence…`, `Move to trash` (and
  `Alt+Shift+D`), the Danger zone, `Pull latest from Confluence`, the
  empty-article `Add content` and Version history's Restore. Reading,
  history, Pin, Export PDF and Verify stay.

- **Popovers and dropdowns had no blur in Chrome and Firefox (#2042):**
  `nm-popover-glass`, the context-rail toolbar and the Draw.io node buttons
  declared `backdrop-filter` and `-webkit-backdrop-filter` side by side, and
  Lightning CSS collapsed the pair to the prefixed declaration only. Safari
  read it; Chrome and Firefox did not, so popups showed page content straight
  through. The source now declares the unprefixed property only and the build
  emits both. `popover-glass-compiled-css.test.ts` compiles the real stylesheet
  and asserts the shipped CSS.

- **Summarize, quality, and diagram audits record prompt-injection flags (#1726):**
  the LLM audit entries for the summarize, quality, and diagram routes now set
  `promptInjectionDetected` and `sanitized` from the sanitizer result, matching
  generate and improve. Previously these fields were omitted, so the audit trail
  could not show that injected content reached the model.

- **Vision probe ignores reasoning and no longer caches a cut-off reply (#1727):**
  the probe now matches colours in the visible reply only, so colours named
  inside `<think>…</think>` no longer count. A reply that ends inside a
  reasoning block, or is cut off by the token limit without naming the bands in
  order, is undetermined (`null`, re-probed after the cooldown) instead of a
  `false` cached for 30 days.

- **Conversation titles never keep reasoning (#1724):** a generated title now
  ignores `<think>…</think>` blocks (and a lone closing tag from hosts whose
  template supplies the opener). A reply that is only reasoning, or was cut
  inside it, keeps the question-derived title. The shared helper
  `think-blocks.ts` also replaces three local copies of the closed-block
  expression, with unchanged behaviour.

- **Provider error frames fail the request (#1728):** an OpenAI-compatible
  provider that reports an `error` inside a streaming response, even when it
  then sends `[DONE]`, no longer produces a successful empty or partial
  answer. Generate, Improve, Summarize, Quality, Diagram and Ask end the
  stream with `{ error: 'Provider error', done: true }` and write an `error`
  audit entry; nothing is cached, Ask saves no conversation turn, and the
  summary and quality workers mark the page failed and retry it. The
  provider's error text is never sent to the client. A blank assistant turn
  already saved by this defect no longer counts as grounding, so an
  ungrounded follow-up in such a thread is refused again. Ask's error text
  for a stream that ended before `[DONE]` is now
  `Stream ended before completion`, as on the other routes.

- **Ask stops generating when the client disconnects (#1719):**
  `POST /api/llm/ask` now notices a closed browser tab or a cancelled request
  and aborts the provider stream within milliseconds. A disconnected ask no
  longer finishes in the background: nothing is cached, no conversation turn
  is saved, no title is generated, the per-user stream slot is released at
  once, and the LLM audit log records one `error` / `Client disconnected`
  entry instead of a `success`. A client that has already left when the route
  is about to call the provider (after retrieval, the cache lookup and the
  lock wait) causes no provider request and no audit entry.

- **Admin user update: `null` clears the email or display name (#1736):**
  `PUT /api/admin/users/:id` now passes an explicit JSON `null` for `email`
  or `displayName` through to the service, which stores `NULL`. Keys left out
  of the body still leave the field unchanged; previously `null` was treated
  as omitted, so the value could not be cleared through the API.

- **Invitation password no longer lost when the email is not delivered
  (#1737):** `POST /api/admin/users` with `sendInvitation: true` now awaits the
  invitation email (bounded to 15 s) and returns the generated
  `temporaryPassword` in the `201` response whenever delivery is not confirmed:
  SMTP disabled or without a host, the transport failing, or the send not
  settling in time. It is omitted only when the email was sent. The
  `user_created` audit event is written after the attempt and gains
  `invitationSent` next to `invited`. Responses for users without an email or
  with an explicit password are unchanged, and the admin UI needed no change.

- **Liveness stays 200 during a database outage (#1755):** `GET
  /api/health/live` is no longer rate limited and touches neither the
  database nor Redis, so it answers 200 while the database is down or hanging;
  `/api/health/ready`, `/api/health/start` and `/api/health` answer 503 instead
  of 500. `getRateLimits()` no longer rejects once its 60 s cache expires: when
  the settings read fails or does not answer within 1 s it serves the last
  loaded limits (or the defaults, with the auth floor), and it retries the
  database at most once per 10 s after a failure (30 s for a read that never
  settles) instead of on every request. With a working database the limits and
  their 60 s cache are unchanged.

- **SMTP settings now reach every replica without a restart (#1757):** after
  `PUT /api/admin/smtp` has written the rows, the saving replica re-reads them
  and publishes a reload signal on the new `smtp:config:changed` cache-bus
  channel (empty payload; no setting or password travels on Redis). Every
  replica re-reads the `smtp_*` rows on that signal and after a bus reconnect,
  through one serialized reloader, so `GET /api/admin/smtp` and the test mail
  on any replica use the saved configuration. The publish is not awaited, so a
  save still answers during a Redis outage. A field without a stored row falls
  back to that replica's `SMTP_*` environment value, except `secure`: once any
  `smtp_*` row exists it is `false` unless an `smtp_secure` row says `true`,
  even with `SMTP_SECURE=true` (unchanged).

- **Overlapping cached-setting reloads no longer restore an older value (#1758):**
  `makeCachedSetting` (IP allowlist, sync-conflict policy, LLM concurrency and
  queue depth), the collaborative-editing flag and the article AI policy
  switch now reload through one serialized, coalesced reloader each
  (`core/services/coalesced-reload.ts`). At most one read runs at a time; any
  number of bus events, reconnects, polls or writer reloads arriving meanwhile
  cause exactly one follow-up read, and an awaited reload resolves with a read
  that started after the request. Previously a slow first read could finish
  last and leave a process on the older row until the next event. A read that
  has not answered after 30 s is abandoned and never applied. Failed reads
  still keep the previous value and log a warning; turning the collab flag
  off still closes every room before `PUT /api/admin/settings` answers.

- **A failed SMTP save no longer changes the live transport (#1761):**
  `PUT /api/admin/smtp` now writes the `smtp_*` rows (one statement) before it
  updates the live configuration, so a rejected save leaves both the database
  and the transport unchanged and a successful save makes them match.

- **Stale embedding-lock cleanup can no longer hide a live lock (#1759):**
  `listActiveEmbeddingLocks` now removes stale members of
  `embedding:locks:active` with one atomic Lua script that re-checks each lock
  key inside Redis, instead of a separate `SREM`. A lock acquired between the
  listing's read and the cleanup keeps its set entry and shows up in the next
  listing, so the other-holder check and the re-embed-all wait loop no longer
  miss it. Lock keys, TTLs and the snapshot shape are unchanged.

- **Scheduler job records in Redis are bounded (#1756):** the repeatable
  schedulers (`sync`, `quality`, `summary`, `image-analysis`, `maintenance`,
  `data-retention`, `backup`) now keep only the last 100 completed and 200
  failed job records per queue instead of every run, so they no longer fill the
  `noeviction` Redis. Each run still has its `job_history` row. Records stored
  before the upgrade are trimmed lazily as new jobs finish; no startup cleanup
  runs. On-demand jobs are unaffected by the options but, on a scheduled queue,
  finished ones fall into the same count-trimmed set.

- **Restore refuses an archive older than the target database (#1711):**
  `restore-backup.ts` (dry-run and restore) now compares the archive's schema
  migration with the target's newest `_migrations` row and refuses an older
  archive before any attachment rename or `pg_restore`, naming both levels and
  the new ADMIN-GUIDE procedure "Restoring an older archive" (restore into an
  empty database, then let migrations run). An empty target, an equal level and
  a target behind the archive stay allowed; `--force` does not bypass the
  check. `POSTGRES_URL` is now required for `--dry-run` too (exit 2 without
  it), and `restoreBackup` refuses when `POSTGRES_URL` is missing or differs
  from the restore target URL.

- **Backup source-stream failures no longer crash the API (#1709):** a
  `pg_dump` that fails to start or exits non-zero, or an attachment that
  vanishes or becomes unreadable during a backup, used to raise an unhandled
  stream error that killed the backend, left the run `running`, held the
  backup lock for up to an hour and left the S3 multipart upload open. The
  backup now fails cleanly with the real cause: the download is aborted and
  audited as `BACKUP_EXPORT_FAILED`, an S3 run is marked `failed` with the
  `pg_dump`/`ENOENT`/`EACCES` message and its multipart upload aborted, and
  the lock, snapshot and `pg_dump` are released. A client that disconnects
  mid-download now also closes the dump and attachment streams. The archive
  format is unchanged.

- **S3 retention-prune failure is a warning, not a failed run (#1710):** a
  denied or failing `ListObjects`/`DeleteObjects` after a completed upload used
  to mark the run `failed` without its object key and skip
  `backup_last_run_at`, so every 15-minute tick uploaded another full backup.
  The upload is now recorded as `success` (object key, size, schedule gate)
  before retention runs; a prune failure is stored as a new `backup_runs.warning`
  (migration 153, first 1000 characters), logged at `warn`, shown in the Backup
  history as `— warning: <text>`, returned as `warning` by
  `GET /api/admin/backup` and carried as `pruneWarning` by a `BACKUP_UPLOADED`
  audit event now written for every completed S3 upload. `BackupRunSchema.warning`
  defaults to `null` when a backend omits it.

- **Notion re-import after relocation (#1774):** Successful moves in either
  direction release the Notion import binding without changing the page PK,
  while exact rollback preserves NULL and original spelling. Cached picker
  markers and whole-batch restore conflicts now follow live standalone imports.
  Migration152 repairs stale Confluence bindings and proven retained local
  cutovers; public import failures no longer expose database constraint names.
  Before the one-time snapshot-schema upgrade, retire and hold old writers
  stopped as documented in the immutable-page-baselines runbook.

- **Cancelled baseline previews retry immediately (#1765):** a same-user
  re-preview safely cleans a settled, never-started preparation before
  reserving a new baseline, without waiting for maintenance or returning a
  unique-constraint 500. Existing writer admission and exactly-once retained
  capacity accounting remain intact.
- **Page and draft identifier boundaries (#1739):** invalid local page IDs are
  rejected before integer SQL casts or side effects. Legacy dual-capable routes
  retain valid local-PK precedence and resolve large Confluence IDs as exact
  text, preserving their access, ambiguity and missing-page responses.
- **Deep search pins only identifiers found in the user's own question (#1718):**
  the paraphrase legs of a deep search now pass `pinIdentifiers: false`, so
  deep search pins only what the #1107 detector finds in the question itself,
  as single-query search does. An identifier such as `INC-2203` that appears
  only in a paraphrase no longer pins its page ahead of the merged ranking.
  That covers both an identifier the rewrite model added and one kept from a
  question too long for the detector. Before, such a pinned head also made the
  answer's retrieval confidence unmeasurable, which bypassed the confidence
  gate. The original-query leg keeps the caller's pin setting. Identifier
  queries the detector recognises still skip expansion and pin as before. The
  identifier page can still appear in the results at its ordinary merged rank.
- **Content reports exclude trashed articles (#1744):** Trending and
  content-quality reports now omit trash before applying their limits. Restored
  pages are eligible again with their existing views and feedback; both reports
  remain admin-only.
- **Page date filters fail validation before timestamp SQL (#1738):** list,
  search and bulk filters share an exact Gregorian date/qualified-timestamp
  profile and return400 for invalid or unsupported inputs. Previously parseable
  spellings, including fractions longer than six digits, are now explicitly
  unsupported rather than normalized. Raw strings and inclusive date-only
  `dateTo` midnight semantics remain unchanged; see
  [the API profile and compatibility note](docs/API.md#page-date-filters).
- **Markdown import keeps block-list tags (#1753):** front-matter `tags:` or
  `labels:` written as a YAML block list (`- ops` lines, quoted items and CRLF
  files included) now imports as page labels; previously the list was dropped
  and the import returned no labels without a warning. Inline `[a, b]` lists
  and scalar values behave as before. YAML comment rules apply: an unquoted
  `- #ops` item is a comment and is skipped — quote it as `- '#ops'`.
- **Shortening an embedded page removes its old text from search and chat
  (#1714):** when an edit leaves a page with nothing to embed (fewer than 20
  characters of text, or no chunk left), the next embedding pass now deletes
  the page's old chunks, clears its average vector (and the copies kept
  during an embedding-model migration), removes its similarity links to
  related pages in both directions and resets its embedded time, in the same
  step that marks it as not embedded. Previously the deleted text stayed a
  semantic and hybrid search hit, kept reaching chat answers as context, and
  kept the page linked as related. An edit that lands while the pass is
  settling the page is never wiped: the pass then changes nothing, and the
  page is embedded again from its new content.
- **Markdown import keeps task completion and list numbering (#1752):**
  importing a `.md` file on New Page now loads GFM task lists (`- [x] done`,
  `- [ ] todo`) as editor task lists with their checked state, and ordered
  lists keep a start number other than 1 (`3. a` stays item 3). Previously
  both were silently dropped. Applying an AI Improve result uses the same
  conversion, so a page's task list now comes back as a task list —
  assignee mentions, status lozenges, Jira links and images inside its tasks
  included — instead of a bullet list with raw checkbox elements in the saved
  body. A list mixing tasks and plain items becomes separate lists, a
  numbered task list becomes an unnumbered task list (the editor has no
  numbered tasks), and a task item that contains a diagram or other block
  HTML stays a bullet with its `[x]` / `[ ]` as text, so nothing in it is
  lost.
- **Confluence code, table-of-contents and status macros keep all their
  parameters (#1749):** saving a synced page (editor save, collaborative save,
  draft publish, version restore) dropped every code-macro parameter except
  the language — and cut `c#` to `c` and `objective-c` to `objective` — plus
  the table-of-contents macro's `exclude`, `include`, `indent`, … and the
  status macro's `subtle`. They now write back unchanged. A synced code
  block's Confluence title shows in the editor and read mode; for a mermaid
  block, the title and the other code-macro parameters are carried through
  editor saves but not displayed. AI Improve keeps the table-of-contents and
  status parameters and the code language; applying an Improve result still
  drops a code block's title and display options (line numbers, collapse,
  …). A page synced before this release regains the parameters only when its
  body is next re-derived from Confluence — an upstream change, or a re-sync:
  **Re-sync** on selected pages, **Pull from Confluence…** on a page, or
  Settings → Spaces & Sync → Sync schedule → **Force Re-sync All** (**Sync
  Now** is incremental and does not refresh unchanged pages). Saving it before
  then still drops them, and a page already written back without them stays
  without them.
- **Answer images follow the final result order (#1716):** on `/llm/ask`, the
  image citations (`kind: 'image'` sources) and the pictures shown to a
  vision-capable chat model now follow the answer's final result order —
  reranking and exact-identifier pins included — instead of the fused search
  score. Before, a pinned page's picture could be cited last, and a page the
  reranker moved to the top could lose its picture's only slot to a
  lower-ranked page's. Image sources still carry `score` and a null
  `similarity`.
- **Markdown import keeps draw.io diagram names (#1754):** a ```` ```drawio ````
  fence in an imported `.md` file now reaches the editor as a diagram
  placeholder that carries its name, the created page keeps that name, and a
  page created in a Confluence space names the diagram in its draw.io macro.
  Previously the import stripped the name: the editor offered an empty
  "Click to create a draw.io diagram" placeholder, and Confluence got the
  generic name `diagram`. Once the page has the diagram's attachment, read
  mode's **Edit Diagram** opens it by that name; the import itself creates no
  attachment, and it still drops a fence's source location and inline XML. A
  name that spans several lines or would close a code fence (backticks
  followed only by backticks or tildes) is not imported, because it would
  break the page's Markdown, and an empty name still imports as an unnamed
  diagram.
- **Force-embed-tree embeds the local copy and skips trashed pages (#1717):**
  `POST /api/embeddings/force-embed-tree` now uses Confluence only to find
  the pages of the tree (the root page and its descendant listing) and embeds
  each one from its live local copy, without fetching any page from
  Confluence again. A page that was skipped because its Confluence body was
  empty is now embedded from its local copy. A page whose local copy is in
  the trash is skipped with `Page is in the trash, skipping`, and a
  standalone page that still carries the page's former Confluence id is
  reported as `Page not yet synced to local DB, skipping` instead of being
  embedded. Every page now reports exactly one progress event, so
  `completed` reaches `total` (pages with no new embeddings were not
  counted, and pages without a cached body were reported twice). While the
  user's embedding run or a global re-embed is in progress, the route
  answers 409 instead of starting.
- **Confluence tasks keep their identity on save (#1751):** saving a synced
  page (editor save, collaborative save, draft publish, version restore,
  applying an AI Improve result) gave every task a new random `ac:task-id`,
  so Confluence saw every task deleted and re-created on each save, and two
  tasks could end up sharing an id (they then check and uncheck together). A
  task now keeps its id. A new task gets the next free id, never the number
  of a task deleted in the same save, and a task pasted with an id the page
  already uses gets a new one while the page's own task keeps it. Applying an
  AI Improve result keeps the id of a task whose text it left unchanged; a
  reworded task gets a new id. A page synced before this release gets its ids
  back from the stored Confluence copy on its next save: by task text, and
  for the remaining tasks in order when as many remain on both sides (a task
  typed in place of a deleted one then takes its id; otherwise an edited task
  gets a new id). Saves no longer write the editor's checkbox markup into
  each Confluence task body, and a body an earlier save wrote that way is
  cleaned on its next save. Restoring a version of a Confluence page that has
  tasks no longer fails with "Historical version … no longer matches the
  durable restore intent" after Confluence has already accepted the restore.
- **Confluence emoticons survive saving a synced page (#1750):** saving a page
  synced from Confluence (editor save, collaborative save, draft publish,
  version restore, AI Improve apply) deleted every emoticon — status ticks,
  warnings, smileys and Confluence emoji — from the Confluence page. They now
  write back unchanged, every attribute included (`ac:name` and the newer
  `ac:emoji-shortname`, `ac:emoji-id` and `ac:emoji-fallback`). The editor
  and read mode show each one as its emoji, or as Confluence's text form
  (`(blue-star)`, `:face_exhaling:`) when there is no emoji; screen readers
  announce it by name, and it is not a separate tab stop. A page synced
  before this release shows its emoticons once its body is re-derived from
  Confluence — an upstream change, or a re-sync: **Re-sync** on selected
  pages, **Pull from Confluence…** on a page, or Settings → Spaces & Sync →
  Sync schedule → **Force Re-sync All** (**Sync Now** is incremental and does
  not refresh unchanged pages). Saving it before then still drops them.
- **Confluence page, attachment and anchor links survive saving a synced page
  (#1748):** saving a page synced from Confluence (editor save, collaborative
  save, draft publish, version restore, AI Improve apply) wrote Confluence
  page and attachment links back as dead `#confluence-page:…` /
  `#confluence-attachment:…` anchors without their space, turned a link to
  another page's attachment into a link to that page, and dropped links to
  anchors. Links now write back as Confluence links: the page and its space,
  the attachment and the page that owns it, the anchor, the link text with its
  formatting, and their other attributes. A page synced before this release
  keeps its link titles and filenames but not their space or anchor until its
  body is re-derived from Confluence — an upstream change, or a re-sync:
  **Re-sync** on selected pages, **Pull from Confluence…** on a page, or
  Settings → Spaces & Sync → Sync schedule → **Force Re-sync All** (**Sync
  Now** is incremental and does not refresh unchanged pages); saving it before
  then writes a cross-space link back as a link in the page's own space.
  Unchanged: clicking such a link inside Compendiq does not navigate; saving
  from the editor still loses a link whose text is an image or inline code and
  splits a link around inline code inside its text, and a collaborative save
  splits a link around a line break inside it.
- **Keyword search's typo-tolerant title matches respect the filters (#1740):**
  with a space, author, date-range or tag filter active, keyword search still
  returned title matches outside it — a misspelt query filtered to one space
  listed pages from other spaces, and a tag filter that matched nothing still
  returned them. These fuzzy title matches now apply every active filter, like
  the full-text results (the AI-policy filter already applied). Searches without
  filters return the same results as before, and facet counts are unchanged.
- **Search text keeps escaped entity examples (#1735):** a page that shows a
  literal entity such as `&lt;br&gt;`, `&amp;` or `&#60;` (typically in a code
  block documenting HTML) now stores exactly that in its search text, instead
  of decoding it a second time to `<br>`, `&` or `<`. Keyword search now
  indexes what the page displays, so literal tag examples become findable by
  their tag name, and visible URLs such as `?id=1&reg=eu` stay intact instead
  of turning into `?id=1®=eu`. Result snippets are still rendered as HTML, so
  an escaped example can show decoded once more in a snippet. Existing pages
  pick up the corrected text the next time they are saved, or re-synced after
  an edit in Confluence (or by a full sync); there is no backfill.
- **ODT uploads keep the text after footnotes and text boxes (#1734):**
  extracting an `.odt` lost the rest of any paragraph after an embedded
  footnote, endnote or text box, glued the footnote number to the previous
  word (`Before1Footnote`), and dropped the text between two ranged comments.
  Notes and text boxes now appear where they sit — the paragraph's text before
  them, their own lines, then the rest of the paragraph — without the footnote
  number. Only paragraphs a list item holds directly get a bullet: a paragraph
  after a nested list now does, a footnote's or table cell's paragraph inside a
  list item no longer does. Character references are decoded once (`&#38;lt;`
  stays `&lt;`) and references to invalid code points read as U+FFFD instead of
  failing the extraction; heading levels written in single quotes are honoured.
  Unclosed tags no longer make extraction time grow quadratically with the
  document's size.
- **Keyword search pages typo-tolerant title matches correctly (#1741):** when
  a keyword search also matched titles with a typo, those title matches were
  added to every page of results: a page could hold up to twice the page size,
  the same article showed up on several pages, the result count left the title
  matches out, and a page past the last still listed them. Results now form one
  list. Each article appears on exactly one page, no page exceeds the page
  size, the count includes every match, and a page past the end is empty with
  the same count. Sorting by relevance still lists full-text matches first,
  then the title matches by similarity; sorting by date or title now orders
  both together, and title matches show their author, date and labels.
- **RTF `\uN` characters and `\ansicpg` bytes decode correctly (#1733):** a
  `\uN` Unicode character now replaces its fallback instead of appearing
  beside it (`Пр`, not `ПÏрð`), honouring `\ucN` and its group scope, and
  `\'hh` bytes decode in the document's `\ansicpgN` code page instead of as
  Latin-1 — windows-1252 when none is declared, so `\'80` is `€` and the
  `\'93`/`\'94` quotes survive. Japanese, Chinese and Korean double-byte pages
  are included, Korean as full Windows cp949; bytes written in a font's own
  `\fcharsetN` still decode in the document's code page. Font tables,
  pictures (raw `\binN` data included), headers, footers and footnotes are
  now dropped however deeply they nest, and an RTF whose font table or another
  skipped group holds millions of entries no longer fails to extract.
- **Standalone creation keeps canonical parent keys (#1743):** padded page
  IDs and Confluence parents now retain the resolved source-aware parent key,
  so new children stay connected in hierarchy reads and owner-scoped trash
  cascades. Invalid or ambiguous parents are refused without database cast
  errors or collision details. Parent ownership policy is unchanged; existing
  padded parent rows are not repaired.
- **Bulk re-embed queues standalone pages (#1745):** *Re-embed* in the page
  list's bulk bar and an article's *Index now* (*Re-embed for search* in the
  article rail) now queue standalone pages for embedding; previously
  `POST /api/pages/bulk/embed` marked only pages with a Confluence id, so a
  selection of standalone pages without a Confluence id was answered with
  `succeeded: 0, failed: 0` and not queued. Pages are now marked by their
  internal id and every selected page is counted once: `succeeded` means
  queued for the embedding worker, not embedded — policy-blocked, folder and
  bodiless pages are queued and counted, and the worker skips them — while a
  page that is not found, ambiguous, or moved to the trash before it could be
  queued is counted under `failed`.
- **Restore articles after deleting their local space (#1742):** Trash now
  identifies missing spaces and offers an explicit local-space/no-space target
  only when the current refusal permits it. Restore rehomes matching trash-batch
  rows atomically and protects destination/retained spaces against concurrent
  deletion; a different missing batch space fails closed without a misleading
  picker. Ordinary restores, ownership, purge and space-deletion rules stay intact.
- **Long lines stay inside exported article PDFs (#1730):** code blocks no
  longer cut each line at 120 characters; a line wider than the code box (83
  characters) continues flush left on the next row, across page breaks, so no
  character is cut at the box edge. Previously the tail was lost and even the
  kept part ran past the right margin. A word wider than its line — a long URL
  or hash — now breaks between characters in paragraphs, headings, lists and
  table cells instead of running past the margin or into the next column, and
  wrapped text is measured as drawn, so lines dense in kerned pairs such as
  `AV` or `To` no longer overrun the margin, and a wrapped cover title is
  centred by that width.
- **Exported article PDFs keep every table cell (#1731):** a spanning header
  such as `<th colspan="3">` no longer shrinks a table to one column and drops
  every later cell of each row, and a row longer than the first no longer
  loses its extra cells. Columns come from a span-aware grid as wide as the
  widest row; a spanning cell wraps across its columns with no border through
  it and still repeats as a header on continuation pages, and a `colspan` of
  0, missing or non-numeric counts as 1 (`rowspan` is ignored: cells of the
  rows below shift left). Footer (`<tfoot>`) rows are printed instead of
  dropped, and a nested table no longer adds columns that print its text a
  second time. Tables wider than 14 columns print in bands of at most 14
  columns (15 columns become 8 + 7), one below the other, instead of
  squeezing every column until its text runs over the borders; a later band
  repeats the header where it fits and holds only the rows that have a cell
  starting in it.
- **Exported article PDFs keep non-Latin text (#1729):** Cyrillic, Greek,
  Chinese, Japanese, Korean and extended-Latin text (`ł`, `ğ`, Vietnamese) is
  no longer deleted from titles, headings, paragraphs, lists, quotes, code,
  table cells and image labels. Article PDFs now use bundled Noto Sans, Noto
  Sans Mono, Noto Sans SC and Noto Sans KR fonts (SIL OFL 1.1) instead of
  Helvetica and Courier, so every export looks slightly different, and arrows,
  dashes, quotes and similar symbols print as written instead of as `->`, `--`
  or `'`. A character no bundled font covers (Arabic, Hebrew, Indic and Thai
  scripts, emoji, symbols such as ✔ ✘ ☑ ➜ ❤) prints as `�` instead of
  disappearing, and a quote made only of such characters no longer fails the
  export. Words separated only by a line break in the HTML stay two words, and
  decomposed accents and Hangul print composed. Fonts are embedded as subsets:
  a Latin-only article grows by about 14 KB, and the backend image by about
  12 MB compressed. **Custom images:** `npm run build -w backend` copies the
  fonts into `dist/`; an image that compiles the backend another way must copy
  `backend/src/core/services/fonts` to `dist/core/services/fonts`, or every PDF
  export fails with `PDF export font missing`.
- **MCP Docs and SearXNG admin settings are applied (#1769):** Settings →
  Integrations → MCP Docs **Cache TTL** is now sent with every sidecar fetch
  (`fetch_url` `cache_ttl`, 60–86400 s) and sets the Redis TTL of newly cached
  documents; **Max Content Length** now caps every `max_length` the backend
  requests (web search keeps 5,000 per source, Test fetch 2,000 and attached
  URLs 10,000 unless the ceiling is lower), and its range is the sidecar's
  1,000–100,000 — a stored larger value is read as 100,000 and logged until
  re-saved, and `PUT /api/admin/mcp-docs` now rejects values above 100,000.
  SearXNG **Search Categories** (lowercase names separated by commas without
  spaces, e.g. `general,it`; anything else is a `400`) are sent on every
  search, including **Test**, and are part of the search-cache key
  (`mcp:docs:search:v3:`; older entries expire unread). Previously all three
  saved successfully and changed nothing. **On upgrade:** `MCP_CACHE_TTL`
  (the sidecar's `CACHE_TTL_SECONDS`) no longer governs the backend's fetches
  — the backend always sends the admin Cache TTL, 3600 s until an admin saves
  one — so a deployment that tuned the env var sets the value under Settings
  → Integrations → MCP Docs instead; the env var still applies to MCP clients
  that send no `cache_ttl`. A stored **Search Categories** value in the old
  free-text form with spaces (e.g. `general, it`) is read as `general` — what
  was searched before — and logged until it is re-saved. The admin
  **SearXNG URL** control is removed: the search backend is configured only
  through `SEARXNG_URL` on the `mcp-docs` service, `GET /api/admin/searxng`
  no longer returns `url`, and a `url` sent to `PUT /api/admin/searxng` is
  ignored. **Breaking for direct API callers** that sent a `maxContentLength`
  above 100,000, free-text `categories`, or relied on the SearXNG `url` field.
- **Confluence collaborative Save no longer conflicts with its own autosave
  (#1762):** saving a Confluence page in a collaborative session right after
  typing could fail with `409 stale_content_revision` when the room's 2 s
  autosave landed while the Save was reading the page from Confluence;
  retrying succeeded. The Save now goes through, on the editor's pod or a
  peer pod. A lifecycle change during the Save still refuses with
  `409 stale_lifecycle`, and a page changed in Confluence still returns
  `confluence_modified`.
- **Collaborative Edit no longer rejects slow joins as unauthorized (#1895):**
  frames a browser sends before its collaborative join completes are kept in
  order (up to 64 frames / 1 MiB) and applied once the socket is live, instead
  of closing the third one with `4403 readonly`. An overflow closes
  `1013 join_backlog`, which the client retries, and is never reported as a
  permission loss. Until the first sync the editor now shows one message per
  close reason, with no read-only draft banner and no **Download draft**:
  `rate_limited` offers Retry once the server's upgrade window has passed,
  an interrupted join offers Retry at once, `flag_off` says collaborative
  editing was turned off and reopening the editor edits locally, and
  `forbidden` and unknown reasons still refuse. Title, tags, icon and Save stay
  locked until the first sync (Save was enabled once write admission arrived,
  so Ctrl+S could post a commit before the document had loaded). After the
  first sync every 4403 keeps the existing read-only draft treatment.
- **Typing during a Confluence collaborative Save no longer disconnects
  editors, and the room releases after the Save (#1763):** while a co-editor's
  or your own Save waited for Confluence, typing closed the socket
  (`1001 collab_validation_unavailable`), rejoins failed until the Save
  finished, and that typing never reached the server. Edits now keep flowing
  live on every pod during the Save and are saved as soon as it succeeds.
  When the last editor leaves during a Save, the room's admission is released
  once the Save settles instead of answering other writers
  `409 collab_session_active`.
- **A pasted image is uploaded once, not on every collaborative Save (#1764):**
  after a Confluence collaborative Save uploaded a pasted image, the session's
  next autosave dropped the image's attachment markers, so every later Save
  uploaded the image again (a new attachment version each time) and was
  recorded as a media commit. The Save now marks the uploaded images in the
  open editors and in the saved collaborative state, without reloading the
  editor; a following text-only Save uploads nothing.
- **Remote-delete recovery closes collaborative rooms (#1780):** when an admin
  recovers a crashed Confluence or bulk-remote delete, open collaborative
  editors are now closed with 4404 `committed_delete` on every pod after the
  recovery settles. An undispatched delete restores the page and keeps its
  rooms open.
- **A stale editor draft no longer overwrites a newer version (#1746):** the
  ordinary (non-collaborative) Save now sends the version the editing session
  started from instead of whatever the page query last refetched, so after
  someone else saves, the draft is refused with the actionable *Version
  conflict* toast — on every repeated Save too — until it is reconciled with
  **Reload** and then **Restore draft** or **Edit published version**.
  Restoring a draft or choosing *Edit published version* bases the session —
  its version and its title — on the page shown at that moment, and the
  session's own successful Save becomes its new base. A save whose reply does
  not say which version was written is now reported as unconfirmed.
  Collaborative editing is unchanged.
- **New-page drafts are offered back (#1747):** `/pages/new` autosaved the body
  for the signed-in account but never read it back, and the title, space and
  parent were not stored at all, so a reload or a stray navigation lost the
  page. The form now also keeps the title, space key and parent id
  (`new-page:meta`, same per-account draft storage) and offers **Restore
  draft?** on return. **Start blank** and Escape delete nothing, and the first
  edit afterwards replaces the whole kept draft, so a restore never mixes an old
  title with a new body. A restored space that no longer exists leaves the
  location for you to pick, and the Confluence preselection no longer overrides
  a restored location. **Cancel** asks **Discard changes?** when the form has
  content; creating the page or discarding it deletes both keys, and a failed
  create keeps them.
- **SearXNG result count (#1768):** Settings → Integrations → SearXNG accepts
  1–10 — the range the mcp-docs `search_web` tool enforces — instead of 1–20;
  a count above 10 previously disabled web search silently (the sidecar
  rejected every request and the backend fell back to no sources). Stored
  values above 10 are read as 10 (logged until re-saved), and **Test** now
  searches with the saved count rather than a fixed 3, so it reports the
  effective configuration.
- **MCP docs client recovers from lost sidecar sessions (#1766):** after the
  `mcp-docs` sidecar evicts an idle session (30 min) or restarts, the backend
  now drops its cached session and re-initializes exactly once instead of
  failing every Settings → MCP Docs **Test**, test-fetch and web search until
  the URL changed or the backend was restarted. The sidecar answers an unknown
  `mcp-session-id` with `404 Session not found` (`-32001`, the MCP spec / SDK
  shape) on POST, GET and DELETE instead of 400; the `/mcp` shared-secret guard
  still runs first. Only transport-level 404/400 is retried — tool errors
  (SearXNG unavailable, SSRF-blocked fetch) are never re-sent, so outbound
  search/fetch traffic cannot double. Concurrent callers share one connect, so
  a reconnect under load cannot leak a transport. The sidecar reads
  `MCP_DOCS_SESSION_TTL_MS` (default 30 min) for its idle-session TTL.
- **Bulk re-sync respects the sync conflict policy (#1779):** a page's Re-sync
  and Force re-sync (`POST /api/pages/bulk/sync`) no longer overwrite local
  edits unconditionally. They apply the configured conflict policy like the
  scheduled sync: `Compendiq wins` keeps the local page, `Manual review` queues
  the Confluence version for review, and `Confluence wins` first stores the
  local text in the page's version history, then audits
  `SYNC_OVERWROTE_LOCAL_EDITS`. The local version number no longer goes
  backwards, so a page edited while the integration was off stays ahead of
  Confluence's number until Confluence catches up. A live collaborative session
  is not overwritten when Confluence has nothing newer, and the collaborative
  document is refreshed whenever the body is replaced.
- **Version-jump sync honours the conflict policy (#1772):** when a synced
  page's Confluence version moved and the page carries a local edit
  (`local_modified_at > last_synced`; a local rename counts even when the body
  is unchanged), sync now applies the configured sync-conflict policy before it
  touches the page. `Compendiq wins` keeps the local row and audits
  `SYNC_CONFLICT_DETECTED` (`kept_local`). `Manual review` queues the incoming
  version for the conflicts queue. Neither one cleans the page's cached
  attachments or downloads anything. `Confluence wins` still overwrites, after
  saving the local version to the page history when that version number is
  free there, and now audits `SYNC_OVERWROTE_LOCAL_EDITS`. Previously the
  version jump bypassed every policy and its audit. A local save that lands
  while attachments download is no longer overwritten by that run, and a
  concurrent newer write is never moved back to an older version.
- **Incremental sync no longer strips access from unmodified restricted pages
  (#1771):** with `rag_permission_enforcement` on, the end-of-run stale-ACE
  sweep ages out Confluence access entries only on pages whose restrictions
  that run re-read. An incremental run walks only modified pages, so it used
  to delete every other restricted page's entries, hiding the page and its RAG
  answers from the users Confluence lets read it. A user de-listed upstream is
  removed on the next run that re-reads the page, even if that run fails
  partway; no access is granted. Timing change: because the sweep no
  longer wipes pages a run did not visit, a de-listing on a page nobody edits
  now waits, like any other restriction-only change, for the next full walk or
  edit — on a healthy schedule that means until the page is edited.
- **Confluence writes are sent once when their outcome is unknown (#1776):** a
  page create, update or delete, or a label change, that Confluence answers
  with 502, 503 or 504, or whose connection fails (`ECONNRESET`, `ETIMEDOUT`,
  `UND_ERR_CONNECT_TIMEOUT`), is no longer re-sent. The retry reported writes
  that had landed as definite failures (`400 A page with this title already
  exists`, `409 Version must be incremented`) and could repeat their side
  effect; the caller now gets the original error. A 429 is still retried for every method on requests sent through
  the client's retrying `fetch`; `updateAttachment` and
  `downloadAttachmentToFile` do not retry (unchanged).
- **Confluence retry waits are bounded (#1778):** the wait before a Confluence
  request is retried now stays between 1 s and 30 s, whatever `Retry-After`
  the server sends. A 429 with `Retry-After: 3600` parked the request for an
  hour and `Retry-After: 0` fired all three attempts within milliseconds; an
  HTTP-date `Retry-After` is bounded the same way. With the default three
  attempts, one Confluence REST call spends at most 150 s in retry waits and
  request timeouts.
- **AI policy UI polish (#1882):** provider locality declarations name the
  declaring administrator and show a formatted date, with the time of day on
  hover, instead of a raw user ID and ISO timestamp. A deleted declarer reads
  "an administrator". Locality, authentication and TLS controls use the Steel
  accent. Re-index and Re-check quality stay focusable but unavailable while the
  server reports their stage as policy-blocked, and they point to the policy
  reason instead of answering "Nothing to re-embed." The tag editor's
  reserved-label note, the provider editor's help text and the inspector's
  collapsed-rail menu headings now meet the 13px floor.
- **Confluence attachment and version lists no longer truncate capped pages
  (#1777):** `getPageAttachments` and `getPageVersions` now page the way every
  other Confluence listing has since #903 — they follow `_links.next` and advance
  `start` by the number of results each response actually returned. A server
  that answers with fewer than the requested 100 (e.g. 25 per response) used
  to cut a page's attachment list after the first response, so sync skipped
  the images and diagrams missing from it, and made the version list jump
  past the rest of each window, so the Version History import lost versions.
  Images already given up on (after three consecutive failures on unchanged
  pages) remain missing until their 7-day failure counter expires or the page
  is next edited.
  A full page without a `next` link is now the last one (no extra request);
  an empty page still ends the loop and the version list keeps its
  1000-request cap.
- **Version-jump sync keeps pasted images (#1773):** when a synced page arrives
  with a newer Confluence version, sync no longer empties the page's attachment
  cache. It removes the cached files the new version references, so same-name
  attachments changed upstream are fetched fresh, plus the files nothing
  references. Images pasted into the page's draft, local body or version history
  stay and keep loading. A draw.io diagram's preview, source and `.drawio.png`
  are removed or kept together. A file the cleanup cannot delete is logged, and
  the sync continues.
- **Arm answers survive token expiry (#1824):** `run-arm-answers.ts` signs a
  fresh access token per question instead of one before the run, so a run
  longer than `ACCESS_TOKEN_EXPIRY` completes and writes its artifacts; the
  route still authenticates every request and the lifetime is unchanged. The
  harness also states `inputKind: "independent"`, which the ask route has
  required since #282 (it answered `400 ask_identity_required` otherwise).
- **Refresh recovery (#1800):** keep authentication after an unusable successful
  refresh and prevent query retries, polling, remounts and presence/collaboration
  reconnects from repeating a possibly committed rotation. Marked busy responses
  remain retry-safe; replacement tokens or an explicit reload permit recovery.
  Preserve unsaved work before reloading.
- **Manual sync takes the worker lock (#1775):** `POST /api/sync` now
  atomically claims the deployment-global `sync:worker:lock` the scheduler
  holds, renews it every 200 s and releases it when the background run ends,
  success or failure. A concurrent request, or any request while a scheduled or
  another user's sync is running, answers 409 *A Confluence sync is currently
  running. Wait for it to finish and try again.* with the caller's status
  unchanged, and **Sync Now** shows that message as an error toast. The
  scheduler skips its tick during a manual run, and relocate now refuses during
  a manual sync as it already did during a scheduled one. Without Redis the
  manual run proceeds unlocked, as the scheduler does.
- Preserve persisted note replies and their counts in the article inspector,
  comments sidebar, and anchored popover, including after refreshing a thread.
- Page title fields now grow and shrink when the available article width changes,
  keeping wrapped titles visible while resizing the viewport or adjacent panels.
- Mobile navigation releases its focus trap and closes when the viewport
  reaches desktop width, and stays closed when returning to mobile (#1813).
- Nested custom space homepages are detached from their actual parent before
  their children are promoted in the sidebar, preventing duplicate page rows.
- **Graph history (#1805):** Back and Forward restore shareable graph filters
  and their effective requests. Filter edits replace the current history entry;
  changing the focused article still adds an entry.
- Command palette results and selection now follow the current query immediately;
  the debounce and search show a pending state instead of dispatching an earlier page.
- **Graph article picker (#1804):** distinguish failed searches from empty
  results and offer a retry, retaining cached results only for the same query.
- **Incomplete AI streams (#1801):** retain interrupted text with an error
  instead of treating EOF as completion or offering it for application. Cached
  completions and metadata following a done event remain supported.
- **LLM audit prompt identity (#1790):** fingerprint the ordered provider
  messages and structured content rather than role/length summaries, without
  passing prompt plaintext to audit hooks or persisting it in CE.
- Sub-page AI context now follows standalone pages by internal ID even when
  they retain a historical Confluence ID, including at recursive levels.
- **Per-page duplicate detection (#1798):** resolve standalone sources by
  internal ID and Confluence sources by content ID under the same visibility
  rules as the full scan, including restricted and private pages.
- **Embedding publication (#1782):** discard vectors whose source title or
  body changed while the provider request was in flight, preserving the prior
  chunks and leaving newer content dirty for the next pass. Revision bumps
  from non-text writes (draft autosave, labels, sort order, icons,
  attachments) landing mid-flight still publish instead of re-spending the
  embedding call.
- **Webhook delivery-ledger retention (#1797):** the daily retention worker now
  prunes `webhook_deliveries` attempt rows older than the new
  `webhook_deliveries_retention_days` admin setting (default 90, range 7–3650,
  migration 130, env fallback `RETENTION_WEBHOOK_DELIVERIES_DAYS`, exposed in
  `GET`/`PUT /api/admin/settings`) in bounded batches with a `RETENTION_PRUNED`
  heartbeat. Only attempts of finished (`done`/`dead`) deliveries are removed;
  `webhook_outbox` rows are never touched (terminal-outbox retention remains a
  separate, unimplemented policy).
- **Pending sync version retention atomicity (#1796):** the retention sweep
  now deletes expired `pending_sync_versions` rows and recomputes
  `pages.conflict_pending` in one transaction. A failed recompute rolls the
  delete back so the next sweep retries the page, instead of leaving a stale
  conflict flag that no later sweep could repair. The `RETENTION_PRUNED`
  heartbeat is written only after the prune commits.
- **Webhook outbox enqueue recovery (#1795):** the outbox poller now runs a
  bounded, rate-limited stale-dispatch sweep during normal poll cycles that
  resets `dispatched` rows whose BullMQ job is missing or terminal (e.g.
  enqueue failed after the claim committed), so they are re-delivered without
  a restart. The init-time recovery shares the same check: rows whose job is
  still live are left alone, so slow in-flight deliveries are not duplicated.
- Routine missing-attachment repair no longer selects soft-deleted (trashed) pages, so they cost no Confluence attachment-list requests or error logs per sync cycle; a failed attachment-list request now advances the per-attachment retry counter (#1799)
- **Bulk-progress SSE replay gap (#1785):** `streamBulkProgress` now
  subscribes to the live channel before replaying the durable history list,
  and every published event carries a monotonic per-job `seq` (assigned
  atomically with the list write) that the stream uses to reconcile replayed
  and live deliveries. A `done`/`cancelled` event published at any point
  between replay and subscription terminates the client stream instead of
  leaving it waiting; events are no longer lost, duplicated or reordered
  across that boundary. Events written by a pre-upgrade pod (no `seq`) during
  a rolling upgrade are deduplicated by content against the replayed history.
- **Backup decrypt error wording (#1831):** a truncated or tampered backup
  envelope now fails with a stable `BackupCryptoError('Backup truncated or
  authentication failed')` instead of the raw OpenSSL message, which differs
  between OpenSSL versions ("unable to authenticate data" vs "bad decrypt").
- **Arm answers certify the live arm (#1823):** `run-arm-answers.ts` re-asserts
  arm C's state or arm B's completed backfill on the database immediately
  before the first question, and binds `--report` to the live vision model,
  output-token ceiling, analysis version pair, embedder and FTS configuration.
  A wrong, incomplete or reconfigured arm state is refused before any
  completion request instead of being answered under the `--arm` label.
- **Analytics PDF export works with a date range (#1732):** the built-in
  renderer printed the cover's date range with `→`, which its WinAnsi
  Helvetica font cannot encode, so the PDF export of every analytics dashboard
  failed before downloading and showed nothing. The cover now reads
  `<start> to <end>`; characters the font cannot draw in titles, user names,
  KPIs and table cells print as `?`, with a note on the cover, instead of
  aborting the export; and a failed export shows an error toast naming the
  report instead of failing silently.

### Security

- **`@hono/node-server` 2.1.5 → 2.1.8** in the backend (root lockfile) and the
  `mcp-docs` sidecar (GHSA-jpvv-r467-5p4w: a raw backslash in the request path
  was parsed as a separator, bypassing path-based access control at a reverse
  proxy; GHSA-qv5m-9pm6-hqp3: a client reset during an asynchronous WebSocket
  upgrade crashed the process). Transitive via the MCP SDK's
  `StreamableHTTPServerTransport`; no first-party code imports the package or
  uses `upgradeWebSocket`, so the WebSocket advisory is not reachable. In the
  sidecar a raw-backslash path is answered `404` by Express routing before it
  reaches the token guard or the adapter; a `%5C` path is also `404` (no
  route), and only a backslash in the query string is accepted as before.
- **Hono raised to 4.13.16 in the root and sidecar lockfiles (#1989):** `hono`
  4.13.13 → 4.13.16 (overrides `^4.13.16` in `package.json` and
  `mcp-docs/package.json`) fixes GHSA-46wx-v44x-9hh2 (`csrf()` skipped
  `text/ping` requests), GHSA-4h7h-rv7c-7m2v (`validator('form')` skipped
  multipart requests with extra parameters), GHSA-4m76-xfj5-7975 (`mount()`
  path bypass of prefix-scoped middleware), GHSA-h7mg-cq63-vhpq (RegExpRouter
  skipped wildcard middleware) and GHSA-3gg2-335m-rxc6 (`css` helper HTML
  injection). Hono is transitive through `@modelcontextprotocol/sdk`; the
  application has no first-party Hono router, `csrf`, validator or CSS use.
- **OpenTelemetry HTTP server spans no longer export the health token**
  (GHSA-3v2p-hm54-8qcq). `@opentelemetry/instrumentation-http` 0.204.0–0.221.0
  put the raw query string into `url.query` of every inbound
  request span, so with `OTEL_ENABLED=true` and an OTLP endpoint
  `GET /api/internal/health?token=<secret>` sent the persistent health token to
  the collector. `@opentelemetry/auto-instrumentations-node` 0.79.0 → 0.80.0
  (`instrumentation-http` 0.222.0), `@opentelemetry/sdk-node` 0.221.0 → 0.222.0
  and `@opentelemetry/sdk-metrics` 2.10.0 → 2.11.0 (the OTel family moves
  together). The upgrade alone redacts only `sig`, `Signature`,
  `AWSAccessKeyId`, `X-Goog-Signature` and the `X-Amz-*` signing parameters,
  not `token`, so `telemetry.ts` now also passes `redactedQueryParamsServer`
  (experimental upstream; it replaces the defaults, which are re-listed): the
  span keeps `url.query=token=REDACTED&…`. Only `token` is added — the one
  query credential CE routes read; Enterprise overlay routes and any other
  query credential are not covered, so a collector-side `url.query` redaction
  rule remains advisable (Admin Guide → OpenTelemetry). Operators who ran an
  earlier release with tracing enabled should rotate the health token
  (`POST /api/admin/health-api/rotate`). The backend image smoke step now also
  imports `auto-instrumentations-node` and `instrumentation-http`.
- **`glob` / `minimatch` past the walk-abort and pattern-amplification
  advisories** (GHSA-3g3m-2fjr-6pw4: glob >= 9.0.0 <= 14.0.1 keeps reading
  directories after its `signal` aborts; GHSA-g3hv-75wg-m249: minimatch >=
  7.0.0 < 11.0.1 amplifies crafted patterns). `@fastify/swagger-ui` 6.1.1 →
  6.1.3 and `@fastify/static` 10.1.2 → 10.1.11 (the stale root override
  `^9.1.1` becomes `^10.1.11`) bring glob 13.0.6 → 14.0.6 and minimatch
  10.2.6 → 11.0.9 under the non-production `/api/docs` Swagger UI, which now
  answers `GET /api/docs` directly (200) instead of redirecting to
  `/api/docs/`. Scoped overrides replace OpenTelemetry's GCP-detector
  `gaxios` → `rimraf` 5.0.10 with 6.1.4 (glob 10.5.0 / minimatch 9.0.9 →
  14.0.6 / 11.0.9; installed, not called by gaxios) and the dev-only
  `@typescript-eslint/typescript-estree` minimatch 10.2.5 with 11.0.1. Both
  cross a major their parent does not admit yet (`//glob-deps-note`); no
  first-party code takes a glob pattern from a request. glob 7 and
  minimatch 3 predate both ranges and stay installed.
- **`vitest` / `@vitest/mocker` 5.0.0 → 5.0.3** (GHSA-qxg6-89mg-rqv8,
  GHSA-xp26-3454-mjgp), dev-only test tooling that is not shipped in any image.
  Only `mockerPlugin()` / `interceptorPlugin()` users are exposed and no
  vite/vitest config here configures either, so the repository was not
  reachable. The `@vitest/coverage-v8` provider moves from 4.1.11 to 5.0.3
  in `backend` and `frontend`, aligning it with the runner (it previously
  sat beside vitest 5 as an invalid peer). The `mcp-docs` sidecar already
  resolves 5.0.5 and is unchanged.
- **`basic-ftp` 6.2.6 (#1991, GHSA-5pm8-86m8-9m6r):** a scoped root override
  moves the copy under `get-uri` (Lighthouse CI's proxy stack, `@lhci/cli` →
  `proxy-agent` → `pac-proxy-agent`) from 5.3.1 to 6.2.6, since the `get-uri` that
  chain installs (6.0.5, held by `pac-proxy-agent` 7.2.0) pins `basic-ftp ^5`
  (`get-uri` 8.0.2 accepts 6.x, but `@lhci/cli` 0.15.1 does not reach it); drop
  the override once the proxy chain reaches `get-uri` ≥ 8.0.2. Dev-only tooling path, reached only when an
  operator points `lhci` at a `pac+ftp://` proxy URL; the product has no FTP use.
  A loopback FTP regression test covers the `get-uri` download path.
- **`soupsieve` 2.9.2 → 4.0** in the eval-corpus builder
  (`tools/eval-corpus-images/`; GHSA-mmhr-3c5m-f64f: polynomial-time descendant
  combinator, GHSA-6655-6qjp-jx7x: selector-compilation ReDoS,
  GHSA-7g44-g9rc-x53w: unbounded recursion on nested pseudo-classes,
  GHSA-4j63-6c4x-wfg4: quadratic `:has()` with the general sibling combinator;
  Dependabot alerts #404–#407). Developer tooling only: it is not part of the
  application, the images or any runtime path, and the builder only selects
  with its own constant selectors over Wikipedia HTML. The tool now needs
  Python 3.11.5 or newer (soupsieve 4.0's minimum). Parsing, selection and
  Markdown output were compared on identical saved HTML under 2.9.2 and 4.0 and
  are byte-identical; the vendored corpus is unchanged. The new
  `test_build.py` cases are local evidence only — no workflow runs the
  Python tests.

## [0.9.2] - 2026-10-29

### Fixed

- **Installation target safety (#1781):** resolve relative installer and
  uninstaller directories before changing directory, so generated files,
  Compose operations and removal refer to the invocation-relative target.

### Security

- **Dependabot dependency compatibility (#1708):** keep backend Undici on
  the intended 7.30.1 update, matching the workspace lockfile. Override
  TipTap HTML's Happy DOM 20 peer to patched 21.0.4 so the vulnerable
  transitive copy is not retained alongside the backend update; server
  HTML/Yjs conversion remains on the existing TipTap 3 schema. Raise the
  `fast-uri` override to 3.1.9 and refresh its locked version.

### Fixed

- **Provider configuration after Redis reconnect (#1794):** a replica that
  misses provider updates or deletions invalidates its local configuration
  and provider client resources when its subscriber reconnects.
- **Page list visibility filter (#1786):** private and shared list requests
  now filter both items and totals, including substring-search fallback, and
  use distinct cache entries. Matching bulk filters select the same visible set.

### Changed
- **MCP `search_web` cache identity (#1787):** include the effective bounded
  result width with the sanitized query, so requests at different widths do
  not reuse a truncated result set. A versioned namespace isolates legacy
  query-only entries during upgrades, including mixed-version replicas.
  Its regression requires real Redis and runs in the MCP sidecar CI job;
  missing test configuration fails explicitly.

- **Portable Compose trust (#1819):** the base deployment no longer mounts a
  Red Hat host CA file over the image trust store. Private CAs require the
  explicit corporate-CA override and an existing host PEM. Backend TLS
  dispatchers retain public and system roots when the private PEM is supplied;
  verification remains enabled. Existing custom-CA deployments must opt in
  and recreate the backend.

- Installer-generated Compose selects amd64 for the four Compendiq `dev` and
  mutable `latest` images, avoiding missing ARM manifests after branch
  publications. Other tags retain native architecture selection; PostgreSQL
  and Redis are unchanged. ARM requires working amd64 emulation for branch
  tags.

- **Playwright E2E CI uses Ubuntu 24.04** rather than `ubuntu-latest`:
  Playwright 1.60 cannot install Chromium on Ubuntu 26.04. The browser gate
  remains enabled; only its runner distribution is pinned.
- **Pillow 13 image-corpus refresh (#1707):** regenerate the three affected
  eval images from unchanged sources, revalidate their labels and update the
  fixture's corpus identity. Pinned rebuilds now detect encoded-image byte
  changes, including changes invisible to source hashes or file sizes.
  The corpus builder requires Python 3.11 or newer; historical eval results
  and text-axis baselines are unchanged.
- **Release images build `linux/arm64` on native arm64 runners** instead of
  QEMU emulation, merged with the amd64 build into one multi-arch index.
  Emulated arm64 `npm ci` hung the v0.9.1 `mcp-docs` build for hours on two
  attempts before a third got through. The Docker workflow's
  manual run gains a `tag` input (plus `images`) that rebuilds an existing
  release tag without moving it. Branch images (`:dev`, `:latest`) stay
  amd64-only.

## [0.9.1] - 2026-10-07

> Patch: dependency security updates — `@modelcontextprotocol/sdk` 1.31.0, OpenTelemetry spans without the DB username (attribute and HTTP metric names change, see below), `katex`, `sharp`, `shell-quote` and others. Node.js floor 22.13.0 for source installs. 20 commits since v0.9.0.

### Security

- **`fast-copy` 4.0.x → 4.1.2** (GHSA-jggr-w7fw-pc2j: stack exhaustion on
  deeply nested values), pulled in by the dev-only `pino-pretty` in the
  backend and `mcp-docs`. Not shipped in production images.

- **`@modelcontextprotocol/sdk` 1.30.0 → 1.31.0** in the backend (root
  lockfile) and the `mcp-docs` sidecar (GHSA-6qxp-vccf-f47h: the OAuth client
  could send credentials to an authorization server chosen by the MCP server).
  Neither side uses the SDK's OAuth support, so no code changes; the sidecar
  now also rejects JSON-RPC batches of more than 100 messages.
- **OpenTelemetry database spans no longer carry the DB username**
  (GHSA-qqmp-wf37-98f9). `@opentelemetry/auto-instrumentations-node`
  0.78.0 → 0.79.0, `@opentelemetry/sdk-node` 0.220.0 → 0.221.0 and
  `@opentelemetry/sdk-metrics` 2.9.0 → 2.10.0 (the OTel family moves
  together), pulling `instrumentation-pg` 0.73.0 and the patched
  knex/mysql/mysql2/mongoose/oracledb/tedious/cassandra-driver
  instrumentations. With `OTEL_ENABLED=true` these releases emit only the
  stable semantic conventions: dashboards or collector rules keyed on the old
  attribute names (`db.system`, `db.statement`, `db.name`, `http.method`,
  `http.status_code`, `net.peer.*`) must move to `db.system.name`,
  `db.query.text`, `db.namespace`, `http.request.method`,
  `http.response.status_code`, `server.*`. The HTTP duration histograms are
  renamed **and change unit**: `http.server.duration` / `http.client.duration`
  (milliseconds) become `http.server.request.duration` /
  `http.client.request.duration` (seconds). Panels on the old names go empty,
  and a plain rename leaves latency thresholds off by 1000× — divide them by
  1000. See *ADMIN-GUIDE → OpenTelemetry*.
- **Transitive dependency security updates.** `katex` 0.16.47 → 0.18.10
  (GHSA-238p-pmpm-9mq7: lazy-loaded by mermaid for `$$…$$` diagram labels;
  prototype-pollution `trust` bypass), `sharp` 0.35.4 → 0.35.5
  (GHSA-wq5f-xc86-pv6w: bundled librsvg 2.63.2), and the build/dev-only
  `shell-quote` 1.10.0 → 1.12.0 (GHSA-pqg4-j6r4-53mv),
  `postcss-selector-parser` 6.0.10 → 7.1.6 (GHSA-rj75-hqrm-r3gf) and
  `smol-toml` 1.8.0 → 1.9.0 (GHSA-r4xh-jqrq-34v2). `sprintf-js` 1.0.3 stays
  (GHSA-hp3w-g68c-fv3c): no patched release exists, and it is reachable only
  through mammoth's command-line entry point, which the backend never loads.

### Changed

- **Node.js floor is now 22.13.0** (`engines.node`; `mcp-docs` 22.12.0). With
  `engine-strict=true` the locked tree already refused older Node 22 releases
  (jsdom 28 and isomorphic-dompurify need ^22.13.0, vitest 5 and vite 8 need
  `>=22.12.0`), so the old `>=22.0.0` promised installs that failed with
  `EBADENGINE`.

## [0.9.0] - 2026-10-06

> Minor: fixes for seven security advisories (GHSA-527x, -9v4v, -r652, -mvgq, -59q7, -v22g, -98hf), page restrictions on every read, Confluence as a per-user toggle (standalone mode), image analysis in retrieval (ADR-027), dependency security updates. **Every user signs in again once after upgrading.** 237 commits since v0.8.0.

### Security

- **Dependency security updates.** `nodemailer` 9.1.1 → 10.0.13 (address
  parser denial of service, cross-transport TLS server-name reuse, malformed
  envelope recipients); `brace-expansion` → 1.1.21 / 2.1.7 / 5.0.12 and
  `fast-uri` → 3.1.8 (transitive). `@types/nodemailer` is dropped because
  nodemailer 10 ships its own type declarations. Nodemailer 10 requires
  Node.js 20+; Compendiq already requires 22+. `fastify` 5.12.1 → 5.12.5
  (malformed URLs reaching encapsulated not-found handlers, request body and
  header/boolean-schema validation bypasses, HTTP/2 trailer DoS),
  `dompurify` → 3.4.16, and the transitive `@grpc/grpc-js` → 1.14.5 and
  `nanoid` → 3.3.19.

- **Editor drafts are private to the account that wrote them.** The
  non-collaborative editor's autosaved draft was stored in the browser under
  the page alone, survived sign-out, and was offered through **Restore
  draft?** to the next account that opened the same page in that browser.
  Drafts are now stored per user id and only ever offered to that user.
  Signing out from the account menu now **discards that user's unsaved local
  drafts** (the sign-out confirmation does not warn about them). Pending
  autosaves in the signing-out tab are fenced immediately; those in other
  tabs are fenced once the sign-out is visible to them (browsers may
  replicate storage between tabs with a sub-millisecond delay), and anything
  written in that window stays under the signed-out user's own scope and is
  never offered to another account.
  A session that ends without a sign-out (expiry, a failed refresh) keeps
  them for the same user's next sign-in. Drafts saved by earlier versions
  have no owner: they are deleted at app start and are never offered.
- **Command-palette recent searches are private to the account that made
  them.** The terms listed under **Recent Searches** in the command palette
  (Ctrl/⌘ K) were stored in the browser without an owner, survived sign-out,
  and were shown to the next account that opened the palette in that browser.
  They are now stored per user id and only shown to that user; nothing is
  recorded while no one is signed in. Signing out from the account menu
  deletes them; a session that ends without a sign-out keeps them for the same
  user. The list saved by earlier versions has no owner: it is deleted at app
  start and is never shown. Likewise, the space selected in the sidebar page
  tree is now forgotten when the session ends, so the next account no longer
  starts in the previous account's space.
- **A refresh token no longer works as an access token.** Access and refresh
  tokens were signed with the same key and issuer, and the bearer check did
  not look at the token's purpose. A refresh token, including one already
  revoked by logout, was therefore accepted as `Authorization: Bearer` on
  protected API routes and the collaboration socket for up to seven days.
  Each token now declares its purpose in its signed `typ` header (`at+jwt` for
  access, `rt+jwt` for refresh). Every bearer check requires the access
  marker, and `/api/auth/refresh` refuses access tokens. Tokens issued before
  this change carry no marker and are refused, so **every user signs in again
  once after upgrading** (#1683).
- **Page restrictions now apply to every non-RAG read.** A Confluence page
  with custom permissions (`inherit_perms = false` plus page ACEs, from the
  admin access-control routes, the Enterprise bulk route or restriction sync)
  was refused by page detail but still appeared, for users with a role on its
  space and no ACE, in lists, trees, hierarchy, search results and snippets,
  facets, graphs, space counts and home pages, pins, status counts, sub-page
  LLM context and several page-scoped routes. All of them now apply the
  restriction in both editions; administrators' listings are unchanged. RAG
  retrieval keeps its documented gate (space-level, plus the Enterprise
  `rag_permission_enforcement` post-filter). ACE and group-membership changes
  now invalidate page caches from the database, so no cached view keeps a
  newly restricted page. Semantic and hybrid `/api/search` authorize a
  candidate pool of at least twice `limit` before applying `limit`, so
  results fall short only when more unreadable pages than that headroom rank
  first; their analytics rows count the results actually returned.
- **Status changes for unreadable pages.** Presence heartbeat and stream
  answer 404 instead of 403 (leaving answers 204); the version list answers
  200 with no versions instead of 403; single versions, semantic diff and
  restore answer 404 instead of 403; a collaboration join closes 4404 instead
  of 4403 (mid-session revocation still closes 4403); watching an unreadable
  or missing page answers 404.
- **The shared AI answer cache no longer replays answers from pages the
  asker cannot read.** `POST /api/llm/ask` builds its page-tree context per
  user (private standalone pages and restricted pages drop out), but the
  cached answer was keyed on the requested page id. A user who asked the same
  question with the same page selected received the answer another user had
  generated from content they may not read, and it was saved to their
  conversation. Cached answers are now keyed on the exact prompt the model
  receives, including the exact bytes of any knowledge-base images shown to
  it, so a cached answer is served only when it was generated from the
  same context; users with the same readable context still share cached
  answers. Edits and permission changes that change that context no longer
  hit an older answer. Follow-up questions in an existing conversation are no
  longer written to the shared cache. Existing cached answers stop matching
  once, for one `LLM_CACHE_TTL`.

### Changed

- **Inspector Details: Source first, remedies beside warnings, deletion fenced
  by consequence.** The tab opens with a **Source** block — `Confluence · KEY`
  or `Local space · KEY`, last synced (date stamp visible, time-of-day in the
  tooltip), version, the Confluence link — and carries the Confluence verbs:
  `Pull latest from Confluence…` now confirms first and states what it does
  (replaces the local title and content, keeps labels and any draft; the
  collapsed rail's Re-sync uses the same confirm), and `Move to Confluence…`
  sits there for local articles. Document health puts its remedy on the same
  block (`Index now` / `Retry indexing` / `Re-check quality` / `Open
  Assistant`, which only opens the Assistant tab) beside `Record verification`,
  and names the quality band when the page is healthy. Page actions are one
  flat list of 32px rows with no `More actions`; a local article's `Move to
  trash` is an ordinary row (it is restorable for 30 days) while a Confluence
  page's `Delete in Confluence…` and `Move to a local space — deletes the
  Confluence page` sit behind the Danger zone. Freshness and index chips are
  passive (no tab stop; the date is in the visible text) and the index Retry
  is a real 32px button; the quality meter's empty segments move from ink at
  50% to the interactive-border token — the one value that clears 3:1 against
  every ground the chip sits on and 3:1 short of a filled segment in both
  themes — and stay legible under forced colours; every destructive control
  focuses in Steel; note threads are hairline-separated rows; the freeze
  refusal links to Confluence settings; the mobile inspector's close control
  is 32px.
- **Inspector Details: one status-chip recipe, legible in Graphite.** The
  Document health row's verification, freshness and search-index chips now
  share one 24px pill with a hairline, the compositing tint, secondary ink and
  a leading glyph on every state; the label chips and the space tile take the
  same fill. The `Not Embedded` pill and the space tile were `bg-muted`, which
  measured 1.04:1 on the inspector's pane in Graphite and vanished. The quality
  meter's empty segments are now ink at 50% instead of the hairline, so a low
  score reads as one of four rather than a single tick. The index chip says
  `Not indexed` / `Indexing…` / `Indexed <date>` / `Indexing failed`, matching
  the health sentence above it; every readout in the panel is sentence case;
  the inspector prints one absolute date stamp (day precision, with the year)
  everywhere a date appears; the quality summary renders its Markdown emphasis
  instead of printing `**bold**`; the embedding Retry control and `Move to
  trash` meet the 13px / 32px floors; and the empty Notes state is one row
  aligned with its heading instead of a 156px illustration.

- **Header destinations, tree on the chassis, one lifted workspace card
  (ADR-010 v1.7, v1.8).** Pages / AI / Graph move from the left icon rail to flat
  tabs in the top bar. The route's sidebar (page tree, AI conversations,
  settings) now sits directly on the frame in a wider left column, and the
  page inspector is attached inside the workspace card beside the document,
  resizable from its own left edge like the tree. The frame is one flat colour
  in both themes (the diagonal chassis wash is retired; in light mode it is now
  `#F5F5F5`), and the card carries
  a light shadow that follows its rounded corners. The edit toolbar now folds
  tools into Insert by measured overflow, so it no longer grows a horizontal
  scrollbar that lifted its tools off centre at some widths. The mobile drawer
  and inspector sheet are unchanged.

- **Rejected page deletes no longer corrupt Library caches (#1668).** Page
  removal now waits for a successful DELETE, adjusts totals only for cached
  result sets that contain the confirmed row, and invalidates page, tree, pin,
  trash, and space-derived data for reconciliation. Failed deletes preserve
  inactive rows and totals even when the follow-up fetch also fails.

- **LLM response-cache lock releases preserve the current owner (#1660).**
  Every cache-stampede lease now carries a per-acquisition UUID and releases
  through an atomic compare-and-delete, so a request that outlives its TTL
  cannot delete a successor's live lock. Redis-unavailable and cache-wait
  timeout generation fallbacks remain unchanged.

- **Version restore concurrency (#1659).** The optional optimistic version is
  now checked against the live page row under its transaction lock, before the
  superseded snapshot or restored content is written. A concurrent edit wins
  and the restore returns 409; callers that omit the version retain the existing
  unconditional restore behavior.

- **Upgrade the client inference dependency family (#1654).** Transformers
  4.3.0 brings ORT node 1.30.0 and web 1.31.0-dev.20260914-8d85527a0;
  the resolved sharp 0.35.4 and adm-zip 0.6.1 no longer need the obsolete
  Transformers 4.2.0 overrides. Load models through API-relative local paths
  so the new Hub ID validation cannot reject Compendiq's `org--name` asset
  IDs. Same-origin authentication and existing OPFS caches are preserved.

- **Immutable article baselines and protected-writer enforcement (#275,
  #276).** Added canonical manifest-v1 digests, exclusive retained media,
  append-only freeze/thaw evidence, shared writer intents, and conservative
  recovery, then registered enforcement version 1 across collaboration, sync,
  purge, and subtree/cascade writers. Creation is installed but default-off:
  activation requires a ready single-protocol writer deployment and the acting
  administrator's Confluence integration explicitly off; new baselines also
  require standalone page provenance and the acting user's integration off.
  Existing freeze enforcement, thaw, and evidence access remain independent of
  that mode. Governed signing/approval (#278) and the full UI (#277) are not
  included.

- **An analysis whose only schema violation is inside `structured` is kept
  (#1615).** Measured while driving #1619's arm B backfill over the 187-image
  corpus: 9 images produced a payload that broke a bound only in the OPTIONAL
  `structured` block — `chart.trend` over 120 characters (6), a
  `diagram.nodes[]` entry over 50 (1), a `diagram.edges[]` entry over 70 (1),
  26 diagram nodes against a cap of 25 (1) — while their `description` and
  `visibleText` were in bounds, and the client discarded the whole analysis as
  `malformed`. That left **4.8 % of a real corpus permanently unanalyzable**
  with its pages *partial* forever: the bounds are already maximal at the
  16,384 ceiling (`imageAnalysisCeilingScale` returns 1), so no ceiling raise
  widens them, and stating every cap in the prompt still left 2 of 4 re-probed
  images violating one. The block is now dropped and the payload re-validated
  — exactly what a model emitting no structured block would have produced.
  Nothing else is relaxed: a violation in `description`, `visibleText`,
  `language` or `limitations`, a reply with no JSON object, a mixed violation,
  a refusal, an empty payload and a `length` finish all still fail.

- **The ADR-027 B-vs-C retrieval pair is captured (#1619).** Both arms on
  `a9f0fbb8`, DE image fixture, Qwen3-Embedding-4B Q8_0 at 2560 dims, FTS
  `german`, rerank off; arm B analysed **187/187** images with `qwen3.8-27b`.
  Page **R@1 .9320 → .9806** (+4.85 pp, 16 W / 1 L, McNemar exact
  **p = 0.000275**, 95 % bootstrap CI [+2.34, +7.72] pp over 65 page
  clusters), R@5 .9871 → **1.0000**, R@10 .9968 → **1.0000**, MRR
  .9599 → .9903 (+3.04 pp, CI [+1.47, +4.84]), image-negative leakage@1
  **0 of 24** on both arms, query cost p50 56.7 / p95 65.5 ms. So on this
  corpus image analysis retrieves the expected page **better than no image
  analysis** — and that is the whole claim: the pre-registered primary is
  answer correctness, **no human judging was taken** (amendment A-5), so the
  gate verdict stays **inconclusive by design** and nothing here says anything
  about the retired ADR-025 image leg. Artifacts and full provenance:
  `backend/src/domains/llm/eval/artifacts/1611/`.

- **BREAKING — the legacy image-embedding path is retired (#1618 stage 2,
  migration 118).** The authorisation, verbatim: **"Remove it, nobody was
  using it in production."** The basis is that it was **unused in production**
  and carried **standing maintenance cost**. It is explicitly **not** a
  measurement, and nothing in #1619 justified it: the pre-registered primary
  (B vs A) was **never measured** — arm A needs a vision-language *embedding*
  endpoint the owner will not stand up — **no human answer-correctness
  judgement was taken**, arm B stands at **100 of 187** images analysed, and
  what #1619 did capture is arm C and the legacy-revision-C control, which
  show #1617's lexical change to be a measured **no-op** on that corpus.
  ADR-025 is **superseded in full**; AC-4's "passing verdict" route is
  superseded in writing by ADR-027 amendment **A-5** plus the owner's explicit
  go. Migration 118 drops `page_image_embeddings`, `pages.image_embedding_dirty`
  and its partial index, the `image_embedding` assignment row, the
  `image_embedding_*` and `rag_image_leg_enabled` / `image_index_last_run`
  settings rows, and **narrows** the `llm_usecase_assignments` CHECK to the
  eight surviving use cases — the first migration to narrow it. It removes no
  page content and no attachment bytes. **Rollback is a restore**, not a down
  migration: `docs/runbooks/image-embedding-retirement.md` carries the
  `pg_dump` set, the two-arm restore procedure and its exercise record.
  Pictures stay retrievable and citable through ADR-027's image *analysis*
  (derived, provenance-marked `page_embeddings` chunks) — one index, one query
  embed, no third RRF leg, and a text-only chat model can still cite a
  diagram.

- **The ADR-027 gate is re-registered B vs C, and no condition can be dropped
  in silence (#1619).** Arm A needs a real vision-language *embedding*
  endpoint; the owner declined to stand one up (the goal being to remove VL
  embedding entirely), so arm A is permanently unobtainable and every
  endpoint that named it is re-registered or retired in writing — ADR-027
  "Amendment (2026-09-16, #1619)", drafted A-1…A-6. `--unblind` now requires
  `{B, C}` and refuses a primary with no registered comparator (an arm A
  report no longer parses at all — #1634 narrowed `EVAL_ARMS` to `[B, C]`,
  correcting the claim this entry first made that it stayed accepted as a
  secondary pairing); the primary,
  the secondary pairs, the pilot and the safety endpoints run C → B, and each
  condition names the arms it scored. **O5's image-evidence guardrail is
  retired**: under B vs C the paired endpoint is null by construction and
  `decideGate` used to omit the row, so a B-vs-C run would have passed a rule
  one condition shorter than the one on record — it is now printed as a
  `retired` condition and excluded from the aggregation. **A pilot stop prints
  the conditions too**: ψ below the floor pre-empts the DECISION (the
  aggregate stays `inconclusive-by-design`), not the record, so a stopped run
  can no longer swallow the retired row or a measured safety failure.
  **O7 becomes an
  absolute cap on arm B's own image-negative leakage** in queries (arm C leaks
  0 on every negative by construction, so the paired reading compared against
  a constant), and a slice below O2's 48 negatives reads `inconclusive`.
  `--control-a` becomes **`--control-legacy-c`**: text-gate reports record
  `revisionSha` where git can answer for a clean tree, and the scorer refuses
  a side without one or two sides sharing a revision — nothing checked the
  revision before, so legacy controls were published under the label "C vs
  A". `sources[].attachmentUrl` is **stripped from the judging sheet** and
  added to the blinding guard's forbidden keys: it is present only on an arm
  with an image leg, so under the amended primary it separates exactly the two
  arms being compared. **Retirement of the legacy image-embedding path
  (#1618 stage 2) proceeds because it was unused in production and carries
  maintenance cost — not because a measurement justified it — and no human
  answer-correctness judgement was taken for #1619** (the owner declined the
  judging burden), so the figures on record are retrieval metrics only; the
  ADR says both plainly.

### Removed

- **#1618 stage 2 — everything the image-embedding leg owned.** Backend:
  `vl-embedding-client.ts`, `image-embedding-probe.ts`,
  `image-embedding-index.ts`, `image-embedding-service.ts`,
  `image-leg-search.ts`, `image-embedding-target-dimensions.ts`,
  `routes/llm/llm-image-index.ts` and the `image_embedding` probe/assignment
  routes; `resolveImageEmbeddingUsecase`, `getRagImageLegEnabled`,
  `ImageEmbeddingDimensionMismatchError`. Contracts: the `image_embedding`
  member of `LlmUsecaseSchema`, `SearchResult.imageHits` / `imageOnly` /
  `imageTextSynthesized`, the `image_only_context` refusal reason and
  `degraded_reason = 'image_leg_unavailable'` (historical `search_analytics`
  rows keep the text; no CHECK constrained that column). Settings UI: the
  Image-leg toggle, the MRL truncation-width control, the image-embedding
  probe chip and the Image-embedding assignment row. Eval: the paired
  `--images` axis, `EVAL_IMAGE_EMBEDDING_*`, `eval/vl-stub-server.ts`,
  `tools/vl-embedding-shim/` and its CI job; `--arm A` is refused like any
  unknown arm. Docs: `docs/runbooks/image-index.md` (rewritten as
  `image-analysis.md`) and `docs/runbooks/vl-embedding-dev.md`.
  `core/services/image-embedding-dirty.ts` was **renamed**
  `image-analysis-dirty.ts` with the column it writes, and
  `IMAGE_PROBE_TIMEOUT_MS` became `VISION_PROBE_TIMEOUT_MS`.

### Fixed

- **Local writes to synced pages while Confluence is off** (AI improvement
  apply, version restore, label edits) now require the same page access and
  edit rights as the page editor.

- **Conversation pagination retains PostgreSQL microseconds (#1667).** Opaque
  keyset cursors now carry the exact six-digit `updated_at` ordering key plus
  the UUID tiebreaker, so conversations inside the same millisecond are returned
  exactly once instead of disappearing after a page boundary. Precision-losing
  legacy cursors are rejected with 400; the conversation sidebar restarts its
  traversal from the first page when that happens.

- **Refresh-token rotation is atomic and single-use.** `POST /api/auth/refresh`
  now claims the presented refresh token with a conditional update and inserts
  its successor in the same transaction under the user's row lock, so one
  refresh token can never yield two usable successors. A replayed or
  concurrently re-presented token revokes its family as before, and family
  revocation, logout, role changes and deactivation serialize with rotation so
  no successor can outlive them. Lock waits are bounded: a refresh that times
  out returns a retry-safe 503 (`code: "refresh_busy"`) without consuming the
  cookie, a rotation that stalls inside its transaction is ended by the
  database after 10s idle, and a revocation that times out runs without the
  lock under its own deadlines and then retries once under it, so a stalled
  rotation's successor is still revoked. If a logout's revocation cannot run at
  all, logout answers 503 (`code: "logout_busy"`) and keeps the cookie instead
  of reporting success, and the SPA keeps the session and offers a retry. In
  the SPA, refresh, login, registration, setup, SSO exchange and logout
  requests are serialized across tabs (Web Locks, or an IndexedDB lease on
  plain-HTTP deployments), so tabs sharing the cookie no longer log each other
  out by refreshing at the same moment. A refresh that fails transiently no
  longer signs the user out: only the retry-safe 503 is retried (with the lock
  released between attempts), and network or proxy errors are reported without
  a retry.

- **Page hierarchy metadata follows per-page visibility.** Local-space trees,
  page lists and trees, breadcrumbs, children, graphs, pins, filter facets and
  space summaries now show only pages the caller can read (assigned Confluence
  spaces, shared standalone pages, the caller's own private pages); a hidden
  parent is presented as a root. `/has-children` and `/children` answer a
  collision with an unreadable page like the detail route instead of 409, and
  the focused graph keeps enforcing Confluence page restrictions. Cached trees
  and lists are invalidated by role and group changes.

- **Page saves are now single-flight per editing session (#1662).** Rapid
  repeated `Ctrl`/`Cmd`+`S` gestures, including saves that first drain pending
  draw.io work or commit a collaborative snapshot, now share the operation
  already in progress instead of sending the same stale page version twice.
  If the current editor is discarded or the retained `/pages/:id` route moves
  to another article while that operation is pending, Edit remains visibly
  unavailable until the older flight settles, rather than exposing a new
  session whose Save would be silently dropped. The guard releases after both
  success and failure so an intentional retry still works.

- **Fresh migrated installations now promote the first real registration to
  administrator (#1661).** The migration-seeded `__system__` template owner no
  longer makes `/api/auth/register` assign the ordinary user role. Registration
  and `/api/setup/admin` now share one transaction and users-table lock, so
  concurrent bootstrap requests produce exactly one real administrator; later
  open registrations remain regular users and a raced closed registration is
  rejected by the existing policy.
  The bootstrap sequence diagram also renders its transaction separator
  correctly instead of failing Mermaid parsing.

- **Trashing a standalone article now takes its whole sub-article subtree with
  it (#1636).** `DELETE /api/pages/:id` soft-deleted exactly one row, so its
  live descendants kept `parent_id` pointing at a trashed page: `GET
  /api/pages/tree`'s `LEFT JOIN pages parent_page ON (…) AND parent_page.deleted_at
  IS NULL` answered `parentId: null` for them and the sidebar rendered them as
  top-level pages. `has_children` on `GET /api/pages/:id` matched
  `parent_id = confluence_id` only, so a standalone parent reported `false`
  however many sub-articles it had, and no dialog could warn. Soft delete and
  `?permanent=true` now walk the subtree in one statement
  (`core/services/page-subtree.ts`; `UNION`, so a `parent_id` cycle terminates
  instead of hanging the request) and `hasChildren` uses the tree's
  dual-identifier join. `GET /api/pages/:id` gains `descendantCount` (the live
  STANDALONE descendants OF THE CALLER'S OWN — exactly the rows the cascade
  takes), and all three delete dialogs name what the action costs from
  `shared/lib/trash-copy.ts`.

  A cascade only ever touches rows the caller may act on. Both cascades guard
  on `source = 'standalone'` (Confluence owns a synced row's lifecycle, and its
  sync upsert would resurrect anything trashed locally) **and** on
  `created_by_user_id` (`POST /api/pages` validates a `parentId` for existence
  and space but not for ownership, so another user's article can legitimately
  sit inside this subtree — trashing it would put it in a trash its owner
  cannot restore from, and `?permanent=true` would destroy it outright). A row
  either guard skips stays live under a trashed parent, so the tree renders it
  at the root: that orphan is the stated, deliberate cost of not acting outside
  the caller's authority. A subtree whose parent identifier is ambiguous — a
  standalone page whose PK is also another page's `confluence_id`, which
  `pages.id` being a serial makes reachable — is REFUSED with 409
  `subtree_identifier_ambiguous` rather than resolved, the same rule
  `PUT /pages/:id/move` and the bulk selection resolver already follow (#1166,
  #1167); resolving it either way would cascade into an unrelated tree.

  Restore puts back the whole delete BATCH (the rows sharing the cascade's
  single `deleted_at`), and answers 409 `Restore "<title>" first` when the
  page's DIRECT parent is still in the trash *and* is one the caller can
  actually restore — their own standalone row. A live direct parent never
  blocks a restore however far up the chain something else is trashed, and an
  unrestorable trashed parent (Confluence-sourced, or another user's) no longer
  blocks it either: refusing there left the row stuck until the 30-day purge
  destroyed it. `POST /pages/bulk/delete` shares the walk and its guards; its
  response still counts the selected pages.

- **Image analysis asks the provider not to think (ADR-027 D8 erratum,
  #1619).** A reasoning vision model spends **82.0–93.3 %** of its output
  tokens on a thinking pass at the shipped 8,192 ceiling (measured over the
  ten rows of #1619's vision pre-check, tabulated in ADR-027; one row reads
  99.96 % at a 16,384 ceiling, off a generation cut at the host's 8,192-token
  context wall), and those tokens come out of the same
  `max_tokens` budget the analysis payload needs: on the 187-image eval
  corpus, 14 images failed deterministically at the shipped 8,192 ceiling
  (8 `truncated:8192`, 5 `malformed`, 1 `rejected:400`) and each would have
  gone `failed_terminal` after five attempts. The analysis request — and only
  the analysis request, never a chat or answer call — now carries the shipped
  non-thinking hints, so the ceiling and the 120 s per-image budget did not
  have to move. One of those fourteen images was re-probed with the hints
  (`waermepumpe__3.png`: HTTP 400 after 73.2 s → a valid payload in 62.8 s);
  the other thirteen were not re-run, because the provider host stopped
  answering before the backfill could complete. The hints
  are advisory: strict OpenAI hosts are sent none, and a provider that ignores
  them keeps reasoning.

- **`--arm B` reaches arm B's index state unattended (#1619).** Two gaps, both
  the harness's: the image seeder never raised `pages.image_analysis_dirty` —
  that flag IS the analysis queue (ADR-027 D6.2) and migration 116's
  initial-backlog UPDATE runs before any corpus page exists — so the reconcile
  claimed nothing, no analysis was ever written and the run died at its
  `--backfill-timeout` reporting 0/187; and nothing re-embedded afterwards,
  while `embedPage` is the only writer of derived `page_embeddings` rows, so
  the top-K carried no derived chunk and the run was refused at the 50%
  image-evidence floor. The seeder now raises the flag through the product's
  own writer (`markPageImagesDirty`), and `eval/arm-b-backfill.ts` drives the
  product's own entrypoints — `runImageAnalysisBatch()` then
  `processDirtyPages()` — from inside the process that owns the run's
  `ATTACHMENTS_DIR`, which is what an external driver could not see. It
  refuses a state it cannot advance (a `failed_terminal` row under the ceiling
  in force, an intake skip, an unassigned or drifted identity, a failing embed
  pass) instead of spinning to the deadline.

### Added

- **Confluence is now a per-user toggle, and off means standalone mode (#1623,
  migration 119).** The authorisation, verbatim: **"When confluence is off the
  app should be in standalone mode, all features should work just with no sync
  to confluence."** `user_settings.confluence_enabled` is `BOOLEAN NOT NULL
  DEFAULT TRUE`, so every existing deployment is untouched and a row that
  predates the column reads as enabled — the no-row read path in
  `GET /api/settings` emits the same `true`. `confluenceEnabled` is
  **required** on `SettingsResponseSchema` (a client that cannot see the flag
  would keep nagging a standalone user) and **optional** on
  `UpdateSettingsSchema`, where an omitted key leaves the column alone.
  **Off is not a degraded product:** pages, the editor, search, the AI
  assistant, Q&A, quality analysis, versions and the knowledge graph all keep
  working on the local corpus. Scheduled and manual sync stay idle and no save,
  move or delete is pushed upstream — a page that synced earlier stays fully
  editable, movable and deletable, its writes landing locally while it keeps
  its `confluence_id` and its history. **Credentials are retained, never
  cleared**, so switching back on needs no re-paste, and
  `Confluence not configured` stays reserved for an *enabled* user whose
  credentials are missing or broken. **No surface asks for a URL or a PAT while
  the flag is off:** Settings → Confluence renders the credential form only
  behind a `Sync with Confluence` switch that saves on flip (the panel's Save
  still submits credentials only); the first-run wizard's Confluence step
  offers `Use Standalone Mode`, and a successful connection test re-enables the
  integration; Spaces & Sync drops `Fetch Spaces`, `Sync Selected` and the sync
  overview while keeping the saved space selection listed and editable; the
  Library's browse-empty state answers the mode ahead of both Confluence
  branches and carries no primary action, because there is nothing to finish in
  Settings; the Getting Started checklist renders three milestones instead of
  five, omitting the two Confluence steps rather than greying them out or
  ticking them; and version history reports a new `skipped_confluence_off`
  backfill status — "the list below is this page's local history" — instead of
  the credential prompt `skipped_no_credentials` earns. One backend truth
  source, `isConfluenceEnabled(userId)` in
  `domains/confluence/services/sync-service.ts` (`true` when no row exists);
  `getClientForUser` returns `null` when the flag is off, and because it also
  returns `null` for enabled-but-unconfigured, a caller that must keep working
  locally asks the helper instead of inferring the mode from a null client.
  Every read is `confluenceEnabled === false`, never a falsy test: a payload
  from a backend predating the field legitimately omits the key, and falsy would
  read *unknown* as *off* and turn a connected user's workspace standalone.
  **A local write succeeds; only a Confluence-ONLY operation refuses** —
  creating a page *in* a Confluence space, `POST /pages/bulk/sync`,
  `POST /embeddings/force-embed-tree` and `POST /pages/:id/relocate` answer
  `Confluence integration is disabled`, `POST /api/sync` answers 200 with the
  same sentence and writes no `SYNC_STARTED` audit row,
  `GET /api/spaces/available` answers 409 and a `selectedSpaces` write 422,
  while `DELETE /pages/:id` deletes the local row and leaves the upstream page
  alone. Re-enabling introduces no reconciliation model: a standalone stretch is
  reconciled by the existing `local_modified_at` conflict path on the next sync.

- **O15 labelling packet and validator (ADR-027, #1619).** The gate's primary
  endpoint runs on the image-dependent labels, and that classification is an
  independent human pass — so the two scripts that carry it decide nothing.
  `backend/scripts/build-label-packet.ts` re-presents all 309 shipped image
  fixture labels as a worksheet (CSV for the spreadsheet pass, JSONL with the
  per-image detail structured, and a header quoting ADR-027's definitions of
  image-dependent and image-negative verbatim with a worked example of each):
  the query, the page, every picture on it with the attachment key it is
  scored under and the file on disk, what `expectedImages` already says, and
  two EMPTY decision columns. It refuses to write a packet in which one is
  filled. `backend/scripts/validate-label-packet.ts` reads the returned file
  (either shape) and refuses an unknown, duplicated or missing label id, a
  value outside `true|false` or the class list, a class without a `true`, a
  `true` without a class, a `true` on a label with no expected image, and more
  than 5 image-dependent labels on one page — then reports every O2 count it
  cannot fix (190 image-dependent with the 144 floor, 48 image-negative, ≥ 45
  pages, 197 control queries per language) **with the distance still to go**,
  and prints what `auditSample` — the function `--unblind` decides under —
  would make of the labels. `--write` records them in `fixture-de-images.json`
  through the raw JSON, so every existing field survives and a second run is
  byte-identical. The packet itself is generated, not committed; the fixture
  diff is. Runbook: `docs/runbooks/retrieval-eval.md` "The O15 labelling
  packet".
- **Image analysis processing card and retirement preparation (ADR-027, #1618
  stage 1).** Settings → AI Models → Embeddings gains an **Image analysis**
  card beside the legacy Image index card — *is it running?*, where #1615's
  row on LLM providers answers *can it run?*. It reports rows by status with
  `analyzed` and **`stale`** kept apart, skip reasons by name, the two
  distinct backlogs ("analysis complete, text embedding still pending" costs
  no vision call; a partially analyzed corpus still owes calls), the retained
  model identity and whether it matches the assignment (D13's third gate, so a
  backlog that will not drain is no longer the only symptom), and the last
  batch's three steps including a stop's reason and HTTP status. Three
  actions — **Process now**, **Retry failed** and **Re-analyze all**, the last
  behind a confirm dialog that states the scope — the exact image count, or
  the set it covers when the status could not be read — and the cost
  before it runs and refused with a 409 while a corpus re-embed or a shadow
  backfill holds the one-active-run slot. Unassigned renders as the pause it
  is, not an outage: valid descriptions stay searchable, changed images stay
  pending and authored text search is unaffected. A failed status read says the
  status could not be *read*, states that nothing was touched, and keeps all
  three actions available. Four new admin routes behind Zod contracts
  (`GET /api/admin/embedding/image-analysis` plus the three POSTs) over reads
  #1616 already shipped — no DDL, no new SQL. `useNoticeRetry` is now one
  shared module instead of two hand-copies.
  **Preparation only:** nothing legacy is removed. The destructive half (the
  forward migration, the module and settings deletions) is written, reviewed
  and **held** in `docs/held-migrations/`, gated on #1619's passing verdict and
  an explicit owner go. Its recovery procedure —
  `docs/runbooks/image-embedding-retirement.md` — ships with it, rehearsed end
  to end on disposable databases, and records three amendments to ADR-027's
  dump set: `pages.image_embedding_dirty` is not in it, the dump needs
  `--clean --if-exists`, and — because that makes `admin_settings` and
  `llm_usecase_assignments` restore *wholesale* — the rollback has to capture
  the replacement's own `image_analysis_*` rows and vision assignment before
  the restore and replay them after it, or a rollback of the legacy leg
  silently rewinds the retained analysis identity with it.
  ADR-027 errata move the MRL-width, probe-chip and
  Image-leg-toggle removals to the destructive half (they still gate live
  serving code) and add `image_index_last_run` to the rows it deletes.
- **Lexical chunk resolution (ADR-027 D10, #1617).** The keyword leg's
  candidate set is now `pages.tsv` ∪ the DERIVED per-chunk documents
  (`page_embeddings.chunk_tsv` where `metadata.source = 'image_analysis'`), a
  page's lexical rank is the greater of the two, and every lexical and
  exact-identifier page hit resolves to the CHUNK that matched — ordered
  `(chunk_tsv @@ q) DESC, ts_rank DESC, chunk_index ASC`. A fact that exists
  only inside a screenshot is therefore findable lexically. **This is a
  measured retrieval change that reaches AUTHORED hits too:** `chunkText` was
  `substring(body_text, 1, 500)` for every keyword row, so the reranker's
  input and the `/api/search?mode=hybrid` snippet now carry the matching
  passage instead of a page prefix. The prefix survives only for a page with
  no `page_embeddings` row at all. `pages.tsv` is unchanged, so authored page
  ranking is bit-identical; a page with five matching images is still one
  candidate at one rank, and there is no third RRF leg. The exact-identifier
  pin keeps its `rag_context_chars_per_page`-sized lede unless a chunk really
  matches the identifier (erratum #1617/Q1). `/api/search?mode=keyword` keeps
  its own authored-text SQL (erratum #1617/Q2) — a recorded asymmetry, see
  `docs/runbooks/retrieval-eval.md`.
- **Image evidence in answers and citations (ADR-027 D11/D12, #1617).**
  `SearchResult` gains `derived` provenance read from the chunk's `metadata`,
  so a derived chunk is an ordinary result: same MMR, the same
  `RERANK_DOC_MAX_CHARS` window with no exception, and a measured row for
  `computeRetrievalConfidence`. A text-only chat model answers from the
  description. `/llm/ask` appends one `kind: 'image'` source per distinct
  `(pageId, attachmentStore, attachmentKey)` among the answer's top-K derived
  rows (best fused rank first, capped at 4) carrying `attachmentUrl`,
  `similarity: null` and four new optional `SourceSchema` fields —
  `attachmentStore`, `attachmentKey`, `contentHash`, `analysisVersion` —
  which `toPersistedSources` copies together with `kind`/`attachmentUrl` or
  not at all, so a reopened conversation round-trips them. Replay still
  re-applies page visibility: a revoked page's entry is `unavailable` hash or
  no hash. The optional answer-time image bytes for a confirmed
  vision-capable chat model are re-sourced from derived provenance, under the
  same count, byte, format and ACL limits — falling back WHOLE-SET to the
  legacy image leg's hits when no row in the answer's set carries provenance,
  so an instance with `image_embedding` assigned and nothing analyzed yet
  keeps the chips and pictures it had (and `image_only_context` keeps its
  three discriminating arms instead of promising attachments it cannot
  produce). #1618 retires the fallback with the leg.
- **Migration 117 — the derived lexical arm's own index (#1617).**
  `page_embeddings_derived_chunk_tsv_idx`, a
  `gin (chunk_tsv) WITH (fastupdate = off) WHERE metadata->>'source' =
  'image_analysis'`. 116's full GIN plus its `page_id` btree partial served
  the arm only while idle: after a corpus-wide analysis batch the full GIN's
  pending list re-priced the plan and the arm scanned every derived chunk
  behind a `chunk_tsv` filter — measured 8.9–10.4 ms for a one-row match
  against 0.021 ms with this index, at 429 pending pages on a 4,001-page
  corpus (review r2 re-measured the full statement at 7.8–9.0 ms steady plus
  an 18–74 ms tail). `fastupdate = off` is what keeps the new index out of
  that state: a plain partial GIN is already a 5–10× win, but it pends
  identically, so its cost tracks the pending list and a bad window remains.
  Only the embedding worker's own derived inserts pay the reloption, at
  ~38 µs per derived chunk.
- **Image analysis in the text index — ingestion half (ADR-027, #1616).**
  Migration 116 adds `pages.image_analysis_dirty` / `image_analysis_revision`
  and a trigger-maintained, GIN-indexed `page_embeddings.chunk_tsv` (rebuilt in
  the same transaction as `pages.tsv` on an FTS-language change). A new
  `image-analysis` worker (one bounded batch per sync cadence, lease
  `worker:lock:image-analysis`) sweeps stale analyses, reconciles every
  changed page's image references into `page_image_analyses`, and analyzes
  pending images with the assigned vision model — with backoff, a terminal
  state at 5 attempts, provider-status and uniform-rejection stops. `embedPage`
  composes valid analyses as derived chunks after the authored ones
  (`metadata.source = 'image_analysis'`), excluded from both page averages and
  from sibling assembly; an image-only page with a substantive analysis is
  embeddable and counted by coverage. Every image writer raises the new flag
  beside `image_embedding_dirty`. New Workers-tab knob `imageAnalysisBatchSize`
  (default 50, [1, 500]). Inference runs against #1615's assigned vision
  model, retained identity and `analyzeImage` client directly: with both
  halves merged there is no seam module left between them. A batch's job
  summary names `pagesFailed` and the number of unreadable references beside
  the analyzed/failed counts, so a batch whose only problem is a
  partially-unreadable page is not recorded as an unqualified success. A
  relocate that cannot read an attachment still refuses with a 400 naming the
  file, but a database fault while looking the attachment up is a 500 again,
  not a permissions complaint.
- **Image analysis (vision) use case (#1615, ADR-027).** `image_analysis` as a third non-inheriting ADR-021 use case: probe-gated assignment PUT (422 `reason` = `no_provider` / `no_model` / `text_only` / `unconfirmed`, previous assignment and retained identity untouched), retained identity in `admin_settings.image_analysis_identity` (pause, not purge), `GET/POST /admin/llm-usecases/image_analysis/capability|recheck`, the `reanalysis-scope` preview, `GET /admin/pages/:id/image-analyses`, the `image_analysis_max_output_tokens` setting (default 8,192, [4,096, 16,384]), migration 115 (`page_image_analyses`), `imageAnalysisPayloadSchema(T)` contracts, the pure `analyzeImage` client with D8's six failure classes, `chatCompletion()` (finish reason + usage), a bounded `probeVision` timeout, and the Settings → AI Models **Image analysis (vision)** card with **Max output tokens**. The use-case assignment rows and their capability strips now stack below 640 px instead of clipping. Every non-inheriting row's **"Assigned, but no model resolves"** line now follows the SAVED assignment rather than the draft, so it appears only once a pick is saved and persists through a draft-unassign of a saved-but-unresolvable `rerank`, `image_embedding`, `inline_completion` or `image_analysis` row until Save — verdicts describe what is saved, the same rule the egress sentence uses. A description OF a refusal or error screenshot is no longer classed `refused`: the pattern match on `description` counts only when nothing else in the payload read the image. Assigning `image_embedding` maps only a missing provider ROW to its 422; a database failure is a 500 again.
- Drag an article onto another in a local-space sidebar to nest it as a
  sub-article. Click the row's drag handle for the same move, including
  back to top level.
- Page icons can be tinted with the editor text-colour palette, the same
  Notion-style row of the selected glyph in each hue. Lucide and logo marks
  keep the colour; emoji and uploads do not.
- Sports and outdoor marks in the icon picker (hiking, diving, sailing,
  volleyball) and logos (Strava, Garmin, Adidas, Nike, Puma, The North Face,
  Komoot, AllTrails, Under Armour). PADI is not in the Simple Icons CC0
  set, so it is not in the catalogue.
- ADR-027 records the image-aware RAG architecture (#1611, #1614): page
  images are analysed once at ingestion by an explicitly assigned generative
  vision model and the resulting text is indexed by the ordinary text
  embedder beside the page's own chunks, replacing the separate image
  embedding space and its retrieval leg. The ADR fixes the storage, identity,
  invalidation, lexical-index and citation contracts for the implementing
  packages, specifies the vision reply's output-token ceiling as an admin
  setting outside the analysis cache key, and pre-registers the paired
  A/B/C quality gate — margins, sample size, single-judge protocol and a
  quality-only decision rule, all confirmed by the owner — that decides the
  cutover; the shipped image leg is unchanged until that gate passes.
- The retrieval eval can run ADR-027's pre-registered A/B/C comparison
  (#1614 PR2): `run-retrieval-eval.ts --images --arm A|B|C` measures one
  arm of the image corpus with the provenance the ADR requires (revision,
  corpus and query-set hashes, embedder, FTS, rerank and answer-model
  assignments, hardware, every retrieval knob and the command line) and
  refuses a pair that drifted in any of them — knob by knob — or an arm
  report missing what only that arm may carry (A's VL endpoint, B's vision
  model, output-token ceiling and analysis version pair); `--arm B` refuses
  a wrong revision right after the migrations, before the corpus is seeded,
  and `--arm C` asserts the ablation's state on the database rather than on
  a top-K window, reading `image_analysis` through the product's own resolver, the very predicate arm B
  requires — a resolvable provider and model, so migration 115's seeded
  `('image_analysis', NULL, NULL)` row is the unassigned state both arms
  agree on and not an assignment that refuses the arm. A report is refused
  on a dirty tree, since the recorded revision pins the prompts.
  `run-arm-answers.ts` asks every fixture question through the real ask
  route with `rag_answer_max_images = 0` and writes arm-blinded answer
  artifacts, counting each refusal's reason in the run's provenance and
  aborting the arm outright on an infrastructure refusal
  (`semantic_index_unavailable`) so an outage can never be scored as the
  arm's quality; `judge-arms.ts` merges the arms into one blinded judgment
  sheet, reads the ADR's pilot ψ over the first 30 judged pairs
  (`--check --mapping`, exit code 3 below the floor) so a run can stop
  before the remaining ~680 judgments, refuses to un-blind until every item
  has exactly one judgment by one judge and until every answer run's
  provenance matches its arm's retrieval report, and scores the paired
  endpoints with McNemar exact, a
  page-cluster bootstrap and the owner's margins into a single-judge
  verdict. Both of O2's pre-registered sizes decide: 190 image-dependent
  labels at full power, 144–189 at reduced power with the achieved power
  printed and the document labelled `REDUCED POWER`, and below the hard
  floor of 144 the sheet is refused (`--allow-underpowered` then scores it
  as tooling verification, deciding nothing — and reporting no achieved
  power, because a power figure describes a decision) — as are O2's page
  constraints
  and the EN/DE control counts at any N. The judge's file is verified, not
  just hashed at merge time: `--unblind` (and `--check`, over the file it
  was handed as `--answers`, when the operator's sheet is at hand)
  re-hashes `answers-<sheet>.jsonl` against the
  merge's record AND re-derives every row from the per-arm answers files, so
  a sheet rewritten after judging started — even with its own recorded hash
  updated to match — is refused; a sheet whose recorded `runId` is not the
  run being read is refused too. No arm has
  been measured yet — the baselines and the image-dependent labelling pass
  are #1619's and the labeller's; the ADR records that the answer model
  runs at the provider's default temperature.

### Changed

- **`image_only_context` keeps its three discriminating arms (#1617).** The
  answer-time byte pick prefers derived provenance, and a title-synthesised
  row by construction has none — so the pick falls back to the legacy image
  leg's hits for such a set, and the refusal still depends on the vision
  verdict, the cap and whether the bytes are readable, exactly as before. The
  rule, the flag, the fallback and the legacy leg are removed together in
  #1618.
- The `Sources (N)` disclosure on an answer now reports its state through
  `aria-expanded`, so a screen reader announces whether the citation list is
  open (it has two row types since #1617: pages and pictures).

- The page inspector's Details tab groups the Confluence link with provenance,
  places Notes before secondary page actions, and exposes the quality breakdown,
  timestamp, and full analysis summary through a keyboard- and touch-accessible disclosure.
- Notes uses readable 13px metadata and 32px controls that wrap on narrow screens.
  Empty and short lists fit their content; composing hides empty-list guidance,
  and longer lists retain capped scrolling with a visible keyboard focus outline.
- Pages per batch for the quality and summary workers is now set per worker
  under Settings → AI Models → Workers (default 5, range 1–100) and read at the start of
  each batch. The `QUALITY_BATCH_SIZE` / `SUMMARY_BATCH_SIZE` environment
  variables are removed and ignored.
  The controls preserve edits made during saving, report failed reads with
  Retry recovery, and use accessible input borders in both themes.

- Child pages lists use two columns by default. The editor toggle still
  switches to a single stack (`columns=1`); Confluence ignores the param.
  Listed titles sit with tighter vertical spacing, like consecutive document lines.
  A multi-word title keeps one underline through the spaces.
  Child page titles are medium weight, like Notion’s page names.
- Article Connections at the bottom of a page is collapsible and lays its
  groups out in two columns.
- Floating pop-up borders use a softened contrast rim across both themes, and light
  mode features matching frosted glass with 12px blur and 82% elevated fill.
- Floating HUDs and overlays (Bulk action bars, Command palette, Toaster notifications,
  Image lightbox controls, Page preview hover cards, Find & replace, inline writing aids,
  Knowledge graph node tooltips, pending shortcut sequence HUD, mobile table-of-contents button,
  mobile AI assistant bottom sheet, location picker, tag suggestions, use-case help popovers,
  and the comments drawer) use frosted glass (`nm-popover-glass`) for spatial depth above content.
  The article inspector tab bar is a translucent overlay; Outline, Details, and Assistant
  content scroll underneath it.
- Light mode's app-shell frame — the top header, left destination rail, and the
  gutter on all four sides of the workspace card — is `#EDEDED`. The frame still
  reads as a step under the white document, left navigation, and context rail.
  The inspector's Assistant / Outline / Details track is a lighter trough on
  that pane. Dark mode is unchanged.
- The AI page's composer no longer sits in a grey box: the sticky bar behind the
  input field and the diagram-mode setting strip paint the route pane's own
  colour, so the composer's hairline is the only edge in that region.

### Fixed

- On-device inline suggestions now start without a server-model assignment and
  recover after tab/idle unload. Fixed Transformers v4 runtime selection,
  CSP-safe module loading, nginx `.mjs` MIME handling, and chat-template use
  for Qwen3's short non-thinking completions. GPU sessions are disposed before
  reload; downloaded model files no longer appear as proof of GPU readiness.
- Server-backed inline suggestions retry once with `reasoning_effort: "none"`
  when a tolerant provider (LM Studio) ignores the non-thinking template hints
  and returns no visible text. The hint is retry-only: vLLM 0.10–0.12 reject
  it and newer vLLM forwards it into chat templates that can raise, so a
  failed retry yields the empty first reply and never counts against the
  provider's circuit breaker.
- Library search keeps Local and Confluence provenance consistent across
  Keyword, Semantic, and Hybrid results, including local pages in named spaces.
- Search keyboard navigation no longer enters stale results while a new query
  is pending. Removing a focused result returns focus to the query field, but
  scrolling it out of the virtualized viewport no longer jumps back to Search.
  Filter dropdowns no longer add invisible duplicate Tab stops.
- Search modes, space scope, and Filters remain usable on narrow phones and
  sidebar-constrained tablet layouts without clipping or collapsing the scope.

- Quality and Summary workers share renewed locks across scheduled and manual
  runs, preventing duplicate inference and recovery of articles still in flight.
  Failed articles no longer count as successful processing, and BullMQ records
  batches containing errors as failed instead of claiming successful generation.
  Run Now remains a single bounded batch.
- Document health reports failed indexing even when no error message is returned,
  and distinguishes quality analysis in progress from search indexing.
- Unsent page notes and replies survive inspector tab switches on the same page.
- The shared `text-xs` token now applies the documented 13px label floor in
  Tailwind; Details section headings and labels use the consistent scale.

- Notion import uses the 3 req/s Notion budget instead of walking pages one
  by one. Sibling block fetches and discovered children overlap; board-view
  probes reuse one lookup per database and skip `/v1/views/:id` when the
  list already typed every view. The cap is unchanged — this cuts idle time
  and the extra GETs that were triggering 429 backoffs.

- Notion web bookmarks import as links instead of being dropped. A page whose
  only content is bookmarks imported with an empty body; re-running the import
  on it fills the body in without duplicating the page. Embeds, link previews,
  and video still stay in Notion.

- Notion PDF embeds and PDF file blocks import as local attachments with a
  download link on the article. They were skipped, so a page of PDFs arrived
  empty. Non-PDF file blocks stay in Notion.

- Nested pages in a local space can be reordered with drag-and-drop, same
  as top-level pages. They previously shared one sortable list with the
  roots, so a parent's droppable swallowed its children.

- Provider URLs are stored as typed. Pasting
  `https://openrouter.ai/api/v1/embeddings` or `…/v1/rerank` no longer strips
  the resource or appends another `/v1`. Bare hosts still get `/v1`. The client
  does not append `/embeddings` or `/rerank` when the stored URL already ends
  with that path.
- Listing models for a stored `…/v1/embeddings` provider hits
  `…/v1/embeddings/models`. A stored `…/v1/rerank` URL asks
  `/models?output_modalities=rerank` and never returns the chat catalog
  (OpenRouter's unfiltered `/v1/models` is hundreds of text models). Name
  filter is the fallback. Use-case pickers accept a typed model id.
- Settings → AI Models no longer snaps Preset to Custom when the operator
  pastes or edits an embeddings URL. Keep current keeps the chosen hosted
  preset with the typed URL; a stored `…/v1/embeddings` path infers that host
  on edit. Escape still cancels the preset change.

## [0.8.0] - 2026-09-10

> Minor: Notion import, encrypted backup, Connections, custom templates, Paper palette. 649 commits since v0.7.2.

### Added

- Notion Board databases are marked incompatible on import. Compendiq does not become a Kanban: the board itself is not imported, and selected cards become articles under a parent named after the Notion page that contains the database.
- Searchable model picker on Settings → AI Models. Use-case model dropdowns and the provider listed-models picker are a custom searchable list instead of a native select. Embedding and Rerank rows pre-filter to embedding and reranking models.
- Playwright browser tests now run in PR Check against a freshly provisioned PostgreSQL/Redis stack. CI reports executed/skipped counts, rejects selected skips, and retains failure reports and traces; only the three explicitly documented external-service specs are excluded (#1543).
- Article-native Connections (#1314): reading views, including bodyless articles, show directed links, parent/child pages, and up to five ranked recommendations with persisted-score and shared-label evidence. Missing embeddings do not hide structural connections. The existing focused two-hop graph now supports standalone pages and excludes inaccessible intermediaries. Authenticated, content-free audit events record visible panel visits and navigation for the documented four-week adoption review; Graph remains in navigation.
- Encrypted data backup and restore (#1420). Admins can stream constant-memory AES-256-GCM archives of PostgreSQL (`pg_dump -Fc`) plus attachments from Settings → Backup & Recovery. Browser exports now use an authenticated 30-second, single-use Redis ticket followed by native same-origin navigation, so passphrases stay out of URLs and complete archives are never buffered in a browser `Blob`. Scheduled uploads support publicly reachable S3-compatible endpoints only, validate both configured and final request URLs against private/internal networks, store credentials encrypted at rest, update settings atomically, and prune by count/age. The standalone restore CLI authenticates and strictly validates a same-filesystem disk stage before mutation, restores PostgreSQL with `--single-transaction`, rolls attachments back when `pg_restore` fails, then runs shipped migrations. The backend image includes `postgresql17-client`.
- Onboarding discoverability, closing the redesign (#1402). The Library's empty list now names which emptiness it is, and the four cases are four different answers: no Confluence PAT reads "No Confluence spaces connected" with a `Connect Confluence` button deep-linking Settings → Confluence; a PAT with nothing selected reads "No spaces selected" with a `Choose spaces` button deep-linking Settings → Knowledge → Spaces & Sync, wording matched to the Getting Started checklist's own milestone rather than telling a connected user they have no token; spaces really synced keeps the original copy; and the filtered-to-nothing and searched-to-nothing states are untouched. All of it is gated on settings having actually loaded — a pending or failed `GET /settings` falls through to the generic copy instead of flashing "not connected" at a connected user — and every branch reads settings the page already fetches, so no request was added. Both setup prompts render as secondary buttons, leaving the header's `New Page` as the page's only filled accent. The Keyboard Shortcuts modal (`?` / `Ctrl+/`) and Settings → Knowledge → Spaces & Sync each gained a local filter: the modal narrows all 34 rows (23 app shortcuts plus 11 editor ones) by label and drops any category left with no matches, the space list narrows by name or key and reports how many of the list are showing, and both answer zero matches with an honest inline line — carrying its own clear action — rather than a stale "fetch spaces" prompt. Both filters announce their results to screen readers, the modal caps its own height so it survives a phone in landscape, and pressing `?` again in the empty search box closes the dialog it opened.
- Custom page templates: users create personal templates; admins can share templates with everyone. Settings → Knowledge → Templates, and **Save current as template** on New Page. Built-in templates overhauled; Cornell Notes added (cues / notes / summary).

### Fixed

- Notion import no longer fails a large Knowledge Base with nginx **Gateway Time-out (HTTP 504)**. `POST /api/notion/import` returns 202 and runs in the background; `GET /api/notion/import/status` is the result. The previous handler waited for every paced Notion call inside one HTTP request, which outruns the bundled edge `proxy_read_timeout 300`. A crashed import stops blocking new runs after a 10-minute lock TTL instead of 24 hours.

- Notion wiki import preserves root content and mixed page/database hierarchy, imports embedded child pages as subarticles, and displays them through Child pages. An embedded database with no requested mode and no body of its own folds into its parent — property-only rows as the parent's table, article-bearing rows as its children — without duplicate row articles, including across import batches; an explicit **Pages** request is honoured instead, keeping that database's own article with its rows beneath it, so the picker's Table | Pages | Skip control means what it says on a nested database. UUID variants and overlapping imports reuse one identity; inline wiki roots stay selectable, missing ancestors are recovered, and explicit database exclusions survive discovery. Row probing stops at the first row that carries a body and its paged rows are reused, so a large embedded database no longer costs a request per row twice over, and discovery is capped at 2000 pages beyond the request's own selection — anything past it is reported as a skip naming the remedy rather than imported silently. Existing content changes only with the overwrite option; older row articles are not automatically deleted.
- Floating popovers retain readable text and edges over document images in both themes while preserving the glass treatment. The AI-generated page's parent picker no longer clips its search icon and options when typing at narrow widths (#1577).
- Enterprise integration fixes: browser model assets honor verified registry policy on downloads and public-hub requests; summaries, diagrams, quality analysis and inline completions emit inference usage without charging cache replays or retaining inline plaintext. The shared compliance UI now includes Model Governance Evidence when the backend makes it available.
- Enterprise backup controls now ship in the shared CE frontend rather than an unpublished EE frontend overlay. Licensed KMS configuration, testing/rotation, and Object Lock controls use optional shared contracts; Community sessions remain inert. KMS-only readiness no longer masquerades as a configured local master key.
- Browser regression fixes found while enabling E2E CI: word-by-word inline completion updates its remaining ghost text, legacy theme storage preserves light/dark preference during hydration, and the Library's New Page shortcut hint uses the button's accessible foreground (#1543).
- Notion import no longer fails the whole run on the first HTTP 429 (#1553). The client paces request *starts* at Notion's 3 req/s connection average — it never serializes on completion, so the tree builder's and importer's `pLimit(5)` still overlap — and retries 429/529 on any method plus 5xx on GET/DELETE and the two read-only POSTs (`/v1/search`, `/v1/databases/:id/query`) for up to six attempts. `Retry-After` is honoured, floored at one pacing slot so a `Retry-After: 0` cannot become a hot loop, and capped at 60 seconds because that sleep sits outside the per-request timeout. Attachment bytes hosted outside the API (S3) are fetched without taking a pacing slot.
- The #1420 backup invariant no longer pins the Alpine package manager, unblocking the Enterprise Edition build. The assertion demanded the literal `apk add --no-cache postgresql17-client` in the enterprise runtime stage; the EE overlay ships its own `docker/Dockerfile.enterprise` built on Docker Hardened Images (Debian, distroless final stage), where the package manager is apt and the package is `postgresql-client-17`, so in a merged EE tree the check failed the whole enterprise build over the base image's package manager rather than over the invariant. It now accepts either spelling and still fails — with an explicit message — when no PostgreSQL 17 client is provisioned at all, which is what it caught here: the EE image shipped no `pg_dump`/`pg_restore` whatsoever, so backup export and restore were broken at runtime in EE. Same lesson as the issue-#930 entry in 0.7.2. Fixed EE-side in `overlay/docker/Dockerfile.enterprise`.
- SearXNG no longer trusts the whole Docker subnet as a reverse proxy, so direct mcp-docs requests do not trigger missing forwarded-IP errors. Operators can explicitly configure validated proxy IPs/CIDRs, and the derived image loads a pinned local tracker-rule baseline when every upstream ClearURLs endpoint is unavailable (#1440).
- Deletion reconciliation now persists a per-space round-robin cursor, so a full batch of restricted or inconclusive Confluence pages cannot permanently starve later confirmed deletions while the 200-request per-cycle cap remains enforced (#1439).
- The backend (and EE) runtime image now merges workspace-demoted `backend/node_modules` onto `/app/node_modules`. npm was nesting collab TipTap packages (`@tiptap/extension-code-block` and siblings) under the backend workspace, the image only copied the root tree, and `ghcr.io/compendiq/compendiq-ce-backend:dev` crash-looped on boot while the Docker smoke test stayed green on four packages that happen to hoist. The smoke test now imports those TipTap packages and `collab-schema.js`.

### Security

- Transitive npm advisories: `smol-toml` 1.6.1 → 1.8.0 (GHSA-7w5x-hrqm-74c2), `sharp` 0.35.3 → 0.35.4 (GHSA-rgj7-g3m4-5g8c / libheif), and `@puppeteer/browsers` 2.13.2 → 3.2.2 so `extract-zip` 2.0.1 leaves the tree (GHSA-7pqw-9j4j-h8q3, GHSA-jmr9-qjv8-65gv). `adm-zip` stays at 0.6.0: no patched release exists for GHSA-vwc7-r8mq-g2x9, and onnxruntime-node only extracts first-party package libraries.

### Changed

- Palette: colour no longer carries meaning alone anywhere in the app (ADR-010 v1.0). **Prose links are underlined at rest** — WCAG technique G183 requires 3:1 between link text and surrounding body ink, and Steel measured 2.72:1 in light and 1.94:1 in dark; no retune could fix it, since clearing 3:1 against the dark theme's body ink forces the link to 3.04:1 on the pane. **Embedding stopped being a hue**: `--color-status-embedding` was byte-identical to the Steel interaction colour through three critiques and collapsed onto `connected` under tritanopia, so it now resolves to the body ink and embedding surfaces are text plus a progress affordance. **Dark-theme press became visible**: it had shipped ΔE-OK 0.0101 from hover (1.024:1, indistinguishable in rendered rows), and widening it required lifting `--color-border-interactive` and `--color-status-inactive`, which were capping how deep a state fill could go — the dark ladder was compressed because its edge token was too dark. **Paper's resting field fill split off its selection fill** (both were `#EBEBEA`). The blurred accent halo on `/login` is now a declared, measured surface (`@utility login-halo`) rather than raw utility classes contradicting the stylesheet's own flat-surface rule; it shifted the hero paragraph's contrast from 5.19:1 to 4.648:1 with nothing able to see it. Also: the active settings pill takes the measured interactive edge, the inline-code chip's two-layer border stops landing under the hairline floor, and 15 dead literal-palette CSS rules left the bundle. New guards measure relationships rather than values — ink against adjacent ink, a composited sibling layer blended in sRGB (linear light would have passed a halo that fails), a perceptual floor between adjacent states derived from the band's own arithmetic, and a scan that fails when a comment names a colour its theme block no longer declares, because two critiques in a row found stale ratios in them.
- Light mode (Paper) is now a near-neutral warm ramp fitted to a pure-white document pane and an owner-set frame grey (ADR-010 v0.8). Every Paper neutral moved off OKLCH hue ~250–286 — a cool cast that read as screen-grey beside Steel — to hue ~68–70, then down to one to three 8-bit steps of red over blue, so the hue is felt and not seen. Document content, the left navigation pane and the detached context rail are `#FFFFFF`. The four surfaces are an ordered ladder: Chrome `#F5F5F4` (internal panel toolbars) → Workspace `#F8F8F7` (card ground) → Canvas `#FAFAF9` (gutter around the main area, left destination rail, top app header) → Pane `#FFFFFF`. Canvas is therefore no longer light mode's darkest step, and the workspace card is read off both a 1.04:1 value step and its `#E4E4E2` hairline. State fills keep a measured floor against white — hover/selected `#F2F2F1` at 1.12:1, pressed `#EBEBEA` at 1.19:1, press deeper than hover — because an intermediate round pinned both to `#FDFDFD` (1.02:1), where a row whose hover is only a fill had no hover at all; selection is additionally carried by `nav-selection`'s 1px interactive outline, ink and weight, and the left destination rail marks its states with ink and a Steel indicator rather than a fill. Raised follows Pane to white, so the light `--shadow-overlay` is two points deeper and faintly warm to keep a white popover legible on a white page. Steel and the semantic hues are unchanged; only `--color-status-inactive` tracks the ramp, being neutral grey by role. Every AA and 1.4.11 ratio is measured from the tokens (`workspace-themes.test.ts`), which also pins the surface order, the state-fill floor, Canvas's exact value and the ramp's warmth. Graphite is untouched.
- GitHub Actions: skip PR jobs and Docker images whose paths did not change, pin the retrieval-eval Ollama image, drop the macOS installer dry-run, and emit SBOM/provenance only on version tags.

## [0.7.2] - 2026-07-28

> Patch: unblocks the Enterprise Edition image build. No CE-visible behaviour change.

### Fixed

- The issue-#930 supply-chain invariant now requires `--mount=type=secret,id=github_token` only when `docker/Dockerfile.enterprise` actually references a registry credential. The invariant being protected is "the token never lands in an image layer"; the assertion checked a mechanism instead. The EE overlay ships its own enterprise Dockerfile that installs nothing from GitHub Packages and references no token, so in a merged EE tree the check failed a Dockerfile that was never at risk — taking the whole EE image build with it and leaving EE v0.7.1 tagged with no published images. The else-branch asserts the mount is *absent* rather than skipping, so reintroducing a token without the mount still fails (#1151).

## [0.7.1] - 2026-07-28

> Patch: unblocks Enterprise Edition builds. No CE-visible behaviour change.

### Fixed

- Migration `085_roles_description.sql` is now `ADD COLUMN IF NOT EXISTS`. The EE overlay merges its own migrations into this sequence and EE `063_named_permissions.sql` already adds `roles.description` idempotently; `063` sorts first, so in an EE build the bare `ADD COLUMN` aborted startup with Postgres `42701` and the backend never came up. CE-only installs were never affected, which is why this stayed latent through v0.6.3 and v0.7.0 (#1148).

## [0.7.0] - 2026-07-28

> Minor: new theme system, editor and security work. 42 commits since v0.6.3.
>
> **EE operators:** do not deploy this release under the Enterprise overlay — it contains the migration bug fixed in 0.7.1. Use 0.7.1 or later.

### Added

- **Slate Steel / Frost Steel palette** replaces the retired black-and-honey theme system (ADR-010 v0.5). Steel is the single brand and interaction accent, amber is reserved for warning/attention, violet marks AI. Both retired theme IDs (`graphite-honey`, `honey-linen`) migrate on read — in the store *and* in the pre-React FOUC script — so a light-theme user is not flashed dark on upgrade. New `--color-border-interactive` splits the operable-control edge from the quiet separator hairline, which is what actually satisfies WCAG 1.4.11 (the previous single border measured 1.60:1 dark / 1.28:1 light). Typography moves to Space Grotesk + Inter (#1145).
- Insert Panel command for the four Confluence panel macros (#1137).
- Per-service `mem_limit` is env-overridable in compose (#1097).
- Global pointer-event bridge for environments that emit `click` without `pointerdown`, which broke Radix components (#1088).

### Security

- Detailed `/api/health` telemetry — `edition`, `version`, `commit`, `ceCommit`, `builtAt`, plus service and provider detail — is now returned only to an authenticated admin. Anonymous and non-admin callers get a coarse `{ status }` body so container health checks keep working. **Breaking for anything scraping the version pair unauthenticated** (#1092).
- Post-setup self-registration is opt-in rather than on by default (#1091).
- Production Compose isolation hardened and MCP sidecar auth made mandatory (#1095).
- Access token is no longer persisted to storage (#1094); nginx edge security headers deduplicated (#1093).

### Fixed

- Editor: newly-inserted panel located by depth rather than document order (#1141); CORS preflight advertises the full method set (#1090); cross-tab login sync restored in the `BroadcastChannel`-less fallback (#1098); derived, fabricated and unreadable UI removed from the app surfaces (#1142).

### Changed

- Theme regression guard rewritten: `neumorphic-themes.test.ts` parses tokens out of `index.css` and **computes** WCAG ratios instead of pinning hex literals, so a bad retune fails with the measured ratio rather than merely "this changed".

## [0.6.3] - 2026-07-13

> Patch: the 2026-07-10 audit-fix sweep. 147 commits, landed one PR per finding.

### Security

- RBAC and access-control gaps closed across page create/move/pin, feedback reads, search suggestions, and the LLM quality/diagram streams (#890, #891, #892, #894, #895, #896).
- Cross-user cache invalidation extended to create, draft publish and restore (#893); embedding provider errors sanitized before reaching users (#964); MCP-docs `fetch_url` pinned to vetted IPs against DNS-rebinding SSRF (#969); MCP-docs production image hardened (#966).

### Fixed

- Worker and job correctness: ownership-checked lock release (#902), sync/embedding lock TTL heartbeats for long runs (#906, #913), recovery of pages stranded in `analyzing`/`summarizing` after a crash (#909, #911), and no full-index wipe at the start of `reEmbedAll` (#917).
- Sync and content: `_links.next` followed in pagination loops (#903), NULL-id rows excluded from deletion candidates (#905), embedded CDATA terminators split in code blocks (#900), atomic macros protected from AI-Improve flatten (#901), model preamble stripped from AI summaries (#912).
- Accessibility: real focus trap, focus restore and combobox semantics for the command palette (#958), `aria-pressed` on editor toolbar toggles (#955), accessible names for icon-only buttons, filter/sort selects and pagination chevrons (#939, #946, #947), keyboard highlight on UserMenu items (#962).
- Performance: editor no longer serializes the whole document on every keystroke (#954); duplicate scan collapsed to a single pass (#907); explicit-link full scan keyset-paginated (#908); fuzzy-title trgm predicate made sargable (#928).

## [0.6.2] - 2026-07-05

> Patch release: a deep review-fix sweep (epic #832) across authorization, prompt-injection surfaces, and backend/frontend correctness, followed by a dead-code purge (~3,000 net lines removed).

### Security

- RBAC enforcement closed where it was missing: sub-page RBAC + soft-delete filtering in `/llm/ask` (#814), `GET /api/spaces/:key/tree` gated by space RBAC (#817), analytics & health read endpoints closed against cross-user/cross-space leaks (#818).
- `selectedSpaces` is validated against the caller's PAT, blocking editor self-grant (#815); SSRF allowlist poisoning + a response oracle in test-confluence fixed (#819).
- Prompt-injection hardening: web-search titles/snippets and external doc titles sanitized before reaching the LLM (#820); sanitizer detections now emit `PROMPT_INJECTION_DETECTED` audit events and roll into attestation flags across generate/improve (#835, #839).
- High-severity production advisories patched (undici, nodemailer, protobufjs, hono, dompurify); nodemailer hoisted to the root tree so production images resolve it (#831). `@opentelemetry/sdk-node` bumped to ^0.220.0 to clear Baggage advisories (#840, #843).
- CI/infra hardening: action SHAs pinned, installer sidecars given egress, docker/CI config + installer/env drift fixed (#830).

### Fixed

- Backend correctness bundle: soft-delete filtering, re-queue gaps, retention NaN, presence scaling (#828); per-page Confluence sync failures isolated so one bad page no longer aborts the run (#822); `processDirtyPages` interlocked against the reembed-all system lock (#823); webhook response bodies streamed under a byte cap instead of buffered whole (#824); embedding HTTP error bodies surfaced and oversized pages skipped (#821).
- Frontend: template gallery no longer crashes on the bare-array `/templates` response and "Use Template" inserts into the live TipTap editor (#816); 401 refresh-and-retry added to SSE and bare-fetch call sites (#826); dead nav, stale test-gate, infinite skeletons, and swallowed errors repaired (#827); create-provider modal remounts to clear stale form state (#825); modal a11y fixes and `login_code` stripped on OIDC error (#829); Space settings link added to the sidebar space dropdown (#848).

### Removed

- The **Knowledge Requests** feature (#841, #844) and a wave of dead code: four unreachable page components, the legacy monolithic `SettingsPage`, the dead template-management surface, and knip-reported dead exports (#846, #847, #849).

## [0.6.1] - 2026-06-15

> Patch release: deep-review follow-ups, the Vite 8 build upgrade, and test/flake hardening.

### Added

- Search results now apply the **Author / Date-range / Labels** filters — they were collected in the UI but never sent to the API. (#803)
- Optional shared-secret auth (`MCP_DOCS_TOKEN`, constant-time compared) on the mcp-docs sidecar's `/mcp` endpoints, as defense-in-depth on top of Docker network isolation; `/health` stays open. (#803)

### Changed

- Frontend build upgraded to **Vite 8** (with `@vitejs/plugin-react` 6); `build.rollupOptions.output.manualChunks` migrated to Rolldown's function form. Lifts the temporary Vite 7 pin. (#801, #804)

### Fixed

- Deep-review security & correctness fixes across the backend. (#797)
- `search_web` now surfaces a SearXNG backend failure (timeout / non-2xx / DNS / parse) instead of silently returning **and caching** empty results, so a misconfigured `SEARXNG_URL` is distinguishable from a genuine no-results. (#803)
- Bounded the inbound `x-correlation-id` length; the LLM circuit breaker admits a single in-flight probe in `HALF_OPEN`; mcp-docs domain-list settings fall back per-field instead of disabling the feature on one corrupt value; SSRF guard validates all resolved IPs. (#803)
- Stabilised two flaky tests: a Radix focus-scope timer firing after jsdom teardown (frontend), and a `rag-service` search-analytics write deadlocking the test DB reset (backend). (#802, #806)
- Defense-in-depth: NaN-guarded integer parsing for the re-embed wait timeout (a garbage value previously caused a silent never-timeout) and chunk settings; mcp-docs cache listing skips a corrupted entry instead of truncating. (#807)

## [0.6.0] - 2026-06-13

> Curated summary of the notable changes among ~159 PRs merged since 0.5.2.

### Added

- **Page version history + restore** in the right pane — backfills the version list, lazy-loads historical bodies, and shows the real Confluence edit time / author / message; restore pushes the prior version back to Confluence. Migration 077 adds Confluence version metadata to `page_versions`. (#722, #724)
- **Notion-style selection bubble menu** with inline **AI Improve** merged into a single popup.
- **SSO as the primary sign-in** — SSO button above credentials on the CE login page, with an OIDC config fallback and IdP display-name handling.
- **Unsync a Confluence space** — `DELETE /api/spaces/:key` + purge service, plus a Remove action in the Spaces tab.
- **Upload-on-paste for HTML `<img>` pastes** — rewrites external / `data:` image srcs to internal attachments via an SSRF-guarded server-side import route. (#683, #686)
- **Confluence restriction-change detection** via the audit log — skips redundant restriction fetches during sync.
- **PAT onboarding banner** prompting users without a Confluence PAT (dismissible).
- **OpenTelemetry spans** around outbound LLM calls; PII scan of generated summaries before persisting; optional Swiss spelling (ß→ss) AI post-processing.
- **`ConfirmDialog`** replacing native `confirm()` across the app; LLM provider settings UX polish (dismissable modal, delete confirmation, pending states).

### Changed

- **BREAKING: Docker Compose hardening (#761, closes #740).** `docker/docker-compose.yml` no longer ships `changeme-postgres` / `changeme-redis` default credentials — `POSTGRES_PASSWORD` and `REDIS_PASSWORD` are now required (`${VAR:?...}`) and compose refuses to start without them. Use URL-safe values (`openssl rand -hex 24`); base64 output can contain `/`, `+`, `=`, which break the raw interpolation into `POSTGRES_URL`/`REDIS_URL`. **Existing installs:** the Postgres volume keeps the password it was initialized with — set the variables to the *current* values (the old defaults above, if you never changed them) or rotate via `ALTER USER kb_user WITH PASSWORD ...` first; see the [Admin Guide → Upgrade Procedure](docs/ADMIN-GUIDE.md#upgrade-procedure). Also breaking: the backend no longer publishes a host port (`BACKEND_HOST_PORT`/3052 removed) — all API traffic goes through the frontend nginx proxy (`http://localhost:8081/api/...`). The installer-generated Redis config switched from `allkeys-lru` to `noeviction` (BullMQ requirement — eviction silently dropped queued jobs), and dev-override data-tier ports now bind `127.0.0.1` only. (#740, #761)

### Fixed

- **AI Improve robustness** — preserves Confluence layouts through the Markdown round-trip, recovers mangled/dropped layout tokens against the page skeleton (instead of flattening), protects media for a lossless round-trip, and survives token-dropping models via anchor recovery + cache guards. (#774, #781, #793)
- **Queue / Redis** — honor `rediss://` TLS, ACL username, and db index in BullMQ connections; register worker defs in legacy mode so enqueued jobs actually run.
- **Backend resilience** — cross-replica migration lock + hardened graceful shutdown; migration-lock wait exempt from `statement_timeout`.
- **Confluence sync** — atomic remote+local delete, reconcile deletions, tolerate already-deleted remote pages, trust the Confluence-returned version on restore.
- **Accessibility** — announce AI errors via a primed live region / `role=alert`, including byte-identical retries.
- Numerous editor (drag handle, bubble-menu, streaming render), sidebar (scroll/position), settings (embedding dims, provider gating), and health-banner fixes.

### Security

- **IDOR** — enforce per-space/page RBAC on knowledge routes; gate comment resolve/reactions by page access.
- **Stored XSS** via local attachments blocked.
- **Secrets at rest** — encrypt `smtp_pass`, harden PAT key derivation, and include `smtp_pass` in encryption-key rotation.
- **SSRF** — require admin + SSRF guard on `POST /api/setup/llm-test`; re-validate every redirect hop on server-side image import.
- **ReDoS** — bound whitespace runs in injection patterns and filter all occurrences in `sanitizeLlmInput`.
- **Session** — revoke API access immediately on deactivation and role change.

## [0.5.2] - 2026-05-21

### Added

- **Upload-on-paste for HTML pastes containing `<img>` tags (#686, closes #683).** When the user pastes rich HTML into the editor and the `<img>` srcs don't already point at our backend, each src is now rewritten to an internal `/api/attachments/...` URL automatically — data: URIs route through the existing `POST /api/pages/:id/images` upload endpoint; absolute `http(s)://` URLs go through a new `POST /api/pages/:id/images/import` route that fetches server-side. The new import route is SSRF-guarded (blocks private/loopback/link-local IPs *and* re-validates every redirect hop, closing a Location-header bypass), magic-byte-validated (the body must match the declared Content-Type — no HTML/JS masquerading as `image/png`), and streams the body with a mid-flight 10 MB cap that aborts even when the upstream lies about `Content-Length`. Relative paths (`../_images/...` from imported Sphinx docs) and other unfetchable srcs are tagged with `data-import-failed` and rendered through a new CSS placeholder ("⚠ Couldn't import image: {alt}") instead of the browser's native broken-image icon. Frontend imports run through a 5-concurrent semaphore so a 50-image paste doesn't trip the backend's global rate limit. 12 new backend tests + 6 new frontend tests cover the decision tree, SSRF redirect block, lying-Content-Length abort, magic-byte mismatch, RBAC for Confluence-spaced pages, and the mixed-paste "Imported X of Y images" toast. (#683, #686)

### Fixed

- **Backend `@fastify/compress` empty-body regression on `/api/health` (#685).** Deployed EE backend (Node 24.15-alpine, `@fastify/compress` 8.3.1) was returning an empty body with `content-encoding: zstd` and `content-length: 0` to browsers for the 1042-byte `/api/health` JSON, even though larger responses (e.g. `/api/pages/:id` at 1614 bytes) compressed correctly. Reproduced deterministically against the deployed container but not against the same plugin in isolation on Node 26 — likely an interaction with the container's Node 24 zstd encoder or the EE build pipeline that we don't yet fully understand. Workaround: register `compress` with `{ threshold: 4096 }` so payloads in the bug-prone size range pass through uncompressed. User-visible symptom (now fixed): Settings → Diagnostics no longer falls back to "Edition: Community (CE)" / "Backend commit: …" on EE deployments. Two new regression tests in `app.test.ts` pin both halves — sub-4 KB responses must be uncompressed, larger responses must still be compressed (so the threshold doesn't disable compression entirely). (#685)
- **Test infrastructure: jsdom `Range.prototype.getClientRects` polyfill.** ProseMirror's `scrollToSelection` (which runs after every paste transaction) calls `getClientRects()`; jsdom doesn't implement it, the resulting `TypeError` lands as a Vitest "Unhandled Error", and CI's `vitest run` exits 1 even with all assertions passing. Stubbed in `test-setup.ts` with an empty `DOMRectList`-shaped value. Several other paste-related tests in the suite implicitly benefit. (Companion to #686.)

## [0.5.1] - 2026-05-21

### Fixed

- **Drag handle now reveals on full-block hover, not only the left edge (#681).** The `.drag-handle` rule in `frontend/src/index.css` keyed off `[style*="display: block"]`, but `@tiptap/extension-drag-handle-react` toggles `visibility`, not `display` — so the selector was dead and the handle stayed at `opacity: 0` unless the cursor happened to land directly on the (invisible) handle box at the left edge of a block. New selector inverts the visibility toggle (`:not([style*="visibility: hidden"])`) so the handle is rendered at `opacity: 0.7` whenever the extension positions it next to a hovered block, restoring the Notion-style behaviour. The existing `:hover` rule still bumps to `opacity: 1` on direct hover. Two new tests in `Editor.test.tsx` pin the regression class: a file-content guard reading `index.css` and a behavioural test that injects the rule and asserts the shown → hidden → shown round-trip via `getComputedStyle`. (#681)
- **JWT-gated `/api/attachments` images now render in edit mode (#682).** Browser `<img>` tags cannot send `Authorization` headers, so direct loads against `/api/attachments/:pageId/:filename` always returned 401 — pasted uploads and Confluence-synced attachments alike never rendered in the editor (even though the upload itself succeeded and the file served correctly with a JWT). `ArticleViewer` (read mode) already worked around this by rewriting srcs to authenticated blob URLs via `fetchAuthenticatedBlob`; the Editor had no equivalent. A new TipTap `addNodeView()` on the `ConfluenceImage` extension intercepts `/api/attachments/...` and `/api/local-attachments/...` srcs, fetches them with the bearer token, and renders via a blob URL. `node.attrs.src` is never mutated so `editor.getHTML()` (and therefore saves) keeps the canonical `/api/attachments/...` URL — verified end-to-end. Cleanup is symmetric: blob URLs are revoked on src change, on node update, on NodeView destroy, *and* if a fetch resolves after the NodeView has already been torn down (closing a memory-leak race that would otherwise orphan one blob URL per destroyed-while-fetching image). Update path also removes attributes that disappeared from the new node so e.g. clearing `alt` propagates to the DOM. Seven new NodeView tests cover the rewrite paths, the external-src pass-through, the canonical-src-in-`getHTML()` invariant, blob revocation on unmount, the destroy-before-resolve race, and the stale-attribute removal. (#682)

### Known issues

- Imported HTML with relative `<img src="../_images/...">` references (e.g. pasted from Sphinx-style external docs) still renders as broken images — these paths have no backend mapping and the JWT rewriter in #682 only targets `/api/attachments/...` URLs. Tracked in #683.

## [0.5.0] - 2026-05-20

### Added

- **Cache-bus delegation for cluster-wide provider invalidation (Compendiq/compendiq-ee#113 sub-PR 1d).** `domains/llm/services/cache-bus.ts` — the LLM-specific provider cache-bus — now delegates to the v0.4 generic `redis-cache-bus` instead of holding listeners in process-local `Set`s. Channels: `provider:cache:bump` for cache-version bumps, `provider:deleted` for per-id cleanup events that the resolver and the circuit breakers consume. Public API surface preserved (`bumpProviderCacheVersion`, `getProviderCacheVersion`, `onProviderCacheBump`, `emitProviderDeleted`, `onProviderDeleted`); the two emit functions now return `Promise<void>` and seven production call sites in `llm-provider-service.ts`, `llm-usecases.ts`, and `llm-provider-bootstrap.ts` are now `await`ed accordingly. New `initProviderCacheBus()` is wired in `app.ts` between `initCacheBus` and `bootstrapLlmProviders` so the boot-path bump from `llm-provider-bootstrap.ts:66` reaches a wired subscriber. Soft-fail to local fan-out when the bus is inactive keeps single-pod tests green without a Redis fixture and lets single-pod deployments / Redis outages keep serving requests. The resolver's `configCache` (`llm-provider-resolver.ts:27`) is now invalidated cluster-wide by proxy — Pod A `bumpProviderCacheVersion()` causes Pod B's `resolveProvider()` to re-read DB on the next call without any code change in the resolver. Test coverage: 9 new `cache-bus.test.ts` cases pin `isCacheBusActive() === false` as the deterministic precondition for the local-fan-out branch and cover listener throw isolation, providerId fidelity on `emitProviderDeleted`, multiple-listener fan-out, unsubscribe semantics, and per-pod monotonic version. Cluster-fan-out coverage at the underlying `redis-cache-bus` level remains in `redis-cache-bus.test.ts`. See [ADR-024](docs/ARCHITECTURE-DECISIONS.md#adr-024-multi-instance-readiness-horizontally-scaled-backend) for the full multi-instance-readiness narrative — cache-bus pattern, BullMQ JobScheduler dedup, p-limit hot-swap from CE#404, graceful-shutdown contract, why-not-Streams. (Compendiq/compendiq-ee#113 — sub-PR 1d)
- **Health-API token rotation route (Compendiq/compendiq-ee#113 sub-PR 1e).** New `POST /api/admin/health-api/rotate` — admin-gated via `[fastify.authenticate, fastify.requireAdmin]` (the existing CE admin pattern; no separate EE-only role check). Generates a fresh 64-char hex token via `crypto.randomBytes(32)`, UPDATEs `admin_settings.health_api_token`, audit-logs `HEALTH_API_TOKEN_ROTATED` (new entry on the closed `AuditAction` union), and returns `{ token, rotatedAt }` with an ISO timestamp. The `GET /api/internal/health` path reads `admin_settings` on every request and uses constant-time compare with length-leak mitigation, so rotation is atomically observable on every replica without bus interaction — the next inbound poll on each pod sees the new token. Rotation success is deliberately excluded from the `errorRate24h` numerator (`ERROR_AUDIT_ACTIONS` allowlist unchanged) since it's a deliberate admin action, not an operational error. Mgmt-side workflow: operator clicks "Rotate" in the admin UI, mgmt issues the POST with the operator's CE JWT, copies the returned token into the mgmt-side instance record. Migration `072_admin_settings_health_api_token.sql` (already shipped) seeded the initial token; this PR adds the lifecycle. Test coverage: 6 new integration-test cases cover unauthenticated → 401, non-admin → 403, admin → 200 with the expected response shape, round-trip (old token → 401 / new token → 200), audit row written with the actor's user id, and 503 when the seed row is missing. (Compendiq/compendiq-ee#113 — sub-PR 1e)
- **`stop_grace_period: 60s` on the EE backend service (Compendiq/compendiq-ee#113 sub-PR 1d).** `docker/docker-compose.ee.yml` now sets a 60-second grace period on `SIGTERM → SIGKILL` for the `backend` service. Pairs with the BullMQ stall detector (`stalledInterval` default 30s) so any in-flight job that does not finish in the grace window is reclaimed and retried — no permanently orphaned `active` jobs after a clean shutdown. Long-running LLM streams (`LLM_STREAM_TIMEOUT_MS=300_000` default) remain occasional stall-and-retry casualties for v0.4; v0.5 will either lower the timeout default or move LLM work to a dedicated worker container with a longer grace period. See ADR-024 → Graceful-shutdown order. (Compendiq/compendiq-ee#113 — sub-PR 1d)
- **ADR-024: Multi-instance readiness — horizontally-scaled `backend`.** New architecture decision record consolidates every multi-instance-readiness component shipped across v0.4: the generic Redis pub/sub cache-bus (CE PR #325), `ssrf-allowlist-bus` + `bootstrapSsrfAllowlist` boot wiring (CE#306), the BullMQ JobScheduler audit (zero legacy `{ repeat: { every } }` call sites remaining across `ce/backend/src` and `overlay/backend/src`), the LLM-queue cluster coordination + p-limit hot-swap from CE#404 (mutate `_limiter.concurrency` in-place rather than allocate a fresh `pLimit`, so in-flight and pending jobs continue to feed `getMetrics()` and the queue-depth backpressure check across concurrency changes), the cache-bus delegation in this PR (1d above), the health-API token rotation (1e above), and the graceful-shutdown contract. Documents the at-most-once delivery semantics + advisory-only payload rule (handlers MUST re-fetch from the authoritative store on every event), the why-not-Streams trade-off (reversible at the channel granularity if at-most-once becomes user-visible under sustained Redis flapping), the BullMQ stable-id naming convention (`<domain>:<job-name>:<cadence>` — semantic, not timing-derived), the trust-proxy posture cross-reference for #111, and the `CacheBusChannel` union as the canonical inventory of cluster-wide invalidation channels. Single source of truth for any future feature that needs cluster-wide cache invalidation or scheduled work. (Compendiq/compendiq-ee#113 — sub-PR 1d)
- **2-replica deployment topology guide.** `docs/architecture/05-deployment.md` extended with a "Multi-replica `backend`" section covering the LB-fronted topology diagram, the table of what's shared via Redis (provider invalidation, LLM admin settings, IP allowlist, Confluence SSRF allowlist, sync/PII/license policies, BullMQ queues, sync worker leadership, embedding locks), operator requirements (`trustProxy` CIDR pinning — never `true`, `stop_grace_period: 60s`, Postgres pool sizing, `/api/health` for LB readiness vs `/api/internal/health` for external mgmt polling), a 2-replica compose excerpt, and explicit out-of-scope items for v0.4 (dedicated worker container, active-active across regions, auto-scaling on queue depth). Cross-references ADR-024 for the design rationale. (Compendiq/compendiq-ee#113 — sub-PR 1f)
- **Neumorphic theme overhaul — Honey Linen + Graphite Honey (#30).** Retires the four v0.3-era glassmorphic themes (`void-indigo`, `obsidian-violet`, `polar-slate`, `parchment-glow`) and replaces them with two neumorphic themes that mirror the public landing page palette (`compendiq-landing/src/styles/tokens.css`) for cross-surface brand parity: **Graphite Honey** (dark, new default — graphite `#121211` background, warm cream `#f5efe0` text, honey `#f9c74f` accent) and **Honey Linen** (light — linen `#fbf7ef` background, near-black `#0a0a0a` text, same honey accent). Both themes share the brand honey accent so the brand voice is consistent across light/dark; only the neutrals differ. Net-new tokens include `--color-primary-ink` (a darkened honey `#8a6016` for AA-safe accent-as-text use on cream — pure brand honey on linen is ~1.34:1 and unusable for body text), per-language `--color-code-*` tokens (bg, keyword, string, function, comment, number) tuned per theme, six semantic `--color-status-*` tokens (`connected` / `syncing` / `embedding` / `ai` / `disconnected` / `inactive`) lifted from previously-hardcoded Tailwind colour utilities, and a three-tier `--nm-*` shadow scale (`shadow-out` / `shadow-out-strong` / `shadow-out-hover`, mirrored on `highlight`, plus `shadow-in` for inset/press states) with theme-specific recipes — warm-brown shadow `rgba(50, 42, 20, 0.10)` on linen, black shadow `rgba(0, 0, 0, 0.50)` on graphite. Eleven new `nm-*` `@utility` classes (`nm-card`, `nm-card-elevated`, `nm-card-interactive`, `nm-toolbar`, `nm-sidebar`, `nm-header`, `nm-pill-active`, `nm-button-primary`, `nm-button-ghost`, `nm-icon-button`, `nm-input`) replace the fourteen retired `glass-*` utilities one-to-one across 86 component files (~319 class renames + ~5 layered-class fixes for dropdowns/popovers that intentionally wanted translucent backdrop-blur and no longer need the now-solid `nm-card` chrome). **Hybrid neumorphism is mandatory** per the accessibility research: every interactive surface carries a 1px solid border so chrome stays visible at 3:1 contrast under WCAG 1.4.11; focus rings live on `:focus-visible` with `outline-offset` so they don't merge with the surface shadow; press states swap raised → inset shadow with `scale(0.985)`. The CSS includes `@media (forced-colors: active)` fallbacks (Windows High Contrast Mode zeros out `box-shadow` — each utility restores a `ButtonText` system border so neumorphic chrome is not invisible) and `@media (prefers-reduced-motion: reduce)` strips the press transform/transition (neumorphic press animations imply Z-axis movement and can trigger vestibular discomfort). `nm-input` deliberately uses the lighter `--nm-shadow-out` (regular alpha) rather than `--nm-shadow-in` (strong alpha reserved for active/press states) so resting form fields don't feel like deep wells. The animated gradient mesh on the setup wizard is preserved (it sits behind the neumorphic surfaces without conflict). Six badge components (`EmbeddingStatusBadge`, `ConfidenceBadge`, `FreshnessBadge`, `QualityScoreBadge`, `SummaryStatusBadge`, plus `ServiceStatus` which already used semantic tokens) refactored to consume `bg-status-*`/`text-status-*`/`border-status-*` utilities so they shift correctly between themes — light-theme badges get darker, more saturated shades (`--color-status-connected: #2f7a3a` on linen) for AA contrast, dark-theme badges get lighter ones (`#79c088` on graphite). Persisted theme preferences from any retired theme ID (including older legacy IDs `midnight-blue`, `cloud-white`, `catppuccin-mocha`, `ocean-depth`) silently fall back to `graphite-honey` on first load via the existing `validateThemeId` path — no data migration required. New `data-theme="graphite-honey"` is set on `<html>` from the static `index.html` shell so the first paint matches the React theme store, eliminating the FOUC that previously flashed `data-theme="midnight-blue"` (a fully retired ID even older than the v0.3 four). Tests: 42 new structural assertions in `frontend/src/neumorphic-themes.test.ts` cover palette anchors, neumorphic shadow tokens, status colour tokens, the eleven `nm-*` utilities, the WCAG hybrid-border invariant, `:focus-visible` presence, the `forced-colors` fallback, and the `prefers-reduced-motion` override. The retired `frontend/src/graphite-themes.test.ts` and `frontend/src/light-theme-sidebar.test.ts` have been deleted (they asserted the now-retired theme IDs). ADR-010 amended with a v0.4 addendum documenting the supersession. The `--glass-*` token-only references (`var(--glass-border)`, `var(--glass-pill-hover)`, `var(--glass-sidebar-divider)`, `var(--glass-shadow)`) are kept as a transitional layer — the surrounding `@utility glass-*` blocks are gone but ~74 in-component `var(--glass-*)` references survive on a follow-up cleanup list. (#30)
- **LLM queue concurrency + max-queue-depth broadcast (Compendiq/compendiq-ee#113 Phase B-3).** The admin LLM queue settings (`llm_concurrency` and `llm_max_queue_depth`) now propagate cluster-wide. Previously `PUT /api/admin/settings` rebuilt `pLimit` only on the pod that received the request — every other replica continued running at its old concurrency until the pod was restarted, causing queue capacity to drift and intermittently mis-rate-limit RAG / generation traffic on multi-replica deployments. The fix wires both fields through the v0.4 generic cache-bus on the new `admin:llm:settings` channel. New cached getters in `core/services/admin-settings-service.ts` (`getLlmConcurrency()` / `getLlmMaxQueueDepth()`, async-init via `initLlmQueueSettings()`) wrap each row in `makeCachedSetting`; the parse function honours `LLM_CONCURRENCY` / `LLM_MAX_QUEUE_DEPTH` env vars as a bootstrap fallback so first-boot pods (no admin_settings row yet) still pick a sane value. New cluster-wide setters in `domains/llm/services/llm-queue.ts` (`setLlmConcurrencyClusterWide` / `setLlmMaxQueueDepthClusterWide`) UPSERT the value to admin_settings and publish an advisory `{ at: <ms> }` payload on `admin:llm:settings`; a module-level subscriber installed by `initLlmQueueClusterCoordination()` (called from `app.ts` immediately after `initCacheBus` + `initLlmQueueSettings`) re-reads the row directly on every invalidation and atomically swaps `_limiter` with a new `pLimit(<n>)` via the existing `setConcurrency` clamp. The route handler at `routes/foundation/admin.ts:PUT /admin/settings` now routes both fields through the cluster-wide setters and no longer touches `_limiter` directly — that's the subscriber's job, applied uniformly on every pod (including the publisher). New shared Zod schema fields `llmConcurrency` (range `[1, 100]`, matching the existing `setConcurrency` clamp) and `llmMaxQueueDepth` (range `[1, 1000]`) on `AdminSettingsSchema` + `UpdateAdminSettingsSchema` in `@compendiq/contracts` so the wire shape is type-checked end-to-end. **Known race (pre-existing, NOT fixed in this PR):** swapping `_limiter` while jobs are in-flight on the previous limiter orphans those jobs on the old limiter — their `pendingCount` / `activeCount` no longer feed back into the queue's metrics or backpressure logic. The single-pod setter at `setConcurrency()` has had this behaviour since v0.1; this PR keeps it. Tracked for v0.5 (route new work to the head of a queue of historical limiters; drain old ones before discard). Test coverage: 8 new unit tests for the cluster-wide setters + subscriber + idempotency + soft-fail in `llm-queue.test.ts`, 9 new unit tests for the cached getters in `admin-settings-service.test.ts`, 8 new route tests in `admin.test.ts` covering GET / PUT happy + reject paths with mocked cluster-wide setters, 25 new contract tests in `admin.test.ts`, and a real-Postgres + real-Redis two-instance integration test (`llm-queue.integration.test.ts`) that PUTs `llm_concurrency=10` on Pod A's connection and asserts Pod B's separate Redis subscriber receives the `admin:llm:settings` invalidation and reads `'10'` from admin_settings within 2 s — auto-skips when the dev stack isn't reachable. (Compendiq/compendiq-ee#113 — Phase B-3, follow-up to the cache-bus infrastructure in CE #325)
- **PII detection policy — admin UI + cache-bus channel (Compendiq/compendiq-ee#119, Phases I + J — CE half).** Shipping the CE half of the PII policy management surface that pairs with the EE-overlay GET/PUT routes and the Docker NER-model bundle. New `PiiPolicyTab.tsx` admin UI under **Settings → AI → PII detection** wired into both the legacy `SettingsPage.tsx` (tab buttons) and the live `settings-nav.ts` + `SettingsPanelRoute.tsx` (panel registry); admin-only + `useEnterprise().hasFeature('pii_detection')`-gated, with an upgrade-prompt fallback when the licence does not grant the feature. The form covers a master enable toggle, a 0..1 confidence-threshold slider (NER findings below this are dropped — regex always emits 1.0 and is unaffected), the async LLM-as-judge mode (off / flagged-only / always) plus a `LlmUsecase` dropdown that picks which provider/model billing path the judge calls flow through, a per-use-case action table (the five PII scan call sites — `chat` / `improve` / `summary` / `generate` / `auto_tag` — each independently configurable as `off` / `flag-only` / `redact-and-publish` / `block-publication`), and a checkbox grid for the closed PII category union (PERSON / LOCATION / ORGANIZATION + EMAIL_ADDRESS / PHONE_NUMBER / IBAN / CREDIT_CARD + DE_TAX_ID / DE_RVNR / DE_PERSONALAUSWEIS). Save reads via TanStack Query with a 30 s stale time, PUTs the wrapped `{ policy }` envelope, and invalidates on success. The form 404-tolerates a missing EE overlay with an inline "API not registered yet" notice (Save force-disabled in that state) so a CE-only deployment that imports an EE licence sees a useful message rather than a stack trace — same pattern as the AI Review / IP allowlist / webhooks tabs. New shared Zod schemas at `@compendiq/contracts/src/schemas/pii-policy.ts` (`PiiPolicySchema`, `PiiPolicyResponseSchema`, `PiiPolicyPutBodySchema`, `DEFAULT_PII_POLICY`, plus closed string-literal arrays + `*_LABELS` maps for every axis) — the EE overlay imports these verbatim so the admin UI and the backend validator are lockstep on the wire shape, and the contract lives in CE rather than the overlay because the CE frontend ships in both editions and needs the types to compile against. New `pii:policy:changed` entry on the `CacheBusChannel` union in `core/services/redis-cache-bus.ts`; the EE overlay's `setPolicy()` publishes on this channel after every successful PUT so any future cached policy getter invalidates cluster-wide within ~1 s. New `docs/ADMIN-GUIDE.md` "PII Detection (Enterprise, v0.4+)" section under Configuration covers the three layers (regex / NER / async LLM judge), the four per-use-case action modes, the confidence-threshold semantics, the async-judge mode + use-case dropdown, the closed category union, the `pii:policy:changed` cache-bus hot-reload, the `PII_POLICY_CHANGED` audit row contract, the air-gapped deployment story (`PII_SCANNER_NO_REMOTE=1` + the Docker model bundle at `/app/.cache/huggingface`), and the CE-only 404 fallback. New `docs/USER-GUIDE.md` "PII Protection (Enterprise)" section explains what end users see for each of the three live action modes (flag-only / redact-and-publish / block-publication) and lists the categories the scanner detects. Test coverage: 8 component tests (`PiiPolicyTab.test.tsx`) covering feature-gate, hydration, EE-overlay-missing 404, generic 500, the wrapped `{ policy }` PUT body shape, category toggle, threshold slider dirty state, and the judge-usecase select disabled-when-off branch. The companion EE overlay PR ships `overlay/backend/src/enterprise/pii-policy-service.ts` (the `admin_settings.pii_policy` CRUD with cache-bus publish + `PII_POLICY_CHANGED` audit emission, plus a defensive parse that falls back to `DEFAULT_PII_POLICY` on malformed JSON / failed Zod validation / transient DB error so the admin GET never 500s and the management surface always renders), the `GET`/`PUT /api/admin/pii-policy` routes (admin-gated via `[fastify.authenticate, fastify.requireAdmin]` + feature-gated at plugin boot via `ENTERPRISE_FEATURES.PII_DETECTION`), the `Dockerfile.enterprise` build-stage NER-model bundle (~67 MB at `/app/.cache/huggingface` so air-gapped runtimes never reach `huggingface.co`) plus `scripts/fetch-ner-model.mjs` build helper, and the `pii-scanner.ts` cache-aware boot that honours `TRANSFORMERS_CACHE_DIR` / `HF_HOME` and respects `PII_SCANNER_NO_REMOTE=1` for fail-loud behaviour. Until that overlay PR lands, this CE-side UI is **runtime-inert** for cluster-wide policy changes — the GET/PUT 404 and the form surfaces the inline notice. (Compendiq/compendiq-ee#119 — Phases I + J, CE half)
- **AI output review workflow — CE frontend (Compendiq/compendiq-ee#120, frontend half).** Shipping the CE-side UI for the v0.4 AI review queue: a Settings → AI **AI review queue** page that lists rows from `GET /api/ai-reviews?status=…&limit=50` with filters for status (pending / approved / rejected / edit-and-approved / expired) and action type (improve / summary / generate / auto_tag / apply_improvement); a full-viewport **review detail** page at `/settings/ai-reviews/:id` (mounted outside the SettingsLayout because the side-by-side diff needs the full width) showing a `diffLines` (`diff@^9`) text diff of the page's current `body_text` against the proposed AI body, with a toggle to a raw HTML pair view (no HTML-aware diffing — `htmldiff-js` is unmaintained per the plan §1.8) plus three reviewer actions (Approve → `POST /:id/approve`; Reject → opens a small dialog for an optional `notes` field then `POST /:id/reject`; Edit and approve → fullscreen textarea pre-loaded with the proposed `body_text` plus an optional notes field then `POST /:id/edit-and-approve`); a Settings → AI **AI review policy** tab wired to `GET`/`PUT /api/admin/ai-review/policy` with an enable toggle, a default-mode radio (auto-publish / review-required / review-required-with-blocking-pii), a per-action-overrides table (each action picks **Inherit default** or one of the three modes), and an `expire_after_days` input clamped to `[1, 365]`; and an `AuthorPendingBanner` component that polls `GET /api/me/ai-review-pending-count` every 60 s and renders an amber inline notice ("You have N AI outputs awaiting review") that links to the queue (silently hidden in CE-only deployments via the feature gate, and silently hidden if the count endpoint returns 404 — the EE overlay route is planned but not yet shipped, so the banner activates automatically when it lands without a UI change). New shared Zod schemas in `@compendiq/contracts/src/schemas/ai-review.ts` mirror the actual EE overlay route shapes from PR #122 verbatim (the brief's `AiReview { authorUsername, pageTitle, originalContent, … }` shape was speculative; the live route returns `{ id, page_id, action_type, authored_by, authored_at, status }` for the list endpoint and `{ …, proposed_content, proposed_html, current_body_text, current_body_html, page_title, expires_at, pii_findings_id }` for the detail endpoint, with action handlers returning `{ ok: true }` rather than the updated review record). All four components are gated by `useEnterprise().hasFeature('ai_output_review')` — community deployments see no new UI; enterprise-with-feature deployments see all four affordances; enterprise-without-feature deployments see the upgrade-prompt fallback. The CE-side is **runtime-inert** until an EE backend image is deployed: every fetch path tolerates a 404 with a friendly inline notice rather than a stack trace, mirroring the IpAllowlistTab / WebhooksTab / SyncConflictsPage pattern. Settings IA wiring updated in both the legacy `SettingsPage.tsx` (tab buttons) and the live `settings-nav.ts` + `SettingsPanelRoute.tsx` (panel registry). The detail-page route is added at the App level (`/settings/ai-reviews/:id`) — React Router 7 picks it over the `/settings/:category/:item` panel route because literal segments outrank dynamic params at equal depth. Frontend dep `diff` bumped from `^8.0.3` to `^9.0.0` (no breaking changes to `diffLines` / `diffWords`; the v9 release dropped ES5 support and tightened a few unrelated `StructuredPatch` types) and the existing `DiffView.tsx` continues to compile under the new major. Test coverage: 35 new component tests across 4 files (`AiReviewPolicyTab.test.tsx` × 8, `ReviewerQueuePage.test.tsx` × 8, `AuthorPendingBanner.test.tsx` × 6, `ReviewDetailPage.test.tsx` × 13) covering feature-gate, hydration, empty / 404 / 500 branches, filter changes, action submissions with and without notes, the edit-textarea pre-load, and navigation back to the queue on success. New `docs/USER-GUIDE.md` "AI Output Review (Enterprise)" section covers who reviews, queue UX, the diff view (text default vs HTML toggle), the three action paths, and how to handle rejected output. New `docs/ADMIN-GUIDE.md` "AI Review Policy (Enterprise, v0.4+)" subsection under Configuration covers the three modes, per-action override design, expiry semantics (no implicit auto-approval — expired rows discard the proposed content and notify the author), the v0.4 admin-only reviewer access decision (per-space scoping deferred to v0.5), CE-only deployment behaviour, and the six audit actions (`AI_REVIEW_SUBMITTED`, `AI_REVIEW_APPROVED`, `AI_REVIEW_REJECTED`, `AI_REVIEW_EDIT_AND_APPROVED`, `AI_REVIEW_EXPIRED`, `AI_REVIEW_POLICY_CHANGED`). The companion EE overlay backend (Migration 070, `overlay/backend/src/enterprise/ai-review-service.ts`, `overlay/backend/src/routes/foundation/ai-reviews.ts`, the `AuditAction` extensions, and the CE-side `ai-review-hook.ts` noop emit hook) shipped earlier in EE PR #122; this PR is the CE-frontend half. (Compendiq/compendiq-ee#120 — frontend half; backend in EE PR #122)
- **Sync conflict resolution — CE-side detection branch + admin UI (Compendiq/compendiq-ee#118, Phases B + D of three-PR feature).** Shipping the CE half of the sync-conflict-resolution feature: the `sync-service.ts::syncPage` conflict-detection branch, the cached policy getter that drives it, the admin UI (policy radio + conflicts queue + per-page resolve dialog), retention sweep, and the `pending_sync_versions` retention setting. Backend: new `core/services/sync-conflict-policy-service.ts` wraps `admin_settings.sync_conflict_policy` behind the `makeCachedSetting` helper from CE #325 with cluster-wide hot-reload via the `sync:conflict:policy:changed` cache-bus channel; defensive parse rejects unknown values and falls back to `'confluence-wins'` so a typo cannot silently flip a deployment into manual-review mode. The detection branch in `syncPage` extends the existing-page SELECT to include `local_modified_at` (CE #305) + `last_synced` and wraps the htmlChanged-path UPDATE in a transaction with `SELECT … FOR UPDATE` — closes the lost-update race the EE plan reviewer flagged where two concurrent sync runs on the same page could each read the same `local_modified_at` snapshot, decide independently to apply the policy-driven UPDATE, and silently clobber each other. Three policies, all of which fall through to the default behaviour when the page has no actual local edits (`local_modified_at <= last_synced`) so the queue isn't padded with non-conflicts: `'confluence-wins'` (default — apply incoming, audit `SYNC_OVERWROTE_LOCAL_EDITS` only when a local edit was overwritten); `'compendiq-wins'` (skip the inbound write, audit `SYNC_CONFLICT_DETECTED` with `resolution: 'kept_local'`); `'manual-review'` (insert the full Confluence body into `pending_sync_versions` carrying the run's `sync_run_id`, flip `pages.conflict_pending = TRUE`, stamp `pages.conflict_detected_at = NOW()`, audit `SYNC_CONFLICT_DETECTED` with `resolution: 'queued_for_review'`, leave the live row unchanged). New `getPendingSyncVersionsRetentionDays()` admin-settings getter (env fallback `RETENTION_PENDING_SYNC_VERSIONS_DAYS`, default 90 days, clamped `[7, 3650]`) drives a new prune branch in `data-retention-service.ts` that deletes stale `pending_sync_versions` rows AND recomputes `pages.conflict_pending` for affected pages so the conflicts list reflects the post-prune truth. Frontend: three new admin components — `SyncConflictPolicyTab.tsx` (radio for the three policies with active-policy badge + per-policy warning copy + 404 graceful fallback when the EE overlay isn't deployed), `SyncConflictsPage.tsx` (list of pages with `conflict_pending = TRUE`, empty state, 404 + 500 error states), and `SyncConflictResolveDialog.tsx` (Radix Dialog wrapping the existing word-level `DiffView` for a side-by-side / unified diff of local body vs queued Confluence body, with three actions: Keep local / Take Confluence / Cancel) — all three feature-gated by `useEnterprise().hasFeature('sync_conflict_resolution')` and wired into both the legacy `SettingsPage.tsx` and the live `settings-nav.ts` + `SettingsPanelRoute.tsx`. Backend: 7 integration tests cover the six brief cases (confluence-wins ± local edits, compendiq-wins ± local edits, manual-review ± local edits) plus the lost-update race; 8 unit tests for the policy service; the existing `sync-embedding.test.ts` and `sync-service-webhooks.test.ts` mocks updated to handle the new `getPool().connect()` transaction surface without flaking. Frontend: 6 + 6 + 5 component tests covering feature-gate, cold-load, save/PUT happy path, EE-overlay-missing 404 fallback, and inline error branches. The paired EE overlay PR (Phase C, ships separately) adds `overlay/backend/src/enterprise/sync-conflict-service.ts`, the conditional admin route registration (`GET`/`PUT /api/admin/sync-conflict-policy`, `GET /api/admin/sync-conflicts`, `POST /api/admin/sync-conflicts/:id/resolve`), and the EE plugin tier mapping. **Until the overlay PR lands**, the policy GET/PUT and conflicts list/resolve routes 404 in CE-only deployments; the new admin pages handle the 404 gracefully with an inline notice and the conflict-detection branch in sync-service silently uses the default `'confluence-wins'` policy (i.e. legacy v0.3 behaviour). New `docs/ADMIN-GUIDE.md` section under Configuration covers the three policies, the manual-review queue UX, the resolution audit trail (`SYNC_POLICY_CHANGED`, `SYNC_CONFLICT_DETECTED`, `SYNC_OVERWROTE_LOCAL_EDITS`, `SYNC_CONFLICT_RESOLVED_LOCAL`, `SYNC_CONFLICT_RESOLVED_REMOTE`), retention behaviour, cluster-wide hot-reload, and the `FOR UPDATE` lost-update guard. The five new audit actions were already reserved in CE #339-era scaffolding (Phase A migration `069_sync_conflict_resolution.sql` adds the `pages.conflict_pending` / `pages.conflict_detected_at` columns + the `pending_sync_versions` table, plus the `ENTERPRISE_FEATURES.SYNC_CONFLICT_RESOLUTION` flag). (Compendiq/compendiq-ee#118 — Phases B + D)
- **Bulk user operations — CE infrastructure (Compendiq/compendiq-ee#116, CE-side of two-PR pair).** Shipping the CE half of the bulk-user-ops feature: shared Zod contracts, the admin UI (a three-step CSV import dialog + a multi-select bulk-action dialog wired into `UsersAdminPage`), the audit-action union extensions, and `fast-csv@^5` as a new backend dep so the EE overlay can use it without touching `package.json` later. Six new entries in the closed `AuditAction` union: `BULK_USER_IMPORT` (wrapper event for an import batch), plus the per-row primitives `USER_CREATED` / `USER_UPDATED` / `USER_DEACTIVATED` / `USER_REACTIVATED` / `USER_HARD_DELETED` (per epic v0.4 §3.6 consolidation — the per-row events apply to both the bulk path and the existing per-user CRUD from #304). New `@compendiq/contracts` schemas: `BulkUserCsvRowSchema`, `BulkUserImportPreviewRequest/Response/RowSchema`, `BulkUserImportPreviewSummarySchema`, `BulkUserImportApplyRequestSchema`, `BulkUserActionSchema` (discriminated union: change-role / deactivate / reactivate / add-to-group / remove-from-group), `BulkUserBulkActionRequestSchema`. New frontend components: `BulkUserImportModal.tsx` (Radix Dialog, `.csv` file picker → preview table with summary chips and field-level errors → confirm with `create-only` vs `upsert` mode) and `UserBulkActionDialog.tsx` (action picker with confirmation summary before apply). `UsersAdminPage.tsx` extended with row-level checkboxes (current user excluded from select-all so an admin cannot accidentally bulk-deactivate themselves), a header `Bulk actions` button that appears once any row is selected, and a `Bulk import` header button. Belt-and-braces feature gating: every new affordance is hidden unless the licence grants `bulk_user_operations`, and the modals self-gate (return null) on top of that. Until the EE overlay PR lands, the bulk routes do not exist server-side — the modal surfaces a "requires Enterprise" message when the preview/apply call 404s, so an admin who installs the licence before deploying the new overlay sees a useful error rather than a stack trace. New `docs/ADMIN-GUIDE.md` section under "Managing Users" covers the CSV format, an example with five rows, the create-only vs upsert modes, the bulk-action catalogue, and the CSV-injection hardening guidance for operators authoring the file. Companion downloadable template at `docs/assets/bulk-users-template.csv`. The paired EE overlay PR adds the actual server-side parser + apply transaction (`overlay/backend/src/enterprise/bulk-user-service.ts`, `overlay/backend/src/routes/admin-users-bulk.ts`), the per-row audit emission, and the four bulk routes (`/admin/users/bulk/preview`, `/admin/users/bulk/import`, `/admin/users/bulk/action`, plus the export route). The CE-side is **runtime-inert** until that overlay merges — no new endpoints registered, no event emitters wired, no behaviour change for CE-only deployments. (Compendiq/compendiq-ee#116 — CE infrastructure half)

## [0.4.0] - 2026-04-23

### Added

- **Public stewardship pledge (#296).** New `docs/STEWARDSHIP.md` documents the open-core commitment: every feature shipped under CE (AGPL-3.0) stays under CE, with explicit carve-outs for EE-only features, unmaintainable code paths, bundled third-party deps, security patches, and semantic renames. Canonical CE feature baseline captured against v0.3.0. README links to the doc.
- **Public roadmap index (#297).** New `docs/ROADMAP.md` is a stable, human-readable one-page guide to the `phase-*` issue-label taxonomy (what's shipping, what's queued, what landed recently) with ready-made filter queries against the `Compendiq/compendiq-ce` issue tracker. The org-level GitHub Projects v2 board that the original issue proposed was retired as NOT_PLANNED — a private board offered no additional value over the already-public issue tracker, and the label taxonomy is the source of truth. README links to the doc.
- **Case-study scaffolding (#298 Phase A).** New `docs/case-studies/` directory with four reusable templates (`README.md`, `_template.md`, `_consent-template.md`, `_interview-script.md`) that gate the publication workflow: signed consent before interview, 10-business-day customer review window, revocation rights spelled out. Phase B (actual published case studies) ships in v0.4 if the consent loop lands in time; otherwise rolls to v0.5.
- **Local-edit tracking on `pages` (#305).** New `local_modified_at` / `local_modified_by` columns with a partial index and a `BEFORE UPDATE` trigger that stamps the timestamp whenever a local caller changes the body without explicitly clearing the markers. Every LLM / UI write site (`PUT /api/pages/:id` standalone branch, draft publish, `llm-conversations` chat write-back) now stamps the markers; every sync / publish-to-Confluence path explicitly clears them in the same `UPDATE`. Closes the latent bug where AI-improved content was silently overwritten on the next sync because the sync path had no way to detect a local write. Prerequisite for the upcoming EE sync-conflict-resolution feature. Migration `060_pages_local_modified.sql`. (#305)
- **Per-user admin CRUD + Settings → Users page (#304).** Admins can now create, update, soft-deactivate, reactivate, and hard-delete users directly from the UI. Five new routes under `/api/admin/users` (GET, POST, PUT, POST /:id/deactivate, POST /:id/reactivate, DELETE) backed by `core/services/admin-user-service.ts`. Guards: self-deactivate / self-delete refused with 400; last-active-admin demote / deactivate / delete refused with 409; email normalisation (lowercase) on insert/update/lookup; username + email uniqueness surfaced as 409 `USERNAME_TAKEN` / `EMAIL_TAKEN`. Deactivation is soft (`users.deactivated_at` + `deactivated_by` + `deactivated_reason`, migration 061) and atomically revokes all active refresh tokens for the target user. The `POST /api/auth/login` path rejects deactivated users with a generic 401 + `LOGIN_FAILED{reason:'deactivated'}` audit event. Create flow supports either an explicit initial password or an invitation email with a random temporary password (new `accountInvitation` email template). New `UsersAdminPage` at `/settings/security/users`, admin-only, lives alongside — not in place of — the existing RBAC page. Frontend page supports role toggle, deactivate / reactivate / delete inline actions, and the create dialog. (#304)
- **Improved paste-from-Confluence coverage for four enterprise macros (#300).** `content-converter.ts` now round-trips (forward + reverse + Markdown emit) the top-4 enterprise macros that previously fell through to the inert unknown-macro placeholder: **JIRA issues** (key + serverId + display mode preserved; renders as `[JIRA: KEY]`), **include / excerpt-include** (page title + space key preserved; renders as `[Include: PageName]`), **user mentions** (`<ri:user>` → `<span class="confluence-user-mention">@alice</span>` → `<ac:link><ri:user/></ac:link>`; previously stripped silently), and **TOC macro parameters** (`maxLevel`, `minLevel`, `outline`, `style`, `type`, `printable`, `absoluteUrl` round-trip as data attributes). Macros still outside this coverage (e.g. `widget-connector`) continue to hit the unknown-macro fallback. Four new fixtures (`JIRA_PAGE`, `INCLUDE_PAGE`, `EXCERPT_INCLUDE_PAGE`, `TOC_WITH_PARAMS_PAGE`) + 13 new tests covering forward, reverse, Markdown emit, and double round-trip. (#300)
- **Audit-log coverage polish for compliance attestation (#307).** The `AuditAction` enum expands with 18 new event types the compliance report (Compendiq/compendiq-ee#115) reads: session lifecycle (`SESSION_CREATED`, `SESSION_REVOKED`), MFA placeholders (`MFA_ENROLLED`, `MFA_DISABLED`, `PASSWORD_RESET` — emit no-ops until MFA ships), RBAC mutations (`ROLE_ASSIGNED`, `ROLE_REVOKED`, `GROUP_CREATED`, `GROUP_UPDATED`, `GROUP_DELETED`, `GROUP_MEMBER_ADDED`, `GROUP_MEMBER_REMOVED`, `SPACE_ACCESS_GRANTED`, `SPACE_ACCESS_REVOKED`, `ACE_GRANTED`, `ACE_REVOKED`, `PAGE_INHERIT_PERMS_CHANGED`), and retention attestation (`RETENTION_PRUNED` with `{ table, rows_pruned, retention_days }` metadata). Migration 063 adds `users.last_login_at` + partial index; `POST /api/auth/login` stamps it fire-and-forget and emits `LOGIN` + `SESSION_CREATED` with `auth_method: 'local'` metadata. `POST /api/auth/logout` additionally emits `SESSION_REVOKED`. `data-retention-service.ts` emits a `RETENTION_PRUNED` audit row after every prune cycle across all three branches (umbrella, ADMIN_ACCESS_DENIED-scoped, page_versions count-based) — including zero-row sweeps, so compliance has a heartbeat attestation even in quiet months. `GET /api/users` surfaces `last_login_at` in the response. `POST /api/spaces/:key/roles` + `DELETE /api/spaces/:key/roles/:id` pair `ROLE_ASSIGNED`/`ROLE_REVOKED` emissions with the existing `SPACE_ACCESS_*` events. `PUT /api/pages/:id/inherit-perms` emits `PAGE_INHERIT_PERMS_CHANGED` with the new `inheritPerms` value. Refresh-token reuse detection emits `SESSION_REVOKED` with `{ reason: 'token_reuse_detected' }` so the Authentication report surfaces session-hijack events. `LlmAuditEntry` gains optional `promptInjectionDetected` and `sanitized` booleans for the LLM-safety attestation. Sync-history attestation (P0e) is deferred to v0.5 per founder decision. (#307)
- **Webhook push — Enterprise infrastructure (Compendiq/compendiq-ee#114, CE-side of two-PR pair).** Shipping the CE half of the webhook push feature: migrations + signing + outbox + delivery worker + admin UI. Event activation lands in the companion EE overlay PR; until that merges, the CE-side is runtime-inert (no hook registered → `emitWebhookEvent` is a zero-overhead no-op). Migrations 066/067/068 add `webhook_subscriptions` (AES-256-GCM primary + optional secondary secret for rotation overlap; `event_types` allowlist; `secret_hint` for UI visual match), `webhook_outbox` (transactional outbox with stable `webhook_id` across retries per Standard Webhooks spec, denormalised `payload_bytes` for insert-time cap enforcement, partial index on `status='pending'` for the poller hot path), and `webhook_deliveries` (append-only per-attempt ledger: `success|failure|timeout|ssrf_blocked`, 1 KB response-body cap in the worker). Dep: `standardwebhooks@^1` with `format: 'raw'` so plaintext admin-chosen secrets are used directly (the package's default would silently base64-decode them into garbled key bytes). Services: `webhook-signer.ts` (sign/verify with parametrised tolerance — the package's `verify()` hard-codes 300 s; reimplemented over the raw HMAC primitive for test + admin-panel flexibility); `webhook-outbox-poller.ts` (BullMQ JobScheduler; CTE-form `FOR UPDATE SKIP LOCKED` claim — the `WHERE id IN (SELECT...)` form silently serialises, a correctness-critical detail; per-pod in-progress guard + cross-pod partition via SKIP LOCKED; stale-dispatch recovery sweep at pod startup resets rows stuck in `dispatched` after a crash); `webhook-delivery.ts` (BullMQ consumer; undici `Agent({ connectTimeout, headersTimeout, bodyTimeout })` + `AbortSignal.timeout` for full TCP-accept-then-silent-host coverage; SSRF-guard before POST counts as one attempt against the retry budget so misconfigured URLs eventually `dead` rather than loop; backoff table drives retries via DB `next_dispatch_at` — worker always returns success to BullMQ so the backoff clock is single-source-of-truth in Postgres; response body truncated to 1 KB). 6 new `AuditAction` entries: `WEBHOOK_SUBSCRIPTION_CREATED/UPDATED/DELETED`, `WEBHOOK_SECRET_ROTATED`, `WEBHOOK_DELIVERY_FAILED/DEAD`. Admin UI: new Settings → Webhooks tab with create/edit/rotate-secret/test/delivery-history dialogs, last-delivery indicator per row, belt-and-braces feature gating (route-level + in-component). Emit call-sites in `sync-service.ts`/`pages-crud.ts` are deliberately NOT in this PR — they land in a follow-up once the EE overlay registration is merged. See ADR-024 (TBD in EE PR) + `docs/USER-GUIDE.md` → Webhook signing verification for the receiver-side guidance. (Compendiq/compendiq-ee#114 — infrastructure half)
- **Per-page RAG ACL enforcement — Enterprise (Compendiq/compendiq-ee#112).** RAG retrieval now respects Confluence per-page view restrictions, not just space-level membership. When a Confluence page has explicit read restrictions, the sync path walks the ancestor chain (Confluence DC view restrictions **are** inherited — the issue body claimed otherwise, corrected per Atlassian's docs), resolves the effective user/group list, and persists it into `access_control_entries` with `source='confluence'`, `permission='read'`, and a `synced_at` timestamp for cleanup. At query time, `hybridSearch` runs a second post-filter after the RRF merge (`userCanAccessPage(userId, pageId)` per candidate); vector + FTS stages overfetch at 1.5× `topK` to give the filter headroom so `topK` is still achievable post-filter. Own restrictions override inherited; public ancestors do not widen a restricted child; stale Confluence-sourced ACEs are swept at the end of each sync run (`source='local'` admin rows untouched). Gated by `ENTERPRISE_FEATURES.RAG_PERMISSION_ENFORCEMENT` (the existing AI-Governance tier flag, previously reserved) — CE and EE-without-flag see zero behaviour change. Synchronous sync mode (no async-backfill / no RAG-leak window); async-backfill deferred to v0.5 for latency-sensitive customers. Unmapped Confluence users (no matching Compendiq user / not yet logged in via OIDC) are skipped with an `ACE_SYNC_SKIPPED_UNMAPPED_USER` audit entry; safe default is implicit deny. New audit actions: `ACE_SYNCED`, `ACE_SYNC_SKIPPED_UNMAPPED_USER`. New confluence-client methods: `getPageRestrictions` (stable `/rest/api/content/{id}/restriction` with experimental fallback per research item #4) and `getPageAncestors`. Migration 065 adds `source` + `synced_at` to `access_control_entries`. See ADR-023 for the full design and `docs/ADMIN-GUIDE.md` → RAG per-page ACL for the operations guide. Also fixes a latent `uuid = text` SQL type-mismatch in `rbac-service.userCanAccessPage` that only surfaces on the page-ACE path. (Compendiq/compendiq-ee#112)
- **IP allowlisting — Enterprise (Compendiq/compendiq-ee#111).** Admins can now restrict API access to configured CIDR ranges. Config lives in `admin_settings.ip_allowlist` as a JSONB singleton (`enabled`, `cidrs[]`, `trustedProxies[]`, `exceptions[]`); managed via a new Settings → IP allowlist admin tab, gated at runtime by `ENTERPRISE_FEATURES.IP_ALLOWLISTING`. A Fastify `onRequest` hook registers only when the license has the feature active, walks `X-Forwarded-For` right-to-left itself (so the live trusted-proxies list is honoured on every request without Fastify reconstruction), short-circuits blocked IPs with a `403 { error: 'ip_blocked' }`, and fires an `IP_ALLOWLIST_BLOCKED` audit event. Saves emit `IP_ALLOWLIST_CHANGED` with the before/after config in metadata. Cluster hot-reload uses the new generic cache-bus: a `PUT` from Pod A invalidates Pod B's cached config within ~1 s. Dual-stack IPv4-mapped-IPv6 peers (`::ffff:a.b.c.d`) are normalised before CIDR matching (the canonical allowlist-bypass guard). Exempt paths (`/api/health`, `/api/admin/license`, `/api/auth/`) are fixed in v0.4 so a misconfiguration cannot permanently lock out the admin. Admin UI has a built-in test panel + a "save disabled until you confirm your own IP is allowed" lockout guard. New routes: `GET`/`PUT /api/admin/ip-allowlist`, `POST /api/admin/ip-allowlist/test`. Builds on the v0.4 generic cache-bus (#325) + `makeCachedSetting` (#325) + `buildTrustProxyFn` (#326). See `docs/ADMIN-GUIDE.md` → IP Allowlist for the operations guide. (Compendiq/compendiq-ee#111)
- **Real-time co-presence indicators (#301).** New "ghost avatars" UI on the page view shows who else is looking at the page right now, with a pencil badge for viewers currently in edit mode. Backend: new `core/services/presence-service.ts` (Redis ZSET per page, member=userId, score=heartbeat unix seconds, EXPIRE 30s; editing state in a sibling SET `presence:editing:{pageId}` for multi-pod coherence) + new `routes/knowledge/pages-presence.ts` exposing `GET /api/pages/:id/presence` (SSE stream), `POST /api/pages/:id/presence/heartbeat`, `DELETE /api/pages/:id/presence` — all gated by the standard page-read ACL before any SSE header is written (no 403-after-200 hazard), with `@fastify/rate-limit` pinned at 30 req/min per user on the heartbeat route. Cross-pod fan-out is via a duplicated node-redis v5 subscriber running `PSUBSCRIBE presence:page:*` per process with an in-process listener Map; subscriber teardown wired into the Fastify `onClose` hook. Frontend: new `features/pages/use-presence.ts` hook (fetch-stream SSE reader so bearer auth flows, 10s heartbeat, exponential-backoff reconnect capped at 30s, 401/403 short-circuit to avoid hammering broken sessions, unmount + `beforeunload` DELETE beacon) + `PresenceAvatarStack.tsx` component (stacked glassmorphic avatars per ADR-010, up to 3 visible + `+N` chip, Framer Motion staggered entrance respecting `prefers-reduced-motion`, editors sort first) wired into the page header. No Yjs, no WebSockets, no SaaS dependency — Redis + SSE only. (#301)
- **Local-page attachment storage (#302 Gap 4).** Standalone (non-Confluence) pages previously had nowhere to persist diagram blobs or pasted images — the `/api/attachments/:pageId/:filename` route requires a Confluence page and filesystem cache keyed by `confluence_id`. New parallel store: migration 064 adds a `local_attachments` table (`page_id` FK with `ON DELETE CASCADE`, `filename`, `content_type`, `size_bytes`, `sha256`, `created_by`, `created_at`, `updated_at`), files live under `ATTACHMENTS_DIR/local/<page_id>/<filename>` (separate from the Confluence cache so the two namespaces never collide), and three routes under `/api/local-attachments/:pageId/…` (list / GET / PUT) mirror the Confluence-side shape byte-for-byte so the #302 Gap 3 drain helper can target standalone pages by swapping the URL prefix. Access control: the service rejects Confluence-backed pages (forces the correct route), rejects trashed pages, and enforces owner-only access on `visibility = 'private'` pages. PUT accepts the same JSON body as the Confluence route (`dataUri` + optional `xml`) and persists the XML sibling under the matching `.drawio` filename when provided (parity with the Gap 2 draw.io round-trip). SVG responses carry `content-security-policy: sandbox` + `content-disposition: attachment` to block inline script execution. 13 integration tests cover upsert, owner vs shared access, Confluence-page rejection, trashed-page rejection, size cap (25 MB), hidden-filename rejection, file-missing-but-row-present NOT_FOUND, and `ON DELETE CASCADE` from `pages`. (#302 Gap 4)

### Changed

- **Trust-proxy default moves from blanket to loopback-only (v0.4 epic §3.4).** Fastify was previously started with `trustProxy: true` — every peer's `X-Forwarded-For` header was honoured. From this release, the server reads trusted-proxy CIDRs from `admin_settings.ip_allowlist.trustedProxies` at boot; when the row is absent or the IP-allowlist feature is off, the default is loopback only (`127.0.0.1/32`, `::1/128`). **Operational migration required:** deployments running behind a non-loopback reverse proxy must populate `trusted_proxies` explicitly (via Settings → IP allowlist in the Admin UI, available in Enterprise builds; or via a direct `admin_settings` row for CE-only deployments) — otherwise `req.ip` will report the proxy's IP rather than the real client's, and any code that logs or rate-limits on `req.ip` will treat every request as coming from the proxy. See `docs/ADMIN-GUIDE.md` → IP Allowlist → Trust-proxy behaviour change for the full rationale and the admin-UI workflow. (#111, Compendiq/compendiq-ee#111)
- **Analytics dashboards now export richer PDFs (#303).** The existing ~80-LOC `exportToPdf` helper was replaced with a multi-page renderer: cover page (title / date range / generated-by / instance URL / row count / SHA-256 integrity hash over the canonical-JSON of the data), optional 2×3 KPI grid, paginated data tables with per-column widths measured from header + cell content (`computeColumnLayout` does a two-pass sizing pass and clamps to `[40, 220]` PDF units), automatic landscape flip for wide tables (11+ columns or when the measured sum would overflow portrait A4 content width), per-page footer (`Page N of M`), and an EE-overlay hook (`setPdfRendererOverlay`) that mirrors the `setLlmAuditHook` pattern so enterprise can swap the renderer without touching CE. Each of the four dashboards (`AiUsageDashboard`, `KnowledgeHealthDashboard`, `SearchEffectivenessDashboard`, `ContentGapsDashboard`) now supplies its own KPI list to the cover page. The header "Export" dropdown was removed — it only ever had dead click handlers; export is triggered by the per-dashboard PDF button. Filenames now include both start + end dates (`<title>-<startDate>-to-<endDate>.pdf`) so exports with the same start don't collide. Chart-image rendering (`recharts-to-png`) is intentionally deferred to a follow-up — v0.4 PDFs are tables + KPIs only. (#303)

### Removed

- **Excel export from analytics dashboards (#303).** The `exportToExcel` helper, the "Export as Excel" buttons on all four dashboards, and the `exceljs` dependency (~250 kB gzipped) are gone. CSV opens cleanly in Excel for every dashboard that previously used the `.xlsx` path; dropping the dep shrinks the on-demand export bundle and removes a maintenance liability. The `DashboardProps.onExportExcel` callback is no longer part of the contract.

### Documentation

- **Integration guides for the three Confluence DC deployment shapes (#299 — drafts).** New `docs/integrations/` directory covering (1) Compendiq behind a corporate reverse-proxy with SSE + X-Forwarded-* + large-upload handling — **nginx, Traefik v3, and Caddy** variants all shipped in this release, each with an explicit SSE-streaming section for the new `/api/pages/:id/presence` route (#301) and the existing `/api/llm/*` streaming routes; (2) self-signed / private-CA TLS with `NODE_EXTRA_CA_CERTS` + a `make-ca-bundle.sh` helper + the per-provider `verify_ssl` escape hatch; and (3) air-gapped deployment with a `side-load-images.sh` helper for `docker save`/`docker load` flow + a detailed `disable-external-deps.md` reference. Notable Traefik-specific correction post-review: the original draft attached a `buffering.*=0` middleware to "disable" response buffering, but Traefik v3 streams by default and `maxResponseBodyBytes=0` means "no cap" rather than "disabled" — attaching a Buffering middleware is what *enables* buffering. The correct SSE-friendly configuration is therefore to not attach the middleware at all; the guide now explains this and cites the Buffering middleware reference docs plus tracking issue `traefik/traefik#12869`. Each guide carries a `last-verified: 2026-04-24` stamp pending founder VM validation before the v0.4.0 tag. (#299)
- **Public roadmap link from README + STEWARDSHIP (#297).** The Community Edition section of `README.md` and a new "Open process" paragraph in `docs/STEWARDSHIP.md` both link `docs/ROADMAP.md` — the issue-label guide that replaced the proposed org-level GitHub Projects v2 board after #297 was resolved as NOT_PLANNED. The `projects/TBD` placeholders and `TODO(#297)` comments that preceded this decision have been retired in a follow-up pass. (#297)

### Fixed

- **Draw.io edits in Compendiq now round-trip through Confluence's native viewer (#302 Gap 2).** Previously the save path in `PageViewPage.handleDrawioSave` accepted the `xml` argument but **ignored it** — only the rendered PNG was pushed back to Confluence as an attachment. The result: a user who edited a diagram in Compendiq and synced back saw their changes in Compendiq's viewer, but **Confluence's native draw.io plugin could no longer open the diagram for editing** (the plugin reads the `.drawio` XML sibling file, not the PNG). The PUT route now accepts an optional `xml` field in the JSON body and uploads a matching `.drawio` sibling attachment alongside the PNG (content-type `application/xml`, filename derived by swapping `.png` → `.drawio` or appending `.drawio` for non-PNG names). XML uploads up to 25 MB. Failure on the sibling upload is non-fatal: the PNG still lands and the response reports success (XML failure logged as a warning); the UTF-8-inflated size check is also non-fatal (logs + skips the sibling instead of failing the request). The PUT route now sets `bodyLimit: 40 MB` so the combined 10 MB PNG (base64) + 25 MB XML payload is actually reachable at the Fastify layer. `getMimeType` now maps `.drawio` to `application/xml` so cached sibling files are served with a consistent content type. `syncDrawioAttachments` on the sync side now downloads the `.drawio` XML sibling when present so Compendiq has both halves for local editing. Self-hosted draw.io (#302 Gap 1) was already solved in v0.3 by bundling `draw.war` v29.6.4 into the frontend nginx image — no action needed. (#302)
- **Draw.io diagrams edited inside the TipTap editor now survive page reload (#302 Gap 3 + Gap 4).** The editor's `DrawioDiagramNodeView.handleSave` wrote the edited PNG into the node's transient `pngDataUri` attribute, but the page-level save never flushed it to the attachment store. The serialised body_html carried the PNG inline as base64 — it reloaded fine in the editor but bloated the DB row by ~14 MB per edit, and the node's `src` remained null so subsequent edits inflated the row again. New `drawio-save-drain.ts` walks the editor's doc before `handleSave` serialises HTML, uploads every pending diagram (PNG + `.drawio` XML sibling, per Gap 2) to `/api/attachments/:pageId/:filename` (Confluence pages) or `/api/local-attachments/:pageId/:filename` (standalone pages, via the Gap 4 backend), and rewrites the node's attributes with the resolved server URL so the saved HTML references the attachment cheaply. `PageViewPage.handleEditDiagram` + `handleDrawioSave` (view-mode inline re-edit) now branch on `page.confluenceId` and mirror the same routing, so standalone pages can round-trip diagrams through the view-mode edit path without 404-ing against the Confluence route. (#302 Gap 3 + Gap 4)
- **SSRF allowlist stays coherent across pods.** The module-level origin `Set<string>` in `core/utils/ssrf-guard.ts` used to drift across pods: adding a Confluence URL on Pod A left Pod B's set unaware until Pod B's next sync lazy-registered the URL. Pod B would reject the very URL the customer had just configured. `bootstrapSsrfAllowlist()` (defined in `sync-service.ts` but never called — `index.ts` had an inline duplicate) is now the canonical entry point and is invoked inside `buildApp()` after the Redis plugin registers, so every pod in every process populates the allowlist in the same place. A new `core/services/ssrf-allowlist-bus.ts` wires a Redis pub/sub subscriber on `ssrf:allowlist:changed`; public mutations (`addAllowedBaseUrl` / `removeAllowedBaseUrl` / `replaceAllowedBaseUrls`) broadcast the change and peer pods apply it locally without re-publishing. Publish-only-on-change keeps the channel quiet during idempotent warm-up calls (e.g. `ConfluenceClient` construction). New `addAllowedBaseUrlSilent` / `removeAllowedBaseUrlSilent` exports are used by bootstrap paths that should not flood the channel. Fails soft when Redis is unavailable (single-pod mode — local state still works). (#306)

- **Embedding model switch no longer caps at 2000 dimensions.** `POST /api/admin/embedding/reembed` with `newDimensions > 2000` (e.g. switching to `qwen3-embedding:4b` at 2560 dims or `qwen3-embedding:8b` at 4096) previously rolled back the whole transaction with `column cannot have more than 2000 dimensions for hnsw index`. The re-embed path now tiers the column type + index choice: `≤ 2000` keeps the vector+HNSW path unchanged; `2001–4000` uses `halfvec(n)` + HNSW `halfvec_cosine_ops` (float16 storage, ~equivalent recall); `> 4000` stores as `vector(n)` with no HNSW index (sequential scan — correct but slower on large KBs, logged as a warning). DDL order now mirrors migration 048: DROP INDEX → ALTER COLUMN TYPE → CREATE INDEX. HNSW tuning `WITH (m=16, ef_construction=200)` applied consistently. Zod upper bound widened 8192 → 16000 (pgvector's max).

## [0.3.0] - 2026-04-22

> Customer-facing release notes for v0.3.0 live at [`docs/releases/v0.3.0.md`](docs/releases/v0.3.0.md). The entries below stay in commit voice for engineers.

### Added

- **BullMQ re-embed-all worker + admin lock visibility** -- replaces the `TODO(#257)` stub in `enqueueReembedAll` with a real worker. Fixed `jobId='reembed-all'` collapses concurrent triggers; explicit lazy-removal sweep lets a completed jobId be reused on the next POST. Worker waits on per-user embedding locks (up to `REEMBED_WAIT_LOCKS_MS`) and emits `phase: 'waiting-on-user-locks'`. New admin-only `GET /api/admin/embedding/locks` returns `EmbeddingLockSnapshot[]` (userId, holderEpoch, ttlRemainingMs). `POST /api/admin/embedding/locks/:userId/release` is the force-release escape hatch — audit-logged via `ADMIN_ACTION.embedding_lock.force_release_embedding_lock`, with a holder-epoch guard in `processDirtyPages` that re-reads the lock every 20 pages and aborts on mismatch. Configurable `reembed_history_retention` admin setting (default 150, min 10, max 10000, migration 055) drives BullMQ `removeOnComplete`/`removeOnFail`. Frontend `ActiveEmbeddingLocksBanner` with per-row Force-release (inline-confirm pattern). (#257, PR #261)
- **Per-user concurrent SSE-stream limit** -- prevents a single user from saturating the upstream LLM by opening many streams. Redis counter `llm:streams:<userId>` with Lua-atomic `INCR + EXPIRE + cap-check`; `release()` fires on all lifecycle paths (success, error, timeout, client disconnect). Admin-configurable cap `llm_max_concurrent_streams_per_user` (default 3, min 1, max 20, migration 056), cascades `admin_settings` → env `LLM_MAX_CONCURRENT_STREAMS_PER_USER` → hard default. 60s TTL cache mirrors `rate-limit-service`. Graceful lowering: in-flight streams complete, new opens see the new cap. Wrapped 6 streaming routes (`llm-ask`, `llm-generate`, `llm-improve`, `llm-summarize`, `llm-quality`, `llm-diagram`) with 429 on exceed. UI: new "Runtime limits" card in `LlmTab.tsx`. Admins share the cap — no role-based bypass. (#268, PR #273)
- **Denied admin-action audit + retention** -- `requireAdmin` now writes an `ADMIN_ACCESS_DENIED` audit row on every 401/403, capturing `actorUserId`, `requestIp`, route + method, and `reason: 'not_admin' | 'unauthenticated'`. Forensic visibility into admin-endpoint probes by non-admins. Retention piggy-backs on `data-retention-service.ts` with a new `admin_access_denied_retention_days` admin setting (default 90, min 7, max 3650, migration 057) — targeted `DELETE FROM audit_log WHERE action = 'ADMIN_ACCESS_DENIED' AND created_at < NOW() - INTERVAL '<N> days'` in a batched `LIMIT 10000` loop, so brute-forcers can't grow `audit_log` unbounded. Other audit actions keep their existing policy. UI: new section in `DataRetentionTab.tsx` (CE-native, renders regardless of EE gate). (#264, PR #276)

### Changed

- **`/api/ollama/circuit-breaker-status` → `/api/llm/circuit-breaker-status`** -- renamed to match the post-#256 provider-keyed surface. Originally shipped with a 6-month RFC 9745 deprecation window (`Deprecation: @<epoch>`, RFC 8594 `Sunset:`, `Link: rel="successor-version"`), but retired same-day in #277 since no external consumers had adopted the alias yet. Canonical path is the only one served; the old path returns 404. (#266 + #277, PR #272 + #278)
- **`listActiveEmbeddingLocks` upgraded from SCAN to a dedicated Redis set** -- Lua-atomic acquire/release maintains `embedding:locks:active` alongside `embedding:lock:<userId>` keys. Lookup uses `SMEMBERS` + pipelined `PTTL`/`GET` instead of a keyspace-wide scan. Self-heal: a stale set member (SADDed but no matching lock key after a process crash) is returned with `ttlRemainingMs: -2` and scrubbed asynchronously. Output shape (`EmbeddingLockSnapshot[]`) unchanged; all existing callers continue to work. (#265, PR #275)
- **Per-provider circuit-breaker map invalidates on provider deletion** -- previously, `providerBreakers` in `circuit-breaker.ts` only invalidated on provider *updates* via cache-bus bump. Deleted providers left stale entries until an unrelated bump happened to touch the same id — causing O(n) map growth over process lifetime. Fix: `deleteProvider()` emits a `providerDeleted(id)` event via an extended in-process cache-bus; the resolver's listener invokes `invalidateDispatcher(id)` + `invalidateBreaker(id)` + `configCache.delete(id)`. `listProviderBreakers()` stops reporting the deleted id on the next tick. (#267, PR #270)

- **Chat use-case assignment wired** -- admin-set `chat` provider/model overrides in Settings → LLM → Use case assignments now route `/api/llm/{ask,generate,improve,summarize,generate-diagram,analyze-quality}` through `providerStreamChatForUsecase`. Override semantics: if admin pinned the model too, body model is locked; if only the provider is pinned, the user-passed model is kept (matches `auto_tag` precedent). When no override is set, per-user routing is preserved byte-for-byte. The chat row in the UI is re-enabled. (#217)
- **BullMQ worker queues** -- replace `setInterval` background workers with Redis-backed BullMQ job queues for sync, quality analysis, summary generation, token cleanup, and data retention. Dual-mode: `USE_BULLMQ=false` falls back to legacy workers. Job history table for observability. (#179)
- **Users email + display name** -- migration 051 adds `email` (nullable, partial unique index), `email_verified`, and `display_name` columns to the users table. Auth endpoints return these fields. (#178)
- **LLM request queue with backpressure** -- configurable concurrency (default: 4), queue depth limit (default: 50), per-request timeout. Health endpoint exposes queue metrics. (#181)
- **LLM audit hook extension point** -- fire-and-forget `emitLlmAudit()` for CE/EE audit logging. Zero overhead when no hook registered. Wired into ask, improve, and generate routes. (#183)
- **Confluence API rate limiting** -- token bucket rate limiter (default: 60 req/min, admin-configurable). Applied before every Confluence API call including attachment downloads. (#180)
- **Email notification service** -- Nodemailer SMTP transport with 5 inline-CSS email templates (sync completed/failed, knowledge request, article comment, license expiry). Admin SMTP settings UI with test email button. (#182)

### Documentation

- **ADR-014 rewritten** -- retired the stale "A simple `setInterval` is sufficient" paragraph that had survived #256 / #257 unchanged and contradicted the actual `queue-service.ts` inventory. New Decision section documents BullMQ as primary with `USE_BULLMQ=false` as a legacy escape hatch, lists the actual queues (`sync`, `quality`, `summary`, `maintenance`, `reembed-all`, `analytics-aggregation` stub) with concurrency + schedule, and includes a "Why BullMQ over `setInterval`" rationale grounded in multi-process locks, on-demand jobs, and job-history observability. Original rationale preserved as a labeled Superseded block for audit trail. (#263, PR #274)
- **Pre-#256 banner on historical QA-500 report** -- `docs/issues/ai-assistant-qa-internal-server-error.md` now opens with a note flagging that the symbol/path references in the body (e.g. `ollamaBreakers.embed`, `llm-chat.ts:340`, `rag-service.ts:197`) predate the multi-LLM-provider migration in #256 / #259 / #262 and may not resolve against the current tree. Body untouched — preserves the "as observed" state the report documents. (#269, PR #271)

## [0.2.0] - 2026-04-14

<!--
  Phase 1 public launch release. Covers everything from Phase 0 closeout
  through the public repo launch.
  Sections added during Phase 0 + Phase 1:
    - First-run setup wizard with backend-derived resume
    - One-command installer
    - Enterprise plugin architecture (open-core extension points)
    - Settings → License + System tabs (DB-backed license management)
    - Build info surfaced via /api/health + SystemTab
    - Test coverage gates (backend ≥70%, frontend ≥60%)
    - E2E test suite (Playwright) for critical user flows
    - Performance harness (k6) with 1000-page baseline
-->

### Added

- **First-run setup wizard** -- 5-step onboarding (admin account → LLM provider → Confluence connection → space selection → sync trigger), resumable from backend state if interrupted, re-runnable from `/admin/setup`
- **One-command installer** -- `install.sh` script auto-generates secrets (`JWT_SECRET`, `PAT_ENCRYPTION_KEY`), pulls published Docker images, creates `docker-compose.yml` + `.env`, and opens the first-run wizard in the browser. Tested on macOS 14 and Rocky Linux 10.
- **Enterprise plugin architecture (open-core)** -- `backend/src/core/enterprise/` provides the plugin loader, type contracts, and noop fallback for the optional `@compendiq/enterprise` package. When the enterprise package is absent, CE runs unchanged with all enterprise features disabled.
- **License management via UI** -- `Settings → License` shows the current edition, seats, expiry, and feature availability. When an EE backend is detected, admins can paste a signed license key directly into the UI (persisted in the `admin_settings` database table).
- **Build info display** -- `Settings → System` now shows the running edition (CE/EE), backend commit hash, frontend commit hash, and build timestamp, sourced from `build-info.json` and `/api/health`.
- **E2E test suite (Playwright)** -- covers user registration/login, article create/edit/delete, RAG Q&A with SSE streaming, settings flows, keyboard shortcuts, PDF export, and a mocked Confluence sync flow (the real-DC variant remains available via environment variables).
- **Performance harness (k6)** -- `perf/seed-test-data.ts` seeds 1000 pages + 3000 embedding chunks; `perf/search-load-test.js` runs a ramping load scenario against `/api/search` with a `p(99)<500ms` threshold. Baseline on MacBook / Docker Desktop: p99 = 9.28 ms against 500 ms target (54× headroom).
- **Test coverage gates** -- backend ≥70% on routes (baseline: 79.05% lines, routes aggregate 84.11%); frontend ≥60% (baseline: 67.03% lines). Enforced in `vitest.config.ts` thresholds.
- **Confluence Data Center integration** -- bidirectional sync with XHTML storage format conversion, support for Confluence macros (code blocks, task lists, panels, user mentions, page links, draw.io diagrams)
- **Multi-LLM provider support** -- Ollama (default) and OpenAI-compatible APIs (OpenAI, Azure OpenAI, LM Studio, vLLM, llama.cpp, LocalAI), configurable per-user or server-wide
- **RAG-powered Q&A** -- ask questions across the entire knowledge base using pgvector hybrid search (vector cosine similarity + full-text keyword search + RRF re-ranking)
- **Real-time AI chat** -- SSE streaming for LLM responses, conversation history, multi-turn dialogue
- **AI article improvement** -- grammar, structure, clarity, technical accuracy, and completeness analysis modes
- **Article generation** -- create articles from prompts using runbook, how-to, architecture, and troubleshooting templates
- **Content summarization** -- generate concise summaries of long articles via LLM
- **Auto-tagging** -- automatic label suggestions based on LLM content analysis
- **Knowledge graph visualization** -- interactive relationship map between pages
- **Auto-quality analysis** -- background worker that scores articles on structure, completeness, and readability
- **Auto-summary generation** -- background worker that generates summaries for pages missing them
- **Page management** -- full CRUD operations, version history with diffs, tagging, commenting, pinning, search
- **PDF export and import** -- export pages as PDF documents, import content from PDF files
- **OIDC/SSO authentication** -- integrate with external identity providers, configured entirely via the Admin UI
- **RBAC with custom roles** -- role-based access control with granular permissions (view, edit, delete, admin)
- **Rich text editor** -- TipTap v3 editor with full Confluence macro round-trip support, optional Vim modal editing, Notion-style block drag-and-drop, find-and-replace, image/table captions with auto-numbering and figure/table index, code block language selector with auto-detection, header numbering toggle, inline status label editing with styled badges, and clipboard image paste/drop upload
- **Draw.io diagram display** -- read-only rendering of draw.io diagrams with "Edit in Confluence" links
- **Confluence macro rendering** -- interactive Children Pages macro (expandable inline), Attachments macro with download links, in addition to existing code blocks, task lists, panels, user mentions, and page links
- **Keyboard shortcuts** -- comprehensive shortcuts for navigation, actions, editor, and panel management
- **Dark and light theme** -- system-aware with manual toggle, glassmorphic UI design
- **Audit logging** -- track user actions and system events for compliance
- **Duplicate detection** -- find similar or duplicate content across spaces
- **Knowledge gap detection** -- identify missing documentation topics
- **Knowledge requests** -- request new documentation topics, track knowledge gaps
- **Page verification workflow** -- review and verify knowledge base articles
- **Notifications** -- in-app notification system for updates and reviews
- **Content analytics** -- track page views, engagement, and search patterns
- **Search** -- keyword, semantic (vector), and hybrid search modes
- **Local spaces** -- create knowledge base spaces independent of Confluence
- **Attachment handling** -- sync and cache Confluence attachments (images, draw.io files)
- **Circuit breaker** -- automatic fault isolation for LLM and external service connections
- **Encryption key rotation** -- zero-downtime rotation of PAT encryption keys with versioned key support
- **Docker deployment** -- production-ready Docker Compose with health checks, multi-stage builds
- **OpenTelemetry** -- optional distributed tracing support for observability
- **API documentation** -- auto-generated Swagger UI at `/api/docs`
- **Rate limiting** -- global rate limiting with stricter limits on admin and LLM endpoints
- **Multi-user support** -- per-user Confluence PAT storage with AES-256-GCM encryption

### Changed

- **PDF generation** -- replaced `playwright-core` with `pdf-lib` for a lighter, headless-browser-free implementation
- **Article actions layout** -- AutoTagger and PDF export controls moved to the ArticleRightPane for a cleaner editing experience
- **Confluence sync** -- page deletion now uses soft-delete detection, preserving local history on Confluence-side deletes
- **RAG re-ranking** -- fixed RRF key assignment so cross-method score boosting between vector and full-text results works correctly
