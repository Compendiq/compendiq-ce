#!/usr/bin/env bash
# Memory evidence of the body_text backfill (#2117, design B §4.1.8).
#
# Runs the production backend image under a 1,024 MiB memory limit against
# seeded worst-case pages and writes one JSON record per run:
#   M-<phase>-<arch>-<native|emulated>-<parent configuration>-<input>.json
# Positive runs: every input (W0 … W5) under every parent configuration
# (no flag, --max-old-space-size=768, NODE_OPTIONS=--max-old-space-size=768).
# Negative run: a parent heap below the job's need (--max-old-space-size=160)
# must end `failed` / `parent_heap_limit` without claiming anything.
# Exit status 0 only if every record exists and is `pass`. One outcome is
# repeated once: a record that is `invalid_fixture` only because the job
# reports the seeded large pair `unevaluable`, and that shows exactly the pass
# without that pair (terminal line, state, every stored text, the load at its
# transfer) with no failure of its own, is run again with a large pair of
# 8 MiB html. The repeat is stored
# under its own name (`…-<input>-large8.json`) beside the first record, which
# is kept; a failed record is never repeated or replaced. The final decision
# is read back from the stored records, so a missing record fails the run.
#
# usage: scripts/backfill-memory-evidence.sh [options]
#   --image <ref>        backend image to measure (default: built from this checkout)
#   --platform <p>       linux/arm64 or linux/amd64 for the backend (default: the engine's)
#   --phase <name>       phase in the record names (default: M1)
#   --out <dir>          where the records go (default: ./backfill-memory-evidence)
#   --inputs "<list>"    default: "W0 W1 W2 W3 W4a W4b W4c W5"
#   --configs "<list>"   default: "noflag argv768 nodeoptions768"
#   --no-negative        skip the negative run
# Environment: BACKFILL_MEMORY_LABEL (label of every container it starts,
# default compendiq.backfill-memory=1). Needs docker, node and the
# repository's dependencies (`npm ci`, contracts built).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
IMAGE=""
PLATFORM=""
PHASE="M1"
OUT="$PWD/backfill-memory-evidence"
INPUTS="W0 W1 W2 W3 W4a W4b W4c W5"
CONFIGS="noflag argv768 nodeoptions768"
NEGATIVE=1
while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="$2"; shift 2 ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    --phase) PHASE="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --inputs) INPUTS="$2"; shift 2 ;;
    --configs) CONFIGS="$2"; shift 2 ;;
    --no-negative) NEGATIVE=0; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

LABEL="${BACKFILL_MEMORY_LABEL:-compendiq.backfill-memory=1}"
RUN_ID="bfmem-$$"
NETWORK="$RUN_ID-net"
PG="$RUN_ID-pg"
REDIS="$RUN_ID-redis"
BACKEND="$RUN_ID-backend"
PG_PASSWORD="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
REDIS_PASSWORD="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
JWT_SECRET="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
PAT_ENCRYPTION_KEY="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
WORK="$(mktemp -d)"
MEMORY="1024m"

cleanup() {
  docker rm -f -v "$BACKEND" "$PG" "$REDIS" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

ENGINE_ARCH="$(docker info --format '{{.Architecture}}')"
case "$ENGINE_ARCH" in aarch64|arm64) ENGINE_ARCH=arm64 ;; x86_64|amd64) ENGINE_ARCH=amd64 ;; esac
[ -n "$PLATFORM" ] || PLATFORM="linux/$ENGINE_ARCH"
ARCH="${PLATFORM#linux/}"
EMULATED=false
[ "$ARCH" = "$ENGINE_ARCH" ] || EMULATED=true
# Every wait has a deadline: 20 minutes native, 60 minutes emulated. The
# negative run must report its refusal within 120 s (an emulated backend
# needs longer only to start, and is not judged on time).
DEADLINE_SECONDS=1200
NEGATIVE_DEADLINE_SECONDS=120
if [ "$EMULATED" = true ]; then
  DEADLINE_SECONDS=3600
  NEGATIVE_DEADLINE_SECONDS=900
fi

if [ -z "$IMAGE" ]; then
  IMAGE="compendiq-ce-backend:backfill-memory-$ARCH"
  echo "building $IMAGE ($PLATFORM)" >&2
  docker build --platform "$PLATFORM" --label "$LABEL" -f "$ROOT/backend/Dockerfile" -t "$IMAGE" "$ROOT" >&2
fi

mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd -P)"
docker network create --label "$LABEL" "$NETWORK" >/dev/null
docker run -d --name "$PG" --label "$LABEL" --network "$NETWORK" -p 127.0.0.1::5432 \
  -e POSTGRES_USER=kb_user -e POSTGRES_PASSWORD="$PG_PASSWORD" -e POSTGRES_DB=postgres \
  pgvector/pgvector:pg17 >/dev/null
docker run -d --name "$REDIS" --label "$LABEL" --network "$NETWORK" \
  redis:8-alpine redis-server --requirepass "$REDIS_PASSWORD" >/dev/null
for _ in $(seq 1 60); do
  docker exec "$PG" pg_isready -U kb_user -d postgres >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$PG" pg_isready -U kb_user -d postgres >/dev/null
PG_PORT="$(docker port "$PG" 5432/tcp | head -1 | sed 's/.*://')"

psql_admin() { docker exec -i "$PG" psql -q -v ON_ERROR_STOP=1 -U kb_user -d postgres "$@"; }
seed_tool() { # <database> <args…>
  local database="$1"; shift
  (cd "$ROOT/backend" && POSTGRES_URL="postgresql://kb_user:$PG_PASSWORD@127.0.0.1:$PG_PORT/$database" \
    LOG_LEVEL=silent npx tsx scripts/backfill-memory/seed.ts "$@")
}

# record_name <input> <configuration> → the name of that run's record (no directory, no extension)
record_name() {
  echo "M-$PHASE-$ARCH-$([ "$EMULATED" = true ] && echo emulated || echo native)-$2-$1"
}

# run_one <input> <configuration> <deadline seconds> [large html MiB] [record suffix] → exit status of the record
# (0 pass, 3 repeat with the smaller large pair, anything else final)
run_one() {
  local input="$1" configuration="$2" deadline="$3" large="${4:-10}" suffix="${5:-}"
  local database raw manifest name record started result
  database="bfmem_$(echo "${input}_${configuration}" | tr '[:upper:]' '[:lower:]')"
  raw="$WORK/$input-$configuration$suffix"
  manifest="$raw/manifest.json"
  name="$(record_name "$input" "$configuration")$suffix"
  record="$OUT/$name.json"
  rm -rf "$raw"; mkdir -p "$raw"
  # A record left by an earlier invocation is no evidence of this one.
  rm -f "$record" "${record%.json}.job.jsonl"
  psql_admin -c "DROP DATABASE IF EXISTS $database WITH (FORCE)" -c "CREATE DATABASE $database"
  seed_tool "$database" seed "$input" "$manifest" "$large" >&2
  # A fresh queue: the startup kick of the job is deduplicated by its job id.
  docker exec "$REDIS" redis-cli --no-auth-warning -a "$REDIS_PASSWORD" FLUSHALL >/dev/null

  local -a node_flags=() node_env=()
  case "$configuration" in
    noflag) ;;
    argv768) node_flags=(--max-old-space-size=768) ;;
    nodeoptions768) node_env=(-e NODE_OPTIONS=--max-old-space-size=768) ;;
    argv160) node_flags=(--max-old-space-size=160) ;;
    *) echo "unknown parent configuration: $configuration" >&2; return 2 ;;
  esac
  docker rm -f -v "$BACKEND" >/dev/null 2>&1 || true
  # The backend service of docker/docker-compose.yml at its minimum memory
  # limit. RETENTION_VERSIONS_MAX: the inputs hold up to 200 history copies of
  # one page, and the retention job (which also runs at startup) would delete
  # all but the default 50 of them before the pass reads them.
  docker run -d --name "$BACKEND" --label "$LABEL" --platform "$PLATFORM" --network "$NETWORK" \
    --memory="$MEMORY" --memory-swap="$MEMORY" --cpus=2 --pids-limit 512 \
    --read-only --tmpfs /tmp -v /app/data --cap-drop ALL --security-opt no-new-privileges:true \
    -e NODE_ENV=production -e BACKEND_PORT=3051 -e LOG_LEVEL=info -e ATTACHMENTS_DIR=/app/data/attachments \
    -e RETENTION_VERSIONS_MAX=1000 \
    -e JWT_SECRET="$JWT_SECRET" -e PAT_ENCRYPTION_KEY="$PAT_ENCRYPTION_KEY" \
    -e POSTGRES_URL="postgresql://kb_user:$PG_PASSWORD@$PG:5432/$database" \
    -e REDIS_URL="redis://:$REDIS_PASSWORD@$REDIS:6379" \
    ${node_env[@]+"${node_env[@]}"} \
    "$IMAGE" node ${node_flags[@]+"${node_flags[@]}"} --import ./dist/telemetry-register.js dist/index.js >/dev/null

  started="$(date +%s)"
  result=timeout
  while [ $(( $(date +%s) - started )) -lt "$deadline" ]; do
    if docker logs "$BACKEND" 2>&1 | grep -q '"msg":"body_text backfill run finished"'; then result=finished; break; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$BACKEND" 2>/dev/null)" != true ]; then result=container_exited; break; fi
    sleep 2
  done

  docker logs "$BACKEND" 2>&1 | grep '"msg":"body_text backfill run finished"' > "$raw/terminal.jsonl" || true
  docker logs "$BACKEND" 2>&1 | grep '"msg":"body_text backfill residual"' > "$raw/residual.jsonl" || true
  # Every line of the job (ids, counters and fixed codes only), kept beside the record.
  docker logs "$BACKEND" 2>&1 | grep '"job":"body_text_backfill"' > "${record%.json}.job.jsonl" || true
  docker inspect -f '{"oomKilled":{{.State.OOMKilled}},"restartCount":{{.RestartCount}},"exitCode":{{.State.ExitCode}},"running":{{.State.Running}}}' \
    "$BACKEND" > "$raw/inspect.json"
  if [ "$result" != container_exited ]; then
    docker exec "$BACKEND" cat /sys/fs/cgroup/memory.peak > "$raw/memory.peak" 2>/dev/null || true
    docker exec "$BACKEND" cat /sys/fs/cgroup/memory.events > "$raw/memory.events" 2>/dev/null || true
    docker exec "$BACKEND" sh -c 'for d in /proc/[0-9]*; do
        n=$(sed -n "s/^Name:\t//p" $d/status 2>/dev/null); h=$(sed -n "s/^VmHWM:\t *\([0-9]*\).*/\1/p" $d/status 2>/dev/null)
        r=$(sed -n "s/^VmRSS:\t *\([0-9]*\).*/\1/p" $d/status 2>/dev/null)
        [ -n "$n" ] && printf "%s\t%s\t%s\t%s\n" "$n" "${d#/proc/}" "$h" "$r"; done' > "$raw/processes.txt" 2>/dev/null || true
  fi
  cat > "$raw/meta.json" <<EOF
{"record":"$name","phase":"$PHASE","arch":"$ARCH","emulated":$EMULATED,"configuration":"$configuration","image":"$IMAGE",
 "node":"$(docker exec "$BACKEND" node -v 2>/dev/null || echo unknown)","wait":"$result","elapsedSeconds":$(( $(date +%s) - started ))}
