# LLM and RAG

Moved verbatim from `CLAUDE.md`. Paths are relative to the repository root.

## LLM Provider Model (ADR-021)

N named `openai-compatible` providers in `llm_providers` table, configured via Settings → AI Models. Each use case (chat / summary / quality / auto_tag / embedding) inherits a default or pins an explicit `provider+model` — **except `rerank` (#1104), which never inherits: unassigned means the rerank stage is disabled** (it targets a Cohere/Jina-style `/v1/rerank` endpoint the default provider cannot serve; `resolveRerankUsecase`, not `resolveUsecase`, and a dedicated `rerank-client.ts` sharing the queue/breaker infra) **and `image_analysis` (#1115, ADR-027 D3/D7), which never inherits for the same reason one rung stronger** — a text-only model answers the request with a fluent description of nothing, so the assignment is probe-gated and unassigned PAUSES the analysis worker (see the multimodal block below) **and `image_analysis` (#1615, ADR-027 D3), the third rung: the assignment IS the egress control** — no page image leaves the host until an admin has saved a provider for it, so unassigned means no new image analysis, never the default or the chat provider; the PUT probes the pair synchronously with the known-content vision probe and refuses with 422 `{reason}` (`no_provider` / `no_model` / `text_only` / `unconfirmed`) before any row is written, `resolveImageAnalysisUsecase`, and the last `true` identity is retained in `admin_settings.image_analysis_identity` across an unassign (pause, not purge). Ollama uses its `/v1` shim — not a separate protocol. Queue + per-provider circuit breakers wrap every outbound call in `openai-compatible-client.ts`.

**Provider reconnect invalidation (#1794).** Redis pub/sub does not replay
missed provider changes. On subscriber reconnect the LLM cache-bus advances
its local version and notifies bump listeners, so the next resolver reads
current configuration from PostgreSQL. It also clears all provider dispatchers
and breakers: a missed deletion can concern a provider tested without ever
entering the resolver cache. An inactive bus retains synchronous local
invalidation on writes.
Provider queries capture that version before reading and repeat the SELECT if
it changed in flight, including empty results and enterprise overrides. An old
Postgres snapshot must never be cached under the post-reconnect version.

**Client inference (#1418 / ADR-026) is not an ADR-021 use case.** The browser WebGPU SLM never inherits, never talks to Hugging Face, and falls through to #1417 / `/llm/improve` when it is not ready. Unassigned `inline_completion` plus the Editor setting “Use on-device suggestions when no server model is assigned” (default on) may run local ghost text only when the worker is ready. Hunspell EN/DE is a separate MIT worker, not GPU. Runbook: `docs/runbooks/client-inference.md`.

The editor's availability gate checks GPU eligibility, not worker readiness:
the completion path must remain reachable to warm a cached local-only model
after a reload, hidden tab, or idle unload. Render only completed inference.
Transformers v4 uses ORT's **asyncify** WebGPU runtime, not JSEP; keep its
`.mjs` JavaScript MIME type and `.wasm` same-origin, and disable
`env.useWasmCache` because that cache imports executable `blob:` URLs which
CSP deliberately refuses. Inline generation applies the installed tokenizer's
chat template with `enable_thinking: false`; never spend the 8/48-token budget
on reasoning or render it as ghost text. Unload must await pipeline disposal,
not just drop its reference: otherwise reload can fail with `std::bad_alloc`.
Downloaded bytes are not GPU readiness; settings must not claim they are.

Server inline completion disables reasoning in two steps. The first request
carries `nonThinkingExtras` (`think: false`,
`chat_template_kwargs.enable_thinking: false`) — fields tolerant hosts
IGNORE. `reasoning_effort: 'none'` (`reasoningOffExtras`) goes ONLY on a
single retry after a reply with no visible text, because tolerant hosts
PARSE it: vLLM 0.10–0.12 400 on `"none"`, and newer vLLM forwards it into
chat templates that can raise (a 500). That retry's failure yields the empty
first reply and never counts against the provider breaker. LM Studio is the
host that needs the retry. Keep both hints off strict hosts. Never render
reasoning as ghost text or raise the inline token budget to compensate for
an ignored thinking hint. Troubleshooting is in the client inference
runbook, including stale server-model assignments.

Provider reasoning is removed with `think-blocks.ts` (`stripThinkBlocks`, or
`stripClosedThinkBlocks` where only closed blocks matter); never add a local
`<think>` expression. A conversation title cut inside reasoning keeps the
question-derived title.

The vision probe matches visible text only. An in-order match wins even on
truncation: tagless reasoning from a host-supplied opener is indistinguishable
from an answer. Without a match, unclosed reasoning, the token limit, or
inline reasoning stripped to whitespace/empty text gives `null`, in that
order. An empty `stop` reply without inline markers stays `false`, even if the
host sent out-of-band `reasoning_content` that the client discarded. Keep the
512-token budget and send no thinking hint. Reads retry a `null` verdict after
five minutes; existing booleans remain cached for 30 days unless re-probed.

**Legacy env vars** (`OLLAMA_BASE_URL`, `OPENAI_*`, `LLM_BEARER_TOKEN`, `DEFAULT_LLM_MODEL`, `SUMMARY_MODEL`, `QUALITY_MODEL`, `LLM_MAX_CONCURRENT_STREAMS_PER_USER`, `COMPENDIQ_LICENSE_KEY`, `RAG_EF_SEARCH`) are **deprecated bootstrap fallbacks** — consulted only on fresh install when the DB row / `admin_settings` value is absent. `EMBEDDING_MODEL` is one rung further gone: it is **fully inert** since migration 054 (#1114) — `llm-provider-bootstrap.ts` keeps it in `DEPRECATED_VARS` only so that setting it logs a notice, and nothing reads its value, so a fresh install resolves the `embedding` use case to the default provider's `default_model` until an admin assigns it. (`EMBEDDING_DIMENSIONS` is unaffected — it is still the fallback for a missing `admin_settings.embedding_dimensions` row.) Don't add new env-driven LLM config; extend the providers table or `admin_settings` instead.

**Deep search reuses `chat` — do not give it a use case (#1112).** Multi-query expansion asks the `chat` model for two paraphrases of the question, retrieves all three phrasings and fuses them (`multi-query-search.ts`, in front of `hybridSearch` — `/api/search` paginates and must never expand). It is one extra completion for a one-sentence rewrite, so a sixth ADR-021 assignment would be a knob every operator has to set before the feature works at all. It is per-request and **default off** (`deepSearch`, the `searchWeb` precedent), it never expands an exact-identifier or pasted-error query (#1107 pins the first, and the second IS the literal FTS matches), and every failure — timeout, open breaker, no assignment, unparseable reply — soft-fails to the original query alone. Design of record: `docs/architecture/09-flow-rag-chat.md`.

**The toggle that sets it must never be sticky (#1119).** Measured on the #1102 fixture with the rerank stage live, expansion is a large win on the query class it targets (vocabulary-gap R@1 .182 → .424, n=33) and a *loss* on ordinary queries (R@5 .921 → .866 over the other 164, 2W/11L, **McNemar exact p = 0.0225**), at 1.40 → 3.76 s/query. It is net-positive only when a person picks it for the question that needs it, so the chat-surface control is **per-question and resets after every ask** — never a persisted preference, never a remembered mode. A sticky toggle silently applies the measured regression to every ordinary question that follows it. **Shipped in #1119 as `DeepSearchToggle`**, on both Ask composers (`/ai`'s `AskModeInput` and the dock's `DockPanel`) — the two surfaces that post `/llm/ask`. The enforcement is *where the state lives*: plain `useState` in each composer, read into the body and cleared at submit beside `setInput('')`, before the `await`. Not `AiContext` (`thinkingMode` writes localStorage there, `includeSubPages` survives every ask), not `AiThread` (12 retained threads, so it would be per-conversation sticky), not `ai-dock-store` (ephemeral today, but a store is the thing later work persists), not a `?deep=1` param. The reset sits **inside** the submit handler past its guards, so Enter on an empty composer cannot silently discard the choice and an abort or error cannot leave the toggle lit. It clears at two further boundaries: a **dock chip run** (Improve / Summarize / Diagram / Quality post to routes that do not take the flag — a lit control describing a mode the request is not in) and a **thread switch on `/ai`**, which since #1361 keys on `AiContext`'s `activeThreadId` rather than on the sidebar — New chat, opening a saved conversation and Back/Forward between two `/ai/c/:id` URLs all swap the thread under a mounted composer that no remount tidies up, while typing, a `?q=` prefill and a first answer's promotion from `draft` to `conv:<id>` deliberately leave it lit because none of those is a different conversation. **The copy names the downside on screen, at rest, and is wired to the control with `aria-describedby`** — a caveat that lives only in a `title` is unreachable by touch, keyboard and screen readers, and "Slower; this question only." reads as slower-BUT-better, the inverse of what was measured. The cost is quoted as **about 2.4 seconds**, not "roughly 2": the delta is 2.36, and rounding down flatters the feature this whole paragraph exists to keep opt-in. `AskMode.test.tsx` and `AiDock.test.tsx` each fail if the flag survives a send, a remount, a chip run or an `activeThreadId` change, on any storage write, and if the caveat stops being visible or stops describing the control.

**Multimodal image retrieval (ADR-027; #1115/ADR-025 retired).** ONE design is on record. A generative vision model *analyzes* each referenced raster at ingestion into bounded, versioned text, and `embedPage` embeds that text with the ordinary text embedder as provenance-marked `page_embeddings` rows (`metadata.source = 'image_analysis'`, after every authored chunk, excluded from `page_avg_embedding`, never crossed by sibling assembly), indexed lexically through a per-chunk `chunk_tsv` (migration 117) — one index, one query embed, no third RRF leg, and a text-only chat model can cite the picture. **#1618 stage 2 RETIRED ADR-025's legacy image-embedding leg** (migration 118): `page_image_embeddings`, `pages.image_embedding_dirty`, the `image_embedding` use case and its six `admin_settings` rows, `image-leg-search.ts`, `vl-embedding-client.ts`, the MRL truncation width, the `rag_image_leg_enabled` toggle, the third RRF leg, `degraded_reason = 'image_leg_unavailable'` and the `image_only_context` refusal are all gone. **The basis was "Remove it, nobody was using it in production." — unused in production plus maintenance burden, explicitly NOT a measurement** (ADR-027 A-5): #1619's pre-registered primary (B vs A) was never measured, because arm A needs a VL *embedding* endpoint the owner declined to stand up. Do not describe the retirement as measurement-justified, and do not describe ADR-025's leg as live. ADR-025 is superseded IN FULL by ADR-027, except its **Measured** sections and D8/D8b, which survive as the optional chat attachment. Design of record: ADR-027; operations: `docs/runbooks/image-analysis.md`, and `docs/runbooks/image-embedding-retirement.md` for the cutover and its rollback. **The use case.** `image_analysis` is `rerank`-shaped: it never inherits, and unassigned PAUSES the worker rather than degrading retrieval (D7). Probe BEFORE the assignment row is written — a tri-state vision probe, and a failure is a 422 that refuses the row, because a wrong verdict here fills the corpus with plausible garbage (D3). The retained inference identity is `provider:model@baseUrl` hashed into `page_image_analyses.identity_hash`; a change to it re-pends every row through D5's validity predicate, with payloads KEPT so an unchanged picture comes back `reused` at no vision call (D5/D7). **Intake** (`image-intake.ts`, `image-analysis-worker.ts`). Take the store from the URL PREFIX in `body_html` — `/api/attachments/` vs `/api/local-attachments/` — never from `confluence_id IS NULL` (a relocated page has no `confluence_id` and its bytes in the local store). Skip and COUNT, never resize: SVG, draw.io XML behind a `.png`, over `MAX_IMAGE_BYTES`, over `MAX_IMAGE_DIMENSION`, missing, past `rag_images_per_page_max`, external with the knob off (D10). **`pages.image_analysis_dirty` IS the queue** (D6.2): raise it from every writer that can move an image — the attachment writers through `core/services/image-analysis-dirty.ts`, the `body_html` writers inline in the UPDATE they already own — and clear it only when nothing FAILED, because a skip is a fact about the file and a failure is a fact about the endpoint. Let the reconcile KEEP a `missing` row: clearing a cached file never touches `body_html`, and the lazy re-fetch refills it. The one other thing that removes rows is the #1349 attachment orphan sweep (`attachment-sweep-service.ts`, admin-triggered and dry-run-first), and the two cannot collide — a file it removes is referenced by no body anywhere, and a `missing` row's file IS referenced, so it sits in the sweep's global keep-set. The sweep's rules are stated once, in that module's header; operator view in `docs/ADMIN-GUIDE.md`. Event-driven removal obeys different rules: a hard delete or purge drops `local/<pk>/` and `page-icons/<pk>/` unconditionally, and the shared-keyspace `<pk>/` only when no page claims that `confluence_id` and the directory has aged past a 5-minute grace, consulting NO keep-set (`standalone-attachment-cleanup.ts`); every icon discard rides a COMMITTED `DELETE … RETURNING id`, never a rollback branch. Run the worker under `worker:lock:image-analysis` on the #1612 batch pattern, never the per-user `embedding:lock:*`, and renew its holder epoch from a timer armed for the run's LIFETIME (D13). Sync must NEVER kick it: it has its own repeatable job. **The answer path** (`retrieved-images.ts`; ADR-025 D8/D8a/D8b, ADR-027 D11/D12). **Derived provenance is the only candidate set** — a row's `derived.attachmentKey`, never a whole-set fallback. Read attachment bytes through `core/services/attachment-store.ts`'s `resolveAttachmentBytes`, which applies **no ACL** — legal only after retrieval has applied `visiblePagesPredicate` and the EE per-page filter, which is why the pick is a `domains/llm` service and why `attachment-store.test.ts` walks `src/routes` and fails if any file there names it. Attach bytes only when `getVisionCapability` reads exactly `true` in the caller (`llm-ask.ts`); `false` and `null` both mean text-only. Order the parts text, the USER's own attachment, then the retrieved ones; add ONE system sentence only when a picture was attached. Say NOTHING when a gate shuts: the answer is text-only and UNQUALIFIED, the pictures stay in `sources[]`, and the fact is stated once beside the Retrieval knob (D8). Never count a retrieved image as `otherGrounding` — the pick runs after the refusal decision. Keep `RETRIEVED_IMAGES_BYTE_BUDGET` a CONSTANT derived from `MAX_IMAGE_BYTES` (D8b). Audit COUNTS only, base64 never. Put cited pictures on the `/llm/ask` wire as `kind: 'image'` with `similarity: null` and D12's attachment provenance, appended after the page and web entries, capped at `rag_answer_max_images`; since #1361 the same ENTRY is persisted per assistant turn through the chip allow-list — `toPersistedSources` copies `kind`/`attachmentUrl` together, never singly — and echoed back by `GET /llm/conversations/:id`. **Settings surfaces.** Settings → AI Models → LLM providers carries the **Image analysis (vision)** row — the assignment, the **Last probe** chip and **Re-check**, which re-adopts the identity through D7 with the re-analysis scope disclosed first. Settings → AI Models → Embeddings carries the **Image analysis** progress card. Settings → AI Models → Retrieval carries **Images per page**, **Index external images** and **Images shown to the model**, with a MUTED unassigned note and the controls left enabled (`RetrievalTab.test.tsx`).

LLM response-cache stampede locks carry one UUID per acquisition. Callers keep
that token through generation, renew it while `/llm/generate` is streaming, and
release it with an atomic ownership-checked Lua delete; an expired holder must
never renew or delete a successor's lease. A Generate waiter flushes SSE
keepalives while it waits and retries lock acquisition after a holder releases
without caching, so a poll timeout cannot start a duplicate while the lock is
still live. Redis acquire errors still fall back to unlocked generation.

The LLM response cache is shared across users, so its key must carry the
prompt text the model receives, never a request field that names an input
(a `pageId`, a URL list). `buildLlmCacheKey` hashes the system and user text;
`buildRagCacheKey` requires `prompt: { system, user }`, because `/llm/ask`
assembles the page tree, custom prompt and fetched docs per caller.
Anything added to a prompt must reach that text or the key; image parts enter
by the digest of their bytes (`imageHash`, the retrieved images' `sha256`),
never by name or size. Only history-free
asks write the `/llm/ask` cache; a follow-up is grounded in the asker's own
thread, which the key does not carry.

A streaming route aborts its provider request on the response's `close`
(`reply.raw`), as `streamSSE` does, and seeds the abort from
`reply.raw.destroyed`; a POST's `request.raw` has already closed and never
reports socket loss (#1719). A disconnected ask persists, caches and titles
nothing and records one `error` / `Client disconnected` audit entry.

A provider `error` frame inside a 200 stream is `ProviderStreamError`; the
provider's text stays on its `detail`. Only a stream that reached `[DONE]`
without one is a result. Client-facing failure text comes from
`streamFailureMessage`, and a blank assistant turn is not grounding (#1728).

LLM inference audit hooks receive message role/length summaries and
`promptHash`, never prompt plaintext. Producers hash the actual provider
messages as ordered JSON tuples of role and content, retaining structured
text/image parts and their order; the CE writer persists that digest unchanged.
Hashes from before #1790 used length summaries and are not comparable to new
fingerprints. Cache replay is not an inference audit event.

Every route that dispatches through `streamSSE` passes `promptInjectionDetected`
and `sanitized` as defined booleans in `audit`. `promptInjectionDetected` is true
when the sanitizer reports warnings for any model input, including web sources
and diagram instructions; `sanitized` is true when that input changed.

**Removed (do not revive):** `LLM_PROVIDER` was the legacy two-slot toggle and is gone — replaced wholesale by the `llm_providers` table + per-use-case assignments.
