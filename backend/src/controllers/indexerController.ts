import type { Request, Response } from 'express';
import { xdr } from '@stellar/stellar-sdk';
import { query } from '../db/connection.js';
import { EventIndexer, type SorobanRawEvent } from '../services/eventIndexer.js';
import {
  SUPPORTED_WEBHOOK_EVENT_TYPES,
  webhookService,
  type WebhookEventType,
} from '../services/webhookService.js';
import {
  createCursorPaginatedResponse,
  decodeCursor,
  encodeCursor,
  parseCursorQueryParams,
  parseKeysetParams,
  parseQueryParams,
} from '../utils/pagination.js';
import { parseCappedLimit } from '../utils/queryHelpers.js';
import { getStellarRpcUrl } from '../config/stellar.js';
import { isPrivateHost } from '../utils/webhookUrlSecurity.js';
import { cacheService } from '../services/cacheService.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { AppError } from '../errors/AppError.js';
import logger from '../utils/logger.js';

// `/status` is polled by operators and monitoring. The two aggregates below
// scan `contract_events` (the largest table), so their results are cached for a
// short TTL instead of running on every request.
const INDEXER_STATUS_COUNTS_CACHE_KEY = 'indexer:status:event-counts';
const INDEXER_STATUS_COUNTS_TTL_SECONDS = 30;

type IndexerEventCounts = {
  totalEvents: number;
  eventsByType: Record<string, number>;
};

const getIndexerEventCounts = async (): Promise<IndexerEventCounts> => {
  const cached = await cacheService.get<IndexerEventCounts>(INDEXER_STATUS_COUNTS_CACHE_KEY);

  if (
    cached &&
    typeof cached.totalEvents === 'number' &&
    cached.eventsByType &&
    typeof cached.eventsByType === 'object'
  ) {
    return cached;
  }

  const [eventCounts, totalEvents] = await Promise.all([
    query(
      `SELECT event_type, COUNT(*) as count
       FROM contract_events
       GROUP BY event_type`,
      [],
    ),
    query('SELECT COUNT(*) as total FROM contract_events', []),
  ]);

  const counts: IndexerEventCounts = {
    totalEvents: Number.parseInt(totalEvents.rows[0]?.total ?? '0', 10),
    eventsByType: eventCounts.rows.reduce(
      (acc, row) => {
        acc[row.event_type] = Number.parseInt(row.count, 10);
        return acc;
      },
      {} as Record<string, number>,
    ),
  };

  await cacheService.set(
    INDEXER_STATUS_COUNTS_CACHE_KEY,
    counts,
    INDEXER_STATUS_COUNTS_TTL_SECONDS,
  );

  return counts;
};

const buildEventFilters = (req: Request, baseParams: unknown[], initialWhereClause: string) => {
  const { status, dateRange, amountRange } = parseQueryParams(req);
  const params = [...baseParams];
  let whereClause = initialWhereClause;

  const appendCondition = (condition: string) => {
    whereClause += whereClause.includes('WHERE') ? ` AND ${condition}` : ` WHERE ${condition}`;
  };

  const requestedStatus =
    status && status !== 'all'
      ? status
      : typeof req.query.eventType === 'string'
        ? req.query.eventType
        : null;

  if (requestedStatus) {
    params.push(requestedStatus);
    appendCondition(`event_type = $${params.length}`);
  }

  if (amountRange) {
    params.push(amountRange.min, amountRange.max);
    appendCondition(`CAST(amount AS NUMERIC) BETWEEN $${params.length - 1} AND $${params.length}`);
  }

  if (dateRange) {
    params.push(dateRange.start.toISOString(), dateRange.end.toISOString());
    appendCondition(`ledger_closed_at BETWEEN $${params.length - 1} AND $${params.length}`);
  }

  return { params, whereClause };
};

type QuarantineEventRow = {
  id: number;
  event_id: string;
  ledger: number;
  tx_hash: string;
  contract_id: string;
  raw_xdr: unknown;
  error_message: string;
  quarantined_at: string;
};

