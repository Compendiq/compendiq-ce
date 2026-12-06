# Architecture Documentation

This folder contains the living architecture diagrams for Compendiq CE.
All diagrams are written in [Mermaid](https://mermaid.js.org/) so they render
natively on GitHub and diff cleanly in PRs. Do not add binary diagram exports
(PNG/SVG) — keep the source of truth in Markdown.

## Index

| # | Diagram | File | View |
|---|---------|------|------|
| 1 | System Context (C4 L1) | [`01-system-context.md`](./01-system-context.md) | Users + external systems talking to Compendiq |
| 2 | Container Diagram (C4 L2) | [`02-container.md`](./02-container.md) | Deployable units (frontend, backend, Postgres, Redis, mcp-docs, searxng) |
| 3 | Backend Domains (C4 L3) | [`03-backend-domains.md`](./03-backend-domains.md) | Components, boundaries, immutable-baseline admission, distributed collab ownership and retained evidence |
| 4 | Frontend Structure | [`04-frontend-structure.md`](./04-frontend-structure.md) | Feature folders, providers, enterprise gating, snapshot-bound Save and draft recovery |
| 5 | Docker Deployment | [`05-deployment.md`](./05-deployment.md) | Compose services, networks, ports, volumes |
| 6 | Data Model (ERD) | [`06-data-model.md`](./06-data-model.md) | Core tables, versioned writer readiness, lifecycle admissions, recovery and immutable evidence |
| 7 | Auth & Login Flow | [`07-flow-auth.md`](./07-flow-auth.md) | Local JWT flow + OIDC (EE) |
| 8 | Confluence Sync Flow | [`08-flow-sync.md`](./08-flow-sync.md) | Mode-gated ordinary sync, source-aware persistence and downstream embedding |
| 9 | RAG Chat Flow | [`09-flow-rag-chat.md`](./09-flow-rag-chat.md) | Ask pipeline: retrieve → prompt → stream |
| 10 | Enterprise License Flow | [`10-flow-enterprise-license.md`](./10-flow-enterprise-license.md) | Open-core plugin loading + license persistence |
| 11 | Content Format Pipeline | [`11-content-pipeline.md`](./11-content-pipeline.md) | Confluence XHTML ↔ HTML ↔ Markdown ↔ Editor |
| 12 | Real-time Collaboration | [`12-realtime-collaboration.md`](./12-realtime-collaboration.md) | Yjs gateway, durable room owners, correlated cross-process snapshots and BYTEA persistence |

| 13 | Article AI Policy Audit | [`13-flow-ai-policy-audit.md`](./13-flow-ai-policy-audit.md) | Transactional cascade evidence, best-effort decision observers and report limitations |

| 14 | Typed Governance Evidence Schema | [`14-ai-governance-evidence-schema.md`](./14-ai-governance-evidence-schema.md) | Canonical event envelopes, complete JSON article associations and legacy coverage |

## Runbooks

Operational procedures live in [`../runbooks/`](../runbooks/) and are the place
a diagram points when "what do I DO about it" is the question.

| Runbook | Covers |
|---|---|
| [`immutable-page-baselines.md`](../runbooks/immutable-page-baselines.md) | Canonical activation/readiness, standalone eligibility, retained-storage capacity, runtime fencing, distributed collab admission, intent reconciliation and evidence-recovery operations |
| [`image-analysis.md`](../runbooks/image-analysis.md) | Operating the `image_analysis` use case (ADR-027): what the model has to be, assigning and probing it, intake, the worker, the operator card, what the chat model is shown, and what changing the model costs |
| [`retrieval-eval.md`](../runbooks/retrieval-eval.md) | The #1102 retrieval harness: corpora, fixtures, the FTS-language axis, the `--images` arm axis, the ADR-027 arm protocol, and how to read a verdict |
| [`shadow-reembed.md`](../runbooks/shadow-reembed.md) | Zero-downtime TEXT embedding model change — lifecycle, go/no-go, revert (#1116) |
| [`image-embedding-retirement.md`](../runbooks/image-embedding-retirement.md) | The legacy `image_embedding` space's retirement (#1618 stage 2, migration 118 — APPLIED): the destructive boundary, the `pg_dump` set, the restore procedure and its two-arm exercise record |

## Maintenance

**These diagrams are part of the source of truth. When you change the
architecture in code, you must update the affected diagrams in the same PR.**

Quick reference for what to update when:

| You changed… | Update |
|--------------|--------|
| `docker/docker-compose*.yml`, Dockerfiles, service ports/volumes | `02-container.md`, `05-deployment.md` |
| A new external integration (LLM provider, identity provider, etc.) | `01-system-context.md` |
| A new backend domain, service in `backend/src/domains/*`, or route group | `03-backend-domains.md` |
| `backend/eslint.config.js` `boundaries` rules | `03-backend-domains.md` |
| A new top-level `frontend/src/features/*` folder or provider | `04-frontend-structure.md` |
| A new **route** inside an existing `frontend/src/features/*` folder, or a provider's data model changing | `04-frontend-structure.md` |
| A migration that adds/drops/renames a core table or FK | `06-data-model.md` |
| Auth routes, JWT/refresh logic, or OIDC wiring | `07-flow-auth.md` |
| `core/services/confluence-integration.ts`, `sync-service.ts`, sync scheduler, attachment handler, or source-aware sync ownership, provider version observations, or inbound replacement revisions | `06-data-model.md`, `08-flow-sync.md` |
| `core/services/attachment-store.ts` (the shared attachment reader) or which store/ACL a caller reaches it through | `03-backend-domains.md` |
| `rag-service.ts`, `multi-query-search.ts`, `llm-ask.ts`, `routes/knowledge/search.ts`, prompt-building, caching | `09-flow-rag-chat.md` |
| `image-analysis-dirty.ts`, the `image_analysis_dirty` writers, or `routes/llm/llm-image-analysis.ts` | `03-backend-domains.md`, `06-data-model.md`, `08-flow-sync.md` |
| The `kind: 'image'` source shape, or derived image provenance in `rag-service.ts` (the third RRF leg it replaced is retired — #1618 stage 2) | `03-backend-domains.md`, `04-frontend-structure.md`, `09-flow-rag-chat.md` |
| `retrieved-images.ts`, the vision gate on the answer path, or `rag_answer_max_images` | `03-backend-domains.md`, `04-frontend-structure.md`, `09-flow-rag-chat.md` |
| The image-axis eval (`domains/llm/eval/images-*.ts`, `seed-images.ts`, `runner-images.ts`, `corpus-de-images/`) or the ADR-027 arm axis (`eval/arms.ts`, `answers.ts`, `judgments.ts`, `scripts/run-arm-answers.ts`, `scripts/judge-arms.ts`, `eval/artifacts/1611/`) | `03-backend-domains.md` + `docs/runbooks/retrieval-eval.md` |
| The ADR-027 candidate — shipped by #1616: migration 116 (`pages.image_analysis_dirty/_revision`, `page_embeddings.chunk_tsv`), `domains/llm/services/image-analysis-{provider,validity,reconcile,worker,serialize,compose,readiness}.ts`, `image-intake.ts`, derived `page_embeddings` rows, the `image-analysis` queue; shipped by #1615/#1617: `page_image_analyses`, the `image_analysis` assignment/capability routes, lexical chunk resolution | `03-backend-domains.md`, `06-data-model.md`, `08-flow-sync.md`, `09-flow-rag-chat.md`, `11-content-pipeline.md`, `docs/runbooks/image-analysis.md` §4 + ADR-027 |
| `routes/llm/llm-image-analysis.ts` (the image-analysis status and the three operator actions) or `features/settings/panels/ImageAnalysisProgressCard.tsx` | `03-backend-domains.md`, `04-frontend-structure.md`, `docs/runbooks/image-analysis.md` §5 |
| The legacy image space's retirement — migration `118_retire_image_embedding_space.sql` (applied), the dump set, or the restore procedure | `docs/runbooks/image-embedding-retirement.md` + ADR-027 "Retirement plan" |
| `core/db/vector-column-tier.ts` (the pgvector index tiers) or `core/db/with-lock-retry.ts` | `03-backend-domains.md`, `06-data-model.md` |
| Page version namespace migration `157`, `version-snapshot.ts`, `version-tracker.ts`, Confluence history import or source-qualified Version History and restore | `04-frontend-structure.md`, `06-data-model.md`, `08-flow-sync.md`, `docs/runbooks/immutable-page-baselines.md` |
| Restore carrier recovery (#2146) — migration `167` (`page_versions.source_storage_sha256`, `page_restore_recovery_inputs`), `readStorageEvidence` / `destinationId` in `confluence-client.ts`, `tryAcquireToken`, `reconcileRestoreCarriers`, `requireExplainedTarget`, the `pinned-inputs` / `restore-carriers` derivation names or the restore `carrierWarning` | `06-data-model.md`, `08-flow-sync.md`, `11-content-pipeline.md`, `docs/claude/content-pipeline.md` |
| Immutable-baseline migrations `120`, `121`, `122`, `124`, `125`, `127`, `128`; version namespace and counter migrations `157`, `158`; `core/services/page-write-admission.ts`; `page-baseline-{manifest,service,outbox,governance}.ts`; `confluence-integration.ts`; `collab-{room-service,persistence,schema}.ts`; `page-subtree.ts`; `routes/knowledge/pages-collab.ts`; `domains/confluence/services/{collab-commit-intent-reconciler,page-put-intent-reconciler,ordinary-page-write-reconciler}.ts` (publication using the provider counter); baseline/recovery routes; or retained `page-baselines/` bytes | `03-backend-domains.md`, `06-data-model.md`, `08-flow-sync.md`, `12-realtime-collaboration.md`, `docs/runbooks/immutable-page-baselines.md` |
| Article AI policy in the workers (SPEC-WORK-001) — `domains/llm/services/ai-policy-admission.ts` (`admitPageForProvider`, `RECHECKABLE_BLOCK_SQL`), `core/services/ai-policy-service.ts` (`purgeDerivedAiState`, `requeueDerivedAiState`), the `policy_blocked` status / `ai_policy_block_reason` in `embedding-service.ts`, `summary-worker.ts`, `quality-worker.ts`, `image-analysis-worker.ts`, `shadow-migration-service.ts`, or the ingestion policy in `sync-service.ts` / `notion-import-service.ts` | `03-backend-domains.md` ("Article AI policy in workers"), `08-flow-sync.md`, `docs/runbooks/image-analysis.md` §9, `docs/runbooks/shadow-reembed.md` |
| Article AI policy activation (#1881) — migration `151`, `core/services/ai-policy-activation.ts`, `ai-policy-runtime-guard.ts`, `core/plugins/legacy-client-guard.ts`, `routes/foundation/ai-policy-activation.ts`, `isAiPolicyEnforcementAvailable()`, the `X-Compendiq-Client-Protocol` marker, or the admin label rename/delete | `article-ai-policy-activation.md`, `03-backend-domains.md`, `06-data-model.md`, `docs/runbooks/immutable-page-baselines.md` ("Runtime retirement and fencing") |
| Enterprise loader, license route, license persistence | `10-flow-enterprise-license.md` |
| `content-converter.ts`, `document-extractor.ts`, `pages-import.ts`, `notion-block-converter.ts`, `notion-import-service.ts`, XHTML/HTML/Markdown/Notion conversion, uploaded-file extraction, import size limits | `11-content-pipeline.md` |
| `image-references.ts` (the `<img src>` enumerator or `buildPageImageUrl`), or anything that changes how an attachment URL is spelled into `body_html` | `11-content-pipeline.md`, `03-backend-domains.md`, `06-data-model.md` |
| Collab gateway and enforcement (`pages-collab.ts`, `collab-room-service.ts`, `collab-persistence.ts`, `admin_settings.collab_editing_enabled`, Redis `collab:*`, `page_runtime_admissions`, migrations `124`/`127`/`128`) or `page_collaborative_docs` | `03-backend-domains.md`, `06-data-model.md`, `12-realtime-collaboration.md` |
| Collab editor/recovery (`frontend/src/features/pages/PageViewPage.tsx`, `use-collab-provider.ts`, Editor Collaboration + Caret, snapshot-bound Save, draft guards/Download/Open current, PresenceAvatarStack) | `04-frontend-structure.md`, `12-realtime-collaboration.md` |

If a change spans multiple areas, update every affected diagram. If a diagram
becomes stale and you are not sure how to update it, flag it in the PR
description rather than silently leaving it wrong.

## Rendering locally

GitHub renders Mermaid automatically. For local preview, use any Markdown
viewer with Mermaid support (VS Code: *Markdown Preview Mermaid Support*
extension).
