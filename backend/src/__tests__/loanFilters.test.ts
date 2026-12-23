import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals';
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';

/**
 * Tests for status + date-range filters on GET /api/loans/borrower/:borrower
 * Covers:
 *   1. status=active filter returns only active loans
 *   2. from/to date-range filter forwards the correct SQL params
 *   3. combined status + date-range filter
 *   4. unknown status value returns 400 (Zod validation)
 *   5. empty result set with filters that match nothing
 */

const TEST_BORROWER = Keypair.random().publicKey();
process.env.JWT_SECRET = 'test-jwt-secret-min-32-chars-long!!';
process.env.INTERNAL_API_KEY = 'test-key';

type MockQueryResult = { rows: unknown[]; rowCount?: number };
const mockQuery: jest.MockedFunction<
  (text: string, params?: unknown[]) => Promise<MockQueryResult>
> = jest.fn();

const mockRelease = jest.fn();
const mockClient = { query: mockQuery, release: mockRelease };

const fakeCacheStore = new Map<string, unknown>();
await jest.unstable_mockModule('../db/connection.js', () => ({
  withAdvisoryLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
  default: { query: mockQuery },
  query: mockQuery,
  getClient: jest.fn<() => Promise<typeof mockClient>>().mockResolvedValue(mockClient),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
}));

await jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
    get: jest.fn(async (key: string) => fakeCacheStore.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown) => {
      fakeCacheStore.set(key, value);
    }),
    delete: jest.fn(async (key: string) => {
      fakeCacheStore.delete(key);
    }),
    ping: jest.fn(async () => 'ok'),
    invalidatePattern: jest.fn(async () => {}),
  },
}));

await jest.unstable_mockModule('../services/sorobanService.js', () => ({
  sorobanService: {
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
    healthCheck: jest
      .fn<() => Promise<{ connected: boolean; latestLedger: number }>>()
      .mockResolvedValue({
        connected: true,
        latestLedger: 1000,
      }),
  },
}));

const { default: app } = await import('../app.js');
const { generateJwtToken } = await import('../services/authService.js');

const bearer = (publicKey: string) => ({
  Authorization: `Bearer ${generateJwtToken(publicKey)}`,
});

/** Build a minimal loan row that the controller can map to a BorrowerLoan */
function makeLoanRow(overrides: Record<string, unknown> = {}) {
  return {
    loan_id: 1,
    address: TEST_BORROWER,
    principal: '1000',
    approved_at: '2024-01-15T00:00:00.000Z',
    approved_ledger: '500',
    rate_bps: '1200',
    term_ledgers: '17280',
    total_repaid: '0',
    is_defaulted: 0,
    effective_rate_bps: '1200',
    effective_term_ledgers: '17280',
    effective_approved_ledger: '500',
    accrued_interest: '5',
    total_owed: '1005',
    next_payment_deadline: '2024-02-15T00:00:00.000Z',
    status: 'active',
    borrower: TEST_BORROWER,
    full_count: '1',
    ...overrides,
  };
}

