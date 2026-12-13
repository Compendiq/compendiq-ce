/** Cap for the restoration statement's `statement_timeout`, in milliseconds. */
export const RESTORE_STATEMENT_TIMEOUT_MS = 300;

/**
 * The longest restoration may hold up the response, in milliseconds; also the
 * cap for the transaction's `idle_in_transaction_session_timeout`.
 */
export const RESTORE_DEADLINE_MS = 400;
