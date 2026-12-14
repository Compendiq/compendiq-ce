#!/usr/bin/env python3
"""Stop SearXNG from reporting direct clients as a misconfigured proxy chain.

Upstream's ProxyFix logs "X-Forwarded-For nor X-Real-IP header is set!" for
every request that carries neither header, although that is exactly what a
client calling SearXNG directly (the backend, mcp-docs, a probe) sends. Such a
request is identified by its socket address, which ProxyFix already uses; only
the error is wrong. It stays for a trusted proxy that forwards no client
address, the case it was written for. The trusted proxies themselves are not
touched, so forwarded headers from any other peer are still discarded.

Running it again on a patched file changes nothing, so the image can also be
built on top of a released Compendiq image.
"""

from __future__ import annotations

from pathlib import Path
import sys

ANCHOR = '''        if not x_forwarded_for and not x_real_ip:
            log_error_only_once("X-Forwarded-For nor X-Real-IP header is set!")
'''
REPLACEMENT = '''        # Only a trusted proxy is expected to forward the client address. A
        # direct client sends neither header and is identified by its socket.
        if not x_forwarded_for and not x_real_ip and self.is_trusted_proxy(orig_remote_ip, trusted_proxies):
            log_error_only_once("X-Forwarded-For nor X-Real-IP header is set!")
'''


def patch(path: Path) -> None:
    original = path.read_text(encoding="utf-8")
    source = original
    if REPLACEMENT not in source:
        count = source.count(ANCHOR)
        if count != 1:
            raise RuntimeError(
                f"upstream trusted_proxies.py changed: expected one header check, found {count}"
            )
        source = source.replace(ANCHOR, REPLACEMENT, 1)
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
        print(f"usage: {Path(sys.argv[0]).name} TRUSTED_PROXIES_PY", file=sys.stderr)
        return 2
    try:
        patch(Path(sys.argv[1]))
    except (OSError, RuntimeError, SyntaxError) as exc:
        print(f"patch-botdetection: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
