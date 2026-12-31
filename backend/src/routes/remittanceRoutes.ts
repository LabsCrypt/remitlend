import { Router } from 'express';
import {
  createRemittance,
  getRemittances,
  getRemittance,
  submitRemittanceTransaction,
} from '../controllers/remittanceController.js';
import { requireJwtAuth, requireScopes } from '../middleware/jwtAuth.js';
import { idempotencyMiddleware } from '../middleware/idempotency.js';
import { validate } from '../middleware/validation.js';
import {
  createRemittanceSchema,
  getRemittancesSchema,
  getRemittanceSchema,
  submitRemittanceSchema,
} from '../schemas/remittanceSchemas.js';

const router = Router();

/**
 * @swagger
 * /remittances:
 *   post:
 *     summary: Create a new remittance
 *     description: >
 *       Creates a new remittance record and generates an unsigned XDR transaction
 *       for the user to sign with their Stellar wallet (Freighter).
 *       Cross-currency remittances are not supported: no conversion is performed,
 *       so `toCurrency` must equal `fromCurrency` and the amount is sent as-is
 *       in `fromCurrency`. Requests with `fromCurrency !== toCurrency` are
 *       rejected with 400 VALIDATION_ERROR.
 *     tags: [Remittances]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - recipientAddress
 *               - amount
 *               - fromCurrency
 *               - toCurrency
 *             properties:
 *               recipientAddress:
 *                 type: string
 *                 description: Recipient Stellar public key (56 chars, starts with G)
 *               amount:
 *                 type: number
 *                 description: Amount to send (in units, sent as-is in `fromCurrency` with no conversion)
 *               fromCurrency:
 *                 type: string
 *                 enum: [USDC, EURC, PHP]
 *                 description: Source (and destination) currency
 *               toCurrency:
 *                 type: string
 *                 enum: [USDC, EURC, PHP]
 *                 description: >
 *                   Destination currency. Must currently equal `fromCurrency` —
 *                   currency conversion is not implemented and mismatched
 *                   requests are rejected with 400.
 *               memo:
 *                 type: string
 *                 description: Optional transaction memo (max 28 chars)
 *     responses:
 *       201:
 *         description: Remittance created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   $ref: '#/components/schemas/Remittance'
 *       400:
 *         description: >
 *           Invalid input data, including a cross-currency request
 *           (`fromCurrency !== toCurrency`), which is rejected because no
 *           currency conversion is performed
 *       401:
 *         description: Missing or invalid Bearer token
 */
router.post(
  '/',
  requireJwtAuth,
  requireScopes('write:remittances'),
  validate(createRemittanceSchema),
  idempotencyMiddleware,
  createRemittance,
);

/**
 * @swagger
 * /remittances:
 *   get:
 *     summary: Get user's remittances
 *     description: >
 *       Returns a paginated list of remittances for the authenticated user.
 *       Supports filtering by status, date range, amount range, and search by
 *       recipient address or reference.
 *     tags: [Remittances]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *           maximum: 100
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: Opaque cursor for pagination
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [pending, processing, completed, failed]
 *         description: Filter by remittance status
 *       - in: query
 *         name: from
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter by created_at start date (ISO-8601)
 *       - in: query
 *         name: to
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter by created_at end date (ISO-8601)
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *           maxLength: 255
 *         description: Search by recipient address or reference
 *       - in: query
 *         name: minAmount
 *         schema:
 *           type: number
 *         description: Filter by minimum amount in the source currency (inclusive)
 *       - in: query
 *         name: maxAmount
 *         schema:
 *           type: number
 *         description: Filter by maximum amount in the source currency (inclusive)
 *     responses:
 *       200:
 *         description: Remittances retrieved successfully
 *       401:
 *         description: Missing or invalid Bearer token
 */
router.get(
  '/',
  requireJwtAuth,
  requireScopes('read:remittances'),
  validate(getRemittancesSchema),
  getRemittances,
);

/**
 * @swagger
 * /remittances/{id}:
 *   get:
 *     summary: Get a specific remittance
 *     description: >
 *       Returns details of a specific remittance. User must be the sender.
 *     tags: [Remittances]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Remittance ID
 *     responses:
 *       200:
 *         description: Remittance retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   $ref: '#/components/schemas/Remittance'
 *       401:
 *         description: Missing or invalid Bearer token
 *       403:
 *         description: You do not have access to this remittance
 *       404:
 *         description: Remittance not found
 */
router.get(
  '/:id',
  requireJwtAuth,
  requireScopes('read:remittances'),
  validate(getRemittanceSchema),
  getRemittance,
);

/**
 * @swagger
 * /remittances/{id}/submit:
 *   post:
 *     summary: Submit a signed remittance transaction
 *     description: >
 *       Submits a signed XDR transaction to the Stellar network.
 *       The XDR must be signed using Freighter wallet.
 *     tags: [Remittances]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - signedXdr
 *             properties:
 *               signedXdr:
 *                 type: string
 *                 description: XDR transaction signed by Freighter wallet
 *     responses:
 *       200:
 *         description: Transaction submitted successfully
 *       400:
 *         description: Invalid input or remittance already submitted
 *       401:
 *         description: Missing or invalid Bearer token
 *       403:
 *         description: You do not have access to this remittance
 *       404:
 *         description: Remittance not found
 */
router.post(
  '/:id/submit',
  requireJwtAuth,
  requireScopes('write:remittances'),
  validate(submitRemittanceSchema),
  idempotencyMiddleware,
  submitRemittanceTransaction,
);

export default router;
