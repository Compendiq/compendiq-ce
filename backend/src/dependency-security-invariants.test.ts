import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Lockfile floors for Dependabot advisories on transitive packages. Their
 * parents' ranges still admit (or pin) vulnerable versions, so only the
 * lockfile or a root override keeps the fix. A reintroduced vulnerable version
 * is a consumer-visible install, not an implementation detail of package.json.
 */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The MCP docs sidecar installs from its own lockfile, outside the root workspace. */
const sidecarLockfile = 'mcp-docs/package-lock.json';

type LockPackages = Record<
  string,
  { version?: string; dependencies?: Record<string, string> } | undefined
>;

function lockPackages(lockfile: string | LockPackages = 'package-lock.json'): LockPackages {
  if (typeof lockfile !== 'string') return lockfile;
  return JSON.parse(readFileSync(join(repoRoot, lockfile), 'utf8'))
    .packages as LockPackages;
}

function installed(packages: LockPackages, name: string): string[] {
  const suffix = `node_modules/${name}`;
  return Object.entries(packages)
    .filter(([key]) => key === suffix || key.endsWith(`/${suffix}`))
    .map(([, meta]) => meta?.version)
    .filter((version): version is string => typeof version === 'string');
}

function versionAtLeast(version: string, floor: string): boolean {
  const [a, b] = [version, floor].map((v) => v.split('-')[0]!.split('.').map(Number));
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  }
  return true;
}

function belowFloor(name: string, floor: string, lockfile?: string | LockPackages): string[] {
  const versions = installed(lockPackages(lockfile), name);
  expect(versions.length).toBeGreaterThan(0);
  return versions.filter((version) => !versionAtLeast(version, floor));
}

/** Installed versions of `name` inside an advisory's affected range `[from, patched)`. */
function inAffectedRange(name: string, from: string, patched: string, lockfile?: string | LockPackages): string[] {
  const versions = installed(lockPackages(lockfile), name);
  expect(versions.length).toBeGreaterThan(0);
  return versions.filter(
    (version) => versionAtLeast(version, from) && !versionAtLeast(version, patched),
  );
}

// Use Fastify's semver to check stable release lines and the actual consumer ranges.
const fromBackend = createRequire(import.meta.url);
const { satisfies } = createRequire(fromBackend.resolve('fastify'))('semver') as {
  satisfies(version: string, range: string): boolean;
};

function outsideRange(name: string, range: string, packages: LockPackages): string[] {
  const versions = installed(packages, name);
  expect(versions.length).toBeGreaterThan(0);
  return versions.filter((version) => !satisfies(version, range));
}

function matchingViolations(packages: LockPackages) {
  return {
    glob: outsideRange('glob', '^15.0.14', packages),
    scurry: outsideRange('path-scurry', '^4.1.5', packages),
    // ESLint uses minimatch 3, but it must not satisfy a glob dependency.
    minimatch: outsideRange('minimatch', '<7 || ^11.0.26', packages),
    matcher: belowFloor('@isaacs/nonrecursive-glob-match', '1.1.11', packages),
    // The override admits older 5.x releases than modern minimatch does.
    braces: inAffectedRange('brace-expansion', '5.0.0', '5.1.6', packages),
  };
}

type Version = [number, number, number];
type UpperBound = { version: Version; inclusive: boolean };

function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return 0;
}

/** `1.2.3` → given 3; `1.2` / `1.2.x` → given 2; `*` / `x` → given 0. */
function parsePartial(text: string): { version: Version; given: number } {
  const parts = text.split('-')[0]!.split('.');
  const numbers: number[] = [];
  for (const part of parts) {
    if (part === '' || /^[xX*]$/.test(part)) break;
    if (!/^\d+$/.test(part)) throw new Error(`unsupported version "${text}"`);
    numbers.push(Number(part));
  }
  const given = numbers.length;
  while (numbers.length < 3) numbers.push(0);
  return { version: numbers.slice(0, 3) as Version, given: Math.min(given, 3) };
}

function bump(version: Version, index: number): Version {
  return version.map((part, i) => (i < index ? part : i === index ? part + 1 : 0)) as Version;
}

