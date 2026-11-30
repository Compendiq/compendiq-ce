import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { query } from '../../core/db/postgres.js';
import { IMPROVE_CONVERTER_VERSION } from '../../core/services/content-converter.js';
import { logger } from '../../core/utils/logger.js';
import { buildLlmCacheKey } from '../../domains/llm/services/llm-cache.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import { AuthenticatedChatFixture } from './__fixtures__/test-authenticated-chat.js';

describe('client disconnect before provider headers (#2022)', () => {
  const fixture = new AuthenticatedChatFixture();
  let calls = 0;
  const keysToClean: string[] = [];

  beforeAll(async () => {
    expect(await isRedisAvailable(), 'stream accounting requires real Redis').toBe(true);
    await fixture.start(() => { calls++; }); // Never send headers or body.
  }, 60_000);

  afterAll(() => fixture.close(keysToClean));

  it.each(['generate', 'improve'] as const)('%s cancels the upstream request without publishing a result', async (action) => {
    const { app, provider, providerId } = fixture;
    const { userId, token } = await fixture.createUser();
    let pageId: number | undefined;
    if (action === 'improve') {
      pageId = (await query<{ id: number }>(
        `INSERT INTO pages (title, source, visibility, created_by_user_id, owner_id)
         VALUES ('Held headers', 'standalone', 'private', $1, $1) RETURNING id`, [userId],
      )).rows[0]!.id;
      onTestFinished(async () => { await query('DELETE FROM pages WHERE id = $1', [pageId]); });
    }
    const callsBefore = calls;
    const prompt = `${action} ${randomUUID()}`;
    const content = `<p>${prompt}</p>`;
    const payload = action === 'generate' ? { prompt } : { pageId: String(pageId), content, type: 'grammar' };
    const slot = `llm:streams:${userId}`;
    const improvement = () => query<{ id: string; status: string; improved_content: string }>(
      'SELECT id, status, improved_content FROM llm_improvements WHERE user_id = $1 AND page_id = $2', [userId, pageId],
    );
    const client = httpRequest({
      host: '127.0.0.1', port: (app.server.address() as AddressInfo).port,
      method: 'POST', path: `/api/llm/${action}`, agent: false,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    });
    client.on('error', () => { /* The test destroys this socket. */ });
    try {
      const startup = { signal: AbortSignal.timeout(5_000) };
      const arrival = once(provider, 'request', startup);
      client.end(JSON.stringify(payload));
      const [request, response] = await arrival as [IncomingMessage, ServerResponse];
      let raw = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { raw += chunk; });
      await once(request, 'end', startup);
      expect([request.method, request.url]).toEqual(['POST', '/v1/chat/completions']);
      const body = JSON.parse(raw);
      expect(body).toMatchObject({ model: 'synthetic', stream: true, messages: [
        { role: 'system', content: expect.any(String) }, { role: 'user', content: prompt },
      ] });
      const variant = action === 'improve'
        ? `improve-accept:${IMPROVE_CONVERTER_VERSION}:${createHash('sha256').update(content).digest('hex')}`
        : undefined;
      const key = buildLlmCacheKey(body.model, body.messages[0].content, prompt, providerId, { variant });
      const lock = `llm:lock:${key}`;
      keysToClean.push(key, lock);
      expect(await app.redis.exists(lock)).toBe(1);
      expect(await app.redis.get(slot)).toBe('1');
      const before = action === 'improve' ? (await improvement()).rows : [];
      if (action === 'improve') expect(before).toEqual([{ id: expect.anything(), status: 'streaming', improved_content: '' }]);

      expect(response.destroyed).toBe(false);
      // The watchdog fails a missing close. Only the event timestamp is used
      // for the latency assertion, not a timeout or polling interval.
      const closed = once(response, 'close', { signal: AbortSignal.timeout(5_000) }).then(() => performance.now());
      const departed = performance.now();
      client.destroy();
      const closeDelayMs = (await closed) - departed;
      logger.info({ action, closeDelayMs }, '#2022 provider closed before headers');
      expect(response.headersSent).toBe(false);
      expect(response.writableFinished).toBe(false);
      expect(closeDelayMs).toBeLessThanOrEqual(100);

      // Slot release is the route's outermost finally, after the cache, lock
      // and durable improvement decisions. Audit persistence is asynchronous.
      await vi.waitFor(async () => expect(await app.redis.get(slot)).toBe('0'), { timeout: 5_000 });
      expect(await app.redis.exists([key, lock])).toBe(0);
      await vi.waitFor(async () => {
        const audit = await query('SELECT status, error_message FROM llm_audit_log WHERE user_id = $1 AND action = $2', [userId, action]);
        expect(audit.rows).toEqual([{ status: 'error', error_message: 'Client disconnected' }]);
      }, { timeout: 5_000 });
      if (action === 'improve') {
        expect((await improvement()).rows).toEqual([{ id: before[0]!.id, status: 'cancelled', improved_content: '' }]);
      }
      expect(calls - callsBefore).toBe(1);
    } finally {
      client.destroy();
      provider.closeAllConnections(); // Unstick a broken route; never satisfy the close assertion via cleanup.
    }
  }, 30_000);
});
