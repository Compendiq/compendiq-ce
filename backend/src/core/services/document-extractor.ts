import mammoth from 'mammoth';
import { unzipSync, zipSync, strFromU8, type Unzipped, type Zippable } from 'fflate';
import { getDocumentProxy, extractText } from 'unpdf';
import { SUPPORTED_DOCUMENT_FORMATS, type DocumentFormat } from '@compendiq/contracts';
import { htmlToMarkdown } from './content-converter.js';

/**
 * Shared multi-format document text extraction (#1131 / #1132).
 *
 * Consumed by `routes/llm/extract-document.ts` today; the AI-Improve and
 * AI-Generate upload zones both reach it through that one route, so the
 * per-format rules live here rather than in the handler.
 *
 * Two rules govern everything below:
 *
 * 1. **The bytes decide the format, never the client.** `Content-Type` and the
 *    filename extension are both attacker-controlled. The extension is used
 *    only to state what the caller *claims* (and to separate `md` from `txt`,
 *    which are byte-identical); the sniffer decides what the file *is*, and a
 *    disagreement is rejected rather than resolved in the caller's favour.
 * 2. **Nothing unbounded gets decompressed.** `docx` and `odt` are zip
 *    containers, so the archive is measured against explicit caps and then
 *    inflated through fixed-size buffers before any library touches it.
 */

/** Preview excerpt length used by the route. */
export const PREVIEW_LENGTH = 500;

// ---------------------------------------------------------------------------
// Zip-bomb bounds (docx + odt)
// ---------------------------------------------------------------------------

/**
 * Caps applied to every zip container before a single byte is inflated.
 *
 * The uploaded archive is already capped at 20 MB by the route's multipart
 * limit; these bound what that 20 MB is allowed to *become*. A legitimate 20 MB
 * .docx is mostly already-compressed images (expansion around 1x) with small
 * XML parts, so it lands far inside every limit — the caps only bite on
 * archives engineered to expand.
 */
export const ZIP_LIMITS = {
  /** Entries in the archive. Office packages carry tens; 512 is generous. */
  maxEntries: 512,
  /** Uncompressed bytes for any single entry — same as the upload cap. */
  maxEntryBytes: 20 * 1024 * 1024,
  /** Uncompressed bytes across all entries — 2x the upload cap. */
  maxTotalBytes: 40 * 1024 * 1024,
  /**
   * Total-uncompressed divided by archive-size. XML compresses roughly 20-50x,
   * so 200x sits well above anything legitimate and well below a 1000x+ bomb.
   */
  maxExpansionRatio: 200,
  /**
   * The ratio check is skipped below this size. Small archives have a large
   * fixed-overhead ratio that says nothing about intent, and a 1 MB expansion
   * cannot exhaust anything.
   */
  ratioFloorBytes: 1024 * 1024,
} as const;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * `mediaType` maps to HTTP 415 (we refuse to treat these bytes as this format),
 * `unprocessable` to HTTP 422 (the format was right, the content was not
 * usable). The route does that mapping; this module stays transport-agnostic
 * so the extractor can be reused off a route.
 */
export type DocumentExtractionErrorKind = 'mediaType' | 'unprocessable';

export class DocumentExtractionError extends Error {
  readonly kind: DocumentExtractionErrorKind;

  constructor(kind: DocumentExtractionErrorKind, message: string) {
    super(message);
    this.name = 'DocumentExtractionError';
    this.kind = kind;
  }
}

// ---------------------------------------------------------------------------
// Format sniffing
// ---------------------------------------------------------------------------

/**
 * What the *bytes* look like. `text` is deliberately coarse: text-based
 * formats such as `.md`, `.txt` and `.yaml` are the same bytes, so only the
 * claimed extension can separate them.
 */
export type SniffedFormat = 'pdf' | 'docx' | 'odt' | 'rtf' | 'text';

/** `%PDF-` */
const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]);
/** `PK\x03\x04` — local file header of a non-empty zip. */
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
/** `{\rtf` */
const RTF_MAGIC = Buffer.from('{\\rtf', 'ascii');

/** The one entry whose presence makes a zip a Word document. */
const DOCX_MARKER_ENTRY = 'word/document.xml';
/** ODF stores its type in an uncompressed `mimetype` entry, by spec. */
const ODT_MIMETYPE_ENTRY = 'mimetype';
const ODT_MIMETYPE = 'application/vnd.oasis.opendocument.text';

const EXTENSION_TO_FORMAT: Record<string, DocumentFormat> = {
  pdf: 'pdf',
  docx: 'docx',
  md: 'md',
  markdown: 'md',
  txt: 'txt',
  text: 'txt',
  rtf: 'rtf',
  odt: 'odt',
  yml: 'yaml',
  yaml: 'yaml',
};

/**
 * The format the caller *claims*, taken from the filename extension. Returns
 * `null` for anything outside the supported formats — including a bare filename
 * with no extension, which we refuse rather than guess at.
 */
export function claimedFormatFromFilename(filename: string | undefined): DocumentFormat | null {
  if (!filename) return null;
  const match = /\.([A-Za-z0-9]+)$/.exec(filename.trim());
  if (!match?.[1]) return null;
  return EXTENSION_TO_FORMAT[match[1].toLowerCase()] ?? null;
}

/** Human-readable list for error messages, e.g. `PDF, DOCX, MD, TXT, RTF, ODT, YAML`. */
const SUPPORTED_FORMATS_LABEL = SUPPORTED_DOCUMENT_FORMATS
  .map((format) => format.toUpperCase())
  .join(', ');

function startsWith(buffer: Buffer, magic: Buffer): boolean {
  return buffer.length >= magic.length && buffer.subarray(0, magic.length).equals(magic);
}

/**
 * True when the buffer decodes as UTF-8 without loss and carries no NUL byte.
 *
 * The NUL check is the load-bearing half: it is what stops arbitrary binary
 * (an image, an ELF, a truncated archive) from being waved through as "text".
 */
function looksLikeUtf8Text(buffer: Buffer): boolean {
  if (buffer.includes(0x00)) return false;
  // Node substitutes U+FFFD for invalid sequences, so a faithful round-trip
  // back to the original byte length means the input really was UTF-8.
  return Buffer.byteLength(buffer.toString('utf8'), 'utf8') === buffer.length;
}

/**
 * Classifies a buffer by content alone. Returns `null` when the bytes match
 * none of the supported families.
 */
export function sniffDocumentFormat(buffer: Buffer): SniffedFormat | null {
  if (startsWith(buffer, PDF_MAGIC)) return 'pdf';

  if (startsWith(buffer, ZIP_MAGIC)) {
    // A zip alone is not a format. Look inside for the marker that names it.
    const entries = readZipManifest(buffer);
    if (entries === null) return null;
    if (entries.some((entry) => entry.name === DOCX_MARKER_ENTRY)) return 'docx';
    if (isOdtPackage(buffer, entries)) return 'odt';
    return null;
  }

  // RTF is checked before the generic text test: `{\rtf` is also valid UTF-8,
  // and the more specific answer is the right one.
  if (startsWith(buffer, RTF_MAGIC)) return 'rtf';

  if (buffer.length > 0 && looksLikeUtf8Text(buffer)) return 'text';

  return null;
}

/**
 * Resolves the format to extract with, rejecting any disagreement between what
 * the caller claimed and what the bytes are.
 *
 * text-based formats are interchangeable at the byte level: plain-text bytes
 * satisfy an `md`, `txt` or `yaml` claim, but a `.txt` claim over RTF or zip
 * bytes is still a
 * mismatch. Renaming a `.pdf` to `.docx` — the exact evasion the old PDF-only
 * route already guarded against — lands here as a 415.
 */
