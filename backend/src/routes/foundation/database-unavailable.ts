import type { FastifyInstance } from 'fastify';
import { isDatabaseConnectionUnavailableError } from '../../core/db/database-connection-errors.js';
import { logger } from '../../core/utils/logger.js';

/**
 * The whole public explanation of a database connection failure (#2013,
 * #2154). The global error handler sends a 503's message as it is, so the
 * driver's text (host, port, SQLSTATE) must never be put there.
 */
export const DATABASE_UNAVAILABLE_MESSAGE = 'Service temporarily unavailable';

export interface DatabaseUnavailableAnswers {
  /**
   * The unmarked 503 for a route whose own database call got or kept no
   * connection. Unmarked on purpose: a connection lost at COMMIT may have
   * committed, so the answer promises no rollback.
   */
  databaseUnavailable(err: unknown, operation: string): Error;
  /** Runs one database call of a route; only a connection-class failure changes into that 503. */
  orDatabaseUnavailable<T>(operation: string, call: () => Promise<T>): Promise<T>;
}

/** The one definition of that answer for the public auth and setup routes. */
export function databaseUnavailableAnswers(fastify: FastifyInstance): DatabaseUnavailableAnswers {
  const databaseUnavailable = (err: unknown, operation: string): Error => {
    logger.warn({ err, operation }, 'Database connection unavailable');
    return fastify.httpErrors.serviceUnavailable(DATABASE_UNAVAILABLE_MESSAGE);
  };
  return {
    databaseUnavailable,
    async orDatabaseUnavailable<T>(operation: string, call: () => Promise<T>): Promise<T> {
      try {
        return await call();
      } catch (err) {
        throw isDatabaseConnectionUnavailableError(err) ? databaseUnavailable(err, operation) : err;
      }
    },
  };
}
