/**
 * #1965 body_text backfill: the pure predicate, the frozen pre-fix
 * derivation, the silent console and the parser process (#2117, design B
 * §4.1; tests T1.1–T1.14). Process tests start real Node child processes;
 * the only waits are the deadlines under test.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import type * as ChildProcessModule from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import he from 'he';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BODY_TEXT_BACKFILL_LIMITS as BODY_TEXT_BACKFILL_PAGE_LIMITS } from '@compendiq/contracts';
import {
  PARSER_CHUNK_UNITS,
  PARSER_PROCESS_MARKER,
  PARSER_WATCHDOG_EXIT_CODE,
  classifyPair,
  preFix1e908b20,
  sha256Hex,
  textChunks,
} from './body-text-backfill-parser.js';
import {
  BODY_TEXT_BACKFILL_LIMITS,
  BODY_TEXT_BACKFILL_NEEDED_FREE_HEAP_MIB,
  BodyTextBackfillParser,
  armBodyTextBackfill,
  bodyTextBackfillParserEntry,
  parserLaunch,
  stopBodyTextBackfill,
  type BodyTextBackfillLimits,
} from './body-text-backfill.js';
import { collapseBodyText, htmlTextContent, htmlToText } from './content-converter.js';

/** Runs synchronously with every `spawn` of the job, after the real spawn returned. */
const spawned = vi.hoisted(() => ({ hook: null as ((child: unknown) => void) | null }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      spawned.hook?.(child);
      return child;
    }) as typeof actual.spawn,
  };
});

const limits = (overrides: Partial<BodyTextBackfillLimits> = {}): BodyTextBackfillLimits => ({
  ...BODY_TEXT_BACKFILL_LIMITS, ...overrides,
});

const backendDir = fileURLToPath(new URL('../../..', import.meta.url));
const jobUrl = new URL('./body-text-backfill.ts', import.meta.url).href;
const realParserUrl = new URL('./body-text-backfill-parser.ts', import.meta.url).href;
const temporary: string[] = [];

function temporaryDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bt-parser-'));
  temporary.push(dir);
  return dir;
}

/** A fake parser entry: a plain ES module in a directory of its own (started without tsx). */
function fakeEntry(source: string): URL {
  const file = join(temporaryDir(), 'entry.mjs');
  writeFileSync(file, source);
  return pathToFileURL(file);
}

/**
 * A TypeScript entry that wraps the real parser module. The parser process
 * resolves `tsx` from the entry's own directory, so this one lives below the
 * backend's `node_modules`.
 */
