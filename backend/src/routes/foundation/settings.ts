import { FastifyInstance } from 'fastify';
import { request as undiciRequest } from 'undici';
import {
  UpdateSettingsSchema,
  TestConfluenceSchema,
  OnboardingStateSchema,
} from '@compendiq/contracts';
import type { ClientSpellcheckLanguage, GuideReceipt, GuideRefusal } from '@compendiq/contracts';
import {
  GuideAccessDenied, GuideRejected, guideColumns, preflightGuide, readGuideStamp, saveGuide,
} from '../../core/services/onboarding-visibility.js';
import { query } from '../../core/db/postgres.js';
import { RedisCache } from '../../core/services/redis-cache.js';
import { encryptPat, decryptPat } from '../../core/utils/crypto.js';
import { validateUrlSyntaxAndProtocol, addAllowedBaseUrl, removeAllowedBaseUrl, resolveConfluenceUrl } from '../../core/utils/ssrf-guard.js';
import { logAuditEvent } from '../../core/services/audit-service.js';
import { getSelectedSyncSpaces, invalidateRbacCache } from '../../core/services/rbac-service.js';
import { getSyncOverview } from '../../domains/confluence/services/sync-overview-service.js';
import { isConfluenceEnabled } from '../../core/services/confluence-integration.js';
import { getClientForUser } from '../../domains/confluence/services/sync-service.js';
import { logger } from '../../core/utils/logger.js';
import { confluenceDispatcher } from '../../core/utils/tls-config.js';
import { getAiGuardrails, getAiOutputRules } from '../../core/services/ai-safety-service.js';

function isTruthyAdminFlag(raw: string | undefined | null): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

const CLIENT_SPELLCHECK_DEFAULT: ClientSpellcheckLanguage[] = ['en_US', 'de_DE'];

async function readClientInferenceAdminEnabled(): Promise<boolean> {
  const result = await query<{ setting_value: string }>(
    `SELECT setting_value FROM admin_settings WHERE setting_key = 'client_inference_enabled'`,
  );
  return isTruthyAdminFlag(result.rows[0]?.setting_value);
}

// #1402 (review, external round): shared by GET and PUT's row-ensure INSERTs.
// auth.ts caches liveness for USER_SECURITY_CACHE_TTL_MS (30s; #737), so a
// request for a user hard-deleted moments earlier can still reach either
// handler here. Swallow only the FK-violation error code (the user is gone,
// so the row-ensure legitimately cannot proceed); any other error (a real DB
// outage, a different constraint) still throws.
async function ensureUserSettingsRow(userId: string): Promise<void> {
  try {
    await query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  } catch (err) {
    if ((err as { code?: string }).code !== '23503') throw err;
    logger.warn(
      { userId },
      'user_settings row-ensure hit a foreign-key violation (user likely deleted mid-request); treating as a no-op',
    );
  }
}

function guideRefusal(err: unknown): GuideRefusal {
  if (err instanceof GuideRejected) return { code: err.code };
  throw err;
}

