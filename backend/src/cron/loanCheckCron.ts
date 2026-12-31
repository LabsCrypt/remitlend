import cron from 'node-cron';
import { query, withAdvisoryLock } from '../db/connection.js';
import { notificationService } from '../services/notificationService.js';
import { jobMetricsService } from '../services/jobMetricsService.js';
import logger from '../utils/logger.js';
import { fromStroops } from '../money/decimal.js';

let scheduledTask: ReturnType<typeof cron.schedule> | null = null;
let inFlight = false;

/**
 * Checks for loans that are due soon (e.g., within 24 hours) and notifies borrowers.
 * Runs every hour at the top of the hour.
 */
export function startLoanDueCheckCron() {
  if (scheduledTask) return;

  scheduledTask = cron.schedule('0 * * * *', async () => {
    if (inFlight) {
      logger
        .withContext()
        .warn('Loan due check cron skipped because a previous run is still in flight');
      return;
    }

    const startTime = Date.now();
    const jobName = 'loanDueCheckCron';
    inFlight = true;

    try {
      await withAdvisoryLock('remitlend:loan-due-check', async () => {
        logger.withContext().info('Running loan due check cron...');

        const result = await query(`
        SELECT le.loan_id, le.address, le.amount, le.term_ledgers, le.ledger_closed_at,
               COALESCE(ext.due_ledger, le.term_ledgers) AS effective_term_ledgers,
               COALESCE(SUM(re.amount), 0) AS total_repaid
        FROM contract_events le
        LEFT JOIN (
          SELECT loan_id, MAX(due_ledger) AS due_ledger
          FROM contract_events
          WHERE event_type = 'LoanExtended'
          GROUP BY loan_id
        ) ext ON ext.loan_id = le.loan_id
        LEFT JOIN contract_events re ON re.loan_id = le.loan_id AND re.event_type = 'LoanRepaid'
        WHERE le.event_type = 'LoanApproved'
          AND NOT EXISTS (
            SELECT 1 FROM contract_events de
            WHERE de.loan_id = le.loan_id AND de.event_type IN ('LoanDefaulted', 'LoanLiquidated', 'CollateralLiquidated')
          )
          AND NOT EXISTS (
            SELECT 1 FROM notifications n
            WHERE n.loan_id = le.loan_id AND n.type = 'repayment_due' AND n.created_at > NOW() - INTERVAL '24 hours'
          )
        GROUP BY le.loan_id, le.address, le.amount, le.term_ledgers, le.ledger_closed_at, ext.due_ledger
        HAVING COALESCE(SUM(re.amount), 0) < le.amount
           AND le.ledger_closed_at < NOW() - INTERVAL '1 second' * (COALESCE(ext.due_ledger, le.term_ledgers) * 5 - 86400)
      `);

        for (const loan of result.rows) {
          const formattedAmount = fromStroops(BigInt(loan.amount));
          await notificationService.createNotification({
            userId: loan.address,
            type: 'repayment_due',
            title: 'Repayment Due Soon',
            message: `Your repayment for loan #${loan.loan_id} of ${formattedAmount} is due.`,
            loanId: loan.loan_id,
          });
        }

        const durationMs = Date.now() - startTime;
        jobMetricsService.recordSuccess(jobName, durationMs);
        logger
          .withContext()
          .info(`Loan due check completed. Notified ${result.rows.length} borrowers.`);
      });
    } catch (error) {
      const durationMs = Date.now() - startTime;
      jobMetricsService.recordFailure(jobName, error as Error | string, durationMs);
      logger.withContext().error('Error in loan due check cron', { error });
    } finally {
      inFlight = false;
    }
  });
}

export function stopLoanDueCheckCron(): void {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
    logger.withContext().info('Loan due check cron stopped');
  }
}
