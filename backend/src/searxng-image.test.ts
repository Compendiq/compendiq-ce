import { describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const searxngDir = join(repoRoot, 'docker', 'searxng');
const limiterSource = join(searxngDir, 'limiter.toml');
const limiterRenderer = join(searxngDir, 'render-limiter.py');
const startupPatcher = join(searxngDir, 'patch-startup.py');
const trackerBaseline = join(searxngDir, 'tracker-patterns-baseline.json');

function renderLimiter(trustedProxies?: string) {
  const tempDir = mkdtempSync(join(tmpdir(), 'compendiq-searxng-limiter-'));
  const output = join(tempDir, 'limiter.toml');
  const env = { ...process.env };
  if (trustedProxies === undefined) delete env.SEARXNG_TRUSTED_PROXIES;
  else env.SEARXNG_TRUSTED_PROXIES = trustedProxies;

  const result = spawnSync(
    'python3',
    [limiterRenderer, '--source', limiterSource, '--output', output],
    { encoding: 'utf8', env },
  );
  return { tempDir, output, result };
}

function parseToml(path: string): Record<string, unknown> {
  const parsed = spawnSync(
    'python3',
    [
      '-c',
      'import json, pathlib, sys, tomllib; print(json.dumps(tomllib.loads(pathlib.Path(sys.argv[1]).read_text())))',
      path,
    ],
    { encoding: 'utf8' },
  );
  expect(parsed.status, parsed.stderr).toBe(0);
  return JSON.parse(parsed.stdout) as Record<string, unknown>;
}

const upstreamTrackerFixture = `import re
from collections.abc import Iterator

class HTTPError(Exception):
    pass

class Log:
    def debug(self, *args):
        pass
    def warning(self, *args):
        pass
    def error(self, *args):
        pass

log = Log()

def http_get(url, timeout):
    raise AssertionError("unexpected ClearURLs request: " + url)

RuleType = tuple[str, list[str], list[str]]

class TrackerPatternsDB:
    CLEAR_LIST_URL = ["https://rules.invalid/one", "https://rules.invalid/two"]

    class Fields:
        url_regexp = 0
        url_ignore = 1
        del_args = 2

    def __init__(self):
        self.cache = get_cache()

    def iter_clear_list(self) -> Iterator[RuleType]:
        resp = None
        for url in self.CLEAR_LIST_URL:
            log.debug("TRACKER_PATTERNS: Trying to fetch %s...", url)
            try:
                resp = http_get(url, timeout=3)

            except HTTPError as exc:
                log.warning("TRACKER_PATTERNS: HTTPError (%s) occured while fetching %s", url, exc)
                continue

            if resp.status_code != 200:
                log.warning(f"TRACKER_PATTERNS: ClearURL ignore HTTP {resp.status_code} {url}")
                continue

            break

        if resp is None:
            log.error("TRACKER_PATTERNS: failed fetching ClearURL rule lists")
            return

        for rule in resp.json()["providers"].values():
            yield (
                rule["urlPattern"].replace("\\\\\\\\", "\\\\"),  # fix javascript regex syntax
                [exc.replace("\\\\\\\\", "\\\\") for exc in rule.get("exceptions", [])],
                rule.get("rules", []),
            )

    def filter_args(self, url, query_args):
        for rule in self.rules():
            if re.match(rule[self.Fields.url_regexp], url):
                for name, val in query_args.copy():
                    for pattern in rule[self.Fields.del_args]:
                        if re.match(pattern, name):
                            query_args.remove((name, val))
        return query_args
`;

function patchTracker(modulePath: string) {
  return spawnSync('python3', ['-c', `
import pathlib, runpy, sys
patcher = runpy.run_path(sys.argv[1])
patcher["patch"](pathlib.Path(sys.argv[2]), patcher["tracker_patterns"])
`, startupPatcher, modulePath], { encoding: 'utf8' });
}

it('enables contact-dependent engines only while the instance contact is set', () => {
  const result = spawnSync('python3', ['-c', `
import os, pathlib, runpy, tempfile, string
module = runpy.run_path('searxng-supervisor.py')
template = string.Template(pathlib.Path('settings.yml.template').read_text())
os.environ['SEARXNG_SECRET_KEY'] = 'test'
with tempfile.TemporaryDirectory() as directory:
    path = pathlib.Path(directory) / 'contact-url'
    for value in (None, 'https://support.example.org/contact', ''):
        if value is not None:
            path.write_text(value)
        contact = module['read_contact'](path, 'https://stale.example.org')
        settings = module['render'](template, contact)
        assert contact == (value or '')
        assert ('contact_url: false' in settings) == (not value)
        for engine in ('wikipedia', 'openstreetmap'):
            assert ('- ' + engine in settings) == (not value)
        if value:
            assert value in settings
`], { cwd: searxngDir, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
});

describe('SearXNG limiter configuration (#1440)', () => {
  it('renders valid TOML with loopback-only trusted proxies by default', () => {
    const rendered = renderLimiter();
    try {
      expect(rendered.result.status, rendered.result.stderr).toBe(0);
      const toml = parseToml(rendered.output);
      expect(toml).toMatchObject({
        botdetection: {
          trusted_proxies: ['127.0.0.0/8', '::1'],
        },
      });
      expect(readFileSync(rendered.output, 'utf8')).not.toContain('172.18.0.0/16');
      expect(readFileSync(limiterSource, 'utf8')).not.toContain('172.18.0.0/16');
    } finally {
      rmSync(rendered.tempDir, { recursive: true, force: true });
    }
  });

  it('safely parses and normalizes an explicit comma-separated proxy list', () => {
    const rendered = renderLimiter('10.20.30.40, 192.0.2.64/26, 2001:db8::/64');
    try {
      expect(rendered.result.status, rendered.result.stderr).toBe(0);
      const toml = parseToml(rendered.output) as {
        botdetection: { trusted_proxies: string[] };
      };
      expect(toml.botdetection.trusted_proxies).toEqual([
        '10.20.30.40/32',
        '192.0.2.64/26',
        '2001:db8::/64',
      ]);
    } finally {
      rmSync(rendered.tempDir, { recursive: true, force: true });
    }
  });

  it.each(['0.0.0.0/0', '::/0'])(
    'fails closed on catch-all trusted-proxy network %s',
    (trustedProxy) => {
      const rendered = renderLimiter(trustedProxy);
      try {
        expect(rendered.result.status).not.toBe(0);
        expect(rendered.result.stderr).toContain('catch-all trusted proxy');
        expect(existsSync(rendered.output)).toBe(false);
      } finally {
        rmSync(rendered.tempDir, { recursive: true, force: true });
      }
    },
  );

  it('fails closed on malformed trusted-proxy configuration', () => {
    const rendered = renderLimiter('10.0.0.0/8, definitely-not-an-address');
    try {
      expect(rendered.result.status).not.toBe(0);
      expect(rendered.result.stderr).toContain('invalid trusted proxy');
      expect(readFileSync(limiterSource, 'utf8')).not.toContain('definitely-not-an-address');
    } finally {
      rmSync(rendered.tempDir, { recursive: true, force: true });
    }
  });

  it('passes the trusted-proxy setting through canonical and installer compose', () => {
    const compose = readFileSync(join(repoRoot, 'docker', 'docker-compose.yml'), 'utf8');
    const installer = readFileSync(join(repoRoot, 'scripts', 'install.sh'), 'utf8');
    const interpolation = 'SEARXNG_TRUSTED_PROXIES: ${SEARXNG_TRUSTED_PROXIES:-}';
    expect(compose).toContain(interpolation);
    expect(installer).toContain(interpolation);
  });
});

describe('SearXNG local tracker patterns (#1440, #2234)', () => {
  it('bundles a pinned, licensed baseline with useful tracker rules', () => {
    const baseline = JSON.parse(readFileSync(trackerBaseline, 'utf8')) as {
      _provenance: { source_commit: string; license: string };
      providers: { globalRules: { rules: string[] } };
    };
    expect(baseline._provenance).toEqual(expect.objectContaining({
      source_commit: expect.stringMatching(/^[a-f0-9]{40}$/),
      license: 'LGPL-3.0-or-later',
    }));
    expect(baseline.providers.globalRules.rules).toEqual(expect.arrayContaining([
      '(?:%3F)?utm(?:_[a-z_]*)?',
      '(?:%3F)?fbclid',
      '(?:%3F)?gclid',
    ]));
  });

  it('loads global and provider rules without a remote attempt, including after a rebuild', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'compendiq-searxng-tracker-'));
    const modulePath = join(tempDir, 'tracker_patterns.py');
    writeFileSync(modulePath, upstreamTrackerFixture);
    try {
      for (let build = 0; build < 2; build++) {
        const patched = patchTracker(modulePath);
        expect(patched.status, patched.stderr).toBe(0);
      }

      const exercised = spawnSync(
        'python3',
        [
          '-c',
          `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("tracker_patterns", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
def open_baseline(path, **kwargs):
    assert path == "/usr/local/share/compendiq/tracker-patterns-baseline.json"
    return open(sys.argv[2], **kwargs)
module.open = open_baseline
db = module.TrackerPatternsDB()
db.init()
print(json.dumps(db.filter_args("https://www.google.com/search", [
    ("sourceid", "a"), ("q", "keep"), ("mc_cid", "b"), ("utm_source", "c"),
])))`,
          modulePath,
          trackerBaseline,
        ],
        { encoding: 'utf8' },
      );
      expect(exercised.status, exercised.stderr).toBe(0);
      expect(JSON.parse(exercised.stdout)).toEqual([['q', 'keep']]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('removes stale compiled bytecode after patching the upstream module', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'compendiq-searxng-pyc-'));
    const modulePath = join(tempDir, 'tracker_patterns.py');
    const pycache = join(tempDir, '__pycache__');
    const staleBytecode = join(pycache, 'tracker_patterns.cpython-314.pyc');
    writeFileSync(modulePath, upstreamTrackerFixture);
    mkdirSync(pycache);
    writeFileSync(staleBytecode, 'stale upstream bytecode');
    try {
      const patched = patchTracker(modulePath);
      expect(patched.status, patched.stderr).toBe(0);
      expect(existsSync(staleBytecode)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('fails loudly when the expected upstream patch point drifts', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'compendiq-searxng-drift-'));
    const modulePath = join(tempDir, 'tracker_patterns.py');
    writeFileSync(modulePath, upstreamTrackerFixture.replace('if resp is None:', 'if not resp:'));
    try {
      const patched = patchTracker(modulePath);
      expect(patched.status).not.toBe(0);
      expect(patched.stderr).toContain('upstream tracker_patterns.py changed');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
