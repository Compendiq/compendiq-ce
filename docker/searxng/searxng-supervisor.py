#!/usr/bin/env python3
"""Restart the bundled search process on an atomic public contact change."""

import json
import os
from pathlib import Path
import re
import signal
from string import Template
import subprocess
import tempfile

TEMPLATE = Path('/usr/local/share/compendiq/settings.yml.template')
SETTINGS = Path('/etc/searxng/settings.yml')
ENTRYPOINT = '/usr/local/searxng/entrypoint.sh'


def read_contact(filename, fallback):
    if filename:
        try:
            with open(filename, encoding='ascii') as f:
                value = f.read(513)
        except FileNotFoundError:
            return ''
    else:
        value = fallback
    if not value:
        return ''
    if (len(value) > 512 or not re.fullmatch(r'https://[a-zA-Z0-9.-]+(?:/[!-~]*)?', value)
            or any(c in value for c in '?#\\()')):
        raise ValueError('Invalid SearXNG public contact URL')
    return value


def render(template, contact):
    return template.substitute(
        SEARXNG_LIMITER=os.environ.get('SEARXNG_LIMITER') or 'false',
        SEARXNG_IMAGE_PROXY=os.environ.get('SEARXNG_IMAGE_PROXY') or 'false',
        SEARXNG_SECRET_KEY=json.dumps(os.environ['SEARXNG_SECRET_KEY']),
        CONTACT_URL=json.dumps(contact or False),
        CONTACT_ENGINES_REMOVED='' if contact else '      - wikipedia\n      - openstreetmap',
    )


def main():
    filename = os.environ.get('SEARXNG_CONTACT_FILE')
    # Do not let upstream environment overrides undo a clear in Settings.
    fallback = os.environ.pop('SEARXNG_CONTACT_URL', '')
    os.environ['SEARXNG_SECRET_KEY'] = os.environ.get('SEARXNG_SECRET_KEY') or os.urandom(32).hex()
    template = Template(TEMPLATE.read_text(encoding='utf-8'))
    subprocess.run(['/usr/local/bin/render-limiter.py'], check=True)
    stopping = False

    def stop(signum, frame):
        nonlocal stopping
        stopping = True

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGQUIT):
        signal.signal(sig, stop)

    while not stopping:
        contact = read_contact(filename, fallback)
        with tempfile.NamedTemporaryFile('w', dir=SETTINGS.parent, delete=False) as f:
            f.write(render(template, contact))
        os.replace(f.name, SETTINGS)
        print('Wikipedia and OpenStreetMap:', 'enabled' if contact else 'disabled (no public contact)', flush=True)
        if not filename:
            os.execl(ENTRYPOINT, ENTRYPOINT)

        child = subprocess.Popen([ENTRYPOINT], start_new_session=True)
        try:
            while not stopping:
                try:
                    return child.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    if read_contact(filename, fallback) != contact:
                        break
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=7)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
