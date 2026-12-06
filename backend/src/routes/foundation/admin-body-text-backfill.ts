/**
 * Admin-only visibility and the pass request for the `body_text` backfill
 * (#2115, #2116).
 *
 * Endpoints:
 *   - `GET  /api/admin/body-text-backfill`       — what the job is, from its
 *     state row, and the failed attempts that recorded themselves
 *   - `GET  /api/admin/body-text-backfill/pages` — the pages a pass left
 *     unrepaired as a whole, with what the list covers
 *   - `POST /api/admin/body-text-backfill/pass`  — request a new full pass
 *     (audited); the answer is what became of this request's own claim
 *
 * The two reads are read-only: neither bootstraps, claims or repairs
 * anything. No endpoint returns page text. Responses are validated on the
 * way out, so a field outside the contract is a failure here and never
 * reaches a client.
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  BodyTextBackfillPagesQuerySchema,
  BodyTextBackfillPagesResponseSchema,
  BodyTextBackfillPassRefusedSchema,
  BodyTextBackfillPassStartedSchema,
  BodyTextBackfillStatusSchema,
} from '@compendiq/contracts';
import { logAuditEvent } from '../../core/services/audit-service.js';
import {
  readBodyTextBackfillPages,
  readBodyTextBackfillStatus,
  requestBodyTextBackfillPass,
  type BodyTextBackfillPassOptions,
  type BodyTextBackfillPassResult,
} from '../../core/services/body-text-backfill.js';
import { getRateLimits } from '../../core/services/rate-limit-service.js';

const ADMIN_RATE_LIMIT = {
  config: {
    rateLimit: {
      max: async () => (await getRateLimits()).admin.max,
      timeWindow: '1 minute',
    },
  },
};

/**
 * `pass_not_started` reasons answered 409: a stated fact that repeating the
 * request at once does not change. Every other reason is an interruption or
 * a refusal of the attempt and is answered 503.
 */
const PASS_CONFLICT_REASONS: ReadonlySet<string> = new Set([
  'local_run_active', 'lease_held', 'state_invalid', 'parent_heap_limit', 'claim_failed',
]);

type PassAnswer = BodyTextBackfillPassResult | { result: 'unknown'; reason: 'still_deciding' };

export interface AdminBodyTextBackfillRouteOptions {
  /** Test seam: the options of the pass a request starts. `app.ts` registers none. */
  passOptions?: () => BodyTextBackfillPassOptions;
}

export async function adminBodyTextBackfillRoutes(fastify: FastifyInstance, options: AdminBodyTextBackfillRouteOptions) {
  fastify.addHook('onRequest', fastify.authenticate);

  fastify.get(
    '/admin/body-text-backfill',
    { preHandler: fastify.requireAdmin, ...ADMIN_RATE_LIMIT },
    async () => BodyTextBackfillStatusSchema.parse(await readBodyTextBackfillStatus()),
  );

  fastify.get(
    '/admin/body-text-backfill/pages',
    { preHandler: fastify.requireAdmin, ...ADMIN_RATE_LIMIT },
    async (request) => {
      const filter = BodyTextBackfillPagesQuerySchema.parse(request.query);
      return BodyTextBackfillPagesResponseSchema.parse(await readBodyTextBackfillPages(filter));
    },
  );

  // Starts one invocation of the job in this process and answers what became
  // of its own claim. Nothing is enqueued and nothing is repeated; no answer
  // and no audit row says who holds the job. Audited on every answer.
  fastify.post(
    '/admin/body-text-backfill/pass',
    { preHandler: fastify.requireAdmin, ...ADMIN_RATE_LIMIT },
    async (request, reply) => {
      // Ties the answer's audit row to the row of a claim that settles after it.
      const requestId = randomUUID();
      // Metadata: the action, the result and the pass number or the fixed reason.
      const audit = (action: string, result: PassAnswer) => logAuditEvent(
        request.userId, 'ADMIN_ACTION', 'body_text_backfill', undefined,
        {
          action, requestId, result: result.result,
          ...(result.result === 'started' ? { pass: result.pass } : { reason: result.reason }),
        },
        request,
      );
      const answer = await requestBodyTextBackfillPass(options.passOptions?.());
      await audit('request_body_text_backfill_pass', answer);

      if (answer.result === 'started') {
        return reply.code(202).send(BodyTextBackfillPassStartedSchema.parse({ started: true, pass: answer.pass }));
      }
      if (answer.result === 'unknown' && answer.reason === 'still_deciding') {
        // The claim was not cancelled: what it settles as is audited too
        // (absent if the process ends first).
        void answer.settled.then((settled) => audit('request_body_text_backfill_pass_settled', settled));
      }
      const refusal = BodyTextBackfillPassRefusedSchema.parse({
        code: answer.result === 'unknown' ? 'pass_unknown' : 'pass_not_started', reason: answer.reason,
      });
      return reply.code(answer.result === 'not_started' && PASS_CONFLICT_REASONS.has(answer.reason) ? 409 : 503).send(refusal);
    },
  );
}