const buildIndexerFromConfig = (): EventIndexer => {
  const contractIds = [
    process.env.LOAN_MANAGER_CONTRACT_ID,
    process.env.LENDING_POOL_CONTRACT_ID,
    process.env.REMITTANCE_NFT_CONTRACT_ID,
    process.env.MULTISIG_GOVERNANCE_CONTRACT_ID,
  ].filter((id): id is string => Boolean(id && id.trim().length > 0));

  if (contractIds.length === 0) {
    throw new Error('At least one indexer contract ID must be configured');
  }

  const rpcUrl = getStellarRpcUrl();
  const batchSize = Number(process.env.INDEXER_BATCH_SIZE ?? 100);

  return new EventIndexer({
    rpcUrl,
    contractConfigs: contractIds.map((contractId) => ({ contractId })),
    pollIntervalMs: 30_000,
    batchSize,
  });
};

const decodeQuarantinedRawEvent = (row: QuarantineEventRow): SorobanRawEvent | null => {
  const raw = row.raw_xdr;
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const candidate = raw as {
    id?: unknown;
    topics?: unknown;
    value?: unknown;
    ledger?: unknown;
    ledgerClosedAt?: unknown;
    txHash?: unknown;
    contractId?: unknown;
  };

  if (!Array.isArray(candidate.topics) || typeof candidate.value !== 'string') {
    return null;
  }

  const topics = candidate.topics.filter((topic): topic is string => typeof topic === 'string');

  if (topics.length !== candidate.topics.length) {
    return null;
  }

  try {
    const topicValues = topics.map((topic) => xdr.ScVal.fromXDR(topic, 'base64'));
    const value = xdr.ScVal.fromXDR(candidate.value, 'base64');
    const ledgerClosedAt =
      typeof candidate.ledgerClosedAt === 'string' ? candidate.ledgerClosedAt : row.quarantined_at;

    return {
      id: row.event_id,
      pagingToken: String(row.ledger),
      topic: topicValues,
      value,
      ledger: row.ledger,
      ledgerClosedAt,
      txHash: typeof candidate.txHash === 'string' ? candidate.txHash : row.tx_hash,
      contractId: typeof candidate.contractId === 'string' ? candidate.contractId : row.contract_id,
    };
  } catch (error) {
    logger.withContext().warn('Failed to decode quarantined raw event', {
      quarantineId: row.id,
      eventId: row.event_id,
      error,
    });
    return null;
  }
};

/**
 * Get indexer status
 */
export const getIndexerStatus = async (_req: Request, res: Response) => {
  try {
    const result = await query(
      'SELECT last_ledger, updated_at FROM indexer_state WHERE contract = $1 LIMIT 1',
      [process.env.LOAN_MANAGER_CONTRACT_ID ?? 'default'],
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Indexer state not found',
      });
    }

    const state = result.rows[0];
    const { totalEvents, eventsByType } = await getIndexerEventCounts();

    return res.json({
      success: true,
      data: {
        lastIndexedLedger: Number(state.last_ledger),
        lastIndexedCursor: null,
        lastUpdated: state.updated_at,
        totalEvents,
        eventsByType,
      },
    });
  } catch (error) {
    logger.withContext().error('Failed to get indexer status', { error });
    return res.status(500).json({
      success: false,
      message: 'Failed to get indexer status',
    });
  }
};

/**
 * Get loan events for a specific borrower
 */
