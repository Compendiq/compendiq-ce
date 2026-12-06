# 4. Frontend Structure

Zooms into the `frontend` container. React 19 SPA built with Vite, served
statically in production.

## Provider & feature layout

```mermaid
flowchart TB
    main["main.tsx"]

    subgraph providers["Providers (wrap the app)"]
        direction TB
        qp["QueryClientProvider (TanStack Query)"]
        rp["BrowserRouter"]
        ep["EnterpriseProvider<br/>GET /api/admin/license → isEnterprise"]
    end

    main --> providers
    providers --> app["App.tsx<br/>(routes, SetupRoute gating;<br/>session + token refresh + theme via<br/>useSessionInit · useTokenRefreshTimer · useThemeEffect)"]

    subgraph features["features/ (domain UI)"]
        direction LR
        fAuth["auth/<br/>OidcCallbackPage (EE route)"]
        fPages["pages/<br/>list · view · new · trash · pinned<br/>bulk actions · 404 catch-all<br/>RelocateDialog (#1123) · VersionHistory (#1404)<br/>NotionImportDialog (#1466)<br/>collab provider · snapshot-bound Save<br/>inert-draft recovery controls · unified presence"]
        fSpaces["spaces/<br/>settings · new"]
        fAI["ai/<br/>AiAssistantPage (/ai and /ai/c/:id — no-document home)<br/>conversations/ AiConversationsSidebar · ConversationList · ConversationRow (#1361)<br/>ai-routes.ts (shared/lib) · assistant-actions.ts<br/>dock/ DockPanel · DockDiffCard (#1126)<br/>tab inside ArticleRightPane; mobile inspector sheet below md<br/>SourceCitations · CitationChips · SourceThumbnail (#1115 P3)<br/>image-source.ts · source-target.ts · source-confidence.ts"]
        fGraph["graph/"]
        fOnboarding["onboarding/<br/>OnboardingChecklistCard (#1402)<br/>rendered by pages/PagesPage above the tree"]
        fSettings["settings/<br/>LoginPage · user + admin"]
        fAdmin["admin/<br/>LicenseStatusCard<br/>OidcSettingsPage (EE-gated)<br/>analytics/ (AnalyticsPage)"]
    end

    app --> shell["AppLayout (authenticated shell)<br/>mounts AiProvider above the routes (#1126):<br/>dock threads keyed by page, /ai threads by conversation (#1361),<br/>12 retained, inert until an AI surface consumes it"]
    shell --> features

    subgraph shared["shared/"]
        direction LR
        sEnt["enterprise/<br/>context · loader · types · hook"]
        sComp["components/<br/>layout · article · diagrams · effects ·<br/>banners (TrialBanner) · feedback ·<br/>layout/ SignOutIncompleteNotice (#2182,<br/>chassis banner slot) ·<br/>badges/ VisionBadge (#1154) ·<br/>upload/ DocumentUploadZone (#1131) ·<br/>ImageAttachZone · composer-row (#1154)"]
        sHooks["hooks/<br/>useSessionInit · useTokenRefreshTimer ·<br/>useThemeEffect · useSetupStatus ·<br/>useAttachments · usePrepareImage (#1154) ·<br/>useOnboarding / useOnboardingActions (#1402)"]
        sLib["lib/ (api client, utils)<br/>downscale-image (#1154)"]
    end

    features --> shared

    subgraph stores["stores/ (Zustand)"]
        zAuth["auth"]
        zTheme["theme"]
        zUI["ui (persisted)"]
        zAV["article-view<br/>read-only mirrors"]
        zDock["ai-dock (ephemeral)"]
        zCmd["command-palette"]
        zKb["keyboard-shortcuts"]
        zSo["sign-out-incomplete (#2182)<br/>observes auth; module-level owner"]
    end

    features --> stores

    classDef prov fill:#eef6ff,stroke:#4a90e2
    classDef feat fill:#eefbe8,stroke:#4caf50
    classDef sh fill:#fff4e5,stroke:#e5a23c
    classDef st fill:#f5eafd,stroke:#9b59b6
    class providers,qp,rp,ep,shell prov
    class features,fAuth,fPages,fSpaces,fAI,fGraph,fOnboarding,fSettings,fAdmin feat
    class shared,sEnt,sComp,sHooks,sLib sh
    class stores,zAuth,zTheme,zUI,zAV,zDock,zCmd,zKb,zSo st
```

## Stream completion and partial output (#1801)

```mermaid
flowchart LR
    wire["streamSSE<br/>parsed frames until EOF"]
    ai["AiContext<br/>chat and generation"]
    edit["useImproveStream<br/>editor preview"]
    workers["WorkersTab<br/>embedding progress"]
    done["LLM done: true<br/>continue for later metadata"]
    complete["commit / enable application"]
    incomplete["EOF without done<br/>retain partial + error"]
    embed["type: complete<br/>required for success"]
    wire --> ai --> done --> complete
    wire --> edit --> done
    ai --> incomplete
    edit --> incomplete
    wire --> workers --> embed
```

An LLM error or incomplete stream keeps any partial output visible without
running success callbacks. In chat the partial stays the assistant message's
`content` (rendered as ordinary Markdown) and the failure travels as a separate
short `interruption` string beside `isError`; both renderers paint only that
notice destructive and the `role="alert"` announcers speak only it. The editor
preview keeps that text selectable but disables Replace and Insert.
Cancellation is separate. A cached LLM response can finish with `done: true`
and no `final` frame; later metadata still matters.

## Authenticated inset shell

`AppLayout` paints the diagonal gradient **chassis** (`--app-chassis` with `--shell-grad-*` + `--shell-pool`, inset on `md+`). The top app header (logo and session cluster, `--app-header-height`)
and the compact left destination icon rail (`MainNavChassisRail`, matching
`--app-nav-rail-width: var(--app-header-height)`, rendering the icon-only
Pages / AI / Graph links) are transparent over `--app-chassis`, forming a
uniform-width L-shaped frame around a single rounded **workspace card**
(`app-workspace`, carrying `--app-workspace-shadow`). Inside the frosted translucent workspace card (`--panel-bg` over the shell
gradient with `backdrop-filter: blur(16px)`, `--panel-border`, `--panel-divider`, and `--rail-divider`), the
collapsible/resizable route sidebar (`SidebarTreeView` / `AiConversationsSidebar`
/ `SettingsSidebar` on `--app-sidebar-translucent`, slightly darker than `<main>`
with `background-clip: padding-box`) sits directly to the left of the transparent `<main>`
pane and attached inspector (`--app-rail-bg: transparent`, divided by `--rail-divider`) on article routes,
letting the chassis gradient show through while keeping in-flow workspace cards,
toolbars, wells, Library search, and both article/inspector headers lightly translucent (`--workspace-card-bg` /
`--workspace-toolbar-bg` / `--workspace-well-bg`). The composition is:
```mermaid
flowchart TB
    chassis["viewport chassis --app-chassis (flat)"]
    header["top app header<br/>logo · session"]
    shell["app shell (no overflow clip)"]
    rail["left icon rail MainNavChassisRail<br/>Pages / AI / Graph icons only · width = header height"]
    card["workspace card --app-shell-* + --app-workspace-shadow<br/>route sidebar (--app-sidebar-bg) | main [--color-card] | [inspector]"]

    chassis --> header
    chassis --> shell
    shell --> rail
    shell --> card
```

Mobile (`<md`) is edge-to-edge: inset and shell radius are 0, the
destinations and sidebar live in the navigation drawer, and the inspector is a
sheet.
The navigation drawer traps focus only while open below `md`. Crossing to
`md` or wider releases containment and clears its open state, so returning
to mobile does not reopen the drawer.

## Article route panels (#1126)

On `/pages/:id` the workspace card holds `<main>` and the **attached
inspector** side by side, split by the inspector's 1px left hairline; each
region scrolls independently and the editor column shrinks around the
inspector rather than having anything float above it. Both side panels resize
from their inner edge.

```mermaid
flowchart LR
    workspace["workspace card<br/>main [data-scroll-container]<br/>PageViewPage · TipTap"]
    rail["ArticleRightPane (attached)<br/>400–1200px pane ⇄ 40px rail<br/>tabs: Assistant · Outline · Details<br/>outline flyout on hover/focus"]

    workspace --- rail
    workspace --> connections["ArticleConnections (#1314)<br/>read-mode article footer<br/>linked · section · related"]
    connections --> connectionAPI["GET /api/pages/:id/connections<br/>authorized persisted evidence"]
    connections --> connectionEvents["POST /api/pages/:id/connections/events<br/>visible impression · article click · graph launch"]
    connections --> focusedGraph["/graph?focus=pageId<br/>existing two-hop local graph"]
```

