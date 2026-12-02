import { describe, it, expect, beforeAll, afterAll, afterEach, onTestFinished, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkHealth, listModels, chat as transportChat, streamChat as transportStreamChat, generateEmbedding as transportEmbedding, invalidateBreaker, providerRequestInfra, __test_only__, LlmHttpError, ProviderStreamError, StreamIncompleteError, type ProviderConfig, type ChatMessage, type StreamChatOptions } from './openai-compatible-client.js';

// This suite sends only synthetic literals (hi, 2+2, a/b) to its HTTP servers.
// Keep its queue/breaker/wire assertions on the real transport, with an explicit
// non-article context. Article and omitted-context proofs use the raw exports.
const syntheticContext = { kind: 'non_article', purpose: 'synthetic_evaluation' } as const;
function chat(config: ProviderConfig, model: string, messages: ChatMessage[], options?: Omit<StreamChatOptions, 'transportContext'>) {
  return transportChat(config, model, messages, { ...options, transportContext: syntheticContext });
}
function streamChat(config: ProviderConfig, model: string, messages: ChatMessage[], signal?: AbortSignal, options?: Omit<StreamChatOptions, 'transportContext'>) {
  return transportStreamChat(config, model, messages, signal, { ...options, transportContext: syntheticContext });
}
function generateEmbedding(config: ProviderConfig, model: string, text: string | string[]) {
  return transportEmbedding(config, model, text, syntheticContext);
}
import { ERROR_BODY_MAX_CHARS } from './llm-http-error.js';

let srv: Server;
let baseUrl: string;