export const getBorrowerEvents = asyncHandler(async (req: Request, res: Response) => {
  const borrowerParam = req.params.borrower;
  const borrower = Array.isArray(borrowerParam) ? borrowerParam[0] : borrowerParam;
  if (!borrower) {
    throw AppError.badRequest('Borrower is required');
  }

  const snapshotSeq = typeof req.query.snapshot_seq === 'string' ? req.query.snapshot_seq : null;
  const cursorStr = typeof req.query.cursor === 'string' ? req.query.cursor : null;
  const limitParam = typeof req.query.limit === 'string' ? req.query.limit : null;

  const {
    snapshotSeq: parsedSnapshotSeq,
    cursor: parsedCursor,
    limit,
  } = parseKeysetParams(snapshotSeq, cursorStr, limitParam);

  let decodedCursor = null;
  if (parsedCursor) {
    decodedCursor = decodeCursor(parsedCursor);
  }

  const { params: filterParams, whereClause: filterClause } = buildEventFilters(
    req,
    [borrower],
    'WHERE address = $1',
  );

  const params = [...filterParams];
  let whereClause = filterClause;

  let actualSnapshotSeq = parsedSnapshotSeq;
  if (actualSnapshotSeq === BigInt(0)) {
    const maxSeqResult = await query('SELECT MAX(seq) as max_seq FROM contract_events', []);
    actualSnapshotSeq = BigInt(maxSeqResult.rows[0]?.max_seq ?? 0);
  }

  params.push(actualSnapshotSeq.toString());
  const snapshotClause = `seq <= $${params.length}`;
  whereClause += whereClause.includes('WHERE')
    ? ` AND ${snapshotClause}`
    : ` WHERE ${snapshotClause}`;

  if (decodedCursor) {
    params.push(decodedCursor.createdAt.toISOString());
    params.push(decodedCursor.createdAt.toISOString());
    params.push(decodedCursor.seq.toString());
    const keysetClause = `(created_at < $${params.length - 2} OR (created_at = $${params.length - 1} AND seq < $${params.length}))`;
    whereClause += ` AND ${keysetClause}`;
  }

  params.push(limit + 1);

  const queryText = `
    SELECT event_id, event_type, loan_id, address, amount,
           ledger, ledger_closed_at, tx_hash, created_at, id, seq
    FROM contract_events
    ${whereClause}
    ORDER BY created_at DESC, seq DESC
    LIMIT $${params.length}
  `;

  logger.debug('getBorrowerEvents keyset query', {
    queryText,
    queryParams: params,
  });

  const result = await query(queryText, params);
  const hasNext = result.rows.length > limit;
  const events = hasNext ? result.rows.slice(0, limit) : result.rows;

  let nextCursor: string | null = null;
  if (hasNext && events.length > 0) {
    const lastEvent = events[events.length - 1];
    nextCursor = encodeCursor(new Date(lastEvent.created_at), BigInt(lastEvent.seq));
  }

  const countParams = [...filterParams];
  countParams.push(actualSnapshotSeq.toString());
  const countWhereClause =
    filterClause +
    (filterClause.includes('WHERE')
      ? ` AND seq <= $${countParams.length}`
      : ` WHERE seq <= $${countParams.length}`);

  const totalResult = await query(
    `SELECT COUNT(*) as count FROM contract_events ${countWhereClause}`,
    countParams,
  );
  const totalAtSnapshot = Number.parseInt(totalResult.rows[0].count, 10);

  res.json({
    success: true,
    data: {
      address: borrower,
      items: events,
    },
    page: {
      next_cursor: nextCursor,
      snapshot_seq: actualSnapshotSeq.toString(),
      total_at_snapshot: totalAtSnapshot,
      limit,
    },
  });
});

/**
 * Get events for a specific loan
 */
export const getLoanEvents = asyncHandler(async (req: Request, res: Response) => {
  const loanIdParam = req.params.loanId;
  const loanId = Array.isArray(loanIdParam) ? loanIdParam[0] : loanIdParam;
  const snapshotSeq = typeof req.query.snapshot_seq === 'string' ? req.query.snapshot_seq : null;
  const cursorStr = typeof req.query.cursor === 'string' ? req.query.cursor : null;
  const limitParam = typeof req.query.limit === 'string' ? req.query.limit : null;

  if (!loanId) {
    throw AppError.badRequest('Loan ID is required');
  }

  const {
    snapshotSeq: parsedSnapshotSeq,
    cursor: parsedCursor,
    limit,
  } = parseKeysetParams(snapshotSeq, cursorStr, limitParam);

  let decodedCursor = null;
  if (parsedCursor) {
    decodedCursor = decodeCursor(parsedCursor);
  }

  const { params: filterParams, whereClause: filterClause } = buildEventFilters(
    req,
    [loanId],
    'WHERE loan_id = $1',
  );

  const params = [...filterParams];
  let whereClause = filterClause;

  let actualSnapshotSeq = parsedSnapshotSeq;
  if (actualSnapshotSeq === BigInt(0)) {
    const maxSeqResult = await query('SELECT MAX(seq) as max_seq FROM contract_events', []);
    actualSnapshotSeq = BigInt(maxSeqResult.rows[0]?.max_seq ?? 0);
  }

  params.push(actualSnapshotSeq.toString());
  const snapshotClause = `seq <= $${params.length}`;
  whereClause += whereClause.includes('WHERE')
    ? ` AND ${snapshotClause}`
    : ` WHERE ${snapshotClause}`;

  if (decodedCursor) {
    params.push(decodedCursor.createdAt.toISOString());
    params.push(decodedCursor.createdAt.toISOString());
    params.push(decodedCursor.seq.toString());
    const keysetClause = `(created_at < $${params.length - 2} OR (created_at = $${params.length - 1} AND seq < $${params.length}))`;
    whereClause += ` AND ${keysetClause}`;
  }

  params.push(limit + 1);

  const queryText = `
    SELECT event_id, event_type, loan_id, address, amount,
           ledger, ledger_closed_at, tx_hash, created_at, id, seq
    FROM contract_events
    ${whereClause}
    ORDER BY created_at DESC, seq DESC
    LIMIT $${params.length}
  `;

  const result = await query(queryText, params);
  const hasNext = result.rows.length > limit;
  const events = hasNext ? result.rows.slice(0, limit) : result.rows;

  let nextCursor: string | null = null;
  if (hasNext && events.length > 0) {
    const lastEvent = events[events.length - 1];
    nextCursor = encodeCursor(new Date(lastEvent.created_at), BigInt(lastEvent.seq));
  }

  const countParams = [...filterParams];
  countParams.push(actualSnapshotSeq.toString());
  const countWhereClause =
    filterClause +
    (filterClause.includes('WHERE')
      ? ` AND seq <= $${countParams.length}`
      : ` WHERE seq <= $${countParams.length}`);

  const totalResult = await query(
    `SELECT COUNT(*) as count FROM contract_events ${countWhereClause}`,
    countParams,
  );
  const totalAtSnapshot = Number.parseInt(totalResult.rows[0].count, 10);

  res.json({
    success: true,
    data: {
      loanId: Number.parseInt(loanId, 10),
      items: events,
    },
    page: {
      next_cursor: nextCursor,
      snapshot_seq: actualSnapshotSeq.toString(),
      total_at_snapshot: totalAtSnapshot,
      limit,
    },
  });
});

