/**
 * Inputs and verdicts of the `body_text` backfill memory evidence (#2117,
 * design B §4.1.8). Driven by `scripts/backfill-memory-evidence.sh`; never
 * used by the application.
 *
 *   POSTGRES_URL=… npx tsx scripts/backfill-memory/seed.ts seed <input> <manifest.json> [largeHtmlMib]
 *   POSTGRES_URL=… npx tsx scripts/backfill-memory/seed.ts record <manifest.json> <raw dir> <record.json>
 *   npx tsx scripts/backfill-memory/seed.ts gate <records dir> <record name>…
 *
 * `seed` migrates the (empty) database, stores one input and writes a
 * manifest: the md5 every stored text must have after the pass, and the
 * whole-page result the pass must report. `record` reads what the harness
 * collected from the container, compares the database with the manifest and
 * writes one JSON record; it exits 0 only for the verdict `pass`, 3 for the
 * one outcome the harness may repeat with a smaller large pair (`repeat` in
 * the record), 1 otherwise. `gate` decides a whole run from its stored
 * records: it exits 0 only if every named record exists and passed (or was
 * repeated under its own name and passed then). The verdicts themselves are
 * in `verdict.ts`.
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
import {
  BODY_TEXT_BACKFILL_LIMITS, BODY_TEXT_BACKFILL_STATE_KEY, initialBodyTextBackfillState,
} from '../../src/core/services/body-text-backfill.js';
import {
  INPUTS, LAST_KEY, MEMORY_LIMIT_BYTES, gate, judge,
  type Input, type Manifest, type Receipt, type Verdict,
} from './verdict.js';

const MIB = 1024 * 1024;
const BYTE_LIMIT = BODY_TEXT_BACKFILL_LIMITS.maxCorrectedBytes;
const COPY_LIMIT = BODY_TEXT_BACKFILL_LIMITS.maxAffectedCopies;
const WINDOW_BYTES = BODY_TEXT_BACKFILL_LIMITS.windowBytes;
const CEILING_BYTES = BODY_TEXT_BACKFILL_LIMITS.ceilingBytes;
const LARGE_COLUMN_BYTES = BODY_TEXT_BACKFILL_LIMITS.largeColumnBytes;

interface Pair {
  html: string;
  /** The stored (pre-#1735) text. */
  text: string;
  /** The text the job must store instead; equal to `text` for a pair it must not write. */
  fixed: string;
  /** The text it must hold after a pass whose parser could not evaluate the page's large pair, where that is another one. */
  ifLargeUnevaluable?: string;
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
  const pair = {
    html: `<p>${unit.repeat(repeats)}</p>`,
    text: `Use <${word}> here “ `.repeat(repeats).trim(),
    fixed: `Use &lt;${word}&gt; here “ `.repeat(repeats).trim(),
  };
  // Counted as one large transfer: the job streams a pair only for a column above the large bound.
  if (bytes(pair.html) <= LARGE_COLUMN_BYTES) throw new Error(`a large pair of ${htmlMib} MiB html is not streamed`);
  return pair;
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
    this.copy(`p:${id}`, body);
    if (draft) this.copy(`d:${id}`, draft);
    return id;
  }

  async version(pageId: number, id: string, pair: Pair): Promise<void> {
    this.versionNumber += 1;
    await this.client.query(
      `INSERT INTO page_versions (id, page_id, source, version_number, title, body_html, body_text)
       VALUES ($1::uuid, $2, 'local', $3, $4, $5, $6)`,
      [id, pageId, this.versionNumber, `Snapshot ${this.versionNumber}`, pair.html, pair.text],
    );
    this.copy(`v:${id}`, pair);
  }

  private copy(ref: string, pair: Pair): void {
    const expected = md5(pair.fixed);
    const otherwise = pair.ifLargeUnevaluable === undefined ? expected : md5(pair.ifLargeUnevaluable);
    this.copies.push({ ref, md5: expected, ...(otherwise === expected ? {} : { md5IfLargeUnevaluable: otherwise }) });
  }

  /**
   * `count` ordinary copies whose corrected texts total exactly `totalBytes`, ids from `firstId` on.
   * Returns the bytes of the largest of those texts.
   */
  async ordinaryCopies(pageId: number, firstId: number, count: number, totalBytes: number): Promise<number> {
    const each = Math.floor(totalBytes / count);
    const last = totalBytes - each * (count - 1);
    for (let index = 0; index < count; index += 1) {
      const size = index === count - 1 ? last : each;
      await this.version(pageId, historyId(firstId + index), ordinaryPair(`c${firstId + index}`, size));
    }
    return last;
  }
}

