import { createHash } from 'node:crypto';
import { request } from 'undici';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { unlink } from 'fs/promises';
import { validateUrl, addAllowedBaseUrl, resolveConfluenceUrl, SsrfError } from '../../../core/utils/ssrf-guard.js';
import { logger } from '../../../core/utils/logger.js';
import { confluenceDispatcher } from '../../../core/utils/tls-config.js';
import { acquireToken, tryAcquireToken } from './confluence-rate-limiter.js';
import { ConfluenceRedirectError, withoutDriverText } from './confluence-withheld-error.js';

interface ConfluenceSpace {
  key: string;
  name: string;
  type: string;
  status: string;
  homepage?: { id: string; title: string };
}

/** #722: normalised version metadata from the Confluence version list. */
export interface ConfluenceVersionMeta {
  number: number;
  when: string;
  author: string | null;
  message: string | null;
  minorEdit: boolean;
}

interface ConfluencePage {
  id: string;
  title: string;
  status: string;
  type: string;
  version: { number: number; when: string; by?: { displayName: string } };
  body?: {
    storage?: { value: string };
  };
  ancestors?: Array<{ id: string; title: string }>;
  metadata?: { labels?: { results: Array<{ name: string }> } };
  _links?: { webui: string };
}

interface ConfluenceAttachment {
  id: string;
  title: string;
  mediaType: string;
  metadata?: { mediaType: string; comment?: string };
  extensions?: { mediaType: string; fileSize: number };
  _links?: { download: string };
  version?: { number?: number; when: string };
}

/**
 * Shape of a single Confluence content restriction entry for one operation
 * (either `read` or `update`). Normalised from the Confluence DC REST response
 * (`/rest/api/content/{id}/restriction`) into a shape the sync layer can consume
 * without having to know about the nested `restrictions.user.results` / `group.results`
 * envelope or handle the cases where either key is omitted entirely when empty.
 */
export interface ConfluenceRestriction {
  operation: 'read' | 'update';
  restrictions: {
    users: Array<{ userKey: string; username: string; displayName?: string }>;
    groups: Array<{ name: string }>;
  };
}

interface PaginatedResponse<T> {
  results: T[];
  start: number;
  limit: number;
  size: number;
  _links?: { next?: string };
}

/** Raw audit record shape as returned by GET /rest/api/audit (only the fields we use). */
interface RawAuditRecord {
  creationDate?: number;
  category?: string;
  summary?: string;
  affectedObject?: { id?: string | number; type?: string; objectType?: string; name?: string };
}

/**
 * Normalised Confluence audit record. `affectedObject.type` is resolved from the
 * raw `type` or `objectType` field (the field name varies across DC 9.x builds).
 */
export interface ConfluenceAuditRecord {
  creationDate: number;
  category?: string;
  summary?: string;
  affectedObject?: { id: string; type?: string; name?: string };
}

/** Audit-log retention period from GET /rest/api/audit/retention. */
export interface AuditRetention {
  number: number;
  units: string;
}

interface RetryOptions {
  /** Maximum number of attempts (including the first). Default: 3 */
  maxAttempts?: number;
  /**
   * Base delay in milliseconds before the first retry; every sleep stays within
   * RETRY_DELAY_FLOOR_MS and RETRY_DELAY_CEILING_MS. Default: 1000
   */
  baseDelay?: number;
}

interface ConfluenceClientOptions {
  /** Retry configuration for transient errors. */
  retry?: RetryOptions;
  /** See {@link ConfluenceClient.withResponseTextWithheld}. */
  withholdResponseText?: boolean;
}

/**
 * What a request with its response text withheld says in place of Confluence's
 * own reason (#2146): one fixed sentence per status class. The status itself
 * is in the message and on the error.
 */
function withheldResponseReason(statusCode: number): string {
  return statusCode >= 500
    ? 'Confluence could not process the request; what it answered is not shown for this operation.'
    : 'Confluence refused the request; what it answered is not shown for this operation.';
}

/**
 * The rejection handler of one attempt on a connection whose response text is
 * withheld (#2146). Three errors leave as they are: a `ConfluenceError` and a
 * `ConfluenceRedirectError`, which that path builds from a status and a fixed
 * sentence only, and an `SsrfError`, which is raised before a request exists
 * and names the connection URL at most. Everything else is what the driver or
 * the runtime raised for the request or for reading its body, and leaves
 * rebuilt ({@link withoutDriverText}): a parser error keeps the bytes it could
 * not parse, and they would reach the log as a property of `err`.
 */
function rethrowWithoutDriverText(error: unknown): never {
  throw error instanceof ConfluenceError || error instanceof ConfluenceRedirectError || error instanceof SsrfError
    ? error
    : withoutDriverText(error);
}

/**
 * The request option that keeps `confluenceDispatcher` from following a
 * redirect (#2146, review C20). The dispatcher is an Agent composed with
 * undici's redirect interceptor, which reads `maxRedirections` from each
 * dispatch and passes the request through untouched for `0`
 * (`undici/lib/interceptor/redirect.js`); the core request accepts that value
 * and no other (`undici/lib/core/request.js`). A 3xx then arrives as the
 * answer. The tests that count the requests a redirect target receives fail
 * if a later undici follows the redirect anyway.
 */
const NO_REDIRECTS = { maxRedirections: 0 } as const;

/**
 * Attachment transfers have their own requests and report response excerpts
 * of their own. No caller of a withheld connection transfers attachments, so
 * the connection does not offer them.
 */
const WITHHELD_TRANSFER_REFUSAL =
  'Attachment transfers are not available on a Confluence connection whose response text is withheld';

/**
 * How one storage evidence read ended (#2146). Fixed classes: the answer of a
 * read never carries a response body, a header or an error message.
 * `redirect` is a 3xx: the read follows none, and its caller refuses the
 * restore instead of sending anything to an address that redirects.
 */
export type StorageEvidenceClass =
  | 'ok'
  | 'quota_exhausted'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'redirect'
  | 'http_error'
  | 'timeout'
  | 'transport'
  | 'too_large'
  | 'malformed'
  | 'identity_mismatch';

export type StorageEvidence =
  | { class: 'ok'; storage: string }
  | { class: Exclude<StorageEvidenceClass, 'ok'> };

export interface StorageEvidenceOptions {
  /** The version is the one Confluence currently serves, which Data Center does not answer as `historical`. */
  current: boolean;
  /** The longest storage the caller can use, in UTF-16 code units. */
  maxStorageUnits: number;
  /** One deadline for the whole read, from entry. */
  deadlineMs?: number;
  /** The most response bytes read before the read is abandoned. */
  maxResponseBytes?: number;
}