/** Lower and upper bound of one comparator (`^1.2.3`, `~1.2`, `>=1`, `1.2.x`, …). */
function comparatorBounds(comparator: string): { lower?: Version; upper?: UpperBound } {
  const [, operator = '', operand = ''] = comparator.match(/^(\^|~|>=|<=|>|<|=)?v?(.*)$/)!;
  const { version, given } = parsePartial(operand);
  if (given === 0) {
    if (operator === '' || operator === '=' || operator === '>=') return {};
    throw new Error(`unsupported comparator "${comparator}"`);
  }
  switch (operator) {
    case '>=':
    case '>':
      return { lower: version };
    case '<':
      return { upper: { version, inclusive: false } };
    case '<=':
      return { upper: { version, inclusive: true } };
    case '^': {
      const firstNonZero = version.slice(0, given).findIndex((part) => part !== 0);
      const index = firstNonZero === -1 ? given - 1 : firstNonZero;
      return { lower: version, upper: { version: bump(version, index), inclusive: false } };
    }
    case '~':
      return { lower: version, upper: { version: bump(version, given >= 2 ? 1 : 0), inclusive: false } };
    default:
      return given === 3
        ? { lower: version, upper: { version, inclusive: true } }
        : { lower: version, upper: { version: bump(version, given - 1), inclusive: false } };
  }
}

/**
 * Whether `spec` admits any version at or above `floor`. Covers the range
 * forms parents publish (exact, `^`, `~`, x-ranges, comparator sets, `||`
 * unions); anything else throws, so an unparseable spec fails loudly instead
 * of silently disabling the override expiry check below. A `>X` lower bound
 * is treated as `>=X`, which only differs when the upper bound is also X.
 */
function rangeAdmitsAtLeast(spec: string, floor: string): boolean {
  const minimum = parsePartial(floor).version;
  return spec.split('||').some((alternative) => {
    if (/\s-\s/.test(alternative)) throw new Error(`unsupported hyphen range "${spec}"`);
    let lower: Version = minimum;
    let upper: UpperBound | undefined;
    for (const comparator of alternative.trim().split(/\s+/).filter(Boolean)) {
      const bounds = comparatorBounds(comparator);
      if (bounds.lower && compareVersions(bounds.lower, lower) > 0) lower = bounds.lower;
      if (bounds.upper && (!upper || compareVersions(bounds.upper.version, upper.version) < 0)) {
        upper = bounds.upper;
      }
    }
    if (!upper) return true;
    const gap = compareVersions(lower, upper.version);
    return gap < 0 || (gap === 0 && upper.inclusive);
  });
}

/**
 * Whether every `||` alternative of `spec` has its own lower bound at or above
 * `floor`. Hyphen ranges throw: split on spaces, their upper end would read as
 * a lower bound.
 */
function rangeIsFlooredAt(spec: string, floor: string): boolean {
  if (/\s-\s/.test(spec)) throw new Error(`unsupported hyphen range "${spec}"`);
  const minimum = parsePartial(floor).version;
  return spec.split('||').every((alternative) =>
    alternative
      .trim()
      .split(/\s+/)
      .some((comparator) => {
        const { lower } = comparatorBounds(comparator);
        return lower !== undefined && compareVersions(lower, minimum) >= 0;
      }),
  );
}