beforeAll(async () => {
  srv = createServer((req, res) => {
    if (req.url === '/v1/models' && req.headers.authorization === 'Bearer sekret') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }));
      return;
    }
    if (req.url === '/v1/models') { res.writeHead(401); res.end(); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => srv.listen(0, r));
  const { port } = srv.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/v1`;
});

afterAll(() => new Promise<void>((r) => srv.close(() => r())));

const cfg: ProviderConfig = {
  providerId: 'id1', baseUrl: '', apiKey: 'sekret', authType: 'bearer', verifySsl: true,
};

describe('mandatory transport context', () => {
  it('refuses omitted contexts for chat, streaming and embeddings before sending any bytes', async () => {
    let hits = 0;
    const server = createServer((_request, response) => { hits++; response.end('{}'); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const config = { ...cfg, providerId: 'missing-context', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
    try {
      // Deliberately exercise stale JavaScript callers, not the fixture wrappers.
      // @ts-expect-error context omission must also remain a type error
      await expect(transportChat(config, 'm', [{ role: 'user', content: 'article draft' }])).rejects.toThrow('ai_policy_unavailable');
      // @ts-expect-error context omission must also remain a type error
      await expect(transportEmbedding(config, 'm', 'article body')).rejects.toThrow('ai_policy_unavailable');
      // @ts-expect-error context omission must also remain a type error
      await expect(transportStreamChat(config, 'm', [{ role: 'user', content: 'article selection' }]).next()).rejects.toThrow('ai_policy_unavailable');
      expect(hits).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('openai-compatible-client', () => {
  it('listModels returns models from /v1/models', async () => {
    const r = await listModels({ ...cfg, baseUrl });
    expect(r.map(m => m.name)).toEqual(['m1', 'm2']);
  });
  it('checkHealth returns connected:true when endpoint is reachable', async () => {
    const r = await checkHealth({ ...cfg, baseUrl });
    expect(r.connected).toBe(true);
  });
  it('checkHealth returns connected:false on 401', async () => {
    const r = await checkHealth({ ...cfg, baseUrl, apiKey: null });
    expect(r.connected).toBe(false);
  });
});

// Anthropic's native GET /v1/models requires `anthropic-version`; without it
// the Settings probe got HTTP 400 even with a valid key.
describe('provider headers — Anthropic API version', () => {
  it('sends anthropic-version with the bearer key to api.anthropic.com', () => {
    const h = providerRequestInfra.headers({ ...cfg, baseUrl: 'https://api.anthropic.com/v1' });
    expect(h['anthropic-version']).toBe('2023-06-01');
    expect(h.Authorization).toBe('Bearer sekret');
  });

  it('leaves every other OpenAI-compatible host untouched', () => {
    for (const other of ['https://api.openai.com/v1', 'https://api.deepseek.com/v1', 'http://127.0.0.1:1234/v1']) {
      expect(providerRequestInfra.headers({ ...cfg, baseUrl: other })).not.toHaveProperty('anthropic-version');
    }
  });
});

describe('openai-compatible-client — nested embeddings/models catalog', () => {
  let nestSrv: Server;
  let nestBase: string;
  beforeAll(async () => {
    nestSrv = createServer((req, res) => {
      const raw = req.url ?? '';
      const path = raw.split('?')[0];
      const modality = new URL(raw, 'http://local').searchParams.get('output_modalities');
      if (path === '/v1/embeddings/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'openai/text-embedding-3-small' }] }));
        return;
      }
      if (path === '/v1/models' && modality === 'rerank') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'cohere/rerank-v3.5' }] }));
        return;
      }
      if (path === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'openai/gpt-4o-mini' },
            { id: 'cohere/rerank-v3.5' },
            { id: 'openai/text-embedding-3-small' },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => nestSrv.listen(0, r));
    const { port } = nestSrv.address() as AddressInfo;
    nestBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => nestSrv.close(() => r())));

  it('lists embedding models from …/embeddings/models, not the chat catalog', async () => {
    const r = await listModels({
      ...cfg,
      providerId: 'nested-emb',
      baseUrl: `${nestBase}/embeddings`,
    });
    expect(r.map((m) => m.name)).toEqual(['openai/text-embedding-3-small']);
  });

  it('lists only rerank models for a stored …/rerank URL, not the  chat catalog', async () => {
    const r = await listModels({
      ...cfg,
      providerId: 'nested-rerank',
      baseUrl: `${nestBase}/rerank`,
    });
    expect(r.map((m) => m.name)).toEqual(['cohere/rerank-v3.5']);
  });
});

describe('openai-compatible-client — rerank URL filters the chat catalog by name', () => {
  let srvMix: Server;
  let mixBase: string;
  beforeAll(async () => {
    srvMix = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      if (path === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'openai/gpt-4o-mini' },
            { id: 'qwen/qwen3-reranker-8b' },
            { id: 'openai/text-embedding-3-small' },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srvMix.listen(0, r));
    const { port } = srvMix.address() as AddressInfo;
    mixBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => srvMix.close(() => r())));

  it('does not return the chat catalog for a stored /rerank URL', async () => {
    const r = await listModels({
      ...cfg,
      providerId: 'rerank-name-filter',
      baseUrl: `${mixBase}/rerank`,
    });
    expect(r.map((m) => m.name)).toEqual(['qwen/qwen3-reranker-8b']);
  });
});

// ─── #1185: listModels finishes the LlmHttpError conversion started by #1181 ─
describe('openai-compatible-client — listModels surfaces HTTP error as LlmHttpError (#1185)', () => {
  let errSrv: Server;
  let errBase: string;
  beforeAll(async () => {
    errSrv = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'model registry unavailable' } }));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => errSrv.listen(0, r));
    const { port } = errSrv.address() as AddressInfo;
    errBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => errSrv.close(() => r())));

  it('throws LlmHttpError carrying the status and the body as fields', async () => {
    const err = await listModels({ ...cfg, providerId: 'listmodels-err-1185', baseUrl: errBase })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).status).toBe(503);
    expect((err as LlmHttpError).detail).toMatch(/model registry unavailable/);
  });

  it('keeps the provider body out of the message', async () => {
    const err = await listModels({ ...cfg, providerId: 'listmodels-err-msg-1185', baseUrl: errBase })
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe('listModels HTTP 503');
    expect((err as Error).message).not.toMatch(/model registry unavailable/);
  });
});

describe('openai-compatible-client — chat', () => {
  let chatSrv: Server;
  let chatBase: string;
  beforeAll(async () => {
    chatSrv = createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body);
          if (parsed.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hel' } }] }) + '\n\n');
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'lo' } }] }) + '\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'hello' } }] }));
          }
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => chatSrv.listen(0, r));
    const { port } = chatSrv.address() as AddressInfo;
    chatBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => chatSrv.close(() => r())));

  it('chat returns assistant content', async () => {
    const r = await chat({ ...cfg, baseUrl: chatBase }, 'm1', [{ role: 'user', content: 'hi' }]);
    expect(r).toBe('hello');
  });

  it('streamChat yields chunks then done', async () => {
    const out: string[] = [];
    let done = false;
    for await (const c of streamChat({ ...cfg, baseUrl: chatBase }, 'm1', [{ role: 'user', content: 'hi' }])) {
      out.push(c.content); if (c.done) done = true;
    }
    expect(out.filter(Boolean).join('')).toBe('hello');
    expect(done).toBe(true);
  });
});

describe('openai-compatible-client — SSE framing (#1722)', () => {
  async function collectStream(
    parts: readonly Uint8Array[],
    chunks: Array<{ content: string; done: boolean }> = [],
  ): Promise<Array<{ content: string; done: boolean }>> {
    const sseServer = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      void (async () => {
        for (const part of parts) {
          res.write(part);
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
        }
        res.end();
      })();
    });
    await new Promise<void>((resolve) => sseServer.listen(0, '127.0.0.1', resolve));
    const { port } = sseServer.address() as AddressInfo;
    try {
      for await (const chunk of streamChat(
        { ...cfg, providerId: `sse-1722-${Math.random().toString(36).slice(2)}`, baseUrl: `http://127.0.0.1:${port}/v1` },
        'm1', [{ role: 'user', content: 'hi' }],
      )) {
        chunks.push(chunk);
      }
      return chunks;
    } finally {
      await new Promise<void>((resolve) => sseServer.close(() => resolve()));
    }
  }

  it('accepts CRLF, named events, and keepalive comments across CRLF and UTF-8 chunk boundaries', async () => {
    const payload = Buffer.from(
      `: keepalive\r\nevent: message\r\ndata: ${JSON.stringify({ choices: [{ delta: { content: '你好🌍' } }] })}\r\n\r\ndata: [DONE]\r\n\r\n`,
    );
    const crlfBoundary = payload.indexOf(Buffer.from('\r\n')) + 1;
    const utf8Boundary = payload.indexOf(Buffer.from('好')) + 1;
    const cutPoints = [crlfBoundary, utf8Boundary].sort((a, b) => a - b);
    const parts = [
      payload.subarray(0, cutPoints[0]!),
      payload.subarray(cutPoints[0]!, cutPoints[1]!),
      payload.subarray(cutPoints[1]!),
    ];

    const chunks = await collectStream(parts);

    expect(chunks.map((chunk) => chunk.content).join('')).toBe('你好🌍');
    expect(chunks.at(-1)).toEqual({ content: '', done: true });
  });

  it('rejects an unterminated terminal event instead of reporting successful completion', async () => {
    const payload = Buffer.from(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\ndata: [DONE]`,
    );
    const chunks: Array<{ content: string; done: boolean }> = [];

    await expect(collectStream([payload], chunks)).rejects.toBeInstanceOf(StreamIncompleteError);

    expect(chunks.map((chunk) => chunk.content).join('')).toBe('partial');
    expect(chunks.some((chunk) => chunk.done)).toBe(false);
  });
});

// ─── #1728: a provider `error` frame inside a 200 stream is a failure ───────
describe('openai-compatible-client — provider error frames (#1728)', () => {
  const frame = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
  const text = (content: string) => frame({ choices: [{ delta: { content } }] });
  const reasoning = (reasoning_content: string) => frame({ choices: [{ delta: { reasoning_content, content: null } }] });
  const DONE = 'data: [DONE]\n\n';
  const PROVIDER_TEXT = 'upstream worker crashed: CUDA out of memory on gpu-7';
  const errorFrame = frame({ error: { message: PROVIDER_TEXT, type: 'server_error' } });

  let errSrv: Server;
  let errBase: string;
  let payload = '';
  /** Keep the response open after `payload` instead of ending it. */
  let holdOpen = false;
  let responseClosed: Promise<void> = Promise.resolve();
  let requests = 0;

  beforeAll(async () => {
    errSrv = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        requests += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (holdOpen) {
          responseClosed = new Promise((resolve) => res.once('close', () => resolve()));
          res.write(payload);
        } else {
          res.end(payload);
        }
      });
    });
    await new Promise<void>((resolve) => errSrv.listen(0, '127.0.0.1', resolve));
    errBase = `http://127.0.0.1:${(errSrv.address() as AddressInfo).port}/v1`;
  });
  afterEach(() => {
    holdOpen = false;
    errSrv.closeAllConnections();
  });
  afterAll(() => new Promise<void>((resolve) => errSrv.close(() => resolve())));

  async function collect(opts: {
    thinking?: boolean;
    signal?: AbortSignal;
    providerId?: string;
    onChunk?: () => void;
  } = {}) {
    const chunks: Array<{ content: string; done: boolean }> = [];
    let error: unknown;
    try {
      for await (const chunk of streamChat(
        { ...cfg, baseUrl: errBase, providerId: opts.providerId ?? `err-1728-${Math.random().toString(36).slice(2)}` },
        'm1', [{ role: 'user', content: 'hi' }], opts.signal,
        opts.thinking === undefined ? undefined : { thinking: opts.thinking },
      )) {
        chunks.push(chunk);
        opts.onChunk?.();
      }
    } catch (err) {
      error = err;
    }
    return { chunks, error, text: chunks.map((chunk) => chunk.content).join('') };
  }

  /** Resolves with the value, or with `'timed out'` after `ms`. */
  function within<T>(promise: Promise<T>, ms: number): Promise<T | 'timed out'> {
    return Promise.race([promise, new Promise<'timed out'>((resolve) => setTimeout(() => resolve('timed out'), ms))]);
  }

  it('throws ProviderStreamError for an error frame followed by [DONE], with no done chunk', async () => {
    payload = errorFrame + DONE;
    const { chunks, error } = await collect();
    expect(error).toBeInstanceOf(ProviderStreamError);
    expect(error).toMatchObject({ receivedCharacters: 0, detail: PROVIDER_TEXT });
    expect(chunks.some((chunk) => chunk.done)).toBe(false);
  });

  it('yields the text before the error frame, then throws with its length', async () => {
    payload = text('Hel') + errorFrame + DONE;
    const { chunks, error, text: received } = await collect();
    expect(received).toBe('Hel');
    expect(error).toBeInstanceOf(ProviderStreamError);
    expect(error).toMatchObject({ receivedCharacters: 3 });
    expect(chunks.some((chunk) => chunk.done)).toBe(false);
  });

  it('yields nothing after the error frame', async () => {
    payload = text('Hel') + errorFrame + text('lo, world')
      + frame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 9 } }) + DONE;
    const { chunks, error, text: received } = await collect();
    expect(error).toBeInstanceOf(ProviderStreamError);
    expect(received).toBe('Hel');
    expect(chunks).toEqual([{ content: 'Hel', done: false }]);
  });

  it('does not process the content or usage carried by the error frame itself', async () => {
    payload = frame({
      error: { message: PROVIDER_TEXT },
      choices: [{ delta: { content: 'leaked' } }],
      usage: { prompt_tokens: 5, completion_tokens: 9 },
    }) + DONE;
    const { chunks, error } = await collect();
    expect(error).toBeInstanceOf(ProviderStreamError);
    expect(error).toMatchObject({ receivedCharacters: 0 });
    expect(chunks).toEqual([]);
  });

  it.each([
    ['a string error', PROVIDER_TEXT, PROVIDER_TEXT],
    ['an error object with a message', { message: PROVIDER_TEXT, code: 500 }, PROVIDER_TEXT],
    ['an error object without a message', { code: 'overloaded', retry: true }, '{"code":"overloaded","retry":true}'],
  ])('takes the detail from %s', async (_label, error, detail) => {
    payload = frame({ error }) + DONE;
    const result = await collect();
    expect(result.error).toBeInstanceOf(ProviderStreamError);
    expect(result.error).toMatchObject({ detail });
  });

  it('bounds the detail and keeps provider text out of the message', async () => {
    payload = frame({ error: { message: `${PROVIDER_TEXT} ${'x'.repeat(2_000)}` } }) + DONE;
    const { error } = await collect();
    expect(error).toBeInstanceOf(ProviderStreamError);
    expect(error).toMatchObject({
      name: 'ProviderStreamError',
      message: 'streamChat: provider reported an error in the stream',
    });
    const { detail, message } = error as ProviderStreamError;
    expect(detail).toHaveLength(ERROR_BODY_MAX_CHARS);
    expect(detail.startsWith(PROVIDER_TEXT)).toBe(true);
    expect(message).not.toContain('CUDA');
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['false', false],
  ])('ignores an error member that is %s and completes the stream', async (_label, error) => {
    payload = text('ok') + frame({ error, choices: [{ delta: { content: '!' } }] }) + DONE;
    const { chunks, error: thrown, text: received } = await collect();
    expect(thrown).toBeUndefined();
    expect(received).toBe('ok!');
    expect(chunks.at(-1)).toEqual({ content: '', done: true });
  });

  it('closes an open <think> block before throwing', async () => {
    payload = reasoning('pondering') + errorFrame + DONE;
    const { chunks, error, text: received } = await collect({ thinking: true });
    expect(received).toBe('<think>pondering</think>');
    expect(chunks.at(-1)).toEqual({ content: '</think>', done: false });
    expect(error).toBeInstanceOf(ProviderStreamError);
  });

  it('returns silently when the caller aborted before the error surfaced', async () => {
    payload = text('Hel') + errorFrame + DONE;
    const controller = new AbortController();
    const { chunks, error } = await collect({ signal: controller.signal, onChunk: () => controller.abort() });
    expect(error).toBeUndefined();
    expect(chunks).toEqual([{ content: 'Hel', done: false }]);
  });

  it('stops at the error frame and closes a provider socket that is held open', async () => {
    holdOpen = true;
    payload = text('Hel') + errorFrame;
    const result = await within(collect(), 2_000);
    expect(result).not.toBe('timed out');
    if (result === 'timed out') return;
    expect(result.error).toBeInstanceOf(ProviderStreamError);
    expect(result.text).toBe('Hel');
    expect(await within(responseClosed, 2_000)).not.toBe('timed out');
  });

  it('does not count error frames against the provider breaker', async () => {
    payload = errorFrame + DONE;
    const before = requests;
    // One more than the breaker's failure threshold (3).
    for (let attempt = 0; attempt < 4; attempt++) {
      const { error } = await collect({ providerId: 'err-1728-breaker' });
      expect(error).toBeInstanceOf(ProviderStreamError);
    }
    expect(requests - before).toBe(4);
  });
});