export async function settingsRoutes(fastify: FastifyInstance) {
  // All settings routes require auth
  fastify.addHook('onRequest', fastify.authenticate);
  const cache = new RedisCache(fastify.redis);

  fastify.get('/settings', async (request) => {
    const readSettings = () => query<{
      confluence_url: string | null;
      confluence_pat: string | null;
      theme: string;
      sync_interval_min: number;
      show_space_home_content: boolean;
      custom_prompts: Record<string, string>;
      confluence_pat_prompt_dismissed_at: Date | null;
      inline_completion_enabled: boolean;
      inline_completion_delay: 'fast' | 'balanced' | 'deliberate' | 'manual';
      inline_completion_mode: 'word' | 'full';
      inline_completion_code_only: boolean;
      client_inference_enabled: boolean;
      client_inference_without_server: boolean;
      client_spellcheck_enabled: boolean;
      client_spellcheck_languages: ClientSpellcheckLanguage[] | null;
      onboarding_state: Record<string, unknown> | null;
      fractional_counter: boolean;
      confluence_enabled: boolean;
    }>(
      `SELECT confluence_url, confluence_pat, theme, sync_interval_min,
              show_space_home_content, custom_prompts,
              confluence_pat_prompt_dismissed_at,
              inline_completion_enabled, inline_completion_delay,
              inline_completion_mode, inline_completion_code_only,
              client_inference_enabled, client_inference_without_server,
              client_spellcheck_enabled, client_spellcheck_languages,
              ${guideColumns}, confluence_enabled
         FROM user_settings WHERE user_id = $1`,
      [request.userId],
    );
    let result = await readSettings();
    if (!result.rows.length) {
      await ensureUserSettingsRow(request.userId);
      // Another request can win the INSERT. Only the row itself can attest
      // to a visibility and stamp, never the defaults below.
      result = await readSettings();
    }
    const clientInferenceAdminEnabled = await readClientInferenceAdminEnabled();
    // #721: Use explicit editor assignments rather than getUserAccessibleSpaces
    // so that admins see only the spaces they've chosen to sync — not every
    // space in the DB (which getUserAccessibleSpaces returns for admins).
    const selectedSpaces = await getSelectedSyncSpaces(request.userId);
    selectedSpaces.sort();

    if (result.rows.length === 0) {
      return {
        confluenceUrl: null,
        hasConfluencePat: false,
        selectedSpaces,
        theme: 'glass-dark',
        syncIntervalMin: 15,
        confluenceConnected: false,
        showSpaceHomeContent: true,
        customPrompts: {},
        confluencePatPromptDismissed: false,
        inlineCompletionEnabled: true,
        inlineCompletionDelay: 'balanced',
        inlineCompletionMode: 'full',
        inlineCompletionCodeOnly: false,
        clientInferenceEnabled: false,
        clientInferenceWithoutServer: true,
        clientInferenceAdminEnabled,
        clientSpellcheckEnabled: false,
        clientSpellcheckLanguages: CLIENT_SPELLCHECK_DEFAULT,
        // #1402: same empty-object-in, fully-defaulted-out pattern as below —
        // a brand new row has never had any onboarding activity recorded.
        onboardingState: OnboardingStateSchema.parse({}),
        // #1623: the column defaults to TRUE, so a user who has never had a
        // user_settings row is Confluence-enabled — matching every install
        // that predates the toggle.
        confluenceEnabled: true,
      };
    }

    const row = result.rows[0]!;
    const stamp = readGuideStamp(request.userId, row);
    return {
      confluenceUrl: row.confluence_url,
      hasConfluencePat: !!row.confluence_pat,
      selectedSpaces,
      theme: row.theme,
      syncIntervalMin: row.sync_interval_min,
      confluenceConnected: !!(row.confluence_url && row.confluence_pat),
      showSpaceHomeContent: row.show_space_home_content,
      customPrompts: row.custom_prompts ?? {},
      // #771: boolean only — the dismissal timestamp stays server-side.
      confluencePatPromptDismissed: !!row.confluence_pat_prompt_dismissed_at,
      inlineCompletionEnabled: row.inline_completion_enabled,
      inlineCompletionDelay: row.inline_completion_delay,
      inlineCompletionMode: row.inline_completion_mode,
      inlineCompletionCodeOnly: row.inline_completion_code_only,
      clientInferenceEnabled: row.client_inference_enabled ?? false,
      clientInferenceWithoutServer: row.client_inference_without_server ?? true,
      clientInferenceAdminEnabled,
      clientSpellcheckEnabled: row.client_spellcheck_enabled ?? false,
      clientSpellcheckLanguages: row.client_spellcheck_languages?.length
        ? row.client_spellcheck_languages
        : CLIENT_SPELLCHECK_DEFAULT,
      guideStamp: stamp && { userId: request.userId, epoch: stamp.epoch, order: stamp.order, automatic: stamp.automatic },
      // #1402: always fully defaulted — a row that predates this migration (or
      // predates a given flag being added) still returns every key. Uses
      // safeParse (not .parse) so an unreadable stored value — a bad out-of-band
      // SQL write, or a future phase changing a field's type — degrades this one
      // field to "nothing recorded yet" instead of 400ing the entire GET
      // /settings response (review r1, #1402).
      onboardingState: (() => {
        const parsed = OnboardingStateSchema.safeParse(row.onboarding_state ?? {});
        if (!parsed.success) {
          logger.warn(
            'Stored onboarding_state failed validation; returning defaults',
          );
          return OnboardingStateSchema.parse({});
        }
        return parsed.data;
      })(),
      // #1623: `?? true` for the same reason as clientInferenceEnabled above —
      // a row read by a replica or fixture that predates migration 119 has no
      // value here, and "off" must be an explicit choice, never an absence.
      confluenceEnabled: row.confluence_enabled ?? true,
    };
  });

  fastify.get('/settings/sync-overview', async (request) => {
    return getSyncOverview(request.userId);
  });

  // GET /api/settings/drawio-url — read the configured draw.io embed URL (any authenticated user)
  // Auth is inherited from the onRequest hook above. No admin gating needed — all users load the editor.
  fastify.get('/settings/drawio-url', async () => {
    const result = await query<{ setting_value: string }>(
      `SELECT setting_value FROM admin_settings WHERE setting_key = 'drawio_embed_url'`,
    );
    // Keep the string response. An empty override selects the browser's bundled, offline editor.
    return { drawioEmbedUrl: result.rows[0]?.setting_value?.trim() ?? '' };
  });

  // GET /api/settings/ai-safety — returns active AI safety configuration for info banners.
  // Any authenticated user can see which guardrails/rules are active, but NOT the full instruction text.
  fastify.get('/settings/ai-safety', async () => {
    const [guardrails, outputRules] = await Promise.all([
      getAiGuardrails(),
      getAiOutputRules(),
    ]);
    return {
      guardrails: { noFabricationEnabled: guardrails.noFabricationEnabled },
      outputRules: {
        stripReferences: outputRules.stripReferences,
        referenceAction: outputRules.referenceAction,
      },
    };
  });

  fastify.put('/settings', async (request, reply) => {
    const body = UpdateSettingsSchema.parse(request.body);
    const patch = body.onboardingState;
    const visibility = patch && (patch.dismissed !== undefined || patch.completedAt !== undefined);
    if (patch?.guideAction && patch.guideAction.expectedUserId !== request.userId) {
      return reply.code(409).send({ code: 'guide_account_mismatch' } satisfies GuideRefusal);
    }

    const updates: string[] = [];
    const values: unknown[] = [];
    let paramIdx = 1;

    if (body.confluenceUrl !== undefined) {
      updates.push(`confluence_url = $${paramIdx++}`);
      values.push(body.confluenceUrl);
    }

    if (body.confluencePat !== undefined) {
      // #924: confluencePat is nullable — null means "disconnect", so clear the
      // stored PAT. Ignoring null left a live PAT behind while invalidateUserData
      // still wiped the user's space_role_assignments, stranding them with a
      // connected credential but no space access.
      if (body.confluencePat === null) {
        updates.push('confluence_pat = NULL');
      } else {
        updates.push(`confluence_pat = $${paramIdx++}`);
        values.push(encryptPat(body.confluencePat));
      }
    }

    if (body.theme !== undefined) {
      updates.push(`theme = $${paramIdx++}`);
      values.push(body.theme);
    }

    if (body.syncIntervalMin !== undefined) {
      updates.push(`sync_interval_min = $${paramIdx++}`);
      values.push(body.syncIntervalMin);
    }

    if (body.showSpaceHomeContent !== undefined) {
      updates.push(`show_space_home_content = $${paramIdx++}`);
      values.push(body.showSpaceHomeContent);
    }

    // #1623: the standalone-mode switch. Stored credentials are deliberately
    // left alone on the way off so re-enabling doesn't ask for the PAT again.
    if (body.confluenceEnabled !== undefined) {
      updates.push(`confluence_enabled = $${paramIdx++}`);
      values.push(body.confluenceEnabled);
    }

    if (body.customPrompts !== undefined) {
      updates.push(`custom_prompts = $${paramIdx++}`);
      values.push(JSON.stringify(body.customPrompts));
    }

    if (body.inlineCompletionEnabled !== undefined) {
      updates.push(`inline_completion_enabled = $${paramIdx++}`);
      values.push(body.inlineCompletionEnabled);
    }

    if (body.inlineCompletionDelay !== undefined) {
      updates.push(`inline_completion_delay = $${paramIdx++}`);
      values.push(body.inlineCompletionDelay);
    }

    if (body.inlineCompletionMode !== undefined) {
      updates.push(`inline_completion_mode = $${paramIdx++}`);
      values.push(body.inlineCompletionMode);
    }

    if (body.inlineCompletionCodeOnly !== undefined) {
      updates.push(`inline_completion_code_only = $${paramIdx++}`);
      values.push(body.inlineCompletionCodeOnly);
    }

    let clientInferenceEnabled = body.clientInferenceEnabled;
    if (clientInferenceEnabled === true) {
      const adminOn = await readClientInferenceAdminEnabled();
      if (!adminOn) {
        const current = await query<{ client_inference_enabled: boolean }>(
          `SELECT client_inference_enabled FROM user_settings WHERE user_id = $1`,
          [request.userId],
        );
        if (current.rows[0]?.client_inference_enabled !== true) {
          throw fastify.httpErrors.unprocessableEntity(
            'On-device suggestions are disabled by an administrator',
          );
        }
        clientInferenceEnabled = false;
      }
    }

    if (
      body.clientInferenceEnabled !== undefined
      || body.clientInferenceWithoutServer !== undefined
      || body.clientSpellcheckEnabled !== undefined
      || body.clientSpellcheckLanguages !== undefined
    ) {
      const current = await query<{
        client_spellcheck_enabled: boolean;
        client_spellcheck_languages: ClientSpellcheckLanguage[] | null;
      }>(
        `SELECT client_spellcheck_enabled, client_spellcheck_languages
           FROM user_settings WHERE user_id = $1`,
        [request.userId],
      );
      const currentRow = current.rows[0];
      const nextSpellOn = body.clientSpellcheckEnabled
        ?? currentRow?.client_spellcheck_enabled
        ?? false;
      const nextLangs = body.clientSpellcheckLanguages
        ?? currentRow?.client_spellcheck_languages
        ?? CLIENT_SPELLCHECK_DEFAULT;
      if (nextSpellOn && nextLangs.length === 0) {
        throw fastify.httpErrors.unprocessableEntity(
          'Select at least one spellcheck language while spellcheck is on',
        );
      }
    }

    if (clientInferenceEnabled !== undefined) {
      updates.push(`client_inference_enabled = $${paramIdx++}`);
      values.push(clientInferenceEnabled);
    }

    if (body.clientInferenceWithoutServer !== undefined) {
      updates.push(`client_inference_without_server = $${paramIdx++}`);
      values.push(body.clientInferenceWithoutServer);
    }

    if (body.clientSpellcheckEnabled !== undefined) {
      updates.push(`client_spellcheck_enabled = $${paramIdx++}`);
      values.push(body.clientSpellcheckEnabled);
    }

    if (body.clientSpellcheckLanguages !== undefined) {
      updates.push(`client_spellcheck_languages = $${paramIdx++}::jsonb`);
      values.push(JSON.stringify(body.clientSpellcheckLanguages));
    }

    // #1402: PARTIAL, top-level MERGE — never a bare assignment. A client sends
    // one key (e.g. { firstAiQueryMade: true }) to flip exactly that flag;
    // `onboarding_state || $n::jsonb` (Postgres JSONB merge) means sibling keys
    // set by an earlier PUT survive. Do NOT copy custom_prompts' full-replace
    // pattern here — that would silently clear every other onboarding flag on
    // the next unrelated PATCH.
    if (patch && !visibility) {
      updates.push(`onboarding_state = onboarding_state || $${paramIdx++}::jsonb`);
      values.push(JSON.stringify(patch));
    }

    // #771: dismissal of the Confluence-PAT onboarding banner. The client
    // sends a boolean; the server owns the timestamp (NOW() on dismiss,
    // NULL to clear). Static SQL fragments only — no user input involved.
    if (body.confluencePatPromptDismissed !== undefined) {
      updates.push(
        body.confluencePatPromptDismissed
          ? 'confluence_pat_prompt_dismissed_at = NOW()'
          : 'confluence_pat_prompt_dismissed_at = NULL',
      );
    }

    // Handle selectedSpaces via RBAC space_role_assignments
    if (body.selectedSpaces !== undefined) {
      const newSpaces = body.selectedSpaces;

      // #815: Prevent horizontal privilege escalation. A user may only
      // self-assign the editor role on spaces reachable by their OWN Confluence
      // PAT — the same set the picker (GET /spaces/available) offers. Without
      // this guard any authenticated user could insert an editor
      // space_role_assignments row for an arbitrary space key and thereby read
      // every already-synced page in that space, since getUserAccessibleSpaces
      // derives a non-admin's readable spaces solely from these rows. Only the
      // INSERT path needs the check; deselecting (empty set / DELETE below) is
      // always safe and must not require a live PAT lookup.
      if (newSpaces.length > 0) {
        // #1623: getClientForUser also returns null for a user who simply
        // switched the integration off, so a bare !client check would answer a
        // standalone user with a credential complaint they cannot act on.
        // Selecting spaces to sync is meaningless with nothing syncing, and
        // #815's PAT-visibility check cannot be skipped (it is the only thing
        // stopping a user from self-granting editor on an arbitrary space key),
        // so the smallest correct answer is to refuse the selection and name
        // the real reason. Deselection (the DELETE path below) stays available.
        if (!(await isConfluenceEnabled(request.userId))) {
          throw fastify.httpErrors.unprocessableEntity(
            'Confluence integration is off; turn it back on to choose spaces to sync',
          );
        }
        const client = await getClientForUser(request.userId);
        if (!client) {
          throw fastify.httpErrors.badRequest('Confluence not configured');
        }
        const patVisibleSpaces = new Set((await client.getAllSpaces()).map((s) => s.key));
        const unauthorized = newSpaces.filter((key) => !patVisibleSpaces.has(key));
        if (unauthorized.length > 0) {
          throw fastify.httpErrors.forbidden(
            `Not permitted to select space(s) not visible to your Confluence PAT: ${unauthorized.join(', ')}`,
          );
        }
      }
    }

    // Preserve the permission denials above. Reject a deterministically
    // invalid mixed save before grants, allowlist broadcasts or cache effects.
    if (visibility && Object.keys(body).length > 1) {
      const refusal = await preflightGuide(request.userId, patch).catch(guideRefusal);
      if (refusal) return reply.code(409).send(refusal);
    }

    if (body.confluenceUrl !== undefined) {
      // When the Confluence URL changes, remove the old origin from the SSRF
      // allowlist so stale entries don't accumulate (#481).
      const oldUrlResult = await query<{ confluence_url: string | null }>(
        'SELECT confluence_url FROM user_settings WHERE user_id = $1',
        [request.userId],
      );
      const oldUrl = oldUrlResult.rows[0]?.confluence_url;
      if (oldUrl && oldUrl !== body.confluenceUrl) {
        removeAllowedBaseUrl(oldUrl);
      }

      // Register the new Confluence URL so the SSRF guard allows requests
      // to it even when it lives on a private network (#480).
      if (body.confluenceUrl) {
        addAllowedBaseUrl(body.confluenceUrl);
      }
    }

    if (body.selectedSpaces !== undefined) {
      const newSpaces = body.selectedSpaces;
      // Get the editor role ID for default assignment
      const editorRoleResult = await query<{ id: number }>(
        "SELECT id FROM roles WHERE name = 'editor' LIMIT 1",
      );
      const editorRoleId = editorRoleResult.rows[0]?.id;

      if (editorRoleId) {
        // Remove ONLY editor role assignments for deselected spaces.
        // Higher-privilege roles (space_admin, system_admin) are NOT removed
        // when a user deselects a space in settings -- those require explicit
        // admin action via the RBAC admin UI.
        await query(
          `DELETE FROM space_role_assignments
           WHERE principal_type = 'user' AND principal_id = $1
             AND role_id = $3
             AND space_key <> ALL($2::text[])`,
          [request.userId, newSpaces, editorRoleId],
        );

        // Insert new space assignments (idempotent). The PAT check above just
        // proved access, so mark the grant for sync to recheck (migration
        // 171). An administrator's grant on the same space stays unmarked.
        for (const spaceKey of newSpaces) {
          await query(
            `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id, confluence_verified_at)
             VALUES ($1, 'user', $2, $3, NOW())
             ON CONFLICT (space_key, principal_type, principal_id) DO UPDATE
               SET confluence_verified_at = NOW(), confluence_unverified_since = NULL
               WHERE space_role_assignments.confluence_verified_at IS NOT NULL`,
            [spaceKey, request.userId, editorRoleId],
          );
        }

        await invalidateRbacCache(request.userId);
        await cache.invalidate(request.userId, 'spaces');
        await cache.invalidate(request.userId, 'pages');
      }
    }

    let receipt: GuideReceipt | undefined;
    if (visibility) {
      const result = await saveGuide(request.userId, request.userRole, patch, updates, values).catch(err => {
        if (err instanceof GuideAccessDenied) throw fastify.httpErrors.unauthorized('Invalid or expired token');
        return guideRefusal(err);
      });
      if ('code' in result) return reply.code(409).send(result);
      receipt = result.receipt;
      if (!result.changed && body.selectedSpaces === undefined) {
        const conflict = receipt?.outcome === 'superseded' || receipt?.outcome === 'conflict'
          || receipt?.outcome === 'recovery_stale' || receipt?.outcome === 'recovery_displaced';
        return reply.code(conflict ? 409 : 200).send(receipt ?? { message: 'Settings updated' });
      }
    } else if (updates.length > 0) {
      // #1402 (review, external round): ensure the row exists before the
      // UPDATE. Phase 2 fires onboardingState PUTs from background events
      // (first AI question, shortcuts modal opened, page created/edited)
      // that can arrive before the user's first GET /settings — the only
      // place that previously created this row — has ever run. Without this,
      // the UPDATE below silently affects 0 rows while the route still
      // returns 200 "Settings updated", and the patch is lost.
      //
      // #1402 (review r1): tolerate the FK race instead of 500ing — see
      // ensureUserSettingsRow's comment. The UPDATE below then affects 0 rows
      // against a row that still doesn't exist, restoring the original 200
      // no-op the pre-#1402 route (no row-ensure) returned.
      await ensureUserSettingsRow(request.userId);

      updates.push(`updated_at = NOW()`);
      values.push(request.userId);

      await query(
        `UPDATE user_settings SET ${updates.join(', ')} WHERE user_id = $${paramIdx}`,
        values,
      );
    }

    // If PAT or URL changed, invalidate user-specific cached data (ADR-017)
    if (body.confluencePat !== undefined || body.confluenceUrl !== undefined) {
      logger.info({ userId: request.userId }, 'PAT/URL changed, invalidating user cache');
      await invalidateUserData(request.userId, fastify);
    }

    // Audit log
    const changedFields = Object.keys(body).filter((k) => (body as Record<string, unknown>)[k] !== undefined);
    if (body.confluencePat !== undefined) {
      await logAuditEvent(request.userId, 'PAT_UPDATED', 'settings', request.userId, {}, request);
    }
    await logAuditEvent(request.userId, 'SETTINGS_CHANGED', 'settings', request.userId, { changedFields }, request);

    return receipt ?? { message: 'Settings updated' };
  });

  fastify.post('/settings/test-confluence', async (request) => {
    const { url, pat: patFromBody } = TestConfluenceSchema.parse(request.body);

    // Resolve PAT: use body value if provided, otherwise fall back to stored encrypted PAT
    let resolvedPat: string;
    if (patFromBody) {
      resolvedPat = patFromBody;
    } else {
      const stored = await query<{ confluence_pat: string | null }>(
        'SELECT confluence_pat FROM user_settings WHERE user_id = $1',
        [request.userId],
      );
      const encryptedPat = stored.rows[0]?.confluence_pat ?? null;
      if (!encryptedPat) {
        return { success: false, message: 'No PAT saved — save settings first' };
      }
      try {
        resolvedPat = decryptPat(encryptedPat);
      } catch {
        return { success: false, message: 'Stored PAT could not be decrypted' };
      }
    }

    // SSRF guard (#819): validate URL syntax + protocol WITHOUT mutating the
    // process-global allowlist. A previous revision called addAllowedBaseUrl(url)
    // BEFORE validateUrl(url) — and validateUrl short-circuits for allowlisted
    // origins — so the private-IP check became a no-op and, on a 2xx probe, the
    // origin was left allowlisted in-memory AND broadcast cluster-wide, weakening
    // the SSRF guard for every other fetch path (attachment/image import, webhook
    // delivery) until restart. This route is authenticate-only (per-user
    // Confluence config), so it can't be admin-gated like POST /setup/llm-test;
    // instead the probe validates non-mutatingly. validateUrlSyntaxAndProtocol
    // still permits on-prem private-network Confluence (#480 — it does not block
    // private IPs) while rejecting non-HTTP(S) URLs. The allowlist entry is
    // persisted ONLY when the URL is saved in PUT /settings — a probe never
    // touches or broadcasts it.
    try {
      validateUrlSyntaxAndProtocol(url);
    } catch {
      return { success: false, message: 'URL blocked: only HTTP(S) URLs are allowed' };
    }

    // Rewrite localhost URLs for Docker networking (CONFLUENCE_DOCKER_HOST)
    const effectiveUrl = resolveConfluenceUrl(url);

    try {
      const opts: Record<string, unknown> = {
        method: 'GET',
        headers: { Authorization: `Bearer ${resolvedPat}` },
        signal: AbortSignal.timeout(10_000),
        dispatcher: confluenceDispatcher,
      };

      const { statusCode, body: responseBody } = await undiciRequest(
        `${effectiveUrl}/rest/api/space?limit=1`,
        opts as Parameters<typeof undiciRequest>[1],
      );
      // Drain response body to avoid memory leak
      await responseBody.dump();

      if (statusCode >= 200 && statusCode < 300) {
        return { success: true, message: 'Connection successful' };
      }
      // #819: do NOT reflect the raw HTTP status to the caller — it turns this
      // probe into a semi-blind internal port/host scanner (CWE-918). The detail
      // is logged server-side for operators; the caller gets a generic message.
      logger.warn({ url, statusCode }, 'Confluence test connection returned non-2xx');
      return { success: false, message: 'Connection failed' };
    } catch (err) {
      // #819: never reflect err.message / err.cause (ECONNREFUSED vs cert error
      // vs ENOTFOUND) — that is the SSRF oracle. Log it server-side only.
      logger.warn({ err, url }, 'Confluence test connection failed');
      return { success: false, message: 'Connection failed' };
    }
  });
}

async function invalidateUserData(userId: string, fastify: FastifyInstance): Promise<void> {
  // When a user's PAT/URL changes, their RBAC space assignments are no longer valid.
  // Clear their space role assignments so they re-configure with the new credentials.
  // Shared tables (pages, spaces, page_embeddings) are NOT deleted here
  // because they are shared across users. Pages are only removed via sync when no
  // user selects the space.
  await query(
    `DELETE FROM space_role_assignments WHERE principal_type = 'user' AND principal_id = $1`,
    [userId],
  );
  await invalidateRbacCache(userId);

  // Invalidate Redis keys using SCAN (avoids O(N) KEYS command)
  try {
    let cursor = '0';
    do {
      const result = await fastify.redis.scan(cursor, { MATCH: `kb:${userId}:*`, COUNT: 100 });
      cursor = String(result.cursor);
      if (result.keys.length > 0) {
        await fastify.redis.del(result.keys);
      }
    } while (cursor !== '0');
  } catch (err) {
    logger.error({ err, userId }, 'Failed to invalidate Redis cache');
  }
}
