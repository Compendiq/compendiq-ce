/**
 * First-run setup wizard endpoints.
 *
 * These endpoints power the initial setup flow when Compendiq is deployed for
 * the first time. They allow detecting whether setup is complete, creating the
 * initial admin account, and testing LLM connectivity before persisting config.
 */

import { FastifyInstance, FastifyRequest } from 'fastify';

function isCookieSecure(request: FastifyRequest): boolean {
  if (process.env.COOKIE_SECURE !== undefined) {
    return process.env.COOKIE_SECURE === 'true';
  }
  const proto = request.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0]?.trim() === 'https';
  }
  return process.env.NODE_ENV === 'production' && request.protocol === 'https';
}
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { query } from '../../core/db/postgres.js';
import { createSetupAdministrator } from '../../core/services/account-bootstrap-service.js';
import { realAdminExists } from '../../core/services/registration-policy-service.js';
import { LLM_HEALTH_TIMEOUT_MS } from './health.js';
import {
  generateAccessToken,
  generateRefreshToken,
} from '../../core/plugins/auth.js';
import { logAuditEvent } from '../../core/services/audit-service.js';
import {
  checkHealth as providerCheckHealth,
  listModels as providerListModels,
  type ProviderConfig,
} from '../../domains/llm/services/openai-compatible-client.js';
import { normalizeBaseUrl } from '../../domains/llm/services/llm-provider-service.js';
import { decryptPat } from '../../core/utils/crypto.js';
import {
  validateUrlSyntaxAndProtocol,
  SsrfError,
} from '../../core/utils/ssrf-guard.js';
import { logger } from '../../core/utils/logger.js';
import { databaseUnavailableAnswers } from './database-unavailable.js';

const SALT_ROUNDS = 12;
const REFRESH_COOKIE = 'kb_refresh';
const REFRESH_MAX_AGE = 7 * 24 * 60 * 60; // 7 days in seconds

import { getRateLimits } from '../../core/services/rate-limit-service.js';
// Rate limit config for setup endpoints (uses auth category — both are security-sensitive)
const SETUP_RATE_LIMIT = { config: { rateLimit: { max: async () => (await getRateLimits()).auth.max, timeWindow: '1 minute' } } };
const SETUP_STATUS_RATE_LIMIT = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

// ─── Validation schemas ───────────────────────────────────────────────────

const SetupAdminSchema = z.object({
  username: z.string().min(3).max(50),
  password: z.string().min(8).max(128),
});

const LlmTestSchema = z.object({
  provider: z.enum(['ollama', 'openai']),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().optional(),
  model: z.string().optional(),
});

// ─── Routes ───────────────────────────────────────────────────────────────