export function resolveDocumentFormat(buffer: Buffer, filename: string | undefined): DocumentFormat {
  const claimed = claimedFormatFromFilename(filename);
  if (claimed === null) {
    throw new DocumentExtractionError(
      'mediaType',
      `Unsupported file type. Supported formats: ${SUPPORTED_FORMATS_LABEL}`,
    );
  }

  const sniffed = sniffDocumentFormat(buffer);
  const mismatch = new DocumentExtractionError(
    'mediaType',
    `File is not a valid ${claimed.toUpperCase()}`,
  );

  if (sniffed === null) throw mismatch;

  if (sniffed === 'text') {
    if (claimed !== 'md' && claimed !== 'txt' && claimed !== 'yaml') throw mismatch;
    return claimed;
  }

  if (sniffed !== claimed) throw mismatch;
  return claimed;
}

// ---------------------------------------------------------------------------
// Zip handling
// ---------------------------------------------------------------------------

interface ZipEntry {
  name: string;
  /** Compressed size, from the archive's own directory. */
  size: number;
  /** Uncompressed size the archive *declares*. Attacker-controlled. */
  originalSize: number;
  compression: number;
}

/**
 * Lists the archive's entries without inflating any of them — fflate invokes
 * the filter for every entry and only decompresses the ones it approves, so
 * returning `false` throughout yields a manifest for free.
 *
 * Returns `null` when the bytes are not a readable zip.
 */
function readZipManifest(buffer: Buffer): ZipEntry[] | null {
  const entries: ZipEntry[] = [];
  try {
    unzipSync(new Uint8Array(buffer), {
      filter: (file) => {
        entries.push({
          name: file.name,
          size: file.size,
          originalSize: file.originalSize,
          compression: file.compression,
        });
        return false;
      },
    });
  } catch {
    return null;
  }
  return entries;
}

/** ODF packages declare their type in a `mimetype` entry (ODF 1.3 section 3.3). */
function isOdtPackage(buffer: Buffer, entries: ZipEntry[]): boolean {
  const entry = entries.find((candidate) => candidate.name === ODT_MIMETYPE_ENTRY);
  // The declared length is a cheap pre-filter: the real value is a fixed 39
  // bytes, so anything larger cannot be it and need not be inflated.
  if (!entry || entry.originalSize > 256) return false;
  const extracted = extractZipEntry(buffer, ODT_MIMETYPE_ENTRY);
  return extracted !== null && strFromU8(extracted).trim() === ODT_MIMETYPE;
}

/** Inflates exactly one entry, or `null` if it is absent or undecodable. */
function extractZipEntry(buffer: Buffer, name: string): Uint8Array | null {
  try {
    const out = unzipSync(new Uint8Array(buffer), { filter: (file) => file.name === name });
    return out[name] ?? null;
  } catch {
    return null;
  }
}

/**
 * Decompresses a zip container within {@link ZIP_LIMITS}, returning its entries.
 *
 * The manifest sizes checked first come from the archive itself, so a bomb can
 * understate them. What makes the bound real is fflate's behaviour on the second
 * pass: it sizes each output buffer from the declared length and never grows it,
 * so an entry that lies about its size comes back truncated to the lie rather
 * than ballooning. Peak memory is therefore capped by the declared totals we
 * just validated, whatever the archive actually contains.
 */
export function unzipWithinLimits(buffer: Buffer): Unzipped {
  const entries = readZipManifest(buffer);
  if (entries === null) {
    throw new DocumentExtractionError('unprocessable', 'File is not a readable archive');
  }

  if (entries.length > ZIP_LIMITS.maxEntries) {
    throw new DocumentExtractionError(
      'unprocessable',
      `Archive has too many entries (limit ${ZIP_LIMITS.maxEntries})`,
    );
  }

  let declaredTotal = 0;
  for (const entry of entries) {
    if (entry.originalSize > ZIP_LIMITS.maxEntryBytes) {
      throw new DocumentExtractionError(
        'unprocessable',
        'Archive contains an entry that exceeds the decompression limit',
      );
    }
    declaredTotal += entry.originalSize;
  }

  if (declaredTotal > ZIP_LIMITS.maxTotalBytes) {
    throw new DocumentExtractionError(
      'unprocessable',
      'Archive exceeds the total decompression limit',
    );
  }

  if (
    declaredTotal > ZIP_LIMITS.ratioFloorBytes &&
    declaredTotal / buffer.length > ZIP_LIMITS.maxExpansionRatio
  ) {
    throw new DocumentExtractionError(
      'unprocessable',
      'Archive compression ratio exceeds the allowed limit',
    );
  }

  try {
    return unzipSync(new Uint8Array(buffer));
  } catch {
    throw new DocumentExtractionError('unprocessable', 'Archive could not be decompressed');
  }
}

/**
 * Repacks already-decompressed entries into a stored (level 0) archive.
 *
 * This is what keeps {@link ZIP_LIMITS} meaningful for docx: mammoth runs its
 * own unbounded pako inflater, which our caps cannot reach. Handing it a stored
 * archive built from bytes we already decompressed leaves it nothing to inflate,
 * so an entry that understated its size reaches mammoth truncated (and fails to
 * parse) instead of expanding to gigabytes inside a library we do not control.
 * Level 0 also makes the repack a copy rather than a second compression pass.
 */
function repackStored(entries: Unzipped): Buffer {
  const files: Zippable = {};
  for (const [name, content] of Object.entries(entries)) {
    // Directory markers carry no content and confuse a rebuilt package.
    if (name.endsWith('/')) continue;
    files[name] = content;
  }
  return Buffer.from(zipSync(files, { level: 0 }));
}

// ---------------------------------------------------------------------------
// Per-format extraction
// ---------------------------------------------------------------------------

export interface ExtractedDocument {
  /** The sniffed format — authoritative, not the caller's claim. */
  format: DocumentFormat;
  /** Extracted text: Markdown for docx/md, plain text otherwise. */
  text: string;
  /** PDF only; `undefined` for formats that have no notion of a page. */
  totalPages?: number;
}

async function extractPdf(buffer: Buffer): Promise<ExtractedDocument> {
  try {
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const result = await extractText(pdf, { mergePages: true });
    return { format: 'pdf', text: result.text as string, totalPages: result.totalPages };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (
      message.includes('password') ||
      message.includes('encrypted') ||
      message.includes('PasswordException')
    ) {
      throw new DocumentExtractionError(
        'unprocessable',
        'Password-protected PDFs are not supported',
      );
    }
    throw new DocumentExtractionError('unprocessable', 'Failed to extract text from PDF');
  }
}

async function extractDocx(buffer: Buffer): Promise<ExtractedDocument> {
  const bounded = repackStored(unzipWithinLimits(buffer));
  try {
    const result = await mammoth.convertToHtml(
      { buffer: bounded },
      {
        // Drop images instead of inlining them: this converter never reads the
        // image bytes, which keeps a picture-heavy .docx from base64-inflating
        // into the response. Only text is wanted here anyway.
        convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
      },
    );
    // Markdown, not raw text, so headings/lists/tables survive into the prompt
    // — the same LLM-facing representation the rest of the pipeline uses
    // (ADR-003).
    return { format: 'docx', text: htmlToMarkdown(result.value) };
  } catch {
    throw new DocumentExtractionError('unprocessable', 'Failed to extract text from DOCX');
  }
}

/** What each predefined XML entity stands for. */
const XML_PREDEFINED_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
};