/**
 * Get recent events
 */
export const getRecentEvents = asyncHandler(async (req: Request, res: Response) => {
  const snapshotSeq = typeof req.query.snapshot_seq === 'string' ? req.query.snapshot_seq : null;
  const cursorStr = typeof req.query.cursor === 'string' ? req.query.cursor : null;
  const limitParam = typeof req.query.limit === 'string' ? req.query.limit : null;

  const {
    snapshotSeq: parsedSnapshotSeq,
    cursor: parsedCursor,
    limit,
  } = parseKeysetParams(snapshotSeq, cursorStr, limitParam);

  let decodedCursor = null;
  if (parsedCursor) {
    decodedCursor = decodeCursor(parsedCursor);
  }

  const { params: filterParams, whereClause: filterClause } = buildEventFilters(req, [], '');

  const params = [...filterParams];
  let whereClause = filterClause;

  let actualSnapshotSeq = parsedSnapshotSeq;
  if (actualSnapshotSeq === BigInt(0)) {
    const maxSeqResult = await query('SELECT MAX(seq) as max_seq FROM contract_events', []);
    actualSnapshotSeq = BigInt(maxSeqResult.rows[0]?.max_seq ?? 0);
  }

  params.push(actualSnapshotSeq.toString());
  const snapshotClause = `seq <= $${params.length}`;
  whereClause += whereClause.includes('WHERE')
    ? ` AND ${snapshotClause}`
    : ` WHERE ${snapshotClause}`;

  if (decodedCursor) {
    params.push(decodedCursor.createdAt.toISOString());
    params.push(decodedCursor.createdAt.toISOString());
    params.push(decodedCursor.seq.toString());
    const keysetClause = `(created_at < $${params.length - 2} OR (created_at = $${params.length - 1} AND seq < $${params.length}))`;
    whereClause += ` AND ${keysetClause}`;
  }

  params.push(limit + 1);

  const queryText = `
    SELECT event_id, event_type, loan_id, address, amount,
           ledger, ledger_closed_at, tx_hash, created_at, id, seq
    FROM contract_events
    ${whereClause}
    ORDER BY created_at DESC, seq DESC
    LIMIT $${params.length}
  `;

  const result = await query(queryText, params);
  const hasNext = result.rows.length > limit;
  const events = hasNext ? result.rows.slice(0, limit) : result.rows;

  let nextCursor: string | null = null;
  if (hasNext && events.length > 0) {
    const lastEvent = events[events.length - 1];
    nextCursor = encodeCursor(new Date(lastEvent.created_at), BigInt(lastEvent.seq));
  }

  const countParams = [...filterParams];
  countParams.push(actualSnapshotSeq.toString());
  const countWhereClause =
    filterClause +
    (filterClause.includes('WHERE')
      ? ` AND seq <= $${countParams.length}`
      : ` WHERE seq <= $${countParams.length}`);

  const totalResult = await query(
    `SELECT COUNT(*) as count FROM contract_events ${countWhereClause}`,
    countParams,
  );
  const totalAtSnapshot = Number.parseInt(totalResult.rows[0].count, 10);

  res.json({
    success: true,
    data: {
      items: events,
    },
    page: {
      next_cursor: nextCursor,
      snapshot_seq: actualSnapshotSeq.toString(),
      total_at_snapshot: totalAtSnapshot,
      limit,
    },
  });
});

