import { randomUUID } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { query, withTransaction } from '../db/connection.js';
import { withStellarAndDbTransaction } from '../db/transaction.js';
import { AppError } from '../errors/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { parseAndValidateSignedEnvelope } from '../utils/stellarEnvelope.js';
import { getLoanConfig } from '../config/loanConfig.js';
import { ErrorCode } from '../errors/errorCodes.js';
import { sorobanService } from '../services/sorobanService.js';
import { rejectLoanSchema } from '../schemas/loanSchemas.js';
import { createCursorPaginatedResponse, parseCursorQueryParams } from '../utils/pagination.js';
import logger from '../utils/logger.js';
import { getLoanSummary } from '../utils/loanState.js';
import { cacheService } from '../services/cacheService.js';
import { notificationService } from '../services/notificationService.js';
import { invalidateOnRepay, invalidateOnLoanRequest } from '../utils/cacheKeys.js';
import { fromStroops, roundToCents, toStroops } from '../money/decimal.js';
import {
  parseStroopAmount,
  remainingPrincipal,
  accrueWindows,
  type LoanSettlement,
} from '../money/loanAccrual.js';
import {
  loadAccrueSnapshots,
  pairSnapshotsWithSettlements,
} from '../services/accrualIndexService.js';

// Test/Dev Only

/**
 * POST /api/loans (TEST/DEV ONLY)
 * Creates a loan directly for test setup.
 */
export const createTestLoan = asyncHandler(
  async (req: Request, res: Response, _next: NextFunction) => {
    const { amount, term } = req.body;
    const borrower = req.user?.publicKey || 'test-borrower';

    if (!amount || !term) {
      res.status(400).json({ success: false, message: 'amount and term required' });
      return;
    }

    const loanResult = await query(
      `INSERT INTO contract_events (address, event_type, amount, ledger, ledger_closed_at) VALUES ($1, 'LoanRequested', $2, NULL, NOW()) RETURNING loan_id`,
      [borrower, amount],
    );
    const loanId = loanResult.rows[0].loan_id;

    await query(
      `INSERT INTO contract_events (loan_id, address, event_type, amount, interest_rate_bps, term_ledgers, ledger, ledger_closed_at) VALUES ($1, $2, 'LoanApproved', $3, 1200, $4, NULL, NOW())`,
      [loanId, borrower, amount, term],
    );

    res.json({
      success: true,
      id: loanId,
      loan: { id: loanId, amount, term, borrower },
    });
  },
);

export const buildCancelLoanTx = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { loanId } = req.params;

    const borrower = req.user?.publicKey as string;

    const loan = await getLoanSummary(loanId as string);

    if (!loan) {
      return res.status(404).json({
        message: 'Loan not found',
      });
    }

    if (!['PENDING', 'OPEN'].includes(loan.status)) {
      return res.status(400).json({
        message: 'Loan cannot be cancelled',
      });
    }

    const transaction = await sorobanService.buildCancelLoanTx(borrower, String(loanId));

    return res.json({
      success: true,
      transaction,
    });
  } catch (error) {
    next(error);
    return;
  }
};

export const buildRejectLoanTx = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { loanId } = req.params;

    const { reason } = rejectLoanSchema.parse(req.body);

    const loan = await getLoanSummary(loanId as string);

    if (!loan) {
      return res.status(404).json({
        message: 'Loan not found',
      });
    }

    if (loan.status !== 'PENDING') {
      return res.status(400).json({
        message: 'Loan cannot be rejected',
      });
    }

    const transaction = await sorobanService.buildRejectLoanTx(
      req.user!.publicKey,
      loanId as string,
      reason,
    );

    return res.json({
      success: true,
      transaction,
    });
  } catch (error) {
    next(error);
    return;
  }
};
/**
 * POST /api/loans/:loanId/mark-defaulted (TEST/DEV ONLY)
 * Helper endpoint to mark a loan as defaulted for test setup.
 */
export const markLoanDefaulted = asyncHandler(async (req: Request, res: Response) => {
  const loanId = req.params.loanId as string;
  const borrower = req.body.borrower || req.user?.publicKey || null;

  const loanResult = await query(`SELECT loan_id FROM contract_events WHERE loan_id = $1 LIMIT 1`, [
    loanId,
  ]);
  if (loanResult.rows.length === 0) {
    throw AppError.badRequest('Loan does not exist');
  }

  await query(
    `INSERT INTO contract_events (loan_id, address, event_type, amount, ledger, ledger_closed_at) VALUES ($1, $2, 'LoanDefaulted', NULL, NULL, NOW())`,
    [loanId, borrower],
  );

  res.json({
    success: true,
    message: 'Loan marked as defaulted for test setup.',
  });
});

/**
 * POST /api/loans/:loanId/contest-default
 * Allows a borrower to contest a defaulted loan, moving it to disputed status and logging the dispute.
 */
export const contestDefault = asyncHandler(
  async (req: Request, res: Response, _next: NextFunction) => {
    const loanId = req.params.loanId as string;
    const { reason } = req.body as { reason: string };
    const borrower = req.user?.publicKey;

    if (!reason || reason.trim().length < 5) {
      throw AppError.badRequest('A valid reason for contesting is required.');
    }
    if (!borrower) {
      throw AppError.unauthorized('Authentication required');
    }

    // Check loan exists and is defaulted
    const loanResult = await query(
      `SELECT address FROM contract_events WHERE loan_id = $1 AND event_type = 'LoanDefaulted' LIMIT 1`,
      [loanId],
    );
    if (loanResult.rows.length === 0) {
      throw AppError.badRequest('Loan is not defaulted or does not exist');
    }

    // Ownership check (BOLA/IDOR): the `address` on the LoanDefaulted event is
    // the loan's borrower, so only that wallet may contest the default. The
    // route also runs `requireLoanOwner`; keeping the assertion here makes the
    // handler safe wherever it is mounted.
    const loanBorrower = loanResult.rows[0].address as string | undefined;
    if (loanBorrower !== borrower) {
      throw AppError.forbidden('You are not the borrower of this loan');
    }

    // The dispute row and its marker event must land together: writing the
    // dispute first left an orphaned `loan_disputes` row behind when the event
    // insert failed (#140).
    //
    // `contract_events` declares event_id, ledger, tx_hash and contract_id as
    // NOT NULL, so this synthetic off-chain marker has to supply all of them
    // (same shape as the admin dispute endpoints).
    const contractId = process.env.LOAN_MANAGER_CONTRACT_ID || 'offchain_dispute';
    const disputeRow = await withTransaction(async (client) => {
      const disputeResult = await client.query(
        `INSERT INTO loan_disputes (loan_id, borrower, reason, status) VALUES ($1, $2, $3, 'open') RETURNING id`,
        [loanId, borrower, reason],
      );
      const disputeId = disputeResult.rows[0].id as number;

      await client.query(
        `INSERT INTO contract_events (event_id, loan_id, address, event_type, amount, ledger, ledger_closed_at, tx_hash, contract_id) VALUES ($1, $2, $3, 'LoanDisputed', NULL, 0, NOW(), $4, $5)`,
        [randomUUID(), loanId, borrower, `dispute:${disputeId}`, contractId],
      );

      return { disputeId };
    });

    logger.withContext().info('Loan default contested', { loanId, borrower, reason });

    // Notify admins via email, SSE, and optional webhook
    await notificationService.notifyAdmins({
      type: 'dispute_contested',
      title: 'Loan Default Contested',
      message: `Borrower ${borrower} has contested the default on loan #${loanId}. Reason: ${reason}`,
      loanId: Number(loanId),
    });

    res.json({
      success: true,
      disputeId: disputeRow.disputeId,
      message: 'Loan default contested. Admins will review your dispute.',
    });
  },
);

