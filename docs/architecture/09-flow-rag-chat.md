# 9. RAG Chat Flow

End-to-end flow for a user's question through the RAG pipeline. Implemented
in `backend/src/routes/llm/llm-ask.ts` (SSE) with retrieval in
`backend/src/domains/llm/services/rag-service.ts`.

## Sequence

```mermaid
sequenceDiagram
    autonumber
    participant FE as Frontend (AiAssistantPage)
    participant BE as /api/llm/ask (SSE)
    participant SAN as sanitize-llm-input
    participant RBAC as rbac-service (per-req scope)
    participant RAG as rag-service
    participant EMB as embedding provider<br/>(resolveUsecase('embedding'))
    participant PG as Postgres (pgvector + FTS)
    participant SP as subpage-context
    participant CF as Confluence
    participant MCP as mcp-docs / searxng
    participant CACHE as llm-cache (Redis)
    participant PROV as chat provider<br/>(resolveUsecase('chat'))
    participant PROV2 as rerank provider<br/>(resolveRerankUsecase — null = stage off)
    participant CONV as llm_conversations

    FE->>BE: POST /api/llm/ask<br/>{ question, model, conversationId, inputKind, pageId,<br/>  includeSubPages, externalUrls, searchWeb, deepSearch }
    note right of BE: #35;282 identity contract (askRequestIdentity), FIRST — before sanitization,<br/>audit or any read: a present pageId = page-bound#59; no pageId needs an explicit<br/>inputKind 'independent'#59; 'independent' beside a pageId, 'page' without one, or<br/>neither = 400 ask_identity_required. Never downgraded to a free-form question
    BE->>SAN: sanitize(question)
    SAN-->>BE: sanitized question (+ warnings)
    opt prompt-injection detected
        BE->>PG: INSERT audit_log (PROMPT_INJECTION_DETECTED)
        note right of BE: promptInjectionDetected / sanitized attestation<br/>flags set on the llm_audit_log row —<br/>request continues with the sanitized question
    end
    opt deepSearch (#35;1112 — multi-query expansion, per-request, DEFAULT OFF)
        note right of BE: SKIPPED (never failed) for an exact-identifier query —<br/>#35;1107 pins those — for pasted error text, and for a paste<br/>over 1,000 chars#59; rag.expansion_skip_reason records which
        BE->>PROV: chat(resolveUsecase('chat')) — ONE call, 5s budget<br/>"rewrite this query 2 ways, same meaning"
        PROV-->>BE: 2 paraphrases (unusable reply = no expansion)
        note right of BE: NOT a new ADR-021 use case#59; timeout / open breaker /<br/>unassigned provider / unparseable output all soft-fail to<br/>the ORIGINAL query alone — the ask never fails.<br/>Everything below then runs 3x (original + 2 paraphrases)<br/>— except the #35;1107 pin stage: paraphrase legs pass<br/>pinIdentifiers false (#35;1718), only the original may pin —<br/>each leg 20 wide with a 20-document rerank pool,<br/>merged by SUMMED weighted RRF (original 1.0, each<br/>paraphrase 0.6) — see "Multi-query expansion" below
    end
    BE->>PROV: resolveUsecase('chat') → { config, model } (#35;282 — BEFORE retrieval)
    BE->>PG: loadProviderMetadata(chat providerId)<br/>SELECT locality, locality_config_revision, config_revision, …
    PG-->>BE: { configRevision, effectiveLocality } — unprovable row = 503 ai_policy_unavailable
    opt conversationId (continuation guard, #35;282)
        BE->>CONV: SELECT messages, ai_provenance_complete, ai_provenance_version<br/>WHERE id AND user_id (404 first, as before)
        CONV-->>BE: row
        note right of BE: every ASSISTANT turn must carry aiProvenance (complete row,<br/>known version) AND re-prove: same providerId + configRevision,<br/>same locality, every page still present at its recorded<br/>ai_policy_revision and admitted for THIS locality — else<br/>409 ai_history_not_replayable#59; DB failure = 503 ai_policy_unavailable
    end
    opt page-bound question (inputKind 'page' / pageId present — #35;282, BEFORE retrieval)
        BE->>PG: resolvePageRef(pageId) (internal id, then confluence_id)
        BE->>RBAC: userCanAccessPage(userId, pageId)
        RBAC-->>BE: unresolved or denied → 409 ai_grounding_not_admissible (never NULL page_ref, never free-form)
        BE->>PG: admitPageForProvider(pageId, 'chat', BOUND chat providerId, model, { preliminary })
        PG-->>BE: retryable refusal = 503 ai_policy_unavailable#59; policy refusal = 409 ai_grounding_not_admissible#59;<br/>another configRevision → 409 ai_policy_provider_revision_mismatch#59;<br/>same revision, another locality → 409 ai_policy_provider_locality_mismatch
        BE->>PG: SELECT body_html, title, ai_policy, ai_policy_revision, content_revision — ONE reading
        PG-->>BE: openArticle { ref, title, bodyHtml } — decided again on the row read WITH the bytes
        note right of BE: the question may carry the article's own text (a selection,<br/>an unsaved paragraph), so the article is admitted for the bound<br/>provider before the question is embedded, reranked or shown to anything —<br/>with or without the sub-page tree. Its ref joins the turn's provenance
    end
    BE->>EMB: POST /v1/embeddings (question)
    EMB-->>BE: q_vector[N]
    BE->>RBAC: getUserAccessibleSpacesMemoized(userId)
    RBAC-->>BE: readableSpaceKeys[] (request-scoped)
    note right of BE: per-leg stage limit = fetch width (#35;1103)<br/>admin_settings 'rag_fetch_width' (default 10),<br/>floored at topK (+ 1.5x topK under EE ACL)
    note right of RAG: #35;282 — aiPolicy: { purpose:'ai', destinationLocality }<br/>becomes a parameter-free predicate INSIDE every producer:<br/>external → cp.ai_policy IN ('all')#59; local → IN ('all','local_only')#59;<br/>never `<> 'none'` — an unknown value is never admitted.<br/>/api/search passes { purpose:'human' } (authored text unfiltered,<br/>a `none` page's image-analysis chunks still hidden)
    par vector + keyword
        BE->>RAG: vectorSearch(userId, q_vector, stageLimit, { aiPolicy })
        RAG->>PG: WHERE cp.space_key = ANY(readableSpaceKeys) AND cp.ai_policy IN (…)<br/>SELECT … cp.ai_policy, cp.ai_policy_revision
        PG-->>RAG: top fetch-width chunks (+ policy columns per row)
    and
        BE->>RAG: keywordSearch(userId, question, stageLimit, { aiPolicy })
        RAG->>PG: tsvector search (websearch_to_tsquery) WHERE same space filter<br/>+ policy predicate in the AUTHORED and the DERIVED arm#59;<br/>chunk LATERAL skips derived rows of a `none` page
        PG-->>RAG: matches (+ policy columns per row)
    end
    note right of BE: TWO legs (#35;1618 stage 2 retired #35;1115 P3's image leg).<br/>A picture is retrieved as its derived image_analysis chunk<br/>inside these two — provenance-marked page_embeddings rows,<br/>ordinary text embedder, no second query embed
    RAG-->>BE: merged + deduped + ranked (fetch-width wide)
    opt RAG_PERMISSION_ENFORCEMENT (EE)
        BE->>RBAC: filterAccessiblePages(userId, pageIds)<br/>one set-based query (#35;1104)
        RBAC-->>BE: filter decision (per-page read ACE honoured)
    end
    opt rag_ranking_prior_weight > 0 (#35;1111 — DEFAULT 0, ships disabled)
        BE->>PG: SELECT id, quality_score, last_modified_at<br/>WHERE id = ANY(candidate ids)
        PG-->>BE: signal rows (Postgres is the source of truth,<br/>never the vector payload — that goes stale)
        note right of BE: prior = mean of present terms, in [0,1]#59;<br/>quality/100 and 2^(-ageDays/365), future dates clamped#59;<br/>NO signal = NO adjustment (unscored is NEUTRAL, never<br/>penalised — it correlates with recently synced)#59;<br/>score += weight x prior, stable sort — demote, never exclude#59;<br/>rag.ranking_prior: reordered | no_change | off | bypassed#59; soft-fail
    end
    opt rerank use case assigned (#35;1104)
        BE->>PG: loadProviderMetadata(rerank providerId) (#35;282 — a SECOND destination,<br/>its own locality, never inherited from chat#59; unprovable = no call)
        note right of BE: any pooled row NOT admitted for the reranker's locality<br/>(local_only text + external reranker, or a row whose policy did not<br/>decode) = NO rerank call, fused order served,<br/>rag.rerank = 'policy_bypassed' + rag.rerank_policy_refused
        BE->>PROV2: POST /v1/rerank with query + candidate docs<br/>(dedicated rerank client — queue + breaker)
        PROV2-->>BE: relevance scores [0,1]
        note right of BE: pool = rag_rerank_candidates (default 30)<br/>docs sanitized + truncated to 2,000 chars<br/>timeout/failure = honest bypass to fused order
    end
    note right of BE: slice to topK after ranking —<br/>fetch width is ranking headroom the rerank stage spends
    opt assembleContext (#35;1106 PR 2 — chat path + eval)
        BE->>PG: sibling chunks for surviving pages<br/>(main pool, JOIN pages cp … AND cp.ai_policy IN (…) — #35;282 re-reads<br/>the policy, so a page that changed mid-request assembles nothing)
        PG-->>BE: rows
        note right of BE: per page: best-chunk-anchored window under<br/>rag_context_chars_per_page (0 = off)#59; seam-trimmed,<br/>holes marked#59; contextText read ONLY by buildRagContext —<br/>chunkText stays the best chunk#59; soft-fail to chunk-level#59;<br/>rag.page_merge: assembled | none | bypassed | off (+ pages count)
    end
    opt pinIdentifiers (#35;1107 — chat path + eval)
        note right of BE: detectIdentifiers(question) — pure, cue/token-guarded#59;<br/>each detection VERIFIED by an indexed lookup under the<br/>same visibility + EE ACL + the SAME policy predicate (#35;282 —<br/>an exact title cannot resurrect a refused page)#59; ≤ 2 verified pins PREPENDED,<br/>fused order below never re-sorted#59; rag.pinned count#59;<br/>a pinned head keeps the confidence gate unmeasurable —<br/>a verified exact match is never auto-refused#59; soft-fail
    end
    opt includeSubPages (page-bound only — the root is the openArticle reading admitted above, not a second read)
        BE->>SP: assembleSubPageContext(openArticle.confluenceId, openArticle.bodyHtml, openArticle.title, …, { policyContext:<br/>{ providerId, usecase:'chat', expectedConfigRevision, expectedLocality } — the<br/>request's ONE binding, never the admission's })
        SP->>RBAC: getUserAccessibleSpacesMemoized(userId)
        SP->>CF: fetch child tree WHERE deleted_at IS NULL<br/>AND visible to user (space RBAC) AND admitted per page
        CF-->>SP: pages
        SP-->>BE: tree context + includedPageRefs { id, policy, policyRevision }<br/>+ excludedByPolicy#59; SubPagePolicyError → 409 ai_policy_provider_revision_mismatch /<br/>ai_policy_provider_locality_mismatch by its code (retryable → 503 ai_policy_unavailable)
        BE->>PG: readPagePolicies(included ids) — the content revision of each included page<br/>joins the turn's provenance beside the walk's policy reading
    end
    opt externalUrls provided
        BE->>MCP: fetch urls
        MCP-->>BE: content (sanitized#59; detections audited — same flags)
    end
    opt searchWeb
        BE->>MCP: search(question)
        MCP-->>BE: top results (sanitized#59; detections audited — #35;835)
    end
    opt honest-refusal gate (#35;1105, widened by #35;1114's prerequisite)
        note right of BE: THREE reasons, all decided HERE, only ONE of them a threshold<br/>verdict (#35;1618 stage 2 retired the fourth, image_only_context):<br/>semantic_index_unavailable (degradedReason = embedding_failed) and<br/>no_context (nothing retrieved) refuse UNGATED — both knobs default<br/>to 0, so gating either would ship it dark#59;<br/>weak_match keeps its per-basis knob, on<br/>computeRetrievalConfidence(results, healthCaveat) —<br/>max rerank relevance (full coverage), else max cosine (vector-led)#59;<br/>all three stand down for grounding that MATERIALISED<br/>(assembled tree / fetched docs / web results / substantive turn)#59;<br/>refusal: honest SSE turn + weak sources + refusalReason on the final<br/>frame, no chat completion, cache never read or written#59;<br/>no_embeddings / partial_embeddings / coverage_unknown still ANSWER
    end
    opt retrieved images -> answer parts (#35;1115 P4)
        note right of BE: FOUR gates, cheapest first — a text-only deployment pays<br/>one cached settings read and stops:<br/>rag_answer_max_images > 0 (default 2, range 0-8, 0 IS the off switch)#59;<br/>some returned row carries derived image provenance (ADR-027 D11)#59;<br/>getVisionCapability(chatProvider, chatModel) === true — the STORED<br/>#35;1154 verdict, never a probe on the hot path#59; false and null both<br/>mean text-only#59; and the bytes must pass validateImage
        BE->>PG: ONE batched SELECT id, confluence_id, source<br/>for the candidate pages (pageSource is REQUIRED, never inferred)
        PG-->>BE: page identities
        BE->>BE: pickRetrievedImages — read bytes off disk (system reader,<br/>post-ACL set only)#59; ROUND-ROBIN: every page's best image before<br/>any page's second#59; validateImage (sniff, 5 MB, 4096px)#59;<br/>skip+count missing / invalid / duplicate bytes / over the base64 budget
        note right of BE: parts order: text, then the USER's own attachment,<br/>then the retrieved ones#59; ONE system sentence, and only when<br/>a picture really was attached#59; any gate failing = text-only and<br/>UNQUALIFIED (D8): no sentence, no caveat, no degradation copy#59;<br/>retrieved images NEVER join otherGrounding — the pick runs AFTER<br/>the refusal decision, so a refused turn reads no bytes
    end
    BE->>BE: build system prompt + context<br/>(resolveSystemPrompt, guardrails, tree, docs, reference)
    note right of BE: rag cache key folds in the deepSearch flag (#35;1112) —<br/>the doc-id list cannot see a RE-ORDERED set, so without it<br/>the two modes would serve each other's answers for the TTL.<br/>#35;1115 P4 adds the ATTACHED-IMAGE identity for the same reason:<br/>the doc-id list cannot see whether the model could SEE those pages
    note right of BE: the key carries the PROMPT TEXT AS SENT (system + user),<br/>never the request's pageId: the page tree, custom prompt and<br/>fetched docs are assembled per caller, so a hit needs the<br/>same authorized text and never widens the caller's grounding
    note right of BE: response cache is consulted only PAST the gate<br/>(and only for history-free requests) — a low-confidence<br/>question cannot serve a stale cached answer
    note right of BE: #35;282 adds three suffixes: prev:<chat configRevision>,<br/>loc:<chat locality>, pol:<pageId:policyRevision:contentRevision,…> — an endpoint<br/>edit, a locality change, ONE page's policy change or ONE page's BODY edit<br/>is a different key
    BE->>PG: loadProviderMetadata(bound providerId) — re-prove the binding<br/>before the cache is consulted (#35;282)
    PG-->>BE: unreadable → 503 ai_policy_unavailable#59; configRevision moved → 409<br/>ai_policy_provider_revision_mismatch#59; same revision, locality moved → 409<br/>ai_policy_provider_locality_mismatch
    BE->>CACHE: getCachedResponse(key)
    alt cache hit
        CACHE-->>BE: answer
        BE->>PG: provenancePagesStillAdmitted(turn pages, locality) + userCanAccessPage per page (#35;282 — revalidate)
        PG-->>BE: rows at the recorded policy AND content revision, admitted, readable → serve#59;<br/>otherwise 409 ai_grounding_not_admissible#59; unreadable 503 ai_policy_unavailable#59; never regenerate stale prompt
        BE-->>FE: SSE { content, done:true, fromCache:true }
    else miss (stampede lock)
        BE->>CACHE: SET lock UUID NX EX 120
        CACHE-->>BE: unique acquisition token<br/>(SET NX EX)
        BE->>PG: loadProviderMetadata(bound providerId) — LAST re-proof, immediately<br/>before the provider call and the SSE hijack (same 503/409 codes)
        BE->>PROV: streamChat(config, resolvedModel, messages)<br/>(the provider resolved at step 1 — no second resolution)
        loop chunks
            PROV-->>BE: delta
            BE-->>FE: SSE { content: delta }
        end
        note right of BE: #35;1719 client disconnect: the RESPONSE's close (reply.raw, never request.raw —<br/>a POST's request has already closed) aborts streamChat, so the provider socket<br/>closes#59; nothing is cached, appended or titled, one audit row error /<br/>Client disconnected, lock and stream slot released. A client gone before<br/>dispatch gets no provider request and no audit row
        PROV-->>BE: done
        BE->>CACHE: setCachedResponse(key, answer)<br/>(history-free asks only — a follow-up is<br/>grounded in the asker's own thread)
        BE->>CONV: append user turn + answer + sources (atomic jsonb ||)<br/>assistant turn carries aiProvenance { version:1, providerId, configRevision,<br/>locality, pages[{pageId, policy, policyRevision, contentRevision}] } (#35;282)#59; row columns<br/>ai_provenance_complete=TRUE, ai_provenance_version, provider_config_revision, provider_locality
        BE->>PG: INSERT audit_log (tokens, latency, doc_ids)
        BE-->>FE: SSE { done:true, conversationId, sources }
        BE->>CACHE: release with token<br/>(atomic compare-and-delete)
        BE->>PROV: generateConversationTitle (first turn, fire-and-forget) —<br/>the ANSWER ships to the titling model only after re-admission<br/>of the turn's pages against the provider answering NOW (#35;282)
    end
    alt EOF after done
        Note over FE: Process later metadata before success
    else EOF before done
        Note over FE: Keep partial output and show interruption, no success callback
    end
```

### Article AI policy at retrieval (#282)

Every article carries `pages.ai_policy ∈ {all, local_only, none}` (migration
135; `no_ai` is an input-only alias normalised to `none`, the canonical
value). The flow above is where that policy is ENFORCED for chat, and the
rules are few enough to state in full:

1. **The destination is decided before anything is retrieved.** The route
   resolves the chat use case and decodes its provider's effective locality
   through `loadProviderMetadata` (`ai-policy-admission.ts` — the ONE
   decoder; a `local` declaration counts only when made by a still-existing
   user against the provider's CURRENT `config_revision`, so an endpoint
   edit silently reads as `external` again). An unprovable row is a 503
   `ai_policy_unavailable`, never a default. The resulting
   `{ purpose: 'ai', destinationLocality }` is handed to `hybridSearch` as
   `opts.aiPolicy`.
2. **The policy is a predicate inside every candidate query, never a
   post-filter.** `ai-policy-retrieval.ts` renders it as a parameter-free SQL
   fragment over the closed contracts enum — `cp.ai_policy IN ('all')` for an
   external destination, `IN ('all', 'local_only')` for a local one. It is
   spelled as POSITIVE membership, never `<> 'none'`, so a value outside the
   set admits nothing. The five producers that carry it: the vector leg, the
   authored AND the derived arm of the keyword union, the exact-identifier
   pin lookup, and the sibling-window fetch (which re-reads the policy, so a
   page that changed between the legs and assembly contributes no window).
   The per-page chunk `LATERAL` additionally never resolves a `none` page's
   image-analysis chunk — derived text is AI output over the picture and
   stays hidden even where the authored predicate does not apply.