**Article-native Connections (#1314).** The read-mode footer is part of the
article, not another inspector tab or a global graph replacement. One query
returns three meaning-based groups with typed evidence; recommendation scores
never relabel direct links or hierarchy. The footer remains present for an
empty result, and its heading, links, and failure recovery work by keyboard.
Usage records carry a per-visit UUID and event category, not article content.
The impression fires only after successful data is rendered and the panel
enters the viewport, not on ordinary re-renders or background refetches.

- **The assistant is a tab, not a third column.** #1126 shipped it as its own
  column beside `ArticleRightPane`; on a 1440px screen that drew three vertical
  rules across the window and squeezed the article — the thing the route exists
  for — between two slabs of chrome. It is now the first of three tabs inside
  the inspector, switching instantly like Outline and Details. One right-hand
  edge, one interaction to learn.
- The tab choice is **local `useState`** in `ArticleRightPane`, not a store: it
  is a per-visit view, and persisting it would open pages onto an AI panel
  nobody asked for. It defaults to Outline, or Details when the page has no
  headings.
- **"Show me the assistant" is consumed by `AppLayout`.** `openDock()` is still
  what Alt+I and the inspector's rail button raise. On an
  article route at every width an effect turns it into
  `requestInspectorView('assistant')` plus an expand (desktop) or the inspector
  sheet (below `md`), and lowers the flag in the same tick — `open` is a
  request, not a second layout state. Skipping that step is not a no-op: an
  unconsumed flag used to collapse the inspector to a rail at ≥1100px and make
  the right side vanish between 768 and 1099px. Guarded across those widths and
  below `md` in `AppLayout.test.tsx`.
- `.` toggles the inspector: the sheet below `md`, the detached rail at `md`
  and up.
- JS *width* queries exist only where the component tree changes:
  `useIsMobileLayout` (`md`), `useIsDockWideLayout` (`1100px`, dock vs rail),
  and `useIsInspectorWideLayout` (`xl`, expanded inspector vs 40px rail).
  `use-can-hover` and three one-shot checks read `matchMedia` for pointer and
  motion capability; every other responsive layout decision is a Tailwind class.
- Below `md` there is no right side to dock into, so the same inspector
  (`ArticleRightPane` with `presentation="sheet"`) is a right-hand slide-over
  — Outline, Details and Assistant together, matching the left nav drawer.
  The header's **AI** tab is the full-page `/ai` chat (`aria-label="AI chat, full page"`);
  the inspector tab is **Assistant**. The laptop-width force-collapse of the
  page tree is gone: 768–1439 keeps the user's tree preference.
- **Baseline lifecycle is a Details section, a badge and a tree glyph (#277).**
  `PageLifecycleSection` sits below Document health, not in a banner above the
  article: a frozen page already says so in its header and by having no Edit
  control, and a dominant card would push the document down on every frozen
  page. It keeps four claims apart, because collapsing them is how the
  interface starts overstating its evidence — *frozen* (a fact about `pages`),
  *frozen by* (who performed it), the *reason*, and *authenticated approval*,
  which renders only for `provenance === 'authenticated_approval'` and is
  never inferred from `isFrozen`. Governed proposal state renders only when
  `useEnterprise().isEnterprise` is true; the same bundle ships in both
  editions.
- Capabilities come from the server. `canFreeze` / `canUnfreeze` are read off
  the page, never derived, and an absent page — an in-flight or failed read —
  is UNKNOWN, which offers no control at all. A refusal is rendered as prose
  from the typed denial reason, because a native-disabled button takes no
  focus and no touch, so its `title` would be unreachable for exactly the
  users who need it. Read mode therefore replaces Edit with a
  non-interactive status rather than a disabled control.
- Freeze and thaw are **never optimistic**: the modals send the previewed
  manifest identity (`expectedManifestDigest` + `expectedContentRevision`),
  and the badge, the editor gate and the tree follow the re-read page. A
  refusal keeps the operator's typed text so a stale preview or a busy room
  is retried, not retyped. Focus moves only **after** the portal unmounts:
  a dismissal returns it to the control that opened the dialog, and a
  success hands it to the section heading if the pressed confirm still owned
  it (decided when the dialog closes). Focusing while the modal is mounted is
  pulled back by its focus trap and then lands on `body` — a browser run
  caught both paths, after a keyboard-confirmed thaw for the second.
- `FrozenBadge` is neutral ink plus a lock glyph in both forms. It is not a
  status hue: amber, green and red stay reserved pipeline signals, and the
  glyph is the channel that survives `forced-colors` and colour blindness.
  Tree rows use the compact form — one glyph with an accessible name, no
  extra tab stop and no second icon column, in `SidebarTreeView` and
  `DndLocalSpaceTree` together.
- **The governed Enterprise workflow is its own section** (`PageGovernanceSection`,
  mounted inside `PageLifecycleSection`). It renders nothing at all unless the
  server says `governanceEnabled` — an ungoverned space and a governed space
  with no proposal both report status `none`, so the mode is a server fact and
  not inferable from the status. Without the `document_sign_off_governance`
  entitlement it renders one sentence and issues **no request**: new proposals,
  votes and finalization stop, while the article stays frozen, its evidence
  stays readable and an authorized thaw stays available. With it, the section
  reads `GET /enterprise/page-governance/proposals/:id` (the identity comes
  from the page's `governanceProposalId`, so discovering a proposal never
  requires POSTing one) and renders one row per required role carrying the
  authenticated approver and the date. **No field anywhere in it accepts a
  name, a role or a signature**: the role is chosen from the proposal's own
  `requiredRoles`, and the vote carries the digest and requirements revision
  the browser was shown, so a stale tab cannot approve content it never saw.
  A proposal whose `expectedContentRevision` no longer matches the page is
  marked stale in amber and offers no vote; an `approved` proposal carrying a
  `finalizeError` reports the named failure and the explicit retry the server
  requires, because the freeze happens inside the final approval and nothing
  reschedules it. That error is a reason slug rendered through
  `governanceRefusal`; an older row holding prose is shown verbatim. A final
  vote answers `finalized` when its freeze completed, or `approved` with a
  `finalizeError` when it did not, which is a recorded vote, not a refusal.
  After a completed freeze the re-read page detail reports
  `governanceProposalStatus: 'finalized'` with the id of the proposal whose
  approvals froze its **current** baseline, so the section reads that
  proposal, says the approvals froze the article and lists the votes as a
  record with no controls; after a thaw the page reports `none` again. A
  frozen page never offers **Request approval**, whatever its status says
  (one frozen while the space was ungoverned reports `none`), because the
  server refuses a proposal on it.
  Every governed mutation invalidates the page and the proposal when it
  **settles**, success or refusal, because a refusal can still have moved
  server state. The one exception is `governance_license_required`: the
  client's licence view can be stale, so that refusal (from a mutation or
  the proposal read) latches the unlicensed branch with no further
  governance request — the proposal is not re-read on settle — until the
  licence `useEnterprise()` reports changes identity or validity. A latch
  taken from the proposal read is also released by a later successful read
  (a remount can start from the cached refusal while a fresh read is in
  flight). It is not `governance_unavailable`, which means the workflow
  could not be reached.
- **Retained evidence is a disclosure, not a second list** (`PageBaselineHistory`).
  It fetches only once opened, pages on the server's cursor, and keeps the
  same three claims apart as the section above it: the server's immutable
  actor snapshot (a deleted user keeps the recorded display name), the
  provenance, and *reported signatories* — typed by the person who froze the
  article and labelled as unverified. A reference id renders as text, never as
  a link, and a failed read is a failure rather than an article that was never
  frozen.
- **Every protected-write entry point on the article route is withheld or
  refused on a frozen article.** Edit, the empty-article `Add content` (no
  longer rendered once frozen), the shortcuts that reach them, the draw.io
  overlay and the attachment write behind it all go through
  `contentWriteRefusal`, which distinguishes *frozen* from *not yours to
  change* because the next step differs. `DrawioEditor` has no read-only mode,
  so a frozen article supplies **no** `onEditDiagram` callback and the viewer
  injects no overlay; an already-open diagram is never unmounted — its saving
  action is refused and the refusal names draw.io's own export as the way out.
  AI `Apply` is a protected write too: the dock and the improve diff withdraw
  the control and keep the generated text, and a **423** from
  `/llm/improvements/apply` is reported as a refusal that changed nothing, not
  as a re-runnable failure. The other server-admitted writes
  (`page-write-admission` intents) are not offered at all while frozen: the
  page icon is shown but not editable, the inspector withholds Auto-tag
  (labels), `Move to Confluence…`/the Danger zone (relocation, Confluence
  delete), `Move to trash`, `Pull latest from Confluence` and Version
  history's Restore, and `Alt+Shift+D` answers with the frozen reason
  instead of the trash confirm. Reading, version history and diffs, Pin,
  Show in graph, Export PDF, Verify and the derived-data maintenance actions
  stay.
  The lifecycle heading is a programmatic focus target, not a control, so it
  draws its ring only on `:focus-visible`: the shared `nm-focus-ring` keeps a
  transparent outline at rest, which `forced-colors: active` paints as a
  permanent box.
- **Settings → Governance → Article baselines** (`ArticleBaselinesTab`) is the
  admin surface: baseline creation activation with the deployment's readiness
  blockers in prose, and per space the CE governance marker plus — under an
  Enterprise licence — the required approval roles and their holders (picked
  from the user directory, never typed). Its copy carries the rollout rule,
  because activation is a one-way door: do not enable it in a mixed-version
  cluster, and once baselines exist a non-enforcing build is not a rollback
  path. The article inspector links admins here when a policy is refusing
  their direct freeze (`BASELINE_SETTINGS_PATH`).
- **Settings → Governance → Article AI policy** (`ArticleAiPolicyActivationTab`,
  #1881) turns the CE-owned enforcement switch on or off through
  `PUT /admin/ai-policy/activation`. Blockers render by code with their
  details; the legacy-client acknowledgement appears only when every blocker
  is overridable; both transitions confirm first and actions stay mounted with
  `aria-disabled`. Session-issuing fetches (`apiFetch`, refresh, logout, OIDC
  exchange, setup-admin) carry `X-Compendiq-Client-Protocol` through
  `shared/lib/client-protocol.ts`, and a `client_reload_required` refusal is
  shown as a reload prompt, never a login failure.
- Library rows and search results carry the same compact lock as the trees,
  fed by the freeze summary fields the contract puts on every page shape.
  Freezing does not bump `pages.version`, so `PageListItem`'s memo comparator
  compares `isFrozen` explicitly or a frozen row keeps rendering as editable.
- `Apply` on a proposed change goes through **`POST /llm/improvements/apply`**,
  not a client-side write into the editor. That route runs `protectMedia` /
  `restoreMedia` (#723) and the column-layout realignment that returns **422**
  when the layout is unrecoverable (#781). Those guards live in
  `backend/src/core/services/content-converter.ts` and have no frontend
  counterpart, so a client-side Markdown→HTML round-trip would silently strip
  Confluence macros and media — see
  [`11-content-pipeline.md`](./11-content-pipeline.md). What the dock changes
  is *where the decision happens* — inline in the thread, beside the document —
  not how it is applied. Consequently Apply is unavailable while the editor is
  open: it rewrites the saved page, which an open editor would overwrite on its
  next save. `article-view` therefore stays a set of read-only mirrors.
- `/ai` offers Q&A, Generate and the five #1401 create skills; the dock offers
  all of that plus the five standalone rewrite skills and Diagram — `/ai` has
  neither because page scope was retired there and it has no document to act
  on. Since #1361 those are two named lists in one leaf module,
  `features/ai/assistant-actions.ts` (`AI_HOME_ACTIONS` / `DOCK_ACTIONS`), and
  `AssistantActionSelect` takes the list as an `actions` prop rather than the
  old `includeGenerate` boolean. The module is a leaf on purpose: it holds the
  `AssistantAction` type, so `AiContext` can read the allow-list without
  importing `AssistantActionSelect`, which imports `AiContext`.
- **No tree clears a mode any more, and the allow-list is what makes a stale
  deep link fall back.** `SidebarTreeView` used to navigate to `/ai?pageId=…`
  with `replace: true` on AI routes, which *dropped* any `mode=` already in the
  URL — an accident that read like a feature. #1361 took the Pages tree off
  `/ai` entirely and with it all three `/ai?pageId=` producers, so nothing
  rewrites the URL on a click. What makes `?mode=improve|diagram` land on Q&A
  is now explicit: `AiContext`'s URL-mode parser accepts, on an AI route, only
  `ask` or `generate` (`isAiHomeAction`) — narrower than the `AI_HOME_ACTIONS`
  menu list, because a create skill is picked in-app and never appears in a
  URL — exactly as the retired `summarize` / `quality` values already fell
  back. Old bookmarks therefore open the Ask
  composer instead of a document screen with no action selected and no way
  back except the URL bar.
- **Opening the assistant runs nothing (#1176).** The rail icon, the expanded
  pane's row and `Alt+I` (`ai-assistant` in the shortcut registry) call
  `openDock()` and stop there. #1126 had them seed `'improve'`, which `DockPanel`
  fired as soon as a model and the page resolved — so one click started a
  full-page rewrite of an improvement type nobody had picked, with no stop
  control and no abort on close. `DockSeed` / `seedPageId` / `consumeSeed` and
  the effect that consumed them are gone, and with them the page-mismatch guard
  that existed only to keep a pending seed from firing at whatever document
  loaded next. Every request now starts at a chip or the composer.

## Article AI policy surfaces (#283)

The shared CE bundle carries the article AI policy UI (`all` / `local_only` /
`none`) and provider locality (`local` / `external`); there is no EE
frontend overlay. The logic lives in `shared/lib/article-ai-policy.ts`, the
chips in `shared/components/badges/AiPolicyChips.tsx`.

- **Policy and locality are categories, not statuses.** `AiPolicyChip`
  (with a `compact` header form) and `LocalityChip` are neutral ink plus a
  glyph, like `FrozenBadge`: the glyph survives `forced-colors` and colour
  blindness. No Steel fill, no green seal, no amber, and the words never say
  "verified" — locality is an administrator *declaration* that Compendiq does
  not independently verify (`LOCALITY_HELP_TEXT`).
- **The selector is capability-gated by the server**
  (`canShowPolicySelector` validates the page-detail contract and requires
  `canChangeAiPolicy === true`, `aiPolicyActivation === 'active'`, a known
  policy and its revision); read access or shared visibility alone never
  shows it. Missing fields and foundation-only activation fail closed, not
  as `all`. A capability-name array is not the server's wire contract. `selectorReducer` is never optimistic: `saved` follows only a
  server success, a 409 keeps the draft with `conflict`, and the reload the
  conflict offers adopts the committed policy/revision, keeps the draft for
  review and clears the stale-revision conflict.
- **`no_ai` confirmation names the real effect** (`NO_AI_CONFIRMATION`):
  vectors, image analyses, summaries and quality results are removed;
  authored content, attachments, versions and keyword search remain; history
  is retained but may no longer replay; sent work cannot be recalled.
- **Editor gating is one verdict for mouse, keyboard and programmatic
  paths** (`isEditorAiAllowed`, failing closed on unknown policy) with an
  accessible prose reason (`editorAiUnavailableReason`); ghost text is
  reconciled against the policy/revision snapshot it was generated under and
  dropped on any change (`reconcileGhostText`).
- **History refusal** (`handleChatRefusal`) keeps the draft:
  `ai_history_not_replayable` offers New chat, `ai_policy_unavailable`
  offers retry without reclassifying the history; both say nothing was sent.
- **Locality is never auto-selected.** `LocalityDeclaration` starts null, an
  endpoint edit clears it, and `localityToSubmit` sends `local` only when
  Local was explicitly chosen for exactly the endpoint being saved —
  otherwise External. Connection or vision probes never touch it.
- **Worker states** `policy_blocked` and `recovering` render as their own
  tones in `WorkerStatusBadge`, never as success or failure, with the block
  reason as visible text wired by `aria-describedby`, not a `title`.
  Each instance generates a stable unique description ID when the caller
  supplies none, so multiple blocked stages cannot announce another stage's
  reason. Recovery removes the obsolete description association.
- The Library filter helpers (`pagesQueryKey` / `pagesSearchParams`) put
  `aiPolicy` on the real list query key and request; "All articles" is the
  absence of a filter, not the `all` value.

These helpers and chips are the shared vocabulary; mounting them into the
inspector Details section, the article header, the Library filter row, the
editor menus, the dock and the provider editor is tracked against #283 and is
not yet wired in this tree.

## Frontend test determinism

The Vitest suite runs at normal concurrency on a loaded CI runner, so a test
that passes only when the machine is idle is a defect in the test. These
conventions keep the suite honest without inflating timeouts, adding retries
or skipping cases:

- **Assert consumer behaviour, not a mock's echo.** A test pins what a
  consumer can observe through the public contract (conversation contents,
  readiness, mode, draft, thread isolation). It does not assert a value that
  only proves a mock answered — the server resolves chat centrally and
  ignores the request body's `model`, so `AiContext.threads.test.tsx` does not
  wait for a literal default-model string.
- **Await stream completion before a second action.** A seeded user bubble
  precedes the async SSE iterator finishing; it is not a readiness signal for
  the disabled action selector. Sequential dock tests supply distinct answers
  at the network boundary, await the completed answer plus removal of the
  streaming indicator and enabled controls, then send the next action. Assert
  both questions and answers remain in the same thread. Unmount in `finally`
  and clear the render's query client so assertion failures also clean up.
- **Await an independent source only when it is the subject.** Two queries
  that nothing orders (conversation hydration and the default-model lookup,
  for instance) may settle in either order. A test that asserts one must not
  silently depend on the other having finished first.
- **Use direct state setup for tests unrelated to typing.** `PagesPage`
  reads search, mode, space, filters and page from the URL, so a test about
  banner copy, pagination names or row provenance renders straight at the
  supported deep link (`/?mode=semantic&search=…`) instead of typing through
  the 300 ms search debounce and switching modes through unrelated controls.
  Only the tests whose subject *is* the debounce or the gesture drive it.
- **Scope expensive DOM queries.** `getByRole` computes an accessible name
  for every candidate; against the 600+ button icon grid a page-wide query
  for a colour swatch is the slowest step of the test. `within(...)` the
  smallest container that holds the target (`page-icon-color-row`).
- **Shims install once per test.** `installVirtualizerRectShim` runs in
  `beforeEach` and its restore in `afterEach`; a second installation inside a
  test captures the shimmed function as the "original", so the real
  `getBoundingClientRect` is never restored for the tests that follow.

## Collaborative editing (#1447, #276)

Realtime CRDT editing is **opt-in** (`GET /api/collab/config` →
`collabEditingEnabled`). Flag off keeps the TipTap draft + #301 SSE presence
path. The distributed gateway, durable admissions and BYTEA persistence live in
[`12-realtime-collaboration.md`](./12-realtime-collaboration.md); this diagram
shows the editor and recovery contract.

```mermaid
flowchart TB
    page["PageViewPage"]
    cfg["GET /api/collab/config"]
    hook["useCollabProvider<br/>joined lifecycle is immutable<br/>explicit writable_admission<br/>clean Y.Doc after a pre-sync drop<br/>disableBc"]
    ed["Editor<br/>Collaboration + CollaborationCaret<br/>StarterKit undoRedo false"]
    save["Save start<br/>Y.snapshot clocks + delete-set<br/>base64 field ≤ 1,048,576 chars"]
    api["POST /api/pages/:id/collab/commit<br/>expected lifecycle + document state"]
    ack{"Server snapshot includes<br/>captured state?"}
    stay["Keep editor open<br/>late local edits remain dirty"]
    exit["Exit edit mode only if<br/>captured state + metadata still current"]
    fence["Lifecycle / authority / document reset<br/>or connection loss"]
    draft["Mounted inert or offline draft<br/>no automatic replay"]
    recovery["Download draft<br/>or confirmed Open current version"]
    join["Before first sync: one reason message<br/>Retry for rate_limited after the window or an interrupted join<br/>no draft · title and tags read-only · Save blocked"]
    sse["usePresence SSE (issue 301)"]
    stack["PresenceAvatarStack<br/>merge by userId · pencil = collab room"]

    page --> cfg
    cfg -->|flag on and edit mode| hook --> ed
    cfg -->|flag off or read mode| sse
    ed --> save --> api --> ack
    ack -->|captured state changed meanwhile| stay
    ack -->|unchanged| exit
    hook -->|before first sync| join
    hook -->|after first sync| fence --> draft --> recovery
    hook --> stack
    sse --> stack
```

- **Provider mounts only in edit mode.** Read mode keeps the SSE heartbeat.
  `if (!token) return` — never `protocols: [compendiq.collab.v1, '']`.
- **Save is snapshot-bound, not socket-bound.** The request carries the
  lifecycle revision captured at edit start and a canonical bounded Yjs
  Snapshot, including clocks and deletions. A connected socket is not durable
  acknowledgment. The server re-authorizes current actor/page/space access
  under the current lifecycle and active request admission. Its fresh
  correlated cross-process room snapshot must come from an unchanged owner set
  and transport generation and contain the captured client state. If
  title/labels or the Y.Doc change while the request is in flight, the
  acknowledged capture is saved but the editor stays open with the later edits.
- **The ordinary versioned PUT is based on the editing session (#1746).** The
  flag-off Save sends `editBaseVersionRef`, not the live page query: Edit,
  Restore draft and Edit published version take it — and the title — from the
  page on screen, and only the session's own successful PUT replaces it (with
  the version `useUpdatePage` read back and validated). Background refetches
  never move it, and a 409, `confluence_modified` or any other failure keeps
  it, so every later Save of a stale draft is refused again; the conflict
  toast's **Reload** leaves edit mode with the local draft intact and the next
  Edit offers it. A newer version this session did not write — another user,
  another tab, a version restore or an inbound sync — is a conflict.
- **The same session holds an edit base (#2175).** Beside the version, the
  three seed sites capture `pageEditBaseState(page)` and Save sends its
  `editBase`, so an inbound write that kept the version is refused too. The
  base is `unprotected` (the detail has no `editBase`: version fence only),
  `protected`, or `unconfirmed`. Only the session's own successful PUT
  replaces it, with the successor the reply names; a protected PUT whose
  successful response is unreadable or names no valid successor makes the
  session unconfirmed, independent of the label write that follows. An
  unconfirmed session sends no content PUT: Save shows the
  conflict toast, and Reload plus a new session is the only way on.
  `useUpdatePage` marks the optimistic `['pages', id]` entry unconfirmed
  (`editBaseUnconfirmed`) until a detail read replaces it and never writes the
  reply's base into the cache, because a Confluence save stores normalized
  bytes. An unreadable/unusable successful response leaves that cache entry
  unconfirmed too; a rejection or transport failure restores the previous
  entry and keeps the session's version and base (#1746). `DiagramMode`
  reads the same state and saves through `useUpdatePage`.
- **Save sends only the session's own tag delta (#1931).** The three session
  seeding points (Edit, Restore draft, Edit published version) capture a label
  baseline next to `draftLabels`: in React state for the render-time dirty
  checks and mirrored in a ref for the Save closure. Save snapshots the draft
  at submit and sends `addLabels = draft − baseline`, `removeLabels = baseline
  − draft` to `PUT /api/pages/:id/labels`, which the server applies to the tags
  it holds now; no label request is sent when the session changed no tag (both
  the collaborative commit and the ordinary PUT). `isEditorDirty` and
  `titleOrLabelsDiverged` compare against the baseline, never the live
  `page.labels`, so a tag change by another client, an admin rename/delete or a
  sync neither dirties an untouched session nor opens the discard dialog. When a
  successful label write leaves the session open (the collaborative "document
  changed while saving" branch), the baseline becomes the committed labels the
  server returned (it normalizes) and the draft is rebased onto them, keeping
  only the edits made after the submitted snapshot; guarded by
  `editSessionRef`. Committed labels are never derived locally: a successful
  write whose reply carries no valid label set keeps the session open, leaves
  baseline and draft untouched and warns that the tag change could not be
  confirmed. A refused reserved-label write (#283) changes neither. If
  both sides touched the same tag, the later write wins; there is no conflict
  dialog.
- **Save is single-flight per editing session.** `PageViewPage` claims the
  flight synchronously before draw.io draining (the first await), so the Save
  button, editor callback, and `Ctrl`/`Cmd`+`S` cannot overlap either the
  ordinary versioned PUT or the collaborative commit. The pending ref has
  state-backed UI that survives the retained component's discard and
  `/pages/:id` reset: read mode shows `Finishing save…` and cannot start a new
  editing session until the older write settles. Navigation and destructive
  actions retain their existing behavior; the save guard does not become a
  page-wide mutation lock. Success and failure both release the flight for a
  later intentional retry; collaborative acknowledgment remains bound to the
  snapshot captured by the accepted Save, and later local edits still keep the
  editor open.
- **Recovery preserves the tab's document.** Lifecycle, permission and document
  resets disconnect and make the mounted provider/Y.Doc inert rather than
  silently joining or replaying into a new lifecycle. Dirty connected and
  offline drafts guard Cancel, app navigation, Back/Forward and unload.
  `Download draft` exports page ID, title, body, labels and lifecycle as JSON.
  `Open current version` requires explicit confirmation, then refetches and
  discards only after a successful refetch; failure leaves the draft in place.
  These are editor recovery controls, not #277's baseline-management UI.
- **Before the first sync there is no draft (#1895).** Until
  `collabHasSynced`, the editor slot is one `role="status"` region that owns
  the screen. It shows connecting, *could not connect — retrying* (a
  transient close that y-websocket retries), or one sentence for the refusal:
  4401 without a session, each 4403 reason, 4404, or a lifecycle, permission or
  reset control. The read-only banner, `Download draft` and title/tag/icon
  editing wait for the first sync, and Save stays blocked even after
  `writable_admission`; `Ctrl`/`Cmd`+`S` says there is nothing to save yet.
  `Retry` appears for `rate_limited` (inert via `aria-disabled` until
  `COLLAB_UPGRADE_WINDOW_SEC` after the refusal) and for an interrupted join.
  It stays mounted as `Retrying…` until the attempt settles (the first sync or
  any refusal, including a lifecycle, permission or reset one), then hands
  orphaned focus to the editor column, a region named "Page body". `flag_off`
  refetches the config, and lifecycle and reset refusals refetch the page, so
  closing and reopening the editor uses current state. After the first sync
  every 4403 keeps the read-only draft treatment above, and the banner names
  the reason (#1927): `flag_off`, `rate_limited` and `readonly` reach the page
  in `readOnlyReason` and each has its own sentence (`readOnlyDraftMessage`);
  `forbidden`, an unknown and an empty reason stay `permission_loss` with "The
  page or your access changed". A post-sync `flag_off` also refetches the
  collaboration config.
- **Rejoin of a rate-limited draft (#2036, amendment A4).** The hook reports
  `rejoinOffered` only for a post-sync `rate_limited` of a document with a
  pinned epoch (`docEpochPinned`), `canRetry` once one full
  `COLLAB_UPGRADE_WINDOW_SEC` has passed or an attempt ended unconfirmed, and
  `rejoinAttempt` (`idle`, `attempting`, `unconfirmed`). The attempt itself is
  `collab-rejoin-attempt.ts` (no React; the live-gateway tests run it too).
  The read-only banner then shows **Rejoin** beside `Download draft` and
  `Open current version`, with a status line (`rejoinStatusMessage`). Like the
  join `Retry` it is inert through `aria-disabled`, never `disabled`, keeps
  focus and reads `Rejoining…` while the attempt runs. Focus ownership is read
  when the control leaves the document, not when it was pressed; if it held
  focus and nothing else took it, focus goes to the "Page body" region, and a
  surviving control or another page never loses focus to it. The banner and
  both draft controls stay mounted before, during and after an attempt, and
  Save stays blocked. An attempt merges the room's state into the only open
  document, which can remove text typed offline; that is ordinary collaborative
  behaviour, so **Download draft** always writes what the editor shows at that
  moment (body, title, labels, page and lifecycle identity), in every state and
  also after an attempt, and the page keeps no earlier copy. The status after an
  unconfirmed attempt says only that the server could not be confirmed to hold
  the draft and that Rejoin can be pressed again. A 4401 during an attempt
  is refreshed once by the hook (`refreshAccessTokenOnce`, as outside an
  attempt) and the same attempt continues on a new connection, so the banner keeps
  reading `Rejoining…`, but only while the signed-in account is still the
  document's (checked before the request and before its result is used); a second
  4401, a refresh without a session or another account's session ends it in the
  read-only draft with reason `unauthorized` (the generic "The page or your
  access changed" banner), and a refresh that fails or does not settle within
  `REJOIN_REFRESH_WAIT_MS` (30 s) ends it unconfirmed with Rejoin available
  again. The editor becomes writable only
  when the attempt proves the server
  holds the draft (`docs/architecture/12-realtime-collaboration.md`). No other
  reason is offered a rejoin. An unknown collaborative save (#2035) replaces the
  retryable `rate_limited` state, whether it arrives during the cooldown, after
  it or after an unconfirmed attempt (the Save answer may be the only signal: the
  socket is closed and no cue follows): the reason becomes `commit_unknown`, the
  cooldown and Rejoin go and the draft is kept. It never overwrites a terminal
  refusal, and an answer for another document changes nothing.
- **An unknown collaborative save pauses editing (#2035).** The
  `commit_unknown` control (parsed with `CollabCommitUnknownControlSchema`) or
  the `1001 commit_unknown` close sets `readOnlyReason: 'commit_unknown'`
  through the same `preserveReadOnly` path: the `Y.Doc` stays mounted, the
  provider disconnects and never reconnects, and the `permission_loss` the
  server sends afterwards for older bundles changes nothing. After the first
  sync the banner says "A collaborative save of this page did not finish, and
  its result is unknown. Editing is paused until that save is resolved. Your
  open draft remains below and is not reapplied automatically." with
  `Download draft` and `Open current version`; before it, the editor slot
  shows the first two sentences and no draft controls. Save stays blocked.
  The answer to the saver's own Save does the same without the control: a 409
  whose body carries `saveOutcome: 'unknown'` (`CollabCommitConflictSchema`)
  makes `PageViewPage` call `declareCommitUnknown(document)` for the document
  it submitted, so the tab is on the read-only draft even when the control is
  late or lost. `ConfluenceModifiedAlert` is for `not_dispatched` (or no
  field) only, the version check before dispatch, where the session really is
  still open; it is not rendered in the `commit_unknown` state, whichever of
  the 409 and the control arrived first. A Save that answers 200 after the
  document it submitted entered a read-only state (for example
  `commit_unknown` from the room while the request was in flight, #2132) does
  not close that draft. The success toast appears; the banner, `Download
  draft` and `Open current version` stay; a newly opened editor joins
  writable if the user may still edit. `useCollabProvider` exposes the
  document's current reason as `readOnlyReasonOf(document)` for this check,
  read when the answer arrives; it covers every read-only reason of the
  submitted document, not only `commit_unknown`.
- **Carets** use a dedicated palette (`shared/lib/collab-colors.ts`), measured
  ≥3:1 on Graphite and Paper `--surface-card`. Steel and status hues are not a
  caret palette. `@tiptap/extension-collaboration-caret` — not the v2
  `collaboration-cursor` name.
- **Presence** is one stack. Awareness editors (`isEditing` if in the collab
  room) merge with SSE viewers. The admin toggle on Diagnostics → System status
  is muted, not amber.

## Article-editor inline completion (#1417)

`InlineCompletionExtension` is a TipTap/ProseMirror extension mounted by the
shared `Editor`. Its plugin state is the single owner of the active suggestion,
document range, loading state, and request abort controller. Suggestions render
as `Decoration.widget` ghost text (`aria-hidden`) rather than document content,
so a response cannot alter the article until the user accepts it. Accepting is
one undoable transaction; dismissing or receiving stale text changes nothing.

When admin and user on-device flags are on, a dedicated WebGPU worker
(`frontend/src/shared/lib/client-inference/`) may answer a warm ghost-text
request without hitting Fastify. The plugin seam is still
`requestCompletion`. Its eligibility gate must allow a cached, unloaded model
to reach that seam; requiring readiness there deadlocks local-only startup.
Cold requests warm the worker and use the assigned server, if any, meanwhile.
Hidden-tab and idle unload await pipeline disposal so GPU/WASM sessions do not
accumulate across reloads. Inline prompts use the installed tokenizer's chat
template with thinking disabled and the existing bounded output budget.
Hunspell EN/DE lint is a second worker (`shared/lib/spellcheck/`), not GPU.

The worker passes `/api/models/client-assets/<local-id>` as a local model
directory to Transformers, with remote model loading disabled. This avoids
Hub ID validation of Compendiq's `org--name` IDs without changing the
authenticated same-origin asset routes or OPFS cache identities (#1654).

The extension sends roughly 800 tokens before and 200 after the cursor after a
personal debounce. Its persisted default mode either requests and displays one
word (8 output tokens) or a full one-line suggestion (48 output tokens). Tab
accepts the visible completion; in full mode, Option+] on macOS or Ctrl+]
elsewhere accepts one word. Escape dismisses, and Option+\ or
Command+Shift+Space on macOS (Alt+\ elsewhere) requests manually.
Ordinary Tab behavior is preserved when there is no suggestion. Automatic
requests are suppressed during IME composition, inside tables, on coarse
pointers, and outside code blocks when **Code blocks only** is enabled.

```mermaid
sequenceDiagram
    participant U as User
    participant T as TipTap plugin
    participant M as ClientInferenceManager
    participant W as WebGPU worker
    participant API as /api/llm/inline-completion
    U->>T: pause or manual shortcut
    T->>T: clear ghost + abort stale request
    T->>M: bounded editor context
    alt local model ready
        M->>W: templated continuation
        W-->>M: visible one-line text
    else cached but not loaded
        M->>W: warm model from OPFS
    end
    alt no local result and server assigned
        M->>API: bounded editor context
        API-->>M: 204 or short completion
    end
    M-->>T: completion or no suggestion
    T-->>U: widget ghost text + shortcut hint
    alt accept
        U->>T: Tab / word shortcut
        T->>T: insert one undoable transaction
    else dismiss or type
        U->>T: Escape / document change
        T->>T: remove widget + abort
    end
```

Personal controls live at **Settings → Personal → Editor**. The frontend also
checks the authenticated use-case-default endpoint. An unassigned model
disables server requests, but still permits opted-in local-only suggestions.
The settings cache badge reports downloaded bytes, never GPU readiness.

## Composer attachments (#1131 documents, #1154 images)

The AI composer surfaces — `/ai` Ask, Generate and Improve, and the dock's
`DockPanel` — do not each hold their own attachment state. All of them mount one
`useAttachments` (`shared/hooks/`), which owns **both** slots and every way a
file can arrive.

```mermaid
flowchart TB
    subgraph surfaces["The three composers"]
        gen["GenerateMode"]
        imp["ImproveMode"]
        dock["DockPanel"]
    end

    surfaces --> hook["useAttachments<br/>both slots · click/drop/paste routing<br/>shared drop target on nm-composer<br/>20 MB document gate"]

    hook -->|document| ext["useExtractDocument<br/>POST /api/llm/extract-document"]
    hook -->|image| prep["usePrepareImage"]
    prep --> down["downscale-image<br/>→ WebP, longest edge ≤1568"]
    down --> api["POST /api/llm/prepare-image<br/>→ handle (Redis, 15 min)"]

    hook -.renders.-> zones["DocumentUploadZone · ImageAttachZone<br/>presentational — gate nothing"]
```

- **The hook decides, the zones display.** Whether a dropped file is a document
  or an image is answered once, in the only place that sees both halves; the
  zones report the file they were handed. A shared drop target makes this
  structural rather than stylistic — if both zones listened, which one claimed a
  dropped PNG would be emergent rather than designed.
- Passing **`isDragOver`** into `DocumentUploadZone` is the signal that an
  ancestor owns the drop target; the component then binds no drag handlers of its
  own. Omitting it while the hook listens double-fires every drop.
- Every image is re-encoded in the browser before staging, so the server only
  ever receives WebP inside the edge cap. **SVG is refused client-side** and never
  rasterized. See [`11-content-pipeline.md`](./11-content-pipeline.md) for the
  server contract.
- Attaching an image requires `AiContext`'s **`chatVision`** to be exactly
  `true`. It is a tri-state (`true` / `false` / `null`) and must not be collapsed
  to a boolean: `false` is "probed and refused", `null` is "not established" —
  which is usually *not probed yet*, since `getVisionCapability` is a cache read
  that schedules a refresh and returns `null` on the spot — and `VisionBadge`
  (`shared/components/badges/`, also shown on the Settings → AI → AI Models chat assignment)
  renders them as different words. No copy may claim a probe ran.
- The verdict is about the **chat use-case default**, never the model dropdown.
  `/llm/generate` and `/llm/improve` both gate on `resolveUsecase('chat')` and
  ignore the body's `model`, so refusal copy interpolates `AiContext`'s
  **`chatVisionModel`** — and `ImageAttachZone` names the prop `visionModel` to
  keep it apart from `model`. On `/ai` the two differ on screen the moment the
  user changes the dropdown.
- **In the dock, neither attachment reaches Send.** `ask()` posts to `/llm/ask`,
  which accepts no `referenceText` and no `imageHandle` — wiring either in would
  be a 400, not a feature. Only the Improve chip consumes them, so both zones say
  so in their trigger label and on their card (`triggerLabel` / `usageHint`).
  Improve also re-checks `isBusy` **inside** `runChip` rather than only on the
  chip's `disabled`: `DockDiffCard`'s "Re-run Improve" reaches it directly and is
  not disabled while an attachment stages. (#1154 listed a second such caller,
  the seed effect that ran Improve on open; #1176 deleted it — see "Opening the
  assistant runs nothing" under *Article route panels* above.)
- Both `isExtracting` and `isPreparing` are **depth counters**, not booleans. The
  shared drop target accepts a second file mid-flight, and a boolean would clear
  on the first `finally` — re-enabling the trigger and unblocking Send while the
  second attachment was still being prepared (#940). Removing or clearing a slot
  also bumps its request id, so an in-flight result that lands afterwards is
  discarded rather than re-attaching itself to whatever page the user moved to.
- Each zone contributes **one flex row holding its own card and trigger**
  (`composer-row.ts`). `order-*` moves boxes without moving the tab sequence, so
  the reordering convention that predated this is gone from the zones and all
  three hosts; `expectComposerFocusOrder` (`test-utils.ts`) fails on any `order-*`
  inside a composer (WCAG 2.4.3).
- **One trigger where the hook already routes: `ComposerAttachmentPicker`**
  (`shared/components/upload/`), used by `DockPanel` and by `/ai` Ask
  (2026-09-01, owner request; it was the dock's local picker since #1131). Those
  two hosts mount both zones with `showTrigger={false}`, so a zone contributes
  DOM only once it has a card or a drop hint, and the single paperclip hands
  every file to `pickFiles`. The consequence is deliberate: with no per-kind
  trigger there is nothing left to render disabled, so a refused image reports
  the vision reason as a **toast** instead — `imageDisabledReason` is passed to
  the hook rather than to a button. Generate and Improve keep their per-zone
  triggers; their boxes are single-row composers where the zone rows are the
  layout.

## Image retrieval on the frontend (#1115)

Three surfaces, and they answer three different questions.

**On an answer, a matched picture is a SOURCE.** `/llm/ask` emits
`kind: 'image'` entries with `attachmentUrl` and `similarity: null`, appended
after the page and web ones. `SourceCitations` (the cards),
`CitationChips` (the inline chips, which is also what the dock renders) and
`SourceThumbnail` render them; `image-source.ts` holds the shared derivation.
Four rules are load-bearing:

- **The thumbnail is decorative on every surface** — `alt=""` + `aria-hidden`,
  with the accessible name on the control that wraps it. It fetches through
  `useAuthenticatedSrc` because both attachment routes sit behind
  `fastify.authenticate` and a bare `<img src>` 401s, and it renders **nothing**
  while loading or on failure, so the citation degrades to its title-only shape
  rather than a broken-image box.
- **The name has to reach the PICTURE, not only the page.** One page contributes
  up to three of these entries and every other field on them is identical, so a
  decorative thumbnail left three indistinguishable citations — the tree's
  twenty-identical-"Expand"-buttons problem, on the surface whose subject is
  *which* picture matched. `imageSourceFileName` decodes the last segment of
  `attachmentUrl` into the chip's `aria-label` and a truncating span beside the
  card's `Image` label, and answers `null` rather than a placeholder when there
  is no usable segment — the unqualified label is the right name for a page
  contributing one picture.
- **Neutral, per ADR-010.** A source is a category, so the word "Image" is the
  channel; no status hue is borrowed.
- **The byte cost is bounded by the cap, not mitigated.** Chips render on every
  answer, each thumbnail fetches the FULL attachment (ADR-025 adds no
  server-side resize), so the worst case is `MAX_IMAGE_SOURCES` (4) ×
  `MAX_IMAGE_BYTES` **per assistant turn on screen**, held down by both
  attachment routes' `max-age=3600` — and `AiAssistantPage` renders chips for
  every turn in the thread (Action runs append to one thread), so an N-turn
  thread multiplies it by N whether the turns were asked live or reopened.
  This is not a #1361 regression: a five-question live session already pays
  5 × 4 thumbnails today, with `useAuthenticatedSrc` holding one blob per
  chip and no dedupe. **#1361 only makes that state reachable in one
  gesture** — a reopen replays the whole history at once instead of one turn
  at a time — so #1361 bounded it inside `SourceThumbnail` itself rather than
  behind a per-surface flag: the component observes a zero-footprint sentinel
  with `IntersectionObserver` and hands `useAuthenticatedSrc` `null` until that
  sentinel has intersected once, after which the observer disconnects. A
  thumbnail therefore costs a fetch only when it is scrolled into view, and the
  14px chip and the 32px card, live and reopened alike, inherit the gate.
  Nothing with layout renders before intersection, while loading or on failure,
  so the "loading and failure both render nothing" rule above is kept and there
  is no layout shift. "Only the last N turns" was the alternative and was not
  taken: it is a rule about history length that a reader scrolling back
  defeats, while the viewport gate is exact.
  Lower the cap if the single-answer case stops holding.

**In Settings → AI Models, the leg had three admin surfaces**, one per question
an operator asked. *Can it run?* — the **Image embedding** row on **LLM
providers** (`UsecaseAssignmentsSection` + `ImageEmbeddingCapability`: the
assignment, the MRL truncation field, the **Last probe** chip and **Re-check**).
*Is it running?* — the **Image index** card on **Embeddings** (`ImageIndexCard`:
status, counters, last run by skip reason, **Process now**, **Re-scan all**).
*How should it behave?* — the **Image leg** toggle in the **Image retrieval**
group on **Retrieval**. **#1618 stage 2 deleted all three** (ADR-027): the
components are gone and no AI Models sub-tab mentions an image embedding, an
image index, an MRL width or an image leg. What survives in that Retrieval group
are the three settings that were never the leg's — **Images per page**, **Index
external images** and **Images shown to the model** — which bound what the
answer path sends to the chat model and still apply to the derived
`image_analysis` provenance that replaced the leg. The *can it run? / is it
running?* split those surfaces were built on is the one the replacement
inherited, described next: a row count and a last run are the honest answer to
"is it working?", which is why the capability strip on LLM providers **points
at** the Embeddings card rather than claiming an index it cannot see.

**The replacement's first surface arrived with #1615 (ADR-027): the Image
analysis (vision) row** on **LLM providers** (`UsecaseAssignmentsSection` +
`ImageAnalysisCard`).
The row is the ordinary provider select and `ModelPicker` (manual model IDs
accepted; the probe on Save validates them); the card beneath it is gated on the
SAVED assignment, never the draft, for everything that describes the live leg:
the egress sentence ("Page images are sent to *provider*" / "no page image leaves
this host"), the `VisionBadge` tri-state with **Checked …** / **Never checked**
and **Re-check** (`aria-busy`, label swap, focus kept), the `null`-is-not-a-verdict
and text-only-is-a-pause sentences, the retained **Index identity** line
(model · endpoint · short hash · adopted when) with an amber `role="status"`
drift notice when the provider's endpoint moved, the escaped **Why this
verdict?** disclosure, and — its own row below all of that, never inside the
identity line — **Max output tokens** (`NumberRow`, extracted from `RetrievalTab`
into `panels/NumberRow.tsx`, draft-on-keystroke, clamp-on-commit). `LlmTab`
saves the ceiling through `PUT /admin/settings` BEFORE the assignments PUT and
re-sends no assignment for it (it is outside the retained identity and fires no
probe); a 422 from the assignment PUT keeps every other draft and toasts a
headline chosen from `ApiError.reason` (`no_provider` / `no_model` / `text_only`
/ `unconfirmed`) over the server's sentence; a save or re-check that adopted a
new identity toasts the `reanalyzeRows` disclosure in amber, a resume the
ordinary success.

**Its second arrived with #1618 stage 1: the Image analysis card** on
**Embeddings** (`ImageAnalysisProgressCard`), which answers *is it running?*
for the replacement exactly as `ImageIndexCard` did for the legacy leg. Stage 1
landed it BESIDE the legacy card, because while both designs were on `dev` the
legacy leg was still the only image retrieval that served and an upgrading
operator had to read both; **#1618 stage 2 deleted the legacy card and this one
now holds that slot alone**. The Max output tokens row stays on LLM providers
(ADR-027 `:4856-4860`): *can it run?* and *is it running?* are two surfaces, one
job each.

It copies the incumbent's argument rather than its markup. **Three fetch
states, never one** — pending renders em-dashes, and a failed READ says the
status could not be read, states that the assignment and the stored analyses
are untouched, offers a `useNoticeRetry` retry (`aria-disabled` + label swap,
focus rehomed to the state line) and **leaves the three actions live**, because
they are the remedy. `running` is read off the server's worker lock and
deliberately not off a payload a failed refetch left in cache. The counters
keep `analyzed` and **`stale`** apart (analyzed on disk, invalid to every
reader) and report the epic's two look-alike facts on separate lines: a
PARTIALLY analyzed corpus still owes vision calls, while pages
`embedding_dirty` behind valid analyses owe only a text re-embed and cost no
call. `imageAnalysisCoverage()` restates `image-analysis-readiness.ts`'s
vocabulary and first-match order over the corpus, `missing` counted as a gap
rather than a verdict, so the card and the D14 diagnostic never describe one
instance in two languages. Unassigned is rendered as the D7 PAUSE, neutral and
at rest. ADR-010 colour: every count is a measurement and renders neutral; the
four amber exceptions are failed images, unreconciled pages, an identity that
does not match the assignment, and a provider-side stop (one sentence per D13
reason, with its HTTP status). **Re-analyze all** goes through a `ConfirmDialog`
seeded by `reanalyzeAllDisclosure()` — its own sentence, not
`reanalysisDisclosure()`, because an identity change keeps the stored
descriptions and this action destroys them. Polling is the incumbent's 5 s plus
a 20 s post-kick warm-up, since the lease is taken after the POST has answered.

**A text-only chat model is invisible here, on purpose** (ADR-025 D8). Nothing
on an answer, in the sources or in the announcement says a picture was withheld;
the fact is stated exactly once, under **Images shown to the model**, and that
copy points at the chat row where the verdict and its **Re-check** live.

## Relocating an article across the Confluence boundary (#1123)

`RelocateDialog` (`features/pages/`) is the only surface that moves a page
between `source: 'standalone'` and `source: 'confluence'`. Its entry point is a
single control in the article action strip, gated on
`usePermission('pages:relocate')` and **hidden** when denied — CE ships no UI
for granting permissions, so a denied user has no in-product path to earning
one, and the preview endpoint is gated on the same permission.

```mermaid
sequenceDiagram
    participant D as RelocateDialog
    participant Q as useRelocatePreview
    participant API as /api/pages/:id/relocate

    D->>Q: open (no destination)
    Q->>API: GET …/preview
    API-->>Q: counts + generic access prose, empty principal lists
    D->>Q: user picks spaceKey / visibility
    Q->>API: GET …/preview?spaceKey=… | ?visibility=…
    API-->>Q: accessChange naming real principals (capped, `truncated`)
    D->>API: POST …/relocate  (echoes localVersionCount /<br/>confirmDeleteConfluencePage#59; 409 on a stale echo)
```

- The preview is a **dependent query** keyed on the destination, not a manual
  refetch. Only the → Confluence direction sends `spaceKey`: the route
  authorises a caller-supplied space key against the user's role-assigned
  *Confluence* spaces (it feeds a membership enumeration), so a local space key
  would 403 for a non-admin.
- Changing the destination **clears the acknowledgements**, and so does the
  409 "reload preview" recovery — a still-ticked box would otherwise re-confirm
  a roster or a version count the user never saw.
- Backend contract and transactional guarantees:
  [`03-backend-domains.md`](./03-backend-domains.md),
  `backend/src/domains/knowledge/services/page-relocate-service.ts`. Design of
  record: `docs/superpowers/specs/2026-07-29-relocate-dialog-design.md`.

## Getting Started checklist (#1402)

`features/onboarding/OnboardingChecklistCard` is a dismissible, **conditional**
checklist — five steps with the Confluence integration on, three in standalone
mode (#1623) — that `PagesPage` renders as a sibling block between the Library
header and the search toolbar. It is **additive chrome**: it never wraps,
gates or replaces the page tree's loading, failed, failed-with-cache or empty
states, and it renders nothing at all — not a collapsed sliver — once
dismissed.

There is **no `stores/onboarding-store.ts`**. The state is the `['settings']`
TanStack Query cache, read through `shared/hooks/use-onboarding.ts`:

| Step | Source | Where it is recorded |
|---|---|---|
| Connect your Confluence account | computed `hasConfluencePat` (Confluence on only) | — |
| Choose the spaces to sync | computed `selectedSpaces.length > 0` (Confluence on only) | — |
| Ask your first question | stored `firstAiQueryMade` | `AskMode` **and** `dock/use-dock-actions`, in `runStream`'s success-only `onComplete` |
| Learn the keyboard shortcuts | stored `shortcutsModalViewed` | `KeyboardShortcutsModal`, on open |
| Create or edit a page | stored `pageCreatedOrEdited` | `useCreatePage().onSuccess`, `useUpdatePage().onSettled` on the no-error path |

Two of the five are **computed, never persisted** — a stored `patConfigured`
would drift the moment a user disconnected their PAT (phase 1's reasoning, in
`packages/contracts/src/schemas/settings.ts`). The three stored flags are
partial-patched one key at a time and merged server-side.

**The first two rows are conditional (#1623).** When
`settings.confluenceEnabled === false` the hook builds the remaining three only:
the Confluence steps are omitted from the rendered list *entirely* — not greyed
out, not marked complete — because a standalone user has no account to connect
and the toggle's rule is that no surface solicits a URL or a PAT while it is
off. `ONBOARDING_STEP_IDS` still holds all five ids (it types `STEP_COPY`); the
rendered list is a subset of it. Everything counted downstream is therefore
derived from the rendered list, never from a literal five: `allComplete` is
`completedCount === steps.length`, the progress line reads
`{completedCount} of {steps.length} done`, and the celebration says `All done`.
Flipping the toggle completes nothing on its own — a standalone user with no
activity reads `0 of 3 done`. The flag is read as `=== false` and never as
falsy, since a response from a backend that predates the field omits the key and
falsy would read *unknown* as *off*.

There are **two independent `/llm/ask` send paths** and no shared send
function, so both are wired; missing one would leave half of users without
credit for the milestone.

Every one of these writes is **silent** — `useUpdateSettings({ silent })`
skips the "Settings saved" toast, and `{ silentErrors }` additionally
suppresses the failure toast for background auto-marks nobody asked for. Every
pre-existing Settings-panel Save keeps its confirmation.

The auto-mark is also deduped **per session**, not only against the cache:
`/ai` mounts nothing that calls `useSettings()`, so `['settings']` is genuinely
absent there and a cache-only guard let every answered question fire another
`PUT`. A `WeakMap<QueryClient, Set<flag>>` carries the record, and a failed
write releases its entry so the next occurrence still retries.

Neither half of that is session-scoped by accident.

- The QueryClient is **never rebuilt**: `main.tsx` builds one at module scope
  and login is a pure SPA transition, so the record survives a sign-out the way
  the query cache does (#885) and the next user in the tab had their milestones
  skipped while their own flags were still false. `useClearCacheOnLogout` — the
  single choke point every `clearAuth` path already flows through — calls
  `resetOnboardingSessionWrites(queryClient)` beside its cache wipe.
- The release-on-failure runs from the mutation's **hook-level** `onError`
  (`useUpdateSettings({ onWriteError })`), never from `mutate`'s second
  argument: react-query delivers those callbacks through the MutationObserver
  that `useMutation` detaches on unmount, and `useCreatePage().onSuccess` marks
  its milestone while `NewPagePage` navigates away, so the caller is normally
  gone before the write settles.

When every rendered step is true, `useOnboarding({ trackCompletion: true })` — mounted by
the card and nowhere else — writes `completedAt` and `dismissed: true` once and
never again. **The completion line is driven by that server fact, not by an
in-mount transition**: most CTAs navigate away from `/` (three of the five, two
of the standalone three), so the
last milestone normally lands on another route and the overview is re-entered
already-complete. The card congratulates whichever client finds every rendered step done
with `completedAt` still null — and only while the guide is **not** dismissed,
so a flag flipping behind a closed guide records the graduation without
resurfacing the panel. **User Menu → Getting Started Guide** brings the
finished list (not a second congratulation — `completedAt` is set by then) back
at any time by clearing `dismissed`.

The congratulation is an **addition, not a replacement**: it renders above the
checked rows rather than instead of them. `shortcuts` is the one milestone
completable in place, so when it is the last step the graduating render was the
render that discarded the activated CTA below — Radix then restored focus on
dialog close to a detached node and it fell to `<body>`. The `role="status"`
region is mounted empty from the first paint and only its text changes: a live
region inserted together with its content is announced inconsistently at best,
and in the arrive-already-complete flow it was present on first paint, which is
never announced at all.

**Dismiss takes the card on the press**, optimistically, and rolls back (with
the error toast `dismiss()` keeps) if the write fails. Waiting for the PUT and
its refetch left the pressed control with no pending state and no visible effect
for a whole round trip, so a second and third press each fired another write —
and on the celebration it put the fully-checked list back on screen under a user
who had just closed the congratulation for finishing it. The local override is
released once the server reports the dismissal, so a User Menu reopen still
brings the card back.

Two focus rules follow from the card removing its own controls. Dismiss reports
the removal to `PagesPage`, which moves focus to the Library heading
(`tabIndex={-1}`) when the removal really dropped it to `<body>` — the
`RetrievalTab` Retry precedent; a mouse click does not take focus to a button on
every platform, so that guard has its own test rather than only its comment. And
a CTA the user has activated stays rendered for the life of the mount even once
its step completes, because `shortcuts` is the one milestone that completes in
place and its button used to disappear while the modal it opened was still on
screen.

## Enterprise gating

The frontend ships **one image** for both CE and EE. Enterprise UI is gated
at runtime:

```mermaid
sequenceDiagram
    participant UI as React app
    participant EP as EnterpriseProvider
    participant API as Backend /api/admin/license

    UI->>EP: mount
    EP->>API: GET /api/admin/license
    API-->>EP: { edition, tier, valid, features, canUpdate? }
    EP->>EP: isEnterprise = (edition !== 'community' && valid)
    EP-->>UI: context { isEnterprise, features }
    UI->>UI: useEnterprise() hides/shows EE surfaces<br/>(OIDC settings, license form, etc.)
```

See [`10-flow-enterprise-license.md`](./10-flow-enterprise-license.md) for
the backend side.

## Styling

- **TailwindCSS 4** with CSS variables for theming. Two themes ship —
  **Graphite** (dark, `#0F0F10` workspace / `#161617` pane / `#09090A` canvas) and **Paper**
  (light, warm: `#F8F8F7` workspace / `#FFFFFF` pane / `#EBEAE8` canvas) — a neutral flat system
  carrying one Steel accent (`#86AEC8` / `#3F627C`) as the single brand and
  interaction colour, amber reserved for warning/attention, and violet for AI
  ornament (operable things stay Steel). Surfaces are **flat
  colours**: `--surface-backdrop`, `--surface-card` and
  `--surface-card-elevated` are plain values, so a `hover:bg-*` utility
  composes normally — the gradient-as-background-image trap of the previous
  palette is designed out. Paper's panes — document and the attached
  inspector — are pure white; its neutrals sit a hair off neutral toward warm, below
  the perceptual threshold, so do not describe it as a warm palette. Its frame
  (gutter, left navigation column, top app header) is `#EBEAE8`: the darkest step
  and a real grey, deepened twice in v1.1 — once when the workspace and
  context-rail hairlines were removed and the value step became the only thing
  drawing the card, then again when the owner asked for "more gray" (1.202:1 on
  Pane, the same rung `--color-selected` occupies). It is the floor of the range:
  the navigation's 12px secondary labels are `--color-muted-foreground` on it at
  4.51:1, so a deeper frame needs the secondary ink darkened first, and
  `workspace-themes.test.ts` pins that pair. Hover, press and selection are three
  separate tokens rather than one shared fill — with a perceptual floor between
  adjacent states, not just an ordering — and chart colours resolve from tokens
  at render rather than shipping literal hexes. Embedding is body ink rather
  than a hue, prose links are underlined at rest for WCAG G183, and `/login`
  holds the single declared exception to the flat-surface rule through
  `@utility login-halo`, over its OWN ground (`--app-login-ground` +
  `@utility login-backdrop`, `#FAFAF9` in Paper) rather than the workspace frame:
  the halo's measured AA floor was calibrated against a near-white ground and the
  grey frame broke it, so the two surfaces were split (ADR-010 v0.8, v0.9, v1.0,
  v1.1).
  See ADR-010 v0.7 for the roles and the Graphite
  values, v0.8 for Paper's, v1.1 for the unlined shell;
  its structural rules continue v0.6, which superseded
  the neumorphic depth model of v0.4/v0.5 and the v0.3-era glassmorphic
  surfaces before it.
- **The shell draws no frame lines.** The workspace card carries no border —
  inset, radius, the Pane-over-Canvas step and its light resting shadow draw it
  (ADR-010 v1.7) — and no pane's own first row paints Chrome, and the 48px
  chrome band across the top of every pane draws no
  hairline either. That band is now held by HEIGHT alone: the sidebar's chrome
  row, the article context strip and the inspector's tab row all resolve to
  exactly 48px so the panes start their content on one y, and
  `toolbar-rule-alignment.test.ts` fails both when a row loses `h-12` and when
  one reinstates a `border-b`. Segmented controls follow: the track is fill only
  (`bg-muted`, no border, seven call sites) and the selected chip's edge — the
  one line left in the control — is `--color-border-interactive` in both
  `panel-tab-active` and `nm-pill-active`, because a selected segment's STATE has
  to clear 1.4.11. The lines that remain are the ones nothing else
  states: the attached inspector's left hairline (both sides are Pane), card borders
  (a card paints Pane on a Pane), `--color-border-interactive` on anything
  operable **except the one owner exception, `nm-composer`** (quiet hairline by
  explicit decision; focus-within restores a ≥3:1 border plus ring), and the one
  sticky header whose own content scrolls under it
  (`Editor`'s fallback toolbar — `SettingsLayout`'s title strip went with the
  settings title on 2026-11-19) plus the pane
  footers a scrolling list ends against. `app-shell-layout.test.ts` holds a
  1.08:1 floor under the card's value step, since an unlined card fails
  silently (ADR-010 v1.1).
- **The frame, workspace, Chrome, and Pane each have one job.** Canvas paints
  the outer frame, top app header and left navigation, Workspace fills the card,
  Chrome paints internal panel toolbars, and the content pane sits one value step up.
  This is why the document is the brightest thing on screen and navigation recedes.
  Both themes are the same token-driven ladder — there are deliberately **no**
  `[data-theme-type="light"]` shell overrides, and a test fails if one returns.
- **Two border weights, split by role.** `--color-border` is the quiet
  hairline for separators, panes and prose rules;
  `--color-border-interactive` is the visible edge of anything operable and
  is measured ≥3:1 against every surface it lands on (WCAG 1.4.11). With the
  extrusion gone there is no shadow to fall back on, so this border is the
  whole of what survives `forced-colors: active`.
- **Flat surface system** (ADR-010 v0.6): the `nm-*` `@utility`
  classes are kept by name — `nm-card`, `nm-card-elevated`,
  `nm-popover-glass`,
  `nm-card-interactive`, `nm-card-hover`, `nm-toolbar`, `nm-sidebar`,
  `nm-header`, `nm-pill-active`, `nm-button-primary`, `nm-button-destructive`,
  `nm-button-ghost`, `nm-icon-button`, `nm-composer`, `nm-input`, `nm-select`,
  `nm-select-md` — because 107 files reference them and redefining them in
  place reskins every route at once. Each in-flow surface is a flat definition: value step
  plus 1px border, no extrusion, no lift, no press scale. **Exactly one real
  shadow exists** (`--shadow-overlay`, on `nm-card-elevated` and
  `nm-popover-glass`) for content
  that genuinely floats above the page: popovers, dialogs, the command palette.
  Popovers take `nm-popover-glass`: softened border (18% interactive edge),
  12px blur, and elevated-surface fill (90% dark, 82% light so the frosted glass
  effect is visible in bright mode). Theme tests require ≥4.5:1 text contrast
  after compositing over black and white images in both themes.
  `prefers-reduced-transparency` makes the fill opaque and removes blur;
  need `min-w-0` on flex inputs and `shrink-0` on icons so typing scrolls
  within the input rather than shifting and clipping the whole popup.
- **Theme preference follows the OS by default** (`system | dark | light`). The
  preference is persisted; the resolved palette is not, so a stale value cannot
  outrank the live OS reading.
- **Framer Motion** for entrance animations, wrapped in `LazyMotion`;
  all animations respect `prefers-reduced-motion`.
- **Radix UI** primitives for all interactive elements (menus, dialogs,
  tooltips, dropdowns).

## Version History (#1404)

`VersionHistory` (`features/pages/`) opens an enlarged dialog (`w-[96vw] sm:w-[92vw] max-w-5xl max-h-[90vh]`) allowing users to inspect historical page revisions.
- Each row displays **Local** or **Confluence**. Detail cache keys, selection,
  comparison and restore include the source and version number, so two rows at
  the same number stay distinct. Restore sends the current local version as its
  optimistic guard. Text and AI comparison controls name the adjacent
  entry's source and number in their tooltips and accessible names.
- **Rich Document Preview**: Renders formatted HTML using `ArticleViewer` inside a `FeatureErrorBoundary` fallback wrapper, preserving headings, tables, panels, diagrams, and image attachments.
- **View Mode Toggle**: Users can toggle between **Formatted View** (rich TipTap rendering) and **Raw Text View** (monospaced `<pre>` view).
- **Graceful Fallback**: Automatically falls back to plain `bodyText` if `bodyHtml` is absent or fails to parse.
- **Side-by-Side Diff**: `CompareView` / `DiffView` and AI semantic diff render with comfortable reading widths within the expanded modal window.

## Shared Enterprise Backup Controls

```mermaid
flowchart LR
    License["/api/admin/license"] --> Gate{"valid Enterprise<br/>enterprise_backup_dr"}
    BackupTab["Shared CE BackupTab"] --> Gate
    Gate -- entitled --> KmsCard["BackupKmsCard"]
    Gate -- entitled --> LockCard["BackupObjectLockCard"]
    KmsCard --> KmsApi["EE /api/admin/backup/kms<br/>GET / PUT / test / rotate"]
    LockCard --> BackupApi["EE /api/admin/backup<br/>GET / partial PUT"]
```

Both components ship in the unchanged CE frontend image, never an EE overlay
bundle. Community, expired, and unentitled sessions mount neither component and
issue no KMS requests. Shared Zod schemas carry optional `kmsEnabled` and
`objectLock` status extensions: absent KMS readiness is false, while an absent
Object Lock extension renders an unavailable note rather than invented settings.
`hasMasterKey` still names a real local key; KMS-only readiness is separate.
Each enterprise save preserves unrelated S3 drafts, and KMS test/rotation uses
only the last saved configuration.
