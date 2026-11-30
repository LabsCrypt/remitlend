import pg, { type PoolClient } from 'pg';
import logger from '../utils/logger.js';

export type { PoolClient };

const { Pool } = pg;

// Parse pool configuration from environment
const maxPoolSize = process.env.DB_POOL_MAX ? parseInt(process.env.DB_POOL_MAX, 10) : 10;
const minPoolSize = process.env.DB_POOL_MIN ? parseInt(process.env.DB_POOL_MIN, 10) : 2;
const idleTimeoutMillis = process.env.DB_IDLE_TIMEOUT_MS
  ? parseInt(process.env.DB_IDLE_TIMEOUT_MS, 10)
  : 30000;
const connectionTimeoutMillis = process.env.DB_CONN_TIMEOUT_MS
  ? parseInt(process.env.DB_CONN_TIMEOUT_MS, 10)
  : 10000;
const statementTimeoutMillis = process.env.DB_STATEMENT_TIMEOUT_MS
  ? parseInt(process.env.DB_STATEMENT_TIMEOUT_MS, 10)
  : 30000;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  min: minPoolSize,
  max: maxPoolSize,
  idleTimeoutMillis,
  connectionTimeoutMillis,
});

let isShuttingDown = false;

// Periodic pool health metrics logging
const metricsInterval = setInterval(() => {
  logger.info('DB Pool Metrics', {
    total: pool.totalCount,
    idle: pool.idleCount,
    active: pool.totalCount - pool.idleCount,
    waiting: pool.waitingCount,
  });
}, 60000);

// Unref the interval so it doesn't keep the process alive
metricsInterval.unref();

// Set statement_timeout on every newly acquired connection
pool.on('connect', (client) => {
  client.query(`SET statement_timeout = ${statementTimeoutMillis}`);
});

// Log idle client errors
pool.on('error', (err: Error) => {
  logger.error('Unexpected error on idle client', err);
});

// Helper for transient failures
export const TRANSIENT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  '08000',
  '08003',
  '08006',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '40001', // serialization_failure
  '40P01', // deadlock_detected
]);
const MAX_RETRIES = 3;

const withRetry = async <T>(
  operation: () => Promise<T>,
  retries = MAX_RETRIES,
  delay = 500,
): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    const err = error as { code: string };
    if (retries > 0 && TRANSIENT_ERROR_CODES.has(err.code)) {
      logger.warn(
        `Transient db error (${err.code}). Retrying in ${delay}ms... (${retries} retries left)`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
      return withRetry(operation, retries - 1, delay * 2);
    }
    throw error;
  }
};

/**
 * Execute `fn` inside a single dedicated database transaction.
 *
 * A single PoolClient is checked out for the lifetime of the call so that
 * BEGIN / all DML / COMMIT all run on the **same** PostgreSQL connection.
 * If `fn` throws, or if any transient error is encountered, the transaction
 * is rolled back and the error is re-thrown after up to `maxRetries` attempts
 * with exponential back-off.
 *
 * @param fn         Callback that receives the pinned client.
 * @param maxRetries Number of retry attempts on transient errors (default 3).
 * @param baseDelayMs Initial back-off delay in milliseconds (doubles each retry).
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 200,
): Promise<T> {
  let attempt = 0;

  while (true) {
    const client = await getClient();
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        logger.error('Failed to rollback transaction', { rollbackError });
        releaseError =
          rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
      }

      const isTransient = TRANSIENT_ERROR_CODES.has((error as { code: string }).code);
      if (isTransient && attempt < maxRetries) {
        const delay = baseDelayMs * 2 ** attempt;
        attempt++;
        logger.warn(
          `Transient DB error in transaction (${(error as { code: string }).code}). ` +
            `Retrying in ${delay}ms (attempt ${attempt}/${maxRetries})`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      throw error;
    } finally {
      if (releaseError) {
        client.release(releaseError);
      } else {
        client.release();
      }
    }
  }
}

const checkExhaustion = () => {
  if (pool.totalCount >= maxPoolSize && pool.idleCount === 0) {
    logger.warn('DB Pool Exhaustion Warning: All connections are currently in use.', {
      waiting: pool.waitingCount,
      active: pool.totalCount,
    });
  }
};

const DML_REGEX = /^\s*(?:WITH\s+[\s\S]+?\)\s*)?(INSERT|UPDATE|DELETE|MERGE)\b/i;

/**
 * Checks whether a SQL statement is mutating DML (INSERT, UPDATE, DELETE, MERGE).
 * Bare DML statements must not be blanket-retried on transient errors to prevent
 * duplicate execution (e.g. duplicate contract_events or notifications) when a connection
 * drops after commit but before acknowledgement.
 */
export const isDmlStatement = (sql: string): boolean => {
  const cleaned = sql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--.*$/gm, '')
    .trim();
  return DML_REGEX.test(cleaned);
};

export interface QueryOptions {
  /**
   * Explicitly enable or disable retry for this query.
   * If omitted, read-only queries (SELECT) are retried on transient errors,
   * while mutating DML statements are NOT retried.
   */
  retry?: boolean;
}

export const query = async <T extends pg.QueryResultRow = any>(
  text: string,
  params?: unknown[],
  options?: QueryOptions,
): Promise<pg.QueryResult<T>> => {
  if (isShuttingDown) {
    throw new Error('Database pool is shutting down');
  }
  checkExhaustion();

  const isDml = isDmlStatement(text);
  const shouldRetry = options?.retry ?? !isDml;

  const execute = async () => {
    const start = Date.now();
    const result = await pool.query<T>(text, params);
    const duration = Date.now() - start;
    logger.debug('Executed query', {
      text: text.substring(0, 50),
      duration,
      rows: result.rowCount,
    });
    return result;
  };

  if (shouldRetry) {
    return withRetry(execute);
  }
  return execute();
};

/**
 * Convenience method for explicitly executing read-only statements with transient retry.
 */
export const queryReadOnly = async <T extends pg.QueryResultRow = any>(
  text: string,
  params?: unknown[],
): Promise<pg.QueryResult<T>> => {
  return query<T>(text, params, { retry: true });
};

/**
 * Convenience method for explicitly executing mutating statements without blanket retry.
 */
export const executeWrite = async <T extends pg.QueryResultRow = any>(
  text: string,
  params?: unknown[],
): Promise<pg.QueryResult<T>> => {
  return query<T>(text, params, { retry: false });
};

export const getClient = async () => {
  if (isShuttingDown) {
    throw new Error('Database pool is shutting down');
  }
  checkExhaustion();
  return withRetry(async () => {
    const client = await pool.connect();
    return client;
  });
};

/** Run one background job at a time across all application replicas. */
export const withAdvisoryLock = async <T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T | undefined> => {
  const client = await getClient();
  try {
    const result = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
      [key],
    );
    if (!result.rows[0]?.locked) return undefined;
    try {
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
    }
  } finally {
    client.release();
  }
};

const waitForPoolToDrain = async (timeoutMs: number): Promise<void> => {
  const startedAt = Date.now();

  while (pool.totalCount > 0 && pool.totalCount !== pool.idleCount) {
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`Timed out waiting for pool to drain active clients after ${timeoutMs}ms`);
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

export const closePool = async (options?: { timeoutMs?: number }) => {
  const timeoutMs = options?.timeoutMs ?? 10_000;
  isShuttingDown = true;
  clearInterval(metricsInterval);
  await waitForPoolToDrain(timeoutMs);
  await pool.end();
};

export { pool, pool as default };

// Add drain method for graceful shutdown
if (!(pool as any).drain) {
  (pool as any).drain = async () => {
    await pool.end();
  };
}
