/**
 * Request validation, error contract and authorization coverage for the
 * simulation endpoints (#2051).
 *
 * The router runs end to end (JWT auth → wallet match → zod validation →
 * controller → errorHandler) against a mocked database, so each test asserts
 * the public status code and response body a client actually receives:
 *
 * - malformed simulate requests (wrong types, out-of-range amounts, bad JSON)
 *   are rejected with the 400 validation contract before any database read;
 * - requests that try to steer the simulation at another user, contract or
 *   operation are rejected by the strict body schema instead of being ignored;
 * - a database timeout surfaces as the generic 500 contract without leaking
 *   driver details, and a failed history read is never cached;
 * - callers can only read or simulate against their own wallet.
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

const mockGetScoreConfig =
  jest.fn<() => { repaymentDelta: number; defaultPenalty: number; latePenalty: number }>();
jest.unstable_mockModule('../services/sorobanService.js', () => ({
  sorobanService: { getScoreConfig: mockGetScoreConfig },
}));

const cacheStore = new Map<string, unknown>();
const mockCache = {
  get: jest.fn(async (key: string) => cacheStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown) => {
    cacheStore.set(key, value);
  }),
  delete: jest.fn(async (key: string) => {
    cacheStore.delete(key);
  }),
  ping: jest.fn(async () => 'ok'),
};
jest.unstable_mockModule('../services/cacheService.js', () => ({ cacheService: mockCache }));

const { default: simulationRoutes } = await import('../routes/simulationRoutes.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const { generateJwtToken } = await import('../services/authService.js');

const USER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const LOAN_MANAGER = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const buildApp = (): Express => {
  const app = express();
  app.use(express.json());
  app.use('/api/simulation', simulationRoutes);
  app.use(errorHandler);
  return app;
};

const app = buildApp();

const bearer = (publicKey: string) => ({
  Authorization: `Bearer ${generateJwtToken(publicKey)}`,
});

const simulate = (body: unknown, publicKey: string = USER) =>
  request(app)
    .post('/api/simulation/simulate')
    .set(bearer(publicKey))
    .send(body as Record<string, unknown>);

const scoreQueries = () =>
  mockQuery.mock.calls.filter(([text]) => /SELECT .* AS score FROM/s.test(text));

/** A pg statement_timeout cancellation, as node-postgres reports it. */
const statementTimeout = () =>
  Object.assign(new Error('canceling statement due to statement timeout'), {
    code: '57014',
    severity: 'ERROR',
  });

const expectValidationError = (body: Record<string, unknown>, field: string) => {
  expect(body).toMatchObject({
    success: false,
    message: 'Validation failed',
    error: { code: 'VALIDATION_ERROR', message: 'Validation failed', field },
  });
};