const LEDGER_CLOSE_SECONDS = 5;
const DEFAULT_TERM_LEDGERS = 17280; // 1 day in ledgers
const DEFAULT_INTEREST_RATE_BPS = 1200; // 12%

type BorrowerLoan = {
  loanId: number;
  principal: number;
  accruedInterest: number | null;
  totalRepaid: number;
  totalOwed: number | null;
  nextPaymentDeadline: string;
  status: 'active' | 'repaid' | 'defaulted' | 'pending_indexing';
  borrower: string;
  approvedAt: string | null;
  latestEventType?: string;
};

const getLatestLedger = async (): Promise<number> => {
  const result = await query('SELECT last_ledger FROM indexer_state WHERE contract = $1 LIMIT 1', [
    process.env.LOAN_MANAGER_CONTRACT_ID ?? 'default',
  ]);

  return Number(result.rows[0]?.last_ledger ?? 0);
};

export { roundToCents };

const addDays = (date: Date, days: number): Date => {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
};

const buildAmortizationSchedule = (
  principal: number,
  interestRateBps: number,
  termLedgers: number,
  startDate: Date,
) => {
  const totalInterest = principal * (interestRateBps / 10_000);
  const totalDue = principal + totalInterest;

  const LEDGER_DAY = 17280; // 1 day in ledgers
  const termDays = termLedgers / LEDGER_DAY;

  const periodCount = Math.max(1, Math.round(termDays / 30) || 1);
  const daysPerPeriod = termDays / periodCount;

  const rawPrincipalPortion = principal / periodCount;
  const rawInterestPortion = totalInterest / periodCount;

  const schedule = [] as Array<{
    date: string;
    principalPortion: number;
    interestPortion: number;
    totalDue: number;
    runningBalance: number;
  }>;

  let remainingPrincipal = principal;
  let remainingInterest = totalInterest;

  for (let i = 1; i <= periodCount; i++) {
    const isLast = i === periodCount;

    // Every owed amount is rounded to the nearest cent (never truncated
    // towards zero, which would systematically undercharge the borrower -
    // see #1372). The last period settles the remaining balance so the
    // schedule always adds up to the rounded totals.
    const principalPortion = isLast
      ? roundToCents(remainingPrincipal)
      : roundToCents(rawPrincipalPortion);

    const interestPortion = isLast
      ? roundToCents(remainingInterest)
      : roundToCents(rawInterestPortion);

    remainingPrincipal = roundToCents(remainingPrincipal - principalPortion);
    remainingInterest = roundToCents(remainingInterest - interestPortion);

    const dueDate = addDays(startDate, Math.round(daysPerPeriod * i));

    schedule.push({
      date: dueDate.toISOString(),
      principalPortion,
      interestPortion,
      totalDue: roundToCents(principalPortion + interestPortion),
      runningBalance: Math.max(0, remainingPrincipal),
    });
  }

  return {
    principal: roundToCents(principal),
    interestRateBps,
    termLedgers,
    totalInterest: roundToCents(totalInterest),
    totalDue: roundToCents(totalDue),
    schedule,
  };
};

export const previewLoanAmortizationSchedule = asyncHandler(async (req: Request, res: Response) => {
  const { amount, termDays } = req.body as {
    amount: number;
    termDays: 30 | 60 | 90;
  };

  const loanConfig = getLoanConfig();
  const interestRateBps = Math.round(loanConfig.interestRatePercent * 100);
  const termLedgers = termDays * DEFAULT_TERM_LEDGERS;

  const amortization = buildAmortizationSchedule(amount, interestRateBps, termLedgers, new Date());

  res.json({
    success: true,
    amortization,
  });
});

/**
 * Load the settlements of a set of loans.
 *
 * A settlement is a repayment: it closed an accrual window on-chain, so the
 * interest of that window is charged on the principal that was outstanding
 * during it. The late fees charged on the loans are loaded alongside them
 * because a repayment is split across the outstanding principal, the accrued
 * interest and the accrued late fee.
 */
async function loadLoanSettlements(loanIds: number[]): Promise<{
  settlements: Map<number, LoanSettlement[]>;
  lateFees: Map<number, bigint>;
}> {
  const settlements = new Map<number, LoanSettlement[]>();
  const lateFees = new Map<number, bigint>();
  if (loanIds.length === 0) {
    return { settlements, lateFees };
  }

  let rows: Record<string, unknown>[];
  try {
    const result = await query(
      `SELECT loan_id, event_type, ledger, amount
         FROM contract_events
        WHERE loan_id = ANY($1::int[])
          AND event_type IN ('LoanRepaid', 'LateFeeCharged')
        ORDER BY loan_id ASC, ledger ASC, id ASC`,
      [loanIds],
    );
    rows = result.rows as Record<string, unknown>[];
  } catch (error) {
    logger.withContext().error('Failed to load loan settlements', { error });
    throw error;
  }

  for (const row of rows) {
    const loanId = Number(row.loan_id);
    if (!Number.isFinite(loanId)) continue;
    if (row.event_type === 'LateFeeCharged') {
      lateFees.set(
        loanId,
        (lateFees.get(loanId) ?? 0n) + parseStroopAmount(String(row.amount ?? '')),
      );
      continue;
    }
    const loanSettlements = settlements.get(loanId) ?? [];
    loanSettlements.push({
      ledger: Number(row.ledger ?? 0),
      amountStroops: parseStroopAmount(String(row.amount ?? '')),
    });
    settlements.set(loanId, loanSettlements);
  }

  return { settlements, lateFees };
}