/** XML 1.0 `Char`: the code points a character reference may name. */
function isXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

/**
 * ODF entities are the XML five plus numeric references, decoded in one pass so
 * a decoded `&` never starts another reference (`&#38;lt;` is the text `&lt;`).
 * A reference to a code point XML does not allow — NUL, a surrogate, anything
 * past U+10FFFF — becomes U+FFFD instead of failing the extraction.
 */
function decodeXmlEntities(input: string): string {
  return input.replace(
    /&(?:#x([0-9A-Fa-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/g,
    (reference: string, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
      if (name !== undefined) return XML_PREDEFINED_ENTITIES[name] ?? reference;
      const code = hex !== undefined ? parseInt(hex, 16) : Number(decimal);
      return isXmlChar(code) ? String.fromCodePoint(code) : '\uFFFD';
    },
  );
}

/**
 * One piece of an XML document as {@link xmlTokens} reads it. `at` is the
 * offset of the token's first character in the input.
 */
type XmlToken =
  /** Character data, still entity-encoded. */
  | { type: 'text'; at: number; raw: string }
  /** The content of a CDATA section: literal text. */
  | { type: 'cdata'; at: number; text: string }
  /** `end` is the offset after the tag's own `>`. */
  | { type: 'start'; at: number; end: number; name: string; attrs: string; selfClosing: boolean }
  | { type: 'end'; at: number; name: string };

/**
 * The index of the `>` that closes the tag opened at `lt`, of a `<` showing it
 * was no tag, or -1 when the input ends inside the tag before any quoted `>`.
 * A `>` inside a quoted value does not close a tag. XML allows `<` nowhere
 * inside one, so meeting `<` or the end of input means the tag is malformed: it
 * then closes at its first `>`, quoted or not (what a plain `[^>]*` scan does),
 * wherever the quotes stand and whether or not one is still open. With no `>`
 * at all, a `<` was stray text and the end of input ends the walk.
 */
function tagEnd(xml: string, lt: number): number {
  let quote = '';
  let firstGt = -1;
  for (let i = lt + 1; i < xml.length; i += 1) {
    const char = xml.charAt(i);
    if (char === '<') return firstGt === -1 ? i : firstGt;
    if (char === '>') {
      if (quote === '') return i;
      if (firstGt === -1) firstGt = i;
    } else if (quote === '') {
      if (char === '"' || char === "'") quote = char;
    } else if (char === quote) {
      quote = '';
    }
  }
  return firstGt;
}

/**
 * The index of the `>` that ends the declaration opened at `lt` (`<!` that is
 * no comment or CDATA section), or -1 when the input ends inside it. Nothing
 * between the two is ever read: a quoted literal (an entity's replacement
 * text, an attribute default) is passed over whole, and so is a bracketed part
 * (a DOCTYPE's internal subset) up to its `]`, with the comments and
 * processing instructions inside it. A `<` does not end a declaration. A
 * search that fails returns -1, which ends the walk, so the pass stays linear.
 */
function declarationEnd(xml: string, lt: number): number {
  let bracketed = false;
  for (let i = lt + 2; i < xml.length; i += 1) {
    const char = xml.charAt(i);
    if (char === '"' || char === "'") {
      const close = xml.indexOf(char, i + 1);
      if (close === -1) return -1;
      i = close;
    } else if (!bracketed) {
      if (char === '>') return i;
      if (char === '[') bracketed = true;
    } else if (char === ']') {
      bracketed = false;
    } else if (char === '<' && (xml.startsWith('<!--', i) || xml.startsWith('<?', i))) {
      const comment = xml.charAt(i + 1) === '!';
      const close = xml.indexOf(comment ? '-->' : '?>', i + (comment ? 4 : 2));
      if (close === -1) return -1;
      i = close + (comment ? 2 : 1);
    }
  }
  return -1;
}

/**
 * A tag name ends at `/` or at what `\s` matches, except U+1680 and U+FEFF:
 * XML allows those two inside a name. One negated character class, no
 * alternation.
 */
const XML_TAG_NAME = /^[^\t\n\v\f\r \u00a0\u2000-\u200a\u2028\u2029\u202f\u205f\u3000/]*/;

/**
 * Splits XML into character data and tags in one forward pass, with no regex
 * spanning a tag, so time stays linear and nothing can overflow whatever the
 * input's shape. Comments and processing instructions are skipped. A
 * declaration (`<!DOCTYPE …>`, `<!ENTITY …>`) is passed over to its own `>`
 * ({@link declarationEnd}) and reads as nothing: what it quotes is never read
 * as markup or text, nothing it declares is ever expanded (only
 * {@link decodeXmlEntities}' fixed set is decoded) and no DTD is ever loaded.
 * Input that ends inside a tag, declaration, comment, processing instruction
 * or CDATA section ends the walk (unless {@link tagEnd} can still close a tag
 * at a quoted `>`), so a truncated document yields what precedes the cut. An
 * end token carries its name, read like a start tag's; U+1680 and U+FEFF are
 * name characters.
 */
function* xmlTokens(xml: string): Generator<XmlToken> {
  let pos = 0;
  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    const textEnd = lt === -1 ? xml.length : lt;
    if (textEnd > pos) yield { type: 'text', at: pos, raw: xml.slice(pos, textEnd) };
    if (lt === -1) return;

    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end === -1) return;
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end === -1) return;
      pos = end + 2;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end === -1) return;
      yield { type: 'cdata', at: lt, text: xml.slice(lt + 9, end) };
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      // `<!DOCTYPE …>` and every other declaration: never interpreted, and
      // nothing up to its closing `>` is read as markup or as text.
      const end = declarationEnd(xml, lt);
      if (end === -1) return;
      pos = end + 1;
      continue;
    }

    const end = tagEnd(xml, lt);
    if (end === -1) return;
    if (xml.charAt(end) === '<') {
      // A `<` that opens no tag is text.
      yield { type: 'text', at: lt, raw: xml.slice(lt, end) };
      pos = end;
      continue;
    }
    pos = end + 1;
    const tag = xml.slice(lt + 1, end);
    const closing = tag.startsWith('/');
    const name = XML_TAG_NAME.exec(closing ? tag.slice(1) : tag)?.[0] ?? '';
    if (name === '') continue;
    yield closing
      ? { type: 'end', at: lt, name }
      : { type: 'start', at: lt, end: pos, name, attrs: tag.slice(name.length), selfClosing: tag.endsWith('/') };
  }
}

/** The OpenDocument namespaces the walk reads, by the namespace name. */
type OdfNamespace = 'office' | 'text';

/** Namespace URI → the namespace the walk reads. A Map: the key is upload text (see RTF_DESTINATIONS). */
const ODF_NAMESPACES: ReadonlyMap<string, OdfNamespace> = new Map([
  ['urn:oasis:names:tc:opendocument:xmlns:office:1.0', 'office'],
  ['urn:oasis:names:tc:opendocument:xmlns:text:1.0', 'text'],
]);

/**
 * Most namespace binding changes (a prefix, or the default namespace, starting
 * or ceasing to mean `office` or `text`) in force at once. Writers produce none
 * beyond their root's declarations; the bound keeps the scope bookkeeping, and
 * so the walk's memory, small however a hostile document declares.
 */
const ODF_MAX_NAMESPACE_CHANGES = 1024;

/**
 * What separates names inside a tag: what `\s` matches, as the tag-name and
 * attribute patterns always used, except U+1680 and U+FEFF, which XML allows
 * inside a name.
 */
function isXmlSpace(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  if (code < 0xa0) return false;
  return (
    code === 0xa0 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 ||
    code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000
  );
}

