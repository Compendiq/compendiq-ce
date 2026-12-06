import type { PoolClient } from 'pg';

/**
 * Lock order of a transaction that can delete a page's derived AI state
 * (`purgeDerivedAiState`) against the #1116 shadow-migration DDL, which locks
 * `page_embeddings` and then `pages` in ACCESS EXCLUSIVE mode (#1981, #2153).
 *
 * Such a transaction takes `page_embeddings` as its FIRST lock: the first
 * statement after `BEGIN`, before the writer-runtime row, every advisory lock
 * and every read. While it waits there behind the DDL it holds nothing, and
 * while it holds its lock the DDL cannot hold `page_embeddings`, so the DDL is
 * never waiting for `pages` while this transaction holds a `pages` lock.
 */

/**
 * Dynamic owners (whether the transaction purges is decided inside it): the
 * weakest table lock. It conflicts only with ACCESS EXCLUSIVE, so the guard is
 * granted while a `CREATE INDEX` (SHARE) runs; a purge takes ROW EXCLUSIVE
 * through its own `DELETE` and waits for the build there. A guard requested
 * after a #1116 DDL has queued (behind the build) waits behind that DDL.
 */
export const PURGE_GUARD_LOCK = 'LOCK TABLE page_embeddings IN ACCESS SHARE MODE';

/**
 * Known-target owner (a direct policy write to `none`, which purges whenever
 * it commits): the DDL's table order in the mode embedding publication and
 * settlement use, so the writer waits for the vectors before it holds the
 * AI-policy key or a row.
 */
export const PURGE_VECTOR_TABLES_LOCK = 'LOCK TABLE page_embeddings, pages IN ROW EXCLUSIVE MODE';

/** The dynamic owner's first lock. Call it first on a transaction you began yourself. */
export async function lockDerivedAiPurgeGuard(client: Pick<PoolClient, 'query'>): Promise<void> {
  await client.query(PURGE_GUARD_LOCK);
}
