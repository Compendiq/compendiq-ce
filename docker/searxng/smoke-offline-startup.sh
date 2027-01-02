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
from unittest.mock import patch
from searx.data import tracker_patterns
from searx.engines import radio_browser

with patch.object(tracker_patterns, "http_get") as fetch:
    db = tracker_patterns.TrackerPatternsDB()
    db.init()
    assert db.clean_url("https://example.com/article?utm_source=smoke&keep=1") == "https://example.com/article?keep=1"
    assert db.clean_url("https://www.youtube.com/watch?v=1&si=abc") == "https://www.youtube.com/watch?v=1"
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
