/**
 * Conflict coverage for the pool deposit / withdrawal routes (#2054).
 *
 * The routes run end to end (pause guard → JWT → role/scope → body schema →
 * idempotency → controller → errorHandler) with the Soroban service mocked, so
 * each test asserts the status code and body a client receives when:
 *
 * - the same withdrawal or submission is sent twice concurrently;
 * - the pool is paused (every write path, plus reads and recovery);
 * - the depositor does not hold enough shares, which the LendingPool contract
 *   reports while the transaction is simulated or submitted;
 * - the amount or slippage bound is at or past its boundary;
 * - the caller is not allowed to act for the depositor.
 *
 * Write routes require the `write:pool` scope, which only `admin:all` grants
 * today, so the acting wallet here is an admin, as in
 * poolRoutes.authorization.test.ts.
 */
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

const ADMIN_KEY = 'GCWEPACYJLN7S3ZUXSVMXZBFKYXSHRGZ6O326HDDPDKBKZPXD45XNHC3';
const LENDER_KEY = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const OTHER_KEY = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const TOKEN = OTHER_KEY;
const JWT_SECRET = 'test-jwt-secret-pool-conflicts';

process.env.JWT_SECRET = JWT_SECRET;
process.env.LENDER_WALLETS = LENDER_KEY;
process.env.ADMIN_WALLETS = ADMIN_KEY;

type BuiltTx = { unsignedTxXdr: string; networkPassphrase: string };
type BuildFn = (wallet: string, token: string, amount: number, min: number) => Promise<BuiltTx>;

const mockQuery = jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>>();
const mockBuildDepositTx = jest.fn<BuildFn>();
const mockBuildWithdrawTx = jest.fn<BuildFn>();
const mockBuildEmergencyWithdrawTx = jest.fn<BuildFn>();
const mockSubmitSignedTx = jest.fn<(xdr: string) => Promise<{ txHash: string; status: string }>>();
const mockClientQuery = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockWithStellarAndDbTransaction = jest.fn(
  async (
    stellarOperation: () => Promise<unknown>,
    dbOperation: (result: unknown, client: { query: typeof mockClientQuery }) => Promise<unknown>,
  ) => {
    const stellarResult = await stellarOperation();
    const dbResult = await dbOperation(stellarResult, { query: mockClientQuery });
    return { stellarResult, dbResult };
  },
);

jest.unstable_mockModule('../db/connection.js', () => ({
  withAdvisoryLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
  query: mockQuery,
  default: { query: mockQuery },
}));

jest.unstable_mockModule('../db/transaction.js', () => ({
  withStellarAndDbTransaction: mockWithStellarAndDbTransaction,
}));

const cacheStore = new Map<string, unknown>();
const mockCache = {
  get: jest.fn(async (key: string) => cacheStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown) => {
    cacheStore.set(key, value);
  }),
  setNotExists: jest.fn(async (key: string, value: unknown) => {
    if (cacheStore.has(key)) return false;
    cacheStore.set(key, value);
    return true;
  }),
  delete: jest.fn(async (key: string) => {
    cacheStore.delete(key);
  }),
};
jest.unstable_mockModule('../services/cacheService.js', () => ({ cacheService: mockCache }));

jest.unstable_mockModule('../services/sorobanService.js', () => ({
  sorobanService: {
    buildDepositTx: mockBuildDepositTx,
    buildWithdrawTx: mockBuildWithdrawTx,
    buildEmergencyWithdrawTx: mockBuildEmergencyWithdrawTx,
    submitSignedTx: mockSubmitSignedTx,
    getWithdrawalCooldownLedgers: jest.fn(async () => 0),
  },
}));

const mockParseAndValidateSignedEnvelope = jest.fn();
jest.unstable_mockModule('../utils/stellarEnvelope.js', () => ({
  parseAndValidateSignedEnvelope: mockParseAndValidateSignedEnvelope,
}));