// ─── #1185: streamChat finishes the LlmHttpError conversion started by #1181 ─
describe('openai-compatible-client — streamChat surfaces HTTP error as LlmHttpError (#1185)', () => {
  let errSrv: Server;
  let errBase: string;
  beforeAll(async () => {
    errSrv = createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => errSrv.listen(0, r));
    const { port } = errSrv.address() as AddressInfo;
    errBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => errSrv.close(() => r())));

  // The generator body doesn't run until the first .next() call, so the
  // dispatch-phase throw surfaces there rather than at streamChat() itself.
  async function drainToError(providerId: string): Promise<unknown> {
    const gen = streamChat({ ...cfg, providerId, baseUrl: errBase }, 'm1', [{ role: 'user', content: 'hi' }]);
    try {
      await gen.next();
      throw new Error('expected streamChat to reject');
    } catch (e) {
      return e;
    }
  }

  it('throws LlmHttpError carrying the status and the body as fields', async () => {
    const err = await drainToError('streamchat-err-1185');
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).status).toBe(429);
    expect((err as LlmHttpError).detail).toMatch(/rate limited/);
  });

  it('keeps the provider body out of the message', async () => {
    const err = await drainToError('streamchat-err-msg-1185');
    expect((err as Error).message).toBe('streamChat HTTP 429');
    expect((err as Error).message).not.toMatch(/rate limited/);
  });
});

/**
 * Wait for `milestone` while `operation` is still running. If the operation
 * settles first — an ordinary early provider error, say — fail at once with
 * its own result instead of waiting out the test timeout and leaving its
 * rejection unobserved (#2056 review). `operation` is observed from here on.
 */
async function untilMilestone(milestone: Promise<void>, operation: Promise<unknown>, what: string): Promise<void> {
  let reached = false;
  let ended: { value: unknown } | { error: unknown } | undefined;
  await Promise.race([
    milestone.then(() => { reached = true; }),
    operation.then((value) => { ended = { value }; }, (error: unknown) => { ended = { error }; }),
  ]);
  if (reached) return;
  const result = ended && ('error' in ended ? ended.error : ended.value);
  throw new Error(`streamChat ended before ${what}: ${result instanceof Error ? `${result.name}: ${result.message}` : String(result)}`,
    { cause: result });
}

// ─── PR #1214 review: a stalled error body must not wedge the breaker ───────
// Unlike chat/listModels/generateEmbedding, streamChat deliberately bypasses
// enqueue() (see the doc comment on the function), so it gets no
// LLM_STREAM_TIMEOUT_MS AbortController — 7 of its 8 production callers pass
// no `signal` either. Reading the error body with `await errorDetail(r)`
// inside `getProviderBreaker().execute()` before #1185 was instant (no body
// read at all); after #1185 a peer that sends error headers and then stalls
// the body (trickling bytes resets undici's default ~300s bodyTimeout) can
// hold a HALF_OPEN breaker's single-probe gate open indefinitely, rejecting
// every other request to that provider with "probe already in flight".
describe('openai-compatible-client — streamChat bounds a stalled error-body read (#1214 review)', () => {
  let stallSrv: Server;
  let stallBase: string;
  // Tracks whether the server observed the socket close — the stalled
  // response never ends on its own (no res.end(), no [DONE]), so 'close' can
  // only mean the client (our reader.cancel()) tore the connection down.
  // Reset per-test in beforeEach below (mirrors the #868 leak test's pattern).
  let serverSawClose = false;
  let resolveClose: () => void;
  beforeAll(async () => {
    stallSrv = createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          // Partial body, deliberately never finished/ended — the read stalls
          // until the client cancels (or the socket is force-closed by afterAll).
          res.write('{"error":');
          res.on('close', () => { serverSawClose = true; resolveClose?.(); });
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => stallSrv.listen(0, r));
    const { port } = stallSrv.address() as AddressInfo;
    stallBase = `http://127.0.0.1:${port}/v1`;
  });
  // The stalled response is deliberately never ended, so the keep-alive
  // socket never closes on its own — plain `server.close()` waits for every
  // open connection to end first and hangs forever. `closeAllConnections()`
  // (Node ≥18.2, and this repo requires Node ≥22) force-closes them.
  afterAll(() => new Promise<void>((r) => {
    stallSrv.closeAllConnections();
    stallSrv.close(() => r());
  }));
  afterEach(() => {
    __test_only__.resetStreamErrorDetailTimeoutMs();
  });

  it('ends a stalled error-body read at exactly its configured bound, with empty detail, and tears down the socket', async () => {
    serverSawClose = false;
    const closePromise = new Promise<void>((r) => { resolveClose = r; });

    // The bound is driven by the test, never by how fast this runner happens
    // to be (#2056): only the application's setTimeout/clearTimeout are fake,
    // sockets stay real, and the test advances exactly the configured bound.
    const BOUND_MS = 50;
    __test_only__.setStreamErrorDetailTimeoutMs(BOUND_MS);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const armed = Promise.withResolvers<void>();
    const fakeSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]
    ) => {
      if (ms === BOUND_MS) armed.resolve();
      return fakeSetTimeout(fn, ms, ...rest);
    }) as typeof setTimeout);
    onTestFinished(() => { setTimeoutSpy.mockRestore(); });

    const gen = streamChat(
      { ...cfg, providerId: 'streamchat-stall-1214', baseUrl: stallBase }, 'm1', [{ role: 'user', content: 'hi' }],
    );
    let settled = false;
    const outcome = gen.next().then(
      () => { throw new Error('expected streamChat to reject'); },
      (e: unknown) => e,
    ).finally(() => { settled = true; });

    // Headers arrived and the bounded body read is running: the bound is armed.
    await untilMilestone(armed.promise, outcome, 'the bounded read was armed');
    // One millisecond short of the bound the read is still pending and the
    // connection is still open — nothing but the bound can end it (the
    // response never ends; undici's own ~300 s bodyTimeout is fake and far away).
    await vi.advanceTimersByTimeAsync(BOUND_MS - 1);
    expect(settled).toBe(false);
    expect(serverSawClose).toBe(false);

    // Exactly the configured bound. No later application delay is ever
    // advanced, so an outcome deferred behind a second (fake) timer never
    // arrives. An outcome deferred behind anything else — a real timer, a
    // polling loop — is caught by counting event-loop turns, not milliseconds:
    // the timeout path settles within the advance itself (measured: 0 turns,
    // also with the worker repeatedly SIGSTOPped for 3 s), so 20 turns is
    // generous and no amount of runner slowness adds turns.
    await vi.advanceTimersByTimeAsync(1);
    for (let turn = 0; turn < 20 && !settled; turn++) {
      await new Promise((r) => setImmediate(r));
    }
    expect(settled, 'the read must end at its bound, not later').toBe(true);
    const err = await outcome;
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).status).toBe(500);
    // The body never arrived within the bound: the timeout path's '' detail.
    expect((err as LlmHttpError).detail).toBe('');

    // The fix is only real if the socket actually closes: reader.cancel()
    // must tear down the connection, not just make our promise resolve while
    // the read keeps running server-side (PR #1214 review, nit B). The response
    // is never ended server-side, so 'close' can only be the client's teardown.
    await closePromise;
    expect(serverSawClose).toBe(true);
  });

  it('clears the bounded-read timer when the body arrives before the timeout (PR #1214 review, nit A)', async () => {
    // A non-stalled 500 (headers + immediate small body) — errSrv from the
    // sibling #1185 describe block above proves the happy path already; this
    // asserts the specific cleanup nit: the losing `setTimeout` must be
    // cleared, not left ref'd for the rest of the timeout's duration.
    const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
    const fastSrv = createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unavailable' } }));
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => fastSrv.listen(0, r));
    const { port } = fastSrv.address() as AddressInfo;
    try {
      const callsBefore = clearTimeoutSpy.mock.calls.length;
      const gen = streamChat(
        { ...cfg, providerId: 'streamchat-fast-1214', baseUrl: `http://127.0.0.1:${port}/v1` },
        'm1', [{ role: 'user', content: 'hi' }],
      );
      const err = await gen.next().then(
        () => { throw new Error('expected streamChat to reject'); },
        (e: unknown) => e,
      );
      expect((err as LlmHttpError).status).toBe(503);
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    } finally {
      clearTimeoutSpy.mockRestore();
      await new Promise<void>((r) => { fastSrv.closeAllConnections(); fastSrv.close(() => r()); });
    }
  });
});

