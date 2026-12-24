# 11. Content Format Pipeline

Confluence Data Center 9.2 exposes its pages in **XHTML Storage Format**
only — no ADF, no REST API v2. Compendiq normalizes this into three
representations that flow through the rest of the system.

Article PDFs render this stored HTML on the server; they do not print the
editor DOM. [ADR-028](../ARCHITECTURE-DECISIONS.md#adr-028-complex-text-in-pdf-exports)
selects PDFKit for a future article writer. Production still uses pdf-lib;
activating the new writer requires correct printed glyphs and copied text.

## Representations

| Form | Stored in | Consumed by |
|------|-----------|-------------|
| **XHTML Storage** | `pages.body_storage` | Round-trip to Confluence. Push-back **is** live in CE: `POST /api/pages` calls `createPage()` and `PUT /api/pages/:id` calls `updatePage()` for Confluence-sourced pages. Standalone articles leave it `NULL` until they are relocated into Confluence (#1123). |
| **HTML (clean)** | `pages.body_html` | TipTap editor, viewer UI, diff UI |
| **Plain text** | `pages.body_text` | FTS (`tsvector`), snippets, coverage probe |
| **Markdown** | no page column — derived per call; **persisted as `page_embeddings.chunk_text`** for embedded pages since #1265 | LLM prompts (Ollama / OpenAI); **embedding/chunking input** since #1265 (`htmlToEmbeddingText`); chunk_text reaches RAG context, citations and (flattened) search snippets |
| **Uploaded document** | not stored — discarded after extraction | LLM reference material (AI Improve / AI Generate upload) |
| **Notion blocks** | not stored — converted on import | One-shot Notion migrate (#1459). `convertNotionBlocks()` writes `body_html` / `body_text`, child-pages macros and local-attachment intents. `renderDatabaseTable()` places property-only databases in their host article, or a standalone database article when there is no imported host. Never a live sync and never `pages.source = 'notion'` |
| **Yjs BYTEA** | `page_collaborative_docs.doc_state` | Live collab CRDT. Full `Y.encodeStateAsUpdate`. Not Redis. |

## Collaborative snapshot vs commit (#1445)

When `collab_editing_enabled` is on, the in-memory `Y.Doc` is the live
truth. Two writers move `body_html`:

| Path | What it writes | What it must not write |
|------|----------------|------------------------|
| **Snapshot** (debounced 2 s after an applied update, and immediately on last disconnect) | `pages.body_html`, `pages.body_text`, `embedding_dirty`, gated `image_analysis_dirty`. `page_collaborative_docs.doc_state` / `state_vector` (persistence generation `version`). | `pages.version`, `local_modified_at` / `local_modified_by`, `summary_status` / `quality_status`, `body_storage`. Snapshot HTML is search freshness, not a Save. Stamping local-modified would make confluence-wins treat a pause as `hasLocalEdits`. |
| **Commit** (`POST /api/pages/:id/collab/commit`) | Snapshot HTML from the Y.Doc (do **not** bump `pages.version` yet). **Standalone:** `title`, `body_html`, `body_text`, `version = version + 1`, `local_modified_*`, summary/quality pending, embedding flags. Retry once if two commits race. **Confluence:** GET remote version; if `version.number` moved vs current `pages.version` → 409 `{ code: 'confluence_modified', remoteVersion, localVersion }`, no `updatePage`, room stays live. Else `htmlToConfluence` on the planned pasted images (`planLocalImagesForConfluence`, then `preparePastedImagePlan` and `uploadPreparedPastedImage` inside the effect; pasted images only; draw.io preview `img`s inside `.confluence-drawio` are never uploaded, #1935) then **`client.updatePage` first** (pass the current local version; the client adds 1). On 5xx local version unchanged. On success one transaction: `body_html` / `body_text` / `body_storage` / `version = confPage.version.number` / `last_synced` / clear `local_modified_*` / summary+quality pending. A commit that uploaded pasted images then marks them (`data-confluence-filename`, `data-confluence-image-source="attachment"`) in the live room and in `page_collaborative_docs`, so the room's next snapshot keeps them and the next commit does not upload them again (#1764). Broadcasts WS control type 4 `pages_version`. | Client `bodyHtml` / client `version`. Never increment `pages.version` before the remote write succeeds. |

A non-collab `body_html` writer (PUT, restore, Apply, draft-publish) **409s**
`collab_session_active` while `collab:active:{pageId}` is non-empty. When the
room is empty it writes HTML as today and `DELETE FROM page_collaborative_docs`
so the next join re-inits from HTML (Decision B).

**Inbound Confluence sync while collab is live.** `applyConflictPolicyForExistingPage`
skips confluence-wins / HTML-equality overwrite while `collab:active:{pageId}` is
non-empty **unless** the remote `version.number` increased (lossy snapshot HTML
would look like `htmlChanged` even when nobody edited Confluence). On a real
remote increase: apply the inbound HTML and, in the same transaction, `DELETE`
the page's `page_collaborative_docs` row (#2034). That ends the document
lineage for a live room as well as for none: the room of the previous
generation can no longer persist, is retired with control `doc_reset` and
close **1001** (its editors keep their documents as read-only drafts), and the
next writable join seeds a new document from the remote body (Decision B).

## Flow

```mermaid
flowchart LR
    CF[("Confluence<br/>XHTML Storage")]
    DB[("Postgres pages<br/>body_storage · body_html · body_text")]
    LLM[("LLM<br/>Markdown prompts")]
    ED["Editor (TipTap v3)<br/>HTML"]

    UP["Upload<br/>pdf · docx · odt · rtf · md · txt"]
    NT["Notion<br/>metadata + blocks"]
    NP["Import plan<br/>normalized identity + native hierarchy"]
    NC["Articles + child-pages macros<br/>or parent property tables"]

    CF -- "confluenceToHtml()" --> DB
    DB -- "htmlToConfluence()<br/>(+ #1953 carrier recovery on lockstep rows)" --> CF
    DB -- "htmlToMarkdown()" --> LLM
    LLM -- "markdownToHtml()" --> DB
    DB <--> ED
    ED -- "diagram save: validate PNG, promote source-only HTML under attachment fence" --> DB
    UP -- "extractDocumentText()" --> LLM
    NT -- "discover owned children; classify every row" --> NP
    NP -- "allocate parents before children" --> NC
    NC -- "convertNotionBlocks() / renderDatabaseTable()" --> DB

    classDef ext fill:#fff,stroke:#333
    classDef data fill:#eef6ff,stroke:#4a90e2
    classDef ai fill:#fff4e5,stroke:#e5a23c
    classDef ui fill:#eefbe8,stroke:#4caf50
    class CF ext
    class UP ext
    class NT ext
    class DB data
    class LLM ai
    class ED ui
```

## Conversion rules

Implemented in `backend/src/core/services/content-converter.ts` using
`turndown` + `jsdom` + `turndown-plugin-gfm`.

Custom turndown rules handle Confluence-specific macros:

| Confluence macro                     | HTML form                                                    | Markdown form                 |
|--------------------------------------|--------------------------------------------------------------|-------------------------------|
| `ac:structured-macro[code]`          | `<pre data-title="…" data-macro-params="{…}"><code class="language-x">` — `language` is the whole class token (`language-(\S+)`, so `c#` / `objective-c` / `c++` survive), `title` lives in `data-title`, every other direct text parameter (`linenumbers`, `collapse`, `firstline`, `theme`, …) in `data-macro-params` (#1749) | ` ```x … ``` ` fenced block; on Improve an annotated block carries `[[[CODE-META n=… title=… params=…]]]` on the line above its fence and gets the stored title and options back on Accept only when its language and code are unchanged; blocks that cannot travel are frozen (#1958, see "AI Improve code-block metadata") |
| `ac:task-list` / `ac:task`           | `<ul data-type="taskList"><li data-type="taskItem" data-checked="true\|false" data-task-id="…">` — the task's own `ac:task-id` rides in `data-task-id` (`taskId` on `taskItem`); write-back keeps it and gives a new or copied task the next free id (#1751); a subtask's `ac:task-list` in its `ac:task-body` becomes a `ul` inside the parent's `li` within 32 levels; deeper pages convert as before (#1957) | `- [ ]` / `- [x]` — the id is not carried: AI Improve apply gives back only the ids of tasks whose text it left unchanged; nested tasks are flattened |
| `ac:structured-macro[info\|warning\|note\|tip]` | `<div class="panel-…">` | `> **INFO:** …` block-quote |
| native `ac:structured-macro[panel]` | `<div class="panel-info" data-macro-name="panel" data-macro-params="{…}">` — uses the existing panel node for display while retaining its original name and arbitrary direct text parameters (#1438) | `> **INFO:** …` block-quote |
| `ac:structured-macro[expand]` and `[ui-expand]` (Refined) | `<details data-macro-name="expand\|ui-expand" data-macro-params="{…}">` + an always-present `<summary>` holding the `title` param — **empty when the macro had none, and it writes back with none** (#1227) (#1211: the identity stamp lets the reverse pass write back the producing macro's `ac:name` — absent defaults to `expand`, an unrecognised value passes through, never coerced — so both macros survive editor saves). `ui-expand`'s `expanded` param maps to the `open` attribute and lives there only (#1129) | flattened content by default; on Improve (#1221) the section round-trips as `[[[EXPAND …]]]` boundary tokens so its **body prose stays improvable**, except when it sits in a markdown-constrained container (`td`/`th`/`li`/`blockquote`/panel) where it is opaque-protected instead. The `<summary>` is never improvable either way — it rides percent-encoded in the token |
| `ri:user`                            | `<span class="confluence-user-mention" data-username="…">@user</span>` | `@user` (inline) |
| `ac:emoticon`                        | `<span class="confluence-emoticon" data-emoticon-attrs="{…}" data-emoticon-label="✅" role="img" aria-label="tick"></span>` — every attribute of the element, in source order, as one JSON object; empty: the label is drawn by CSS, the name is the `aria-label` (#1750) | nothing (it holds no text); opaque-protected on Improve |
| `th` / `td` with `style="text-align: left\|center\|right;"` (#1956) | the same cell with `align="…"` appended (the stored `style` is kept); the editor schemas model it as the cell's `align` and render `align="…"` | the stock GFM rule's column markers (`:--` / `:-:` / `--:`, from the header row) on the Improve conversion, unchanged by #1956; the write-back turns `align` into `style="text-align: X;"` again (feature `cell-align`) |
| `ac:link` (`ri:page` / `ri:attachment` / `ac:anchor`) | `<a href="#confluence-page:<title>[?…]" data-confluence-link="page">` / `#confluence-attachment:<filename>[?…]` / `#confluence-anchor:<anchor>[?…]` — the href carries the whole link, values percent-encoded, then the link's other `ac:*` / `ri:*` attributes (#1748, grammar below); `ri:user` is a mention; any other resource stays its text | `[text](href)` (the href is a valid link destination); an image body is `[![alt](src)](href)`, on Improve `[CQ_MEDIA_PLACEHOLDER_n](href)` with the image frozen (#1954); inline code is `` [`code`](href) ``; code holding a backtick is escaped link text only for callers outside AI Improve (`linkedCodeAsText`), while every Markdown an Improve prompt holds is as before #1954 (D24) |
| `ac:link` (`ri:space` / `ri:blog-post` / `ri:shortcut` / `ri:content-entity` / `ri:url`) | `<a href="#confluence-space:<key>[?…]" data-confluence-link="space">` / `#confluence-blog-post:<title>[?…]` / `#confluence-shortcut:<key>[?…]` / `#confluence-content-entity:<id>[?…]` / `#confluence-url:<value>[?…]`; a `ri:url` whose value is a lowercase `http:`, `https:` or `mailto:` URL is `<a href="<value>" class="#confluence-url:<value>[?…]" data-confluence-link="url">` (#1955, below) | `[text](href)`; on Improve a `ri:url` link is `[text](#confluence-url:…)` |
| `ac:structured-macro[drawio]`        | `div.confluence-drawio` with raster preview or explicit unavailable text and editable source | fenced `drawio` name |
| `ac:structured-macro[jira]`          | `<span class="confluence-jira-issue" data-key="…">[JIRA: KEY]</span>` | `[JIRA: KEY]` (inline) |
| `ac:structured-macro[include]`       | `<div class="confluence-include-macro" data-page-title="…">[Include: …]</div>` | `[Include: …]` placeholder |
| `ac:structured-macro[excerpt-include]` | `<div class="confluence-include-macro" data-macro-name="excerpt-include">[Excerpt: …]</div>` | `[Excerpt: …]` placeholder |
| `ac:structured-macro[toc]`           | `<div class="confluence-toc" data-maxlevel="…" data-macro-params="{…}">[Table of Contents]</div>` — the seven named parameters as `data-*`, every other one (`exclude`, `include`, `indent`, `separator`, `class`, …) in `data-macro-params` (#1749) | `[Table of Contents]` placeholder; opaque-protected on Improve |
| `ac:structured-macro[status]`        | `<span class="confluence-status" data-color="…" data-macro-params="{…}">TITLE</span>` — `colour` → `data-color`, `title` → badge text, every other parameter (`subtle`, …) in `data-macro-params` (#1749) | `[STATUS: TITLE]` (inline); opaque-protected on Improve |
| `ac:structured-macro[labels]`        | `<div class="confluence-labels-macro" data-showlabels="…">[Labels]</div>` (#765; was dropped per #348) | `[Labels]` placeholder; opaque-protected on Improve |
| `ac:layout` / `ac:layout-section` / `ac:layout-cell` | `div.confluence-layout` / `div.confluence-layout-section[data-layout-type]` / `div.confluence-layout-cell` | flattened content (default); `[[[LAYOUT]]]` / `[[[LAYOUT-SECTION type]]]` / `[[[LAYOUT-CELL]]]` boundary tokens with `{ layoutTokens: true }` (#765, Improve only) |
| `ac:structured-macro[section]` / `[column]` (legacy) | `div.confluence-section[data-border]` / `div.confluence-column[data-cell-width]` | flattened content (default); `[[[SECTION border=…]]]` / `[[[COLUMN width=…]]]` boundary tokens with `{ layoutTokens: true }` (#765, Improve only) |
| any other macro (catch-all) | `<div class="confluence-macro-unknown" data-macro-name="…" data-macro-params="{…}">` (#865; was lossy) | placeholder; opaque-protected on Improve |

The code, emoticon, page/attachment/anchor link, toc and status rows hold
carriers that `body_html` synced before v0.10.0 lacks; the first PUT, draft
publish, AI Improve Apply or newly seeded room of such a page takes back what
the matcher proves from `body_storage` (see "Carrier recovery on pages synced
before v0.10.0 (#1953)"); every other case still needs a re-sync.

Diagram attachment publication promotes only source-only wrappers bound to the
saved file URL, after full PNG validation, in the existing admitted transaction.
Normal completion and recovery update HTML/plain text together without
reconverting stale storage or changing the authored page version. Incremental
Confluence recovery checks presentation as well as missing files and delegates
any change to the existing conflict policy.

### Round-trip notes (issue #300)

- Every serialised string goes through `innerHtmlOf` / `outerHtmlOf`
  (`core/services/html-serialization.ts`, #2221), which write `<` and `>` in an
  attribute value literally. parse5 8.1 escapes them on its own, which would
  change stored bodies, restore digests and the storage sent to Confluence. The
  inputs parse5 8.1 parses differently are a documented exception to the
  storage-derivation rule; see `docs/claude/content-pipeline.md`.
- `<ri:user/>` is emitted by Confluence in self-closing form. Because we
  parse storage XHTML with JSDOM in `text/html` mode (void-element rules
  apply), adjacent self-closing `<ri:user/>` tags would nest and swallow
  surrounding text. The forward path pre-expands self-closing tags into
  explicit close-tag form before parsing. With the storage-derivation
  feature `empty-elements` (#2147) that is every non-void self-closing tag,
  lexed as the HTML tokenizer lexes it (`expandEmptyElements`, one linear
  pass): a quoted value may hold `/>` or `>`; comments, `<?…>`/`<!…>`, end
  tags and the content of `script`, `style`, `xmp`, `iframe`, `noembed`,
  `noframes`, `textarea` and `title` are copied as they are, with script data's
  escaped/double-escaped transitions (a double-escaped `</script>` does not close
  the element); a self-closing one of those is expanded and opens no text
  content; `plaintext` is never expanded and the scan stops there (HTML reads
  the rest as text). An
  unterminated quote, tag, comment or text content leaves the rest as it is;
  nothing throws. Supported grammar, where the HTML tree equals the storage
  reader's: storage the reader reads `ok`, no `svg`, `math` or `plaintext`,
  and HTML names only where their content model allows them (no flow element
  in `p`, no table part outside a table, nothing else directly in
  `table`/`tbody`/`tr`/`select`, no `html`/`head`/`body`/`frameset`). Outside
  it the expansion is best effort and the reading comparisons decide (#1953
  `storage_reading_differs`, D19, the #2147 stale check). A restore recorded
  without the feature uses `legacyExpandLinear`: the seven names `ri:user`,
  `ri:page`, `ri:attachment`, `ri:url`, `ac:emoticon`, `ac:parameter`,
  `ac:link`, with the bytes the old expression `<T((?:\s+[^>/]*)?)\s*/>`
  wrote (a `/>` in a value ends the tag), made linear: that expression
  backtracked cubically over white space after a name (14.9 s for 4,000
  spaces) on every sync conversion.
- Confluence's canonical on-disk shape for a mention is
  `<ac:link><ri:user .../></ac:link>`. The forward `ac:link` handler
  detects a nested `ri:user` and unwraps the link, delegating to the
  `ri:user` handler so a second round-trip (edit → push-back → re-pull)
  still produces a mention span instead of an empty `<a>`.
- **Emoticons keep every attribute (#1750).** Confluence versions write
  different attributes on `ac:emoticon`: `ac:name` alone (`tick`, `warning`,
  `smile`, …); `ac:name` plus `ac:emoji-shortname`, `ac:emoji-id` and
  `ac:emoji-fallback` (Confluence 7 and Cloud — Cloud writes the shortname as
  the fallback, older versions the emoji); a CLDR `ac:name` with
  `ac:emoji-id` (DC 8.5+); some carry no `ac:name`. So nothing is assumed:
  the forward pass carries every attribute whose name is an ASCII XML QName
  that declares no namespace (`xmlns`, `xmlns:*` are never carried or
  written) and whose value is at most 1,024 characters with none XML 1.0
  forbids, in source order, as one JSON object in `data-emoticon-attrs` (`<` and `>`
  written `\u003c` / `\u003e`, so the placeholder's HTML holds no `<` or `>`
  outside its own tags), and the reverse pass writes exactly those back. The
  span holds no text, so it adds nothing to `body_text`, embedding input,
  Markdown outside Improve or #1751's task-text matching. Its display label,
  `data-emoticon-label`, is drawn by `.confluence-emoticon::before` (index.css):
  the emoji in `ac:emoji-fallback`, else the code points of a hexadecimal
  `ac:emoji-id`, else the classic name's emoji, else Confluence's text form
  (the shortname, `(name)`, `(emoticon)`). It is a `role="img"` named by
  `aria-label`: the shortname in words, else `ac:name` in words, else
  `emoticon`. A label or name over 64 code points, blank, or holding `<`,
  `>`, a control character, a bidi override or isolate, or a lone surrogate
  is not used (the next candidate applies); the attribute itself is still
  carried and written back when its value passes the rule above. The reverse
  pass ignores label, role and name. The
  reverse pass converts placeholders after every loop that rebuilds a body by
  re-parsing and serializes each element self-closed, as Confluence stores it
  (`<ac:emoticon ac:name="tick" />`), escaping `<` and `>` in its attribute
  values (`innerHtmlOf` escapes only `"`, `&` and NBSP) and writing a tab, line feed
  or carriage return as `&#9;` / `&#10;` / `&#13;` (raw, XML attribute-value
  normalization would turn it into a space), so an unchanged emoticon goes back
  byte for byte. The carrier is always written (`{}` for an element without
  attributes); a span without one, or whose carrier is not a JSON object,
  was not made by the forward pass and writes its label as text rather than
  an emoticon with no identity. Without `empty-elements` (#2147), an emoticon
  whose attribute value holds `/` escapes the legacy self-closing expansion
  above, opens as an element and swallows what follows it; the forward pass
  moves that content back out behind the placeholder (it used to be deleted
  with the element). Attribute names are those the
  HTML parser reports, lowercased; every known Confluence attribute is
  lowercase. Only `body_html` converted after #1750 holds the placeholders: a
  page synced earlier gets them when its body is next re-derived from
  Confluence (an upstream change, or a re-sync). Until then, the first PUT,
  draft publish, AI Improve Apply or newly seeded room of a lockstep page
  recovers the emoticons the matcher proves (#1953, "Carrier recovery" below);
  any other save still writes the page back without them.
- `jira`, `include`, `excerpt-include`, and `toc` all round-trip
  losslessly by stashing the original parameters on `data-*` attributes
  of the placeholder element; `htmlToConfluence` reads them back to
  reconstruct the `<ac:structured-macro>` with its parameters — `toc`,
  `code` and `status` additionally carry every direct text parameter that
  has no named attribute in a JSON `data-macro-params` (#1749). The
  anonymous `<ac:parameter><ri:page/></ac:parameter>` inside `include` /
  `excerpt-include` is emitted without an `ac:name=""` attribute to
  match the source format byte-for-byte.
- **Confluence links keep their target (#1748).** TipTap's Link mark keeps
  only `href`, `target`, `rel`, `class` and `title`, so the forward pass puts
  the whole link in the href (`core/services/confluence-link.ts`):
  `#confluence-page:<ri:content-title>`, `#confluence-attachment:<ri:filename>`
  or `#confluence-anchor:<ac:anchor>` (a link to an anchor on the page), the
  value UTF-8 percent-encoded down to `A-Z a-z 0-9 - . _ ~`, then `?` and
  `name=value` pairs joined by `&`: every other `ac:*` attribute of the
  `ac:link` (`ac:anchor`, `ac:card-appearance`, …), every other `ri:*`
  attribute of the `ri:page` / `ri:attachment` (`ri:space-key`,
  `ri:version-at-save`, …), the attachment's container as
  `<element>.<attribute>` (`page.ri:space-key=ENG`), each in source order, and
  `body=plain|rich` when the text alone would not tell the body element. The
  resource is the link's first direct `ri:*` child, so the `ri:page` inside an
  `ri:attachment` is the attachment's owner (it used to turn the link into a
  link to that page). The text is the link body, or with no body the title,
  filename or anchor Confluence shows. `htmlToConfluence` rebuilds the
  `ac:link` from the href alone, after every loop that re-parses a body: the
  title or filename first, then the carried attributes; markup in the link is
  an `ac:link-body` (its nodes move, so images inside are still converted),
  text an `ac:plain-text-link-body` in CDATA, and no body when the text is
  what Confluence shows without one. Anything else inside an `ac:link`
  (whitespace, a stray element) is dropped with it, as before; an anchor link
  without a body is the exception, since its content can only be what an
  unexpanded self-closing tag swallowed, and that moves back out. A carried
  name is an ASCII QName in the element's namespace with a local part of at
  most 64 characters (`xmlns` never is one), a value at most 1,024 characters
  that XML can hold, and an attachment's container element name (`page`,
  `blog-post`) at most 32 characters; at most 16 attributes are carried per
  element and an href is at most 16,384 characters. An attribute in the
  namespace that cannot be carried, or a container whose name is longer, is
  logged (`Confluence link attributes not carried (#1748)`, names only), never
  dropped silently. `<`, `>`, tab, LF and CR in `ac:link` /
  `ri:*` attribute values are written as character references, and the HTML
  entity `&nbsp;` as `&#160;`. An href that breaks the grammar's rules stays
  the `<a>` it is. An href written before #1748
  (`#confluence-page:<title as written>`) still converts, as a link by title
  alone — its space, anchor and other attributes were never stored (unless
  the first save of a lockstep page recovers them from `body_storage`, #1953). An older
  href that also parses as the grammar (its title made only of unreserved
  characters and `%XX`, or ending in a valid `?name=value` list such as
  `?body=plain`) is read as the grammar, because every href written since
  #1748 is encoded: the write-back and `link-extractor.ts` both take the
  decoded title first, the extractor falling back to the title as written.
  With two titles that differ only by an escape sequence (`A B`, `A%20B`)
  that is an accepted trade-off both ways: an older link to `A%20B` resolves
  to `A B` when that page exists, and a new link to `A B` (href
  `#confluence-page:A%20B`) resolves to `A%20B` when no page `A B` exists here
  (it lives in a space that is not synced, say). The incremental `LIKE` scan
  has a pattern for each shape, the encoded one escaped for `%` and `_`. A
  self-closing anchor link (`<ac:link ac:anchor="x" />`) is expanded like
  `ri:page`, with `empty-elements` also when its value holds `/>` or `>`;
  under the legacy expansion one whose value holds `/` or `>` moves what it
  swallowed back out. Clicking these links in Compendiq does not navigate (non-goal).
  A link whose body is an image (#1954) rides on the block image node: `href`,
  and for a navigable `ri:url` the class carrier as `linkClass`, read from the
  enclosing `<a>` under the Link mark's `isAllowedUri` (and
  `isConfluenceUrlClassCarrierFor` for the class) and rendered back as that
  wrapper; both are checked again at render, so a value a collaborator writes
  into the Yjs image element never renders a link the parse would refuse. The
  image still leaves its paragraph, so a body of several images, or images and
  text, is written back as one link per piece; the write-back path and the
  `ri:url` origin rule are #1955's, with no image branch. The editor, read mode
  and the collab schema share one image schema, `data-confluence-*` markers
  included. Inline code is `LinkableCode` in all three schemas (#1954): a Code
  mark that excludes only itself, so the Link mark stays on code text and a
  link whose text mixes code and prose is one link; its Yjs key stays `code`.
  Code holding a backtick inside a link is escaped link text only in Markdown
  that never reaches AI Improve (`linkedCodeAsText`); the Improve prompt, parent
  and sub-pages, and its Accept are unchanged by #1954 (D24, parity with slice A
  pinned), with slice A's limits: such a link can be lost, and a placeholder
  spelling matching a real media entry is replaced (#723, pre-existing). A line break inside a
  link survives a collaborative save: `yDocToHtml` gives a run of unmarked hard
  breaks between two text nodes with equal Link marks (every attribute, a
  missing one taking its schema default, an explicit null not) that mark
  again, so the HTML has one `<a>` and write-back one `ac:link`; a break at
  either end of a link body
  stays outside it, and two separate same-target links around a break become
  one after a collaborative session (documented limit). Deferred, unchanged
  since before #1748 (the converters and Improve keep all of these but the
  mention): on a collaborative save, a mention, status or emoticon inside a
  link is left out of it, splitting the link around it (Yjs keeps marks on text
  only). A mention
  inside a link is a nested `ac:link`, which `confluenceToHtml` unwraps by
  replacing the whole outer link, text included, with the mention (#314);
  Confluence never writes that nesting.
- **Five more link kinds, and `ri:url` links that are judged before they are
  written (#1955).** `ri:space` (`ri:space-key`), `ri:blog-post`
  (`ri:content-title`), `ri:shortcut` (`ri:key`), `ri:content-entity`
  (`ri:content-id`) and `ri:url` (`ri:value`) links used to become their text
  on import and were deleted by the next write-back. They are carried by the
  #1748 grammar under five more prefixes, `#confluence-space:`,
  `#confluence-blog-post:`, `#confluence-shortcut:`,
  `#confluence-content-entity:` and `#confluence-url:`, with the same
  parameters and caps. The grammar is pure and lives in `@compendiq/contracts`
  (`confluence-link-grammar.ts`), where both editor schemas can read it;
  `core/services/confluence-link.ts` re-exports it and is the only module that
  reads or builds link elements. Three things differ from the #1748 kinds:
  - **Body.** `body=plain|rich` is carried whenever the link has a body, and is
    the first thing reserved inside the href cap, so the body element never
    depends on comparing the text. Without a body the text is the value with
    every run of white space collapsed and the ends trimmed, or
    `(empty link)` when nothing is left (a link without text is no link in the
    editor); the label is display only and no body is written back for it. A
    body that holds only white space counts as no body.
  - **A navigable `ri:url` is a real link.** A value that is a lowercase
    `http:`, `https:` or `mailto:` URL with no white space, control or format
    character anywhere (`isNavigableConfluenceUrl`) is written as the `href`,
    and the carrier goes in `class`, the one other attribute the Link mark
    keeps. A class is a carrier only when it is one token that parses as a
    `url` carrier whose value is exactly the element's href
    (`isConfluenceUrlClassCarrierFor`); any other class is a class. Every
    other value (`javascript:`, `data:`, `vbscript:`, `file:`, a relative
    path, `HTTPS:`, an empty value, anything with a space or an invisible
    character) is the inert fragment `#confluence-url:<value>` and is never an
    href in the stored HTML, the editor, the viewer, Markdown or the Improve
    preview. The baseline manifest and `link-extractor.ts` treat the five
    kinds as links without a file and without a page.
  - **An unsafe `ri:url` needs a stored origin.** A navigable `ri:url` is
    always written back. Any other `ri:url` in the storage about to be sent is
    kept only where the origin, the storage the page holds now
    (`HtmlToConfluenceOptions.linkOrigin`, by default `previousStorage`), has
    the same link: the same resource and attributes in any order, with either
    the same body (text with white space collapsed, plus its media) or the
    same place (the task it is in and the 64 characters of text before and
    after it). Everything stored that points somewhere takes part: every
    link-like element and every `<a href>`, whatever its body, because
    body_html cannot tell the carrier of a link from a stored `<a>` with the
    same href. A link of any kind without a body of its own takes part with
    the text the forward pass shows for it (the display text of its primary
    value: a page title, a space key, an anchor, a URL), with white space
    collapsed as for an explicit body, in its body and in the places around
    it, exactly as an explicit body would; this is only evidence against a
    match, never a grant. A link whose shown text is not known (a mention, an
    unknown resource, a link not written `ac:link`, a value holding U+2329,
    U+232A or a C1 control, which the HTML reading the editor shows may read
    as another character) is never taken for one that shows nothing or for
    one that shows another text: it stands in the places around it as one
    unknown character, matches no body, and when it is missing from what is
    written, every link that could be it retargeted is not kept. A
    link in a place that holds one thing in each string, the stored one being
    a link of its target and body, is kept. A link in its stored place with an
    edited body is kept, unless the new body is that of anything stored with
    another target. A moved link with its stored body is kept, unless
    something stored with that body and another target is missing from what is
    written. A link that took the place of something stored with another
    target, one of several identical copies outside the stored place, and one
    with no match at all are not kept. With no origin no such link is kept.
  - **A link that is not kept becomes what it shows, or the write is
    refused.** The link is taken away in the document and what it shows stays:
    the nodes of an `ac:link-body`, the text an XML reader reads from an
    `ac:plain-text-link-body` (the CDATA text, not the document's text of the
    element), or the display text of the exact shape without a body. It is
    logged as `Confluence URL links without a stored origin written as text
    (#1955)`, counts only. What a link shows is not known when it is not an
    `ac:link` element, holds text or an element outside its bodies other than
    empty resource elements, or has no body with content and is not the exact
    shape; such a link is not taken away, the write is refused.
  The judgement runs on the storage string itself, last, after every other
  stage (`enforceConfluenceUrlLinkOrigin`, `confluence-url-origin.ts`). It
  reads the string with `confluence-storage-reader.ts`: a streaming XML reader
  (saxes, namespace-aware, the 248 XHTML entity names, no DOM) with fixed
  limits (8 MiB, depth 1,024, 1,000,000 nodes) that stops at its first
  refusal; the start of a tag and each attribute are charged at their own
  parser event, so a refusal leaves the rest of a tag unread. Storage format
  is XML, and JSDOM reads the same string as HTML: the
  two disagree about raw-text elements, templates, CDATA and comments. A link
  is recognised by the local name `url` in any prefix and any case; only
  `ri:url` in the Confluence namespace directly inside an `ac:link` with a
  lossless carrier can be approved. A string is not read at all only when it
  cannot hold such an element by XML's name grammar (no `<`, name characters,
  `url`, end of name). After a repair the string is serialised and read again;
  the second reading is the one that counts, and it must show the same text
  as the first. `ConfluenceStorageRefusedError` (`not-well-formed`,
  `too-large`, `too-deep`, `too-many-nodes`, `unapproved-link`; the link
  checks below add `changed-link-target` and `unverified-link-target`) is thrown:
  - when the string may hold a `url` element and cannot be read. It is left
    as it was only when a lexical scan accounts for all of it (comments, CDATA
    sections, processing instructions, end tags, start tags with quoted
    values) and finds no start tag named `url`; a `<` that opens no tag, an
    unquoted value or anything else the scan cannot account for is a refusal;
  - when the links cannot be judged within the work limit
    (`STORAGE_LINK_LIMITS.work`, steps plus characters kept), in the written
    or in the stored storage. There is no other cap: a body of any length and
    with any number of images is compared in full, and a link is never
    dropped because judging it was costly;
  - when a link that is not kept cannot be taken away without loss (above),
    is no element of the document (markup in raw text), or is still there.
  The refusal is logged once, where it is decided, with its reason only. The
  global error handler answers **422** with the reason and a message that
  says nothing was changed; the user can remove the link or the markup around
  it, or edit the page in Confluence. That a Confluence server rejects storage
  that is not well-formed XML is an assumption: it was not tested against a
  server, and nothing here depends on it. Every writer of a synced page
  (`PUT /pages/:id`, draft publish, collaborative Save, version restore,
  Improve apply) gives the stored storage as the origin and derives the
  storage once, before the intent is reserved and before any upload, then
  sends that very string; draft publish and collaborative Save pass it as
  `linkOrigin` because they keep `previousStorage` for task ids alone.
  `PUT /pages/:id` and draft publish authorize the page (active actor, the
  page's own access entries, the revision read) before they plan pasted
  images or derive anything from the stored body or draft, so a space member
  the page denies gets that denial and no refusal that describes content.
  Create and relocation have no origin. Recovery of a version restore reads a
  refusal of the recorded derivation as `intent_restore_target_changed` and
  sends nothing.
  On Improve the Markdown destination of a `ri:url` link is always its
  carrier, so a model that keeps the link returns the carrier and
  `markdownToHtml` turns a navigable one back into the real href with its
  class (`materializeConfluenceUrlLinks`). `restoreMedia` replaces a media
  token only where it stands as content (`locateMediaTokens`, parse5 source
  locations): a token spelled in an attribute value, a comment or raw text
  stays as written, so restoring media cannot rewrite an href or a class. A
  token is no placement either where a reparse would not hold what is spliced
  in at the place reported: under an element the tree builder moved (an
  element or text directly inside a table, misnested formatting rebuilt
  around a block), in a `select` (it drops every element inserted into it),
  in SVG or MathML (an inserted image leaves foreign content), and under an
  element whose own content holds a start tag the tree builder ignored (a
  cell outside a table, a `div` in a `select`: what it held stands under
  another element), also when prose around it joins into one text node whose
  source holds the tag. It stays text and the drop-guard re-appends the media.
  The forward pass reads the start tag of every link of the five kinds, and
  of its resource, as XML does (`keepXmlLinkValues`): the storage reader
  reads the stored string itself, before its CDATA is turned into text, and
  finds those tags by their ranges in it (never a comment, a
  processing instruction or raw text), and only they are spelled so that the
  HTML parser reads each value as XML reads it: `&lang;`/`&rang;` as the
  references of U+2329/U+232A, a C1 numeric reference as its own character
  (HTML would map it to windows-1252), a literal TAB, LF, CR or CR LF as a
  space (XML's attribute normalisation). Those are the places where the two
  readings of a well-formed attribute value differ in spelling. They are not
  the only way a target can change: the HTML reading of the whole page can
  still differ (two attribute names HTML folds into one; without #2147's
  `empty-elements` also a literal `/>` inside a quoted value that the legacy
  self-closing expansion takes for the end of the element), and so can a later step of the forward pass (a panel serialises
  and re-parses its body before its links are read, so a CR in a title is an
  LF in the carrier). So every writer checks at write time (owner decisions
  D19/D21, coordinator decision D20): it runs the forward pass itself over the
  stored storage with the write-back's own profile (`writeBackProfile`:
  without `nested-tasks` past 32 task-list levels, D13) and a witness. The
  first pass marks each link start tag the
  storage reader found in the stored string with its index there (a random
  attribute name); the link loop marks each `<a>` it emits for a link of the
  five kinds with whether that carrier gives back the reader's XML target of
  the same link (resource, primary value, section and every carried
  attribute). Only a marked `<a>` still in the completed result of every pass
  is an occurrence (a macro that replaces its subtree afterwards, such as a
  status, toc or jira macro, drops it), and it is faithful only if it still
  carries the carrier it was emitted with. An outgoing link that carries the
  carrier of an unfaithful occurrence is refused before any effect
  with `ConfluenceStorageRefusedError` `changed-link-target` (422, nothing
  sent, intent not reserved, draft kept; restore recovery fences it as a
  changed target). A carrier no occurrence has (a newly authored link, or
  a candidate the pass discards, such as a macro parameter) is not
  refused. When a faithful and an unfaithful occurrence carry the same
  carrier, which one the outgoing link is cannot be told: it is refused alike,
  logged with the detail `ambiguous` (a limit: the faithful one alone would be
  written). The storage reader tells a stop at a limit (`isStorageLimitStop`:
  well-formed as far as read, the rest unread and not certified) from known
  malformed input, both of the stored string itself: every occurrence from
  storage stopped at a limit has no XML target to keep and is refused with the
  limit as the reason; storage known not to be well-formed is read and written
  with the HTML values, as before #1955, and is not checked. Text, bodies and the three
  #1748 kinds keep the HTML values, as the base commit read them; the `/>`
  case is fixed by #2147 (below).
  The whole change is the storage-derivation feature `link-kinds` (#1953): a
  version restore reserved before it, or under a profile without it, derives
  the bytes of the base commit and never meets the judgement. Owner decision
  D21 (fallback after reviews r8 and r9) narrows what the `ri:url` judgement
  may grant; it does not prove that every unproven non-web occurrence becomes
  text. A stored link outside every dormant context is eligible as a source
  only if the forward pass delivered it to the editor as a link (its emitted
  anchor is still in the completed result of the same witness run as the D19
  check); one only a macro parameter or another discarded part held is a
  competitor only, matched by no written link, ordinary or dormant (a new
  template's link included), so that written link keeps its label and no
  `ri:url`. A stored link that is itself dormant (inside a template, a style,
  …) is never delivered and keeps its own round trip in its own place. An
  ordinary anchor the editor shows (`a` or `A`, `href` or `HREF`) is
  competing evidence, never a source.
  Limits, all on
  the declining side: a link the editor splits (around inline code, an image,
  a line break on a collaborative Save) keeps at most one piece as an unsafe
  (not navigable) `ri:url` link, while every piece of a navigable one is
  written; a link moved and relabelled in one save becomes text, and so may
  one relabelled next to another link with the same text; on a page that
  also stores something else showing the same text as a link (an `<a>` such
  as a hand-written `<a href="#confluence-url:…">`, an ordinary anchor in any
  letter case, or a
  link of another kind such as a page link titled like the URL), when one of
  the two is deleted, the link is still kept where it stands in its own
  stored place and that place names it alone, but a link that has moved, or
  whose surroundings changed with the deletion, becomes text, since which one
  is left cannot be told; a page link whose title, or any link or ordinary
  anchor whose own body, holds U+2329, U+232A or a C1 control is such a rival of
  unknown text, never the same body as another, and is still there only when
  it alone stood in its place, one thing is written there and that one points
  to its target (never by things pointing there elsewhere, nor from a place
  of the same signature it shares); schemes are matched in
  lowercase only, so `HTTPS://…` is an inert carrier; a stored link with more
  attributes than the grammar carries is no
  origin; raw link markup that is not the exact shape and has no body is
  refused rather than removed. A row synced before #1955 holds these links as
  text; they come back only with its next sync from Confluence (a re-sync).
  No Save and no restore turns that text back into a link: #1953 does not
  recover these five kinds.
- **Stale link carriers (#2147, design r3).** With `empty-elements` and a
  stored storage (`previousStorage` or `linkOrigin`), every outgoing link of
  all eight kinds is also checked against the stored page per occurrence. The
  write-back's own reading of the stored storage (the D19 run) records, for
  each pass, whether `legacyExpandLinear` and `expandEmptyElements` of that
  pass's own input differ (`innerHtmlOf` writes a raw `>` in a value, so a later
  pass can spell `/>` where the stored string did not). When none differs the
  readings are today's and nothing more is done. Otherwise every `ac:link`
  start tag the storage reader reads in the stored string gets a random
  occurrence attribute after its name (the `keepXmlLinkValues` mechanism,
  before either expansion; inert to both, pinned over the corpus), and the
  marked string is read twice, with the write-back's set and with the same
  set without `empty-elements`; each emitted `<a>` is tied to the occurrence
  of its `ac:link` and only those still in the completed result count (the
  D20 rule, clones keep their emission). The unsafe set U holds every legacy
  carrier of an occurrence unless today's reading of that occurrence emits
  exactly that one carrier, and every legacy carrier tied to no occurrence (an
  `ac:link` HTML reads inside a processing instruction; every emission of
  storage the reader cannot read or stopped at a limit). An outgoing link
  carrying a carrier in U is refused (`changed-link-target`, logged
  `ambiguous` when today's reading also emits it), after D19 and at the same
  points. Consequences: `body_html` a pre-#2147 reading cut is refused until
  the page is re-synced, then the faithful target saves; a carrier unsafe for
  one occurrence and faithful for another stays refused before and after a
  re-sync (remedy: edit the link in Confluence); unreadable or limit-stopped
  storage whose expansions differ refuses every such link. D19 verdicts are
  computed as before and do not read this check. Recorded sets without the
  feature run none of it.
- **Unverified link targets (#2147, opt-in).** Page relocation and version
  restore re-send existing page HTML that a pre-#2147 reading may have cut,
  and no stored storage can show it (relocation has none; a restored version's
  link may be gone from the live storage). They set
  `refuseUnverifiedLinkTargets`: with `empty-elements`, a link to a page, an
  attachment or an anchor whose primary target (`ri:content-title`,
  `ri:filename`, `ac:anchor`; never a secondary attribute) holds its own
  element's closing tag (`></ri:page>`, `></ri:attachment>`, `></ac:link>`,
  what the legacy expansion injected) is refused with `unverified-link-target`
  unless today's reading of the live storage emits that link. A genuine target
  spelled so is refused too: the remedy is a re-sync where that re-derives the
  page, otherwise editing the link in Confluence. Create, the ordinary
  writers and Enterprise AI review do not set it. Not healed by any of this:
  blocks a pre-fix reading already swallowed from `body_html` (after a
  self-closing toc, say) are missing there, and a save before the page's next
  sync deletes them upstream.
- `confluenceToHtml` terminates only when `body_html` contains no raw
  `ac:structured-macro` (#1438). Each pass uses static DOM snapshots, so
  replacing an outer macro can clone a nested macro after that nested macro's
  handler snapshot has gone stale. The converter therefore repeats to a fixed
  point while requiring the raw macro count to decrease strictly on every
  pass. A cloned macro with a dedicated handler remains raw until the next pass
  rather than being downgraded to the catch-all. No progress throws instead of
  returning partial HTML or deleting the malformed macro.
- Every macro with no dedicated handler falls through to the catch-all
  `div.confluence-macro-unknown` placeholder (#865). It also round-trips:
  `data-macro-name` restores `ac:name`, and text-valued `ac:parameter`s are
  stashed as a JSON `data-macro-params` attribute and rebuilt on write-back.
  The rich-text-body is re-wrapped; a body-less macro (rendered as the
  `[Confluence macro: name]` placeholder) is emitted without a body rather
  than embedding the placeholder text. Before #865 the reverse pass had no
  handler for this div, so opening a synced page with any unhandled macro in
  the editor and saving (or applying Improve / publishing a draft / restoring
  a version) permanently deleted the macro from the Confluence page.
- **A macro's parameters are its direct `ac:parameter` children** (#1222).
  `ac:parameter` is a direct child of `ac:structured-macro` by storage-format
  schema, so the forward pass scopes every named-parameter lookup to direct
  children. A descendant-wide search let a macro read a *nested* macro's
  parameter — an untitled `expand` took a nested expand's (or a nested `status`
  badge's) `title`, `section` took a nested macro's `border`, `column` its
  `width`, which also landed in an inline flex style — and the reverse pass then
  persisted that value onto the outer macro as a parameter the Confluence page
  never had. This was never limited to the handlers that render a body: any
  macro whose source element contains another macro could be the victim (`toc`,
  `jira`, `labels`, `attachments`, `children`, `drawio` and `status` were all
  demonstrated), and storage XHTML is API-writable, so the nesting is reachable
  even where Confluence's own editor would not produce it. Which macros could
  *donate* a value was an accident of handler order, not a rule: a nested `code`
  macro is already replaced by the time the expand branch looks, a nested
  `status` macro is not. The anonymous `<ac:parameter><ri:page/></ac:parameter>`
  inside `include` / `excerpt-include` is unaffected — it is read by walking
  `ri:page`, not by name. The fix corrects new conversions only; a stolen value
  already baked into stored `body_html` stays until that page is re-synced.
- **`ac:parameter` is expanded from self-closing form** (every name with
  `empty-elements`; in the legacy list since the #1222 review),
  and the rule above depends on it. "Direct child by schema" is only a *DOM*
  guarantee once the tag closes: a value-less parameter is empty, so an XML
  serializer may write `<ac:parameter ac:name="subtle"/>`, and under the HTML
  parser that element swallows every parameter after it — and the
  `ac:rich-text-body` — as children. So the macro's remaining parameters became
  grandchildren (dropped by a direct-child lookup, though the old descendant
  search still found them), and an empty `title` parameter absorbed the body,
  titling the section with its own opening prose. Expanding the tag closes both.
- **Dedicated handlers keep every direct text parameter (#1749).** `code`,
  `toc` and `status` keep their canonical parameters in their own attributes
  (code `language` class + `data-title`, toc `data-<name>`, status
  `data-color` + badge text) and carry every other direct text parameter
  (`collectDirectTextParams`) in `data-macro-params`. One value, one home:
  the forward pass removes a parameter from the carrier exactly when it wrote
  its canonical attribute, and the reverse pass writes canonical parameters
  first while `appendSerializedMacroParams(…, emitted)` skips a carried copy
  of any name already written — so a value the editor changes always wins.
  The code macro writes its attributes only for values they give back
  exactly — a non-empty title, a language that is one class token
  (`/^\S+$/`) — so an empty `language` / `title` stays carried and writes
  back empty (the #1227 rule). The language class is the same `\S` class in
  the reverse pass, collab-schema.ts and `TitledCodeBlock.ts` (turndown's
  fenced-code rule reads it the same way). In both editor schemas TipTap's
  own CodeBlock `language` parse (the first element child's class token)
  overrides the parse rule's `getAttrs`, so the rule's regex decides only
  when `<code>` is not `<pre>`'s first element child. Values only ever travel
  as attribute values (`body_html`) or element text (storage), which the DOM
  serializers escape (`"`/`&` in attributes, `<`/`>`/`&` in text), so a
  hostile value stays inert and intact; the storage void-element
  post-process can only rewrite `<br …>`-like text inside attribute values —
  for these macros a carried parameter *name*, as for the #865 net. On
  Improve, toc and status are frozen by `protectMedia` and keep their
  carrier; a code block keeps only its language. Parameter order is
  canonical first, then carried in source order (Confluence reads
  parameters as a map). A code macro whose language is `mermaid` is claimed
  by `mermaidBlock` (priority 200) rather than the code block in both
  schemas, so `mermaidBlock` declares the same `title` (`data-title`) and
  `macroParams` attributes. Only `body_html` converted after #1749 holds the
  carriers: a page synced earlier gets them when its body is next re-derived
  from Confluence (an upstream change, or a re-sync: **Re-sync** on selected
  pages, **Pull from Confluence…** on a page, or Settings → Spaces & Sync →
  Sync schedule → **Force Re-sync All**, all calling `POST /api/pages/bulk/sync`;
  **Sync Now** is incremental and does not refresh unchanged pages). Saving it
  before then writes back without them, except what the first PUT, draft
  publish, AI Improve Apply or newly seeded room of a lockstep page recovers
  (#1953, "Carrier recovery" below).
- `<details>` carries its producing macro's identity (#1211):
  the forward expand branch stamps the source `ac:name` as
  `data-macro-name="expand|ui-expand"` (plus
  non-`title` parameters as JSON `data-macro-params`; `title` lives in
  `<summary>` only), and the reverse pass writes that value back as
  `ac:name` — defaulting to `expand` when absent (safe for legacy stored
  `body_html` and the editor's native Expand action; its separate UI Expand
  action explicitly stamps `ui-expand`) and passing an
  unrecognised value through rather than coercing it. Without the stamp, the
  second macro mapping to `<details>` (#1129, Refined "UI Expand") would be
  silently rewritten into a native expand on the first editor save. The
  reverse loop converts sections **innermost-first** and reads only a
  direct-child `<summary>`: Confluence supports expand-inside-expand, and
  because each macro body is rebuilt by re-parsing `innerHTML`, an
  outer-first pass would ship the still-raw inner `<details>` to Confluence
  as a literal HTML element (and a summary-less outer could steal the
  nested section's title).
- **A `<details>` always carries a `<summary>`, and the title has three states
  (#1227).** Confluence distinguishes *no* `title` parameter from an explicitly
  empty `<ac:parameter ac:name="title"/>` from a real string, so `body_html`
  has to distinguish them too:

  | Confluence storage | `body_html` | back to storage |
  |---|---|---|
  | no `title` param | `<summary></summary>` | no `title` param |
  | `<ac:parameter ac:name="title"/>` | `<summary></summary>` + `data-macro-params='{"title":""}'` | `<ac:parameter ac:name="title"/>` |
  | `<ac:parameter ac:name="title">Foo</ac:parameter>` | `<summary>Foo</summary>` | `title=Foo` |

  The forward pass used to substitute the literal `Click to expand` for an
  absent parameter, and the reverse pass — which had only "is there a
  `<summary>`" to decide on — wrote that label back as a genuine parameter, so
  every write-back path put a title on a customer page that never had one. The
  reverse pass now decides on the summary's **trimmed text** (a whitespace-only
  summary is untitled; the parameter carries the untrimmed text), and consults
  the `data-macro-params` marker **exactly when** that text is blank — and only
  when its value is `''`, so a stale non-empty copy can never resurrect a title
  the user just cleared. A typed title always wins, which is why this is not
  the marker-attribute design the issue rejected.

  The invariant is that **every `<details>` this codebase produces carries a
  `<summary>`**, empty or not — `markdownToHtml`'s `EXPAND` rebuild included.
  The editor's `Details` node declares `content: 'detailsSummary block*'`, a
  *required* first child, so a summary-less section cannot parse as written:
  its body is lifted out and left as a sibling of an emptied section, in read
  view as much as edit mode, and the next save pushes that loss to Confluence.
  An untitled section shows the macro's own default label — a ProseMirror
  decoration on `detailsSummary`, rendered client-side and never stored. The
  label must render **out of flow** (`float: left; height: 0`, the same idiom
  as the paragraph placeholder): the toolbar insert drops the caret in that
  summary, and an in-flow `::before` puts the caret behind its own width —
  measured at 178px from the summary's left edge against 17px out of flow.
  Taking it out of flow costs no height, because ProseMirror's trailing `<br>`
  is what gives an empty summary its line.

  **PDF export supplies the same label from its own copy.** `pdf-service.ts`
  is server-side pdf-lib — no stylesheet, no ProseMirror — so the decoration
  never reaches it, and an untitled section printed with no header row at all.
  Backend and frontend share only `@compendiq/contracts`, so the label map is
  duplicated there deliberately; `article-extensions.test.ts` parses both
  files and fails by name when they drift.
- **Every reverse handler that rebuilds a body converts innermost-first**
  (#1216 for `<details>`, #1220 for the rest). The bodies are rebuilt by
  re-parsing the element's `innerHTML`, which produces *fresh* nodes, while the
  `querySelectorAll` snapshot driving each loop is static. An outer-first pass
  therefore left a same-class inner placeholder behind in the discarded
  original subtree — its live clone inside the new `ac:rich-text-body` was never
  in the snapshot — and shipped that clone to Confluence as a literal `<div>`
  (panels, `section`, `column`, unknown macros). Task lists corrupted instead of
  leaking: the outer handler's unscoped `li[data-type="taskItem"]` query also
  matched the nested items, so a subtask arrived twice — once as a literal
  `<ul>` inside the outer `ac:task-body`, once hoisted to a sibling `ac:task`.
  Reversing each snapshot converts the inner element in place first, so the
  outer's re-parse copies an inert `ac:` element. Two corollaries: cross-*type*
  nesting (info panel > warning panel, `section` > `column`) has a **second,
  independent** guarantee — each selector takes a fresh snapshot after the
  previous loop's re-parses — so collapsing the four panel selectors into one
  removes that guarantee and leaves the reversal as the only thing keeping
  cross-type nesting intact (consolidation *with* the reversal stays correct;
  consolidation without it is what leaks); and the `ac:layout` /
  `ac:layout-section` / `ac:layout-cell` handlers **move** child nodes rather
  than re-parsing, so they are immune and stay outside-in.
  No background repair ships with this — nothing rewrites stored pages — but a
  damaged page **heals itself on its next save**: a stored literal placeholder
  div survives the forward pass verbatim, arrives self-nested in the editor
  HTML, and the reversed loop converts it (verified for panels, sections,
  columns and unknown macros). The one exception is a duplicate sibling
  `ac:task` an earlier write-back already created: by then it is a real,
  well-formed task, indistinguishable from one the author typed, so it stays.
- **A subtask nests inside its parent, once (#1957).** The forward pass used
  the mirror image of the #1220 bug: it converted the outer `ac:task-list`
  first and took every descendant `ac:task`, so a subtask was cloned raw into
  its parent's body *and* listed beside it, and each level re-cloned the
  levels below it (17 s at 100 levels).
  `convertTaskLists` now indexes each element's nearest enclosing task list,
  task and task body in one preorder pass; a list inside the body of a task of
  its enclosing list is kept one level below and converted where it stands,
  innermost first, and each task gets its `li` once in its final list, each
  body node and `li` moving once, with the page detached from the document
  (JSDOM walks the whole subtree of a node moved in a connected tree). A move
  is one DOM call, not constant time: JSDOM still walks the moved node's
  ancestors. Lists in a list but not in a task body stay flat in source order,
  as before. Nesting applies only within `MAX_TASK_LIST_NESTING` = 32, decided
  once per document, before anything is restructured, as a pure function of
  the input, so a recorded restore derivation still reproduces its bytes. The
  count is syntactic, by one walk of the tree the pass already parses (no
  second parse, no string scan; `taskListNesting`): every task list present
  in the input — editor `ul[data-type="taskList"]` and raw `ac:task-list`
  alike, empty ones included — by element ancestry, whatever task owns it,
  whichever body a task's content is read from, and whether or not an
  enclosing macro later keeps, flattens or drops it; comments and CDATA are
  text. Write-back skips only the generated figure and table indexes it
  removes. `indexTaskLists` places tasks and plays no part in the decision. A
  list placed directly in a list therefore counts toward the limit even though
  it stays flat within it. It may overcount the output,
  never undercount it; an overcounted page takes the pre-#1957 path, whose
  bytes and task ids are those of `bff6d4ec`. Write-back's decision
  (`writeBackProfile`) is shared by `assignTaskIds`, so draft publish,
  collaborative Save, PUT and a direct `htmlToConfluence` derive a page with
  the same profile; a task write-back drops (in a generated index) can still
  get different ids from the two-step writers, which number it before the
  index is removed, as before #1957. Deeper, the page converts exactly as
  before #1957 on both passes (the
  pre-#1957 forward loop; write-back reads the stored tasks with it too):
  nothing is refused, sync, history, Save, draft publish and restore behave as
  before, and such a page keeps the duplicated pre-#1957 shape — #1957 is not
  fixed for it. The number comes from the reverse pass, whose per-level
  re-parse makes it superlinear: with a status and a toc macro in every task
  it writes 32 levels in about 0.2 s, 64 in 1.5 s and 100 in 5–10 s, while
  both TipTap schemas and the collaborative document stay under 0.2 s at 100.
  Known limit, inherited and unchanged: the JSDOM parse every conversion
  already starts with costs more than linear time in the nesting depth (an
  ancestor walk per inserted node), and the limit is decided on that parsed
  tree, not before it.
  The editor schemas read a task item's content the way write-back does
  (`taskItemContent`): from TipTap's `label` + `div` only when the `li` is
  exactly that, else from the `li`. TaskItem's stock `querySelector('div')`
  took the first `div` at any depth, so a block macro in a task or subtask
  replaced the whole task in the editor. The content is parsed as if its first
  paragraph were already there, so a body that opens with a block stays in its
  task behind an empty first paragraph instead of being pushed out of the
  list. Rows synced before #1957 keep their duplicated `body_html` until the
  next sync, and the restore derivation keeps the old loop for intents
  reserved without the `nested-tasks` feature (#1953).
- **A task keeps its Confluence id (#1751).** Confluence numbers a page's
  tasks and needs the numbers unique within the page: two tasks that share an
  `ac:task-id` check and uncheck together (Atlassian KB "Checking/unchecking
  a Task Item in a page causes other Tasks Items to trigger the same
  behavior"); it keeps the number as a 64-bit integer. The forward pass
  copies a task's own `ac:task-id` (its direct child, trimmed, canonical
  decimal of at most 2^63 − 1, `isConfluenceTaskId`) into `data-task-id`;
  anything else is not carried and its task counts as new. `taskItem`
  declares it as `taskId` in both TipTap schemas (`ConfluenceTaskItem` in
  collab-schema.ts and in article-extensions.ts, which the editor and read
  mode register), with `keepOnSplit: false` so Enter starts a new task. Every
  write-back over an existing page passes the page's stored storage
  (`body_storage`) — PUT, collaborative Save, draft publish, version restore,
  AI Improve apply — and `htmlToConfluence` decides every id before its
  innermost-first loop, in document order: a task keeps the id it carries,
  and when several tasks carry one id (pasted from another page, or
  duplicated) the one whose own text is the stored task's keeps it, else the
  first; a task without an id takes the id of the first stored task nothing
  claimed whose own text it repeats exactly; every other task gets the next
  free number above every id in the document and in the stored storage, so a
  task deleted in the same write never lends its number (past 2^63 − 1, the
  smallest free number). Only on a page synced before #1751 (`legacyTasks`)
  do the tasks left then take the stored tasks left, in document order, when
  they are as many, and a task without an id with a stored task's text goes
  before a pasted carrier of that id. Callers decide it from the page's
  stored state, never from the HTML being written: the stored `body_html`
  holds tasks and none carries an id (`hasOnlyUncarriedTasks`); for a
  collaborative Save, whose room rewrites `body_html` every 2 s, the room's
  collaborative document lacks the `confluenceTaskIds` flag of its
  `compendiq.meta` Y.Map, which is set when the document is seeded or reset
  from HTML whose tasks carry ids and by every settled Confluence commit that
  wrote task ids, in the transaction of its post-commit task-id marks (with
  no marker when every task already carried its id, a `task_ids` message with
  no entries). AI Improve apply never pairs. The same input always gets the
  same ids: publishing a version restore re-derives the storage, with the
  same stored page, and compares digests (`page-put-intent-reconciler.ts`),
  which per-call random ids made fail. That derivation is also pinned across
  releases (#1953): a change to what write-back derives from existing HTML is
  a named feature in `storage-derivation.ts`, the restore intent records the
  names in force, and recovery derives with that record, an intent without
  it with none. PUT, restore and Improve apply store a
  body re-derived from the storage Confluence returns, so the ids come back
  with it. The two writers that keep their own HTML store the ids they wrote:
  draft publish stores `assignTaskIds`' HTML as the live body, and a
  collaborative Save sets them on the room's task items by Yjs identity once
  its intent settles (`markWrittenTaskIds`, the #1764 pattern: in place in
  the owning room, over Redis to the pod that owns it, and in the persisted
  document). The task body is the content `div` TaskItem serializes, not its
  `<label><input type="checkbox">` chrome, which every editor save used to
  write into `ac:task-body`; any other `li` shape is copied whole, so a body
  polluted that way heals on its next save. Not covered: the AI Improve path
  carries no ids (turndown writes `- [ ]` / `- [x]`), so on apply only tasks
  whose text is unchanged get theirs back and a reworded task gets a new id;
  in the first save of a page synced before #1751, a task typed in place of a
  deleted one takes its id when the counts match, and an edited task gets a
  new id when they do not; when two tasks carry one id and neither has the
  stored task's text, the first keeps it; and the editor PUT, draft publish
  and restore decide from the stored `body_html`, so after an unsaved
  collaborative session, or a local-only edit, that replaced every task, the
  next such write pairs those tasks with the stored ones once.
- **Refined's "UI Expand" is the second macro on `<details>` (#1129).**
  `ui-expand` comes from the Refined Macro Toolkit and is a different macro
  from Atlassian's native `expand`, not a rename. Verified against a
  Confluence DC 9.2.19 instance with the app installed: the key is bare
  `ui-expand` (the `rw-ui-expands-macro` / `rw-expand` spellings in Refined's
  own docs are their **Cloud** renderer's internals and never appear in DC
  storage format), and the element shape is identical to the native macro — a
  `title` parameter plus `ac:rich-text-body`, flat siblings rather than a
  container macro. It differs in exactly one thing: an `expanded` parameter
  for a default-open section. That maps to the `<details>` `open` attribute
  and lives **there only** — the forward pass deletes it from
  `data-macro-params` the way it deletes `title`, so a user toggling the
  section in the editor cannot leave a stale copy riding along beside the
  attribute. Write-back emits the parameter **only when open**: DC omits it
  entirely on a collapsed section rather than writing `expanded=false`, so
  emitting one would hand every collapsed section a parameter it never had.
  The mapping is keyed on the macro name, so `open` on a *native* expand stays
  inert — Atlassian's macro has no such parameter, and the editor both forces
  every `<details>` open in edit mode and toggles the attribute on a summary
  click, so an `open` native section is reachable and must not fabricate one.
  Authors can create either identity from the editor's Insert menu; the UI
  Expand action stamps `data-macro-name="ui-expand"` and starts collapsed.
  In read mode summary activation toggles only the rendered `<details>` DOM,
  leaving the ProseMirror document and stored default-open state unchanged.
  Refined's bodies carry its own classed markup (`ordered-list top_level`,
  `rw_adf_text_strong`); that rides through as ordinary body HTML, but we have
  no rule for those classes, so `rw_adf_text_strong` renders as plain text
  rather than bold.
- **`<details>` survives the Improve path two different ways (#1221).**
  Left alone, the section was flattened into bare paragraphs — `<summary>`
  became prose, the `data-macro-name` stamp was lost, and `htmlToConfluence`
  rebuilt no macro, so applying an Improve **permanently deleted the expand
  from the Confluence page**. Stage 1 (#1225) stopped that by freezing every
  `<details>` opaquely via `MEDIA_SELECTOR`; stage 2 keeps that freeze only
  where a boundary token cannot survive and lets everything else round-trip
  as tokens:
  - **Unconstrained (the common case): `[[[EXPAND …]]]` boundary tokens.**
    `htmlToMarkdown({ layoutTokens: true })` wraps the section and leaves its
    body as ordinary Markdown, so **AI Improve rewrites prose inside
    collapsible sections again**. Grammar and rebuild rules are in the
    boundary-token section below.
  - **Inside `td`/`th`/`li`/`blockquote`/`div.panel-*`: still frozen whole.**
    Exactly the constraint legacy `section`/`column` wrappers have
    (`isFrozenExpand` mirrors `isFrozenLegacyWrapper`): `markdownToHtml`'s
    token normalization forces every token onto its own paragraph, which would
    rip it out of the containing construct — a token inside a GFM table row
    splits the row and leaks `| … |` as literal text. Those sections keep the
    stage-1 behaviour, i.e. **their bodies are not improvable**, and a model
    that drops the placeholder entirely is caught by the apply route's
    drop-guard, which re-appends the section at the end of the body:
    preserved, but relocated.
  - **Any shape whose token sequence would be rejected: also still frozen.**
    Not a list of classes — `expandTokenizesCleanly` asks the *same*
    `layoutOpenAllowed` predicate that will judge the sequence later, walking
    the expand's enclosing wrappers and its whole subtree. A shape it cannot
    prove tokenizable keeps the opaque freeze. This covers an expand
    *containing* a modern `ac:layout` grid, a bare `column` macro (Confluence's
    Column is not schema-bound to Section, so `expand > column` is real
    content) or a stray layout cell, and an expand *sitting inside* a layout
    wrapper, where an `EXPAND` may not open. Each of those would otherwise emit
    a sequence `rebuildLayoutStructure` rejects, after which the all-or-nothing
    drop-guard strips *every* token and the section is flattened away — on a
    model echo with no mangling at all. A hand-maintained class list was tried
    first and missed `div.confluence-column`; deriving the answer is what makes
    the freeze and the rebuild unable to disagree.

  `details` is deliberately **not** added to `CONSTRAINED_ANCESTOR_SELECTOR` —
  once an expand's boundary is a token, its own body is ordinary Markdown, so
  nesting inside one constrains nothing (an expand inside an expand tokenises
  at both levels). Freezing is decided per section rather than inherited: an
  unconstrained expand containing a table cell containing another expand
  tokenises the outer one and freezes the inner. Media inside an unconstrained
  section now gets **its own** media token rather than riding inside one
  capture of the whole section. Non-Improve flows never call `protectMedia`
  and never request `layoutTokens`, so they still flatten `<details>` as
  before.

  Neither stage repairs pages already written back with their expand sections
  flattened — this is **prevention only**.
- **Editor schema must stay in sync with these placeholders (#857).**
  The round-trip only holds if the TipTap ProseMirror schema has a node
  whose `parseHTML` matches each placeholder (`panel-*`,
  `confluence-toc`, `confluence-jira-issue`, `confluence-include-macro`,
  `confluence-labels-macro`, `confluence-macro-unknown`,
  `confluence-user-mention`, `confluence-emoticon`) and whose `renderHTML` re-emits the same
  class + `data-*` attributes. The `details` node likewise declares
  `macroName`/`macroParams` (#1211) — ProseMirror serializes only declared
  attributes, so dropping those declarations silently reintroduces the
  rewrite bug. `confluenceToc`, `confluenceStatus`, the code block
  (`TitledCodeBlock`) and `mermaidBlock` declare `macroParams` in both schemas
  for the same reason (#1749), and so does read mode's own code block in
  `ArticleViewer.tsx`: read mode never saves, but ProseMirror serializes a
  copy with the viewer's schema, and a block copied from the read view is
  pasted into the editor and written back. `collab-schema-parity.test.ts` is
  one-way — it fails when the collab schema lacks an attribute the frontend
  declares — so the frontend declarations are pinned by their own editor and
  viewer tests. ProseMirror silently unwraps any element
  with no matching parse rule, so a placeholder the editor doesn't know
  about is dropped from `getHTML()` and then permanently deleted from the
  Confluence page on the next save. The edit-mode schema
  (`Editor.tsx`) and the read-only schema (`ArticleViewer.tsx`) both draw
  these nodes from `article-extensions.ts` — any new converter placeholder
  must be registered in **both** editor extension lists.

## Uploaded documents → text (#1131 / #1132)

`POST /api/llm/extract-document` turns an uploaded file into LLM reference
material. It is the one entry point behind both the AI-Improve and AI-Generate
upload zones; the per-format rules live in
`backend/src/core/services/document-extractor.ts`.

| Type | Extraction | Content check (the client's `Content-Type` is never trusted) |
|------|------------|--------------------------------------------------------------|
| `pdf`  | `unpdf` → plain text + page count | leading `%PDF-` |
| `docx` | `mammoth` → HTML → `htmlToMarkdown()` | `PK\x03\x04` **and** a `word/document.xml` entry |
| `odt`  | `content.xml` → ODF `text:*` walk → Markdown-ish text | `PK\x03\x04` **and** a `mimetype` entry equal to `application/vnd.oasis.opendocument.text` |
| `rtf`  | control-word scan → plain text (`\uN` replaces its `\ucN` fallback; `\'hh` decoded in the `\ansicpgN` code page, windows-1252 by default; raw CR/LF ignored) | leading `{\rtf` |
| `md` / `txt` | read directly | UTF-8 decodes losslessly **and** carries no NUL byte |

The filename extension states only what the caller *claims*; the sniffed format
decides, and a disagreement is a **415** (`md` and `txt` are interchangeable
because their bytes are identical). Extracted text is discarded after the
response — nothing is persisted. Every format then passes through
`sanitizeLlmInput()`, emitting `PROMPT_INJECTION_DETECTED` on a hit, and every
successful extraction emits `DOCUMENT_EXTRACTED`.

**Zip-container bounds.** Accepting `docx` and `odt` means accepting zip
archives, so `ZIP_LIMITS` caps them before anything is inflated: ≤ 512 entries,
≤ 20 MB per entry, ≤ 40 MB in total, and ≤ 200x expansion (the ratio is only
enforced above 1 MB, where it is meaningful). Those caps read sizes the archive
declares about itself, so `docx` extraction additionally repacks the entries
fflate already decompressed into a **stored** archive before handing them to
`mammoth` — mammoth's own inflater is unbounded and outside our reach, and the
repack leaves it nothing to inflate.

ODT `text:s` expands `text:c` spaces (one when omitted), alongside tabs and
line breaks. The combined expansion and original body are bounded by the
existing 20 MB entry limit; excessive counts fail extraction with 422 rather
than allocating an unbounded string.

The `content.xml` reader is one linear pass that tracks element depth. Each
`text:p` / `text:h` becomes one line: `#` per outline level, `- ` for a
paragraph directly inside a list item, an empty line for an empty paragraph. A
paragraph nested inside another — a footnote or endnote body, a frame's text
box — splits it in document order: the text before it, the nested lines, then
the rest of the outer paragraph on a new line (#1734). Comments
(`office:annotation`), forms, binary data and the rendered footnote mark
(`text:note-citation`) are dropped, and so is the whole `text:tracked-changes`
subtree: text deleted under change tracking is not extracted, inserted text is
(elements are resolved to the OpenDocument namespaces per element from the
`xmlns` declarations in scope, so another prefix or a default namespace is
recognised; `text:`/`office:` that nothing declares read as ODF, #2113).
At most 64 paragraphs are tracked open (deeper ones join the
innermost), character references are decoded once with invalid code points
read as U+FFFD, and no DTD is loaded or interpreted and nothing a declaration
holds is read: a declared entity is never expanded.

**Where the text goes.** The response is never persisted; the frontend holds it
and sends it back on the *next* LLM call, as a dedicated bounded field of that
call's request:

| Surface | Field | Cap | Merged into |
|---------|-------|-----|-------------|
| Docked assistant → Improve chip | `ImproveRequest.referenceText` (#1131) | 200K by schema, 80K to the model | the **user** turn, under an `## Attached reference document` heading |
| `/ai` → Generate | `GenerateRequest.documentText` (#1132, `pdfText` before it) | 200K by schema, 80K to the model | the **user** turn, under `## Source Document` |

Each is sanitized on its own and audited under its own field name. Neither goes
near `ImproveRequest.instruction`: that field is capped at 10K and is appended
to the *system* prompt, so a real document would overflow it and arrive
carrying a directive's authority.

Both fields are **format-blind**: extraction has already sniffed the bytes and
decoded them to prose, so `/llm/generate` and `/llm/improve` cannot tell a PDF
from an ODT and neither branches on format. Generate's document-source system
prompt is `generate_from_document` (`generate_from_pdf` before #1132; safe to
rename because it is absent from `CUSTOM_PROMPT_KEYS`, so no user override for
it can exist).

One frontend component serves both —
`frontend/src/shared/components/upload/DocumentUploadZone.tsx` over
`useExtractDocument()`. Its `formats` prop decides which formats a surface
offers and derives every string it renders. Both surfaces now take the default,
all six, so both say "Only PDF, DOCX, MD, TXT, RTF and ODT files are accepted";
pass a one-format list and the same component says "Only PDF files are
accepted" instead. `totalPages` is PDF-only, so the preview card prints the
format's name for the other five rather than a page count they do not have.

## Markdown import (#1133 / #1178)

`POST /api/pages/import/preview` is a **conversion, not a create**: it parses
YAML front-matter, runs `markdownToHtml()`, sanitizes, and returns
`{ title, bodyHtml, labels }`. It persists nothing — the New Page form loads
the result into the editor the way "Use Template" does, and the normal
`POST /api/pages` create saves it with the space, parent and visibility the
user chose. `markdownToHtml` has no frontend counterpart, so the conversion
cannot move into the browser.

**Front-matter is matched against what editors actually write.** Failing to
match is silent — the `---` block falls through to the body and renders as an
`<hr>` plus an `<h2>` of the raw YAML, while the import still reports success
and the title and labels are gone. So `parseFrontMatter` strips a leading UTF-8
BOM (which otherwise sits in front of the first `---` and defeats `^`) and
accepts CRLF as well as LF (the `\n`-only pattern meant no Windows-authored
file ever matched). The body is returned with its own line endings untouched.
Labels come from `tags` (or, when that is not a list, `labels`), written either
inline (`[a, b]`) or as a YAML block list (`- a` lines under a top-level key);
the block form used to be dropped silently (#1753). A block list under any
other top-level key stays under that key and never becomes labels. An indented
key opens no list (its dash lines are ignored) but is still read as a top-level
key, as before #1753 — so a nested `tags:` replaces a top-level `tags` list
with `''`. A scalar `tags: ops` is not a label either.

**Nothing imports to nothing.** Whitespace-only Markdown is rejected by the
schema, and a conversion that yields an empty `bodyHtml` — a file that is only
front-matter, or whose body the sanitizer stripped — is a **422**. An
unexpected throw anywhere in the conversion is also a 422 naming what to try,
not a 500 saying `Internal Server Error`.

**Task lists and list numbering survive (#1752).** `markdownToHtml()` renders
GFM task items (`- [x]` / `- [ ]`, under any list marker) as the editor's own
task markup, `<ul data-type="taskList"><li data-type="taskItem"
data-checked="true|false">`, instead of marked's `<input type="checkbox">`,
which neither TipTap schema parses. A list that mixes task and plain items is
split into consecutive runs: a task list holds task items only, and
`htmlToConfluence` rebuilds `ac:task-list` from `li[data-type="taskItem"]`
alone, so a plain item left inside one would vanish on write-back. A task item
whose content holds a `<div>` stays a plain item with its `[x]` / `[ ]` kept
as text. The rule dates from TipTap's stock TaskItem, which parsed its content
from the first descendant `div` and dropped the rest; since #1957 both schemas
read a task's content the way write-back does and keep such a block, and the
fallback is unchanged only to keep this path's output stable. That covers raw HTML (`<div/>`
included), a draw.io fence, and — on AI Improve Accept, which passes its
protectMedia map as `protectedMedia` — a placeholder whose original HTML holds
a div (a draw.io or mermaid diagram, a macro placeholder). Inline placeholders
(an assignee mention, a status lozenge, a Jira link, an image) hold no div, so
their tasks stay tasks. A plain run of an ordered list keeps its number through
`start`; a task run has no numbering in either schema or in `ac:task-list`. No
task id is emitted — a converted task is new. Lists without a task item render
exactly as before. The conversion is in `markdownToHtml`, so it holds for every
caller: AI Improve Accept now brings a page's task list (which `htmlToMarkdown`
writes as `- [x]` / `- [ ]`) back as `ac:task-list`, mentions, status lozenges
and Jira links inside its tasks included, instead of a bullet list with raw
`<input>` elements in the stored body, and the retrieval-eval seeders store the
same markup. The import sanitiser admits exactly `start` and `type`
(`OrderedList`), `data-type` and `data-checked`, `data-diagram-name`
(draw.io, below) and, on `th`/`td` only, `align` (GFM column alignment, below), by name.
`ALLOW_DATA_ATTR` stays `false`, so every other
`data-*` attribute is still stripped, and `<input>` is never admitted.

**Table column alignment survives (#1956).** marked emits `align="left|center|right"` on
every cell of an aligned GFM column. The sanitiser keeps it on `th`/`td` only (a post-pass
after DOMPurify: `ALLOWED_ATTR` is global), lower case, with those three values; the schemas
(`ConfluenceTableCell`/`ConfluenceTableHeader`) parse it, together with a stored inline
`text-align` style, into the cell's `align` attribute and render it back as `align="…"`.
Write-back (storage-derivation feature `cell-align`) writes `style="text-align: X;"` and
`confluenceToHtml` appends `align` beside a plain stored style, so a Confluence cell
round-trips byte for byte; a style that mentions `text-align` always decides and an
ambiguous one (duplicate, quoted, custom property, upper-case property, a priority other
than a lower-case `!important`, a bracket, brace or unbalanced parenthesis, over 1,024
characters) means no alignment and is never rewritten. #1956 makes no change to the AI
Improve chain (decision D15; pinned against the slice base for aligned and unaligned
tables). Through AI Improve, alignment survives as far as the stock GFM table rule
expresses it, i.e. per column from the header row; when the stock rule emits a GFM table, a
body cell aligned differently from its column header takes the header's alignment on Accept
(when it keeps the table as raw HTML, the cell keeps its own alignment on an unchanged
echo); whatever the stock rule mangled before this change (a pipe inside a cell, a table
inside a panel) it still mangles.
Markdown → HTML → Markdown keeps the column alignment.

**Draw.io placeholders keep their name (#1754).** `markdownToHtml()` turns a
` ```drawio ` fence into `div.confluence-drawio[data-diagram-name]`, and the
import sanitiser admits `data-diagram-name` by name, so the editor parses the
node with its `diagramName`, the Create Page save keeps it with the
`drawio-preview-unavailable` marker, and the Confluence write-back names the
diagram instead of the fallback `diagram`. The attribute is also URI-safe
(`ADD_URI_SAFE_ATTR`, the way DOMPurify treats `alt` and `title`): its scheme
check would drop a name such as `Network: DMZ`, and no consumer uses the name
as a URL — the editor and read view show it as text or pass it through
`encodeURIComponent`, the backend through `safeAttachmentPath`. `htmlToMarkdown`
writes a name-only placeholder's name raw inside its ` ```drawio ` fence, so the
import drops a name that contains a line break or another control character, or
that marked reads as a closing fence (three backticks followed only by backticks
or tildes); it drops an empty or whitespace-only name too, which `htmlToConfluence`
would write as an empty `diagramName`. Such a placeholder imports nameless. A
fence's `data-drawio-source` and `data-drawio-xml` are still stripped with every
other `data-*` attribute (`ALLOW_DATA_ATTR` stays `false`): the source locator
names another page's attachment, and the inline XML would reach the same-origin
draw.io editor unvetted. The name is what the existing lookups resolve once the
page has that attachment (read mode's Edit Diagram, `materializeDrawioPreviews`
after a Confluence write); the import itself creates none.

**Four size limits, deliberately ordered so the app is always what rejects.**
Each layer clears the one below it, so a user never meets a limit that cannot
explain itself:

| Layer | Limit | Unit | Why this value |
|-------|-------|------|----------------|
| nginx edge (`frontend/nginx.conf`, `location ^~ /api/`) | `44m` = 46,137,344 | bytes (nginx's `m` is binary) | Sized to the **largest** `bodyLimit` behind the location — the draw.io attachment route's 40 MiB, not import's 8 MiB — because an edge below any one route's limit makes nginx the binding constraint for that route. Unset it defaults to **1 MB** and answers with an HTML 413 naming nginx's rule, not the app's. |
| Fastify route `bodyLimit` | 8 MiB | bytes | Fastify's default is 1 MiB, which is *below* what a document at the schema limit can serialise to. Worst case is ~6 MB: `JSON.stringify` spends up to 3 bytes of UTF-8 per UTF-16 code unit, or 6 when it has to escape one. |
| `ImportMarkdownSchema` | 1,000,000 | **characters** | The limit the user is told about. Its message is the one worth reaching them. |
| Client precheck (`NewPagePage.tsx`) | 4 MB, then 1,000,000 chars | bytes, then characters | Refuses an oversize file without a round-trip. Bytes first so a huge file is never read into memory just to be counted. |

The units differ on purpose and the gaps between the layers exist because of
it: 1,000,000 characters of Markdown is up to 3 MB of UTF-8 and ~6 MB of
JSON-escaped request body, so an edge limit set to the same *number* as the
schema would still refuse files the schema accepts.

The edge is shared, so it is **not** sized for import. `location ^~ /api/`
also carries the attachment routes, whose payloads are base64 inside JSON and
so a third larger than the binary they carry: a local attachment at its 25 MB
cap is 34,952,536 bytes on the wire, and a draw.io save carries a 10 MB PNG
plus 25 MB of XML in one body — 40,195,416 bytes. `nginx-api-body-limit.test.ts`
parses every `bodyLimit` out of the backend route modules and fails if the edge
drops below any of them, so raising a route's limit past the edge is caught
here rather than in production.

## Notion import (#1459 / #1464)

Selective Notion migrate is a **conversion into the existing three forms**,
not a fourth editor format and not a `pages.source = 'notion'` row.
`convertNotionBlocks()` in
`backend/src/domains/knowledge/services/notion-block-converter.ts` takes
already-fetched Notion block objects (nested `children` attached by the
caller) and returns sanitized `body_html`, `htmlToText()` `body_text`, image
and PDF download intents, and a skip report. It never calls `api.notion.com`, and that
is enforced rather than asserted: `backend/eslint.config.js` restricts the
global `fetch` and any HTTP-client import in that one file, so a violation fails
lint instead of slipping past a regex over the module's own source.

`notion-import-service.ts` (#1465) plans page and database identities together
before creating **standalone** pages. The selected root keeps its body and
database/page parents are allocated before children. Actual `child_page` and
`child_database` blocks expand owned descendants; ordinary links and mentions
do not. An owner-scoped advisory lock protects overlapping discoveries alongside
the selected-ID locks. UUID case and hyphens are normalized; titles never identify
duplicates. Every planned result, including discovered failures, is stored on
the per-user import job (`GET /api/notion/import/status`) after
`POST /api/notion/import` returns 202 — audit, cache invalidation and the
result screen read that status, not the POST. Start is `SET NX` with a
10-minute safety TTL; renew, release and terminal status are Lua
compare-and-swap on the lock token. A missing Redis key is idle.
The POST used to wait for every paced Notion call inside one HTTP request;
nginx `proxy_read_timeout 300` then answered 504 while the importer kept
running. Later UI batches merge results
by normalized identity. Images and PDFs are written through `putLocalAttachment`; the
converter only spells the URL the store already serves:

`buildPageImageUrl({ source: 'local', pageId, key, pageSource: 'standalone' })`
→ `/api/local-attachments/{pageId}/{file}`.

Import lookup, live picker overlay, normalized unique index and restore clash
admission share one identity: same owner, source standalone, nonNULL Notion
token, not trashed. Remote discovery metadata remains cached; live markers
are applied once after the cache hit/miss path and never written back into
metadata storage. Both relocation directions atomically drop the binding while
retaining page PK/dependencies; exact operation-owned rollback can restore
ignored legacy Confluence metadata. A re-import receives a fresh standalone PK.

| Notion block | `body_html` |
|--------------|-------------|
| `heading_1` / `heading_2` / `heading_3` / `heading_4` | `<h1>`–`<h4>` (toggleable headings also emit nested children) |
| `paragraph` | `<p>` (nested children follow the paragraph) |
| `bulleted_list_item` | `<ul><li>` (consecutive items grouped; nested children stay nested) |
| `numbered_list_item` | `<ol><li>` |
| `to_do` | `<ul data-type="taskList"><li data-type="taskItem" data-checked>` |
| `quote` | `<blockquote>` |
| `callout` | `<div class="panel-info\|note\|warning\|tip">` (same panel classes as Confluence info/note/warning/tip) |
| `code` | `<pre><code class="language-x">` |
| `divider` | `<hr>` |
| `table` + `table_row` | HTML `<table>` (`has_column_header` → `<thead>` / `<th>`) |
| `image` | `<img src="/api/local-attachments/…">` plus an attachment intent (bytes are fetched later). Stored filename is `{notionBlockId}-{basename}` so two `image.png` blocks cannot collide. `sourceUrl` must be `http(s)`; other schemes are skipped |
| `pdf` | `<p><a href="/api/local-attachments/…">` plus an attachment intent. Label is the caption, else the filename. `sourceUrl` must be `http(s)` |
| `file` | Same as `pdf` when the Notion `name` or URL pathname ends in `.pdf`. Other file types stay omitted |
| `child_page` | One existing `div.confluence-children-macro` per parent for successfully imported direct children (`data-depth="1"`, `data-sort="title"`). Nested columns share that one list. Nonchild or unavailable pages remain links |
| `link_to_page`, page mentions | `<a href="/pages/{id}">` for imported identities, otherwise the Notion URL. These references never create or reparent articles; database links stay Notion URLs |
| `column_list` / `column` / `toggle` / `synced_block` | **transparent**: nested supported blocks import; the wrapper itself is not recreated. A `child_database` inside one is enumerated and rendered like any other |
| `child_database` | Property-only rows become a plain `<table>` in the host, with an optional `<h3>` title. Article-bearing inline databases without their own body place row articles directly below the host and use Child pages. Wiki databases and databases with a body retain their own article below the host; their rows stay beneath it. A table is rendered only at its owning article, never both host and container. A **Board** layout is omitted from the host body — never a table, never a Kanban — and its cards import as articles under a parent named after the containing Notion page |
| `unsupported` (buttons, boards/whiteboards, …), `meeting_notes`, `video`, and any other unmapped type | **omitted** — listed in `skips`, no stub, no flatten |

Rich-text annotations map to `<strong>` / `<em>` / `<del>` / `<code>` / `<a>`.
HTML is sanitized with `isomorphic-dompurify` at the same XSS bar as Markdown
import (script tags and `javascript:` URLs stripped). A skipped or unselected
Notion item is never rewritten to an internal page link.

### Two database shapes (#1465)

A Notion **Board** is not a third shape. It is incompatible: the database is
not imported, Compendiq does not grow a Kanban, and selected row pages import
as articles under a parent article named after the Notion page that contains
the board.

A Notion database reaches Compendiq as one of two shapes, chosen per database
by `databaseModes` on the import request (`skip` writes nothing at all):

- **`table`** — `readFlattenableRows()` probes rows until one carries a body —
  the first such row already refuses the flatten, and each probe is a paced
  Notion request — then `renderDatabaseTable()` renders the properties. Rows it
  paged are handed back so a downgrade to articles places them without a second
  `queryDatabaseAll`. An embedded database without
  its own body folds into the parent article; no database or row article is
  created for that table, including rows sent in a later request batch. Without
  an imported host, a standalone database owns its table article. A database
  with its own body retains that body and owns its table rather than duplicating
  the table on its parent.
- **`pages`** — wiki databases retain a container article, including any home
  body. Databases found in a selected body's `child_database` blocks enumerate
  their rows. A database selected on its own in Pages mode retains the
  selected-row scope. A row with content or an unreadable body must never be
  flattened away: media, child pages, visible text, nested blocks and `has_more`
  all count as content during the eight-block probe.

**Folding is the default for an embedded database, never an override of a
stated mode.** An embedded database with no body of its own and no mode on the
request folds into its host — property-only rows as a table, article-bearing
rows as children of the host, with no empty container in between. An
**explicit** `pages` mode keeps that database's own article with its rows
beneath it, host or not, and skips the flatten probe entirely: the picker
renders a Table | Pages | Skip control for every selected database
(`requestDatabaseModes` sends the effective mode for each one), so treating
"appears in a host body" as `table` made that control decorative on every
nested database.

Explicit `skip` modes travel even without a selected database ID, preventing
body discovery from importing an excluded database. Existing completed article
bodies are unchanged unless `overwriteExisting` is requested; hierarchy can be
repaired independently. Previously imported row articles are not automatically
deleted when a database now folds into a table.

**Discovery is bounded.** `NOTION_DISCOVERY_LIMIT` (2000) caps the pages one
request may pull in beyond its own selection; past it a discovered page is
reported as `skip` with `NOTION_DISCOVERY_LIMIT_REASON` rather than imported
silently or dropped. An explicitly selected id is never refused, and the run is
idempotent, so selecting the refused branch directly finishes it.

`renderDatabaseTable()` is the **single** table builder. The inline
`child_database` block renderer and the top-level `table`-mode import both call
it, so a database nested in a page body and one flattened on its own produce
identical markup.

Rows are enumerated with `client.queryDatabaseAll()`
(`POST /v1/databases/{id}/query`, valid on the pinned `2022-06-28` version and
paginated to exhaustion). It replaced a workspace-wide `search()` filtered by
`parent.database_id`, which read only the **first** page of results: any row
past the first 100 search hits was silently dropped from the rendered table.

## Why store three forms?

- **`body_storage` (XHTML)** — lossless round-trip with Confluence; any
  future write-back needs the exact original serialization.
- **`body_html`** — what the viewer and TipTap editor consume; already
  sanitized so we don't run the converter on every render.
- **`body_text`** — the visible text: tags stripped, character references
  decoded once by the HTML parser (an escaped example `&amp;lt;br&amp;gt;`
  stores `&lt;br&gt;`, #1735), whitespace collapsed by `htmlToText`; the input to the
  PostgreSQL `tsvector` column for hybrid search (and to snippets and the
  embedding coverage probe's length check).

Markdown is regenerated on demand because (a) LLM prompt sizes vary by
model so partial/windowed serialisation is common, and (b) the conversion
is cheap compared to the LLM call itself.

### Embedding input is Markdown, not `body_text` (#1265)

`embedPage` chunks `htmlToEmbeddingText(body_html)` — `htmlToMarkdown` with a
plain-text fallback — **not** `body_text`. `chunkText` splits on Markdown atx
headings (`^#{1,6}\s`) and blank-line paragraph boundaries, and `htmlToText`'s
whitespace collapse (`replace(/\s+/g, ' ')`) destroyed both: every page
≤ `CHUNK_HARD_LIMIT` (6,000 chars) embedded as ONE chunk, longer pages split
at arbitrary word boundaries with no overlap, and `section_title` chunk
metadata always equalled the page title — the structure-aware chunking was
dead code from the day it shipped. Stored `chunk_text` is Markdown-shaped as a
result (better for the chat model reading RAG context; search snippets are
flattened back to prose via `markdownToSnippetText`).

**Rolling the fix onto existing data means re-running `embedPage` per page**:
`UPDATE pages SET embedding_dirty = TRUE` and let the embedding worker
re-chunk (each page is a transactional delete+insert, so search stays warm
throughout — non-destructive in practice). **#1116's shadow path is NOT the
vehicle for this**: `shadowEmbedExistingRows` re-embeds the *stored*
`chunk_text` into the shadow column and never re-chunks, so it would
faithfully preserve pre-#1265 blob chunks. (For a combined model+chunking
migration — #1114 — re-chunk via the dirty sweep first or extend the shadow
path; decide there.) Until the sweep runs, the index mixes blob-shaped and
section-shaped chunks under one model — comparable scores, but
`section_title` is only trustworthy on re-embedded pages.

## `body_text` backfill of pre-#1735 rows (#1965)

Rows written before #1735 hold the twice-decoded text of their own HTML (an
escaped `&amp;lt;br&amp;gt;` stored as `<br>`), so FTS, snippets and restores
keep the wrong text until the next write. `core/services/body-text-backfill.ts`
repairs them: `pages.body_text`, `pages.draft_body_text` and
`page_versions.body_text`, live and trashed pages alike. It adds no env var and
no trigger bypass; every write is an ordinary protected write. Its four
tables (migrations 168, 170) and its two admin-only read routes hold and
return no page text; they are described under *What administrators can read*
below.

**Predicate (per copy, in order, one counter each).** `no_text` (html or text
NULL; history rows with a NULL column are outside the job and not counted) →
`oversized` (either column above 32 MiB: never loaded, never scanned) →
`no_ampersand` (html without `&`: nothing can have been decoded twice; not a
claim that the text is current) → parsed in the parser process: `unevaluable`
(time or memory limit, a crash, or the parse threw, on a parser that passed its
canary) →
`current` (stored = `htmlToText(html)`) → `diverged` (the text content holds no
`&`, or stored ≠ the frozen pre-#1940 derivation `he.decode(textContent)`,
collapsed) → **affected**, new value `htmlToText(html)`. The pre-fix function is
frozen in `body-text-backfill-parser.ts`; Notion-joined, folder (`''`) and
manually diverged rows therefore never match. `page_baselines`, any
baseline-linked snapshot, `page_relocation_preparations` and
`pending_sync_versions` are never read for repair and never written.

**A page is repaired as a whole, or not at all (D11).** An *owner* is a page with
its history; its *copies* are the published and draft columns and every
history row with text. **A** = the writable affected copies (page columns of a
page that is not frozen; complete, unlinked history rows). The closing
transaction writes all of A or nothing. It writes nothing when:

| Rule | Condition | Recorded as |
|---|---|---|
| (a) | a copy outside A has stored text byte-equal to a member of A (a *witness*: linked or text-only snapshot, a frozen page's own text, a diverged/current/no-`&` copy, a copy with over-ceiling html — only its text is hashed) | `paired_exempt` (every member) |
| (b) | two members of A have equal stored text but different corrected texts | `paired_exempt` |
| (c) | more than 200 members, or more than 64 MiB of corrected text (D12) | `page_too_large`, listed exception; daily recheck |
| (d) | PostgreSQL refuses the corrected published text (`54000` + routine `make_tsvector`, D9) | `unindexable` |
| (e) | writing the published text of a row with `local_modified_by` set and `local_modified_at` NULL turns its identity (`livePageVersion`) into `local:V`, and that key holds anything but the page's own content; an absent row, or an unlinked bodyless row with exactly the page's title (compared in the database; no title leaves it), is free (D13) | `identity_conflict` |

*Why this is sufficient.* The job changes stored text and, through migration
060's Rule A, can set the edit marker — nothing else. Every later writer that
compares or forwards stored text (`snapshotLocalVersionBeforeOverwrite`, the
remote restore completion, baseline `reconcileVersionSnapshot`, draft publish,
restore, relocation) relates two copies of the same page whose stored texts are
equal; after a whole-page repair any two copies that were equal still are. The
identity key is (`source`, `version`); the job never changes `version`,
`source` or `remote_version`, and rule (e) covers the one input it can move.
Scope: collisions and link decisions among a page's own copies. Not covered:
the exempt stores above, comparisons against recomputed text (the relocation
verifier), digests captured before the repair (a semantic-diff or baseline
preview stale-input refusal stays as it is), and SQL outside the CE code
(migration 157's legacy archival inserts, EE archival).

```mermaid
flowchart TD
  Claim["claim / resume (state row FOR UPDATE, owner + seq)"] --> Next{"next owner\n(scan: cursor < id <= highWater\nretry: listed ids)"}
  Next -->|none| Release["release: end-of-pass table"]
  Next --> Open["Open: REPEATABLE READ READ ONLY\nC0, L0, V, column lengths"]
  Open -->|absent| Gone["checkpoint: gone"]
  Open --> Scan["Scan: ids, lengths, link flag (keyset, 1,000)\n& flags (<= 32 MiB per statement)\nloads (<= 8 MiB windows), or one pair with a column > 4 MiB\nstreamed in slices inside one snapshot -> parser process\nD12 on the announced sizes, then the texts are taken"]
  Scan -->|A > 200 or > 64 MiB| TooLarge["checkpoint: page_too_large<br/>listed, not a transient retry"]
  Scan -->|A empty| Fenced["fenced close: page FOR SHARE,\nC0/L0/V unchanged"]
  Scan --> Close["closing transaction (READ COMMITTED; the parser is released first when A > 8 MiB):\nadmission -> state row -> page FOR UPDATE ->\nNULL-html rows FOR UPDATE NOWAIT -> members FOR UPDATE NOWAIT ->\nrules (b), (a), (e) -> write (D9 savepoint) -> state row"]
  Close -->|refused / moved| Unresolved["rollback -> checkpoint: busy or changed"]
  Fenced --> Next
  Close --> Next
  Unresolved --> Next
  TooLarge --> Next
  Gone --> Next
```

**Owner steps.** *Open* reads the page's `content_revision` (C0),
`lifecycle_revision` (L0), `version` (V) and its column lengths
(`octet_length`, no detoast). *Scan* never holds a lock or a body across a
transaction: each observation statement is its own short read-only transaction,
each body-touching statement (the `&` flags, loads, digests) selects ids whose
expected bytes fit 32 MiB (a larger column alone) and re-checks both current
lengths and, for history rows, the fresh "not linked" predicate, so a row that
changed is not returned and the owner is `changed`. A pair with a column above
4 MiB is not loaded at all: it is streamed to the parser (below). History is read by keyset
on the uuid column itself (no lower bound on the first read, compared and
ordered as uuid). The one statement that may exceed the budget is the page
update: the corrected published and draft texts are written in one statement
(one `content_revision` step) and it carries their sum. Memory held for an
owner is A only (ids, lengths, two SHA-256
digests and the corrected text). *Close* takes, in this order, the writer
runtime epoch, hierarchy share and owner lifecycle lock (`lockPageWrites`, or
for a frozen page `lockPageWrites([])` + `lockPageLifecycle` + a pending-intent
test), the state row, the page row `FOR UPDATE` (C0, L0, V verified; this also
blocks every `page_versions` insert through the foreign key), every history row
with `body_html IS NULL` `FOR UPDATE NOWAIT` (the only rows a lazy fill can
change), and the members of A by id and digests. The witness search then runs
in new `READ COMMITTED` commands against that frozen state (only ids and
digests leave the database; a found witness is locked too). A page with nothing
to write closes with its row `FOR SHARE` after the same revision check. Every
transaction sets `lock_timeout 5s`, `statement_timeout 10s` and, on PostgreSQL
17 or later, `transaction_timeout 30s`; on an older server the close is bounded
only by its statement count times the statement timeout. A lock not available
at once or within the lock deadline (the page row `FOR SHARE` included), a
deadlock or an expired deadline rolls back and records `busy` (the cursor moves
on; retried from Open); a moved revision or a frozen page records `changed`; a
vanished page `gone`; a stop, a quiesced, fenced or unknown writer runtime ends
the run `interrupted` without advancing anything (checked before and after each
connection checkout, the empty close included).

**What a close and `done` state.** Under the premise that every producer of
stored text contains the #1940 fix: at a page's closing instant, every copy that
still exists is current or a counted exemption, and the page was repaired whole
or not touched; whole-page decisions rest on rows locked in that transaction.
Per-copy scan reasons are observations. A pass's cohort is every page committed
before its claim (`id <= highWater`); pages created later are written by fixed
code. `done` is not a snapshot of the database at one instant, and says nothing
about history rows with a NULL column. **Rolling upgrades:** while a backend
older than #1940 still serves, it can write pre-fix text before or after a close;
treat the first completion after an upgrade as provisional and the 24-hour
re-check pass as the first made entirely by fixed writers (assuming the rollout
finished within that day). Old text can also return from the exempt stores, a
later thaw, a row whose exemption no longer applies, or SQL outside the CE code;
re-check passes exist for all of these (D8).

**State row.** `admin_settings` key `body_text_backfill_1735`, a strictly
validated versioned JSON document (`v`, `status` new/idle/running/waiting/done,
`owner`, `lastOwner`, `seq`, `pass`, `passStartedAt`, `highWater`, `phase`
scan/retry, `cursor`, `unresolved` {exact ids ≤ 200, or `overflow` + count +
sample}, `tooLarge`, `nextFullPassAfter`, `overflowBackoffMs`,
`firstCompletedAt`, `completedAt`, pass and lifetime counters). Validation also
rejects combinations the job never writes: an owner exactly when `running`;
`cursor ≤ highWater`; `done`/`waiting` only in the scan phase at cursor 0 with a
next time (`done` with no unresolved ids or pending `tooLarge`, `waiting`
with overflow or a legacy empty list beside a too-large owner); no overflow in
the retry phase; an exact list within the list bound, strictly ascending,
within `highWater`, its count and 20-id sample matching; an overflow with a
count above the list bound and a strictly ascending sample within `highWater`
of `min(count, 20)` ids; in an idle or running scan, listed owners and an
overflow sample at or below the cursor (a `waiting` scan sits at cursor 0 and
its overflow sample keeps its ids); both completion stamps set or both unset
(their order is not checked: they are database wall-clock times);
`seq ≥ pass`; pass counters within the lifetime counters and `tooLarge` within
the pass's `page_too_large`; `new` only in the canonical bootstrap shape. Every
status runs every check. It runs on the fast path and in every claim, a forced
restart included, so an invalid document fails before it is used or replaced.
Every state write except the bootstrap insert
is fenced (row `FOR UPDATE`, own `owner` and `seq`, `seq + 1`); the lease is 15
minutes, kept alive by a heartbeat after 60 s without a state write; a stale
owner is taken over and the pass resumed. **Bootstrap → neutral row:** the
canonical `new` document (no owner, seq 0, pass 0) is inserted with
`ON CONFLICT DO NOTHING` in its own committed transaction under the lock,
statement and transaction deadlines. It is the one state write without an
owner/sequence fence and it grants no ownership; an uncertain outcome is
settled by repeating it (three attempts; a repeat waits for an insert still
committing). **Claim → leased row → release:** the claim then locks that
committed row in a separate deadline-bounded transaction and writes the lease
(owner, `seq + 1`); the release clears it. Every uncertain `COMMIT` (the
acknowledgment lost, or the session refused or ended) is settled by a
reconciliation read that locks the row again, so it waits for a `COMMIT` still
in flight. A read showing this attempt's owner and `seq` → committed; the
previous owner and `seq` → not committed; another owner or sequence →
`already_running` for a claim, `ownership_lost` for a fenced step. Only an
unreadable or unsettled result (an expired deadline, a lost connection) is
`reconciliation_failed`; a physically missing row is `reconciliation_failed` on
a claim and `ownership_lost` on a fenced step. The lease then expires as any
other.
Not committed: an owner step is recorded `busy` and redone, the terminal
release is retried (three attempts), a claim ends the run `interrupted`
(`claim_transaction_refused` or `claim_acknowledgment_lost`). **Stop:** during
the bootstrap, nothing is claimed: a stopped first insertion leaves the neutral
`new` row (seq 0, pass 0), and a forced restart's bootstrap on an existing
document leaves that document as it is (`ON CONFLICT DO NOTHING`, not
necessarily `new`); the stopped run makes no further checkout. During a claim, if the lock
deadline expires first, the run ends `interrupted` and nothing is claimed; if
the lock frees before the deadline, the claim already open commits and the run
releases at once on the stop latch (checked before the next owner is chosen,
in the scan and the retry phase alike): `interrupted`, owner NULL, the phase
kept, no owner processed, no completion recorded. An invalid document is never
overwritten: the run fails with `state_invalid`; a `new` document is valid
only in the bootstrap's canonical shape. One pooled connection at a time
(`PG_POOL_MAX=1` works); the observation session below is separate.

**Completion and re-checks (#2184).** End of a pass with no transient
owners → `done`, even with permanent exceptions. Record completion times
and clear pending `tooLarge` to zero, preserving `passTotals.page_too_large`,
lifetime counters and outcome rows. This keeps the older `done` shape.
A pre-upgrade `waiting` with only over-limit owners stays readable and
runs when due. An over-limit decision schedules a full pass at
`passStartedAt + 24 h`; otherwise recheck 24 h after first completion
and 30 days after later completions. An exact nonempty transient list
(`busy`, `changed`) → retry those owners hourly; overflow → `waiting`
with doubling backoff from 1 h to 24 h. With over-limit owners the daily
full pass supplements exact retries and replaces overflow backoff.
An explicit restart
before a stored, still-future re-check
keeps it: a too-large checkpoint stores the earlier of that time and
`passStartedAt + 24 h`, and the release keeps the earlier of it and its own
next time, also after the restarted pass is interrupted. A trigger that is due
is consumed: its fresh pass starts with no stored time.

**Parser process and budget (#2117).** Every parse runs in a child process
(`body-text-backfill-parser.ts`) started with `spawn(process.execPath,
['--max-old-space-size=256', '--max-semi-space-size=16', <entry>, <marker>])`:
no shell, nothing of the backend's `execArgv`, and an environment that holds
`NODE_ENV` only (the logger that a parser import pulls in reads it). Neither a
`--max-old-space-size` of the backend (argv or `NODE_OPTIONS`) nor a secret,
database URL or telemetry setting reaches it, so its heap bound holds whatever
the backend runs with. Its stdio is ignored; the fourth descriptor is the IPC
channel (V8 serialization: strings keep their exact code units). It has no
database access, logs nothing and parses with a `VirtualConsole` that forwards
nothing. It must announce `ready` (protocol 2, with its V8 heap limit) and
classify a built-in canary pair (30 s each) before any row is sent. A limit
other than old + 3 × semi = 304 MiB (±16) ends the run `parser_heap_limit`
before a row is sent; the limit is on the parser's own command line, so this
now means the runtime did not honour it, never that an operator set a flag. A
parser that cannot be started, exits, does not answer in time or answers the
canary wrongly ends the run `parser_unavailable`; a malformed message at any
time ends it `parser_protocol`. The compiled job loads the compiled parser next
to it; source runs (`tsx`, vitest) load the TypeScript entry with
`--import tsx`, resolved from the entry's directory.

*Requests (protocol 2).* A request sends its pairs as `part` messages of at
most 1,048,576 UTF-16 code units, never between the halves of a surrogate pair
(so the UTF-8 length of a text is the sum over its parts), each send awaited
before the next, then `classify` with the units of every pair. The `result`
holds one entry per pair, in order: the outcome and, for an affected pair, the
two SHA-256 digests and the size of the corrected text in code units and bytes,
never the text. The job decides D12 over those sizes (the affected copies it
holds plus the request's entries in order, the same two thresholds, the refused
copy counted): a request that crosses a limit ends `page_too_large` and
transfers no text. Otherwise each text is asked for with `take` and received in
parts; a part beyond the announced units or bytes is refused before it is
retained, and the sizes must match at the `end`. The texts of a request are
staged and join the owner's affected copies together when the last one has
ended. A request that fails at any point (240 s over its sends, result and
takes; a crash; the memory limit; a channel error) therefore publishes nothing:
no member, byte, counter or log line. The parser is then replaced: killed, its
end awaited (a deadline never waits for a send the parser no longer reads).
The pairs of a failed window are requested again one per request, each against
the affected copies as they were before the window, so a copy is never charged
twice; a pair that fails alone is `unevaluable`. Between the pairs of a request
the parser yields one macrotask: JSDOM windows created in one synchronous loop
are not released.

*Windows and streamed pairs.* An ordinary window carries at most 8 MiB of
bodies, each pair loaded by one statement. A pair with a column above 4 MiB
(or above the 32 MiB statement budget as a pair) is parsed alone and never
loaded into the backend: the job reads `substr(column, from, 1048576)` in a
loop, html then text, and forwards each slice before it reads the next. All
slice statements of a pair run on one connection in one `REPEATABLE READ READ
ONLY` transaction and repeat the row predicates of a load, so the parser
classifies one committed version of the row, complete; the snapshot takes no
row lock and delays no writer. The transfer has a deadline of its own (30 s,
the transaction deadline), and it owns the transfer: at expiry, or when the
parser ends for any other reason, the transfer is given up at once and its
connection is closed with the open transaction, also under a statement whose
answer never arrives. On expiry, a deadline or lock wait of a statement or
a lost connection the owner is `busy`, which says nothing about the copy, and
the parser is replaced. A row that no longer matches is `changed`. An
`affected` classification of a row that changed after the snapshot is caught by
the digest comparison under the row locks (`changed`); a `current` or
`diverged` one was true of the version that was read, and the replaced copy is
classified by the next pass. A streamed pair is never requested twice: once it
is with the parser, a failed request makes it `unevaluable`.

*Termination.* Every parser process has one end, settled by the first of
`exit`, `close`, or the `error` of a child that never started (such a child
emits no `exit`). A stop latches, kills the parser and returns only after it
has ended; a latched client never starts another. The parser ends itself when
the backend is gone: on IPC `disconnect`, and through a watchdog that polls its
parent process id every 500 ms, because a synchronous parse cannot see the
disconnect. The watchdog is two threads, each with that poll. Each also holds
one end of a channel to the other, which the runtime closes when a thread
ends, however it ends; the thread that is left kills the process at once. So
neither the backend's end nor the loss of a watchdog thread needs the main
thread, which the parse occupies. The watchdog is part of readiness: the
parser announces `ready` only after both threads have reported that their
poll runs and that they hear each other, and a thread that cannot be started,
or that the main thread sees fail or end, ends the parser (exit code 3), so no
row is parsed without it. Not covered: both threads ending during one
synchronous parse, which the main thread sees only when that parse returns.
Before a close that holds more than 8 MiB of corrected text the
parser is released and the next request starts a fresh one (under a second): an
idle parser keeps hundreds of MiB resident while the write adds driver buffers.

*Backend heap.* The backend itself holds an owner's corrected texts (at most
64 MiB, twice that as two-byte strings). A claim that would write therefore
requires `heap_size_limit − used_heap_size ≥ 224 MiB` (2 × 64 + 96); otherwise it
rolls back and the run fails `parent_heap_limit` with nothing claimed. A backend
may thus run with `--max-old-space-size`, but with a limit that leaves less
free heap (it uses about 140–160 MiB when idle) the job repairs nothing. The rule
is a precondition, not a guarantee. History texts are written as one plain
parameter per text (`VALUES ($1::uuid, $2::text), …`; at most 32 MiB and 30,000
rows per statement), never as an array of texts: the driver builds an array
parameter as one escaped literal in the heap, whose size depends on the text.

*Measured (#2117).* Production image, `--memory=1024m` without swap, 2 CPUs,
arm64 native, the backend started plain, with `--max-old-space-size=768` and
with `NODE_OPTIONS=--max-old-space-size=768`, one page per input, every text
two-byte: 200 history copies of 64 MiB corrected text in total; 64 MiB of
copies followed by a 32 + 32 MiB pair; 61 MiB of copies followed by a single
10 MiB text node (7.5 MiB corrected) that crosses the byte limit; 56 MiB
followed by the same pair, repaired; published and draft of that shape with
49 MiB of history. cgroup `memory.peak` stayed between 733 and 795 MiB (78 %
of the limit at most), no OOM kill, every copy as expected; the parser
announced 304 MiB in every configuration; with `--max-old-space-size=160` the
run ended `parent_heap_limit` within seconds, claimed nothing and left every
page as it was. Before #2117 the second of these shapes peaked at 946–974 MiB.
A single text node of 10 MiB of html and a 4 MiB body of 2 KiB paragraphs are
evaluated; a 32 MiB column is transferred but not evaluated (`unevaluable`).
`scripts/backfill-memory-evidence.sh` repeats the runs;
`.github/workflows/backfill-memory.yml` runs them on native amd64. A record
passes only on what it observed: every measurement its input needs must be
present and a non-negative integer (parser starts, the hold and take numbers,
`memory.peak`), an input that must not start a parser must report zero starts,
and the input whose large text must be refused needs the job's
`page_too_large` decision above the byte limit. Two numbers are fixed by the
seed, whatever the parser answers: the count of large transfers equals the
seeded pairs that are streamed (two for the page with a large published and a
large draft text), and when no text of the large pair is taken (it was
refused, or reported `unevaluable`) the largest text taken is exactly the
largest corrected text of the other copies. The negative run must leave
the whole neutral state document of the bootstrap, not only its header. One
outcome is repeated, once, with a smaller pair: the job itself reports the
seeded large pair `unevaluable`. That is judged as a result of its own, in
full: the terminal line, the state and every stored text (the pair untouched,
every other copy as the pass without it leaves it) must be those of the pass
without that pair, beside the load numbers above and the bytes held when the
last-key transfer began; only the large text that was not taken is explained
by it. A record with any other difference is final, also beside a passing
repeat. The repeat is stored under its own name (`…-large8`)
beside the first record; a failed record is never repeated or replaced. The
run is decided from the stored records, so a missing record fails it.

**Schedule.** BullMQ: queue `body-text-backfill`, concurrency 1, repeat every
60 min, plus one non-throwing startup kick (an existing scheduler keeps its next
slot across restarts). Legacy (`USE_BULLMQ=false`): first run after 30 s, then
hourly. A tick on `done`/`waiting` with nothing due is one settings read.
`stopQueueWorkers()` (both modes, before workers and the pool close) latches the
job, clears the legacy timers, terminates the parser and awaits the run.

**Reporting.** One progress line per committed owner transaction (close, empty
close, checkpoint: pass, phase, page id, step, bytes loaded, counter deltas);
the claim, heartbeat and release are reported by the terminal line. Residual
lines carry `kind`: `observation` for per-copy scan reasons as observed
(`oversized`, `unevaluable`), `decision` for whole-page outcomes
(`paired_exempt` with the witness, its `witnessKind` and the matched member, or
the two rule-(b) members, `identity_conflict` with the occupied slot, `unindexable`,
`page_too_large`), each logged only after the transaction recording it
committed. Exactly one terminal line per invocation, including
`already_running`, `already_completed`, `waiting`, interruptions and failures
(at error level, outcome `failed` with code, phase and page id; a legacy timer
invocation adds no second line). It also carries numbers about memory:
`parentHeap` (the backend's heap limit, its use at the claim and at its peak,
the free heap a claim needs), `parser` (processes started, the announced limit)
and `held` (the most corrected text held, in bytes, also at the moment a
streamed pair was handed over, and the largest text taken). The
BullMQ processor returns a summary of at most 500 characters (stored in
`job_history`; legacy mode stores nothing). Errors leaving the job carry a fixed
code, phase and page id only — no page text and no raw parser or PostgreSQL
error text. Every invocation has one id, created before anything else: it is
the claim's owner id and the `runId` of every summary and terminal line, a
failure before the claim included.

**What administrators can read (#2115, #2186).**
`routes/foundation/admin-body-text-backfill.ts` exposes two admin-only read
routes. Neither route bootstraps, claims or repairs anything.

*Outcome rows* (`body_text_backfill_page_outcomes`, one row per page, `ON
DELETE CASCADE`). A whole-page decision is stored in the body of the fenced
transaction that counts it, after the state row lock and ownership check, so
one COMMIT covers the state and the row, an uncertain COMMIT is settled for
both by the existing reconciliation read, and a stale owner writes neither.
A `write` decision and an empty close delete the row; `paired_exempt`,
`identity_conflict` and `unindexable` upsert it with `copies` = the size of A
and a `basis` of a closed shape (the witness with its `witnessKind`
`baseline_snapshot` / `text_only_snapshot` / `frozen_page_text` /
`other_copy`, taken from two booleans the witness lock statement returns; the
two rule-(b) members; the occupied slot; `published_text`).
`frozen_page_text` identifies the frozen published or draft field, not
a linked snapshot. A draft need not match a snapshot, and even for
published text a version-slot collision can prevent a matching link.
Only `baseline_snapshot` establishes that the witness is linked.
A `page_too_large` checkpoint upserts the figures where the D12 check stopped, the
crossing copy included (a page with 500 affected copies is stored with 201:
nothing is scanned further to produce a total). `busy`, `changed` and `gone`
write nothing: the page was not decided, and a row it had keeps its older
`pass`. A new row's foreign-key check takes a key share lock on the page; if
the page is held `FOR UPDATE` past the lock deadline the too-large checkpoint
rolls back and is repeated as `busy`, and if the page is deleted meanwhile as
`gone`. Lock order, extended at the end: … state row → page row → history
rows → outcome row → coverage row.

*List coverage* (`body_text_backfill_list_coverage`, one row). During a
rolling upgrade, or with a replica left on an older version, a backend that
does not know the tables can run a pass and writes only the state row: a
listed page may since be repaired, and an empty list says nothing about the
pages that backend refused. So every state write of this version (claim,
every fenced transaction with the heartbeat, release) also stores the md5 of
the state row it wrote, after the state write and under the same lock. The
chain is intact when the stored md5 equals the md5 of the state row a
transaction finds; a state write by anything else breaks it and is seen at
the next read, not only at the next run. `since_pass` is the fresh pass whose
claim began the unbroken series (kept by a later fresh claim of an intact
series, cleared by any other write of a broken one); `scanned_pass` is the
latest pass whose scan ended inside it. The list read reports `unknown` (no
row, a broken chain, or no series: the list is historical; also the state
after the upgrade until a pass of this version has run), `partial` (a series
without a finished scan: a pass is rebuilding the list) or `complete`. Each
row carries `current` = the chain is intact and `row.pass ≥ since_pass`; a
row that is not current is shown as possibly out of date and is never deleted
for that reason, so a partial pass cannot empty the list. A page that a pass
of the series finds `busy` keeps its row: current if the row is from the
series, marked if it is older.

*Failed attempts* (`body_text_backfill_failed_attempts`, at most ten rows).
An invocation has failed exactly when its terminal line says `failed`, in
both queue modes. It then notes its process's clock (the time of that line,
before any connection is asked for) and, after its release attempt and before
it returns, stores the line's `code` and `failedPhase`, its id and that time
in one transaction of its own: the recorders' transaction advisory lock
(`BODY_TEXT_BACKFILL_FAILED_ATTEMPTS_LOCK_ID`), an insert that does nothing
for an id already stored, and a delete of every row beyond the ten with the
latest `failed_at`. The lock makes recorders run one after the other, so the
table never holds more than ten rows after a commit. `failed_at` is stored as
the process gave it and `recorded_at` is the database's clock beside it, so a
record written late takes the place its failure time gives it and removes
nothing later; either time can be the later one. The set and the routes use
those reported times, also after a clock adjustment: the order is the order
of the failures only where the reporting clocks are stable, advance and agree
(one process is not enough if its clock is stepped back), nothing corrects
for a difference, and two equal times have no known order (the attempt id
only makes the kept one the same whoever records first). The record has no
authority: it closes only its own open attempt and takes no state-row lock, so it
is written while another session holds that row and when no state row exists,
and nothing in the claim, the lease, the release, the coverage or a later
pass reads it. Only a failed invocation writes a failure record. It is
tried once: a record known not to be written (no connection, a deadline, a
refused statement, a COMMIT answered with an error) is logged
`failure_record_failed` with the SQLSTATE; a COMMIT that got no answer may
have committed or not and is logged `failure_record_unconfirmed`; neither is
retried or reconciled, and the invocation's result is what it was. The
in-flight promise that a stop awaits includes this transaction.

*Open attempts* (migration 170, #2186). In both scheduler modes and on
manual restart, after the fast path and before claim, `BackfillWitness`
opens a dedicated `pg.Client` (5 s connect, 10 s query limit). It sets the
server statement deadline after connecting, not in the startup packet,
and bounds shutdown even if the peer never confirms closure.
It takes a nonblocking exclusive advisory session lock in the reserved
two-integer namespace with a positive noncycling sequence key. Under the
state-row lock, claim rechecks the lock and inserts the attempt in the
lease transaction, retaining at most nine predecessors by database start
time then id. Setup failure prevents claim. No transaction or pooled slot
is held for observation. Use direct PostgreSQL or session pooling with
`DISCARD ALL` on disconnect; transaction pooling breaks this invariant.

```mermaid
flowchart TD
  W["Dedicated session lock"] --> C["Fenced claim + open attempt"]
  C --> R["Normal fenced release: delete own marker"]
  C --> F["Failure: keep marker through release"]
  F --> A["Record failure + delete own marker atomically"]
  C --> L["Lost session with marker still open"]
  F --> L
  L --> S["Status: recheck marker before reporting lost contact"]
```

The session closes on exit. A kill, lost ownership or refused failure-record
write can leave a marker. Its missing lock means lost contact, **not**
necessarily process death: the session alone may have ended. Neither
evidence table authorizes takeover. Pre-claim failures and older workers
can leave no evidence; older readers do not check locks or filter by age.

*`GET /api/admin/body-text-backfill`* takes no row locks. First find markers
without an exact `pg_locks` match (current database, granted exclusive
advisory lock, namespace, key, `objsubid = 2`, PID). A lock-view error
fails the read. Lock observations are not MVCC snapshots: a release can
commit before the disconnect is observed. Recheck only those ids in a
fresh snapshot with the state and failures, excluding closed markers and
ids with a failure record. This detects a kill on the first such read after
PostgreSQL sees the disconnect, independent of lease expiry. `condition` comes
from the state row and its lease alone: `invalid` (the stored document does
not validate; the row is never rewritten), `not_started` (no row, or `new`),
`running` / `stalled` (a running row whose lease, `updated_at` + 15 min on
the database clock, is live or has run out), `paused` (`idle` in the scan
phase), `retrying` (`idle` in the retry phase), `waiting`, `done`.
Return retained failures newest reported first when `recorded_at` is
less than 168 h old, and missing-lock attempts newest start first when
`started_at` is less than 168 h old (database time). The latter remain
visible beyond that boundary only for the validated state's current owner,
even if stalled. Supersession, including by a legacy writer, ends that
exception. Age filters hide, not delete. `abnormalAttempts` contains only
pass and start time and is omitted when empty. Neither array orders events
against the state. No lease owner field, lock identity or digest is exposed.

*`GET /api/admin/body-text-backfill/pages`* reads the coverage, the count of
the filter, the rows after the cursor and the time in one `REPEATABLE READ
READ ONLY` transaction, so one response is complete in itself and needs no
other answer to be read. `total` counts the rows of the filter whatever the
cursor: a page without rows beside a `total` above 0 means the rows after the
cursor were repaired or purged since the cursor was issued. A title and
space key are returned for pages that are not in the trash (the
administrator-only, corpus-wide precedent of the analytics routes); a trashed
page is listed by id with `trashed: true`.

**Resolution paths (#2116).** No path corrects one copy alone and none adds a
writer: every way out is an existing ordinary write of the page (a versioned
save, a draft save, the retention sweep) or the job's own whole-page
transaction on a later pass. No statement was added that writes `body_text`,
`draft_body_text` or `page_versions.body_text`. Nothing here promises a
repair: each row names what changes the page, and the next pass decides
again on what it then finds.

| Reason, and what it rests on | What changes the page | If nothing is done |
|---|---|---|
| `page_too_large` | No per-page remedy. Installation-wide retention may shrink history; the next pass decides again | Can stay listed permanently; daily recheck, no block on `done` |
| `paired_exempt`, the witness is a baseline-linked snapshot | Nothing through the job. A published baseline cannot be deleted (`protect_page_baseline_row`), a newer baseline does not unlink the older snapshot, and retention never deletes a linked snapshot. For search, an ordinary save rewrites the published text with the current converter; the linked snapshot keeps its text by design. No unlink or delete action exists | stays as it is while the page exists |
| `paired_exempt`, the witness is a text-only snapshot | Nothing to do. It ends if retention removes that row: the installation-wide count cap for any such row, the age window (#2118) only for a Local one, because a body-less Confluence row is age-exempt; there is no targeted deletion | stays as it is |
| `paired_exempt`, the witness is a frozen published or draft field | No repair through the freeze. Thawing does not undo any existing baseline link or guarantee repair. The next pass reassesses the copies | Listed while the match blocks repair |
| `paired_exempt`, the witness is another copy (a diverged, current or no-`&` copy, a copy whose html is over the ceiling), or two affected copies share one stored text | An ordinary write of that column, or retention of that history row | stays as it is |
| `identity_conflict` (Confluence pages only) | Open the page and save it: the save makes the published text current and clears the local-edit marker, and the next pass corrects the rest. It also ends at the next sync overwrite | stays as it is |
| `unindexable` | An ordinary edit that shortens the published text to what PostgreSQL can index | permanent |
| `oversized`, `unevaluable` (single copies: counted, never listed per page) | Never repaired by the job. The copy changes only when an ordinary write replaces that column or retention removes that history row. This is not a claim that every `unevaluable` copy becomes repairable | permanent; the other copies of the page are repaired, and the state still reaches `done` |

*The two limits are fixed*: 200 affected copies and 64 MiB of corrected text
per page (`BODY_TEXT_BACKFILL_LIMITS` in `packages/contracts`, the one place
the job and the admin panel read them from). There is no setting and no write
route: a backend at the minimum container already peaks close to its memory
limit on a page at these limits, so a raised limit has no measured budget.
They count the copies the job would write: the published text, the draft and
versions that are not baseline-linked. A baseline-linked version is never
counted (the scan counts it `baseline_referenced`); it can only be the
witness of a `paired_exempt` decision, which does not keep the state from
`done`. Linked and frozen witnesses remain listed while they block repair;
no actor gets a repair exception to rewrite linked history (#2185).
The daily retention sweep keeps the
newest `RETENTION_VERSIONS_MAX` versions of every page (default 50, minimum
1) and, since #2118, also removes versions older than
`page_versions_retention_days` (default 90 days, [7, 3650]; the later of
`synced_at` and `edited_at` counts, there is no floor, and body-less
Confluence rows are age-exempt). The age rule runs only in confirmed
Community mode: an Enterprise, failed or not yet loaded loader, or an
unreadable setting, leaves the count cap alone in force. Both rules spare
baseline-linked versions, which still use up a rank, and every version of a
page with a pending write intent; the sweep decides per page under the
lifecycle try-lock, so a page whose lock is held (this job's closing
transaction takes it) is left to the next sweep. The page is
then repaired whole if its eligible copies are inside both limits and no
other reason applies; otherwise it is listed again with the reason found
then. What this does not reach: the count and the window are each one value
for the whole installation, so lowering either can remove eligible versions
on other pages, not just this one, and a page whose eligible copies are over a limit at the values
in force (under the default count: over the byte limit with at most 52
eligible copies) has no per-page remedy.

*Requesting a pass.* So that "the next pass" is not up to 30 days away,
`POST /api/admin/body-text-backfill/pass` (admin-only, the shared admin rate
limit, audited) calls `requestBodyTextBackfillPass()`. It enqueues nothing:
it starts one invocation with the job's explicit-restart option in the
backend process that received the request, and answers what became of that
invocation's own claim. BullMQ, Redis and job ids are not involved, so both
queue modes behave the same and no queued request exists that another
process could consume. There is no check before the claim: `started` comes
only from the request's own claim transaction under the state row lock.

| Result | Established by | Answer |
|---|---|---|
| `started` | the request's claim committed a fresh pass, also when its uncertain COMMIT was reconciled as its own | 202 `{ started: true, pass }` |
| `not_started` | no claim of the request committed: `local_run_active` (this process is already inside a run of the job; no claim was attempted and no statement sent), `lease_held` (the claim found the job owned under a lease that had not run out when the claim's transaction began, and rolled back), `state_invalid`, `parent_heap_limit`, `claim_failed` | 409 `{ code: 'pass_not_started', reason }` |
| `not_started` | the same, interrupted or refused: `stopped`, `pool_unavailable`, `state_timeout`, `connection_lost`, `claim_transaction_refused`, `claim_acknowledgment_lost` | 503 `{ code: 'pass_not_started', reason }` |
| `unknown` | the claim wrote the state row and whether it committed is not known: `reconciliation_failed` (the reconciliation read ended without a verdict), `state_moved` (that read found a row that is neither this claim's nor the one it replaced), or `still_deciding` (the claim had not settled within 60 s) | 503 `{ code: 'pass_unknown', reason }` |

No answer says who holds the lease now. `lease_held` is in the past tense on
purpose: the claim judges the lease against the start of its own
transaction, which precedes any wait for the row lock, so the answer is true
also when the lease runs out during that wait; whether a pass is running now
is the status read's to say. After `reconciliation_failed` the pass either
was not claimed (state unchanged) or was claimed under the invocation's id
while this process has ended the run: the lease then runs out and a later
tick resumes that fresh pass, as after a crash. A claim answered
`still_deciding` is not cancelled: when it settles, its run proceeds as if
202 had been sent, or ends. The server repeats nothing. Every answer writes
an audit row (`ADMIN_ACTION` / `body_text_backfill`, action
`request_body_text_backfill_pass`, with a request id, the result and the
pass number or the fixed reason); a claim that settles after a
`still_deciding` answer writes a second one,
`request_body_text_backfill_pass_settled`, with the same request id (absent
if the process ends first). A stored future re-check is kept by the restart's
existing carry rule; no schedule field and no state field was added.

**Consequences of a write.** Published text: `content_revision + 1`, `tsv`
rebuilt (169), relationship-dirty marker (111), summary and quality operation
ids reset (144/145), the `embedding_ai_operations` row deleted (147), and on a
row with a local edit migration 060 advances (Rule B) or sets (Rule A)
`local_modified_at` (D2). Draft only: `content_revision + 1` and the three
operation resets; `tsv`, the relationship marker and `local_modified_at`
untouched. History only: no trigger effect. Never written: `body_html`, `title`,
`version`, `remote_version`, `local_modified_*` (by the job's own statements),
labels, `embedding_dirty`, status columns. An embedding in flight when its page
is repaired is refused at its publication fence (row version, deleted operation
row) and a dirty page is embedded again by the normal cycle; a force-embed of a
clean page has to be run again by the operator (D1). The moved revision may make
later summary/quality/sync work re-run for affected pages; no model call is
scheduled by the job. The embedding coverage probe's `char_length(body_text)`
reads the corrected length.

## Client-side Markdown → HTML (inline selection improve, #708)

`markdownToHtml()` normally runs on the **backend** when an `/ai`-page
improvement is applied. The editor's **inline selection improve** (the
Notion-style bubble menu) introduces a second, **client-side** path:
`/llm/improve` streams Markdown for the selected fragment, and the editor
converts it to HTML in the browser before `insertContentAt` replaces the
captured range.

- Conversion: `marked` (already a frontend dep) → DOMPurify, in
  `frontend/src/shared/components/article/improve-markdown.ts`. A lone
  wrapping `<p>` is unwrapped for in-place replacement so a mid-sentence
  selection doesn't gain a block break; "Insert below" keeps the block HTML.
- The request sends **only** the selected text as `content`, with `pageId` /
  `includeSubPages` omitted — so the backend skips whole-page/sub-page
  context assembly and writes **no** `llm_improvements` row (selection edits
  are ephemeral previews, accepted via the normal editor draft/save flow).
- This path has **no macro protection**, unlike the `/llm/improvements/apply`
  route it deliberately bypasses (`protectMedia` / `restoreMedia`, #723).
  `doc.textBetween` builds `content` and it **skips inline atom nodes** —
  `confluenceStatus`, `confluenceUserMention`, `confluenceJiraIssue`,
  `confluenceEmoticon` (#1750) — so a
  selection reading "Ask @jdoe about DONE" reaches the model as `"Ask  about "`,
  and the returned HTML then overwrites the range those nodes live in. Both
  editor surfaces therefore **withhold Improve** over such a range rather than
  convert it: `containsStructuredInline()` in `block-menu-nodes.ts`, applied to
  the block by `EditorBlockMenu` (#1179) and to the selection by
  `EditorBubbleMenu`. Marks are a softer case and only warn (`containsLossyMarks`).

```mermaid
flowchart LR
    SEL["Editor selection<br/>(plain text)"]
    IMP[("/llm/improve<br/>SSE → Markdown")]
    MH["marked + DOMPurify<br/>(client)"]
    ED["Editor (TipTap v3)<br/>insertContentAt"]
    SEL -- "fragment only" --> IMP
    IMP -- "Markdown stream" --> MH
    MH -- "sanitized HTML" --> ED
```

## AI Improve media protection (#723)

The `/llm/improve` → Accept round-trip runs `body_html` through
`htmlToMarkdown()` before the LLM and `markdownToHtml()` after — a lossy
path that would discard `<img>` attributes, draw.io wrappers, and layout
structure. Two safeguards prevent media from being destroyed (layout
structure has its own mechanism — see the next section):

### Placeholder protection (Improve request)

`protectMedia(html)` (exported from `content-converter.ts`) replaces every
`img`, `div.confluence-drawio`, `div.confluence-mermaid`, `div.mermaid`,
and `div.confluence-labels-macro` with an opaque token
`CQ_MEDIA_PLACEHOLDER_<N>` before `htmlToMarkdown()`. Tokens use only
`[A-Z_0-9]` so they survive turndown, `sanitizeLlmInput`, and the LLM
verbatim. The replacement map is returned alongside the protected HTML; the
index is document order, making it deterministic. (#765: legacy
`div.confluence-section` / `div.confluence-column` were removed from this
selector — opaque protection froze the prose inside them; they now use
layout boundary tokens instead so the LLM can still edit the content.
Exception: a legacy section/column nested inside a `td`, `th`, `li`,
`blockquote`, or panel div **stays opaque-frozen** — a boundary token line
inside such a construct would be ripped out of it by the token
normalization, e.g. splitting a GFM table row.)
Native `panel` nodes are also opaque-frozen: they reuse the visual
`div.panel-info` shape, while `data-macro-name="panel"` and
`data-macro-params` are the only lossless record of their identity and
arbitrary parameters. Nested media travels inside that single capture rather
than receiving a second token.
Emoticons (`span.confluence-emoticon`, #1750) are frozen like the #901 inline
placeholders (Jira, status, mention): each becomes one inline token whose
original HTML is a single `<span>` with no `<` or `>` in its carrier, so a
task holding one stays a task on Accept (#1752 keeps a task item plain only
for a token whose HTML holds a `<div`). Two limits are inherited from every
inline placeholder: an emoticon alone in a paragraph comes back without that
`<p>` (restoreMedia consumes the wrapping paragraph of a lone token), and
identical emoticons are identical media, so the drop-guard cannot re-append
one the model dropped while its twin survives.

`assembleContextIfNeeded` in `_helpers.ts` applies `protectMedia` when the
caller passes `opts.protectMedia = true` (set by `llmImproveRoutes`).

### Restore + drop-guard (Accept)

On `POST /llm/improvements/apply` the route:

0. Authorizes a local write, meaning a standalone page or a synced page while
   the caller's integration is off. The `PUT /pages/:id` rule applies:
   `userCanAccessPage` AND `userCanEditPage`. A denial answers the same 404 a
   missing page gets, before any of the steps below can answer 409 or 422.
   The rule is re-checked on the transaction client under the page fence.
1. Re-derives the same token map from the **current** `body_html` stored in
   the DB (same deterministic order — no token map needs to be persisted).
2. Calls `markdownToHtml(improvedMarkdown, { layoutSkeleton, protectedMedia,
   codeMeta })` on the LLM output, where the skeleton is re-derived from the
   same `body_html` (#781, see "Skeleton-guided token recovery" below). An
   unrecoverable layout throws and the apply is rejected with **422** —
   nothing is saved or pushed. `codeMeta` (#1958) is the Accept's code
   metadata state from `beginCodeMetaAccept(protectMedia(body_html), {
   provenance })`, the provenance read from the stored Improve row the
   request names by `improvementId` (see "Suggestions across the release");
   a pre-#1958 row for a page with annotated code is refused (**422**) here,
   before parsing.
3. Calls `replayProtectedMedia(html, codeMeta)` (#1958; it replaced
   `restoreMedia` plus the `includes` drop guard). On the **base path** it
   writes exactly what `restoreMedia` plus the drop guard wrote; on the
   **#1958 path** it replays as follows. The tokens of the media
   entries and of the frozen code entries (and their turndown-escaped
   variants `CQ\_MEDIA\_PLACEHOLDER\_N`) are located once
   (`locateMediaTokens`, #1955, with the current grammar: a token ends before a
   run of complete tokens or where no identifier character or escaped `\_`
   follows, so none is read at the start of a longer one, reviews r7 CM7-1 and
   r8 CM8-2, decided once per run of adjacent tokens so the work is linear in
   the run, r9 CM9-1; the base path and every other caller keep the `(?![0-9])`
   end of the release before, r8 CM8-1): a token is a placement only where it stands
   as content, never inside an attribute value, a comment, raw text, a
   `select`, SVG or MathML, a subtree the tree builder moved or an element
   holding a start tag it ignored. Every placement is screened before
   anything is counted (each context element evaluated once): a spelling
   inside `pre`/`code`, or of a code-carrying entry inside a longer identifier
   (`…_0_COUNT`), stays as written; one inside a container the reverse pass drops
   (`isDroppingContext`: `div.figure-index`, `div.table-index`, `summary`,
   `template`, the atomic macro placeholders, draw.io, a plain item of a task
   list) is removed; for an entry holding an annotated code block (`code`),
   one in a context that does not keep a spliced block intact (outside `p div
   li ul ol blockquote table thead tbody tfoot tr td th details section
   article span h1–h6`) is removed too. An entry without code goes to every
   viable placement and, left without one, is **appended once** at the end
   (logged `#723: re-appended media dropped during AI Improve`). A
   code-carrying entry needs exactly one viable placement, where it goes
   marked; with none or several the Accept is refused (**422**, coordinator
   decision D26 item 3: refusal, never a duplicate or a silent loss). The
   plan is charged from the originals' and markers' lengths before any
   replacement string is built (`2 × Σ originals + 65,536` UTF-16 units,
   else **422**; on the base path the upper bound of every placement plus
   every entry without one, before the expansion). With no screened
   placement, no code-carrying entry and every entry placed, the
   result is byte-identical to the former `restoreMedia` + drop guard.
4. Calls `finalizeCodeMetadata` (#1958, see "AI Improve code-block metadata"),
   then derives `body_text`; the local exit judges the publication
   projections before the write transaction, the remote exit judges the
   storage `htmlToConfluence` returned before the intent is reserved. On the
   remote exit the active actor and the page/space authority are validated
   right after the page is resolved, before step 1 reads any stored-body
   evidence (#1958 reviews r1/r2): in one transaction that locks the page
   row (`FOR UPDATE`), the content and lifecycle revisions the route read are
   compared (**409** `stale_content_revision` / `stale_lifecycle`), and the
   readable spaces and page access are read uncached (**403**
   `not_authorized`, **404** `page_not_found`), as the write transaction
   does. A revoked grant still warm in the RBAC cache therefore answers 403
   before anything body-dependent; the final fence before dispatch stays.

### Lossless confluence-drawio turndown rule

A custom turndown rule in `htmlToMarkdown()` emits a fenced `drawio`
block. Wrappers with source or preview metadata use one JSON line carrying
the diagram name, source, inline XML, preview and edit link; name-only
wrappers retain the plain-name form. `markdownToHtml()` restores both forms,
including explicit unavailable text when no preview is present, so copy,
export and re-import do not silently discard the editable source reference.
The Markdown import route keeps the name, the preview image and the edit link
of either form, but its sanitiser strips the source locator and the inline XML
(#1754; see Markdown import). A name-only wrapper's name is written raw, so a
name with a line break, or one that marked reads as a closing fence (three
backticks followed only by backticks or tildes), ends the fence early: the
import drops such names, while names from Confluence storage or API writes are
not checked yet.

| Custom rule | HTML form | Markdown form |
|-------------|-----------|---------------|
| `confluenceDrawio` | `<div class="confluence-drawio" data-diagram-name="…">` | ` ```drawio\nNAME-or-JSON\n``` ` |

## AI Improve code-block metadata (#1958)

A code block's title and options (`data-title`, `data-macro-params`) have no
Markdown carrier, so before #1958 every Improve Accept dropped them. They now
travel in an echo token, are given back from the stored body on exact
identity only, and the storage that is written is the authority.

**Token and emission.** With `layoutTokens` only (the Improve main-page
conversion), `htmlToMarkdown` writes a `token` block as
`[[[CODE-META n=<N>[ title=<ENC>][ params=<ENC>]]]` on the line directly above
its fence (turndown's own fence algorithm). `N` (0..999) is the block's index
among the token blocks of the protected DOM in document order; `ENC` is the
expand token's percent encoding (`[A-Za-z0-9%-]`). One canonical encoder and a
strict parser (canonical re-encoding required).

**Classification (`protectMedia`).** `plain`: no metadata, turndown's own fence,
byte for byte. `token`: annotated, one `code` child without element children,
not in `td`/`th`, not `drawio`, code not blank (`/^\s*$/`), title and options
within the bounds, no placeholder spelling, and a lossless projection (the
fence lexes back to exactly one fenced code token of that language; no CR).
`frozen`: any other annotated block, and every token block past the first
1,000. A frozen block travels as a **code entry** in its own namespace,
`CQ_CODE_PLACEHOLDER_<nonce>_<N>` with its own ordinals (`frozenCode`); a media
entry that holds annotated code (a code-carrying macro wrapper) is spelled
`CQ_MACRO_PLACEHOLDER_<nonce>_<N>` at its media ordinal (its own prefix: no
ordinary `CQ_MEDIA_PLACEHOLDER_<N>` is a prefix of it, review r7 CM7-1). The
`<nonce>` is 64 random bits the generator makes per suggestion and stores on
its row (coordinator decision D28): only a token spelled with the bound row's
nonce can place a protected block, so nothing the page writes itself and
nothing another generation wrote can. An Accept whose final HTML or text
projection (`body_text`) still holds the bound nonce as one contiguous string
(a placeholder the model quoted, in code, in an attribute, or split by inline
markup) is refused (422, reviews r7 CM7-2 and r8 CM8-3); Apply publishes that
checked text projection as `body_text` instead of projecting the same HTML
again (r9 CM9-2). That is the whole guarantee: a rendering that joins text
both projections keep apart can still reconstruct a nonce in a later prompt.
Every other media entry keeps exactly the
token, ordinal and HTML the release before #1958 wrote (`media`), and a
frozen-class block that holds a media node is not frozen (its medium keeps
its ordinal; the block loses its metadata as before). `protectMedia` also
reports per entry `code` (its subtree holds an annotated `pre`)
and `lineEndForm` (below), and `carried` (the stored body holds an annotated
`pre` anywhere). A panel or task item that opens with a token block writes the
token on its own line after the panel label or task marker, so it stays
directly above its fence, and the whole block stays inside the item or panel:
the task item's continuation lines are indented under its marker, every line of
the panel body is quoted (`> `, an empty line `>`). Every other panel and task
item is written as before.

**Bounds (both ways).** Title ≤ 1,024 characters; options a plain JSON object
of ≤ 16 own keys (`^[A-Za-z][A-Za-z0-9_.-]{0,63}$`, not `constructor` /
`prototype`), every value a string ≤ 1,024 characters, the JSON ≤ 4,096 UTF-8
bytes checked before parsing; neither may hold a character XML forbids; the
encoded attributes ≤ 16,384 units. Out-of-bound stored metadata freezes the
block (kept); an out-of-bound or otherwise invalid echo is dropped.

**Identity (on marked's lexer tokens).** A standalone token is a paragraph or
list-item text that is exactly one token line; it binds only to the fenced
code token immediately after it in the same token list. It is valid when
canonical, within the bounds and naming a token block whose stored title and
options equal it exactly. An ordinal on two tokens voids both (G0). Per
identity key (language + the fence's exact lexer text; the stored side is the
projection of the block's text) the echoed fences take their tokens only when
their sequence of valid ordinals equals the stored blocks' sequence element
for element (G1–G3). A bound fence renders the **stored** code text; the
stored values are set on it later, never the echoed ones. Token lines and
three-bracket lookalikes are removed, also from inside a line of prose, a
heading (a heading that is only a token is removed whole and binds nothing)
and a table cell: each lookalike run (`[[[CODE-META` up to the next `]]]`) is
removed on its own, so text between two runs stays; a page's own escaped
spelling and a code span stay text. This analysis runs only on the #1958
path. The analysis records each fence's position once and filters each token
list once (linear in the tokens).

**HTML stage (`finalizeCodeMetadata`).** Markers (`data-cq-code-fence`,
`data-cq-code-replay`, value `<nonce>-<index>`, the nonce 128 random bits made
at Accept) are authentic when they name a fence or a replayed entry of this
Accept and occur once. Each replayed code-carrying original must come back
exactly as written; the one allowed difference is that CR / CR LF in the text
of its `code` elements reads as LF (one HTML parse does that; `lineEndForm`).
Anything else (a line feed before the `code` of a `pre`, a CR in an attribute
value) refuses with **422**, never a downgrade. Then: model-owned markup
naming a code macro (`data-macro-name="code"` on a placeholder the writer
names a macro from, i.e. a panel, `details`, `div.confluence-children-macro`,
`div.confluence-macro-unknown` or `div.confluence-include-macro`; raw
`*:structured-macro` / `*:macro` markup with a name-like attribute `code`)
refuses the Accept with `unapproved-code-macro` before conversion; the same
attribute on any other element is an inert annotation and stays; every other
`pre` outside a verified original loses `data-title`/`data-macro-params`;
forged `data-cq-*` attributes are removed; a marked fence still in marked's
exact shape, outside every dropping container, gets the stored values.
**Twin rule:** effective code blocks (every `pre` with a `code` descendant)
with one key (the language the writer emits, the class or else a carried
`language`, and the code text with XML line ends) keep metadata only when all
carry identical metadata; otherwise every member loses it (content kept),
verified originals included. Index-block, dropping-container and trusted-root
membership is read in one walk per document. After one re-serialisation every
fact is read from the document the returned string parses to; the markers are
removed in one pass over the string.

**Storage rule.** For trusted units (each bound `pre` and each verified
original, from #1953-2 on also each admitted legacy block) and
`R = htmlToConfluence(units, same options)`, read by the #1955 storage reader:
(i) every element resembling a code macro (`macro` / `structured-macro` with
any name-like attribute `code`, any prefix or case) is the writer's exact
shape: `ac:structured-macro` in the Confluence namespace with exactly one
attribute `ac:name="code"`, outside `style`, `script`, `xmp`, `iframe`,
`noembed`, `noframes`, `noscript`, `plaintext`, `textarea`, `title`,
`template`, holding only `ac:parameter` elements (one attribute `ac:name`,
text only) and then one attribute-less text-only `ac:plain-text-body`; and
every macro with one key (first `language` parameter, body) carries the same
record, bare and annotated being different; (ii) the multiset of annotated
records equals R's; (iii) no bare macro has the key of an approved record. A
bounded walk charges every element (its local name and every attribute's
local name and value, before they are compared), every text character and
every record built to an 8,000,000-unit budget. Remote exit (`assertCodeMacroStorage`): the exact
string `updatePage` receives; a string that cannot hold a start tag ending in
`macro` (any prefix, no assumption about its alphabet) is not read and passes
exactly when the units carry no record; otherwise a read failure refuses.
Local exit (`assertLocalCodeMacroProjections`): no fast path; `P1 =
htmlToConfluence(html, { previousStorage: body_storage })` (what version
restore converts) and `P2 = htmlToConfluence(reserialise(html))` (what
relocation converts) are both read and judged, each with its own options; the
write transaction re-checks the `body_storage` used. A refusal is **422**
(`unapproved-code-macro` or the read reason); nothing is reserved, uploaded,
dispatched or stored.

**Suggestions across the release.** A suggestion is Markdown the model
returned, and nothing in it is evidence of which converter produced it
(coordinator decisions D26, D27, D28). The Improve generator records its protocol
on the row it stores (`llm_improvements.improve_protocol`, migration 161;
`1` = CODE-META lines and nonce-bound placeholders) and its code nonce
(`improve_code_nonce`). The Apply
request names the improvement the user selected (`improvementId`); the
route binds provenance and the `applied` status to that row only, once it
is the caller's, for this page and `completed`. The text is never matched
against stored rows. The Accept is classified once, from that row:

- **#1958 path:** a row with protocol `1`, whose nonce places the protected
  blocks; or no bound row (no id, as from a manual Apply or an older client,
  or a row that fails the checks; no row then changes status) on a page
  without protected code. Everything above applies; only CODE-META lines by
  the exact grammar, standing alone directly above a fence, bind metadata.
- **Refused (422,** "not an AI Improve suggestion stored for this page"): no
  bound #1958 row with a nonce on a page with protected code (frozen blocks
  or a code-carrying macro): nothing in the text can be told for them.
- **Refused (422,** "made before an update … run AI Improve again"): a row
  without a protocol (generated before #1958) for a page that holds annotated
  code anywhere (`data-title`/`data-macro-params`, frozen blocks included).
  That release wrote such blocks as editable Markdown without their title and
  options; applying it would lose them or duplicate a frozen block. Nothing is
  built or written; the row stays `completed`. This is the recorded release
  limit for pending suggestions: regenerate them.
- **Base path:** a row without a protocol for a page without annotated code:
  the Accept of the release before #1958, byte for byte (`restoreMedia` at
  every placement with that release's `(?![0-9])` token end, also in task-item
  block detection, the `includes` drop guard, no CODE-META analysis; review r8
  CM8-1 restored this after r7 had narrowed it). Such a
  page has no code-carrying original. The trust boundary stays: `pre`
  metadata in the suggestion is stripped, a code-named placeholder or raw code
  macro markup is refused (**422** `unapproved-code-macro`), the storage rules
  and R7/R8 apply.

Byte parity with the previous release is promised only on the base path. A
placeholder the page writes itself (`CQ_CODE_PLACEHOLDER_0`, split by markup
or not) is plain text on every path. After a rollback to a release before
#1958, a suggestion generated by #1958 shows its `[[[CODE-META …]]]` and
placeholder lines as text and loses frozen blocks on Accept: regenerate
suggestions after a rollback.

**Improve cache.** The generator caches only an output its Accept would take:
`canAcceptImproveOutput` runs `convertImproveOutput` (the conversion half the
Apply route runs: protectMedia, layout skeleton, `beginCodeMetaAccept`,
`markdownToHtml`, `replayProtectedMedia`, `finalizeCodeMetadata`) on the
generator's input page as that generation's #1958 suggestion, then both
exits' storage judges without a stored storage. The key also names the
source HTML's SHA-256 and `IMPROVE_CONVERTER_VERSION`, so an entry another
source with the same prompt, or another release's converter, wrote is never
found; a hit is re-checked with `canAcceptImproveOutput` against the
requesting page after its policy readmission and regenerated when the Accept
would refuse it (a policy refusal stays a refusal). A page with protected
code has a fresh nonce in every prompt, so its outputs are never cached.
Not foreseen: what the page's state at Apply time adds (a changed body, its
stored storage, #1955 link origins, R3), and nothing promises the provider
returns a usable output. The nonce is not a secret: it is visible to the model
and in the suggestion; it only tells this generation's placeholders apart.

**#1953-2 interface.** The remote Apply's authorization point (above) precedes
every evidence read; #1953-2 reads recovery evidence only after it.
`beginCodeMetaAccept(…, { witnesses: true })` returns one witness per
`codeBlockElements` element (every `pre` with a direct `code` child): the lexer
text of an unchanged plain fence, else null. `admitLegacyCodeMetadata(allowance,
ops)` runs once per finalized allowance and admits an op only on an uncarried
page, for an in-range ordinal no earlier op named, string-or-null values (not
both null), a witnessed, unannotated block with no twin; the storage rule then
accounts for exactly the admitted units. It does not verify which HTML element
received an op: two ordinals whose storage is identical (an empty options
object) cannot be told apart in storage, so #1953-2 checks the attributes it
actually applied per ordinal itself.

**Recorded limits.** R1: blocks that end with the same language and code keep
title and options only when all carry identical ones (a frozen block with an
editable twin included). R2: model-written code markup that is not a fence
or a plain `pre` is refused (a placeholder the writer names `code`, raw macro
markup, macro text in raw text, a template or a comment the CDATA pass
opens); raw markup Markdown writes as text, a fence showing macro syntax,
escaped prose and `data-macro-name="code"` on an element the writer reads no
macro name from are data. R3: a page whose own body yields a code macro
outside the writer's shape cannot Accept. R4: on the #1958 path a frozen or
code-carrying original without exactly one viable placement refuses the
Accept (422), never appended or copied; a pre-#1958 suggestion for a page
with annotated code refuses (see "Suggestions across the release").
R5: a placeholder in `pre`/`code` is never replaced; a protected block is placed only at its generation's nonce
token; an ordinary medium's token the page itself spells is replaced like any other, as before #1958 (D28 removed
the authored-literal rules). R6: an original that does
not verify refuses. R7 (Q8): a standalone Accept is refused when either
projection is unreadable, with or without code: such a page cannot Accept an
Improve result until it is edited. R8: on the remote exit a result whose
storage may hold a macro start tag and is unreadable is refused. Q9
(inference, not verified against a server): Confluence parses storage as XML,
so it would reject such storage too. Q14: identity is language and code, not
position; a block dropped by a container `isDroppingContext` does not know
while an identical macro is written elsewhere passes as a move, carrying
exactly the stored metadata. Edited code loses its title and options; a
heading made of a token binds nothing; there is no UI warning. R6 (review r1):
a frozen original one HTML parse cannot give back (a line feed before the
`code` of a `pre`, a CR outside code text) refuses every Accept of that page
until it is edited.

## Carrier recovery on pages synced before v0.10.0 (#1953)

Before v0.10.0, sync stored `body_html` without some Confluence carriers:
code-block title and options, status and TOC macro parameters, internal page
and attachment link destinations, and emoticons. The first save of such a page
wrote the stored HTML back and dropped them in Confluence. The pure matcher
(`confluence-carrier-reconcile.ts`, #1953-1) takes the stored HTML L, the
stored storage S and the writer's target HTML T, re-renders S, pairs each
carrier of L with the re-rendered one by its text and position, and writes a
carrier into T only where that pairing is unambiguous; anything else is a
counted skip (`no_element`, `ambiguous`, `changed`, …). It never reads the
network or the database.

The writers (#1953-2, `confluence-carrier-recovery.ts`) run it only while the
row is in lockstep: a Confluence row with storage and HTML, no
`local_modified_at`, no collaborative document, and no draw.io wrapper in L.
Every length is checked first (§3.6 stage 0): when L, S or T is past
2,097,152 UTF-16 units nothing is parsed or scanned and no exclusion is
reported; PUT, draft publish and the seed log `bound`, and an Apply with any of
them past the bound (T being its finalized HTML) runs nothing of #1953. Within the bound the
wrapper test is structural: L is parsed once and excluded when an element's
class list holds `confluence-drawio`, the selector `htmlToConfluence` and the
draw.io preview writer use, so an entity-spelled class is a wrapper and prose
naming the class is not. An excluded row writes T unchanged.

| Writer | When | Eligibility at reservation |
| --- | --- | --- |
| PUT `/api/pages/:id` | after the content authorization and the stale-edit tests (version, and the `editBase` of #2175 when sent), before image planning; a refused save evaluates no carriers | 409 `stale_content_revision` |
| Draft publish | before `assignTaskIds`, remote publish only | 409 `stale_content_revision` |
| AI Improve Apply | after finalize, remote exit only; code via #1958 witnesses | 409 `stale_content_revision` |
| Collaborative seed | writable load of a missing document, same transaction | no pending intent on the page |

A version restore runs no recovery from the live row (D9 R1). It recovers
from Confluence's own storage of the selected version (#2146): the snapshot's
`source_storage_sha256` admits one bounded evidence read by content, the
matcher runs with the snapshot as stored body and target, and
`requireExplainedTarget` requires the snapshot's DOM to equal, node for node,
the legacy projection of today's conversion of that storage (template content
included; an empty snapshot is compared too). Anything else sends the
snapshot as it was stored and answers a warning: `unverified` without kinds
or counts, or `partial` with the count of skipped records per kind. On the
110 legacy fixtures 52 of the 57 recoveries remain; a legacy page with a task
list is among the five that do not (today's conversion gives its tasks ids).
The restore pins its inputs with its intent (`pinned-inputs`; evidence and
`restore-carriers` only when recovery changed the HTML), so a replay derives
the same bytes and never reads the live row or Confluence for them. A changed result is re-checked under the reservation locks, so a
row that moved since it was read refuses rather than writing carriers from
another storage. On Apply, the legacy code metadata the matcher found is
admitted through `admitLegacyCodeMetadata`, and the attributes actually
applied per ordinal are compared with the reported operations
(`legacyCodeApplicationHolds`); a mismatch refuses the Apply
(`unapproved-code-macro`). When the recovery changed the HTML of an Apply
bound to a #1958 suggestion, #1958's bound-nonce refusal runs again on that
final HTML and its `htmlToText` projection, before the storage is derived:
a recovered value spelling the nonce refuses the Apply (422, logged as
`code-placement`) with nothing reserved or sent.

Each writer logs `Confluence carriers reconciled (#1953)` with the page id,
the writer, the outcome and per-kind counts, after the reservation commits.
An excluded row logs the kinds its storage may carry, and a stale or refused
write logs only its outcome. Lines never carry content, titles, link targets
or the marker. Outcome `none` is not logged.

Scoped exceptions (maintainer decision D9): version restore recovers nothing
from the live row (R1; its own evidence is described above); a collaborative Save over a room without the `confluenceCarriers` key
writes what the room holds and logs `collab.commit_carriers_unproven` (R2);
an existing room lineage is never replaced (R3); a row or block without proof
is skipped and counted (R4). Limits (design reductions R6-5, R6-6, R7-1 to
R7-6): a page whose storage the two readers do not read alike anywhere
recovers nothing; a container whose child blocks changed recovers nothing
inside it, except the one trailing empty paragraph the editor appends; links
of the #1955 kinds (blog post, space, shortcut, content entity, url) are not
recovered; a page with a non-flat task list recovers nothing (`bound`); a
reservation that finds a room or a local edit answers 409 and the retry writes
without recovery; a seed under the page's own pending collaborative Save, or
one that ends on a bound or a failure, writes no key; a kind with a skipped
record stays out of the key, so later Saves of that room keep logging it.
Re-sync restores the carriers to `body_html` while Confluence still holds
them; after a save that wrote the page without them, only Confluence's page
history does.

No migration and no backfill: a row is reconciled only when one of these
writers saves it. Rollback is a revert of the writer wiring; HTML already
published with recovered carriers is the carried HTML every release since
#1749/#1750 already reads and writes, and rooms that hold the
`confluenceCarriers` key keep working (an older release ignores the key).

## AI Improve layout preservation — boundary tokens (#765)

Confluence row/column layouts (modern `ac:layout` grids and the legacy
`section` / `column` macros) have no Markdown representation, so the Improve
round-trip used to flatten them to a single column. They cannot use the
opaque `protectMedia` tokens because — unlike media — layout cells contain
**prose the LLM must still be able to improve**.

Instead, `htmlToMarkdown()` — **only when called with
`{ layoutTokens: true }`** — emits **boundary tokens** as standalone lines
around the (still fully editable) cell content:

```text
[[[LAYOUT]]]
[[[LAYOUT-SECTION two_equal]]]
[[[LAYOUT-CELL]]]
…normal editable Markdown…
[[[/LAYOUT-CELL]]]
[[[/LAYOUT-SECTION]]]
[[[/LAYOUT]]]

[[[SECTION border=true]]] … [[[/SECTION]]]   ← legacy ac:section macro
[[[COLUMN width=50%]]]    … [[[/COLUMN]]]    ← legacy ac:column macro

[[[EXPAND name=expand open=0 title=FAQ%20entry params=]]]   ← expand macro (#1221)
…normal editable Markdown…
[[[/EXPAND]]]
```

`EXPAND` (#1221 stage 2) is the same mechanism applied to collapsible
sections, with one addition: its attrs carry values that are arbitrary user
prose, so `name`, `title` and `params` are **percent-encoded**. The token
grammar (`[ \t][^\]\n]*`) only forbids `]` and newline, but a value also has
to survive turndown's output, marked's Markdown parse and marked's HTML
escaping completely unchanged — the attrs are read back out of marked's HTML
by a plain regex, where a raw `&` would return as `&amp;` and `_foo_` as
`<em>foo</em>`. Everything outside `[A-Za-z0-9-]` is therefore encoded.
`open=<0|1>` carries the `<details>` `open` attribute; on write-back it
becomes an `expanded` parameter only for the macros that define one
(`ui-expand`), never for a native `expand`. The `<summary>` rides opaquely
in `title` and is **not improvable**: titles are short, rarely the thing
needing a rewrite, and a second boundary pair around them would add three
lines per section to the prompt and one more way into the 422 path. On
rebuild every value is HTML-escaped (percent-encoding protects the token
grammar; escaping protects the HTML), and a `params` value that is not a
JSON object is dropped rather than persisted.

An `EXPAND` may open at top level or anywhere prose may live — inside a
`LAYOUT-CELL`, a `SECTION`, a `COLUMN`, or another `EXPAND` — and `SECTION`
was widened to open inside an `EXPAND`, because Confluence permits a legacy
section inside an expand body.

#### Token provenance: the rebuild consumes, it does not re-discover

With a skeleton, the verified tokens are swapped for opaque alphanumeric
sentinels **before** `marked` runs and consumed by index afterwards. Nothing on
the HTML side matches brackets any more.

This is load-bearing, not tidiness. `turndown` escapes a literal `[[[EXPAND …]]]`
written in a page's own prose to `\[\[\[…\]\]\]`, which the markdown-side strict
scan cannot see — so #781's verification reports the echo clean. `marked` then
un-escapes it, and a rebuild that re-discovers tokens by regex counted the
prose as structure, failed the balance check, and let the all-or-nothing
drop-guard strip **every** token: the page's real expand macro was deleted at
HTTP 200. A balanced literal pair went the other way and *fabricated* a macro
out of the user's sentence. Consuming the aligned tokens by identity closes
both, and retires the post-rebuild backstop strip on this path — which had been
quietly emptying token-shaped text out of expand titles and macro parameters.

Two consequences reach non-expand pages, both deliberate and both strictly
safer than before:

- **Literal token text survives to the saved page.** A page documenting
  `[[[SECTION]]]` used to lose the sentence *and* its section macro.
- **An impossible page nesting fails closed.** If a stored document carries a
  sequence the storage format forbids, the apply is refused with the #781 422
  rather than stripped and saved. The freeze normally keeps such shapes opaque,
  so this is a backstop.

Model-*invented* token text is still stripped as hallucinated debris — the
escape is what tells the two apart, and #781's "hallucinated tokens are
stripped, never built" guarantee depends on it.

#### Alignment follows identity, and a surplus token is fatal

Two more rules, both about **which** section a boundary belongs to rather than
whether one survives.

- **Identity fast path.** When the echo's canonical tokens carry the skeleton's
  payloads in the skeleton's nesting **shape** — only the order of siblings
  differing — the rebuild uses the *echo's* token order, so each token renders
  its own payload beside its own prose. Rewriting the stream in *skeleton
  order* pinned a reordered section's title onto whichever body came first, so
  a model that merely reorganised a page saved "Rollback runbook" over the
  deploy steps. The same fix keeps a legacy column's width with its own prose.

  This is a **trade, not a strict improvement**. On a pure title swap — the
  model rewrote the titles and left the bodies alone — skeleton-order rebuilding
  restored the page's own titles, and the fast path instead believes the echo.
  It is the right default because reordering sections is a plausible thing to
  ask an assistant for, while swapping two titles between unchanged bodies is
  not, and because the alternative silently corrupts the common case. Where the
  echo is not canonical enough to prove identity, alignment refuses rather than
  guessing (see `identityConflict` below).

  The permutation must be **structure-preserving**: same tokens, same
  parent/child relations, siblings in any order. A re-nesting — two sibling
  sections becoming one inside the other — is refused, because a section the
  reader could see would end up behind a collapse toggle, which is the harm
  class the token-free recovery paths already refuse for expands.

  The fast path still runs the reconstruction machinery, so prose placement is
  normalised: returning the echo verbatim let a sentence the model added
  *between* two cells be saved as a direct child of `ac:layout-section`, a shape
  the storage format forbids.
- **A surplus token refuses the apply.** A token that reconciles with no
  skeleton entry used to be stripped as debris — but only *after* it had been
  allowed to anchor the alignment. Models routinely drop backslash escapes when
  echoing, so a page's own `\[\[\[EXPAND …\]\]\]` prose came back unescaped,
  became a real token to the scan, and moved a real section's boundary onto the
  prose. Anything the echo carries that the skeleton does not know is now
  refused, which also covers a model-invented wrapper pair. Alignment
  additionally rejects a match whose payload names a *different* section of the
  same kind; a payload naming none is the model editing a title, where the
  skeleton still wins.

The cost is that a page whose prose contains token text cannot be improved
while the model keeps stripping the escapes, and that a mangled echo carrying a
lookalike is refused rather than rescued. Both were previously "succeed and
delete something"; #785's note that a consumed lookalike is "the accepted price
of recovering a mangled echo" no longer holds — the price was the user's words.

**Known limit.** "Surplus" means *reconciles with nothing*. A lookalike whose
kind the skeleton does contain is **matched** instead, so on an echo that
dropped its real tokens the lookalike can still become the boundary and split
the paragraph it sits in. Closing that would mean refusing every echo with a
token deficit, which is exactly the dropped-close recovery #781 exists for, so
it is left open deliberately. It needs both a page whose prose spells a token
its own layout uses *and* a model that dropped the real ones.

#### Token-free recovery does not apply to expands

`wrapProseInSingleSlot` and `splitProseByAnchors` both assume a prose-bearing
slot **partitions** the document. True for layout cells; false for an expand,
which is a page fragment with ordinary sibling prose. Applied there, a page
that lost its `EXPAND` tokens had its heading and every surrounding paragraph
moved *inside* the collapsed section (single slot), or its between-section
prose pulled into the preceding one (anchor split) — nothing lost, but the page
hidden behind a toggle and pushed to Confluence at 200. There is no safe guess
to make, so a skeleton containing an `EXPAND` open skips both paths and takes
the 422.

`layoutTokens` is set solely by the Improve route
(`assembleContextIfNeeded` in `routes/llm/_helpers.ts`). Every other
`htmlToMarkdown` caller — quality scoring, auto-tagging, diagram context,
version-compare summaries, page imports — keeps the default flattened
output, so raw `[[[…]]]` tokens never leak into prompts or user-visible
text. In the Improve flow's sub-page mode the **parent page** conversion
emits tokens too (apply-time skeleton alignment runs against the parent;
without its tokens an Improve of a multi-cell layout page with
`includeSubPages` was guaranteed unrecoverable) — but **sub-page**
conversions stay token-free: a truncated sub-page token sequence could be
echoed by the model into the parent page's output and build layout that
never existed on the parent (truncation only ever affects sub-pages — the
parent always goes first). Legacy sections/columns **and expand sections**
nested inside markdown-constrained containers
(`td`/`th`/`li`/`blockquote`/panels) never emit tokens either — they stay
opaque-frozen via `protectMedia` (see above), and `extractLayoutSkeleton`
runs over the **protected** HTML so a frozen subtree is invisible to both
sides symmetrically (otherwise every apply on such a page would 422).

Tokens carry the structural attributes (`data-layout-type`, `data-border`,
`data-cell-width`). `markdownToHtml()` then:

1. normalizes the Markdown so every token sits in its own paragraph (in case
   the LLM merged adjacent token lines), skipping fenced/inline code so
   literal token text in code is never touched;
2. validates the whole token sequence for **balance and nesting** (a
   `LAYOUT-SECTION` may only open directly inside a `LAYOUT`, a `COLUMN`
   only inside a `SECTION`, …);
3. if valid, converts the token paragraphs back into the
   `div.confluence-layout*` / `div.confluence-section` /
   `div.confluence-column` wrappers, or a `<details>` + `<summary>` for
   `EXPAND` (which `htmlToConfluence()` already maps losslessly to
   `ac:layout*` / `section` / `column` / `expand` / `ui-expand`) — close-tag
   emission is kind-aware for that reason;
4. **drop-guard (no skeleton — markdown imports etc.):** if the LLM mangled
   the tokens (unbalanced, reordered, case-changed), ALL tokens are stripped
   instead — the content degrades to the old flattened form, but the page is
   never corrupted and raw `[[[…]]]` text never reaches the saved page.

Steps 2–4 operate only **outside `<pre>`/`<code>` elements**: literal token
text inside code blocks (e.g. documentation about the token syntax) is
data, never rebuilt into layout divs, never stripped, and never able to
poison the balance validation of the real tokens.

`/llm/improve` appends `STRUCTURE_PRESERVATION_INSTRUCTION` (from
`prompts.ts`) to the system prompt whenever the markdown contains boundary
or media tokens, instructing the model — with a few-shot example (#781) —
to keep them verbatim. It also refuses to **cache** a response that lost
every token (`hasRecoverableLayoutTokens`): the 422 message tells the user
to run Improve again, and a cached token-less response would otherwise
replay on every retry until the LLM cache TTL expired. The same verdict is
sent to the frontend as `layoutTokensLost` on the final SSE event, so the
Improve diff view can warn before the user hits Accept — authoritative
over any client-side token heuristic, which cannot recognize
mangled-but-recoverable spellings.

### Skeleton-guided token recovery + 422 fallback (#781)

The #765 drop-guard was all-or-nothing: one token mangled by the model
(real local models routinely lower-case, merge, translate, or drop the
unusual `[[[…]]]` lines) silently flattened the whole layout — and the
flattened body was pushed back to Confluence. #781 replaces silence with a
layered defense built on one invariant: **never silently flatten**.

The key insight: the system *knows* the exact expected token sequence — it
generated it from the original document. Recovery therefore never trusts
the LLM's echo; it aligns whatever came back against the known skeleton:

1. `extractLayoutSkeleton(bodyHtml)` derives the expected open/close token
   sequence (with section types / column widths) from the page's **current**
   `body_html` — deterministic, exactly like the #723 media-token
   re-derivation, so nothing is persisted. Frozen legacy wrappers are
   skipped (they travel opaquely, see above).
2. The apply route passes it to
   `markdownToHtml(improvedMarkdown, { layoutSkeleton })`, which scans the
   markdown (outside code) with a *tolerant* token matcher — lower/mixed
   case, 2–4 bracket runs, markdown-escaped `\[`, `\` instead of `/` closes,
   `LAYOUT_CELL` / `LAYOUT SECTION` kind variants, emphasis-wrapped tokens,
   junk attrs — plus two unwrapping fallbacks for token-only code fences and
   a fence wrapped around the entire output. The tolerant matcher is an
   **escalation**, not the default: candidates are first evaluated with the
   strict canonical matcher, and only when no candidate's intact canonical
   tokens cover the full skeleton does the loose scan run. So when the
   echo's real tokens are intact, token lookalikes in user prose (e.g. a
   literal `[[[layout]]]` in a sentence about the syntax) survive as prose
   instead of being consumed as debris — only exact-canonical lookalikes
   remain exposed, the pre-#781 status quo.
3. Found tokens are **greedily aligned, in order, onto the skeleton**. Close
   tokens and pure container opens (`LAYOUT`, `LAYOUT-SECTION`) are
   re-derivable and may be dropped by the model; every **prose-bearing open**
   (`LAYOUT-CELL`, `COLUMN`, `SECTION`) must be found — otherwise a cell
   boundary is genuinely lost (e.g. two cells' prose merged).
4. The markdown is rewritten with **canonical tokens from the skeleton**
   (section types and widths always come from the skeleton, never from the
   echo), unmatched token debris is stripped, and prose that would land in a
   storage-format-invalid slot (e.g. between two cells) is deferred into the
   next cell. The result is verified token-for-token against the skeleton
   before use — any residual mismatch fails closed.
5. **Hard fallback:** when alignment is impossible, `markdownToHtml` throws
   `LayoutRecoveryError` and `POST /llm/improvements/apply` responds
   **422 Unprocessable Entity** with a human-readable message (surfaced as a
   toast by the frontend). The page is **not** modified locally and nothing
   is pushed to Confluence — a flattened body can never be saved silently.
   An empty skeleton (layout-free page) also strips any *hallucinated*
   tokens instead of building layout that never existed. Two exceptions
   recover even when the model dropped **every** token:
   - a skeleton with exactly **one** prose-bearing slot (a `single`-layout
     page): all prose can only belong in that one cell, so it is wrapped
     there (debris stripped, same token-for-token verification);
   - a **multi**-slot skeleton whose cells' **leading prose survives**: the
     skeleton carries each cell's leading text as an `anchor` (captured by
     `extractLayoutSkeleton`), and `splitProseByAnchors()` re-slots the
     output at the anchors — matched case-insensitively, through markdown
     emphasis and whitespace churn. Strictly all-or-nothing: every slot
     needs an anchor, every anchor must match exactly once and in skeleton
     order, and any unrecognized token-shaped remnant bails; otherwise the
     422 stands. (This is the observed real-model failure shape: small
     local models return the improved prose with every token gone while
     cell-leading headings/markers survive verbatim.)

Note that greedy in-order alignment guards the layout **structure**, not the
prose-to-cell **assignment**: a model that swaps two cells' content yields
the swapped prose inside the correctly preserved structure — every boundary
still aligns, so the 422 cannot (and does not try to) detect it. The
guarantee is "never flatten, never corrupt the grid", not "every paragraph
is in the cell the model meant".

Callers without an expected structure (markdown page imports, the summary
worker) keep the legacy no-skeleton drop-guard semantics of step 4 above.

The in-body **labels macro** is the opposite case: it is atomic (no editable
prose), so since #765 it is kept as a
`<div class="confluence-labels-macro">` placeholder on sync-in (it was
previously dropped per #348, which silently deleted the widget from the
Confluence page on any write-back) and opaque-protected through Improve via
`protectMedia`. Page-label *metadata* (`pages.labels`) is unaffected by
Improve: the apply handler never touches the column and the Confluence
`updatePage` call sends only title+body, which does not modify labels
server-side.

## Attachments

There are **two disjoint attachment stores**, not one. Which store a file
lives in follows the owning page's `source`, and both appear in `body_html`
as URLs — so anything that changes `source` must migrate the files *and*
rewrite the references.

| | Store A — Confluence cache | Store B — local store |
|---|---|---|
| Module | `domains/confluence/services/attachment-handler.ts` | `core/services/local-attachment-service.ts` |
| On disk | `<ATTACHMENTS_DIR>/<key>/<filename>` | `<ATTACHMENTS_DIR>/local/<page id>/<filename>` |
| Key | `confluence_id` for Confluence pages; the numeric `pages.id` for standalone pages | always the numeric `pages.id` |
| Metadata | none — the filesystem is the index | `local_attachments` table (migration 064) |
| Served by | `GET /api/attachments/:pageId/:filename` | `GET /api/local-attachments/:pageId/:filename` |
| Authority | a **cache** — a miss can be re-fetched from Confluence | **source of truth** — there is no upstream |

Images, drawio diagrams, and PDFs on Confluence pages are downloaded during
sync into Store A and rewritten in `body_html` to
`/api/attachments/{confluence_id}/{filename}`. A standalone article ends up
using *both*: images pasted into the editor go to Store A under its numeric
id, while draw.io saves and explicit uploads go to Store B.
Images pasted or imported into a **Confluence** page's editor land in Store A
too, under the page's `confluence_id` (`imageAttachmentPageKey`). Like a
standalone article's pasted images, they have no upstream copy until the page
is published, so a miss cannot re-fetch them. A sync that brings a newer
upstream version therefore removes only the files the incoming body references
or no local source references ([`08-flow-sync.md`, version-jump attachment cleanup](./08-flow-sync.md#version-jump-attachment-cleanup-1773)).

Draw.io XML is retained as a `.drawio` sibling, never relabelled as PNG.
The converter defaults to an unavailable presentation; the shared
cache-aware publication step validates PNG framing, checksums and compressed
raster data before emitting an image. Declared raster output is capped at
256 MiB before decompression; oversized previews remain unavailable without
discarding their editable sources. Missing source and preview are checked
on unchanged-page syncs without treating an XML-only preview as a permanently
failed attachment; the ordinary conflict policy protects local edits when a
later attachment changes the presentation. Both editor schemas preserve the
source URL, and relocation re-keys and stages the source. No renderer or
image-analysis provider is required to preserve it.

`assertLocalPageAccess` rejects any page whose `source` is not `standalone`,
so Store B becomes unreachable the moment a page turns Confluence-backed.

### Relocate between the stores (#1123)

`POST /api/pages/:id/relocate` migrates a page's attachments as part of the
move. It is not a rename — the key changes, so every reference in `body_html`
changes with it.

- **local → Confluence.** Files are collected from Store A (numeric key)
  *and* Store B, uploaded to the new Confluence page with `updateAttachment()`,
  and written into Store A under the new `confluence_id`. Every `<img src>` is
  normalised onto `/api/attachments/…` and tagged with
  `data-confluence-filename` **before** `htmlToConfluence()` runs: its selector
  is `img[src^="/api/attachments/"]`, so a Store B image that skipped this step
  would survive into storage format as a raw `<img>` pointing at a route
  Confluence cannot reach. `body_storage` is then generated from the storage
  Confluence accepted, and the `local_attachments` rows are deleted — they
  would otherwise be permanently unreachable. An upload failure **aborts the
  whole move**: publishing an article whose `ri:attachment` references point at
  files that were never uploaded is worse than not moving it.
- **Confluence → local.** Files are copied from Store A into Store B and a
  `local_attachments` row is inserted for each, inside the move transaction.
  References become `/api/local-attachments/{page id}/{filename}` — the route
  the frontend already uses for a standalone page's draw.io round-trip.
  **`body_storage` needs no rewrite:** storage format references attachments as
  `<ri:attachment ri:filename="…">`, which carries no page key. It is kept
  verbatim so macro fidelity survives a later move back.

Bytes are always **copied** before the transaction commits, and the old
directory is removed only afterwards, best-effort. A filesystem operation
cannot join a database transaction, so the split is deliberate: the worst case
is an orphaned directory, never a missing image.

**Anchors are re-keyed too, not just images** — `<a href="/api/attachments/…">`
is a live case, not a defensive one (#1169). The Markdown import (#1133)
produces one whenever a link targets an internal attachment URL: `href`
survives `markdownToHtml` and DOMPurify verbatim, and `htmlToConfluence`
*preserves* the anchor rather than converting it, so it round-trips through
`body_storage` intact. Since a move stages the bytes under the new key and then
deletes the old directory, an un-rewritten anchor is a dead link. Only images
are *marked* for publish (`data-confluence-filename`), because only
`img[src^="/api/attachments/"]` becomes an `ri:attachment`; an anchor's href
therefore reaches Confluence as a raw internal URL, which is imperfect and
pre-dates #1164. Confluence's own attachment links arrive as
`<a href="#confluence-attachment:…">` (since #1748 a percent-encoded filename,
then `?` attributes) and never match the prefix, so they are left alone.

Hidden entries in a Store A directory are skipped rather than migrated (#1169).
No write path in either store can create one, so a dot-named file is always
foreign — `.DS_Store`, an AppleDouble sidecar, an rsync temp file — and reading
it used to fail the entire move. A `local_attachments` row naming an unstorable
file is a different case: it is a record the app claims to own, so the move
refuses with a `400` that names the file rather than dropping it silently. The
two stores disagree on what is storable (the cache rejects NUL bytes, the local
store caps at 255 characters), so a move checks a filename against **both**.

### Images are RETRIEVAL input, not pipeline input (#1115)

Nothing in this document changed when the image index shipped, and that is the
decision rather than an omission (ADR-025's amendment to ADR-003). An `<img>`
still converts to an `<img>`, its *text* contribution to embedding input is
still whatever alt text it carries, and there is **no image → Markdown step, no
OCR and no new conversion rule**. What the image index consumes is the
attachment's **bytes**, read straight off disk and handed to a vision-language
model — the same route #1154's uploaded images take, and the reason
`document-extractor.ts` has no image branch.

Two things this pipeline nonetheless owns, because the index depends on them:

- **The enumeration key is this pipeline's own output, URL-DECODED.** The
  converter writes `<img src="/api/attachments/<key>/<file>">` with `<file>`
  percent-encoded while the file on disk carries the DECODED name, so
  `extractImageReferencesFromHtml` decodes the final segment — and a mis-encoded
  key resolves to the same silent `null` as an absent file.
- **The store follows the URL PREFIX, never `confluence_id IS NULL`.**
  `/api/attachments/` means Store A and `/api/local-attachments/` means Store B,
  and a relocated page proves why: it has no `confluence_id` and its bytes are
  in Store B, so the null test names the Confluence tree for exactly the pages
  whose bytes left it. One page can legitimately carry both prefixes.

`buildPageImageUrl` (`core/services/image-references.ts`) is the exact inverse
of that enumerator and shares its directory rule, so the reader's key and the
citation's URL cannot drift. Design of record: ADR-027 (ADR-025 is superseded
in full — #1618 stage 2 retired the image-embedding space);
operations: `docs/runbooks/image-analysis.md`.

**Analysis text is DERIVED data, still never a conversion rule (ADR-027).**
The paragraph above stays true of it. Every attachment writer raises
`image_analysis_dirty` through `core/services/image-analysis-dirty.ts` and
every body writer raises it inline, gated on `body_html`, and the reconcile
(`domains/llm/services/image-analysis-reconcile.ts`) claims that flag before
enumerating. A generative vision model reads the attachment's bytes at
ingestion and its output is stored in `page_image_analyses` and composed by
`embedPage` into `page_embeddings` rows — it is never written into
`body_storage`, `body_html` or `body_text`, never shown in the editor, and
never round-tripped to Confluence or Notion. `<img>` still converts to
`<img>`; `htmlToEmbeddingText` still contributes only the alt text;
`document-extractor.ts` still has no image branch; there is still no OCR
*step in this pipeline* — the transcription lives beside the page as
searchable evidence with `metadata.source = 'image_analysis'`, and the two
enumerator rules above (URL-decoded key, store from the prefix) are exactly
what the candidate's reconcile reuses to find the bytes. Design of record:
ADR-027.

See [`08-flow-sync.md`](./08-flow-sync.md) for where this hooks into the
sync pipeline.
