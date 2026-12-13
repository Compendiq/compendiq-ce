import type { Pool, PoolClient } from 'pg';
import { getPool } from '../../core/db/postgres.js';
import { visiblePagesPredicate } from '../../core/services/page-visibility.js';
import { currentSpaceAccessSql, isIdleOnServer, RESTORATION_LIMITS_SQL } from '../../core/services/search-snippet-restoration.js';
import { logger } from '../../core/utils/logger.js';

const LINK_DEADLINE_MS = 1_000;

// A sync-first child can already be restricted. Check its committed PK,
// binding, current grants (not the admission cache) and detail visibility
// in one fresh snapshot, even if the database default is REPEATABLE READ.
const VISIBLE_SQL = `SELECT 1 FROM pages cp
  WHERE cp.id = $1 AND cp.source = 'confluence' AND cp.confluence_id = $4
    AND cp.deleted_at IS NULL AND ${visiblePagesPredicate(3, 2)}
    AND ${currentSpaceAccessSql(2, 'cp.space_key')}
    AND EXISTS (SELECT 1 FROM users WHERE id = $2 AND deactivated_at IS NULL)`;

/** Publication is durable. Losing this optional link must never invite a second create. */
export async function canLinkCreatedPage(
  pageId: number,
  publication: { actorId: string; spaceKey: string; confluenceId: string },
  pool: Pool = getPool(),
): Promise<boolean> {
  const cutoff = performance.now() + LINK_DEADLINE_MS;
  let stopped = false;
  let stop!: () => void;
  const interrupted = new Promise<false>((resolve) => {
    stop = () => { stopped = true; resolve(false); };
  });
  const timer = setTimeout(stop, LINK_DEADLINE_MS);
  // A timer can run late. Recheck before each send and before disclosing the key.
  const remaining = () => stopped ? 0 : Math.ceil(cutoff - performance.now());
  let active: PoolClient | undefined;
  let rolledBack = false;

  const read = async () => {
    const client = await pool.connect();
    if (!isIdleOnServer(client)) {
      client.release(true);
      return false;
    }
    if (remaining() <= 0) {
      client.release();
      return false;
    }
    active = client;
    client.on('error', stop);
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY');
    const budget = remaining();
    if (budget <= 0) return false;
    // Transaction-local statement (including lock waits) and idle caps. A socket
    // close alone cannot interrupt a PostgreSQL lock wait. Keep tighter limits.
    await client.query(RESTORATION_LIMITS_SQL, [budget, budget]);
    if (remaining() <= 0) return false;
    const result = await client.query(VISIBLE_SQL, [
      pageId, publication.actorId, [publication.spaceKey], publication.confluenceId,
    ]);
    if (remaining() <= 0) return false;
    await client.query('ROLLBACK');
    rolledBack = isIdleOnServer(client);
    return rolledBack && result.rowCount === 1;
  };

  let visible: boolean;
  try {
    // The race observes late rejections too. Only its winner disposes an active lease.
    visible = await Promise.race([read(), interrupted]);
  } catch {
    logger.warn('Could not confirm visibility of the created Confluence page');
    return false;
  } finally {
    clearTimeout(timer);
    if (active) {
      active.off('error', stop);
      active.release(rolledBack && remaining() > 0 ? undefined : true);
    }
  }
  return visible && remaining() > 0;
}