function wrappingEntry(source: (dir: string) => string): { url: URL; dir: string } {
  const base = join(backendDir, 'node_modules', '.cache', 'body-text-backfill-tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'entry-'));
  temporary.push(dir);
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const file = join(dir, 'entry.ts');
  writeFileSync(file, source(dir));
  return { url: pathToFileURL(file), dir };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const parsers: BodyTextBackfillParser[] = [];
function parser(overrides: Partial<BodyTextBackfillLimits> = {}, entry?: URL): BodyTextBackfillParser {
  const created = new BodyTextBackfillParser(limits(overrides), entry);
  parsers.push(created);
  return created;
}

afterEach(async () => {
  spawned.hook = null;
  vi.restoreAllMocks();
  await Promise.all(parsers.splice(0).map((created) => created.terminate()));
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
  armBodyTextBackfill();
});

/**
 * Protocol 2 for fake entries (plain JavaScript; requests of one pair). The
 * canary pair is answered as the real parser answers it. Every other
 * `classify` and `take` goes to `row` first; a `classify` it does not handle
 * is answered `current`. `part` sees every part of a row request.
 */
const STUB = `
  import { createHash } from 'node:crypto';
  import { getHeapStatistics } from 'node:v8';
  const sha = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
  const send = (message) => new Promise((resolve) => process.send(message, () => resolve()));
  const announce = () => send({
    type: 'ready', protocol: 2, heapSizeLimitMb: getHeapStatistics().heap_size_limit / 1048576,
  });
  let parts = { html: '', text: '' };
  const held = new Map();
  async function affected(request, corrected) {
    const input = parts;
    parts = { html: '', text: '' };
    held.set(request.pairs[0].key, corrected);
    await send({ type: 'result', requestId: request.requestId, results: [{
      key: request.pairs[0].key, outcome: 'affected', htmlSha256: sha(input.html), textSha256: sha(input.text),
      correctedUnits: corrected.length, correctedBytes: Buffer.byteLength(corrected),
    }] });
  }
  async function give(request) {
    const text = held.get(request.key);
    held.delete(request.key);
    // Parts of at most 1,048,576 units that never divide a surrogate pair.
    for (let start = 0, index = 0; start < text.length; index += 1) {
      let end = Math.min(start + 1048576, text.length);
      const last = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
      await send({
        type: 'part', requestId: request.requestId, key: request.key, field: 'corrected', index,
        data: text.slice(start, end),
      });
      start = end;
    }
    await send({ type: 'end', requestId: request.requestId, key: request.key });
  }
  function serve(row = () => false, part = () => {}) {
    let queue = Promise.resolve();
    let canary = false;
    process.on('message', (message) => { queue = queue.then(async () => {
      if (message.type === 'part') {
        parts[message.field] += message.data;
        if (parts.html !== '<p>&amp;lt;br&amp;gt;</p>') part(message, parts);
        return;
      }
      if (message.type === 'classify') canary = message.pairs[0].key === 'canary';
      if (canary) {
        if (message.type === 'classify') await affected(message, '&lt;br&gt;');
        else await give(message);
        return;
      }
      if (await row(message, parts)) return;
      if (message.type === 'take') { await give(message); return; }
      parts = { html: '', text: '' };
      await send({ type: 'result', requestId: message.requestId, results: [{ key: message.pairs[0].key, outcome: 'current' }] });
    }); });
    return announce();
  }
`;

/** Drives a parser process by hand over its IPC channel. */
function driver(child: ChildProcess) {
  const inbox: Record<string, unknown>[] = [];
  let wake: (() => void) | null = null;
  child.on('message', (message) => {
    inbox.push(message as Record<string, unknown>);
    wake?.();
  });
  return {
    async next(): Promise<Record<string, unknown>> {
      while (inbox.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
      return inbox.shift()!;
    },
    send: (message: Record<string, unknown>) => new Promise<void>((resolve, reject) => {
      child.send(message, (error) => (error ? reject(error) : resolve()));
    }),
  };
}

const ROW = [{ key: 'a', html: '<p>&amp;</p>', text: '&' }];

describe('predicate (§3)', () => {
  it('classifies in order current → diverged → affected, with the current derivation as the new value', () => {
    // current wins even though the raw text has no `&` (which alone would be diverged).
    expect(classifyPair('<p>plain</p>', 'plain')).toEqual({ outcome: 'current' });
    // raw text without `&`: nothing can have been decoded twice.
    expect(classifyPair('<p>plain &lt;b&gt;</p>', 'other')).toEqual({ outcome: 'diverged' });
    // stored is neither current nor the pre-fix shape (manually diverged / Notion-joined).
    expect(classifyPair('<p>Use &amp;lt;br&amp;gt;</p>', 'Use\n\n<br>')).toEqual({ outcome: 'diverged' });
    const affected = classifyPair('<p>Use &amp;lt;br&amp;gt;</p>', 'Use <br>');
    expect(affected).toEqual({
      outcome: 'affected',
      corrected: 'Use &lt;br&gt;',
      htmlSha256: sha256Hex('<p>Use &amp;lt;br&amp;gt;</p>'),
      textSha256: sha256Hex('Use <br>'),
    });
    expect(affected.outcome === 'affected' && affected.corrected).toBe(htmlToText('<p>Use &amp;lt;br&amp;gt;</p>'));
  });

  it('treats an already-current row as current even when the old derivation would also match it', () => {
    // `&amp;` decoded once is `&`; decoding `&` again changes nothing → current.
    expect(classifyPair('<p>A &amp; B</p>', 'A & B')).toEqual({ outcome: 'current' });
  });

  it('matches only the exact pre-fix output, whitespace collapse included', () => {
    expect(classifyPair('<p> Use\t&amp;amp;  x </p>', 'Use & x').outcome).toBe('affected');
    expect(classifyPair('<p> Use\t&amp;amp;  x </p>', 'Use &  x').outcome).toBe('diverged');
  });
});

describe('frozen pre-fix derivation (1e908b20^)', () => {
  it('is exactly the pre-#1940 htmlToText: he.decode(textContent) then whitespace collapse', () => {
    // Verbatim body of htmlToText at 1e908b20^ (content-converter.ts:3882-3886).
    const historical = (html: string) => {
      const dom = new JSDOM(`<body>${html}</body>`, { contentType: 'text/html' });
      const text = dom.window.document.body.textContent ?? '';
      return he.decode(text).replace(/\s+/g, ' ').trim();
    };
    const corpus = [
      '<p>Use &amp;lt;br&amp;gt;</p>', '<p>Write &amp;amp; for an ampersand</p>', '<p>&amp;#60; &amp;nbsp; x</p>',
      '\n <p> a &amp;\tb </p>\n', '<p>see https://x.test/?id=1&amp;reg=eu&amp;copy=2</p>', '<p>plain</p>', '',
    ];
    for (const html of corpus) {
      const raw = new JSDOM(`<body>${html}</body>`, { contentType: 'text/html' }).window.document.body.textContent ?? '';
      expect(preFix1e908b20(raw)).toBe(historical(html));
    }
    expect(preFix1e908b20('Use &lt;br&gt;')).toBe('Use <br>');
    expect(preFix1e908b20('see ?id=1&reg=eu&copy=2')).toBe('see ?id=1®=eu©=2');
  });

  it('golden vectors: the exact outputs of the pre-#1940 derivation on its known edge cases', () => {
    // Expected values recorded by running htmlToText as of 1e908b20^ (no
    // repository history needed): legacy entities without `;`, numeric
    // references, NBSP collapse and block boundaries.
    const golden: [string, string][] = [
      ['<p>Use &amp;lt;br&amp;gt;</p>', 'Use <br>'],
      ['<p>Write &amp;amp; for an ampersand</p>', 'Write & for an ampersand'],
      ['<p>&amp;#60; &amp;nbsp; x</p>', '< x'],
      ['\n <p> a &amp;\tb </p>\n', 'a & b'],
      ['<p>see https://x.test/?id=1&amp;reg=eu&amp;copy=2</p>', 'see https://x.test/?id=1®=eu©=2'],
      ['<p>&amp;lt;</p>\n\n<p>x</p>', '< x'],
      ['<p>A&nbsp;&nbsp;B</p>', 'A B'],
      ['<p>plain</p>', 'plain'],
      ['', ''],
    ];
    for (const [html, expected] of golden) {
      const raw = new JSDOM(`<body>${html}</body>`, { contentType: 'text/html' }).window.document.body.textContent ?? '';
      expect(preFix1e908b20(raw), html).toBe(expected);
    }
  });
});

describe('silent console', () => {
  const canary = 'zz-private-canary-1965';
  const html = `<style>@import "${canary}";</style><p>Use &amp;lt;br&amp;gt;</p>`;
  // The style text is part of textContent; this is the pre-fix stored value.
  const stored = `@import "${canary}";Use <br>`;

  it('control: the default JSDOM console of htmlToText does forward the @import diagnostic', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      htmlToText(html);
      expect(errors.mock.calls.flat().map(String).join('\n')).toContain(canary);
    } finally {
      errors.mockRestore();
    }
  });

  it('the predicate parse forwards nothing to console or stderr', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stderr = vi.spyOn(process.stderr, 'write');
    try {
      expect(classifyPair(html, stored).outcome).toBe('affected');
      expect(errors).not.toHaveBeenCalled();
      expect(warns).not.toHaveBeenCalled();
      expect(stderr.mock.calls.flat().map(String).join('')).not.toContain(canary);
    } finally {
      errors.mockRestore();
      warns.mockRestore();
      stderr.mockRestore();
    }
  });

  it('T1.9: the parser process, started with pipes, writes nothing to stdout or stderr for the canary pair and for a CSS @import diagnostic', async () => {
    const launch = parserLaunch(bodyTextBackfillParserEntry(), limits(), process.env);
    const child = spawn(launch.command, launch.args, { ...launch.options, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let output = '';
    child.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr!.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    const closed = new Promise<void>((resolve) => { child.once('close', () => { resolve(); }); });
    try {
      const channel = driver(child);
      expect(await channel.next()).toMatchObject({ type: 'ready', protocol: 2 });
      const pairs = [
        { key: 'canary', html: '<p>&amp;lt;br&amp;gt;</p>', text: '<br>', corrected: '&lt;br&gt;' },
        { key: 'k', html, text: stored, corrected: `@import "${canary}";Use &lt;br&gt;` },
      ];
      for (const [index, pair] of pairs.entries()) {
        const requestId = index + 1;
        await channel.send({ type: 'part', requestId, index: 0, field: 'html', data: pair.html });
        await channel.send({ type: 'part', requestId, index: 1, field: 'text', data: pair.text });
        await channel.send({
          type: 'classify', requestId, pairs: [{ key: pair.key, htmlUnits: pair.html.length, textUnits: pair.text.length }],
        });
        // The result names sizes and digests only; the text arrives when it is taken.
        expect(await channel.next()).toEqual({
          type: 'result', requestId, results: [{
            key: pair.key, outcome: 'affected', htmlSha256: sha256Hex(pair.html), textSha256: sha256Hex(pair.text),
            correctedUnits: pair.corrected.length, correctedBytes: Buffer.byteLength(pair.corrected),
          }],
        });
        await channel.send({ type: 'take', requestId, key: pair.key });
        expect(await channel.next()).toEqual({
          type: 'part', requestId, key: pair.key, field: 'corrected', index: 0, data: pair.corrected,
        });
        expect(await channel.next()).toEqual({ type: 'end', requestId, key: pair.key });
      }
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
    expect(output).not.toContain(canary);
    expect(output).toBe('');
  });
});

describe('parser process (#2117, design B §4.1)', () => {
  describe('T1.1 launch', () => {
    it('parserLaunch: exactly the two heap flags, the entry and the marker; NODE_ENV as the only environment; no stdio but the IPC channel; advanced serialization', () => {
      const parentEnv = {
        NODE_ENV: 'production', NODE_OPTIONS: '--max-old-space-size=768', JWT_SECRET: 'j'.repeat(40),
        POSTGRES_URL: 'postgresql://user:secret@db.invalid/app',
      };
      expect(parserLaunch(new URL('file:///opt/app/dist/core/services/body-text-backfill-parser.js'), limits(), parentEnv)).toEqual({
        command: process.execPath,
        args: [
          '--max-old-space-size=256', '--max-semi-space-size=16',
          '/opt/app/dist/core/services/body-text-backfill-parser.js', PARSER_PROCESS_MARKER,
        ],
        options: {
          cwd: '/opt/app/dist/core/services', env: { NODE_ENV: 'production' },
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced',
        },
      });
      // Source runs load the TypeScript entry through tsx; nothing else is added.
      expect(parserLaunch(new URL('file:///src/body-text-backfill-parser.ts'), limits(), parentEnv).args).toEqual([
        '--max-old-space-size=256', '--max-semi-space-size=16', '--import', 'tsx',
        '/src/body-text-backfill-parser.ts', PARSER_PROCESS_MARKER,
      ]);
      // Without a NODE_ENV the application supplies nothing at all.
      expect(parserLaunch(new URL('file:///x/parser.js'), limits(), { JWT_SECRET: 'j'.repeat(40) }).options.env).toEqual({});
      // The entry seam takes files only.
      expect(() => parserLaunch(new URL('data:text/javascript,0'), limits(), {})).toThrow();
    });

    it('a child started from a parent that carries V8 flags, NODE_OPTIONS and secrets reports none of them: its own two flags, the marker, NODE_ENV and a 304 MiB heap', () => {
      const reporting = fakeEntry(`
        import { getHeapStatistics } from 'node:v8';
        process.send({
          env: process.env, execArgv: process.execArgv, argv: process.argv.slice(2),
          heapMb: getHeapStatistics().heap_size_limit / 1048576,
        });
        setInterval(() => {}, 1000);
      `);
      const script = join(temporaryDir(), 'parent.mts');
      writeFileSync(script, `
        import { spawn } from 'node:child_process';
        import { BODY_TEXT_BACKFILL_LIMITS, parserLaunch } from ${JSON.stringify(jobUrl)};
        const launch = parserLaunch(new URL(${JSON.stringify(reporting.href)}), BODY_TEXT_BACKFILL_LIMITS, process.env);
        const child = spawn(launch.command, launch.args, launch.options);
        child.on('message', (report) => {
          process.stdout.write(JSON.stringify({ report, parentExecArgv: process.execArgv }));
          child.kill('SIGKILL');
        });
      `);
      const secrets = {
        JWT_SECRET: 'j'.repeat(40), PAT_ENCRYPTION_KEY: 'p'.repeat(40),
        POSTGRES_URL: 'postgresql://user:secret@db.invalid/app', REDIS_URL: 'redis://:secret@cache.invalid',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.invalid:4318',
      };
      const { report, parentExecArgv } = JSON.parse(execFileSync(
        process.execPath, ['--max-old-space-size=768', '--import', 'tsx', script],
        {
          cwd: backendDir, encoding: 'utf8', timeout: 60_000,
          env: { ...process.env, ...secrets, NODE_ENV: 'test', NODE_OPTIONS: '--max-old-space-size=700', LOG_LEVEL: 'silent' },
        },
      )) as {
        report: { env: Record<string, string>; execArgv: string[]; argv: string[]; heapMb: number };
        parentExecArgv: string[];
      };
      // Control: the parent did run with the flag.
      expect(parentExecArgv).toContain('--max-old-space-size=768');
      expect(report.execArgv).toEqual(['--max-old-space-size=256', '--max-semi-space-size=16']);
      expect(report.argv).toEqual([PARSER_PROCESS_MARKER]);
      expect(report.env.NODE_ENV).toBe('test');
      for (const key of [...Object.keys(secrets), 'NODE_OPTIONS', 'LOG_LEVEL']) expect(report.env, key).not.toHaveProperty(key);
      expect(JSON.stringify(report.env)).not.toMatch(/secret|invalid/);
      expect(Math.abs(report.heapMb - 304)).toBeLessThanOrEqual(16);
    }, 120_000);
  });

  it('T1.2: under a real Node parent started with --max-old-space-size=768, with NODE_OPTIONS=--max-old-space-size=768 and plain, the parser answers affected and announces 304 ± 16 MiB', () => {
    const script = join(temporaryDir(), 'probe.mts');
    writeFileSync(script, `
      import { getHeapStatistics } from 'node:v8';
      import { BodyTextBackfillParser, BODY_TEXT_BACKFILL_LIMITS } from ${JSON.stringify(jobUrl)};
      const parser = new BodyTextBackfillParser(BODY_TEXT_BACKFILL_LIMITS);
      const report = { parentHeapMb: Math.round(getHeapStatistics().heap_size_limit / 1048576) };
      try {
        const results = await parser.classify([{ key: 'a', html: '<p>Use &amp;lt;br&amp;gt;</p>', text: 'Use <br>' }]);
        Object.assign(report, { outcome: results ? results[0].outcome : 'failed', parserHeapMb: parser.heapLimitMib });
      } catch (error) {
        Object.assign(report, { outcome: error.code ?? String(error) });
      } finally {
        await parser.terminate();
      }
      process.stdout.write(JSON.stringify(report));
    `);
    const probe = (flags: string[], nodeOptions: string) => JSON.parse(execFileSync(
      process.execPath, [...flags, '--import', 'tsx', script],
      { cwd: backendDir, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: nodeOptions, LOG_LEVEL: 'silent' }, timeout: 60_000 },
    )) as { parentHeapMb: number; outcome: string; parserHeapMb: number };
    const plain = probe([], '');
    const flagged = [probe(['--max-old-space-size=768'], ''), probe([], '--max-old-space-size=768')];
    for (const report of [plain, ...flagged]) {
      expect(report.outcome).toBe('affected');
      expect(Math.abs(report.parserHeapMb - 304)).toBeLessThanOrEqual(16);
    }
    // Control: the flag did bind the parents (768 MiB old space, far from the parser's bound).
    for (const report of flagged) {
      expect(report.parentHeapMb).toBeGreaterThan(700);
      expect(report.parentHeapMb).toBeLessThan(1024);
    }
  }, 180_000);

  describe('T1.3 handshake', () => {
    it('passes ready + canary, then answers an ordinary request pair by pair, and announces its own heap limit', async () => {
      const client = parser();
      const results = await client.classify([
        { key: 'a', html: '<p>plain</p>', text: 'plain' },
        { key: 'b', html: '<p>Use &amp;lt;br&amp;gt;</p>', text: 'Use <br>' },
        { key: 'c', html: '<p>Use &amp;lt;br&amp;gt;</p>', text: 'something else' },
      ]);
      expect(results).toEqual([
        { key: 'a', outcome: 'current' },
        {
          key: 'b', outcome: 'affected', corrected: 'Use &lt;br&gt;',
          htmlSha256: sha256Hex('<p>Use &amp;lt;br&amp;gt;</p>'), textSha256: sha256Hex('Use <br>'),
        },
        { key: 'c', outcome: 'diverged' },
      ]);
      expect(Math.abs(client.heapLimitMib! - 304)).toBeLessThanOrEqual(16);
      expect(client.starts).toBe(1);
    });

    it('the handshake has its own deadline: a process that never announces ready ends the run (parser_unavailable) and is gone', async () => {
      const client = parser({ handshakeTimeoutMs: 300 }, fakeEntry('setInterval(() => {}, 1000);'));
      let pid = 0;
      spawned.hook = (child) => { pid = (child as ChildProcess).pid!; };
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
      expect(pid).toBeGreaterThan(0);
      expect(alive(pid)).toBe(false);
    });

    it('an import failure ends the run without classifying (parser_unavailable)', async () => {
      const client = parser({}, fakeEntry('throw new Error("import failed");'));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
    });

    it('a missing entry file ends the run without classifying (parser_unavailable)', async () => {
      const client = parser({}, pathToFileURL(join(temporaryDir(), 'does-not-exist.mjs')));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
    });

    it('an entry that is not a file ends the run without starting anything (parser_unavailable)', async () => {
      const client = parser({}, new URL('data:text/javascript,process.send({type:"ready"})'));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
      expect(client.starts).toBe(0);
    });

    it('an exit during the handshake ends the run (parser_unavailable)', async () => {
      const client = parser({}, fakeEntry('process.exit(0);'));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
    });

    it('a wrong canary answer ends the run (parser_unavailable)', async () => {
      const client = parser({}, fakeEntry(`${STUB}
        process.on('message', (message) => {
          if (message.type === 'classify') {
            process.send({ type: 'result', requestId: message.requestId, results: [{ key: 'canary', outcome: 'current' }] });
          }
        });
        await announce();
      `));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
    });

    it('a canary whose taken text differs from the built-in one ends the run (parser_unavailable)', async () => {
      const client = parser({}, fakeEntry(`${STUB}
        process.on('message', async (message) => {
          if (message.type === 'part') parts[message.field] += message.data;
          else if (message.type === 'classify') await affected(message, '&lt;hr&gt;');
          else await give(message);
        });
        await announce();
      `));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
    });

    it('a ready message without the announced heap, or of another protocol, ends the run (parser_protocol)', async () => {
      const withoutHeap = parser({}, fakeEntry('process.send({ type: "ready", protocol: 2 }); setInterval(() => {}, 1000);'));
      await expect(withoutHeap.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_protocol' });
      const protocolOne = parser({}, fakeEntry('process.send({ type: "ready", heapSizeLimitMb: 304 }); setInterval(() => {}, 1000);'));
      await expect(protocolOne.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_protocol' });
    });

    it('a process announcing a heap other than the one on its command line ends the run before any row is sent (parser_heap_limit)', async () => {
      const log = join(temporaryDir(), 'received');
      const client = parser({}, fakeEntry(`
        import { appendFileSync } from 'node:fs';
        process.on('message', (message) => appendFileSync(${JSON.stringify(log)}, message.type + '\\n'));
        process.send({ type: 'ready', protocol: 2, heapSizeLimitMb: 816 });
      `));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_heap_limit' });
      expect(client.heapLimitMib).toBe(816);
      expect(existsSync(log)).toBe(false);
    });
  });

  it('T1.4: a request over the time limit fails; the parser is killed and gone before the request returns, and the same client serves the next request on a new process that passed the canary', async () => {
    // The client reads its limits per request: the slow request gets 20 ms
    // (a real ~1.6 MiB parse, expected to expire), the others a minute, so
    // nothing depends on a trivial parse beating a few milliseconds.
    const slow = `<div>${'<span>&amp;lt;x&amp;gt;</span>'.repeat(50_000)}</div>`;
    const own = limits({ requestTimeoutMs: 60_000 });
    const client = new BodyTextBackfillParser(own);
    parsers.push(client);
    expect(await client.classify([{ key: 'warm', html: '<p>plain</p>', text: 'plain' }])).toEqual([{ key: 'warm', outcome: 'current' }]);
    const first = client.pid!;
    own.requestTimeoutMs = 20;
    expect(await client.classify([{ key: 'slow', html: slow, text: 'x' }])).toBeNull();
    // Timed out → killed and ended before the request returned.
    expect(alive(first)).toBe(false);
    expect(client.pid).toBeNull();
    own.requestTimeoutMs = 60_000;
    expect(await client.classify([{ key: 'ok', html: '<p>plain</p>', text: 'plain' }])).toEqual([{ key: 'ok', outcome: 'current' }]);
    expect(client.pid).not.toBe(first);
    expect(client.starts).toBe(2);
  });

  it('T1.5: a real allocation beyond the heap limit fails that request only; this process stays alive and the next pair is parsed by a fresh healthy parser', async () => {
    const client = parser({ parserOldGenerationMb: 64, parserSemiSpaceMb: 16 });
    const huge = `<p>${'<b>&amp;</b>'.repeat(400_000)}</p>`;
    expect(await client.classify([{ key: 'huge', html: huge, text: '&' }])).toBeNull();
    expect(await client.classify([{ key: 'next', html: '<p>Use &amp;lt;br&amp;gt;</p>', text: 'Use <br>' }]))
      .toMatchObject([{ key: 'next', outcome: 'affected', corrected: 'Use &lt;br&gt;' }]);
    expect(client.starts).toBe(2);
    // No assertion here is about time. The parser's own deadlines bound the
    // test (30 s for a handshake, 240 s for a request); the 30 s default was
    // shorter than the test takes on shared CI runners. This budget only
    // stops a parser that never fails.
  }, 120_000);

  describe('T1.6 stop latch', () => {
    // Stop of the run-owned parser (terminated by the stop itself, its end
    // awaited) is driven at job level in the integration suite; here a
    // client closed by its owner after the latch rejects what it had pending.
    it('a pending handshake of a client closed after the stop latch rejects with StopSignal; the process is gone', async () => {
      const client = parser({}, fakeEntry('setInterval(() => {}, 1000);'));
      let pid = 0;
      spawned.hook = (child) => { pid = (child as ChildProcess).pid!; };
      const pending = client.classify(ROW);
      const settled = expect(pending).rejects.toMatchObject({ name: 'StopSignal' });
      await expect.poll(() => pid).toBeGreaterThan(0);
      await stopBodyTextBackfill();
      await client.terminate();
      await settled;
      expect(alive(pid)).toBe(false);
    });

    it('a pending request of a client closed after the stop latch rejects with StopSignal, the process is gone and the client does not start another', async () => {
      const client = parser();
      expect(await client.classify([{ key: 'warm', html: '<p>plain</p>', text: 'plain' }])).not.toBeNull();
      const pid = client.pid!;
      const slow = `<div>${'<span>&amp;lt;x&amp;gt;</span>'.repeat(50_000)}</div>`;
      const pending = client.classify([{ key: 'slow', html: slow, text: 'x' }]);
      const settled = expect(pending).rejects.toMatchObject({ name: 'StopSignal' });
      await stopBodyTextBackfill();
      await client.terminate();
      await settled;
      expect(alive(pid)).toBe(false);
      await expect(client.classify([{ key: 'again', html: '<p>plain</p>', text: 'plain' }]))
        .rejects.toMatchObject({ name: 'StopSignal' });
      expect(client.starts).toBe(1);
    });
  });

  describe('streamed transfer: its deadline and the end of the process own it (PR review A2)', () => {
    const WARM = [{ key: 'warm', html: '<p>plain</p>', text: 'plain' }];

    it('the (scaled) transfer deadline ends the request while the transfer still waits: it is abandoned through its signal, the process is gone, what the transfer does later reaches nobody, and the next request gets a new process', async () => {
      const client = parser({ transactionTimeoutMs: 100 });
      expect(await client.classify(WARM)).not.toBeNull();
      const pid = client.pid!;
      let release!: () => void;
      const withheld = new Promise<void>((resolve) => { release = resolve; });
      let signal: AbortSignal | undefined;
      let late = 'pending';
      // Returns although the transfer is never released before it.
      const outcome = await client.classifyStreamed('slow', async (sink, abandoned) => {
        signal = abandoned;
        await withheld;
        late = await sink('html', '<p>late</p>').then(() => 'sent', (error: Error) => error.name);
      });
      expect(outcome).toBe('transfer_expired');
      expect(signal!.aborted).toBe(true);
      expect(late).toBe('pending');
      expect(alive(pid)).toBe(false);
      release();
      await expect.poll(() => late).toBe('ParserFailure');
      expect(await client.classify(WARM)).not.toBeNull();
      expect(client.starts).toBe(2);
    });

    it('a stop does not wait for a transfer that never returns: the transfer is abandoned and the request ends with StopSignal', async () => {
      const client = parser();
      expect(await client.classify(WARM)).not.toBeNull();
      const pid = client.pid!;
      let signal: AbortSignal | undefined;
      const pending = client.classifyStreamed('stuck', async (_sink, abandoned) => {
        signal = abandoned;
        await new Promise(() => undefined);
      });
      const settled = expect(pending).rejects.toMatchObject({ name: 'StopSignal' });
      await expect.poll(() => signal).toBeDefined();
      await stopBodyTextBackfill();
      await client.terminate();
      await settled;
      expect(signal!.aborted).toBe(true);
      expect(alive(pid)).toBe(false);
    });

    it('a transfer that fails by itself is not abandoned: its own error is rethrown once the process is discarded', async () => {
      const client = parser();
      expect(await client.classify(WARM)).not.toBeNull();
      let signal: AbortSignal | undefined;
      const refused = new Error('own failure of the transfer');
      await expect(client.classifyStreamed('own', async (_sink, abandoned) => {
        signal = abandoned;
        await Promise.resolve();
        throw refused;
      })).rejects.toBe(refused);
      expect(signal!.aborted).toBe(false);
    });
  });

  describe('T1.7 transport', () => {
    it('parts never divide a surrogate pair: for any mix of pairs and lone surrogates the parts join to the text and their UTF-8 lengths add up exactly', () => {
      let seed = 2117;
      const random = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
      };
      for (let round = 0; round < 2000; round += 1) {
        let text = '';
        const length = 1 + Math.floor(random() * 200);
        for (let index = 0; index < length; index += 1) {
          const pick = random();
          text += pick < 0.3 ? '😀' : pick < 0.45 ? '\ud83d' : pick < 0.6 ? '\ude00' : pick < 0.8 ? '“' : 'a';
        }
        for (const units of [2, 3, 7, 64]) {
          const parts = [...textChunks(text, units)];
          expect(parts.join('')).toBe(text);
          expect(parts.every((part) => part.length >= 1 && part.length <= units)).toBe(true);
          expect(parts.reduce((sum, part) => sum + Buffer.byteLength(part, 'utf8'), 0)).toBe(Buffer.byteLength(text, 'utf8'));
        }
      }
      expect([...textChunks('', 2)]).toEqual([]);
      expect(() => [...textChunks('abc', 1)]).toThrow(RangeError);
    });

    it('lone surrogates and a surrogate pair at a part boundary cross the channel unchanged in both directions; no part exceeds 1,048,576 units', async () => {
      const log = join(temporaryDir(), 'parts');
      // Echoes the html it received as the corrected text, and records its parts.
      const client = parser({}, fakeEntry(`${STUB}
        import { appendFileSync } from 'node:fs';
        await serve(async (message, received) => {
          if (message.type !== 'classify') return false;
          await affected(message, received.html);
          return true;
        }, (part) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({
          field: part.field, units: part.data.length,
          first: part.data.charCodeAt(0), last: part.data.charCodeAt(part.data.length - 1),
        }) + '\\n'));
      `));
      // The pair '😀' sits exactly on the first 1,048,576-unit boundary; lone halves follow.
      const html = `${'a'.repeat(PARSER_CHUNK_UNITS - 1)}😀${'b'.repeat(10)}\ud83dx\ude00y“${'c'.repeat(PARSER_CHUNK_UNITS)}`;
      const [result] = (await client.classify([{ key: 'echo', html, text: 't' }]))!;
      expect(result!.outcome).toBe('affected');
      expect(result!.outcome === 'affected' && result.corrected === html).toBe(true);
      const sent = readFileSync(log, 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as { field: string; units: number; first: number; last: number });
      const htmlParts = sent.filter((part) => part.field === 'html');
      expect(htmlParts.length).toBeGreaterThanOrEqual(3);
      expect(Math.max(...sent.map((part) => part.units))).toBeLessThanOrEqual(PARSER_CHUNK_UNITS);
      // The first part ends one unit early instead of ending on the high surrogate.
      expect(htmlParts[0]!.units).toBe(PARSER_CHUNK_UNITS - 1);
      expect(htmlParts[1]!.first).toBe(0xd83d);
    }, 60_000);

    it('the real parser returns a corrected text of more than one part, with a surrogate pair on the boundary, exactly', async () => {
      const html = `<p>${'a'.repeat(PARSER_CHUNK_UNITS - 1)}😀 Use &amp;lt;br&amp;gt; “x” ${'b'.repeat(4096)}</p>`;
      const raw = htmlTextContent(html);
      const client = parser();
      const [result] = (await client.classify([{ key: 'long', html, text: preFix1e908b20(raw) }]))!;
      expect(result).toMatchObject({ key: 'long', outcome: 'affected', htmlSha256: sha256Hex(html) });
      const expected = collapseBodyText(raw);
      expect(expected.length).toBeGreaterThan(PARSER_CHUNK_UNITS);
      expect(result!.outcome === 'affected' && result.corrected === expected).toBe(true);
    }, 60_000);
  });

  it('T1.8: a parent killed with SIGKILL during a synchronous parse leaves no parser behind (gone within 5 s)', async () => {
    // The real parser module behind an entry that turns one marked part into
    // a synchronous loop: the IPC `disconnect` event cannot be seen there.
    const { url, dir } = wrappingEntry((entryDir) => `
      import { writeFileSync } from 'node:fs';
      const on = process.on.bind(process);
      (process as any).on = (event: string, listener: (...args: any[]) => void) => on(event, event !== 'message'
        ? listener
        : (message: any) => {
          if (message.type === 'part' && message.data.includes('zz-spin')) {
            writeFileSync(${JSON.stringify(join(entryDir, 'spinning'))}, 'spinning');
            for (;;) { /* a parse that never yields */ }
          }
          listener(message);
        });
      await import(${JSON.stringify(realParserUrl)});
    `);
    const script = join(temporaryDir(), 'parent.mts');
    writeFileSync(script, `
      import { BodyTextBackfillParser, BODY_TEXT_BACKFILL_LIMITS } from ${JSON.stringify(jobUrl)};
      const parser = new BodyTextBackfillParser(BODY_TEXT_BACKFILL_LIMITS, new URL(${JSON.stringify(url.href)}));
      await parser.classify([{ key: 'warm', html: '<p>plain</p>', text: 'plain' }]);
      process.stdout.write('pid:' + parser.pid + '\\n');
      await parser.classify([{ key: 'spin', html: '<p>zz-spin &amp;</p>', text: 'x' }]);
    `);
    const parent = spawn(process.execPath, ['--import', 'tsx', script], {
      cwd: backendDir, env: { ...process.env, NODE_OPTIONS: '', LOG_LEVEL: 'silent' }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    let parserPid = 0;
    try {
      let stdout = '';
      parent.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      await expect.poll(() => /pid:(\d+)\n/.exec(stdout)?.[1], { timeout: 60_000, interval: 50 }).toBeDefined();
      parserPid = Number(/pid:(\d+)\n/.exec(stdout)![1]);
      await expect.poll(() => existsSync(join(dir, 'spinning')), { timeout: 30_000, interval: 20 }).toBe(true);
      expect(alive(parserPid)).toBe(true);
      parent.kill('SIGKILL');
      await expect.poll(() => alive(parserPid), { timeout: 5_000, interval: 50 }).toBe(false);
    } finally {
      parent.kill('SIGKILL');
      if (parserPid && alive(parserPid)) process.kill(parserPid, 'SIGKILL');
    }
  }, 120_000);

  describe('parent-liveness watchdog is part of readiness (PR review A6)', () => {
    /** The exit of every parser process the job spawned, in order. */
    function exits(): { code: number | null; signal: string | null }[] {
      const seen: { code: number | null; signal: string | null }[] = [];
      spawned.hook = (child) => {
        (child as ChildProcess).once('exit', (code, signal) => { seen.push({ code, signal }); });
      };
      return seen;
    }

    /**
     * The real parser module in a process where the watchdog's threads (and
     * only they: the logger starts a thread of its own) are created by
     * `replacement`, the body of a function of `(source, options)` that
     * throws or returns the thread.
     */
    const withWatchdogThread = (replacement: string) => wrappingEntry(() => `
      import { EventEmitter } from 'node:events';
      import { syncBuiltinESMExports } from 'node:module';
      import workerThreads from 'node:worker_threads';
      const RealWorker = workerThreads.Worker;
      void EventEmitter;
      (workerThreads as any).Worker = function (source: any, options: any) {
        if (options?.eval !== true || options?.workerData?.ppid === undefined) return new RealWorker(source, options);
        ${replacement}
      };
      syncBuiltinESMExports();
      await import(${JSON.stringify(realParserUrl)});
    `).url;

    it('a thread the runtime refuses to create: the parser never announces ready, exits with its watchdog code, and the run ends parser_unavailable before any row is sent', async () => {
      const seen = exits();
      const client = parser({}, withWatchdogThread(`throw new Error('thread refused');`));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
      expect(client.heapLimitMib).toBeNull();
      expect(seen).toEqual([{ code: PARSER_WATCHDOG_EXIT_CODE, signal: null }]);
    });

    it('a thread that fails while it starts (an asynchronous error, no acknowledgment): the same', async () => {
      const seen = exits();
      const client = parser({}, withWatchdogThread(`
        const thread: any = new EventEmitter();
        thread.unref = () => undefined;
        setImmediate(() => thread.emit('error', new Error('thread failed')));
        return thread;
      `));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
      expect(client.heapLimitMib).toBeNull();
      expect(seen).toEqual([{ code: PARSER_WATCHDOG_EXIT_CODE, signal: null }]);
    });

    it('a thread that never acknowledges: no ready, and the handshake deadline ends the run (parser_unavailable)', async () => {
      const seen = exits();
      const client = parser({ handshakeTimeoutMs: 3_000 }, withWatchdogThread(`
        const thread: any = new EventEmitter();
        thread.unref = () => undefined;
        return thread;
      `));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
      expect(client.heapLimitMib).toBeNull();
      expect(seen).toEqual([{ code: null, signal: 'SIGKILL' }]);
    });

    it('one thread alone is no watchdog: when the second cannot be created the parser never announces ready and exits with its watchdog code', async () => {
      const seen = exits();
      const client = parser({}, withWatchdogThread(`
        const created = (globalThis as any).watchdogThreads = ((globalThis as any).watchdogThreads ?? 0) + 1;
        if (created === 1) return new RealWorker(source, options);
        throw new Error('thread refused');
      `));
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
      expect(client.heapLimitMib).toBeNull();
      expect(seen).toEqual([{ code: PARSER_WATCHDOG_EXIT_CODE, signal: null }]);
    });

    it('a watchdog thread lost after the handshake ends the parser at once: the request in work fails by that exit (not by its deadline), and the next request is served by a new process with a watchdog of its own', async () => {
      const seen = exits();
      // The threads are the real ones; a marked part ends one, and the
      // classify of that request is withheld, so only the loss can end the
      // request. The main thread is free here, so it and the other thread
      // both see the loss; whichever is first ends the process.
      const { url, dir } = wrappingEntry((entryDir) => `
        import { writeFileSync } from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import workerThreads from 'node:worker_threads';
        const RealWorker = workerThreads.Worker;
        let watchdog: any = null;
        (workerThreads as any).Worker = function (source: any, options: any) {
          const thread = new RealWorker(source, options);
          if (options?.eval === true && options?.workerData?.ppid !== undefined) watchdog = thread;
          return thread;
        };
        syncBuiltinESMExports();
        let losing = false;
        const on = process.on.bind(process);
        (process as any).on = (event: string, listener: (...args: any[]) => void) => on(event, event !== 'message'
          ? listener
          : (message: any) => {
            if (message.type === 'part' && message.data.includes('zz-lose-watchdog')) {
              losing = true;
              writeFileSync(${JSON.stringify(join(entryDir, 'lost'))}, String(watchdog !== null));
              void watchdog.terminate();
            }
            if (losing && message.type === 'classify') return;
            listener(message);
          });
        await import(${JSON.stringify(realParserUrl)});
      `);
      const client = parser({ requestTimeoutMs: 20_000 }, url);
      expect(await client.classify([{ key: 'warm', html: '<p>plain</p>', text: 'plain' }])).not.toBeNull();
      const first = client.pid!;
      const started = performance.now();
      expect(await client.classify([{ key: 'lose', html: '<p>zz-lose-watchdog &amp;</p>', text: 'x' }])).toBeNull();
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(readFileSync(join(dir, 'lost'), 'utf8')).toBe('true');
      expect(alive(first)).toBe(false);
      expect(seen).toHaveLength(1);
      expect([{ code: PARSER_WATCHDOG_EXIT_CODE, signal: null }, { code: null, signal: 'SIGKILL' }]).toContainEqual(seen[0]);
      expect(await client.classify([{ key: 'again', html: '<p>plain</p>', text: 'plain' }])).not.toBeNull();
      expect(client.starts).toBe(2);
    }, 90_000);

    describe('loss while the main thread is inside a synchronous parse (PR review R2-A2)', () => {
      /**
       * The real parser module, with its real watchdog threads, in a process
       * whose main thread a part marked `zz-spin` occupies for good: it writes
       * the barrier file `spinning` (the number of watchdog threads) and never
       * returns to its event loop, so no listener of the main thread runs
       * again. The watchdog thread number `victim` then ends by `how`:
       *   error      it throws, once the test has written the file `lose`
       *   exit       it calls `process.exit()` (a thread's own end), likewise
       *   terminate  the runtime stops it without running any of its code:
       *              requested by the main thread in the step that never returns
       */
      const spinningParser = (how: 'error' | 'exit' | 'terminate', victim: number) => wrappingEntry((entryDir) => `
        import { writeFileSync } from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import workerThreads from 'node:worker_threads';
        const RealWorker = workerThreads.Worker;
        const watchdogs: any[] = [];
        const lose = ${JSON.stringify(how === 'terminate' ? '' : `
          ;setInterval(() => {
            if (require('node:fs').existsSync(${JSON.stringify(join(entryDir, 'lose'))})) {
              ${how === 'error' ? `throw new Error('watchdog thread failed');` : 'process.exit(0);'}
            }
          }, 20);`)};
        (workerThreads as any).Worker = function (source: any, options: any) {
          if (options?.eval !== true || options?.workerData?.ppid === undefined) return new RealWorker(source, options);
          const thread = new RealWorker(watchdogs.length === ${victim} ? source + lose : source, options);
          watchdogs.push(thread);
          return thread;
        };
        syncBuiltinESMExports();
        const on = process.on.bind(process);
        (process as any).on = (event: string, listener: (...args: any[]) => void) => on(event, event !== 'message'
          ? listener
          : (message: any) => {
            if (message.type === 'part' && message.data.includes('zz-spin')) {
              writeFileSync(${JSON.stringify(join(entryDir, 'spinning'))}, String(watchdogs.length));
              ${how === 'terminate' ? `void watchdogs[${victim}].terminate();` : ''}
              for (;;) { /* a parse that never yields */ }
            }
            listener(message);
          });
        await import(${JSON.stringify(realParserUrl)});
      `);

      it.each([
        ['error', 0], ['error', 1], ['exit', 0], ['exit', 1], ['terminate', 0], ['terminate', 1],
      ] as const)('watchdog thread lost by %s (thread %i): the parser is killed although its main thread never yields, the request fails by that exit, and the next request gets a new process', async (how, victim) => {
        const seen = exits();
        const { url, dir } = spinningParser(how, victim);
        // Far above the bound below: only the loss can end the request in time.
        const client = parser({ requestTimeoutMs: 120_000 }, url);
        expect(await client.classify([{ key: 'warm', html: '<p>plain</p>', text: 'plain' }])).not.toBeNull();
        const pid = client.pid!;
        const request = client.classify([{ key: 'spin', html: '<p>zz-spin &amp;</p>', text: 'x' }]);
        // The barrier: from here on the main thread is inside the loop.
        await expect.poll(() => existsSync(join(dir, 'spinning')), { timeout: 30_000, interval: 20 }).toBe(true);
        if (how !== 'terminate') {
          expect(alive(pid)).toBe(true);
          expect(seen).toEqual([]);
          writeFileSync(join(dir, 'lose'), '');
        }
        // Seen from outside the parser: its process is gone within 5 s of the loss.
        await expect.poll(() => alive(pid), { timeout: 5_000, interval: 20 }).toBe(false);
        expect(await request).toBeNull();
        // The main thread could not have exited by itself: the surviving thread ended the process.
        expect(seen).toEqual([{ code: null, signal: 'SIGKILL' }]);
        expect(readFileSync(join(dir, 'spinning'), 'utf8')).toBe('2');
        // The next process starts from the same entry: its threads must find nothing to end them.
        rmSync(join(dir, 'lose'), { force: true });
        expect(await client.classify([{ key: 'again', html: '<p>plain</p>', text: 'plain' }])).not.toBeNull();
        expect(client.starts).toBe(2);
      }, 120_000);
    });
  });

  it('T1.10: a window of 16 dense pairs of about 300 KiB is answered in one request by the same process (the parser yields between pairs)', async () => {
    // Dense short paragraphs: one JSDOM window of this shape needs tens of MiB,
    // and windows parsed in one synchronous loop are not released (sixteen
    // exhaust the 256 MiB heap; with one macrotask between pairs they fit).
    const repeats = 7_700;
    const html = '<p>Use &amp;lt;br&amp;gt; here “q”</p>\n'.repeat(repeats);
    const text = Array.from({ length: repeats }, () => 'Use <br> here “q”').join(' ');
    expect(Buffer.byteLength(html)).toBeGreaterThan(300 * 1024);
    const client = parser();
    expect(await client.classify([{ key: 'warm', html: '<p>plain</p>', text: 'plain' }])).not.toBeNull();
    const pid = client.pid;
    const window = Array.from({ length: 16 }, (_unused, index) => ({ key: `k${index}`, html, text }));
    const results = await client.classify(window);
    expect(results).toHaveLength(16);
    expect(results!.map((result) => result.outcome)).toEqual(window.map(() => 'affected'));
    expect(client.pid).toBe(pid);
    expect(client.starts).toBe(1);
  }, 120_000);

  it('T1.11: a protocol error after the canary ends the run (parser_protocol), never classifying the rows', async () => {
    const client = parser({}, fakeEntry(`${STUB}
      await serve(async (message) => {
        if (message.type === 'classify') await send({ type: 'result', requestId: message.requestId + 7, results: [] });
        return true;
      });
    `));
    await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_protocol' });
    // The violation is the run's: the client refuses every later request too.
    await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_protocol' });
  });

  describe('T1.12 termination settles exactly once', () => {
    /** A launch whose working directory does not exist: the child never starts (`error`, `close`, no `exit`). */
    const unspawnable = () => new URL('file:///nonexistent-compendiq-2117/entry.mjs');

    it('a child that never started fails the handshake at once (parser_unavailable), long before its deadline; nothing is left to end', async () => {
      const client = parser({ handshakeTimeoutMs: 30_000 }, unspawnable());
      let child: ChildProcess | null = null;
      spawned.hook = (created) => { child = created as ChildProcess; };
      const started = performance.now();
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(child!.pid).toBeUndefined();
      expect(client.pid).toBeNull();
      // After the `error` arrived: terminating again returns, twice.
      await client.terminate();
      await Promise.all([client.terminate(), client.terminate()]);
    });

    it('terminate() in the same tick as the spawn of a child that never started returns, and the handshake ends parser_unavailable', async () => {
      const client = parser({ handshakeTimeoutMs: 30_000 }, unspawnable());
      let terminated: Promise<void> | null = null;
      let pidAtTerminate: number | undefined | null = null;
      spawned.hook = (created) => {
        // After the client stored the child and before its spawn `error` is emitted.
        queueMicrotask(() => {
          pidAtTerminate = (created as ChildProcess).pid;
          terminated = client.terminate();
        });
      };
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'RunInterrupted', code: 'parser_unavailable' });
      expect(pidAtTerminate).toBeUndefined();
      await terminated;
      expect(client.pid).toBeNull();
    });

    it('stopBodyTextBackfill() and terminate() in the same tick as that spawn both return; the pending request ends with the stop', async () => {
      const client = parser({ handshakeTimeoutMs: 30_000 }, unspawnable());
      let stopped: Promise<unknown> | null = null;
      spawned.hook = () => {
        queueMicrotask(() => { stopped = Promise.all([stopBodyTextBackfill(), client.terminate()]); });
      };
      await expect(client.classify(ROW)).rejects.toMatchObject({ name: 'StopSignal' });
      await stopped;
      expect(client.pid).toBeNull();
      expect(client.starts).toBe(1);
    });

    it('a running child is killed and gone when terminate() returns; a second and a concurrent terminate() return too', async () => {
      const client = parser();
      expect(await client.classify([{ key: 'warm', html: '<p>plain</p>', text: 'plain' }])).not.toBeNull();
      const pid = client.pid!;
      expect(alive(pid)).toBe(true);
      await Promise.all([client.terminate(), client.terminate()]);
      expect(alive(pid)).toBe(false);
      await client.terminate();
    });

    it('a child that ended by itself is terminated without a signal, and the next request starts a new one', async () => {
      // Passes the handshake, answers one row, then exits on its own.
      const client = parser({}, fakeEntry(`${STUB}
        await serve(async (message) => {
          if (message.type !== 'classify') return false;
          parts = { html: '', text: '' };
          await send({ type: 'result', requestId: message.requestId, results: [{ key: message.pairs[0].key, outcome: 'current' }] });
          setImmediate(() => process.exit(0));
          return true;
        });
      `));
      const kill = vi.fn();
      spawned.hook = (created) => {
        const child = created as ChildProcess;
        const original = child.kill.bind(child);
        child.kill = (signal) => {
          kill(child.pid);
          return original(signal);
        };
      };
      expect(await client.classify(ROW)).toEqual([{ key: 'a', outcome: 'current' }]);
      const pid = client.pid!;
      await expect.poll(() => alive(pid), { timeout: 10_000, interval: 20 }).toBe(false);
      await client.terminate();
      expect(kill).not.toHaveBeenCalled();
      expect(await client.classify(ROW)).toEqual([{ key: 'a', outcome: 'current' }]);
      expect(client.starts).toBe(2);
    });
  });

  it('T1.13: the deadline does not wait for sends a parser no longer reads: the request returns null within the limit and the process has ended', async () => {
    // Passes the handshake, then blocks for good on the first part of a row
    // request, so the channel fills and later sends never complete.
    const client = parser({ requestTimeoutMs: 3_000 }, fakeEntry(`${STUB}
      await serve(() => false, (part) => {
        if (part.data.startsWith('zz-block')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      });
    `));
    expect(await client.classify([{ key: 'warm', html: '<p>plain</p>', text: 'plain' }])).toEqual([{ key: 'warm', outcome: 'current' }]);
    const pid = client.pid!;
    const payload = `zz-block${'x'.repeat(24 * PARSER_CHUNK_UNITS)}`;
    const started = performance.now();
    expect(await client.classify([{ key: 'big', html: payload, text: 'x' }])).toBeNull();
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2_900);
    expect(elapsed).toBeLessThan(6_000);
    expect(alive(pid)).toBe(false);
  }, 60_000);

  it('T1.14: the free heap a claim needs is 224 MiB (twice the 64 MiB byte limit plus 96)', () => {
    expect(BODY_TEXT_BACKFILL_NEEDED_FREE_HEAP_MIB).toBe(224);
    expect(BODY_TEXT_BACKFILL_LIMITS.maxCorrectedBytes).toBe(64 * 1024 * 1024);
  });

  it('T2.10: the two whole-page limits the job uses are the contracts constant the admin panel names: 200 copies and 64 MiB', () => {
    expect(BODY_TEXT_BACKFILL_PAGE_LIMITS).toEqual({ maxAffectedCopies: 200, maxCorrectedMib: 64 });
    expect(BODY_TEXT_BACKFILL_LIMITS.maxAffectedCopies).toBe(BODY_TEXT_BACKFILL_PAGE_LIMITS.maxAffectedCopies);
    expect(BODY_TEXT_BACKFILL_LIMITS.maxCorrectedBytes).toBe(BODY_TEXT_BACKFILL_PAGE_LIMITS.maxCorrectedMib * 1024 * 1024);
  });
});