// ─── PR #1214 review: an oversized error body must not be buffered whole ─────
// boundedErrorDetail's timeout bounds *time*, not *memory*: before the byte
// cap, a non-2xx response that streams fast for the full 5s window forced
// buffering everything sent (hundreds of MB from a loopback provider) for a
// value that is then sliced to ERROR_BODY_MAX_CHARS.
describe('openai-compatible-client — streamChat bounds an oversized error-body read (#1214 review)', () => {
  it('returns the truncated detail as soon as the byte cap is hit, cancelling the read, and tears down the socket', async () => {
    // The server streams far more than the byte cap and deliberately never
    // ends the response. Time is controlled, as in the stalled-read case
    // (#2056): only the application's setTimeout/clearTimeout are fake and fake
    // time never advances, so
    //  - the bounded-read timer can never fire: an unbounded read would never
    //    return, and a truncated-body detail can only come from the byte cap
    //    (the timer path's detail is '');
    //  - nothing deferred behind an application timer can ever run: once the
    //    reader has delivered more than the cap, the outcome must follow within
    //    a few event-loop turns, with the cancellation already requested. That
    //    counts turns, not milliseconds, so runner load adds nothing;
    //  - 'close' on a response that is never ended server-side can only mean
    //    the client (our reader.cancel()) tore the connection down.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    // The product's cap: ERROR_BODY_MAX_CHARS characters × 4, UTF-8's maximum
    // bytes per code point. Observed on the reader, per reader.
    const byteCap = ERROR_BODY_MAX_CHARS * 4;
    const capHit = Promise.withResolvers<void>();
    const delivered = new WeakMap<object, number>();
    const realRead = ReadableStreamDefaultReader.prototype.read;
    const readSpy = vi.spyOn(ReadableStreamDefaultReader.prototype, 'read').mockImplementation(
      function (this: ReadableStreamDefaultReader<Uint8Array>) {
        return realRead.call(this).then((result) => {
          if (!result.done && result.value) {
            const total = (delivered.get(this) ?? 0) + result.value.byteLength;
            delivered.set(this, total);
            if (total > byteCap) capHit.resolve();
          }
          return result;
        });
      } as typeof realRead,
    );
    onTestFinished(() => { readSpy.mockRestore(); });
    const cancelSpy = vi.spyOn(ReadableStreamDefaultReader.prototype, 'cancel');
    onTestFinished(() => { cancelSpy.mockRestore(); });

    let serverSawClose = false;
    let resolveClose!: () => void;
    const closePromise = new Promise<void>((r) => { resolveClose = r; });
    const chunk = 'x'.repeat(1024);
    const chunkCount = 256; // 256 KiB ≫ the byte cap
    const bigSrv = createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          for (let i = 0; i < chunkCount; i++) res.write(chunk);
          // Never res.end() — see the determinism note above.
          res.on('close', () => { serverSawClose = true; resolveClose(); });
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => bigSrv.listen(0, r));
    // onTestFinished, not an inline finally: if a regression leaves the read
    // or the close wait pending, the test times out without ever reaching a
    // finally block, and the never-ended response must still be torn down.
    onTestFinished(() => new Promise<void>((r) => { bigSrv.closeAllConnections(); bigSrv.close(() => r()); }));
    const { port } = bigSrv.address() as AddressInfo;
    const gen = streamChat(
      { ...cfg, providerId: 'streamchat-big-error-1214', baseUrl: `http://127.0.0.1:${port}/v1` },
      'm1', [{ role: 'user', content: 'hi' }],
    );
    let settled = false;
    let cancelledBeforeSettling = false;
    const outcome = gen.next().then(
      () => { throw new Error('expected streamChat to reject'); },
      (e: unknown) => e,
    ).finally(() => { settled = true; cancelledBeforeSettling = cancelSpy.mock.calls.length > 0; });

    // From the read that crossed the cap, the cap path settles within a few
    // turns (measured: 1, also with the worker repeatedly SIGSTOPped for 3 s);
    // 20 is generous.
    await untilMilestone(capHit.promise, outcome, 'the byte cap was hit');
    for (let turn = 0; turn < 20 && !settled; turn++) {
      await new Promise((r) => setImmediate(r));
    }
    expect(settled, 'the read must end when the byte cap is hit, not later').toBe(true);
    expect(cancelledBeforeSettling, 'the cap path cancels the read before returning').toBe(true);
    const err = await outcome;
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).status).toBe(500);
    // Truncated body text, not the timeout path's '' — the cap ended the read.
    expect((err as LlmHttpError).detail).toBe('x'.repeat(ERROR_BODY_MAX_CHARS));

    // reader.cancel() must reach the server as a real socket teardown;
    // await the event itself rather than racing a fixed delay.
    await closePromise;
    expect(serverSawClose).toBe(true);
  });
});

