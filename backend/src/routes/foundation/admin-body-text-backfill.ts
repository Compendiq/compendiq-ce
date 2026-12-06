/**
 * Admin-only visibility for the `body_text` backfill (#2115).
 *
 * Endpoints:
 *   - `GET /api/admin/body-text-backfill`       — what the job is, from its
 *     state row, and the failed attempts that recorded themselves
 *   - `GET /api/admin/body-text-backfill/pages` — the pages a pass left
 *     unrepaired as a whole, with what the list covers
 *
 * Both are read-only: neither bootstraps, claims or repairs anything, and
 * neither returns page text. Responses are validated on the way out, so a
 * field outside the contract is a failure here and never reaches a client.
 */

import type { FastifyInstance } from 'fastify';
import {
  BodyTextBackfillPagesQuerySchema,
  BodyTextBackfillPagesResponseSchema,
  BodyTextBackfillStatusSchema,
} from '@compendiq/contracts';
import { readBodyTextBackfillPages, readBodyTextBackfillStatus } from '../../core/services/body-text-backfill.js';
import { getRateLimits } from '../../core/services/rate-limit-service.js';

const ADMIN_RATE_LIMIT = {
  config: {
    rateLimit: {
      max: async () => (await getRateLimits()).admin.max,
      timeWindow: '1 minute',
    },
  },
};

export async function adminBodyTextBackfillRoutes(fastify: FastifyInstance) {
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
}