const unchanged = (pair: Pair): Pair => ({ ...pair, fixed: pair.text });
/** A large evaluable pair the pass must repair: left as stored when the parser cannot evaluate it. */
const repairedIfEvaluable = (pair: Pair): Pair => ({ ...pair, ifLargeUnevaluable: pair.text });

/**
 * W4a–c: ordinary copies in the job's admission order — the second-to-last
 * fills a window (html + text just under 8 MiB), the last is 64 KiB — so that
 * only the small copy is still queued when the last-key pair is handed over.
 * With `repairs` false the last pair makes the page too large: no copy is
 * written, unless the parser cannot evaluate that pair, and then the
 * ordinary copies fit and are repaired.
 */
async function composed(
  seeder: Seeder, ordinaryTotal: number, last: Pair, repairs: boolean,
): Promise<{ copies: number; heldAtLargeTransferBytes: number; largestOrdinaryTextBytes: number }> {
  const pageId = await seeder.page(null);
  const standard = 190;
  const keep = (pair: Pair): Pair => (repairs ? pair : { ...unchanged(pair), ifLargeUnevaluable: pair.fixed });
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
  return {
    copies: standard + 2, heldAtLargeTransferBytes: ordinaryTotal - bytes(small.fixed),
    largestOrdinaryTextBytes: Math.max(each, bytes(filler.fixed), bytes(small.fixed)),
  };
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
      heldAtLargeTransferBytes: null, largeTransfers: 0, largeTextBytes: null, largeTextTaken: null,
      largestOtherTextBytes: null, largeUnevaluable: null,
    };
    let usedLarge: number | null = null;
    if (input === 'W0') {
      expect.parserStarted = false;
    } else if (input === 'W1') {
      await seeder.page(unevaluablePair());
      expect.state = done({ no_text: 1, unevaluable: 1, owners: 1 });
      expect.largeTransfers = 1;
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
      expect.largeTransfers = 1;
    } else if (input === 'W4b') {
      const large = largeEvaluablePair(largeHtmlMib, 'br');
      usedLarge = largeHtmlMib;
      const { copies, heldAtLargeTransferBytes, largestOrdinaryTextBytes } = await composed(
        seeder, BYTE_LIMIT - 3 * MIB, unchanged(large), false,
      );
      expect.terminal = { outcome: 'waiting' };
      expect.state = { status: 'waiting', pass: 1, tooLarge: 1, passTotals: { page_too_large: 1 } };
      expect.heldAtLargeTransferBytes = heldAtLargeTransferBytes;
      expect.largeTransfers = 1;
      expect.largestOtherTextBytes = largestOrdinaryTextBytes;
      expect.largeTextBytes = bytes(large.fixed);
      expect.largeTextTaken = 'below';
      expect.largeUnevaluable = {
        refs: [`v:${LAST_KEY}`], terminal: { outcome: 'done' },
        state: done({ no_text: 1, no_ampersand: 1, repaired: copies, unevaluable: 1, owners: 1 }),
      };
    } else if (input === 'W4c') {
      const large = largeEvaluablePair(largeHtmlMib, 'br');
      usedLarge = largeHtmlMib;
      const { copies, heldAtLargeTransferBytes, largestOrdinaryTextBytes } = await composed(
        seeder, BYTE_LIMIT - 8 * MIB, repairedIfEvaluable(large), true,
      );
      expect.state = done({ no_text: 1, no_ampersand: 1, repaired: copies + 1, owners: 1 });
      expect.heldAtLargeTransferBytes = heldAtLargeTransferBytes;
      expect.largeTransfers = 1;
      expect.largestOtherTextBytes = largestOrdinaryTextBytes;
      expect.largeTextBytes = bytes(large.fixed);
      expect.largeTextTaken = 'equal';
      expect.largeUnevaluable = {
        refs: [`v:${LAST_KEY}`], terminal: { outcome: 'done' },
        state: done({ no_text: 1, no_ampersand: 1, repaired: copies, unevaluable: 1, owners: 1 }),
      };
    } else if (input === 'W5') {
      const published = repairedIfEvaluable(largeEvaluablePair(largeHtmlMib, 'br'));
      const draft = repairedIfEvaluable(largeEvaluablePair(largeHtmlMib, 'hr'));
      usedLarge = largeHtmlMib;
      const pageId = await seeder.page(published, draft);
      const history = COPY_LIMIT - 10;
      // Both large pairs are handed to the parser, whatever it answers; the history copies are ordinary.
      expect.largeTransfers = 2;
      expect.largestOtherTextBytes = await seeder.ordinaryCopies(
        pageId, 1, history, BYTE_LIMIT - 4096 - bytes(published.fixed) - bytes(draft.fixed),
      );
      expect.state = done({ repaired: history + 2, owners: 1 });
      expect.largeTextBytes = bytes(published.fixed);
      expect.largeTextTaken = 'equal';
      expect.largeUnevaluable = {
        refs: [`p:${pageId}`, `d:${pageId}`], terminal: { outcome: 'done' },
        state: done({ repaired: history, unevaluable: 2, owners: 1 }),
      };
    } else {
      const small = ordinaryPair('neg', 4096);
      await seeder.page(unchanged(small));
      // The bootstrap inserts the neutral document before the refused claim: the row must be exactly that.
      expect.terminal = { outcome: 'failed', code: 'parent_heap_limit' };
      expect.state = { status: 'new', pass: 0, tooLarge: 0, passTotals: {} };
      expect.stateDocument = initialBodyTextBackfillState();
      expect.parserStarted = false;
    }
    if (expect.largestOtherTextBytes !== null && expect.largestOtherTextBytes >= (expect.largeTextBytes ?? 0)) {
      throw new Error('the large text is not the largest corrected text of its page');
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

/** The md5 of every stored text, by the manifest's references, and the state row. */
async function readDatabase(): Promise<{ stored: Record<string, string | null>; state: Record<string, unknown> | null }> {
  const client = new pg.Client({ connectionString: process.env.POSTGRES_URL });
  await client.connect();
  try {
    const stored: Record<string, string | null> = {};
    for (const row of (await client.query<{ id: number; p: string | null; d: string | null }>(
      'SELECT id, md5(body_text) AS p, md5(draft_body_text) AS d FROM pages',
    )).rows) {
      stored[`p:${row.id}`] = row.p;
      if (row.d !== null) stored[`d:${row.id}`] = row.d;
    }
    for (const row of (await client.query<{ id: string; t: string | null }>(
      'SELECT id::text AS id, md5(body_text) AS t FROM page_versions',
    )).rows) {
      stored[`v:${row.id}`] = row.t;
    }
    const row = (await client.query<{ setting_value: string }>(
      'SELECT setting_value FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY],
    )).rows[0];
    return { stored, state: row ? JSON.parse(row.setting_value) as Record<string, unknown> : null };
  } finally {
    await client.end();
  }
}

function readRaw(dir: string, name: string): string {
  const file = join(dir, name);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
}

async function record(manifestPath: string, rawDir: string, recordPath: string): Promise<{ verdict: Verdict; repeat: boolean }> {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
  const meta = JSON.parse(readRaw(rawDir, 'meta.json')) as {
    record: string; phase: string; arch: string; emulated: boolean; configuration: string; image: string; node: string;
    wait: 'finished' | 'timeout' | 'container_exited'; elapsedSeconds: number;
  };
  const inspect = JSON.parse(readRaw(rawDir, 'inspect.json') || '{}') as { oomKilled?: boolean; restartCount?: number; exitCode?: number; running?: boolean };
  const events = Object.fromEntries(readRaw(rawDir, 'memory.events').split('\n').filter(Boolean)
    .map((line) => line.split(/\s+/)).map(([key, value]) => [key!, Number(value)]));
  const memoryPeakBytes = Number(readRaw(rawDir, 'memory.peak') || 'NaN');
  const lines = (name: string) => readRaw(rawDir, name).split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const terminalLines = lines('terminal.jsonl');
  const terminal = terminalLines[0] ?? null;
  const { stored, state } = await readDatabase();
  const { verdict, failures, invalid, repeat, mismatches, parser, held, parentHeap } = judge({
    input: manifest.input, largeHtmlMib: manifest.largeHtmlMib, expect: manifest.expect,
    emulated: meta.emulated, wait: meta.wait, inspect, memoryEvents: events, memoryPeakBytes,
    terminal, residual: lines('residual.jsonl'), copies: manifest.copies, stored, state,
  });

  const processes = readRaw(rawDir, 'processes.txt').split('\n').filter(Boolean).map((line) => {
    const [name, pid, vmHwmKb, vmRssKb] = line.split('\t');
    return { name, pid: Number(pid), vmHwmKb: Number(vmHwmKb), vmRssKb: Number(vmRssKb) };
  });
  const passTotals = (state?.passTotals ?? {}) as Record<string, number>;
  writeFileSync(recordPath, `${JSON.stringify({
    record: meta.record,
    verdict, failures, invalid, repeat,
    phase: meta.phase, input: manifest.input, largeHtmlMib: manifest.largeHtmlMib, configuration: meta.configuration,
    arch: meta.arch, emulated: meta.emulated, image: meta.image, node: meta.node,
    memoryLimitMib: MEMORY_LIMIT_BYTES / MIB, memoryPeakBytes, memoryPeakMib: Number((memoryPeakBytes / MIB).toFixed(1)),
    memoryEvents: events, inspect, processes, wait: meta.wait, elapsedSeconds: meta.elapsedSeconds,
    terminal: terminal && {
      outcome: terminal.outcome, code: terminal.code, failedPhase: terminal.failedPhase, pass: terminal.pass,
      counts: terminal.counts, bytesLoaded: terminal.bytesLoaded, parentHeap, parser, held,
    },
    terminalLines: terminalLines.length,
    state: state && { status: state.status, pass: state.pass, seq: state.seq, tooLarge: state.tooLarge, passTotals },
    copies: { seeded: manifest.copies.length, mismatched: mismatches.length },
    expect: manifest.expect,
  }, null, 1)}\n`);
  process.stdout.write(`${JSON.stringify({ record: meta.record, verdict, repeat, memoryPeakMib: Number((memoryPeakBytes / MIB).toFixed(1)), failures, invalid })}\n`);
  return { verdict, repeat };
}

/** Decide a whole run from its stored records; false when one is missing or did not pass. */
function decide(recordsDir: string, names: string[]): boolean {
  const problems = gate(names, (name) => {
    const file = join(recordsDir, `${name}.json`);
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as Receipt;
    } catch {
      return null;
    }
  });
  process.stdout.write(`${JSON.stringify({ gate: problems.length === 0 ? 'pass' : 'fail', records: names.length, problems })}\n`);
  return problems.length === 0;
}