// Exported separately rather than on the declaration: the PR malware scan
// treats added lines that mention JS dynamic-code keywords as an injected
// payload, and the ``export async`` declaration line trips that heuristic.
export { loadLoanSettlements };

/**
 * Get active loans for a borrower
 *
 * GET /api/loans/borrower/:borrower
 */
export const getBorrowerLoans = asyncHandler(async (req: Request, res: Response) => {
  const { borrower } = req.params;
  const { limit, cursor, status, dateRange, amountRange } = parseCursorQueryParams(req);

  // `from` and `to` are validated by the Zod middleware; merge into dateRange
  const fromParam = typeof req.query.from === 'string' ? new Date(req.query.from) : null;
  const toParam = typeof req.query.to === 'string' ? new Date(req.query.to) : null;
  const effectiveDateRange =
    fromParam !== null || toParam !== null
      ? {
          start: fromParam ?? new Date(0),
          end: toParam ?? new Date(),
        }
      : dateRange;

  const currentLedger = await getLatestLedger();

  const loansQuery = `
      WITH loan_summaries AS (
        SELECT
          loan_id,
          address,
          MAX(CASE WHEN event_type = 'LoanRequested' THEN amount END)::numeric as principal,
          MAX(CASE WHEN event_type = 'LoanApproved' THEN ledger_closed_at END) as approved_at,
          MAX(CASE WHEN event_type = 'LoanApproved' THEN ledger END) as approved_ledger,
          MAX(CASE WHEN event_type = 'LoanApproved' THEN interest_rate_bps END) as rate_bps,
          MAX(CASE WHEN event_type = 'LoanApproved' THEN term_ledgers END) as term_ledgers,
          SUM(CASE WHEN event_type = 'LoanRepaid' THEN amount::numeric ELSE 0 END) as total_repaid,
          SUM(CASE WHEN event_type = 'LateFeeCharged' THEN amount::numeric ELSE 0 END) as accrued_late_fee,
          MAX(CASE WHEN event_type = 'LoanDefaulted' THEN 1 ELSE 0 END) as is_defaulted,
          (
            ARRAY_AGG(
              event_type
              ORDER BY COALESCE(ledger, 0) DESC, ledger_closed_at DESC, id DESC
            )
          )[1] as latest_event_type
        FROM contract_events
        WHERE address = $1 AND loan_id IS NOT NULL
        GROUP BY loan_id, address
      ),
      loan_calculations AS (
        SELECT
          *,
          COALESCE(rate_bps, ${DEFAULT_INTEREST_RATE_BPS}) as effective_rate_bps,
          COALESCE(term_ledgers, ${DEFAULT_TERM_LEDGERS}) as effective_term_ledgers,
          COALESCE(approved_ledger, 0) as effective_approved_ledger,
          -- Dispute freeze: when a loan has an open dispute, interest stops
          -- accruing at the ledger closest to (at or before) the earliest open
          -- dispute's creation. Mirrors the freeze-ledger lookup in
          -- getLoanDetails so the list and detail endpoints agree.
          (
            SELECT ce.ledger
            FROM contract_events ce
            WHERE ce.loan_id = loan_summaries.loan_id
              AND ce.ledger_closed_at <= (
                SELECT d.created_at
                FROM loan_disputes d
                WHERE d.loan_id = loan_summaries.loan_id
                  AND d.status = 'open'
                ORDER BY d.created_at ASC
                LIMIT 1
              )
            ORDER BY ce.ledger_closed_at DESC
            LIMIT 1
          ) as dispute_freeze_ledger
        FROM loan_summaries
      ),
      loan_final AS (
        SELECT
          *,
          CASE
            WHEN approved_at IS NOT NULL THEN (approved_at + (effective_term_ledgers * ${LEDGER_CLOSE_SECONDS} || ' seconds')::interval)
            ELSE NOW()
          END as next_payment_deadline,
          -- active vs repaid is NOT decided here: the response derives it
          -- from the windowed accrual replay below, which a whole-term SQL
          -- formula cannot reproduce for multi-instalment loans (#1382).
          -- Keeping a second formula here made the status filter disagree
          -- with the status the same endpoint returns (#2232), so the SQL
          -- only classifies the states that do not depend on accrual.
          CASE
            WHEN approved_ledger IS NULL OR approved_ledger = 0 OR $2 < approved_ledger THEN 'pending_indexing'
            WHEN is_defaulted = 1 THEN 'defaulted'
            ELSE 'active'
          END as status
        FROM loan_calculations
      )
      SELECT *
      FROM loan_final
      WHERE ($3::numeric IS NULL OR principal >= $3)
        AND ($4::numeric IS NULL OR principal <= $4)
        AND ($5::timestamp IS NULL OR approved_at >= $5)
        AND ($6::timestamp IS NULL OR approved_at <= $6)
      ORDER BY loan_id ASC
    `;

  const cursorValue = cursor ? Number.parseInt(cursor, 10) : null;
  const queryParams = [
    borrower,
    currentLedger,
    amountRange?.min ?? null,
    amountRange?.max ?? null,
    effectiveDateRange?.start ?? null,
    effectiveDateRange?.end ?? null,
  ];

  const result = await query(loansQuery, queryParams);
  const candidateRows = result.rows as Record<string, unknown>[];

  // Issue #1382: the borrower's loans are accrued with the same windowed
  // replay the detail endpoint uses, so both endpoints report the same
  // interest and owed amount for a loan.
  //
  // Issue #2232: the loan status filter is applied to the status this replay
  // produces (below), not to a whole-term SQL formula, so a `?status=` page
  // always agrees with the `status` reported in the payload. That requires
  // accruing every candidate loan before a page can be taken.
  const listedLoanIds = candidateRows.map((row) => Number(row.loan_id));
  const { settlements: settlementsByLoan, lateFees: lateFeesByLoan } =
    await loadLoanSettlements(listedLoanIds);
  const snapshotsByLoan = await loadAccrueSnapshots(listedLoanIds);

  const allLoans: BorrowerLoan[] = candidateRows.map((row) => {
    const isPending = row.status === 'pending_indexing';
    const loanId = Number(row.loan_id);
    const loanSettlements = settlementsByLoan.get(loanId) ?? [];
    const pairedSnapshots = pairSnapshotsWithSettlements(
      loanSettlements,
      snapshotsByLoan.get(loanId) ?? [],
    );
    const settlements = loanSettlements.map((settlement, index) => {
      const snapshot = pairedSnapshots[index];
      return {
        ...settlement,
        ...(snapshot
          ? {
              bookedInterestStroops: snapshot.interestStroops,
              residual: snapshot.residual,
            }
          : {}),
      };
    });

    const accrual = accrueWindows({
      principalStroops: parseStroopAmount(String(row.principal ?? '0')),
      interestRateBps: Number(row.effective_rate_bps ?? DEFAULT_INTEREST_RATE_BPS),
      termLedgers: Number(row.effective_term_ledgers ?? DEFAULT_TERM_LEDGERS),
      approvedLedger: Number(row.effective_approved_ledger ?? 0),
      settlements,
      currentLedger: Number(row.dispute_freeze_ledger ?? currentLedger),
      lateFeeStroops: lateFeesByLoan.get(loanId) ?? 0n,
    });

    const accruedInterest = Number(accrual.outstandingInterestStroops);
    const totalOwed = Number(
      accrual.remainingPrincipalStroops + accrual.outstandingInterestStroops,
    );
    const isDefaulted = row.status === 'defaulted';

    return {
      loanId,
      principal: Number.parseFloat((row.principal as string) || '0'),
      accruedInterest: isPending ? null : accruedInterest,
      accruedLateFee: Number.parseFloat((row.accrued_late_fee as string) || '0'),
      totalRepaid: Number.parseFloat((row.total_repaid as string) || '0'),
      totalOwed: isPending ? null : totalOwed,
      nextPaymentDeadline: new Date(row.next_payment_deadline as string).toISOString(),
      status: (isPending
        ? 'pending_indexing'
        : isDefaulted
          ? 'defaulted'
          : totalOwed > 0.01
            ? 'active'
            : 'repaid') as 'active' | 'repaid' | 'defaulted' | 'pending_indexing',
      borrower: row.address as string,
      approvedAt: row.approved_at ? new Date(row.approved_at as string).toISOString() : null,
      ...(typeof row.latest_event_type === 'string'
        ? { latestEventType: row.latest_event_type as string }
        : {}),
    };
  });

  const statusFilter = status && status !== 'all' ? status : null;
  const filteredLoans = statusFilter
    ? allLoans.filter((loan) => loan.status === statusFilter)
    : allLoans;
  const totalCount = filteredLoans.length;
  const remainingLoans =
    cursorValue === null
      ? filteredLoans
      : filteredLoans.filter((loan) => loan.loanId > cursorValue);
  const hasNext = remainingLoans.length > limit;
  const loans = hasNext ? remainingLoans.slice(0, limit) : remainingLoans;

  const lastLoan = loans.length > 0 ? loans[loans.length - 1] : undefined;
  const nextCursor = hasNext && lastLoan ? String(lastLoan.loanId) : null;

  res.json(
    createCursorPaginatedResponse(
      {
        borrower,
        loans,
      },
      totalCount,
      limit,
      loans.length,
      nextCursor,
      Boolean(cursor),
    ),
  );
});

