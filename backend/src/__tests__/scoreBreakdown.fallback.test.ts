/**
 * Fallback coverage for GET /api/score/:userId/breakdown (#2052).
 *
 * The breakdown is assembled from two reads — an aggregate CTE over the
 * scores table and contract_events, then the repayment/default timeline — and
 * cached for five minutes. These tests pin what a client receives when part of
 * that data is missing, stale or unavailable:
 *
 * - missing history: a scored user with no loan events, or no aggregate row
 *   at all, gets explicit zero/`N/A` defaults rather than NaN or a crash;
 * - stale records: NULL aggregates and NULL event timestamps fall back to the
 *   documented defaults, and the reported score stays the stored score even
 *   when it disagrees with the replayed timeline;
 * - unavailable data: a failed or timed-out read returns the generic 500
 *   contract and never writes a partial breakdown to the cache;
 * - authorization: a caller can only read their own breakdown.
 */
import express, { type Express } from 'express';
import request from 'supertest';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { Keypair } from '@stellar/stellar-sdk';

process.env.JWT_SECRET = 'test-jwt-secret-min-32-chars-long!!';

type QueryResult = { rows: Record<string, unknown>[] };

const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
jest.unstable_mockModule('../db/connection.js', () => ({
  withAdvisoryLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
  query: mockQuery,
  getClient: jest.fn(),
  withTransaction: jest.fn(),
  default: { query: mockQuery },
}));

const cacheStore = new Map<string, unknown>();
const mockCache = {
  get: jest.fn(async (key: string) => cacheStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown, _ttlSeconds?: number) => {
    cacheStore.set(key, value);
  }),
  delete: jest.fn(async (key: string) => {
    cacheStore.delete(key);
  }),
  ping: jest.fn(async () => 'ok'),
};
jest.unstable_mockModule('../services/cacheService.js', () => ({ cacheService: mockCache }));

const { default: scoreRoutes } = await import('../routes/scoreRoutes.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const { generateJwtToken } = await import('../services/authService.js');

const USER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const BREAKDOWN_KEY = `score:breakdown:${USER}`;

const buildApp = (): Express => {
  const app = express();
  app.use(express.json());
  app.use('/api/score', scoreRoutes);
  app.use(errorHandler);
  return app;
};

const app = buildApp();

const bearer = (publicKey: string) => ({
  Authorization: `Bearer ${generateJwtToken(publicKey)}`,
});

const getBreakdown = (userId: string = USER, publicKey: string = userId) =>
  request(app).get(`/api/score/${userId}/breakdown`).set(bearer(publicKey));

/** Mock the aggregate CTE read, then the timeline read, in call order. */
const mockReads = (aggregate: QueryResult['rows'], timeline: QueryResult['rows']) => {
  mockQuery.mockResolvedValueOnce({ rows: aggregate }).mockResolvedValueOnce({ rows: timeline });
};

const EMPTY_BREAKDOWN = {
  totalLoans: 0,
  repaidOnTime: 0,
  repaidLate: 0,
  defaulted: 0,
  totalRepaid: 0,
  averageRepaymentTime: 'N/A',
  longestStreak: 0,
  currentStreak: 0,
};

const GENERIC_500 = {
  success: false,
  message: 'Internal server error',
  error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
};

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.mockReset();
  cacheStore.clear();
});

describe('breakdown with missing history', () => {
  it('returns zeroed stats and an empty timeline for a scored user with no loan events', async () => {
    // pg returns COUNT/SUM/AVG aggregates as strings.
    mockReads(
      [
        {
          score: 680,
          total_loans: '0',
          repaid_count: '0',
          defaulted_count: '0',
          total_repaid: '0',
          on_time_count: '0',
          late_count: '0',
          avg_repayment_ledgers: '0',
        },
      ],
      [],
    );

    const res = await getBreakdown();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      userId: USER,
      score: 680,
      band: 'Good',
      breakdown: EMPTY_BREAKDOWN,
      history: [],
    });
  });

  it('falls back to the 500 / Poor default when the aggregate read returns no row', async () => {
    mockReads([], []);

    const res = await getBreakdown();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      userId: USER,
      score: 500,
      band: 'Poor',
      breakdown: EMPTY_BREAKDOWN,
      history: [],
    });
  });

  it('caches the default breakdown so a new user does not re-query on every read', async () => {
    mockReads([], []);

    await getBreakdown();
    const second = await getBreakdown();

    expect(second.status).toBe(200);
    expect(second.body.score).toBe(500);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(mockCache.set).toHaveBeenCalledWith(BREAKDOWN_KEY, expect.any(Object), 300);
  });

  it('reports N/A for average repayment time when loans exist but none were repaid', async () => {
    mockReads(
      [
        {
          score: 540,
          total_loans: '2',
          repaid_count: '0',
          defaulted_count: '1',
          total_repaid: '0',
          on_time_count: '0',
          late_count: '0',
          avg_repayment_ledgers: null,
        },
      ],
      [{ event_type: 'LoanDefaulted', ledger_closed_at: '2024-02-01T12:00:00.000Z' }],
    );

    const res = await getBreakdown();

    expect(res.status).toBe(200);
    expect(res.body.breakdown).toEqual({
      ...EMPTY_BREAKDOWN,
      totalLoans: 2,
      defaulted: 1,
    });
    expect(res.body.history).toEqual([{ date: '2024-02-01', score: 450, event: 'LoanDefaulted' }]);
  });
});

