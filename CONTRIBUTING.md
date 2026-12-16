# Contributing to Compendiq

Thank you for your interest in contributing to Compendiq! This guide will help you get started.

## Prerequisites

- **Node.js** >= 22.19.0 (24 recommended)
- **Docker** + **Docker Compose** (for PostgreSQL and Redis)
- **Git**

PostgreSQL 17 (with pgvector) and Redis 8 run via Docker Compose -- no manual installation required.

## Local Development Setup

### 1. Clone the repository

```bash
git clone https://github.com/Compendiq/compendiq-ce.git
cd compendiq-ce
```

### 2. Install dependencies

Always install from the repo root (npm workspaces):

```bash
npm install
```

For a checkout with an unchanged lockfile, use `npm ci`. It installs the locked
versions; it does not choose newer releases. The repository does not enforce a
release cooldown through npm. When changing a lockfile, the CE maintainer
reviewing the change must verify **each newly selected package version**,
including transitives: check its version's timestamp in `npm view <package> time
--json` is at least 24 hours old and match `npm view <package>@<version>
dist.integrity` to the lockfile. Record the result in the PR; if a version is
too new, wait or choose an older compatible release and recheck.

### 3. Configure environment

```bash
cp .env.example .env
```

Edit `.env` and set `JWT_SECRET` and `PAT_ENCRYPTION_KEY` to random strings of at least 32 characters. The other defaults are suitable for local development.

### 4. Start infrastructure services

```bash
docker compose -f docker/docker-compose.yml up -d
```

This starts PostgreSQL 17 (with pgvector, port 5432) and Redis 8 (port 6379). Database migrations run automatically when the backend starts.

### 5. Start development servers

```bash
npm run dev
```

This starts both the backend (port 3051) and frontend (port 5273) with hot reload.

Open http://localhost:5273 to access Compendiq. The first registered user automatically gets the admin role.

## Branch Workflow

Compendiq follows a strict branching model:

```
feature/* --> dev --> main
```

1. **Branch from `dev`** as `feature/<description>` (e.g., `feature/add-export-csv`)
2. **PRs must target `dev`**, never `main` directly
3. Only `dev -> main` merges are allowed to target `main`
4. Never push directly to `main`

## Making Changes

### Code Style

- **TypeScript strict mode** -- no `any` types unless absolutely necessary
- **ESLint** -- flat config in each workspace, run `npm run lint` before committing
- **Readability first** -- explicit over clever, descriptive variable names
- **Zod validation** -- use schemas from `@compendiq/contracts` on all API boundaries
- **Parameterized SQL only** -- never use string concatenation for queries

### Testing

Every change requires tests:

```bash
# Run all tests (contracts + backend + frontend)
npm test

# Backend tests only (uses real PostgreSQL on port 5433)
npm run test -w backend

# Frontend tests only (jsdom environment)
npm run test -w frontend

# Single test file
cd backend && npx vitest run src/path/file.test.ts

# MCP docs sidecar tests (requires a real Redis reachable at the test URL)
(cd mcp-docs && MCP_DOCS_TEST_REDIS_URL=redis://127.0.0.1:6481 npm test)

# E2E tests (requires running backend + frontend)
npm run test:e2e

# Bundled nginx HTTP tests (Docker Compose; local node:24-alpine and
# ghcr.io/compendiq/compendiq-ce-frontend:dev images, amd64 for the latter)
npx vitest run --config scripts/vitest.config.ts scripts/nginx.test.ts
```

Backend tests use a real PostgreSQL database (port 5433, configured via `POSTGRES_TEST_URL`). Only external API calls (Confluence, Ollama) should be mocked in tests -- never mock the database or pure utility functions. PR Check runs backend tests without coverage; `coverage.yml` on push to `dev`/`main` holds the floors.

### Type Checking

```bash
npm run typecheck
```

## Pull Request Checklist

Before submitting a PR, verify:

- [ ] All tests pass (`npm test`)
- [ ] Type checking passes (`npm run typecheck`)
- [ ] Linting passes (`npm run lint`)
- [ ] Documentation is updated if needed (`docs/`, `.env.example`, `CLAUDE.md`)
- [ ] No secrets committed (`.env`, API keys, PATs, passwords)
- [ ] PR targets `dev`, not `main`
- [ ] Commit messages are concise and describe "why", not "what"

## Project Structure

| Directory | Purpose |
|-----------|---------|
| `backend/src/core/` | Shared infrastructure (no domain imports) |
| `backend/src/domains/` | Domain business logic (confluence, llm, knowledge) |
| `backend/src/routes/` | API route handlers grouped by domain |
| `frontend/src/features/` | Domain-grouped UI components |
| `frontend/src/shared/` | Reusable components, hooks, utilities |
| `packages/contracts/` | Shared Zod schemas + TypeScript types |
| `docker/` | Docker Compose files (dev + production) |
| `docs/` | Architecture decisions and guides |

### Domain Boundary Rules

Import restrictions are enforced by ESLint (`eslint-plugin-boundaries`) --
see `backend/eslint.config.js`, `docs/architecture/03-backend-domains.md`
and issue #1347 for the full detail:

- **core** -- no domain or route imports
- **confluence** -- can import core + llm
- **llm** -- can import core only
- **knowledge** -- can import core + llm + confluence
- **routes/foundation** -- can import core + llm + confluence (the health
  check, list-models, the LLM admin knobs, the confidence-basis resolver,
  and the Confluence connection test/sync overview all live there)
- **routes/confluence** -- can import core + confluence
- **routes/llm** -- can import core + llm + confluence (sub-page context,
  `getClientForUser` -- this allowance predates #1347)
- **routes/knowledge** -- can import core + llm + confluence + knowledge (the
  top-level aggregator -- it can import any domain)

The rule was silently inert for every route file until #1347 fixed the
element patterns (they matched a subfolder of each `routes/<domain>/`
directory rather than the files inside it) and turned on
`boundaries/no-unknown-files`, so a file that maps to no declared element
now fails lint. `backend/src/eslint-boundaries.test.ts` is a guard test
that pins both directions with synthetic probe source.

## Security

- Never commit `.env` files, API keys, PATs, or passwords
- Confluence PATs must be encrypted with AES-256-GCM (never stored in plaintext)
- All user content sent to LLMs must be sanitized (prompt injection guard)
- All API inputs must be validated with Zod schemas
- Use parameterized SQL only (no string concatenation)

## AI-Assisted Development

This project includes a `CLAUDE.md` file with detailed instructions for AI coding assistants. If you use Claude Code or similar tools, they will automatically pick up these guidelines.

## Architecture Decisions

All architectural decisions are documented in `docs/ARCHITECTURE-DECISIONS.md`. Please review relevant ADRs before making structural changes, and propose new ADRs for significant architectural changes.

## License

By contributing to Compendiq, you agree that your contributions will be licensed under the [GNU Affero General Public License v3.0](LICENSE).
