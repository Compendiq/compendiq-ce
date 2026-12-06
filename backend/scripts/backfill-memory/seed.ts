/**
 * Inputs and verdicts of the `body_text` backfill memory evidence (#2117,
 * design B §4.1.8). Driven by `scripts/backfill-memory-evidence.sh`; never
 * used by the application.
 *
 *   POSTGRES_URL=… npx tsx scripts/backfill-memory/seed.ts seed <input> <manifest.json> [largeHtmlMib]
 *   POSTGRES_URL=… npx tsx scripts/backfill-memory/seed.ts record <manifest.json> <raw dir> <record.json>
 *
 * `seed` migrates the (empty) database, stores one input and writes a
 * manifest: the md5 every stored text must have after the pass, and the
 * whole-page result the pass must report. `record` reads what the harness
 * collected from the container, compares the database with the manifest and
 * writes one JSON record; it exits 0 only for the verdict `pass`.
 *
 * Inputs (every text holds a typographic quote, so V8 keeps it as a two-byte
 * string; L = the 64 MiB byte limit, C = the 200 copy limit):
 *   W0  no page, no state row
 *   W1  one published pair of 32 + 32 MiB
 *   W2  C history copies, corrected total just under L
 *   W3  history copies whose html + text total just under 8 MiB (one window)
 *   W4a ordinary copies to just under L, then as the last key a 32 + 32 MiB pair
 *   W4b ordinary copies to within 4 MiB of L, then a large evaluable pair (crosses L)
 *   W4c ordinary copies to L − 8 MiB, then a large evaluable pair (fits)
 *   W5  published and draft each a large evaluable pair, history copies up to L
 *   NEG one small affected page (run with a parent heap below the need)
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { closePool, runMigrations } from '../../src/core/db/postgres.js';
import { BODY_TEXT_BACKFILL_LIMITS, BODY_TEXT_BACKFILL_STATE_KEY } from '../../src/core/services/body-text-backfill.js';

const MIB = 1024 * 1024;
const BYTE_LIMIT = BODY_TEXT_BACKFILL_LIMITS.maxCorrectedBytes;
const COPY_LIMIT = BODY_TEXT_BACKFILL_LIMITS.maxAffectedCopies;
const WINDOW_BYTES = BODY_TEXT_BACKFILL_LIMITS.windowBytes;
const CEILING_BYTES = BODY_TEXT_BACKFILL_LIMITS.ceilingBytes;
const LARGE_COLUMN_BYTES = BODY_TEXT_BACKFILL_LIMITS.largeColumnBytes;
/** Container memory limit of the evidence and the share of it a native run may reach. */
const MEMORY_LIMIT_BYTES = 1024 * MIB;
const MEMORY_PEAK_MAX_BYTES = 0.9 * MEMORY_LIMIT_BYTES;
const PARSER_HEAP_MIB = 304;
const PARSER_HEAP_TOLERANCE_MIB = 16;
const LAST_KEY = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
const INPUTS = ['W0', 'W1', 'W2', 'W3', 'W4a', 'W4b', 'W4c', 'W5', 'NEG'] as const;
type Input = typeof INPUTS[number];

interface Pair {
  html: string;
  /** The stored (pre-#1735) text. */
  text: string;
  /** The text the job must store instead; equal to `text` for a pair it must not write. */
  fixed: string;
}