export const STORAGE_EVIDENCE_DEADLINE_MS = 10_000;
export const STORAGE_EVIDENCE_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * The REST resource a destination identity is derived over (#2146). A pending
 * restore intent stores the identity, so this literal, the JSON array of the
 * two routes (stored, then effective) and its UTF-8 sha256 are frozen: another
 * form would refuse the recovery of every outstanding intent.
 */
const DESTINATION_IDENTITY_RESOURCE = '/rest/api/content/42';

/**
 * Where a request for the fixed resource goes for one base, built as the
 * client builds every request: trailing slashes trimmed from the raw base,
 * the resource appended, then parsed. Origin and whole path, so `/wiki` and
 * `/wiki//.` stay apart. Null for a base that carries a query, a fragment or
 * userinfo, is not http(s) or does not parse.
 */
function destinationRoute(rawBase: string): string | null {
  if (rawBase.includes('?') || rawBase.includes('#')) return null;
  let url: URL;
  try {
    url = new URL(`${rawBase.replace(/\/+$/, '')}${DESTINATION_IDENTITY_RESOURCE}`);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') return null;
  return `${url.origin}${url.pathname}`;
}

/**
 * The identity of a Confluence destination (#2146): the stored connection URL
 * and the base requests are actually sent to. No credential is an input. It is
 * name-level: a DNS change behind the same name is not detected.
 */
export function confluenceDestinationId(storedUrl: string, effectiveBase: string): string | null {
  const stored = destinationRoute(storedUrl);
  const effective = destinationRoute(effectiveBase);
  if (stored === null || effective === null) return null;
  return createHash('sha256').update(JSON.stringify([stored, effective]), 'utf8').digest('hex');
}

export class ConfluenceClient {
  private baseUrl: string;
  /** The connection URL as it was given, before the Docker rewrite: the input of {@link destinationId}. */
  private readonly configuredUrl: string;
  private pat: string;
  private retryOpts: RetryOptions;
  private readonly responseTextWithheld: boolean;
  /**
   * {@link confluenceDestinationId} of this client; null when the connection
   * URL has no identity. Not a secret, but never logged or returned to a user.
   */
  readonly destinationId: string | null;

  constructor(baseUrl: string, pat: string, options?: ConfluenceClientOptions) {
    // Remove trailing slash; rewrite localhost for Docker networking
    this.configuredUrl = baseUrl;
    this.baseUrl = resolveConfluenceUrl(baseUrl).replace(/\/+$/, '');
    this.pat = pat;
    this.retryOpts = options?.retry ?? {};
    this.responseTextWithheld = options?.withholdResponseText === true;
    this.destinationId = confluenceDestinationId(baseUrl, this.baseUrl);

    // Register the base URL so the SSRF guard allows requests to this
    // Confluence instance even when it lives on a private network (#480).
    addAllowedBaseUrl(this.baseUrl);
  }

  /**
   * This connection for requests whose answer may quote protected content
   * (#2146): the provider calls of a version restore, where Confluence can
   * answer with what was recovered from the evidence. Same destination,
   * credentials, rate limit and retry rules. A refused request and a 2xx
   * that is not JSON are reported with the status and the class the evidence
   * read uses (`http_error`, `malformed`), never with an excerpt of the
   * response: not in the error's message, not in a log line, and so not in
   * the retry line either. The 401, 403 and 404 messages were already fixed.
   * A request the driver ended (a reply that is not HTTP, a body that is cut
   * off, a dropped connection, a timeout) rejects with a rebuilt error that
   * keeps its name, code and nesting and nothing else, so the retry decision
   * and every other reader classify it as before. No redirect is followed:
   * the destination was checked for this connection's own URL, and a 3xx
   * names another receiver. It rejects with the status only, once, and
   * neither `Location` nor the body is read. Attachment transfers are refused
   * on this connection.
   */
  withResponseTextWithheld(): ConfluenceClient {
    if (this.responseTextWithheld) return this;
    return new ConfluenceClient(this.configuredUrl, this.pat, { retry: this.retryOpts, withholdResponseText: true });
  }

  /**
   * Single-attempt HTTP request to the Confluence REST API.
   * On transient errors (429, 502, 503, 504), throws a ConfluenceError
   * with `retryAfterMs` populated from the Retry-After header when present.
   */
  private async fetchOnce<T>(path: string, options: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
  } = {}): Promise<T> {
    await acquireToken();
    const url = `${this.baseUrl}${path}`;

    // SSRF protection: validate URL before every request
    validateUrl(url);

    const { method = 'GET', body, signal } = options;

    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this.pat}`,
      'Accept': 'application/json',
    };
    if (body) {
      headers['Content-Type'] = 'application/json';
    }

    const opts: Record<string, unknown> = {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: signal ?? AbortSignal.timeout(30_000),
      dispatcher: confluenceDispatcher,
      ...(this.responseTextWithheld ? NO_REDIRECTS : {}),
    };

    const { statusCode, headers: responseHeaders, body: responseBody } = await request(url, opts as Parameters<typeof request>[1]);

    if (this.responseTextWithheld && statusCode >= 300 && statusCode < 400) {
      // Not an answer of the destination: nothing of it is read. An abandoned body reports an error of its own.
      responseBody.on('error', () => undefined);
      responseBody.destroy();
      logger.error({ statusCode, url, responseClass: 'redirect' }, 'Confluence API error');
      throw new ConfluenceRedirectError(statusCode);
    }

    const text = await responseBody.text();

    if (statusCode === 401) {
      throw new ConfluenceError('Invalid or expired PAT', 401);
    }
    if (statusCode === 403) {
      throw new ConfluenceError('Insufficient permissions', 403);
    }
    if (statusCode === 404) {
      throw new ConfluenceError('Resource not found', 404);
    }
    if (statusCode >= 400) {
      let error: ConfluenceError;
      if (this.responseTextWithheld) {
        logger.error({ statusCode, url, responseClass: 'http_error' satisfies StorageEvidenceClass }, 'Confluence API error');
        error = new ConfluenceError(`Confluence API error: HTTP ${statusCode}. ${withheldResponseReason(statusCode)}`, statusCode);
      } else {
        logger.error({ statusCode, url, body: text.slice(0, 500) }, 'Confluence API error');
        // Extract Confluence error message from response for actionable diagnostics
        let detail: string;
        try {
          const parsed = JSON.parse(text);
          detail = parsed.message || parsed.reason || '';
        } catch {
          // Response may not be JSON; use raw excerpt
          detail = text.slice(0, 200);
        }
        const suffix = detail ? `: ${detail}` : '';
        error = new ConfluenceError(`Confluence API error: HTTP ${statusCode}${suffix}`, statusCode);
      }

      // Attach Retry-After delay for 429 responses so the retry wrapper can honour it
      if (statusCode === 429) {
        error.retryAfterMs = parseRetryAfter(responseHeaders['retry-after']);
      }

      throw error;
    }

    // An empty 2xx body is a legitimate success with no payload — most commonly
    // Confluence DC's `DELETE /content/{id}`, which answers `204 No Content`.
    // Treating it as a non-JSON error (JSON.parse('') throwing) made every page
    // delete look like a failure: `deletePage` rejected with ConfluenceError(204)
    // and the delete route rolled back the local removal, leaving the page
    // visible in Compendiq while it was trashed upstream (#853). Return undefined
    // for callers that don't expect a body (e.g. deletePage: Promise<void>).
    if (text.trim() === '') {
      return undefined as T;
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      if (this.responseTextWithheld) {
        logger.error({ statusCode, url, responseClass: 'malformed' satisfies StorageEvidenceClass }, 'Confluence API returned non-JSON response');
        throw new ConfluenceError(
          `Confluence API returned non-JSON response (HTTP ${statusCode}); what it answered is not shown for this operation.`,
          statusCode,
        );
      }
      // A NON-empty 2xx response whose body isn't JSON (e.g. a reverse proxy or
      // SSO portal answering 200 with an HTML login page) must surface as a typed
      // ConfluenceError with a body excerpt — not a raw SyntaxError whose opaque
      // "Unexpected token" message aborts the whole sync (#746).
      logger.error({ statusCode, url, body: text.slice(0, 500) }, 'Confluence API returned non-JSON response');
      throw new ConfluenceError(
        `Confluence API returned non-JSON response (HTTP ${statusCode}): ${text.slice(0, 200)}`,
        statusCode,
      );
    }
  }

  /**
   * HTTP request with automatic retry on transient errors.
   * Wraps `fetchOnce` with exponential backoff (max 3 attempts). A POST/PUT/DELETE
   * is re-sent only after a 429 (#1776) — see `isTransientError`.
   */
  private async fetch<T>(path: string, options: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
  } = {}): Promise<T> {
    const attempt = (): Promise<T> => this.fetchOnce<T>(path, options);
    return withRetry(
      this.responseTextWithheld ? () => attempt().catch(rethrowWithoutDriverText) : attempt,
      this.retryOpts,
      options.method,
    );
  }

  async getSpaces(start = 0, limit = 100): Promise<PaginatedResponse<ConfluenceSpace>> {
    return this.fetch(`/rest/api/space?start=${start}&limit=${limit}&type=global&expand=homepage`);
  }

  async getAllSpaces(): Promise<ConfluenceSpace[]> {
    const spaces: ConfluenceSpace[] = [];
    let start = 0;
    const limit = 100;

    while (true) {
      const response = await this.getSpaces(start, limit);
      spaces.push(...response.results);
      // Drive pagination by the presence of `_links.next`, not `size < limit`:
      // Confluence DC may clamp a page below the requested limit while more
      // results remain, so `size < limit` truncated the listing (#903). Advance
      // by the count actually returned; an empty page guards against non-progress.
      if (!response._links?.next || response.results.length === 0) break;
      start += response.results.length;
    }

    return spaces;
  }

  /**
   * Whether this token can see one space of any type or status. Confluence
   * answers 404 for a space that is missing or hidden from the user. Every
   * other failure is thrown, also a 403 (a proxy or licence problem): it says
   * nothing about access to this space.
   */
  async canSeeSpace(spaceKey: string): Promise<boolean> {
    try {
      await this.fetch(`/rest/api/space/${encodeURIComponent(spaceKey)}`);
      return true;
    } catch (err) {
      if (err instanceof ConfluenceError && err.statusCode === 404) return false;
      throw err;
    }
  }

  /**
   * Fetch the configured audit-log retention period.
   * Requires the Confluence administrator permission.
   */
  async getAuditRetention(): Promise<AuditRetention> {
    return this.fetch<AuditRetention>('/rest/api/audit/retention');
  }

  /**
   * Fetch audit-log records from `startDate` (epoch ms) up to now (or `endDate`),
   * following pagination to completion and normalising each record. Requires the
   * Confluence administrator permission; a 403/404 is surfaced as
   * `AuditUnavailableError` so callers can fall back rather than treat it as a
   * hard failure.
   */
  async getAuditRecords(opts: {
    startDate: number;
    endDate?: number;
    start?: number;
    limit?: number;
  }): Promise<ConfluenceAuditRecord[]> {
    const limit = opts.limit ?? 1000;
    let start = opts.start ?? 0;
    const records: ConfluenceAuditRecord[] = [];

    while (true) {
      const params = new URLSearchParams({
        startDate: String(opts.startDate),
        start: String(start),
        limit: String(limit),
      });
      if (opts.endDate !== undefined) params.set('endDate', String(opts.endDate));

      let response: PaginatedResponse<RawAuditRecord>;
      try {
        response = await this.fetch<PaginatedResponse<RawAuditRecord>>(`/rest/api/audit?${params.toString()}`);
      } catch (err) {
        if (err instanceof ConfluenceError && (err.statusCode === 403 || err.statusCode === 404)) {
          throw new AuditUnavailableError(
            `Confluence audit log not accessible (HTTP ${err.statusCode}); requires the Confluence administrator permission`,
            err.statusCode,
          );
        }
        throw err;
      }

      for (const raw of response.results ?? []) {
        const ao = raw.affectedObject;
        records.push({
          creationDate: raw.creationDate ?? 0,
          category: raw.category,
          summary: raw.summary,
          affectedObject: ao
            ? { id: String(ao.id ?? ''), type: ao.type ?? ao.objectType, name: ao.name }
            : undefined,
        });
      }

      // See getAllSpaces: follow `_links.next` rather than `size < limit` (#903).
      if (!response._links?.next || (response.results?.length ?? 0) === 0) break;
      start += response.results?.length ?? 0;
    }

    return records;
  }

  async getPages(spaceKey: string, start = 0, limit = 50): Promise<PaginatedResponse<ConfluencePage>> {
    return this.fetch(
      `/rest/api/content?spaceKey=${encodeURIComponent(spaceKey)}&type=page&start=${start}&limit=${limit}&expand=version,ancestors,metadata.labels`,
    );
  }

  async getPage(id: string): Promise<ConfluencePage> {
    return this.fetch(
      `/rest/api/content/${encodeURIComponent(id)}?expand=body.storage,version,ancestors,metadata.labels`,
    );
  }

  /**
   * Fetch the read / update restrictions configured on a Confluence page.
   *
   * Primary path: `/rest/api/content/{id}/restriction` (stable; available in DC 9.x
   * per research cluster-1 item #4 of EE #112).
   *
   * Graceful fallback: on any non-200 / non-404 status from the stable path, retry
   * against the legacy experimental path `/rest/experimental/content/{id}/restriction`.
   * This lets the sync keep working on older DC builds that haven't backported the
   * stable route, without silently hiding the primary failure — if BOTH paths fail
   * the thrown `ConfluenceError` names both attempted URLs so operators can diagnose
   * a DC version mismatch from the logs.
   *
   * `404` on either path is treated as "no restrictions configured" and returns an
   * empty array — it is NOT an error. The caller (sync-service in Phase C) uses
   * the empty result to mean the page is not restricted and may fall back to
   * ancestor-inherited restrictions. A restriction-only refresh of an already
   * restricted page requires a successful response because an HTTP 404 may
   * also mean that the sync identity lost access.
   *
   * Returns a normalised list of `ConfluenceRestriction` entries (one per operation).
   * Handles the DC quirk where `restrictions.user` or `restrictions.group` may be
   * omitted entirely when empty, as well as the more common case where they are
   * present but with `results: []`.
   */
  async getPageRestrictions(
    pageId: string,
    { requireSuccessfulResponse = false }: { requireSuccessfulResponse?: boolean } = {},
  ): Promise<ConfluenceRestriction[]> {
    const encodedId = encodeURIComponent(pageId);
    const primaryPath = `/rest/api/content/${encodedId}/restriction?expand=restrictions.user,restrictions.group`;
    const fallbackPath = `/rest/experimental/content/${encodedId}/restriction?expand=restrictions.user,restrictions.group`;

    // Primary attempt — stable path
    try {
      const body = await this.fetch<PaginatedResponse<RawConfluenceRestriction>>(primaryPath);
      return parseRestrictionResponse(body);
    } catch (err) {
      if (!requireSuccessfulResponse && err instanceof ConfluenceError && err.statusCode === 404) {
        // Page exists but has no restrictions configured — not an error.
        return [];
      }
      // Any other failure on primary: fall through to the experimental path.
      const primaryStatus = err instanceof ConfluenceError ? err.statusCode : 'unknown';
      logger.debug(
        { pageId, primaryStatus, error: err instanceof Error ? err.message : String(err) },
        'Stable restriction path failed, falling back to experimental',
      );

      // Fallback attempt — experimental path
      try {
        const body = await this.fetch<PaginatedResponse<RawConfluenceRestriction>>(fallbackPath);
        return parseRestrictionResponse(body);
      } catch (fallbackErr) {
        if (!requireSuccessfulResponse && fallbackErr instanceof ConfluenceError && fallbackErr.statusCode === 404) {
          // Older DC without either path — treat as "no restrictions".
          return [];
        }
        const fallbackStatus = fallbackErr instanceof ConfluenceError ? fallbackErr.statusCode : 'unknown';
        throw new ConfluenceError(
          `Failed to fetch page restrictions for pageId=${pageId}: stable path ${primaryPath} returned ${primaryStatus}, experimental path ${fallbackPath} returned ${fallbackStatus}`,
          typeof fallbackStatus === 'number' ? fallbackStatus : 0,
        );
      }
    }
  }

  /**
   * Fetch the ancestor chain of a Confluence page.
   *
   * Confluence returns ancestors root-first (outermost ancestor at index 0,
   * immediate parent last). Callers that need to walk "nearest ancestor first"
   * (e.g. `computeEffectivePageReadRestrictions` in sync-service, Phase C)
   * must reverse the returned array themselves — this method preserves
   * Confluence's original order.
   *
   * Returns `[]` for top-level pages (no ancestors). On non-200, throws
   * `ConfluenceError` — callers (sync-service) decide whether to abort the
   * current page sync or continue; ancestor-fetch failures should NOT abort
   * the whole sync run.
   */
  async getPageAncestors(pageId: string): Promise<Array<{ id: string }>> {
    const body = await this.fetch<{ ancestors?: Array<{ id: string }> }>(
      `/rest/api/content/${encodeURIComponent(pageId)}?expand=ancestors`,
    );
    return (body.ancestors ?? []).map((a) => ({ id: a.id }));
  }

  async getPageAttachments(pageId: string): Promise<PaginatedResponse<ConfluenceAttachment>> {
    const limit = 100;
    const allResults: ConfluenceAttachment[] = [];
    let start = 0;

    while (true) {
      const page = await this.fetch<PaginatedResponse<ConfluenceAttachment>>(
        `/rest/api/content/${encodeURIComponent(pageId)}/child/attachment?expand=version&limit=${limit}&start=${start}`,
      );
      allResults.push(...page.results);
      // See getAllSpaces: follow `_links.next` rather than `size < limit` (#903).
      // A server-clamped page is shorter than `limit` while more remain, and
      // the next offset is what was returned, not what was asked for (#1777).
      if (!page._links?.next || page.results.length === 0) break;
      start += page.results.length;
    }

    return {
      results: allResults,
      start: 0,
      limit,
      size: allResults.length,
    };
  }

  async downloadAttachment(downloadPath: string): Promise<Buffer> {
    if (this.responseTextWithheld) throw new Error(WITHHELD_TRANSFER_REFUSAL);
    return withRetry(() => this.downloadAttachmentOnce(downloadPath), this.retryOpts);
  }

  /**
   * Single-attempt attachment download. Separated from `downloadAttachment`
   * so that `withRetry` can re-execute the full HTTP request on transient failures.
   *
   * Uses a multi-strategy approach: tries the raw URL first (preserving
   * Confluence's own encoding like `+` for spaces), then falls back to
   * the fully encoded URL, then tries without query parameters. This handles edge cases where
   * Confluence's `_links.download` encoding doesn't round-trip through
   * decode/re-encode, or where version/modificationDate params cause 500s.
   */
  private async downloadAttachmentOnce(downloadPath: string): Promise<Buffer> {
    const urls = buildDownloadUrlCandidates(downloadPath, this.baseUrl);

    let lastError: Error | undefined;
    for (const url of urls) {
      try {
        return await this.fetchAttachmentBuffer(url);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        // On 429 (rate-limit), throw immediately — don't try fallback URLs
        if (err instanceof ConfluenceError && err.statusCode === 429) throw err;
        logger.debug(
          { url, error: lastError.message },
          'Attachment download attempt failed, trying next URL strategy',
        );
      }
    }
    throw lastError!;
  }

  /**
   * Low-level HTTP GET that returns the response body as a Buffer.
   * Follows redirects (up to 10 hops) and validates the URL for SSRF.
   */
  private async fetchAttachmentBuffer(url: string): Promise<Buffer> {
    await acquireToken();
    validateUrl(url);

    const opts: Record<string, unknown> = {
      headers: { 'Authorization': `Bearer ${this.pat}` },
      signal: AbortSignal.timeout(60_000),
      dispatcher: confluenceDispatcher,
    };

    const { statusCode, headers: responseHeaders, body } = await request(url, opts as Parameters<typeof request>[1]);

    if (statusCode !== 200) {
      // Drain body to release the socket
      const bodyText = await body.text().catch(() => '');
      const error = new ConfluenceError(
        `Failed to download attachment: HTTP ${statusCode}`,
        statusCode,
      );
      if (statusCode === 429) {
        error.retryAfterMs = parseRetryAfter(responseHeaders['retry-after']);
      }
      if (statusCode >= 500) {
        logger.warn({ url, statusCode, body: bodyText.slice(0, 200) }, 'Confluence returned server error for attachment download');
      }
      throw error;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  /**
   * Stream an attachment directly to a file on disk instead of buffering in memory.
   * Enforces a maximum file size to prevent disk exhaustion.
   * Cleans up partial files on error.
   *
   * @param downloadPath - The Confluence download path (e.g. /download/attachments/123/file.pdf)
   * @param outputPath - Local filesystem path to write the file to
   * @param maxSizeBytes - Maximum allowed file size in bytes (default 50 MB)
   */
  async downloadAttachmentToFile(
    downloadPath: string,
    outputPath: string,
    maxSizeBytes = 50 * 1024 * 1024,
  ): Promise<void> {
    if (this.responseTextWithheld) throw new Error(WITHHELD_TRANSFER_REFUSAL);
    const urls = buildDownloadUrlCandidates(downloadPath, this.baseUrl);

    let lastError: Error | undefined;
    for (const url of urls) {
      try {
        return await this.streamAttachmentToFile(url, outputPath, maxSizeBytes);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (err instanceof ConfluenceError && err.statusCode === 429) throw err;
        logger.debug(
          { url, error: lastError.message },
          'Streamed attachment download attempt failed, trying next URL strategy',
        );
      }
    }
    throw lastError!;
  }

  /**
   * Low-level streaming download to file. Follows redirects, validates SSRF,
   * enforces max size, and cleans up partial files on error.
   */
  private async streamAttachmentToFile(
    url: string,
    outputPath: string,
    maxSizeBytes: number,
  ): Promise<void> {
    await acquireToken();
    validateUrl(url);

    const opts: Record<string, unknown> = {
      headers: { 'Authorization': `Bearer ${this.pat}` },
      signal: AbortSignal.timeout(120_000),
      dispatcher: confluenceDispatcher,
    };

    const { statusCode, headers, body } = await request(url, opts as Parameters<typeof request>[1]);

    if (statusCode !== 200) {
      body.destroy();
      const error = new ConfluenceError(`Failed to download attachment: HTTP ${statusCode}`, statusCode);
      if (statusCode === 429) {
        error.retryAfterMs = parseRetryAfter(headers['retry-after']);
      }
      throw error;
    }

    // Check Content-Length header upfront if available
    const contentLengthHeader = headers['content-length'];
    const contentLength = typeof contentLengthHeader === 'string'
      ? parseInt(contentLengthHeader, 10)
      : 0;
    if (contentLength > maxSizeBytes) {
      body.destroy();
      throw new AttachmentTooLargeError(
        `Attachment too large: ${contentLength} bytes exceeds limit of ${maxSizeBytes} bytes`,
        contentLength,
        maxSizeBytes,
      );
    }

    // Stream to disk with size tracking
    let bytesWritten = 0;
    const writeStream = createWriteStream(outputPath);

    try {
      await pipeline(
        body,
        async function* (source) {
          for await (const chunk of source) {
            bytesWritten += chunk.length;
            if (bytesWritten > maxSizeBytes) {
              throw new AttachmentTooLargeError(
                `Attachment too large: exceeded limit of ${maxSizeBytes} bytes during download`,
                bytesWritten,
                maxSizeBytes,
              );
            }
            yield chunk;
          }
        },
        writeStream,
      );
    } catch (err) {
      // Clean up partial file on any error
      try {
        await unlink(outputPath);
      } catch {
        // File may not exist if write never started
      }
      throw err;
    }

    logger.debug(
      { url, outputPath, bytesWritten },
      'Streamed attachment to file',
    );
  }

  async searchPages(cql: string, start = 0, limit = 50): Promise<PaginatedResponse<ConfluencePage>> {
    return this.fetch(
      `/rest/api/content/search?cql=${encodeURIComponent(cql)}&start=${start}&limit=${limit}&expand=version,ancestors`,
    );
  }

  // Escape a value before interpolating it into a double-quoted CQL string literal.
  // Backslash first, then double-quote, so a quote in attacker-influenced input
  // (e.g. a page's ri:space-key attribute) can't break out of the literal.
  private escapeCqlValue(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  async findPageByTitle(spaceKey: string | null | undefined, title: string): Promise<ConfluencePage | null> {
    const escapedTitle = this.escapeCqlValue(title);
    const cql = `${spaceKey ? `space="${this.escapeCqlValue(spaceKey)}" AND ` : ''}type=page AND title="${escapedTitle}"`;
    const response = await this.searchPages(cql, 0, 1);
    return response.results[0] ?? null;
  }

  async getModifiedPages(since: Date, spaceKey: string): Promise<ConfluencePage[]> {
    // CQL date/datetime literals are evaluated in the Confluence instance's
    // configured timezone, not UTC. We don't know that timezone, so we widen the
    // lower bound by a generous overlap margin (covering the full -12h..+14h
    // offset range) and use minute-granular datetime format, so edits made near
    // a UTC-day boundary on a west-of-UTC instance are not silently missed (#858).
    // Over-fetching is harmless: syncPage's version guard skips unchanged pages.
    const OVERLAP_MS = 24 * 60 * 60 * 1000;
    const from = new Date(since.getTime() - OVERLAP_MS);
    const cqlDate = formatCqlDateTime(from);
    const cql = `space="${this.escapeCqlValue(spaceKey)}" AND type=page AND lastmodified>="${cqlDate}" ORDER BY lastmodified DESC`;
    const pages: ConfluencePage[] = [];
    let start = 0;
    const limit = 50;

    while (true) {
      const response = await this.searchPages(cql, start, limit);
      pages.push(...response.results);
      // See getAllSpaces: follow `_links.next` rather than `size < limit` (#903).
      if (!response._links?.next || response.results.length === 0) break;
      start += response.results.length;
    }

    return pages;
  }

  async createPage(spaceKey: string, title: string, body: string, parentId?: string): Promise<ConfluencePage> {
    const data: Record<string, unknown> = {
      type: 'page',
      title,
      space: { key: spaceKey },
      body: {
        storage: { value: body, representation: 'storage' },
      },
    };

    if (parentId) {
      data.ancestors = [{ id: parentId }];
    }

    return this.fetch('/rest/api/content', { method: 'POST', body: data });
  }

  async updatePage(id: string, title: string, body: string, version: number): Promise<ConfluencePage> {
    return this.fetch(`/rest/api/content/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: {
        type: 'page',
        title,
        version: { number: version + 1 },
        body: {
          storage: { value: body, representation: 'storage' },
        },
      },
    });
  }

  async deletePage(id: string): Promise<void> {
    await this.fetch(`/rest/api/content/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async getLabels(pageId: string): Promise<string[]> {
    const response = await this.fetch<{ results: Array<{ name: string }> }>(
      `/rest/api/content/${encodeURIComponent(pageId)}/label`,
    );
    return response.results.map((l) => l.name);
  }

  async addLabels(pageId: string, labels: string[]): Promise<void> {
    if (labels.length === 0) return;
    const body = labels.map((name) => ({ prefix: 'global', name }));
    await this.fetch(`/rest/api/content/${encodeURIComponent(pageId)}/label`, {
      method: 'POST',
      body,
    });
  }

  async removeLabel(pageId: string, label: string): Promise<void> {
    await this.fetch(
      `/rest/api/content/${encodeURIComponent(pageId)}/label/${encodeURIComponent(label)}`,
      { method: 'DELETE' },
    );
  }

  /**
   * Upload or update an attachment on a Confluence page.
   *
   * Uses the Confluence DC REST API for attachment upload:
   *   POST /rest/api/content/{pageId}/child/attachment
   * with `X-Atlassian-Token: nocheck` and multipart/form-data body.
   *
   * If an attachment with the same filename already exists, Confluence
   * creates a new version of it.
   */
  async updateAttachment(
    pageId: string,
    filename: string,
    data: Buffer,
    mimeType: string,
  ): Promise<ConfluenceAttachment> {
    if (this.responseTextWithheld) throw new Error(WITHHELD_TRANSFER_REFUSAL);
    const url = `${this.baseUrl}/rest/api/content/${encodeURIComponent(pageId)}/child/attachment`;

    validateUrl(url);

    // Build multipart/form-data manually using a boundary
    const boundary = `----FormBoundary${Date.now()}`;
    const parts: Buffer[] = [];

    // File part
    parts.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename.replace(/["\\]/g, '_')}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    ));
    parts.push(data);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

    const body = Buffer.concat(parts);

    const opts: Record<string, unknown> = {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.pat}`,
        'X-Atlassian-Token': 'nocheck',
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body,
      signal: AbortSignal.timeout(60_000),
      dispatcher: confluenceDispatcher,
    };

    const { statusCode, body: responseBody } = await request(url, opts as Parameters<typeof request>[1]);

    const text = await responseBody.text();

    if (statusCode === 401) {
      throw new ConfluenceError('Invalid or expired PAT', 401);
    }
    if (statusCode === 403) {
      throw new ConfluenceError('Insufficient permissions to update attachment', 403);
    }
    if (statusCode >= 400) {
      logger.error({ statusCode, url, body: text.slice(0, 500) }, 'Confluence attachment upload error');
      let detail: string;
      try {
        const parsed = JSON.parse(text);
        detail = parsed.message || parsed.reason || '';
      } catch {
        detail = text.slice(0, 200);
      }
      const suffix = detail ? `: ${detail}` : '';
      throw new ConfluenceError(`Confluence attachment upload error: HTTP ${statusCode}${suffix}`, statusCode);
    }

    const result = JSON.parse(text);
    // Confluence returns { results: [attachment] } for attachment uploads
    return result.results?.[0] ?? result;
  }

  async setLabels(pageId: string, desiredLabels: string[]): Promise<void> {
    const currentLabels = await this.getLabels(pageId);
    const currentSet = new Set(currentLabels);
    const desiredSet = new Set(desiredLabels);

    const toAdd = desiredLabels.filter((l) => !currentSet.has(l));
    const toRemove = currentLabels.filter((l) => !desiredSet.has(l));

    // Remove labels that shouldn't be there
    for (const label of toRemove) {
      await this.removeLabel(pageId, label);
    }

    // Add missing labels
    if (toAdd.length > 0) {
      await this.addLabels(pageId, toAdd);
    }
  }

  async getChildPages(parentId: string, start = 0, limit = 50): Promise<PaginatedResponse<ConfluencePage>> {
    return this.fetch(
      `/rest/api/content/${encodeURIComponent(parentId)}/child/page?start=${start}&limit=${limit}&expand=version,ancestors,metadata.labels,body.storage`,
    );
  }

  async getAllChildPages(parentId: string, shouldStop?: () => boolean): Promise<ConfluencePage[]> {
    const pages: ConfluencePage[] = [];
    let start = 0;
    const limit = 50;

    while (!shouldStop?.()) {
      const response = await this.getChildPages(parentId, start, limit);
      pages.push(...response.results);
      // See getAllSpaces: follow `_links.next` rather than `size < limit` (#903).
      if (!response._links?.next || response.results.length === 0) break;
      start += response.results.length;
    }

    return pages;
  }

  /**
   * Recursively fetch all descendant pages of a given parent page.
   * Returns the flat list of all descendants (not including the parent itself).
   * @param maxPages - Maximum number of descendant pages to return (default 200).
   *                   Prevents runaway traversal on large page trees.
   */
  async getDescendantPages(parentId: string, maxPages = 200, shouldStop?: () => boolean): Promise<ConfluencePage[]> {
    const allDescendants: ConfluencePage[] = [];
    const queue: string[] = [parentId];

    while (queue.length > 0 && !shouldStop?.()) {
      if (allDescendants.length >= maxPages) {
        logger.warn({ parentId, maxPages, collected: allDescendants.length }, 'getDescendantPages hit maxPages limit');
        break;
      }
      const currentId = queue.shift()!;
      const children = await this.getAllChildPages(currentId, shouldStop);
      if (shouldStop?.()) break;
      for (const child of children) {
        allDescendants.push(child);
        if (allDescendants.length >= maxPages) {
          logger.warn({ parentId, maxPages, collected: allDescendants.length }, 'getDescendantPages hit maxPages limit');
          break;
        }
        queue.push(child.id);
      }
    }

    return allDescendants;
  }

  async getAllPagesInSpace(spaceKey: string): Promise<ConfluencePage[]> {
    const pages: ConfluencePage[] = [];
    let start = 0;
    const limit = 50;

    while (true) {
      const response = await this.getPages(spaceKey, start, limit);
      pages.push(...response.results);
      // See getAllSpaces: follow `_links.next` rather than `size < limit` (#903).
      if (!response._links?.next || response.results.length === 0) break;
      start += response.results.length;
    }

    return pages;
  }

  /**
   * Cheaply list every live page id in a space, with no body / version / ancestor
   * expansion. Used by deletion reconciliation (#706) to obtain the authoritative
   * set of ids Confluence still serves for the space — comparing local rows against
   * this set bounds the cost of detecting deletions during incremental syncs
   * (one lightweight paginated listing instead of a full content fetch per page).
   * Uses a larger page size than `getAllPagesInSpace` since each result is tiny.
   */
  async getAllPageIds(spaceKey: string): Promise<Set<string>> {
    const ids = new Set<string>();
    let start = 0;
    const limit = 200;

    while (true) {
      const response = await this.fetch<PaginatedResponse<{ id: string }>>(
        `/rest/api/content?spaceKey=${encodeURIComponent(spaceKey)}&type=page&start=${start}&limit=${limit}`,
      );
      for (const { id } of response.results) ids.add(id);
      // See getAllSpaces: follow `_links.next` rather than `size < limit` (#903).
      if (!response._links?.next || response.results.length === 0) break;
      start += response.results.length;
    }

    return ids;
  }

  /**
   * #722/#780: list a page's full version history (metadata only — cheap).
   * Paginates by following `_links.next`, advancing by the count each page
   * actually returned (#1777).
   *
   * Confluence DATA CENTER serves the version *list* only at the experimental
   * path `/rest/experimental/content/{id}/version`. On DC, the stable path
   * `/rest/api/content/{id}/version` has NO GET collection (only DELETE of a
   * single version), so it answers 404 — which made every backfill fail and
   * collapsed the Version History dialog to just the current version (#780).
   * The experimental path is therefore tried first (it is the one that exists
   * on the supported platform, DC 9.x); a 404/405 there falls back to the
   * Cloud-style stable path for forward-compatibility (e.g. a future DC
   * promoting the endpoint, or a gateway exposing Cloud semantics). Whichever
   * path answers is reused for the remaining pagination pages.
   */
  async getPageVersions(pageId: string): Promise<ConfluenceVersionMeta[]> {
    type VersionListPage = {
      results: Array<{ number: number; when: string; by?: { displayName?: string }; message?: string; minorEdit?: boolean }>;
      size: number;
      _links?: { next?: string };
    };

    const encodedId = encodeURIComponent(pageId);
    const candidatePaths = [
      `/rest/experimental/content/${encodedId}/version`,
      `/rest/api/content/${encodedId}/version`,
    ] as const;
    let resolvedPath: string | null = null;

    const fetchPage = async (start: number, limit: number): Promise<VersionListPage> => {
      const queryString = `?expand=by,message&start=${start}&limit=${limit}`;
      if (resolvedPath) {
        return this.fetch<VersionListPage>(`${resolvedPath}${queryString}`, { method: 'GET' });
      }
      let lastErr: unknown;
      for (const path of candidatePaths) {
        try {
          const page = await this.fetch<VersionListPage>(`${path}${queryString}`, { method: 'GET' });
          resolvedPath = path;
          return page;
        } catch (err) {
          // 404/405 = this deployment doesn't serve the path → try the next
          // one. Any other error (401/403/5xx) is a real failure on a path the
          // server understands — propagate it instead of masking it with the
          // other path's inevitable 404.
          if (err instanceof ConfluenceError && (err.statusCode === 404 || err.statusCode === 405)) {
            lastErr = err;
            continue;
          }
          throw err;
        }
      }
      throw new ConfluenceError(
        `Failed to list versions for pageId=${pageId}: neither ${candidatePaths[0]} nor ${candidatePaths[1]} is available (HTTP 404/405 on both)`,
        lastErr instanceof ConfluenceError ? lastErr.statusCode : 404,
      );
    };

    const out: ConfluenceVersionMeta[] = [];
    let start = 0;
    const limit = 100;
    // Defensive cap: never loop forever on a misbehaving `_links.next` (e.g. a
    // self-referential next link). The cap counts requests, not versions: 1000
    // pages × 100 = 100k versions, and even a server clamping pages to 25 still
    // covers 25k — far beyond any real page's history.
    const maxIterations = 1000;
    for (let i = 0; i < maxIterations; i++) {
      const res = await fetchPage(start, limit);
      for (const v of res.results) {
        out.push({ number: v.number, when: v.when, author: v.by?.displayName ?? null, message: v.message ?? null, minorEdit: v.minorEdit ?? false });
      }
      // Stop on the last page (no `next` link — authoritative) or an empty page
      // (no progress) — either means there is no more data. The empty-page break
      // plus the iteration cap above guarantee termination even if a misbehaving
      // API keeps returning a `next` link.
      if (!res._links?.next || res.results.length === 0) break;
      // Advance by what came back, not by `limit`: a page clamped below the
      // requested 100 would otherwise skip the rest of its window (#1777).
      start += res.results.length;
    }
    return out;
  }

  /** Fetch one exact historical page revision for conditional-write recovery. */
  async getHistoricalPage(pageId: string, version: number): Promise<ConfluencePage> {
    return this.fetch(
      `/rest/api/content/${encodeURIComponent(pageId)}?status=historical&version=${version}&expand=body.storage,version`,
      { method: 'GET' },
    );
  }

  /**
   * Whether the destination answers a request for the page's own resource
   * with a redirect (#2146): the question a restore asks before it reserves
   * anything when no other request of it has been answered yet. One GET of
   * the resource the PUT goes to, without an expansion, never retried and
   * never followed. It waits for a rate-limit token as every request does,
   * and that wait has no bound of its own; `deadlineMs` bounds the network
   * I/O after the token, not the whole call.
   * Only the status is looked at: the body is abandoned unread and
   * nothing of the answer is kept, logged or returned. Every answer that is
   * not a 3xx, and every failure to get one, answers `false`: the restore
   * then meets it on its own requests, as before. Never throws.
   */
  async answersWithRedirect(pageId: string, deadlineMs = STORAGE_EVIDENCE_DEADLINE_MS): Promise<boolean> {
    await acquireToken();
    try {
      const url = `${this.baseUrl}/rest/api/content/${encodeURIComponent(pageId)}`;
      validateUrl(url);
      const { statusCode, body } = await request(url, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${this.pat}`, 'Accept': 'application/json' },
        signal: AbortSignal.timeout(deadlineMs),
        dispatcher: confluenceDispatcher,
        ...NO_REDIRECTS,
      } as Parameters<typeof request>[1]);
      // An abandoned body reports an error of its own.
      body.on('error', () => undefined);
      body.destroy();
      return statusCode >= 300 && statusCode < 400;
    } catch {
      return false;
    }
  }

  /**
   * Read the storage of one exact version as restore evidence (#2146). One
   * request under one deadline from entry: no retry, and no wait for a rate
   * limit token (none free answers `quota_exhausted` without a request). The
   * response is read up to a cap and admitted only for the requested id and
   * version. Never throws and never logs: the generic request path writes a
   * response excerpt into its errors and log lines, and this one must not.
   */
  async readStorageEvidence(
    pageId: string,
    version: number,
    options: StorageEvidenceOptions,
  ): Promise<StorageEvidence> {
    if (!tryAcquireToken()) return { class: 'quota_exhausted' };
    const maxBytes = options.maxResponseBytes ?? STORAGE_EVIDENCE_MAX_RESPONSE_BYTES;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), options.deadlineMs ?? STORAGE_EVIDENCE_DEADLINE_MS);
    let responseBody: { destroy(): unknown } | undefined;
    // The deadline also covers a body that stalls after the headers. undici
    // ends such a body on the signal itself; destroying it here keeps the
    // deadline from depending on a dispatcher watching the signal that long.
    const abandonBody = (): void => { responseBody?.destroy(); };
    deadline.signal.addEventListener('abort', abandonBody, { once: true });
    try {
      const url = `${this.baseUrl}/rest/api/content/${encodeURIComponent(pageId)}`
        + `?${options.current ? '' : `status=historical&version=${version}&`}expand=body.storage,version`;
      validateUrl(url);
      const { statusCode, headers, body } = await request(url, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${this.pat}`, 'Accept': 'application/json' },
        signal: deadline.signal,
        dispatcher: confluenceDispatcher,
        // The evidence is what the checked destination stores: a redirect is answered `redirect`, not followed.
        ...NO_REDIRECTS,
      } as Parameters<typeof request>[1]);
      responseBody = body;
      // A body destroyed before its end emits an error; unheard, it would be an
      // uncaught exception. The read loop below sees it through its own iterator.
      body.on('error', () => undefined);
      if (deadline.signal.aborted) {
        body.destroy();
        return { class: 'timeout' };
      }
      if (statusCode !== 200) {
        body.destroy();
        return {
          class: statusCode === 401 ? 'unauthorized'
            : statusCode === 403 ? 'forbidden'
              : statusCode === 404 ? 'not_found'
                : statusCode >= 300 && statusCode < 400 ? 'redirect'
                  : 'http_error',
        };
      }
      const declared = headers['content-length'];
      if (typeof declared === 'string' && Number(declared) > maxBytes) {
        body.destroy();
        return { class: 'too_large' };
      }
      const chunks: Buffer[] = [];
      let received = 0;
      for await (const chunk of body as AsyncIterable<Buffer>) {
        received += chunk.length;
        if (received > maxBytes) {
          body.destroy();
          return { class: 'too_large' };
        }
        chunks.push(chunk);
      }
      if (deadline.signal.aborted) return { class: 'timeout' };
      let page: { id?: unknown; version?: { number?: unknown }; body?: { storage?: { value?: unknown } } } | null;
      try {
        page = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof page;
      } catch {
        return { class: 'malformed' };
      }
      if (page === null || typeof page !== 'object') return { class: 'malformed' };
      if (page.id !== pageId || page.version?.number !== version) return { class: 'identity_mismatch' };
      const storage = page.body?.storage?.value;
      // PostgreSQL text cannot hold U+0000, so such a storage could not be pinned.
      if (typeof storage !== 'string' || storage.includes('\u0000')) return { class: 'malformed' };
      if (storage.length > options.maxStorageUnits) return { class: 'too_large' };
      return { class: 'ok', storage };
    } catch {
      return { class: deadline.signal.aborted ? 'timeout' : 'transport' };
    } finally {
      clearTimeout(timer);
      deadline.signal.removeEventListener('abort', abandonBody);
    }
  }

  /** #722: fetch a historical version's storage-format body (read-only). */
  async getHistoricalPageBody(pageId: string, version: number): Promise<string> {
    const res = await this.fetch<{ body?: { storage?: { value?: string } } }>(
      `/rest/api/content/${encodeURIComponent(pageId)}?status=historical&version=${version}&expand=body.storage`,
      { method: 'GET' },
    );
    return res.body?.storage?.value ?? '';
  }
}