const { default: poolRoutes } = await import('../routes/poolRoutes.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const { pauseGuard, setPauseState } = await import('../middleware/pauseGuard.js');

const app = express();
app.use(express.json());
app.use(pauseGuard);
app.use('/api/pool', poolRoutes);
app.use(errorHandler);

const tokenFor = (publicKey: string, scopes: string[]): string =>
  jwt.sign({ publicKey, role: 'unused', scopes }, JWT_SECRET, {
    expiresIn: '1h',
    algorithm: 'HS256',
  });

const ADMIN_AUTH = `Bearer ${tokenFor(ADMIN_KEY, ['admin:all'])}`;
const LENDER_AUTH = `Bearer ${tokenFor(LENDER_KEY, ['read:pool'])}`;
const BORROWER_AUTH = `Bearer ${tokenFor(OTHER_KEY, ['read:loans'])}`;

const post = (path: string, body: Record<string, unknown>, auth = ADMIN_AUTH) =>
  request(app).post(`/api/pool${path}`).set('Authorization', auth).send(body);

const withdrawBody = (amount: unknown = 100, extra: Record<string, unknown> = {}) => ({
  depositorPublicKey: ADMIN_KEY,
  token: TOKEN,
  amount,
  ...extra,
});

/** A Soroban simulation failure carrying a LendingPool `PoolError`. */
const contractError = (code: number) =>
  new Error(`HostError: Error(Contract, #${code})\nEvent log (newest first): ...`);
const INSUFFICIENT_BALANCE = 6;
const CONTRACT_PAUSED = 3;

const GENERIC_500 = {
  success: false,
  message: 'Internal server error',
  error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
};

const PAUSED_MESSAGE =
  'Contract operations are temporarily paused. Reason: security incident. Affected contracts: LENDING_POOL';

/** A promise the test resolves by hand, to hold a request in flight. */
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 100 && !condition(); i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(condition()).toBe(true);
};

const poolStatsInvalidations = () =>
  mockCache.delete.mock.calls.filter(([key]) => !String(key).startsWith('idemp:'));

beforeEach(async () => {
  jest.clearAllMocks();
  cacheStore.clear();
  mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
  mockClientQuery.mockResolvedValue({ rows: [], rowCount: 1 });
  const built = { unsignedTxXdr: 'unsigned-xdr', networkPassphrase: 'test-network' };
  mockBuildDepositTx.mockResolvedValue(built);
  mockBuildWithdrawTx.mockResolvedValue(built);
  mockBuildEmergencyWithdrawTx.mockResolvedValue(built);
  mockSubmitSignedTx.mockResolvedValue({ txHash: 'pool-tx-hash', status: 'SUCCESS' });
  mockParseAndValidateSignedEnvelope.mockReturnValue({ source: ADMIN_KEY, signatureCount: 1 });
  await setPauseState(false, []);
});