export async function setupRoutes(fastify: FastifyInstance) {
  const { orDatabaseUnavailable } = databaseUnavailableAnswers(fastify);

  /**
   * GET /api/health/setup-status
   *
   * Public endpoint (no auth required) that reports whether the first-run
   * setup has been completed. The frontend uses this on every app mount to
   * decide whether to show the setup wizard or the normal UI.
   */
  fastify.get('/health/setup-status', SETUP_STATUS_RATE_LIMIT, async () => {
    // The two required reads answer the unmarked 503 when they get or keep no
    // connection (#2154); the LLM probe below stays best effort.
    const [adminExists, confluenceResult] = await Promise.all([
      orDatabaseUnavailable('setup status admin read', () => realAdminExists()),
      orDatabaseUnavailable('setup status pages read', () =>
        query<{ count: string }>('SELECT COUNT(*) AS count FROM pages WHERE source = $1 LIMIT 1', ['confluence'])),
    ]);

    // Fail-open for the unauthenticated setup status endpoint: if the pages
    // query somehow returns no rows, treat Confluence as unconfigured.
    const confluenceConnected = parseInt(confluenceResult.rows[0]?.count ?? '0', 10) > 0;

    // Check LLM health — best-effort, don't let it fail the whole response.
    // Uses the currently default provider from `llm_providers` (if any).
    let llmConnected = false;
    try {
      const row = await query<{
        base_url: string; api_key: string | null;
        auth_type: 'bearer' | 'none'; verify_ssl: boolean;
      }>(
        `SELECT id, base_url, api_key, auth_type, verify_ssl
         FROM llm_providers WHERE is_default = TRUE LIMIT 1`,
      );
      const p = row.rows[0];
      if (p) {
        let apiKey: string | null = null;
        try { apiKey = p.api_key ? decryptPat(p.api_key) : null; } catch { /* treat as no key */ }
        const cfg: ProviderConfig = {
          providerId: 'bootstrap',
          baseUrl: p.base_url,
          apiKey,
          authType: p.auth_type,
          verifySsl: p.verify_ssl,
        };
        const health = await Promise.race([
          providerCheckHealth(cfg),
          new Promise<{ connected: false }>((_, reject) =>
            setTimeout(() => reject(new Error('timeout')), LLM_HEALTH_TIMEOUT_MS),
          ),
        ]);
        llmConnected = health.connected;
      }
    } catch {
      // llmConnected remains false
    }

    return {
      setupComplete: adminExists,
      steps: {
        admin: adminExists,
        llm: llmConnected,
        confluence: confluenceConnected,
      },
    };
  });

  /**
   * POST /api/setup/admin
   *
   * Creates the initial admin account. Only works when no admin user exists
   * yet. Returns JWT tokens so the wizard can proceed to authenticated steps.
   */
  fastify.post('/setup/admin', SETUP_RATE_LIMIT, async (request, reply) => {
    const body = SetupAdminSchema.parse(request.body);

    const passwordHash = await bcrypt.hash(body.password, SALT_ROUNDS);

    try {
      // A connection failure (including one lost at COMMIT, when the
      // administrator may exist) is the unmarked 503 (#2154).
      const user = await orDatabaseUnavailable('setup administrator insert', () =>
        createSetupAdministrator(body.username, passwordHash));
      if (!user) {
        throw fastify.httpErrors.conflict('Admin account already exists');
      }

      const accessToken = await generateAccessToken({
        sub: user.id,
        username: user.username,
        role: 'admin',
      });
      const { token: refreshToken } = await orDatabaseUnavailable('setup refresh-token insert', () =>
        generateRefreshToken({
          sub: user.id,
          username: user.username,
          role: 'admin',
        }));

      await logAuditEvent(user.id, 'REGISTER', 'user', user.id, {
        username: user.username,
        source: 'setup-wizard',
      }, request);

      logger.info({ userId: user.id, username: user.username }, 'Admin account created via setup wizard');

      reply
        .setCookie(REFRESH_COOKIE, refreshToken, {
          httpOnly: true,
          secure: isCookieSecure(request),
          sameSite: 'lax',
          path: '/api/auth',
          maxAge: REFRESH_MAX_AGE,
        })
        .status(201)
        .send({
          accessToken,
          user: { id: user.id, username: user.username, role: user.role },
        });
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as { code: string }).code === '23505') {
        throw fastify.httpErrors.conflict('Username already taken');
      }
      throw err;
    }
  });

  /**
   * POST /api/setup/llm-test
   *
   * Tests LLM connectivity without persisting any configuration.
   *
   * Requires ADMIN (issue #736): the wizard creates and signs in the admin
   * (POST /setup/admin returns tokens) before this step ever runs, so the
   * legitimate first-run caller always holds the admin role. Post-setup it
   * is an admin-only action (wizard rerun / resume). Without this gate any
   * self-registered user could use the reflected connect/HTTP errors as a
   * blind SSRF oracle for internal network recon (CWE-918).
   */
  fastify.post('/setup/llm-test', {
    preHandler: [fastify.authenticate, fastify.requireAdmin],
  }, async (request) => {
    const body = LlmTestSchema.parse(request.body);

    // Store as typed. Bare hosts get /v1; a pasted /v1/embeddings path is kept.
    let baseUrl = (body.baseUrl ?? '').trim();
    if (!baseUrl) {
      baseUrl = body.provider === 'openai' ? 'https://api.openai.com/v1' : 'http://localhost:11434/v1';
    } else {
      baseUrl = normalizeBaseUrl(baseUrl);
    }

    // SSRF guard (issue #736) — same EFFECTIVE policy as the admin
    // LLM-provider routes (`routes/llm/llm-providers.ts`): an authenticated
    // admin pastes a URL and we trust the host, so only URL syntax and the
    // HTTP(S)-protocol restriction are enforced. Private-network endpoints
    // (local Ollama, LAN LM Studio, on-prem vLLM — including the wizard's
    // localhost default) must pass; `requireAdmin` is the real control.
    //
    // The admin routes get that policy by allowlisting before validating —
    // correct there because the origin is persisted. Nothing is persisted
    // here, so the probe validates NON-MUTATINGLY instead of round-tripping
    // the process-global allowlist. A previous revision did add/validate/
    // revoke and (a) transiently exempted the origin for every other flow
    // on this pod for the probe's full duration, and (b) raced concurrent
    // admin provider writes for the same origin: their `addAllowedBaseUrl`
    // no-ops on a present entry (no pub/sub broadcast), then this route's
    // revoke stripped the persisted provider's allowlist entry until
    // restart (PR #751 review follow-up).
    try {
      validateUrlSyntaxAndProtocol(baseUrl);
    } catch (err) {
      if (err instanceof SsrfError) {
        logger.debug({ provider: body.provider, error: err.message }, 'LLM connection test blocked by SSRF guard');
        return { success: false, error: err.message, models: [] };
      }
      throw err;
    }

    const cfg: ProviderConfig = {
      providerId: 'setup-wizard',
      baseUrl,
      apiKey: body.apiKey ?? null,
      authType: body.apiKey ? 'bearer' : 'none',
      verifySsl: true,
    };

    try {
      const [health, models] = await Promise.all([
        providerCheckHealth(cfg),
        providerListModels(cfg).catch(() => []),
      ]);

      return {
        success: health.connected,
        error: health.error,
        models: models.map((m) => ({ name: m.name, size: 0 })),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection test failed';
      logger.debug({ err, provider: body.provider }, 'LLM connection test failed');
      return {
        success: false,
        error: message,
        models: [],
      };
    }
  });
}