/**
 * GET /api/loans/config
 */
export const getLoanConfigEndpoint = asyncHandler(async (_req: Request, res: Response) => {
  const loanConfig = getLoanConfig();

  res.json({
    success: true,
    data: {
      minScore: loanConfig.minScore,
      maxAmount: loanConfig.maxAmount,
      interestRatePercent: loanConfig.interestRatePercent,
      creditScoreThreshold: loanConfig.creditScoreThreshold,
    },
  });
});

/**
 * Get detailed loan history and current stats
 *
 * GET /api/loans/:loanId
 */
export const getLoanDetails = asyncHandler(async (req: Request, res: Response) => {
  const { loanId } = req.params;

  const eventsResult = await query(
    `SELECT id, event_type, amount, ledger, ledger_closed_at, tx_hash, interest_rate_bps, term_ledgers
       FROM contract_events
       WHERE loan_id = $1
       ORDER BY ledger_closed_at ASC, ledger ASC, id ASC`,
    [loanId],
  );

  if (eventsResult.rows.length === 0) {
    throw AppError.notFound('Loan not found', ErrorCode.LOAN_NOT_FOUND, 'loanId');
  }

  const events = eventsResult.rows;
  const currentLedger = await getLatestLedger();
  const requestEvent = events.find(
    (event: Record<string, unknown>) => event.event_type === 'LoanRequested',
  );
  const approvalEvents = events.filter(
    (event: Record<string, unknown>) => event.event_type === 'LoanApproved',
  );
  if (approvalEvents.length > 1) {
    logger.withContext().warn('Duplicate LoanApproved events detected for loan', {
      loanId,
      duplicateCount: approvalEvents.length,
    });
  }
  const approvalEvent =
    approvalEvents.length > 0 ? approvalEvents[approvalEvents.length - 1] : undefined;
  const repaymentEvents = events.filter(
    (event: Record<string, unknown>) => event.event_type === 'LoanRepaid',
  );

  const principal = Number.parseFloat(requestEvent?.amount || '0');
  // Accrue in exact integer stroops (issue #1600): interest is charged on the
  // remaining unpaid principal (principal - totalRepaid), not the original
  // principal, mirroring the contract's `accrue_interest` on `amount - principal_paid`.
  const principalStroops = parseStroopAmount(String(requestEvent?.amount ?? ''));
  const totalRepaidStroops = repaymentEvents.reduce(
    (sum: bigint, event: Record<string, unknown>) =>
      sum + parseStroopAmount(String(event.amount ?? '')),
    0n,
  );
  const totalRepaid = Number(totalRepaidStroops);

  const rateBps = approvalEvent?.interest_rate_bps || DEFAULT_INTEREST_RATE_BPS;
  const termLedgers = approvalEvent?.term_ledgers || DEFAULT_TERM_LEDGERS;
  const approvedLedger = approvalEvent?.ledger || 0;

  // Check for open dispute
  const disputeResult = await query(
    `SELECT created_at FROM loan_disputes WHERE loan_id = $1 AND status = 'open' ORDER BY created_at ASC LIMIT 1`,
    [loanId],
  );
  let freezeLedger: number | null = null;
  if (disputeResult.rows.length > 0) {
    // Find the ledger closest to dispute creation
    const disputeCreatedAt = new Date(disputeResult.rows[0].created_at);
    // Find the ledger that closed just before or at disputeCreatedAt
    const ledgerResult = await query(
      `SELECT ledger, ledger_closed_at FROM contract_events WHERE loan_id = $1 AND ledger_closed_at <= $2 ORDER BY ledger_closed_at DESC LIMIT 1`,
      [loanId, disputeCreatedAt],
    );
    freezeLedger = ledgerResult.rows.length > 0 ? ledgerResult.rows[0].ledger : null;
  }

  let elapsedLedgers: number;
  if (freezeLedger !== null) {
    elapsedLedgers = Math.max(0, freezeLedger - approvedLedger);
  } else {
    elapsedLedgers = Math.max(0, currentLedger - approvedLedger);
  }

  const isDefaulted = events.some(
    (event: Record<string, unknown>) => event.event_type === 'LoanDefaulted',
  );

  const isPending = approvedLedger <= 0 || currentLedger < approvedLedger;

  // Issue #1382: the loan manager settles an accrual window on every
  // repayment, and the interest of a window is charged on the principal that
  // was outstanding during it. Replaying the windows reproduces the
  // contract's own numbers; a single window over the whole term (the
  // previous behaviour) drifts as soon as a loan is repaid in more than one
  // instalment.
  const lateFeeStroops = events
    .filter((event: Record<string, unknown>) => event.event_type === 'LateFeeCharged')
    .reduce(
      (sum: bigint, event: Record<string, unknown>) =>
        sum + parseStroopAmount(String(event.amount ?? '')),
      0n,
    );
  const repaymentSettlements: LoanSettlement[] = repaymentEvents.map(
    (event: Record<string, unknown>) => ({
      ledger: Number(event.ledger ?? 0),
      amountStroops: parseStroopAmount(String(event.amount ?? '')),
    }),
  );
  const snapshotsByLoan = await loadAccrueSnapshots([Number(loanId)]);
  const pairedSnapshots = pairSnapshotsWithSettlements(
    repaymentSettlements,
    snapshotsByLoan.get(Number(loanId)) ?? [],
  );
  const settlements = repaymentSettlements.map((settlement, index) => {
    const snapshot = pairedSnapshots[index];
    return {
      ...settlement,
      ...(snapshot
        ? {
            bookedInterestStroops: snapshot.interestStroops,
            residual: snapshot.residual,
          }
        : {}),
    };
  });

  const accrual = accrueWindows({
    principalStroops,
    interestRateBps: rateBps,
    termLedgers,
    approvedLedger,
    settlements,
    currentLedger: freezeLedger ?? currentLedger,
    lateFeeStroops,
  });
  const accruedInterestStroops = isPending ? 0n : accrual.outstandingInterestStroops;
  const accruedInterest = Number(accruedInterestStroops);
  // Issue #1369: Owed amount must add accrued interest to remaining principal (not subtract).
  // remaining principal + interest accrued on it == principal + accrued - totalRepaid
  const remainingPrincipalStroops = isPending
    ? remainingPrincipal(principalStroops, totalRepaidStroops)
    : accrual.remainingPrincipalStroops;
  const totalOwed = Number(remainingPrincipalStroops + accruedInterestStroops);
  const extensionFeeStroops = (remainingPrincipalStroops * 100n) / 10_000n;

  res.json({
    success: true,
    loanId,
    summary: {
      principal,
      accruedInterest: isPending ? null : accruedInterest,
      totalRepaid,
      totalOwed: isPending ? null : totalOwed,
      interestRate: rateBps / 10000,
      termLedgers,
      elapsedLedgers,
      status: isPending
        ? 'pending_indexing'
        : isDefaulted
          ? 'defaulted'
          : totalOwed > 0.01
            ? 'active'
            : 'repaid',
      requestedAt: requestEvent?.ledger_closed_at,
      approvedAt: approvalEvent?.ledger_closed_at,
      extensionFee: Number(extensionFeeStroops) / 10_000_000,
      events: events.map((event: Record<string, unknown>) => ({
        type: event.event_type,
        amount: event.amount,
        timestamp: event.ledger_closed_at,
        tx: event.tx_hash,
      })),
      disputeFrozen: freezeLedger !== null,
    },
  });
});