/**
 * Calls `visit(nameStart, nameEnd, valueStart, valueEnd)` for each
 * `S name S? = S? quoted-value` in a start tag's attribute text, in order,
 * until it returns true. One forward pass; nothing is allocated here. Where
 * the shape does not match, scanning resumes at the character where it failed
 * and waits for the next whitespace; an opening quote with no closing quote is
 * skipped as one character (one failed search per quote character at most).
 */
function scanXmlAttributes(
  attrs: string,
  visit: (nameStart: number, nameEnd: number, valueStart: number, valueEnd: number) => boolean,
): void {
  const length = attrs.length;
  let i = 0;
  while (i < length) {
    if (!isXmlSpace(attrs.charCodeAt(i))) {
      i += 1;
      continue;
    }
    while (i < length && isXmlSpace(attrs.charCodeAt(i))) i += 1;
    const nameStart = i;
    while (i < length) {
      const code = attrs.charCodeAt(i);
      if (code === 0x3d || isXmlSpace(code)) break;
      i += 1;
    }
    const nameEnd = i;
    if (nameEnd === nameStart) continue;
    let at = i;
    while (at < length && isXmlSpace(attrs.charCodeAt(at))) at += 1;
    if (attrs.charCodeAt(at) !== 0x3d) continue;
    at += 1;
    while (at < length && isXmlSpace(attrs.charCodeAt(at))) at += 1;
    const quote = attrs.charCodeAt(at);
    if (quote !== 0x22 && quote !== 0x27) {
      i = at;
      continue;
    }
    const close = attrs.indexOf(quote === 0x22 ? '"' : "'", at + 1);
    if (close === -1) {
      i = at + 1;
      continue;
    }
    if (visit(nameStart, nameEnd, at + 1, close)) return;
    i = close + 1;
  }
}

/**
 * Open paragraphs, and separately open list items, that the walk tracks at
 * once. Real documents nest a few (a footnote's paragraph inside a paragraph is
 * two); deeper ones are read as part of the innermost tracked one, which bounds
 * the walk's memory however a hostile document nests.
 */
const ODF_MAX_NESTING = 64;

/** A `text:p` / `text:h` that is open while {@link odfContentToText} walks. */
interface OdfBlock {
  /** Element depth of the block; the end tag at this depth closes it. */
  depth: number;
  /** `#`… for a heading, `- ` for a list item's paragraph: before its first line only. */
  prefix: string;
  /** Text gathered since the block's last line. */
  text: string;
  /** The block has written a line of its own. */
  wroteLine: boolean;
  /** A block nested inside has split this one. */
  split: boolean;
}

/**
 * Reads ODF text content out of `content.xml` as Markdown-ish lines.
 *
 * A walk over the element structure, not a regex per element: a paragraph
 * nested in another (a footnote or endnote body, a frame's text box) would
 * otherwise end the outer paragraph at the nested `</text:p>` and lose the rest
 * of it (#1734). Element depth decides what closes what, so one pass handles
 * any nesting:
 *
 * - Each `text:p` / `text:h` is a block: its character data, with `text:tab`,
 *   `text:line-break` and `text:s` expanded, trimmed into a line. Headings get
 *   `#` per outline level and paragraphs whose parent is a `text:list-item` get
 *   `- `; an empty block is an empty line.
 * - A block opening inside another splits it in document order: the outer text
 *   so far becomes a line, the nested block's lines follow, and the outer text
 *   after it starts a new line. The outer's marker goes on its first line only.
 * - Comments, forms, binary data and the rendered footnote mark
 *   (`text:note-citation`) are dropped with their content. Character data
 *   outside every block (declarations, metadata) is not text. So is the
 *   `text:tracked-changes` subtree: text deleted under change tracking lives
 *   only there (inside `text:deletion`), while inserted text stays inline in
 *   the body between empty `text:change-*` markers and is kept. Recording
 *   switched off (`text:track-changes="false"`) leaves the regions in place,
 *   so one rule covers both.
 *
 * Names are resolved to namespaces, not matched by prefix: each element read
 * here is the one its `xmlns` declarations in scope say it is, so a document
 * that binds `office` and `text` to other prefixes, or uses a default
 * namespace, reads like the conventional one, and `text:tracked-changes` under
 * any prefix drops its deleted text.
 *
 * - Declarations (`xmlns`, `xmlns:P`) apply to the element that carries them,
 *   wherever they stand in its tag, and to what it holds, and end with it. The
 *   URI is compared exactly (character and predefined-entity references
 *   decoded once). `text:c` and `text:outline-level` must be prefixed
 *   attributes of the text namespace: an unprefixed one is in no namespace.
 * - `text:` and `office:` that nothing declares read as the ODF namespaces; a
 *   declaration in scope always wins, `xmlns:text=""` included. Any other
 *   prefix is unbound until declared. A namespace given only by a DTD
 *   attribute default is not seen: no DTD is read, and nothing a declaration
 *   holds is.
 * - At most {@link ODF_MAX_NAMESPACE_CHANGES} binding changes may be in force
 *   at once, those standing at the body start tag included; one more is a 422.
 * - The text is the first `office:body` element that is not self-closing and
 *   not inside a dropped subtree, from its start tag to the end tag that pairs
 *   with it by name; a `</office:body>` written in a comment, CDATA section or
 *   processing instruction ends nothing, and nothing after the end tag is read
 *   or charged. A body that never ends, or none, reads the whole document. The
 *   body starts after its start tag's own `>`: a quoted `>` in an attribute
 *   value does not end the tag (an earlier version cut at the first `>`).
 * - The expansion budget charges what it always did: for a closed body its
 *   bytes plus the spaces expanded in it, otherwise the whole document plus
 *   every expanded space.
 */
