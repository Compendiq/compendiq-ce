/**
 * Ends a user's own space selection when Confluence no longer shows them the
 * space. Only grants with `confluence_verified_at` are managed here (migration
 * 171); administrator, group and OIDC grants have none and are never touched.
 *
 * - Listing succeeded: a missing space is confirmed with its own request, then
 *   the grant is removed in the same sync.
 * - No usable answer (outage, 5xx, rejected or expired token): the grant stays
 *   for `SPACE_ACCESS_GRACE_DAYS` from the first failed check, then ends.
 */
import { query } from '../../../core/db/postgres.js';
import { logAuditEvent } from '../../../core/services/audit-service.js';
import { invalidateRbacCache } from '../../../core/services/rbac-service.js';
import { getRedisClient, RedisCache } from '../../../core/services/redis-cache.js';
import { logger } from '../../../core/utils/logger.js';
import type { ConfluenceClient } from './confluence-client.js';

export const SPACE_ACCESS_GRACE_DAYS = 3;

export interface ManagedSpaceGrant {
  id: number;
  spaceKey: string;
  /** Exact stored value: a selection saved since then must not be removed. */
  verifiedAt: string;
}

interface RemovedGrant {
  id: number;
  space_key: string;
  principal_id: string;
  role_id: number;
}

type RemovalReason = 'confluence_access_lost' | 'confluence_unverified';

/** Read before asking Confluence, so a selection saved meanwhile is recognised. */
export async function loadManagedSpaceGrants(userId: string): Promise<ManagedSpaceGrant[]> {
  const result = await query<{ id: number; space_key: string; verified_at: string }>(
    `SELECT id, space_key, confluence_verified_at::TEXT AS verified_at
       FROM space_role_assignments
      WHERE principal_type = 'user' AND principal_id = $1
        AND confluence_verified_at IS NOT NULL`,
    [userId],
  );
  return result.rows.map((row) => ({ id: row.id, spaceKey: row.space_key, verifiedAt: row.verified_at }));
}

/** Apply a successful space listing. Returns the space keys whose grant ended. */
export async function applySpaceListing(
  client: Pick<ConfluenceClient, 'canSeeSpace'>,
  userId: string,
  grants: ManagedSpaceGrant[],
  listedKeys: ReadonlySet<string>,
): Promise<string[]> {
  const visible: number[] = [];
  const unverified: number[] = [];
  const lost: ManagedSpaceGrant[] = [];
  for (const grant of grants) {
    if (listedKeys.has(grant.spaceKey)) {
      visible.push(grant.id);
      continue;
    }
    // Offset paging can skip a space that is still there, and the listing only
    // holds global spaces. Never remove a grant on the listing alone.
    try {
      if (await client.canSeeSpace(grant.spaceKey)) visible.push(grant.id);
      else lost.push(grant);
    } catch (err) {
      logger.warn({ err, userId, spaceKey: grant.spaceKey }, 'Could not confirm space access in Confluence');
      unverified.push(grant.id);
    }
  }

  if (visible.length > 0) {
    await query(
      `UPDATE space_role_assignments
          SET confluence_verified_at = NOW(), confluence_unverified_since = NULL
        WHERE id = ANY($1::int[]) AND confluence_verified_at IS NOT NULL`,
      [visible],
    );
  }
  const expired = unverified.length > 0 ? await recordFailedSpaceCheck(userId, unverified) : [];
  if (lost.length === 0) return expired;

  const removed = await query<RemovedGrant>(
    `DELETE FROM space_role_assignments sra
      USING unnest($1::int[], $2::text[]) AS checked(id, verified_at)
      WHERE sra.id = checked.id
        AND sra.confluence_verified_at = checked.verified_at::timestamptz
      RETURNING sra.id, sra.space_key, sra.principal_id, sra.role_id`,
    [lost.map((grant) => grant.id), lost.map((grant) => grant.verifiedAt)],
  );
  await afterRemoval(removed.rows, 'confluence_access_lost');
  return [...expired, ...removed.rows.map((row) => row.space_key)];
}

/**
 * Confluence just gave no usable answer for this user (or for `ids` only).
 * Starts the grace period, or ends grants whose grace period is over. Removal
 * always follows a failed check of the same user, so a backend that was down
 * for days asks Confluence first. Returns the space keys whose grant ended.
 */
export async function recordFailedSpaceCheck(userId: string, ids: number[] | null = null): Promise<string[]> {
  await query(
    `UPDATE space_role_assignments
        SET confluence_unverified_since = NOW()
      WHERE principal_type = 'user' AND principal_id = $1
        AND confluence_verified_at IS NOT NULL
        AND confluence_unverified_since IS NULL
        AND ($2::int[] IS NULL OR id = ANY($2::int[]))`,
    [userId, ids],
  );
  const removed = await query<RemovedGrant>(
    `DELETE FROM space_role_assignments
      WHERE principal_type = 'user' AND principal_id = $1
        AND confluence_verified_at IS NOT NULL
        AND confluence_unverified_since < NOW() - make_interval(days => $3)
        AND ($2::int[] IS NULL OR id = ANY($2::int[]))
      RETURNING id, space_key, principal_id, role_id`,
    [userId, ids, SPACE_ACCESS_GRACE_DAYS],
  );
  await afterRemoval(removed.rows, 'confluence_unverified');
  return removed.rows.map((row) => row.space_key);
}

async function afterRemoval(rows: RemovedGrant[], reason: RemovalReason): Promise<void> {
  const redis = getRedisClient();
  for (const userId of new Set(rows.map((row) => row.principal_id))) {
    await invalidateRbacCache(userId);
    if (redis) await new RedisCache(redis).invalidateAllForUser(userId);
  }
  for (const row of rows) {
    logger.info({ userId: row.principal_id, spaceKey: row.space_key, reason }, 'Space access removed');
    const metadata = {
      spaceKey: row.space_key,
      principalType: 'user',
      principalId: row.principal_id,
      roleId: row.role_id,
      assignmentId: row.id,
      reason,
    };
    await logAuditEvent(null, 'ROLE_REVOKED', 'space', row.space_key, metadata);
    await logAuditEvent(null, 'SPACE_ACCESS_REVOKED', 'space', row.space_key, metadata);
  }
}