interface Manifest {
  input: Input;
  /** html size of the large evaluable pair, when the input has one. */
  largeHtmlMib: number | null;
  /** Every stored text of the seeded pages: `p:<page>`, `d:<page>` or `v:<uuid>`, with the md5 it must have after the pass. */
  copies: { ref: string; md5: string }[];
  expect: {
    terminal: { outcome: string; code?: string };
    /** The state document after the run: `status`, `pass`, `tooLarge` and the exact pass counters. */
    state: { status: string; pass: number; tooLarge: number; passTotals: Record<string, number> };
    parserStarted: boolean;
    /** Corrected bytes that must be held when the last-key pair is handed to the parser. */
    heldAtLargeTransferBytes: number | null;
    /** UTF-8 bytes of the corrected text of the large evaluable pair. */
    largeTextBytes: number | null;
    /** Whether that text must have been taken (`equal`) or refused before any transfer (`below`). */
    largeTextTaken: 'equal' | 'below' | null;
  };
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const md5 = (text: string): string => createHash('md5').update(text, 'utf8').digest('hex');
const historyId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * An ordinary affected pair whose corrected text is exactly `correctedBytes`
 * bytes: paragraphs of about 2 KiB, each with `&amp;lt;br&amp;gt;` in the
 * html and the twice-decoded `<br>` in the stored text.
 */
function ordinaryPair(tag: string, correctedBytes: number): Pair {
  const words = 'word '.repeat(400).trim();
  const html: string[] = [];
  const text: string[] = [];
  const fixed: string[] = [];
  let used = 0;
  for (let paragraph = 0; ; paragraph += 1) {
    const head = `${tag}p${paragraph} “x” Use`;
    // The last paragraph is cut or padded so that the total is exact (a separator is one byte).
    const separator = paragraph === 0 ? 0 : 1;
    const whole = bytes(`${head} &lt;br&gt; here ${words}`);
    const rest = correctedBytes - used - separator;
    const last = rest < whole + bytes(`${head} &lt;br&gt; here `) + 64;
    const tail = last ? 'w'.repeat(rest - bytes(`${head} &lt;br&gt; here `)) : words;
    if (last && rest < bytes(`${head} &lt;br&gt; here `) + 1) throw new Error('corrected size too small for a paragraph');
    html.push(`<p>${head} &amp;lt;br&amp;gt; here ${tail}</p>`);
    text.push(`${head} <br> here ${tail}`);
    fixed.push(`${head} &lt;br&gt; here ${tail}`);
    used += separator + bytes(fixed[fixed.length - 1]!);
    if (last) break;
  }
  const pair = { html: html.join('\n'), text: text.join(' '), fixed: fixed.join(' ') };
  if (bytes(pair.fixed) !== correctedBytes) throw new Error(`ordinary pair is ${bytes(pair.fixed)} bytes, wanted ${correctedBytes}`);
  return pair;
}

/** One text node of `htmlMib` MiB of html: the shape a parser evaluates furthest (10 MiB → 7.5 MiB corrected). */
function largeEvaluablePair(htmlMib: number, word: string): Pair {
  const unit = `Use &amp;lt;${word}&amp;gt; here “ `;
  const repeats = Math.floor((htmlMib * MIB) / bytes(unit));
  return {
    html: `<p>${unit.repeat(repeats)}</p>`,
    text: `Use <${word}> here “ `.repeat(repeats).trim(),
    fixed: `Use &lt;${word}&gt; here “ `.repeat(repeats).trim(),
  };
}

/** Both columns just under the 32 MiB ceiling: transferred to the parser, which cannot evaluate it. */
function unevaluablePair(): Pair {
  const unit = '<p>Use &amp;lt;br&amp;gt; here “</p>\n';
  const text = `${'x'.repeat(CEILING_BYTES - 8)}“`;
  return { html: unit.repeat(Math.floor(CEILING_BYTES / bytes(unit))), text, fixed: text };
}

class Seeder {
  readonly copies: Manifest['copies'] = [];
  private versionNumber = 0;

  constructor(private readonly client: pg.Client) {}

  async page(published: Pair | null, draft: Pair | null = null): Promise<number> {
    const body = published ?? { html: '<p>plain</p>', text: 'plain', fixed: 'plain' };
    const id = (await this.client.query<{ id: number }>(
      `INSERT INTO pages
         (title, body_html, body_storage, body_text, draft_body_html, draft_body_text, source, version, visibility,
          embedding_dirty, embedding_status, labels, inherit_perms)
       VALUES ('Memory evidence', $1, $1, $2, $3, $4, 'standalone', 7, 'shared', FALSE, 'not_embedded', ARRAY['keep'], TRUE)
       RETURNING id`,
      [body.html, body.text, draft?.html ?? null, draft?.text ?? null],
    )).rows[0]!.id;
    this.copies.push({ ref: `p:${id}`, md5: md5(body.fixed) });
    if (draft) this.copies.push({ ref: `d:${id}`, md5: md5(draft.fixed) });
    return id;
  }

  async version(pageId: number, id: string, pair: Pair): Promise<void> {
    this.versionNumber += 1;
    await this.client.query(
      `INSERT INTO page_versions (id, page_id, source, version_number, title, body_html, body_text)
       VALUES ($1::uuid, $2, 'local', $3, $4, $5, $6)`,
      [id, pageId, this.versionNumber, `Snapshot ${this.versionNumber}`, pair.html, pair.text],
    );
    this.copies.push({ ref: `v:${id}`, md5: md5(pair.fixed) });
  }