describe('concurrent withdrawals', () => {
  it('builds a duplicated in-flight withdrawal once and rejects the copy with 409', async () => {
    const gate = deferred<BuiltTx>();
    mockBuildWithdrawTx.mockImplementationOnce(() => gate.promise);

    const first = post('/build-withdraw', withdrawBody()).set('Idempotency-Key', 'wd-1').then();
    await waitFor(() => mockBuildWithdrawTx.mock.calls.length === 1);

    const second = await post('/build-withdraw', withdrawBody()).set('Idempotency-Key', 'wd-1');

    gate.resolve({ unsignedTxXdr: 'first-xdr', networkPassphrase: 'test-network' });
    const firstRes = await first;

    expect(second.status).toBe(409);
    expect(second.body).toEqual({
      error: 'A request with this Idempotency-Key is already in progress.',
    });
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.unsignedTxXdr).toBe('first-xdr');
    expect(mockBuildWithdrawTx).toHaveBeenCalledTimes(1);
  });

  it('replays the built withdrawal to a retry once the first request finishes', async () => {
    const first = await post('/build-withdraw', withdrawBody()).set('Idempotency-Key', 'wd-2');
    await new Promise((r) => setImmediate(r));
    const retry = await post('/build-withdraw', withdrawBody()).set('Idempotency-Key', 'wd-2');

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(retry.headers['x-idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body);
    expect(mockBuildWithdrawTx).toHaveBeenCalledTimes(1);
  });

  it('rejects reusing a withdrawal key for a different share amount', async () => {
    await post('/build-withdraw', withdrawBody(100)).set('Idempotency-Key', 'wd-3');
    await new Promise((r) => setImmediate(r));
    const res = await post('/build-withdraw', withdrawBody(5_000)).set('Idempotency-Key', 'wd-3');

    expect(res.status).toBe(409);
    expect(mockBuildWithdrawTx).toHaveBeenCalledTimes(1);
  });

  it('submits a duplicated in-flight signed withdrawal to the network once', async () => {
    const gate = deferred<{ txHash: string; status: string }>();
    mockSubmitSignedTx.mockImplementationOnce(() => gate.promise);
    const body = { signedTxXdr: 'c2lnbmVkLXdpdGhkcmF3' };

    const first = post('/submit', body).set('Idempotency-Key', 'submit-1').then();
    await waitFor(() => mockSubmitSignedTx.mock.calls.length === 1);
    const second = await post('/submit', body).set('Idempotency-Key', 'submit-1');

    gate.resolve({ txHash: 'only-once', status: 'SUCCESS' });
    const firstRes = await first;

    expect(second.status).toBe(409);
    expect(firstRes.status).toBe(200);
    expect(firstRes.body).toEqual({ success: true, txHash: 'only-once', status: 'SUCCESS' });
    expect(mockSubmitSignedTx).toHaveBeenCalledTimes(1);
    expect(mockClientQuery).toHaveBeenCalledTimes(1);
  });

  it('lets the network reject the second of two withdrawals that together exceed the shares', async () => {
    // Building is a read-only simulation, so two withdrawals with different
    // keys can both be built against the same balance; the contract settles
    // the race when they are submitted, and the loser surfaces as an error
    // without a recorded submission.
    mockSubmitSignedTx
      .mockResolvedValueOnce({ txHash: 'first-wins', status: 'SUCCESS' })
      .mockRejectedValueOnce(contractError(INSUFFICIENT_BALANCE));

    const [a, b] = await Promise.all([
      post('/build-withdraw', withdrawBody(600)).set('Idempotency-Key', 'race-a'),
      post('/build-withdraw', withdrawBody(600)).set('Idempotency-Key', 'race-b'),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);

    const winner = await post('/submit', { signedTxXdr: 'cmFjZS1h' });
    const loser = await post('/submit', { signedTxXdr: 'cmFjZS1i' });

    expect(winner.status).toBe(200);
    expect(loser.status).toBe(500);
    expect(loser.body).toEqual(GENERIC_500);
    expect(mockClientQuery).toHaveBeenCalledTimes(1);
    expect(mockClientQuery.mock.calls[0]?.[1]).toEqual([
      'first-wins',
      'SUCCESS',
      ADMIN_KEY,
      'pool',
    ]);
  });
});

describe('paused pool', () => {
  beforeEach(async () => {
    await setPauseState(true, ['LENDING_POOL'], 'security incident');
  });

  it.each([
    { path: '/build-deposit', body: { ...withdrawBody(), minSharesOut: 0 } },
    { path: '/build-withdraw', body: withdrawBody() },
    {
      path: '/build-emergency-withdraw',
      body: { depositorPublicKey: ADMIN_KEY, token: TOKEN, shares: 100 },
    },
    { path: '/submit', body: { signedTxXdr: 'c2lnbmVk' } },
  ])('rejects POST $path with 503 before any contract call', async ({ path, body }) => {
    const res = await post(path, body);

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      success: false,
      message: PAUSED_MESSAGE,
      error: { code: 'SERVICE_UNAVAILABLE', message: PAUSED_MESSAGE },
    });
    expect(mockBuildDepositTx).not.toHaveBeenCalled();
    expect(mockBuildWithdrawTx).not.toHaveBeenCalled();
    expect(mockBuildEmergencyWithdrawTx).not.toHaveBeenCalled();
    expect(mockSubmitSignedTx).not.toHaveBeenCalled();
  });

  it('rejects a paused write before authentication, so no token is needed to learn the state', async () => {
    const res = await request(app).post('/api/pool/build-withdraw').send(withdrawBody());

    expect(res.status).toBe(503);
  });

  it('does not reserve or cache the Idempotency-Key of a rejected paused write', async () => {
    await post('/build-withdraw', withdrawBody()).set('Idempotency-Key', 'paused-key');

    expect(mockCache.setNotExists).not.toHaveBeenCalled();
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it('keeps depositor reads available while paused', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ deposit_amount: '100', pool_total: '400' }],
      rowCount: 1,
    });

    const res = await request(app)
      .get(`/api/pool/depositor/${LENDER_KEY}`)
      .set('Authorization', LENDER_AUTH);

    expect(res.status).toBe(200);
    expect(res.body.data.address).toBe(LENDER_KEY);
  });

  it('accepts the same withdrawal again once the pool is unpaused', async () => {
    const paused = await post('/build-withdraw', withdrawBody()).set('Idempotency-Key', 'resume');
    await setPauseState(false, []);
    const resumed = await post('/build-withdraw', withdrawBody()).set('Idempotency-Key', 'resume');

    expect(paused.status).toBe(503);
    expect(resumed.status).toBe(200);
    expect(resumed.headers['x-idempotent-replayed']).toBe('false');
    expect(mockBuildWithdrawTx).toHaveBeenCalledTimes(1);
  });

  it('returns the generic 500 when the contract itself reports a pause the API has not seen yet', async () => {
    await setPauseState(false, []);
    mockBuildWithdrawTx.mockRejectedValueOnce(contractError(CONTRACT_PAUSED));

    const res = await post('/build-withdraw', withdrawBody());

    expect(res.status).toBe(500);
    expect(res.body).toEqual(GENERIC_500);
    expect(JSON.stringify(res.body)).not.toContain('HostError');
  });
});

