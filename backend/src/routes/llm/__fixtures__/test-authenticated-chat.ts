import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../../app.js';
import { query } from '../../../core/db/postgres.js';
import { generateAccessToken } from '../../../core/plugins/auth.js';
import { setupTestDb, teardownTestDb } from '../../../test-db-helper.js';

/** Real JWT, app listener and chat assignment; only the upstream HTTP peer is synthetic. */
export class AuthenticatedChatFixture {
  app!: FastifyInstance;
  provider!: Server;
  providerId!: string;
  private readonly userIds: string[] = [];
  private prior?: { provider_id: string | null; model: string | null };

  async start(handleRequest: RequestListener) {
    await setupTestDb();
    this.provider = createServer(handleRequest);
    this.provider.listen(0, '127.0.0.1');
    await once(this.provider, 'listening');
    const port = (this.provider.address() as AddressInfo).port;
    const name = `audit-${randomUUID()}`;
    this.providerId = (await query<{ id: string }>(
      `INSERT INTO llm_providers (name, base_url, auth_type, default_model) VALUES ($1, $2, 'none', 'synthetic') RETURNING id`,
      [name, `http://127.0.0.1:${port}/v1`],
    )).rows[0]!.id;
    this.prior = (await query<{ provider_id: string | null; model: string | null }>(
      `SELECT provider_id, model FROM llm_usecase_assignments WHERE usecase = 'chat'`,
    )).rows[0];
    await query(`INSERT INTO llm_usecase_assignments (usecase, provider_id, model) VALUES ('chat', $1, 'synthetic')
      ON CONFLICT (usecase) DO UPDATE SET provider_id = EXCLUDED.provider_id, model = EXCLUDED.model`, [this.providerId]);
    this.app = await buildApp();
    await this.app.listen({ host: '127.0.0.1', port: 0 });
  }

  async createUser() {
    const username = `audit-user-${randomUUID()}`;
    const userId = (await query<{ id: string }>(
      `INSERT INTO users (username, password_hash, role) VALUES ($1, 'fakehash', 'admin') RETURNING id`, [username],
    )).rows[0]!.id;
    this.userIds.push(userId); // Own the row even if settings or token creation fails.
    await query('INSERT INTO user_settings (user_id) VALUES ($1)', [userId]);
    const token = await generateAccessToken({ sub: userId, username, role: 'admin' });
    return { userId, token };
  }

  async close(requestKeys: string[] = []) {
    // Redis must still be connected for DEL, and SQL must still be connected
    // to restore the chat assignment. Keep that order without short-circuiting.
    const errors: unknown[] = [];
    const attempt = async (cleanup: () => Promise<unknown>) => {
      try { await cleanup(); } catch (error) { errors.push(error); }
    };
    if (this.provider?.listening) await attempt(async () => {
      const closed = once(this.provider, 'close');
      this.provider.close();
      this.provider.closeAllConnections();
      await closed;
    });
    if (this.app) {
      const keys = [...requestKeys, ...this.userIds.flatMap((id) => [
        `llm:streams:${id}`, `rbac:admin:${id}`, `rbac:global:${id}`, `rbac:spaces:${id}`,
      ])];
      if (keys.length) await attempt(() => this.app.redis.del(keys));
      await attempt(() => this.app.close());
    }
    if (this.providerId) await attempt(async () => {
      if (this.prior) {
        await query(`UPDATE llm_usecase_assignments SET provider_id = $1, model = $2 WHERE usecase = 'chat' AND provider_id = $3`,
          [this.prior.provider_id, this.prior.model, this.providerId]);
      } else {
        await query(`DELETE FROM llm_usecase_assignments WHERE usecase = 'chat' AND provider_id = $1`, [this.providerId]);
      }
      // Only remove our provider after restoring the assignment it replaced.
      await query('DELETE FROM llm_providers WHERE id = $1', [this.providerId]);
    });
    if (this.userIds.length) {
      await attempt(() => query('DELETE FROM llm_audit_log WHERE user_id = ANY($1)', [this.userIds]));
      await attempt(() => query('DELETE FROM users WHERE id = ANY($1)', [this.userIds]));
    }
    await attempt(teardownTestDb);
    if (errors.length) throw new AggregateError(errors, 'Authenticated chat fixture cleanup failed');
  }
}