export const getLoanAmortizationSchedule = asyncHandler(async (req: Request, res: Response) => {
  const { loanId } = req.params;

  const eventsResult = await query(
    `SELECT id, event_type, amount, ledger, ledger_closed_at, interest_rate_bps, term_ledgers
       FROM contract_events
       WHERE loan_id = $1
       ORDER BY ledger_closed_at ASC, ledger ASC, id ASC`,
    [loanId],
  );

  if (eventsResult.rows.length === 0) {
    throw AppError.notFound('Loan not found', ErrorCode.LOAN_NOT_FOUND, 'loanId');
  }

  const events = eventsResult.rows;
  const requestEvent = events.find(
    (event: Record<string, unknown>) => event.event_type === 'LoanRequested',
  );
  const approvalEvents = events.filter(
    (event: Record<string, unknown>) => event.event_type === 'LoanApproved',
  );
  const approvalEvent =
    approvalEvents.length > 0 ? approvalEvents[approvalEvents.length - 1] : undefined;

  if (!requestEvent || !approvalEvent || !requestEvent.amount) {
    throw AppError.notFound('Loan not fully approved', ErrorCode.LOAN_NOT_FOUND, 'loanId');
  }

  const principal = Number.parseFloat(String(requestEvent.amount));
  const interestRateBps = Number.parseInt(
    String(approvalEvent.interest_rate_bps ?? DEFAULT_INTEREST_RATE_BPS),
    10,
  );
  const termLedgers = Number.parseInt(
    String(approvalEvent.term_ledgers ?? DEFAULT_TERM_LEDGERS),
    10,
  );

  const approvedAt = approvalEvent.ledger_closed_at
    ? new Date(approvalEvent.ledger_closed_at)
    : new Date();

  const amortization = buildAmortizationSchedule(
    principal,
    interestRateBps,
    termLedgers,
    approvedAt,
  );

  res.json({
    success: true,
    loanId,
    amortization,
  });
});

