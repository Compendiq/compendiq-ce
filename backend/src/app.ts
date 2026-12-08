import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import compress from '@fastify/compress';
import websocket from '@fastify/websocket';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import cookie from '@fastify/cookie';
import sensible from '@fastify/sensible';
import multipart from '@fastify/multipart';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import correlationIdPlugin from './core/plugins/correlation-id.js';
import authPlugin from './core/plugins/auth.js';
import redisPlugin from './core/plugins/redis.js';
// Foundation routes
import { healthRoutes } from './routes/foundation/health.js';
import { healthApiRoutes, healthApiAdminRoutes } from './routes/foundation/health-api.js';
import { authRoutes } from './routes/foundation/auth.js';
import { loginPageConfigRoutes } from './routes/foundation/login-page-config.js';
import { settingsRoutes } from './routes/foundation/settings.js';
import { adminRoutes } from './routes/foundation/admin.js';
import { adminEmbeddingLocksRoutes } from './routes/foundation/admin-embedding-locks.js';
import { adminBodyTextBackfillRoutes } from './routes/foundation/admin-body-text-backfill.js';
import { adminIpAllowlistRoutes } from './routes/foundation/admin-ip-allowlist.js';
import { adminBackupRoutes } from './routes/foundation/admin-backup.js';
import { backupDownloadRoutes } from './routes/foundation/backup-download.js';
import { rbacRoutes } from './routes/foundation/rbac.js';
import { adminUsersRoutes } from './routes/foundation/admin-users.js';
import { pageWriteRecoveryRoutes } from './routes/foundation/page-write-recovery.js';
import { aiPolicyActivationRoutes } from './routes/foundation/ai-policy-activation.js';
// Confluence routes
import { spacesRoutes } from './routes/confluence/spaces.js';
import { syncRoutes } from './routes/confluence/sync.js';
import { attachmentRoutes } from './routes/confluence/attachments.js';
import { attachmentSweepRoutes } from './routes/confluence/attachments-sweep.js';
// LLM routes
import { llmImproveRoutes } from './routes/llm/llm-improve.js';
import { llmGenerateRoutes } from './routes/llm/llm-generate.js';
import { llmSummarizeRoutes } from './routes/llm/llm-summarize.js';
import { llmDiagramRoutes } from './routes/llm/llm-diagram.js';
import { llmQualityRoutes } from './routes/llm/llm-quality.js';
import { llmAskRoutes } from './routes/llm/llm-ask.js';
import { llmConversationRoutes } from './routes/llm/llm-conversations.js';
import { llmEmbeddingRoutes } from './routes/llm/llm-embeddings.js';
import { llmModelRoutes } from './routes/llm/llm-models.js';
import { llmAdminRoutes } from './routes/llm/llm-admin.js';
import { llmProviderRoutes } from './routes/llm/llm-providers.js';
import { llmUsecaseRoutes } from './routes/llm/llm-usecases.js';
import { llmEmbeddingReembedRoutes } from './routes/llm/llm-embedding-reembed.js';
import { llmEmbeddingProbeRoutes } from './routes/llm/llm-embedding-probe.js';
import { llmEmbeddingShadowRoutes } from './routes/llm/llm-embedding-shadow.js';
import { llmImageAnalysisRoutes } from './routes/llm/llm-image-analysis.js';
import { llmPageImageAnalysesRoutes } from './routes/llm/llm-page-image-analyses.js';
import { llmInlineCompletionRoutes } from './routes/llm/llm-inline-completion.js';
import { llmClientAssetRoutes } from './routes/llm/llm-client-assets.js';
import { llmClientAssetAdminRoutes } from './routes/llm/llm-client-assets-admin.js';
import { extractDocumentRoutes } from './routes/llm/extract-document.js';
import { prepareImageRoutes } from './routes/llm/prepare-image.js';
// Knowledge routes
import { pagesCrudRoutes } from './routes/knowledge/pages-crud.js';
import { pagesIconRoutes } from './routes/knowledge/pages-icon.js';
import { pagesRelocateRoutes } from './routes/knowledge/pages-relocate.js';
import { pagesPresenceRoutes } from './routes/knowledge/pages-presence.js';
import { pagesCollabRoutes } from './routes/knowledge/pages-collab.js';
import { pagesBulkProgressRoutes } from './routes/knowledge/pages-bulk-progress.js';
import { pagesVersionRoutes } from './routes/knowledge/pages-versions.js';
import { pagesTagRoutes } from './routes/knowledge/pages-tags.js';
import { pagesEmbeddingRoutes } from './routes/knowledge/pages-embeddings.js';
import { pagesConnectionRoutes } from './routes/knowledge/pages-connections.js';
import { pagesDuplicateRoutes } from './routes/knowledge/pages-duplicates.js';
import { pinnedPagesRoutes } from './routes/knowledge/pinned-pages.js';
import { analyticsRoutes } from './routes/knowledge/analytics.js';
import { pageBaselineRoutes } from './routes/knowledge/page-baselines.js';
import { knowledgeAdminRoutes } from './routes/knowledge/knowledge-admin.js';
import { templateRoutes } from './routes/knowledge/templates.js';
import { pagesExportRoutes } from './routes/knowledge/pages-export.js';
import { commentsRoutes } from './routes/knowledge/comments.js';
import { pagesImportRoutes } from './routes/knowledge/pages-import.js';
import { contentAnalyticsRoutes } from './routes/knowledge/content-analytics.js';
import { verificationRoutes } from './routes/knowledge/verification.js';
import { notificationRoutes } from './routes/foundation/notifications.js';
import { setupRoutes } from './routes/foundation/setup.js';
import { searchRoutes } from './routes/knowledge/search.js';
import { localSpacesRoutes } from './routes/knowledge/local-spaces.js';
import { localAttachmentsRoutes } from './routes/knowledge/local-attachments.js';
import { notionRoutes } from './routes/knowledge/notion.js';