describe('breakdown with stale or partial records', () => {
  it('treats NULL aggregates as their documented defaults instead of NaN', async () => {
    mockReads(
      [
        {
          score: null,
          total_loans: null,
          repaid_count: null,
          defaulted_count: null,
          total_repaid: null,
          on_time_count: null,
          late_count: null,
          avg_repayment_ledgers: null,
        },
      ],
      [],
    );

    const res = await getBreakdown();

    expect(res.status).toBe(200);
    expect(res.body.score).toBe(500);
    expect(res.body.band).toBe('Poor');
    expect(res.body.breakdown).toEqual(EMPTY_BREAKDOWN);
    expect(JSON.stringify(res.body)).not.toContain('NaN');
  });

  it('keeps an event with a missing close time in the timeline with a null date', async () => {
    mockReads(
      [
        {
          score: 515,
          total_loans: '1',
          repaid_count: '1',
          on_time_count: '1',
          late_count: '0',
          total_repaid: '1000',
          avg_repayment_ledgers: '17280',
        },
      ],
      [{ event_type: 'LoanRepaid', ledger_closed_at: null }],
    );

    const res = await getBreakdown();

    expect(res.status).toBe(200);
    expect(res.body.history).toEqual([{ date: null, score: 515, event: 'LoanRepaid' }]);
    expect(res.body.breakdown.averageRepaymentTime).toBe('1 days');
  });

  it('reports the stored score even when it lags behind the replayed timeline', async () => {
    // The scores row has not caught up with the two indexed repayments yet:
    // the headline score and band come from the stored row, while the
    // timeline is an independent replay from the 500 base.
    mockReads(
      [
        {
          score: 500,
          total_loans: '2',
          repaid_count: '2',
          on_time_count: '2',
          late_count: '0',
          total_repaid: '3000',
          avg_repayment_ledgers: '8640',
        },
      ],
      [
        { event_type: 'LoanRepaid', ledger_closed_at: '2024-01-05T00:00:00.000Z' },
        { event_type: 'LoanRepaid', ledger_closed_at: '2024-02-05T00:00:00.000Z' },
      ],
    );

    const res = await getBreakdown();

    expect(res.status).toBe(200);
    expect(res.body.score).toBe(500);
    expect(res.body.band).toBe('Poor');
    expect(res.body.history.map((h: { score: number }) => h.score)).toEqual([515, 530]);
    expect(res.body.breakdown).toMatchObject({ longestStreak: 2, currentStreak: 2 });
  });

  it('resets the current streak after a default but keeps the longest streak', async () => {
    mockReads(
      [{ score: 560, total_loans: '4', repaid_count: '3', defaulted_count: '1' }],
      [
        { event_type: 'LoanRepaid', ledger_closed_at: '2024-01-05T00:00:00.000Z' },
        { event_type: 'LoanRepaid', ledger_closed_at: '2024-02-05T00:00:00.000Z' },
        { event_type: 'LoanDefaulted', ledger_closed_at: '2024-03-05T00:00:00.000Z' },
        { event_type: 'LoanRepaid', ledger_closed_at: '2024-04-05T00:00:00.000Z' },
      ],
    );

    const res = await getBreakdown();

    expect(res.status).toBe(200);
    expect(res.body.breakdown).toMatchObject({ longestStreak: 2, currentStreak: 1 });
  });

  it('serves a cached breakdown unchanged until it is invalidated', async () => {
    const cached = {
      userId: USER,
      score: 610,
      band: 'Fair',
      breakdown: { ...EMPTY_BREAKDOWN, totalLoans: 1 },
      history: [],
    };
    cacheStore.set(BREAKDOWN_KEY, cached);

    const res = await getBreakdown();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, ...cached });
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('breakdown when scoring data is unavailable', () => {
  it('returns the generic 500 contract and caches nothing when the aggregate read fails', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:5432'));

    const res = await getBreakdown();

    expect(res.status).toBe(500);
    expect(res.body).toEqual(GENERIC_500);
    expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it('does not cache a partial breakdown when the timeline read times out', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ score: 700, total_loans: '3' }] })
      .mockRejectedValueOnce(
        Object.assign(new Error('canceling statement due to statement timeout'), {
          code: '57014',
        }),
      );

    const res = await getBreakdown();

    expect(res.status).toBe(500);
    expect(res.body).toEqual(GENERIC_500);
    expect(mockCache.set).not.toHaveBeenCalled();
    expect(cacheStore.has(BREAKDOWN_KEY)).toBe(false);
  });

  it('recomputes from the database on the next read after a failure', async () => {
    mockQuery.mockRejectedValueOnce(new Error('pool exhausted'));
    await getBreakdown();

    mockReads([{ score: 700 }], []);
    const res = await getBreakdown();

    expect(res.status).toBe(200);
    expect(res.body.score).toBe(700);
    expect(res.body.band).toBe('Good');
  });

  it('falls through to the database when the cache is unavailable', async () => {
    // cacheService swallows Redis errors and reports a miss (null) / no-op set.
    mockCache.get.mockResolvedValueOnce(null);
    mockCache.set.mockResolvedValueOnce(undefined);
    mockReads([{ score: 760 }], []);

    const res = await getBreakdown();

    expect(res.status).toBe(200);
    expect(res.body.score).toBe(760);
    expect(res.body.band).toBe('Excellent');
  });
});

describe('breakdown authorization', () => {
  it("rejects a request for another wallet's breakdown without reading it", async () => {
    const res = await getBreakdown(OTHER, USER);

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockCache.get).not.toHaveBeenCalledWith(`score:breakdown:${OTHER}`);
  });

  it('does not serve another wallet a cached breakdown', async () => {
    cacheStore.set(`score:breakdown:${OTHER}`, { userId: OTHER, score: 820, band: 'Excellent' });

    const res = await getBreakdown(OTHER, USER);

    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('820');
  });

  it('requires a bearer token', async () => {
    const res = await request(app).get(`/api/score/${USER}/breakdown`);

    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