describe('npm advisory floors', () => {
  it('resolves smol-toml past the quadratic parseKey scan (GHSA-r4xh-jqrq-34v2)', () => {
    expect(belowFloor('smol-toml', '1.9.0')).toEqual([]);
  });

  it('resolves @hono/node-server past the path-normalisation and upgrade-reset advisories in both lockfiles (GHSA-jpvv-r467-5p4w, GHSA-qv5m-9pm6-hqp3)', () => {
    expect(belowFloor('@hono/node-server', '2.1.6')).toEqual([]);
    expect(belowFloor('@hono/node-server', '2.1.6', sidecarLockfile)).toEqual([]);
  });

  it('resolves sharp past the bundled-librsvg advisory (GHSA-wq5f-xc86-pv6w)', () => {
    expect(belowFloor('sharp', '0.35.5')).toEqual([]);
  });

  it('resolves hono past the 4.13.16 and Lambda Host header advisories in both lockfiles (GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-3gg2-335m-rxc6, GHSA-fchq-xxfc-3c5m)', () => {
    expect(belowFloor('hono', '4.13.26')).toEqual([]);
    expect(belowFloor('hono', '4.13.26', sidecarLockfile)).toEqual([]);
  });

  it('resolves shell-quote past the quote() comment injection (GHSA-pqg4-j6r4-53mv)', () => {
    expect(belowFloor('shell-quote', '1.11.0')).toEqual([]);
  });

  it('resolves @opentelemetry/instrumentation-http past the unredacted server url.query (GHSA-3v2p-hm54-8qcq)', () => {
    expect(belowFloor('@opentelemetry/instrumentation-http', '0.222.0')).toEqual([]);
  });

  it('keeps protobufjs past the Any.fromObject recursion and wire boundary fixes (GHSA-vr58-973w-rrxh, GHSA-85hq-9rm8-3w8q)', () => {
    expect(belowFloor('protobufjs', '7.6.6')).toEqual([]);
    expect(inAffectedRange('protobufjs', '8.0.0', '8.8.0')).toEqual([]);
  });

  it('resolves postcss-selector-parser past the quadratic selector parsing paths (GHSA-rj75-hqrm-r3gf, GHSA-67xj-gfww-g738)', () => {
    expect(belowFloor('postcss-selector-parser', '7.1.8')).toEqual([]);
  });

  it('keeps every OTLP gRPC transport at or above 1.14.7', () => {
    expect(belowFloor('@grpc/grpc-js', '1.14.7')).toEqual([]);
  });

  it('keeps every copy of glob and its matchers outside the affected ranges', () => {
    expect(matchingViolations(lockPackages())).toEqual({
      glob: [], scurry: [], minimatch: [], matcher: [], braces: [],
    });
  });

  it('resolves each glob and modern minimatch dependency in its own declared range', () => {
    for (const [path, pkg] of Object.entries(lockPackages())) {
      const isGlob = path.endsWith('/node_modules/glob') || path === 'node_modules/glob';
      const isModernMinimatch = path.endsWith('/minimatch') && pkg?.version?.startsWith('11.');
      if (!isGlob && !isModernMinimatch) continue;
      const fromPackage = createRequire(join(repoRoot, path, 'package.json'));
      const dependencies = pkg!.dependencies!;
      if (isGlob) {
        expect(satisfies(fromPackage('minimatch/package.json').version, '^11.0.26'), path).toBe(true);
      }
      for (const [name, range] of Object.entries(dependencies)) {
        const { version } = fromPackage(`${name}/package.json`) as { version: string };
        expect(satisfies(version, range), `${path} needs ${name} ${range}, found ${version}`).toBe(true);
      }
    }
  });

  it('detects stale nested matches even alongside compatible copies', () => {
    const packages: LockPackages = {
      'node_modules/glob': { version: '15.0.14' },
      'node_modules/path-scurry': { version: '4.1.5' },
      'node_modules/minimatch': { version: '3.1.5' },
      'node_modules/@isaacs/nonrecursive-glob-match': { version: '1.1.11' },
      'node_modules/brace-expansion': { version: '5.1.6' },
      'node_modules/a/node_modules/glob': { version: '14.0.9' },
      'node_modules/b/node_modules/glob': { version: '15.0.13' },
      'node_modules/c/node_modules/glob': { version: '15.0.14-rc.1' },
      'node_modules/a/node_modules/path-scurry': { version: '4.1.4' },
      'node_modules/a/node_modules/@isaacs/nonrecursive-glob-match': { version: '1.1.10' },
      'node_modules/a/node_modules/brace-expansion': { version: '5.1.5' },
    };
    const affected = ['7.0.0', '11.0.8', '11.0.13', '11.0.22', '11.0.24', '11.0.25', '11.0.26-rc.1'];
    for (const version of [...affected, '11.0.26']) {
      packages[`node_modules/parent-${version}/node_modules/minimatch`] = { version };
    }
    expect(matchingViolations(packages)).toEqual({
      glob: ['14.0.9', '15.0.13', '15.0.14-rc.1'], scurry: ['4.1.4'],
      minimatch: affected, matcher: ['1.1.10'], braces: ['5.1.5'],
    });

    packages['node_modules/glob'] = { version: '14.0.8' };
    packages['node_modules/minimatch'] = { version: '11.0.25' };
    const staleRoot = matchingViolations(packages);
    expect(staleRoot.glob).toEqual(['14.0.8', '14.0.9', '15.0.13', '15.0.14-rc.1']);
    expect(staleRoot.minimatch).toEqual(['11.0.25', ...affected]);
  });

  it('resolves mammoth past the style-map tokeniser backtracking (GHSA-fp33-4hh4-xjj5)', () => {
    expect(belowFloor('mammoth', '1.12.3')).toEqual([]);
  });

  it('installs no semver inside the quadratic range-parsing ranges (GHSA-rfgr-cjwv-66j6)', () => {
    // The 5, 6 and 7 lines each have their own patched release.
    expect(inAffectedRange('semver', '7.0.0', '7.8.6')).toEqual([]);
    expect(inAffectedRange('semver', '6.0.0', '6.3.2')).toEqual([]);
    expect(belowFloor('semver', '5.7.3')).toEqual([]);
  });

  it('installs no es-toolkit inside the compat template code injection range (GHSA-mc5p-3gj7-h877)', () => {
    expect(inAffectedRange('es-toolkit', '1.26.0', '1.53.1')).toEqual([]);
  });

  it('resolves cron-parser past the uncapped wildcard-list expansion (GHSA-r9w7-75q6-r884)', () => {
    expect(belowFloor('cron-parser', '5.10.1')).toEqual([]);
  });

  it('resolves parse5 past the surrogate-pair RangeError in both lockfiles (GHSA-wp8c-jm64-5g84)', () => {
    // The advisory covers 7.x too, which the type declarations of old @types/jsdom releases install.
    expect(belowFloor('parse5', '8.1.1')).toEqual([]);
    expect(belowFloor('parse5', '8.1.1', sidecarLockfile)).toEqual([]);
  });

  it('resolves react-router past the 7.18.3–7.18.5 security fixes on every path', () => {
    expect(belowFloor('react-router', '7.18.5')).toEqual([]);
  });

  it('resolves katex past the inherited-trust prototype gadget (GHSA-238p-pmpm-9mq7)', () => {
    expect(belowFloor('katex', '0.18.2')).toEqual([]);
  });

  it('resolves @vitest/mocker past the mocker-plugin advisories (GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp)', () => {
    expect(belowFloor('@vitest/mocker', '5.0.3')).toEqual([]);
  });

  it('does not install extract-zip (GHSA-7pqw-9j4j-h8q3, GHSA-jmr9-qjv8-65gv)', () => {
    expect(installed(lockPackages(), 'extract-zip')).toEqual([]);
  });

  it('resolves basic-ftp past the MLSD fact parsing flaw (GHSA-5pm8-86m8-9m6r)', () => {
    expect(belowFloor('basic-ftp', '6.2.4')).toEqual([]);
  });

  it('installs no ws inside the unbounded automatic-pong ranges (GHSA-37g9-w4hg-h9qr)', () => {
    // The 7 and 8 lines each have their own patched release.
    expect(inAffectedRange('ws', '8.0.0', '8.23.0')).toEqual([]);
    expect(inAffectedRange('ws', '7.0.0', '7.5.14')).toEqual([]);
  });

  it('resolves cross-spawn past the Windows batch-file argument injection in both lockfiles (GHSA-ghv9-86vm-4v8m)', () => {
    expect(belowFloor('cross-spawn', '7.1.0')).toEqual([]);
    expect(belowFloor('cross-spawn', '7.1.0', sidecarLockfile)).toEqual([]);
  });

  it('installs no vite inside the dev-server code injection ranges in both lockfiles (GHSA-p4f5-76q4-ffq7)', () => {
    // Each release line has its own patched release.
    const ranges = [
      ['8.3.0', '8.3.7'],
      ['8.2.0', '8.2.5'],
      ['8.0.0', '8.1.7'],
      ['7.0.0', '7.3.8'],
      ['4.0.0', '6.4.6'],
    ] as const;
    for (const lockfile of ['package-lock.json', sidecarLockfile]) {
      for (const [from, patched] of ranges) {
        expect(inAffectedRange('vite', from, patched, lockfile)).toEqual([]);
      }
    }
  });

  it('keeps the root vite override from admitting a version below 8.3.7 (GHSA-p4f5-76q4-ffq7)', () => {
    const { overrides } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      overrides: { vite: string };
    };
    expect(
      rangeIsFlooredAt(overrides.vite, '8.3.7'),
      `vite override ${overrides.vite} admits a version below 8.3.7`,
    ).toBe(true);
  });

  it.each([
    ['^8.3.7', true],
    ['>=8.3.7 <9', true],
    ['^8.3.7 || ^9.0.0', true],
    ['^8.0.16', false],
    ['^8.3.7 || ^7.3.8', false],
    ['*', false],
  ] as const)('range %s is floored at 8.3.7: %s', (spec, floored) => {
    expect(rangeIsFlooredAt(spec, '8.3.7')).toBe(floored);
  });

  it('refuses a hyphen range instead of reading its upper end as a floor', () => {
    expect(() => rangeIsFlooredAt('8.0.0 - 8.9.0', '8.3.7')).toThrow(/unsupported/);
  });
});

