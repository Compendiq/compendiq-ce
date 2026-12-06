/**
 * Parser process of the `body_text` backfill (#1965; a child process since
 * #2117, design B §4.1).
 *
 * Started by `body-text-backfill.ts` as its own Node process, with its heap
 * bound on its own command line, so the bound holds whatever V8 flags the
 * backend runs with. It has no database access and logs nothing: it receives
 * html/stored-text pairs in parts, classifies each with the pure predicate
 * below and answers with the outcomes. For an affected pair the answer holds
 * the SHA-256 digests of the exact html and stored text it classified and the
 * size of the corrected text, never the text: the job asks for a text with
 * `take` once it has decided to keep it. One request at a time; every DOM and
 * input is dropped as soon as its pair is answered.
 *
 * The predicate is exported for unit tests; production calls it only here.
 */
import { createHash } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import { Worker } from 'node:worker_threads';
import he from 'he';
import { VirtualConsole } from 'jsdom';
import { collapseBodyText, htmlTextContent } from './content-converter.js';

/** Third command-line argument of the parser process; without it this module stays inert. */
export const PARSER_PROCESS_MARKER = 'compendiq-body-text-backfill-parser';
export const PARSER_PROTOCOL = 2;
/** Most UTF-16 code units one `part` message carries, in either direction. */
export const PARSER_CHUNK_UNITS = 1_048_576;
/** How often the parser checks that its parent is still the process that started it. */
const PARENT_WATCHDOG_MS = 500;
/** Exit code of a parser that has no working parent watchdog (it could not be started, or it was lost). */
export const PARSER_WATCHDOG_EXIT_CODE = 3;

export type PairOutcome = 'current' | 'diverged' | 'affected';

export interface PairInput {
  /** Opaque key chosen by the job (`p:<pageId>`, `d:<pageId>`, `v:<uuid>`). */
  key: string;
  html: string;
  text: string;
}

export type Classification =
  | { outcome: 'current' | 'diverged' }
  | { outcome: 'affected'; corrected: string; htmlSha256: string; textSha256: string };

/** One pair of a completed request, as the job's parser client returns it. */
export type PairResult = ({ key: string } & Classification) | { key: string; outcome: 'unevaluable' };

/** One pair of a `result` message: the corrected text is announced by its size only. */
export type PairMetadata =
  | { key: string; outcome: 'current' | 'diverged' | 'unevaluable' }
  | {
    key: string; outcome: 'affected'; htmlSha256: string; textSha256: string;
    /** UTF-16 code units of the corrected text. */
    correctedUnits: number;
    /** UTF-8 bytes of the corrected text. */
    correctedBytes: number;
  };

export type ParserRequest =
  /** Parts of one request arrive in order: per pair its html, then its stored text. */
  | { type: 'part'; requestId: number; index: number; field: 'html' | 'text'; data: string }
  | { type: 'classify'; requestId: number; pairs: { key: string; htmlUnits: number; textUnits: number }[] }
  | { type: 'take'; requestId: number; key: string };

export type ParserResponse =
  /** `heapSizeLimitMb`: the process's effective V8 heap limit, checked by the job. */
  | { type: 'ready'; protocol: typeof PARSER_PROTOCOL; heapSizeLimitMb: number }
  | { type: 'result'; requestId: number; results: PairMetadata[] }
  | { type: 'part'; requestId: number; key: string; field: 'corrected'; index: number; data: string }
  | { type: 'end'; requestId: number; key: string };

/**
 * The frozen pre-#1940 derivation (`git show 1e908b20^:backend/src/core/
 * services/content-converter.ts`, `htmlToText`): the parser's text content
 * decoded a second time with `he.decode`, then whitespace-collapsed. Rows
 * written before #1735 hold exactly this value. Never "fix" it: it must stay
 * the old algorithm so the predicate recognises the old shape.
 */
export function preFix1e908b20(rawTextContent: string): string {
  return he.decode(rawTextContent).replace(/\s+/g, ' ').trim();
}