export const listWebhookSubscriptions = async (_req: Request, res: Response) => {
  try {
    const subscriptions = await webhookService.listSubscriptions();

    res.json({
      success: true,
      data: {
        subscriptions,
      },
    });
  } catch (error) {
    logger.withContext().error('Failed to list webhook subscriptions', { error });
    res.status(500).json({
      success: false,
      message: 'Failed to list webhook subscriptions',
    });
  }
};

export const createWebhookSubscription = asyncHandler(async (req: Request, res: Response) => {
  const { callbackUrl, eventTypes, secret } = req.body as {
    callbackUrl?: string;
    eventTypes?: string[];
    secret?: string;
  };

  if (!callbackUrl) {
    throw AppError.badRequest('callbackUrl is required');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(callbackUrl);
  } catch {
    throw AppError.badRequest('callbackUrl must be a valid URL');
  }

  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw AppError.badRequest('callbackUrl must use http or https');
  }

  if (await isPrivateHost(parsedUrl.hostname)) {
    throw AppError.badRequest('callbackUrl must not target a private, loopback, or link-local address');
  }

  const normalizedEventTypes = Array.isArray(eventTypes)
    ? eventTypes.filter((eventType): eventType is WebhookEventType =>
        SUPPORTED_WEBHOOK_EVENT_TYPES.includes(eventType as WebhookEventType),
      )
    : [];

  if (normalizedEventTypes.length === 0) {
    throw AppError.badRequest(`eventTypes must include at least one of: ${SUPPORTED_WEBHOOK_EVENT_TYPES.join(', ')}`);
  }

  const subscription = await webhookService.registerSubscription(
    secret
      ? {
          callbackUrl,
          eventTypes: normalizedEventTypes,
          secret,
        }
      : {
          callbackUrl,
          eventTypes: normalizedEventTypes,
        },
  );

  res.status(201).json({
    success: true,
    data: {
      subscription,
    },
  });
});

export const deleteWebhookSubscription = asyncHandler(async (req: Request, res: Response) => {
  const subscriptionId = Number(req.params.id ?? req.params.subscriptionId);

  if (!Number.isInteger(subscriptionId) || subscriptionId <= 0) {
    throw AppError.badRequest('subscriptionId must be a positive integer');
  }

  const deleted = await webhookService.deleteSubscription(subscriptionId);
  if (!deleted) {
    throw AppError.notFound('Webhook subscription not found');
  }

  res.json({
    success: true,
    message: 'Webhook subscription deleted',
  });
});

export const getWebhookDeliveries = asyncHandler(async (req: Request, res: Response) => {
  const subscriptionId = Number(req.params.id ?? req.params.subscriptionId);
  const limit = parseCappedLimit(req, 50);

  if (!Number.isInteger(subscriptionId) || subscriptionId <= 0) {
    throw AppError.badRequest('subscription id must be a positive integer');
  }

  const deliveries = await webhookService.getSubscriptionDeliveries(subscriptionId, limit);

  res.json({
    success: true,
    data: {
      subscriptionId,
      deliveries,
    },
  });
});