  /** `count` ordinary copies whose corrected texts total exactly `totalBytes`, ids from `firstId` on. */
  async ordinaryCopies(pageId: number, firstId: number, count: number, totalBytes: number): Promise<void> {
    const each = Math.floor(totalBytes / count);
    for (let index = 0; index < count; index += 1) {
      const size = index === count - 1 ? totalBytes - each * (count - 1) : each;
      await this.version(pageId, historyId(firstId + index), ordinaryPair(`c${firstId + index}`, size));
    }
  }
}

const unchanged = (pair: Pair): Pair => ({ ...pair, fixed: pair.text });

/**
 * W4a–c: ordinary copies in the job's admission order — the second-to-last
 * fills a window (html + text just under 8 MiB), the last is 64 KiB — so that
 * only the small copy is still queued when the last-key pair is handed over.
 */
async function composed(
  seeder: Seeder, ordinaryTotal: number, last: Pair, repairs: boolean,
): Promise<{ copies: number; heldAtLargeTransferBytes: number }> {
  const pageId = await seeder.page(null);
  const standard = 190;
  const keep = (pair: Pair): Pair => (repairs ? pair : unchanged(pair));
  const filler = ordinaryPair('fill', 4_150_000);
  const each = Math.floor((ordinaryTotal - bytes(filler.fixed) - 64 * 1024) / standard);
  const small = ordinaryPair('small', ordinaryTotal - each * standard - bytes(filler.fixed));
  // Alone the filler fits one window; together with the small copy it does
  // not, so the filler is requested (and admitted) before the small copy is queued.
  const fillerBytes = bytes(filler.html) + bytes(filler.text);
  if (
    bytes(filler.html) > LARGE_COLUMN_BYTES || fillerBytes > WINDOW_BYTES
    || fillerBytes + bytes(small.html) + bytes(small.text) <= WINDOW_BYTES
  ) {
    throw new Error('the window-filling copy does not fill one ordinary window');
  }
  for (let index = 0; index < standard; index += 1) {
    await seeder.version(pageId, historyId(index + 1), keep(ordinaryPair(`c${index + 1}`, each)));
  }
  await seeder.version(pageId, historyId(standard + 1), keep(filler));
  await seeder.version(pageId, historyId(standard + 2), keep(small));
  await seeder.version(pageId, LAST_KEY, last);
  return { copies: standard + 2, heldAtLargeTransferBytes: ordinaryTotal - bytes(small.fixed) };
}

async function seed(input: Input, manifestPath: string, largeHtmlMib: number): Promise<void> {
  // The job's own migration runner, on the pool of POSTGRES_URL.
  await runMigrations();
  await closePool();
  const client = new pg.Client({ connectionString: process.env.POSTGRES_URL });
  await client.connect();
  try {
    const seeder = new Seeder(client);
    const done = (passTotals: Record<string, number>) => ({ status: 'done', pass: 1, tooLarge: 0, passTotals });
    const expect: Manifest['expect'] = {
      terminal: { outcome: 'done' }, state: done({}), parserStarted: true,
      heldAtLargeTransferBytes: null, largeTextBytes: null, largeTextTaken: null,
    };
    let usedLarge: number | null = null;
    if (input === 'W0') {
      expect.parserStarted = false;
    } else if (input === 'W1') {
      await seeder.page(unevaluablePair());
      expect.state = done({ no_text: 1, unevaluable: 1, owners: 1 });
    } else if (input === 'W2') {
      const pageId = await seeder.page(null);
      await seeder.ordinaryCopies(pageId, 1, COPY_LIMIT, BYTE_LIMIT - 4096);
      expect.state = done({ no_text: 1, no_ampersand: 1, repaired: COPY_LIMIT, owners: 1 });
    } else if (input === 'W3') {
      const pageId = await seeder.page(null);
      const copies = 16;
      const pairs = Array.from({ length: copies }, (_unused, index) => ordinaryPair(`c${index + 1}`, 260_000));
      const total = pairs.reduce((sum, pair) => sum + bytes(pair.html) + bytes(pair.text), 0);
      if (total > WINDOW_BYTES || total < 0.98 * WINDOW_BYTES) throw new Error('W3 is not one ordinary window');
      for (const [index, pair] of pairs.entries()) await seeder.version(pageId, historyId(index + 1), pair);
      expect.state = done({ no_text: 1, no_ampersand: 1, repaired: copies, owners: 1 });
    } else if (input === 'W4a') {
      const { copies, heldAtLargeTransferBytes } = await composed(seeder, BYTE_LIMIT - 4096, unevaluablePair(), true);
      expect.state = done({ no_text: 1, no_ampersand: 1, repaired: copies, unevaluable: 1, owners: 1 });
      expect.heldAtLargeTransferBytes = heldAtLargeTransferBytes;
    } else if (input === 'W4b') {
      const large = largeEvaluablePair(largeHtmlMib, 'br');
      usedLarge = largeHtmlMib;
      const { heldAtLargeTransferBytes } = await composed(seeder, BYTE_LIMIT - 3 * MIB, unchanged(large), false);
      expect.terminal = { outcome: 'waiting' };
      expect.state = { status: 'waiting', pass: 1, tooLarge: 1, passTotals: { page_too_large: 1 } };
      expect.heldAtLargeTransferBytes = heldAtLargeTransferBytes;
      expect.largeTextBytes = bytes(large.fixed);
      expect.largeTextTaken = 'below';
    } else if (input === 'W4c') {
      const large = largeEvaluablePair(largeHtmlMib, 'br');
      usedLarge = largeHtmlMib;
      const { copies, heldAtLargeTransferBytes } = await composed(seeder, BYTE_LIMIT - 8 * MIB, large, true);
      expect.state = done({ no_text: 1, no_ampersand: 1, repaired: copies + 1, owners: 1 });
      expect.heldAtLargeTransferBytes = heldAtLargeTransferBytes;
      expect.largeTextBytes = bytes(large.fixed);
      expect.largeTextTaken = 'equal';
    } else if (input === 'W5') {
      const published = largeEvaluablePair(largeHtmlMib, 'br');
      const draft = largeEvaluablePair(largeHtmlMib, 'hr');
      usedLarge = largeHtmlMib;
      const pageId = await seeder.page(published, draft);
      const history = COPY_LIMIT - 10;
      await seeder.ordinaryCopies(pageId, 1, history, BYTE_LIMIT - 4096 - bytes(published.fixed) - bytes(draft.fixed));
      expect.state = done({ repaired: history + 2, owners: 1 });
      expect.largeTextBytes = bytes(published.fixed);
      expect.largeTextTaken = 'equal';
    } else {
      const small = ordinaryPair('neg', 4096);
      await seeder.page(unchanged(small));
      // The bootstrap inserts the neutral document before the refused claim.
      expect.terminal = { outcome: 'failed', code: 'parent_heap_limit' };
      expect.state = { status: 'new', pass: 0, tooLarge: 0, passTotals: {} };
      expect.parserStarted = false;
    }
    await client.query('DELETE FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY]);
    const manifest: Manifest = { input, largeHtmlMib: usedLarge, copies: seeder.copies, expect };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    process.stdout.write(`${JSON.stringify({ seeded: input, copies: seeder.copies.length, largeHtmlMib: usedLarge })}\n`);
  } finally {
    await client.end();
  }
}

// ─── Verdict ─────────────────────────────────────────────────────────────────

/** The stored texts and the state row, compared with the manifest. */
async function compareDatabase(manifest: Manifest): Promise<{ mismatches: string[]; state: Record<string, unknown> | null }> {
  const client = new pg.Client({ connectionString: process.env.POSTGRES_URL });
  await client.connect();
  try {
    const stored = new Map<string, string | null>();
    for (const row of (await client.query<{ id: number; p: string | null; d: string | null }>(
      'SELECT id, md5(body_text) AS p, md5(draft_body_text) AS d FROM pages',
    )).rows) {
      stored.set(`p:${row.id}`, row.p);
      if (row.d !== null) stored.set(`d:${row.id}`, row.d);
    }
    for (const row of (await client.query<{ id: string; t: string | null }>(
      'SELECT id::text AS id, md5(body_text) AS t FROM page_versions',
    )).rows) {
      stored.set(`v:${row.id}`, row.t);
    }
    const mismatches = manifest.copies.filter((copy) => stored.get(copy.ref) !== copy.md5).map((copy) => copy.ref);
    if (stored.size !== manifest.copies.length) mismatches.push(`stored copies: ${stored.size}, seeded: ${manifest.copies.length}`);
    const row = (await client.query<{ setting_value: string }>(
      'SELECT setting_value FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY],
    )).rows[0];
    return { mismatches, state: row ? JSON.parse(row.setting_value) as Record<string, unknown> : null };
  } finally {
    await client.end();
  }
}

function readRaw(dir: string, name: string): string {
  const file = join(dir, name);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
}

type Verdict = 'pass' | 'fail' | 'timeout' | 'invalid_fixture' | 'invalid_negative_case';

async function record(manifestPath: string, rawDir: string, recordPath: string): Promise<Verdict> {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
  const meta = JSON.parse(readRaw(rawDir, 'meta.json')) as {
    phase: string; arch: string; emulated: boolean; configuration: string; image: string; node: string;
    wait: 'finished' | 'timeout' | 'container_exited'; elapsedSeconds: number;
  };
  const inspect = JSON.parse(readRaw(rawDir, 'inspect.json') || '{}') as { oomKilled?: boolean; restartCount?: number; exitCode?: number; running?: boolean };
  const events = Object.fromEntries(readRaw(rawDir, 'memory.events').split('\n').filter(Boolean)
    .map((line) => line.split(/\s+/)).map(([key, value]) => [key!, Number(value)]));
  const memoryPeakBytes = Number(readRaw(rawDir, 'memory.peak') || 'NaN');
  const terminalLines = readRaw(rawDir, 'terminal.jsonl').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const terminal = terminalLines[0] ?? null;
  const { mismatches, state } = await compareDatabase(manifest);
  const failures: string[] = [];
  const invalid: string[] = [];
  const check = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const negative = manifest.input === 'NEG';

  const heap = (terminal?.parentHeap ?? null) as { limitMib: number; usedAtClaimMib: number | null; neededFreeMib: number } | null;
  const parser = (terminal?.parser ?? null) as { starts: number; heapLimitMib: number | null } | null;
  const held = (terminal?.held ?? null) as {
    maxCorrectedBytes: number; maxCorrectedBytesAtLargeTransfer: number; largeTransfers: number; largestTextTakenBytes: number;
  } | null;

  check((events.oom_kill ?? Number.NaN) === 0, `oom_kill is ${events.oom_kill}`);
  check(inspect.oomKilled === false, `OOMKilled is ${inspect.oomKilled}`);
  check(inspect.restartCount === 0, `RestartCount is ${inspect.restartCount}`);
  if (terminal) {
    const want = manifest.expect.terminal;
    check(terminal.outcome === want.outcome && (want.code === undefined || terminal.code === want.code),
      `terminal line is ${String(terminal.outcome)}${terminal.code ? `/${String(terminal.code)}` : ''}, expected ${want.outcome}${want.code ? `/${want.code}` : ''}`);
    check((parser?.starts ?? -1) > 0 === manifest.expect.parserStarted, `parser.starts is ${parser?.starts}`);
    if (parser && parser.starts > 0) {
      check(parser.heapLimitMib !== null && Math.abs(parser.heapLimitMib - PARSER_HEAP_MIB) <= PARSER_HEAP_TOLERANCE_MIB,
        `the parser announced ${parser.heapLimitMib} MiB`);
    }
  }
  // The whole-page result, copy by copy, and the state the pass left.
  check(mismatches.length === 0, `stored texts differ from the expectation: ${mismatches.slice(0, 5).join(', ')}${mismatches.length > 5 ? ', …' : ''}`);
  const wantState = manifest.expect.state;
  const passTotals = (state?.passTotals ?? {}) as Record<string, number>;
  const nonZero = Object.fromEntries(Object.entries(passTotals).filter(([, value]) => value !== 0));
  check(state !== null && state.status === wantState.status && state.pass === wantState.pass
    && state.tooLarge === wantState.tooLarge && state.owner === null
    && JSON.stringify(Object.entries(nonZero).sort()) === JSON.stringify(Object.entries(wantState.passTotals).sort()),
  `state is ${JSON.stringify(state && { status: state.status, pass: state.pass, tooLarge: state.tooLarge, owner: state.owner, passTotals })}`);
  if (negative) check(state?.seq === 0, `the state row was written (seq ${String(state?.seq)})`);
  if (!meta.emulated && !negative) {
    check(memoryPeakBytes <= MEMORY_PEAK_MAX_BYTES, `memory.peak is ${(memoryPeakBytes / MIB).toFixed(1)} MiB, above 90 % of the limit`);
  }

  // A record is valid only if the job's own numbers show the intended load.
  if (terminal && held && !negative) {
    const intended = manifest.expect.heldAtLargeTransferBytes;
    if (intended !== null && held.maxCorrectedBytesAtLargeTransfer < 0.98 * intended) {
      invalid.push(`held ${held.maxCorrectedBytesAtLargeTransfer} bytes at the large transfer, intended ${intended}`);
    }
    const large = manifest.expect.largeTextBytes;
    if (manifest.expect.largeTextTaken === 'equal' && held.largestTextTakenBytes !== large) {
      invalid.push(`largest text taken is ${held.largestTextTakenBytes} bytes, the seeded large text has ${large}`);
    }
    if (manifest.expect.largeTextTaken === 'below' && large !== null && held.largestTextTakenBytes >= large) {
      invalid.push(`a text of ${held.largestTextTakenBytes} bytes was taken although the large text had to be refused`);
    }
  }
  if (negative && terminal) {
    if (!heap || !(heap.limitMib < heap.neededFreeMib)) invalid.push(`the parent heap limit is ${heap?.limitMib} MiB, not below the need`);
  }

  let verdict: Verdict;
  if (meta.wait === 'timeout') verdict = 'timeout';
  else if (!terminal) verdict = negative ? 'invalid_negative_case' : 'fail';
  else if (invalid.length > 0) verdict = negative ? 'invalid_negative_case' : 'invalid_fixture';
  else verdict = failures.length === 0 ? 'pass' : 'fail';
  if (!terminal) failures.push(`no terminal line of the job (container ${meta.wait}, exit code ${inspect.exitCode})`);

  const processes = readRaw(rawDir, 'processes.txt').split('\n').filter(Boolean).map((line) => {
    const [name, pid, vmHwmKb, vmRssKb] = line.split('\t');
    return { name, pid: Number(pid), vmHwmKb: Number(vmHwmKb), vmRssKb: Number(vmRssKb) };
  });
  writeFileSync(recordPath, `${JSON.stringify({
    record: `M-${meta.phase}-${meta.arch}-${meta.emulated ? 'emulated' : 'native'}-${meta.configuration}-${manifest.input}`,
    verdict, failures, invalid,
    phase: meta.phase, input: manifest.input, largeHtmlMib: manifest.largeHtmlMib, configuration: meta.configuration,
    arch: meta.arch, emulated: meta.emulated, image: meta.image, node: meta.node,
    memoryLimitMib: MEMORY_LIMIT_BYTES / MIB, memoryPeakBytes, memoryPeakMib: Number((memoryPeakBytes / MIB).toFixed(1)),
    memoryEvents: events, inspect, processes, wait: meta.wait, elapsedSeconds: meta.elapsedSeconds,
    terminal: terminal && {
      outcome: terminal.outcome, code: terminal.code, failedPhase: terminal.failedPhase, pass: terminal.pass,
      counts: terminal.counts, bytesLoaded: terminal.bytesLoaded, parentHeap: heap, parser, held,
    },
    terminalLines: terminalLines.length,
    state: state && { status: state.status, pass: state.pass, seq: state.seq, tooLarge: state.tooLarge, passTotals },
    copies: { seeded: manifest.copies.length, mismatched: mismatches.length },
    expect: manifest.expect,
  }, null, 1)}\n`);
  process.stdout.write(`${JSON.stringify({ input: manifest.input, configuration: meta.configuration, verdict, memoryPeakMib: Number((memoryPeakBytes / MIB).toFixed(1)), failures, invalid })}\n`);
  return verdict;
}

async function main(): Promise<void> {
  const [action, ...rest] = process.argv.slice(2);
  if (!process.env.POSTGRES_URL) throw new Error('POSTGRES_URL is required');
  if (action === 'seed') {
    const [input, manifestPath, large] = rest;
    if (!INPUTS.includes(input as Input) || !manifestPath) throw new Error(`usage: seed <${INPUTS.join('|')}> <manifest.json> [largeHtmlMib]`);
    await seed(input as Input, manifestPath, large ? Number(large) : 10);
  } else if (action === 'record') {
    const [manifestPath, rawDir, recordPath] = rest;
    if (!manifestPath || !rawDir || !recordPath) throw new Error('usage: record <manifest.json> <raw dir> <record.json>');
    const verdict = await record(manifestPath, rawDir, recordPath);
    if (verdict !== 'pass') process.exitCode = verdict === 'invalid_fixture' ? 3 : 1;
  } else {
    throw new Error('usage: seed.ts <seed|record> …');
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