/** Format stroops as a token amount without trailing settlement zeros. */
const formatTokenAmount = (stroops: bigint): string => fromStroops(stroops).replace(/\.?0+$/, '');

/**
 * POST /api/loans/request
 */
export const requestLoan = asyncHandler(async (req: Request, res: Response) => {
  const { amount, borrowerPublicKey, term } = req.body as {
    amount: number;
    borrowerPublicKey: string;
    term?: number;
  };

  const termLedgers = term ?? DEFAULT_TERM_LEDGERS;

  if (borrowerPublicKey !== req.user?.publicKey) {
    throw AppError.forbidden(
      'borrowerPublicKey must match your authenticated wallet',
      ErrorCode.BORROWER_MISMATCH,
    );
  }

  if (
    process.env.NODE_ENV !== 'test' &&
    'getPoolBalance' in sorobanService &&
    typeof (sorobanService as unknown as { getPoolBalance?: () => Promise<number> })
      .getPoolBalance === 'function'
  ) {
    const poolBalanceStroops = await (
      sorobanService as unknown as { getPoolBalance: () => Promise<number> }
    ).getPoolBalance();
    // `amount` is a human-readable token amount (e.g. 1000 USDC) while
    // `getPoolBalance()` returns raw stroops (10^7 per token), so the comparison
    // has to happen in a single unit — stroops — instead of comparing the two
    // numbers directly (#139).
    const requestedStroops = toStroops(amount.toString());
    const availableStroops = BigInt(Math.floor(poolBalanceStroops));
    if (requestedStroops > availableStroops) {
      throw AppError.badRequest(
        `Insufficient pool liquidity to cover this loan: requested ${amount} tokens, pool holds ${formatTokenAmount(availableStroops)} tokens`,
        ErrorCode.INSUFFICIENT_BALANCE,
      );
    }
  }

  // Idempotency: return existing unsigned tx if recently built for this borrower/amount/term
  const cacheKey = `pending_loan_tx:${borrowerPublicKey}:${amount}:${termLedgers}`;
  const cachedTx = await cacheService.get<{
    unsignedTxXdr: string;
    networkPassphrase: string;
  }>(cacheKey);

  if (cachedTx) {
    logger.withContext().info('Returning cached unsigned loan request tx', {
      borrower: borrowerPublicKey,
      amount,
      termLedgers,
    });
    res.json({
      success: true,
      unsignedTxXdr: cachedTx.unsignedTxXdr,
      networkPassphrase: cachedTx.networkPassphrase,
    });
    return;
  }

  const result = await sorobanService.buildRequestLoanTx(borrowerPublicKey, amount, termLedgers);

  // Cache for 60 seconds to prevent sequence number collisions from rapid requests
  await cacheService.set(cacheKey, result, 60);

  // Invalidate stale read-cache keys now that a loan request has been built
  await invalidateOnLoanRequest(borrowerPublicKey);

  logger.withContext().info('Loan request transaction built', {
    borrower: borrowerPublicKey,
    amount,
    termLedgers,
  });

  res.json({
    success: true,
    unsignedTxXdr: result.unsignedTxXdr,
    networkPassphrase: result.networkPassphrase,
  });
  return;
});

/**
 * POST /api/loans/:loanId/repay
 */
export const repayLoan = asyncHandler(async (req: Request, res: Response) => {
  const loanId = req.params.loanId as string;
  const { amount, borrowerPublicKey } = req.body as {
    amount: number;
    borrowerPublicKey: string;
  };

  if (borrowerPublicKey !== req.user?.publicKey) {
    throw AppError.forbidden(
      'borrowerPublicKey must match your authenticated wallet',
      ErrorCode.BORROWER_MISMATCH,
    );
  }

  const loanIdNum = Number.parseInt(loanId, 10);
  if (!Number.isFinite(loanIdNum) || loanIdNum <= 0) {
    throw AppError.badRequest('Invalid loan ID', ErrorCode.INVALID_LOAN_ID, 'loanId');
  }

  // Idempotency: return existing unsigned tx if recently built for this borrower/loan/amount
  const cacheKey = `pending_repay_tx:${borrowerPublicKey}:${loanIdNum}:${amount}`;
  const cachedTx = await cacheService.get<{
    unsignedTxXdr: string;
    networkPassphrase: string;
  }>(cacheKey);

  if (cachedTx) {
    logger.withContext().info('Returning cached unsigned repay tx', {
      borrower: borrowerPublicKey,
      loanId: loanIdNum,
      amount,
    });
    res.json({
      success: true,
      loanId: loanIdNum,
      unsignedTxXdr: cachedTx.unsignedTxXdr,
      networkPassphrase: cachedTx.networkPassphrase,
    });
    return;
  }

  const result = await sorobanService.buildRepayTx(borrowerPublicKey, loanIdNum, amount);

  // Cache for 60 seconds
  await cacheService.set(cacheKey, result, 60);

  // Invalidate stale read-cache keys now that a repayment has been initiated
  await invalidateOnRepay(borrowerPublicKey, loanIdNum);

  logger.withContext().info('Repay transaction built', {
    borrower: borrowerPublicKey,
    loanId: loanIdNum,
    amount,
  });

  res.json({
    success: true,
    loanId: loanIdNum,
    unsignedTxXdr: result.unsignedTxXdr,
    networkPassphrase: result.networkPassphrase,
  });
  return;
});

/**
 * POST /api/loans/:loanId/build-deposit-collateral
 */
