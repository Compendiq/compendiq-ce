/**
 * A loopback Confluence Data Center that keeps the versions of its pages
 * (#2146). The real `ConfluenceClient` talks to it over HTTP: a test sees
 * every request the backend sent, and a version restore can read the storage
 * of one exact historical version, which is the evidence it recovers from.
 *
 * It answers what a sync, a page update, a restore and their recovery ask
 * for: the current page, one historical version (never the current one, as
 * Data Center answers), a conditional update, an empty attachment list and a
 * delete. Everything else is 404. `intercept` decides a request before that.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface HistoryFixtureRequest {
  method: string;
  /** The path as the server received it, without the query. */
  path: string;
  query: URLSearchParams;
  authorization: string | undefined;
  /** The content id of a `/rest/api/content/{id}` request; null for any other path. */
  contentId: string | null;
  /** The parsed JSON body of a PUT; null otherwise. */
  json: unknown;
}

/**
 * An HTTP answer; `raw` writes exactly these bytes on the connection and closes it (a reply that is not HTTP, or a
 * body that is cut off); `reset` closes the connection after the request was read; `hang` never answers.
 */
export type HistoryFixtureReply =
  | { status: number; body: unknown; headers?: Record<string, string> }
  | { raw: string }
  | 'reset'
  | 'hang';

export interface HistoryFixtureVersion {
  title: string;
  storage: string;
}

interface StoredPage {
  current: number;
  versions: Map<number, HistoryFixtureVersion>;
}

export class ConfluenceHistoryFixture {
  /** Every request since the last `reset`, in arrival order. */
  readonly requests: HistoryFixtureRequest[] = [];
  /** Decides a request before the fixture does; `undefined` lets the fixture answer. */
  intercept: ((request: HistoryFixtureRequest) =>
    HistoryFixtureReply | undefined | void | Promise<HistoryFixtureReply | undefined | void>) | null = null;
  /** Answer an accepted update with the id and version only, as some Data Center versions do. */
  compactUpdateReply = false;

  private readonly pages = new Map<string, StoredPage>();

  private constructor(private readonly server: Server, readonly url: string, readonly port: number) {}

  static async start(): Promise<ConfluenceHistoryFixture> {
    const server = createServer();
    // By default Node closes a connection after some idle seconds. On a busy machine that can meet a request the
    // client has just sent on it: a dropped connection no test asked for.
    server.keepAliveTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    const fixture = new ConfluenceHistoryFixture(server, `http://127.0.0.1:${port}`, port);
    server.on('request', (request, response) => {
      void fixture.serve(request, response).catch(() => response.destroy());
    });
    return fixture;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => { this.server.close(() => resolve()); });
  }

  reset(): void {
    this.pages.clear();
    this.requests.length = 0;
    this.intercept = null;
    this.compactUpdateReply = false;
  }

  /** Record `version` of a page; the greatest version recorded is the current one. */
  setVersion(id: string, version: number, content: HistoryFixtureVersion): void {
    const page = this.pages.get(id) ?? { current: 0, versions: new Map<number, HistoryFixtureVersion>() };
    page.versions.set(version, { ...content });
    page.current = Math.max(page.current, version);
    this.pages.set(id, page);
  }

  currentVersion(id: string): number {
    return this.pages.get(id)?.current ?? 0;
  }

  version(id: string, version: number): HistoryFixtureVersion | undefined {
    return this.pages.get(id)?.versions.get(version);
  }

  /** The requests of one method to a content resource (`GET`, `PUT`, `DELETE`). */
  sent(method: string): HistoryFixtureRequest[] {
    return this.requests.filter((request) => request.method === method && request.contentId !== null);
  }

  /** The storage bodies the backend has sent as page updates. */
  updates(): string[] {
    return this.sent('PUT').map((request) => (request.json as { body: { storage: { value: string } } }).body.storage.value);
  }

  pageJson(id: string, version: number, content: HistoryFixtureVersion): Record<string, unknown> {
    return {
      id,
      type: 'page',
      status: 'current',
      title: content.title,
      version: { number: version, when: '2026-11-24T00:00:00.000Z' },
      body: { storage: { value: content.storage, representation: 'storage' } },
      ancestors: [],
      metadata: { labels: { results: [] } },
    };
  }

  private defaultReply(request: HistoryFixtureRequest): HistoryFixtureReply {
    if (request.method === 'GET' && /^\/rest\/api\/content\/[^/]+\/child\/attachment$/.test(request.path)) {
      return { status: 200, body: { results: [], start: 0, limit: 200, size: 0, _links: {} } };
    }
    if (request.contentId === null) return { status: 404, body: { statusCode: 404, message: 'Not found' } };
    const page = this.pages.get(request.contentId);
    if (!page) return { status: 404, body: { statusCode: 404, message: 'No content found with id' } };
    if (request.method === 'GET') {
      const historical = request.query.get('status') === 'historical';
      const version = historical ? Number(request.query.get('version')) : page.current;
      const content = page.versions.get(version);
      // Data Center does not serve the current version as a historical one.
      if (!content || (historical && version === page.current)) {
        return { status: 404, body: { statusCode: 404, message: 'No historical version found' } };
      }
      return { status: 200, body: this.pageJson(request.contentId, version, content) };
    }
    if (request.method === 'DELETE') {
      this.pages.delete(request.contentId);
      return { status: 204, body: '' };
    }
    if (request.method !== 'PUT') return { status: 405, body: { statusCode: 405, message: 'Method not allowed' } };
    const update = request.json as {
      title?: unknown;
      version?: { number?: unknown };
      body?: { storage?: { value?: unknown } };
    } | null;
    const storage = update?.body?.storage?.value;
    if (typeof update?.title !== 'string' || typeof storage !== 'string') {
      return { status: 400, body: { statusCode: 400, message: 'Malformed page update' } };
    }
    if (update.version?.number !== page.current + 1) {
      return {
        status: 409,
        body: {
          statusCode: 409,
          message: `Version must be incremented on update. Current version is: ${page.current}`,
          reason: 'Conflict',
        },
      };
    }
    page.current += 1;
    const content = { title: update.title, storage };
    page.versions.set(page.current, content);
    return {
      status: 200,
      body: this.compactUpdateReply
        ? { id: request.contentId, type: 'page', title: content.title, version: { number: page.current } }
        : this.pageJson(request.contentId, page.current, content),
    };
  }

  private async serve(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(incoming.url ?? '/', this.url);
    const method = incoming.method ?? 'GET';
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const content = /^\/rest\/api\/content\/([^/]+)$/.exec(url.pathname);
    const request: HistoryFixtureRequest = {
      method,
      path: url.pathname,
      query: url.searchParams,
      authorization: incoming.headers.authorization,
      contentId: content ? decodeURIComponent(content[1]!) : null,
      json: method === 'PUT' && text !== '' ? JSON.parse(text) as unknown : null,
    };
    // Observed first: whatever happens to the answer, the request was sent.
    this.requests.push(request);
    const reply = (await this.intercept?.(request)) ?? this.defaultReply(request);
    if (reply === 'hang') return;
    if (reply === 'reset') {
      response.destroy();
      return;
    }
    if ('raw' in reply) {
      incoming.socket.end(reply.raw);
      return;
    }
    response.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
    response.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
  }
}