function odfContentToText(xml: string): string {
  const limit = ZIP_LIMITS.maxEntryBytes;
  const wholeBytes = Buffer.byteLength(xml, 'utf8');
  /** Prefix ('' is the default namespace) → the ODF namespace it means; absent means neither. */
  const bindings = new Map<string, OdfNamespace>([['office', 'office'], ['text', 'text']]);
  /** What each binding change replaced, to put back at the end tag of the element that made it. */
  const changes: Array<{ depth: number; prefix: string; previous: OdfNamespace | undefined }> = [];
  /** Changes in force at the body start tag: never undone, still counted. */
  let inherited = 0;
  /** Name, as written, of the body start tag; its own end tag carries the same name. */
  let bodyName: string | undefined;
  /** Offset after that start tag. */
  let bodyStart = 0;
  /** Start tags of that name opened since, not yet closed by an end tag of that name. */
  let sameNameOpen = 0;
  /** The body's own end tag was met. */
  let closed = false;
  /** Lines gathered before the body start tag. */
  let linesBeforeBody = 0;
  /** Spaces expanded before the body start tag, and from it on. */
  let expandedBefore = 0;
  let expandedBody = 0;
  /** A run before the body start tag did not fit the whole document's budget. */
  let overBudget = false;
  const lines: string[] = [];
  const blocks: OdfBlock[] = [];
  const listItemDepths: number[] = [];
  let depth = 0;
  /** Depth of the element being dropped with its content; 0 when none. */
  let skipDepth = 0;

  const refuseExpansion = (): never => {
    throw new DocumentExtractionError('unprocessable', 'ODT repeated spaces exceed the document limit');
  };
  const writeLine = (block: OdfBlock): void => {
    const text = block.text.trim();
    block.text = '';
    if (!text) return;
    lines.push(block.wroteLine ? text : block.prefix + text);
    block.wroteLine = true;
  };
  const closeBlock = (): void => {
    const block = blocks.pop();
    if (block === undefined) return;
    writeLine(block);
    if (!block.wroteLine && !block.split) lines.push('');
  };
  const append = (text: string): void => {
    const block = blocks.at(-1);
    if (block) block.text += text;
  };
  /** Puts back what the declarations of the element at `elementDepth` replaced. */
  const restoreBindings = (elementDepth: number): void => {
    while (changes.length > 0 && changes[changes.length - 1]?.depth === elementDepth) {
      const change = changes.pop();
      if (change === undefined) break;
      if (change.previous === undefined) bindings.delete(change.prefix);
      else bindings.set(change.prefix, change.previous);
    }
  };
  /** Applies the `xmlns` declarations of a start tag, in order, to the element at `elementDepth`. */
  const declare = (attrs: string, elementDepth: number): void => {
    if (!attrs.includes('xmlns')) return;
    scanXmlAttributes(attrs, (nameStart, nameEnd, valueStart, valueEnd) => {
      if (!attrs.startsWith('xmlns', nameStart)) return false;
      let prefix = '';
      if (nameEnd - nameStart > 5) {
        if (attrs.charCodeAt(nameStart + 5) !== 0x3a) return false;
        prefix = attrs.slice(nameStart + 6, nameEnd);
        if (prefix === '' || prefix.includes(':') || prefix === 'xml' || prefix === 'xmlns') return false;
      }
      const value = attrs.slice(valueStart, valueEnd);
      const bound = ODF_NAMESPACES.get(value.includes('&') ? decodeXmlEntities(value) : value);
      const previous = bindings.get(prefix);
      if (bound === previous) return false;
      if (inherited + changes.length >= ODF_MAX_NAMESPACE_CHANGES) {
        throw new DocumentExtractionError('unprocessable', 'ODT namespace declarations exceed the document limit');
      }
      changes.push({ depth: elementDepth, prefix, previous });
      if (bound === undefined) bindings.delete(prefix);
      else bindings.set(prefix, bound);
      return false;
    });
  };
  /** `office:x` / `text:x` for an element in one of those namespaces, else ''. */
  const odfName = (qname: string): string => {
    const colon = qname.indexOf(':');
    if (colon === -1) {
      const namespace = bindings.get('');
      return namespace === undefined ? '' : `${namespace}:${qname}`;
    }
    if (colon === 0 || colon === qname.length - 1 || qname.indexOf(':', colon + 1) !== -1) return '';
    const namespace = bindings.get(qname.slice(0, colon));
    if (namespace === undefined) return '';
    return qname.startsWith(namespace) && colon === namespace.length ? qname : `${namespace}:${qname.slice(colon + 1)}`;
  };
  /** The digits of the first prefixed `text`-namespace attribute `local` whose value is all digits. */
  const textAttribute = (attrs: string, local: string): string | undefined => {
    if (!attrs.includes(`:${local}`)) return undefined;
    let found: string | undefined;
    scanXmlAttributes(attrs, (nameStart, nameEnd, valueStart, valueEnd) => {
      const colon = nameEnd - local.length - 1;
      if (colon <= nameStart || attrs.charCodeAt(colon) !== 0x3a || !attrs.startsWith(local, colon + 1)) return false;
      const prefix = attrs.slice(nameStart, colon);
      if (prefix.includes(':') || bindings.get(prefix) !== 'text') return false;
      const value = attrs.slice(valueStart, valueEnd);
      if (!/^\d+$/.test(value)) return false;
      found = value;
      return true;
    });
    return found;
  };

  for (const token of xmlTokens(xml)) {
    if (bodyName !== undefined) {
      // The body's own end tag, found by name and pairing, wherever the walk is
      // (also inside a dropped subtree). No string is searched for.
      if (token.type === 'end' && token.name === bodyName) {
        if (sameNameOpen === 0) {
          // Nothing from here on is read; the budget is the body's bytes plus
          // what it expanded.
          if (Buffer.byteLength(xml.slice(bodyStart, token.at), 'utf8') + expandedBody > limit) refuseExpansion();
          closed = true;
          break;
        }
        sameNameOpen -= 1;
      } else if (token.type === 'start' && !token.selfClosing && token.name === bodyName) {
        sameNameOpen += 1;
      }
    }
    if (token.type === 'end') {
      if (depth === 0) continue;
      restoreBindings(depth);
      if (skipDepth === depth) {
        skipDepth = 0;
      } else if (skipDepth === 0) {
        if (blocks.at(-1)?.depth === depth) closeBlock();
        if (listItemDepths.at(-1) === depth) listItemDepths.pop();
      }
      depth -= 1;
      continue;
    }
    if (skipDepth !== 0) {
      if (token.type === 'start' && !token.selfClosing) depth += 1;
      continue;
    }
    if (token.type === 'text') {
      if (blocks.length > 0) append(decodeXmlEntities(token.raw));
      continue;
    }
    if (token.type === 'cdata') {
      append(token.text);
      continue;
    }

    const { attrs, selfClosing } = token;
    declare(attrs, depth + 1);
    const name = odfName(token.name);
    switch (name) {
      case 'office:body': {
        if (bodyName !== undefined || selfClosing) break;
        // The body starts here. Whether it ends is known only at its end tag,
        // so what was gathered so far is kept aside, and the body is read from
        // depth 0 with the namespaces in scope here and no block left open.
        while (blocks.length > 0) closeBlock();
        listItemDepths.length = 0;
        linesBeforeBody = lines.length;
        inherited = changes.length;
        changes.length = 0;
        depth = 0;
        bodyName = token.name;
        bodyStart = token.end;
        continue;
      }
      // Not document text: comments, form controls, embedded binaries, the
      // rendered footnote mark (the note body itself is kept) and the
      // change-tracking regions (deleted text lives only there).
      case 'office:annotation':
      case 'text:tracked-changes':
      case 'office:forms':
      case 'office:binary-data':
      case 'text:note-citation':
        if (!selfClosing) skipDepth = depth + 1;
        break;
      case 'text:p':
      case 'text:h': {
        if (blocks.length >= ODF_MAX_NESTING) break;
        const outer = blocks.at(-1);
        if (outer) {
          writeLine(outer);
          outer.split = true;
        }
        let prefix = '';
        if (name === 'text:h') {
          const level = Number(textAttribute(attrs, 'outline-level') ?? '1');
          prefix = `${'#'.repeat(Math.min(Math.max(level, 1), 6))} `;
        } else if (listItemDepths.at(-1) === depth) {
          prefix = '- ';
        }
        blocks.push({ depth: depth + 1, prefix, text: '', wroteLine: false, split: false });
        if (selfClosing) closeBlock();
        break;
      }
      case 'text:list-item':
        if (!selfClosing && listItemDepths.length < ODF_MAX_NESTING) listItemDepths.push(depth + 1);
        break;
      case 'text:tab':
        append('\t');
        break;
      case 'text:line-break':
        append('\n');
        break;
      case 'text:s': {
        const raw = textAttribute(attrs, 'c');
        const count = raw === undefined ? 1 : Number(raw);
        const fits = Number.isSafeInteger(count);
        if (bodyName === undefined) {
          // Whether the whole document or only the body is charged is known
          // at the end: a run that fits no whole-document budget is neither
          // expanded nor charged now.
          if (!fits || count > limit - wholeBytes - expandedBefore) {
            overBudget = true;
            break;
          }
          expandedBefore += count;
        } else {
          // The characters read since the body start are a lower bound of the
          // bytes either charge will include.
          if (!fits || count > limit - expandedBody - (token.at - bodyStart)) refuseExpansion();
          expandedBody += count;
        }
        append(' '.repeat(count));
        break;
      }
    }
    if (selfClosing) restoreBindings(depth + 1);
    else depth += 1;
  }
  if (!closed && (overBudget || wholeBytes + expandedBefore + expandedBody > limit)) refuseExpansion();
  while (blocks.length > 0) closeBlock();

  return (closed ? lines.slice(linesBeforeBody) : lines).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function extractOdt(buffer: Buffer): ExtractedDocument {
  // No repack needed: nothing but our own reader ever sees these bytes.
  const content = unzipWithinLimits(buffer)['content.xml'];
  if (content === undefined) {
    throw new DocumentExtractionError('unprocessable', 'ODT file has no content.xml');
  }
  return { format: 'odt', text: odfContentToText(strFromU8(content)) };
}

/**
 * RTF destination groups whose payload is markup, not body text. Each is
 * dropped whole, with everything nested inside it, whether it opens as a plain
 * group (`{\name`) or an ignorable one (`{\*\name`). `sp` is a shape property
 * pair (`{\sp{\sn shapeType}{\sv 202}}`), which a kept `shpinst` nests beside
 * its text box. Names come from the upload, so this and the tables below are a
 * Set or Map rather than object literals: `\constructor` must not find
 * `Object.prototype`.
 */
const RTF_DESTINATIONS: ReadonlySet<string> = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object',
  'header', 'headerl', 'headerr', 'headerf', 'footer', 'footerl', 'footerr', 'footerf', 'footnote',
  'xmlnstbl', 'listtable', 'listoverridetable', 'rsidtbl', 'generator', 'datastore', 'themedata',
  'colorschememapping', 'latentstyles', 'sp',
]);