/** JSDOM diagnostics (CSS, script, resource errors) go nowhere. */
export function silentConsole(): VirtualConsole {
  return new VirtualConsole();
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Classify one complete pair whose html contains `&` (the job decides
 * `no_text`, `oversized` and `no_ampersand` before loading anything).
 * Order: `current` (stored equals the current derivation) → `diverged`
 * (the text content holds no `&`, or stored differs from the pre-fix
 * derivation) → `affected` (new value: the current derivation).
 */
export function classifyPair(html: string, stored: string, virtualConsole = silentConsole()): Classification {
  const raw = htmlTextContent(html, virtualConsole);
  const current = collapseBodyText(raw);
  if (stored === current) return { outcome: 'current' };
  if (!raw.includes('&') || stored !== preFix1e908b20(raw)) return { outcome: 'diverged' };
  return { outcome: 'affected', corrected: current, htmlSha256: sha256Hex(html), textSha256: sha256Hex(stored) };
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/**
 * Split a text into parts of at most `units` UTF-16 code units, never between
 * a high surrogate and the low surrogate that follows it (that part is one
 * unit shorter). The UTF-8 length of the text is therefore exactly the sum
 * over its parts, and joining the parts gives the text back unit for unit,
 * lone surrogates included.
 */
export function* textChunks(text: string, units = PARSER_CHUNK_UNITS): Generator<string> {
  if (!Number.isSafeInteger(units) || units < 2) throw new RangeError('a part holds at least two code units');
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + units, text.length);
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) end -= 1;
    yield text.slice(start, end);
    start = end;
  }
}

// ─── The process entry ───────────────────────────────────────────────────────

interface Incoming {
  requestId: number;
  /** Received parts; a consumed part is released at once. */
  parts: ({ field: 'html' | 'text'; data: string } | null)[];
}

interface Answered {
  requestId: number;
  /** Corrected texts of the answered request the job has not taken yet. */
  texts: Map<string, string>;
}

/** Malformed input from the job: answer with nothing; the exit fails the request. */
function violation(): never {
  process.exit(2);
}