/**
 * Formats an instant as a Confluence CQL minute-granular datetime literal
 * (`yyyy/MM/dd HH:mm`), built from its UTC wall-clock. Used by
 * `getModifiedPages` for the incremental-sync lower bound (#858).
 */
export function formatCqlDateTime(d: Date): string {
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  const h = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}/${mo}/${da} ${h}:${mi}`;
}

/**
 * Parses the HTTP `Retry-After` header value into milliseconds.
 * Supports both delay-seconds (e.g. "5") and HTTP-date formats.
 * Returns `undefined` if the header is missing or unparseable. The value is
 * unbounded; `computeConfluenceRetryDelayMs` bounds the sleep it causes.
 */
export function parseRetryAfter(header: string | string[] | undefined): number | undefined {
  if (header == null) return undefined;
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return undefined;

  // Try numeric seconds first (most common for 429 responses)
  const seconds = Number(value);
  if (!Number.isNaN(seconds)) {
    // Negative values are invalid per RFC 7231; treat as unparseable
    return seconds >= 0 ? seconds * 1000 : undefined;
  }

  // Try HTTP-date (e.g. "Wed, 21 Oct 2015 07:28:00 GMT")
  const date = new Date(value);
  if (!Number.isNaN(date.getTime())) {
    const delayMs = date.getTime() - Date.now();
    return delayMs > 0 ? delayMs : 0;
  }

  return undefined;
}

/**
 * Build a fully-qualified download URL from a Confluence `_links.download` path.
 *
 * Confluence filenames may contain characters (colons, spaces, brackets, etc.)
 * that are technically valid in URL paths per RFC 3986 but cause Confluence DC
 * to return HTTP 500 when not percent-encoded. `new URL()` alone won't encode
 * colons or other sub-delimiters in paths.
 *
 * This function encodes each path segment with `encodeURIComponent` to handle
 * all special characters. Already percent-encoded segments are decoded first
 * to avoid double-encoding.
 */
export function buildDownloadUrl(downloadPath: string, baseUrl: string): string {
  const qIdx = downloadPath.indexOf('?');
  const pathPart = qIdx >= 0 ? downloadPath.slice(0, qIdx) : downloadPath;
  const queryPart = qIdx >= 0 ? downloadPath.slice(qIdx) : '';

  const encodedPath = pathPart
    .split('/')
    .map((segment) => {
      if (!segment) return segment;
      // Decode first to normalise already-encoded segments (%XX → char).
      // Also treat `+` as space: while `+` only means space in
      // application/x-www-form-urlencoded (not in URL paths per RFC 3986),
      // Confluence DC encodes spaces as `+` in some _links.download paths.
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment.replace(/\+/g, ' '));
      } catch {
        decoded = segment;
      }
      return encodeURIComponent(decoded);
    })
    .join('/');

  return `${baseUrl}${encodedPath}${queryPart}`;
}

/**
 * Generate a list of candidate download URLs to try, in priority order.
 *
 * Different Confluence DC versions and configurations may expect different URL
 * encodings. This function returns up to 3 unique URL strategies:
 *
 * 1. **Raw URL** — `_links.download` path appended as-is to the base URL, preserving
 *    whatever encoding Confluence already applied (e.g. `+` for spaces), with only
 *    literal spaces escaped to `%20`
 * 2. **Encoded URL** — fully percent-encoded path segments (handles colons, spaces, etc.)
 * 3. **Raw URL without query params** — some Confluence versions return HTTP 500
 *    when `version` / `modificationDate` query params reference stale metadata;
 *    stripping the query string can work as a last resort
 *
 * Duplicate URLs are removed so we never retry the same URL twice.
 */
export function buildDownloadUrlCandidates(downloadPath: string, baseUrl: string): string[] {
  // Raw URL: preserve Confluence's encoding (e.g. `+` for spaces), only fix literal spaces
  const rawUrl = `${baseUrl}${downloadPath.replace(/ /g, '%20')}`;
  const encodedUrl = buildDownloadUrl(downloadPath, baseUrl);

  const qIdx = downloadPath.indexOf('?');
  const pathOnly = qIdx >= 0 ? downloadPath.slice(0, qIdx) : downloadPath;
  const rawNoQuery = `${baseUrl}${pathOnly.replace(/ /g, '%20')}`;

  // De-duplicate while preserving priority order
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const url of [rawUrl, encodedUrl, rawNoQuery]) {
    if (!seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

/**
 * Raw shape of a single entry in the `results` array returned by
 * `/rest/api/content/{id}/restriction?expand=restrictions.user,restrictions.group`
 * (and the experimental equivalent). All nested keys are optional because DC
 * omits `user` / `group` entirely when the corresponding list is empty.
 */
interface RawConfluenceRestriction {
  operation?: string;
  restrictions?: {
    user?: { results?: Array<{ userKey?: string; username?: string; displayName?: string }> };
    group?: { results?: Array<{ name?: string }> };
  };
}

/**
 * Normalise the Confluence restriction response into a `ConfluenceRestriction[]`.
 * Filters out entries with unknown operations (defensive against new DC versions
 * introducing operations we don't model) and coerces missing nested arrays to `[]`.
 */
function parseRestrictionResponse(body: PaginatedResponse<RawConfluenceRestriction> | { results?: RawConfluenceRestriction[] } | null | undefined): ConfluenceRestriction[] {
  const results = body?.results ?? [];
  const parsed: ConfluenceRestriction[] = [];
  for (const r of results) {
    if (r.operation !== 'read' && r.operation !== 'update') continue;
    const users = (r.restrictions?.user?.results ?? [])
      .filter((u): u is { userKey: string; username: string; displayName?: string } =>
        typeof u.userKey === 'string' && typeof u.username === 'string',
      )
      .map((u) => ({
        userKey: u.userKey,
        username: u.username,
        ...(u.displayName !== undefined ? { displayName: u.displayName } : {}),
      }));
    const groups = (r.restrictions?.group?.results ?? [])
      .filter((g): g is { name: string } => typeof g.name === 'string')
      .map((g) => ({ name: g.name }));
    parsed.push({ operation: r.operation, restrictions: { users, groups } });
  }
  return parsed;
}

export class ConfluenceError extends Error {
  /** Parsed Retry-After value in milliseconds (present on 429 responses) */
  public retryAfterMs?: number;

  constructor(
    message: string,
    public statusCode: number,
  ) {
    super(message);
    this.name = 'ConfluenceError';
  }
}

/**
 * Raised when the audit-log API is not accessible (HTTP 403/404 — typically the
 * sync token lacks the Confluence administrator permission). Callers treat this
 * as "optimization unavailable" and fall back to the full restriction sync.
 */
export class AuditUnavailableError extends Error {
  constructor(
    message: string,
    public statusCode: number,
  ) {
    super(message);
    this.name = 'AuditUnavailableError';
  }
}

export class AttachmentTooLargeError extends Error {
  constructor(
    message: string,
    public actualSize: number,
    public maxSize: number,
  ) {
    super(message);
    this.name = 'AttachmentTooLargeError';
  }
}

/** Status codes that indicate a transient server-side or proxy error worth retrying. */
const TRANSIENT_STATUS_CODES = new Set([429, 502, 503, 504]);

/**
 * Safe methods (RFC 9110 §9.2.1) this client sends: re-sending one cannot
 * change upstream state. A 502/503/504 or a dropped connection can come back
 * after Confluence already applied a POST/PUT/DELETE; re-sending it turns that
 * unknown outcome into a misleading definite error — `400` "A page with this
 * title already exists", `409` "Version must be incremented" — or repeats its
 * side effect (#1776).
 */
const SAFE_METHODS = new Set(['GET', 'HEAD']);

const TRANSIENT_TRANSPORT_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'ECONNREFUSED',
]);

function hasTransientTransportCode(error: unknown, seen = new Set<object>()): boolean {
  if (typeof error !== 'object' || error === null || seen.has(error)) return false;
  seen.add(error);
  if ('code' in error && typeof error.code === 'string' && TRANSIENT_TRANSPORT_CODES.has(error.code)) return true;
  if ('cause' in error && hasTransientTransportCode(error.cause, seen)) return true;
  return error instanceof AggregateError && error.errors.some((child) => hasTransientTransportCode(child, seen));
}

/**
 * Determines whether an error is transient and the request should be retried.
 * Returns true for:
 *  - ConfluenceError with status 429, whatever the method: the request was
 *    refused before processing, so re-sending it is safe
 *  - ConfluenceError with status 502, 503, or 504, and network-level errors
 *    with known transport codes, for GET/HEAD only; any
 *    other method gets one attempt and its caller sees this original error
 * Returns false for client errors (400, 401, 403, 404) and other non-transient failures.
 * `method` is the request's HTTP method; like `fetchOnce`, it defaults to GET.
 */
export function isTransientError(err: unknown, method = 'GET'): boolean {
  if (err instanceof ConfluenceError && err.statusCode === 429) return true;
  if (!SAFE_METHODS.has(method)) return false;
  if (err instanceof ConfluenceError) {
    return TRANSIENT_STATUS_CODES.has(err.statusCode);
  }
  if (hasTransientTransportCode(err)) return true;
  if (err instanceof Error) {
    const msg = err.message;
    return (
      msg.includes('ECONNRESET') ||
      msg.includes('ETIMEDOUT') ||
      msg.includes('UND_ERR_CONNECT_TIMEOUT')
    );
  }
  return false;
}

/**
 * Floor on every `withRetry` sleep: one slot of the client's 60 RPM pacing
 * (`acquireToken`) and the `baseDelay` default, so a `Retry-After: 0` cannot
 * turn the retry ladder into a hot loop (#1778).
 */
export const RETRY_DELAY_FLOOR_MS = 1_000;

/**
 * Ceiling on every `withRetry` sleep, `Retry-After` included: the per-attempt
 * request timeout (`AbortSignal.timeout(30_000)` in `fetchOnce`). The sleep runs
 * outside that timeout; uncapped, a `Retry-After: 3600` parks the call for an
 * hour. With the defaults a `fetch` call therefore spends at most 150 s in
 * sleeps and requests: 2 sleeps × 30 s + 3 attempts × 30 s (#1778).
 */
export const RETRY_DELAY_CEILING_MS = 30_000;

/** Spreads retries that hit the same failure across up to 500 ms. */
const RETRY_JITTER_MS = 500;

/**
 * The sleep `withRetry` takes after failed attempt `attempt` (zero-based):
 * `min(max(wanted, RETRY_DELAY_FLOOR_MS) + random(0..500)ms, RETRY_DELAY_CEILING_MS)`,
 * where `wanted` is the server-specified `Retry-After` (`retryAfterMs`, from
 * `parseRetryAfter`: delay-seconds or HTTP-date) when present, else
 * `baseDelay * 2^attempt`. A backoff already within the bounds is unchanged.
 */
export function computeConfluenceRetryDelayMs(
  attempt: number,
  retryAfterMs: number | undefined,
  baseDelay: number,
): number {
  const wanted = retryAfterMs ?? baseDelay * Math.pow(2, attempt);
  const floored = Math.max(wanted, RETRY_DELAY_FLOOR_MS);
  return Math.min(floored + Math.random() * RETRY_JITTER_MS, RETRY_DELAY_CEILING_MS);
}

/**
 * Retries an async operation with exponential backoff and jitter.
 *
 * Delay formula (`computeConfluenceRetryDelayMs`): `baseDelay * 2^attempt + random(0..500)ms`;
 * every sleep, Retry-After included, stays within RETRY_DELAY_FLOOR_MS (1 s) and
 * RETRY_DELAY_CEILING_MS (30 s) (#1778).
 * For 429 responses with a Retry-After header, the server-specified delay replaces `baseDelay * 2^attempt`, but jitter and bounds still apply.
 * `method` is the HTTP method `fn` sends; it decides which errors are retried
 * (see `isTransientError`).
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts?: RetryOptions,
  method = 'GET',
): Promise<T> {
  const { maxAttempts = 3, baseDelay = 1000 } = opts ?? {};
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const isLastAttempt = attempt === maxAttempts - 1;
      if (isLastAttempt || !isTransientError(err, method)) {
        throw err;
      }

      // A 429's Retry-After when the server sent one, else the backoff.
      const delay = computeConfluenceRetryDelayMs(
        attempt,
        err instanceof ConfluenceError ? err.retryAfterMs : undefined,
        baseDelay,
      );

      logger.warn(
        {
          attempt: attempt + 1,
          maxAttempts,
          delayMs: Math.round(delay),
          error: err instanceof Error ? err.message : String(err),
        },
        'Confluence API transient error, retrying',
      );

      await new Promise((r) => setTimeout(r, delay));
    }
  }
  // TypeScript requires a return; this line is unreachable because the last
  // iteration always throws (isLastAttempt === true).
  throw new Error('withRetry: unreachable');
}

export type { ConfluenceSpace, ConfluencePage, ConfluenceAttachment };