// ─── #868: early termination must cancel the upstream body ──────────────────
// When a consumer stops iterating streamChat() early (e.g. streamSSE breaks its
// loop on client disconnect), the JS runtime calls generator.return(). Without
// a try/finally around the read loop, reader.cancel() is never called, so the
// undici response body / TCP socket stays open and the OpenAI-compatible /
// Ollama backend keeps generating the full response — holding a GPU slot and
// billing output tokens. This fake server writes ONE frame and then holds the
// connection open forever (never [DONE], never res.end()), so the only way it
// can observe a 'close' event is the client tearing down the socket.
describe('openai-compatible-client — streamChat cancels upstream on early termination (#868)', () => {
  let leakSrv: Server;
  let leakBase: string;
  let serverSawClose = false;
  let resolveClose!: () => void;

  beforeAll(async () => {
    leakSrv = createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          // One frame, then hold the connection open forever: no [DONE], no end().
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi' } }] }) + '\n\n');
          // Never completes on its own, so 'close' can only mean the client aborted.
          res.on('close', () => { serverSawClose = true; resolveClose(); });
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => leakSrv.listen(0, r));
    const { port } = leakSrv.address() as AddressInfo;
    leakBase = `http://127.0.0.1:${port}/v1`;
  });
  // closeAllConnections: when a regression leaves the upstream socket open
  // (the case this suite exists to catch), plain close() would wait forever.
  afterAll(() => new Promise<void>((r) => { leakSrv.closeAllConnections(); leakSrv.close(() => r()); }));

  it('breaking out of the for-await loop cancels the upstream read before the loop returns, and tears down the connection', async () => {
    serverSawClose = false;
    const closePromise = new Promise<void>((r) => { resolveClose = r; });
    // Controlled time (#2056): only the application's setTimeout/clearTimeout
    // are fake and fake time never advances, so a cancellation deferred behind
    // an application timer never happens, and one deferred behind anything
    // else is caught by counting event-loop turns, not milliseconds.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const cancelSpy = vi.spyOn(ReadableStreamDefaultReader.prototype, 'cancel');
    onTestFinished(() => { cancelSpy.mockRestore(); });

    let received = '';
    const brokeOut = Promise.withResolvers<void>();
    let returned = false;
    let cancelledBeforeReturn = false;
    const consumer = (async () => {
      for await (const c of streamChat(
        { ...cfg, baseUrl: leakBase, providerId: 'leak-test' },
        'm',
        [{ role: 'user', content: 'hi' }],
      )) {
        received += c.content;
        brokeOut.resolve();
        break; // early termination → generator.return() → finally → reader.cancel()
      }
    })().finally(() => { returned = true; cancelledBeforeReturn = cancelSpy.mock.calls.length > 0; });

    // The loop returns once the generator's cleanup has finished: within a
    // few turns of the break (measured: 1, also under 3 s SIGSTOP freezes);
    // 20 is generous. Cancellation must already have been requested by then,
    // not deferred past the loop's return.
    await untilMilestone(brokeOut.promise, consumer, 'its first frame');
    for (let turn = 0; turn < 20 && !returned; turn++) {
      await new Promise((r) => setImmediate(r));
    }
    expect(returned, 'the loop returns without waiting on a timer').toBe(true);
    expect(cancelledBeforeReturn, 'early termination cancels the read before the loop returns').toBe(true);
    await consumer;
    // Confirm we actually consumed a chunk before bailing (the leak scenario).
    expect(received).toBe('hi');

    // The server never ends this response, so 'close' can only be the client's
    // teardown. Await the event itself: a fixed 1 s race measured runner load,
    // not the teardown (#2056).
    await closePromise;
    expect(serverSawClose).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Thinking-mode pure function — branches on (provider strictness, model)
//
// The shape we put on the wire depends on the SERVER, not the model name:
// - OpenAI rejects unknown fields → strict path, only emit reasoning_effort
//   when the model is recognized as reasoning-capable; nothing otherwise.
// - Self-hosted (Ollama/vLLM/SGLang/LM Studio/…) tolerates unknown fields →
//   always emit think + chat_template_kwargs, regardless of model name.
//   Any user-installed model is safe: thinking activates if the template
//   supports it, else silently no-ops.
//
// Table-driven so a future provider/model row is one line, not a new it().
// ---------------------------------------------------------------------------
describe('thinkingExtras — provider-strictness × model matrix', () => {
  const {
    thinkingExtras,
    nonThinkingExtras,
    reasoningOffExtras,
    isStrictOpenAiCompatibleHost,
    isOpenAiReasoningModel,
  } = __test_only__;

  it('returns {} when thinking is off, regardless of provider', () => {
    expect(thinkingExtras('https://api.openai.com/v1', 'o3', false)).toEqual({});
    expect(thinkingExtras('http://localhost:11434/v1', 'qwen3:8b', false)).toEqual({});
    expect(thinkingExtras('http://localhost:11434/v1', 'qwen3:8b')).toEqual({});
  });

  it('disables reasoning for tolerant providers with ignored fields only; strict hosts get nothing', () => {
    expect(nonThinkingExtras('http://localhost:1234/v1')).toEqual({
      think: false,
      chat_template_kwargs: { enable_thinking: false },
    });
    // reasoning_effort is parsed and validated by tolerant hosts (vLLM <= 0.12
    // 400s on "none"), so it is the retry-only hint, never on the first request.
    expect(nonThinkingExtras('http://localhost:1234/v1')).not.toHaveProperty('reasoning_effort');
    expect(nonThinkingExtras('https://api.openai.com/v1')).toEqual({});
    expect(nonThinkingExtras('https://api.deepseek.com/v1')).toEqual({});
    expect(nonThinkingExtras('https://example.openai.azure.com/v1')).toEqual({});
  });

  it('offers reasoning_effort: none as the retry hint for tolerant providers only', () => {
    expect(reasoningOffExtras('http://localhost:1234/v1')).toEqual({ reasoning_effort: 'none' });
    expect(reasoningOffExtras('https://api.openai.com/v1')).toEqual({});
    expect(reasoningOffExtras('https://api.deepseek.com/v1')).toEqual({});
    expect(reasoningOffExtras('https://example.openai.azure.com/v1')).toEqual({});
  });

  describe('Strict providers (OpenAI, Azure OpenAI, DeepSeek)', () => {
    it.each([
      // [baseUrl, model, expected extras]
      ['https://api.openai.com/v1',                                 'o3',        { reasoning_effort: 'medium' }],
      ['https://api.openai.com/v1',                                 'o3-mini',   { reasoning_effort: 'medium' }],
      ['https://api.openai.com/v1',                                 'o4-mini',   { reasoning_effort: 'medium' }],
      ['https://api.openai.com/v1',                                 'gpt-5',     { reasoning_effort: 'medium' }],
      ['https://api.openai.com/v1',                                 'gpt-5-pro', { reasoning_effort: 'medium' }],
      // Azure OpenAI is strict too — tenant-scoped subdomain.
      ['https://my-resource.openai.azure.com/openai/deployments/x', 'gpt-5',     { reasoning_effort: 'medium' }],
      ['https://contoso.openai.azure.com/v1',                       'o3',        { reasoning_effort: 'medium' }],
    ])('on %s with reasoning model %s → reasoning_effort', (baseUrl, model, expected) => {
      expect(thinkingExtras(baseUrl, model, true)).toEqual(expected);
    });

    it.each([
      // o1 family rejects reasoning_effort (parameter postdates the model) —
      // must NOT emit it, otherwise OpenAI returns 400.
      ['https://api.openai.com/v1',                                 'o1'],
      ['https://api.openai.com/v1',                                 'o1-mini'],
      ['https://api.openai.com/v1',                                 'o1-preview'],
      // Non-reasoning OpenAI models — were the 400 source pre-this-PR.
      ['https://api.openai.com/v1',                                 'gpt-4o'],
      ['https://api.openai.com/v1',                                 'gpt-4'],
      ['https://api.openai.com/v1',                                 'gpt-4-turbo'],
      ['https://api.openai.com/v1',                                 'gpt-3.5-turbo'],
      ['https://api.openai.com/v1',                                 'text-embedding-3-large'],
      // Azure tenant hosting a non-reasoning deployment.
      ['https://my-resource.openai.azure.com/openai/deployments/x', 'gpt-4o'],
      // Hosted DeepSeek 400s on think / chat_template_kwargs (D5). It is
      // strict, but OpenAI's reasoning_effort must not leak onto it either.
      ['https://api.deepseek.com/v1',                               'deepseek-chat'],
      ['https://api.deepseek.com/v1',                               'deepseek-reasoner'],
      ['https://api.deepseek.com/v1',                               'o3'],
      ['https://api.deepseek.com/v1',                               'gpt-5'],
    ])('strict host %s model %s → no extras', (baseUrl, model) => {
      expect(thinkingExtras(baseUrl, model, true)).toEqual({});
    });

    it('never puts think or chat_template_kwargs on api.deepseek.com', () => {
      for (const model of ['deepseek-chat', 'deepseek-reasoner', 'o3', 'qwen3:8b']) {
        const extras = thinkingExtras('https://api.deepseek.com/v1', model, true);
        expect(extras).not.toHaveProperty('think');
        expect(extras).not.toHaveProperty('chat_template_kwargs');
        expect(extras).not.toHaveProperty('reasoning_effort');
      }
    });
  });

  describe('Self-hosted tolerant provider', () => {
    // Any user-installed model on Ollama/vLLM/etc. — the toggle is safe
    // because tolerant servers ignore unknown fields when the chat
    // template has no thinking branch.
    it.each([
      ['http://localhost:11434/v1',         'qwen3:8b'],
      ['http://localhost:11434/v1',         'deepseek-r1:14b'],
      ['http://localhost:11434/v1',         'llama3:8b'],          // non-thinking — no-op upstream
      ['http://localhost:11434/v1',         'my-team/r1-tune:v2'], // custom name with thinking template
      ['http://192.168.1.10:8000/v1',       'gpt-oss:20b'],        // vLLM-style host
      ['https://ollama.internal.example/v1','magistral:7b'],       // arbitrary tolerant host
      ['http://lmstudio.local/v1',          'phi-4'],
    ])('on %s with model %s emits think + chat_template_kwargs', (baseUrl, model) => {
      expect(thinkingExtras(baseUrl, model, true)).toEqual({
        think: true,
        chat_template_kwargs: { enable_thinking: true },
      });
    });
  });

  describe('isStrictOpenAiCompatibleHost', () => {
    it.each([
      // strict
      ['https://api.openai.com/v1',                                 true],
      ['https://api.openai.com:443/v1',                             true],
      ['https://my-resource.openai.azure.com/openai/deployments/x', true],
      ['https://contoso.openai.azure.com/v1',                       true],
      ['https://api.deepseek.com/v1',                               true],
      ['https://api.deepseek.com:443/v1',                           true],
      // tolerant
      ['http://localhost:11434/v1',                                 false],
      ['https://openrouter.ai/api/v1',                              false],
      // adversarial: substring spoofing must not match
      ['https://my-deepseek-proxy.example/v1',                      false],
      ['https://api.deepseek.com.evil.tld/v1',                      false],
      ['http://192.168.1.10:8000/v1',                               false],
      // adversarial: substring spoofing must not match
      ['https://my-openai-proxy.example/v1',                        false],
      ['https://api.openai.com.evil.tld/v1',                        false],
      ['https://openai.azure.com.evil.tld/v1',                      false],
      // garbage in → tolerant fallback (safer than a false strict)
      ['not a url',                                                 false],
    ])('%s → strict=%s', (baseUrl, expected) => {
      expect(isStrictOpenAiCompatibleHost(baseUrl)).toBe(expected);
    });
  });

  describe('isOpenAiReasoningModel', () => {
    it.each([
      ['o3',         true],
      ['o3-mini',    true],
      ['o4-mini',    true],
      ['o9-future',  true],
      ['gpt-5',      true],
      ['gpt-5-pro',  true],
      // o1 family predates `reasoning_effort` — must NOT be flagged.
      ['o1',         false],
      ['o1-mini',    false],
      ['o1-preview', false],
      ['o2',         false], // didn't ship; reserved to avoid false-positive on hypothetical naming
      ['gpt-4o',     false],
      ['gpt-4',      false],
      ['gpt-3.5',    false],
    ])('%s → reasoning=%s', (model, expected) => {
      expect(isOpenAiReasoningModel(model)).toBe(expected);
    });
  });
});

// ---------------------------------------------------------------------------
// Integration — the streamChat() and chat() wire format actually carries
// what `thinkingExtras` returns. Local capture server is NOT api.openai.com,
// so this exercises the tolerant branch end-to-end. The strict branch is
// proven by the pure-function tests above.
// ---------------------------------------------------------------------------
describe('openai-compatible-client — thinking-mode integration via streamChat/chat', () => {
  let capSrv: Server;
  let capBase: string;
  let lastBody: Record<string, unknown> | null = null;

  beforeAll(async () => {
    capSrv = createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          lastBody = JSON.parse(body);
          const parsed = lastBody as { stream?: boolean };
          if (parsed.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' } }] }) + '\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
          }
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => capSrv.listen(0, r));
    const { port } = capSrv.address() as AddressInfo;
    capBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => capSrv.close(() => r())));

  async function drainStream(model: string, thinking: boolean) {
    lastBody = null;
    for await (const _chunk of streamChat(
      { ...cfg, baseUrl: capBase, providerId: `thinking-${model}-${thinking}` },
      model,
      [{ role: 'user', content: 'hi' }],
      undefined,
      { thinking },
    )) { void _chunk; }
    return lastBody;
  }

  it('streamChat with thinking=false: no reasoning extras on the wire', async () => {
    const body = await drainStream('qwen3:8b', false);
    expect(body).not.toHaveProperty('think');
    expect(body).not.toHaveProperty('chat_template_kwargs');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('streamChat with thinking=true: tolerant-host extras land on the wire', async () => {
    const body = await drainStream('qwen3:8b', true);
    expect(body).toMatchObject({
      think: true,
      chat_template_kwargs: { enable_thinking: true },
    });
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('chat (non-streaming) also forwards thinking extras', async () => {
    lastBody = null;
    await chat(
      { ...cfg, baseUrl: capBase, providerId: 'thinking-chat-nonstream' },
      'qwen3:8b',
      [{ role: 'user', content: 'hi' }],
      { thinking: true },
    );
    expect(lastBody).toMatchObject({
      stream: false,
      think: true,
      chat_template_kwargs: { enable_thinking: true },
    });
  });
});

// ---------------------------------------------------------------------------
// #1453 — hosted DeepSeek (and similar OpenAI-compatible reasoners) put the
// thinking pass on `reasoning_content` / `delta.reasoning_content` and the
// visible answer on `content`. chat()/streamChat must return the answer, and
// Think-off must never dump the chain-of-thought into a completion.
// Local fake /v1 only — never a live vendor host.
// ---------------------------------------------------------------------------
describe('openai-compatible-client — DeepSeek reasoning_content (#1453)', () => {
  const REASONING = 'I should add 2 and 2.';
  const ANSWER = 'The answer is 4.';

  let dsSrv: Server;
  let dsBase: string;

  beforeAll(async () => {
    dsSrv = createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body) as { stream?: boolean };
          if (parsed.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('data: ' + JSON.stringify({
              choices: [{ delta: { reasoning_content: 'I should add ', content: null } }],
            }) + '\n\n');
            res.write('data: ' + JSON.stringify({
              choices: [{ delta: { reasoning_content: '2 and 2.', content: null } }],
            }) + '\n\n');
            res.write('data: ' + JSON.stringify({
              choices: [{ delta: { content: 'The answer is ' } }],
            }) + '\n\n');
            res.write('data: ' + JSON.stringify({
              choices: [{ delta: { content: '4.' } }],
            }) + '\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              choices: [{
                message: {
                  role: 'assistant',
                  content: ANSWER,
                  reasoning_content: REASONING,
                },
              }],
            }));
          }
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => dsSrv.listen(0, r));
    const { port } = dsSrv.address() as AddressInfo;
    dsBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => dsSrv.close(() => r())));

  async function drain(thinking?: boolean): Promise<string> {
    const out: string[] = [];
    for await (const c of streamChat(
      { ...cfg, baseUrl: dsBase, providerId: `ds-reasoner-${String(thinking)}` },
      'deepseek-reasoner',
      [{ role: 'user', content: '2+2?' }],
      undefined,
      thinking === undefined ? undefined : { thinking },
    )) {
      if (c.content) out.push(c.content);
    }
    return out.join('');
  }

  it('chat returns the visible answer after reasoning_content, not the CoT', async () => {
    const r = await chat(
      { ...cfg, baseUrl: dsBase, providerId: 'ds-chat-answer' },
      'deepseek-reasoner',
      [{ role: 'user', content: '2+2?' }],
    );
    expect(r).toBe(ANSWER);
    expect(r).not.toContain(REASONING);
  });

  it('streamChat returns the visible answer after reasoning_content deltas', async () => {
    const r = await drain();
    expect(r).toBe(ANSWER);
    expect(r).not.toContain('I should add');
  });

  it('Think-off chat never includes reasoning_content', async () => {
    const r = await chat(
      { ...cfg, baseUrl: dsBase, providerId: 'ds-chat-think-off' },
      'deepseek-reasoner',
      [{ role: 'user', content: '2+2?' }],
      { thinking: false },
    );
    expect(r).toBe(ANSWER);
    expect(r).not.toContain(REASONING);
  });

  it('Think-off streamChat never includes reasoning_content', async () => {
    const r = await drain(false);
    expect(r).toBe(ANSWER);
    expect(r).not.toContain('I should add');
    expect(r).not.toContain('<think>');
  });

  it('Think-on chat surfaces reasoning on the existing <think> path then the answer', async () => {
    const r = await chat(
      { ...cfg, baseUrl: dsBase, providerId: 'ds-chat-think-on' },
      'deepseek-reasoner',
      [{ role: 'user', content: '2+2?' }],
      { thinking: true },
    );
    expect(r).toContain(`<think>${REASONING}</think>`);
    expect(r.endsWith(ANSWER)).toBe(true);
  });

  it('Think-on streamChat surfaces reasoning_content as <think> then the answer', async () => {
    const r = await drain(true);
    expect(r).toContain('<think>');
    expect(r).toContain('I should add 2 and 2.');
    expect(r).toContain('</think>');
    expect(r.endsWith(ANSWER)).toBe(true);
  });
});

