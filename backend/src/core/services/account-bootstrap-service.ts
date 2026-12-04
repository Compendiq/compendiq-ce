import pg, { type PoolClient } from 'pg';
import { getPool } from '../db/postgres.js';
import { isDatabaseConnectionUnavailableError } from '../db/database-connection-errors.js';
import {
  getEffectiveRegistrationPolicy,
  realAdminExists,
} from './registration-policy-service.js';

export interface CreatedLocalUser {
  id: string;
  username: string;
  role: 'admin' | 'user';
  email: string | null;
  display_name: string | null;
}

export interface RegistrationUserInput {
  username: string;
  passwordHash: string;
  email: string | null;
  displayName: string | null;
}

export type RegistrationUserResult =
  | { kind: 'created'; user: CreatedLocalUser }
  | { kind: 'registration_disabled' };

/**
 * Serialize every writer that can end the no-real-admin bootstrap window.
 *
 * SHARE ROW EXCLUSIVE conflicts with the ROW EXCLUSIVE lock taken by INSERT,
 * UPDATE, and DELETE. Both public bootstrap routes therefore make their policy
 * decision and user/settings writes in one transaction, and unrelated user
 * mutations cannot cross that decision. Password hashing happens before this
 * short critical section.
 *
 * The transaction owns its connection's errors for the whole checkout
 * (#2154). pg-pool removes its idle `error` listener while a client is
 * checked out, and pg emits `error` on the client when its socket dies, so
 * without a listener here a connection lost mid-transaction or at COMMIT
 * would be an uncaught exception instead of reaching the route. A client
 * whose connection failed, or that could not roll back, is discarded.
 *
 * The error it rejects with: (1) a definitive server answer (a
 * DatabaseError whose SQLSTATE is not connection-class, such as 23505) as it
 * is, even if a socket or rollback error follows it, so the routes' existing
 * mappings hold; (2) otherwise the captured connection error, because the
 * operation often reports only its secondary symptom ("Client has
 * encountered a connection error and is not queryable"); (3) otherwise the
 * operation's error. A connection lost at COMMIT therefore still reaches the
 * route as a connection failure, although the transaction may have committed.
 */
async function withSerializedUserBootstrap<T>(
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();
  let connectionError: Error | undefined;
  const onConnectionError = (error: Error) => {
    connectionError ??= error;
  };
  client.on('error', onConnectionError);
  let transactionStarted = false;
  let rollbackError: Error | undefined;

  try {
    await client.query('BEGIN');
    transactionStarted = true;
    await client.query('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE');
    const result = await work(client);
    await client.query('COMMIT');
    transactionStarted = false;
    return result;
  } catch (err) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (failedRollback) {
        rollbackError = failedRollback instanceof Error ? failedRollback : new Error(String(failedRollback));
      }
    }
    if (err instanceof pg.DatabaseError && !isDatabaseConnectionUnavailableError(err)) throw err;
    throw connectionError ?? err;
  } finally {
    client.removeListener('error', onConnectionError);
    client.release(connectionError ?? rollbackError);
  }
}

/**
 * Create a self-registered account under the definitive registration policy.
 * The policy is re-evaluated while holding the shared bootstrap lock because a
 * setup request can create the first admin after the route's cheap preflight.
 */
export async function createRegistrationUser(
  input: RegistrationUserInput,
): Promise<RegistrationUserResult> {
  return withSerializedUserBootstrap(async (client) => {
    // A lost connection is an outage, never `registration_disabled` (#2154).
    const policy = await getEffectiveRegistrationPolicy(client, { propagateConnectionErrors: true });
    if (!policy.allowRegistration) {
      return { kind: 'registration_disabled' };
    }

    const role = policy.bootstrap ? 'admin' : 'user';
    const result = await client.query<CreatedLocalUser>(
      `INSERT INTO users (username, password_hash, role, email, display_name)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, username, role, email, display_name`,
      [input.username, input.passwordHash, role, input.email, input.displayName],
    );
    const user = result.rows[0]!;

    await client.query('INSERT INTO user_settings (user_id) VALUES ($1)', [user.id]);
    return { kind: 'created', user };
  });
}

/**
 * Create the setup wizard's initial administrator under the same lock and the
 * same real-admin definition used by registration. A null result means another
 * request already completed bootstrap.
 */
export async function createSetupAdministrator(
  username: string,
  passwordHash: string,
): Promise<CreatedLocalUser | null> {
  return withSerializedUserBootstrap(async (client) => {
    if (await realAdminExists(client)) {
      return null;
    }

    const result = await client.query<CreatedLocalUser>(
      `INSERT INTO users (username, password_hash, role)
       VALUES ($1, $2, 'admin')
       RETURNING id, username, role, email, display_name`,
      [username, passwordHash],
    );
    const user = result.rows[0]!;

    await client.query('INSERT INTO user_settings (user_id) VALUES ($1)', [user.id]);
    return user;
  });
}