export const reindexLedgerRange = asyncHandler(async (req: Request, res: Response) => {
  const fromLedger = Number(req.query.fromLedger);
  const toLedger = Number(req.query.toLedger);

  if (!Number.isInteger(fromLedger) || !Number.isInteger(toLedger)) {
    throw AppError.badRequest('fromLedger and toLedger must be integers');
  }

  if (fromLedger <= 0 || toLedger <= 0 || fromLedger > toLedger) {
    throw AppError.badRequest('Ledger range is invalid');
  }

  const maxRange = Number(process.env.REINDEX_MAX_RANGE ?? 25000);
  const requestedRange = toLedger - fromLedger + 1;
  if (requestedRange > maxRange) {
    throw AppError.badRequest(`Requested range exceeds maximum of ${maxRange} ledgers`);
  }

  let indexer: EventIndexer;
  try {
    indexer = buildIndexerFromConfig();
  } catch (error) {
    logger.withContext().error('Failed to initialize indexer for reindex', { error });
    throw AppError.internal('Indexer is not configured');
  }

  const result = await indexer.reindexRange(fromLedger, toLedger);

  res.json({
    success: true,
    data: result,
  });
});

export const listQuarantinedEvents = asyncHandler(async (req: Request, res: Response) => {
  const { limit, cursor } = parseCursorQueryParams(req);
  const cursorValue = cursor ? Number.parseInt(cursor, 10) : null;

  if (cursor && (!Number.isInteger(cursorValue) || (cursorValue ?? 0) <= 0)) {
    throw AppError.badRequest('cursor must be a positive integer');
  }

  const [result, countResult] = await Promise.all([
    query(
      `SELECT id, event_id, ledger, tx_hash, contract_id, raw_xdr, error_message, quarantined_at
       FROM quarantine_events
       WHERE ($1::int IS NULL OR id > $1)
       ORDER BY id ASC
       LIMIT $2`,
      [cursorValue, limit + 1],
    ),
    query('SELECT COUNT(*)::int AS count FROM quarantine_events', []),
  ]);

  const hasNext = result.rows.length > limit;
  const events = hasNext ? result.rows.slice(0, limit) : result.rows;
  const lastEvent = events.length > 0 ? events[events.length - 1] : undefined;
  const nextCursor = hasNext && lastEvent ? String(lastEvent.id) : null;

  const response = createCursorPaginatedResponse(
    {
      events,
    },
    Number(countResult.rows[0]?.count ?? 0),
    limit,
    events.length,
    nextCursor,
    Boolean(cursor),
  );

  res.json(response);
});

export const reprocessQuarantinedEvents = asyncHandler(async (req: Request, res: Response) => {
  const { ids, limit } = req.body as {
    ids?: unknown;
    limit?: unknown;
  };

  const parsedIds = Array.isArray(ids)
    ? ids.filter((id): id is number => Number.isInteger(id) && id > 0)
    : undefined;

  if (Array.isArray(ids) && (!parsedIds || parsedIds.length !== ids.length)) {
    throw AppError.badRequest('ids must be an array of positive integers');
  }

  const parsedLimit =
    typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;

  const rowsResult =
    parsedIds && parsedIds.length > 0
      ? await query(
          `SELECT id, event_id, ledger, tx_hash, contract_id, raw_xdr, error_message, quarantined_at
         FROM quarantine_events
         WHERE id = ANY($1::int[])
         ORDER BY id ASC`,
          [parsedIds],
        )
      : await query(
          `SELECT id, event_id, ledger, tx_hash, contract_id, raw_xdr, error_message, quarantined_at
         FROM quarantine_events
         ORDER BY id ASC
         LIMIT $1`,
          [parsedLimit],
        );

  const rows = rowsResult.rows as QuarantineEventRow[];

  let indexer: EventIndexer;
  try {
    indexer = buildIndexerFromConfig();
  } catch (error) {
    logger.withContext().error('Failed to initialize indexer for quarantine reprocess', {
      error,
    });
    throw AppError.internal('Indexer is not configured');
  }

  let deleted = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      const rawEvent = decodeQuarantinedRawEvent(row);
      if (!rawEvent || !indexer.isEventParseable(rawEvent)) {
        failed += 1;
        continue;
      }

      await indexer.ingestRawEvents([rawEvent]);
      await query('DELETE FROM quarantine_events WHERE id = $1', [row.id]);
      deleted += 1;
    } catch (error) {
      failed += 1;
      logger.withContext().warn('Failed to reprocess quarantined event', {
        quarantineId: row.id,
        eventId: row.event_id,
        error,
      });
    }
  }

  const remainingResult = await query('SELECT COUNT(*)::int AS count FROM quarantine_events', []);

  res.json({
    success: true,
    data: {
      requested: rows.length,
      reprocessed: deleted,
      failed,
      remaining: Number(remainingResult.rows[0]?.count ?? 0),
    },
  });
});