describe('openai-compatible-client — embeddings', () => {
  let embSrv: Server;
  let embBase: string;
  beforeAll(async () => {
    embSrv = createServer((req, res) => {
      if (req.url === '/v1/embeddings') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }, { embedding: [0.4, 0.5, 0.6] }] }));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => embSrv.listen(0, r));
    const { port } = embSrv.address() as AddressInfo;
    embBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => embSrv.close(() => r())));

  it('returns embedding arrays for an array input', async () => {
    const r = await generateEmbedding({ ...cfg, baseUrl: embBase }, 'bge-m3', ['a', 'b']);
    expect(r).toEqual([[0.1, 0.2, 0.3], [0.4, 0.5, 0.6]]);
  });
  it('wraps string input as single-element array', async () => {
    const r = await generateEmbedding({ ...cfg, baseUrl: embBase }, 'bge-m3', 'a');
    expect(r).toHaveLength(2);  // fake server returns both rows regardless
  });

  it('posts to a stored …/embeddings URL without appending /embeddings again', async () => {
    const r = await generateEmbedding(
      { ...cfg, baseUrl: `${embBase}/embeddings` },
      'bge-m3',
      ['a'],
    );
    expect(r).toEqual([[0.1, 0.2, 0.3], [0.4, 0.5, 0.6]]);
  });
});

