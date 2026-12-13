/**
 * What leaves a request whose response text is withheld when the driver ended
 * it (#2146, review C18): an HTTP parser error holds the bytes it could not
 * parse (`data`), a socket error holds the socket, and either can reach a log
 * line as an enumerable property of `err`. The rebuilt error keeps what the
 * readers of a failed request decide by and nothing else:
 *
 * - `name`, `code` and `statusCode`, each only in the form a library constant
 *   has;
 * - the nesting: `cause`, and an `AggregateError` with its `errors` (#1916:
 *   the retry decision reads codes through causes and aggregate connection
 *   attempts);
 * - a fixed message that names `name` and `code`, and the transient codes
 *   `isTransientError` looks for in a message when no `code` decides.
 *
 * No raw error, no raw message, no stack of the raw error and no other
 * property is carried over.
 */

/** An identifier a class name can be: no spaces, no punctuation. */
const NAME_FORM = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

/** An error code as Node, undici and llhttp spell them: `ECONNRESET`, `UND_ERR_SOCKET`, `HPE_INVALID_CONSTANT`. */
const CODE_FORM = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * The codes `isTransientError` accepts from a message alone. Kept in the
 * rebuilt message so that an error it retried is still retried.
 */
const TRANSIENT_MESSAGE_CODES = ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'] as const;

type RebuiltError = Error & { code?: string | number; statusCode?: number };

function identifiersOf(raw: object): { name: string; code: string | number | undefined; statusCode: number | undefined; inMessage: string[] } {
  const given = raw as { name?: unknown; code?: unknown; statusCode?: unknown; message?: unknown };
  const name = typeof given.name === 'string' && NAME_FORM.test(given.name) ? given.name : 'Error';
  const code = typeof given.code === 'string'
    ? (CODE_FORM.test(given.code) ? given.code : undefined)
    : (typeof given.code === 'number' && Number.isSafeInteger(given.code) ? given.code : undefined);
  const statusCode = typeof given.statusCode === 'number' && Number.isInteger(given.statusCode)
    && given.statusCode >= 100 && given.statusCode <= 599
    ? given.statusCode
    : undefined;
  const message = raw instanceof Error && typeof given.message === 'string' ? given.message : '';
  const inMessage = TRANSIENT_MESSAGE_CODES.filter((transient) => transient !== code && message.includes(transient));
  return { name, code, statusCode, inMessage };
}

function rebuild(raw: unknown, inProgress: Set<object>): RebuiltError {
  if (typeof raw !== 'object' || raw === null) {
    return new Error('Confluence request failed without a readable answer (Error); what the connection reported is not shown for this operation.');
  }
  const { name, code, statusCode, inMessage } = identifiersOf(raw);
  const named = [name, ...(code === undefined ? [] : [String(code)]), ...inMessage].join(' ');
  const message = `Confluence request failed without a readable answer (${named}); what the connection reported is not shown for this operation.`;

  // A chain that leads back to an error still being rebuilt ends there, as it does for a reader that tracks what it saw.
  let members: RebuiltError[] | null = null;
  let cause: RebuiltError | undefined;
  if (!inProgress.has(raw)) {
    inProgress.add(raw);
    if (raw instanceof AggregateError) members = raw.errors.map((member: unknown) => rebuild(member, inProgress));
    if ('cause' in raw && raw.cause !== undefined) cause = rebuild(raw.cause, inProgress);
    inProgress.delete(raw);
  }

  const rebuilt: RebuiltError = members === null ? new Error(message) : new AggregateError(members, message);
  rebuilt.name = name;
  if (code !== undefined) rebuilt.code = code;
  if (statusCode !== undefined) rebuilt.statusCode = statusCode;
  if (cause !== undefined) Object.defineProperty(rebuilt, 'cause', { value: cause, writable: true, configurable: true, enumerable: false });
  return rebuilt;
}

/** The content-free form of `error`; see the module comment. */
export function withoutDriverText(error: unknown): Error {
  return rebuild(error, new Set());
}

/**
 * A 3xx answer to a request that follows no redirect (#2146, review C20). A
 * redirect names another receiver, and what a restore sends and reads is bound
 * to the destination it checked. The error holds the status and nothing else:
 * `Location` and the body are received data and are never read into it. It has
 * no `statusCode`, so the application answers its ordinary 500 and not a 3xx
 * of its own; nothing retries it.
 */
export class ConfluenceRedirectError extends Error {
  readonly redirectStatus: number;

  constructor(redirectStatus: number) {
    super(
      `Confluence API error: HTTP ${redirectStatus}. Confluence answered with a redirect, `
      + 'which is not followed for this operation; where it points is not shown.',
    );
    this.name = 'ConfluenceRedirectError';
    this.redirectStatus = redirectStatus;
  }
}