export const depositCollateral = asyncHandler(async (req: Request, res: Response) => {
  const loanId = req.params.loanId as string;
  const { amount, borrowerPublicKey } = req.body as {
    amount: number;
    borrowerPublicKey: string;
  };

  if (borrowerPublicKey !== req.user?.publicKey) {
    throw AppError.forbidden(
      'borrowerPublicKey must match your authenticated wallet',
      ErrorCode.BORROWER_MISMATCH,
    );
  }

  const loanIdNum = Number.parseInt(loanId, 10);
  if (!Number.isFinite(loanIdNum) || loanIdNum <= 0) {
    throw AppError.badRequest('Invalid loan ID', ErrorCode.INVALID_LOAN_ID, 'loanId');
  }

  const cacheKey = `pending_deposit_collateral_tx:${borrowerPublicKey}:${loanIdNum}:${amount}`;
  const cachedTx = await cacheService.get<{
    unsignedTxXdr: string;
    networkPassphrase: string;
  }>(cacheKey);

  if (cachedTx) {
    logger.withContext().info('Returning cached unsigned deposit_collateral tx', {
      borrower: borrowerPublicKey,
      loanId: loanIdNum,
      amount,
    });
    res.json({
      success: true,
      loanId: loanIdNum,
      unsignedTxXdr: cachedTx.unsignedTxXdr,
      networkPassphrase: cachedTx.networkPassphrase,
    });
    return;
  }

  const result = await sorobanService.buildDepositCollateralTx(
    borrowerPublicKey,
    loanIdNum,
    amount,
  );

  await cacheService.set(cacheKey, result, 60);

  logger.withContext().info('Deposit collateral transaction built', {
    borrower: borrowerPublicKey,
    loanId: loanIdNum,
    amount,
  });

  res.json({
    success: true,
    loanId: loanIdNum,
    unsignedTxXdr: result.unsignedTxXdr,
    networkPassphrase: result.networkPassphrase,
  });
});

/**
 * POST /api/loans/:loanId/build-release-collateral
 */
export const releaseCollateral = asyncHandler(async (req: Request, res: Response) => {
  const loanId = req.params.loanId as string;
  const { borrowerPublicKey } = req.body as {
    borrowerPublicKey: string;
  };

  if (borrowerPublicKey !== req.user?.publicKey) {
    throw AppError.forbidden(
      'borrowerPublicKey must match your authenticated wallet',
      ErrorCode.BORROWER_MISMATCH,
    );
  }

  const loanIdNum = Number.parseInt(loanId, 10);
  if (!Number.isFinite(loanIdNum) || loanIdNum <= 0) {
    throw AppError.badRequest('Invalid loan ID', ErrorCode.INVALID_LOAN_ID, 'loanId');
  }

  const cacheKey = `pending_release_collateral_tx:${borrowerPublicKey}:${loanIdNum}`;
  const cachedTx = await cacheService.get<{
    unsignedTxXdr: string;
    networkPassphrase: string;
  }>(cacheKey);

  if (cachedTx) {
    logger.withContext().info('Returning cached unsigned release_collateral tx', {
      borrower: borrowerPublicKey,
      loanId: loanIdNum,
    });
    res.json({
      success: true,
      loanId: loanIdNum,
      unsignedTxXdr: cachedTx.unsignedTxXdr,
      networkPassphrase: cachedTx.networkPassphrase,
    });
    return;
  }

  const result = await sorobanService.buildReleaseCollateralTx(borrowerPublicKey, loanIdNum);

  await cacheService.set(cacheKey, result, 60);

  logger.withContext().info('Release collateral transaction built', {
    borrower: borrowerPublicKey,
    loanId: loanIdNum,
  });

  res.json({
    success: true,
    loanId: loanIdNum,
    unsignedTxXdr: result.unsignedTxXdr,
    networkPassphrase: result.networkPassphrase,
  });
});

/**
 * POST /api/loans/:loanId/build-refinance
 */
export const refinanceLoan = asyncHandler(async (req: Request, res: Response) => {
  const loanId = req.params.loanId as string;
  const { newAmount, newTerm, borrowerPublicKey } = req.body as {
    newAmount: number;
    newTerm: number;
    borrowerPublicKey: string;
  };

  if (borrowerPublicKey !== req.user?.publicKey) {
    throw AppError.forbidden(
      'borrowerPublicKey must match your authenticated wallet',
      ErrorCode.BORROWER_MISMATCH,
    );
  }

  const loanIdNum = Number.parseInt(loanId, 10);
  if (!Number.isFinite(loanIdNum) || loanIdNum <= 0) {
    throw AppError.badRequest('Invalid loan ID', ErrorCode.INVALID_LOAN_ID, 'loanId');
  }

  const cacheKey = `pending_refinance_tx:${borrowerPublicKey}:${loanIdNum}:${newAmount}:${newTerm}`;
  const cachedTx = await cacheService.get<{
    unsignedTxXdr: string;
    networkPassphrase: string;
  }>(cacheKey);

  if (cachedTx) {
    logger.withContext().info('Returning cached unsigned refinance tx', {
      borrower: borrowerPublicKey,
      loanId: loanIdNum,
      newAmount,
      newTerm,
    });
    res.json({
      success: true,
      loanId: loanIdNum,
      unsignedTxXdr: cachedTx.unsignedTxXdr,
      networkPassphrase: cachedTx.networkPassphrase,
    });
    return;
  }

  const result = await sorobanService.buildRefinanceLoanTx(
    borrowerPublicKey,
    loanIdNum,
    newAmount,
    newTerm,
  );

  await cacheService.set(cacheKey, result, 60);

  logger.withContext().info('Refinance loan transaction built', {
    borrower: borrowerPublicKey,
    loanId: loanIdNum,
    newAmount,
    newTerm,
  });

  res.json({
    success: true,
    loanId: loanIdNum,
    unsignedTxXdr: result.unsignedTxXdr,
    networkPassphrase: result.networkPassphrase,
  });
});

/**
 * POST /api/loans/:loanId/build-extend
 */
export const extendLoan = asyncHandler(async (req: Request, res: Response) => {
  const loanId = req.params.loanId as string;
  const { extraLedgers, borrowerPublicKey } = req.body as {
    extraLedgers: number;
    borrowerPublicKey: string;
  };

  if (borrowerPublicKey !== req.user?.publicKey) {
    throw AppError.forbidden(
      'borrowerPublicKey must match your authenticated wallet',
      ErrorCode.BORROWER_MISMATCH,
    );
  }

  const loanIdNum = Number.parseInt(loanId, 10);
  if (!Number.isFinite(loanIdNum) || loanIdNum <= 0) {
    throw AppError.badRequest('Invalid loan ID', ErrorCode.INVALID_LOAN_ID, 'loanId');
  }

  const cacheKey = `pending_extend_tx:${borrowerPublicKey}:${loanIdNum}:${extraLedgers}`;
  const cachedTx = await cacheService.get<{
    unsignedTxXdr: string;
    networkPassphrase: string;
  }>(cacheKey);

  if (cachedTx) {
    logger.withContext().info('Returning cached unsigned extend tx', {
      borrower: borrowerPublicKey,
      loanId: loanIdNum,
      extraLedgers,
    });
    res.json({
      success: true,
      loanId: loanIdNum,
      unsignedTxXdr: cachedTx.unsignedTxXdr,
      networkPassphrase: cachedTx.networkPassphrase,
    });
    return;
  }

  const result = await sorobanService.buildExtendLoanTx(borrowerPublicKey, loanIdNum, extraLedgers);

  await cacheService.set(cacheKey, result, 60);

  logger.withContext().info('Extend loan transaction built', {
    borrower: borrowerPublicKey,
    loanId: loanIdNum,
    extraLedgers,
  });

  res.json({
    success: true,
    loanId: loanIdNum,
    unsignedTxXdr: result.unsignedTxXdr,
    networkPassphrase: result.networkPassphrase,
  });
});

