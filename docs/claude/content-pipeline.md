# Content Pipeline

Moved verbatim from `CLAUDE.md`. Paths are relative to the repository root.

## Content Pipeline (ADR-003)

Confluence DC 9.2 = XHTML Storage Format only (no ADF). Pipeline:
```
Confluence (XHTML) ⇄ confluenceToHtml/htmlToConfluence ⇄ DB (body_storage XHTML, body_html clean, body_text plain)
DB (HTML) ⇄ htmlToMarkdown/markdownToHtml ⇄ {LLM: Markdown, Editor/TipTap: HTML}
```
Custom `turndown` rules per Confluence macro (code blocks, task lists, panels, mentions, page links, draw.io). See `docs/architecture/11-content-pipeline.md`.

PDF export draws text in fonts vendored under `backend/src/core/services/fonts`
(SIL OFL 1.1, rebuilt by `tools/pdf-fonts/prepare.py`; the backend build copies
them into `dist`): Noto Sans Regular, Bold and Italic, Noto Sans Mono for code,
Noto Sans SC for Chinese and Japanese, and Noto Sans KR for Hangul.
A character its style lacks falls back to Mono (in code: Regular), then SC,
KR, Armenian, Georgian, Symbols and Symbols 2, all in regular weight.
Armenian words, Georgian including Mtavruli capitals, Braille patterns, and
text symbols such as ✔ ✘ ☑ ➜ ❤ print and extract as written. Font selection
uses the NFC text of each rendered block, list item and cell separately. Inline
text within a block can compose; text in separate blocks cannot. Only rendered
image labels count. Each document embeds fresh subsets; a missing required
file fails export.
An ideographic space collapsed in prose or trimmed from the ends of a code
block needs no fallback font. Inside a code line or image label it keeps its
printed width and still needs its font.

Arabic, Hebrew, Indic scripts, Thai and emoji rendering are deferred to
#2033. Unsupported visible code points print one U+FFFD each (in CE analytics
PDFs, `?`). This includes uncovered rare CJK. Previously supported monochrome
symbols such as ⚽ still print; new symbol faces do not claim default emoji
presentation characters. Controls, variation selectors and other invisible
characters print nothing. Text is composed (NFC) first; a tab is four spaces
and, outside code blocks, a newline is a space. Each run is measured in the
font that draws it.

