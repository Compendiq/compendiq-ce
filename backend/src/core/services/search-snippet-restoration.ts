/**
 * Keyword snippets: tag-shaped text of the selected passage, restored (#2111).
 *
 * `ts_headline` writes one space for every token its parser classifies as a
 * tag, so `Use <br> for a line break` is shown as `Use   for a line break`.
 * This module puts such tags back as text, for the rows one keyword search
 * returned, and only where the result is provably the passage PostgreSQL
 * selected. Any doubt keeps PostgreSQL's snippet.
 *
 * It is optional work. It starts when the mandatory answer (rows, facets,
 * total) is in hand, never rejects, and can only replace a snippet by its
 * restored form:
 *
 * - One statement, in its own short read-only transaction, on one pooled
 *   connection that is taken only when one is idle and nobody waits.
 * - Nothing is sent unless the checked-out client is idle on the server
 *   (nothing outstanding, protocol transaction status idle). A client that is
 *   not is destroyed: never rolled back and reused.
 * - The statement and idle-in-transaction limits are transaction-local,
 *   taken from the session's effective values and never raised; nothing is
 *   set on the session. The transaction ends with `ROLLBACK`, and the
 *   connection goes back to the pool only once that is answered.
 * - A row is restored only if, in the statement's own snapshot, the page is
 *   live, the caller may read it, and `ts_headline` of the body read there
 *   equals the first headline byte for byte. That is a statement about the
 *   headline; it does not say the page would be found again.
 */
import pg, { type Pool, type PoolClient } from 'pg';
import type { FtsLanguage } from '@compendiq/contracts';
import { getPool } from '../db/postgres.js';
import {
  isPositiveTermsQuery,
  PROJECTION_MAX_BODY_BYTES,
  PROJECTION_MAX_HEADLINE_UTF16_UNITS,
  PROJECTION_MAX_TAG_BYTES,
  PROJECTION_MAX_TAGS,
  tagTextSql,
} from '../utils/headline-projection.js';
import type { LexicalParser } from '../utils/lexical-query.js';
import { logger } from '../utils/logger.js';
import {
  HEADLINE_ALL_OPTIONS_SQL,
  HEADLINE_OPTIONS_SQL,
  restoredKeywordHeadlineHtml,
} from '../utils/snippet-html.js';
import { ALLOWED_FTS_LANGUAGES } from './fts-language.js';
import { visiblePagesPredicate } from './page-visibility.js';

/** Cap for the restoration statement's `statement_timeout`, in milliseconds. */
export const RESTORE_STATEMENT_TIMEOUT_MS = 300;

/**
 * The longest restoration may hold up the response, in milliseconds; also the
 * cap for the transaction's `idle_in_transaction_session_timeout`.
 */
export const RESTORE_DEADLINE_MS = 400;

export const RESTORATION_BEGIN_SQL = 'BEGIN READ ONLY';

/** Nothing to commit; settings and locks end with the transaction. */
export const RESTORATION_END_SQL = 'ROLLBACK';

/**
 * Transaction-local limits. `$1` caps `statement_timeout`, `$2` caps
 * `idle_in_transaction_session_timeout`, both in milliseconds. Each becomes
 * the session's effective value when that is positive and not above the cap,
 * else the cap (0 means disabled in PostgreSQL, so the cap applies): a
 * shorter limit from the server, database, role, connection or session is
 * kept, a longer one is lowered. The third argument of `set_config` is `true`:
 * the values end with the transaction. `lock_timeout` is not touched. Reads no
 * table.
 */
export const RESTORATION_LIMITS_SQL = `SELECT v.name, set_config(v.name, c.applied::text, true)
FROM (VALUES ('statement_timeout', $1::bigint), ('idle_in_transaction_session_timeout', $2::bigint)) AS v(name, cap)
CROSS JOIN LATERAL (SELECT (extract(epoch FROM current_setting(v.name)::interval) * 1000)::bigint AS ms OFFSET 0) e
CROSS JOIN LATERAL (SELECT CASE WHEN e.ms BETWEEN 1 AND v.cap THEN e.ms ELSE v.cap END AS applied OFFSET 0) c`;

/** OID of PostgreSQL's built-in `default` text search parser; the token types below are its own. */
const DEFAULT_PARSER_OID = 3722;
/** Token type `tag`: `ts_headline` writes one space for it. */
const TOKEN_TAG = 13;
/** `url`, `numhword`, `asciihword`, `hword`: `ts_headline` writes nothing; their parts follow as tokens. */
const TOKEN_COMPOUNDS = '5, 15, 16, 17';
/** `ts_headline` drops a token longer than this many bytes. */
const MAX_HEADLINE_TOKEN_BYTES = 2047;