async function main(): Promise<void> {
  const [action, ...rest] = process.argv.slice(2);
  if (action === 'gate') {
    const [recordsDir, ...names] = rest;
    if (!recordsDir) throw new Error('usage: gate <records dir> <record name>…');
    if (!decide(recordsDir, names)) process.exitCode = 1;
    return;
  }
  if (!process.env.POSTGRES_URL) throw new Error('POSTGRES_URL is required');
  if (action === 'seed') {
    const [input, manifestPath, large] = rest;
    if (!INPUTS.includes(input as Input) || !manifestPath) throw new Error(`usage: seed <${INPUTS.join('|')}> <manifest.json> [largeHtmlMib]`);
    await seed(input as Input, manifestPath, large ? Number(large) : 10);
  } else if (action === 'record') {
    const [manifestPath, rawDir, recordPath] = rest;
    if (!manifestPath || !rawDir || !recordPath) throw new Error('usage: record <manifest.json> <raw dir> <record.json>');
    const { verdict, repeat } = await record(manifestPath, rawDir, recordPath);
    // 3: the one outcome the harness repeats with the smaller large pair. Every other non-pass is final.
    if (verdict !== 'pass') process.exitCode = repeat ? 3 : 1;
  } else {
    throw new Error('usage: seed.ts <seed|record|gate> …');
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