/**
 * Root overrides that exist only because the parent's own range excludes every
 * patched release (see the `//…-deps-note` keys in the root package.json). Once
 * the parent widens that range the override is dead weight — and can force a
 * downgrade below what the parent now asks for — so it has to be dropped.
 * A `scoped` row is nested under its parent's key (`"parent": { "dep": … }`),
 * and may qualify the dependency key by range to leave other descendants alone.
 */
const parentBlockedOverrides = [
  { dep: 'chrome-launcher', parent: '@lhci/cli', patched: '0.14.0', scoped: true, selector: 'chrome-launcher@^0.13.4' },
  { dep: 'katex', parent: 'mermaid', patched: '0.18.2' },
  { dep: 'rimraf', parent: 'gaxios', patched: '6.1.7', scoped: true },
  { dep: 'glob', parent: '@fastify/static', patched: '15.0.14', scoped: true, selector: 'glob@14' },
  { dep: 'glob', parent: '@sentry/bundler-plugins', patched: '15.0.14', scoped: true, selector: 'glob@14' },
  { dep: 'postcss-selector-parser', parent: '@tailwindcss/typography', patched: '7.1.8' },
];

describe('root overrides waiting on a parent range', () => {
  const rootManifest: { overrides?: Record<string, string | Record<string, string>> } = JSON.parse(
    readFileSync(join(repoRoot, 'package.json'), 'utf8'),
  );
  const overrides = rootManifest.overrides ?? {};

  it.each(parentBlockedOverrides)(
    '$dep is overridden only while $parent still excludes a patched release',
    ({ dep, parent, patched, scoped, selector }) => {
      const holder = scoped ? overrides[parent] : overrides;
      expect(holder, `the ${dep} override is gone — remove its row here`).toHaveProperty([selector ?? dep]);
      const spec = lockPackages()[`node_modules/${parent}`]?.dependencies?.[dep];
      expect(spec, `${parent} no longer depends on ${dep} — drop the override in package.json`)
        .toBeTypeOf('string');
      expect(
        rangeAdmitsAtLeast(spec!, patched),
        `${parent} widened its ${dep} range to ${spec} — drop the override in package.json`,
      ).toBe(false);
    },
  );

  it.each([
    ['^0.16.47', '0.18.2', false],
    ['^0.18.0', '0.18.2', true],
    ['^0.19.0', '0.18.2', true],
    ['~0.18.1', '0.18.2', true],
    ['0.18.x', '0.18.2', true],
    ['^0.0.3', '0.0.4', false],
    ['6.0.10', '7.1.6', false],
    ['7.1.6', '7.1.6', true],
    ['^6.0.10', '7.1.6', false],
    ['^7.0.0', '7.1.6', true],
    ['>=6.0.0 <7.1.6', '7.1.6', false],
    ['>=6.0.0 <=7.1.6', '7.1.6', true],
    ['^6.0.10 || ^7.0.0', '7.1.6', true],
    ['*', '7.1.6', true],
  ] as const)('range %s admits a version >= %s: %s', (spec, floor, admits) => {
    expect(rangeAdmitsAtLeast(spec, floor)).toBe(admits);
  });

  it('refuses range forms it cannot evaluate', () => {
    expect(() => rangeAdmitsAtLeast('6.0.0 - 7.2.0', '7.1.6')).toThrow(/unsupported/);
    expect(() => rangeAdmitsAtLeast('github:user/repo', '7.1.6')).toThrow(/unsupported/);
  });
});