3. **A human-read surface declares itself.** `/api/search` (semantic and
   hybrid) passes `{ purpose: 'human' }`: authored text is not filtered
   (nothing leaves the database for a model), but the derived-arm rule from
   point 2 still holds. A caller that declares nothing gets the EXTERNAL
   predicate — the strictest reading, by construction.
4. **The reranker is a second destination.** Its provider's locality is
   decoded per stage and never inherited from chat. If any pooled row is not
   admitted for it — `local_only` text with an external reranker, or a row
   whose policy did not decode — the stage makes NO call and serves the fused
   order with `rag.rerank = 'policy_bypassed'` and
   `rag.rerank_policy_refused = <count>`; a trace can tell this apart from a
   provider fault (`'bypassed'`). When the pool IS admitted, the call is
   bound to the exact transport the client will use: `rag-service` hands
   `rerankDocuments` the grounding set as `{ article: { provenance, userId } }`,
   and `rerank-client` ITSELF proves it — `authorizeArticleDispatch(cfg,
   provenance, userId, 'rerank', { operation, stage: 'rerank', attempt },
   model)` against the very `cfg` and `model` its fetch reads — inside the
   queue slot, after the wait, OUTSIDE the per-provider breaker. The saved
   provider row's `config_revision`, `base_url`, credential and TLS setting
   and the live `rerank` assignment's model are re-proved on a held client
   immediately before HTTP; a retry is a new admission (`attempt`
   increments under one `operation`). Binding in the client rather than at
   the call site means no caller can hand the client one transport and
   prove another. A refusal is a decision event, never a breaker failure
   (`article-stage-admission.db.test.ts`: saved transport dispatches once;
   a forged endpoint, an unassigned model and a later `local_only`
   restriction are each refused with no request sent and `failureCount` 0;
   `rerank-client.test.ts`: a transport without a config revision or
   naming another provider is refused with no document byte leaving).
5. **One binding per request, re-proved at every boundary.** The provider,
   `configRevision` and effective locality decoded in point 1 are the
   request's ONE destination (`bound`). Nothing downstream resolves its own:
   the open article (rule 12 — every page-bound question, with or without
   the tree) is admitted through `admitPageForProvider(rootId,
   'chat', bound.providerId, model)` (a retryable refusal is a 503, a policy
   refusal returns 409 `ai_grounding_not_admissible`) and an admission that comes back at a different
   `configRevision` is a 409 `ai_policy_provider_revision_mismatch`, at the
   same revision but a different locality a 409
   `ai_policy_provider_locality_mismatch`; `assembleSubPageContext` receives
   the binding as its `policyContext` `{ providerId, usecase,
   expectedConfigRevision, expectedLocality }`, and a `SubPagePolicyError`
   maps by its `code` to the same two 409s (or 503 when retryable). The
   binding is then re-read through `loadProviderMetadata` TWICE more —
   immediately before the cache is consulted and immediately before
   `streamChat` / the SSE hijack — with the same verdicts: unreadable or
   non-decoding → 503 `ai_policy_unavailable`; revision moved → 409
   revision mismatch; locality moved at the same revision → 409 locality
   mismatch. A provider edited mid-request is refused with a status code,
   never silently served against whatever the row says now. The included
   refs `{ id, policy, policyRevision, contentRevision }` retain the exact
   tuple selected with each descendant's title/body. A readback validates
   that tuple; it never stamps a newer revision onto older bytes. The root
   title/body/policy/revisions are selected together and its explicit ref is
   recorded even when retrieval omitted the root. Conflicting root/retrieval
   tuples refuse rather than deduplicating away evidence. Missing or denied
   roots and stale tree tuples return pre-SSE 409 `ai_grounding_not_admissible`;
   unreadable metadata returns 503 `ai_policy_unavailable`. This consumption
   check does not replace the independent final-dispatch checks owned by #282.
6. **Each assistant turn records what it was grounded on.** `aiProvenance`
   `{ version: 1, providerId, configRevision, locality, pages[{ pageId,
   policy, policyRevision, contentRevision }] }` is stored on the turn (and
   summarised on the row: `ai_provenance_complete`, `ai_provenance_version`,
   `provider_config_revision`, `provider_locality`). Every retrieval row
   selects `pages.content_revision` beside the policy columns; a row that
   arrived without a decodable policy OR content revision refuses with
   `409 ai_grounding_not_admissible`; revisions are never invented.
   `selectReplayableHistory` returns selected source objects as well as stripped
   wire messages. New provenance unions every selected assistant dependency
   with fresh retrieval and explicit root/descendant tuples. Consistent
   duplicates deduplicate; conflicting readings refuse.
7. **A continuation replays history only if it can be re-proven.** Before
   retrieval, every stored assistant turn must carry provenance that parses
   as `ConversationTurnAiProvenanceSchema` (an incomplete row — pre-#282
   history — or a legacy/malformed record fails), the row's own
   `provider_config_revision` / `provider_locality` columns must equal the
   binding, every turn must name the SAME provider at the SAME
   `configRevision` and locality as the one answering now, that provider
   must still be readable at that state (unreadable → 503, moved → 409), and
   every recorded page must still exist at its recorded
   `ai_policy_revision` AND `content_revision`, be admitted for that
   locality, and still be readable by the caller. Otherwise 409
   `ai_history_not_replayable` (the user starts a fresh conversation); a
   database failure during the check is a 503 `ai_policy_unavailable`. The
   404 for a conversation that is not the caller's still comes first.
8. **The answer cache cannot outlive a policy or a body.** `buildRagCacheKey`
   folds in `prev:<configRevision>`, `loc:<locality>` and
   `pol:<pageId:policyRevision:contentRevision,…>`
   (`policyRevisionsCacheComponent`), so a page body PUT inside the TTL is a
   different key. A HIT is still revalidated before it is served:
   `provenancePagesStillAdmitted` (rows exist at the recorded policy AND
   content revision, admitted for the locality) plus `userCanAccessPage` for
   every recorded page — a page deleted, edited, restricted or taken out of
   the caller's read set inside the TTL refuses with 409
   `ai_grounding_not_admissible`; unreadable authority returns 503
   `ai_policy_unavailable`. Neither falls through to regeneration of a stale
   prompt. Cache entries must also carry complete versioned provenance;
   legacy or mismatching entries return `ai_history_not_replayable`.
9. **Auto-title re-admits.** `generateConversationTitle` receives the turn's
   provenance; the page-derived answer is sent to the titling model only when
   the provider resolved at THAT moment decodes and every recorded page is
   still admitted for its locality. Otherwise (and when no provenance was
   recorded) the initial question-derived title stays, with no completion.
   The independent title stage rechecks its actual destination and complete
   source tuples after queue waits. After inference, it proves them again and
   performs the manual-title compare-and-set on the same held PostgreSQL client.
   A CACHE REPLAY never starts the title call: a replay is "an answer without
   a model call" (no audit row, `cached: true` on the wire), and the title
   would be exactly such a call — a second shipment of the page-derived
   answer to whatever provider resolves at that moment, from a path that
   promised none. Fresh answers and refusals keep the title path.
10. **Publication is guarded, not merely checked before inference.** Cached
    replay persistence and post-stream publication take shared policy locks in
    page-ID order, page row share locks, then the provider row share lock.
    Grounding and ACL are re-proved using that held client; conversation writes
    use that transaction, and cache writes occur while the locks are held.
    A failed proof produces no reusable exchange/cache output and no secondary
    title. Already delivered stream bytes cannot be recalled. This is not a
    distributed transaction between Redis and PostgreSQL.
11. **A refusal is typed, and a refusal before dispatch is not an inference.**
    `ArticleStageRefusedError` carries a `reason`:
    `ai_policy_unavailable` (the authority could not be read — retryable),
    `ai_policy_denied` (the page's CURRENT policy forbids this provider — a
    known fact about the article) or `grounding_changed` (a recorded
    revision, locality, model, endpoint or ACL moved — the caller re-proves).
    Ask's `beforeDispatch` and its post-stream publication throw this type,
    not a bare `Error`. In the route's catch, a refusal raised BEFORE any
    text reached the provider (`fullAnswer === ''`) writes
    `ai_policy_unavailable` / `ai_grounding_not_admissible` on the wire and
    emits NO `llm_audit_log` inference row — its evidence is the admission's
    own decision event, and an `error` row would count a policy refusal as
    a failed model call in the usage attestation. A publication refused
    AFTER the provider answered is recorded as an `error` row with the
    tokens it actually produced (`Publication refused: <reason>`), because
    the model did run. The same discriminator drives the direct-route cache
    replay below. The Inline Completion route reads the same discriminator:
    a decided `ai_policy_denied` (the article is `none`, or `local_only`
    against a provider that is not effectively local) is the editor's
    ordinary "no suggestion here" — **204**, the same answer an unassigned
    stage gives, with no provider request, no usage and no error for the
    editor to back off from; the decision event is the admission's.
    `ai_policy_unavailable` and `grounding_changed` stay **503
    `ai_policy_unavailable`**: the request could not be decided, not
    decided against. Pinned in `llm-inline-completion.test.ts` (a `none`
    and a `local_only` denial → 204, no request, no usage, no audit row;
    the same `local_only` page beside an accountably-local provider → an
    ordinary 200), and the enterprise suites
    (`ai-policy-first-publication.test.ts`,
    `department-quota-inference.integration.test.ts`) pin the same 204 for
    a zero-dispatch denial and 503 for a policy that moved AFTER the first
    send.