/**
 * Does the caller have this one space now? A direct assignment, an assignment
 * to a group the caller is in, or administrator and the space is known: the
 * rows `getUserAccessibleSpaces` reads, asked for one key instead of every
 * key. Group principals are parsed as `visiblePagesPredicate` parses them, so
 * a malformed one denies where the resolver's cast would raise. Change both
 * definitions together; a test holds them equal.
 *
 * `keyExpr` is a column reference chosen by the caller in code, never data.
 */
export function currentSpaceAccessSql(userParamIdx: number, keyExpr: string): string {
  const user = `$${userParamIdx}::uuid`;
  return `(
      EXISTS (
        SELECT 1 FROM space_role_assignments grant_sra
          JOIN roles grant_role ON grant_role.id = grant_sra.role_id
         WHERE grant_sra.space_key = ${keyExpr}
           AND ((grant_sra.principal_type = 'user' AND grant_sra.principal_id = (${user})::text)
             OR (grant_sra.principal_type = 'group'
               AND (CASE WHEN grant_sra.principal_id ~ '^0*[0-9]{1,10}$'
                         THEN CASE WHEN grant_sra.principal_id::bigint <= 2147483647
                                   THEN grant_sra.principal_id::integer END
                    END) IN (SELECT grant_membership.group_id FROM group_memberships grant_membership
                              WHERE grant_membership.user_id = ${user})))
      )
      OR (EXISTS (SELECT 1 FROM users grant_admin WHERE grant_admin.id = ${user} AND grant_admin.role = 'admin')
          AND EXISTS (SELECT 1 FROM spaces grant_space WHERE grant_space.space_key = ${keyExpr}))
    )`;
}

/**
 * The restoration statement. `$1` the query, `$2` the space keys of the
 * Confluence candidates as the keyword statement returned them, `$3` the
 * caller, `$4` the candidates' ids, `$5` the keyword statement's headlines.
 * It returns one row per restored snippet and nothing for any other candidate.
 *
 * Each lateral is an inner join that reads the output of the one before it,
 * so nothing after the gate runs for a row the gate refused, the fence's
 * headline is computed for bodies within the cap only, and the parse only for
 * bodies that passed the fence. The gate's order is fixed by `CASE`: the size
 * test comes before any content is read.
 *
 * `ftsLang` and `parser` are the only interpolated values. PostgreSQL has no
 * bind-parameter form for a `regconfig` or a function name, so both are
 * checked against their closed lists here as well.
 */
export function restorationStatementSql(ftsLang: FtsLanguage, parser: LexicalParser): string {
  if (!ALLOWED_FTS_LANGUAGES.has(ftsLang)) throw new Error('Text search configuration outside the allow-list');
  if (parser !== 'websearch_to_tsquery' && parser !== 'plainto_tsquery') throw new Error('Unknown lexical parser');
  const tsquery = `${parser}('${ftsLang}', $1)`;
  return `SELECT c.id, rs.passage, rs.tags,
       (SELECT array_agg(ts_headline('${ftsLang}', ${tagTextSql('u.tag')}, ${tsquery}, ${HEADLINE_ALL_OPTIONS_SQL}) ORDER BY u.i)
          FROM unnest(rs.tags) WITH ORDINALITY AS u(tag, i)) AS tag_headlines,
       tsquerysend(${tsquery}) AS query_binary
FROM unnest($4::int[], $5::text[]) AS c(id, headline)
JOIN pages cp ON cp.id = c.id
CROSS JOIN LATERAL (
  SELECT substr(a.o1, h.p, h.n) AS passage, a.tags[k.k0 + 1 : k.k0 + k.k] AS tags
  FROM (
    -- The gate: the body, or no row. Size first; a body within the cap must hold
    -- a '<' and no selector character, under the built-in parser.
    SELECT cp.body_text AS body
    WHERE CASE WHEN octet_length(cp.body_text) > ${PROJECTION_MAX_BODY_BYTES} THEN FALSE
               ELSE strpos(cp.body_text, '<') > 0
                    AND strpos(cp.body_text, chr(1)) = 0 AND strpos(cp.body_text, chr(2)) = 0
                    AND (SELECT cfgparser FROM pg_ts_config WHERE oid = '${ftsLang}'::regconfig) = ${DEFAULT_PARSER_OID}
          END
    OFFSET 0
  ) g,
  LATERAL (
    -- The fence: PostgreSQL's own headline of the body read here is the first
    -- statement's headline, byte for byte.
    SELECT g.body AS body
    WHERE ts_headline('${ftsLang}', g.body, ${tsquery}, ${HEADLINE_OPTIONS_SQL}) = c.headline
    OFFSET 0
  ) f,
  LATERAL (
    -- The token stream as ts_headline would write it, with chr(1) for a tag.
    SELECT COALESCE(string_agg(CASE WHEN octet_length(t.token) > ${MAX_HEADLINE_TOKEN_BYTES} OR t.tokid IN (${TOKEN_COMPOUNDS}) THEN ''
                                    WHEN t.tokid = ${TOKEN_TAG} THEN chr(1)
                                    ELSE t.token END, '' ORDER BY t.ord), '') AS o1,
           array_agg(t.token ORDER BY t.ord) FILTER (WHERE t.tokid = ${TOKEN_TAG} AND octet_length(t.token) <= ${MAX_HEADLINE_TOKEN_BYTES}) AS tags
    FROM ts_parse(${DEFAULT_PARSER_OID}, f.body) WITH ORDINALITY AS t(tokid, token, ord)
    OFFSET 0
  ) a,
  LATERAL (SELECT translate(a.o1, chr(1), ' ') AS o, translate(c.headline, chr(1) || chr(2), '') AS d OFFSET 0) x,
  LATERAL (SELECT strpos(x.o, x.d) AS p, char_length(x.d) AS n OFFSET 0) h,
  LATERAL (SELECT char_length(left(a.o1, h.p - 1)) - char_length(replace(left(a.o1, h.p - 1), chr(1), '')) AS k0,
                  h.n - char_length(replace(substr(a.o1, h.p, h.n), chr(1), '')) AS k
           WHERE h.n > 0 AND h.p > 0 OFFSET 0) k
  WHERE strpos(substr(x.o, h.p + 1), x.d) = 0
    AND k.k BETWEEN 1 AND ${PROJECTION_MAX_TAGS}
    AND octet_length(array_to_string(a.tags[k.k0 + 1 : k.k0 + k.k], '')) <= ${PROJECTION_MAX_TAG_BYTES}
) rs
WHERE cp.deleted_at IS NULL
  AND ${visiblePagesPredicate(2, 3)}
  AND (cp.source <> 'confluence' OR ${currentSpaceAccessSql(3, 'cp.space_key')})
  AND EXISTS (SELECT 1 FROM users account WHERE account.id = $3::uuid AND account.deactivated_at IS NULL)`;
}