describe('insufficient shares', () => {
  it('returns the generic 500 contract when the withdrawal simulation fails', async () => {
    mockBuildWithdrawTx.mockRejectedValueOnce(contractError(INSUFFICIENT_BALANCE));

    const res = await post('/build-withdraw', withdrawBody(1_000_000));

    expect(res.status).toBe(500);
    expect(res.body).toEqual(GENERIC_500);
    expect(JSON.stringify(res.body)).not.toContain('Error(Contract');
  });

  it('does not invalidate pool stats when the withdrawal could not be built', async () => {
    mockBuildWithdrawTx.mockRejectedValueOnce(contractError(INSUFFICIENT_BALANCE));

    await post('/build-withdraw', withdrawBody(1_000_000));

    expect(poolStatsInvalidations()).toEqual([]);
  });

  it('invalidates pool stats once a withdrawal is built', async () => {
    await post('/build-withdraw', withdrawBody());

    expect(poolStatsInvalidations()).toHaveLength(1);
  });

  it('does not cache a failed build, so the depositor can retry with the same key', async () => {
    mockBuildWithdrawTx.mockRejectedValueOnce(contractError(INSUFFICIENT_BALANCE));

    const failed = await post('/build-withdraw', withdrawBody(50)).set('Idempotency-Key', 'retry');
    await new Promise((r) => setImmediate(r));
    const retried = await post('/build-withdraw', withdrawBody(50)).set('Idempotency-Key', 'retry');

    expect(failed.status).toBe(500);
    expect(retried.status).toBe(200);
    expect(mockBuildWithdrawTx).toHaveBeenCalledTimes(2);
  });

  it('returns the generic 500 contract when an emergency withdrawal exceeds the shares', async () => {
    mockBuildEmergencyWithdrawTx.mockRejectedValueOnce(contractError(INSUFFICIENT_BALANCE));

    const res = await post('/build-emergency-withdraw', {
      depositorPublicKey: ADMIN_KEY,
      token: TOKEN,
      shares: 1_000_000,
    });

    expect(res.status).toBe(500);
    expect(res.body).toEqual(GENERIC_500);
  });

  it('records no submission when the network rejects the signed withdrawal', async () => {
    mockSubmitSignedTx.mockRejectedValueOnce(contractError(INSUFFICIENT_BALANCE));

    const res = await post('/submit', { signedTxXdr: 'c2lnbmVk' });

    expect(res.status).toBe(500);
    expect(res.body).toEqual(GENERIC_500);
    expect(mockClientQuery).not.toHaveBeenCalled();
  });
});