/**
 * The ignorable destinations (`{\*\name`) whose text is kept (#1967): a shape
 * instance and its text box, so text-box text survives. Every other `{\*\name`
 * group (bookmarks, `\fldinst` field codes, `\expandedcolortbl`, `\panose`,
 * `\listtext`, unknown names) is dropped whole, as the RTF spec tells a reader
 * to drop a destination it does not know.
 */
const RTF_KEPT_IGNORABLE_DESTINATIONS: ReadonlySet<string> = new Set(['shpinst', 'shptxt']);

/** RTF's `\ansi` code page, read when `\ansicpgN` is absent or not listed below. */
const RTF_DEFAULT_ENCODING = 'windows-1252';

/**
 * `\ansicpgN` values `TextDecoder` can read: the Windows, DOS-Cyrillic and Mac
 * pages of the RTF 1.9.1 code-page table, plus Windows' UTF-8 code page. Pages
 * without a WHATWG label (437, 850, …) read as {@link RTF_DEFAULT_ENCODING}.
 * 949 reads through {@link createCp949Decoder}.
 */
const RTF_CODE_PAGES: ReadonlyMap<number, string> = new Map([
  [866, 'ibm866'],
  [874, 'windows-874'],
  [932, 'shift_jis'],
  [936, 'gbk'],
  [949, 'euc-kr'],
  [950, 'big5'],
  [1250, 'windows-1250'],
  [1251, 'windows-1251'],
  [1252, 'windows-1252'],
  [1253, 'windows-1253'],
  [1254, 'windows-1254'],
  [1255, 'windows-1255'],
  [1256, 'windows-1256'],
  [1257, 'windows-1257'],
  [1258, 'windows-1258'],
  [10000, 'macintosh'],
  [10007, 'x-mac-cyrillic'],
  [65001, 'utf-8'],
]);

interface RtfByteDecoder {
  decode(bytes: Uint8Array): string;
}

/** Byte-for-codepoint reading, for a runtime with no legacy decoders at all. */
const RTF_LATIN1_DECODER: RtfByteDecoder = {
  decode: (bytes) => Buffer.from(bytes).toString('latin1'),
};

/**
 * Windows code page 949 (Korean). Node's `euc-kr` decoder is strict EUC-KR
 * (KS X 1001): it misreads the 8,822 Hangul syllables cp949 adds, its UHC
 * extension, and by taking their trail byte as a new lead it garbles the
 * characters after them too. Those syllables are exactly the ones KS X 1001
 * lacks, in code point order, so their table is derived from the strict
 * decoder itself; the euro and registered signs are the two later Windows
 * additions it also lacks. Rows C9 and FE (C9A1-C9FE, FEA1-FEFE) are the
 * user-defined area, which Windows cp949 and this decoder map to the private
 * use area U+E000-U+E0BB. Unmapped pairs follow the WHATWG EUC-KR decoder:
 * U+FFFD, and an ASCII trail byte is read again.
 */
function createCp949Decoder(eucKr: TextDecoder): RtfByteDecoder {
  // The UTF-16 unit for `lead << 8 | trail`, or 0 where cp949 maps nothing.
  const table = new Uint16Array(0x10000);
  const ksHangul = new Set<number>();
  const pair = new Uint8Array(2);
  for (let lead = 0xa1; lead <= 0xfe; lead += 1) {
    for (let trail = 0xa1; trail <= 0xfe; trail += 1) {
      pair[0] = lead;
      pair[1] = trail;
      const char = eucKr.decode(pair);
      const unit = char.charCodeAt(0);
      if (char.length !== 1 || unit === 0xfffd) continue;
      table[(lead << 8) | trail] = unit;
      if (unit >= 0xac00 && unit <= 0xd7a3) ksHangul.add(unit);
    }
  }
  table[0xa2e6] = 0x20ac;
  table[0xa2e7] = 0x00ae;
  // UHC slots: leads 0x81-0xC6 with trails 0x41-0x5A, 0x61-0x7A and 0x81-0xFE,
  // stopping at 0xA0 from lead 0xA1 on, where KS X 1001 rows begin.
  let syllable = 0xac00;
  for (let lead = 0x81; lead <= 0xc6; lead += 1) {
    const lastTrail = lead <= 0xa0 ? 0xfe : 0xa0;
    for (let trail = 0x41; trail <= lastTrail; trail += 1) {
      if ((trail > 0x5a && trail < 0x61) || (trail > 0x7a && trail < 0x81)) continue;
      while (ksHangul.has(syllable)) syllable += 1;
      if (syllable > 0xd7a3) break;
      table[(lead << 8) | trail] = syllable;
      syllable += 1;
    }
  }

  return {
    decode(bytes) {
      const units = new Uint16Array(bytes.length);
      let length = 0;
      for (let i = 0; i < bytes.length; i += 1) {
        const byte = bytes[i] ?? 0;
        if (byte < 0x80) {
          units[length] = byte;
          length += 1;
          continue;
        }
        const trail = bytes[i + 1];
        const mapped = trail === undefined ? 0 : table[(byte << 8) | trail] ?? 0;
        units[length] = mapped || 0xfffd;
        length += 1;
        // A mapped pair, or a lead byte with a non-ASCII trail, uses up the trail.
        if (mapped !== 0 || (byte >= 0x81 && byte <= 0xfe && trail !== undefined && trail >= 0x80)) i += 1;
      }
      // `fromCharCode` takes code units as arguments, so convert in slices.
      const parts: string[] = [];
      for (let start = 0; start < length; start += 4096) {
        parts.push(String.fromCharCode(...units.subarray(start, Math.min(start + 4096, length))));
      }
      return parts.join('');
    },
  };
}

/**
 * A decoder for one code page. A Node built without full ICU lacks the legacy
 * encodings, so this falls back to windows-1252 and then to Latin-1 rather
 * than failing the upload. A decoded run is a fragment of the document, so a
 * leading byte-order mark in it is content.
 */
