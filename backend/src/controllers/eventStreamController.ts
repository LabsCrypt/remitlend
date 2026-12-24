import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { query } from '../db/connection.js';
import { AppError } from '../errors/AppError.js';
import { eventStreamService } from '../services/eventStreamService.js';
import logger from '../utils/logger.js';

const REPLAY_LIMIT = 100;

type DbEventRow = Record<string, unknown>;

const mapLoanEventRow = (row: DbEventRow) => ({
  eventId: String(row.event_id ?? ''),
  eventType: String(row.event_type ?? ''),
  loanId: row.loan_id !== undefined ? Number(row.loan_id) : undefined,
  address: String(row.address ?? row.borrower ?? ''),
  amount: row.amount !== undefined ? String(row.amount) : undefined,
  ledger: Number(row.ledger ?? 0),
  ledgerClosedAt: String(row.ledger_closed_at ?? ''),
  txHash: String(row.tx_hash ?? ''),
});

const parseLastEventId = (req: Request): string | null => {
  const headerValue = req.headers['last-event-id'];
  if (typeof headerValue === 'string' && headerValue.trim().length > 0) {
    return headerValue.trim();
  }

  if (Array.isArray(headerValue) && headerValue[0]?.trim()) {
    return headerValue[0].trim();
  }

  return null;
};

interface ReplayCursor {
  found: boolean;
  id: number | null;
}

/**
 * Resolve the Last-Event-ID header to its insertion id before replaying.
 * If the client supplies an unknown/expired cursor, callers skip the replay
 * rather than falling back to id > 0 and replaying the oldest history.
 */
const resolveReplayCursor = async (lastEventId: string | null): Promise<ReplayCursor> => {
  if (!lastEventId) {
    return { found: true, id: null };
  }

  const cursorResult = await query(
    `SELECT id FROM contract_events WHERE event_id = $1 LIMIT 1`,
    [lastEventId],
  );
  const row = cursorResult.rows[0] as { id?: unknown } | undefined;
  const id = typeof row?.id === 'number' ? row.id : Number(row?.id);

  if (!row || row.id === undefined || row.id === null || !Number.isFinite(id)) {
    return { found: false, id: null };
  }

  return { found: true, id };
};

const fetchReplayEvents = async (
  borrower: string | undefined,
  cursorId: number | null,
): Promise<DbEventRow[]> => {
  if (borrower) {
    const replayEvents = await query(
      `SELECT event_id, event_type, loan_id, address, amount, ledger, ledger_closed_at, tx_hash
         FROM contract_events
         WHERE address = $1
           AND ($2::bigint IS NULL OR id > $2)
         ORDER BY id ASC
         LIMIT $3`,
      [borrower, cursorId, REPLAY_LIMIT],
    );
    return replayEvents.rows as DbEventRow[];
  }

  const replayEvents = await query(
    `SELECT event_id, event_type, loan_id, address, amount, ledger, ledger_closed_at, tx_hash
       FROM contract_events
       WHERE ($1::bigint IS NULL OR id > $1)
       ORDER BY id ASC
       LIMIT $2`,
    [cursorId, REPLAY_LIMIT],
  );
  return replayEvents.rows as DbEventRow[];
};

/**
 * GET /api/events/stream?borrower=G...
 *
 * SSE endpoint for real-time loan events.
 * - With `?borrower=G...` — streams events for that specific borrower (requires JWT matching)
 * - Without `?borrower` — streams all events (requires API key for admin access)
 */
export const streamEvents = asyncHandler(async (req: Request, res: Response) => {
  const requestedBorrower = typeof req.query.borrower === 'string' ? req.query.borrower : undefined;
  const lastEventId = parseLastEventId(req);
  const userKey = req.user?.publicKey;
  const role = req.user?.role;

  if (!userKey) {
    throw AppError.unauthorized('Authentication required');
  }

  const isAdmin = role === 'admin';

  if (!isAdmin && requestedBorrower && requestedBorrower !== userKey) {
    throw AppError.forbidden('Borrowers can only subscribe to their own events');
  }

  const borrower = requestedBorrower ?? (isAdmin ? undefined : userKey);

  if (!eventStreamService.canOpenConnection(userKey)) {
    throw new AppError(
      `Maximum of ${eventStreamService.getMaxConnectionsPerUser()} SSE connections allowed per user`,
      429,
    );
  }

  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  let unsubscribe: () => void;

  if (borrower) {
    // Send replay events first (if Last-Event-ID is provided), otherwise
    // send recent events for initial context.
    try {
      const replayEvents = await query(
        `SELECT event_id, event_type, loan_id, address, amount, ledger, ledger_closed_at, tx_hash
           FROM contract_events
           WHERE address = $1
             AND (
               $2::text IS NULL
               OR id > (SELECT id FROM contract_events WHERE event_id = $2)
             )
           ORDER BY id ASC
           LIMIT $3`,
        [borrower, lastEventId, REPLAY_LIMIT],
      );

      if (replayEvents.rows.length > 0) {
        for (const row of replayEvents.rows) {
          eventStreamService.sendEvent(res, mapLoanEventRow(row as DbEventRow));
        }
      }
    } catch (err) {
      logger.withContext().error('SSE replay fetch error', { borrower, lastEventId, err });
    }

    unsubscribe = eventStreamService.subscribeAddress(userKey, borrower, res);
  } else {
    try {
      const replayEvents = await query(
        `SELECT event_id, event_type, loan_id, address, amount, ledger, ledger_closed_at, tx_hash
           FROM contract_events
           WHERE (
             $1::text IS NULL
             OR id > (SELECT id FROM contract_events WHERE event_id = $1)
           )
           ORDER BY id ASC
           LIMIT $2`,
        [lastEventId, REPLAY_LIMIT],
      );

      if (replayEvents.rows.length > 0) {
        for (const row of replayEvents.rows) {
          eventStreamService.sendEvent(res, mapLoanEventRow(row as DbEventRow));
        }
      }
    } catch (err) {
      logger.withContext().error('SSE admin replay fetch error', { lastEventId, err });
    }

    const counts = eventStreamService.getConnectionCount();
    res.write(`event: init\ndata: ${JSON.stringify({ type: 'init', connections: counts })}\n\n`);
    unsubscribe = eventStreamService.subscribeAll(userKey, res);
  }

  req.on('close', unsubscribe);
  req.on('error', unsubscribe);
});

/**
 * GET /api/events/status
 *
 * Returns the current SSE connection counts (admin use).
 */
export const getEventStreamStatus = asyncHandler(async (_req: Request, res: Response) => {
  const counts = eventStreamService.getConnectionCount();
  res.json({ success: true, data: counts });
});