/** The columns of a keyword statement row that restoration reads. */
export interface KeywordSnippetRow {
  id: number;
  source: string;
  space_key: string | null;
  fuzzy: boolean;
  headline: string | null;
  headline_alternate: string | null;
}

/** The parser, language, query and caller the keyword statement ran with. */
export interface KeywordSnippetContext {
  ftsLang: FtsLanguage;
  parser: LexicalParser;
  q: string;
  userId: string;
}

interface RestorationRow {
  id: number;
  passage: string | null;
  tags: string[] | null;
  tag_headlines: Array<string | null> | null;
  query_binary: Buffer | null;
}

/** Why restoration declined without a database error. */
class RestorationDeclined extends Error {
  constructor(readonly reason: 'deadline' | 'not_idle') {
    super(reason);
  }
}

/**
 * What node-pg knows about its own connection. `getTransactionStatus()` is
 * public from pg 8.21; `@types/pg` declares neither member.
 */
interface ClientProtocolState {
  /** `true` when no statement is outstanding: the last wire event was a `ReadyForQuery`. */
  readyForQuery?: unknown;
  /** The status byte of the last `ReadyForQuery`: `I` idle, `T` in a transaction, `E` in a failed one. */
  getTransactionStatus?: unknown;
}

/**
 * Is no transaction block open on this connection's server session? Two facts
 * are needed: nothing outstanding, and status idle. The status alone is that
 * of an earlier `ReadyForQuery` while a statement is in flight. Anything else,
 * an absent field or method included, is "no".
 */
function isIdleOnServer(client: PoolClient): boolean {
  // Structural view of members the published types omit.
  const state = client as unknown as ClientProtocolState;
  return (
    state.readyForQuery === true &&
    typeof state.getTransactionStatus === 'function' &&
    state.getTransactionStatus.call(client) === 'I'
  );
}

function ignoreConnectionError(): void {
  // A session the server ends reports on the connection's `error` event after
  // the statement's own rejection; without a listener that event is fatal.
}

const DEADLINE = Symbol('deadline');

/**
 * `BEGIN READ ONLY`, the limits, the restoration statement and `ROLLBACK`,
 * each awaited before the next is sent, bounded by `RESTORE_DEADLINE_MS`.
 * Rejects with the failure; the connection is then back in the pool with the
 * settings it had, or destroyed.
 */