// ─── #821 / #1185: HTTP error body must reach the thrown error as a field ───
// generateEmbedding used to throw `generateEmbedding HTTP 400` with the body
// folded into `.message` (or, pre-#821, discarded entirely), so
// `isContextLengthError` (embedding-service.ts) could never reliably match the
// oversized-input signal ("input length exceeds context length") without
// parsing prose. #1185 finishes the LlmHttpError conversion #1181 started for
// chat(): the body now lives on `.detail`, `.message` stays a bare
// `generateEmbedding HTTP <status>`, and `.bypassCircuitBreaker` is a typed
// field rather than a duck-typed property bolted onto a plain Error.
describe('openai-compatible-client — generateEmbedding surfaces HTTP error body (#821, #1185)', () => {
  let errSrv: Server;
  let errBase: string;
  beforeAll(async () => {
    errSrv = createServer((req, res) => {
      if (req.url === '/v1/embeddings') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'input length exceeds the context length' } }));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => errSrv.listen(0, r));
    const { port } = errSrv.address() as AddressInfo;
    errBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => errSrv.close(() => r())));

  it('throws LlmHttpError carrying the status and the body as fields', async () => {
    // Distinct providerId so this deliberate 400 does not trip a breaker shared
    // with the happy-path embedding tests.
    const err = await generateEmbedding(
      { ...cfg, providerId: 'emb-err-821', baseUrl: errBase }, 'bge-m3', ['too long'],
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).status).toBe(400);
    expect((err as LlmHttpError).detail).toMatch(/input length exceeds the context length/);
  });

  it('keeps the provider body out of the message', async () => {
    const err = await generateEmbedding(
      { ...cfg, providerId: 'emb-err-821-msg', baseUrl: errBase }, 'bge-m3', ['too long'],
    ).catch((e: unknown) => e);
    expect((err as Error).message).toBe('generateEmbedding HTTP 400');
    expect((err as Error).message).not.toMatch(/input length exceeds/);
  });

  // ─── #867: deterministic 400s must NOT trip the provider breaker ──────────
  // A context-length HTTP 400 proves the provider is reachable and healthy — it
  // is a client-input error, not an outage. Counting it as a breaker failure
  // means one oversized page can open the breaker after 3 consecutive batches,
  // which then aborts the whole embedding run (embedding-service.ts) and stalls
  // every dirty page behind the poison page. The breaker must stay CLOSED so the
  // oversized-batch-skip path can proceed.
  it('repeated 400 context-length errors do NOT trip the provider breaker (#867)', async () => {
    const providerId = 'emb-400-notrip-' + Math.random().toString(36).slice(2);
    invalidateBreaker(providerId);
    // Four consecutive 400s: one more than failureThreshold (3). Before the fix
    // the 4th call is short-circuited by an OPEN breaker (CircuitBreakerOpenError
    // → "temporarily unavailable"), which never reaches the server and does not
    // match /HTTP 400/.
    for (let i = 0; i < 4; i++) {
      await expect(
        generateEmbedding({ ...cfg, providerId, baseUrl: errBase }, 'bge-m3', ['too long']),
      ).rejects.toThrow(/HTTP 400/);
    }
    const { getProviderBreaker } = await import('../../../core/services/circuit-breaker.js');
    expect(getProviderBreaker(providerId).getStatus().state).toBe('CLOSED');
  });

  // #1185: the #867 behaviour above is now a typed field, not a duck-typed
  // property on a plain re-thrown Error — assert it directly on the instance.
  it('marks the typed error bypassCircuitBreaker on a 400 (#867)', async () => {
    const err = await generateEmbedding(
      { ...cfg, providerId: 'emb-err-821-bypass', baseUrl: errBase }, 'bge-m3', ['too long'],
    ).catch((e: unknown) => e);
    expect((err as LlmHttpError).bypassCircuitBreaker).toBe(true);
  });
});

// #1185: a non-400 embedding failure is a real outage signal and must NOT
// bypass the circuit breaker — only status 400 (a client-input error) does.
describe('openai-compatible-client — generateEmbedding non-400 errors do not bypass the breaker (#1185)', () => {
  let err500Srv: Server;
  let err500Base: string;
  beforeAll(async () => {
    err500Srv = createServer((req, res) => {
      if (req.url === '/v1/embeddings') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'internal error' } }));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => err500Srv.listen(0, r));
    const { port } = err500Srv.address() as AddressInfo;
    err500Base = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => err500Srv.close(() => r())));

  it('does not set bypassCircuitBreaker on a 500', async () => {
    const err = await generateEmbedding(
      { ...cfg, providerId: 'emb-500-nobypass', baseUrl: err500Base }, 'bge-m3', ['x'],
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).status).toBe(500);
    expect((err as LlmHttpError).bypassCircuitBreaker).toBe(false);
  });
});

// ─── #1154: chat() must surface the error body, not just the status ─────────
// The vision probe caches a `false` verdict for up to 30 days off a 400, and
// "does not accept image content" / "unsupported parameter `max_tokens`" /
// "context length exceeded" are all 400s. Only the body separates them.
describe('openai-compatible-client — chat surfaces the HTTP error body (#1154)', () => {
  let errSrv: Server;
  let errBase: string;
  let longBody: string;
  beforeAll(async () => {
    longBody = 'x'.repeat(2000);
    errSrv = createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          if (JSON.parse(body).model === 'long-error') {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end(longBody);
            return;
          }
          if (JSON.parse(body).model === 'empty-error') {
            res.writeHead(400); res.end();
            return;
          }
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model." },
          }));
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => errSrv.listen(0, r));
    const { port } = errSrv.address() as AddressInfo;
    errBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => errSrv.close(() => r())));

  it('throws LlmHttpError carrying the status and the body as fields', async () => {
    const err = await chat(
      { ...cfg, providerId: 'chat-err-1154', baseUrl: errBase }, 'm1', [{ role: 'user', content: 'hi' }],
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).status).toBe(400);
    expect((err as LlmHttpError).detail).toMatch(/Unsupported parameter/);
  });

  /**
   * The body is third-party text and `message` is client-visible —
   * `routes/knowledge/pages-tags.ts` answers `502 "Auto-tagging failed:
   * <message>"`. Keeping the body off `message` is what stops a provider's raw
   * error from reaching an authenticated user; it travels on `detail` instead.
   */
  it('keeps the provider body out of the message', async () => {
    const err = await chat(
      { ...cfg, providerId: 'chat-err-msg-1154', baseUrl: errBase }, 'm1', [{ role: 'user', content: 'hi' }],
    ).catch((e: unknown) => e);
    expect((err as Error).message).toBe('chat HTTP 400');
    expect((err as Error).message).not.toMatch(/Unsupported parameter/);
  });

  it('truncates a long body rather than carrying it whole', async () => {
    const err = await chat(
      { ...cfg, providerId: 'chat-err-long-1154', baseUrl: errBase }, 'long-error', [{ role: 'user', content: 'hi' }],
    ).catch((e: unknown) => e);
    expect((err as LlmHttpError).detail.length).toBeLessThanOrEqual(500);
    expect((err as LlmHttpError).detail).toMatch(/^x+$/);
  });

  it('leaves detail empty when the provider sends no body', async () => {
    const err = await chat(
      { ...cfg, providerId: 'chat-err-empty-1154', baseUrl: errBase }, 'empty-error', [{ role: 'user', content: 'hi' }],
    ).catch((e: unknown) => e);
    expect((err as LlmHttpError).detail).toBe('');
    expect((err as Error).message).toBe('chat HTTP 400');
  });
});