EOF
  # The job has ended; stop the backend before its database is read and dropped.
  docker rm -f -v "$BACKEND" >/dev/null 2>&1 || true
  local status=0
  seed_tool "$database" record "$manifest" "$raw" "$record" || status=$?
  psql_admin -c "DROP DATABASE IF EXISTS $database WITH (FORCE)"
  return "$status"
}

FAILED=0
EXPECTED=()
for configuration in $CONFIGS; do
  for input in $INPUTS; do
    EXPECTED+=("$(record_name "$input" "$configuration")")
    status=0
    run_one "$input" "$configuration" "$DEADLINE_SECONDS" || status=$?
    if [ "$status" -eq 3 ]; then
      # The job reported the seeded large pair unevaluable and the record is otherwise exactly the pass without it:
      # repeated once with 8 MiB of html (6.0 MiB corrected), as a record of its own. The first record stays.
      echo "$input/$configuration: the large pair was unevaluable, repeating with a large pair of 8 MiB html" >&2
      status=0
      run_one "$input" "$configuration" "$DEADLINE_SECONDS" 8 -large8 || status=$?
    fi
    [ "$status" -eq 0 ] || FAILED=1
  done
done
if [ "$NEGATIVE" -eq 1 ]; then
  EXPECTED+=("$(record_name NEG argv160)")
  run_one NEG argv160 "$NEGATIVE_DEADLINE_SECONDS" || FAILED=1
fi

# The decision is taken from the stored records: every expected one must exist and have passed.
(cd "$ROOT/backend" && LOG_LEVEL=silent npx tsx scripts/backfill-memory/seed.ts gate "$OUT" ${EXPECTED[@]+"${EXPECTED[@]}"}) >&2 || FAILED=1

echo "records: $OUT" >&2
[ "$FAILED" -eq 0 ] || { echo "backfill memory evidence: FAILED" >&2; exit 1; }
echo "backfill memory evidence: passed" >&2
