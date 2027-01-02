# 5. Docker Deployment

Physical layout derived from `docker/docker-compose.yml`. The compose file
defines three networks that partition the deployment: the internet-facing
`frontend` shares a network **only** with the `backend`, and the data tier
(`postgres`, `redis`) sits on an internal-only bridge with no host egress
(issue #1050).

## Compose topology

```mermaid
flowchart LR
    host(["Host / reverse proxy"])
    ca[("Optional host corporate CA PEM")]

    subgraph fe_net["frontend-net"]
        fe["<b>frontend</b><br/>:8081<br/>image: compendiq-ce-frontend"]
    end

    subgraph be_net["backend-net"]
        be["<b>backend</b><br/>:3051<br/>image: compendiq-ce-backend<br/>volume: attachments → /app/data<br/>nets: frontend-net + backend-net + data-net"]
        mcp["<b>mcp-docs</b><br/>:3100<br/>image: compendiq-ce-mcp-docs"]
        searx["<b>searxng</b><br/>:8080<br/>image: compendiq-ce-searxng"]
    end

    subgraph data_net["data-net (internal: true)"]
        pg[("<b>postgres</b><br/>:5432<br/>image: pgvector/pgvector:pg17<br/>volume: postgres-data")]
        rd[("<b>redis</b><br/>:6379<br/>image: redis:8-alpine")]
    end

    host -- "FRONTEND_PORT → 8081" --> fe
    fe -- "HTTP /api/ + /_edge/v1/scim/v2<br/>Probe aliases → /api/health family<br/>WS /api/collab/ (frontend-net)" --> be
    be -- "HTTP (backend-net)" --> mcp
    mcp -- "HTTP" --> searx
    be -- "SQL (data-net)" --> pg
    be -- "RESP (data-net)" --> rd
    ca -. "opt-in read-only mount" .-> be
    mcp -- "RESP (backend-net)" --> rd

    classDef ext fill:#fff,stroke:#333
    classDef net fill:#fafafa,stroke:#bbb,stroke-dasharray: 4 4
    classDef svc fill:#eefbe8,stroke:#4caf50
    classDef data fill:#eef6ff,stroke:#4a90e2
    classDef side fill:#fff4e5,stroke:#e5a23c
    class host,ca ext
    class fe,be svc
    class mcp,searx side
    class pg,rd data
```

The `backend` is the only service that spans all three networks; it is drawn
inside `backend-net` above, but it also joins `frontend-net` (so the frontend
proxy can reach it) and `data-net` (so it can reach postgres/redis). The
`frontend` joins `frontend-net` **only**.

Base Compose retains the backend image trust store without a host CA mount.
`docker-compose.corporate-ca.yml` optionally mounts a separate PEM and extends
backend trust, with verification still enabled; see the
[private-CA guide](../integrations/self-signed-tls/README.md).

## Network rules

| Network       | internal | Members                         | Purpose |
|---------------|----------|---------------------------------|---------|
| `frontend-net`| no       | frontend, backend               | Clients → frontend (host-published) and nginx → backend (`/api/`, including WebSocket `/api/collab/`, and `/_edge/v1/scim/v2`). The frontend can reach the backend and nothing else. |
| `backend-net` | no       | backend, mcp-docs, searxng, redis | Backend → sidecars (mcp-docs, and mcp-docs → redis). **No frontend** — the browser-facing container cannot reach the sidecars or cache. |
| `data-net`    | **yes**  | postgres, redis, backend        | No external exposure; DB/cache reachable only from the backend. |

The `frontend` was removed from `backend-net` (issue #1050): it now shares a
network only with the `backend`, so it can proxy `/api` but can no longer
reach `redis`, `searxng`, `mcp-docs`, or `postgres`. Confluence, Ollama and
external LLM APIs are not part of the Compose deployment at all, so that
isolation holds trivially.

The `backend` container publishes **no host port** — all API traffic goes
through the frontend nginx proxy, which applies the CSP / security headers
(`frontend/nginx-security-headers.conf`). Collaborative editing
(`GET /api/collab/:pageId`) is a WebSocket: the bundled edge has a sibling
`location ^~ /api/collab/` that issues HTTP/1.1 Upgrade with a 3600s idle
timeout. The generic `/api/` location stays SSE (`proxy_read_timeout 300`)
and does **not** Upgrade. Operators who front Compendiq with their own
proxy must do the same — the corporate nginx guide's server-scope
`Connection ""` is hostile to Upgrade unless a dedicated `/api/collab/`
location overrides it. See [`docs/integrations/reverse-proxy/`](../integrations/reverse-proxy/).
`postgres` and `redis` **must not** publish host ports in production. Development overrides
(`docker/docker-compose.*.yml`) may expose them for debugging — bound to
`127.0.0.1` only, and never merged into production.

`POSTGRES_PASSWORD` and `REDIS_PASSWORD` are required (`${VAR:?...}`) with
no baked-in defaults; `redis` runs with `maxmemory-policy noeviction`
because BullMQ stores queue/job state there and eviction would silently
drop jobs.

### Web origin routes

Use the literal, case-sensitive `/scim/v2` base on the HTTPS web origin for
Enterprise provisioning. The shared frontend sends that path and its
descendants to the backend with `/_edge/v1` prepended. This prefix is for
the backend hop only; it grants no access. The backend still checks licensing
and credentials. If the backend does not implement `/_edge/v1/scim/v2`,
provisioning through the bundled frontend is unavailable. Upgrade the backend;
nginx does not probe it or retry the request on another route.
`/api/admin/scim/` remains a separate management API.

An outer proxy must preserve the path, query, method, body and `Authorization`
header. nginx returns `400` for a namespace that matches only after
normalization or for whole `.` and `..` path segments, including encoded
forms. Resource IDs, `.search` and query strings pass through unchanged,
even when the path looks like a static asset.

`GET /health`, `/health/live`, `/health/ready` and `/health/start` on the
web origin map internally to the same paths prefixed with `/api`. Both
spellings return the backend status and body, including a `503` when not
ready. `/health` returns only status to anonymous and non-admin callers;
an authenticated administrator can see diagnostics. Use the literal,
case-sensitive paths; query strings pass through unchanged. Other probe
paths, including dot segments, duplicate separators or encoded spellings
of an alias, return `404` without reaching the backend or the SPA. There
is no alias for the management health API.

### SearXNG proxy and offline-rule boundary

`mcp-docs` connects directly to `searxng` on `backend-net`. The SearXNG
limiter consequently trusts loopback only by default and treats the mcp-docs
socket address as the client; it must not trust the whole Docker subnet and
then demand a forwarded-IP header from that direct caller.

The endpoint `mcp-docs` calls is its own `SEARXNG_URL` environment variable
(compose default `http://searxng:8080`) and is operator configuration only:
the admin UI and API expose no search endpoint, and the backend never sends a
search host to the sidecar — the admin SearXNG settings that do reach it
(result count, categories) travel as `search_web` tool arguments (#1769).

With the bundled search service, **Settings → System → Integrations → SearXNG**
lets an instance admin set a public HTTPS contact page. Search providers may
receive this address in request headers. Do not include secrets or personal
information. Saving a changed address briefly restarts the search process.
Leave it blank or clear it to exclude Wikipedia and OpenStreetMap without
disabling other engines. Deployments that set `SEARXNG_URL` manage their
search provider separately and do not display the contact field.

An operator who puts SearXNG behind a reverse proxy may set
`SEARXNG_TRUSTED_PROXIES` to comma-separated IP addresses or CIDRs. Container
startup validates and normalizes every entry before generating
`limiter.toml`, and fails on malformed input. Traefik already supplies
`X-Forwarded-For` / `X-Real-IP`; only Traefik's actual source address or a
dedicated proxy-network CIDR belongs in the trusted list. A catch-all CIDR or
the application network would let callers forge their apparent IP.

The default and installer stacks always start SearXNG; `mcp-docs` waits
for its health check. The backend owns the web-search opt-in, not a Compose
profile. Startup uses only the image's pinned ClearURLs snapshot. Radio
Browser initializes its cache locally and discovers servers on demand.
The image build checks both upstream patch points, including when rebuilding
from a release with the older remote-first loader. With [sidecar authentication](#mcp-sidecar-authentication)
configured, enabling search or upgrading an enabled installation needs no
extra service start.

## Container hardening (issue #1050)

Every service runs with least privilege. The exact values live in
`docker/docker-compose.yml` (and are mirrored by the installer's generated
compose in `scripts/install.sh`):

| Service   | `cap_drop` | extra `cap_add` | `read_only` | `mem_limit` / `cpus` / `pids_limit` |
|-----------|------------|-----------------|-------------|-------------------------------------|
| frontend  | `ALL`      | –               | **yes**     | 128m / 0.5 / 100 |
| backend   | `ALL`      | –               | **yes**     | 2048m / 2.0 / 512 |
| mcp-docs  | `ALL`      | –               | **yes**     | 256m / 0.5 / 100 |
| searxng   | `ALL`      | –               | no          | 256m / 0.5 / 200 |
| postgres  | `ALL`      | CHOWN, DAC_OVERRIDE, FOWNER, SETGID, SETUID | no | 1024m / 2.0 / 300 |
| redis     | `ALL`      | CHOWN, DAC_OVERRIDE, FOWNER, SETGID, SETUID | no | 320m / 0.5 / 100 |

- **`cap_drop: [ALL]` + `no-new-privileges:true`** on every service. The
  stateless Node/nginx services (frontend, backend, mcp-docs) already run as
  a non-root `USER` and step down to no process, so they need zero
  capabilities. The official `postgres` and `redis` images, however, start as
  root and step down to their service user via `gosu` after chowning their
  data dir — so they re-add exactly the five capabilities that step-down
  requires. A bare `cap_drop: [ALL]` on those two would fail startup.
- **`read_only: true`** is applied only to the three stateless services.
  Each gets an explicit writable `tmpfs`: frontend mounts
  `/tmp` + `/var/cache/nginx` + `/var/run` (nginx writes its pid and all
  `*_temp` paths under `/tmp`), backend and mcp-docs mount `/tmp`. The
  backend's persistent writes go to the `attachments` named volume
  (`/app/data`), which stays writable under a read-only root. `read_only` is
  intentionally **deferred** on postgres/redis/searxng because they own
  complex writable paths (data dirs, sockets, rendered settings).
- **One child process in the backend container.** The `body_text` backfill
  parses in a child of the backend (#2117): `node` with its own heap flags, an
  environment that holds `NODE_ENV` only, and no stdio but an IPC channel. At
  most one exists at a time, and only during a run that parses. It counts toward
  the backend's `mem_limit` and `pids_limit`, needs no capability and writes
  nothing, so the read-only root and `cap_drop: [ALL]` are unchanged; it ends
  with the backend (`dumb-init` is PID 1, and the child watches its parent).
- **Resource limits** use the non-swarm `mem_limit` / `cpus` / `pids_limit`
  keys, **not** `deploy.resources` — the latter is Swarm-only and is silently
  ignored by `docker compose up`. `redis`'s `mem_limit` (320m) sits above its
  own `--maxmemory 256mb` so Redis enforces its cap before Docker's OOM
  killer. Each `mem_limit` is **env-overridable** as
  `${<SERVICE>_MEM_LIMIT:-<default>}` (e.g. `BACKEND_MEM_LIMIT`,
  `POSTGRES_MEM_LIMIT` — see `.env.example`), so an operator can raise a limit
  without editing the compose file; the table values are the defaults. The
  backend default is 2048m and its **minimum is 1024m**: under a 1,024 MiB cap
  the production image idles at about 330 MiB and the `body_text` backfill
  peaked at 795 MiB with a page at the job's limits (#2117, backend and parser
  process together; arm64), so 1024m runs but leaves little room for a large
  sync, embedding batch or PDF export at the same time. Raise
  `BACKEND_MEM_LIMIT` first if the backend is OOM-killed.

### Image pinning

`docker/docker-compose.yml` is **pull-only**. `docker compose pull &&
docker compose up -d` fetches
`ghcr.io/compendiq/compendiq-ce-*:${COMPENDIQ_VERSION:-dev}`. Pin an
immutable reference for production: `COMPENDIQ_VERSION=0.6.2`, or a
`@sha256:...` digest on `image:`, so the running artifact can never be
silently repointed. The installer warns when the effective tag is a mutable
`latest`/`dev`.

To compile images from this checkout instead of pulling, merge the
source-build override:

```bash
docker compose -f docker/docker-compose.yml \
               -f docker/docker-compose.build.yml up --build
```

That override is the only compose file that carries `build:` sections.


Branch builds publish only `linux/amd64`; a push to `main` can replace
`latest` with such a build, even if a release previously made it multi-arch.
The canonical Compose file pins the four Compendiq services to
`linux/amd64`. The installer-generated Compose pins those services for `dev`
and `latest` too, so a later branch publication does not break a subsequent
pull. On ARM this requires amd64 emulation (for example Rosetta on Docker
Desktop); it does not establish that emulation is enabled or working.

For other tags the installer leaves the platform unset, so Compose selects the
daemon's native architecture. Recent semver releases provide both amd64 and
arm64; older releases or other tags may not. If a tag has no native manifest,
Compose reports the pull failure: use a supported release or explicitly set
the four service platforms to an available architecture with working emulation.
This is not a registry availability probe. `postgres` and `redis` remain
un-pinned and select their native images. Regenerating Compose replaces manual
platform edits.

### MCP sidecar authentication

The `mcp-docs` sidecar guards `/mcp` with a shared secret (`MCP_DOCS_TOKEN`,
sent in the `x-mcp-docs-token` header) on top of network isolation. Because
the sidecar runs with `NODE_ENV=production`, it **fails closed**: with no
token set it returns `401` on every `/mcp` request (the container still boots
and `/health` stays open for probes). The backend and mcp-docs must share the
same value; the installer auto-generates it into `.env` on first install and
**backfills it on upgrade** if an older `.env` predates the key. In local dev
(`NODE_ENV` unset/non-production) an unset token is a pass-through.

Before enabling web docs or rotating a token, check **both** `MCP_DOCS_URL`
and the saved Admin MCP Docs URL (`mcp_docs_url`), which takes precedence.
The backend sends the token to the configured destination. Use only a trusted
endpoint, normally `http://mcp-docs:3100/mcp` on the private network.

For manual Compose installs, `MCP_DOCS_TOKEN` is commented out in
`.env.example`. Generate a fresh random secret (at least 32 characters, e.g.
with `openssl rand -hex 32`) and store it as `MCP_DOCS_TOKEN` in the private
Compose env file. On upgrade, **replace any copied example value** even on
installer-managed deployments: backfill does not rotate a nonempty value.
Recreate **both** `backend` and `mcp-docs` with the same env file. Web docs
are optional; leaving the token unset disables production `/mcp` calls, not
the rest of the application.

## Volumes

| Volume          | Mount                                  | Contents |
|-----------------|----------------------------------------|----------|
| `postgres-data` | `/var/lib/postgresql/data` (postgres)  | Primary data + embeddings |
| `attachments`   | `/app/data` (backend)                  | Cached Confluence attachments (images, drawio, PDFs) — also configurable via `ATTACHMENTS_DIR`. Operator-supplied client inference weights live at `/app/data/client-models` (`CLIENT_MODEL_ASSETS_DIR`). |
| `searxng-config` | `/app/searxng-config` (backend, read-only in SearXNG) | Instance contact page. Preserve this volume separately from the application database. |

## PDF export fonts and SQL migrations

The frontend image also serves the analytics renderer's four Noto faces,
non-CJK SC subset and OFL notices at `/fonts/pdf/` (from `frontend/public`).
These are static same-origin assets, not JS bundle payloads or runtime CDN
dependencies. Only a report with non-WinAnsi glyphs needs its lazy Unicode
module; the browser fetches only the faces needed by that report.

The backend runtime image carries 18.1 MiB of article PDF fonts and licences
in `dist/core/services/fonts` (Noto Sans, Mono, SC, KR, Armenian, Georgian,
Symbols and Symbols 2; SIL OFL 1.1). The four additions in #1970 total
855,704 font bytes before licences. The image also ships startup SQL migrations in
`dist/core/db/migrations`. `tsc` emits no assets: `npm run build -w backend`
copies the fonts from `backend/src/core/services/fonts` (#1729) and the
top-level `*.sql` files from `backend/src/core/db/migrations` (excluding
`__tests__/`, #2012), so both Dockerfiles, which copy the built `dist`, ship
them without a separate `COPY` step. A missing required PDF font fails that
export with `PDF export font missing`; optional faces are read only when
needed. Without the migrations the compiled backend fails on startup with
`ENOENT` reading `dist/core/db/migrations`.

## Backup process boundaries

```mermaid
flowchart LR
    browser(["Admin browser"])
    publicS3[("Public S3-compatible service")]
    encrypted["Encrypted backup file"]
    kms["EE only: AWS KMS / Vault Transit"]
    replicas[("EE: up to two replica targets<br/>independent prefixes / outcomes")]
    recoveryConfig["Offline endpoint + credentials<br/>outside protected database"]

    subgraph online["Online backend process"]
        beBackup["Backup exporter<br/>postgresql17-client: pg_dump<br/>constant-memory stream"]
        dr["EE DR verifier"]
    end

    subgraph offline["Standalone restore boundary (Fastify offline)"]
        cli["backend/scripts/restore-backup.ts<br/>postgresql17-client: pg_restore"]
        stage[("mode-0700 staging<br/>beside ATTACHMENTS_DIR")]
    end

    pg[("PostgreSQL 17")]
    attachments[("Live ATTACHMENTS_DIR<br/>same filesystem as staging")]

    pg -- "pg_dump -Fc" --> beBackup
    sandbox[("Disposable DR database")]
    attachments -- "attachment read streams" --> beBackup
    beBackup -- "30-second ticket download" --> browser
    beBackup -- "validated public HTTP(S)" --> publicS3
    browser -- "EE runtime-gated settings; no cloud credentials" --> beBackup
    beBackup -- "EE: one policy snapshot / wrapped data key" --> kms
    beBackup -- "EE: version retention + hold reads;<br/>exact-version deletion, no bypass" --> publicS3
    beBackup -- "EE: bounded, backpressured fanout" --> replicas
    replicas -- "encrypted object; complete destination key" --> cli
    recoveryConfig -- "no source configuration DB lookup" --> cli
    publicS3 -- "latest candidate" --> dr
    dr -- "authenticated manifest age + restore" --> sandbox
    dr -- "RPO seconds / duration milliseconds" --> pg

    encrypted --> cli
    kms -- "EE: unwrap key from archive metadata" --> cli
    cli -- "authenticate + validate<br/>stream to disk" --> stage
    stage -- "rename swap after validation" --> attachments
    cli -- "pg_restore<br/>--single-transaction" --> pg

    classDef ext fill:#fff,stroke:#333
    classDef svc fill:#eefbe8,stroke:#4caf50
    classDef data fill:#eef6ff,stroke:#4a90e2
    class browser,publicS3,encrypted ext
    class beBackup,cli svc
    class pg,attachments,stage data
```

Enterprise uses the unmodified shared frontend. KMS and Object Lock are optional
backend extensions, gated by the live `enterprise_backup_dr` entitlement on
configuration writes. KMS policy-read failures refuse backup creation; a
successfully resolved policy remains fixed for that upload. Object Lock is a
future-upload policy, not a deletion override: pruning authenticates each
stored version's retention and legal-hold metadata even after the setting is
disabled, and refuses deletion when that metadata cannot be read.

The backend runtime image installs `postgresql17-client` in both CE and
Enterprise runtimes so the online exporter can spawn `pg_dump`. The exporter
creates a read-only repeatable-read PostgreSQL transaction, exports its
snapshot, passes `--snapshot` to `pg_dump`, and only then enumerates attachment
files; the transaction and pooled connection are closed after the child exits.
No database or attachment payload is staged on the backend root filesystem.
Restore is not an API and does not run inside the serving Fastify process. The
operator launches the standalone source-tree CLI where `POSTGRES_URL` can reach
PostgreSQL, `pg_restore` is installed, and the real `ATTACHMENTS_DIR` is mounted.

The restore stage is a temporary directory under the parent of
`ATTACHMENTS_DIR`, with mode `0700`. It must be on the same filesystem as the
live tree so attachment installation and rollback use atomic renames. The
stage holds a complete decrypted database dump and attachment tree, so its
filesystem needs that much free capacity in addition to the live data.
PostgreSQL and the live attachment tree are not touched until the complete
archive has authenticated and passed manifest, member, checksum, size,
fingerprint, and migration validation.

## Additional compose files

- `docker-compose.confluence.yml` — spins up a throwaway Confluence DC for
  local integration testing.
- `docker-compose.test.yml` — local test services (Postgres on `:5433`, Redis
  ephemeral). PR Check provisions its PostgreSQL and Redis as job-local services.

## Pull-request browser stack (#1543)

PR Check runs `Playwright E2E` for relevant source, test, configuration and
workflow changes, and on every manual dispatch. Change-detection failures
fail open into running the job. It does not need external service secrets.

```mermaid
flowchart LR
    pr["Relevant PR or manual dispatch"] --> build["npm ci + build"]
    build --> backend["Compiled backend<br/>:3051"]
    build --> preview["Vite preview<br/>:8081"]
    backend --> pg[("Job-local pgvector 17<br/>kb_e2e")]
    backend --> redis[("Job-local Redis 8")]
    preview -->|"API + WebSocket proxy"| backend
    setup["Fresh-instance setup + open registration"] --> preview
    setup --> chromium["Chromium specs<br/>one worker"]
    chromium --> collab["Collab project<br/>provisioned admin"]
    collab --> report["Executed / skipped summary<br/>selected skips fail"]
    report -->|"failure"| artifacts["HTML + traces + screenshots<br/>7-day retention"]
```

`E2E_CI=1` validates loopback URLs and the dedicated `kb_e2e` database name
before starting servers. The global setup then refuses an already-provisioned
instance, creates the first admin with `POST /api/setup/admin`, logs in, and
uses `PUT /api/admin/settings` to open registration. A real registration
probe verifies that setting; the probe user is deleted afterward.

The disposable instance gets `rateLimitAuth=1000`, `rateLimitGlobal=10000`
and `rateLimitAdmin=1000`. Serial workers avoid shared-instance races; raising
the CI-only auth limit avoids exhausting the normal five requests/minute even
when tests run serially. The collaboration project runs after Chromium and
restores its instance settings. Production rate-limit defaults are unchanged.

The checked-in CI exclusion list is deliberately narrow:

| Spec | Why it is outside this job |
|---|---|
| `confluence-sync.spec.ts` | Real Confluence instance and `E2E_CONFLUENCE_URL` / `E2E_CONFLUENCE_PAT`. The mocked Confluence flow runs in CI. |
| `llm-providers.spec.ts` | Live Ollama-compatible endpoint (`E2E_LLM_URL`) and a fresh first-admin fixture. |
| `think-toggle.spec.ts` | Dedicated LLM request-log harness (`E2E_LLM_URL`, `MOCK_REQ_LOG`) and a fresh first-admin fixture. |

These specs remain available in normal local mode; exclusion is not a passing
test result. Every selected CI test must execute. The custom reporter rejects
zero executed tests and any selected skip, writes counts to the job summary,
and preserves failures/timeouts. Playwright also rejects an empty selection.

To reproduce the job locally, start **disposable** PostgreSQL/Redis with a
fresh `kb_e2e` database. Export `POSTGRES_URL`, `REDIS_URL`, `JWT_SECRET`,
`PAT_ENCRYPTION_KEY`, `COLLAB_E2E_ADMIN` and `COLLAB_E2E_PASSWORD` for that
stack, then run from the repository root:

```bash
npm ci
npm run build
npx playwright install chromium
npx vitest run --config e2e/vitest.config.ts
E2E_CI=1 E2E_BASE_URL=http://localhost:8081 \
  VITE_API_PROXY_TARGET=http://localhost:3051 COOKIE_SECURE=false \
  npm run test:e2e
```

The two HTTP ports must be free; CI mode never reuses running servers.
Recreate only the disposable database and clear only its Redis before another
CI-mode run. To test an already-running development installation instead, omit
`E2E_CI` and set `E2E_BASE_URL` plus the existing collaboration admin credentials;
normal mode neither provisions nor relaxes instance rate limits.

For `confluence-create.spec.ts`, prefer the disposable CI recipe above. The
browser runner serves a simulated Confluence on `127.0.0.1` at a random port.
The backend must share the runner's loopback network; a backend in a separate
container normally cannot reach it. Outside `E2E_CI=1`, use a disposable
loopback HTTP origin with open registration and **article AI policy already
enabled**. Only the fresh CI stack may temporarily enable that policy.

## Enterprise image

`docker/Dockerfile.enterprise` is a multi-stage template that overlays the
`@compendiq/enterprise` package onto the backend image. It builds the backend
with the same `npm run build -w backend`, so both the PDF export fonts and the
SQL migrations arrive with `dist`; an overlay that compiles another way must
copy both `backend/src/core/services/fonts` to `dist/core/services/fonts` and
`backend/src/core/db/migrations/*.sql` (excluding `__tests__/`) to
`dist/core/db/migrations`. It does **not**
modify the frontend image — the frontend is identical in CE and EE
deployments and gates Enterprise UI at runtime (see
[`04-frontend-structure.md`](./04-frontend-structure.md)).

## Multi-replica `backend` (v0.4+)

From v0.4 onward the `backend` service is safe to run with N≥2 replicas
behind a load balancer. The state-sharing primitives that make this work
are documented in [ADR-024](../ARCHITECTURE-DECISIONS.md#adr-024-multi-instance-readiness-horizontally-scaled-backend);
this section is the operator view.

```mermaid
flowchart LR
    lb["<b>Load balancer</b><br/>(operator-supplied)<br/>e.g. nginx, Traefik, ALB"]

    subgraph backend_replicas["backend service (scale N)"]
        be1["<b>backend-1</b><br/>:3051"]
        be2["<b>backend-2</b><br/>:3051"]
        beN["<b>backend-N</b><br/>:3051"]
    end

    subgraph data_net["data-net (internal)"]
        pg[("<b>postgres</b><br/>:5432")]
        rd[("<b>redis</b><br/>:6379<br/>pub/sub + BullMQ")]
    end

    lb --> be1
    lb --> be2
    lb --> beN

    be1 --> pg
    be2 --> pg
    beN --> pg
    be1 --> rd
    be2 --> rd
    beN --> rd

    classDef ext fill:#fff,stroke:#333
    classDef svc fill:#eefbe8,stroke:#4caf50
    classDef data fill:#eef6ff,stroke:#4a90e2
    class lb ext
    class be1,be2,beN svc
    class pg,rd data
```

### What's shared via Redis

| Concern | Mechanism | Channel / Key |
|---|---|---|
| Provider config invalidation | Pub/sub (advisory-only payloads) | `provider:cache:bump`, `provider:deleted` |
| LLM admin settings (concurrency, queue depth) | Pub/sub + cached getters | `admin:llm:settings` |
| IP allowlist hot-reload | Pub/sub | `ip_allowlist:changed` |
| Confluence SSRF allowlist | Dedicated `ssrf-allowlist-bus` | `ssrf:allowlist:changed` |
| Sync conflict / PII / license / per-page-restriction policy | Pub/sub | `sync:conflict:policy:changed`, `pii:policy:changed`, `license:changed` |
| SMTP configuration (`PUT /api/admin/smtp`) | Pub/sub reload signal (empty payload, never a setting); each replica re-reads the `smtp_*` rows, also on bus reconnect | `smtp:config:changed` |
| Recurring jobs (sync tick, retention prune, embedding tick, webhook outbox poll) | BullMQ `upsertJobScheduler` with stable IDs | Redis queue keys |
| Sync run mutual exclusion (scheduler and manual `POST /api/sync`) | Redis SET-NX lock | `sync:worker:lock` |
| Embedding locks | Redis SET-NX | `embedding:lock:{userId}` (per-user fairness) and `embedding:lock:__reembed_all__` (global re-embed) |

### Operator requirements

1. **`trustProxy` MUST be set to your LB's CIDR — never `true`.**
   `trustProxy: true` lets any client forge `X-Forwarded-For`, breaking
   IP-allowlist enforcement and audit-log accuracy. The default
   loopback-only configuration (`127.0.0.1/32`, `::1/128`) is safe for
   single-replica dev. **There is no `TRUST_PROXY_CIDR` env var** — the
   trusted-proxy CIDRs are loaded from
   `admin_settings.ip_allowlist.trustedProxies` (a JSONB array of
   CIDR strings) at boot, with cluster-wide hot-reload via the
   `ip_allowlist:changed` cache-bus channel. Configure via the
   Settings → IP allowlist admin tab in Enterprise builds, or via a
   direct `admin_settings` row for CE-only deployments. See
   `docs/ADMIN-GUIDE.md` → IP Allowlist → Trust-proxy behaviour.

2. **`stop_grace_period: 60s` on the `backend` service** so SIGTERM has
   time to drain HTTP handlers + finish active BullMQ jobs before
   SIGKILL. Shipped in `docker/docker-compose.yml`, the installer compose
   (`scripts/install.sh`), and `docker/docker-compose.ee.yml`, so both CE
   and EE deployments get it out of the box. See ADR-024 →
   Graceful-shutdown order.
   Observer SSE streams with no lifetime of their own (page presence, bulk
   progress) are ended by a `preClose` hook so an open browser tab cannot
   hold the drain until the deadline (#2134).

3. **Redis must be reachable from every replica** with low latency
   (single-digit ms LAN). Pub/sub is advisory at-most-once — the
   `redis-cache-bus` `onReconnect` hook cold-reloads cached settings
   after any disconnect, so a brief Redis blip costs a fan of
   uncached reads, not desync.
   Provider reconnects also invalidate local provider configuration and all
   per-provider dispatchers and breakers, including resources for providers
   tested without a use-case assignment; the next resolution reads Postgres.

4. **Postgres connection sizing.** Each replica opens its own pool;
   default size × replicas should stay below `max_connections` at the
   Postgres side. Tune `PG_POOL_MAX` if scaling past 4 replicas.

5. **Redis kernel tuning (production hosts only).** On boot, Redis
   logs `WARNING Memory overcommit must be enabled!`. On dev/test
   machines this is harmless. For production deployments, set
   `vm.overcommit_memory=1` on the host
   (`sysctl vm.overcommit_memory=1`, then persist in
   `/etc/sysctl.conf`) so background saves don't fail under
   low-memory conditions.

6. **Health probes.** Use `GET /api/health` for the LB readiness probe
   (public, no auth). Use `GET /api/internal/health?token=<t>` for an
   external mgmt poller — token-gated, returns richer diagnostics
   (version, edition, dirty pages, last-sync timestamp, error rate).
   The token lives in `admin_settings.health_api_token` (seeded by
   migration 072). Admins rotate it via
   `POST /api/admin/health-api/rotate` (admin-only, returns the new
   token).

### Compose example (2 replicas)

```yaml
# docker/docker-compose.ee.yml — excerpt
services:
  backend:
    # `:latest` tracks the latest stable release on `main`; pin to a
    # versioned tag like `:0.6.2` for reproducible production deploys,
    # or `:dev` for staging environments that want dev-branch nightlies.
    image: ghcr.io/compendiq/compendiq-ee-backend:latest
    stop_grace_period: 60s   # SIGTERM → drain → SIGKILL
    environment:
      # Trusted-proxy CIDRs are NOT an env var — set them via
      # Settings → IP allowlist (admin UI) or by writing the
      # admin_settings.ip_allowlist row directly. See operator
      # requirement #1 above.
      POSTGRES_URL: "postgres://…"
      REDIS_URL: "redis://redis:6379"
      JWT_SECRET: "${JWT_SECRET}"
      PAT_ENCRYPTION_KEY: "${PAT_ENCRYPTION_KEY}"
```

Bring up two replicas with:

```bash
docker compose --env-file .env -f docker/docker-compose.ee.yml up -d --scale backend=2
```

Note: Compose's `deploy.replicas` is Docker Swarm syntax and is
**ignored** by `docker compose up` — use `--scale backend=N` on the
command line, or define the replicas in your orchestrator (Kubernetes
`replicas:`, ECS desired count, Nomad `count`, etc.) for production.

The same compose works for CE — replace the `ee-backend` image with
`compendiq-ce-backend` and remove EE-only environment variables.

### Out of scope (v0.4)

- Dedicated worker container (deferred to v0.5; current model has every
  replica run both HTTP and BullMQ workers).
- Active-active across regions (Redis pub/sub is single-cluster).
- Auto-scaling on queue depth (BullMQ exposes the metrics; orchestration
  is operator-defined).