import { ZodError } from 'zod';
import { trackError } from './core/services/error-tracker.js';
import { logger } from './core/utils/logger.js';
import { APP_VERSION } from './core/utils/version.js';
import { loadEnterprisePlugin, setCurrentLicense } from './core/enterprise/loader.js';
import { bootstrapLlmProviders } from './domains/llm/services/llm-provider-bootstrap.js';
import { bootstrapSsrfAllowlist } from './domains/confluence/services/sync-service.js';
import { registerOrdinaryPageWriteReconcilers } from './domains/confluence/services/ordinary-page-write-reconciler.js';
import { registerPageRelocateReconciler } from './domains/knowledge/services/page-relocate-service.js';
import { registerCollabCommitIntentReconciler } from './domains/confluence/services/collab-commit-intent-reconciler.js';
import { registerKnowledgeRelationshipProducers } from './domains/knowledge/services/relationship-producers.js';
import { initSsrfAllowlistBus } from './core/services/ssrf-allowlist-bus.js';
import { initPresenceBus } from './core/services/presence-service.js';
import { createShutdownStreamRegistry } from './core/services/shutdown-streams.js';
import { initCollabBus, initCollabLifecycleBus } from './core/services/collab-room-service.js';
import { initCollabFlag } from './core/services/collab-flag.js';
import { initCacheBus, close as closeCacheBus } from './core/services/redis-cache-bus.js';
import { initUserSecurityCacheBus } from './core/services/user-security-cache.js';
import { subscribeSmtpConfigReload } from './core/services/email-service.js';
import { initProviderCacheBus } from './domains/llm/services/cache-bus.js';
import {
  initPageBaselineMaintenance,
  PageBaselineError,
} from './core/services/page-baseline-service.js';
import {
  initPageBaselineOutbox,
} from './core/services/page-baseline-outbox.js';
import { getPageWriterRuntimeId, PageWriteError, SYNC_CONFLICT_PENDING_CODE } from './core/services/page-write-admission.js';
import { ConfluenceStorageRefusedError } from './core/services/confluence-storage-reader.js';
import { PageSubtreeFrozenError } from './core/services/page-subtree.js';
import { registerPageBaselineEnforcementReadiness } from './core/services/page-baseline-governance.js';
import {
  loadAiPolicyActivation,
  registerAiPolicyActivationReadiness,
  stopAiPolicyActivation,
  warnIfAiPolicyEnforcementEnvSet,
} from './core/services/ai-policy-activation.js';
import { isAiPolicyRuntimeGuardError } from './core/services/ai-policy-runtime-guard.js';
import { registerLegacyClientGuard } from './core/plugins/legacy-client-guard.js';
import { buildTrustProxyFn } from './core/utils/trusted-proxy.js';
import {
  initIpAllowlistService,
  loadTrustedProxiesFromAdminSettings,
} from './core/services/ip-allowlist-service.js';
import ipAllowlistHook from './core/plugins/ip-allowlist-hook.js';
import { initSyncConflictPolicyService } from './core/services/sync-conflict-policy-service.js';
import { initLlmQueueSettings } from './core/services/admin-settings-service.js';
import { initLlmQueueClusterCoordination } from './domains/llm/services/llm-queue.js';
import { setLlmAuditHook } from './domains/llm/services/llm-audit-hook.js';
import { defaultLlmAuditWriter } from './domains/llm/services/llm-audit-default-writer.js';
import { ENTERPRISE_FEATURES } from './core/enterprise/features.js';
import {
  COLLAB_WS_PROTOCOL,
  ClientInferenceOrgPolicySchema,
  CollabCommitConflictSaveOutcomeSchema,
  INACTIVE_CLIENT_INFERENCE_ORG_POLICY,
  LOGOUT_ACCOUNT_MISMATCH_CODE,
  LOGOUT_BUSY_CODE,
  REFRESH_BUSY_CODE,
  type OidcConfig,
} from '@compendiq/contracts';