const expectGenericServerError = (body: Record<string, unknown>) => {
  expect(body).toEqual({
    success: false,
    message: 'Internal server error',
    error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  cacheStore.clear();
  mockGetScoreConfig.mockReturnValue({ repaymentDelta: 15, defaultPenalty: 50, latePenalty: 5 });
  mockQuery.mockResolvedValue({ rows: [{ score: 600 }] });
});

describe('POST /api/simulation/simulate — success and boundaries', () => {
  it('simulates against the score of the authenticated wallet', async () => {
    const res = await simulate({ amount: 250 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      message: 'A payment of 250 would increase your estimated credit score from 600 to 615.',
      newScore: 615,
    });
    expect(scoreQueries()).toHaveLength(1);
    expect(scoreQueries()[0]?.[1]).toEqual([USER]);
  });

  it('accepts the maximum amount of 1,000,000', async () => {
    const res = await simulate({ amount: 1_000_000 });

    expect(res.status).toBe(200);
    expect(res.body.newScore).toBe(615);
  });

  it('accepts a fractional amount just above zero', async () => {
    const res = await simulate({ amount: 0.0000001 });

    expect(res.status).toBe(200);
  });
});

describe('POST /api/simulation/simulate — malformed operations', () => {
  it.each([
    { label: 'zero', amount: 0, message: 'Amount must be positive' },
    { label: 'a negative amount', amount: -1, message: 'Amount must be positive' },
    {
      label: 'an amount just over the cap',
      amount: 1_000_000.01,
      message: 'Amount exceeds maximum limit',
    },
  ])('rejects $label with the 400 validation contract', async ({ amount, message }) => {
    const res = await simulate({ amount });

    expect(res.status).toBe(400);
    expectValidationError(res.body, 'body.amount');
    expect(res.body.error.details).toEqual([
      expect.objectContaining({ field: 'body.amount', message }),
    ]);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a numeric string', amount: '100' },
    { label: 'null', amount: null },
    { label: 'a boolean', amount: true },
    { label: 'an object', amount: { value: 100 } },
  ])('rejects an amount sent as $label', async ({ amount }) => {
    const res = await simulate({ amount });

    expect(res.status).toBe(400);
    expectValidationError(res.body, 'body.amount');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a request with no amount', async () => {
    const res = await simulate({});

    expect(res.status).toBe(400);
    expectValidationError(res.body, 'body.amount');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a body that is not valid JSON', async () => {
    const res = await request(app)
      .post('/api/simulation/simulate')
      .set(bearer(USER))
      .set('Content-Type', 'application/json')
      .send('{"amount": 100');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      success: false,
      message: 'Invalid JSON request body',
      error: { code: 'VALIDATION_ERROR', message: 'Invalid JSON request body' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a JSON array body', async () => {
    const res = await simulate([{ amount: 100 }]);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('POST /api/simulation/simulate — unsupported targets', () => {
  // The body schema is strict: the simulation always runs against the
  // caller's own score and the configured repayment rule. A client that tries
  // to name a different wallet, contract or operation gets a 400 rather than a
  // response that silently ignores the field and looks like it was honoured.
  it.each([
    { label: 'another userId', extra: { userId: OTHER } },
    { label: 'a contractId', extra: { contractId: LOAN_MANAGER } },
    { label: 'an operation name', extra: { operation: 'default_loan' } },
    { label: 'a custom score delta', extra: { repaymentDelta: 500 } },
  ])('rejects a request that also names $label', async ({ extra }) => {
    const res = await simulate({ amount: 100, ...extra });

    expect(res.status).toBe(400);
    expectValidationError(res.body, 'body');
    expect(res.body.error.details).toEqual([
      expect.objectContaining({ field: 'body', code: 'unrecognized_keys' }),
    ]);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockGetScoreConfig).not.toHaveBeenCalled();
  });
});

describe('POST /api/simulation/simulate — failures', () => {
  it('returns the generic 500 contract when the score read times out', async () => {
    mockQuery.mockRejectedValueOnce(statementTimeout());

    const res = await simulate({ amount: 100 });

    expect(res.status).toBe(500);
    expectGenericServerError(res.body);
    expect(JSON.stringify(res.body)).not.toContain('statement timeout');
    expect(mockGetScoreConfig).not.toHaveBeenCalled();
  });

  it('returns the generic 500 contract when the score config cannot be read', async () => {
    mockGetScoreConfig.mockImplementationOnce(() => {
      throw new Error('LOAN_MANAGER_CONTRACT_ID is not configured');
    });

    const res = await simulate({ amount: 100 });

    expect(res.status).toBe(500);
    expectGenericServerError(res.body);
    expect(JSON.stringify(res.body)).not.toContain('LOAN_MANAGER_CONTRACT_ID');
  });
});

describe('POST /api/simulation/simulate — authorization', () => {
  it('requires a bearer token', async () => {
    const res = await request(app).post('/api/simulation/simulate').send({ amount: 100 });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a token signed with a different secret', async () => {
    const res = await request(app)
      .post('/api/simulation/simulate')
      .set('Authorization', 'Bearer not.a.valid-token')
      .send({ amount: 100 });

    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('checks authentication before validating the body', async () => {
    const res = await request(app).post('/api/simulation/simulate').send({ amount: -1 });

    expect(res.status).toBe(401);
  });
});

describe('GET /api/simulation/history/:userId', () => {
  const history = (userId: string, publicKey: string = userId) =>
    request(app).get(`/api/simulation/history/${userId}`).set(bearer(publicKey));

  it('returns the caller history and caches it', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ score: 640 }] }).mockResolvedValueOnce({
      rows: [
        {
          event_type: 'LoanRepaid',
          amount: '25000000',
          ledger_closed_at: '2024-05-10T00:00:00.000Z',
        },
      ],
    });

    const res = await history(USER);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      score: 640,
      streak: 1,
      history: [{ month: 'May', amount: 2.5, status: 'Completed' }],
    });
    expect(cacheStore.has(`remittance:history:${USER}`)).toBe(true);
  });

  it("rejects a request for another wallet's history without reading it", async () => {
    const res = await history(OTHER, USER);

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockCache.get).not.toHaveBeenCalledWith(`remittance:history:${OTHER}`);
  });

  it('requires a bearer token', async () => {
    const res = await request(app).get(`/api/simulation/history/${USER}`);

    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns the generic 500 contract on a timeout and does not cache the failure', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ score: 640 }] })
      .mockRejectedValueOnce(statementTimeout());

    const res = await history(USER);

    expect(res.status).toBe(500);
    expectGenericServerError(res.body);
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it('rejects a fractional stroop amount instead of truncating it, and caches nothing', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ score: 640 }] }).mockResolvedValueOnce({
      rows: [
        {
          event_type: 'LoanRepaid',
          amount: '150.5',
          ledger_closed_at: '2024-05-10T00:00:00.000Z',
        },
      ],
    });

    const res = await history(USER);

    expect(res.status).toBe(500);
    expectGenericServerError(res.body);
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it('serves a cached history without touching the database', async () => {
    const cached = { success: true, userId: USER, data: { score: 700, streak: 3, history: [] } };
    cacheStore.set(`remittance:history:${USER}`, cached);

    const res = await history(USER);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(cached);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