function createRtfDecoder(encoding: string): RtfByteDecoder {
  try {
    const decoder = new TextDecoder(encoding, { ignoreBOM: true });
    return encoding === 'euc-kr' ? createCp949Decoder(decoder) : decoder;
  } catch {
    return encoding === RTF_DEFAULT_ENCODING ? RTF_LATIN1_DECODER : createRtfDecoder(RTF_DEFAULT_ENCODING);
  }
}

/** The control word that names a group: `\name`, read just after `{` or `{\*`. */
const RTF_GROUP_NAME = /\\([a-zA-Z]+)/y;
/** A control word, its optional signed parameter and the one space that may end it. */
const RTF_CONTROL_WORD = /\\([a-zA-Z]+)(-?\d+)? ?/y;
/** `\'hh`: one byte in the document's code page. */
const RTF_HEX_BYTE = /\\'[0-9a-fA-F]{2}/y;
/** Plain text up to the next backslash, brace or source line break. */
const RTF_TEXT_RUN = /[^\\{}\r\n]+/y;
/** A raw byte outside ASCII: RTF escapes those, but some writers emit UTF-8. */
const RTF_RAW_BYTE = /[\x80-\xff]/;

/**
 * Output pieces joined per batch. A string built by millions of tiny `+=`
 * appends is a rope of millions of nodes, which outgrows the production heap
 * on a 20 MiB upload; batches keep the output flat.
 */
const RTF_OUTPUT_BATCH = 4096;

/** Control words that stand for whitespace. */
const RTF_WORD_TEXT: ReadonlyMap<string, string> = new Map([
  ['par', '\n'],
  ['line', '\n'],
  ['pard', '\n'],
  ['tab', '\t'],
]);

/** Control symbols that stand for a character rather than a command. */
const RTF_SYMBOL_TEXT: ReadonlyMap<string, string> = new Map([
  ['~', ' '],
  ['_', '-'],
  ['\\', '\\'],
  ['{', '{'],
  ['}', '}'],
]);

/**
 * Length of the well-formed UTF-8 scalar sequence (RFC 3629) that starts at
 * `rtf[i]`, reading no further than `end`: 2 to 4, else 1. An ASCII character,
 * a stray continuation byte, an overlong or surrogate form, a byte above
 * F4 and a sequence cut short by `end` are one byte each. O(1).
 */
function utf8SequenceLength(rtf: string, i: number, end: number): number {
  const lead = rtf.charCodeAt(i);
  if (lead < 0xc2 || lead > 0xf4) return 1;
  const length = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  if (i + length > end) return 1;
  let low = 0x80;
  let high = 0xbf;
  if (lead === 0xe0) low = 0xa0;
  else if (lead === 0xed) high = 0x9f;
  else if (lead === 0xf0) low = 0x90;
  else if (lead === 0xf4) high = 0x8f;
  const second = rtf.charCodeAt(i + 1);
  if (second < low || second > high) return 1;
  for (let k = 2; k < length; k += 1) {
    const next = rtf.charCodeAt(i + k);
    if (next < 0x80 || next > 0xbf) return 1;
  }
  return length;
}

/** The first index at or after `i` that is not a raw CR or LF. */
function skipRawLineBreaks(rtf: string, i: number): number {
  let at = i;
  while (rtf.charCodeAt(at) === 0x0d || rtf.charCodeAt(at) === 0x0a) at += 1;
  return at;
}

/**
 * Whether the group that opens at `rtf[i]` (a `{`) is dropped whole. The
 * ignorable form `{\*\name` is dropped unless `name` is in
 * {@link RTF_KEPT_IGNORABLE_DESTINATIONS}, and also when no name can be read
 * after `{\*` (fail closed). A plain `{\name` is dropped only when `name` is in
 * {@link RTF_DESTINATIONS}.
 *
 * A reader ignores raw CR and LF, so a writer may wrap its source line right
 * after the `{` or the `\*`: the header is read past those line breaks (only
 * those; a space or a `\`+line break still ends it). The line breaks looked at
 * belong to this header alone, since no `{` can sit inside them, so every one
 * is looked at by at most one header and the scan stays linear.
 */
function isSkippedGroup(rtf: string, i: number): boolean {
  let at = skipRawLineBreaks(rtf, i + 1);
  const ignorable = rtf.startsWith('\\*', at);
  if (ignorable) at = skipRawLineBreaks(rtf, at + 2);
  RTF_GROUP_NAME.lastIndex = at;
  const name = RTF_GROUP_NAME.exec(rtf)?.[1];
  if (ignorable) return name === undefined || !RTF_KEPT_IGNORABLE_DESTINATIONS.has(name);
  return name !== undefined && RTF_DESTINATIONS.has(name);
}

/**
 * Reads RTF token by token in one pass (RTF 1.9.1, "Conventions of an RTF
 * Reader") and returns the text it carries, before whitespace clean-up.
 * `rtf` holds the file's bytes, one per character, so `\binN` can skip
 * exactly N of them; raw non-ASCII text is read as UTF-8. A control symbol or
 * a `\ucN` fallback unit covers a whole well-formed UTF-8 sequence (one
 * character), and any other byte on its own.
 *
 * - `\uN` writes UTF-16 unit N (a negative N counts from 65536) and then
 *   skips its `\ucN` fallback: that many text characters, `\'hh` bytes,
 *   control words or control symbols. A source line break is not counted and
 *   a brace ends the skip. `\ucN` is group-scoped and defaults to 1. A control
 *   word this reader acts on (`\uN`, `\ucN`, `\ansicpgN`, `\par`, `\line`,
 *   `\pard`, `\tab`) can never be a fallback, so it ends the skip instead: a
 *   writer that left the fallback out keeps its next character or break.
 * - A raw CR or LF (a source line wrap, #2112) writes nothing, in every state:
 *   outside a skipped group as inside one, in a pending `\'hh` run (which it
 *   does not flush) and in a `\ucN` fallback (where it is not counted). RTF
 *   ignores a line break except that it can end a control word; `\par`,
 *   `\line` and `\` plus a line break still break.
 * - `\'hh` bytes collect into one run, decoded in the `\ansicpgN` code page
 *   once other text is written, so double-byte pages decode. The character
 *   written right after the run joins it, because a trail byte may be written
 *   unescaped, and a raw line break inside the run is ignored (one instance of
 *   the rule above). Per-font
 *   charsets (`\fcharsetN`) are not read: bytes in a font whose charset
 *   differs from the document's decode wrongly, and on a double-byte page a
 *   letter after such a byte can be swallowed as its trail byte.
 * - `\` plus a line break (CR, LF or CRLF as one) is a paragraph break like
 *   `\par`, and ends a pending `\ucN` fallback the same way. It is silent in a
 *   skipped group. A `\` at the end of input is dropped.
 * - `\binN` and the N raw bytes after it (one fallback unit) are skipped,
 *   even inside a skipped group, so binary data never reads as markup.
 * - Destination groups are skipped whole (see {@link isSkippedGroup}),
 *   including any group nested in a kept one. Unbalanced braces are
 *   tolerated, and nothing recurses or backtracks.
 */