12. **A question says what it is about, and a page-bound question admits
    its article BEFORE retrieval.** `AskRequestSchema.inputKind ∈ { page,
    independent }` (optional on the wire, so the route can tell a declared
    question from one that said nothing): a present `pageId` implies `page`;
    an absent `pageId` needs an explicit `independent`; `independent`
    beside a `pageId`, `page` without one, or neither is **400
    `ask_identity_required`** — raised by `askRequestIdentity` first thing,
    before sanitization, the audit hook or any read, and never downgraded
    to a free-form question, because the client that forgets to say is
    exactly the client whose question text might carry article content.
    Both composers declare (`AskMode.tsx`, `use-dock-actions.ts`: the open
    article as `{ inputKind: 'page', pageId }`, otherwise `{ inputKind:
    'independent' }`). For a page-bound question — `includeSubPages` or
    not — the route then resolves the page, checks the caller's read access
    and admits it for the bound provider (rule 5's codes) ahead of the
    embedding call, reads title/body/policy/revisions ONCE and decides that
    row again, records its ref in the turn's provenance beside the retrieval
    rows, and hands that same reading to the sub-page walk; an
    unresolvable, inaccessible or non-admitted page is a pre-SSE 409
    `ai_grounding_not_admissible` (it used to be tolerated as a `NULL
    page_ref` when the tree was off). Pinned in
    `ask-identity-contract.db.test.ts` and `ask-page-input.db.test.ts`
    (real route, real Postgres/Redis, synthetic provider: `none` /
    `local_only` → 409 with no provider call, no conversation row and no
    usage entry; unreadable and missing pages answer identically; the
    article is recorded even with empty retrieval; a continuation after its
    policy moved is 409 `ai_history_not_replayable`), and in the mocked
    `llm-ask.test.ts` identity cells.

### Direct routes: cached output, truncated streams, publication (#282)

Improve, Summarize, Quality, Diagram and Generate share `streamSSE`
(`routes/llm/_helpers.ts`) and the `kb:llm:*` output cache. Three rules
hold across all five:

1. **A cache entry carries the binding it was generated under, and a hit
   is re-admitted against THAT.** `streamSSE` writes the article transport's
   provenance beside the output (`cacheProvenance` →
   `setCachedResponse(key, content, ttl, aiProvenance)`). On a hit,
   `replayDirectOutput` (`routes/llm/_article-cache.ts`) runs BEFORE
   `reply.hijack()`: the entry must be well-formed (non-empty string
   `content`, positive safe-integer `cachedAt`); for an article transport
   it must carry provenance naming the same provider at the same
   `configRevision` and locality over the same
   `(pageId, policyRevision, contentRevision)` set as the current request;
   and that RECORDED provenance is then re-admitted through
   `authorizeArticleDispatch` — page lock, live page rows, the caller's
   current read access, the live endpoint/credential/TLS and the live model
   assignment — exactly as a fresh dispatch would be. A malformed entry, an
   entry without provenance (unknown provenance is never safe), a mismatch,
   or a known denial / changed binding is a pre-SSE **409
   `ai_history_not_replayable`** with the route's stage; unreadable
   authority is **503 `ai_policy_unavailable`**. Neither falls through to
   regeneration: the caller re-asks and the miss path proves its own
   binding. Generate has no article (`non_article` / `user_query`), so only
   the shape check applies, and an entry that carries provenance anyway is
   refused. Every refusal raised before the hijack — including the one the
   route's own article capture raises AHEAD of the cache lookup when the
   page's policy was tightened — reaches the wire through
   `directRefusalResponse` as the contract body `{ error, stage }`, never
   as an unhandled 500 (which a client reads as "retry"): the live article
   refusing is 409 `ai_grounding_not_admissible`, the entry refusing is 409
   `ai_history_not_replayable`, and unreadable authority is 503. Pinned in
   `direct-cache-policy.db.test.ts` (policy tightened, recorded grounding
   stale, provider endpoint moved, seven malformed shapes, ownership
   moved — each refused with no provider request; restoring the original
   entry replays) and `generate-audit-outcome.db.test.ts`.
2. **Only a completed stream is a result.** `streamChat`'s SSE parser no
   longer manufactures `done: true` when the provider closes the socket
   before `data: [DONE]` — it throws `StreamIncompleteError(received)`
   outside the breaker (a silent `return` only when the caller's own signal
   aborted). `streamSSE` catches it, writes
   `{ error: 'Stream ended before completion', done: true }` so the client
   never renders the prefix as finished, records the dispatch as a failed
   inference with the output it actually produced, writes no cache entry,
   and resolves to `''`. It resolves to `''` for every failure (thrown
   stream, truncation, client disconnect) — a caller can no longer persist
   a prefix as the finished output. Generate's audit entry comes from this
   outcome (one `error` row for a truncated stream, one `success` for a
   completed one, none for a replay); the route's own catch covers only a
   failure before dispatch. A provider `error` frame is the same kind of
   failure (#1728): the parser stops at the first one, ignores everything
   after it including `[DONE]`, and throws `ProviderStreamError` (the
   provider's text only on its `detail`) with the same `</think>` close,
   silent return and breaker rules; the wire says `Provider error`
   (`streamFailureMessage`), Ask persists, caches and titles nothing, and a
   blank assistant turn no longer counts as grounding for the refusal gate.
3. **Durable output is written under admission, on the held client.**
   Improve's `llm_improvements … status = 'completed'` write runs inside
   `admitArticleStage(provenance, userId, 'chat', publish, context,
   transport, model)` — after the live page rows, the caller's access, the
   provider row and the model assignment have been re-proved, before
   COMMIT — and only for non-empty returned output. A refusal finalizes the
   row as `cancelled` with an empty body and is not a stream failure (the
   client already has the text; the audit entry already recorded the
   dispatch). Failed, truncated, abandoned and empty streams are finalized
   the same way, so no row stays `streaming`. Pinned in
   `stream-result-publication.test.ts`: a stream that ends without
   `[DONE]` → no cache key, row `cancelled`, one `error` audit; a
   completed stream → cached, `completed`, one `success`; a policy
   tightened while the provider was answering → text streamed and
   audited, row `cancelled`. The completed row is REUSABLE STATE (its
   text can be applied to the article later), so the same write retains
   the exact provenance it was generated under — migration 150 adds
   `ai_provenance JSONB`, `ai_provenance_complete BOOLEAN NOT NULL DEFAULT
   FALSE`, `ai_provenance_version INTEGER` to `llm_improvements`; the
   write sets all three from the transport's
   `ConversationTurnAiProvenance` (the same object the cache entry carries
   as `aiProvenance`). `ai_provenance_complete` is TRUE only on that path:
   a truncated stream or a binding that moved during generation leaves the
   row unknown (NULL / FALSE / NULL), and historical rows are never
   backfilled from `page_id` — an id is not a proof of what the output was
   fed. Pinned in `improve-durable-output.db.test.ts`.
   **Reuse is by reference, and a reference is re-admitted.** The final
   SSE frame of a page-bound Improve names the row (`improvementId`), and
   `POST /llm/improvements/:id/readmit` (`llm-improve.ts`) is the only
   path that turns that id back into text: the row must be the caller's,
   `completed`, with complete provenance (`ai_provenance_complete`,
   `ai_provenance_version` equal to the record's `version`, a record that
   parses as `ConversationTurnAiProvenanceSchema` and names the row's own
   `page_id`); it must name the provider the `chat` use case resolves to
   NOW; and that recorded provenance is then re-admitted through
   `authorizeArticleDispatch` against the current revision, locality,
   endpoint/credential/TLS, model assignment, live page rows and the
   caller's read access — exactly the cache-replay check in rule 1. The
   success body is `ReadmitImprovementResponseSchema` `{ improvementId,
   pageId, improvedMarkdown, aiProvenance }`, the row's bytes. A row that
   cannot be re-proved — policy tightened, body edited, endpoint moved,
   assignment switched, stream never completed, provenance lost — is 409
   `ai_history_not_replayable` with no provider call; unreadable authority
   or an unresolvable use case is 503 `ai_policy_unavailable`; another
   user's row is a 404. Pinned in `improve-readmit.db.test.ts`. The legacy
   Apply consumer (`POST /llm/improvements/apply`, the route aggregator)
   still accepts bare `improvedMarkdown`; a client that applies a stored
   improvement must readmit first and apply the text the readmit returned,
   naming the row as `improvementId` (#1958, D27): the route binds the
   suggestion's provenance and its `applied` status to that row only, never
   to a row whose text matches.

All valid recorded providers are checked for availability before comparing
history with the current destination. Missing recorded authority yields 503,
including after an assignment switch. Row summaries bind the newest turn;
conflicting per-turn page/provider readings refuse, never merge by maximum.
Human vector search excludes every `none` vector, even stale authored vectors;
human lexical search still returns readable authored prose without model calls.
The resolver selects transport and configuration revision together; its cache
cannot reuse a transport from another revision merely because a cache-bus
notification has not arrived. Chat, title and rerank compare that transport
revision with admission authority rather than silently selecting a new provider.
These guarantees do not identify arbitrary pasted copies, attest a browser or
provider's residency, or establish zero egress.

Refusal codes are the contracts constant `AI_POLICY_REFUSAL_CODES`
(`ai_grounding_not_admissible`, `ai_history_not_replayable`, `ai_policy_unavailable`,
`ai_policy_provider_revision_mismatch`,
`ai_policy_provider_locality_mismatch` — there is no generic
`ai_policy_provider_mismatch`; a client is always told which of the two
moved); the provenance shape is
`ConversationTurnAiProvenanceSchema` (`@compendiq/contracts`, `ai-policy.ts`).
The matrix — three policies × external / local / human, both legs, the pin,
the sibling window, the rerank bypass, the revision bump and the cache key —
is pinned against real Postgres in
`ai-policy-retrieval.integration.test.ts`; the route-level guards (provider
before retrieval, 503/409 paths, provenance columns, cache revalidation) in
`llm-ask.test.ts`.

### Permission-check checkpoint

Per ADR-022, RAG retrieval post-filters vector and FTS candidate sets by the
caller's readable space keys. The resolver
(`rbac-service.getUserAccessibleSpaces`) is memoised per request via
`AsyncLocalStorage`, so a single hybrid query touches the RBAC path once
regardless of how many retrieval calls execute. The Fastify `authenticate`
hook enters the scope on every authenticated request via `enterRbacScope`,
synchronously before its first `await` (the scope's `userId` is filled in once
token verification succeeds) — `enterWith` only propagates the store to
continuations descending from the frame it is called in, so entering it after
an await would leave the route handler without the scope and the memo dead at
runtime (#899). The memoised wrapper falls back to the raw resolver outside a
scope (background workers, tests that skip the opt-in).

### Answer-cache scope

The answer cache (`kb:llm:*`) is shared by every caller, but the prompt is not:
the page tree behind `pageId` passes the caller's own page gate
(`userCanAccessPage` on the root, `visiblePagesPredicate` on every descendant,
so private standalone pages and restricted pages drop out per caller), the
system prompt carries the caller's custom `ask` prompt, and external docs and
web results are whatever this request fetched. So `buildRagCacheKey` requires
the **system and user message text as sent** and hashes it into the key; it no
longer carries `includeSubPages`/`pageId`. Keyed on the request's `pageId`, a
caller whose assembly had excluded a private or restricted tree was served the
answer an authorized caller got from that tree. Keyed on the text, two callers
share an entry only when the model saw the same thing, so a hit never widens
the current caller's grounding, while callers with identical authorized context
still share it. An edit or a permission change that alters the assembled text
moves the key, so it is never answered from content the caller can no longer
read. Image parts are not text, so they enter by content identity: the
user's attachment as `imageHash`, the retrieved images as the SHA-256 of the
bytes sent. The prompt is built before the lookup, below the refusal gate
and the #1115 P4 pick. Only a history-free ask writes the cache (the same
condition that reads it): a follow-up is grounded in the asker's own earlier
turns, which the key does not carry. The key change cold-starts every
deployment's answer cache once, for one `LLM_CACHE_TTL`.

### Score semantics (#1117)

A retrieval result carries three numbers, and only one of them means anything
to a user.

| Field | Unit | Produced by | Safe to show? |
|---|---|---|---|
| `score` | whatever the producer used | cosine from `vectorSearch`, `ts_rank` from `keywordSearch`, RRF fusion from `reciprocalRankFusion` | **No** — producer-specific, informational only (order comes from pipeline array position; ADR-027 D12) |
| `vectorScore` | cosine similarity, `[-1,1]` | the vector leg; `null` when the page was matched only by full-text | **Yes**, with care |
| `keywordRank` | raw `ts_rank`, unbounded | the keyword leg; `null` when matched only by vector | No — corpus-dependent |

RRF fusion previously *overwrote* `score` with the fusion value and discarded
the cosine. That value is ~0.016 for a single rank in one leg and ~0.033 for
the common two-leg case — and since #1106's best-chunk-only rule the two-leg
figure is the **bound**: a page's vector contribution is its best chunk's
reciprocal rank, never a per-chunk sum, so the ceiling no longer tracks the
stage limit at all. (`resolveStageLimit` — the fetch width, floored at `topK`
and at `ceil(topK×1.5)` under EE ACL — still sizes the candidate POOL.) At the
defaults:

| Path | topK | stage limit | worst-case fusion score |
|---|---|---|---|
| every path since #1106, two text legs | any | any (pool sizing only) | **~0.0328** (`rrfWorstCase(true)` = 2/61) — width-invariant |
| *historical rows written while #1115 P3's image leg was live* | any | any (pool sizing only) | *~0.0492 (3/61) — the third leg is retired (#1618 stage 2), so this band is closed* |
| *historical rows (pre-#1106 summed scale)* | | | *chat ~0.169; rerank pool assigned ~0.419; `/api/search`@20 ~0.302; past 1.0 at the width cap* |

That third band is **historical**: #1618 stage 2 retired the image leg, so
every row written since is two-leg. Rows straddling the retirement (or the
moment a VL model was first assigned, back when one could be) are loosely
comparable in the same way #1106's and #1103's straddling rows are — one band
apart.

Since #1106 the vector leg is page-denominated (the stage limit counts
distinct pages; the leg fetches `min(4 × stageLimit, 500)` raw CHUNK rows)
**and fusion is best-chunk-only**: a page's vector contribution is its best
chunk's reciprocal rank, never a per-chunk sum — measured on the rig,
summing over the widened window recovered Recall@10 but crushed the head
(R@1 0.4028→0.3333, MRR 0.6016→0.5503). The fusion ceiling is therefore a
width-invariant constant, and `search_analytics.max_score` rows straddling
the #1106 deploy are only loosely comparable (old rows carry the summed
scale) — the same class of caveat the #1103 width change carried, in the
shrinking direction.

`ConfidenceBadge` used to read the value as a cosine (`>= 0.7` high, `>= 0.4`
medium). The chat-path maximum (~0.169 then, ~0.0328 since #1106's best-chunk-only rule — still a fusion value, not a cosine) sits well under that floor, which is why
**every** hybrid knowledge-base answer rendered "Low confidence" — and web
sources, handed a flat `score: 1`, were the only ones that could raise the
average. #1117 moved the badge onto the cosine (`similarity` on the wire); the
fusion value is retained only as an informational/legacy producer field (not
rendered; final order comes from the pipeline's array position). `rrfWorstCase`
in `rag-service.ts` computes these and a test pins them, because the prose
version of this table has been wrong three times.

Fusion now carries the per-leg values alongside the fused score instead of
replacing them; ordering is unchanged.

On the wire, `/llm/ask` sources and `/api/search` items expose the cosine as
**`similarity`** (`null` when none was measured). Final citation and result
order comes from the retrieval pipeline and array position (after fusion,
ranking prior, rerank, MMR, identifier pins, the deep-search merge, and
`/llm/ask` section placement; see ADR-027 D12); `score` is retained only as an
informational/legacy field and must never be rendered or used to re-sort. A
`null` similarity
renders **no** badge and **no** percentage, because a keyword-only hit has no
similarity rather than a similarity of zero.

Two range traps. `vectorScore` is `1 - (embedding <=> query)` and pgvector's
cosine distance runs to 2, so the true range is `[-1,1]`; the `/pages` search
list therefore renders a percentage only for a **positive** similarity. And
`sources` ARE persisted per assistant turn since #1361 — `saveConversation`
writes `{role, content, refused?, sources?}` through `toPersistedSources`
(the chip allow-list: no `score`, no `rerankScore`, `pageId` omitted for
external/web sources) on the stream, cache-hit and refusal paths alike — so a
reopened conversation renders its citation chips and its confidence badge
(computed client-side from `similarity`) exactly as the live answer did; a
refusal still shows no badge (#1119). An image source (#1115 P3's
`kind: 'image'` entries) persists its `kind` and `attachmentUrl` together —
or, when the URL is empty or outside the attachment routes
(`ATTACHMENT_URL_PATTERN`), the entry is dropped entirely, since its page is
already carried by the page-shaped entry for the same search result — so a
reopened answer shows the same thumbnails rather than a duplicate page chip;
`similarity` on that shape stays `null` either way.
`GET /llm/conversations/:id` annotates a
source `unavailable: true` at read time when its page is trashed or no longer
visible to the caller (`visiblePagesPredicate`, the non-RAG list rule, which
also applies page restrictions).

`search_analytics.max_score` deliberately still stores the **fusion** value for
`hybrid` and `keyword_fallback` rows. Repointing it at `vectorScore` would make
new rows silently incomparable with historical ones. One #1104 caveat: on
`hybrid_rerank` rows the max runs over the rerank-SELECTED top-K (which can
include deep-fused candidates the reranker promoted). A second — assigning a
rerank provider raising the fusion ceiling on bypassed rows too — was retired
by #1106's width-invariant bound; it applies to rows from that era only.
Since migration 088
(#1117 stage 2) `search_type` is the documented unit tag for `max_score` —
one unit per value, pinned by the table below — and rerank scores get their
own `rerank_score` column instead of ever overloading this one:

| `search_type` | `max_score` unit | writer |
|---|---|---|
| `hybrid` | RRF fusion value | `hybridSearch` (rag-service) |
| `hybrid_rerank` | RRF fusion value (`rerank_score` carries the rerank scale) | `hybridSearch` with a live #1104 rerank stage |
| `hybrid_multi_query` | **summed weighted** multi-leg RRF value (≈ up to 0.036) — near the single-query ceiling and NOT comparable with it | `multiQuerySearch` (#1112), one row per gesture; the legs record none |
| `keyword_fallback` | RRF fusion value (keyword-only leg) | `hybridSearch` (rag-service) |
| `semantic` | cosine similarity | `/api/search` semantic mode |
| `keyword` | raw `ts_rank` | `/api/search` keyword mode |
| `faceted` | NULL | `POST /api/search/log` |

Values are enforced by the `SearchAnalyticsType` union in `rag-service.ts`,
not a CHECK constraint; future stages (#1109 MMR, #1112 expansion) add
members **with** their writers — #1104 added `hybrid_rerank` exactly this
way. A BYPASSED rerank records plain `hybrid`: the type says what happened,
never what was attempted. Note the admin analytics
routes (`knowledge-gaps`, `content-gaps`) still apply one `max_score < 0.3`
threshold across all rows regardless of unit — a pre-existing defect this
table documents but #1117 did not change.

## Derived image-analysis chunks in retrieval (#1617, ADR-027 D10–D12)

**Shipped.** #1616 writes one `page_embeddings` row per analyzed image
(`metadata.source = 'image_analysis'`) and migration 116 gives every chunk a
`chunk_tsv`. #1617 is the query half: derived rows are retrieved by the
ordinary legs, and a lexical or exact-identifier page hit now resolves to the
CHUNK that matched.

```mermaid
flowchart LR
  Q[question] --> VEC["vector leg<br/>kNN over page_embeddings<br/>authored and derived alike"]
  Q --> LEX["lexical leg"]
  Q --> PIN["exact-identifier pin (#1107)"]
  LEX --> U{"candidate union"}
  U --> TSV["pages.tsv: authored title + body<br/>and positionless tag words (169)"]
  U --> CTSV["derived chunk_tsv matches<br/>MAX per page"]
  TSV --> G["page rank = GREATEST<br/>one page, one vote"]
  CTSV --> G
  G --> RES["LATERAL best chunk<br/>match DESC, ts_rank DESC, chunk_index ASC"]
  PIN --> RES
  RES --> ROW["SearchResult: chunkText, chunkIndex, derived"]
  VEC --> RRF["RRF, page-denominated, two text legs"]
  ROW --> RRF
  RRF --> RR["rerank and MMR score chunkText as-is"]
  RR --> SIB["sibling assembly<br/>never crosses the authored/derived boundary"]
  SIB --> ANS["answer + page source + kind:image source"]
```

- **Derived text never enters `pages.tsv`** (ADR-027 D10). The derived
  arm can only add pages or raise rank. Migration 169 separately changes
  authored matches; do not assume historical lexical scores still hold.
- **Authored chunks do not contribute to a page's rank** — that would
  double-count `pages.tsv`. They take part in chunk RESOLUTION only, which is
  why a term that exists in a chunk but not in `body_text` is still not a
  lexical candidate.
- **One page, one vote.** The derived arm is `MAX(ts_rank(chunk_tsv, q))
  GROUP BY page_id`, so five matching screenshots are one candidate at one
  rank. No third RRF leg; no image-space query embed; no kNN over
  `page_image_embeddings` on this path.
- **`substring(body_text, 1, 500)` survives in exactly one place**: a page
  matched lexically that has no `page_embeddings` row at all. Everywhere else
  a keyword hit now carries the matching passage — which moves the reranker's
  input and the `/api/search?mode=hybrid` snippet for **authored** hits too,
  the measured change #1619 attributes.
- **The pin keeps its lede unless a chunk really matches** (ADR-027 erratum
  #1617/Q1): `lookupIdentifier` adopts the resolved chunk only on a real
  `chunk_tsv @@ q` hit, so "find the page called X" keeps the
  `rag_context_chars_per_page`-sized excerpt #1273 F9 gave it, while an
  OCR-only `INC-2203` now cites the description that contains the key.
- **`/api/search?mode=keyword` is a separate SQL path that reads no derived
  chunks** (erratum #1617/Q2): an image-only page is findable by `mode=hybrid`
  and by `/llm/ask` and is invisible in the default keyword box. Recorded
  asymmetry — see `docs/runbooks/retrieval-eval.md`.
- **Provenance is `metadata`, never position or text shape.**
  `derived-provenance.ts` is the only reader; `SearchResult.derived` carries
  `{ attachmentSource, attachmentKey, contentHash, analysisId, analysisVersion,
  part, parts }` and is present only on a derived chunk. Retrieval never joins
  `page_image_analyses`, which is what keeps the query path independent of the
  analysis store.
- **Security.** The derived arm is the one NEW place a lexical candidate can
  enter, so it joins `pages` and carries the same `ragRetrievalPagesPredicate` the
  authored arm does — inside the query, because it reads derived TEXT
  (ADR-027 D14).
- **The rerank window does not move.** A derived document goes through the
  same `RERANK_DOC_MAX_CHARS` (2,000) as every chunk; ADR-027 D11 explains why
  the D8 serialization order is chosen for it.

Key files: `domains/llm/services/lexical-chunk-resolution.ts` (the shared SQL
fragments), `domains/llm/services/derived-provenance.ts` (the `metadata`
reader, the `(pageId, store, key)` dedup and the D12 citations).

## The image leg — RETIRED (#1115 P3, removed by #1618 stage 2)

**There is no third retrieval leg.** #1115 P3 shipped one: page images were
embedded by a vision-language model into their own index
(`page_image_embeddings`) and `image-leg-search.ts` fused a kNN over it beside
the vector and keyword legs. **#1618 stage 2 removed it** (migration 118),
because it was unused in production and carried standing maintenance cost —
**"Remove it, nobody was using it in production."**, which is an
authorisation and explicitly not a measurement (ADR-027 A-5). What went with
the leg: the `image_embedding` use case and its MRL truncation width, the
`rag_image_leg_enabled` toggle, `SearchResult.imageHits` / `imageOnly` /
`imageTextSynthesized` and their synthesised title rows, the
`image_only_context` refusal, `degraded_reason = 'image_leg_unavailable'` (the
value is gone from the TypeScript union; historical `search_analytics` rows
still carry the text, and no CHECK constrained that column), the
`rag.image_leg` span and the `rag.image_pages` / `rag.image_only_pages`
attributes, and the second vector-pool connection per hybrid search.

**A picture is still retrievable, and a text-only chat model can still cite
it.** ADR-027's replacement was already live when the leg was removed: a
generative vision model describes each raster at ingestion and the description
is embedded by the ordinary text embedder as a provenance-marked
`page_embeddings` row, which the two surviving legs retrieve like any other
chunk — "Derived image-analysis chunks in retrieval (#1617, ADR-027 D10–D12)"
above. The image SOURCE survives with it: `sources[]` still carries
`kind: 'image'` entries, capped at `MAX_IMAGE_SOURCES` (4) and appended after
the page and web entries, now sourced from the derived chunk's provenance
(ADR-027 D12) rather than from the leg's hits — see "Retrieval details" below.
The answer-time byte pick for a vision-capable chat model also survives, with
its gate still in `llm-ask.ts` ("Answer path" below).

**Consequences an implementer should know.** Fusion is two-leg and
page-denominated, so `rrfWorstCase`'s three-leg 3/61 ceiling is a historical
caveat for analytics rows written while the leg was live. A derived row is a
MEASURED row for `computeRetrievalConfidence` — the P3/P4 exclusion of
synthesised rows, and the refusal that existed because a set of image-only
pages had no text to answer from, both died with the synthesised row itself.
`/api/search?mode=hybrid`'s wire shape never named the leg and is unchanged.

Rollback, and what the migration drops, are
`docs/runbooks/image-embedding-retirement.md`; the surviving path is operated
through `docs/runbooks/image-analysis.md`.


## Multi-query expansion — "deep search" (#1112)

A page that says "graceful shutdown" answers "how do I stop the server
without dropping requests", and neither leg bridges that reliably: the
embedding blurs the intent and FTS shares no tokens. Deep search asks the
`chat` model to rewrite the question two ways, retrieves all three phrasings,
and fuses the three rankings. It is a **per-request flag, default off**
(`deepSearch` on `AskRequestSchema`, the `searchWeb` / `thinking` precedent) —
it costs one extra completion and two extra retrievals, so it is the caller's
decision per ask, never a mode the server infers.

**The stage lives in `multi-query-search.ts`, in front of retrieval — never
inside `hybridSearch`.** `/api/search` paginates, and a paginated surface must
not silently change what "page 2" means. `multiQuerySearch` copies
`hybridSearch`'s parameter list so the ask route swaps one for the other, and
so that "when expansion does not happen this IS `hybridSearch`" stays checkable
at the call site.

**The original query is always a leg**, which is what makes the feature
unable to lose on a lexically perfect query: the worst case is paraphrases
that contribute nothing while the original's evidence carries the merge.

**There is no separate image leg to restrict here (#1618 stage 2).** #1115 P3
ran one, and deep search deliberately ran it on the original leg only
(`imageLeg: false` on the paraphrases) so the same image evidence could not
enter the weighted sum three times as if three phrasings had independently
agreed. The leg is retired: a picture now arrives as its derived
`image_analysis` chunk inside the ordinary vector and keyword legs, which every
paraphrase leg runs anyway, so derived evidence is agreed across phrasings on
exactly the same terms as authored text — which is what this merge exists to
read.

**The merge SUMS each page's weighted reciprocal rank across the legs** —
original 1.0, each paraphrase 0.6. Concatenating and de-duplicating by
`pageId` would discard the entire signal: every leg has already deduplicated
per page, so "ranked mid-pack by all three phrasings" and "ranked first by one
and unseen by the other two" are indistinguishable to a de-duplicating merge
(and to a max-of-contributions merge), and agreement across phrasings is the
only new evidence expansion produces. The weights encode one property
deliberately: a SINGLE rewrite never outvotes the original at equal rank, two
AGREEING rewrites do. Rank, not the incoming fusion `score`, because rerank,
the ranking prior and MMR all reorder rows whose `score` no longer describes
their position. Ties break toward the original leg, so two identical deep
searches cannot return different heads. Each leg still goes through
`fuseWithStableHead` untouched, so the head-window contract holds within a
leg; the merged ORDER across legs is a new ranking by construction — that is
the feature.

**Skipped, never failed, where a paraphrase cannot help.** An exact-identifier
query is what #1107 pins, and paraphrasing `INC-2203` only dilutes the row the
pin exists to lead with; pasted error text is a literal FTS matches character
for character. Detection (not the pin itself) is what is available before
retrieval, and it is the conservative direction — detection is the pin's
necessary condition. The error-text patterns are deliberately conservative
structural markers: a miss costs a paraphrase leg beside an original leg that
still carries the literal, while a false positive would silently disable the
feature for ordinary questions. `multi-query-search.test.ts` runs the detector
over the whole #1102 fixture and asserts zero hits on the question, how-to,
keywords and vocabulary-gap styles.

The list was widened after the first measurement, where three of the ten R@5
regressions were error-text queries it did not catch. Each of the added rules
is still a marker rather than a vibe — a code-comment prefix, a GNU long
option, an IANA media type, a single-quoted identifier, a source path (the
directory separator is load-bearing; a bare `vite.config.js` is something
people ask about), a constructor expression, a `host:port` literal. A phrase
detector ("cannot", "failed to", "is not defined") was tried and rejected: on
the same fixture it fired on three ordinary questions. Measured after
widening: **17 of the 20 `error-text` labels, 0 of the 162** question /
how-to / keywords / vocabulary-gap / identifier-negative ones. The three
misses are prose ABOUT an error with no literal in them at all, and are left
alone deliberately.

**Everything soft-fails to the original query alone** — a timeout (5s,
covering queue wait, so a backlogged queue cannot strand a slot), an open
breaker, no `chat` assignment, or a reply with no usable line. Reformulation
deliberately reuses the `chat` use case rather than adding a sixth ADR-021
assignment: it is a one-sentence rewrite, and a new knob would be one more
thing to configure before the feature works at all.

**Legs run 20 wide, and each leg's rerank pool is 20**
(`rerankCandidatesOverride`, which REPLACES the operator's
`rag_rerank_candidates` for the request and stays inside its [10, 100] clamp).
Both are constants, not knobs — #1118 owns the knobs.

It began as a *floor* of 60, on the reasoning that the rerank stage rebuilds
its result from the pool alone, so at the default 30 the extra candidates the
wider legs surfaced would be dropped before the merge saw them. That was right
about the mechanism and wrong about the budget. `rag_rerank_candidates` bounds
ONE retrieval's rerank cost, and the three legs run concurrently against one
provider and one `RERANK_TIMEOUT_MS` (5s) — so a floor multiplied the
operator's ceiling by the leg count. Measured on the #1102 rig against a local
`bge-reranker-v2-m3` (2000-char chunks): 30 docs 2.4s, 3×20 4.8s, 3×30 7.2s,
3×60 **14.9s**. The first deep+rerank measurement was void because of exactly
that — every leg blew the budget, the aborts counted as breaker failures, and
the stage participated in 7 of 197 queries while the run still reported a
number.

20 per leg keeps the gesture's total at 3×20 = 60 documents, the same order as
one ordinary search, and it is the floor of what is useful rather than an
arbitrary shrink: a leg hands `DEEP_SEARCH_LEG_TOPK` = 20 rows to the merge, so
a pool below 20 could only rescore a strict subset of the merge's own input.
The eval runner's rerank-participation guard is a **fraction** (default 0.9)
for the same episode's sake: firing only at exactly zero, it read those 7 lucky
queries as a healthy stage.

**One gesture, one analytics row.** The legs run with `recordAnalytics: false`
and the wrapper files a single `hybrid_multi_query` row under the USER's
query — recorded as ordinary rows, the paraphrases would appear in top-searches
and in the knowledge-gap predicate as questions nobody asked.

**The RAG cache key folds in the flag** (`deep:1`). The doc-id component
cannot see a RE-ORDERED set, and sees nothing at all when expansion soft-fails
and later recovers, so without the flag the two modes serve each other's
answers for the whole TTL.

The eval rig measures the axis with `--deep-search` (`run-retrieval-eval.ts`).
The reformulation call is real there, like the embedder, and `runEval` refuses
a deep run in which expansion never once fired rather than publish plain
retrieval under a deep label — the silent-lie class the vector-participation
and rerank guards exist for. Queries that skipped BY DESIGN are counted
separately, so an all-identifier fixture is still a valid measurement.

**Production measurement is a separate, non-destructive path.** The admin
retrieval benchmark samples distinct real questions from search_analytics
or accepts an explicitly labelled custom suite, then runs the same chat
retrieval options once with deepSearch=false and once with deepSearch=true. It
persists asynchronous run state in retrieval_benchmark_runs, records no
replay analytics, and stores query text, page ids/titles plus timings. The vendored
fixture remains the only source of Recall/MRR for the CI quality gate; unlabeled
production questions report paired movement and latency instead of a fabricated
quality score.

### What it measured, and why the toggle must not be sticky

197 fixture queries, paired against the same corpus, with the #1104 rerank
stage live in both arms (197/197 participation; expansion fired for 177 and
skipped 20 by design):

| slice | n | R@1 | R@5 | MRR | R@5 W/L | McNemar |
|---|---|---|---|---|---|---|
| ALL | 197 | .629 → .645 | .858 → .827 | .731 → .720 | 7 / 13 | p = .2632 |
| vocabulary-gap | 33 | .182 → **.424** | .545 → .636 | .335 → .503 | 5 / 2 | p = .4531 |
| everything else | 164 | .720 → .689 | .921 → **.866** | .810 → .763 | 2 / 11 | **p = .0225** |

Latency: 1.40 → 3.76 s/query. Without the reranker the same shape holds —
vocabulary-gap R@5 .424 → .545 (4W/0L), the other 164 .896 → .854 (1W/8L,
p = .0391), 0.02 → 0.96 s/query.

Expansion is therefore a **large win for the query class it targets and a
credible loss on ordinary queries**. That is survivable only because
`deepSearch` is opt-in per request: the regression materialises only when the
flag is set for a question that would already have worked. The eval necessarily
measures the pathological case — expansion applied to all 197 queries,
including the ones nobody would turn it on for — which is why the "ALL" row
looks worse than the targeted row.

**So the chat-surface control (#1119) must be per-question and reset after
every ask.** Not a persisted preference, not a remembered mode, not a
conversation-level setting. A sticky toggle turns a per-question opt-in into
exactly the arm the "everything else" row measures.

Shipped as `frontend/src/features/ai/DeepSearchToggle.tsx`, rendered above the
prompt on **both** surfaces that post `/llm/ask` — `/ai`'s `AskModeInput` and
the docked assistant's `DockPanel`. The constraint is enforced by where the
state lives rather than by discipline: plain `useState` in each composer, read
into the request body and cleared at submit beside `setInput('')`, before the
`await`. Every alternative home was rejected for surviving something it must
not — `AiContext` (`thinkingMode` writes localStorage, `includeSubPages`
survives every ask), `AiThread` (12 retained threads, so per-conversation
sticky), `ai-dock-store` (ephemeral today, but a store is what later work
persists), a `?deep=1` search param (survives reload). The reset sits *inside*
the submit handler past its guards, so Enter on an empty composer cannot
discard the choice and an abort or an error cannot leave the toggle lit. Two
further boundaries clear it, both found in review: a **chip run** in the dock
(Improve / Summarize / Diagram / Quality post to routes that do not take the
flag, so leaving it lit would show a mode the request is not in), and a
**thread switch** on `/ai`. That second one keys on `AiContext`'s
`activeThreadId`, not on the sidebar: since #1361 a thread is identified by
where you are (`draft`, `conv:<id>`, `page:<id>`) and by an identity stamped at
filing, so New chat, opening a saved conversation from the conversations pane
and Back/Forward between two `/ai/c/:id` URLs all clear the toggle under a
composer that stays mounted, which no remount tidies up — while typing, a `?q=`
prefill and a first answer's promotion from `draft` to `conv:<id>` leave it
alone, because none of those is a different conversation.

The copy is the other half of the constraint, and it is deliberately
unflattering. The caveat is **visible at rest and wired to the control via
`aria-describedby`** — it used to live in a `title` plus a "Slower; this
question only." line that appeared only *after* the toggle was switched on,
which put the one fact a user needs before deciding behind hover, out of reach
of touch, keyboard and screen readers, and read as slower-BUT-better: the
inverse of the measurement. The visible line names both directions ("Helps when
normal search missed it; slightly worse on straightforward questions") and
quotes the cost as **about 2.4 seconds**, not "roughly 2" — the delta is 2.36
(1.40 → 3.76 s/query) and rounding it down flatters the feature.
`AskMode.test.tsx` and `AiDock.test.tsx` each fail if the flag survives a send,
a remount, a chip run or a conversation switch, on any storage write, and if
the caveat stops being visible or stops describing the control.

## Quality / recency ranking prior (#1111)

A quality worker already computes `pages.quality_score`, and every page
carries `last_modified_at`; neither reached ranking. `ranking-prior.ts`
folds them into the fused ordering as a small additive prior, and four
rulings define it.

### It ships DISABLED (`rag_ranking_prior_weight` defaults to 0)

The mechanism is here; the behaviour is off. It ships for a future placement
decision and for deployments with no reranker, and an operator turns it on by
writing the weight. Two measurements on the local rig (275 pages, 164 fixture
queries, `nomic-embed-text-v1.5`, `bge-reranker-v2-m3`) decided that:

1. **With a rerank provider assigned the prior's effect is provably ZERO** —
   not small, byte-identical across all five metrics and all 164 queries. The
   rerank pool (`rag_rerank_candidates`, default 30) is wider than the fused
   candidate set (the fetch width, default 10), so the cross-encoder rescores
   *every* candidate and the prior's ordering is discarded wholesale. That is
   arithmetic, not a tuning miss, and it is what the pre-rerank ruling below
   costs on the shipped configuration.
2. **Without rerank it moved exactly two queries — one intended gain and one
   REGRESSION.** The gain was probe `q-1111a00003` (5 → 3). The regression was
   a vendored page, correct and *unscored*, displaced by a synthetic page that
   gained the prior only because it carried signals at all. That is
   partial-coverage bias: "neutral on NULL" stops an unscored page being
   penalised *absolutely*, but a scored near-tie neighbour still gains, which
   demotes the unscored page *relatively*. It is inherent to an additive prior
   over a partly-scored corpus, not a defect in the blend — and a real
   Confluence corpus with partial quality coverage is exactly that shape.

Recall@5, Recall@10 and Recall@1 were flat or ±one query and MRR moved
−0.0022, so nothing here demonstrates a benefit either. The rulings below all
still describe the stage — they describe what it does *when enabled*.

**Demote, never exclude.** A low score or a stale timestamp pushes a page
down; it never removes one. Exclusion would be an ACL-adjacent correctness
change — a page silently unreachable with no user-facing explanation — and a
wrong LLM-computed score must not be able to do that.

**Unscored is NEUTRAL.** A page with no signal gets *no adjustment*, not a
zero. `quality_score` has unknown corpus coverage and an unscored page is
overwhelmingly a recently synced one, so scoring it 0 would systematically
demote the freshest content in a space. `computePrior` returns `null` for
"no claim" and the caller adds nothing. Note what this does and does not
promise: nothing is subtracted for lacking a score, but a scored page that
gains the prior can still pass an unscored page it was near — that is the
feature working, not a penalty. Where scoring coverage is partial, the
population-level effect is still a relative tilt toward scored pages.

**Pre-rerank.** The prior nudges the order the cross-encoder then judges, so
#1104 can overrule it on relevance grounds. Applying it after rerank would
override the epic's biggest measured win. The practical consequence is
finding 1 above: wherever a rerank provider is assigned, the prior only
decides which candidates enter the rerank pool (`rag_rerank_candidates`,
default 30) — and since that pool is wider than the default fetch width, it
contains all of them and so decides nothing at all. The stage can only be
felt on deployments with **no** rerank provider, which is the CE default.

Moving the stage after rerank, or narrowing the pool below the fetch width,
would each make it live again — and each contradicts this ruling, so both are
an open follow-up on #1111 needing a fresh decision, not a change to make
here.

**Weight 0.003 once enabled, sized against RRF.** This is the tuned value an
operator sets, not the shipped default. The gap between "both legs found it"
(~0.0328) and "one leg did" (~0.0164) is ~0.0164, so the maximum prior is
under a fifth of it and cannot carry a page across leg agreement. Inside a
tier, adjacent RRF ranks differ by only ~0.00026, so the prior reorders
freely there — roughly fourteen positions at full strength. That asymmetry
is the intent: RRF discards the legs' own confidence, so within a tier it
asserts an ordering it has little evidence for, and that is exactly where a
secondary signal should be allowed to decide.

Signals are read from Postgres in one batched `id = ANY(...)` query after
fusion rather than joined into the hot retrieval SQL — the issue's ruling
that the tier source-of-truth stays in Postgres, since the vector payload
goes stale. The stage soft-fails like its neighbours: any error serves the
fused order and records `rag.ranking_prior = bypassed`.

Config is `rag_ranking_prior_weight` in `admin_settings`, **default 0** and
clamped to `[0, 0.05]`; `0` disables the stage and skips the signal query
entirely, so a deployment that has not opted in pays nothing for it. Edited
from **Settings → AI Models → Retrieval** (#1118) alongside `rag_fetch_width`,
`rag_mmr_lambda`, `rag_rerank_candidates` and the rest of the epic's knobs.

The panel presents this stage and MMR as **optional stages that are off by
default**, each captioned with the measurement that decided it — and it says
inline when a rerank provider is assigned, because the cross-encoder then
rescores the whole pool and discards the prior's ordering wholesale. A knob
that is provably a no-op on the reader's own deployment has to say so where it
is set, not only here.

## Exact-identifier pin stage (#1107)

Literal identifiers — a numeric page id, an INC-2203-style key, a quoted or
"page called …" title — get averaged away by the vector leg and diluted by
FTS. `detectIdentifiers` (`identifier-shortcircuit.ts`, pure and
dependency-free) recognises those shapes under structural guards: whole-
query, quoted, or cue-adjacent only; case-sensitive where case is signal;
short queries only (6 tokens — ONE gate; a second, tighter bound existed
and gated nothing reachable, because every uncued shape is anchored to the
whole query and so is one token long); at most two detections, strongest
kind first. A QUOTED string is
always a title, never a space key (#1273 fork F10): pages titled 'FAQ',
'SLA' or 'API' exist, space-key detections verify nothing, and quoting a
short title is exactly the gesture the trgm lookup serves. Multi-segment
keys (CVE-2024-1234) capture whole — truncating at the second hyphen left a
far less specific key that title-matches a different CVE (F7), and an
over-long trailing segment is REFUSED rather than truncated back to the
shorter key. The called-cue capture drops surrounding punctuation — not
because punctuation breaks the probe (measured on Postgres 17 / pg_trgm
1.6: punctuation and quotes are separators, so `show_trgm('FAQ?')` equals
`show_trgm('FAQ')` and `similarity` is 1.0) but so the quoted and cued
paths normalise onto ONE string. Where the 0.3 threshold really bites is
trailing PROSE — `similarity('FAQ', 'FAQ right now')` is 0.2857 — and
stripping deliberately does not address that, because trimming words would
guess at where the title ends. For the same reason the called-cue is
skipped entirely when the query carries quotes: the two describe one
gesture, and the cue's greedy capture describes it worse. Space-key
detections verify nothing by themselves — a space is not a page. Every
detection is then VERIFIED by one indexed lookup (pages PK for ids, the
pg_trgm title index for titles, the title index for keys) under the same
space-visibility predicate as retrieval, plus the EE ACL batch filter.
Each lookup returns a short ORDERED CANDIDATE LIST rather than one row,
because page-level ACL filtering happens after the query: a single-row
lookup that selected a restricted page suppressed the pin an accessible
page would have received, so "Deployment Runbook" existing in both a
restricted and a readable space pinned nothing at all (F5). **A detection
takes its best accessible candidate or nothing — never a substitute.**
The list is everything the lookup admitted, so the second row is a
*neighbour*, not a second answer; sliding onto it when the
first is already pinned would resemble de-duplication while actually
pinning an unrelated page as a verified exact match, ahead of every fused
result. Verified pins are PREPENDED to the
final result set (a page already in the fused set MOVES to the head keeping
its enriched row; the fused order below is never re-sorted), the tail
re-slices to topK, and `rag.pinned` carries the count. The #1105 gate is
guarded IN the confidence formula: `computeRetrievalConfidence` returns
unmeasurable for any pinned head (#1273 review B3 — a MOVED pin keeps its
measured scores, and without the guard pinning could CAUSE a refusal the
unpinned ranking would not have produced), so a verified exact match is
never auto-refused, new pin or moved. Verification is deterministic and
namespace-aware (#1273 B1/B2): the cued numeric shape requires ≥5 digits
(pages.id is a dense SERIAL — small integers verify against SOME row on
every instance) and the confluence_id namespace outranks the internal PK.

Three lookup rules are load-bearing and each was a wrong pin before it
existed. (1) **The key must match as a TOKEN, not a substring.** `ILIKE
'%INC-220%'` matches every `INC-2203` page, and the starts-with tiebreak
then picks one confidently — and because the shorter key's own page often
has the *longer* title, `length ASC` actively promoted the wrong ticket.
Sequential ticket numbering makes every short key a prefix of a longer
one, so this was ordinary, not exotic. The predicate is a boundary regex
whose trailing half is a **lookahead**, because `-` and `.` continue an
identifier only when a DIGIT follows. `INC-220-1` and `PROJ-12.1` are
sub-tasks and are refused; `INC-7777-postmortem` is the same ticket with a
word suffix and `Root cause of INC-2203.` merely ends a sentence, so both
are admitted. Excluding either character outright lost those ordinary
title forms. The classes are spelled **ASCII**, not `[[:alnum:]]`: under
`en_US.utf8` that POSIX class matches CJK and Hangul, so `JPN-4242対応手順`
— a title in a script that offers no space to delimit with — was refused
outright. `~*` remains index-usable for `gin_trgm_ops` (verified: Bitmap
Index Scan on `idx_pages_title_trgm`), and the interpolation is safe
because the detector only emits `[A-Z0-9-]`.
(2) **`NULLS LAST` on the pageId ordering.** `(cp.confluence_id = $2) DESC`
is NULL for a locally-created page and Postgres sorts DESC as NULLS FIRST,
so a PK match on a local page outranked the page whose `confluence_id`
actually equalled the queried value — the precise inverse of the namespace
preference the clause exists to state. (3) **A title pin requires an EXACT
match, normalised for case and whitespace — not a similarity threshold, at
any value.** This is measured, not stylistic: `similarity('Deployment
Runbok', 'Deployment Runbook')` is 0.850 and `similarity('Deployment
Runbook 2023', 'Deployment Runbook 2024')` is 0.846, so a *typo of the
right page* and a *different page in a versioned family* are
indistinguishable by threshold. The same holds for `Q1`/`Q2 Roadmap`
(0.692), `EMEA`/`APAC` (0.630) and `v1.2`/`v1.3` (0.810). Any floor that
admits the typo admits the wrong year, quarter or region — which this
stage would then lead the results with, label a verified exact match, and
suppress the refusal gate for. Fuzzy tolerance was never in the issue's
contract; it arrived with the trigram operator. `%` stays as the
index-driven candidate generator and equality is the verification.

**The issue-key lookup probes TITLES only, and that is a precision
decision, not an oversight** (#1273 fork F1). It was briefly two-tiered,
falling back to a ts_rank-ordered tsv arm for pages that merely MENTION the
key. But the shape that admits INC-2203 equally admits SHA-256, UTF-8,
ISO-8601 and AES-256, and no structural test separates them — a prefix
denylist would be precisely the probabilistic guard this design rejects. A
body-mention fallback therefore pinned an arbitrary mentioning page at rank
1 for any short query carrying a hyphenated uppercase token, with the
confidence gate suppressed on top. A title match means the page is NAMED by
the key; a body match means somebody mentioned it, and only the first earns
rank 1. A key living solely in body text now rides ordinary retrieval:
recall this stage never promised, traded for the precision it did.

A new pin carries a head-of-body excerpt sized to the same
`rag_context_chars_per_page` budget assembled pages get, falling back to
500 chars when the knob is off (F9). It still cannot be sibling-assembled —
it is created after that stage and has no anchor chunk to grow a window
around — so reading the same knob is what keeps the feature's headline
query (the exact-match page the fused legs missed) from carrying the
thinnest context in the pipeline. Pinning a page that fused just OUTSIDE
topK recovers its enriched row from the pre-slice pool, not merely from the
sliced result set (F12) — that near-miss IS the diluted-exact-match case
this stage exists for, and matching post-slice dropped its scored chunk and
rerank score for a bare excerpt. The recovery reads the **reranked** pool
where that stage ran, falling back to the fused candidates only for a page
beyond the rerank pool entirely: the rerank stage builds new row objects
rather than mutating the candidate array, so recovering from `candidates`
would have quietly dropped the very relevance score the recovery exists to
preserve. The operator kill switch is
`rag_pin_identifiers` ('0' disables), a checkbox on the Retrieval settings
panel (#1118). Detection misses soft-fail to the
fused order, and lookup errors are isolated PER DETECTION (F8) — one
failing probe must not discard a second, independently verified pin. The
fixture's
`identifier` / `identifier-negative` styles are the measurable form of the
acceptance criteria: exact queries pin first, natural-language queries with
identifier-shaped tokens are provably unmoved.

### No dedicated title retrieval leg (#1110, closed as superseded)

**Title matching is this pin stage, and nothing else.** #1110 asked for a
third RRF leg over titles (or a `setweight` of the title portion of
`pages.tsv`); it was closed without one, because the case it targeted is
either already served here or provably unreachable by ranking.

Exact titles — quoted, "page called X", or the whole query — and
key-in-title are pinned above, on a normalised equality and a token-bounded
`title ~* key`. What a title leg would have added is the *approximate* half:
partial or typo'd titles, queries past the detector's 6-token bound, and
unquoted uncued ones.

**Titles are near-invisible to retrieval today, so re-weighting them moves
nothing users see.** The vector leg cannot see a title at all since #1261
dropped the chunk title prefix, and inside `pages.tsv` — where the page trigger
concatenates title and body with no `setweight`, i.e. at weight D — a title
is a handful of lexemes among thousands. That is measured, not assumed:
when #1282 corrected 45 of the corpus's 262 titles from file paths and code
comments to real titles, **0 of 197 fixture queries changed rank** (R@1
0.6294, R@5 0.8579, MRR 0.7306 — identical to four decimals before and
after). Probing the keyword leg directly over both title sets, the expected
page moved on 7 of 46 affected queries and every move was deep in the tail
(73→55, 32→25, 20→18) — never near the window RRF and the reranker actually
consume.

A third leg would therefore act where nothing downstream reads, while
breaking analytics continuity: `rrfWorstCase` goes 2/(k+1) → 3/(k+1) ≈
0.049, and that value is the documented unit of `search_analytics.max_score`
for `hybrid` / `hybrid_rerank` (the historical-incomparability problem
#1106 hit). It is also unmeasurable as things stand — no fixture label
covers the near-miss title class. The `vocabulary-gap` slice averages 0.03
query∩title token overlap *by construction*, and the 3 `identifier` labels
average 1.00 and already pin at rank 1, where a title leg can improve
nothing.

Two corrections for anyone revisiting this, because the issue's own A/B had
them backwards. A title-only tsvector is **not** backfill-free: it needs a
column plus a trigger plus a backfill, or an expression index that cannot be
built at all because `fts_language` is runtime-configurable through
`admin_settings`. And `setweight` is **smaller** than described: the title is
already inside `tsv`, so it is pure re-weighting — a trigger edit plus an
`UPDATE pages`, no reindex. The cheapest shape is neither: pg_trgm over
`pages.title`, reusing `idx_pages_title_trgm` (migration 045), which would
also close the documented gap where `/api/search`'s semantic and hybrid
modes lack the trigram title match that keyword mode has.

## Sibling-chunk context assembly (#1106 PR 2)

After the topK slice — and before analytics, the confidence computation and
`onRetrievalMeta`, so every observer sees the final shape — the chat path
(and the eval runner, which measures the shipped configuration) assembles
each surviving page's sibling chunks into a contiguous, budget-bounded
window: one main-pool query over the `(page_id, chunk_index)` unique index,
then per page a best-chunk-anchored alternating expansion under
`rag_context_chars_per_page` (admin_settings; clamped [0, 24000], **0
disables assembly**, default 6000 = the CHUNK_HARD_LIMIT per-chunk ceiling, leaving the per-page prompt ceiling unchanged at the default),
rendered in document order with chunker seam-overlap trimmed (bounded exact
match at paragraph-break positions only — a genuine splitter overlap is
always followed by a literal `\n\n`, and matches elsewhere are boilerplate
coincidence the trim must not eat; ~20-char floor) and `[…]` markers at
chunk_index holes (skipped
embedding batches — order by chunk_index, never arithmetic on it). The
merged text travels in `SearchResult.contextText`, read **exclusively** by
`buildRagContext` (`contextText ?? chunkText`, dropping the `Section:`
header clause when the window spans sections); `chunkText` is never mutated
— /api/search snippets and the rerank docs must keep the matching passage,
not a page prefix. Rows without a resolvable anchor — keyword-only rows,
and stale anchors from a page re-embedded mid-request — are deliberately
not assembled: an unanchored window is a page prefix with no anchoring
signal (#1270 review). Soft-fail is the house
pattern: any error (or an empty sibling set — the re-embed TRUNCATE window,
a concurrent atomic replace) degrades to chunk-level, never the search;
`rag.page_merge: assembled|none|bypassed|off` plus `rag.page_merge_pages` (outcome, config, failure and not-requested are all distinguishable in a trace) and the `page_merge` stage histogram
carry the observability. Assembly touches no ranking or score field, so it
is provably invisible to the eval's pageId scoring — the zero-discordant
A/B in PR 2's body is the recorded evidence.

## Honest-refusal gate (#1105, widened by #1114's prerequisite)

`computeRetrievalConfidence(results, healthCaveat)` (the dependency-free
`retrieval-confidence.ts` leaf module, re-exported from rag-service so
route suites can keep it real under a closed rag-service stub) reduces the
returned set to one auditable number from RETRIEVAL signals only — never
LLM self-report: max **rerank relevance** when the #1104 stage scored
**every** returned row (basis `rerank`; partial provider coverage
downgrades to similarity so one measured score never speaks for rows the
cross-encoder skipped), else max **cosine** when the fused set is
**vector-led** (basis `similarity`, clamped at 0 — a keyword-led set whose
tail carries one stray vector chunk is grounded by rows the vector leg
never measured, and gating it on that stray cosine would refuse a set whose
zero-vector twin answers), else `null` (basis `none`). An empty set scores
0 only when retrieval health was **positively verified**; under a health
caveat — a degraded reason (embedding provider down, corpus unembedded) or
`coverage_unknown` (the probe itself failed) — empty is an outage symptom
and scores `null`: there is no number, so no threshold applies to it. (That
is a statement about MEASUREMENT, not about refusal — see the reversal
below.) The route learns the verdict through
`HybridSearchOptions.onRetrievalMeta`, fired once at the END of the
pipeline (after the ACL post-filter and the rerank stage, guarded so a
throwing observer cannot fail the search) with `{ degradedReason,
healthCaveat, searchType, embeddingCoverage, aclEmptied }`; the same
verdict rides the trace as `rag.confidence` / `rag.confidence_basis`.

`/llm/ask` logs it on every question (`RAG retrieval confidence`, info,
with the full meta and the resulting `refusalReason` — `aclEmptied` marks a
healthy set the EE ACL filter emptied, a visibility fact the refusal
wording deliberately does not distinguish), and refuses for **one of three
reasons**, all decided here, of which only the third consults a knob:

1. **`semantic_index_unavailable`** — `degradedReason === 'embedding_failed'`:
   the embedding leg THREW (provider outage, model still loading, 5xx,
   timeout, an unassigned `embedding` use case, or a pgvector dimension
   mismatch — one `try` in `hybridSearch` covers all of them, and which
   stage threw is in the logged `err`).
2. **`no_context`** — retrieval returned nothing at all. `buildRagContext`
   hands the model the literal string "No relevant context found in the
   knowledge base."; before this change the model answered over it from
   parametric memory, with `refused` unset and nothing on the wire.
3. **`weak_match`** — the #1105 verdict proper: a MEASURED score below the
   operator's threshold for this request's basis.

A **fourth** reason, `image_only_context`, joined them in #1115 P4 and was
removed with the image leg by **#1618 stage 2**: it fired when every returned
row was an image-only page whose context was a synthesised TITLE and not one
of its pictures could be shown to the model. There is no synthesised title row
any more — a picture's derived `image_analysis` description is ordinary
retrieved text — so the set it refused on now has something to answer from.

Reasons 1 and 2 are **ungated by design**. Both knobs default to 0, so a
threshold-gated version of either ships dark in every deployment that never
opened Settings → Retrieval — including, for reason 1, during the #1116
re-embed window it exists to disclose. Reason 3 keeps its knob because it
alone asks a tuning question ("how good is good enough") that the other two
never ask. The wording is per reason and must stay distinguishable: reason 1
says the index could not be searched and the attached rows were *never
ranked*; reason 2 says the knowledge base has nothing. Saying the second
when the first is true is the failure the gate exists to prevent. The final
SSE frame carries `refusalReason` beside `refused: true` so the client can
tell them apart too.

Reason 3 fires when ALL of: the operator raised **the
threshold for this request's basis** above its **0 default** —
`rag_confidence_threshold` (similarity) or
`rag_confidence_threshold_rerank` (rerank), two `admin_settings` knobs
because the scales are incommensurable and the basis flips per request on a
rerank bypass, while a basis-`none` set falls back to the max of
both — a score belonging to no scale must not be orphaned by the knob
split (now belt-and-braces: the only non-null `none` score is a healthy
empty set, which reason 2 refuses ahead of any threshold); both [0,1),
strict-parsed ('' = unset),
TTL-cached — the score is measurable (non-null) and below that threshold,
and no other grounding **materialised**: an assembled sub-page tree,
fetched external docs, web results that actually came back, or a prior
**substantive** assistant turn. That stand-down covers **all three**
reasons, the outage one included: a page tree, attached documents, web
results and a substantive prior turn are real grounding, and the vector
index being down takes nothing away from them. Request flags alone never stand the gate
down — the sharp case is `includeSubPages`, session-sticky state sent on
every ask, which as a flag was a one-click session-wide gate bypass even
when RBAC denied the tree; requested grounding that failed to materialise
is instead NAMED in the refusal text (a refusal whose only remedy is
"rephrase" misdirects when the real failure is a dead sidecar) — and a
persisted refusal turn grounds nothing: refusals are
stored with a `refused` marker, excluded from the history exemption (so
re-asking the weak question refuses again instead of answering with the
refusal as context) and stripped from the messages sent to the model. A
refusal is an honest SSE turn via the shared terminal-turn helper
(`sendCachedSSE` with `cached: false`): the message + the weak sources +
`refused: true` on the final frame (the #1119 chat surface keys on it; the
live text names the attached sources; the persisted text does not, but since
#1361 the weak sources ride the persisted turn as structured data and reopen
under the same "Closest matches — not used" heading), persisted to the
conversation, never
cached, no chat completion billed (the query embedding and any rerank call
already ran — they are the cost of measuring), no `llm_audit_log` row (that
log attests model calls, matching the cache-hit path). Both scales are
deployment-specific (the embedding model moves the cosine distribution;
rerank normalisation moves the relevance one — and a raw-logit reranker's
per-set sigmoid makes its scale only loosely comparable across requests,
logged when it engages), which is why the thresholds are operator knobs
with no universal constant and why `tieredMinScoreForCorpus`'s hardcoded
tiers were deliberately not ported.

**A threshold remembers the model it was tuned on (#1114).** The paragraph
above ends at "operator knobs with no universal constant", and that is exactly
what leaves them exposed: the constant is deployment-specific because the
MODEL sets it, so a model change reinterprets a number nobody edited. A #1116
shadow swap rewrites the `embedding` assignment (and a rollback rewrites it
back), and a plain `PUT /admin/llm-usecases` rewrites either assignment
outright — none of them touched `rag_confidence_threshold` or
`rag_confidence_threshold_rerank`, so an instance tuned to 0.35 against
`bge-m3` kept 0.35 on `Qwen3-Embedding-4B`'s scale and silently refused too
much or too little. **The ruling is warn, don't mutate**: a swap must never
rewrite refusal policy, because an operator who set a gate deliberately would
find it moved by an action about embeddings, and a silently *relaxed* gate is
worse than a silently strict one. So the evidence is kept instead. Writing a
threshold through `PUT /admin/settings` records the pair it was written
against beside it — `rag_confidence_threshold_calibration` and
`rag_confidence_threshold_rerank_calibration`, `{providerId, model, setAt}`,
resolved through `resolveConfidenceBasisPair` so inheritance, the EE override
and ADR-021's "unassigned rerank = stage disabled" all count. Only for a
threshold that PUT actually carried (re-dating an untouched one would certify
it against a model nobody tuned it on), re-recorded on a re-save of the same
number (that is the panel's own remedy), and cleared when the threshold goes
back to 0 (gate off = nothing calibrated). A basis with no assigned model is
recorded as a **null pair inside a present record**, never as an absent
record: a rerank threshold saved while the stage is disabled (ADR-021's
ordinary state) was tuned against nothing, which is a fact, and it goes stale
the moment a reranker appears behind it. Writing it as an absence instead
reported a threshold saved seconds ago as predating the feature and made its
own remedy a permanent no-op. `GET /admin/settings` compares the record with
the live pair — both sides null is a match, since nothing moved — and answers
`ragConfidenceCalibration`, provider id and model name only.
A resolver that *fails* is not an answer: `resolveConfidenceBasisPair` reports
`{resolved, pair}` separately, and the write path abstains entirely when
`resolved` is false, leaving the previous record. Collapsing the two wrote a
DB hiccup or a decrypt error down as the claim "tuned against no model at
all" — false on an instance whose embedder never moved, stated as fact by the
panel, and permanent. "No provider configured at all" is not a failure but a
state (`NoProviderConfiguredError`), so it still records a null pair and the
day an admin assigns the first embedder still warns. The failure travels to
the READ path too, on `liveResolved`: both a genuinely unassigned basis and an
unreadable one arrive with a null live pair, and only the first is a fact
about `llm_usecase_assignments`. Two of the second's causes are permanent, not
transient — an `api_key` left undecryptable by a `PAT_ENCRYPTION_KEY`
rotation, an EE org policy naming a provider that has been deleted — so
rendering "no embedding model is assigned now" sends the operator to the
assignment grid instead of the provider row, every time they look. The
staleness verdict errs toward "this still needs attention" in both, and only
the sentence differs — but the two are not computed the same way, because a
pair-diff alone cannot express the unreadable case. `!liveResolved` is a stale
verdict in its **own right**, not a diff outcome: a record with a null pair
(tuned while the basis was genuinely unassigned, ADR-021's ordinary rerank
state) read against a resolver that threw leaves null on both sides, which a
diff calls a match — and the panel returns early on `stale: false`, so that
cell used to render *neither* notice, the one output that says nothing in the
one state where the live side is admittedly unknown. A genuinely *unassigned*
live side beside that same null-pair record stays quiet on purpose: nothing
moved under the number, and the rerank pool's own status line already says the
stage is off.

**The PUT reports what it did, because 200 does not mean "recorded".** The
threshold row always lands; the record beside it may not — the route abstains
when the live model cannot be resolved, and the bookkeeping write is
best-effort. So `PUT /admin/settings` answers
`ragConfidenceCalibrationWrite: {similarity, rerank}`, each `null` (this
request carried no threshold for that basis) or one of `recorded` (with the
model it recorded against, `null` when the basis is genuinely unassigned),
`cleared`, `unresolved` or `failed`. The panel's `Keep`/`Record` press words
its toast from that — "recorded against Qwen3-Embedding-4B", or an error
saying the calibration was left as it was — rather than from the status code.
Without it, the one persistent failure mode is a button the notice tells you
to press, which reports success, refetches, and re-renders the same notice
with nothing on screen explaining why.
`warnThresholdOutlivedItsModel` logs the change at the swap, the post-swap
rollback and the direct assignment change — never on an abort, which rewrote
no assignment, and never when the threshold is 0, which is every instance that
left the gate off. The third exemption is **narrower than the other two, and
scoped to the direct-assignment path alone** (`llm-usecases.ts`): there an
unresolved read on either side skips the line entirely, because that route
compares a before against an after and unknown-vs-something is not a change it
can name. The **swap and the rollback warn anyway** — each knows an assignment
really was rewritten, so there is a change to report whatever the resolver
says, and both fall back to the raw `llm_usecase_assignments.model` for the
side that would not resolve. A possibly-null model beats suppressing a swap
warning entirely: the outgoing/incoming pair is a nicety, the fact that the
embedder moved under a live threshold is the point. The swap's line names the INCOMING model captured
**inside** the swap transaction, off the state it verified under the lock,
exactly as the rollback does: the pre-lock snapshot and the verified value
differ precisely when another lifecycle step won the lock race, and a warning
naming a model the swap did not install is worse than none. The OUTGOING model
is **resolved**, never read off `llm_usecase_assignments.model` — that column
is NULL on an assignment that pins a provider and inherits its
`default_model`, a first-class partial pin the rollback restores verbatim, so
a raw read printed `previousModel: null`, the one field the line exists to
carry. The rollback is symmetric: it resolves the restored pair after the
transaction rather than echoing `revState.prev.model`. `RetrievalTab`
renders a stale record as an amber `role="status"` strip above that control
naming the old model, the live one and the scale between them; a threshold
with no record at all (everything set before this shipped, and anything
written by SQL) gets a muted line instead, because absence of evidence is not
evidence of a change. That line says what is *missing*, not why — a record
write that failed and one that never happened are the same absence — and a
server that has not shipped `ragConfidenceCalibration` at all renders neither,
since it has told us nothing.

**Keeping the number is its own control, not a mode of Save.** The strip's
second remedy — "the number is right, record it against the live model" —
changes no value, so the panel's value-diffed Save can never carry it. Arming
Save on staleness *did* carry it, and carried it into every other save too: an
operator editing the fetch width at the far end of the panel then re-dated a
calibration they had made no judgement about, and the strip — the only
standing surface saying the gate needs re-tuning once the swap's log line has
scrolled away — silently cleared. That defeats the route's own "only a
threshold this PUT carried" rule from one layer up, so the panel does not do
it: Save stays a pure value diff, and the strip carries a **`Keep <value>`**
button that PUTs exactly that one threshold, read from the server's value and
never from the draft in the field. It takes no `aria-label` (WCAG 2.5.3 — the
visible label is the name) and is wired to the strip's sentence with
`aria-describedby`, so two identically-labelled buttons are still
distinguishable. **The muted "no record" line carries the same control**
(`Record <value>`), and needs it more: its remedy used to read "save to record
it against the live model" against a Save that only diffs values, so on every
instance upgraded with a live threshold — the exact instance the runbook's
go/no-go step is written for — the note was permanent and its instruction
impossible, recording the current number reachable only by changing the gate
to a different one and back. Same fix as the amber branch, one branch later. Its copy names the ACTION and not the outcome — "record the model behind it now", never "against the live model" — because that branch has no calibration object and so no live pair to name, and its reachable case (a rerank threshold set before #1114 on an instance whose rerank stage is unassigned, ADR-021's default) records "tuned against nothing" rather than any live model. It is also its **own mutation**, not Save's: Save's success
releases the panel's one-shot hydration so the form re-reads the server, which
is right for a request that submitted the form and wrong for one that submits
a row the operator did not edit — it would revert whatever else they had typed
and not yet saved, the failure #949's `hydrated` flag exists to prevent.

**The refusal as a UI state (#1119).** `Message.isRefusal` is set from that
final frame in `runStream`, and from the stored `refused` marker in
`loadConversation` — without the second, reopening a thread downgrades the
refusal to an ordinary answer. Both chat renderers key on it (`/ai`'s
`MessageBubble` and the dock's `DockMessage`; implementing it in one only
degrades silently in the other): the ordinary bubble ground plus a 1px
hairline and a neutral `Not answered` chip, the backend's sentence rendered as
plain text rather than Markdown, the weak sources under a `Closest matches —
not used` heading, and **no `ConfidenceBadge`** — it would grade an answer that
does not exist. `/ai`'s polite live region announces the refusal instead of
"Answer ready", and stays polite: a correct response is not worth interrupting
for. That announcement names the STATE only — it used to name the corpus
("nothing matched closely enough"), which is false for the
`semantic_index_unavailable` reason and false to precisely the user who
cannot see the message saying otherwise. Announcing per reason is possible
now that `refusalReason` rides the final frame, but it needs the reason
carried onto `Message` first. The treatment is deliberately neither amber (ADR-010 reserves that for
warning/attention, and a state that recurs on every uncovered question would
teach users to ignore it — `/ai` already spends its amber on the
zero-embeddings notice above the thread) nor destructive (that is the error
path; nothing failed here).

## Retrieval observability (#1117 stage 2)

Migration 088 added three nullable columns to `search_analytics`, none
backfilled (on pre-088 rows NULL means "not recorded", not "healthy"):

- **`rerank_score`** — written since #1104 on `hybrid_rerank` rows: max
  rerank relevance of the returned set in [0,1], so rerank never changes
  `max_score`'s meaning. NULL on bypassed/non-reranked rows.
- **`degraded_reason`** — why the vector leg under-delivered:
  `embedding_failed` (provider call threw; beats the coverage-derived reasons
  because the leg is missing entirely), `no_embeddings` (embeddable pages
  exist, zero embedded), `partial_embeddings` (coverage below
  `DEGRADED_COVERAGE_THRESHOLD`, 0.95). NULL = healthy.
- **`embedding_coverage`** — measured coverage in [0,1] at query time,
  recorded degraded or not, so the destructive re-embed window (#1116) is
  visible in analytics after the fact.

Migration **098 (#1284)** added three more, on the same terms — nullable, no
backfill, TEXT without a CHECK:

- **`confidence`** — the #1105 gate's own verdict for this search, exactly as
  `computeRetrievalConfidence` returned it over the RETURNED set. `NULL` is a
  real value: a keyword-led set, an image-only set, a pinned exact-identifier
  head and an empty set whose retrieval health could not be verified all carry
  no number, and recording 0 for one would drag every percentile downstream
  toward the floor. The one `none` verdict that DOES carry a number is the
  **healthy empty set** — the ordinary `no_context` path — which scores `0`,
  because "the knowledge base has nothing on this" is a measurement. So a
  distribution over this column must be filtered by `confidence_basis`, never
  by the score merely being present — and never by the score being non-zero
  either: the similarity basis is clamped at 0 for a negative cosine, so `0`
  on basis `similarity` is a real measurement of the worst-matching question
  the deployment answered and must stay in the sample. Only the basis
  separates the two. Never derive it from `max_score` (RRF
  fusion) or `rerank_score` (the reranker's own scale) — a distribution
  published on the wrong scale is worse than none.
- **`confidence_basis`** — `rerank` | `similarity` | `none`. Its own column
  because the basis flips per request and a `NULL` score alone cannot tell
  `none` from "not recorded".
- **`surface`** — `ask` | `search`. The gate is evaluated on `/llm/ask` only,
  so page-search rows are labelled and excluded from the readout below rather
  than diluting the sample an operator tunes the refusal policy against.
  `NULL` (every pre-098 row) is unknown, and unknown is never read as `ask`.

Both hybrid writers record the verdict: `hybridSearchInner` computes it once —
above the analytics write, from the same `topResults` and the same health
caveat the span attributes carry — and `multi-query-search.ts` computes it over
the MERGED set with the original leg's caveat. `/llm/ask` passes
`surface: 'ask'` and re-derives the same verdict for the gate from the same
inputs, so the recorded number is the number the gate compared.
`/api/search`'s hybrid branch passes `surface: 'search'`; its `semantic` /
`keyword` rows and `POST /search/log`'s `faceted` rows carry
`surface = 'search'` with no confidence at all, because no basis is computed
on those paths.

**`GET /api/analytics/confidence-distribution`** (`requireAdmin`, in
`routes/knowledge/analytics.ts`) answers `{ windowDays: 7, surface: 'ask',
similarity: {p50, p90, count}, rerank: {p50, p90, count} }` —
`percentile_cont(0.5|0.9) WITHIN GROUP (ORDER BY confidence)` grouped by basis
over `surface = 'ask'` and the two real bases (`confidence_basis = ANY
('{similarity,rerank}')` keeps the unmeasurable rows out of the scan, the
healthy-empty zeros included, and the bucket mapping in the route drops any
group that is not `similarity`/`rerank`; the `confidence IS NOT NULL` beside
them only guards `COUNT(*)`) inside a fixed 7-day window
(inside the default 90-day retention; a shorter configured retention simply
shrinks the sample, which `count` makes visible). An empty sample answers
nulls, never NaN and never 0. Settings → AI Models → Retrieval renders it as
one muted line under each threshold — a MEASUREMENT, so neutral per ADR-010 —
with the count always visible, a small-sample caveat below 30 questions, an
explicit "nothing measured" state, and a failure sentence when the read
itself fails (a failed read is not evidence that nothing was measured). No new
index: `idx_search_analytics_created` bounds the scan and nothing has measured
a need for a partial one.

**The coverage probe** (`getEmbeddingCoverage`) counts ground truth from
`page_embeddings` — deliberately not `pages.embedding_status`, which a failed
run can leave stale — over what `embedPage` will actually embed: non-deleted,
non-folder, `body_html` present, and at least `MIN_EMBEDDABLE_TEXT_CHARS` (20)
of extracted text. That last filter matters: `embedPage` permanently settles
shorter pages with zero embedding rows (since #1714 a page edited down to
nothing to embed loses its chunks, averages and similarity edges in the
settling transaction), so counting them would leave a corpus with a few
structural stub pages "degraded" forever. It replaced a boolean
EXISTS probe that flipped healthy the moment ONE visible page had an embedding
row, so 1% coverage rendered identically to 100%. `/api/search` runs it once
for semantic/hybrid modes, exposes `embeddingCoverage` + `degradedReason` on
the response (`null` in keyword mode: unmeasured, not healthy), and **hands
its reading to `hybridSearch`** so a hybrid request never counts twice;
`hybridSearch` self-probes (in parallel with the legs) only when nothing was
handed over — the chat path. A probe failure degrades the *signal* to null,
never the search, on both paths: the route catches and proceeds in the
requested mode, `hybridSearch` catches inside its coverage promise.

Two deliberate asymmetries. A semantic/hybrid request downgraded to keyword
for zero coverage still carries the measured `degradedReason`/coverage onto
its (`search_type = 'keyword'`) analytics row — during a re-embed window every
search lands there, and dropping the extras would record the outage as healthy
keyword traffic. And the **wire** fields describe corpus state measured before
retrieval ran: an embedding provider failing mid-request degrades that request
only, which the analytics row (`embedding_failed`) and the span record — the
response's `degradedReason` deliberately does not flip for it.

The frontend derives the signal from the **enhanced** (probed) response —
`use-search.ts` deriving `hasEmbeddings` from the immediate keyword response,
where the probe never runs and the flag is unconditionally true, is why the
`/pages` no-embeddings banner could never fire in production before #1117.
`PagesPage` shows the amber zero-embeddings banner on `hasEmbeddings: false`
and a degraded-coverage banner (with the measured percentage) on
`degradedReason: 'partial_embeddings'`.

**Spans.** `rag.hybrid_search` (attributes: `rag.top_k`, `rag.vector_hits`,
`rag.keyword_hits`, `rag.search_type`, `rag.embedding_coverage`, and
`rag.degraded_reason` only when degraded — absence is the healthy signal) with
`rag.vector_search` / `rag.keyword_search` children (`rag.limit`, `rag.hits`),
via the same `withSpan` seam as the `llm.*` spans. `withSpan` now passes the
live span into its callback so results-derived attributes can be set.

**Metrics.** `telemetry.ts` gained the metrics half (`getMeter` /
`recordHistogram`). Export follows the standard OTel env config
(`OTEL_METRICS_EXPORTER` et al. — sdk-node builds the reader, defaulting to
OTLP at the configured endpoint, and `none` is honored); only the unconfigured
dev default (enabled, no endpoint, no exporter set) is overridden to a console
reader, mirroring the trace fallback. `shutdownTelemetry` also disables the
write-once api globals so a start→shutdown→start cycle hands out live
instruments, not meters bound to a dead provider. One instrument:
`compendiq.retrieval.stage.duration` (ms), attribute `stage` ∈
`vector_search` | `keyword_search` | `rerank` (#1104; successful rescores
only) | `total`. Per-leg stages record successful runs only; `total` records
failures too. Bypass observability is the `rag.rerank` span attribute
(`scored` | `bypassed`) on `rag.hybrid_search` plus a warn log — a bypassed
stage records no rerank latency sample and its analytics row stays
`hybrid`.

Per ADR-023 (EE — `RAG_PERMISSION_ENFORCEMENT`), a second post-filter runs
after the RRF merge when the feature is active. It calls
`userCanAccessPage(userId, pageId)` for each merged candidate, gating
retrieval on per-page read ACEs. The sync path (ADR-023) writes Confluence's
effective read restrictions — resolved through the ancestor chain at sync
time — into `access_control_entries` with `source='confluence'`, so the
query-time check is `filterAccessiblePages(userId, pageIds)` (#1104): one
admin probe, one memoized space resolve, and ONE set-based query
spec-matched to `userCanAccessPage` — an integration test compares the two
verdict-for-verdict. The pool it filters is up to 2× the stage limit (the
rerank candidate budget when the stage is live), at constant query cost. The
stage limit keeps `ceil(topK × 1.5)` as an additional floor so ACL headroom
can only ever add candidates (its old form fetched *fewer* rows than CE on
the chat path — #1263). The post-filter's debug log reports
`candidatesBeforeFilter` and `candidatesKept`; kept is the true accessible
count, so before − kept IS the ACL rejection count again. When the feature
is off (CE or EE without the flag), the second post-filter does not run; the
fetch width applies either way.

**Retrieval is the only space-level page reader.** Every non-RAG
surface — lists, trees, search result rows, graphs, counts, pins, sub-page
context — applies page restrictions in both editions through
`visiblePagesPredicate`. Retrieval SQL keeps its own named
`ragRetrievalPagesPredicate` (space-level; the vector and keyword legs,
lexical chunk resolution, the identifier pin and its excerpt, and the
embedding-coverage denominator that describes that corpus), and restriction
enforcement inside retrieval stays this flag-gated post-filter. `/api/search`
semantic and hybrid modes reuse the retrieval legs but retrieve a page-search
candidate pool of `max(rag_fetch_width, 2 × limit)` pages (capped at
`RAG_FETCH_WIDTH_MAX`), authorize the whole pool through
`visiblePagesPredicate`, and only then slice to `limit`. A page search
therefore never shows a restricted page the keyword mode would hide, and a
response is short only when fewer than `limit` readable pages rank inside the
pool — too few readable matches, or more than `pool − limit` unreadable pages
ranked above them. The route suppresses `hybridSearch`'s own analytics row
and records one for the returned set, so `result_count` is what the caller
received.

**Fusion has a stable head.** When the stage limit exceeds the configured
width (`/api/search?mode=hybrid` with `limit ≥ 6` at the default width in CE,
because its pool is `2 × limit`, and
every EE-ACL request whose `ceil(topK×1.5)` floor exceeds it), fusion runs
twice: the head takes its **order** from RRF over the first width rows of each
leg — the same page sequence a narrower request returns — its **entries** from
the wide fusion (so evidence the deeper fetch retrieved for a head page, like
a better vector chunk, is kept), and the extra candidates are appended, ranked
by wide fusion (`fuseWithStableHead`). Measured at retrieval topK=20 on
#1102's fixture, plain wide fusion improved Recall@20 0.9236 → 0.9514 (the old
code could not return an answer beyond its 10-row legs at all) but diluted the
head — Recall@1 0.3889 → 0.2222, MRR 0.5830 → 0.4566 — the same flat-`k` RRF
mechanism as the width-30 regression below. Stable-head keeps "show me more
results" append-only: the first results never reorder. The rank width is the
configured width **alone** — both floors on the stage limit (the caller's
topK, and the EE ACL 1.5× compensation) are pool padding for
satisfiability/filtering, never ranking decisions. That deliberately changes
pre-#1103 EE ordering at `topK ≥ 7`, which fused over the full 1.5× pool:
the same dilution, worst exactly where the pool was widest.

`/api/search?mode=semantic` shares the decoupling: it fetches
`resolveStageLimit(limit, width, false)` distinct pages (page-denominated
since #1106 — vectorSearch over-fetches raw chunk rows internally and
truncates at the requested page count, so the old chunks-vs-pages
under-delivery is resolved at the source). Widening is order-preserving
(cosine order is a stable prefix) while `ef_search` is constant — since
#1106 ef covers the RAW fetch, so the constant range is stage limits
≤ `rag_ef_search/8` = 12 at the default floor of 100, still true at the
default width 10; beyond it a
raised `ef` explores more of the HNSW graph and can surface genuinely nearer
neighbours above previous results.

**The width's default (10) is deliberately the legacy per-leg limit.** On
#1102's fixture, width 30 with plain RRF regressed Recall@5 0.8819 → 0.7153
and MRR 0.5831 → 0.4016 while Recall@10 *improved* — RRF's `k=60` is nearly
flat across ranks, so a deep fetch lets mediocre both-legs pages outrank a
rank-1 single-leg hit. The right answers are in the wider pool but drowned in
the top 5; re-scoring that pool is the #1104 reranker's job, and that PR is
what raises the effective width.

The `includeSubPages` branch (#814) is gated independently of the RAG
retrieval filters, since it injects a caller-supplied page tree rather than
retrieved chunks. Before assembly, `/llm/ask` enforces the same access check
as `GET /pages/:id` on the parent (`userCanAccessPage`) and refuses fresh
grounding with 409 `ai_grounding_not_admissible` on denial. `subpage-context.fetchSubPages` then resolves the caller's readable
spaces once and applies `visiblePagesPredicate` plus `deleted_at IS NULL` to
every descendant query, so cross-space, page-restricted (no ACE for the
caller, in both editions) or soft-deleted sub-pages never reach
the LLM prompt on any route (`ask`, `improve`, `analyze-quality`, `summarize`).
The initial parent and every breadth-first queue step use the parent's
source-aware key: Confluence ID for a Confluence page, internal ID as text
for a standalone page, including one with a retained historical Confluence ID.
No historical-ID alias is traversed. Existing visibility, cycle, depth, page
count and context character limits remain in force.

**Article AI policy admission on this path (#280/#281).** A page is only
dispatched to a provider that `admitPageForUsecase` /
`admitPageForProvider` (`domains/llm/services/ai-policy-admission.ts`)
admitted for the resolved `(provider, model)`; a provider-bound sub-page walk
passes its own admission as `policyContext` and fails closed on a provider
revision or locality move (`03-backend-domains.md`). Admission **fails
closed**: any failure to connect or to read the page/provider rows is
`policy_unavailable` (retryable, logged, never an admission), `none` is
decided from the page row before the provider is consulted, and a `local`
declaration is honoured only when it was made *by an identified
administrator* against the provider's current `config_revision`. Every
refusal — `policy_none`, `provider_not_local`, `not_found`, `stage_disabled`,
`policy_unavailable` — emits exactly one `blocked` event to the enterprise
sink; only the first two are ever persisted as a block reason.

## Image input flow (#1154)

`/api/llm/ask` does not accept an image — only `/api/llm/generate` and
`/api/llm/improve` do, via an `imageHandle` staged ahead of time:

```
POST /api/llm/prepare-image        multipart; magic-byte sniff, <=4096 per
                                   edge, <=5 MB
  -> INFO memory                   headroom pre-flight (#1183)
       used + incoming <= N% of maxmemory -> continue
       over                               -> 503, nothing written
       maxmemory 0, or INFO unreadable    -> continue (fail open — the SET's
                                             own OOM reply is the backstop
                                             and maps to the same 503)
  -> Redis  llm:img:<userId>:<sha256>   TTL 900s; raw bytes behind a
                                        `<format>\n` header, not base64.
                                        Not consumed on read, but a new
                                        upload evicts the user's previous
                                        one (one staged image per user —
                                        Redis is shared and noeviction).
  -> { handle, format, width, height, fileSize }

POST /api/llm/generate | /api/llm/improve   { ..., imageHandle }
  -> resolveUsecase('chat')          -> { config, resolvedModel }
  -> getVisionCapability(providerId, resolvedModel)
       true            -> continue
       false | null    -> 422 (fail closed — a client-side gate is never trusted)
  -> loadStagedImage(userId, imageHandle)
       hit             -> continue, handle stays in Redis (regenerate-safe)
       miss/expired    -> 410
  -> buildLlmCacheKey(..., { imageHash: imageHandle })
  -> streamChat(cfg, resolvedModel, [
       { role: 'system', content: systemPrompt },              // string, unchanged
       { role: 'user',   content: [ { type: 'text', ... },
                                     { type: 'image_url', ... } ] }   // array, #1154
     ])
```

The capability gate and the staging load are both centralised in
`resolveImagePart` (`routes/llm/_helpers.ts`) so `/llm/generate` and
`/llm/improve` cannot drift on the 422/410 semantics. `getVisionCapability`
never blocks this request path on an LLM round-trip — it returns the stored
verdict and only schedules a background re-probe (see ADR-021's `#1154`
amendment and `06-data-model.md`'s `llm_model_capabilities` entry). Because
the handle is the sha256 of the validated bytes, it doubles as the
`imageHash` cache-key input without a separate hashing step — two different
images with the same prompt produce two distinct cache keys.

The `INFO memory` pre-flight (#1183) exists because the per-user cap alone is a
mitigation, not a bound: it holds the namespace to `users x 5 MB`, which still
fills the shipped `--maxmemory 256mb` if enough people upload inside one TTL
window — and that instance is `noeviction` and shared with BullMQ, so filling it
fails *writes* application-wide. Refusing the upload turns an app-wide enqueue
outage into one degraded feature. The threshold is
`IMAGE_STAGING_MAX_REDIS_PERCENT` (default 80). The check is uncached — one
O(1) command on a path that already streams and hashes megabytes, where a stale
"there is room" would admit every upload inside the cache window on a single
reading.

Note the fail-open branches above are a real gap, not just a fallback: a
deployment whose Redis does not answer `INFO` (renamed or ACL-blocked, common on
hardened and managed instances) never engages the ceiling at all and is back to
the per-user mitigation, with `OOM` on the `SET` arriving only once BullMQ is
already blocked. ADR-021's `#1183` paragraphs carry the reasoning; `.env.example`
states the condition where an operator will meet it.

## Image retrieval leg — configuration and probe — RETIRED (#1115 P1)

`image_embedding` was a use case like `chat` or `embedding`, assigned under
Settings → AI Models, probed with a known 3-colour-band PNG before its row was
written, carrying an MRL truncation width
(`admin_settings.image_embedding_target_dimensions`) and a destructive
re-type-and-re-queue path on a width or endpoint change. **#1618 stage 2
removed all of it** (migration 118): the assignment row is deleted, the value
is dropped from the `llm_usecase_assignments` CHECK, the width and the
`rag_image_leg_enabled` rows are deleted, and `vl-embedding-client.ts`,
`image-embedding-service.ts` and the probe route are gone.

The surviving configuration is ADR-027's `image_analysis` use case — a
*generative* vision model on an ordinary `/chat/completions`, assigned under
the same screen, with the assignment as the egress control (D3) — and it is
documented in `docs/runbooks/image-analysis.md` §2 (assigning and probing) and
§5 (the card and its routes). What fills it is
`docs/architecture/08-flow-sync.md`; what retrieves it is "Derived
image-analysis chunks in retrieval" above; what the model is shown is "Answer
path — retrieved images as model input (#1115 P4)" below. The retirement
itself, including rollback, is `docs/runbooks/image-embedding-retirement.md`.


## Answer path — retrieved images as model input (#1115 P4)

P3 made a picture retrievable and put it on the wire as a `kind: 'image'`
source. P4 puts it in the request, and **this half survives #1618 stage 2**:
the leg that once produced the candidates is gone, so the candidates are the
derived `image_analysis` provenance of the returned `SearchResult`s (ADR-027
D11) and nothing else. `domains/llm/services/retrieved-images.ts` turns them
into `image_url` content parts, and `llm-ask.ts` appends them to the user
turn.

**The service exists because of the P0 guard, not despite it.**
`resolveAttachmentBytes` is the system reader — no page visibility, no space
RBAC, no per-page ACE — and `attachment-store.test.ts` walks `src/routes` and
fails if any file there so much as names it. That guard is the reason the pick
lives behind a service boundary: the read is safe *only* because retrieval has
already applied `ragRetrievalPagesPredicate` (and the EE per-page filter) to the
pages it returned, and the service's whole input is that post-ACL set. Nothing
was added to an allow-list, because there is no allow-list — the mechanism is
a directory walk, and `domains/llm` is outside it by construction. A future
caller that wants these bytes should reach `pickRetrievedImages`, not the
store.

**Four gates, cheapest first.** `rag_answer_max_images > 0` (a cached
`admin_settings` read, default **2**, range 0–8); some returned row carries
image evidence, which since #1618 stage 2 means derived provenance
(ADR-027 D11) and only that; `getVisionCapability(chatProvider, chatModel)
=== true`; and then
the bytes themselves. The ordering is what keeps the standing cost on a
text-only deployment to one cached settings read — the capability table is not
touched until a picture is actually in play.

The vision check reads the **stored** #1154 verdict and never probes. It is
the same helper the user-attached image path uses (`getVisionCapability` is
pure-cache: it returns the stored row and schedules any refresh in the
background), and the tri-state is not collapsed — `false` (probed and refused)
and `null` (never established) both mean text-only here, and only `true`
admits bytes. When the user attached their own image the verdict is already
known `true`, because `resolveImagePart` threw otherwise, so that branch skips
the read entirely. A wrong verdict is corrected with **Re-check** on the chat
row (#1184), not here.

**Selection is round-robin, not best-first.** Every page contributes its best
image before any page contributes a second, ordered within a round by the
carrying row's position in the final result array — best final result order
first (array position; reranking and identifier pins included), never by the
row's `score` (#1716). A flat sort over the flattened candidates would
let one gallery page take both slots at the default cap and hide the second
page entirely — image COUNT beating image BREADTH, which is the head dilution
`MAX_IMAGE_HITS_PER_PAGE` bounds inside a page and #1106's best-chunk-only
rule bounds inside a leg.

**Each candidate passes `validateImage` unforked** — the #1154 gate: format
sniffed from the bytes, `MAX_IMAGE_BYTES` (5 MB), `MAX_IMAGE_DIMENSION`
(4096). A corpus image is not a *more* trusted input than an upload; it is a
less trusted one, since nobody chose to send it. The filename is deliberately
not passed to it: that function's extension check is an intake signal about a
claim an uploader made, and here nobody is claiming anything — P2 admitted the
file to the index on its sniffed format alone, so refusing a badly-named
attachment would drop a picture the index says is fine. Everything refused is
skipped and counted, never fatal.

**`RETRIEVED_IMAGES_BYTE_BUDGET` is a constant, not a knob — and derived.**
A count is something an operator can reason about; a byte ceiling depends on
what the corpus holds and its failure mode is a provider timing out on a
request whose size nobody can see. It is the backpressure bound for a path
that bypasses the LLM queue's sizing by design — the queue counts requests,
not bytes — so a cap of 8 against a 5 MB intake ceiling would admit ~55 MB of
base64 into one prompt. The concurrency in front of it is the **SSE stream
cap** (`llm_max_concurrent_streams_per_user`, hard default 3, raisable to 20),
not `LLM_CONCURRENCY`: the pick runs on the request path, above the queue.

Its value is `base64Length(MAX_IMAGE_BYTES)` (~6.7 MB), not a literal. It
shipped as a flat 6 MiB described as "roughly one `MAX_IMAGE_BYTES` image",
which is 14% short of it — so an image between 4.5 MB and the 5 MB intake
ceiling was indexed, ranked by the leg and shown to the reader as a source
while being categorically unshowable to the model. Hitting the budget **skips
that candidate and keeps going**, never `break`s: candidates come from
different pages at arbitrary sizes, so stopping deleted a small picture that
fits because a larger one outranked it — and on an all-image-only set that
turned an answerable turn into what was then an `image_only_context` refusal
(retired with the leg, #1618 stage 2). The projected
length is computed arithmetically, so a candidate that does not fit costs no
base64 encode.

**Byte-identical pictures are attached once.** P2 indexes images per page, so
one diagram reused across five pages is five candidates whose identical bytes
embed identically and therefore carry the same similarity — which sorts them
adjacent inside a single round. Without the dedupe the model received one
piece of evidence in both default slots, which is the count-beats-breadth
failure the round-robin exists to prevent, reached from inside a round rather
than across them. The digest is over the bytes, not `(source, key)`: the same
picture is regularly stored under two names in two directories.

**Part order is text, then the USER's attachment, then the retrieved ones.**
Ordering is the only signal a chat API gives about which picture the question
is about, and the user chose theirs while the retriever guessed at ours. With
nothing to attach the content stays a bare **string**, byte-for-byte the shape
every request had before P4.

**One system-prompt sentence, and only when a picture was really attached:**
"Some sources are images from the knowledge base; use them as evidence when
they are relevant to the question." A prompt that announces evidence the
request does not carry is worse than sending none. Everything else about D8
follows from that: when any gate fails the answer is text-only and
**unqualified** — no sentence, no caveat, no badge, no announcement — with the
pictures still listed as sources so the reader can see what the model could
not.

**Retrieved images never join `otherGrounding`.** A picture on a page the
confidence gate has just measured as too weak is more of the same weak match,
and counting it would let any page carrying a screenshot walk past the
threshold. The pick step is placed *after* the refusal decision so this cannot
be got wrong by accident — at that point there is nothing to count, and a
refused turn reads no image bytes at all.

**The cache key carries the attached-image identity.** The doc-id component
says which pages ground the answer and nothing about whether the model could
SEE them, so without it a vision-capable model's image-augmented answer and a
text-only model's answer over the same pages share one key for the TTL — as do
the same model's answers either side of an admin moving the cap, or of a
picture being deleted from one of those pages. It is a count plus a hash of
the `(pageId, store, key, sha256)` tuples — the SHA-256 of the bytes actually
sent, so a picture replaced by a different one of the same size is a
different key (it was keyed on the byte length until the answer-cache scope
fix) — and `undefined` when nothing was
attached, which keeps "no pictures" from colliding with a future "0 pictures".
It does **not** preserve pre-P4 keys: `hashLlmInputs` writes a `\x00`
separator per component, so a 15th component moves every digest whether or not
it is empty, and each deployment cold-starts its answer cache once for one
`LLM_CACHE_TTL`. Because
that identity is only known after the pick, `buildRagCacheKey` now runs below
the refusal gate rather than beside `docIds` — a refusing request builds no
key at all, which it never needed.

**The audit gains two optional fields**, `retrievedImageCount` and
`retrievedImageBytes` (raw bytes, not base64), set only when something was
sent and absent — never 0 — otherwise, so the EE consumer can tell "this call
site does not report it" from "it reported none". Counts only: no filename, no
page id, no bytes. `contentToText` already drops image parts, so the token
estimate and the per-message lengths carry no base64 by construction, and a
test pins that.

## Retrieval details

- **Lexical chunk resolution (#1617, ADR-027 D10).** Every lexical and
  exact-identifier hit carries the matching CHUNK, not `substring(body_text,
  1, 500)`; the prefix survives only for a page with no `page_embeddings` row.
  The candidate set is `pages.tsv` ∪ derived `chunk_tsv`, the page rank is the
  greater of the two, and the per-page `LATERAL` orders
  `(chunk_tsv @@ q) DESC, ts_rank(chunk_tsv, q) DESC, chunk_index ASC` — so a
  title-only match yields chunk 0 and the choice is deterministic between two
  identical requests. See "Derived image-analysis chunks in retrieval" above
  for the rank, vote, pin and visibility rules.
- **Query-instruction prefix (#1114).** Qwen3's embedding models are trained
  asymmetrically: a QUERY carries an instruction preamble, a DOCUMENT is
  embedded bare. `query-instruction.ts` applies
  `Instruct: {task}\nQuery:{query}` — **no space after `Query:`**; the epic
  body has one and the model's own template does not.
  There are **two** query-side embedding calls and both apply it: the vector
  leg's `generateEmbedding` in `rag-service.ts` (`/llm/ask`, and
  `/api/search?mode=hybrid` through `hybridSearch`), and
  `routes/knowledge/search.ts`, which embeds the query itself for
  `/api/search?mode=semantic` rather than delegating. The semantic mode is not
  an internal corner — it is one of the three buttons on the Pages search bar —
  and it shipped unprefixed, because the first guard scanned only
  `domains/llm/{services,eval}` and so could not see a caller in `routes/`.
  Everything else that embeds must stay bare: `embedPage` and its shadow
  dual-write, the shadow backfill and its dimension probe, the eval seeder,
  `POST /admin/embedding/probe`'s vector-width probe, and the retrieval-eval
  harness's own width probe in `backend/scripts/run-retrieval-eval.ts`. A
  structural test in `query-instruction.test.ts` walks **`backend/src` and
  `backend/scripts`** — both directories `npm run lint -w backend` covers — and
  fails when a query site stops prefixing, when a query site gains a second
  unprefixed embed, and when a caller appears that is in neither list. It
  asserts on each `generateEmbedding(…)` **call's arguments**, not on whether
  the file mentions the module: the first cut of that check was a whole-file
  `includes`, which the bare `import` line satisfied on its own, so dropping the
  wrapper from the call left the guard green. It also resolves each caller's
  **local binding** instead of assuming it is the exported name — the cut before
  this one matched `import { generateEmbedding }` + `generateEmbedding(` and
  nothing else, so an aliased import (`app.ts` writes `close as closeCacheBus`),
  a namespace import (`core/plugins/auth.ts` writes `import * as jose`) and a
  `scripts/*.mts` dynamic import (how every script reaches `src`, because
  scripts run against `dist`) each passed green, verified by mutation. A wrongly
  prefixed document, or a wrongly bare query, still returns a plausible vector,
  so no behavioural test would go red while retrieval quietly degraded.
  `compare-embedding-variants.mts` is the one query-side embed the walk cannot
  see — it embeds the fixture queries over its own `fetch`, so it never calls
  `generateEmbedding` at all — and it therefore carries its own assertion, read
  by path: it builds its prefix from the exported `RETRIEVAL_TASK` rather than
  from a copy (it used to hardcode Qwen's stock *web search* task, so its
  prefix-on/off delta measured a preamble the app never sends), and refuses to
  run a `prefix: true` arm for a model the shipping matcher would not prefix.
  That first assertion pins the **argument count**, not just the callee:
  `formatQueryForEmbedding(model, query, task)` takes an optional third
  argument, so calling the shipping wrapper and still sending the stock web
  search task is one argument away — and the task string carries no literal
  `Instruct: ` for the no-hardcoded-preamble check to catch. The same
  two-argument rule is asserted for `rag-service.ts` and
  `routes/knowledge/search.ts`, because a per-site task is a divergence in the
  app for the same reason it is one in the harness.
  Two consequences are worth stating. It is keyed off the **resolved** model,
  so it turns on exactly when a swap makes Qwen3 live and off again on a
  rollback, with no second setting to keep in step. And because documents are
  bare under every model, the stored corpus is byte-identical either way —
  **flipping it needs no re-embed.** The matcher demands both `qwen3` and
  `embed` and is deliberately narrow: prefixing a model not trained for it
  corrupts every query vector, while failing to prefix one that was merely
  gives up some accuracy, so unknown models fall to the safe side.
  **It also excludes any id containing `vl` (#1115).** `Qwen3-VL-Embedding`
  satisfies both needles and wants an entirely different format — the
  instruction as a **system message inside a chat template**, terminated by
  `<|im_start|>assistant\n`, not the flat `Instruct:/Query:` string. The two
  conventions are unrelated and share no characters. The VL client that used
  that format went with the `image_embedding` use case (#1618 stage 2), and
  the exclusion stays because it never protected that client: it is for the
  operator who points the *text* `embedding` assignment at a VL id by hand, which the model picker allows because it lists whatever the
  provider serves. It is a bare substring rather than a `-vl-` boundary match,
  because ids arrive in at least four spellings and the asymmetry above applies
  to the exclusion too: over-matching costs a bare query, under-matching
  corrupts every query vector.
- **Vector search** uses pgvector's `<=>` cosine distance against an HNSW
  index on `page_embeddings.embedding`. `ef_search` is set per request for
  a recall/latency trade-off — `SET LOCAL` inside the probe's own transaction,
  never a session-level `SET`, which would leak the value to the next borrower
  of that pooled connection. The floor is RESOLVED before the probe checks its
  client out, though: on a cache miss the reader queries the main pool, and a
  probe that awaits it between `BEGIN` and the `SET LOCAL` is asking a pool for
  a second connection while holding one — under saturation that waits out
  `connectionTimeoutMillis`, soft-fails to the default floor and caches that
  for a TTL, while holding its own client for the whole stall. The value is
  `min(1000, max(floor, 2 × raw row count))`, one definition in
  `domains/llm/services/hnsw-ef-search.ts` shared by all three kNN probes (the
  vector leg, `computePageRelationships` and the duplicate detector; a fourth,
  the image leg, retired with #1618 stage 2). Since **#1285** the floor is `admin_settings.rag_ef_search`
  (default 100, range 1–1000, 60-second cached reader), edited in
  Settings → AI Models → Retrieval beside Fetch width. It sits there as
  CONTEXT for the width, not as a knob to move with it: the `2 ×` headroom
  above means a probe's depth already covers its own raw fetch at every
  reachable width (both legs cap the raw fetch at 500, so `2 × raw` stays
  inside the 1000 ceiling), and the floor therefore binds only the probes
  narrower than half of it — widening the fetch makes this number matter
  *less*. The one plateau that does exist is pgvector's own 1000 ceiling
  against a raw fetch above 500, which is unreachable at today's 200 stage
  limit and independent of this setting. It was `RAG_EF_SEARCH`, read at module
  load, so the deployment's recall floor could not be changed without a restart
  and was invisible on the panel that owns every other retrieval number; that
  variable is now a bootstrap fallback consulted
  only while no row has been read, and reported as deprecated at startup — with the
  panel offering a one-key `Keep <value>` write on exactly the instances where
  the variable is still what produced the number (`ragEfSearchFromEnv` on the
  settings payload), since Save sends only the values an admin changed and
  would otherwise have no row to write. A row read that FAILS never falls
  through to the variable OVER A VALUE ALREADY RESOLVED: an unreadable row is
  not an absent one, and the fall-through would reinstate a retired value for a
  full cache TTL. What it does instead (**#1512**) is hold the last
  `{value, source}` the reader resolved — or, when the admin PUT has just
  cleared that cache, the row that PUT wrote, which `noteRagEfSearchRowSaved`
  hands over for exactly this window, and which is held for a read that
  SUCCEEDED on the pre-INSERT snapshot as much as for one that failed (nothing
  deletes the row, so an absent-row read there is a raced snapshot) — and only a
  cold resolve holding neither
  reaches the bootstrap. Both memories are per-process, so "cold" also covers a
  pod that restarts with the variable still set and any pod that did not serve
  the write: a failed first read there reaches the bootstrap, and re-holds it
  each TTL until one of that pod's reads succeeds. Falling to the constant 100 there dropped every
  probe on that pod from the operator's configured floor for a full TTL and,
  because `ragEfSearchFromEnv` is derived from `source === 'env'`, took the
  panel's note and its `Keep` remedy with it while the value was wrong. Raising
  the floor is not measured to buy recall, and its measured cost is scan time
  only — 0.39 ms per probe at 100 against 1.74 ms at 1000; index footprint is a
  build-time property and does not move with this setting. See the `ef_search`
  sizing item in ADR-025's neighbourhood (`docs/runbooks/shadow-reembed.md`).
- **Keyword search** uses the PostgreSQL text-search configuration stored in
  `admin_settings.fts_language` (default `simple`; set `german`, `english`,
  etc. for language-aware stemming), edited in
  Settings → AI Models → Retrieval. There is no environment variable: the
  `FTS_LANGUAGE` fallback was retired in #1114 because migration 049 seeds
  that row on every instance before the first request, so it could never be
  reached — a deployment that "set the language" in its environment was in
  fact still indexing with `simple`, which is the worst possible failure for
  a non-English corpus because it is silent and looks like a working search.
  A set `FTS_LANGUAGE` is now reported as ignored at startup. **Choosing the
  matching language is correctness, not a recall upgrade:** on the #1102
  fixture's 275-page corpus of technical German **translated from English OSS
  documentation**, `german` against `simple`
  measured within noise on both embedding models — R@10 bit-identical
  query-for-query, one nominally significant cell that dies under multiplicity
  correction (#1114, 2026-08-16; tables in
  `docs/runbooks/retrieval-eval.md`). That provenance is part of the result: a
  translation holds less of the compounding and inflection a German stemmer
  folds than natively-authored pages, so the measurement bounds the *upside you
  may assume* rather than proving the stemmer inert. Either way the panel's
  copy names the rebuild cost and stops short of promising ranking. Saving the
  setting rebuilds every page's `tsv` in the same request, and the row and the
  rebuild are **one transaction** (with `SET LOCAL statement_timeout = 0` and
  `SET LOCAL lock_timeout = '30s'` — both, as `shadow-migration-service.ts`
  does for its own corpus-wide statements: lifting the statement timeout
  removes this statement's only cancellation, and `UPDATE pages` carries no
  WHERE, so without the second one a page row held by an in-flight save would
  make the save wait forever on a pooled connection while blocking every page
  write behind it. `lock_timeout` bounds **every** lock this statement waits
  on, not only the first: the guarantee is that *no single lock wait exceeds
  30s*, so the rebuild's own work stays unbounded and may run arbitrarily long
  while making progress, but it can never block indefinitely on any one lock.
  A lock wait that expires rolls back into the ordinary, retryable 503 below):
  two
  autocommitted statements would let a failed rebuild leave the row saying
  `german` while every `tsv` was still built as `simple` — the same silent
  wrong-index failure the env var caused, reached from the panel instead. It
  covers **every** page, trash included: the maintenance trigger fires on
  `title`, `body_text` or `tsv`, but restore clears `deleted_at` alone, so a
  skipped row would come back out of the trash indexed in the previous
  language with nothing left to rebuild it. It is also the **last** write the
  PUT handler makes — after the other knobs, the queue setters, the rate limits
  and `UPDATE pages SET embedding_dirty` — because it is the only one there
  that can throw, and a persisted chunk size without a dirtied corpus is the
  same mixed-index state from the embedding side. The refusal is a **503**
  carrying the operator-facing message (`app.ts` flattens the body message of
  every 500), and the audit row records what actually landed. The rollback
  guarantee is database-side only: the statement is unbounded while nginx caps
  `/api/` at `proxy_read_timeout 300` and closing that connection cancels
  nothing, so a rebuild past five minutes reports a 504 to the browser and
  commits anyway — which is why the panel re-reads `['admin-settings']` on
  error as well as on success. The allow-list
  (`FTS_LANGUAGES` in `packages/contracts`) is shared by the select, the
  route and `getFtsLanguage`, and stays closed because search SQL
  interpolates the name.

  **Page derivation (#2183, migration 169).** Both the candidate scan and
  the page trigger check the stored text against the migration's snapshot
  of `FTS_LANGUAGES` before casting to `regconfig` (exact `C` collation).
  As in `getFtsLanguage`, missing, null and unsupported values resolve to
  `simple`, even PostgreSQL aliases. This does not rewrite the setting or
  change chunk maintenance. `page_search_vector` builds
  the ordinary vector first over coalesced title, space and coalesced
  `body_text`. Only documents containing `<` and at most 2 MiB including
  that space get a second parse (`ts_parse` eagerly tokenizes). For the
  default parser only, stream token 13 via a target-list SRF without an
  ordered sort, neutralize angle brackets and the closing slash as in the
  headline projection, and split at whitespace into batches of at most
  32,768 characters. Strip positions **before** unioning the same-language
  vectors; a single positional aggregate can overflow even when the set
  fits. No safe split, program limit, insufficient resources or permission
  denial during optional work (including the size and `<` checks) → base
  alone, never partial tags. This includes `54000` from concatenation,
  `53400` and `42501`. If the helper call itself raises `42501` (including
  denied `EXECUTE` before entry), the trigger computes migration 049's
  exact base expression as the invoker. Mandatory base errors still
  propagate, including `make_tsvector` size failures used by repair D9.

  Migration 169 holds `EXCLUSIVE` on `pages` from before the candidate
  scan through commit. This permits ordinary reads but excludes locking
  reads: a writer cannot lock a row first and then wait on the migration's
  table lock while the migration waits for that row. Only the migration
  scan skips base `54000`. `BEFORE INSERT OR UPDATE OF title, body_text, tsv` derives
  the entire vector even for an older backend's direct assignment; current
  language saves use `SET tsv = tsv`. This does not serialize concurrent
  content writes against language changes: see the
  [quiet-window rebuild](../ADMIN-GUIDE.md#keyword-index-language-fts_language).

  The parser is **chosen per query** (#1110,
  `core/utils/lexical-query.ts`) — normally `websearch_to_tsquery`, so users
  get `"quoted phrases"` as real phrase matches and `-term` as a genuine
  exclusion — the latter was previously **inverted**, because
  `plainto_tsquery` parsed a leading `-` as an ordinary term and so
  *required* the word the user asked to exclude.

  The parser is CHOSEN per query (`core/utils/lexical-query.ts`), because
  `websearch_to_tsquery` is structurally more fragile than the one it
  replaces and both failures are errors rather than empty results — so they
  500 the request. It nests NOTs (~32 hyphens raise `XX000 tsquery stack too
  small`) and it RIGHT-NESTS punctuation-joined tokens, so `1,2,3,…` at
  ~14,600 terms raises `54001 stack depth limit exceeded` with no hyphens
  involved at all; `plainto_tsquery` flattens the same input and survives
  roughly three times longer.

  A query over 4,000 characters or carrying more than 8 hyphens is parsed
  with `plainto_tsquery` instead. That bound is provable rather than
  guessed — a tsquery cannot hold more nodes than the input has characters —
  which matters because three earlier guards tried to rewrite the string and
  each was disproved by execution: whitespace-anchored stripping missed the
  operand positions Postgres also honours; per-run parity bounded one run but
  not the count; and a hyphen cap bounded neither the phrase nesting nor its
  own escape hatch. That last one was the instructive failure — replacing
  hyphens with spaces destroys the identifiers this product is full of, since
  `to_tsvector` holds `CVE-2024-1234` as the lexemes `'-2024'` and `'-1234'`
  and a query rewritten to `2024 1234` can never match them. Switching parser
  keeps the hyphens, so the fallback genuinely is the pre-#1110 behaviour
  rather than something worse wearing its name. The cost is that one
  pathological query loses phrases and exclusions, which is the right trade
  against a 500.

  **Accepted cost, decided on #1110 (option "yes, everywhere"):** because
  `-term` is now a real exclusion, shell commands inside questions misfire.
  `docker run -it ubuntu bash` compiles to `& !'it'`, and under the default
  `simple` configuration `it` is not a stop word, so the query demands pages
  *without* the word "it". The same applies to `curl -X POST`, `grep -r` and
  prose ranges (`errors between 500 - 599` → `& !'599'`). This was measured
  and accepted rather than discovered; the mitigation is user-facing
  documentation, not code, and a test pins the behaviour so any future change
  is deliberate.

  **Accepted semantic change:** the same parser reads a bare `or` as the OR
  operator, so a natural-language question splits into a disjunction rather
  than the all-AND conjunction `plainto_tsquery` produced — looser, and this
  leg receives chat questions rather than search-box syntax. Measured, not
  assumed: 7 of the 152 eval-fixture queries carry a bare `or`; across both
  axes one improved (rank 8 → 7) and none regressed. `and` is also an
  operator but matches the previous implicit conjunction, so it is a no-op.
  Revisit if a corpus shows the disjunction pulling in loose matches.

  The same parser is used by `/api/search` (all modes). `GET /api/pages`'s
  filter box deliberately still uses `plainto_tsquery`: its zero-result ILIKE
  fallback re-searches the **raw** string, so an exclusion that legitimately
  matches nothing would silently become a substring search for `-term` and
  report `fuzzyMatch: true`. Switching it needs that interaction handled, not
  just the call site swapped.
- **Hybrid merge** deduplicates by `page_id`, keeps the best chunk per
  page, and re-ranks using a weighted blend.
- **Scope** — results are filtered to pages the requesting user can see
  (own pages + spaces they have RBAC access to).
- **Search provenance.** Every `/api/search` item carries the canonical
  `pages.source`, including FTS, fuzzy, and degraded results. Keyword SQL
  selects it directly; semantic/hybrid responses resolve returned page IDs in
  one batched lookup rather than trusting embedding metadata. Rows whose page
  no longer exists are omitted. The Library uses this field for both badges
  and source-sensitive bulk-action IDs, never inferring origin from a space
  key or a historical Confluence ID.
- **Space filter (#1351).** `/api/search`'s `spaceKey` param now narrows
  `mode=semantic` and `mode=hybrid` too, not just `mode=keyword` — before
  this, `vectorSearch`/`hybridSearch` built their result set from the query
  embedding and the RBAC-accessible space set alone, silently ignoring a
  user's Space selection and answering from their whole accessible corpus.
  `vectorSearch(userId, embedding, limit, opts)` and
  `keywordSearch(userId, question, limit, opts)` both take an optional
  `opts.spaceKey`, threaded into `HybridSearchOptions.spaceKey` and applied
  as an `AND cp.space_key = $n` predicate alongside — never instead of —
  `ragRetrievalPagesPredicate`, so it can only narrow the ACL-visible set, never
  widen it. Local pages can belong to named spaces and follow the same
  `cp.space_key = $n` filter; unassigned pages are excluded by a selected
  space. Optional and `undefined` by default: `/llm/ask`, deep search
  (`multi-query-search.ts`) and the eval/benchmark harness don't pass it and
  are unaffected — `/api/search`'s semantic and hybrid branches are the only
  callers today.

## Streaming contract

The SSE frames use JSON events:

```
data: { "content": "partial token" }
data: { "content": "more tokens" }
data: { "done": true, "conversationId": "…", "sources": [ … ] }
```

On abort (client disconnect) the backend aborts the upstream LLM request.
The signal is the response's `close` (`reply.raw`), never `request.raw`: a
POST's request has already closed when the handler runs (#1719). A
disconnected ask persists, caches and titles nothing and is audited
`error` / `Client disconnected`; see
`backend/src/routes/llm/ask-disconnect.integration.test.ts`.

### Source objects (#1125)

Every entry in `sources` carries **both** identities, and the frontend picks
the target from them — `ask`, `generate`, `improve` and `summarize` all emit
the same shape:

| Field | Knowledge-base hit | Web / external-docs hit |
|-------|--------------------|-------------------------|
| `pageId` | integer `pages.id` | `0` |
| `confluenceId` | Confluence id, **`null` for locally-created pages** | the URL (legacy field, predates `url`) |
| `spaceKey` | space key, **`null` for locally-created pages** | the `Web` / `External` display label |
| `url` | absent | absolute http(s) URL |

An **image source** (`kind: 'image'`, ADR-025 D8 / ADR-027 D12) is appended
after the page and web entries, one per distinct `(pageId, attachmentSource,
attachmentKey)` among the answer's top-K derived rows, best final result
order first (array position; reranking and identifier pins included) and
capped at `MAX_IMAGE_SOURCES` (4); a picture two rows carry is cited once,
from the earlier row (#1716). It carries `attachmentUrl` (from
`buildPageImageUrl`, so `SourceThumbnail`, the `ATTACHMENT_URL_PATTERN` guard
and the attachment sweep's persisted-URL walk keep working), `similarity:
null` — there is no cross-modal score to fabricate, and the page's own cosine
is already on the page entry beside it — and since #1617 four provenance
fields: `attachmentStore` (`'confluence' | 'local'`), `attachmentKey`,
`contentHash`, `analysisVersion`. `SourceSchema` and `toPersistedSources` copy
the four TOGETHER with `kind`/`attachmentUrl` and never singly, and a
pre-#1617 image source carrying none of them still parses. Replay re-applies
page visibility, so a revoked page's entry is annotated `unavailable`
regardless of its hash: a shared `contentHash` is provenance, never an
authorization shortcut.

**The legacy arm is GONE (#1618 stage 2).** #1617 kept a whole-set fallback
to ADR-025's `imageHits` for the one state that needed it — an instance with
`image_embedding` assigned and nothing analyzed yet — and #1618 deleted it
with the leg, the flag and the rule, exactly as #1617 said it would. Derived
provenance is now the only source of an image citation and of an answer-time
picture; a set with no derived provenance cites no image and attaches none,
and answers from its text rather than refusing.

`frontend/src/features/ai/source-target.ts` is the single resolver: a `url`
(or a URL found in `confluenceId`) opens in a new tab, otherwise navigation
goes to `/pages/<pageId>`, otherwise the source renders as a **non-link**.
**Never discriminate on `spaceKey === 'Web'`** — that is a display label and a
real Confluence space could be keyed `Web`. Citing by `confluenceId` was
#1125: web sources became `/pages/https://…` (multi-segment, so NotFoundPage)
and standalone pages became `/pages/null`.

**`confluenceId` is never a navigation target, and there is no fallback to
it.** `GET /pages/:id` resolves a `/^\d+$/` id against the integer PK
(`pages-crud.ts`), and Confluence content ids *are* numeric — so
`/pages/<confluenceId>` does not 404, it silently opens whichever unrelated
page holds that PK, which is worse than the not-found this issue fixed.
Nothing needs the fallback: `/llm/ask` has always emitted `pageId` on
knowledge-base hits, and the other three routes emit only web sources (which
carry the URL). Persisted sources (#1361) carry the same `pageId`, so the
back-catalogue has no `pageId`-less KB source either — the rule stands on that
ground now that sources are stored.

For the same reason the RAG cache key's doc-id list uses `confluenceId`
falling back to `page:<pageId>` — a set of NULL ids collapses to
indistinguishable empty strings, and two different sets of standalone pages
would otherwise share one key.

## Conversation persistence (#1361)

`llm_conversations` is the row behind `/ai/c/:id`. What `POST /llm/ask` writes,
in order:

- **Stale id → 404, early.** A `conversationId` that is not the caller's answers
  404 before retrieval and before any SSE header (foreign ids get the same
  answer). The client drops the id; its next ask starts a fresh row.
- **Continuation guard (#282), right after the 404.** The row is read with
  `ai_provenance_complete` and `ai_provenance_version`; every stored assistant
  turn's `aiProvenance` must re-prove against the provider answering now (same
  `providerId` + `configRevision` + locality, every page still at its recorded
  `ai_policy_revision` and admitted for that locality). Failure is 409
  `ai_history_not_replayable`; a database failure is 503 `ai_policy_unavailable`.
  Pre-#282 rows (`ai_provenance_complete = FALSE`) are honestly not replayable.
- **Provenance per assistant turn (#282).** Each appended assistant message
  carries `aiProvenance { version, providerId, configRevision, locality,
  pages[] }`; the INSERT/UPDATE also sets `ai_provenance_complete = TRUE`,
  `ai_provenance_version`, `provider_config_revision`, `provider_locality`
  (migration 135's CHECK requires all three when complete). The replay
  selector strips it before anything reaches the model or the wire.
- **`page_ref` at INSERT.** The page a page-bound conversation started from,
  resolved through `resolvePageRef` (internal id first, `confluence_id`
  second, int4-safe) and authorised with `userCanAccessPage` — the SAME
  resolution the open-article admission (rule 12) ran before retrieval, so
  since #282 an unresolved or unauthorised page is a 409 and never stores
  `NULL`; an `independent` question stores `NULL`. The list joins `pages` (`deleted_at IS NULL`) for
  `pageTitle`; a trashed page yields no chip. Retrieval never falls back to
  `page_ref` — origin, not live scope.
- **Atomic append.** `UPDATE … SET messages = messages || $3::jsonb … RETURNING id`
  with the new `(user, assistant)` pair only. Concurrent tabs interleave at pair
  granularity. Zero rows (deleted mid-answer) → the final frame carries
  `conversationId: null` and the exchange is not resurrected.
- **Sources per turn** — see *Score semantics* above.
- **Initial title** — the first question, whitespace-collapsed, cut on a word
  boundary at ≤ 80 chars with an ellipsis (`initialTitleFromQuestion`);
  `title_source = 'question'`. `PATCH /llm/conversations/:id { title }` sets
  `'user'` and does not bump `updated_at` (it would re-bucket the row).
- **Auto-title after the terminal frame.** A newly inserted conversation starts
  one fire-and-forget completion through the existing `chat` assignment after
  its streamed, cached, or refused response has completed. The question and
  non-refused answer are bounded and passed through `sanitizeLlmInput`; refused
  answers title from the question alone. Since #282 the answer is also
  RE-ADMITTED first: the turn's provenance pages must still be admitted for the
  effective locality of the provider resolved at titling time (and that
  provider must decode), else the initial question-derived title stays without
  a completion. Authority is checked after the queue wait and after inference;
  title persistence shares the final proof's held client and locks.
  `normalizeGeneratedTitle` reduces the
  reply to one unquoted, unformatted line of at most 80 characters. The update
  is a compare-and-set on `title_source = 'question'`, so a concurrent manual
  rename (`'user'`) wins. Provider, timeout, parse, and database failures leave
  the question-derived fallback in place and never fail or delay the answer.
- **Replay budget (decision 10).** `selectReplayableHistory` replays the newest
  whole exchanges within `HISTORY_REPLAY_TOKEN_BUDGET` (4,000 tokens by
  `estimateTokens`, a constant — not an env var). Pairing is by role: an
  assistant turn and the user turn before it; a user turn with no assistant after
  it (what a refused exchange leaves behind) is dropped and never counted. The
  stream-path final frame carries `historyTruncated: true` when an exchange was
  dropped, and `GET /llm/conversations/:id` returns the same verdict on reopen.

The read side: `GET /llm/conversations?limit&cursor` is keyset-paged on
`(updated_at DESC, id DESC)` (`llm_conversations_user_updated_idx`), returns
`{ items, nextCursor }` with ISO timestamps, `titleSource`, `pageId`, `pageTitle`;
`GET :id` returns the summary plus `messages` and `historyTruncated`; `DELETE`
stays idempotent. All history routes are `fastify.authenticate` only — reading or
deleting your own history is not model consumption, and a user stripped of
`llm:query` cannot append. Contracts: `ConversationSummarySchema`,
`ConversationDetailSchema`, `ConversationListQuerySchema`,
`ConversationListResponseSchema`, `UpdateConversationSchema`, `SourceSchema`,
`StoredChatMessageSchema` in `@compendiq/contracts`. Design of record:
`docs/superpowers/specs/2026-08-17-ai-conversation-history-design.md`.

## Cache + stampede protection

- **Key** = `hash(userId, model, normalizedQuestion, contextFingerprint)`.
  Since #282 the fingerprint also carries `prev:<chat provider configRevision>`,
  `loc:<chat provider locality>` and `pol:<pageId@ai_policy_revision,…>`
  (`policyRevisionsCacheComponent`), so an endpoint edit, a locality change
  or one grounding page's policy change is a different key.
- Cache hit → answer returned from Redis **after** `provenancePagesStillAdmitted`
  confirms every grounding page still exists at its recorded revision and is
  admitted for the current locality (#282), with complete recorded provenance
  and current ACL. Failed proof refuses rather than regenerating the stale
  prompt; unreadable authority is a retryable 503.
- Cache miss → Redis stores a unique token with `SET NX EX`; concurrent
  identical requests wait for the first writer and then read the fresh entry,
  avoiding duplicate LLM calls.
- Release is one atomic Lua compare-and-delete. An expired holder's stale token
  cannot delete a successor's live lease, including overlapping requests in the
  same backend process.
- Redis acquisition errors deliberately fall back to generation. A cache-wait
  timeout also deliberately generates without lock ownership and therefore
  never releases the holder's lease.
- TTL: `LLM_CACHE_TTL` (default `3600`s).

## Related routes

All of these go through the same provider resolver and sanitization layer:

| Route | Purpose |
|-------|---------|
| `POST /api/llm/ask` | RAG Q&A (this diagram) |
| `POST /api/llm/improve` | Improve an existing article; optional `referenceText` carries an attached document (#1131), optional `imageHandle` carries a staged image (#1154, see below) |
| `POST /api/llm/generate` | Generate a new article; optional `documentText` carries an attached document (`pdfText` until #1132), optional `imageHandle` carries a staged image (#1154, see below) |
| `POST /api/llm/summarize` | Summarize a page |
| `POST /api/llm/generate-diagram` | Generate a Mermaid diagram from prose |
| `POST /api/llm/extract-document` | Uploaded document → text extraction, sanitized (pdf · docx · odt · rtf · md · txt — see `11-content-pipeline.md`). The only path — the `POST /api/llm/extract-pdf` alias was retired with the #1131 UI PR |
| `POST /api/llm/prepare-image` | Stages an uploaded image (png/jpeg/webp/gif; SVG refused) in Redis for `generate`/`improve` to consume (#1154, see below) |

## Key files

- `backend/src/routes/llm/llm-ask.ts` (`askRequestIdentity` — the #282 identity contract; open-article admission before retrieval)
- `backend/src/routes/llm/ask-identity-contract.db.test.ts`, `ask-page-input.db.test.ts` (#282 — real-route pins for rule 12)
- `backend/src/routes/llm/llm-inline-completion.ts` (#282 — a decided denial is 204, undecidable authority 503)
- `backend/src/core/db/migrations/150_direct_output_provenance.sql` (#282 — durable provenance on `llm_improvements`; `improve-durable-output.db.test.ts`)
- `backend/src/routes/llm/llm-improve.ts` (#282 — `POST /llm/improvements/:id/readmit`, a stored improvement re-admitted by reference; `improve-readmit.db.test.ts`)
- `backend/src/domains/llm/services/rag-service.ts`
- `backend/src/domains/llm/services/ai-policy-retrieval.ts` (#282 — the retrieval-time policy predicates, `readPagePolicies`, `provenancePagesStillAdmitted`)
- `backend/src/domains/llm/services/ai-policy-admission.ts` (#282 — `loadProviderMetadata`, the one effective-locality decoder; `admitPageForUsecase`)
- `backend/src/domains/llm/services/conversation-title.ts` (#1361 auto-title; #282 re-admission before the answer ships)
- `packages/contracts/src/schemas/ai-policy.ts` (`AI_POLICY_REFUSAL_CODES`, `ConversationTurnAiProvenanceSchema`)
- `backend/src/domains/llm/services/multi-query-search.ts` (#1112 deep search — expansion, the three-leg merge, and the skip rules)
- `backend/src/domains/llm/services/embedding-service.ts`
- `backend/src/domains/llm/services/llm-provider-resolver.ts` (per-use-case provider + model resolver)
- `backend/src/domains/llm/services/openai-compatible-client.ts` (unified client — `chat` / `streamChat` / `generateEmbedding` with queue + per-provider circuit breakers)
- `backend/src/domains/llm/services/llm-cache.ts`
- `backend/src/core/utils/sanitize-llm-input.ts`
- `backend/src/domains/confluence/services/subpage-context.ts`
- `backend/src/domains/llm/services/retrieved-images.ts` (#1115 P4 — pick, load and validate the images the chat model is shown; the sanctioned caller of the system attachment reader)