describe('withdrawal amount boundaries', () => {
  it('passes the smallest positive share amount and default slippage bound to the contract', async () => {
    const res = await post('/build-withdraw', withdrawBody(1));

    expect(res.status).toBe(200);
    expect(mockBuildWithdrawTx).toHaveBeenCalledWith(ADMIN_KEY, TOKEN, 1, 0);
  });

  it('passes an explicit minAssetsOut of zero through unchanged', async () => {
    const res = await post('/build-withdraw', withdrawBody(10, { minAssetsOut: 0 }));

    expect(res.status).toBe(200);
    expect(mockBuildWithdrawTx).toHaveBeenCalledWith(ADMIN_KEY, TOKEN, 10, 0);
  });

  it('passes a fractional minAssetsOut through to the withdraw builder', async () => {
    const res = await post('/build-withdraw', withdrawBody(100, { minAssetsOut: 99.5 }));

    expect(res.status).toBe(200);
    expect(mockBuildWithdrawTx).toHaveBeenCalledWith(ADMIN_KEY, TOKEN, 100, 99.5);
  });

  it('passes a fractional minAssetsOut through to the emergency withdraw builder', async () => {
    const res = await post('/build-emergency-withdraw', {
      depositorPublicKey: ADMIN_KEY,
      token: TOKEN,
      shares: 100,
      minAssetsOut: 99.5,
    });

    expect(res.status).toBe(200);
    expect(mockBuildEmergencyWithdrawTx).toHaveBeenCalledWith(ADMIN_KEY, TOKEN, 100, 99.5);
  });

  it.each([
    { label: 'zero shares', body: withdrawBody(0), field: 'amount' },
    { label: 'negative shares', body: withdrawBody(-5), field: 'amount' },
    { label: 'shares as a string', body: withdrawBody('100'), field: 'amount' },
    {
      label: 'a negative minAssetsOut',
      body: withdrawBody(10, { minAssetsOut: -1 }),
      field: 'minAssetsOut',
    },
    {
      label: 'an invalid token address',
      body: { ...withdrawBody(), token: 'not-a-stellar-address' },
      field: 'token',
    },
  ])('rejects $label with 400 before building', async ({ body, field }) => {
    const res = await post('/build-withdraw', body);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(JSON.stringify(res.body)).toContain(field);
    expect(mockBuildWithdrawTx).not.toHaveBeenCalled();
  });

  it('rejects an emergency withdrawal of zero shares', async () => {
    const res = await post('/build-emergency-withdraw', {
      depositorPublicKey: ADMIN_KEY,
      token: TOKEN,
      shares: 0,
    });

    expect(res.status).toBe(400);
    expect(mockBuildEmergencyWithdrawTx).not.toHaveBeenCalled();
  });
});

describe('withdrawal authorization', () => {
  it('requires a bearer token', async () => {
    const res = await request(app).post('/api/pool/build-withdraw').send(withdrawBody());

    expect(res.status).toBe(401);
    expect(mockBuildWithdrawTx).not.toHaveBeenCalled();
  });

  it('rejects a wallet without the lender or admin role', async () => {
    const res = await post(
      '/build-withdraw',
      { ...withdrawBody(), depositorPublicKey: OTHER_KEY },
      BORROWER_AUTH,
    );

    expect(res.status).toBe(403);
    expect(mockBuildWithdrawTx).not.toHaveBeenCalled();
  });

  it('rejects withdrawing shares that belong to another wallet', async () => {
    const res = await post('/build-withdraw', {
      ...withdrawBody(),
      depositorPublicKey: LENDER_KEY,
    });

    expect(res.status).toBe(403);
    expect(res.body.message).toBe('depositorPublicKey must match your authenticated wallet');
    expect(mockBuildWithdrawTx).not.toHaveBeenCalled();
  });

  it('rejects an emergency withdrawal for another wallet', async () => {
    const res = await post('/build-emergency-withdraw', {
      depositorPublicKey: LENDER_KEY,
      token: TOKEN,
      shares: 10,
    });

    expect(res.status).toBe(403);
    expect(mockBuildEmergencyWithdrawTx).not.toHaveBeenCalled();
  });

  it('rejects a signed withdrawal whose source is not the caller', async () => {
    const { AppError } = await import('../errors/AppError.js');
    mockParseAndValidateSignedEnvelope.mockImplementationOnce(() => {
      throw AppError.validation('Transaction source does not match the authenticated wallet');
    });

    const res = await post('/submit', { signedTxXdr: 'c2lnbmVk' });

    expect(res.status).toBe(400);
    expect(mockSubmitSignedTx).not.toHaveBeenCalled();
  });
});
