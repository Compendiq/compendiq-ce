#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${SEARXNG_SMOKE_IMAGE:-compendiq-searxng-startup-smoke:${GITHUB_SHA:-local}}"

echo "Building current derived SearXNG image as ${IMAGE}"
docker build --pull --tag "${IMAGE}" "${SCRIPT_DIR}"

# A failed request is still a privacy regression. Check attempts at the
# actual HTTP and resolver boundaries, not just the result with no network.
docker run --rm -i --network none \
  --entrypoint /usr/local/searxng/.venv/bin/python "${IMAGE}" - <<'PY'
import json
import os
import secrets
import subprocess
import sys
from unittest.mock import mock_open, patch
from searx.data import tracker_patterns
from searx.data.core import get_cache
from searx.engines import radio_browser

with open("/usr/local/share/compendiq/tracker-patterns-baseline.json", encoding="utf-8") as baseline:
    provider_count = len(json.load(baseline)["providers"])


def check_cleanup(db):
    assert len(list(db.rules())) == provider_count
    # Each of these names matches multiple expressions within one provider.
    url = "https://www.google.com/search?q=a&sourceid=x&mc_cid=y&sourceid=x&q=b#results"
    assert db.clean_url(url) == "https://www.google.com/search?q=a&q=b#results"
    assert db.clean_url("https://example.com/article?utm_source=smoke&keep=1") == "https://example.com/article?keep=1"
    assert db.clean_url("https://www.youtube.com/watch?v=1&si=abc") == "https://www.youtube.com/watch?v=1"
    assert db.clean_url("https://www.youtube.com/signin?si=abc") is True
    assert db.clean_url("https://accounts.google.com/signin?sourceid=x&mc_cid=y") is True
    assert db.clean_url("https://example.com/?sourceid=x&si=abc") is True


with patch.object(tracker_patterns, "http_get") as fetch:
    db = tracker_patterns.TrackerPatternsDB()
    db.init()
    check_cleanup(db)

    # A failed read must neither mark a new instance ready nor replace a
    # previous good snapshot. Retrying the same instance must work.
    for bad in ("{", '{"providers": {}}'):
        fresh = tracker_patterns.TrackerPatternsDB()
        with patch.object(tracker_patterns, "open", mock_open(read_data=bad), create=True):
            for load in (fresh.init, db.load):
                try:
                    load()
                except ValueError:
                    pass
                else:
                    raise AssertionError("invalid tracker snapshot accepted")
            check_cleanup(db)
        check_cleanup(fresh)

    # Reproduce a release cache whose rows expire but whose marker survives.
    cache = get_cache()
    ctx = "data_tracker_patterns"
    cache.properties.set("tracker_patterns loaded", "OK")
    cache.set("expired", ([], []), expire=1, ctx=ctx)
    with cache.connect() as conn:
        conn.execute("UPDATE data_tracker_patterns SET expire = 0")
    conn.close()
    cache.maintenance(force=True)
    assert not list(cache.pairs(ctx=ctx))
    check_cleanup(db)
    check_cleanup(tracker_patterns.TrackerPatternsDB())

    # A real process restart with a different secret clears the same SQLite
    # cache. Check that the new worker still cleans with the whole release.
    cache.set("before_restart", ([], []), expire=None, ctx=ctx)
    assert list(cache.pairs(ctx=ctx))
    subprocess.run([sys.executable, "-c", """
import sys
from searx.data import TRACKER_PATTERNS
from searx.data.core import get_cache
cache = get_cache()
assert cache.properties("tracker_patterns loaded") == "OK"
assert not list(cache.pairs(ctx="data_tracker_patterns"))
TRACKER_PATTERNS.init()
assert len(list(TRACKER_PATTERNS.rules())) == int(sys.argv[1])
assert TRACKER_PATTERNS.clean_url("https://example.com/?mc_cid=x&keep=1") == "https://example.com/?keep=1"
""", str(provider_count)], env={**os.environ, "SEARXNG_SECRET": secrets.token_hex(32)}, check=True)
    fetch.assert_not_called()

with patch("socket.getaddrinfo", return_value=[(0, 0, 0, "", ("192.0.2.1", 80))]) as resolve, \
     patch("socket.gethostbyaddr", return_value=("radio.example", [], [])) as reverse:
    radio_browser.init(None)
    resolve.assert_not_called()
    reverse.assert_not_called()
    for page in (1, 2):
        params = {"pageno": page}
        radio_browser.request("jazz", params)
        assert params["url"].startswith("https://radio.example/json/stations/search?name=jazz&")
    resolve.assert_called_once()
    reverse.assert_called_once_with("192.0.2.1")
PY
