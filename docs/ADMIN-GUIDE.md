# Compendiq Admin Guide

This guide covers installation, configuration, maintenance, and troubleshooting for Compendiq administrators.

## System Requirements

| Component | Minimum | Recommended |
|-----------|---------|-------------|
| **Docker** | 24.0+ | Latest stable |
| **Docker Compose** | v2.20+ | Latest stable |
| **RAM** (host) | 6 GB | 8 GB+ |
| **Backend container memory** (`BACKEND_MEM_LIMIT`) | 1024m | 2048m (default) |
| **Disk** | 10 GB | 20 GB+ (depends on attachment cache size) |
| **CPU** | 2 cores | 4 cores |

The backend container is capped at 2048m by default. 1024m is the lowest
supported value: the backend idles at about 330 MiB and background jobs such
as the `body_text` repair can add several hundred MiB for a short time. The
default caps of all services add up to about 4 GiB; the 6 GB host minimum
leaves room for the operating system and Docker. Both figures were measured
without users working on the system: plan for more with active users, large
syncs or a local LLM on the same host. The backend may be started with Node's
`--max-old-space-size` (for example through `NODE_OPTIONS`): the `body_text`
repair job parses in a process of its own, whose memory bound does not depend
on that setting. The job starts a pass only when the backend has 224 MiB of
free JavaScript heap. An idle backend uses about 150 MiB of heap, so a limit
below roughly 400 MiB leaves too little: the job then logs
`parent_heap_limit` and repairs nothing until the backend is restarted with a
larger limit or none.