export async function buildApp() {
  // v0.4 epic §3.4 — replace the previous blanket `trustProxy: true` with a
  // CIDR-bounded function. Default when the IP-allowlist feature is off /
  // unconfigured: loopback only (127.0.0.1/32, ::1/128). Deployments behind
  // a non-loopback reverse proxy must populate `trusted_proxies` in
  // admin_settings explicitly — see CHANGELOG entry for v0.4 for migration.
  const trustedProxies = await loadTrustedProxiesFromAdminSettings();
  await getPageWriterRuntimeId();
  registerOrdinaryPageWriteReconcilers();
  registerPageRelocateReconciler();
  registerCollabCommitIntentReconciler();

  const app = Fastify({
    logger: false, // We use our own pino instance
    trustProxy: buildTrustProxyFn(trustedProxies),
  });

  // Zod type provider
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Core plugins — CORS origin supports comma-separated FRONTEND_URL
  const frontendUrls = (process.env.FRONTEND_URL ?? 'http://localhost:5273')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const corsOrigin = frontendUrls.length === 1 ? frontendUrls[0] : frontendUrls;

  await app.register(cors, {
    origin: corsOrigin,
    credentials: true,
    // @fastify/cors defaults `methods` to GET,HEAD,POST, which blocks browser
    // preflight for the PUT/PATCH/DELETE routes the API relies on (#1055).
    // Advertise the full method set while keeping the exact-origin allowlist.
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  // Security headers. The backend is never published directly on the host
  // (docker/docker-compose.yml maps no backend port); every client response
  // is served through the frontend nginx edge. nginx is therefore the single
  // authoritative source for the browser-facing headers it owns —
  // X-Frame-Options, X-Content-Type-Options, Referrer-Policy,
  // Content-Security-Policy and Permissions-Policy
  // (frontend/nginx-security-headers.conf). We disable those in Helmet so the
  // two layers don't both emit them: nginx `add_header` APPENDS to upstream
  // headers rather than replacing them, so leaving them on here produced
  // duplicate (and, for Referrer-Policy, conflicting) headers on proxied API
  // responses (#1053). X-XSS-Protection is disabled outright — it is a
  // deprecated, no-longer-honoured header, removed from nginx too.
  //
  // COOP / CORP / HSTS stay on as defense in depth: nginx does not set them,
  // so there is no overlap and no duplication.
  await app.register(helmet, {
    contentSecurityPolicy: false,
    xFrameOptions: false,
    xContentTypeOptions: false,
    referrerPolicy: false,
    xXssProtection: false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    hsts: process.env.NODE_ENV === 'production',
  });

  await app.register(sensible);
  await app.register(cookie);
  // Compression threshold raised from the @fastify/compress default of 1024
  // bytes. The shipped EE backend (Node 24.15-alpine, @fastify/compress 8.3.1)
  // produced empty zstd-encoded bodies for `/api/health` (1042 bytes JSON)
  // while correctly compressing `/api/pages/:id` (1614 bytes) — deterministic
  // and reproducible in production, not reproducible against the same plugin
  // in isolation on Node 26. The smoking gun: response headers carry
  // `content-encoding: zstd; content-length: 0` and the body is empty. Real
  // bandwidth wins only start past a few KB anyway (the gzip/br/zstd header
  // overhead eats most of the savings on sub-2KB payloads), so raising the
  // floor is a low-cost protective measure even after a fresh image rebuild
  // hypothetically restores the upstream behaviour.
  await app.register(compress, { threshold: 4096 });
  await app.register(websocket, {
    options: {
      maxPayload: 10 * 1024 * 1024,
      handleProtocols: (protocols: Set<string> | string[]) => {
        const set = protocols instanceof Set ? protocols : new Set(protocols);
        return set.has(COLLAB_WS_PROTOCOL) ? COLLAB_WS_PROTOCOL : false;
      },
    },
  });
  await app.register(multipart, {
    limits: {
      fileSize: 20 * 1024 * 1024, // 20 MB
      files: 1,
      fields: 0,
    },
  });

  // Global rate limit — max is dynamic via admin settings (60s cache)
  const { getRateLimits: getRateLimitsForGlobal } = await import('./core/services/rate-limit-service.js');
  await app.register(rateLimit, {
    global: true,
    max: async () => (await getRateLimitsForGlobal()).global.max,
    timeWindow: '1 minute',
  });

  // ── Shutdown stream registry (#2134) ─────────────────────────────
  // Observer streams (presence SSE, bulk-progress SSE) register an `end`
  // here; `preClose` ends them before Fastify waits for open responses, so
  // `app.close()` is not held by an open browser tab. Request-owned streams
  // (LLM SSE, embedding runs, backup download) never register and drain as
  // ADR-024 requires. Decorated before the route plugins so they inherit it.
  app.decorate('shutdownStreams', createShutdownStreamRegistry());
  app.addHook('preClose', async () => {
    app.shutdownStreams.endAll();
  });

  // Only register Swagger/OpenAPI docs in non-production environments.
  // Exposing the full API schema in production is an information disclosure risk.
  if (process.env.NODE_ENV !== 'production') {
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'Compendiq API',
          version: APP_VERSION,
        },
      },
    });

    await app.register(swaggerUi, {
      routePrefix: '/api/docs',
    });
  }

  // Custom plugins (correlation-id first so all subsequent requests have it)
  await app.register(correlationIdPlugin);
  await app.register(redisPlugin);
  await app.register(authPlugin);

  // ── Legacy-client marker (#1881) ─────────────────────────────────
  // Global hooks on the session-issuing POSTs: observe pre-handshake
  // browser bundles while the AI policy switch is off, refuse them with
  // 409 `client_reload_required` while it is on. Registered BEFORE the
  // enterprise plugin's routes and before every CE route so EE's OIDC
  // exchange is covered without EE code (the ipAllowlistHook precedent).
  registerLegacyClientGuard(app);

  // ── Error handler ────────────────────────────────────────────────
  // Installed BEFORE the enterprise plugin registers its routes and before
  // the CE routes below. A route takes the error handler that exists when
  // Fastify processes its registration, which happens at the next awaited
  // `register` (or at `ready()`). A handler set after that does not reach it:
  // the route answers through Fastify's default handler, which knows none of
  // the rules below.

  // Known Fastify HTTP error names that are safe to expose to clients.
  // Anything not in this set could leak internal details (e.g. TypeError, RangeError).
  const KNOWN_HTTP_ERROR_NAMES = new Set([
    'BadRequestError',
    'UnauthorizedError',
    'ForbiddenError',
    'NotFoundError',
    'MethodNotAllowedError',
    'NotAcceptableError',
    'ConflictError',
    'GoneError',
    'PayloadTooLargeError',
    'UnsupportedMediaTypeError',
    'UnprocessableEntityError',
    'TooManyRequestsError',
    'ServiceUnavailableError',
    'GatewayTimeoutError',
  ]);

  /** Map status code range to a generic error name when the real name is not safe to expose. */
  function safeErrorName(statusCode: number, errorName?: string): string {
    if (statusCode === 500) return 'InternalServerError';
    if (errorName && KNOWN_HTTP_ERROR_NAMES.has(errorName)) return errorName;
    // Generic fallback based on status code range
    if (statusCode >= 400 && statusCode < 500) return 'ClientError';
    return 'InternalServerError';
  }

  // Error handler
  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    // Zod validation errors → 400
    if (error instanceof ZodError) {
      reply.status(400).send({
        error: 'ValidationError',
        message: error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; '),
        statusCode: 400,
      });
      return;
    }

    // #1881: migration 151's tightening trigger refused a restrictive policy
    // because a policy-unaware runtime is still active. Recognized by its
    // constraint name; the same refusal shape every tightening gate answers.
    if (isAiPolicyRuntimeGuardError(error)) {
      logger.warn({ err: error }, 'AI policy tightening refused: incompatible runtime active');
      reply.status(409).send({
        error: 'ai_policy_enforcement_unavailable',
        reason: 'incompatible_runtime_active',
        message: 'Restrictive AI policies are unavailable while a runtime without AI policy enforcement is active; retire it first.',
        pageIds: [],
      });
      return;
    }

    // #1955: a write to Confluence refused for the storage it would send,
    // before any effect. The message names no content. The derivation has
    // logged the refusal with its reason (it also runs outside a request), so
    // this only answers.
    if (error instanceof ConfluenceStorageRefusedError) {
      reply.status(error.statusCode).send({
        error: error.name,
        reason: error.reason,
        message: error.message,
        statusCode: error.statusCode,
      });
      return;
    }

    if (error instanceof PageBaselineError || error instanceof PageWriteError) {
      const statusCode = error.statusCode;
      if (statusCode >= 500) {
        logger.error({ err: error }, 'Page lifecycle request failed');
        trackError(error, {
          userId: request.userId,
          requestPath: `${request.method} ${request.url}`,
          correlationId: (request.headers as Record<string, string>)['x-correlation-id'],
        });
      } else {
        logger.warn({ err: error }, 'Page lifecycle request refused');
      }
      reply.status(statusCode).send({
        error: error.name,
        reason: error.reason,
        ...(error.reason === SYNC_CONFLICT_PENDING_CODE
          ? { code: SYNC_CONFLICT_PENDING_CODE, message: error.message }
          : {}),
        ...(error instanceof PageSubtreeFrozenError
          ? { message: error.message, blockedCount: error.blockedCount }
          : {}),
        ...(error instanceof PageBaselineError && error.state ? { state: error.state } : {}),
      });
      return;
    }

    const statusCode = error.statusCode ?? 500;

    // Log auth errors at warn level to reduce noise from expected 401/403 responses
    if (statusCode === 401 || statusCode === 403) {
      logger.warn({ err: error }, 'Auth error');
    } else {
      logger.error({ err: error }, 'Request error');
    }

    // Auto-track 500 errors in the database
    if (statusCode === 500) {
      trackError(error, {
        userId: request.userId,
        requestPath: `${request.method} ${request.url}`,
        correlationId: (request.headers as Record<string, string>)['x-correlation-id'],
      });
    }

    const code = (error as { code?: unknown }).code;
    const publicCodes = new Set<string>([
      'collab_session_active',
      'confluence_modified',
      REFRESH_BUSY_CODE,
      LOGOUT_BUSY_CODE,
      LOGOUT_ACCOUNT_MISMATCH_CODE,
    ]);
    const remoteVersion = (error as { remoteVersion?: unknown }).remoteVersion;
    const localVersion = (error as { localVersion?: unknown }).localVersion;
    // Whether the collaborative Save had been sent when Confluence refused it (#2035).
    const saveOutcome = CollabCommitConflictSaveOutcomeSchema.safeParse(
      (error as { saveOutcome?: unknown }).saveOutcome,
    );
    reply.status(statusCode).send({
      error: safeErrorName(statusCode, error.name),
      message: statusCode === 500 ? 'Internal Server Error' : error.message,
      statusCode,
      ...(typeof code === 'string' && publicCodes.has(code) ? { code } : {}),
      ...(code === 'confluence_modified' && typeof remoteVersion === 'number' ? { remoteVersion } : {}),
      ...(code === 'confluence_modified' && typeof localVersion === 'number' ? { localVersion } : {}),
      ...(code === 'confluence_modified' && saveOutcome.success ? { saveOutcome: saveOutcome.data } : {}),
    });
  });

  // ── Enterprise Plugin Bootstrap ──────────────────────────────────
  const enterprise = await loadEnterprisePlugin();
  const licenseKey = process.env.COMPENDIQ_LICENSE_KEY ?? process.env.ATLASMIND_LICENSE_KEY;
  const license = enterprise.validateLicense(licenseKey);

  app.decorate('license', license);
  app.decorate('enterprise', enterprise);

  // Publish the license to module-scope callers (background workers, the
  // Confluence sync loop, BullMQ jobs) that cannot reach `app.license`.
  // Mirrors the decorate call above — EE paths that hot-reload the license
  // via `PUT /api/admin/license` are expected to call this again themselves.
  setCurrentLicense(license);

  // ── LLM audit-log default writer (Compendiq/compendiq-ee#115 P0f) ──
  // Register the CE default writer that persists each `LlmAuditEntry` to
  // the `llm_audit_log` table (migration 073). Done BEFORE
  // `enterprise.registerRoutes()` so an EE plugin that wants to override
  // (e.g. to add encrypted-at-rest plaintext columns) can call
  // `setLlmAuditHook(...)` from its own bootstrap and win.
  setLlmAuditHook(defaultLlmAuditWriter);

  // Let the enterprise plugin register its own routes (e.g., full license endpoint)
  await enterprise.registerRoutes(app, license);

  // ── SSRF Allowlist Bus (issue #306) ──────────────────────────────
  // Wire Redis pub/sub so mutations on one pod propagate to peer pods.
  // Fails soft: if Redis is unavailable the allowlist still works in
  // single-pod mode via the local `Set<string>`.
  const teardownSsrfBus = await initSsrfAllowlistBus(app.redis);
  app.addHook('onClose', async () => {
    await teardownSsrfBus();
  });

  // ── Presence bus (issue #301) ────────────────────────────────────
  // Duplicated Redis subscriber running PSUBSCRIBE presence:page:* so
  // SSE streams can fan out heartbeats across pods. Fails soft into
  // single-pod mode if Redis is unreachable.
  const teardownPresenceBus = await initPresenceBus(app.redis);
  app.addHook('onClose', async () => {
    await teardownPresenceBus();
  });

  const teardownCollabBus = await initCollabBus(app.redis);
  app.addHook('onClose', async () => {
    await teardownCollabBus();
  });

  // ── Generic cache-bus (v0.4 epic §3.1) ───────────────────────────
  // Cluster-wide invalidation channel used by cached admin_settings
  // (see makeCachedSetting) and future hot-reload consumers. Fails soft
  // into single-pod mode if Redis is unreachable.
  await initCacheBus(app.redis);
  app.addHook('onClose', async () => {
    await closeCacheBus();
  });

  // ── Article AI policy enforcement switch (#1881) ─────────────────
  // Cold-load the durable switch from PostgreSQL before any route or
  // worker can consult `isAiPolicyEnforcementAvailable()`; a failed first
  // read starts this process disabled (fail closed). Subscribes the
  // reload-signal channel (so it must run AFTER initCacheBus), the
  // reconnect handler and an unref'd 30 s poll. The retired EE env flag is
  // reported once as ignored.
  warnIfAiPolicyEnforcementEnvSet();
  await loadAiPolicyActivation();
  app.addHook('onClose', async () => {
    stopAiPolicyActivation();
  });
  const teardownCollabLifecycleBus = await initCollabLifecycleBus();
  app.addHook('onClose', async () => {
    await teardownCollabLifecycleBus();
  });

  const teardownPageBaselineOutbox = await initPageBaselineOutbox();
  app.addHook('onClose', async () => {
    await teardownPageBaselineOutbox();
  });
  const teardownPageBaselineMaintenance = initPageBaselineMaintenance();
  app.addHook('onClose', async () => {
    await teardownPageBaselineMaintenance();
  });

  await initCollabFlag();
  registerPageBaselineEnforcementReadiness();
  registerAiPolicyActivationReadiness();

  // ── User security cache bus (#737) ───────────────────────────────
  // Subscribes the per-user liveness/role cache (checked by `authenticate`
  // on every request) to `user:security:changed` so deactivation and role
  // changes invalidate across pods immediately. Must run AFTER initCacheBus.
  // Without a working bus the cache's 30s TTL bounds the staleness.
  initUserSecurityCacheBus();

  // ── SMTP configuration reload (#1757) ────────────────────────────
  // `initEmailService()` cold-loads the smtp_* rows in index.ts before this
  // runs; here every replica subscribes `smtp:config:changed` and the
  // reconnect handler so a save on any pod reaches it without a restart.
  // Must run AFTER initCacheBus. With an active bus it reloads once more
  // (awaited) to narrow the gap since that cold-load.
  const unsubscribeSmtpConfigReload = await subscribeSmtpConfigReload();
  app.addHook('onClose', async () => {
    unsubscribeSmtpConfigReload();
  });

  // ── LLM provider cache-bus subscriber (EE #113 sub-PR 1d) ────────
  // Wires the cluster subscriber for `provider:cache:bump` and
  // `provider:deleted`. Must run AFTER initCacheBus (above) and BEFORE
  // bootstrapLlmProviders() (below) — the bootstrap calls
  // bumpProviderCacheVersion() at the end of its run, and we want that
  // boot-path bump to reach a wired subscriber on every replica.
  // Soft-fails to local fan-out when the bus is inactive (single-pod).
  initProviderCacheBus();

  // ── IP Allowlist (EE #111) ───────────────────────────────────────
  // Cold-load the persisted config + subscribe the cache-bus for cluster
  // hot-reload. Must run AFTER initCacheBus. Register the onRequest hook
  // only when the enterprise feature flag is on — CE builds and EE builds
  // without the feature never pay the per-request cost.
  //
  // Hook-ordering note: the plan (.plans/111-ip-allowlist.md §0.1 / §1.6)
  // calls for registering this hook BEFORE authPlugin so JWT decode never
  // runs for blocked IPs. This file registers it AFTER authPlugin, which
  // is functionally equivalent because authPlugin only decorates Fastify
  // with `authenticate` / `requireAdmin` — it does NOT install a global
  // onRequest hook. The global onRequest hooks in the chain are
  // correlationIdPlugin (above), the legacy-client guard (#1881, above; it
  // acts only on the session-issuing POSTs and never decodes a JWT) and
  // ipAllowlistHook (here), so a blocked IP short-circuits with 403 before
  // any per-route `authenticate` preHandler runs. No JWT decode, no
  // business logic, same result.
  await initIpAllowlistService();
  if (enterprise.isFeatureEnabled(ENTERPRISE_FEATURES.IP_ALLOWLISTING, license)) {
    await app.register(ipAllowlistHook);
    logger.info('IP allowlist hook registered (enterprise feature active)');
  }

  // Sync-conflict policy cache (Compendiq/compendiq-ee#118). Always
  // initialised — CE-only deployments use the default 'confluence-wins'
  // value, which preserves the legacy sync behaviour. The EE overlay's
  // PUT handler writes to admin_settings + publishes on the cache-bus;
  // CE pods receive the invalidation and re-read just like any other
  // pod. The cold-load happens here before sync workers can run.
  await initSyncConflictPolicyService();

  // LLM queue cluster-wide settings (Compendiq/compendiq-ee#113 Phase B-3).
  // Cold-loads `llm_concurrency` + `llm_max_queue_depth` from admin_settings
  // and subscribes to the `admin:llm:settings` cache-bus channel. Then
  // primes the queue's limiter from those cached values + wires the
  // module-level subscriber that updates `_limiter.concurrency` in place
  // on every PUT from any pod (see #404 — preserves activeCount/pendingCount
  // across hot-swaps). Must run AFTER initCacheBus and BEFORE the queue
  // starts handling traffic.
  await initLlmQueueSettings();
  initLlmQueueClusterCoordination();

  // ── LLM Provider Bootstrap ───────────────────────────────────────
  // Seed llm_providers from env on fresh installs, rewrite the Ollama
  // sentinel if OLLAMA_BASE_URL changed, and allowlist every provider
  // URL with the SSRF guard. Runs after migrations (index.ts) so the
  // llm_providers table exists.
  await bootstrapLlmProviders();

  // ── Confluence URL SSRF Allowlist Bootstrap (issue #306) ─────────
  // Read every user-configured Confluence URL into the local allowlist.
  // Uses the silent variant internally so starting a pod does not flood
  // the pub/sub channel with N redundant add events (other pods already
  // populated their sets from the same DB rows on their own boot).
  await bootstrapSsrfAllowlist();

  // ── Knowledge Relationship Producers (issue #359) ───────────────
  // Register cross-domain edge producers (e.g. explicit_link from
  // body_html anchors) into the shared deterministic engine, used by
  // authorized Connections/focused graph reads and embedding recomputation.
  // Idempotent: safe to call once per process.
  registerKnowledgeRelationshipProducers();

  // Foundation routes
  await app.register(healthRoutes, { prefix: '/api' });
  await app.register(healthApiRoutes, { prefix: '/api' });
  await app.register(healthApiAdminRoutes, { prefix: '/api' });
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(loginPageConfigRoutes, { prefix: '/api' });
  await app.register(settingsRoutes, { prefix: '/api' });
  await app.register(adminRoutes, { prefix: '/api' });
  await app.register(adminEmbeddingLocksRoutes, { prefix: '/api' });
  await app.register(adminBodyTextBackfillRoutes, { prefix: '/api' });
  await app.register(adminIpAllowlistRoutes, { prefix: '/api' });
  await app.register(adminBackupRoutes, { prefix: '/api' });
  await app.register(backupDownloadRoutes, { prefix: '/api' });
  await app.register(rbacRoutes, { prefix: '/api' });
  await app.register(adminUsersRoutes, { prefix: '/api' });
  await app.register(pageWriteRecoveryRoutes, { prefix: '/api' });
  await app.register(aiPolicyActivationRoutes, { prefix: '/api' });

  // Community-mode license endpoint fallback.
  // Skip if the enterprise plugin registered its own richer version via registerRoutes().
  if (enterprise.version === 'community') {
    app.get('/api/admin/license', { onRequest: [app.requireAdmin] }, async () => ({
      edition: 'community',
      tier: 'community',
      valid: true,
      features: [],
    }));
  }

  // Community-mode client-inference policy fallback (#2133). The EE plugin
  // registers its own route; CE has no organization policy, so an authenticated
  // caller gets the inactive one instead of a 404 the browser logs as an error.
  if (enterprise.version === 'community') {
    app.get(
      '/api/client-inference/policy',
      { onRequest: [app.authenticate] },
      async () => ClientInferenceOrgPolicySchema.parse(INACTIVE_CLIENT_INFERENCE_ORG_POLICY),
    );
  }

  // Community-mode OIDC config fallback.
  // The EE plugin serves a richer GET /api/auth/oidc/config when OIDC_SSO is
  // licensed (see the conditional registration below); in community mode we
  // return a static "disabled" payload so the shared CE login page can hide
  // the SSO button instead of 404-ing on every load.
  if (enterprise.version === 'community') {
    app.get('/api/auth/oidc/config', async (): Promise<OidcConfig> => ({
      enabled: false,
      issuer: null,
      name: null,
      enterpriseRequired: true,
    }));
  }

  // ── Conditional Enterprise Route Registration ────────────────────
  // OIDC routes would be registered here when the enterprise plugin
  // enables the OIDC_SSO feature. The OIDC code itself lives in the
  // open repo but is only activated with a valid enterprise license.
  //
  // if (enterprise.isFeatureEnabled(ENTERPRISE_FEATURES.OIDC_SSO, license)) {
  //   const { oidcRoutes } = await import('./routes/foundation/oidc.js');
  //   await app.register(oidcRoutes, { prefix: '/api' });
  //   logger.info('OIDC routes registered (enterprise license active)');
  // }

  // Confluence routes
  await app.register(spacesRoutes, { prefix: '/api' });
  await app.register(syncRoutes, { prefix: '/api' });
  await app.register(attachmentRoutes, { prefix: '/api' });
  await app.register(attachmentSweepRoutes, { prefix: '/api' });

  // LLM routes
  await app.register(llmImproveRoutes, { prefix: '/api' });
  await app.register(llmGenerateRoutes, { prefix: '/api' });
  await app.register(llmSummarizeRoutes, { prefix: '/api' });
  await app.register(llmDiagramRoutes, { prefix: '/api' });
  await app.register(llmQualityRoutes, { prefix: '/api' });
  await app.register(llmAskRoutes, { prefix: '/api' });
  await app.register(llmConversationRoutes, { prefix: '/api' });
  await app.register(llmEmbeddingRoutes, { prefix: '/api' });
  await app.register(llmModelRoutes, { prefix: '/api' });
  await app.register(llmAdminRoutes, { prefix: '/api' });
  await app.register(llmProviderRoutes, { prefix: '/api' });
  await app.register(llmUsecaseRoutes, { prefix: '/api' });
  await app.register(llmEmbeddingReembedRoutes, { prefix: '/api' });
  await app.register(llmEmbeddingProbeRoutes, { prefix: '/api' });
  await app.register(llmEmbeddingShadowRoutes, { prefix: '/api' });
  await app.register(llmImageAnalysisRoutes, { prefix: '/api' });
  await app.register(llmPageImageAnalysesRoutes, { prefix: '/api' });
  await app.register(llmInlineCompletionRoutes, { prefix: '/api' });
  await app.register(llmClientAssetRoutes, { prefix: '/api' });
  await app.register(llmClientAssetAdminRoutes, { prefix: '/api' });
  await app.register(extractDocumentRoutes, { prefix: '/api' });
  await app.register(prepareImageRoutes, { prefix: '/api' });

  // Knowledge routes
  await app.register(pagesCrudRoutes, { prefix: '/api' });
  await app.register(pagesIconRoutes, { prefix: '/api' });
  await app.register(pagesRelocateRoutes, { prefix: '/api' });
  await app.register(pagesPresenceRoutes, { prefix: '/api' });
  await app.register(pagesCollabRoutes, { prefix: '/api' });
  await app.register(pagesBulkProgressRoutes, { prefix: '/api' });
  await app.register(pagesVersionRoutes, { prefix: '/api' });
  await app.register(pagesTagRoutes, { prefix: '/api' });
  await app.register(pagesEmbeddingRoutes, { prefix: '/api' });
  await app.register(pagesConnectionRoutes, { prefix: '/api' });
  await app.register(pagesDuplicateRoutes, { prefix: '/api' });
  await app.register(pinnedPagesRoutes, { prefix: '/api' });
  await app.register(analyticsRoutes, { prefix: '/api' });
  await app.register(pageBaselineRoutes, { prefix: '/api' });
  await app.register(knowledgeAdminRoutes, { prefix: '/api' });
  await app.register(templateRoutes, { prefix: '/api' });
  await app.register(pagesExportRoutes, { prefix: '/api' });
  await app.register(commentsRoutes, { prefix: '/api' });
  await app.register(pagesImportRoutes, { prefix: '/api' });
  await app.register(contentAnalyticsRoutes, { prefix: '/api' });
  await app.register(verificationRoutes, { prefix: '/api' });
  await app.register(notificationRoutes, { prefix: '/api' });
  await app.register(setupRoutes, { prefix: '/api' });
  await app.register(searchRoutes, { prefix: '/api' });
  await app.register(localSpacesRoutes, { prefix: '/api' });
  await app.register(localAttachmentsRoutes, { prefix: '/api' });
  await app.register(notionRoutes, { prefix: '/api' });

  return app;
}
