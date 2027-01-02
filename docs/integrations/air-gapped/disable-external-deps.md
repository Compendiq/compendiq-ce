# Disabling external dependencies for air-gapped deploys

_last-verified: TBD (draft ships with v0.4; founder VM test pending)_

Compendiq's default configuration trusts it has internet access. This reference lists every outbound dependency and how to neutralise it so the stack runs clean inside an air-gapped network.

## Backend

### OpenTelemetry (off by default — verify)

```env
OTEL_ENABLED=false
# The next two are ignored when OTEL_ENABLED is false, but set them
# anyway so a future reviewer can't accidentally flip OTEL_ENABLED=true
# and start leaking spans to an unreachable collector.
OTEL_EXPORTER_OTLP_ENDPOINT=
```

### LLM providers

By default the first-boot code seeds an `llm_providers` row for Ollama (always local). If you also seeded a row for Azure / OpenAI during an earlier test run, delete it from Settings → AI → AI Models before running disconnected:

```sql
DELETE FROM llm_providers WHERE base_url ~ '(openai\.com|azure\.com)';
```

After the first boot, the seed-only env vars (`OPENAI_BASE_URL`, `OPENAI_API_KEY`) have no effect. Leaving them unset is still the cleanest configuration.

### Email / SMTP

Compendiq's SMTP client only connects when a user or worker triggers an outbound email. Pointing it at an internal relay is fine:

```env
SMTP_HOST=smtp.corp.example.com
SMTP_PORT=587
SMTP_USER=compendiq-notifier
SMTP_PASS=...
SMTP_FROM=compendiq-notifier@corp.example.com
SMTP_ENABLED=true
```

If you have no internal mail server, leave `SMTP_ENABLED=false` and notifications degrade to in-app only.

### Package-manager probes

Production images never call npm / apt — images are frozen at build time. Double-check by tailing backend logs for `registry.npmjs.org` or `deb.debian.org`:

```bash
docker compose logs backend | grep -E "registry\.npmjs|deb\.debian" || echo "(clean)"
```

`(clean)` is the expected output.

## Frontend

### Update checks

The frontend bundle does not ship an automatic update-check. Nothing to disable.

### Analytics

No third-party analytics are bundled. Nothing to disable.

### CDNs

All fonts, icons, and runtime libraries are self-hosted inside the frontend image. No CDN lookups are issued at runtime. The draw.io webapp is also bundled into the image (see `frontend/Dockerfile`'s draw.io stage).

## Web search (MCP Docs and SearXNG)

Leave web search **off** (the default). Both the standard Compose file and
the installer start `mcp-docs` and `searxng`. Keep both services: `mcp-docs`
waits for SearXNG's local health check. Starting or restarting the bundled
search service does not fetch tracker rules or look up public search servers.
Docker image downloads are separate; side-load the images before startup.

SearXNG always uses the ClearURLs rules bundled in its image, even online.
The rules refresh only when you install a release with an updated snapshot,
not on a timer or restart. Radio Browser discovers servers on a radio query,
not at startup.

An upgrade preserves an existing admin opt-in. Check it before disconnecting:
searches, URL fetches and explicit admin tests can contact external services.
The installer generates a shared token, so enabling MCP Docs on a connected
installer-managed stack needs no restart. Manual Compose leaves the token
unset. Before setting it or enabling search, verify that `MCP_DOCS_URL` and
the saved Admin MCP Docs URL (which takes precedence) are trusted. Set a
fresh random `MCP_DOCS_TOKEN` in the private Compose env file and recreate
both `backend` and `mcp-docs` together if configuring the token manually.
See [MCP sidecar authentication](../../architecture/05-deployment.md#mcp-sidecar-authentication).

For internal searches only, set `SEARXNG_URL` to a trusted SearXNG instance
configured with internal engines. This does not restrict URL fetches; keep
network egress restrictions in place.

## What's left after all of this?

The only remaining outbound connections in a properly-disabled deployment are:

1. **Compendiq backend → Confluence DC** (the customer's own instance — same network usually)
2. **Compendiq backend → Ollama** (same host or internal network)
3. **Compendiq backend → SMTP relay** (if enabled)

Any other outbound connection is a bug — file an issue tagged `air-gapped` with the destination and stack trace.

## Verification

To check startup, observe DNS queries and outbound connection attempts from
all six containers on an isolated install, starting before the services.
Include a login and a SearXNG restart over at least 150 seconds. Distinguish
internal service names, health checks and configured local destinations from
external traffic. Blocked connections still count as attempts.

For a separate snapshot of established connections on a Linux host:

```bash
# Any connection from the backend container to anywhere but the three
# targets above is suspicious. Adjust the grep filter for your internal IPs.
sudo ss -tnp | grep $(docker inspect -f '{{.State.Pid}}' compendiq-backend-1) \
    | awk '{print $5}' | sort -u
```

Expected output: your Ollama IP, your Confluence IP, and optionally your SMTP IP. Nothing else.