function isUnits(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * A synchronous parse cannot see the IPC `disconnect` event, so a parser
 * whose backend was killed would run on as an orphan. One thread polls the
 * parent process id and ends the process when it changed. The thread gets
 * that id and nothing else: no request data ever reaches it.
 *
 * The parser does not work without it. `armed` is called once the thread
 * has acknowledged that its poll runs; a thread that cannot be created, or
 * that fails or ends at any time afterwards, ends the process with
 * `PARSER_WATCHDOG_EXIT_CODE` (before `ready` that fails the handshake,
 * later the request in work).
 */
function startParentWatchdog(armed: () => void): void {
  function lost(): never {
    process.exit(PARSER_WATCHDOG_EXIT_CODE);
  }
  let watchdog: Worker;
  try {
    watchdog = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       setInterval(() => {
         if (process.ppid !== workerData.ppid) process.kill(process.pid, 'SIGKILL');
       }, workerData.intervalMs);
       parentPort.postMessage('armed');`,
      { eval: true, execArgv: [], workerData: { ppid: process.ppid, intervalMs: PARENT_WATCHDOG_MS } },
    );
  } catch {
    lost();
  }
  watchdog.once('message', armed);
  watchdog.on('error', lost);
  watchdog.on('exit', lost);
  watchdog.unref();
}

function runParserProcess(): void {
  const send = (message: ParserResponse): Promise<void> => new Promise((resolve, reject) => {
    process.send!(message, (error: Error | null) => (error ? reject(error) : resolve()));
  });
  const virtualConsole = silentConsole();
  let incoming: Incoming | null = null;
  let answered: Answered | null = null;

  const receivePart = (request: Extract<ParserRequest, { type: 'part' }>): void => {
    if (!incoming || incoming.requestId !== request.requestId) {
      // A new request: whatever an earlier one left behind is dropped.
      incoming = { requestId: request.requestId, parts: [] };
      answered = null;
    }
    if (
      request.index !== incoming.parts.length || (request.field !== 'html' && request.field !== 'text')
      || typeof request.data !== 'string' || request.data.length < 1 || request.data.length > PARSER_CHUNK_UNITS
    ) violation();
    incoming.parts.push({ field: request.field, data: request.data });
  };

  const classify = async (request: Extract<ParserRequest, { type: 'classify' }>): Promise<void> => {
    const parts = incoming?.requestId === request.requestId ? incoming.parts : [];
    incoming = null;
    const texts = new Map<string, string>();
    answered = { requestId: request.requestId, texts };
    if (!Array.isArray(request.pairs)) violation();
    let cursor = 0;
    /** Join the next parts of `field` up to exactly `units` code units. */
    const join = (field: 'html' | 'text', units: number): string => {
      const pieces: string[] = [];
      for (let joined = 0; joined < units;) {
        const part = parts[cursor];
        if (!part || part.field !== field || joined + part.data.length > units) violation();
        pieces.push(part.data);
        joined += part.data.length;
        parts[cursor] = null;
        cursor += 1;
      }
      return pieces.length === 1 ? pieces[0]! : pieces.join('');
    };
    const results: PairMetadata[] = [];
    const keys = new Set<string>();
    for (const pair of request.pairs) {
      if (!pair || typeof pair.key !== 'string' || keys.has(pair.key) || !isUnits(pair.htmlUnits) || !isUnits(pair.textUnits)) {
        violation();
      }
      keys.add(pair.key);
      let html = join('html', pair.htmlUnits);
      let text = join('text', pair.textUnits);
      try {
        const classified = classifyPair(html, text, virtualConsole);
        if (classified.outcome === 'affected') {
          texts.set(pair.key, classified.corrected);
          results.push({
            key: pair.key, outcome: 'affected',
            htmlSha256: classified.htmlSha256, textSha256: classified.textSha256,
            correctedUnits: classified.corrected.length,
            correctedBytes: Buffer.byteLength(classified.corrected, 'utf8'),
          });
        } else {
          results.push({ key: pair.key, outcome: classified.outcome });
        }
      } catch {
        // A parse that throws is a row failure on a healthy parser (the
        // parser answered); nothing of the error leaves the process.
        results.push({ key: pair.key, outcome: 'unevaluable' });
      }
      // Drop the input as soon as its pair is answered, and let the event
      // loop turn once: a JSDOM window is only released after a macrotask.
      html = '';
      text = '';
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
    if (cursor !== parts.length) violation();
    await send({ type: 'result', requestId: request.requestId, results });
  };

  const take = async (request: Extract<ParserRequest, { type: 'take' }>): Promise<void> => {
    const text = answered?.requestId === request.requestId && typeof request.key === 'string'
      ? answered.texts.get(request.key) : undefined;
    if (text === undefined) violation();
    answered!.texts.delete(request.key);
    let index = 0;
    for (const data of textChunks(text)) {
      // One part in serialized form at a time: the next is cut after this one was written.
      await send({ type: 'part', requestId: request.requestId, key: request.key, field: 'corrected', index, data });
      index += 1;
    }
    await send({ type: 'end', requestId: request.requestId, key: request.key });
  };

  const handle = async (message: unknown): Promise<void> => {
    const request = message as Partial<ParserRequest> | null;
    if (!request || typeof request.requestId !== 'number') violation();
    if (request.type === 'part') receivePart(request as Extract<ParserRequest, { type: 'part' }>);
    else if (request.type === 'classify') await classify(request as Extract<ParserRequest, { type: 'classify' }>);
    else if (request.type === 'take') await take(request as Extract<ParserRequest, { type: 'take' }>);
    else violation();
  };

  // Messages are handled strictly one after the other. A failed send means
  // the job is gone or has stopped reading; nothing can be answered then.
  let queue: Promise<void> = Promise.resolve();
  process.on('message', (message: unknown) => {
    queue = queue.then(() => handle(message)).catch(() => { process.exit(2); });
  });
  process.on('disconnect', () => { process.exit(0); });
  // `ready` is announced by a parser whose watchdog runs, and by no other.
  startParentWatchdog(() => {
    process.send!({
      type: 'ready', protocol: PARSER_PROTOCOL, heapSizeLimitMb: getHeapStatistics().heap_size_limit / (1024 * 1024),
    } satisfies ParserResponse);
  });
}

if (process.argv[2] === PARSER_PROCESS_MARKER && typeof process.send === 'function') runParserProcess();
