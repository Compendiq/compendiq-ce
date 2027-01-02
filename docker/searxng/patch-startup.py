#!/usr/bin/env python3
"""Keep SearXNG startup local, including builds based on a released image."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
import sys

BASELINE = "/usr/local/share/compendiq/tracker-patterns-baseline.json"
FETCH = '''        resp = None
        for url in self.CLEAR_LIST_URL:
'''
UPSTREAM = '''        if resp is None:
            log.error("TRACKER_PATTERNS: failed fetching ClearURL rule lists")
            return

        for rule in resp.json()["providers"].values():
'''
RELEASED = '''        if resp is not None and resp.status_code == 200:
            data = resp.json()
        else:
            log.warning(
                "TRACKER_PATTERNS: remote rule lists unavailable; loading bundled baseline %s",
                TRACKER_PATTERNS_FALLBACK,
            )
            with open(TRACKER_PATTERNS_FALLBACK, encoding="utf-8") as fallback:
                data = json.load(fallback)

        for rule in data["providers"].values():
'''
LOCAL = f'''        with open("{BASELINE}", encoding="utf-8") as baseline:
            data = json.load(baseline)

        for rule in data["providers"].values():
'''
WARMUP = '''
    # In an environment with competing processes, the initial loading of the
    # cache is required only once.
    eng_state: str | None = CACHE.get("eng_state")
    if not eng_state or not eng_state.startswith("STATE:"):
        CACHE.set("eng_state", f"STATE: being initialized by PID {os.getpid()}")
        try:
            server_list()
        except Exception:
            CACHE.set("eng_state", f"ERROR: initialization by PID {os.getpid()} failed.")
            raise
    else:
        logger.debug(eng_state)
'''


def tracker_patterns(source: str) -> str:
    if source.count(LOCAL) == 1 and FETCH not in source:
        return source
    # Replace the fetch loop itself, not just its error handling (#1440).
    end = RELEASED if RELEASED in source else UPSTREAM
    if (
        source.count(FETCH) != 1
        or source.count(end) != 1
        or source.index(FETCH) >= source.index(end)
        or source.count("import re\n") != 1
    ):
        raise RuntimeError("upstream tracker_patterns.py changed: expected one ClearURLs loader")
    source = source[:source.index(FETCH)] + LOCAL + source[source.index(end) + len(end):]
    if end == RELEASED:
        source = source.replace(f'TRACKER_PATTERNS_FALLBACK = "{BASELINE}"\n\n', '')
    else:
        source = source.replace("import re\n", "import json\nimport re\n")
    return source


def radio_browser(source: str) -> str:
    # request() already calls server_list() on demand and caches the result.
    # Keep the cache, but not the eager DNS warm-up in init().
    start = 'def init(_):\n    global CACHE  # pylint: disable=global-statement\n    CACHE = EngineCache("radio_browser")\n'
    end = '\n\ndef server_list() -> list[str]:'
    request = 'def request(query, params):\n\n    servers = server_list()'
    if source.count(start) != 1 or source.count(request) != 1:
        raise RuntimeError("upstream radio_browser.py changed: expected cached discovery")
    if start + end in source:
        return source
    if start + WARMUP + end not in source:
        raise RuntimeError("upstream radio_browser.py changed: unexpected cache warm-up")
    return source.replace(start + WARMUP + end, start + end)


def patch(path: Path, transform: Callable[[str], str]) -> None:
    original = path.read_text(encoding="utf-8")
    source = transform(original)
    compile(source, str(path), "exec")
    if source != original:
        path.write_text(source, encoding="utf-8")
    # The upstream image ships unchecked-hash bytecode, which Python may load
    # without comparing the edited source. Remove every cache for this module
    # so the patched source is compiled on first import.
    path.with_suffix(".pyc").unlink(missing_ok=True)
    for bytecode in (path.parent / "__pycache__").glob(f"{path.stem}.*.pyc"):
        bytecode.unlink()


def main() -> int:
    if len(sys.argv) != 2:
        print(f"usage: {Path(sys.argv[0]).name} SEARX_DIR", file=sys.stderr)
        return 2
    try:
        root = Path(sys.argv[1])
        patch(root / "data/tracker_patterns.py", tracker_patterns)
        patch(root / "engines/radio_browser.py", radio_browser)
    except (OSError, RuntimeError, SyntaxError) as exc:
        print(f"patch-startup: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