async function runRestoration(pool: Pool, text: string, values: unknown[]): Promise<RestorationRow[]> {
  /** Set once a checkout has passed the idle test. */
  let client: PoolClient | undefined;
  let handedBack = false;
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof DEADLINE>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      if (client && !handedBack) {
        handedBack = true;
        client.release(true);
      }
      resolve(DEADLINE);
    }, RESTORE_DEADLINE_MS);
  });

  const attempt = (async (): Promise<RestorationRow[]> => {
    const checkedOut = await pool.connect();
    // Stays until the connection is handed back; a destroyed connection keeps it.
    checkedOut.on('error', ignoreConnectionError);
    if (!isIdleOnServer(checkedOut)) {
      // Other code left a transaction or a statement on this connection.
      // Nothing is sent on it and it is not passed on to the next borrower.
      checkedOut.release(true);
      throw new RestorationDeclined('not_idle');
    }
    if (expired) {
      // Arrived after the deadline: idle and untouched.
      checkedOut.removeListener('error', ignoreConnectionError);
      checkedOut.release();
      throw new RestorationDeclined('deadline');
    }
    client = checkedOut;
    try {
      await checkedOut.query(RESTORATION_BEGIN_SQL);
      await checkedOut.query(RESTORATION_LIMITS_SQL, [RESTORE_STATEMENT_TIMEOUT_MS, RESTORE_DEADLINE_MS]);
      const answer = await checkedOut.query<RestorationRow>(text, values);
      return answer.rows;
    } finally {
      if (!handedBack) {
        let ended = false;
        try {
          await checkedOut.query(RESTORATION_END_SQL);
          ended = true;
        } catch {
          // Destroyed below.
        }
        if (!handedBack) {
          handedBack = true;
          // The transaction has ended on the server exactly when the answer to
          // ROLLBACK has arrived; only then is the session as it was.
          if (ended) {
            checkedOut.removeListener('error', ignoreConnectionError);
            checkedOut.release();
          } else {
            checkedOut.release(true);
          }
        }
      }
    }
  })();
  // An attempt abandoned at the deadline still settles; its rejection is consumed here.
  attempt.catch(() => undefined);

  try {
    const outcome = await Promise.race([attempt, deadline]);
    if (outcome === DEADLINE) throw new RestorationDeclined('deadline');
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

/** A fixed word or an SQLSTATE: never page, query or driver text. */
function failureReason(error: unknown): string {
  if (error instanceof RestorationDeclined) return error.reason;
  if (error instanceof pg.DatabaseError && typeof error.code === 'string') return error.code;
  return 'error';
}

/**
 * Restored snippets for the rows of one keyword search: page id → HTML-safe
 * fragment. A row absent from the map keeps `keywordHeadlineHtml`.
 *
 * Call it when rows, facets and total are in hand. It never rejects, sends
 * nothing when no row qualifies, the pool is busy or the checked-out client is
 * not idle on the server, and returns at most `RESTORE_DEADLINE_MS` later.
 */
export async function restoreKeywordSnippets(
  rows: readonly KeywordSnippetRow[],
  context: KeywordSnippetContext,
  pool: Pool = getPool(),
): Promise<Map<number, string>> {
  const restored = new Map<number, string>();
  // O(1) per row: `length` is the count of UTF-16 code units. A row with an
  // alternate headline has a selector character in its body and keeps the
  // #1964 path.
  const candidates = rows.filter(
    (row) =>
      !row.fuzzy &&
      row.headline !== null &&
      row.headline.length > 0 &&
      row.headline.length <= PROJECTION_MAX_HEADLINE_UTF16_UNITS &&
      row.headline_alternate === null,
  );
  if (candidates.length === 0) return restored;
  // Optional work never queues for a connection and never opens one.
  if (pool.waitingCount > 0 || !(pool.idleCount > 0)) return restored;

  let answers: RestorationRow[];
  try {
    const spaceKeys = new Set<string>();
    for (const row of candidates) {
      if (row.source === 'confluence' && row.space_key !== null) spaceKeys.add(row.space_key);
    }
    answers = await runRestoration(pool, restorationStatementSql(context.ftsLang, context.parser), [
      context.q,
      [...spaceKeys],
      context.userId,
      candidates.map((row) => row.id),
      candidates.map((row) => row.headline),
    ]);
  } catch (error) {
    logger.debug({ reason: failureReason(error) }, 'Keyword snippet restoration did not complete');
    return restored;
  }

  const headlines = new Map(candidates.map((row) => [row.id, row.headline]));
  for (const answer of answers) {
    try {
      const headline = headlines.get(answer.id);
      if (typeof headline !== 'string' || answer.passage === null || answer.tags === null) continue;
      const html = restoredKeywordHeadlineHtml(
        headline,
        answer.passage,
        answer.tags,
        answer.tag_headlines,
        isPositiveTermsQuery(answer.query_binary),
      );
      if (html !== null) restored.set(answer.id, html);
    } catch {
      // This row keeps PostgreSQL's snippet; the others are unaffected.
    }
  }
  return restored;
}