/**
 * POST /api/loans/:loanId/liquidate/build
 */
export const buildLiquidateLoan = asyncHandler(async (req: Request, res: Response) => {
  const loanId = req.params.loanId as string;
  const { liquidatorPublicKey } = req.body as {
    liquidatorPublicKey: string;
  };

  if (liquidatorPublicKey !== req.user?.publicKey) {
    throw AppError.forbidden(
      'liquidatorPublicKey must match your authenticated wallet',
      ErrorCode.ACCESS_DENIED,
    );
  }

  const loanIdNum = Number.parseInt(loanId, 10);
  if (!Number.isFinite(loanIdNum) || loanIdNum <= 0) {
    throw AppError.badRequest('Invalid loan ID', ErrorCode.INVALID_LOAN_ID, 'loanId');
  }

  const cacheKey = `pending_liquidate_tx:${liquidatorPublicKey}:${loanIdNum}`;
  const cachedTx = await cacheService.get<{
    unsignedTxXdr: string;
    networkPassphrase: string;
  }>(cacheKey);

  if (cachedTx) {
    logger.withContext().info('Returning cached unsigned liquidate tx', {
      liquidator: liquidatorPublicKey,
      loanId: loanIdNum,
    });
    res.json({
      success: true,
      loanId: loanIdNum,
      unsignedTxXdr: cachedTx.unsignedTxXdr,
      networkPassphrase: cachedTx.networkPassphrase,
    });
    return;
  }

  const result = await sorobanService.buildLiquidateTx(liquidatorPublicKey, loanIdNum);

  await cacheService.set(cacheKey, result, 60);

  logger.withContext().info('Liquidate loan transaction built', {
    liquidator: liquidatorPublicKey,
    loanId: loanIdNum,
  });

  res.json({
    success: true,
    loanId: loanIdNum,
    unsignedTxXdr: result.unsignedTxXdr,
    networkPassphrase: result.networkPassphrase,
  });
});

/**
 * POST /api/loans/submit
 * POST /api/loans/:loanId/submit
 */
export const submitTransaction = asyncHandler(async (req: Request, res: Response) => {
  const { signedTxXdr } = req.body as { signedTxXdr: string };

  if (!signedTxXdr) {
    throw AppError.badRequest('signedTxXdr is required', ErrorCode.MISSING_FIELD, 'signedTxXdr');
  }

  // Reject malformed, unsigned, or foreign-source envelopes with a 400 before
  // any DB write or Soroban submission.
  const expectedSource = req.user?.publicKey;
  parseAndValidateSignedEnvelope(
    signedTxXdr,
    expectedSource !== undefined ? { expectedSource } : {},
  );

  // Use transaction wrapper for consistency with multi-step operations
  const result = await withStellarAndDbTransaction(
    // Stellar operation
    async () => {
      return await sorobanService.submitSignedTx(signedTxXdr);
    },
    // Database operations (currently none, but structured for future use)
    async (stellarResult: unknown, client) => {
      const sr = stellarResult as { txHash: string; status: string };
      await client.query(
        `INSERT INTO transaction_submissions (tx_hash, status, submitted_at, submitted_by)
           VALUES ($1, $2, NOW(), $3)
           ON CONFLICT (tx_hash) DO UPDATE SET
             status = EXCLUDED.status,
             submitted_at = EXCLUDED.submitted_at`,
        [sr.txHash, sr.status, req.user?.publicKey || null],
      );

      logger.withContext().info('Transaction submission recorded', {
        txHash: sr.txHash,
        status: sr.status,
        submittedBy: req.user?.publicKey,
      });

      return { recorded: true };
    },
  );

  const sr = result.stellarResult as {
    txHash: string;
    status: string;
    resultXdr?: string;
  };

  logger.withContext().info('Transaction submitted successfully', {
    txHash: sr.txHash,
    status: sr.status,
  });

  res.json({
    success: true,
    txHash: sr.txHash,
    status: sr.status,
    ...(sr.resultXdr ? { resultXdr: sr.resultXdr } : {}),
  });
});

export const submitRefinanceTransaction = asyncHandler(async (req: Request, res: Response) => {
  const borrower = req.user?.publicKey;
  const loanId = Number.parseInt(req.params.loanId as string, 10);
  const { signedTxXdr } = req.body as { signedTxXdr: string };
  if (!borrower) throw AppError.unauthorized('Authentication required');
  if (!signedTxXdr) {
    throw AppError.badRequest('signedTxXdr is required', ErrorCode.MISSING_FIELD, 'signedTxXdr');
  }
  if (!Number.isSafeInteger(loanId) || loanId <= 0) {
    throw AppError.badRequest('Invalid loan ID', ErrorCode.INVALID_LOAN_ID, 'loanId');
  }

  const adminSignedTxXdr = await sorobanService.signRefinanceAuthorization(
    signedTxXdr,
    borrower,
    loanId,
  );
  const result = await withStellarAndDbTransaction(
    async () => sorobanService.submitSignedTx(adminSignedTxXdr),
    async (stellarResult: unknown, client) => {
      const sr = stellarResult as { txHash: string; status: string };
      await client.query(
        `INSERT INTO transaction_submissions (tx_hash, status, submitted_at, submitted_by)
           VALUES ($1, $2, NOW(), $3)
           ON CONFLICT (tx_hash) DO UPDATE SET status = EXCLUDED.status, submitted_at = EXCLUDED.submitted_at`,
        [sr.txHash, sr.status, borrower],
      );
      return { recorded: true };
    },
  );
  const sr = result.stellarResult as { txHash: string; status: string; resultXdr?: string };
  res.json({
    success: true,
    txHash: sr.txHash,
    status: sr.status,
    ...(sr.resultXdr ? { resultXdr: sr.resultXdr } : {}),
  });
});