function scanRtf(rtf: string): string {
  // Joined batches of output, then the pieces of the batch being filled.
  const output: string[] = [];
  const pieces: string[] = [];
  const write = (text: string): void => {
    pieces.push(text);
    if (pieces.length === RTF_OUTPUT_BATCH) {
      output.push(pieces.join(''));
      pieces.length = 0;
    }
  };

  let depth = 0;
  // 0, or the depth of the destination group being skipped.
  let skippedDepth = 0;
  let uc = 1;
  // Each `\ucN` saves the count it replaced for its own group to restore, so
  // braces that never change the count cost nothing.
  const savedUc: Array<{ depth: number; uc: number }> = [];
  // Fallback units still to drop after a `\uN`.
  let skip = 0;
  let encoding = RTF_DEFAULT_ENCODING;
  const decoders = new Map<string, RtfByteDecoder>();
  const bytes: number[] = [];

  const flushBytes = (): void => {
    if (bytes.length === 0) return;
    let decoder = decoders.get(encoding);
    if (decoder === undefined) {
      decoder = createRtfDecoder(encoding);
      decoders.set(encoding, decoder);
    }
    write(decoder.decode(Uint8Array.from(bytes)));
    bytes.length = 0;
  };
  const writeText = (text: string): void => {
    let rest = text;
    if (bytes.length > 0 && rest.charCodeAt(0) < 0x80) {
      bytes.push(rest.charCodeAt(0));
      rest = rest.slice(1);
    }
    flushBytes();
    write(rest);
  };

  let i = 0;
  while (i < rtf.length) {
    const char = rtf.charAt(i);

    if (char === '{' || char === '}') {
      flushBytes();
      skip = 0;
      if (char === '{') {
        depth += 1;
        if (skippedDepth === 0 && isSkippedGroup(rtf, i)) skippedDepth = depth;
      } else if (depth > 0) {
        const saved = savedUc.at(-1);
        if (saved?.depth === depth) {
          uc = saved.uc;
          savedUc.pop();
        }
        if (skippedDepth === depth) skippedDepth = 0;
        depth -= 1;
      }
      i += 1;
      continue;
    }

    if (char === '\r' || char === '\n') {
      i = skipRawLineBreaks(rtf, i);
      continue;
    }

    if (char !== '\\') {
      RTF_TEXT_RUN.lastIndex = i;
      RTF_TEXT_RUN.test(rtf);
      const end = RTF_TEXT_RUN.lastIndex;
      if (skippedDepth === 0) {
        let start = i;
        while (skip > 0 && start < end) {
          start += utf8SequenceLength(rtf, start, end);
          skip -= 1;
        }
        if (start < end) {
          const text = rtf.slice(start, end);
          writeText(RTF_RAW_BYTE.test(text) ? Buffer.from(text, 'latin1').toString('utf8') : text);
        }
      }
      i = end;
      continue;
    }

    RTF_CONTROL_WORD.lastIndex = i;
    const word = RTF_CONTROL_WORD.exec(rtf);
    if (word !== null) {
      i = RTF_CONTROL_WORD.lastIndex;
      const name = word[1] ?? '';
      const param = word[2] === undefined ? undefined : Number(word[2]);
      if (param !== undefined && name === 'bin') {
        // Raw binary data, braces and backslashes included: skip it whole,
        // even inside a skipped group. With its data it is one fallback unit.
        i = Math.min(rtf.length, i + Math.max(0, param));
        if (skippedDepth === 0 && skip > 0) skip -= 1;
        continue;
      }
      if (skippedDepth > 0) continue;
      const whitespace = RTF_WORD_TEXT.get(name);
      if (param !== undefined && name === 'u') {
        flushBytes();
        write(String.fromCharCode(param < 0 ? param + 65536 : param));
        skip = uc;
      } else if (param !== undefined && name === 'uc') {
        if (savedUc.at(-1)?.depth !== depth) savedUc.push({ depth, uc });
        uc = Math.max(0, param);
        skip = 0;
      } else if (param !== undefined && name === 'ansicpg') {
        flushBytes();
        encoding = RTF_CODE_PAGES.get(param) ?? RTF_DEFAULT_ENCODING;
        skip = 0;
      } else if (whitespace !== undefined) {
        writeText(whitespace);
        skip = 0;
      } else if (skip > 0) {
        // Formatting writes nothing, but it is still one fallback unit.
        skip -= 1;
      }
      continue;
    }

    RTF_HEX_BYTE.lastIndex = i;
    if (RTF_HEX_BYTE.test(rtf)) {
      i += 4;
      if (skippedDepth > 0) continue;
      if (skip > 0) skip -= 1;
      else bytes.push(parseInt(rtf.slice(i - 2, i), 16));
      continue;
    }

    // `\` and a source line break (CR, LF or CRLF as one) is `\par`, which
    // AppKit writers (TextEdit, `textutil`) use for every paragraph.
    const next = rtf.charAt(i + 1);
    if (next === '\r' || next === '\n') {
      i += next === '\r' && rtf.charAt(i + 2) === '\n' ? 3 : 2;
      if (skippedDepth > 0) continue;
      writeText('\n');
      skip = 0;
      continue;
    }

    // A control symbol: `\` and one character (none at the end of input). A raw
    // non-ASCII character is the whole UTF-8 sequence, not its lead byte alone.
    const symbol = rtf.charAt(i + 1);
    i += 1 + utf8SequenceLength(rtf, i + 1, rtf.length);
    if (skippedDepth > 0) continue;
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    const text = RTF_SYMBOL_TEXT.get(symbol);
    if (text !== undefined) writeText(text);
  }

  flushBytes();
  output.push(pieces.join(''));
  return output.join('');
}

/**
 * Flattens RTF markup to text.
 *
 * `bytes` is the file's bytes, never decoded text: raw non-ASCII text is read
 * as UTF-8, so a string that was already decoded would be corrupted. A caller
 * holding text encodes it first. The bytes are read as a Buffer view over the
 * supplied byte range (no extra input Buffer is allocated), converted to a
 * one-character-per-byte Latin-1 string that {@link scanRtf} reads so it can
 * skip `\binN` data exactly.
 * One linear pass reads the markup token by token ({@link scanRtf}): markup
 * destination groups and every ignorable `{\*\…}` group except shape text
 * are dropped whole, each `\uN` character replaces its
 * `\ucN` fallback, `\'hh` bytes decode in the `\ansicpgN` code page
 * (windows-1252 when absent or unsupported), `\binN` data is skipped, the few
 * control words that mean whitespace become whitespace, and every other
 * control word disappears. Malformed input, unbalanced braces included, never
 * throws.
 */
export function rtfToText(bytes: Uint8Array): string {
  const rtf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  return scanRtf(rtf)
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extracts text from an uploaded document.
 *
 * `filename` supplies the claimed format; the bytes decide the real one, and
 * the two must agree (see {@link resolveDocumentFormat}). Every failure is a
 * {@link DocumentExtractionError} carrying the status class the route should
 * return.
 */
export async function extractDocumentText(
  buffer: Buffer,
  filename: string | undefined,
): Promise<ExtractedDocument> {
  const format = resolveDocumentFormat(buffer, filename);

  switch (format) {
    case 'pdf':
      return extractPdf(buffer);
    case 'docx':
      return extractDocx(buffer);
    case 'odt':
      return extractOdt(buffer);
    case 'rtf':
      return { format: 'rtf', text: rtfToText(buffer) };
    case 'md':
    case 'txt':
    case 'yaml':
      // Already text — `resolveDocumentFormat` has confirmed it decodes as
      // UTF-8 and carries no NUL.
      return { format, text: buffer.toString('utf8') };
  }
}

/** Shortens extracted text for the UI's preview card. */
export function buildPreview(text: string): string {
  return text.slice(0, PREVIEW_LENGTH) + (text.length > PREVIEW_LENGTH ? '...' : '');
}
