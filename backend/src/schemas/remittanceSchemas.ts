import { z } from 'zod';

// Stellar address regex (56 chars, starts with G, base32)
const STELLAR_ADDRESS_REGEX = /^G[A-Z2-7]{55}$/;

// Schema for POST /remittances
//
// Cross-currency remittances are rejected at the schema level: the payment
// path does not perform any currency conversion (see remittanceService), so
// accepting `fromCurrency !== toCurrency` would silently diverge from the
// API contract. This guard must be removed together with a real conversion
// implementation (e.g. Stellar path payment strict-send).
export const createRemittanceSchema = z.object({
  body: z
    .object({
      recipientAddress: z
        .string()
        .regex(STELLAR_ADDRESS_REGEX, 'Invalid Stellar address format')
        .describe("Recipient's Stellar public key"),
      amount: z
        .number()
        .positive('Amount must be greater than 0')
        .max(1_000_000, 'Amount exceeds maximum limit')
        .describe('Amount to send'),
      fromCurrency: z.enum(['USDC', 'EURC', 'PHP']).describe('Source currency'),
      toCurrency: z.enum(['USDC', 'EURC', 'PHP']).describe('Destination currency'),
      memo: z
        .string()
        .max(28, 'Memo must be 28 characters or less')
        .optional()
        .describe('Optional transaction memo'),
    })
    .refine((data) => data.fromCurrency === data.toCurrency, {
      message:
        'Cross-currency remittances are not supported yet: the amount is sent as-is in fromCurrency with no conversion. Set toCurrency equal to fromCurrency, or wait until conversion is implemented.',
      path: ['toCurrency'],
    }),
});

// ISO date string validation
const isoDateString = z.string().refine((val) => !Number.isNaN(Date.parse(val)), {
  message: 'Must be a valid ISO-8601 date string',
});

/**
 * Query-string amount bound.
 *
 * Query params always arrive as strings, so the bound is validated as one.
 * There is deliberately no `.transform()` here: `validate()` in
 * src/middleware/validation.ts calls `schema.parse()` and discards the result
 * without writing it back to `req.query`, so a transform would be dead code.
 * The controller re-parses, which is what the sibling `from`/`to`/`q` filters
 * already do for the same reason.
 *
 * A strict decimal regex is applied before `Number.isFinite(Number(val))` so
 * that trailing non-numeric characters (e.g. "10abc") are rejected and decimal
 * fractions (e.g. "10.5") are preserved rather than silently truncated.
 */
const DECIMAL_REGEX = /^-?\d+(\.\d+)?$/;
const amountBoundString = z
  .string()
  .refine((val) => DECIMAL_REGEX.test(val.trim()) && Number.isFinite(Number(val.trim())), {
    message: 'Must be a valid number',
  })
  .describe('Amount bound in the source currency');

// Schema for GET /remittances (list)
export const getRemittancesSchema = z.object({
  query: z.object({
    limit: z
      .string()
      .transform((v) => Math.min(parseInt(v, 10), 100))
      .pipe(z.number())
      .default(20)
      .optional(),
    cursor: z.string().optional(),
    status: z.enum(['pending', 'processing', 'completed', 'failed']).optional(),
    from: isoDateString.optional(),
    to: isoDateString.optional(),
    q: z.string().max(255).optional(),
    minAmount: amountBoundString.optional(),
    maxAmount: amountBoundString.optional(),
  }),
});

// Schema for GET /remittances/:id
export const getRemittanceSchema = z.object({
  params: z.object({
    id: z.string().min(1, 'Remittance ID is required').describe('Remittance ID (UUID format)'),
  }),
});

// Schema for seed remittance records (user_id, amount, month, status)
export const seedRemittanceSchema = z.object({
  user_id: z.string().min(1, 'user_id is required'),
  amount: z.number().positive('Amount must be positive'),
  month: z.string().min(1, 'Month is required'),
  status: z.string().min(1, 'Status is required'),
});

// Export types for TypeScript
export type CreateRemittanceInput = z.infer<typeof createRemittanceSchema>;
export type GetRemittancesInput = z.infer<typeof getRemittancesSchema>;
export type GetRemittanceInput = z.infer<typeof getRemittanceSchema>;
export type SeedRemittanceInput = z.infer<typeof seedRemittanceSchema>;