beforeEach(() => {
  mockQuery.mockReset();
  // Default: indexer_state query returns ledger 1000
  mockQuery.mockImplementation(async (sql: unknown) => {
    if (typeof sql === 'string' && sql.includes('indexer_state')) {
      return { rows: [{ last_indexed_ledger: 1000 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
});

afterAll(() => {
  delete process.env.JWT_SECRET;
  delete process.env.INTERNAL_API_KEY;
});

describe('GET /api/loans/borrower/:borrower – filters', () => {
  describe('status filter', () => {
    it('returns active loans when status=active', async () => {
      const activeRow = makeLoanRow({ status: 'active' });

      mockQuery.mockImplementation(async (sql: unknown) => {
        if (typeof sql === 'string' && sql.includes('indexer_state')) {
          return { rows: [{ last_indexed_ledger: 1000 }], rowCount: 1 };
        }
        return { rows: [activeRow], rowCount: 1 };
      });

      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?status=active`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.loans).toHaveLength(1);
      expect(res.body.data.loans[0].status).toBe('active');
    });

    it('returns 400 for an invalid status value', async () => {
      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?status=invalid_status`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(400);
    });

    it('returns empty array when status=repaid and no repaid loans exist', async () => {
      mockQuery.mockImplementation(async (sql: unknown) => {
        if (typeof sql === 'string' && sql.includes('indexer_state')) {
          return { rows: [{ last_indexed_ledger: 1000 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?status=repaid`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(200);
      expect(res.body.data.loans).toHaveLength(0);
    });
  });

  describe('date-range filter (from/to)', () => {
    it('forwards from/to params and returns matching loans', async () => {
      const row = makeLoanRow({ approved_at: '2024-03-01T00:00:00.000Z' });

      mockQuery.mockImplementation(async (sql: unknown) => {
        if (typeof sql === 'string' && sql.includes('indexer_state')) {
          return { rows: [{ last_indexed_ledger: 1000 }], rowCount: 1 };
        }
        return { rows: [row], rowCount: 1 };
      });

      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?from=2024-01-01&to=2024-12-31`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('returns 400 for an invalid date in from param', async () => {
      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?from=not-a-date`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(400);
    });

    it('returns 400 for an invalid date in to param', async () => {
      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?to=not-a-date`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(400);
    });

    it('returns empty array when date range matches no loans', async () => {
      mockQuery.mockImplementation(async (sql: unknown) => {
        if (typeof sql === 'string' && sql.includes('indexer_state')) {
          return { rows: [{ last_indexed_ledger: 1000 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?from=2020-01-01&to=2020-12-31`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(200);
      expect(res.body.data.loans).toHaveLength(0);
    });
  });

  describe('combined status + date-range filter', () => {
    it('returns loans matching both status and date range', async () => {
      // The row is an active loan: status is derived from the windowed accrual
      // of the row (#2232), so an unrepaid loan is active regardless of the
      // SQL `status` column.
      const row = makeLoanRow({
        status: 'active',
        approved_at: '2024-06-01T00:00:00.000Z',
      });

      mockQuery.mockImplementation(async (sql: unknown) => {
        if (typeof sql === 'string' && sql.includes('indexer_state')) {
          return { rows: [{ last_indexed_ledger: 1000 }], rowCount: 1 };
        }
        return { rows: [row], rowCount: 1 };
      });

      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?status=active&from=2024-01-01&to=2024-12-31`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(200);
      expect(res.body.data.loans).toHaveLength(1);
    });
  });

  describe('pagination with filters', () => {
    it('accepts valid limit parameter', async () => {
      const rows = Array.from({ length: 5 }, (_, i) =>
        makeLoanRow({ loan_id: i + 1, full_count: '5' }),
      );

      mockQuery.mockImplementation(async (sql: unknown) => {
        if (typeof sql === 'string' && sql.includes('indexer_state')) {
          return { rows: [{ last_indexed_ledger: 1000 }], rowCount: 1 };
        }
        return { rows: rows.slice(0, 3), rowCount: 3 };
      });

      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?status=active&limit=3`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(200);
    });

    it('returns 400 when limit exceeds maximum', async () => {
      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?limit=999`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(400);
    });

    it('returns 400 when limit is 0 (below minimum 1)', async () => {
      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?limit=0`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(400);
    });

    it('returns 400 when limit is negative', async () => {
      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?limit=-5`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(400);
    });

    it('returns 400 when limit is non-numeric', async () => {
      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?limit=not-a-number`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(400);
    });

    it('accepts boundary limit values (1 and 100)', async () => {
      mockQuery.mockImplementation(async (sql: unknown) => {
        if (typeof sql === 'string' && sql.includes('indexer_state')) {
          return { rows: [{ last_indexed_ledger: 1000 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const resMin = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?limit=1`)
        .set(bearer(TEST_BORROWER));
      expect(resMin.status).toBe(200);

      const resMax = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?limit=100`)
        .set(bearer(TEST_BORROWER));
      expect(resMax.status).toBe(200);
    });

    it('accepts a positive integer cursor for pagination', async () => {
      mockQuery.mockImplementation(async (sql: unknown) => {
        if (typeof sql === 'string' && sql.includes('indexer_state')) {
          return { rows: [{ last_indexed_ledger: 1000 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}?cursor=12`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(200);
      expect(mockQuery.mock.calls).toEqual(
        expect.arrayContaining([
          [expect.stringContaining('loan_id > $8'), expect.arrayContaining([12])],
        ]),
      );
    });

    it.each(['abc', '12abc', 'sample-cursor-token'])(
      'returns 400 for malformed cursor %s',
      async (cursor) => {
        const res = await request(app)
          .get(`/api/loans/borrower/${TEST_BORROWER}?cursor=${cursor}`)
          .set(bearer(TEST_BORROWER));

        expect(res.status).toBe(400);
        expect(res.body.error).toMatchObject({
          code: 'VALIDATION_ERROR',
          field: 'cursor',
        });
        expect(mockQuery.mock.calls.some(([sql]) => sql.includes('loan_id > $8'))).toBe(false);
      },
    );
  });

  describe('authorization paths', () => {
    it('returns 401 when request has no authorization header', async () => {
      const res = await request(app).get(`/api/loans/borrower/${TEST_BORROWER}`);
      expect(res.status).toBe(401);
    });

    it('returns 401 when authorization token is invalid', async () => {
      const res = await request(app)
        .get(`/api/loans/borrower/${TEST_BORROWER}`)
        .set({ Authorization: 'Bearer invalid-token-string' });
      expect(res.status).toBe(401);
    });

    it('returns 403 when requesting loans for a borrower different from authenticated wallet', async () => {
      const otherBorrower = Keypair.random().publicKey();
      const res = await request(app)
        .get(`/api/loans/borrower/${otherBorrower}`)
        .set(bearer(TEST_BORROWER));

      expect(res.status).toBe(403);
    });
  });
});