// ─── Queue wrapping ─────────────────────────────────────────────────────────
// Intentionally observing the llm-queue's `totalProcessed` counter rather than
// the concurrency-serialization approach from the spec: `llm-queue.ts`
// constructs its `pLimit` limiter at module import time, and `setConcurrency`
// mutates a module-level variable shared across all tests. Sequencing two
// parallel chats behind a concurrency=1 guard would leak a lower concurrency
// onto other tests via module-graph caching. Counting that `totalProcessed`
// increments after a `chat()` call directly exercises the contract (chat
// went through `enqueue`) without the brittleness of resetModules.
describe('openai-compatible-client — queue wrapping', () => {
  let qSrv: Server;
  let qBase: string;
  beforeAll(async () => {
    qSrv = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });
    await new Promise<void>((r) => qSrv.listen(0, r));
    const { port } = qSrv.address() as AddressInfo;
    qBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => qSrv.close(() => r())));

  it('non-streaming chat passes through enqueue() (increments totalProcessed)', async () => {
    const { getMetrics } = await import('./llm-queue.js');
    const before = getMetrics().totalProcessed;
    await chat({ ...cfg, baseUrl: qBase, providerId: 'queue-test' }, 'm', [{ role: 'user', content: 'hi' }]);
    expect(getMetrics().totalProcessed).toBe(before + 1);
  });

  it('streaming chat does NOT pass through enqueue() (totalProcessed unchanged)', async () => {
    const { getMetrics } = await import('./llm-queue.js');
    const sseSrv = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'x' } }] }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((r) => sseSrv.listen(0, r));
    const { port } = sseSrv.address() as AddressInfo;
    const sseBase = `http://127.0.0.1:${port}/v1`;
    try {
      const before = getMetrics().totalProcessed;
      for await (const _ of streamChat({ ...cfg, baseUrl: sseBase, providerId: 'stream-test' }, 'm', [{ role: 'user', content: 'hi' }])) {
        void _;
      }
      expect(getMetrics().totalProcessed).toBe(before);
    } finally {
      await new Promise<void>((r) => sseSrv.close(() => r()));
    }
  });
});

// ─── Circuit-breaker wrapping ───────────────────────────────────────────────
describe('openai-compatible-client — per-provider circuit breaker', () => {
  let failSrv: Server;
  let failBase: string;
  let hits = 0;
  beforeAll(async () => {
    failSrv = createServer((_req, res) => {
      hits++;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'boom' }));
    });
    await new Promise<void>((r) => failSrv.listen(0, r));
    const { port } = failSrv.address() as AddressInfo;
    failBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => failSrv.close(() => r())));

  it('opens after 3 failures and short-circuits the 4th call without fetching', async () => {
    const providerId = 'breaker-open-' + Math.random().toString(36).slice(2);
    invalidateBreaker(providerId); // ensure a clean breaker
    hits = 0;
    const bad: ProviderConfig = { ...cfg, baseUrl: failBase, providerId };

    // 3 failing calls should all reach the server (breaker closed -> open)
    for (let i = 0; i < 3; i++) {
      await expect(chat(bad, 'm', [{ role: 'user', content: 'hi' }])).rejects.toThrow();
    }
    expect(hits).toBe(3);

    // 4th call must be short-circuited by the open breaker (no new fetch)
    await expect(chat(bad, 'm', [{ role: 'user', content: 'hi' }])).rejects.toThrow(/temporarily unavailable|CircuitBreaker/i);
    expect(hits).toBe(3);
  });

  it('keeps separate state per providerId', async () => {
    const openId = 'breaker-iso-open-' + Math.random().toString(36).slice(2);
    const freshId = 'breaker-iso-fresh-' + Math.random().toString(36).slice(2);
    invalidateBreaker(openId);
    invalidateBreaker(freshId);
    const openCfg: ProviderConfig = { ...cfg, baseUrl: failBase, providerId: openId };

    // Trip the breaker for `openId`
    for (let i = 0; i < 3; i++) {
      await expect(chat(openCfg, 'm', [{ role: 'user', content: 'hi' }])).rejects.toThrow();
    }

    // The other provider's breaker must be untouched: its fetch still hits the
    // (failing) server rather than being short-circuited.
    const hitsBefore = hits;
    const freshCfg: ProviderConfig = { ...cfg, baseUrl: failBase, providerId: freshId };
    await expect(chat(freshCfg, 'm', [{ role: 'user', content: 'hi' }])).rejects.toThrow(/chat HTTP 500/);
    expect(hits).toBeGreaterThan(hitsBefore);
  });
});

// ─── generateEmbedding passes through enqueue (parity with chat) ────────────
describe('openai-compatible-client — generateEmbedding queue wrapping', () => {
  let embQSrv: Server;
  let embQBase: string;
  beforeAll(async () => {
    embQSrv = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }));
    });
    await new Promise<void>((r) => embQSrv.listen(0, r));
    const { port } = embQSrv.address() as AddressInfo;
    embQBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => embQSrv.close(() => r())));

  it('generateEmbedding passes through enqueue() (increments totalProcessed)', async () => {
    const { getMetrics } = await import('./llm-queue.js');
    const before = getMetrics().totalProcessed;
    await generateEmbedding(
      { ...cfg, baseUrl: embQBase, providerId: 'embed-queue-test' },
      'bge-m3',
      'hello',
    );
    expect(getMetrics().totalProcessed).toBe(before + 1);
  });
});

// ─── Queue-full vs. breaker-open error-type disambiguation (RED #4) ─────────
// With concurrency=1 + maxQueueDepth=1, 3 concurrent calls hit different
// rejection paths:
//   - slot 1: runs
//   - slot 2: queued (pending === 1)
//   - slot 3: pending >= maxQueueDepth → QueueFullError (NOT
//     CircuitBreakerOpenError — the breaker is still CLOSED).
// This proves the two error types do not get conflated at the client-layer.
describe('openai-compatible-client — queue-full vs breaker-open disambiguation', () => {
  let slowSrv: Server;
  let slowBase: string;
  beforeAll(async () => {
    slowSrv = createServer((_req, res) => {
      // 200ms delay so concurrent calls actually contend for the single slot.
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
      }, 200);
    });
    await new Promise<void>((r) => slowSrv.listen(0, r));
    const { port } = slowSrv.address() as AddressInfo;
    slowBase = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((r) => slowSrv.close(() => r())));

  it('rejects the overflow call with QueueFullError (not CircuitBreakerOpenError)', async () => {
    const { setConcurrency, setMaxQueueDepth, getMetrics, QueueFullError } = await import('./llm-queue.js');
    const { CircuitBreakerOpenError } = await import('../../../core/services/circuit-breaker.js');

    // Snapshot current queue config so we can restore it and avoid leaking
    // tight limits onto subsequent tests in the same file.
    const originalConcurrency = getMetrics().concurrency;
    const originalMaxQueueDepth = getMetrics().maxQueueDepth;

    setConcurrency(1);
    setMaxQueueDepth(1);

    const providerId = 'queue-full-' + Math.random().toString(36).slice(2);
    invalidateBreaker(providerId); // ensure clean/closed breaker
    const cfgOverflow: ProviderConfig = { ...cfg, baseUrl: slowBase, providerId };

    try {
      const p1 = chat(cfgOverflow, 'm', [{ role: 'user', content: '1' }]);
      const p2 = chat(cfgOverflow, 'm', [{ role: 'user', content: '2' }]);
      // p3 should reject immediately with QueueFullError (breaker still CLOSED).
      await expect(chat(cfgOverflow, 'm', [{ role: 'user', content: '3' }]))
        .rejects.toBeInstanceOf(QueueFullError);
      // Anchor the overflow identity with BOTH a positive and a negative
      // assertion. The positive half pins the concrete error class so a
      // silent rename of QueueFullError can't regress the overflow path; the
      // negative half guarantees the two error paths don't get conflated
      // (i.e. overflow is NOT misreported as breaker-open).
      await expect(chat(cfgOverflow, 'm', [{ role: 'user', content: '4' }]))
        .rejects.toBeInstanceOf(QueueFullError);
      await expect(chat(cfgOverflow, 'm', [{ role: 'user', content: '5' }]))
        .rejects.not.toBeInstanceOf(CircuitBreakerOpenError);

      // Drain the in-flight calls so afterAll can cleanly close the server.
      await Promise.all([p1, p2]);
    } finally {
      setConcurrency(originalConcurrency);
      setMaxQueueDepth(originalMaxQueueDepth);
    }
  });
});