Additionally, the backend needs at least one OpenAI-compatible `/v1` endpoint —
local **Ollama** / LM Studio / vLLM, or a hosted API such as **OpenAI** or
**DeepSeek**. Configure it under **Settings → AI Models** (see [LLM providers](#llm-providers-primary)); Ollama typically runs on the Docker host machine.

## Installation

### Docker Compose (Recommended)

1. **Clone the repository:**

   ```bash
   git clone https://github.com/Compendiq/compendiq-ce.git
   cd compendiq-ce
   ```

2. **Create your environment file:**

   ```bash
   cp .env.example .env
   ```

3. **Configure required secrets** in `.env`:

   ```bash
   # REQUIRED: Generate random 32+ character strings
   JWT_SECRET=<random-32-char-string>
   PAT_ENCRYPTION_KEY=<random-32-char-string>

   # REQUIRED: strong infrastructure passwords — compose has no defaults
   # and refuses to start when these are missing
   POSTGRES_PASSWORD=<strong-password>
   REDIS_PASSWORD=<strong-password>
   ```

   Generate secure random strings:

   ```bash
   # JWT_SECRET / PAT_ENCRYPTION_KEY
   openssl rand -base64 48

   # POSTGRES_PASSWORD / REDIS_PASSWORD — must be URL-safe because they are
   # interpolated raw into POSTGRES_URL/REDIS_URL ('/', '+', '=' break them)
   openssl rand -hex 24
   ```

   > **Note:** Docker Compose reads interpolation variables from `docker/.env`
   > (the compose file's directory), not the repo-root `.env`. Copy your file
   > there (`cp .env docker/.env`) or pass `--env-file .env` explicitly.

4. **Start all services:**

   ```bash
   docker compose -f docker/docker-compose.yml up -d
   ```

   This starts six containers:
   - **frontend** -- nginx serving the React app (port 8081)
   - **backend** -- Node.js Fastify server (port 3051, internal)
   - **postgres** -- PostgreSQL 17 with pgvector
   - **redis** -- Redis 8 Alpine with password auth and `noeviction` (required by BullMQ — eviction would silently drop queued jobs)
   - **mcp-docs** -- documentation-search MCP server (port 3100, internal)
   - **searxng** -- metasearch engine used by mcp-docs (port 8080, internal)

   SearXNG receives mcp-docs requests directly on the Docker network. Its
   trusted-proxy list therefore defaults to loopback only; direct callers do
   not need `X-Forwarded-For`. If you deliberately route SearXNG through
   Traefik, set `SEARXNG_TRUSTED_PROXIES` to a comma-separated list containing
   only Traefik's source IPs or dedicated proxy-network CIDRs, for example
   `10.42.0.5/32,2001:db8:42::/64`. Traefik emits `X-Forwarded-For` and
   `X-Real-IP` automatically, but SearXNG honours them only when the connection
   comes from one of those trusted addresses. Do not use `0.0.0.0/0`, `::/0`,
   or a blanket application Docker subnet: an untrusted caller could then
   forge its client IP. Invalid entries fail container startup instead of
   being ignored.

   Web search is off by default. The installer generates a shared token, so
   an admin can enable MCP Docs without restarting services. Manual Compose
   leaves the token unset. Before configuring it or enabling search, verify
   that `MCP_DOCS_URL` and the saved Admin MCP Docs URL (which takes precedence)
   point to a trusted sidecar. For manual setup, generate a fresh secret
   with `openssl rand -hex 32`, set `MCP_DOCS_TOKEN` in the private Compose
   env file and recreate **both** `backend` and `mcp-docs` with that file.
   See [MCP sidecar authentication](architecture/05-deployment.md#mcp-sidecar-authentication).

   SearXNG loads tracker rules from the image, never from the network. Rules
   change with releases that update the bundled snapshot. Radio Browser looks
   up servers only on demand.

5. **Provide an LLM endpoint.** Either pull local Ollama models on the host:

   ```bash
   ollama pull bge-m3              # Common local embedding model
   ollama pull qwen3.5            # Or any chat model
   ```

   Or, after first login, add a hosted OpenAI / DeepSeek (or other `/v1`)
   provider under **Settings → AI → AI Models → LLM providers** — see
   [LLM providers](#llm-providers-primary). Keep a real embeddings endpoint
   for the Embedding use case; a chat-only host is not enough for retrieval.

6. **Access Compendiq** at `http://localhost:8081`. Register the first user -- they automatically receive the admin role.

### Verifying the Installation

Check that all containers are healthy:

```bash
docker compose -f docker/docker-compose.yml ps
```

All services should show `(healthy)` status. You can also hit the health endpoint:

```bash
curl http://localhost:8081/api/health
```

## Configuration Reference

### Required Secrets

| Variable | Description |
|----------|-------------|
| `JWT_SECRET` | JWT signing secret. Must be 32+ characters. Server refuses to start in production with default value. |
| `PAT_ENCRYPTION_KEY` | AES-256-GCM key for encrypting Confluence PATs. Must be 32+ characters. Server refuses to start in production with default value. |

### Draw.io diagram editor

**Settings → System → Integrations → Draw.io Diagrams** controls the reading
view. Leave **Embed Server URL** blank for the bundled editor at `/drawio/`
on the same origin. No environment variable or external service is needed.
The article editor always uses the bundle.

Only choose an external editor you trust with diagram content. All signed-in
users can read the URL, so never include credentials or tokens. Saving a URL
does not change the Content Security Policy (CSP). For a released image:

1. From your Compose directory, run
   `docker compose cp frontend:/etc/nginx/security-headers.conf ./security-headers.conf`.
   Use the same Compose files and project name as your installation.
2. In the copy, change only the `frame-src 'self';` directive in the CSP
   header to `frame-src 'self' https://diagrams.example.org;`, substituting
   the editor's exact HTTPS origin (include any non-default port). Keep
   `'self'` and all other directives. Do not use wildcards. Any additional
   CSP at your proxy must also permit this origin, and the editor must allow
   embedding by your site.
3. Add `./security-headers.conf:/etc/nginx/security-headers.conf:ro` to the
   `frontend` service's `volumes` in your Compose override. Make the file
   readable by nginx, then run `docker compose up -d --no-deps --force-recreate frontend`
   with the override included. Reload the page and verify the response CSP.
4. Save the editor's embed URL in Settings and open a diagram in the reading
   view. On each image upgrade, start with the new image's original header
   file **without the override** and reapply the narrow change so script
   hashes and other policy updates stay current.

To return to the bundle, clear the field and save. Remove the override mount
and recreate the frontend to restore the original policy.

### Database

| Variable | Default | Description |
|----------|---------|-------------|
| `POSTGRES_URL` | `postgresql://kb_user:<password>@localhost:5432/kb_creator` | PostgreSQL connection string |
| `POSTGRES_TEST_URL` | `postgresql://kb_user:changeme-postgres@localhost:5433/kb_creator_test` | Test database connection (port 5433) |
| `POSTGRES_USER` | `kb_user` | PostgreSQL username (Docker Compose only) |
| `POSTGRES_PASSWORD` | -- | **Required** PostgreSQL password — Docker Compose refuses to start without it (Docker Compose only) |
| `POSTGRES_DB` | `kb_creator` | PostgreSQL database name (Docker Compose only) |

### Redis

| Variable | Default | Description |
|----------|---------|-------------|
| `REDIS_URL` | `redis://:<password>@localhost:6379` | Redis connection string |
| `REDIS_PASSWORD` | -- | **Required** Redis AUTH password — Docker Compose refuses to start without it (Docker Compose only) |

### Server

| Variable | Default | Description |
|----------|---------|-------------|
| `NODE_ENV` | `development` | Set to `production` for production deployments |
| `BACKEND_PORT` | `3051` | Backend server port |
| `FRONTEND_URL` | `http://localhost:5273` | CORS origin **and** the origin the post-login OIDC redirect is built from. Behind a reverse proxy with SSO, set this to your public origin (see [OIDC / SSO](#oidc--sso)). |
| `FRONTEND_PORT` | `5273` | Host port mapped to the frontend container (Docker Compose only) |
| `LOG_LEVEL` | `info` | Pino log level: `fatal`, `error`, `warn`, `info`, `debug`, `trace` |
| `ACCESS_TOKEN_EXPIRY` | `1h` | JWT access token lifetime (jose duration format: `30m`, `1h`, `2h`). Maximum `24h` — a longer value is clamped to `24h` at startup and a warning is logged, since the token lifetime is the worst-case window a deactivated or demoted account could retain API access. An invalid format (e.g. `banana`) still fails startup. Deactivation and role changes normally take effect within seconds (≤ 30s) via the per-user security check. |

### Immutable page baseline storage (foundation)

Issue #275 installs the inactive Community Edition foundation for immutable
article baselines. It has no published admin or end-user UI, and baseline
creation remains disabled until #276 completes collaboration, sync, purge,
cascade, and cross-process writer enforcement. In a foundation-only deployment,
`GET /api/admin/page-baselines/activation` reports
`creationEnabled: false`, `deploymentReady: false`, and blocker
`protected_writer_enforcement_not_registered`. Do not bypass that gate or
describe the current release as covering every writer.

Retained media lives under `ATTACHMENTS_DIR/page-baselines/` and is excluded
from ordinary attachment sweeps and page-delete cleanup. Size limits are
positive safe-integer environment values:

| Variable | Default | Description |
|----------|---------|-------------|
| `PAGE_BASELINE_MAX_ATTACHMENTS` | `512` | Maximum referenced media objects in one baseline |
| `PAGE_BASELINE_MAX_BYTES` | `1073741824` (1 GiB) | Maximum retained media bytes in one baseline |
| `PAGE_BASELINE_MAX_RETAINED_BYTES` | `53687091200` (50 GiB) | Logical cap across published evidence and active reservations |
| `PAGE_BASELINE_MIN_FREE_BYTES` | `67108864` (64 MiB) | Filesystem free-space reserve left after an admitted copy |

Capacity exhaustion refuses new preparation and never evicts published
evidence. Lowering a limit does not prune existing baselines. For the exact
manifest, media coverage, rollout gate, authority model, retention/backup rules,
and conservative writer recovery procedure, see
[`docs/runbooks/immutable-page-baselines.md`](runbooks/immutable-page-baselines.md).

### Article AI policy enforcement (Settings → Governance → Article AI policy)

Restrictive article AI policies (`local_only`, `none`) can be chosen only
while the **enforcement switch** is on. It is off by default on every new and
upgraded install, is turned on and off by an active system administrator at
**Settings → Governance → Article AI policy** (or `PUT
/api/admin/ai-policy/activation`), and is independent of edition and licence:
CE and EE behave identically, and a lapsed licence never turns it off. There
is no environment variable; a leftover `COMPENDIQ_AI_POLICY_ENFORCEMENT` is
ignored and logged once at startup.

The panel shows the state (off, or on since *date* by *name*), the current
blockers and **Turn on enforcement…**. Enabling is refused while a blocker
stands. If another switch change, an old runtime's registration or a long
restrictive policy write holds the switch row, the change answers 503
`ai_policy_activation_busy` after 5 seconds and nothing changes; retry it.

| Blocker | Meaning | What to do |
|---|---|---|
| Incompatible runtime | A backend process without AI-policy enforcement is still registered (the list shows runtime id, host, pid, start time and the total). Includes every runtime row left by builds before this release. | Deploy this release everywhere, then retire each listed runtime through the baseline runbook: drain a live process with quiescence and fence it with its acknowledgement; fence a dead process with the server-verified no-started-effects mode. Never fence a process that may still be running. |
| Legacy browser sessions | Users still hold sessions issued to a pre-upgrade browser tab; the list names them with last-seen time and when the blocker clears. | Wait until it clears (at most one access-token lifetime), ask those users to reload, or tick the acknowledgement. |
| Legacy-client window open | The server could not yet observe every pre-upgrade session (just after the migration, or after an old replica was drained). | Wait until the shown time, or acknowledge. On a fresh install acknowledging is appropriate: nobody can hold a pre-upgrade session. |
| Enforcement not registered / readiness unavailable | This process did not install its readiness provider, or the readiness read failed. | Check backend logs and the deployment; not overridable. |

**Acknowledging legacy clients** means accepting a bounded residual: a tab
running the old bundle keeps what it already loaded, and its current access
token, for at most one access-token lifetime (`ACCESS_TOKEN_EXPIRY`). The
acknowledgement is recorded in the audit log with the observed users, applies
to that one enable only, and is cleared when enforcement is turned off. The
checkbox appears only when legacy sessions are the sole blocker.

Once on, editors with policy authority can set restrictive policies, builds
without AI-policy enforcement can no longer start against this database, and
**old browser tabs must reload**: their next login, token refresh or SSO
exchange is refused with "Reload this page to continue" until they load the
current bundle. Reloading is enough; drafts kept per user survive. During an
upgrade, signing in does not carry across tabs running different builds; an
explicit sign-out (from builds 0.9.0 and later) still signs out every tab of
the browser that shows the same account. A current tab showing another
account ignores the sign-out message and the draft sign-out signal of a
current build that name a different account; it does not ignore every effect
of another account's sign-out: an older build's sign-out, and a change of the
browser's saved session, can still sign it out (see the limits under Logout in
[`docs/architecture/07-flow-auth.md`](architecture/07-flow-auth.md#logout)).

**Turning off** needs no preconditions and is the emergency lever, not a
routine state. Stored restrictions stay enforced on every AI path; only new
restrictive choices (and relaxing a stored restriction from the UI) are
closed while it is off. Every transition records actor and time
(`AI_POLICY_ENFORCEMENT_ACTIVATED` / `…_DEACTIVATED` in the audit log).
Details, failure handling and the bulk runtime-retirement loop:
[`docs/architecture/article-ai-policy-activation.md`](architecture/article-ai-policy-activation.md).

**Writes that can remove derived AI state wait for an embedding-model
migration step.** A write that can delete a page's vectors and other derived
AI state (a policy change to `none`, a page save that requests `none`, label
writes, Confluence sync and re-sync, Notion import, and the recovery of such a
write) locks the vectors table first, before it touches anything else (#2153).
While a shadow re-embed start, swap, abort, rollback or cleanup holds or waits
for its exclusive lock on the vectors, such a write waits at that first step.
The migration step's five-second timeout applies per lock acquisition
attempt; once the step obtains the lock, the write can wait until the step's
transaction ends. Ordinary page saves (without an AI policy, or with `all` or
`local_only`) and policy changes to `all` or `local_only` do not take this
lock. An index build on the vectors (`CREATE INDEX`) does not block the first
lock of a page save that requests `none`, a label write, sync, Notion import or
recovery; such a write waits for the build only if it then deletes vectors.
Two cases still wait for a running build: a policy change to `none` takes a
stronger first lock and waits for the build before it checks the page or the
user's authority, even when it is refused afterwards; and any of these writes
that starts after a migration step has queued behind the build waits behind
that step.

### Client inference (on-device editor model)

Optional WebGPU SLM for ghost text and Improve, plus Hunspell EN/DE spell
lint. Admins download a transformers.js q4 checkpoint from Hugging Face on
Settings → AI Models → Client inference (the **server** fetches Hub; the
browser never does), or copy/upload onto `/app/data/client-models` — see
`docs/runbooks/client-inference.md`. Dual opt-in, default off. The enable
flag is blocked until ONNX is installed. Pre-download is per-browser on
Settings → Editor.

### LLM providers (primary)

Providers live in the `llm_providers` table and are configured in the admin UI
(**Settings → AI → AI Models → LLM providers**), not by flipping an env
toggle. Every row is a generic OpenAI-compatible `/v1` endpoint (ADR-021):
hosted OpenAI, Anthropic (its OpenAI-compatibility layer at
`https://api.anthropic.com/v1`), DeepSeek, Grok (xAI, `https://api.x.ai/v1`),
Mistral, OpenRouter, Together, Fireworks, Azure OpenAI, local Ollama /
LM Studio / vLLM, or any other `/v1` shim. There is no separate OpenAI SDK
path and no DeepSeek-specific protocol.

#### Add a provider

1. Open **Settings → AI → AI Models → LLM providers** and click **+ Add**.
2. Pick a **preset** (OpenAI, Anthropic, DeepSeek, Grok, …) to fill the base
   URL, bearer auth, and a suggested default model — or leave **Custom** blank for a local
   server (`http://host.docker.internal:1234/v1` for LM Studio / vLLM in
   Docker). Typed values are not overwritten silently when you change preset.
3. Paste the API key into the password field (bearer). Keys are AES-256-GCM
   at rest; the UI only ever shows `hasApiKey` / `keyPreview`.
4. Set or edit the default model id, then **Save**.
5. On the provider row, press **Test**. That calls the existing admin health /
   `listModels` path (`POST /admin/llm-providers/:id/test`) and toasts
   connected + sample model count, or a sanitized failure (401 = bad key,
   unreachable / open breaker = cannot reach the host). Never paste a live
   key into docs or screenshots.

#### Recipe — hosted OpenAI

| Field | Value |
|-------|-------|
| Preset | **OpenAI** |
| Base URL | `https://api.openai.com/v1` |
| Auth | Bearer + your OpenAI API key |
| Suggested model | `gpt-4.1-mini` (editable; type any id the account can call) |

Save, press **Test** on the row, then under use-case assignments pin **Chat**
(and optionally Summary / Quality / Auto-tag) to this provider. OpenAI also
serves embeddings — assign **Embedding** only when you intend to index with
an OpenAI embedding model, then press **Start re-embed** on that row
(assigning alone does not rebuild the index; keep a local embedder if you
are not cutting over).

#### Recipe — hosted DeepSeek

| Field | Value |
|-------|-------|
| Preset | **DeepSeek** |
| Base URL | `https://api.deepseek.com/v1` |
| Auth | Bearer + your DeepSeek API key |
| Suggested model | `deepseek-chat` (editable; `deepseek-reasoner` works on the same `/v1`) |

Save, **Test**, assign **Chat** (and other chat-shaped use cases as needed).

Hosted DeepSeek is a **strict thinking host**: Think never sends `think` or
`chat_template_kwargs` to `api.deepseek.com` (those fields 400 there).
Reasoning models that stream `reasoning_content` still return the visible
answer on `content`; with Think off the reasoning channel is dropped.

#### Chat-only hosts must not cover embedding / rerank / image analysis

A hosted **chat** provider must **not** be assigned to:

- **Embedding** — DeepSeek's hosted chat endpoint is not an embeddings index
  for Compendiq; pointing the use case at it fills the vector column with
  failures or garbage and stalls retrieval.
- **Rerank** — never inherits (ADR-021). Unassigned means the rerank stage is
  off. It needs a Cohere/Jina-style `/v1/rerank` endpoint the chat host does
  not serve.
- **Image analysis** — never inherits, and the assignment is the egress
  control (ADR-027 D3): unassigned means no image byte leaves the host. It
  needs a model that accepts an image part on `/chat/completions`, which a
  text-only chat host does not.

Chat / Summary / Quality / Auto-tag may inherit the default provider. Keep a
separate local (or dedicated hosted) embedder for **Embedding**, and leave
**Rerank** / **Image analysis** disabled unless you have a real endpoint for
each.

#### Runtime knobs that stay as env vars

These are still read every request (or on a short cache) and are **not**
provider rows:

| Variable | Default | Description |
|----------|---------|-------------|
| `LLM_VERIFY_SSL` | `true` | Set to `false` to disable TLS verification for LLM connections (prefer `NODE_EXTRA_CA_CERTS` in production) |
| `LLM_STREAM_TIMEOUT_MS` | `300000` | Streaming request timeout in ms (5 min). Increase for very large articles. |
| `LLM_CACHE_TTL` | `3600` | Redis TTL in seconds for LLM response cache (1 hour) |

### Deprecated LLM env vars (bootstrap-only)

> **Bootstrap-only.** The tables below are **not** the live configuration path.
> After migration 054 / ADR-021, providers and per-use-case models are rows in
> `llm_providers` / `llm_usecase_assignments`, edited under **Settings → AI
> Models**. Most of these vars seed a first row **only on a fresh install when
> `llm_providers` is empty**. Setting them on a migrated instance logs a
> deprecation notice and does not change runtime routing — with one named
> exception for `OLLAMA_BASE_URL` below. Do **not** revive `LLM_PROVIDER=ollama|openai` — that two-slot
> toggle is gone.

| Variable | Seed / bootstrap role |
|----------|----------------------|
| `OLLAMA_BASE_URL` | Seeds an **Ollama** provider row on an empty table (`…` → `/v1` shim). On an existing install it also rewrites the default sentinel `http://localhost:11434/v1` when the env value differs — that sentinel rewrite is the only post-seed write. |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` | Seeds an **OpenAI** provider row (`https://api.openai.com/v1` + encrypted key) when the table is empty |
| `LLM_BEARER_TOKEN` | Deprecated notice only — **not** read as an Ollama auth seed (the Ollama bootstrap row is always `auth_type='none'`). Put a bearer key on the provider row in Settings. |
| `DEFAULT_LLM_MODEL` | Suggested `default_model` on the seeded row / worker fallbacks when no assignment exists |
| `QUALITY_MODEL` / `SUMMARY_MODEL` | Historical worker model seeds; prefer use-case assignments |
| `EMBEDDING_MODEL` | **Fully inert** since migration 054 — setting it only logs a notice. Assign **Embedding** in Settings. |
| `LLM_PROVIDER` | **Removed** — was the legacy `ollama` / `openai` toggle. Ignored if present. |

### Embedding

| Variable | Default | Description |
|----------|---------|-------------|
| `EMBEDDING_MODEL` | `bge-m3` | **Bootstrap-only / inert** — see the deprecated table above. Assign the Embedding use case under Settings → AI Models. |
| `RAG_EF_SEARCH` | `100` | **Deprecated (#1285)** — the HNSW `ef_search` floor is now `admin_settings.rag_ef_search`, set in `Settings → AI Models → Retrieval`. Nothing seeds that row, so this variable is still read on an instance that has never saved the panel; from the first save on it is ignored on every successful read. A settings read that FAILS keeps whatever the server last resolved — or the row a save has just written, which is also what a read that succeeded on a pre-save snapshot keeps — rather than dropping the floor to 100 for a minute (#1512); both of those memories are per-process, so a process that has read neither — a fresh pod, a restart, a pod of the deployment that did not serve the write — and whose first settings read fails will read this variable again, and keep reading it (re-held each 60 s TTL) until one of its settings reads succeeds, and the panel can then re-offer its **Keep <value>** button — whose press writes THIS value as the saved one, over anything the panel had saved before. Unset it once the panel is saved. Setting it logs a startup notice. |

### Background Workers

| Variable | Default | Description |
|----------|---------|-------------|
| `QUALITY_CHECK_INTERVAL_MINUTES` | `60` | How often the quality analysis worker runs |
| `QUALITY_MODEL` | `DEFAULT_LLM_MODEL` then `qwen3:4b` | **Bootstrap-only** — prefer the Quality use-case assignment under Settings → AI Models |
| `SUMMARY_CHECK_INTERVAL_MINUTES` | `60` | How often the summary worker scans for pages |
| `SUMMARY_MODEL` | `DEFAULT_LLM_MODEL` then *(disabled)* | **Bootstrap-only** — prefer the Summary use-case assignment. Empty = disabled when no assignment exists. |
| `SYNC_INTERVAL_MIN` | `15` | Background sync scheduler polling interval (minutes) |

Pages per batch for the quality and summary workers is **not** an environment
variable: set it per worker under **Settings → AI Models → Workers** (default 5, range
1–100; `admin_settings.quality_batch_size` / `summary_batch_size`). Each
scheduled run and each **Run Now** processes at most that many pages; the rest
wait for the next run. The former `QUALITY_BATCH_SIZE` / `SUMMARY_BATCH_SIZE`
variables are ignored.

Save applies to the next batch; edits made while saving remain unsaved until
you save again. If settings cannot be read, the fields stay blank rather than
claiming the default. **Retry** reloads settings without leaving the page.
A failed refresh keeps the last loaded settings and any unsaved edits visible
with a warning.

**Run Now runs one batch, not the entire backlog.** Quality and Summary each
select up to their **Pages per batch** setting (five by default) and process
them sequentially. More eligible pages wait for the next scheduled cycle
(60 minutes by default) or another Run Now. Short-content skips can make a
batch finish quickly.

Both scheduled and manual entrypoints share one lock per worker, renewed
while inference runs; overlapping triggers do not process the same batch
again. A failed article is counted as an error, not as processed. BullMQ
records a batch containing errors as **failed**, including partial progress;
successful processing counts may include deliberate skips, not just generated
results. Per-page retries remain capped at three.

If a batch immediately fails, check the backend log and the Quality/Summary
assignments under **Settings → AI Models**. Use the exact model identifier
served by the provider's `/v1/models` endpoint, and confirm that a completion
request succeeds from the backend's network. A responding server or a listed
model alone does not prove inference works. In particular, LM Studio can
answer HTTP 400 “No models loaded” for a stale model identifier. Correct the
assignment/load the model before triggering another batch; retry-exhausted
pages require a rescan, which also resets previously completed pages.

### Background Job Queue (BullMQ)

Compendiq uses BullMQ (Redis-backed) for reliable background job processing. Six worker types run as BullMQ queues:

| Queue | Purpose | Default Interval |
|-------|---------|-----------------|
| `sync` | Confluence space synchronization | 15 min |
| `quality` | Page quality analysis (LLM) | 60 min |
| `summary` | Auto-summary generation (LLM) | 60 min |
| `maintenance` | Expired token cleanup | 24 hours |
| `maintenance` | Data retention cleanup | 24 hours |
| `reembed-all` | Global re-embed of every non-folder page (issue #257) | On-demand |

**Configuration:**
- `USE_BULLMQ=true` (default) -- set to `false` to fall back to legacy `setInterval` workers
- Redis `maxmemory-policy` must be `noeviction` (default in the provided Docker config)
- Redis keeps the last 100 completed and 200 failed scheduler runs per queue (older records are removed as new runs finish; records stored before an upgrade are trimmed the same way, no startup cleanup). Every run is also written to the `job_history` PostgreSQL table, the longer record; finished on-demand jobs on those queues count toward the same limits; BullMQ queue metrics are not exposed via the API
- `REEMBED_WAIT_LOCKS_MS=600000` (default 10 min): how long the `reembed-all`
  worker waits for in-flight per-user embedding runs to finish before
  aborting the job. Visible in the admin UI via `GET /api/admin/embedding/locks`.
- `reembed_history_retention` (admin setting, default 150): how many
  completed/failed `reembed-all` job records BullMQ keeps in Redis before
  sweeping the oldest. Range [10, 10000]. Takes effect on the next run.
- `webhook_deliveries_retention_days` (admin setting, default 90, range [7, 3650]; edited as **Webhook delivery attempts retention** under Retention windows (below), or as `webhookDeliveriesRetentionDays` in `GET`/`PUT /api/admin/settings`; env fallback `RETENTION_WEBHOOK_DELIVERIES_DAYS` when the row is absent): the daily `maintenance` retention sweep prunes `webhook_deliveries` attempt rows older than this, in batches of 10 000, and always emits a `RETENTION_PRUNED` heartbeat (zero-row runs included). Only attempts of finished deliveries (`webhook_outbox.status` `done`/`dead`) are pruned, because the delivery worker counts a pending item's ledger rows to pick its next attempt number. `webhook_outbox` rows are never deleted by this sweep.
- `job_history_retention_days` (admin setting, default 90, range [7, 3650]; edited as **Job history retention** under Retention windows (below), or as `jobHistoryRetentionDays` in `GET`/`PUT /api/admin/settings`; env fallback `RETENTION_JOB_HISTORY_DAYS` only while the row is absent): the daily `maintenance` retention sweep deletes `job_history` rows older than this, in batches of 10 000, and always emits a `RETENTION_PRUNED` heartbeat (zero-row runs included). Every `job_history` row records a finished job (`completed` or `failed`), so age alone decides; no other table is touched. If the setting cannot be read, the sweep is skipped and logged instead of running with a default. **Upgrading deletes `job_history` rows older than 90 days at the first sweep unless you set the window first (see the upgrade paragraph below).**
- `notifications_read_retention_days` (admin setting, default 90, range [7, 3650]; edited as **Read notifications retention** under Retention windows (below), or as `notificationsReadRetentionDays` in `GET`/`PUT /api/admin/settings`; env fallback `RETENTION_NOTIFICATIONS_READ_DAYS` only while the row is absent): the same sweep deletes notifications that have been read (`is_read = TRUE`) and are older than this, in batches of 10 000, with its own `RETENTION_PRUNED` heartbeat (zero-row runs included). **Unread notifications are never deleted, whatever their age**, and `notification_preferences` is untouched. If the setting cannot be read, the sweep is skipped and logged instead of running with a default. **Upgrading deletes read notifications older than 90 days at the first sweep unless you set the window first (see the upgrade paragraph below).**
- `page_versions_retention_days` (default 90, whole days [7, 3650], env fallback `RETENTION_PAGE_VERSIONS_DAYS`): **Page version history retention** / `pageVersionsRetentionDays` in `GET`/`PUT /api/admin/settings`. Automated purge of stored page versions older than the window. Age counts from when Compendiq stored a version, or from its Confluence edit time if that is later; downloading its content later does not restart that time. Local versions are included and cannot be recovered once removed, and a page's only stored version can expire. Reusing an identical Local snapshot does not restart its retention period. Versions a frozen baseline refers to and all versions of a page with an unfinished write are protected from both limits. Confluence history entries whose content was never downloaded are kept whatever their age, but the per-page limit still applies. That limit (`RETENTION_VERSIONS_MAX`, default 50, minimum 1) removes excess versions even when they are younger than the window. Batches remove up to 10 000 available versions per page, skipping busy pages and versions without waiting. Each run emits one `RETENTION_PRUNED` with committed totals, separate age/per-page-limit counts (the per-page limit takes precedence on overlap), busy-page count, window and limit; a later failure adds `partial: true` without losing earlier committed counts. An unreadable setting switches off age-based removal for that run, not the per-page limit. Invalid, zero or empty stored values fall back to the environment, then 90; they do not switch off age-based removal.

**Upgrading to page-version age retention (#2118).** Before starting this
release, stop **every previous-release backend process**, including its timers
and BullMQ workers, and verify that no producer can reconnect or submit work.
Drain any intermediary that can still submit previously accepted work too.
Then, from a separate fresh operator connection, confirm the application's
database role has no session left in `pg_stat_activity` other than your own:

```sql
SELECT pid, state, query
FROM pg_stat_activity
WHERE usename = 'your_application_role' AND pid <> pg_backend_pid();
```

Use the actual application role. If previous-release sessions cannot be told
apart from other sessions, stop the whole application fleet and confirm the
role has no session at all (except your operator connection if using that
role). **Ambiguity keeps the maintenance hold.** A connected process that has
not sent a visible statement, a blocked DELETE, and an idle session after
rollback all keep the hold. A search for a visible previous-release
`page_versions` DELETE is diagnostic only, never the release criterion.
Nothing is cancelled automatically and the new backend does not wait for this
precondition; its migration would wait behind a previous-release delete.
Starting it earlier is unsupported: old sweeps can still prune a pending
restore target or baseline snapshot. Already-pending restores keep the old
behaviour: a previously pruned target can yield
`intent_restore_target_unavailable`; draining is not a repair operation.
Set `RETENTION_PAGE_VERSIONS_DAYS` **before the first upgraded sweep** if 90
days is too short (a stored row wins; no migration seeds it). The first sweep
can delete many snapshots and removed Local versions cannot be recovered.
Confluence bodies can be fetched again only if Confluence still has them.
Run the **same edition on every replica sharing a database**: a missing
Enterprise package on one server does not establish the edition of the fleet.

**Rolling updates — page-version history.** This release requires the offline
producer-stop **and** database-session-end boundary above, not merely draining
HTTP traffic or finding no running old DELETE. Do not start any upgraded
replica until both conditions hold; stop the whole fleet if session ownership
is ambiguous. This is a one-time operator precondition, not a startup gate.

**Upgrading to the job history and read notification windows.** Migration 154
seeds both windows at 90 days, so the first daily sweep after the upgrade
deletes `job_history` rows and read notifications older than 90 days. To keep
more, either insert the rows before upgrading
(`INSERT INTO admin_settings (setting_key, setting_value) VALUES ('job_history_retention_days', '365'), ('notifications_read_retention_days', '365') ON CONFLICT (setting_key) DO NOTHING;`,
which the migration leaves untouched), or set them with
`PUT /api/admin/settings` (`{"jobHistoryRetentionDays": 365, "notificationsReadRetentionDays": 365}`)
right after the upgrade and before the first sweep. The previous version drops
these fields from a `PUT`, so the API cannot set them before the upgrade. The
`RETENTION_JOB_HISTORY_DAYS` / `RETENTION_NOTIFICATIONS_READ_DAYS` variables
apply only while the row is absent, which a migrated database never is, so they
cannot keep rows. With `USE_BULLMQ=false` the first sweep runs 24 hours after
the backend starts; with BullMQ it runs at the existing
`data-retention-scheduler` slot, which on a new Redis, or after a missed slot,
is right at start, so inserting the rows first is the only guaranteed way. The
windows also apply to restored data: after a restore, the next sweep deletes
restored `job_history` rows and read notifications older than the window.

**Retention windows (Enterprise screen).** **Settings → Governance → Data & Compliance → Retention**
is part of the Enterprise Data & Compliance area and is not available to
Community administrators. It opens with a *Retention windows* section holding
the single-table windows: **Admin access-denied audit retention**
(`admin_access_denied_retention_days`, `ADMIN_ACCESS_DENIED` rows of
`audit_log`), **Webhook delivery attempts retention**
(`webhook_deliveries_retention_days`), **Job history retention**
(`job_history_retention_days`), **Read notifications retention**
(`notifications_read_retention_days`) and **Page version history retention**
(`page_versions_retention_days`). All take whole days from 7 to 3650;
an out-of-range or fractional value is rejected inline and cannot be saved.
Each window has its own **Save** (or Enter in its field), which sends only
that one setting, so saving one never changes another window or any other admin
setting. A failed save keeps the typed value and shows the server's reason.
If the settings cannot be read, the section says so and offers **Retry**
instead of showing defaults. The section sits above, and is independent of,
the Enterprise per-table policy matrix.

**Community page-version window.** Set `RETENTION_PAGE_VERSIONS_DAYS` before
the first run (only a valid stored row takes precedence), or use
`PUT /api/admin/settings` with `{"pageVersionsRetentionDays": N}`. For example,
to retain 120 days with an administrator's access token:

```bash
curl -X PUT -H "Authorization: Bearer <admin-token>" \
  -H "Content-Type: application/json" \
  -d '{"pageVersionsRetentionDays": 120}' \
  http://localhost:8081/api/admin/settings
```

This page-version window applies age-based removal only on a Community server.
The API reports this as `pageVersionsAgeRule: "active"`; it does not report
whether the last sweep succeeded. On the Enterprise Retention windows screen,
the page-version window is shown but not applied: the age of page versions is
governed by the Page Versions policy under Data Retention Policies (a licensed
feature). This value is saved but has no effect there, and the per-page limit still
applies. Other inactive notes explain a failed Enterprise package load that
requires checking the backend log, or a server that has not finished starting.
The API supplies the reason as `pageVersionsAgeRuleReason`. An older
server without these fields is shown as not supporting age-based removal,
not as a default 90. Saving is confirmed only when PUT echoes the submitted
value in `applied.pageVersionsRetentionDays`; an older server's “No changes”
is not success.

### LLM Request Queue

LLM requests are managed through a concurrency-controlled queue with backpressure:

| Setting | Default | Description |
|---------|---------|-------------|
| `LLM_CONCURRENCY` | `4` | Max concurrent LLM requests |
| `LLM_MAX_QUEUE_DEPTH` | `50` | Max queued requests before rejecting |
| `LLM_STREAM_TIMEOUT_MS` | `300000` | Per-request timeout (5 min) |

When the queue is full, new requests receive a `503` error with a message to retry later.

### Per-User Concurrent SSE-Stream Cap (#268)

Streaming LLM endpoints (`/api/llm/ask`, `generate`, `improve`, `summarize`, `analyze-quality`, `generate-diagram`) intentionally bypass the queue above because streams are long-lived. Without a per-user bound, one user opening many tabs can saturate the upstream LLM.

A Redis counter (`llm:streams:<userId>`) tracks currently-open SSE streams per user. New opens beyond the cap are rejected with **HTTP 429** and body:

```json
{ "error": "too_many_concurrent_streams", "message": "…" }
```

| Setting | Default | Range | Description |
|---------|---------|-------|-------------|
| **Settings → AI → AI Models → LLM providers → Runtime limits** (primary) | `3` | `1`–`20` | Admin-configurable. Changes apply within 60 s in every worker; the local worker sees them immediately. |
| `LLM_MAX_CONCURRENT_STREAMS_PER_USER` | `3` | `1`–`20` | **Deprecated bootstrap fallback** — consulted only when the `admin_settings` row is absent. |

**Release semantics.** The counter decrements on all four exit paths: normal completion, error, upstream timeout, and client disconnect. A 1-hour TTL self-heals leaked counters from crashed processes.

**Lowering is graceful.** Existing in-flight streams run to completion; only new opens see the lower cap.

**No admin bypass.** Admins share the same cap as regular users. This is intentional to prevent accidental concurrent-usage incidents from power users.

**Interaction with `LLM_STREAM_RATE_LIMIT`.** The rate limit caps requests per minute; this caps concurrently-open connections. Both can 429 — they are distinguished by the response body's `error` string.

### Confluence

| Variable | Default | Description |
|----------|---------|-------------|
| `CONFLUENCE_VERIFY_SSL` | `true` | Set to `false` to disable TLS verification for Confluence connections |
| `ATTACHMENTS_DIR` | `data/attachments` | Attachment cache directory. Set to an absolute path in production. |

### Notion import (#1459)

Users import selected Notion **pages** and **databases** from Library or New Page. This is not Confluence Sync and is not configured in Settings-only.

- **Auth:** each user pastes an internal integration token. It is encrypted at rest with the same AES-256-GCM helpers as the Confluence PAT (`user_settings.notion_integration_token`). `GET /api/notion/connection` returns only `{ hasToken }`. The token never appears on GET bodies, logs, or toasts.
- **Tree:** `GET /api/notion/tree` uses Search and metadata lookups to recover accessible native, relation and block-host ancestor chains, without listing every page body. UUID spelling variants merge; equal titles do not. Cycles cannot hide the entire group. Wikis remain selectable even when Notion marks them inline. The picker groups descendants and batches selected IDs into requests of up to 200.
- **Database classification:** `isWiki` is free from the schema — Notion adds a `verification` property to a wiki's row pages and nowhere else — and a wiki always recommends `pages` without sampling anything. Otherwise the tree samples at most `NOTION_ROW_SAMPLE_SIZE` (`5`) rows per database, with `NOTION_ROW_SAMPLE_BUDGET` (`60`) samples across the whole tree build, each probe reading one page of `NOTION_ROW_PROBE_BLOCKS` (`8`) blocks. A row counts as **empty** when it returns no blocks, or only blank text blocks (an empty paragraph, heading, callout, quote, list item, to-do, toggle or code block) and decorations (`divider`, `table_of_contents`, `breadcrumb`) — Notion leaves one behind on a row nobody opened, and a row template leaves a whole run of them. Visible text in any block, media, a child page, a block that still **has children** (a blank toggle wrapping prose is content, not an empty row), or a `has_more` page is body content; the probe reads eight blocks precisely so that a three-block template does not come back as `has_more`. Any sampled row with content → `rowContent: 'some'` and `recommendedMode: 'pages'`; otherwise any readable empty row → `'none'` and `'table'`; every sample failing → `'unknown'` and `'pages'`. A wiki, a zero-row database, or an exhausted budget lands on `'unknown'` / `'pages'` while spending **zero** requests. The sample is advisory only — the import re-checks every row before it flattens anything.
- **A database id is not a page id:** `GET /v1/pages/{id}` answers a database id with a **400** `validation_error` ("doesn't support retrieving databases as pages"), not a 404. The client flags exactly that case as `NotionError.objectTypeMismatch`, and `isNotionObjectMissing()` treats it like 404/403, so the tree's missing-parent lookup and the import's classifier both retry it as `getDatabase` — this is what lets a wiki selected by its own id import as articles. An **unflagged** 400 (malformed id, bad cursor) is still a failure and still warn-logged.
- **Unsupported vs inline:** `data_source` objects cannot be resolved by the pinned `2022-06-28` API and stay in Notion. A non-wiki inline database reads **Imports inside its parent article**: property-only rows become a table, while rows with content become articles. A wiki remains an article container, not a flattened table, even when inline.
- **Board layout:** a database whose layout is Board (`layout: board`, `format.board_*`, or a `board` view from `GET /v1/views` on Notion-Version `2025-09-03`) is **not importable as a table or Kanban**. The tree marks it `reasonCode` `board_layout` with `NOTION_BOARD_REASON`. An inline Board also marks its host page `board_host`. Row pages stay selectable; importing them creates a parent article titled as the containing Notion page and never writes a `<table>` for the board. Wiki databases are not classified as boards.
- **Run:** `POST /api/notion/import` returns **202** and runs in the background; `GET /api/notion/import/status` is the result (`idle` / `importing` / `complete` / `error`). The POST used to wait for the whole paced Notion walk inside one HTTP request, which outruns the bundled nginx `proxy_read_timeout 300` on a Knowledge Base and answered **Gateway Time-out (HTTP 504)** while the importer kept running. Closing or refreshing the tab does not cancel it. A second POST while the per-user lock is held is 409. The lock uses SET NX and a 10-minute safety TTL, renewed while the importer runs; a crashed job becomes idle once that TTL elapses (`importing` is not a 24h mutex). The importer plans pages and databases together, preserving the selected root's body and allocating parents before children. Actual embedded child pages and databases bring their owned descendants; ordinary links do not. **An embedded database with no mode on the request and no body of its own folds into its host** — property-only rows become the host's table with no extra database or row articles, article-bearing rows become the host's children — and row-only later batches recover that decision instead of creating duplicates. **An explicit `pages` mode is honoured instead of folded:** that database keeps its own article with its rows beneath it, hosted or not, and its rows are never flattened. Wiki databases and databases with bodies keep their own article.
- **Repairing an older import:** reselect its root and enable **Update existing pages with latest Notion content** to replace imported bodies and rebuild their Child pages/table representation. This overwrites local edits; without it, existing bodies stay intact while resolvable parent relationships can be repaired. Previously created database-row articles are not automatically deleted. Review those separately rather than deleting by title: two equal titles can represent different Notion pages.
- **Out of scope:** live two-way sync, OAuth, export ZIP, writing to Confluence.

### Confluence API Rate Limiting

A token bucket rate limiter protects your Confluence Data Center instance from being overwhelmed during sync.

- **Default:** 60 requests/minute
- **Configurable:** via `admin_settings` table (key: `confluence_rate_limit_rpm`)
- **Behavior:** When the rate limit is hit, requests are queued (not dropped). They resume automatically as tokens refill.
- **Applied to:** All Confluence API calls including page fetches and attachment downloads

### Space access follows Confluence

When a user selects spaces with their own Confluence token, Compendiq rechecks that access at every sync of that user (`SYNC_INTERVAL_MIN`, default 15 minutes).

- **Access removed in Confluence:** the user loses the space in page views, search and AI answers at their next sync. The synced pages stay for the users who still have access.
- **Confluence cannot be checked:** if Confluence is unreachable or rejects the token (for example expired, revoked, or the Confluence account is deactivated), access stays for 3 days after the first failed check and then ends. A successful check in between resets the 3 days. Afterwards the user has to select the spaces again.
- **Never removed by this check:** access that an administrator gave to the user, group access and OIDC group mappings. Remove those in Compendiq.
- **Standalone mode:** while a user has **Sync with Confluence** off, nothing is checked and the user keeps the spaces they have. When someone leaves, also deactivate their Compendiq account.
- **Audit log:** each removal writes `ROLE_REVOKED` and `SPACE_ACCESS_REVOKED` with the reason `confluence_access_lost` or `confluence_unverified`.

On upgrade, existing editor access of users with Confluence credentials counts as their own selection, unless the audit log shows that an administrator assigned it. Older administrator grants without such an entry (assigned before these entries existed, or already deleted by audit retention) also count as a selection. If a user loses such a space, assign the role again. Stop all old backends before starting the new version: a selection saved by an old backend is not rechecked.

### Security and Encryption

| Variable | Default | Description |
|----------|---------|-------------|
| `PAT_ENCRYPTION_KEYS` | *(none)* | JSON array of versioned keys for rotation (see Encryption Key Rotation below) |
| `PAT_ENCRYPTION_KEY_V1`...`V10` | *(none)* | Numbered env vars for key rotation (alternative to JSON format) |
| `NODE_EXTRA_CA_CERTS` | *(none)* | PEM CA bundle file path for self-signed certificates |

### Email Notifications (SMTP)

Compendiq can send email notifications for key events. Configure SMTP in **Settings → System → Integrations → Email / SMTP**.

**Configuration (env vars or admin UI):**

| Variable | Default | Description |
|----------|---------|-------------|
| `SMTP_HOST` | _(empty)_ | SMTP server hostname |
| `SMTP_PORT` | `587` | SMTP port (587 for STARTTLS, 465 for implicit TLS) |
| `SMTP_SECURE` | `false` | Implicit TLS on connect (typically port 465). `false` means no implicit TLS; STARTTLS still applies when the server offers it |
| `SMTP_USER` | _(empty)_ | SMTP username |
| `SMTP_PASS` | _(empty)_ | SMTP password |
| `SMTP_FROM` | `noreply@compendiq.local` | Sender address |
| `SMTP_ENABLED` | `false` | Enable email notifications |

**Email types:**
- Sync completed / failed
- Article comment notification
- License expiry warning (Enterprise)

Settings configured via the admin UI are persisted in the `admin_settings` database table and take precedence over environment variables. Use the **Send Test** button to verify SMTP connectivity.

A save applies on every backend replica without a restart: the replica that handles it writes the rows first, then re-reads them, and signals the others through Redis (`smtp:config:changed`) to re-read them too; a replica whose Redis connection was interrupted re-reads them when it reconnects. A failed save changes nothing: neither the stored settings nor the mail transport in use. A field that has no stored row falls back to that replica's `SMTP_*` environment variable, so keep those identical on every replica. This includes `secure`: without a stored `smtp_secure` row it follows `SMTP_SECURE`, and a stored row wins in both directions. Saving from the admin UI always writes that row.

Edits made while a save is in progress remain in the form and require a subsequent save; the completed request only saves the values submitted with it.

### Enterprise

| Variable | Default | Description |
|----------|---------|-------------|
| `COMPENDIQ_LICENSE_KEY` | *(none)* | License key for enterprise features (OIDC/SSO, advanced RBAC) |

### OIDC / SSO

OIDC provider settings (issuer, client ID/secret, group mappings) are configured entirely via the Admin UI (Settings → Governance → Access Control → SSO / OIDC) and stored in the database.

**`FRONTEND_URL` must be your public origin behind a reverse proxy.** OIDC login uses a two-hop callback:

1. The IdP redirects the browser back to the **Redirect URI** you configure in Settings → Governance → Access Control → SSO / OIDC — e.g. `https://compendiq.example.com/api/auth/oidc/callback`. This hits the backend.
2. The backend exchanges the code and then redirects the browser to the SPA callback route (`/auth/oidc/callback?login_code=…`). It builds **that** redirect from the backend's `FRONTEND_URL` env var — **not** from the Redirect URI.

These are two independent URLs. If `FRONTEND_URL` is left at its `http://localhost:8081` / `http://localhost:5273` default while the admin reaches the app through a public host, a correctly-configured Redirect URI still bounces the browser to `localhost` after the IdP round-trip, dead-ending login. Set:

```
FRONTEND_URL=https://compendiq.example.com
```

(matching the origin of your Redirect URI) and restart the backend. `FRONTEND_URL` also accepts a comma-separated list, which doubles as the CORS allowlist — so if you already configured multiple origins, **append** the public origin (`…,https://compendiq.example.com`) rather than overwriting the existing list. The Settings → Governance → Access Control → SSO / OIDC page warns inline when the Redirect URI origin diverges from the origin you loaded the app from, and surfaces the exact `FRONTEND_URL` value to set.

### IP Allowlist (Enterprise, v0.4+)

The IP allowlist is configured entirely via the Admin UI (Settings → Governance → Access Control → IP allowlist) and persisted in the `admin_settings` table. It is an Enterprise-only feature — Community Edition builds ignore the configuration and register no routes. When enabled, a Fastify `onRequest` hook short-circuits requests from client IPs outside the configured CIDR ranges with a `403 ip_blocked` response, before any auth / business logic runs.

**Config fields (admin UI)**

| Field | Description |
|-------|-------------|
| Enable toggle | Off by default. When off, all traffic is allowed; the trusted-proxy list still applies (see below). |
| Allowed CIDRs | IPv4 and IPv6 CIDRs whose client IPs may reach the API. Example: `10.0.0.0/8`, `2001:db8::/32`. |
| Trusted proxies | CIDRs of reverse-proxy hosts whose `X-Forwarded-For` header will be honoured when resolving the client IP. See the gotcha below. |
| Exempt paths | Read-only list: `/api/health`, `/api/admin/license`, `/api/auth/`. Always accessible so the health check, license-key rotation, and login flow cannot be locked out. |

**Lockout recovery**

If an admin saves an allowlist that excludes their own IP, the UI's "save button disabled until your IP tests as allowed" guard normally catches it. If you do lock yourself out — for example because the upstream proxy changed its source range after save — recover via one of:

1. **Use an exempt path.** `/api/admin/license` and `/api/auth/login` bypass the allowlist. Authenticate from the exempt path, then use `PUT /api/admin/ip-allowlist` directly with `curl` / `httpie` to restore or widen the CIDR list.
2. **Connect from an exempt network.** The defaults trust loopback (`127.0.0.1/32`, `::1/128`). Shell into a pod and `curl http://localhost:3000/api/admin/ip-allowlist` to edit locally.
3. **Last resort — edit Postgres directly.** `UPDATE admin_settings SET setting_value = '…' WHERE setting_key = 'ip_allowlist';` — set `enabled` to `false` to disable the feature entirely, then reconfigure from the UI. Changes propagate cluster-wide via the cache-bus within ~1 second; no restart required.

**Trusted proxies gotcha**

If Compendiq sits behind a reverse proxy (nginx, Traefik, cloud load balancer) that injects `X-Forwarded-For`, you **must** add that proxy's source CIDR to the trusted-proxies list. Otherwise Compendiq sees every request as coming from the proxy itself — so either every request is blocked (proxy not in allowlist) or every request is allowed (proxy happens to be in allowlist, regardless of the real client IP).

The Test panel in the admin UI surfaces the resolved client IP for an arbitrary input; use it to verify the topology matches your expectations before enabling the allowlist.

**IPv6 gotcha**

Node's dual-stack sockets surface IPv4 peers as IPv4-mapped-IPv6 addresses (`::ffff:1.2.3.4`). The allowlist handles this automatically — an IPv4 CIDR will match an IPv4-mapped-IPv6 peer — so you do **not** need to add the `::ffff:…/96` mapped range to your IPv4 CIDRs. Conversely, a pure-IPv6 client that is not IPv4-mapped requires explicit IPv6 CIDR coverage.

**Trust-proxy behaviour change (v0.4)**

Before v0.4, Fastify was started with `trustProxy: true` (trust every peer's `X-Forwarded-For`). From v0.4, the server reads trusted-proxies from `admin_settings` at boot; when the row is absent or the feature is off, the default trusted list is loopback only (`127.0.0.1/32`, `::1/128`). Deployments behind a non-loopback reverse proxy **must** populate `trusted_proxies` explicitly or `req.ip` will report the proxy's IP rather than the real client's. See the `v0.4` CHANGELOG entry for the full behaviour-change note.

### RAG Per-page ACL Enforcement (Enterprise, v0.4+)

RAG retrieval in CE already post-filters candidate chunks by the user's readable space set (ADR-022). Enterprise deployments additionally enforce per-page view restrictions: if a Confluence page has explicit read restrictions, users outside the allowed list won't see the page's chunks in any RAG response (chat, ask, search-backed AI flows). Feature flag: `rag_permission_enforcement`.

**How it works**

1. The Confluence sync calls `/rest/api/content/{pageId}/restriction` for each page it walks (and walks ancestors — Confluence view restrictions **are** inherited; when the audit log confirms a page's restrictions are unchanged, the fetch is skipped) and writes the effective read list into `access_control_entries` as `source='confluence'` rows with `synced_at=<run start>`.
2. Sync re-reads overdue restrictions on already restricted pages in spaces it walked successfully, including unchanged pages. The end-of-run sweep removes Confluence ACEs older than the page's last successful restriction read in the run's spaces.
3. The RAG hybrid retrieval (`hybridSearch`) fetches `max(rag_fetch_width, topK, ceil(topK × 1.5))` candidates per leg (see *Retrieval fetch width* below). After the RRF merge, a second post-filter calls `userCanAccessPage(userId, pageId)` per candidate — in order-preserving batches, stopping once `topK` candidates have passed — and drops blocked pages. Rank order is preserved.
4. `source='local'` (admin-created) ACEs are never touched by sync. Manual overrides survive.

**Sync cadence and leak-window behaviour**

Set `RESTRICTION_REFRESH_INTERVAL_HOURS` to a positive number of hours (default 24). The restriction-only pass selects up to 100 overdue, already restricted pages across the spaces walked successfully, oldest first. A readable restriction change on one of those pages, including a reader removal or a return to space permissions, propagates within one interval plus one scheduled sync period (`SYNC_INTERVAL_MIN`, default 15 minutes) when the runs succeed and the due set fits the cap. A backlog beyond the cap is processed in subsequent runs. The pass bypasses the content walk's audit fast path and the same rate limiter applies to both.

A failed restriction read logs and counts the failure and keeps the last successful mirror. The retry delay applies to that sync user's page attempts only. Other sync users can re-read the due page in their next refresh pass, subject to a successful space walk and the cap. The failed attempt also moves the page behind older due work for that user. The pass treats an unresolved 403 or 404 as a failed read. A Confluence build that responds with 404 on both paths for an unrestricted page keeps its existing permission mode during this pass.

If a run mirrors a page successfully and the sweep is interrupted or fails, the next successful sweep for that space completes the cleanup from the stored mirror stamp without another re-read.

New restrictions on previously unrestricted pages, including a newly restricted ancestor of an unrestricted descendant, are still picked up by the normal content walk when it re-reads the affected pages. The restriction-only pass covers pages already marked restricted.

While a run is in progress, page restrictions are mirrored page by page as the run reaches each page: this is the trade-off for synchronous sync mode in v0.4; an async-backfill mode (content first, ACLs after) is a future v0.5 option that shrinks the content-sync duration at the cost of a briefly larger leak window.

**Sync duration impact**

Enabling the feature adds at least one Confluence API call per synced page (restriction fetch), plus one per unique ancestor (cached across sibling pages within a sync run). At Confluence's 60 RPM default, a 1000-page space with moderate nesting typically adds 15-25 minutes to the first sync run. Subsequent runs are much faster because the ancestor cache hits and most pages' restrictions haven't changed. For deployments with large restricted spaces, expect the first post-enable sync to take notably longer than historical runs.

**Unmapped Confluence users**

If a Confluence page's read restriction names a user who has never logged into Compendiq (no matching `users` row — most often because the OIDC login flow hasn't provisioned them yet), the sync cannot persist an ACE for that user. The event is logged as an `ACE_SYNC_SKIPPED_UNMAPPED_USER` audit entry with `{ userKey, pageId }`. Safe default: **implicit deny** — the missing user will not match any ACE, so they are denied access. Counter-intuitively this means first-time RAG access for the restricted user happens after they've logged in and the next sync has run. Admin-UI visibility of the skip counter is planned for v0.5.

**Disabling the feature**

Tier-downgrade (license change to a non-enterprise tier) disables the flag. Existing `source='confluence'` ACEs remain in the DB. `userCanAccessPage()` continues to honour them — safe over-restriction. To fully "undo" the sync, manually `DELETE FROM access_control_entries WHERE source='confluence';` after disabling.

**Verification**

- Integration regression guard: `backend/src/domains/confluence/services/sync-service.integration.test.ts` (sync path), `backend/src/domains/confluence/services/sync-service-incremental-ace-sweep.integration.test.ts` (sweep scope across full and incremental runs) and `backend/src/domains/llm/services/rag-service.integration.test.ts` (query path).
- ADR-023 documents the full design and rationale.

### Retrieval settings panel (`Settings → AI Models → Retrieval`)

Every retrieval setting below is edited from one admin panel (#1118, extended
by #1114). They were DB-only until it shipped, and raw SQL still works — the
panel writes the same `admin_settings` rows.

| Setting | Key | Default | Range |
| --- | --- | --- | --- |
| Keyword index language | `fts_language` | `simple` | see allow-list below |
| Fetch width | `rag_fetch_width` | 10 | 10–200 |
| Index search depth (#1285) | `rag_ef_search` | 100 | 1–1000 |
| Rerank candidate pool | `rag_rerank_candidates` | 30 | 10–100 |
| Confidence gate, similarity basis | `rag_confidence_threshold` | 0 (off) | 0 – <1 |
| Confidence gate, rerank basis | `rag_confidence_threshold_rerank` | 0 (off) | 0 – <1 |
| Assembly budget | `rag_context_chars_per_page` | 6000 | 0–24000 |
| Exact-identifier pin | `rag_pin_identifiers` | on | on / off |
| MMR diversity narrow | `rag_mmr_enabled` | off | on / off |
| MMR λ | `rag_mmr_lambda` | 0.7 | 0–1 |
| Ranking prior weight | `rag_ranking_prior_weight` | 0 (off) | 0–0.05 |
| Images per page (#1115 P2) | `rag_images_per_page_max` | 20 | 1–200 |
| Index external images (#1115 P2) | `rag_image_index_external` | on | on / off |
| Images shown to the model (#1115 P4) | `rag_answer_max_images` | 2 | 0–8 |

The three image knobs are two parts of one feature.
`rag_images_per_page_max` and `rag_image_index_external` bound what the intake
worker takes off a page and hands to image analysis. `rag_answer_max_images` is
the ANSWER side: how many of the matched pictures are attached to the chat
request. There is no query-side image switch any more — #1618 stage 2 retired
ADR-025's separate image leg, and a picture's derived description is retrieved
by the ordinary semantic and keyword legs. Unassigning the `image_analysis` use
case (Settings → AI Models → LLM providers) stops all new analysis. **The whole
feature — assigning the model, watching the queue drain, what a text-only chat
model does — is "Image retrieval" below**; operations are
`docs/runbooks/image-analysis.md`.

Two things about the answer knob specifically. **0 is a legal value here** —
unlike `rag_images_per_page_max`, whose floor is 1 because a zero intake cap
would reconcile the derived chunks away — and it is the honest off switch:
analysis still runs, the derived text still ranks pages, and the pictures still
appear as sources with their thumbnails. And **a chat model that has not probed
vision-capable never receives images whatever this says**; the answer is then
text-only with nothing on it saying so, which is why the panel states that
beside the control. Fix a wrong verdict with **Re-check** on the chat row in
Settings → AI Models, not with this number.

**Index search depth (`rag_ef_search`) is a FLOOR, and one worth leaving
alone.** It is pgvector's `hnsw.ef_search`: how many candidates the HNSW graph
walk visits before returning. Every probe runs at this value or at twice the
rows it asks for, whichever is larger, capped at pgvector's own limit of 1000,
and all three kNN probes in the product (retrieval's vector leg, page
relationships and duplicate detection) read the same number. That second
half is why it sits beside Fetch width **as context, not as a companion knob**:
each probe already raises its own depth to twice the rows it fetches, so this
floor only ever binds the probes that are narrower than half of it, and
**widening the fetch makes this setting matter less, not more** — do not raise
it because you raised the width, which costs scan time (below) and buys
nothing. Raising it is **not measured to buy recall**: on the 2,560-dimension
`halfvec` corpus the search is effectively exact from 40, recall@10 was 0.9995
at 100 and unchanged to 1000. What does move with it is **scan time** — 0.39 ms
per probe at 100 against 1.74 ms at 1000 on that corpus — and nothing else:
`hnsw.ef_search` is a query-time setting, so the index footprint the re-embed
runbook tells you to watch is fixed by how the index was built and is identical
at every value here. It was `RAG_EF_SEARCH` before #1285 — env-only, read once
at startup — and that variable is now a bootstrap fallback consulted while no
`rag_ef_search` row has been read. On an instance that is still running on it the
panel says so above the control and offers a **Keep <value>** button, because
Save only sends values you changed and the number shown already matches what
the server resolved — pressing it writes the row, and every successful read from
then on ignores the variable (see the read-failure exception below).
A value outside pgvector's `[1, 1000]` is ignored rather than clamped
(the pre-#1285 reader accepted up to 10000), and the startup log says so by
name.

**A settings read that fails does not change the floor (#1512).** The reader is
cached for 60 seconds; when that cache expires and the `admin_settings` SELECT
then fails — pool pressure, a statement timeout — it keeps the value and the
provenance it last resolved. Saving the panel clears that cache, so in the
window right after a save what it keeps is the row the save just wrote — and so
does a read that SUCCEEDS in that window but whose snapshot predates the save,
since nothing deletes that row and an absent-row read there is a raced snapshot
rather than evidence; only a resolve holding neither — nothing resolved and no
row written by that process
since boot — keeps this variable. Both memories are per-process, so a pod that
restarts with the variable still set, or a second pod that never served the
write, still falls back to it if its own first settings read fails, and keeps
falling back to it — re-held each TTL — until one of its reads succeeds. It used to fall to the constant 100, which dropped every
kNN probe on that pod to 100 for a full minute and made `Settings → AI Models →
Retrieval` report the depth as 100 with no environment note and no **Keep**
button — losing the remedy exactly while the number was wrong. Saving the panel
still takes effect immediately on the pod that served the write. **Unset
`RAG_EF_SEARCH` once the panel is saved.** While that fallback stands the panel
shows the environment note and its **Keep <value>** button again, and pressing
**Keep** writes the *variable's* number as the saved value — over the number an
admin saved earlier, which that pod could not read. The note now says so where
the button is ("if a value was saved before and this server could not read it,
saving here replaces it"), but it cannot tell you the value it could not read,
so the variable — unset once the panel is saved — is where that risk is
actually removed.

**Fuzzy title matching is fixed at similarity 0.3 and is deliberately not a
setting (#1285).** The typo-tolerant title lookup in search uses `pg_trgm`'s
`%` operator, which is what lets PostgreSQL use the `idx_pages_title_trgm` GIN
index instead of scanning every title — and `%` compares against PostgreSQL's
own `pg_trgm.similarity_threshold` GUC, whose default is 0.3. The constant in
the code is pinned to it so the retained `similarity() > 0.3` check stays
exact. A deployment that genuinely needs a different threshold changes the
database setting (`ALTER DATABASE … SET pg_trgm.similarity_threshold`) and the
constant together; changing only one of them either loses the index or changes
which rows match without saying so.

Three things worth knowing before you use it.

**The panel writes only what you changed.** A *numeric or on/off* knob you
never touched keeps no `admin_settings` row at all — an absent row and an
explicitly-default one read alike, but the assembly budget's
fail-toward-last-known behaviour is written assuming no row exists until an
operator sets one. `fts_language` is the exception, and deliberately so:
migration 049 seeds it with `simple` on every instance before the first
request, which is exactly what made the removed `FTS_LANGUAGE` environment
variable unreachable (see below).

**A save of a numeric or on/off knob takes effect within a minute.** Each of
them is read through a 60-second in-process cache. The server that handled
your save drops its cache immediately; every other server in the deployment
converges as its own TTL expires. (Before #1118 the cache was never dropped at
all, so a saved value could take a full minute even on the server that wrote
it.) **The keyword index language is the exception**: it is read uncached, and
saving it rebuilds every page's `tsv` inside the request, so it is in effect
the moment the save returns — and the save takes as long as re-indexing your
corpus does (see below). If that rebuild fails, the language is rolled back
with it, so the setting and the index cannot disagree.

**The rerank *stage* is not on this panel.** It is on if and only if a `rerank`
use-case assignment exists (ADR-021 — rerank never inherits the default
provider), which lives in **Settings → AI Models → LLM providers**. The
Retrieval panel owns the candidate-pool size and reports whether the stage is
live; setting the pool before assigning a provider is fine, it simply has
nothing to size yet.

The panel refuses out-of-range values at the input instead of accepting a save
the reader would silently discard — most importantly `1` for either confidence
threshold, which the reader rejects outright.

#### Production benchmark

The **Production benchmark** section replays the most recent distinct questions
from this deployment's search_analytics table against the current pages and
embeddings. Each question is measured in both ordinary mode and deep-search
mode, so admins can see latency, empty-result counts, top-result movement,
result-set overlap and whether expansion actually ran on their own data.

This is an asynchronous, admin-only, read-only retrieval operation. It does
not seed or change pages, embeddings or retrieval settings, and replayed
questions are not added to search analytics. Since real questions have no
ground-truth labels by default, the production report does not claim Recall or
MRR. An explicitly labelled custom suite can be submitted to
POST /api/admin/retrieval-benchmark when the team has expected page IDs; only
those labels produce Recall/MRR.

**The single run slot is shared.** Only one run of this kind exists at a time,
and the other holder is the shadow model comparison — **Settings → AI Models →
LLM providers → "Compare on real queries"**, which appears inside the shadow
migration card once a #1116 candidate column is fully backfilled and scores
that candidate against the live embedding model on the same real queries
(agreement first, and a judged Recall/MRR/McNemar verdict once 20 side-by-side
picks exist). Both spend the same LLM queue, so while either runs the other
answers 409 "already running" — **and the message names the run that is
actually holding the slot**, so a benchmark refused by a comparison says so
rather than reporting a benchmark nobody started. The comparison's own
lifecycle step is 3b in `docs/runbooks/shadow-reembed.md`.

### Keyword index language (`fts_language`)

The PostgreSQL text-search configuration the keyword leg of hybrid search is
built and queried with — that is, its stemming and stop-word rules.
`admin_settings` key `fts_language`; **default `simple`**, which does no
stemming at all. Allowed values: `simple`, `english`, `german`, `french`,
`spanish`, `italian`, `portuguese`, `dutch`, `swedish`, `norwegian`, `danish`,
`finnish`, `hungarian`, `turkish`, `russian`, `arabic`, `romanian`.

**Saving the language re-indexes every page (including trash) and every
embedding chunk inside the request.** The allow-list is closed because search
queries interpolate the configuration name.

**Upgrade window (migration 169).** The index now includes words in literal
tag examples in titles and stored search text, independently of Search text
repair. With `simple`, `br` finds `alpha <br>` and `alpha -br` excludes it
from full-text matches. The extra words have no positions for phrases.
For supported configurations, ordinary words keep their positions. Chunk
indexing is unchanged.

Allow time for a full `pages` scan. Migration 169 takes an `EXCLUSIVE`
table lock before scanning and holds it until commit. Ordinary reads can
continue, but writes and locking reads (`SELECT … FOR UPDATE` or `FOR SHARE`)
must wait. PostgreSQL recomputes vectors for rows containing
`<` or missing a vector, including trash, and writes only changes. Budget
CPU and reads for the candidate text and disk, WAL and GIN index updates
for changed rows. A legacy row whose ordinary vector exceeds PostgreSQL's
limit is left as it was, even if unindexed. Other migration errors roll
back the migration. The extra words are all or nothing: the ordinary index
alone remains above 2 MiB (title, one space and body together), if tag text
cannot be batched at whitespace within 32,768 characters, or if PostgreSQL
refuses the extra work for size or resource limits.

**Restricted database roles.** For full indexing and verification, check
the migration, page writer, rebuild and eval roles. In addition to ordinary
indexing permissions, they need `EXECUTE` on
`page_search_vector(regconfig, text, text)`, `pg_catalog.ts_parse(oid, text)`
and the functions used for enrichment, and `SELECT` on `pg_catalog.pg_ts_config`.
The trigger runs with the writer's privileges. If it cannot call the helper
or optional work is denied, a successful write or rebuild can store only
the ordinary vector. Restoring access alone does not add the missing words.
Restore the required privileges for the affected roles, then rebuild as below.

**After a restore with an invalid language**, rebuild explicitly. The page
migration and trigger use `simple` for missing or unrecognized settings,
including `ENGLISH` and `pg_catalog.english`. PostgreSQL may previously
have stemmed words under those aliases. Switching to `simple` can change
ordinary terms or make the vector too large: the migration skips that row,
but a later write can fail. The fallback does not fix the stored setting,
reindex noncandidate pages or change the chunk trigger. Chunk writes can
still fail on an unknown name.

Avoid language changes during rollout. The new trigger also covers an old
backend's explicit index assignments, but a concurrent writer can still see
the previous language. For restore recovery, restored privileges or a
rebuild that overlapped writes, **once all backends are upgraded**, pause
edits, imports, sync and other page and chunk writes. Let in-flight writes
finish. In that quiet window, use an authenticated administrator
`GET /api/admin/settings` to read the effective `ftsLanguage`. After a bad
restore choose the intended valid language from the list above; otherwise
keep the current value. Explicitly **`PUT /api/admin/settings`** with the
same credentials, `Content-Type: application/json` and only that setting
(e.g. `{"ftsLanguage":"english"}`). An unchanged panel Save may
omit it. Wait for success before resuming writes. Unlike the migration, a
full rebuild can fail on an oversized ordinary vector, even in trash.

The row and the rebuild are **one transaction**, with `statement_timeout`
lifted for its duration (a `PG_STATEMENT_TIMEOUT` deployment would otherwise
kill a corpus-wide UPDATE deterministically) and `lock_timeout` set to 30
seconds in its place — the rebuild's own work is unbounded, but **no single
lock wait exceeds 30 seconds** (`lock_timeout` applies to every lock the
statement waits on, not only the first), so a page row held by an in-flight
edit makes the save fail and retry rather than hang on a database connection.
So the save is slow on a large corpus, and if the *database* rejects it nothing
changed: the language stays as it was and you can retry. The panel cannot tell
you *why* it was rejected — the 503 it shows is a fixed message and the driver
error stays off the wire — so the cause is in the **server log**; if that names
a lock timeout, retry when editing has quietened. If the same request also
carried other retrieval knobs, those were written before the rebuild started
and are kept — the error message says so.
It is not touched by **Reset all to defaults** in the panel — a
bulk reset of the cheap knobs must not quietly re-index your corpus back to
`simple`. Change it from its own control.

**One failure mode is not a rollback.** The rebuild is unbounded on the
database side, but the request still passes through your reverse proxy, and the
bundled `frontend/nginx.conf` closes an `/api/` response after
`proxy_read_timeout 300` (five minutes). Closing that connection does **not**
cancel the PostgreSQL statement, so a corpus whose rebuild outruns the proxy
budget reports a gateway timeout in the browser while the transaction goes on
to commit. The panel re-reads the server after any failed save for exactly this
reason: **believe the value the panel shows after the error, not the error**.
You do not have to remember that — after a failed save that carried the
language, the panel says on screen which of the two happened, because the value
it just re-read is the evidence: "the server now reports German" means the
transaction committed despite the error, and "the server still reports Simple —
the language was not changed" means it rolled back and Save is the retry. If
you front Compendiq with your own proxy and expect a rebuild longer than its
read timeout, raise that timeout before changing the language, or run the
rebuild during a window where a five-minute request is acceptable. Re-saving
the same language explicitly repeats the work. For a same-value PUT, a
matching setting cannot prove completion after a timeout: check the server
logs and retry in the quiet window with enough time for a confirmed response.

> **`FTS_LANGUAGE` is removed (#1114).** It was documented as the way to set
> this and never worked on a migrated instance: migration 049 seeds the
> `fts_language` row before the first request, so the code path that read the
> environment variable was unreachable. If your content is not English and you
> "set the language" that way, your keyword leg is still running `simple` —
> open **Settings → AI Models → Retrieval** and set it there. A leftover
> `FTS_LANGUAGE` in the environment is reported as ignored in the startup log
> and can be deleted.

### Retrieval fetch width (`rag_fetch_width`)

How many candidate rows each RAG retrieval leg (vector + full-text) pulls
before fusion and ranking, decoupled from how many results the caller gets
back (#1103). `admin_settings` key `rag_fetch_width`; **default 10** (the
legacy per-leg limit), clamped to **[10, 200]** — values below 10 or
non-numeric values fall back to the default, values above 200 are capped.
Read through a 60-second in-process cache, so a change takes effect within a
minute (immediately in the process that handled the save — see the panel
section above).

> **Do not raise this without a reranker.** More candidates is NOT more
> recall under plain RRF fusion: measured on the retrieval eval fixture,
> width 30 dropped Recall@5 from 0.88 to 0.72 while Recall@10 improved —
> deep legs let mediocre pages that match both legs outrank the best
> single-leg hit, so the right answers are in the pool but drowned in the
> top 5. The cross-encoder reranker (#1104) is the stage that turns a wide
> pool into better answers, and its rollout raises the effective width
> deliberately. On EE deployments with `rag_permission_enforcement`, a
> raised width also multiplies the per-candidate ACL checks a single search
> can perform.

### Context assembly budget (`rag_context_chars_per_page`)

How many characters of each source page's sibling chunks the AI assistant's
context window may carry, per page (#1106). The window is anchored at the
matching chunk and expands to neighbouring sections under this budget, so
the model sees contiguous prose instead of one arbitrary mid-page section.
`admin_settings` key `rag_context_chars_per_page`; **default 6000**, clamped
to **[0, 24000]** — **0 disables assembly entirely**, the kill switch for
small local models where a larger prompt costs more than the added context
buys. Roughly: the default admits ~4 typical sections per source page, and
the chat path carries 5 source pages, so raising this multiplies prompt
size accordingly (the budget includes the joiners between sections). At
the default the per-page ceiling is unchanged — chunks were already capped
at 6000 chars — so the default changes the TYPICAL prompt, not the worst
case; the 24000 cap quadruples the worst case and there is no input-side
context-window guard, so raising it is a deliberate capacity decision.
Negative values clamp to 0 (off). Read through the same 60-second cache as
the other retrieval knobs; **Settings → AI Models → Retrieval** is the write
surface (#1118).



### Knowledge-base context sanitization (always on)

All knowledge-base content entering the AI assistant's prompt — retrieved
chunks or assembled windows, and the sub-page tree — passes through the
prompt-injection sanitizer, **independent of the assembly budget above**
(setting the budget to 0 does not disable this). Runbook-shaped page
content (a line starting "System:", phrases like "act as a ...") can
therefore surface as [FILTERED] in an answer. That is the sanitizer
working on content that pattern-matches an injection, not data corruption
— the page itself is untouched, and the detection lands in the audit log
tagged `source: kb_context`/`subpage_tree` with
`contentOrigin: first_party_kb`, so it is distinguishable from an
injection attempt in the asking user's own input.

### Retrieval-confidence refuse gate (two thresholds, one per basis)

When raised above the default **0**, the AI assistant refuses to answer a
knowledge-base question whose retrieval confidence falls below the
threshold — an honest "not enough grounded context" with the closest
sources attached, instead of a low-grounded answer (#1105). Two
`admin_settings` keys, because the two confidence bases are unrelated
scales and the basis can flip per request (a rerank outage falls back to
cosine):

- **`rag_confidence_threshold`** — gates the *similarity* basis (max cosine
  over a **vector-led** returned set; also used when the rerank stage did
  not score the full set). The embedding model moves this scale.
- **`rag_confidence_threshold_rerank`** — gates the *rerank* basis (max
  cross-encoder relevance, used only when the #1104 stage scored **every**
  returned row). The provider and its normalisation move this scale — and
  for a raw-logit reranker (e.g. llama.cpp) the per-request sigmoid
  normalisation makes scores only loosely comparable across requests (the
  backend logs `Rerank scores were raw logits` whenever that regime
  applied). Prefer a calibrated reranker if you intend to gate on this
  basis; tune conservatively from your own observed distribution either way.

**Pick each number from the line under the control, not from another
deployment (#1284).** Both bases are recorded per request on
`search_analytics` (`confidence`, `confidence_basis`, `surface` — migration
098), and Settings → AI Models → Retrieval shows the observed distribution
under each threshold: `p50`, `p90` and the number of assistant questions the
two were computed over, for the last 7 days. The gate refuses when the score
is **below** the threshold, so a threshold set **at** `p50` puts about half
the questions measured on that basis below the bar and one set at `p90` about
nine in ten — the consequence a bare number never states. Read that as a
**ceiling on refusals, not the rate**: the gate stands down entirely for a
turn that is grounded some other way — an assembled sub-page tree, an
attached document, web results, or an earlier answer in the same conversation
— and those turns are recorded in the sample all the same, because the
analytics row is written during retrieval, before the refusal decision. On a
multi-turn assistant the observed refusal rate at `p50` is well under half.
The sample counts
**assistant questions only** —
`/llm/ask`, deep search included — because the gate is never consulted on a
page search; and below 30 questions the line says outright that the figures
are too few to tune against. Do not expect the two counts to add up to the
number of questions asked: a question that belongs to **neither basis** —
keyword-led results, image-only results, a pinned exact-identifier hit, or a
search that returned nothing at all — is recorded on basis `none` and appears
in **neither** distribution. On a thin corpus that last case is the largest
part of the gap. Nothing is hidden from you: neither threshold can act on
those questions, because neither scale carries a number for them (the honest
refusals that consult no threshold at all — an empty knowledge base, an
embedding outage, an image-only match — are unaffected by these knobs; the
four refusal reasons are enumerated in
`docs/architecture/09-flow-rag-chat.md`). If the readout says the
distribution could not be read, that is a failed request, not an empty
corpus — press **Retry** at
the top of the section (never reload the page: that discards every unsaved
change on the panel). If it says the distribution could not be *re*-read, the
figures beside it are real and merely not current — they are the last ones the
panel could fetch, and the same Retry refreshes them. Per-request verdicts
are still logged and traced (`rag.confidence` / `rag.confidence_basis`) for
inspecting one answer.

**An empty result set belongs to no basis, and neither knob decides it** — it
is refused *ungated*, ahead of any threshold comparison (`no_context`,
#1105), so raising or lowering either number changes nothing for it. What the
knobs can leave uncovered is a whole *basis*: on a rerank deployment with only
the similarity knob raised, steady-state (fully reranked) requests are gated
by the rerank knob, which is still 0 — raise **both** knobs for full coverage.

Each is a plain decimal in [0, 1) — `0.35`, not `1`, `0,35` or `35%`
(rejected loudly in the logs, gate stays off); 0, an absent row, or an
empty value disables that basis and leaves its confidence diagnostic-only
in logs and traces (`rag.confidence` / `rag.confidence_basis` span
attributes). Set both from **Settings → AI Models → Retrieval** (#1118),
which refuses `1` at the input rather than letting the reader discard it.
SQL still works if you prefer it: `INSERT INTO admin_settings (setting_key,
setting_value) VALUES ('rag_confidence_threshold', '0.35') ON CONFLICT
(setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value;`
(60-second read cache — takes effect within a minute).

**A threshold is tied to the model it was tuned on (#1114).** Because the
scales belong to the models, changing a model reinterprets a number you did
not touch: 0.35 tuned on `bge-m3` is a different gate on
`Qwen3-Embedding-4B`. Saving a threshold through the Retrieval panel records
the resolved provider + model beside it
(`rag_confidence_threshold_calibration` /
`rag_confidence_threshold_rerank_calibration`); the panel then compares that
record against the live assignment and shows an amber notice on that control
once they diverge, naming the old model, the live one and which scale moved.
**Nothing rewrites the threshold** — a shadow swap, its rollback and a direct
use-case re-assignment all log a warning naming both models and leave the
number exactly as you set it. Clear the notice by re-tuning the threshold
against the observed distribution shown under the control (#1284 — the old
advice was to grep your own logs). **That distribution is not filtered to the
new model**: `search_analytics` records the score and its basis but no
provider or model, so for up to seven days after a model change the window
still contains questions scored on the previous scale, and the readout says so
while the notice above it stands. Re-tune once the window has turned over, or
tune conservatively and revisit. You can also clear the notice by pressing
**Keep &lt;value&gt;** on the notice itself, which records the number you
already have against the live model. That button is the only way an untouched
threshold gets re-recorded: the panel's Save sends only knobs you actually
edited, so saving something else on this page can never quietly certify a
threshold you did not look at.

A threshold set before this shipped has no record and shows a muted
"calibration unknown" line instead — an absent record is not evidence that
anything changed. A threshold you write with SQL lands in the same state,
because only the panel's PUT records a pair. Both clear the same way: press
**Record &lt;value&gt;** on that line, which writes the number already in the
row against the live model. (Pressing Save will not do it — Save sends only
knobs you edited, which is the same rule that stops an unrelated edit
certifying a gate you never looked at.) Saving a threshold while its stage has
no model assigned (the usual case for the rerank basis — ADR-021 leaves the
stage off until a rerank provider is assigned) is recorded too, as "tuned
against nothing": it stays quiet while nothing is assigned, and turns amber the
moment you assign a reranker, because the number then gates on a relevance
scale it was never measured against.

If the server cannot resolve the model behind a basis at the moment you save —
the provider row unreadable, an enterprise LLM policy pointing at a deleted
provider — the threshold is saved and the calibration is deliberately left
exactly as it was, with `Could not resolve the model behind a confidence
threshold` in the log. An unknown is never written down as "tuned against
nothing". You are told, on screen and not only in the log: **Keep** /
**Record** answers `Could not resolve the live <basis> model — the
calibration was left as it was` instead of reporting success, and the notice
above the control says the live model could not be resolved (with a link to
the provider row) rather than claiming no model is assigned. Both of those
causes persist until you fix the provider, so pressing the button again will
not help — check the provider's API key and, on Enterprise, the LLM policy.

Never auto-refused, whatever the thresholds: questions with other grounding
that actually **materialised** (an assembled sub-page tree, successfully
fetched URLs, web results that came back, a prior substantive assistant
turn — request flags alone do not count: the "include sub-pages" toggle is
session-sticky, so as a flag it disabled refusals for a whole session even
when access to the tree was denied; when requested grounding fails to
materialise the refusal says so and names the remedy), keyword-only or
keyword-led results (no measurable signal), and empty results whenever
retrieval health could not be positively verified (embedding provider down,
corpus unembedded, or the coverage probe itself failed — an outage is not
"the knowledge base has nothing on this"). Only an empty set from
verifiably **healthy** retrieval, or a measured-weak set, refuses.

Note the coverage bar carefully: "healthy" means **≥95% of the user's
accessible pages are embedded**, measured per user over their accessible
spaces. Below that — a large space mid-import, but also the quiet steady
state of a handful of pages that persistently fail to embed — the
zero-result refusal stands down for exactly the users who can see the
under-embedded content, while weak *non-empty* sets still refuse normally.
If you set the knob at 93% coverage and test with a nonsense question, you
will get an answer, not a refusal, and the feature is not broken: the `RAG
retrieval confidence` log line carries `healthCaveat`
(`partial_embeddings`) and `embeddingCoverage` so you can see the gate
standing down and why. **The right values are deployment-specific** —
start from your logged confidence values, not from a number someone else
used.

### AI inline completion (`Settings → AI Models` and `Personal → Editor`)

Inline completion displays a short, one-line continuation as ghost text in the
article editor. It is opt-in at the deployment level: under **Settings → AI
Models → LLM providers**, assign the **Inline completion** row to a dedicated
provider and model. Leaving the row at **Disabled (no inline suggestions)** is
the server-wide off switch; it never inherits the default provider.

Choose a small, fast model. Editor requests are frequent, bypass the general
LLM queue, and are limited to 48 output tokens in full-suggestion mode or 8 in
word mode. FIM-capable coder
models (for example Qwen Coder, DeepSeek Coder, StarCoder, Codestral, or
CodeGemma families) use their fill-in-the-middle path; other OpenAI-compatible
models use chat completion. A provider shared with other use cases also shares
its circuit breaker, so a separate provider row gives stronger failure
isolation.

Each user controls the feature under **Settings → Personal → Editor**:

- **Show inline suggestions** enables or disables ghost text for that user.
- **Suggestion delay** chooses 300 ms, 500 ms, 800 ms, or manual-only requests.
- **Default mode** chooses a focused one-word completion or a full one-line
  suggestion. Existing users keep the full-suggestion default.
- **Code blocks only** suppresses suggestions in prose.

In the editor, Tab accepts the visible suggestion, Option+] on macOS or Ctrl+]
on other platforms accepts one word from a full suggestion, Escape dismisses
it, and Option+\ or Command+Shift+Space on macOS (Alt+\ elsewhere) requests one
manually. Automatic suggestions are also
suppressed during IME composition, in tables, and on coarse-pointer devices.

No prompt or completion content is written to the LLM audit log. Monitoring is
limited to aggregate request and token counters in Redis under
`metrics:llm:inline_completion`.

### Image retrieval (`Settings → AI Models`)

Pictures in your pages — architecture diagrams, screenshots, flowcharts — are
**described by a generative vision model at ingestion** into bounded, versioned
text, and that text is embedded by the ordinary text embedder as
provenance-marked chunks of the page it came from. There is **one** index, one
query embed and no third retrieval leg: the semantic and keyword legs you
already run retrieve a picture's description like any other chunk, and a
**text-only** chat model can cite the picture (ADR-027).

> **The legacy image-embedding leg is retired** (#1618 stage 2, migration 118).
> ADR-025's separate `page_image_embeddings` index, its `image_embedding` use
> case, the MRL truncation width, the **Image leg** toggle
> (`rag_image_leg_enabled`) and the image-only refusal are gone. If you are
> upgrading from an instance that had them, read
> `docs/runbooks/image-embedding-retirement.md` — it covers what the migration
> drops and how to roll it back.

**Everything here is off until you assign the model.** An instance that never
assigns `image_analysis` gets exactly today's behaviour and sends no image byte
anywhere: the assignment IS the egress control (ADR-027 D3). Operations —
assigning, probing, running the worker, re-analyzing, changing the model — are
`docs/runbooks/image-analysis.md`.

The feature spans three sub-tabs, one per question you would actually ask.

#### 1. Can it run? — `LLM providers` → the **Image analysis** row

`image_analysis` is a use case like `chat` or `embedding`, with one
difference: **it never inherits the default provider** (the `rerank` rule,
ADR-021). Leaving it unassigned is how you turn the whole feature off.

- **Assign** a provider + model and press **Save use-case assignments**. It
  needs a *generative* vision model on an ordinary
  `POST {baseUrl}/chat/completions` that accepts an `image_url` part — not an
  embeddings endpoint, and not a text-only chat host.
- **Analysis output ceiling** (`image_analysis_max_output_tokens`, Settings →
  AI Models → Workers) bounds the description each image may produce, so one
  pathological picture cannot write an unbounded chunk into a page.
- The chat row's **vision** verdict is a different question and is probed
  separately — it decides whether the *answering* model is shown the picture
  itself. Analysis runs without it.

#### 2. Is it running? — `Embeddings` → the **Image analysis** card

- **Status line** — the assigned pair, or `Not assigned — assign Image
  analysis under Settings → AI Models → LLM providers`.
- **Images analyzed** and **Pages pending** (`dirty/total`,
  `pages.image_analysis_dirty` is the queue).
- **Last run** — pages, analyzed, reused, removed, plus **Skipped:** by reason.
  Images are **skipped and counted, never resized**, and SVG and draw.io files
  are never analyzed at all.
- **Process now** drains the current backlog. **Re-analyze all** marks every
  page and re-reads its images; an unchanged image under an unchanged
  model/prompt identity is **reused**, so a re-analysis is far cheaper than it
  sounds.
- Changing the model or the prompt revision changes the recorded identity and
  re-queues the corpus; the derived chunks for a page are replaced only when
  its new description is valid, so text search never goes dark in between.

#### 3. How should it behave? — `Retrieval` → the **Image retrieval** group

| Control | Key | Default | What it does |
| --- | --- | --- | --- |
| **Images per page** | `rag_images_per_page_max` | 20 | How many of a page's images are analyzed. A cost bound: each one past it is a request. |
| **Index external images** | `rag_image_index_external` | on | Whether pictures Confluence pulled from an external URL are analyzed. |
| **Images shown to the model** | `rag_answer_max_images` | 2 | How many matched pictures are attached to the chat request. **0 is legal** and is the honest off switch. |

When `image_analysis` is unassigned the group shows a muted note and **keeps
its controls enabled** — they are settings, not actions, and configuring the
intake before assigning the model is a reasonable order to work in.

#### What a text-only chat model does

**A chat model that has not probed vision-capable never receives images,
whatever *Images shown to the model* says.** The answer is then produced from
text alone — but it is no longer produced from titles alone: the picture's
derived description is an ordinary retrieved chunk, so the assistant can answer
*about* the diagram and cite it. The answer is **unqualified**: nothing on it,
in the sources or in the screen-reader announcement says the picture itself was
withheld. That is deliberate (ADR-025 D8) — on such a deployment the notice
would appear on *every* answer, which is how a notice stops being read — and
the fact is stated exactly once, under that control.

The matched pictures appear as sources with their thumbnails, and the citation
opens the page the picture is on — the thumbnail itself is decorative, not a
link to the file. To find out whether your model can see images, look at the
chat row under **Settings → AI Models → LLM providers**: it shows the verdict,
and **Re-check** there is how a wrong one is corrected.


### Sync conflict resolution (Enterprise, v0.4+)

Confluence is the system of record for synced pages, but Compendiq supports local edits — the in-app editor, AI improve / generate / apply-improvement write-backs, and draft publishing all stamp `pages.local_modified_at` to mark the row as having unpublished local changes (CE #305). The next inbound sync pulls a Confluence-side change for that same page, and the question becomes: which side wins? The sync conflict policy answers that question per-page.

**Three policies (Settings → Knowledge → Spaces & Sync → Conflict policy)**

| Policy | Behaviour | When to use |
|--------|-----------|-------------|
| `Confluence wins` (default) | Apply the Confluence-side change; discard the local edit. Audit emits `SYNC_OVERWROTE_LOCAL_EDITS` whenever a local edit was actually present so you have a forensic record. No queue. | Compendiq is read-mostly — admins rarely edit pages locally, and Confluence remains the canonical source. The legacy v0.3 behaviour. |
| `Compendiq wins` | Skip the inbound write; preserve the local edit. Audit emits `SYNC_CONFLICT_DETECTED` with `resolution: 'kept_local'`. The local edit must be pushed back to Confluence manually (the editor's "Publish to Confluence" button) — otherwise the two systems drift further apart on every sync cycle. | Short-window edits where you definitely want the local copy to take precedence (e.g. an AI-improvement run is mid-publish and you don't want a remote overwrite to land on top of it). Use sparingly: drift compounds. |
| `Manual review` | Stash the inbound Confluence title and body in `pending_sync_versions`, flip `pages.conflict_pending = TRUE`, and surface the page in **Settings → Knowledge → Spaces & Sync → Conflicts queue** for admin review. The live row stays unchanged until the admin diff-reviews and picks. Audit emits `SYNC_CONFLICT_DETECTED` with `resolution: 'queued_for_review'`. | High-control workflows where every conflict needs explicit review (regulated documentation, contractual content). Trades sync latency for safety. |

**Important fall-through**: the policy only kicks in when there are *actual* local edits (`local_modified_at > last_synced`). If the page has no local edits, both `compendiq-wins` and `manual-review` transparently fall through to `confluence-wins` — there's nothing to preserve, so the queue isn't padded with non-conflicts and the routine sync rate isn't degraded.

**Where the policy applies**: a page's **Re-sync** / **Force re-sync** (`POST /api/pages/bulk/sync`), and the scheduled or manual space sync, including when Confluence's version of the page moved ahead of the last recorded Confluence number (see *Upstream version jumps* below). Edits made while the Confluence integration was switched off are local edits too. Under `Confluence wins` every overwrite of a local edit saves it to Version History first, whether the scheduled sync finds a newer Confluence version or the same one, or a page's Re-sync runs (see *Overwriting a local edit* below).

**Upstream version jumps (#1772)**: the policy also applies when the Confluence version moved since the last sync. On such a version jump a local rename counts as a local edit even when the body still matches Confluence; a local save that left title and body equal to Confluence's new version does not. When the version moved and the policy keeps or queues the local edit, sync also leaves the page's cached attachments alone and downloads nothing. The local edit stays in place and its counter advances only if needed to record the Confluence number. While bodies differ, later runs that fetch the page record the conflict again: one `SYNC_CONFLICT_DETECTED` per run under `Compendiq wins`, one more queued version per run under `Manual review`. Incremental runs re-fetch pages edited in Confluence during the last 24 hours. Pages with draw.io diagrams are also re-walked by the missing-attachment retry on every incremental run, so they can record the conflict twice per run and keep recording it, beyond those 24 hours, until it is resolved.

**Overwriting a local edit under `Confluence wins` (#2091)**: sync overwrites a local edit only if its version can be preserved in Version History. This holds for a scheduled sync when Confluence's version moved ahead, for one where the version did not change since the last sync (a page edited in Confluence within the last 24 hours and then locally, a full walk after a standalone period, or a page whose draw.io diagrams are re-walked on each run), and for Re-sync. Sync saves the edit in Local history and advances the live revision past it, so the saved copy appears as non-current **Local** history and an editor that opened the page before the overwrite must reload. It can reuse a body-less Local placeholder if no baseline references it, or accept an identical Local snapshot already stored. A history collision or storage error leaves the local edit in place: title, content and version stay as they were, the sync still records the Confluence version, applies the page's AI policy label and refreshes its restrictions, the page counts as a per-page failure, and no overwrite audit event is written. The log names only a fixed reason, never page content. To resolve a history collision, save the page with the Confluence integration off to give the edit a new version number. Sync re-evaluates the page the next time it is fetched. A page without a local edit is refreshed as before, with no history entry and no change to its version number.

**Rename-only conflicts under Manual review** have an empty body diff because the bodies match. New queue entries record the incoming Confluence title. The review dialog shows both titles when they differ and the deployed Enterprise API supplies the queued title. **Take Confluence** applies the queued body, version and title in one write. An entry with no queued title that Take Confluence accepts keeps the local title. An entry queued before migration 155 also predates migration 163, so its binding is unknown and Take Confluence refuses it without touching the page (see the upgrade note below). **Keep local** keeps the local title.

**Re-sync specifics**. Under **Confluence wins**, a re-sync commits the overwritten edit and its Confluence replacement together. The local revision advances past the saved edit, even when Confluence's version is equal or lower. The saved edit appears immediately as **Local** in **Version history** with its original title and body. Restore publishes it to Confluence when the integration is on and restores it locally when the integration is off. A collision with different content in Local history leaves the edit in place and counts as a per-page failure. To give the edit a new version number, save it with the integration off. Kept and queued pages count as re-synced, and the audit records who triggered the re-sync.

**Publishing after local edits**. Compendiq keeps a local revision for editing and a separate last observed Confluence version for publishing. Older pages whose provider counter was initialized from a higher local revision heal on the next scheduled fetch or **Re-sync**. A fresh fetch applies the configured conflict policy. **Confluence wins** can replace local edits. After any `Confluence wins` overwrite (scheduled sync or Re-sync), you can restore the saved Local entry and publish it using Confluence’s next version. **Compendiq wins** preserves the local edit and records the upstream number, so publishing the kept edit replaces the observed upstream content. **Manual review** queues the conflict and blocks all Confluence publishing until a reviewer resolves it. You can still save locally with the integration off.

**Resolution flow (manual-review)**

1. Sync detects a conflict; the page lands in the conflicts list.
2. Admin opens **Settings → Knowledge → Spaces & Sync → Conflicts queue**, clicks **Review** on a row.
3. The dialog shows a side-by-side / unified diff of the local body against the queued Confluence body.
4. Admin picks one of three actions:
   - **Keep local** — drop the queued Confluence version, keep the local row. Audit emits `SYNC_CONFLICT_RESOLVED_LOCAL`.
   - **Take Confluence** — apply the queued version to the live row, clear `local_modified_at`. Audit emits `SYNC_CONFLICT_RESOLVED_REMOTE`. See *Take Confluence* below for what it records and when it refuses.
   - **Cancel** — close the dialog without resolving; the queue row remains.
5. The row clears from the conflicts list; if the page had multiple queued versions, the flag stays on until all are resolved.

**Take Confluence (Compendiq/compendiq-ee#354)**

Each queued version records the Confluence binding the page had when the version was fetched. Moving a page to a local space and back, re-binding it to another Confluence page, or re-binding it to the same Confluence page ID gives the page a new binding, even when its ID and version numbers look the same.

Take Confluence applies a queued version only to the binding it was queued for. It refuses, and changes nothing, when:

- the page is in the trash (restore the page first if this version should still be applied);
- the page is no longer a Confluence page;
- the page's binding changed since the version was queued;
- the binding cannot be verified because the version was queued before this upgrade.

Each refusal message names its reason. **Keep local** (or `DELETE /api/admin/sync-conflicts/:id`) removes only that queue entry and applies none of its content; it stays available for every refused entry. If the queue lists a newer entry for the same page, that one may still be applicable. To reconcile by hand, compare the title and text shown in the dialog and check the Confluence page if needed: the dialog compares text, so differences only in markup do not show.

When Take Confluence applies a version:

- A local edit (the page was edited after its last sync) is first saved as a **Local** entry in **Version history**, and the local revision advances past it. A page without a local edit gets no new history entry.
- The page's last recorded Confluence version becomes the queued version, and the local revision never goes down. The next publish sends the version after the queued one.
- After you take an older entry while a newer one is still queued (for example 5 while 7 is listed), the page stays blocked for publishing until the remaining entries are resolved. A publish based on the older version is then refused by Confluence, because Confluence is already further ahead. The page can lag Confluence until the next sync.
- If **Version history** already holds a different Local entry with the same version number, Take Confluence refuses (`local_edit_snapshot_conflict`) and changes nothing. Use Keep local, or save the page with the Confluence integration off (which gives the edit a new version number) and take the entry again.

**Upgrade note.** Conflicts queued before this upgrade cannot be applied with Take Confluence: their binding is unknown, and the page is left untouched. Their text stays visible in the dialog for manual reconciliation; an entry queued before migration 155 has no recorded incoming title, so there is no title to compare. Keep local removes them. Nothing re-queues them automatically.

**Rolling updates.** A backend replica still running the previous Enterprise overlay applies none of these refusals and does not record the queued Confluence version. During a rolling backend update, hold Take Confluence until the old replicas have drained.

**Retention**

`pending_sync_versions` rows are pruned by the daily retention worker after `pending_sync_versions_retention_days` (`admin_settings` key, default **90 days**). Resolution deletes rows immediately, so the retention sweep only catches genuinely-abandoned conflicts. Override the default via the env fallback `RETENTION_PENDING_SYNC_VERSIONS_DAYS` (consulted only when the `admin_settings` row is absent). Clamp range: `[7, 3650]`.

**Audit trail**

Five new event types under the existing closed `AuditAction` union — query them via the standard audit-log filters:

- `SYNC_POLICY_CHANGED` — policy radio saved (metadata: `{ previous, next }`).
- `SYNC_CONFLICT_DETECTED` — emitted on every per-page conflict for the `compendiq-wins` and `manual-review` policies (metadata: `{ confluence_id, policy, resolution, sync_run_id }`). Not emitted for the `confluence-wins` no-local-edits path — that's routine sync, not a conflict.
- `SYNC_OVERWROTE_LOCAL_EDITS` — `confluence-wins` policy applied an inbound update on top of an actual local edit (metadata includes `local_modified_at` and `last_synced` so post-hoc analysis can compute the drift window).
- `SYNC_CONFLICT_RESOLVED_LOCAL` / `SYNC_CONFLICT_RESOLVED_REMOTE` — admin clicked "Keep local" / "Take Confluence" in the resolve dialog.

**Cluster-wide hot-reload**

Saving a new policy publishes on the `sync:conflict:policy:changed` cache-bus channel; every other pod re-reads from `admin_settings` and switches to the new policy on its next sync run. The change does NOT retro-apply to a sync run already in flight — that run completes under the policy it started with. This is by design: midstream policy switches would create a hybrid trail of audit events that's hard to reason about.

**Lost-update guard**

The conflict-detection branch in `sync-service.ts::syncPage` runs the inbound-update UPDATE inside a transaction that opens with `SELECT … FOR UPDATE`. Two concurrent sync runs that touch the same page now serialise on the row lock — the second caller blocks until the first commits, then re-reads and either short-circuits (the first run already applied the same content) or queues a fresh `pending_sync_versions` row reflecting the post-merge truth. Without this lock, a second concurrent run could read the same `local_modified_at` snapshot, decide independently to apply the policy-driven UPDATE, and silently clobber the first run's writes. When the Confluence version moved, the policy decision takes the same lock before the cached attachments are touched, and the later write re-reads the row under its own lock. If a local save landed while attachments were downloading, that run writes nothing and the next sync decides on the new edit.

### Editor save conflicts

With collaborative editing off, a save is refused with *Version conflict detected* when the page's title or text changed after the editor was opened. This includes a change that a Confluence sync or Re-sync applied without raising the local version number (#2175). A sync that changed only tags, the icon or an attachment does not refuse the save.

**Rolling updates.** The content check applies to an editing session that was opened on this release and whose save is handled by a backend replica running this release. A replica still running the previous release ignores the check and tests the version number only, and an editor tab opened before the update keeps the version check alone until the user reloads the page and presses **Edit** again. During a rolling backend update, an inbound overwrite that keeps the local version can therefore still be saved over until the old replicas have drained and open editors were reloaded. If a save reaches an old replica, the editor of this release sends no further save from that session and shows the same conflict message; **Reload** keeps the draft.

### Version History titles

Opening **Version History** in Confluence mode imports missing versions and
fills missing edit metadata. Existing snapshot titles and bodies are
preserved. Imported versions start with a `vN` title, where `N` is the
version number. Restoring a version with that title keeps the live title
and restores the body, including when the restore publishes to Confluence.

A genuine title that matches its own version label has the same behavior.
For example, restoring version 6 titled `v6` keeps the live title. Older
rows already labeled `vN` follow this rule too. Their original titles
cannot be recovered from the import.

### AI Review Policy (Enterprise, v0.4+)

When the AI review workflow is enabled, AI-generated output is queued in `ai_output_reviews` rather than being written straight to the page draft. A reviewer must explicitly approve, reject, or edit-and-approve each row before the proposed content is applied. Configure the policy at **Settings → AI → AI Safety → Review policy**.

**Three modes (per-action overridable)**

| Mode | Behaviour | When to use |
|------|-----------|-------------|
| `auto-publish` | Bypasses the queue entirely. AI output is applied to the draft as soon as the AI worker finishes. No audit gate, no human review. | Low-risk actions where you trust the model — typically `auto_tag` and `summary`. The fastest path; this is the legacy v0.3 behaviour. |
| `review-required` | Inserts a `pending` row in `ai_output_reviews`. The page draft is **not** updated until a reviewer approves or edit-and-approves. Audit emits `AI_REVIEW_SUBMITTED` on enqueue and `AI_REVIEW_APPROVED` / `AI_REVIEW_REJECTED` / `AI_REVIEW_EDIT_AND_APPROVED` on action. | Default for editable content actions (`improve`, `generate`, `apply_improvement`). The right balance for most teams. |
| `review-required-with-blocking-pii` | Same as `review-required`, plus: if the PII detector flagged the proposed content, the row is blocked from approval until the findings are cleared. Falls back transparently to plain `review-required` when the PII detector is disabled or absent (graceful degrade — `pii_findings_id` is nullable on the table). | Regulated content; high-stakes pages where personally identifiable data must not slip through unreviewed. Requires the `pii_detection` feature to be active for full effect. |

**Per-action configuration**

The `default_mode` applies to every action that doesn't have an explicit override. Per-action overrides let you trust low-risk surfaces while gating riskier ones in the same deployment. Example: `default_mode = 'review-required'` plus an override of `auto_tag = 'auto-publish'` and `summary = 'auto-publish'` gives you human review on Improve / Generate / Apply-improvement while letting tag-suggestion and summary land directly. Set an action's mode select to **Inherit default** to remove its override.

The closed set of actions: `improve`, `summary`, `generate`, `auto_tag`, `apply_improvement`. Adding a new AI surface requires extending the `AiReviewAction` union in both `ce/backend/src/core/services/ai-review-hook.ts` and the `per_action_overrides` Zod schema in `@compendiq/contracts/src/schemas/ai-review.ts`.

**Expiry semantics**

A pending review that nobody acts on is auto-expired after `expire_after_days` days (default 30, range 1–365). The author is notified and the proposed content is discarded — there is **no implicit auto-approval on expiry**. The expire job is a daily BullMQ scheduler tick that runs `UPDATE … SET status = 'expired' WHERE status = 'pending' AND now() > expires_at` and aggregates author notifications into a single digest per author per run.

Rejected and expired rows linger in `ai_output_reviews` for forensic review for an additional 30 days (the cleanup retention window — adjust per the data-retention policy if you have one configured), then the daily retention sweep removes them. Approved and edit-and-approved rows live for the standard audit-retention window because they're the provenance trail for content that landed on a real page.

**Reviewer-roles design**

For v0.4 the reviewer access gate is admin-only, controlled by `fastify.requireAdmin` on every queue / detail / action route in the EE overlay. The original brief proposed a per-space scope (any user with `editor` on the page's space can review), but the matching `getUserAccessibleSpaces` helper isn't wired through yet — that lands in v0.5. Until then, treat the queue as an admin tool. A dedicated `reviewer` role (separate from admin) is also v0.5+ if customer demand surfaces.

**Audit trail**

Six new event types under the existing closed `AuditAction` union — query them via the standard audit-log filters:

- `AI_REVIEW_SUBMITTED` — emitted by the EE overlay when an AI run is gated behind the review policy and a `pending` row is inserted (metadata: `{ actionType, pageId }`).
- `AI_REVIEW_APPROVED` — reviewer clicked **Approve**. The proposed content has been applied to `pages.draft_body_*`. Subsequent publish to Confluence is gated by the standard publish flow.
- `AI_REVIEW_REJECTED` — reviewer clicked **Reject**. No page mutation. Optional `notes` field surfaces in the author's notification so they can re-run with better instructions.
- `AI_REVIEW_EDIT_AND_APPROVED` — reviewer modified the proposed content before approving. Two audit rows are recorded — the original AI authorship plus the reviewer modification — preserving full provenance.
- `AI_REVIEW_EXPIRED` — daily expire job swept a stale pending row. Aggregated per-author notifications follow.
- `AI_REVIEW_POLICY_CHANGED` — admin saved a new policy via the policy tab (metadata: `{ previous, next }`).

**CE-only deployments**

In CE-only deployments the routes 404 — the overlay isn't loaded, so there's nothing to enqueue against. The CE `enqueueAiReview` hook returns `{ mode: 'auto-publish' }` and the AI surfaces fall through to their legacy direct-write behaviour. The admin tab surfaces a non-fatal "EE only" notice rather than crashing.

### PII Detection (Enterprise, v0.4+)

When the PII detector is licensed and enabled, every AI inference response is scanned for personally identifiable information before it reaches the end user. Three layers run on every inference: regex (German + generic checksum-validated rules — IBAN, credit card, DE Tax ID, DE Personalausweis, DE RVNR), Transformers.js NER (`Davlan/distilbert-base-multilingual-cased-ner-hrl`, q8 ONNX, CPU-only, multilingual — covers PERSON / LOCATION / ORGANIZATION), and an optional asynchronous LLM-as-judge for ambiguous spans. Configure the policy at **Settings → AI → AI Safety → PII detection**.

**Per-use-case actions**

The five inference call sites (`chat`, `improve`, `summary`, `generate`, `auto_tag`) each carry an independent action mode so you can be strict on Improve / Generate while staying lightweight on Auto-tag:

| Mode | Behaviour | When to use |
|------|-----------|-------------|
| `off` | Skip the scanner entirely. Output passes through with no findings recorded. | Auto-tag and other low-risk surfaces where the cost of every-call scanning isn't worth the false-positive noise. |
| `flag-only` | Run the scanner and persist findings, but pass content through unmodified. Findings appear in the LLM Audit page. | The default — gives you the audit trail without ever altering AI output. |
| `redact-and-publish` | Splice detected spans out of the output and replace each with `[REDACTED:CATEGORY]`. End users see the redacted version; findings persist for audit. | Customer-facing actions where leaks must be prevented but human review would be too slow. |
| `block-publication` | Reject the inference response with a 409 when findings are present. Integrates with the AI review queue (#120) — blocked outputs surface there for human review before reaching the page. | High-stakes, regulated content. Pair with the `review-required-with-blocking-pii` AI review policy mode. |

**Confidence threshold**

NER findings below the configured threshold (0..1, default 0.7) are dropped before policy actions apply. Higher = fewer false positives, more false negatives. Regex findings always emit `confidence: 1.0` and are unaffected.

**Asynchronous LLM-as-judge**

The optional second pass calls the configured LLM through the chosen `LlmUsecase` (defaults to `quality` — typically the cheap classification model). It runs on a low-priority BullMQ queue so it never blocks the user's request; findings are merged into the audit entry on completion. Three modes: `off` (default), `flagged-only` (only when regex+NER produced findings — minimises cost), `always` (every scan).

**Categories to flag**

Closed union of categories the scanner can emit. Uncheck a category to drop its findings before any action runs (regex still matches; the result is just discarded). Adding a new category requires extending the `PII_CATEGORIES` union in `@compendiq/contracts/src/schemas/pii-policy.ts`.

**Cluster-wide hot reload**

Saves publish on the new `pii:policy:changed` cache-bus channel; other pods invalidate their cached policy view within ~1 s. No restart required.

**Audit trail**

Every PUT emits `PII_POLICY_CHANGED` with the previous and next policy in metadata. Per-finding `PII_DETECTED` events are emitted by the inference call sites and queryable via the standard audit-log filters.

**Air-gapped deployments**

The EE Docker image bundles the NER model (`/app/.cache/huggingface`, ~67 MB) at build time so the runtime never reaches `huggingface.co`. Set `PII_SCANNER_NO_REMOTE=1` to fail loud if the bundle is missing rather than silently re-downloading. Honours `TRANSFORMERS_CACHE_DIR` / `HF_HOME` for operators relocating the bundle.

**CE-only deployments**

In CE-only deployments the `GET`/`PUT /api/admin/pii-policy` routes 404 — the EE overlay isn't loaded. The admin tab surfaces a non-fatal "API not registered yet" notice rather than crashing, mirroring the IP allowlist / webhooks / AI review tabs.

### Compliance Reports (Enterprise, v0.4+)

When the `compliance_reports` feature is licensed and enabled, admins can self-serve evidence packets for SOC 2 Type II and ISO 27001:2022 audits at **Settings → Governance → Data & Compliance → Reports**. Each report produces a ZIP containing a PDF cover sheet (with a SHA-256 integrity hash of the CSV body) and the CSV evidence body. Generation is recorded in the audit log under `ADMIN_ACTION` with `action: 'generate_compliance_report'` for chain-of-custody.

**Customer model**

The buyer is the customer's IT or security manager — not the auditor. The reports are designed to be generated by an admin and handed to a Big Four (or smaller) auditor as evidence, not consumed inside an audit firm's tooling. Output is intentionally portable (PDF + CSV) rather than tied to a specific GRC platform.

**The seven reports**

| # | Report | id | SOC 2 | ISO 27001 | What it attests |
|---|--------|-----|-------|-----------|-----------------|
| 1 | **User Access Report** | `user_access` | CC6.2, CC6.6 | A.5.15, A.5.18 | Per-user identity, lifecycle (`created_at`, `last_login_at`, `deactivated_at`), current role + group + space-role assignments, and login activity in the reporting window. |
| 2 | **Privileged Access Report** | `admin_actions` | CC6.3 | A.8.2 | Every admin-role action in the reporting window — every privileged operation captured by the `ADMIN_ACTION` audit event. |
| 3 | **Content Modification Report** | `sync_data_flow` | — | A.8.15 | Per-page create / update / delete / restore / move / reorder / draft-publish events plus the three bulk umbrella actions (tag, tag-replace, permission). One row per request for bulk events; per-page rollup lives in `metadata.bulkIds`. |
| 4 | **Authentication & Session Report** | `auth_session` | CC6.1, CC7.2, CC7.3 | A.8.16 | Logins (success + failure with `auth_method` and `failure_reason`), logouts, token refresh / family revocation, session create/revoke, password resets. MFA columns are reserved (MFA is v0.5+). |
| 5 | **LLM Usage & Safety Attestation** | `ai_usage` | CC6.7 | A.8.15 | Per-call attestation with the P0f safety flags (`prompt_hash`, `prompt_injection_detected`, `sanitized`). **Plaintext prompts and responses are NEVER exported** — only the SHA-256 fingerprint. |
| 6 | **RBAC Change Log** | `rbac_changes` | CC6.3 | A.5.18 | Every RBAC mutation: role grants/revokes, group lifecycle + membership, space access, page-level ACEs, page-permission inheritance toggles. |
| 7 | **Data Retention Attestation** | `data_retention` | — | A.8.15 | Every retention-pruning sweep (`RETENTION_PRUNED` audit event) with the table touched, rows pruned, and retention window applied. Includes zero-row heartbeat sweeps so a clean window proves the cron ran. |

**Generating a report**

1. Open **Settings → Governance → Data & Compliance → Reports**. The tab is admin-only and gated on a valid Enterprise license with the `compliance_reports` feature.
2. Pick a from / to window. The default is the last 30 days ending today (00:00 local). Inline validation rejects `from >= to`, `to` more than 24 hours in the future, and `from` more than 10 years in the past — the same bounds the backend orchestrator enforces.
3. Click **Generate & download**. The browser downloads a ZIP named `compliance-<id>-YYYY-MM-DD.zip`. The success toast surfaces the first 12 characters of the cover sheet's SHA-256 hash for at-a-glance verification.

Each card lists the SOC 2 / ISO 27001 control mapping for the report inline so the right evidence packet can be picked without consulting a separate mapping document.

**Plaintext-safety contract for Report 5**

Report 5 reads from the `llm_audit_log` table but its SQL `SELECT` lists 14 explicit columns — `input_text`, `output_text`, and `input_messages` (the columns EE deployments use to optionally store full prompts when `admin_settings.llm_audit_full_text` is enabled) are **not** projected. Defence-in-depth runs in three layers:

1. The report module's `SELECT` is explicit; no `SELECT *`.
2. The orchestrator's CSV writer enforces a `FORBIDDEN_CSV_COLUMNS` deny-list that includes `password_hash`, `pat_encrypted`, `oidc_secret`, `webhook_secret`, `signing_key`, `jwt_secret`, `input_text`, `output_text`, `input_messages`. Any column matching the list throws — and the thrown error message never echoes the offending cell value (no log leak).
3. Every report module declares its column set up front (via the `ReportData.columns` array); the writer asserts that no row introduces a column outside the declared set.

Auditors receive only the SHA-256 `prompt_hash`. To pivot from a hash back to the original call (e.g. during incident investigation), use the same hash on the LLM Audit page (**Settings → AI → AI Safety → Audit log**) — that page is gated separately by the `llm_audit_trail` feature and may surface plaintext if `llm_audit_full_text` is on.

**PDF cover sheet integrity**

Every cover sheet prints the SHA-256 of the CSV body bytes and the byte-length. The same hash is also returned in the `X-Report-Sha256` response header for callers verifying the download programmatically. There is no PDF/A signing in v0.4 — the integrity model is "the hash is on the cover, the cover is in the ZIP, the ZIP is the evidence packet." Customers who require a digital signature (Adobe Sign, DocuSign) can sign the ZIP themselves; the v0.5 roadmap evaluates ETSI PAdES-LT signing of the cover.

**Audit-log gap caveats**

Each report's cover sheet prints any caveats discovered at generation time. Common cases:

- **Audit log is empty** — the database has no audit rows at all. The report is empty for any window. Investigate whether audit-event capture is active.
- **Audit log earliest entry is after window start** — the retention policy pruned older audit rows. The report covers only the visible portion of the window.
- **Pre-P0f rows in window (Report 5)** — when migration 073 (introducing `prompt_hash` / `prompt_injection_detected` / `sanitized`) landed mid-window, rows from before the migration carry NULL `prompt_hash` and FALSE safety flags by default. The caveat tells auditors to read those as "not attested" rather than "no incidents".
- **No retention-pruning rows (Report 7)** — the window contains no `RETENTION_PRUNED` audit events but the audit log itself is non-empty. Either the retention worker did not run, or it ran without emitting heartbeats. The cover flags this as a finding-class signal.
- **MFA not yet implemented (Report 4)** — the columns for `MFA_ENROLLED` / `MFA_DISABLED` are reserved in the audit-action union but no emitter writes them yet (MFA ships in v0.5+). The caveat suppresses itself once the first real MFA row is observed.

**Bulk audit-volume bound (Report 3)**

`BULK_PAGE_TAGGED`, `BULK_PAGE_TAGS_REPLACED`, and `BULK_PAGE_PERMISSION_CHANGED` emit one umbrella row per request, NOT one row per affected page (per epic v0.4 §3.6 / R8). The per-page rollup lives in `metadata.bulkIds` + `metadata.affectedCount`. Auditors needing per-page granularity for a bulk event must dereference `metadata.bulkIds`. Page-permission ACE events (`ACE_GRANTED` / `ACE_REVOKED` / `PAGE_INHERIT_PERMS_CHANGED`) live in Report 6 (RBAC Change Log) and are deliberately not duplicated in Report 3.

**v0.4 scope deferrals**

- **Confluence sync-history attestation** (originally part of Report 7's scope, P0e) — deferred to v0.5. The `confluence_sync_history` table does not yet exist in CE; the cover sheet documents this scope boundary so an auditor doesn't infer it as a coverage gap. Sync-related events (`SYNC_STARTED`, `SYNC_COMPLETED`, `SYNC_CONFLICT_*`) appear in the general audit_log and can be cross-referenced separately during audit prep.
- **Per-call PDF/A signing** — deferred to v0.5 (see above).
- **Auditor-facing read-only role** — the v0.4 access gate is admin-only. A separate `auditor` role that can generate reports without other admin powers is on the v0.5+ roadmap if customer demand surfaces.

**Audit trail**

Every generation emits `ADMIN_ACTION` with metadata `{ action: 'generate_compliance_report', reportId, rangeFrom, rangeTo, rowCount, csvBytes, pdfBytes, zipBytes, sha256 }`. Row content is never logged — only the artefact's hash and byte sizes — so an admin running 100 reports does not bloat the audit log or leak content into operational logs.

**CE-only deployments**

In CE-only deployments the `/api/admin/compliance-reports` and `/api/admin/compliance-reports/generate` routes 404 — the EE overlay isn't loaded. The Settings → Governance → Data & Compliance → Reports tab is hidden by the `requiresFeature: 'compliance_reports'` filter on the tab list; for a defence-in-depth direct URL navigation, the tab itself surfaces an "EE license required" panel.

### Monitoring (OpenTelemetry)

| Variable | Default | Description |
|----------|---------|-------------|
| `OTEL_ENABLED` | `false` | Set to `true` to enable OpenTelemetry tracing |
| `OTEL_SERVICE_NAME` | `compendiq-backend` | Service name reported to the OTLP collector |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | *(none)* | OTLP collector endpoint (e.g., `http://localhost:4318`) |

When tracing is enabled, every outbound LLM call additionally emits a custom
span (`llm.chat`, `llm.stream_chat.dispatch`, `llm.embeddings`,
`llm.list_models`) tagged with the provider id and model, covering queue wait
plus the upstream request. See `docs/PERFORMANCE.md` → "OpenTelemetry Tracing"
for the full span reference.

### Docker Compose Only

| Variable | Default | Description |
|----------|---------|-------------|
| `HOST_CA_BUNDLE_PATH` | *(none)* | Existing host PEM file, required only with `docker/docker-compose.corporate-ca.yml`; see the [private-CA guide](integrations/self-signed-tls/README.md). |

The base Compose deployment uses image trust without a host CA mount. Existing
manual deployments using the former `HOST_CA_BUNDLE_PATH` and
`CONTAINER_CA_BUNDLE_PATH` settings must opt into the override to retain private
trust. The old container path setting is no longer used.

## Upgrade Procedure

### Before upgrading Getting Started saves: no mixed backend writers (#2228)

Do not overlap old and upgraded writers, even during a rolling or blue-green
update. Complete the steps below **before starting an upgraded backend**,
including with `docker compose up -d` during password rotation. Even the
unchanged web app can cause an upgraded backend to write guide ordering data.

Stop sending work to the old backends. Complete any required
[page-write recovery](#immutable-page-baseline-foundation) on the old release
without user traffic, then drain and fence the last recovery backend too.
Before **starting the upgrade or migration 171**, verify that all old requests and jobs
have drained, all old database sessions and transactions have ended, and
every old writer has been removed, including stamp-aware backends without
recovery support. Neither a shutdown grace period, the migration lock nor a
`pg_stat_activity` check alone proves this. Admit only upgraded writers and
upgrade all readers before clients opt in to ordered saves. Verify the actual
synced CE revision before any separate opt-in on another distribution.

**Ordering needs a separate traffic drain (#2237).** Before serving the
current web app, which uses ordered saves, retire old tabs and offline producers, prevent
retries and positively drain or fence untagged writes through ingress,
proxies, queues, servers and open transactions. A GET, timeout or browser
data wipe cannot prove this. Recovery protects one signed-in ordered client
against earlier ordered sends, not against other devices or untagged saves.

**After any guide recovery, never roll back to a build without recovery
support (#2237), even for page recovery.** Keep old writers fenced and
roll forward to recovery-capable readers and writers. The older #2231
server understands stamps, but its strict parser rejects the retained
recovery marker. Affected settings GETs omit `guideStamp`. Saves with
`dismissed` or `completedAt` return 409 `guide_state_invalid`. The current
web app refuses to save those choices without a valid stamp. A
milestone-only patch cannot clear the marker. Never strip metadata or
assume traffic has drained.

Never run stamp-unaware writers over stamped data, even for page recovery.
They can change visibility without updating the order, and not every
mismatch is detectable. If writers overlap, stop writes and reconcile
affected rows and outstanding traffic under quiescence, or use a separately
authorized consistent restore with stale retries fenced. Never reset
metadata. See
[Ordered Getting Started saves](API.md#ordered-getting-started-saves).

### Breaking change: `FTS_LANGUAGE` is removed

The keyword-index language is now set **only** in
**Settings → AI Models → Retrieval**. Delete `FTS_LANGUAGE` from your
environment and `docker/.env`; a leftover value is reported as ignored in the
startup log.

This one needs a look even if you never set the variable *deliberately*,
because it never took effect: migration 049 seeds the `fts_language` row before
the first request, so the code path that read the environment was unreachable.
**If your content is not English, your keyword leg has been running `simple`
— no stemming, no stop words — whatever the variable said.** Open the panel,
set the language most of your content is written in, and Save; the save
re-indexes the whole corpus inside the request, so read
[Keyword index language (`fts_language`)](#keyword-index-language-fts_language)
first if your corpus is large.

### Breaking change: `POSTGRES_PASSWORD` / `REDIS_PASSWORD` are now required

`docker/docker-compose.yml` no longer ships the `changeme-postgres` /
`changeme-redis` default passwords — `docker compose up` refuses to start
until both variables are set (in `docker/.env` or exported in the
environment).

**Important:** PostgreSQL bakes the password into the `postgres-data`
volume when it is first initialized. Setting a *new* `POSTGRES_PASSWORD`
on an existing install does **not** change the password inside the volume —
the backend will fail to authenticate and crash-loop.

Pick one of the following when upgrading an existing install:

- **Option A — keep the existing credentials.** Set the variables to the
  values your volumes/containers were initialized with. If you previously
  relied on the defaults, that is:

  ```bash
  # docker/.env
  POSTGRES_PASSWORD=changeme-postgres
  REDIS_PASSWORD=changeme-redis
  ```

- **Option B — rotate properly (recommended).** Change the live Postgres
  password first, then update the env and recreate:

  ```bash
  # 1. Generate a URL-safe password (avoid base64: '/', '+', '=' break
  #    the POSTGRES_URL/REDIS_URL interpolation)
  openssl rand -hex 24

  # 2. Change the password inside the running Postgres
  docker compose -f docker/docker-compose.yml exec postgres \
    psql -U kb_user -d kb_creator \
    -c "ALTER USER kb_user WITH PASSWORD '<new-password>';"

  # 3. Set POSTGRES_PASSWORD=<new-password> in docker/.env, then
  docker compose -f docker/docker-compose.yml up -d
  ```

  Redis needs no in-place step: `requirepass` comes from the container
  command line (no state in a volume), so setting a new `REDIS_PASSWORD`
  and running `up -d` re-creates it with the new password.

### Behaviour change: version restores to Confluence follow no redirect (#2146)

Until now every request to Confluence followed redirects, so a connection
whose stored URL only works through one (`http://` that redirects to
`https://`, an old host name, a moved context path) worked everywhere. A
version restore to Confluence no longer follows a redirect, because what it
sends is bound to the address of the connection. Such a connection keeps
syncing and saving, but every restore to Confluence is refused until the
stored URL is the final address. Check the connections of your users before
or after the upgrade; see
[A version restore is refused because the Confluence address redirects](#a-version-restore-is-refused-because-the-confluence-address-redirects).

### Before the upgrade to parse5 8.1: settle pending page writes (#2221)

Reconcile every pending version restore, relocation and page creation on the
current release first. On a few rare pages the new HTML parser makes a later
recovery impossible, which leaves the page blocked. The procedure stands beside
the recovery codes under
[Immutable Page Baseline Foundation](#immutable-page-baseline-foundation).

### Docker Compose Upgrade

1. **Pull the latest images:**

   ```bash
   docker compose -f docker/docker-compose.yml pull
   ```

2. **Restart services:**

   ```bash
   docker compose -f docker/docker-compose.yml up -d
   ```

   Database migrations run automatically on backend startup. No manual migration steps are required.

3. **Verify the upgrade:**

   ```bash
   curl http://localhost:8081/api/health
   ```

### From Source

1. Pull the latest changes:

   ```bash
   git pull origin dev
   npm install
   npm run build
   ```

2. Restart the services. Migrations run automatically.

## Immutable Page Baseline Foundation

The #275 foundation stores a canonical manifest, independent retained copies of
referenced media, and append-only freeze/thaw evidence. CE provenance is a
`manual_assertion`: optional reported signatories and references are
caller-supplied assertions, not authenticated approval or a cryptographic
signature. Signed governance, independently trusted keys, and evidence reports
belong to #278; the shared UI belongs to #277. The #276 enforcement dependency
must land first, so creation is deliberately off in this release.

Published evidence has no product TTL, ordinary-retention deletion, capacity
eviction, or delete API. Thaw unlocks the live page but retains its old
baseline. Evidence also survives page and actor deletion: live foreign keys may
become null while original page identity and actor display snapshots remain.
Old page history and media URLs do not become an evidence back door after
deletion; they return not found. Deleted-source evidence is available only to an
active system administrator through the baseline-ID admin routes.

Freeze preview/manual freeze requires current page access plus system-admin,
space `manage`, or standalone-page ownership. Thaw is narrower: current page
access plus system-admin or space `manage`; owner-only thaw is not allowed.
Ordinary page history redacts reported signatory emails, while the system-admin
evidence response may contain the stored caller-reported email. A UUID or digest
never grants access.

Interrupted writers never expire by heartbeat or TTL. One exception is
deployment-scoped: the version upgrade that applies migration 152 first retires
every pre-upgrade writer epoch itself (migration 151b) — closing its write gate,
fencing only epochs that dispatched no effect, and leaving started unknown work
pending for a termination-verified fence. Recovery of those remaining intents
is active system-administrator work through `/api/admin/page-write-recovery`: quiescence
must reach the process that owns the runtime ID, fencing accepts only an exact
owner acknowledgment, server-proven no-start state, or independently verified
local process termination, and outcome reconciliation uses trusted
kind-specific server code. There is no caller-supplied proof or force-clear
route. An unversioned remote write with an unknown result stays unresolved.
Quiescence waits across successful multi-stage writer gaps through final
settlement; it is not a timeout-based cancellation. Conditional Confluence
recovery reads exact provider history and atomically publishes the matching
local content and completion metadata before clearing the intent. It never
reissues an unknown remote mutation.
A version restore reserved by this release publishes from the inputs pinned
beside its intent (`page_restore_recovery_inputs`; page content at rest,
included in backups, removed when the intent settles), so recovery reproduces
the reserved bytes whatever the live page holds by then (#2146). Three
refusals leave such an intent pending and publish nothing:
`intent_restore_evidence_unavailable` (the pinned row is gone and the
reserved bytes cannot be reproduced; do not delete rows of that table),
`intent_restore_destination_changed` (the original writer's Confluence URL,
or `CONFLUENCE_DOCKER_HOST`, no longer leads to the server the restore read
from; restore that connection and retry, nothing was read from the other
server) and `intent_restore_target_changed` (the history row or a pinned
input no longer reproduces the digest). A backend of the previous release
refuses these intents with `intent_restore_derivation_unsupported` before it
takes ownership; recover them on a backend of this release.
Recovery itself belongs to the process performing it: quiescence waits for its
verification, repair and settlement. If that process dies, fence its new runtime
ID before retrying. A failed provider read after an acknowledged page PUT keeps
the acknowledgment and retries only observation/local publication, never PUT.
Committed local changes and hard deletes also retain cache-publication work
through Redis outages; the worker retries it after Redis returns.

**Settle pending page writes before the upgrade to parse5 8.1 (#2221).** The
release that brings parse5 8.1.1 (GHSA-wp8c-jm64-5g84) keeps the format of
stored pages and of what is sent to Confluence, but its HTML parser reads some
rare inputs differently. Known examples: an encoded carriage return (`&#13;`)
between table tags or before the first element; four or more identical
formatting elements (such as `<strong>`) nested inside one of the same name
that has other attributes; `template` content in SVG and some malformed SVG or
MathML. In three more cases it reads the same document but reports other source
positions, which the recovery of details an older sync left out of a version
(code-block titles, status options, link targets) uses, with the same outcome:
attributes written without a space between them, text before an unfinished tag
at the end, and a character such as an emoji after `<pre>` and a CR LF line
break. Such a page may be updated once by the next sync. A page write that is
still pending across the upgrade can no longer be recovered on the new release
if its page holds such an input:

| Pending write | Answer of the reconcile request |
|---|---|
| Version restore | 409 `intent_restore_target_changed` |
| Relocation | 409 `intent_terminal_evidence_mismatch` |
| Page creation in Confluence | 409 `intent_local_identity_changed` |

A refusal publishes nothing and sends nothing again, but the intent stays
pending and the page stays blocked locally. For a restore, Confluence already
holds the restored version. Pending writes do not settle by themselves; only an
administrator recovers them. Therefore, before the upgrade and with the current
release:

1. Drain and fence each old backend as described in
   [Preferred: owning-process quiescence](runbooks/immutable-page-baselines.md#preferred-owning-process-quiescence).
   A quiesced process accepts no new work, so keep one restarted or additional
   backend of the current release for step 3, without user traffic.
2. List what is pending with `GET /api/admin/page-write-recovery`.
3. Reconcile every listed restore, relocation and creation with
   `POST /api/admin/page-write-recovery/intents/<intentId>/reconcile`, see
   [Reconciling a fenced intent](runbooks/immutable-page-baselines.md#reconciling-a-fenced-intent).
4. When the list holds none of them, drain and fence that backend too, then
   upgrade.

If a write was left pending and is refused with one of these codes on the new
release, the attempt has already made the new backend its owner. It can then
only be recovered on a backend of the previous release, after the new runtime
is fenced. This way back has not been rehearsed. A database migration may
rule it out, and fencing does not permit an old backend to run over stamped
Getting Started data (see [Upgrade Procedure](#upgrade-procedure)). The
three codes have other causes as well, so check those first.

To estimate the carriage-return case before the upgrade, count the rows that
hold such a reference anywhere (an upper bound; the other cases cannot be found
with a query). HTML also accepts the reference without its semicolon, so the
second pattern does not require one:

```sql
SELECT count(*) FROM pages WHERE body_storage ~ '&#(0*13|[xX]0*[dD]);';
SELECT count(*) FROM page_versions
 WHERE body_html ~ '&#(0*13([^0-9]|$)|[xX]0*[dD]([^0-9a-fA-F]|$))';
```

Migration 167 of this release adds a nullable column to `page_versions` and
its CHECK constraint (`page_versions_source_storage_sha256_check`) as
`NOT VALID`: the upgrade takes its exclusive lock on the history table for a
catalog change only and does not scan the table, however much history there
is, and the check applies to every row written afterwards. Nothing is
validated later and nothing needs to be: every row that existed before the
upgrade holds NULL, which satisfies the check. The constraint therefore
shows as not validated in `pg_constraint`. An operator who wants it marked
valid can run `ALTER TABLE page_versions VALIDATE CONSTRAINT
page_versions_source_storage_sha256_check` at a quiet time; that scans the
table once without blocking reads or writes.

The complete activation, storage, canonical digest, capacity, API, recovery,
and backup procedure is
[`docs/runbooks/immutable-page-baselines.md`](runbooks/immutable-page-baselines.md).

## Attachment Storage & Orphan Sweep

`ATTACHMENTS_DIR` (default `data/attachments`) holds two stores that grow with
use: the Confluence cache `<confluence_id | page id>/<file>` (synced
attachments, pasted images — standalone pages key by numeric id, so the
keyspace is shared with Confluence ids) and the local store
`local/<page id>/<file>` (draw.io saves and relocated pages, with metadata
rows in `local_attachments`). Page deletes clean their own pages. A sync that
brings in a newer upstream version removes the cached files that version
references (so they are fetched fresh) and the ones nothing references, but
keeps images still named by the page's draft, body or version history.
Everything else is covered by the observability card and the sweep shipped in
#1349. A third entry, `page-icons/<page id>/<sha>.<ext>`, is a **separate
store** for uploaded page marks: it is reserved by name, never walked and never
swept. Those files *are* reconcilable — for `icon_kind = 'image'` the page row's
`icon_value` is the sha that names the file — but they are deliberately out of
scope for #1349, because they are the only copy of an uploaded mark and a wrong
verdict there is unrecoverable rather than a re-fetch. Removal is therefore
event-driven, and since #1349 **every** permanent delete performs it: unsetting
or replacing an icon deletes the old file, a standalone hard delete or trash
purge removes the icon directory beside that page's attachment directories —
the icon *unconditionally*, because `page-icons/<pk>/` is keyed by `pages.id`
alone and no other page can own it, while the attachment directories follow the
per-store rules stated further down — and a Confluence page that is
hard-deleted (singly or in bulk), purged from the trash after its 30-day
window, or removed with its space by **Unsync** does the same.
"Unconditionally" is about *ownership*, not timing: each of those removals runs
only once the row-deleting transaction has committed. If that local cleanup
fails after the page is already gone in Confluence — the row survives, hidden
and soft-deleted, for the 30-day trash purge to collect — the mark stays on
disk with it and goes when the purge removes the row.
A *soft* delete deliberately does not: a trashed page is restorable and its
mark is its own content, not a re-fetchable cache.

**Where:** Settings → Knowledge → Spaces & Sync → **Sync schedule**, in the
**Attachment storage** card (admin only; the wrapper opens on its Spaces tab,
so the sub-tab hop is part of the path). The card shows per-store bytes / file / directory counts and the
last sweep summary, read from a persisted record — the figures are as fresh as
the last **completed** walk (they carry a "Measured … ago" date; a refused or
failed run leaves them standing rather than clobbering them with its own
partial view), and **Dry run** is how you refresh them.

**How to run a sweep:**

1. Press **Dry run**. It walks both stores, measures them, and lists orphan
   candidates without touching a single file. On a large corpus this takes
   minutes; the card polls until it finishes.
2. Review the candidates. The card's **Show the N candidates** disclosure
   lists them — store, key, filename, whole-directory vs single-file, and
   bytes — up to a bounded sample (the heading says so when the run found more
   than the sample holds). `GET /api/admin/attachments/sweep` returns the same
   sample if you would rather script the review.
3. Press **Delete orphans** and confirm. The live run re-walks and re-checks
   every candidate at delete time — it never trusts a stale dry-run list. When
   it finishes, the card's figures are the tree as it stands **after** the
   delete, so what it just removed no longer shows as a candidate.

**What is deleted:** only files that (a) sit in a directory whose key matches
no page row at all — including soft-deleted/trashed pages and folders, which
all count as owners — or (b) *meet* their store's per-file test. That test
differs by store. In the **Confluence cache** a per-file candidate must be an
*image-like* file referenced by **no body text anywhere**; a non-image cached
attachment there is skipped on type before anything else is checked. In the
**local store** there is no type filter: a per-file candidate is any file with
no `local_attachments` row that is also referenced by no body text anywhere.
In normal operation the row is what protects local files of every type: every
local writer pairs the file with its row on its success path, so the two rules
land in the same place. The exception is debris — bytes a Confluence-to-local
move stages *before* the transaction that inserts their rows, whose
compensating cleanup is best-effort — and collecting that debris, of any type,
is precisely what this sweep is for. Either way the local test is a row check,
not a type check.
"Referenced by no body text anywhere" means the same thing in both stores:
every page's `body_html`, draft and storage format (live and
trashed), every retained version, every pending sync version, every template,
every comment and every saved AI conversation (#1361 persists a matched
image's URL per assistant turn) feed one global keep-set per store, because
attachment URLs are copied verbatim between bodies. The keep-set outranks the directory
verdict too: a pageless directory that still holds even one referenced
filename is skipped whole and reported as *keep-protected* rather than
deleted, so a referenced file is never removed at either level. A pageless
directory that holds **sub-folders or links** is likewise never judged:
attachment directories are flat by construction, so anything under a key-shaped
name that is not a plain file — a nested tree, a symlink — is something the walk
cannot measure, and the card reports it instead. Nothing younger than **24 hours** is ever
a candidate (paste and sync both write files before the referencing row
exists); the card says how many candidates are waiting out that window, so a
freshly-emptied store does not read as a clean one. Non-image attachments
cached from Confluence (PDFs and other lazily fetched files) are never
*per-file* candidates: the Confluence cache's type filter skips them before
anything else is checked. That exemption is per-file only, and it belongs to
one store. It does **not** override rule (a) — a directory whose key matches
no page row is judged and removed **whole**, taking any non-image file inside
it — and it does not extend to the local store, where a row-less file of any
type is judged.

**An image attached to a live Confluence page but embedded in no body is
treated as cache** and may be removed — the attachments macro and the article
view fetch attachments lazily through `GET /api/attachments/:pageId/:filename`,
which caches whatever filename it was asked for, and nothing in the corpus
references those files. Removing one costs a re-fetch from Confluence the next
time it is viewed, not the file: Confluence remains the copy of record.
(A non-image attachment on that same path sits under that same live page, so
the per-file type filter excludes it and a cached PDF is left alone.) Locally
uploaded images are a different matter and are protected by their
`local_attachments` row.

`local_attachments` rows whose file is missing on disk are
**counted, never deleted** — a mis-mounted `ATTACHMENTS_DIR` must not wipe the
metadata. Files the sweep deletes take their `page_image_analyses` rows with
them and the owning pages are re-queued for image analysis.

A directory whose name is not a usable attachment key — `tmp.12345/`,
`12345 (copy)/`, anything a person or another tool left under
`ATTACHMENTS_DIR` — is never opened, never judged and never removed. It is
also not *measured*, so its bytes are missing from the per-store figures; the
card says how many such directories the walk stepped over, so a store carrying
a large one does not silently under-report its size.

**The keep-set rule belongs to the sweep, not to the delete routes.** A
permanent page delete removes that page's directories directly (that is the
leak the sweep does not have to converge), and that removal consults no
keep-set: `local/<pk>/` and `page-icons/<pk>/` go unconditionally, and
`<pk>/` in the shared Confluence-style tree goes only when no page claims
that `confluence_id` and the directory has aged past a 5-minute grace. So if
you copy editor HTML containing an image out of one standalone page into
another and then permanently delete the *source* page, the copy loses its
picture. Nothing in the product duplicates pages, so this needs a deliberate
copy/paste between two pages to reach; if you rely on that pattern, re-upload
the image into the page that keeps it rather than pasting its URL.

**Refusals:** any run refuses when the attachments root is missing or
unreadable, and a live run stands a store down when it has zero files on disk
while the database still references it — the signature of an unmounted volume.
That verdict is **per store**: with both stores anomalous the run refuses
outright, and with only one the run completes, sweeps the sound store and
names the skipped one in an amber note on the card (otherwise an instance
whose re-fetchable Confluence cache is legitimately empty could never clear
its local orphans, which are not re-fetchable). Nothing is ever deleted on the
strength of a missing directory alone.

**Bookkeeping:** the sweep is single-flight (worker lock
`attachment-sweep`), manual-only (no schedule), admin-rate-limited, and every
run — dry runs included — emits a `RETENTION_PRUNED` audit event on
`attachments_orphan_sweep` with counts by reason class, so the Data Retention
Attestation report (Report 7) covers it. That report's *table* and *rows
pruned* columns read the event's `table` / `rows_pruned` keys, which name the
one **table** this sweep prunes rows from — `page_image_analyses` — and the
row count it removed there. Files are not rows: what was deleted on disk is in
the same event's `files_pruned` / `directories_pruned` / `bytes_pruned`, beside
`dry_run`, which is what tells a heartbeat from a real prune. No retention
window is reported because there is no retention policy here (Phase 3 was left
out on purpose); the only time rule is the fixed 24-hour mtime grace. API:
`GET /api/admin/attachments/stats`, `GET|POST /api/admin/attachments/sweep`
(body `{ "dryRun": true|false }`).

## Backup Strategy

### In-app encrypted backup (#1420)

Settings → **Backup & Recovery** (admin) streams a gzip+AES-256-GCM archive of
`pg_dump -Fc` plus `ATTACHMENTS_DIR`. Before it enumerates attachment files,
the exporter opens a read-only repeatable-read PostgreSQL transaction, exports
its snapshot, and passes that snapshot to `pg_dump`. It keeps the exporting
transaction open until `pg_dump` has exited, then closes and returns the pooled
connection. Backup generation remains constant-memory: the backend does not
buffer a complete dump, attachment, or archive, and it does not report success
until `pg_dump` closes with exit code `0`.

Immutable page baselines require the database records and
`ATTACHMENTS_DIR/page-baselines/` bytes as one recovery set. The in-app backup
includes both because it walks the complete attachment root. A manual
database-only dump or attachment-volume-only copy is not complete baseline
evidence; stop application writers and capture both together. See the
[immutable baseline runbook](runbooks/immutable-page-baselines.md#backup-and-restore)
for restore verification.

- **Download:** the authenticated admin request creates a 256-bit Redis ticket
  with a 30-second TTL, then the browser performs native navigation to the
  returned same-origin URL. That redemption route is intentionally public
  because navigation cannot attach the admin access-token header; the random
  ticket is the bearer capability, is consumed atomically on the first GET,
  and returns `404` after use or expiry. The ticket contains no backup bytes,
  never places a passphrase in the URL, and the browser never buffers the
  archive in a `Blob`. Passphrases must be at least 12 characters and use
  PBKDF2-SHA256 (600,000 iterations). If `BACKUP_ENCRYPTION_KEY` is set
  (at least 32 bytes), downloads can omit the passphrase.
- **S3:** only publicly reachable HTTP(S) S3-compatible endpoints are
  supported. Loopback, private, link-local/cloud-metadata, internal-hostname,
  and DNS-to-private destinations are rejected, even if another feature
  allowlisted the origin; the final path-style or virtual-host request URL is
  checked again immediately before network I/O. Path-style addressing remains
  available for public S3-compatible services. Access and secret keys are
  encrypted at rest with `encryptPat`, and one failed settings write rolls the
  complete update back. **Test connection** uses the saved configuration, so
  save S3 edits first.
- **Schedule:** configure interval hours, keep-last-N, and delete-after-days.
  One cluster-wide lock (`worker:lock:backup`) prevents concurrent dumps.
  History refreshes while a run is active.
- **Failures:** if `pg_dump` fails to start or exits non-zero, or an attachment
  vanishes or becomes unreadable mid-backup, the backup fails without affecting
  the server. Before download headers are sent, the server returns a JSON error
  (503 for a dump failure) without starting a download. The message gives a
  safe cause; diagnostic details are in the server log. After the download
  starts, a failure cuts it off. Both outcomes are audited as `BACKUP_EXPORT_FAILED`.
  An S3 run is marked `failed` with the `pg_dump` or file error and its multipart
  upload is aborted. The lock is released so the next run can retry.
- **Retention prune failures (#1710):** once the upload has completed, the run
  is recorded as `success` with its object key and size, and `backup_last_run_at`
  is set, so the schedule interval is honoured. Retention (keep-last-N and
  delete-after-days) then runs as a separate step after the backup lock is
  released. If it fails — a denied `ListObjects` or `DeleteObjects`, a network
  error — the run stays `success`, `error` stays empty, and the prune error
  message (truncated to 1000 characters) is stored as the run's *warning*. It
  appears in the **History** list under Backup & Recovery as
  `— warning: <text>`, in `GET /api/admin/backup` history entries as `warning`,
  and as `pruneWarning` in the `BACKUP_UPLOADED` audit event that is written
  for every completed S3 upload. The failure is also logged at `warn`, and the
  job result stays `Uploaded <filename>`. Nothing prunes the old objects until
  a later due run succeeds at it, so storage grows meanwhile; fix the
  credentials or bucket policy to restore pruning. This is what makes
  append-only (delete-less) credentials workable: you get one upload per
  interval and a visible warning instead of an upload on every 15-minute tick.
  Two database-fault cases still re-upload on the next due tick, because the
  schedule gate is not stored in either: (1) the upload completed but recording
  `backup_last_run_at` fails — the run stays `success` and the error is logged;
  (2) the upload completed but the database rejects the success write itself —
  the run is marked `failed` without an object key (the object is in the
  bucket), as before.

#### Enterprise KMS and immutable storage

The **same CE frontend image** includes these controls; they render only for a
valid Enterprise license with `enterprise_backup_dr`. Backend support is still
required. A server that omits an optional capability does not acquire it merely
because the frontend is newer.

- **Envelope encryption:** choose AWS KMS or Vault Transit, save the key
  identifier, then test the saved configuration. Unsaved settings cannot be
  tested or rotated. Credentials stay in the backend environment, not this form.
  AWS uses its default credential chain, including renewable workload/instance
  roles; profile and web-identity files need read-only container mounts.
  Vault uses `VAULT_TOKEN`, with `VAULT_ADDR` and optional `VAULT_NAMESPACE`.
  See `.env.example` for credential-chain inputs and the EE compose file for
  forwarding. KMS-only downloads, manual S3 runs, and schedules require neither
  `BACKUP_ENCRYPTION_KEY` nor a passphrase. A failed policy read or KMS request
  fails the backup rather than silently selecting legacy encryption.
- **Object Lock (WORM):** save separately from S3 settings. Choose Compliance
  or Governance, 1–3650 days or 1–10 whole years, and optional legal hold.
  A year is 365 days; changing the unit to years visibly rounds up.
  Compliance retention cannot be shortened. Disabling the setting affects
  **future uploads only**: existing version retention and legal holds survive.
  Pruning reads each version's retention/hold metadata, skips protected versions,
  and deletes expired/unlocked versions by their exact version ID. It never
  sends Governance bypass and never creates a delete marker to hide a retained
  backup. Unreadable policy or protection metadata fails closed.

Enterprise prunes version-aware for every S3 destination, whether or not
Object Lock is enabled, so grant `s3:ListBucketVersions`,
`s3:GetBucketObjectLockConfiguration`, `s3:GetObjectRetention`,
`s3:GetObjectLegalHold`, `s3:GetObjectVersion`, and `s3:DeleteObjectVersion`,
in addition to upload/list permissions, for all Enterprise S3 backups. A missing
permission does not fail the backup: the run stays `success` and the prune error
is stored as the run's warning in Backup & Recovery history. Missing
metadata-read permission is not treated as evidence that an object is unlocked. Multipart SHA-256 checksums are
per-part and included in completion; a multipart checksum is not SHA-256 of the
concatenated object bytes.

#### Enterprise replicas and disaster recovery

Enterprise supports a primary plus at most **two additional destinations**.
Creation serializes the count check, and a run refuses older configurations
over that cap before uploading. Branches share upstream chunks, write bounded
slices, and honor backpressure; the cap bounds multipart-buffer amplification,
not memory already allocated by the archive producer.

Every destination uses its own prefix. The per-run destination result retains
the **complete object key** that was actually uploaded, so changing a prefix
later does not rewrite history. A failed replica or a destination removed
between configuration loading and history insertion does not cancel a healthy
primary. Failed destinations remain failures; this does not imply independent
retry scheduling.

Keep each recovery endpoint, bucket, region, complete object key, and credential
access **outside the database being protected**. `--destination-id` is only a
convenience while that database is available. To recover without it, supply
`BACKUP_RESTORE_S3_ENDPOINT`, `BACKUP_RESTORE_S3_BUCKET`, optional region/prefix,
and `BACKUP_RESTORE_S3_ACCESS_KEY` / `BACKUP_RESTORE_S3_SECRET_KEY` through the
process environment, then run the EE restore CLI:

```bash
npx tsx backend/scripts/restore-backup.ts \
  --object-key 'replica-a/compendiq-backup-20260908T120000Z.enc' --dry-run
```

The key is complete, not relative to the configured prefix. This path does not
query `backup_destinations` and works with an empty recovery database. Supply
the archive's actual passphrase/master key, or AWS/Vault credentials for a KMS
archive. Only remove `--dry-run` after stopping Fastify traffic and confirming
the target database and attachment directory.

#### Offline restore (all editions)

Restore is an offline, standalone operation: stop Fastify traffic before a
non-dry-run restore, and run `backend/scripts/restore-backup.ts` from a source
checkout with `postgresql17-client` (`pg_restore`) installed. `POSTGRES_URL`
must reach the target database, **also for `--dry-run`**: validation reads the
target's newest applied migration. Without it the CLI exits with code 2 and
`POSTGRES_URL is required (also for --dry-run)`. `ATTACHMENTS_DIR` must
identify the real live attachment tree; its parent must be writable and on the
filesystem that will hold the restored tree.

The CLI creates a mode-`0700` `.compendiq-restore-*` directory next to
`ATTACHMENTS_DIR`. Reserve free space there for the complete decrypted
`database.dump` and attachment tree **in addition to the existing live data**
(and account separately for the encrypted input file). Keeping staging beside
the live tree is required for the rename-based attachment swap.

Prefer `BACKUP_PASSPHRASE` over the compatibility `--passphrase` flag. The
following Bash example reads without echoing or recording the secret literal
in shell history, exports it only for the restore process, validates the full
archive, and then clears it:

```bash
read -r -s -p 'Backup passphrase: ' BACKUP_PASSPHRASE
printf '\n'
export BACKUP_PASSPHRASE
npx tsx backend/scripts/restore-backup.ts \
  --file compendiq-backup-YYYYMMDD.enc \
  --dry-run
unset BACKUP_PASSPHRASE
```

Remove `--dry-run` only after validation succeeds and an application outage is
in place. Without a passphrase, the CLI uses `BACKUP_ENCRYPTION_KEY`. The
legacy `--passphrase` form remains accepted but exposes the value in process
listings and often shell history; do not use it for routine operations.

Before any live mutation, restore fully consumes AES-GCM authentication and
validates safe/unique archive members, a strict closed manifest (bounded to
1 MiB), the exact SHA-256 checksum set, database size, the
`PAT_ENCRYPTION_KEY` fingerprint, that the archive migration is not newer
than this binary, and that it is **not older than the target database**
(newest `_migrations` row). An empty target (no `_migrations` table, or no
rows) is allowed, as is a target at or behind the archive's level; an
unreadable target refuses the restore. In Enterprise builds the level on both
sides is the newest migration name across Community and Enterprise
migrations, so an archive with an older Community level under an unchanged
Enterprise level is not detected; restore a backup taken before an upgrade
with the empty-database procedure. An older archive is refused with
`Backup migration <archive> is older than the target database (<target>)`;
see [Restoring an older archive](#restoring-an-older-archive). `--force`
overrides **only** the PAT-key fingerprint mismatch; it never bypasses
authentication, schema, path, member, checksum, size, forward-migration, or
target-schema checks. Validation failure and dry-run leave PostgreSQL and live
attachments unchanged and remove staging.

The target level is read once, before staging. The target database must not
change between that check and the restore (no application start, migration
run, or second restore against it), which is one reason restore is an offline
procedure.

Commit renames the previous attachment tree aside, installs the staged tree,
and runs `pg_restore --clean --if-exists --no-owner --no-acl
--single-transaction`, followed by the shipped database migrations. Before
reporting success, it changes any `backup_runs` row restored with status
`running` to `failed`, sets its finish time, and records `Backup interrupted by
restore`; the live source row is never changed before restore. If `pg_restore`
fails, the replacement attachment tree is removed and the previous tree is
restored; the secure staging directory remains beside `ATTACHMENTS_DIR` for
diagnosis and must be removed after recovery.

**Migration-failure boundary:** `pg_restore` has already committed its single
transaction and the restored attachments remain live before migrations run.
Arbitrary migrations cannot be rolled back safely, so a migration failure
does not attempt a database or attachment rollback. The error reports both
the retained old-attachment rollback directory and restore staging directory.
Keep both while diagnosing/recovering the database; remove them manually only
after the restored state is accepted or another restore has completed.

##### Restoring an older archive

An archive taken at an older schema than the target database (for example a
v0.8.0 backup after upgrading to v0.9.x, or a pre-upgrade backup after a failed
upgrade) cannot be restored in place, and both `--dry-run` and the restore
refuse it. `pg_restore --clean` only drops the objects the archive contains:
tables added by newer migrations keep foreign keys to restored tables (for
example `cannot drop constraint users_pkey … because other objects depend on
it`), and their rows would describe data that no longer exists.

Restore into an empty database instead and let the application migrations
move it forward:

1. Stop Fastify traffic. Create an empty database owned by the application
   role (for example `createdb -O kb_user kb_creator_restore`) and an empty
   attachment directory beside the live one.
2. Point `POSTGRES_URL` at the empty database and `ATTACHMENTS_DIR` at the
   empty directory, then run the restore with `--dry-run`, and again without
   it. The restore applies the shipped migrations after `pg_restore`, so the
   database ends at this binary's newest migration.
3. Point the backend's `POSTGRES_URL` and `ATTACHMENTS_DIR` at the restored
   database and directory and start it; startup migrations find nothing left
   to apply.
4. Keep the previous database and attachment tree until the restored state is
   accepted, then remove them.

### Manual PostgreSQL dump

Use `pg_dump` if you are not using the in-app exporter:

```bash
# Full backup
docker compose -f docker/docker-compose.yml exec -T postgres pg_dump -U kb_user kb_creator > backup_$(date +%Y%m%d_%H%M%S).sql

# Compressed backup
docker compose -f docker/docker-compose.yml exec -T postgres pg_dump -U kb_user -Fc kb_creator > backup_$(date +%Y%m%d_%H%M%S).dump
```

Restore from backup:

```bash
# From SQL dump
docker compose -f docker/docker-compose.yml exec -T postgres psql -U kb_user kb_creator < backup.sql

# From compressed dump
docker compose -f docker/docker-compose.yml exec -T postgres pg_restore -U kb_user -d kb_creator backup.dump
```

### Redis

Redis is used as a cache layer. Data in Redis (page list caches, search result caches, LLM response caches) is transient and will be rebuilt automatically. Backing up Redis is optional.

If desired, Redis RDB snapshots can be triggered:

```bash
docker compose -f docker/docker-compose.yml exec redis redis-cli -a <redis-password> BGSAVE
```

### Attachments

In-app backups already include `ATTACHMENTS_DIR`. To copy the volume alone:

```bash
docker run --rm -v compendiq_attachments:/data -v $(pwd):/backup alpine tar czf /backup/attachments_backup.tar.gz -C /data .
```

### Backup Schedule Recommendation

| Component | Frequency | Retention |
|-----------|-----------|-----------|
| Encrypted in-app backup | Daily (Settings → Backup & Recovery) | Keep last 7 / 30 days |
| PostgreSQL (manual `pg_dump`) | Daily if not using in-app backup | 30 days |
| Attachments volume | Covered by in-app backup | 4 weeks if copied separately |
| `.env` file | After every change | Keep current + previous |

## Monitoring

### Health Endpoints

Compendiq provides Kubernetes-compatible health probes:

| Endpoint | Purpose | Checks |
|----------|---------|--------|
| `GET /api/health` | Public health status | PostgreSQL + Redis + LLM connectivity (coarse; no internal telemetry) |
| `GET /api/health/ready` | Readiness probe | PostgreSQL + Redis |
| `GET /api/health/live` | Liveness probe | Always returns 200 (process is alive); no database or Redis access, not rate limited |
| `GET /api/health/start` | Startup probe | Startup complete + PostgreSQL + LLM availability |
| `GET /api/llm/circuit-breaker-status` | Per-provider circuit-breaker state | Returns a provider-keyed flat map: `{ [providerId]: { state, failureCount, nextRetryTime } }`. Requires auth. |

During a database outage, rate limits stay in force: each backend process keeps applying the rate limits it last loaded (or the built-in defaults if it never loaded any) and retries the settings read at most once every 10 seconds instead of on every request.

Sign-in and session refresh answer `503 Service temporarily unavailable` while the backend has no database connection for the request (PostgreSQL stopped or unreachable, or the backend's connection pool exhausted). A signed-in user who reloads the page during the outage stays signed in: the page reports that the session could not be refreshed, and a reload after the database is back restores it without signing in again. The sign-in page shows "Cannot reach the server" for an attempt made during the outage. One limit remains: if the connection is lost at the instant a refresh is being committed, the server cannot know whether it committed, and that browser may be asked to sign in again on its next reload.

Registration, first-admin setup (`POST /api/setup/admin`) and the setup status probe (`GET /api/health/setup-status`) answer the same `503` during an outage instead of `500` or a misleading "registration is disabled". That `503` does not say whether the account was created. If PostgreSQL committed the account before the connection was lost, the account exists: the person should try signing in, and registering again is refused as a duplicate (or as closed registration once an administrator exists). If it did not commit, nothing was created, and the same request succeeds once the database is back, as long as registration (or first-admin setup) is still allowed. A connection lost while waiting for the answer to the commit does not tell which happened, so the person should try signing in first. A failure while issuing the session after the account was created always leaves the account in place. The backend process keeps running when the database connection drops during a registration or setup request. Sign-out during an outage tells the user that sign-out did not finish, keeps them signed in and offers **Retry**; once the database is back, Retry signs them out (if the connection was lost exactly while the sign-out committed, the session may already be revoked, and the next refresh asks them to sign in). SSO sign-in is not changed. A refresh that fails for a server-side reason other than a lost connection now answers `500` instead of `401`, so it no longer signs the user out.

A sign-out request names the account it is for (#2179). If the access token or refresh cookie sent with it belongs to another account — for example a browser tab that still shows one user while another user has signed in elsewhere in the same browser — the server refuses with `409` (`logout_account_mismatch`) and changes nothing: no session is revoked, nothing is written to the audit log and the other user's cookie is kept. The backend writes one warning line with the request's correlation id and no user id. The refusal does not need the database, so it is also answered during an outage. Upgrade the backend before, or together with, the web app; an older backend ignores the account and signs out as before. The Enterprise `POST /api/auth/oidc/logout` route refuses in the same way when the refresh cookie belongs to another account than the access token (Compendiq/compendiq-ee#377; see `docs/ENTERPRISE-ARCHITECTURE.md` §10.6).

The tab that asked then ends only its own session: it shows the sign-in page, does not refresh its session again until someone signs in there, and tells no other tab. It does the same when it sees that the browser's saved session already belongs to another user. This is accepted behaviour (decided on 2026-12-06), with consequences that matter on shared computers: the signed-out user's saved editor drafts and recent searches stay stored in the browser under that user, and an unsaved edit may be saved there too; the user's other tabs stay signed in until their own sign-out or session end; and the end does not outlast a reload. A reloaded tab shows whichever user the browser's saved session names. If that is still the signed-out user and the session cannot be refreshed (for example during an outage), the tab can show that user again, including drafts it can restore locally. An ordinary sign-out still removes the user's drafts and recent searches.

Example response from `GET /api/health`:

```json
{
  "status": "ok",
  "services": {
    "postgres": true,
    "redis": true,
    "llm": true
  },
  "llmProvider": "OpenAI Prod",
  "version": "1.0.0",
  "uptime": 3600.123
}
```

Status values: `ok` (all healthy), `degraded` (partial), `error` (all down).

`/api/health` is public (unauthenticated), so it deliberately omits internal
operational telemetry. Per-provider circuit-breaker state is available to
authenticated callers via `GET /api/llm/circuit-breaker-status`.

### Docker Health Checks

The Docker Compose configuration includes built-in health checks for all services. Monitor container health with:

```bash
docker compose -f docker/docker-compose.yml ps
docker compose -f docker/docker-compose.yml logs -f backend
```

### OpenTelemetry

Enable distributed tracing by setting:

```bash
OTEL_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=http://your-collector:4318
```

This exports traces to any OTLP-compatible collector (Jaeger, Grafana Tempo, Datadog, etc.).

The backend auto-instruments HTTP (including incoming Fastify requests, as HTTP
server spans), undici, `pg` and Redis. There is no Fastify-specific route
instrumentation.

#### Query-string credentials in spans (GHSA-3v2p-hm54-8qcq)

Before exporting backend HTTP server spans, Compendiq replaces the values
of these `url.query` parameters with `REDACTED` in both editions:

- `token`: the CE internal health credential.
- `code`, `state`: Enterprise OIDC, Slack and Teams callback parameters.
- `login_code`: the one-time code in the OIDC redirect to the browser. The
  subsequent API exchange sends it in the POST body, not in the query.
- `sig`, `Signature`, `AWSAccessKeyId`, `X-Goog-Signature`, `X-Amz-Signature`,
  `X-Amz-Credential`, `X-Amz-Security-Token`: the seven instrumentation defaults.

Matching is by name on any backend request, not just on successful callbacks.
Other query fields, including `error`, remain visible. The CE telemetry
maintainer owns the list in `backend/src/telemetry.ts`; the upstream
`redactedQueryParamsServer` option is experimental and replaces its defaults.
To verify it after an instrumentation upgrade, run
`npm test -w backend -- src/telemetry.integration.test.ts -t 'HTTP server instrumentation'`:
the test inspects an exported loopback span using fake values.

This setting does not sanitize a frontend or proxy access log, a response
`Location` header, a download ticket in a URL path, or a client's `url.full`.
Redact those at their source or collector, and filter `url.query` for any
additional credentials introduced by your deployment. Rotate a health token
exposed by a previously unredacted trace (`POST /api/admin/health-api/rotate`).

#### Database error text in spans (#2146)

A PostgreSQL client span (`pg.query`, `pg.connect`, `pg-pool.connect`) that
ends in error keeps its ERROR status, but its status message is the fixed
text `PostgreSQL error; the server text is not exported (SQLSTATE in the
exception event)` instead of the server's message. The server's message can
quote the row a statement was refused for, and for a page write that row is
page content. The span's exception event still names the error type and the
SQLSTATE, and the statement text is still in `db.query.text`; the values
bound to a statement are never exported. This applies to every database
span of the backend and does not depend on the exporter: OTLP, the console
fallback and `OTEL_TRACES_EXPORTER` behave as before. An alert or dashboard
that matched on the status message of a database span has to match on the
SQLSTATE in the exception event instead. The server's full text is in the
PostgreSQL server log.

#### Stable semantic conventions (since the 0.221 OTel release)

The OpenTelemetry instrumentations now emit **only** the stable semantic
conventions; there is no opt-out back to the old names. Collector rules,
dashboards and alerts keyed on the old names stop matching after the upgrade:

| Old | New |
|-----|-----|
| span attribute `db.system` | `db.system.name` |
| span attribute `db.statement` | `db.query.text` |
| span attribute `db.name` | `db.namespace` |
| span attribute `http.method` | `http.request.method` |
| span attribute `http.status_code` | `http.response.status_code` |
| span attributes `net.peer.name` / `net.peer.port` | `server.address` / `server.port` |
| metric `http.server.duration` (histogram, **ms**) | `http.server.request.duration` (histogram, **s**) |
| metric `http.client.duration` (histogram, **ms**) | `http.client.request.duration` (histogram, **s**) |

The HTTP duration metrics changed **unit** as well as name: renaming a query
is not enough — latency thresholds and panel units must move from
milliseconds to seconds (a 500 ms alert threshold becomes `0.5`), otherwise
they are off by a factor of 1000. Database spans no longer carry `db.user`
or `db.connection_string` (GHSA-qqmp-wf37-98f9).

### Audit Logging

Compendiq logs user actions and system events. Query audit logs via the admin API: `GET /api/admin/audit-log` (admin-authenticated, supports pagination/filtering). Logs are stored in PostgreSQL and include:

- User authentication events (login, logout, failed attempts)
- Page operations (create, update, delete)
- Admin actions (role changes, settings updates)
- Sync operations

## Search text repair

Versions before 0.10.0 sometimes decoded entities twice, storing `<br>`
where the page showed `&lt;br&gt;`. Indexing the stored words does not fix
the text itself. An hourly job repairs one whole page with its
drafts and version history at a time. Two administrator-only reads show what
it is doing and which pages it left as they are
(`GET /api/admin/body-text-backfill` and
`GET /api/admin/body-text-backfill/pages`, see `docs/API.md`). Neither
returns page text.
The same reads and the pass request are on **Settings → AI Models → Search
text repair** (administrators only). The panel refreshes the job status by
itself (every 5 seconds while a pass runs, otherwise every 30), but reads the
list of pages only when you press First page, Next or Refresh or change the
reason; each list shows the time it was read.

### Reading the status

- **The condition** comes from the job's stored state alone: not started,
  running, no progress (a pass is claimed and no backend has reported
  progress for 15 minutes; the next hourly run takes it over), paused,
  retrying, waiting, complete, or *not valid*. A state that is not valid is
  never overwritten by the job, and the job does not run (every attempt fails
  with `state_invalid`) until the stored row (`admin_settings`, key
  `body_text_backfill_1735`) is repaired.
- **Failed attempts** are records that a failed run writes about itself: a
  fixed code, the phase, and two times. Of the ten latest, only records
  stored less than seven days ago are shown.
- **Lost contact** means a claimed attempt has no confirmed end and its
  database observation lock disappeared. Check backend and container logs
  for the pass and start time. A kill can show up on the first status read
  after PostgreSQL detects the disconnect, before the lease expires. A
  dropped connection alone can do the same, even if work continues. This is
  not proof of a crash or permission to take over. Either notice can appear
  beside *running* or a later *complete* state.

The database keeps at most ten open attempts. Notices expire seven days
after the database start time, except while the valid state still names that
attempt as owner (even with a stale lease). Expiry hides notices, not rows.
Only upgraded workers create this evidence, in both scheduler modes and on
manual requests. A failure before claim or on an older worker can leave
neither notice. Older status servers do not report lost contact or apply
the new expiry rules.

**Connection requirement (migration 170).** Allow one extra PostgreSQL
session outside `PG_POOL_MAX` per invocation reaching claim, including
competing replicas. Use a direct connection or session pooling with
`DISCARD ALL` on disconnect, never transaction pooling. Do not time out
idle observation sessions mid-pass. Failure to establish the observation
prevents a new claim; inability to read `pg_locks` fails the status read.

About the two times of a record:

- The first is when the attempt failed, by the clock of the backend that
  failed. The second is when the database stored the record, by the
  database's clock. Both are shown as stored.
- When a backend's clock runs ahead of the database's, the failure time is
  the later of the two. Nothing corrects for this.
- The ten kept records, and their order, follow the reported failure times.
  That is the order in which the attempts failed only as far as the
  reporting clocks are stable and agree: after a clock adjustment on one
  backend, or between backends whose clocks differ, the order can differ from
  the true one, and two failures with the same reported time have no known
  order.

`failure_record_failed` means the failure record could not be written;
`failure_record_unconfirmed` means the connection ended before confirmation.
Look for `body_text backfill run finished` with `outcome: failed` in the
backend log. A killed process may never emit that line.

### Pages left unrepaired

A page is listed when a pass decided not to correct it as a whole. One row
per page; the row is replaced when a later pass decides the page again and
removed when a pass corrects the page, finds nothing left to correct, or the
page is deleted. A page in the trash is listed by its id without its title.

| Reason | Meaning |
|---|---|
| `paired_exempt` | A copy excluded from this repair (for example a baseline-linked or text-only version, or a frozen published or draft field) has the same stored text as a copy due for correction. Repairing only one would make them differ, so the job leaves the page unchanged |
| `identity_conflict` | Correcting the published text would move the page's current version onto a version slot that is already occupied |
| `unindexable` | The corrected published text is too long for the keyword index |
| `page_too_large` | The page has more than 200 copies to correct, or more than 64 MiB of corrected text. Both limits are fixed. They count copies the job would write: the published text, the draft and versions that are not baseline-linked |

For `page_too_large` the row's figures (copies and corrected bytes) are where
the check of the page stopped, the first copy over a limit included. They are
not the page's totals: a page with 500 affected versions is listed with 201,
and the copies after that point were not checked.

**What the list covers.** Each answer says whether the list is known to
match the pages:

- *complete*: every page has been visited by a pass of this version, and no
  other backend has written the job's state since.
- *partial*: such a pass is rebuilding the list. Rows from earlier passes are
  marked as possibly out of date.
- *unknown*: the list is historical. This is the state directly after the
  upgrade, until a pass of this version has run, and again after a backend of
  an older version has run the job (during a rolling upgrade, or with one
  replica left on an older version). An empty list then means "not known",
  not "no pages"; a listed page may have been repaired by the older backend,
  and a page that backend left as it is may be missing. The next full pass of
  this version rebuilds the list.

The list does not refresh by itself: each answer carries the time it was
read, and a row can be overtaken while it is on screen.

### What to do about a listed page

No action here corrects a page directly, and none writes search text. Each
one changes the page in an ordinary way; the next pass then checks the page
again and decides on what it finds. It may correct the page, or list it
again, for the same reason or another.

| Listed as | What changes the page | If you do nothing |
|---|---|---|
| `page_too_large` | No per-page override. Review retention only if losing history across the installation is acceptable | Can remain listed permanently; does not block *complete*. Rechecked daily |
| `paired_exempt`, held by a baseline-linked version | Permanent protection. No user or job may rewrite that linked snapshot. A published baseline cannot be deleted; newer baselines and retention do not release it. An authorized ordinary save of an editable page can correct the published text, not the snapshot | Remains listed while the matching copy still blocks repair |
| `paired_exempt`, held by a text-only version | Nothing to do. It ends if version retention removes that version | Stays as it is |
| `paired_exempt`, held by a frozen published or draft field | No repair through the freeze. This match does not prove a linked version exists. Thawing cannot remove an existing link and does not guarantee repair | The next pass reassesses the page; it stays listed while the match blocks repair |
| `paired_exempt`, held by another copy of the page | Save the page or the draft that holds that copy, or let version retention remove that version | Stays as it is |
| `identity_conflict` (Confluence pages) | Open the page and save it | Stays as it is; it also ends when the next sync overwrites the page |
| `unindexable` | Shorten the published text of the page | Permanent |

Two more outcomes concern single copies, not whole pages. They are counted in
the status (`oversized`, `unevaluable`) and never listed per page: a column
above 32 MiB is never loaded, and a copy the parser could not evaluate is
skipped. The job never repairs such a copy. The other copies of the page are
corrected, and the job still reaches *complete*. The copy changes only when
an ordinary save replaces it or version retention removes that version; a
copy that could not be evaluated is not certain to be repairable afterwards.

**The two limits.** A page is `page_too_large` with more than 200 copies to
correct or more than 64 MiB of corrected text. Both numbers are fixed; there
is no setting. They count what the job would write: the published text, the
draft and the versions that are not linked to a baseline. A baseline-linked
version is never counted.

Retention can reduce history, **irreversibly and across the installation**.
Do not lower it just to clear a warning. The daily sweep applies both rules
to **every** page. `RETENTION_VERSIONS_MAX` (default 50,
minimum 1) deletes all but the newest that many versions of a page. On
Community Edition, `page_versions_retention_days` (default 90, 7 to 3650;
see *Background Job Queue (BullMQ)*) also deletes versions older than that
many days, even a page's last one. Body-less Confluence versions are
exempt from age deletion, and Enterprise does not apply the age window.
Neither rule deletes baseline-linked versions (which still take up kept
places) or any version of a page with
an unfinished write. After retention has run, the next pass checks the page
again. It is corrected whole only if its remaining copies are then inside
both limits and no other reason applies; this is not promised.

A page whose remaining copies are still over a limit at the retention values
in force has no remedy of its own. Under the default count that is a page
with more than 64 MiB of corrected text in at most 52 copies. It stays
listed while the limit still applies. **Complete means the pass finished
examining pages, not that every page was repaired.** Check the pass counts
and unrepaired list even after completion.

### Requesting a pass

After an over-limit decision a full pass is due 24 hours from that pass's
**start**. Otherwise the first completion schedules a check 24 hours later,
subsequent completions after 30 days. An earlier scheduled check wins.
The hourly job picks up due work. To check sooner, an administrator can
request a pass (`POST /api/admin/body-text-backfill/pass`). The backend that
receives the request starts the pass itself and answers what became of its
own attempt. The request is written to the audit log
(`ADMIN_ACTION`, resource `body_text_backfill`).

| Answer | Meaning |
|---|---|
| `202`, `started` with a pass number | This request started that pass. It says nothing about how the pass ends: read the status |
| `409 pass_not_started`, `lease_held` | No new pass was started: the job was claimed by a run. Request again when the status shows it has finished |
| `409 pass_not_started`, `local_run_active` | No new pass was started: this backend is inside a run of the job (an hourly run that has nothing to do is over within milliseconds). Request again |
| `409 pass_not_started`, `state_invalid` | The stored job state is not valid; see *What the job is* above |
| `409 pass_not_started`, `parent_heap_limit` | The backend has less than 224 MiB of free JavaScript heap. Nothing was started; the failed attempt is listed in the status |
| `409 pass_not_started`, `claim_failed` | The database refused the attempt. Nothing was started; see the backend log |
| `503 pass_not_started` with another reason | The attempt was interrupted (the backend is shutting down, no database connection, a lock or statement deadline, a lost connection). Nothing was started |
| `503 pass_unknown` | The backend could not confirm whether a pass started. The status shows what happened. Do not request again while a pass is shown as running; if a pass started and no backend is running it, its lease ends within 15 minutes and the first hourly run after that takes it over |

No answer says which backend holds the job, and none says that a pass is
running: that is what the status is for. The backend repeats nothing by
itself, and a request is never queued, so with several replicas the pass
runs in the replica that answered `202`.

## Managing Users

Admins manage the full user lifecycle from **Settings → Governance → Access Control → Users**. All mutations are audit-logged under `ADMIN_ACTION` events and rate-limited the same as other admin endpoints. Under the hood each action maps to one of the per-user admin endpoints (`POST|PUT|DELETE /api/admin/users/...`) so EE bulk tooling (#116) can compose the same primitives.

User lifecycle changes refresh both the Users list and the user choices in
Roles, including group membership and space-role assignment. The Roles tab
remains available only when the licence grants `advanced_rbac`.

### Creating a user

1. Go to **Settings → Governance → Access Control → Users** and click **Add user**.
2. Fill in username (required), optional email, optional display name, and pick the role (`user` or `admin`).
3. Choose one of two credential modes:
   - **Explicit password** — type it into the form. The user signs in with that password on first login.
   - **Send invitation** — leave the password blank and tick *Send invitation email*. The backend generates a random temporary password and tries to email it to the new user via the configured SMTP server (see `SMTP_*` env vars and the Settings → System → Integrations → Email / SMTP admin tab). When the email cannot be delivered (SMTP not configured, the send fails, or it is not confirmed within 15 seconds) the temporary password is shown once in the create dialog so the admin can hand it over out-of-band; it is not shown when the email was sent. The audit event `user_created` records `invitationSent` for the outcome. A reverse proxy or load balancer in front of `/api/` whose timeout is 15 seconds or less can still cut the request off before the password is returned when the SMTP server stalls; the user then exists without a known password and has to be deleted and created again.
4. The new user is created immediately — there is no email-verification step in CE.

### Editing a user

From the user's row in the table:

- **Display name, email, role** can be patched via `PUT /api/admin/users/:id`. Send `null` to clear the email or display name; fields left out of the body stay unchanged. Changing an email to one that is already in use returns HTTP 409 (`EMAIL_TAKEN`).
- **Demoting the last active admin** is rejected with HTTP 409 (`LAST_ADMIN`). Promote another admin first.
- Username and password cannot be changed through this form. Password changes go through the self-service flow from the user's own profile; username is immutable once set.

### Deactivating (soft) vs deleting (hard)

**Deactivate** is the recommended off-boarding path:

- Sets `deactivated_at`, `deactivated_by`, and `deactivated_reason` on the user.
- Revokes every refresh-token in the same transaction so any open sessions cannot mint new access tokens.
- Blocks future logins at the auth layer with a generic "Account is deactivated — contact an administrator" message.
- Preserves all history (audit_log, page authorship, comments, templates) untouched.
- Is reversible via the **Reactivate** action, which clears the deactivation markers.
- Rejected with `LAST_ADMIN` if the target is the only remaining active admin, and with `SELF_FORBIDDEN` if an admin tries to deactivate themselves (promote another admin first).

**Delete** is a hard delete — use it only when you need the row gone (accidental imports, GDPR erasure, fresh-install cleanup):

- Removes the `users` row outright.
- Cascades pages/comments/embeddings/settings that are tied to the user via `ON DELETE CASCADE`.
- Nulls out historical pointers on rows that are worth keeping: `audit_log.user_id`, `error_log.user_id`, `comments.resolved_by`, `pages.created_by_user_id`, `pages.owner_id`, `pages.verified_by`, `notifications.source_user_id`, and so on. The records survive with `NULL` where the user used to be.
- Reassigns any templates the user authored to the internal `__system__` sentinel so the NOT NULL FK on `templates.created_by` stays valid.
- Is refused if the target is the only active admin (`LAST_ADMIN`) or if the admin tries to delete themselves (`SELF_FORBIDDEN`).
- Cannot be undone. There is no trash / recycle bin — back up PostgreSQL before running hard deletes in bulk.

### Resetting a password

CE has no admin-side password reset — neither the Users admin UI nor the admin API can change an existing user's password. Users change their own password through the self-service flow on their profile page. If a user has lost their password, the recovery options are:

- **Set the password directly in PostgreSQL** with a known bcrypt hash — the same procedure used when the last admin loses their password.
- **Delete and re-create the user** via **Settings → Governance → Access Control → Users** with a new explicit password or *Send invitation email* (mind the hard-delete caveats above — history pointers are nulled and owned content cascades).

### Self-service limits and the `__system__` user

- An admin cannot deactivate, delete, or demote themselves via the admin API — deliberate, to avoid accidentally locking the install out of admin access.
- The `__system__` user (UUID `00000000-0000-0000-0000-000000000000`) owns built-in templates. It does not count toward the "last active admin" check and cannot log in — it is an internal sentinel and must not be edited or deleted.

### Bulk user operations (Enterprise, v0.4+)

> Enterprise-only — this section applies only when the licence grants `bulk_user_operations`. The Settings → Governance → Access Control → Users page degrades to the per-user CRUD described above when the feature is unlicensed.

The Settings → Governance → Access Control → Users page surfaces two bulk affordances when the licence grants the feature:

1. **Bulk import** — header button. Opens a three-step CSV import dialog: pick a `.csv` file → preview parsed rows with field-level errors and duplicate detection → confirm and apply with the chosen mode.
2. **Multi-select bulk actions** — checkboxes on each row plus a select-all in the header. Once at least one row is checked the **Bulk actions** button appears, opening the action dialog (change role, deactivate with optional reason, reactivate, add to group, remove from group). The current admin's row never carries a checkbox so a single mistaken header click cannot bulk-deactivate the operator.

Both flows share the same audit semantics as the per-user CRUD: a wrapper `BULK_USER_IMPORT` event surrounds the per-row `USER_CREATED` / `USER_UPDATED` / `USER_DEACTIVATED` / `USER_REACTIVATED` / `USER_HARD_DELETED` audit entries so the compliance report can reconstruct exactly who triggered which change at the per-user grain.

#### CSV format

| Column | Required | Notes |
|---|---|---|
| `username` | yes | 1–50 chars; letters, digits, `.`, `_`, `-` only. Unique. |
| `email` | yes | RFC-5321 mailbox; max 254 chars. Lower-cased before comparison. Unique. |
| `displayName` | no | 1–100 chars. Free text. |
| `role` | yes | `admin` or `user` (lower-case). Per-space role assignment lives in RBAC and is **not** writeable through this CSV. |
| `initialPassword` | no | When set, the imported user can sign in immediately with this password. No email is sent and nothing is returned. When blank, the row needs `sendInvitation=true`. |
| `sendInvitation` | no | `true` or `false` (any letter case). When the column is left out of the file, every row counts as `true`. An empty cell in this column is invalid and the preview rejects the row. With a blank `initialPassword` and `true`, a new user gets a generated temporary password, and the server tries to email it to the user. If the email is not confirmed as sent, the password is shown to you once the import finishes (see *Invitations and password hand-over*). A row with neither a password nor `sendInvitation=true` fails and creates nothing. |

A header row is required and must match the column names verbatim — the parser is column-name driven, not positional.

Rows are numbered as in the file: the header is row 1, so the first record is row 2. The preview, the hand-over table, its CSV download and the per-row errors all use this **CSV row** number. Completely empty records are skipped and not counted, so after an empty line the number is lower than the line number in a text editor.

#### Example CSV

```csv
username,email,displayName,role,initialPassword,sendInvitation
alice,alice@corp.example,Alice Smith,user,,true
bob,bob@corp.example,Bob Jones,admin,ChangeMe!2026,false
charlie,charlie@corp.example,,user,,true
diana,diana@corp.example,Diana Prince,user,,true
eric,eric@corp.example,Eric Engineer,admin,,true
```

A starter template ships with the repository: [`docs/assets/bulk-users-template.csv`](assets/bulk-users-template.csv). Save a copy and edit the rows to match your roster.

#### Import modes

The confirm step asks which mode to apply:

- **Create only** — the safe default. A row whose username or email already exists is skipped and reported in the result's errors; the other rows are created. Use this for first-time onboarding batches.
- **Upsert** — existing users matched by username or email get their email, display name and role updated in place; new rows are created. Passwords of existing users are not changed. Useful for periodic full-roster syncs from an HRIS export.

Rows are applied one at a time, not in one transaction: a row that fails is reported with its CSV row number and the other rows still apply. Updated and skipped rows are never emailed. The preview step is read-only; nothing is written until you press the apply button.

#### Invitations and password hand-over

An *invited row* is a valid new user without `initialPassword` and with `sendInvitation=true`. For each invited row the server creates the account with a generated temporary password and tries to send the invitation email, waiting at most 15 seconds per email. Emails are attempted five at a time, so waiting for 50 invitations takes at most about two and a half minutes.

- **One import invites at most 50 users.** A file with more invited rows is refused as a whole before any account is written; the preview says so and Import stays disabled. Split the file, or set `initialPassword` for some rows. The 50 000-row limit for other rows is unchanged.
- **Delivery confirmed:** the email carries the password; the dialog shows nothing more and closes as usual.
- **Delivery not confirmed** (SMTP not configured, the server refused the email, or it did not answer within 15 seconds): the dialog shows a table with the CSV row, the exact username and the temporary password for each such user. Hand each password over through a secure channel. The table is shown only in that dialog: closing it asks for confirmation, and the passwords cannot be shown again. **Download CSV** saves the table as a plaintext file (`compendiq-bulk-import-passwords.csv`); delete it once the passwords are handed over.
- In the downloaded file a username that starts with `=`, `+`, `-` or `@` gets a leading `'` so spreadsheets do not run it as a formula. The table shows the exact username. In a spreadsheet, import both columns as text.
- Each user's audit entry records `invited: true` and `invitationSent` (whether delivery was confirmed). Passwords never appear in the audit log or the server log.

What the 15-second limit does and does not cover:

- It limits how long the import waits for each email, not the email itself. An email that did not answer in time is not cancelled and may still arrive later, so a password shown to you can also reach the user by email.
- Creating, updating and auditing the rows takes additional time that the limit does not cover.
- If the browser reports a network failure after the request was sent (a proxy cut the request, the server stopped, or the connection dropped), the dialog shows **The import result is unknown**: accounts may have been created and unconfirmed passwords are lost. Check the user list before importing again. Delete each invited user whose email did not arrive and create them again. The import and its emails are never retried automatically.
- If the request stays pending, the dialog keeps waiting and cannot be closed, because a late answer may still carry passwords. Reloading or leaving the page discards that answer: check the user list afterwards, as above. Before the request is sent (while the dialog checks your session), Back, Close and Escape cancel the import and nothing is sent.

A browser tab that loaded Compendiq before this version cannot import a file with invited rows: the server refuses it before writing anything. Reload the page and import again.

#### Bulk-action catalogue

The multi-select action menu offers:

| Action | Notes |
|---|---|
| Change role | Sets `role` for every selected user. Subject to the same `LAST_ADMIN` guard as the per-user route — demoting the only remaining admin is rejected with HTTP 409. |
| Deactivate (optional reason) | Soft-deactivates each selected user and revokes their refresh tokens. Reason is recorded against every per-row audit entry. |
| Reactivate | Reverses a previous deactivation. Refresh tokens are not restored — the user signs in fresh. |
| Add to group | Adds every selected user to the named RBAC group. |
| Remove from group | Removes every selected user from the named RBAC group. |

The **last-admin** and **self-action** guards from the per-user CRUD apply unchanged: bulk requests that would demote/deactivate/delete the only remaining admin or the calling admin themselves are rejected at the EE overlay layer with HTTP 409 / 400 respectively.

#### CSV injection — operator hardening

Anyone authoring a bulk-user CSV that will later be opened in a spreadsheet should be aware that fields starting with `=`, `+`, `-`, or `@` are interpreted as **formulas** by Excel, Google Sheets, and LibreOffice Calc. A maliciously crafted CSV can therefore execute formulas — including `=HYPERLINK(...)` data-exfiltration payloads — against an unsuspecting admin who opens the file to inspect it before re-uploading.

Mitigations on the operator side:

- Never paste untrusted input directly into a `displayName` cell. If you receive a roster from an external system, sanitise it first (e.g. prefix any cell starting with `= + - @` with a single quote).
- Open the CSV in a plain-text editor first when in doubt. The Compendiq import dialog only ever reads the file as text — it does not execute formulas.
- The export side of the bulk feature (when shipped) prefixes any cell starting with the four formula characters with a single quote per OWASP guidance.

#### Inert in CE-only deployments

The CE half of the bulk feature ships the contracts, the UI, and the audit-event names. The actual server implementation lives in the EE overlay and is loaded at runtime when the licence grants `bulk_user_operations`. In a CE-only deployment the routes do not exist and the UI is hidden by the licence gate; the affordance also degrades gracefully to a "requires Enterprise" message if the route ever 404s (for instance, between an EE licence-key install and the next overlay deployment).

## Encryption Key Rotation

Compendiq supports zero-downtime rotation of the PAT encryption key:

1. **Generate a new key:**

   ```bash
   openssl rand -base64 48
   ```

2. **Add versioned keys** to `.env`:

   ```bash
   # Keep the old key as V1, add the new key as V2
   PAT_ENCRYPTION_KEY_V1=old-key-at-least-32-characters!!!!!
   PAT_ENCRYPTION_KEY_V2=new-key-at-least-32-characters!!!!!
   ```

   Alternatively, use JSON format:

   ```bash
   PAT_ENCRYPTION_KEYS='[{"version":2,"key":"new-key-..."},{"version":1,"key":"old-key-..."}]'
   ```

3. **Restart the backend.** New encryptions use the highest-version key. Decryption tries all keys, so existing PATs remain readable.

4. **Re-encrypt existing PATs** by calling the admin API: `curl -X POST -H "Authorization: Bearer <admin-token>" http://localhost:8081/api/admin/rotate-encryption-key`.

5. **Remove the old key** once all PATs have been re-encrypted.

## Connections adoption review (#1314)

The four-week review starts at the deployment of the Connections panel, not at
issue creation. Record that deployment time and the evaluated revision. **Graph
stays in primary navigation until an explicit post-release decision**; no
adoption result is assumed by this change.

The panel submits three authenticated event kinds through
`POST /api/pages/:id/connections/events`: `impression`, `connection_click`, and
`graph_launch`. An impression means a successful Connections result has rendered
and the panel has entered the viewport. Empty successful panels are included;
loading and failed reads are not. Ordinary re-renders and background refetches
do not create another impression. The per-visit UUID ties clicks to the
corresponding panel visit without storing article text.

Collection uses the existing `audit_log`: actions `CONNECTION_IMPRESSION`,
`CONNECTION_CLICK`, and `CONNECTION_GRAPH_LAUNCH`, with resource type
`page_connections` and the source article ID as `resource_id`. Metadata holds
only `event`, `visitId`, and the click's `group`; the target is authorized at
collection time but its ID is not retained. Article titles, bodies, labels,
scores, and reasons are never analytics metadata. The ordinary audit IP/user-agent
fields and configured retention policy still apply.

An article panel mount owns one visit UUID. The database deduplicates impressions
by authenticated user, source article, and UUID, including duplicate delivery;
clicks remain individual events. Leaving an article and returning creates a new
visit. Match clicks to impressions on that same three-part key, not UUID alone,
and retain audit records for at least the complete 28-day evaluation window.

For the first 28 days after deployment, evaluate:

1. **Reach:** recorded impressions and distinct participating users. Report the
   denominator explicitly: this is visible panel visits, not all article loads.
2. **Read-next adoption:** the share of impressed visits with at least one
   connection click, plus the `linked` / `section` / `related` breakdown.
3. **Advanced exploration:** the share of impressed visits launching the focused
   graph. Count visits, not raw repeat clicks, for the conversion rate.
4. **Repeat use:** users returning to Connections across separate days, with
   sample size and the deployment window shown alongside the rate.
5. **Measurement health:** collection failures, retention covering the entire
   window, and whether browser/network blocking could explain missing events.
   A missing event is not proof that a reader ignored the feature.

Choose what constitutes meaningful use with the product owner before interpreting
the figures. Rates alone do not establish usefulness, and small samples are not
evidence for removing navigation. If adoption is insufficient, the follow-up
decision may remove Graph from primary navigation while retaining relationship
data for recommendations, search, duplicate detection, and AI context. This PR
does not make that decision and contains no fabricated adoption figures.

## Troubleshooting

### Backend fails to start with "JWT_SECRET must be at least 32 characters"

In production mode (`NODE_ENV=production`), the server enforces that `JWT_SECRET` and `PAT_ENCRYPTION_KEY` are not default values and are at least 32 characters long. Generate proper secrets with `openssl rand -base64 48`.

### "Connection refused" to PostgreSQL or Redis

Ensure the infrastructure containers are running and healthy:

```bash
docker compose -f docker/docker-compose.yml ps
```

Check that the `POSTGRES_URL` and `REDIS_URL` in your `.env` match the container configuration. Inside Docker Compose, use service names (`postgres`, `redis`) instead of `localhost`.

### LLM requests fail or time out

1. Open **Settings → AI → AI Models → LLM providers**. Confirm the provider row
   you assigned to Chat (or the failing use case) has the expected base URL,
   and press **Test** on that row.
2. For a local Ollama / LM Studio host: verify it is reachable from the backend
   container (`curl` the `/v1/models` URL; inside Docker use
   `http://host.docker.internal:…`). Env `OLLAMA_BASE_URL` seeds an empty
   table and, on an existing install, rewrites only the default sentinel
   `http://localhost:11434/v1` when the env value differs — a non-sentinel
   saved URL is not overridden.
3. For hosted OpenAI / DeepSeek / similar: confirm the API key on the provider
   row (Edit → paste a new key) and that the model id is one the account can
   call. A 401 from **Test** is almost always a bad key.
4. For timeout issues with large articles, increase `LLM_STREAM_TIMEOUT_MS`.
5. Check circuit breaker status via `GET /api/llm/circuit-breaker-status`
   (authenticated, per-provider detail) — if a provider shows `open`, the
   circuit breaker has tripped due to repeated failures. It will reset
   automatically.

### TLS certificate errors

For self-signed certificates on Confluence or LLM servers:

- Supply a CA PEM via `NODE_EXTRA_CA_CERTS` on bare metal, or the explicit
  [corporate-CA Compose override](integrations/self-signed-tls/README.md) in Docker.
  Restart the backend after changes; verification remains enabled.

### Embeddings are not being generated

1. Under **Settings → AI Models → LLM providers**, confirm the **Embedding**
   use case points at a provider that actually serves `/v1/embeddings`
   (local Ollama `bge-m3`, an OpenAI embedding model, etc.). Do **not** point
   Embedding at a chat-only host such as hosted DeepSeek.
   `EMBEDDING_MODEL` in `.env` is inert after migration 054.
2. For a local Ollama embedder: `ollama pull bge-m3` (or the assigned model).
3. Changing the **Embedding** row does **not** go live via **Save use-case
   assignments**. Start the re-embed from that row (**Start re-embed**).
   Saving first would switch the live model before the index can store its
   vectors. **Wipe current index** rebuilds the *live* index only — it is not
   a way to apply an unsaved model change.
4. If the assigned model’s width does not match `page_embeddings.embedding`
   (for example Qwen3-Embedding-4B at 2560 vs a 1024 column), every page fails
   until that re-embed (or the assignment is pointed back at a matching model).
   See `docs/runbooks/shadow-reembed.md`.

### Database migrations fail

Migrations run automatically on startup. If a migration fails:

1. Check the backend logs: `docker compose -f docker/docker-compose.yml logs backend`
2. Ensure the PostgreSQL user has sufficient privileges.
3. The pgvector extension must be available (the `pgvector/pgvector:pg17` Docker image includes it).

### A page write fails with a database error

When PostgreSQL refuses a statement of a page write (save, publish, restore,
sync of history, recovery), the backend log and the error record show
`Database statement failed (SQLSTATE …)` with the constraint, table, column,
type and server routine PostgreSQL named, and nothing else. The server's
message, detail, hint and context are left out on purpose: they can quote the
row, which is page content (#2146). Look up the SQLSTATE and the named
constraint or table, and read the full text in the PostgreSQL server log
(`docker compose -f docker/docker-compose.yml logs postgres`) at the same
time. Connection failures are logged as before.

### A version restore is refused because the Confluence address redirects

**How to recognise it.** The user sees: *The Confluence address stored for
this connection answers with a redirect. Version restores do not follow
redirects. No update was sent and the live page was not changed. …* The
backend log has
`Version restore refused: the Confluence address answers with a redirect`
with `responseClass: "redirect"`, the page id and the request that was
answered with the redirect (`lazy_fill`, `evidence` or `probe`). Nothing was
reserved, no update was sent and the live page is as it was. One thing can
have changed: a version that was known by its metadata only may have had its
body filled from Confluence, if that first read was answered before a later
one met the redirect. The log never shows where the redirect points.

**Remedy.** Store the final address. The owner of the connection opens
**Settings → Confluence** and enters the URL Confluence actually answers on
(the scheme, host and context path after the redirect), then repeats the
restore. To find it, ask for any REST resource of the stored URL outside the
application and read the `Location` header, for example
`curl -sI <stored URL>/rest/api/space`. Changing the URL removes that user's
own space role assignments, as every change of the URL or the token does;
they set up their spaces again.

**A restore left unfinished by a redirect.** A redirect that appears only on
the update itself (a proxy that redirects `PUT` but not `GET`, or an address
that started to redirect in that moment) cannot be seen beforehand. The user
then gets `Internal Server Error`, the log has `Confluence API error` with
the 3xx `statusCode` and `responseClass: "redirect"`, the error record has
the type `ConfluenceRedirectError`, and the page keeps a pending write of
unknown outcome. Nothing was sent to the address the redirect names. Recover
that write with the page-write recovery procedure described under
[Immutable Page Baseline Foundation](#immutable-page-baseline-foundation)
(`/api/admin/page-write-recovery`): it publishes the restore if Confluence
applied the update, and otherwise leaves the write pending, as for any page
write whose outcome is unknown. Recover it while the connection still has the
address the restore was made with: a restore that recovered details from
Confluence refuses another address with `intent_restore_destination_changed`.

### High memory usage

- Redis is configured with `maxmemory 256mb` and **`noeviction`** by default —
  BullMQ requires it, so a full instance rejects *writes* rather than evicting.
  That means Redis running out of memory stops job enqueue (sync, re-embed,
  summary, quality), not just caching. Watch `used_memory` against `maxmemory`
  in `redis-cli INFO memory`.
- Lower **Pages per batch** for the quality and summary workers under Settings → AI Models → Workers to lower worker memory usage.
- Consider increasing Docker container memory limits for the backend if processing large articles.

**Users report "Image staging is temporarily unavailable … near its memory
limit".** That is the deliberate guard from issue #1183, not a fault: images
attached to AI Generate/Improve are staged in Redis for 15 minutes (at most 5 MB
each, one per user), and staging is refused once the write would take Redis
above `IMAGE_STAGING_MAX_REDIS_PERCENT` (default 80) of `maxmemory`. The image
feature degrades so that background processing keeps working. It clears on its
own as staged entries expire. If it recurs, raise Redis `--maxmemory` in
`docker/docker-compose.yml` (and `REDIS_MEM_LIMIT` above it) rather than raising
the percentage — the remaining fifth is the headroom the queues write into.

### Image analysis (vision) — #1615, ADR-027

The candidate that replaces the image-embedding leg. Settings → AI Models →
LLM providers → **Image analysis (vision)**.

- **The assignment is the egress control.** No page image leaves the host
  until you save a provider here; the card names the saved provider that
  receives them. It never inherits the default or the chat provider.
- **Save is probe-gated.** Saving runs the known-content vision probe on the
  pair the row would resolve to (your model, else the provider's default) and
  writes the row only on a `true` verdict. Four refusals, each leaving the
  previous assignment untouched: **provider not found**, **no model
  resolves**, **the model refused the test image** (text-only — pick a
  vision-capable model) and **image support could not be confirmed**
  (the probe got no usable visible answer, not proof the model is text-only).
  A provider failure, a cut-off reply, or a reply containing only reasoning
  can all leave support unconfirmed. If the provider did not respond or denied
  access, check its endpoint and credentials. Save again to retry the proposed
  model, or choose a vision-capable one. For a saved model, inspect the probe
  error and use **Re-check**.
- **Pause, not purge.** Unassigning stops new analysis; descriptions already
  indexed and still valid stay searchable. The **Index identity** line shows
  the model identity the index was built under; if the provider's endpoint
  moved, an amber notice says analysis is paused and **Re-check** re-probes
  the new endpoint and, on `true`, adopts it — which re-analyzes every image
  (the toast states the count). `GET /api/admin/llm-usecases/image_analysis/reanalysis-scope?providerId=…&model=…`
  discloses that count before you commit.
- **Max output tokens** (default 8,192, range 4,096–16,384) is the vision
  reply's ceiling. Lower it if the model's context refuses the default; raise
  it for scripts that tokenize below one character per token. Saving it fires
  no probe and re-analyzes nothing.
- **Inspection:** `GET /api/admin/pages/:id/image-analyses[?payload=1]`
  (admin, page-visibility checked) lists a page's analysis rows with their
  failure class and validity.

#### Is it running? — the Image analysis card (#1618)

Settings → AI Models → **Embeddings** carries the processing half. The row
above is *can it run?*; this card is *is it running?* — it sits beside the
legacy **Image index** card for as long as both designs ship.

- **Counters.** *Analyzed* is the images with a description the index can
  actually use. **Stale** is separate on purpose: analyzed on disk, but written
  under a model identity or a prompt/schema version that is no longer current,
  so no reader accepts it until the next run re-analyzes it. *Pending*,
  *Failed*, *Given up* (the attempt cap — only **Retry failed** moves those)
  and *Skipped* complete the work window.
- **Two backlogs that are not the same thing.** "*N* pages analyzed, text
  embedding still pending" costs no vision call — the descriptions exist and
  the page is waiting for the ordinary text embedder. A *partially analyzed*
  corpus still owes vision calls. "*N* pages queued for an image re-read" is
  the third: those pages changed and their images have not been looked at yet.
- **Skip reasons are named.** `missing from the store` is the one that is a
  gap rather than a decision — the page references an image the store does not
  hold, which is a broken sync, and it is what keeps an otherwise complete
  corpus reading *partial*. The rest (unsupported format, above the pixel
  bound, too large, external URL, past the per-page cap) are policy working as
  configured.
- **Last run** reports the three steps and, when a batch stopped early, the
  reason and the endpoint's HTTP status. "Paused: no vision model is assigned"
  is not an error — the sweep and the reconcile still ran.
- **The three actions.** **Process now** kicks one bounded batch (it reports
  *already running* rather than claiming a second one started). **Retry
  failed** gives every failed and given-up image a fresh attempt budget, due at
  once. **Re-analyze all** discards every stored description first and spends
  one vision call per image; it shows the exact count before it runs, and it is
  refused with a 409 while a corpus text re-embed or a #1116 shadow backfill
  holds the one-active-run slot.
- **A failed status read is not an unassigned leg.** If the card says the
  status could not be read, the assignment and the stored analyses are
  untouched and all three actions stay available — retry the read, or check
  the backend logs.
- **Routes:** `GET /api/admin/embedding/image-analysis`, and
  `POST /api/admin/embedding/image-analysis/{process,retry-failed,reanalyze-all}`
  (admin only).
- **Retiring the old leg:** `docs/runbooks/image-embedding-retirement.md` has
  the destructive boundary, the backup set and the restore procedure. Nothing
  in it removes page content or attachment bytes.