**Intentionally deferred (#2033):** unsupported Arabic, Hebrew, Indic, Thai
and emoji still print U+FFFD in article PDFs and `?` in CE analytics PDFs.
[ADR-028](../ARCHITECTURE-DECISIONS.md#adr-028-complex-text-in-pdf-exports)
selects PDFKit for article bidi and shaping; the writer has not shipped.
Both glyph placement and logical copy/search order must pass before enabling
a script. The analytics renderer stays separate.

**Confluence links live in the href (#1748).** The editor's Link mark keeps no
`data-*` attribute, so `confluenceToHtml` writes an `ac:link` as
`#confluence-page:<title>`, `#confluence-attachment:<filename>` or
`#confluence-anchor:<anchor>`, percent-encoded, then `?` and the link's other
`ac:*` / `ri:*` attributes, and `htmlToConfluence` rebuilds the `ac:link` from
that href alone. Parse and build it only through `core/services/confluence-link.ts`
(the converter, `link-extractor.ts` and the baseline manifest do); keep reading
the pre-#1748 shape, the title or filename as written, as the fallback to the
encoded reading. A link whose body is an image is an `href` on the block image
node (#1954), and for a navigable `ri:url` its class carrier as `linkClass`,
admitted only by `isConfluenceUrlClassCarrierFor`: `body_html` keeps
`<a href><img></a>`, the editor, read mode and the collab schema share one image
schema (its `data-confluence-*` markers included, so a copy out of read mode keeps
the image's resource), and both attributes are checked again at render. The
image still leaves its paragraph, so a link body holding several images, or images
and text, becomes one link per piece; read mode follows an image's link instead of
zooming it. Inline code is `LinkableCode` in all three schemas, a Code mark that
excludes only itself (#1954), so a link whose body is or mixes inline code stays one
link and code takes bold, italic and the other marks (its Yjs key stays `code`; a mark
excluding nothing would be stored under a hashed key). Its Markdown is
`` [`code`](href) `` / `` [run `code` now](href) ``. Code inside a link that holds a
backtick cannot be a code span in a link label (marked 15), so `htmlToMarkdown` with
`linkedCodeAsText` writes it as link text with every ASCII punctuation character
backslash-escaped, each white-space boundary written once. Only callers whose Markdown
never reaches an AI Improve prompt opt in: quality score, auto-tagging, version-compare
summaries, diagram context. Everything an Improve prompt holds (the page itself with
layout tokens, its sub-pages and extracted documents without options) is unchanged by
#1954 (D24): the parent's Markdown, a sub-page's Markdown, the assembled prompt and the
applied HTML of an Accept are exactly slice A's, pinned against captures at `42e07553`
(`__fixtures__/improve-parity-1954-a.ts`). Improve keeps slice A's limits for linked
code: the chain can lose such a link (a code span holding a backtick inside a link
label comes back as literal Markdown in a paragraph), and a media-placeholder spelling
that matches a real media entry of the page is replaced by `restoreMedia`, as in any
text (#723; recorded limit). A line break inside a link survives a
collaborative save (#1954): Yjs keeps marks on text only, so `yDocToHtml` gives a
run of unmarked line breaks between two text pieces with the same Link mark (every
attribute equal once the schema default fills a missing one; an explicit null is not
the default) that mark again, and write-back writes one `ac:link`; links with a
different href, class, title, target or rel are never joined. Limits: a break at the start or
end of a link body leaves the link, and two separate links to the same target
around a break cannot be told apart after a collaborative session and become one
(the converter and an ordinary editor Save keep them apart). Deferred, unchanged
by #1748: on a collaborative save a mention, status or emoticon inside a link
still splits it. Pinned by `content-converter.links.test.ts` and
`content-converter.link-bodies.test.ts`.

**Five more link kinds, and one rule for `ri:url` (#1955).** `ri:space`,
`ri:blog-post`, `ri:shortcut`, `ri:content-entity` and `ri:url` links are
carried like the #1748 kinds (`#confluence-space:<key>`,
`#confluence-blog-post:<title>`, `#confluence-shortcut:<key>`,
`#confluence-content-entity:<id>`, `#confluence-url:<value>`; `body=plain|rich`
whenever the link has a body; without one the text is the value with white
space collapsed, or `(empty link)`). The grammar is pure and lives in
`@compendiq/contracts` (`confluence-link-grammar.ts`), re-exported by
`confluence-link.ts`; never parse or build a carrier anywhere else. A `ri:url`
whose value is a lowercase `http:`, `https:` or `mailto:` URL with no white
space, control or format character (`isNavigableConfluenceUrl`) is a real link:
the value is the `href` and the carrier is the `class`, accepted only when it
carries exactly that href (`isConfluenceUrlClassCarrierFor`). Any other value
(`javascript:`, `data:`, relative, `HTTPS:`, empty) is an inert
`#confluence-url:` fragment and is never an href anywhere. On write-back a
navigable `ri:url` is always written; any other `ri:url` is written only where
the origin (the page's stored storage: `previousStorage`, or `linkOrigin`
where a writer keeps `previousStorage` for task ids alone) holds that very
link, same target with the same body or in the same place, and nothing else
stored could be its source (`confluence-url-origin.ts`). Every stored link and
`<a href>` with the same body competes, whatever the label: body_html cannot
tell a link's carrier from a stored anchor with the same href. A link of any
kind without a body competes with the text the forward pass shows for it (its
title, key, anchor or value, white space collapsed as the editor shows it);
one whose shown text is not known (a mention, or a title or own body with
U+2329, U+232A or a C1 control, which the editor may show as another
character) matches no body, is never the same body as another, and when it is
missing from what is written no moved or relabelled link that could be it is
kept. A link that is
not approved becomes what it shows: the nodes of a rich body, the XML text of
a plain body, or the display text of a body-less link. That is judged on the
storage string about to be sent, read as XML by `confluence-storage-reader.ts`
(saxes, never JSDOM, which reads storage as HTML; a tag's start and each
attribute are charged as the parser reads them). `ConfluenceStorageRefusedError`
(422, nothing sent, nothing changed) is thrown instead of a silent loss: the
string may hold a `url` element and cannot be read, the links cannot be judged
within the work limit (written or stored side), or an unapproved link cannot be
taken away without loss (it is no element of the document, it is not the exact
`ac:link` shape and shows something outside a body, or the text shown differs
after the repair). No cap of the judgement drops a link: a body of any length
is evidence. Every writer of a synced page derives the storage once, before it
reserves its intent, and authorizes the page before it plans files or derives
anything; create and relocation have no origin, so they write no unsafe
`ri:url`. The forward pass reads the start tags of a link of the five kinds and
of its resource as XML does (`keepXmlLinkValues`: the storage reader finds the
tags; `&lang;`/`&rang;`, C1 numeric references and literal TAB/LF/CR are spelled
so HTML reads XML's value); text and the #1748 kinds keep the HTML values, as
before #1955. Where the reading of a stored link of the five kinds still differs
(folded attribute names, a panel re-parsing its body so CR becomes LF; a
literal `/>` in a quoted value only without #2147's `empty-elements`), a write that would publish it with another target
than the stored XML one is refused before any effect (422 `changed-link-target`,
owner decisions D19/D21, coordinator decision D20). The verdict is the real
forward pass's: the writer runs it over the stored storage with the tags the
reader found in the stored string itself (before CDATA becomes text) marked,
marks each `<a>` it emits with whether it keeps that link's XML target, and
judges only the marked `<a>` left in the completed result; a carrier no
surviving occurrence has (new link, macro parameter dropped later) passes, one
carried both faithfully and not is refused as `ambiguous` (logged detail).
Links of stored storage the reader stopped at a limit (`isStorageLimitStop`;
the unread rest is not certified) are refused with the limit as reason; known
malformed storage is not checked. A stored rival of unknown text is released
only when it alone stood in its place and the one thing written there points
to its target.
`restoreMedia` replaces a token only where it stands as content
(`locateMediaTokens`, parse5): never in an attribute, a comment or raw text,
never under an element the tree builder moved (out of a table, or misnested
formatting), and never where a reparse would drop or move what is spliced in
(a `select`, SVG or MathML, an element holding a start tag the tree builder
ignored, also inside text joined across it). The change is the
storage-derivation feature `link-kinds`. Owner decision D21 (fallback) narrows
what may grant, without proving every unproven non-web occurrence becomes text:
a stored link the forward pass did not deliver to the editor as a link (one
only a discarded macro parameter held) is a competitor only and matches no
written link, ordinary or dormant; a stored link that is itself dormant (in a
template, a style, …) keeps its own round trip; an ordinary anchor in any
letter case competes but never grants. Limits,
all declining: a link the editor splits keeps at most one piece as an unsafe
(not navigable) `ri:url` link; a link both moved and relabelled, one of several
identical links, and a link left when a stored thing with its body and another
target went missing become text; on a page that also stores something else
showing the same text as a link (an `<a>` in any letter case, a page link with
that title), once one of the two is deleted the link is kept only where it
still stands in its own stored place, unchanged around it, and becomes text if
it moved; a row
synced before #1955 holds these links as text until it is re-synced. That
Confluence rejects storage that is not well-formed XML is an assumption, not
tested against a server.

`body_text` is derived from `htmlToText` output on every write path (sync, saves, collab,
imports, drafts, version text; Notion imports join parts with blank lines, restores copy
stored text), so `htmlToText` must equal what the page shows: the HTML parser decodes
entities once and nothing decodes again (#1735). Rows written before #1735 are repaired
by the hourly `body_text` backfill job (`core/services/body-text-backfill.ts`, #1965): it
rewrites `pages.body_text`, `pages.draft_body_text` and `page_versions.body_text` only where
the stored text is exactly the frozen pre-#1940 derivation of the copy's own HTML
(`he.decode(textContent)`, kept verbatim in `body-text-backfill-parser.ts`; never "fix" it)
and differs from `htmlToText`. A page and its history are repaired together in one
transaction or not at all: if any copy the job will not rewrite (baseline-linked or
text-only snapshot, a frozen page's columns, a diverged/current/no-`&` copy) holds the same
stored text as a copy it would correct, or the repair would move the page's snapshot
identity onto an occupied key, the whole page is left as it is and counted. Notion, folder,
diverged and already-current rows, oversized (> 32 MiB) or unparseable columns,
`page_baselines`, `page_relocation_preparations` and `pending_sync_versions` are never
written. Parsing runs in a child process whose own command line sets its 256 MiB heap and
whose environment is `NODE_ENV` only (#2117), so the backend's V8 flags never reach it; a
column above 4 MiB is streamed to it inside one `REPEATABLE READ READ ONLY` transaction,
corrected texts are taken only after the D12 limits admitted their announced sizes, a parser
request is published whole or not at all, and history texts are bound as plain parameters
(never an array). A pass is claimed only with 224 MiB of free V8 heap in the backend
(`parent_heap_limit`). Administrators can read what the job is and what it left
unrepaired (#2115, migration 168): a whole-page outcome row is written or removed only in
the fenced transaction that records the decision; every state write of the job also
updates the one list-coverage row, so a state write by a backend that does not maintain
the list shows as `unknown`; and a failed attempt records itself afterwards in its own
transaction (the ten latest by the failing process's own clock), which only the status
read reads and which never decides anything. Neither admin read returns page text.
Keep lost-contact evidence separate from failure records and lease authority
(migration 170): open with claim, close only the same attempt on normal fenced
release or in the failure-record transaction. Never close on a failing release.
`done` means no transient owners, not an empty outcome list. Keep the 200-copy
and 64 MiB limits fixed; retain over-limit rows and counts, clear only pending
`tooLarge` on completion and recheck daily. Never rewrite linked snapshots
or bypass a freeze. `POST /api/admin/body-text-backfill/pass` starts one invocation with the
explicit-restart option in the receiving backend (nothing is enqueued) and answers what
became of that request's own claim (`started`, `pass_not_started` with a reason,
`pass_unknown`), never who holds the lease.
Design and limits: `docs/architecture/11-content-pipeline.md`.

PDF tables split tall rows at wrapped-line boundaries across pages, retaining
column positions and borders. A fitting first header row repeats on continuation
pages only when it leaves room for at least one body line; an oversized header
itself continues without repetition. Cells sit on a span-aware grid as wide as
its widest row: thead, tbody, then tfoot rows, each row's own cells covering
their `colspan` (missing, 0 or non-numeric count as 1). `rowspan` is ignored:
cells of the rows below shift left. A spanning cell wraps at the combined width
of its columns within each band, with no border inside it. Grids wider than 14
columns print in bands of at most 14 equal columns (at least 35.38 pt, two
glyphs wide), one below the other. A later band holds only the rows with a
cell starting in it (a crossing cell repeats there), plus the first row's
share if that row starts with `th`. Its carried cell wraps once at the
clipped band width; if it leaves no room for a body line on a fresh page,
its piece stays blank there and in subsequent bands. Later `th`-first rows
follow ordinary band rules. A `colspan` of 1000 can touch up to 73 bands
when offset from the band edge. Bands with no cell starts are skipped,
except the first, which preserves empty rows as bordered boxes.

Article PDFs print a table's own `<caption>` once, above its first band, in
regular body text at the full content width. Keep the caption with the first
row when they fit a fresh page; otherwise keep its last line with at least
the first row fragment. A caption needs no rows to print. An editor caption
outside the table remains ordinary body content. In captions and cells,
HTML block boundaries (including form legends and legacy `<center>`), `<br>`
and nested table cells and rows separate words with a space. Inline marks
preserve the word; author CSS does not determine these boundaries. Nested
tables contribute text, not another grid (#1969).

PDF code blocks wrap at the code box's inner width (475.28 pt, 83 Noto Sans Mono
cells): the rest of a long line continues flush left on the next row, unmarked,
and each row is placed and paginated like a source line. Tabs expand to four
spaces before measuring; blank lines keep their row. Text is measured as drawn
(pdf-lib applies no kerning), and a word wider than its line (URL, hash)
breaks between characters in body text and table cells.
Font selection follows that layout: an ideographic space collapsed in prose
or trimmed from the ends of a code block needs no fallback font. Inside a
code line or image label it keeps its printed width and still needs its font.

**Article PDF export limit (#1962).** One request may print at most **1,000
code rows**, including internal blank lines and wrapped continuations. Empty
or whitespace-only code blocks print no rows. The limit is shared across the
articles the reader can access in a batch. Exceed it and the whole request
returns HTTP 413 with no download: shorten the code or export fewer articles.
This is not an HTML byte limit, a limit on other content, or a concurrency cap.

The renderer reserves source rows after parsing and before font selection,
then charges continuations as it wraps. The fixed limit leaves headroom for
rows with alternating font faces: at 1,000 such rows, a two-article merge and
save peaked at about 337 MiB RSS in a 1 GiB container with a 560 MiB V8 heap limit.
The originating measurement was about 1.9 GB for 500,000 short ASCII rows.
Rendering stays in-process; a worker alone would not bound the work.

Draw.io XML-only attachments remain editable `.drawio` sources, not fake
`.png` files. Publish a preview only after validating PNG chunks, checksums
and raster stream; otherwise the wrapper names the unavailable preview and
retains its source URL. Missing previews and sources are rechecked even on
unchanged pages, without counting an intentionally absent preview as a
permanent download failure. Both TipTap schemas must round-trip that URL and
the `drawio-preview-unavailable` marker so a later preview save removes the
obsolete message. Read and edit mode share `loadDrawioSource`: try XML without
stale cache, then an actual decoded PNG containing editable draw.io metadata.
Validate every XML page, preserving the complete multi-page file and valid empty
graphs. Support the packaged editor's URI/double-URI tEXt and legacy raw-deflate
zTXt formats, with bounded expansion. HTTP 200, MIME type, and filename are not
proof of editable content. Never substitute an empty diagram on load failure.
An attachment-candidate fallback is not an authentication retry: one logical
load may invoke the shared refresh helper only once. Propagate refresh
unavailability immediately, keeping auth state and the helper's marked-busy
retry policy; never replay an uncertain rotation through the PNG candidate.
Synthetic refresh-success fixtures must satisfy the shared `AuthResponseSchema`,
including UUID user IDs. Assert request sequences and preserved session state,
not incidental error-message wording.
A missing local source is unknown upstream availability, not proof of absence:
retain the converted source locator on page-only publication (including PUT,
bulk sync and recovery). The existing authorized attachment GET resolves it
on demand; only validated local raster bytes may become a preview.
Lazy `.drawio` reads also resolve `.xml` and extensionless upstream titles.
All sync and lazy paths classify bytes, including names ending in `.xml` or
`.drawio`: actual PNG becomes a preview, actual XML becomes source, and other
payloads are not cached. A preferred source title containing PNG or unrelated
bytes must not shadow another valid XML source: continue through the supported
source candidates, retaining any validated PNG separately. A Confluence-to-local move
must refuse before any cutover or upstream deletion if a referenced draw.io
source is not preserved as XML in its prepared attachments. Open/save the
diagram first, then retry the move; never rewrite an unpreserved source.
Extensionless previews are classified even beside an existing XML source;
classification receipts suppress repeated downloads of unchanged bare sources.
A version-jump sync removes a diagram's cached `<name>.png`, `<name>.drawio`
and `<name>.drawio.png` together when the incoming body references it, keeps
all three when only local content (body, draft, history) does — by source
locator, or by the `data-diagram-name` wrapper alone in HTML written before
2026-10-28 — and never removes dot-file receipts.
Attachment saves and their recovery publish newly valid previews into existing
HTML under the same writer fence, never by reconverting stale storage. Update
plain text and invalidate persisted collaborative bytes with that presentation.
Incremental sync also reconciles stale presentation when both files exist,
through the existing conflict policy rather than an unconditional body write.
Read mode uses the draw.io schema renderer, not the editor-only React node view,
so the admitted Edit Diagram callback remains reachable for source-only nodes.
Remove its overlay when that callback is withdrawn (including a live freeze).

**Emoticons round-trip (#1750).** `confluenceToHtml` turns each `ac:emoticon` into an
empty `<span class="confluence-emoticon" data-emoticon-attrs="{…}" data-emoticon-label="✅"
role="img" aria-label="tick">`: the JSON object holds every attribute in source order
(`ac:name`, `ac:emoji-*`, any other; `<`/`>` written `\u003c`/`\u003e`); the label (an
emoji, or Confluence's text form `:shortname:`/`(name)`) is drawn by
`.confluence-emoticon::before`, so the span adds no text to `body_text`, embeddings,
Markdown or #1751's task matching. `htmlToConfluence` writes exactly the carried
attributes back, self-closed (`<ac:emoticon ac:name="tick" />`; `<`, `>`, tab, LF and CR in a
value as character references). `confluenceEmoticon`
(inline atom: `emoticonAttrs`, `label`, `name`) is in both TipTap schemas, rendered
by `renderHTML` alone (no node view), never a tab stop. `span.confluence-emoticon` is in `MEDIA_SELECTOR`: AI Improve freezes it
as one inline token, never a div, so a task holding one stays a task (#1752). A
page synced before #1750 shows emoticons only after its body is re-derived.

A pasted image is uploaded once. `planLocalImagesForConfluence` uploads every
`img[src^="/api/attachments/"]` outside a `.confluence-drawio` wrapper that has
neither `data-confluence-filename` nor `data-confluence-image-source`, and gives
it both (`attachment`): the shape `confluenceToHtml` writes for a synced
attachment and `htmlToConfluence` turns into `ri:attachment`. It skips every
`img` with a `.confluence-drawio` ancestor before any marker check or file read:
`htmlToConfluence` replaces that wrapper with the draw.io macro and drops the
preview, so such an `img` is never planned, marked or uploaded (it would
overwrite the plugin's own `<diagramName>.png`), and a missing cached preview
file cannot refuse a Save (#1935). A collaborative Confluence Save copies those markers into
the room's live and persisted Yjs document after its intent settles (#1764);
otherwise the room's next 2 s persist drops them and every later Save uploads
the image again.

**A Confluence task keeps its id (#1751).** `ac:task-id` (canonical, at most
2^63 − 1) rides in `data-task-id`, declared as `taskId` on `taskItem` in both
TipTap schemas (`ConfluenceTaskItem`, registered by the editor and by read mode,
whose copy is serialized with its schema; `keepOnSplit: false`). Every
write-back over an existing page passes the stored `body_storage`: a task keeps
the id it carries (of two carriers of one id, the one with the stored task's
text), a task without one takes the id of a stored task with exactly its text,
and any other task gets the next free number above every id in the page and its
storage (deterministic: publishing a version restore re-derives the digest).
Only on a page synced before #1751 (`legacyTasks`: its stored `body_html` holds
tasks and none carries an id; for a collaborative Save, the room's
`compendiq.meta` Y.Map lacks `confluenceTaskIds`) do the tasks left pair with
the stored tasks left in order when they are as many. Draft publish stores the
ids it wrote in the live body; like the image markers above, a collaborative
Save sets them on the room's task items after its intent settles, in the
transaction that also sets `confluenceTaskIds`. The task body is TaskItem's
content `div`, never its checkbox `<label>`. AI Improve carries no ids (turndown
writes `- [ ]`) and never pairs: only tasks with unchanged text get theirs back
on apply.

**A subtask nests inside its parent task (#1957).** An `ac:task-list` inside an
`ac:task-body` becomes a `ul[data-type="taskList"]` inside the parent's `li`,
once, with every `data-task-id` and status at its depth, and `htmlToConfluence`
writes it back byte for byte. `convertTaskLists` indexes the page in one
preorder pass and gives each task its `li` once in its final list, each body
node and `li` moving once (no re-parse, no clone beside the parent; a move is
one DOM call, not constant time, since JSDOM walks the moved node's
ancestors). A task list that is not in a task body (placed directly in a list,
in a wrapper, or in a task but outside its body) is not Confluence's nesting
and stays flat in source order, exactly as before. Nesting applies only within
`MAX_TASK_LIST_NESTING` (32) levels, decided once per document before anything
is restructured, by one walk of the tree the pass already parses
(`taskListNesting`). The count is syntactic: every task list present in the
input — editor `ul[data-type="taskList"]` and raw `ac:task-list` alike, empty
ones included — by element ancestry, whatever task owns it, whichever body a
task's content is read from, and whether or not an enclosing macro later
keeps, flattens or drops it (comments and CDATA are text); write-back skips
only the generated figure and table indexes it removes. `indexTaskLists` only
places tasks. Write-back's decision (`writeBackProfile`) is shared by
`assignTaskIds` and by the #1955 stored-link witness (D19), so every writer
derives with the same profile and a page past the limit is judged against the
links the pre-#1957 projection of its stored storage shows. It may
overcount the output, never
undercount it, and an overcounted page takes the pre-#1957 path (the bytes and
ids of `bff6d4ec`); a task in a removed index can still get different ids from
the two-step writers, as before #1957. A page
nested deeper converts exactly as before #1957 on both passes — the pre-#1957
forward loop and write-back's pre-#1957 read of the stored tasks — so nothing is
refused, but such a page keeps the duplicated pre-#1957 shape: the defect is
not fixed for it. The bound is the reverse pass, which re-serialises once per
level (about 0.2 s at 32 levels, 1.5 s at 64, 5–10 s at 100 with a macro in
every task); both schemas stay fast far beyond. Known limit, inherited and
unchanged: the JSDOM parse every conversion already starts with costs more
than linear time in the nesting depth (its per-insert ancestor walk), and the
decision is taken on that parsed tree, not before it.
Both TipTap schemas parse a task item's content from TipTap's
`label` + `div` only when the `li` has exactly that shape (write-back's
`taskItemContent` rule; the `task-item-content` blocks of `collab-schema.ts`
and `article-extensions.ts` are identical, pinned by
`collab-schema-parity.test.ts`), else from the `li` itself: TaskItem's stock
rule took the first `div` at any depth, so a block macro in a task (or in a
subtask) became the whole task. A body that opens with a block gets the empty
first paragraph TaskItem requires. Pages synced before #1957 keep their
duplicated `body_html` until the next sync re-derives it (no migration); a save
before then writes that shape back, and storage an earlier save already
polluted keeps its duplicate task. The restore derivation registers
`nested-tasks`: without it `storedTasks` converts with the pre-#1957 loop,
verbatim. AI Improve still flattens nested tasks (pre-existing; only unchanged
tasks keep their ids).

**What write-back derives from a stored `body_html` is versioned by named
features (#1953).** A version restore records only a digest of the storage it
derived and derives it again when it publishes, possibly in a recovery on a
later release (`deriveVersionRestoreStorage`, `page-put-intent-reconciler.ts`).
A change to what `htmlToConfluence` writes for HTML that already exists, in the
reverse pass or in the forward conversion write-back runs on `previousStorage`
(`storedTasks`), therefore appends a name to `STORAGE_DERIVATION_FEATURES`
(`storage-derivation.ts`) and gates exactly its step with
`derivationHas(features, '<name>')`. The restore intent records the names in
force (`derivationFeatures`, no key while none is), recovery derives with that
record only, and an intent without it gets the empty set, which must keep
writing the bytes of `__fixtures__/storage-derivation-base-corpus.ts`
(`storage-derivation.corpus.test.ts`; `describeRestoreDerivationFeature` in
`__fixtures__/test-restore-derivation-contract.ts` is the test a registering
change runs). Recovery refuses a recorded name it does not register before it
takes ownership of the intent (`registerPageWriteIntentPreflight`), so a
runtime that registers it still finds the fenced owner.
Every other writer passes no set and derives with all features. The digest
proves the derived storage and the effective title, not the historical row: the
route compares the row's id, title and HTML before the provider PUT.

**Serialised HTML is read only through `core/services/html-serialization.ts`
(#2221).** parse5 8.1 (entities 9) writes `<` and `>` in an attribute value as
`&lt;` / `&gt;`; 8.0 wrote them literally, and every string this backend has
stored, hashed, compared or sent holds the 8.0 form. `innerHtmlOf` and
`outerHtmlOf` give exactly those bytes back, whatever the parser version, so
the parser update needed no feature name and rewrites no page for its
serialisation. Never read `innerHTML` / `outerHTML`, a DOMPurify string or
parse5's own serialiser elsewhere in `backend/src`: lint refuses the common
forms (`no-restricted-syntax`, a guard and not a proof) and
`html-serialization-boundaries.test.ts` pins the bytes at each boundary whose
output depends on them; lint guards the rest. The escaping the helper removes
is what the HTML Standard itself prescribes on serialisation (since 2025-05-20,
whatwg/html#6362) as a measure against mutation XSS, so the output, that of
`sanitizeHtml` and `sanitizeNotionHtml` included, is as safe as on parse5 8.0.1
and not safer.
Assignments to `innerHTML` stay. Dropping the helper, or letting it return the
escaped form, changes what write-back derives and needs a feature like any
other change. Two defects of the old form are kept on purpose: `alt="A > B"`
on an image reaches Confluence as `alt="A  /> B"`, and a literal `<` in an
ordinary attribute gives storage that is not well-formed.

**Exception to the feature rule: the parser itself (#2221).** For some inputs
parse5 8.1 builds another tree than 8.0, so write-back can derive other bytes
from the same stored HTML, and no feature name is registered for that: a name
could not select the old tree without shipping the parser of
GHSA-wp8c-jm64-5g84. It is a class of inputs, not a closed list. Known
examples:

- a carriage-return reference (`&#13;`) between table tags or before the first
  element;
- four or more identical formatting elements (`b`, `i`, `em`, `strong`,
  `code`, `u`, `s`, `font`, …) nested inside an element of the same name with
  other attributes. This is well-nested HTML, and the 8.0 backend could store
  such a string itself;
- SVG `template` content, also well-nested, and some malformed SVG or MathML.

For three kinds of input the tree is the same but the source positions differ:
attributes written without a space between them (`a="1"b="2"`), text before an
unfinished tag at the end of the input, and a non-BMP character after `<pre>`
and CR LF. The carrier matcher reads positions, with the same outcome. The
media-token placement of AI Improve (`locateMediaTokens`) reads them too: a
token in text before an unfinished tag at the end was left without a
placement, so its medium was appended, and is now placed where it stands;
nothing stored and no pending write depends on that.

Of generated documents that 8.0 had serialised, 0 of 300,000 parsed
differently in one run and 11 of 200,000 in a run that favoured repeated
formatting tags; how often stored pages do is unknown. The effect is a refusal
or one rewrite, never a wrong replay: a recovery that derives or converts such
a page compares the result with recorded evidence and answers 409
(`intent_restore_target_changed` for a restore,
`intent_terminal_evidence_mismatch` for a relocation,
`intent_local_identity_changed` for a creation), and the next sync may rewrite
such a page once. Operators settle pending page writes before the upgrade
(`docs/ADMIN-GUIDE.md`). `IMPROVE_CONVERTER_VERSION` was not changed either,
although its comment asks for that whenever what the Accept takes changes: a
cache hit is served only after `canAcceptImproveOutput` accepts it with the
current converter. The exception covers this parser update only. A later one
needs its own comparison and decision.

**A restore pins its inputs, and two names say so (#2146, migration 167).**
`pinned-inputs` and `restore-carriers` gate no step of `htmlToConfluence`; they
say where a replay takes its inputs from. Every new Confluence-mode restore
records `pinned-inputs` and inserts one `page_restore_recovery_inputs` row
(`previous_storage`, `legacy_tasks`) in the transaction that reserves the
intent; a failed insert rolls both back (503, no dispatch) and the
process-local reservation is released only because no COMMIT was sent
(`releaseRolledBackPageWriteIntent`), never after a COMMIT that failed.
`publishConfluencePagePut` then derives from the snapshot row and the pin
(`deriveRestoreStorageFromInputs`), whatever the live row holds; shared
admission still refuses a changed local revision. An intent that records
neither name takes the path it always took, from the live row, and reads no
pin. `restore-carriers` is recorded, and the evidence columns filled, only
when recovery changed the HTML; without `pinned-inputs` it is
`intent_recovery_metadata_invalid`. Replay with a missing pin: an as-saved
intent is published only if the live row still derives the exact reserved
bytes, otherwise 409 `intent_restore_evidence_unavailable`; a recovered one
is refused with that reason before any provider read. Settlement removes the
pin (trigger on `page_write_intents.status`). **Because inputs are pinned, not
bytes, the carrier matcher (`confluence-carrier-reconcile.ts`) and the
forward conversion it runs are replay-critical for an intent that records
`restore-carriers`: a change to what either produces from the same inputs
must be a new storage-derivation feature**, gated on the recorded set that
`reconcileRestoreCarriers` passes on.

**Self-closing tags are expanded as HTML lexes them (#2147, feature
`empty-elements`).** Every forward pass rewrites each non-void self-closing
tag `<x …/>` as `<x …></x>` (`expandEmptyElements`, one linear pass following
the HTML tokenizer) so the HTML parser reads the empty element the storage
reader reads: a quoted value may hold `/>`, and a self-closing toc, `<p/>` or
any other name no longer swallows its siblings. Comments, `<?…>`/`<!…>`, end
tags and raw-text/RCDATA content are copied as they are, including script data's
escaped/double-escaped transitions (a double-escaped `</script>` does not close
the element); `plaintext` is never expanded (the scan stops there). Tree equality
is claimed only for the grammar of `docs/architecture/11-content-pipeline.md` (no svg/math/plaintext, HTML
names only where their content model allows them); elsewhere it is best effort
and the reading comparisons decide. A restore recorded without the feature
uses `legacyExpandLinear`, the old seven-name expansion made linear with
identical bytes (the old expression was cubic on white space after a name).
With the feature and a stored storage (`previousStorage`/`linkOrigin`), every
outgoing link of all eight kinds is checked against the stored page's two
readings, per stored `ac:link` occurrence (design r3): only when some pass's
two expansions of its own input differ is every `ac:link` the reader reads
marked and the storage read again with the legacy expansion; a legacy carrier
of an occurrence is unsafe unless today's reading of that occurrence emits
exactly it, and one tied to no occurrence (a link HTML reads inside a
processing instruction, storage the reader cannot read or stopped at a limit)
is unsafe too. An outgoing unsafe carrier is refused with `changed-link-target`
(logged `ambiguous` when today's reading also emits it). So `body_html` a
pre-#2147 reading cut is refused until the page is re-synced; a value unsafe
for one occurrence and faithful for another stays refused (edit the link in
Confluence). D19 is unchanged and independent of this check. Page relocation
and version restore also set `refuseUnverifiedLinkTargets`: a page, attachment
or anchor link whose primary target holds its own element's closing tag
(`></ri:page>`, `></ri:attachment>`, `></ac:link>`) is refused
(`unverified-link-target`) unless today's reading of the live storage emits
that link; a genuine target spelled so is refused too (conservative). Create
and Enterprise AI review do not set it. Not healed: blocks a pre-fix reading
already swallowed from `body_html` (after a self-closing toc, say) are still
missing there, and a save before the next sync deletes them upstream.

**Carrier recovery matcher (#1953).** A page synced
before #1748/#1749/#1750 has a `body_html` without link targets, macro
parameters and emoticons while its `body_storage` holds them.
`reconcileConfluenceCarriers(storedBodyHtml, storedBodyStorage, targetHtml,
{ marker, … })` (`confluence-carrier-reconcile.ts`) attaches a carrier of the
five kinds of `CARRIER_KINDS` (code, status and toc parameters; page,
attachment and anchor links; emoticons) to the HTML a writer means to write
only under a three-way proof, and returns that HTML byte for byte otherwise.
The source is an element the storage reader reads as the macro, emoticon or
link, in storage whose HTML reading (the forward pass's first parse) gives the
same start, end and text events over the whole body; its builder marks what
it built only while the subtree is the one the reader read
(`confluenceToHtmlWithCarrierMarks`, with a marker name the caller draws;
`confluenceToHtml` does none of this). The legacy projection of that marked
conversion, the stored body and the target must hold the unit at the same
position under the same complete child sequences from the body down (empty
paragraphs included; the editor's one trailing empty paragraph after a body
that ends in another block excepted), with a key unique in each document, and
the target element holds no carrier of its own. Everything else abstains and
is counted by kind and reason, names and numbers only; the function logs
nothing and never throws. What it cannot recover, by design: storage the two
readings read differently anywhere (a #1955 link kind with a body; and, kept by
#2147 decision D3-B, storage whose legacy expansion reads otherwise, such as a
self-closing toc, `<p/>` or a page link whose title holds `/`), task lists that are
not flat, a container whose child blocks changed, white space the target
changed around an emoticon, repeated blocks, emoticon-only blocks outside an
unchanged table grid, and the #1955 link
kinds; the editor's table projection (`colgroup`, cell paragraphs) and its
white-space collapse therefore lose a table's carriers and a doubled-space
emoticon. A link target is recovered only when no other link of any kind in
the stored body, the storage (with the label it shows there) or the target
shows the same visible label or goes to the same page, attachment or anchor,
and only when the link's own anchor is still in the target. So a page with two
links labelled alike or to one destination recovers neither, and a link the
editor dropped or the user unlinked is not republished. Re-sync stays the
remedy.

**Carriers of pages synced before v0.10.0, in the writers (#1953).** PUT,
draft publish (remote only) and the remote AI Improve Apply call
`reconcileStoredCarriers` (`confluence-carrier-recovery.ts`, the impure side:
marker, row gate, logs) on a lockstep row (Confluence, storage and HTML, no
`local_modified_at`, no `page_collaborative_docs` row, no draw.io wrapper in
`body_html`), and check `assertCarrierRecoveryEligible` again under the
reservation locks when the result changed (409 `stale_content_revision`; the
retry writes without recovery). Apply passes #1958's code witnesses and
admits the reported legacy code ops only after `legacyCodeApplicationHolds`
confirms the attributes applied per ordinal. A writable room load of a
missing document seeds the recovered HTML and the `confluenceCarriers` meta
key in the same update, unless a pending intent names the page; the key lists
only the kinds evaluated with no skipped record, is written by the seed only
and is never evidence. A version restore never recovers from the live row
(D9 R1); it has evidence of its own (#2146, below). A
collaborative Save from a room without the key writes what the room holds and
logs `collab.commit_carriers_unproven` (D9 R2); an existing lineage is never
replaced (D9 R3). Logs (`Confluence carriers reconciled (#1953)`) carry page
id, writer, outcome and per-kind counts only, after the reservation commits.
No migration and no backfill: a row is reconciled only when one of these
writers saves it. Rollback is a revert of the writer wiring; HTML already
published with recovered carriers is ordinary carried HTML every release since
#1749/#1750 reads and writes.

**`body_html` never contains a raw structured macro (#1438).**
`confluenceToHtml` uses static DOM snapshots, and replacing an outer macro can
clone nested `ac:structured-macro` nodes after their dedicated handler pass.
Conversion therefore repeats to a fixed point with a strict monotonic guard:
the raw macro count must decrease on every pass, or conversion throws rather
than returning partial HTML or deleting the malformed macro. A cloned supported
macro stays raw for the next dedicated pass; it must never be downgraded into
the lossless long-tail `confluence-macro-unknown` node. Native `panel` renders
through the existing info-panel node but carries `data-macro-name="panel"` and
arbitrary direct text parameters through the editor, so write-back emits
`ac:name="panel"` rather than permanently coercing it to `info`.

**Dedicated macro handlers keep every parameter (#1749).** `code`, `toc` and
`status` keep canonical parameters in their own attributes (code `language`
class + `data-title`, toc `data-<name>`, status `data-color` + text) and every
other direct text parameter in `data-macro-params`. `codeBlock`, `mermaidBlock`
(which claims a code macro whose language is mermaid), `confluenceToc` and
`confluenceStatus` declare it as `macroParams` in both TipTap schemas, and so
does read mode's code block, because a copy out of read mode is serialized with
that schema. The parity test is one-way: it fails when the collab schema lacks
an attribute the frontend declares; the frontend declarations are pinned by
Editor.test.tsx, ArticleViewer.test.tsx and MermaidBlockExtension.test.tsx. The
reverse pass skips a carried copy of a canonical name. The code language is the
whole class token (`language-(\S+)`) in the converter, collab-schema.ts and
TitledCodeBlock.ts. AI Improve keeps the frozen toc/status parameters, the
code language and, since #1958, a code block's `data-title`/`data-macro-params`
(below). Only
`body_html` converted after #1749 holds the carriers: a page synced earlier gets
them when its body is next re-derived from Confluence (an upstream change, or
a re-sync: **Re-sync** on selected pages, **Pull from Confluence…** on a page,
or Settings → Spaces & Sync → Sync schedule → **Force Re-sync All**, all calling
`POST /api/pages/bulk/sync`; **Sync Now** is incremental and does not refresh
unchanged pages). Before that, the first PUT, remote draft publish, remote AI
Improve Apply or newly seeded room of a lockstep page recovers them from
`body_storage` where the matcher proves them (#1953, above); every other save
of such a page (a locally edited row, one with a collaborative document or a
draw.io wrapper, a room created before v0.10.0, or a carrier the matcher
skips) still drops them.

**A version restore recovers from Confluence's storage of the selected
version, or not at all (#2146).** The gates are separate and all must hold;
the first that does not sends the version as saved and answers
`carrierWarning` (`RestoreCarrierWarningSchema`): (1) the snapshot is a
Confluence one stored with `source_storage_sha256`, the sha256 of the storage
that stood beside its HTML when it was written
(`coResidentStorageDigest`: Confluence row, storage, no local modification, no
collaborative document, that exact HTML; written by a sync version jump, draft
publish, a restore's own publication, a local restore of a synced row and the
lazy history fill; NULL for rows that existed before, Local rows, the Local
overwrite helper and Enterprise archive re-inserts) → else `no_provenance`;
(2) the body is within the reconcile bound and holds no draw.io wrapper (the
preview writer rewrites that HTML without its storage) → `too_large`,
`unsupported_content`; (3) the actor's client has a `destinationId` →
`evidence_unavailable`; (4) `ConfluenceClient.readStorageEvidence` answers
`ok`: one request, one 10 s deadline from entry, a free rate-limit token or
none (`tryAcquireToken` never queues), a 16 MiB read cap, the requested id and
version, no retry, no log line and no response excerpt → `too_large`,
`evidence_unavailable`; (5) its sha256 equals the digest →
`provenance_mismatch`; (6) the matcher, run with the snapshot as stored body
and target and `requireExplainedTarget`, finds the snapshot's DOM equal, node
for node, to the legacy projection of today's conversion of that storage
(template content included, namespace-aware, charged to the work budget; an
empty snapshot is compared too) → `target_unexplained` answers
`provenance_mismatch`, a bound or reading abstention `evidence_unreadable`;
(7) the write-back accepts the recovered HTML, else the version as saved must
derive on its own (`evidence_unreadable`), and an as-saved refusal still fails
with 422 before the intent. `partial` / `unmatched` counts, per kind, the
records the matcher skipped for a reason other than `carried`; `unverified`
never names a kind or a count. The digest says which storage; the comparison
says the HTML is that storage's conversion; neither says who wrote it, and an
HTML-only edit that removes every carrier of one kind and nothing else is the
legacy shape itself (stated limit). Nothing is reconstructed from the live
page. The evidence destination (`destinationId`: sha256 of the JSON array of
the stored and the effective route of `/rest/api/content/42`, built as the
client builds a request; frozen, no credential in it; none for a URL with a
query, fragment or userinfo) is pinned with admitted evidence and must be the
actor's connection again at dispatch and readback (409
`confluence_connection_changed`) and in recovery (409
`intent_restore_destination_changed`, before any provider read). The identity
is checked for the connection's own URL, so no request of a remote restore
follows a redirect (`NO_REDIRECTS` in `confluence-client.ts`: the evidence
read on any connection, and every request of the withheld connection). A 3xx
names another receiver; followed, the PUT would be sent there with its body,
and an evidence read or an observation would be answered from there. A
restore therefore learns whether its address redirects before it reserves
anything, from the first request it makes: the lazy fill
(`ConfluenceRedirectError`), the evidence read (class `redirect`), or, when
it sent neither (no digest, a gate before the read, no rate-limit token),
one probe (`ConfluenceClient.answersWithRedirect`: a GET of the resource the
PUT goes to, without an expansion, never retried; ordinary rate-limit
admission, whose wait is unbounded, then one deadline for the network I/O
only, so the call has no end-to-end bound; only the status class is looked
at and the body is abandoned unread). A 3xx on any of the three answers 409
with a fixed message
and logs `Version restore refused…` with `responseClass: 'redirect'`: no
intent, no pin, no PUT. Every other answer of the evidence read keeps
`evidence_unavailable` (sent as saved), and every other answer of the probe,
or none, lets the restore go on as before. A 3xx that first appears on the
PUT, the readback or an observation of recovery (a race, a redirect for one
method only) rejects once with a `ConfluenceRedirectError`: not a receipt and
not an observation, so the dispatched intent stays pending under the
unknown-outcome guard and a later recovery settles it from the checked
destination. Every other Confluence request follows redirects as before. A
connection whose URL only works through a redirect (http to https, a moved
context path) cannot restore to Confluence until the stored URL is the final
one (`docs/ADMIN-GUIDE.md`, Troubleshooting). The audit
entry and the one log line carry `carriers` (evidence class, outcome, per-kind
counts). What this feature adds — the evidence storage, the snapshot's storage
digest (`source_storage_sha256`), the destination identity, everything the
pin holds and what a restore recovered from the evidence before Confluence
accepted it — and credentials appear in no log, error record, audit row,
trace, effect or response. The effect keeps the intended-state digest
(`intendedStateDigest`) it held before this feature; that digest is not new
and is deliberately retained, as are the publication and observation digests
of the receipt and the settlement proof. A restore that stays local
(standalone page or integration off) reads nothing, the lazy fill of a
body-less row included, and answers no warning.

**Reporting boundaries of a version restore (#2146).** Four places keep that
promise; a new writer goes through them, it does not add a fifth.
(1) *Database errors.* An error the PostgreSQL server reported is replaced by
a `SanitizedDatabaseError` (`core/db/sanitized-database-error.ts`: SQLSTATE,
constraint, schema, table, column, type and source routine; no message,
detail, hint, context or cause) at the exit of every page-write transaction
(`inTransaction`, so also `withPageWriteTransaction`,
`completePageWriteIntent`, recovery and every settlement, whose trigger
deletes the pin), at each statement that binds `source_storage_sha256` or
updates a history row that may hold one (`rethrowWithoutRowContent`), and at
the COMMIT of the two transactions that are not `inTransaction` (draft
publication in `pages-crud.ts`, the sync jump in `sync-service.ts`). Driver
and socket errors pass unchanged, so the connection class is still
recognized; a `PageWriteError` passes unchanged. Free-form server text is
never a classification. One writer is best-effort and does not reject: the
routine snapshot (`saveVersionSnapshotByPageId`) rolls back to its savepoint,
logs the SQLSTATE only and returns `false`, so a history failure never fails
the sync or save that called it; keep that behaviour.
(2) *Traces.* `withholdPgErrorText` (`telemetry.ts`) wraps the tracer of the
pg instrumentation: every PostgreSQL client span that ends in error exports a
fixed status message, because the instrumentation copies the driver's message
into the span before any application code runs. Bound values are never
exported (`enhancedDatabaseReporting` is pinned off).
(3) *Parser diagnostics.* JSDOM's default console forwards to the process
console and quotes what it parsed. Every parse in `content-converter.ts` uses
`SILENT_PARSER_CONSOLE`, as do the reconcile's parse, `holdsDrawioWrapper` and
`materializeDrawioPreviews`; `htmlToText` keeps the forwarding default (the
`body_text` backfill's control depends on it) and the restore callers pass
the silent console. The console does not take part in parsing.
(4) *Provider answers.* The provider calls of a Confluence-mode restore (the
lazy fill it reaches, the PUT, its readback, the observations of recovery)
go through `ConfluenceClient.withResponseTextWithheld()`: a refusal or a 2xx
that is not JSON is reported by status and class (`http_error`,
`malformed`), never with an excerpt, in the error and in every log line.
A request the driver ended (a reply that is not HTTP, a body that is cut
off, a dropped connection, a timeout) leaves that connection rebuilt
(`withoutDriverText`, `confluence-withheld-error.ts`): `name`, `code`,
`statusCode` and the nesting (`cause`, `AggregateError.errors`) with a fixed
message, because the driver keeps the bytes it could not parse on its error
and the logger writes every enumerable property of `err`. The retry decision
reads exactly those identifiers, so it is unchanged; a new reader of such an
error must not depend on anything else. A 3xx is logged with its status and
the class `redirect` and rejects with the status only; `Location` and the
body are received data and are never read, logged or used. It has no
`statusCode`, so the application answers its ordinary 500. Only a
`ConfluenceError`, a `ConfluenceRedirectError` (status and fixed sentence)
and an `SsrfError` (raised before a request exists) leave unchanged.
Attachment transfers report excerpts of their own and are refused on that
connection. Every other caller keeps its diagnostics.
*Limit of the promise.* In scope is what Compendiq itself reports and
delivers: its log lines and process console, the error record, audit rows,
HTTP answers, webhook payloads, intent records and trace export (console and
OTLP). The authorised Confluence PUT, the published page, the pin and history
storage and database backups are the data path, not reporting. PostgreSQL's
own server log, proxies, Confluence's logs and external tooling are outside
what the application can guarantee; do not promise otherwise.

**AI Improve keeps code-block title and options (#1958).** With `layoutTokens`
an annotated `pre` that can travel (one `code` child without elements, not in
a table cell, not draw.io, non-blank, bounded valid metadata, a lossless
projection) is written as its fence with `[[[CODE-META n=<ordinal> title=…
params=…]]]` on the line directly above (also when it opens a panel or task
item, the whole block then stays inside it: continuation lines indented, every
panel line quoted); every other annotated block is frozen by `protectMedia` (as are token
blocks past 1,000) as a `CQ_CODE_PLACEHOLDER_<nonce>_<N>` code entry (a media
entry holding annotated code is `CQ_MACRO_PLACEHOLDER_<nonce>_<N>`: no token may
be a prefix of another; on the #1958 path `locateMediaTokens` and the task-item
pattern end a token before a run of complete tokens or a non-identifier (one
memoized pass per run, `currentTokenEnds`, never a lookahead that rescans the
run: r9 CM9-1), while the D26 base path and every other caller keep the legacy
`(?![0-9])` end, `MediaTokenGrammar`, reviews r7 CM7-1, r8 CM8-1/CM8-2). **Media
tokens and ordinals stay exactly those of the release before #1958**; never put
frozen code into the `CQ_MEDIA_PLACEHOLDER` ordinal space. On Accept the
remote exit first authorizes the actor and the page in one transaction that
locks the row, fences its content/lifecycle revisions (409) and reads spaces
and access uncached (403/404); then the route runs
`convertImproveOutput(body, md, { provenance, codeNonce })` (protectMedia →
`beginCodeMetaAccept(…, { provenance })` → `markdownToHtml(…, { codeMeta })` →
`replayProtectedMedia(html, codeMeta)` → `finalizeCodeMetadata`) → (local)
`assertLocalCodeMacroProjections` or (remote) `htmlToConfluence` +
`assertCodeMacroStorage`. Metadata returns only to a fence whose language and
exact lexer text equal the pre-Improve block's, in per-key groups equal element
for element; the stored values are written, never the echoed ones. Two blocks
that end with the same language and code keep metadata only when all carry
identical metadata (R1). The written storage (standalone: both publication
projections, read whatever they spell) is read as XML: every code macro must be
the writer's exact shape and accounted for by the page, else 422
`unapproved-code-macro` (or the read reason) before any intent or write.
Model-written code markup that is not a fence or a plain `pre` is refused (R2;
`data-macro-name="code"` counts only on a placeholder the writer names a macro
from). A replayed original must come back exactly (only CR → LF in its code
text is allowed). A placeholder spelled in `pre`/`code`, or a protected one
inside a longer identifier, stays text; a code-carrying original without
exactly one viable placement refuses the Accept (422), never appended or
copied. **Provenance decides the path, never the text (D26, D27, D28):** the
Improve generator writes `llm_improvements.improve_protocol = 1`
(`IMPROVE_CODE_META_PROTOCOL`) and `improve_code_nonce` (64 random bits per
suggestion; migration 161) on its row; the Apply request carries the selected
`improvementId`, and the route binds provenance, the nonce and the `applied`
status to that row only (owner, page, `completed`). Never match the text
against stored rows, and never add an "authored literal" rule: only a token
spelled with the bound nonce places a protected block, so whatever the page
spells itself is text. Protocol 1 → the #1958 path; no bound nonce on a page
with protected code → 422 (`ImproveSuggestionUnboundError`); a result whose HTML or
`htmlToText` still holds the bound nonce contiguously → 422 (r7 CM7-2, r8 CM8-3; Apply reuses that checked
`text` as `body_text`, r9 CM9-2); no bound row
otherwise → the #1958 path (no status change); a row without a protocol →
422 on a page with any annotated code, else the pre-#1958 replay byte for byte
(`restoreMedia` + `includes` guard, no CODE-META analysis) with the trust
boundary kept. The generator caches only output `canAcceptImproveOutput`
(that same conversion plus both storage judges) accepts, under a key that also
names the source HTML's digest and `IMPROVE_CONVERTER_VERSION`, re-checks a
hit with it before serving, and never caches a prompt that carries a nonce.
Bump `IMPROVE_CONVERTER_VERSION` whenever what the Accept takes changes.
Details, bounds and limits: `docs/architecture/11-content-pipeline.md`
"AI Improve code-block metadata". #1953-2 consumes `witnesses`,
`codeBlockElements` and `admitLegacyCodeMetadata` (once per allowance) after
the remote authorization point.

**Notion picker discovery is metadata-only.** `GET /api/notion/tree` resolves
accessible native, relation and block-host ancestors omitted from Search without
listing every page body; existing bounded row probes only advise table defaults.
Inline wiki databases remain selectable. Normalize UUID spelling, not titles,
and reject cyclic edges without losing nodes. The picker batches confirmed IDs
into requests of up to 200; explicit database exclusions travel with every batch.

The remote tree metadata is cached, but imported markers are read live from
this user's nontrashed standalone pages on EVERY public tree GET, including
cache hits. UUID case/hyphens are normalized; no title or Confluence metadata
row owns an import identity. Enrichment changes only request-owned parsed
nodes after the metadata cache write completes. A failed authoritative marker
read fails the request rather than inventing false or stale markers.

Both successful relocation cutovers clear `notion_page_id` in the same UPDATE
as the source/owner change, keeping the universal page PK and dependencies.
Re-import therefore allocates a distinct standalone page; it must not rebind
the moved copy. The exact original token belongs in relocation preparation
for rollback, not in generic intent metadata. Safe pre-allocation 23505
reconciliation stays distinct from an admitted uncertain failure, which remains
failed and pending rather than being mapped to success or force-cleared.

**Notion import plans before persisting.** Pages and databases share parent-first
allocation, preserving the selected root and wiki home bodies. Actual embedded
child pages/databases expand their owned descendants; mentions never imply
ownership. Property-only embedded databases fold into parent tables, never also
row articles, including later row-only batches. Article-bearing rows keep their
bodies and correct parent; wiki containers remain articles. Successfully imported
direct children use one existing Child pages macro per parent. Return discovered
outcomes too, for failure reporting, cache invalidation and audit. Per-owner plus
selected-ID locks protect dynamic overlaps. Re-import preserves bodies unless
overwrite is requested; never automatically delete older row articles or local
edits to remove duplicates.

A new Notion page can import under either restrictive creation default (#2181).
`none` blocks derived AI work; `local_only` leaves the page eligible for local
providers. Use the placeholder's revisions **after** publishing its policy in
the creation transaction. Keep those revisions through media download and body
publication so an intervening edit is never overwritten or cleaned up.

**Notion import is not request-scoped.** `POST /api/notion/import` returns 202
and runs `runNotionImport` off the request. `GET /api/notion/import/status` is
the result. A Knowledge Base with nested pages outruns nginx
`proxy_read_timeout 300` at Notion's 3 req/s; waiting on the POST is the FTS
rebuild 504 (browser error, work continues). Never put paced Notion traffic
back on that HTTP request. Start is `SET NX` on a per-user lock with a 10-minute
safety TTL (renewed while the walk runs) — a second POST while the lock is held
is 409. Renew, release, and terminal status writes are Lua compare-and-swap on
the lock token (same as Confluence `SYNC_LOCK_TTL`). `importing` is not a 24h
mutex; a missing Redis status key is idle. Redis SET NX throwing fail-closes.


**That 3 req/s budget is spent by `NotionClient`, not by its callers (#1553).**
`waitForSlot` reserves the next *start* 334 ms out, and it reserves
synchronously — before any `await` — so concurrent callers each take their own
slot and the tree's three `pLimit(5)` waves plus the importer's row-body checks
still overlap. Never serialize on completion instead: that caps the client at
1/(interval + latency) rather than 1/interval (≈1.6 req/s at Notion's typical
latency, half the budget) and silently makes every caller-side `pLimit` inert —
measured `peakConcurrentLookups` of 1, which is why both tree concurrency tests
now assert a floor as well as the cap. 429/529 retry on any method; 500/502/503/504
only on GET/DELETE and on the two POSTs that are reads (`/v1/search`,
`/v1/databases/:id/query` — a transient 5xx mid-pagination is exactly what the
ladder is for, and this client issues no writes, so a future write POST must
stay off that list). Six attempts. `Retry-After` wins over the exponential
ladder but is floored at one pacing slot (a proxy answering `Retry-After: 0`
must not turn the ladder into a hot loop) and capped at 60 s, because that sleep
sits outside `AbortSignal.timeout` and would otherwise park an import past every
request timeout. Notion-hosted attachment bytes live on S3, which is not part of
the integration's budget: `fetchMedia` retries them but takes no slot for a URL
off the API origin.

**Markdown import** on the New Page form is a *conversion*, not a create (#1133).
`POST /api/pages/import/preview` parses YAML front-matter, runs `markdownToHtml` and
sanitizes — and persists nothing. The form loads the result into the editor the way
"Use Template" does, and the normal `POST /api/pages` create saves it with the space,
parent and visibility the user chose. It replaces `POST /api/pages/import`, which
inserted the row itself under a hardcoded `space_key = '_standalone'`. Don't reintroduce
a client-side Markdown→HTML path: `markdownToHtml` has no frontend counterpart.

`markdownToHtml` renders GFM task items as `ul[data-type="taskList"] >
li[data-type="taskItem"][data-checked]`, splitting a list that mixes task and
plain items into runs (ordered plain runs keep `start`), for every caller —
AI Improve Accept included (#1752). A task item holding a `<div>` (raw HTML, a
draw.io fence, or on Improve Accept a placeholder whose original HTML is a div,
which the route names via `protectedMedia`) stays plain with `[x]` / `[ ]` as
text. That rule was introduced while TipTap's stock TaskItem parsed only the
first descendant `div`; since #1957 both schemas keep a block in a task, and the
fallback stays only so this path's output does not change in that slice. Mentions,
status lozenges, Jira links and images are inline and keep their tasks. The
import sanitiser admits exactly `start`, `type`, `data-type`, `data-checked`,
`data-diagram-name` (#1754) and, on `th`/`td` only, `align` (#1956) by name:
never `ALLOW_DATA_ATTR: true`, never `<input>`.

`data-diagram-name` is admitted by name and as URI-safe, so a
` ```drawio ` fence keeps its identity into the editor and the Confluence write-back
(#1754). A diagram name is text: consumers encode it (`encodeURIComponent`,
`safeAttachmentPath`) and never use it as a URL. `htmlToMarkdown` writes a name-only
placeholder's name raw into its fence, so the import drops a name with a line break or other
control character, one that marked reads as a closing fence (three backticks, then only backticks
or tildes), and an empty one (`htmlToConfluence` would write an empty `diagramName`). A fence's
`data-drawio-source` and `data-drawio-xml` stay stripped — another page's attachment, and XML for
the same-origin draw.io editor — and `ALLOW_DATA_ATTR` stays `false`.

**Table column alignment (#1956).** `tableCell` and `tableHeader` carry an `align`
attribute (`left|center|right`, none by default) in both TipTap schemas
(`ConfluenceTableCell` / `ConfluenceTableHeader`; the Yjs key is the stock `align`, so
existing rooms load unchanged). It is read from the cell's inline style or its `align`
attribute and rendered as `align="…"`, which `index.css` applies on `th` too (the prose
`th` rule would otherwise win). **One precedence everywhere:** an inline `style` that
mentions `text-align` decides, and unless it is exactly one plain lower-case declaration
(no quotes, escapes, `url(`, comments or custom properties, no duplicate, at most 1,024
characters) the cell has no alignment; without such a style `align` decides. The reading
is one text (`// <table-cell-align:begin>`) in `collab-schema.ts`, `article-extensions.ts`
and `content-converter.ts`, compared by `collab-schema-parity.test.ts`; a browser reads
property names and priorities case-insensitively and the Node hosts do not, so the block
declines an upper-case property, any `!` other than a lower-case `!important` ending its
declaration (`!IMPORTANT`, `! important`), a bracket or brace, and unbalanced parentheses
(`color: rgb(1; text-align: center` reads `center` in happy-dom only). The vectors every host is tested with are one
fixture (`__fixtures__/table-cell-align-vectors.json`: converter, collaborative schema,
frontend schema, and Chromium in `e2e/table-cell-align.spec.ts`). The
import sanitiser admits `align` by a post-pass (`ALLOWED_ATTR` is global, and a DOMPurify
hook would sit on the singleton the Notion converter shares) on `th`/`td` with one of the
three values, written lower case; `style` stays stripped on import. Write-back (feature
`cell-align`, above) removes `align` from every cell and writes
`style="text-align: X;"`; a style that already mentions `text-align` is kept byte for
byte, a style without it only gets the declaration appended, and nothing is rewritten.
`confluenceToHtml` appends `align="X"` next to a plain `text-align` style and leaves the
style alone, so `htmlToConfluence(confluenceToHtml(x))` is `x`. **AI Improve (decision
D15):** #1956 makes no change to the Improve chain (`protectMedia`, `htmlToMarkdown`,
`markdownToHtml`, `restoreMedia` and the Accept drop guard are the slice-base code for
tables, aligned or not; no table becomes a media token), pinned byte for byte, Markdown
and applied HTML, against the slice base for aligned and unaligned inputs
(`__fixtures__/table-align-improve-base.json`); a suggestion generated before the change
applies exactly as before. **Known limits:** through AI Improve, alignment survives as far
as the stock GFM table rule expresses it, i.e. per column from the header row; when the
stock rule emits a GFM table, a body cell aligned differently from its column header takes
the header's alignment on Accept (when it keeps the table as raw HTML, e.g. an editor table
with a `colgroup`, the cell keeps its own alignment on an unchanged echo);
whatever the stock rule mangled before this change (a pipe inside a cell, a table inside a
panel) it still mangles. Every other `htmlToMarkdown` caller (embedding text, tagging,
chat context, sub-page context) is byte-identical to before; they keep stock turndown's
output for `<p>`-celled tables (pre-existing, D6).

Its size limits (#1178) are a **ladder in two different units**, and every rung must clear
the one below: nginx `client_max_body_size 44m` → the route's `bodyLimit` 8 MiB →
`ImportMarkdownSchema`'s 1,000,000 **characters** → the client precheck in `NewPagePage`.
1,000,000 characters is up to 3 MB of UTF-8 and ~6 MB of JSON-escaped request body, so an
edge limit set to the same *number* as the schema still refuses files the schema accepts —
which is what produced an HTML 413 from nginx naming a limit the app had never heard of.
The edge is **shared with every other `/api/` route**, so size it to the largest `bodyLimit`
behind it (the draw.io attachment route's 40 MiB), never to the route you happen to be
working on; `frontend/src/nginx-api-body-limit.test.ts` parses them out of the backend and
fails if the edge drops below any of them.
`parseFrontMatter` tolerates CRLF and a leading BOM because failing to match is **silent**:
the `---` block renders as body and the import reports success with title and labels gone.
It also reads YAML block lists (`tags:` then `  - ops` lines, quoted items, trailing `#`
comments) as arrays — they used to import as no labels without a warning (#1753). Only a
top-level (unindented) key opens a list, and items end at the first line that is not an item,
blank or comment, so a list under another key never reaches `tags`/`labels`. YAML comment
rules apply: `- #ops` is an empty item (write `- '#ops'`). A scalar `tags: ops` is still not a label.
An indented key opens no list but is still read as a top-level key (pre-existing), so a nested
`tags:` replaces a top-level `tags` list with `''`.

**Uploaded documents** (#1131) enter through `core/services/document-extractor.ts`, behind
`POST /api/llm/extract-document`: pdf (`unpdf`), docx (`mammoth` → `htmlToMarkdown`), odt
(structural `content.xml` walk), rtf (control-word strip), md/txt (read directly). The format is decided
by **magic-byte sniffing**, never the client's `Content-Type` — a mismatch against the claimed
extension is a 415. Zip containers (docx/odt) are bounded by `ZIP_LIMITS` and, for docx,
repacked stored before `mammoth` sees them, because mammoth's own inflater is unbounded.
ODT is read by one linear pass over `content.xml` that tracks element depth — never a regex
per element, which ended a paragraph at a nested note's `</text:p>` (#1734): a note or text
box splits its paragraph in document order, at most 64 paragraphs are tracked open, and
character references are decoded once (invalid code points become U+FFFD). It never loads
or interprets a DTD, reads nothing a declaration holds, and expands only the five XML entities and numeric references; do not
swap in an XML/DOM parser that expands declared entities (jsdom's XML mode does).
ODT `text:tracked-changes` is skipped whole: text deleted under change tracking lives only there
(`text:deletion`), inserted text stays inline in the body and is kept, and `text:track-changes="false"`
needs no special case. Namespaces are resolved per element from the `xmlns` declarations in scope
(#2113), so every element the walk reads is recognised under any prefix or a default namespace, and a
declaration on an element ends with it. `text:`/`office:` that nothing declares read as the ODF
namespaces; attributes (`text:c`, `text:outline-level`) must be prefixed, since a default namespace does
not apply to them; a namespace given only by a DTD attribute default is not read; more than 1,024
namespace binding changes in force at once is a 422. The text is the `office:body` element, found by
namespace, from its start tag to its own end tag (a `</office:body>` written in a comment or CDATA section ends
nothing, and nothing after the end tag is read or charged; the body starts after its start tag's own `>`,
so a quoted `>` in an attribute value does not end the tag); a document whose body never ends is read whole.
ODT `text:s` honours `text:c` (default one), with combined expansion bounded by
the existing entry limit; do not expand each run without a shared budget.
RTF is one linear token scan over the file's bytes (`rtfToText` takes a `Uint8Array`, never decoded text; a raw
non-ASCII character after `\` or inside a `\ucN` fallback counts as one whole well-formed UTF-8 sequence): `\uN` replaces its group-scoped `\ucN`
fallback, `\'hh` bytes decode through `TextDecoder` in the `\ansicpgN` code page (windows-1252
when absent or unsupported; 932/936/949/950 as double-byte runs, 949 as full Windows cp949, whose `C9`/`FE` rows decode to the private-use area U+E000–U+E0BB;
per-font `\fcharsetN` is not read), `\binN` data is skipped (inside skipped groups too), a backslash followed by a line break (`\`+LF, CR or CRLF as
one break, as TextEdit and `textutil` write every paragraph) is kept as a paragraph break like `\par`
(silent in a skipped group), a raw CR or LF without a backslash writes nothing (#2112: RTF ignores a
line break except as a control-word delimiter, so a source line wrap never becomes a line break or a
space; `\par`, `\line` and the backslash form still break), and malformed input never throws.
Destination groups (#1967) drop whole with everything nested in them, under one decision table:
an ignorable `{\*\name …}` group is **dropped** unless `name` is `shpinst` or `shptxt` (so bookmarks,
`\fldinst` field codes such as `HYPERLINK "url"`, `\expandedcolortbl`, `\panose`, `\listtext`, rsid
tables and unknown names never reach the text, and a `{\*` with no readable name is dropped too); a
plain `{\name …}` group is dropped only when `name` is a listed markup destination (`fonttbl`,
`colortbl`, `stylesheet`, `info`, `pict`, headers/footers, `footnote`, … and `sp`, a shape property
pair). **Kept:** `\fldrslt` (a plain group, so a hyperlink keeps its visible text) and text-box text
in `\shpinst`/`\shptxt`; an unknown ignorable group nested inside a kept `\shpinst` is still dropped.
A group's name is read past raw CR/LF right after its `{` and its `\*`, so a writer's source-line wrap
inside a group header does not change whether the group is dropped.
In visible body text, a raw source line break (without `\`) is kept as a line break outside a pending
`\'hh` byte run (inside one it is ignored, so a multi-byte character is not split), so a writer that
wraps source lines inside a paragraph (LibreOffice) yields extra line breaks.

**Images as AI source material** (#1154) enter the same way but stay bytes, not text: they
never join the Markdown/HTML pipeline above. `POST /api/llm/prepare-image` sniffs the format
by magic bytes (png/jpeg/webp/gif — **SVG is never accepted**, both because vision encoders
need raster and because SVG carries script/XXE risk) and stages the validated bytes in Redis
under a per-user, content-addressed handle (`llm:img:<userId>:<sha256>`, 15-minute TTL). Generate
and Improve accept that handle and are refused with a 422 unless the resolved `chat` model
has separately probed as vision-capable (`llm_model_capabilities`, migration 087) — capability
is probed with a known-content image, never declared, because neither the OpenAI-compatible
`/v1/models` response nor Ollama's off-limits native `/api/show` exposes it. `sanitizeLlmInput`
cannot inspect pixels, so prompt injection rendered as an image is an accepted, documented
risk (ADR-021's `#1154` amendment) — not something this path mitigates.

**That Redis is shared and `noeviction`, so staging is capacity-gated (#1183).** A full
instance rejects *writes* — BullMQ enqueue included — so `stageImage` reads `INFO memory`
first and answers **503** when the write would take Redis past
`IMAGE_STAGING_MAX_REDIS_PERCENT` (default 80) of `maxmemory`: the image feature degrades
instead of sync, re-embed, summary and quality all failing to enqueue. The check **fails
open** — `maxmemory: 0`, an unreadable reply, or an `INFO` that a hardened deployment has
renamed all proceed — because an unreadable reply is not evidence of pressure, and per
request the write is its own backstop: an `OOM` reply from the `SET` maps to the same 503.
**Don't restate that as "the worst case is a slower 503".** It is true per request and false
per deployment: where `INFO` is unreadable the ceiling never engages, staging fills Redis,
and `OOM` only arrives once BullMQ enqueue is failing beside it — such deployments are back
to the per-user mitigation and their operators must watch `used_memory` themselves. Even
where it engages, the check is check-then-write: concurrent uploads inside the window pass
on the same pre-write reading and can collectively overshoot the reserve, so the percentage
is a soft target under burst, not a hard guarantee. Don't add
a cache in front of the check (a stale "there is room" admits every upload in the window on
one reading) and don't replace it with a staged-bytes counter (a TTL expiry can't decrement
one, so it drifts up until the feature wedges). `MAX_IMAGE_BYTES` is **5 MB** and is the only
*memory* ceiling; `MAX_IMAGE_DIMENSION` stays **4096** on purpose — dimensions bound what the
model looks at, not what Redis holds, and 4096 typically stays reachable in WebP or in JPEG at
moderate quality. Both are pinned by tests, so moving either is a deliberate capacity decision.

**The frontend half normalises before it stages.** `shared/lib/downscale-image.ts`
re-encodes **every** attached image — not only oversized ones — to **WebP within a 1568px
longest edge**, so the server never sees anything else and most of its rejections
(format, dimensions, payload size) are unreachable. `shared/hooks/use-attachments.ts` owns
both attachment slots on all three AI composers (`/ai` Generate, `/ai` Improve, the dock):
it routes every intake path — click, drop, paste — decides in **one** place whether a file
is a document or an image, owns the shared composer drop target, and holds the 20 MB
document gate. The upload zones gate nothing; they report the file they were handed and
render what they are given. Two rules follow from that: **SVG is refused client-side**,
never rasterized around the server's sniff; and passing **`isDragOver`** to
`DocumentUploadZone` is what declares "the parent owns the drop target", after which the
component attaches no drag handlers of its own — omit it while the hook is listening and
every drop fires twice.

The **`vision` tri-state must never collapse to a boolean**: `false` means probed and
refused, `null` means never established (an inconclusive probe — rate limit, auth hiccup,
open breaker), and they render different text (`VisionBadge`: "Text-only" vs
"Unconfirmed"). Only `true` enables image attachment. The dock's single **Attach document
or image** control stays available for documents in every state; its shared router refuses
an image with the verdict-specific reason when vision is not `true`. Attachment cards remain
their own DOM rows (`composerRowClass`), and the one shared trigger follows those rows, so
focus follows what the eye reads (WCAG 2.4.3). Don't reintroduce `order-*` anywhere in a
composer; `expectComposerFocusOrder` fails on it.

**A wrong verdict is correctable, and `probe_error` is admin-only** (#1184). Settings → AI Models
carries a **Re-check** control on the chat row — `POST /admin/llm-usecases/chat/reprobe-vision`,
a blocking probe of the pair `resolveUsecase('chat')` resolves — plus a disclosure exposing
`probed_at` and `probe_error` from `GET /admin/llm-usecases/chat/vision-capability`. Both are
`requireAdmin`. **Never extend `UsecaseDefaultSchema` with `probeError`**: `GET
/llm/usecase-default` is `fastify.authenticate` but *not* admin-gated, and the probe error is
the provider's raw body, which `llm-http-error.ts` keeps off client-visible paths because it
can echo request fragments and internal topology. It is truncated at
`PROBE_ERROR_MAX_CHARS` on the way out and rendered as plain JSX text — never
`dangerouslySetInnerHTML`, never a Markdown renderer.

## MCP Sidecar Sessions

The `mcp-docs` sidecar owns the Streamable HTTP session. An unknown or
terminated `mcp-session-id` gets `404` with the SDK's JSON-RPC body
(`-32001 Session not found`) on POST, GET and DELETE; a non-initialize request
without the header gets `400 -32000`. The `/mcp` shared-secret guard runs
before either answer. Idle eviction uses `MCP_DOCS_SESSION_TTL_MS` (default
30 min); it is a sidecar-process variable and is not mapped by the stock
Compose files.

The backend client (`backend/src/core/services/mcp-docs-client.ts`) retries a
request exactly once, after dropping its cached connection, and only on a
transport-level `StreamableHTTPError` whose status is 404 or 400 (400 keeps a
not-yet-upgraded sidecar working). Keep the predicate status-based. Never
retry a tool `isError` result or any other error: a 4xx is produced before a
tool runs, so re-sending cannot double outbound SearXNG/fetch traffic, whereas
retrying a tool error would. The retry re-sends the same URL or keyword query
only — no article content. Concurrent callers must share one in-flight
connect; publish `client`/`transport` only after `initialize` succeeds.

The real-sidecar validation
(`backend/src/core/services/mcp-docs-client.integration.test.ts`) spawns the
worktree's `mcp-docs/src` against a fake SearXNG through idle eviction and a
restart. It installs the sidecar's production dependencies into a temp dir
(`npm ci --omit=dev --prefer-offline`) because `mcp-docs` is not a root
workspace; it runs in the PR Check `Tests` job and must fail, never skip, when
npm, Redis or the sidecar is unavailable.

## SearXNG Sidecar

`fetch_url` caches at most the first 100 000 characters of a document's
markdown (`CACHE_MAX_CHARS` in `mcp-docs/src/cache/redis-cache.ts`, equal to
the tool's `ABSOLUTE_MAX_LENGTH`), whatever the download size: the Redis it
shares with the BullMQ queues runs `noeviction` (#658), so a 5 MiB document
must not become a 5 MiB value (#1770). `contentLength` stays the full length
and `storedLength` says how much is stored; an entry without `storedLength`
predates the bound, holds the whole document and stays readable, so the
`mcp:docs:url:` namespace is not versioned for this additive field. A read the
stored prefix cannot answer in full — a `start_index` at or beyond it, or a
window crossing it — is a cache miss: fetch again, answer from the fresh
document and re-store the bounded entry. Never answer it with a short slice
(a caller paging by `max_length` would lose text), and never raise one of the
two constants alone. Only the markdown is bounded; `title` and `url` are
stored as fetched. `mcp-docs/src/tools/fetch-url.integration.test.ts` pins
this against real Redis (`MCP_DOCS_TEST_REDIS_URL`; never skip).

`mcp-docs` calls SearXNG directly, so `[botdetection].trusted_proxies`
defaults to loopback only; never re-add a blanket Docker subnet. A deployment
that actually proxies SearXNG may set `SEARXNG_TRUSTED_PROXIES` to
comma-separated proxy IPs/CIDRs. The renderer must validate each entry and
fail startup on malformed input; never trust all forwarded headers. The
derived image loads only the bundled ClearURLs snapshot. Preserve provider
rules and exceptions on refresh. Defer Radio Browser discovery to a query;
do not drop its categories. Keep both patches strict, clear unchecked
bytecode and support rebuilds over a release with the old fallback.

`search_web` caches only the requested bounded result width and category
list: its Redis key is the sanitized query plus that effective width plus the
`categories` string. Keep the width in cache identity because cached results
are already truncated; a narrower request must not poison a later wider
request, or vice versa. Keep the categories in it because SearXNG answers a
different result set per category list.
Use the versioned `mcp:docs:search:v3:` namespace: `v2` hashed query plus
width, so one `v2` entry would answer every category list (and the
unversioned legacy keys were query-only). Never read a legacy or `v2` entry as
a `v3` result; let their TTL expire without flushing shared Redis. Bump the
version again whenever the identity changes.

Admin settings reach the sidecar as tool arguments on every call — never as a
Redis config key or an environment override (#1769). `fetch_url` takes
`cache_ttl` (60–86400 s: the admin Cache TTL; `CACHE_TTL_SECONDS` when absent;
a cache hit never rewrites an entry's TTL) and a `max_length` the backend caps
at the admin Max Content Length (1000–100000, the sidecar's
`ABSOLUTE_MAX_LENGTH`; callers keep 5000 for web search, 2000 for test-fetch
and 10 000 for attached URLs). `search_web` takes `categories`
(`^[a-z0-9_]+(,[a-z0-9_]+)*$`, at most 200 characters, default `general`).
The SearXNG URL is `SEARXNG_URL` on the sidecar only: no tool argument, Redis
key, admin route or UI field may carry a search host. Stored values outside
these ranges are clamped or fall back on read with a warning
(`getMcpDocsSettings`, `getSearxngSettings`). The sidecar does not depend on
contracts, so `MCP_DOCS_*` / `SearxngCategoriesSchema` and the tool schema are
pinned by literal tests on both sides —
`packages/contracts/src/schemas/{mcp-docs,searxng.categories}.test.ts` and
`mcp-docs/src/admin-settings.integration.test.ts`, which boots the sidecar
with real Redis (`MCP_DOCS_TEST_REDIS_URL`; never skip) and serves
`fetch_url` from a preloaded `fetch` stub because the SSRF guard refuses
loopback. Never widen one side alone.

`search_web` accepts `num_results` 1–10 (`MAX_NUM_RESULTS`). The admin setting
`searxng_max_results` shares that range through
`SEARXNG_MAX_RESULTS_{MIN,MAX,DEFAULT}` in `@compendiq/contracts`; the sidecar
does not depend on contracts, so both sides are pinned with literal tests —
`packages/contracts/src/schemas/searxng.test.ts` for the constants and
`mcp-docs/src/search-web-limits.test.ts`, which boots the sidecar against a
loopback SearXNG and proves the tool accepts 1–10, defaults to 5 and rejects
0/11 (real Redis via `MCP_DOCS_TEST_REDIS_URL`; never skip). Stored values
outside the range are clamped on read (`getSearxngSettings`) with a warning,
and `POST /admin/searxng/test` searches with the saved width. Never widen one
side alone (#1768).

The MCP cache-width regression is mandatory in the sidecar test suite and uses
real Redis; set `MCP_DOCS_TEST_REDIS_URL` to a test-only Redis endpoint. The
PR Check sidecar job provisions Redis and sets this explicitly. Missing
configuration fails the suite rather than skipping the regression.

`search_web` accepts a `query` of at most 200 characters and 30
whitespace-separated words — a data-leakage control (`MAX_QUERY_LENGTH` /
`MAX_WORD_COUNT` in `mcp-docs/src/security/query-sanitizer.ts`; the tool
schema's `max(200)` in `mcp-docs/src/index.ts`). The public LLM contract
enforces the same bounds up front: `searchQuery` on the
ask/generate/improve/summarize request schemas is `WebSearchQuerySchema`
(`trim().min(1).max(WEB_SEARCH_QUERY_MAX_CHARS)` plus a
`WEB_SEARCH_QUERY_MAX_WORDS` refine) in `@compendiq/contracts`, so an
over-long or blank query is a `400 ValidationError` at the API boundary
instead of a silently empty search. The backend never truncates an explicit
`searchQuery`; only the derived default queries are sliced to 200 characters.
The sidecar does not depend on contracts, so both sides are pinned with
literal tests — `packages/contracts/src/schemas/llm.test.ts`,
`mcp-docs/src/security/query-sanitizer.test.ts` and the running-sidecar cases
in `mcp-docs/src/search-web-limits.test.ts`. Never widen one side alone
(#1767).

## Analytics PDF Export

The analytics dashboards' PDF is built in the browser by
`frontend/src/shared/lib/export-helpers.ts`, which loads `pdf-lib` on demand,
unless an EE renderer is registered with `setPdfRendererOverlay` (it receives
the rows and metadata unchanged). WinAnsi-only reports use standard Helvetica
without fetching a font or loading fontkit. The renderer normalizes text to
NFC, replaces non-WinAnsi whitespace with spaces and prints the date range
as `<start> to <end>`. Other glyphs use same-origin Noto Sans Regular or Bold,
then SC and KR (per printed style). Non-CJK symbols can use a small subset
of SC rather than either full CJK file. Downloads are shared within the
session; each PDF embeds only its own subsets. Greek, Cyrillic, Han, kana
and Hangul remain searchable and selectable. There is no bidi, complex
shaping or emoji support: uncovered Arabic, Hebrew, Indic, Thai, emoji
and rare symbols print as `?`. Non-WinAnsi controls, format characters
and default-ignorable characters (including the combining grapheme joiner)
also print as `?`, even if a font maps them. The cover discloses substitutions actually drawn, not
ones hidden by truncation. The hash always covers the original rows. A
missing or corrupt required file rejects the export; the dashboard shows
an error toast and downloads nothing (#1732, #2032).

Columns follow first-seen own keys across every row; absent keys print blank.
If new keys widen the table beyond 18 minimum-width landscape columns, the
remaining columns continue on additional pages with the same row order.
Reports whose first row already names every column retain the old layout.
