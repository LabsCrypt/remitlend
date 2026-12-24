/**
 * Replay protection coverage for signed transaction submission (#2050).
 *
 * Submission lives on the loan and pool submit routes (transactionController
 * only lists past submissions). The routes run end to end: JWT → scope → body
 * schema → ownership → idempotency → controller → real envelope validation →
 * real sorobanService.submitSignedTx → real Stellar+DB transaction. Only the
 * Soroban RPC server, the database driver and the cache are faked.
 */
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Account, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

const JWT_SECRET = 'test-jwt-secret-submit-replay';
process.env.JWT_SECRET = JWT_SECRET;
process.env.STELLAR_NETWORK = 'testnet';
process.env.STELLAR_NETWORK_PASSPHRASE = Networks.TESTNET;

const OWNER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const INTRUDER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>;
const mockQuery = jest.fn<Query>();
const mockClientQuery = jest.fn<Query>();
const mockGetClient = async () => ({ query: mockClientQuery, release: () => {} });

jest.unstable_mockModule('../db/connection.js', () => ({
  withAdvisoryLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
  query: mockQuery,
  getClient: mockGetClient,
  withTransaction: jest.fn(),
  default: { query: mockQuery, getClient: mockGetClient },
}));

const cacheStore = new Map<string, unknown>();
jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
    get: async (key: string) => cacheStore.get(key) ?? null,
    set: async (key: string, value: unknown) => {
      cacheStore.set(key, value);
    },
    setNotExists: async (key: string, value: unknown) => {
      if (cacheStore.has(key)) return false;
      cacheStore.set(key, value);
      return true;
    },
    delete: async (key: string) => {
      cacheStore.delete(key);
    },
  },
}));

const { sorobanService } = await import('../services/sorobanService.js');
const { default: loanRoutes } = await import('../routes/loanRoutes.js');
const { default: poolRoutes } = await import('../routes/poolRoutes.js');
const { errorHandler } = await import('../middleware/errorHandler.js');

const app = express();
app.use(express.json());
app.use('/api/loans', loanRoutes);
app.use('/api/pool', poolRoutes);
app.use(errorHandler);

type SendResult = { hash: string; status: string };
type PollResult = { status: string; resultXdr?: { toXDR: () => string } };
const mockSend = jest.fn<(tx: unknown) => Promise<SendResult>>();
const mockPoll = jest.fn<(hash: string) => Promise<PollResult>>();

const signedXdr = (signer = OWNER, { sequence = '100', sign = true } = {}) => {
  const tx = new TransactionBuilder(new Account(signer.publicKey(), sequence), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: '1' }))
    .setTimeout(0)
    .build();
  if (sign) tx.sign(signer);
  return tx.toXDR();
};

const bearer = (signer: Keypair, scopes: string[]) =>
  `Bearer ${jwt.sign({ publicKey: signer.publicKey(), role: 'unused', scopes }, JWT_SECRET, {
    expiresIn: '1h',
    algorithm: 'HS256',
  })}`;

/** The `transaction_submissions` upserts, as `[hash, status, wallet, ...]`. */
const recorded = () =>
  mockClientQuery.mock.calls
    .filter(([sql]) => sql.includes('INSERT INTO transaction_submissions'))
    .map(([, params]) => params);

/** The idempotency middleware stores its response after `finish`. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  cacheStore.clear();
  // requireLoanOwner: the loan belongs to OWNER.
  mockQuery.mockResolvedValue({ rows: [{ address: OWNER.publicKey() }], rowCount: 1 });
  mockClientQuery.mockResolvedValue({ rows: [], rowCount: 1 });
  mockSend.mockResolvedValue({ hash: 'hash-1', status: 'PENDING' });
  mockPoll.mockResolvedValue({ status: 'SUCCESS', resultXdr: { toXDR: () => 'result-xdr' } });
  jest
    .spyOn(sorobanService as unknown as { getRpcServer: () => unknown }, 'getRpcServer')
    .mockReturnValue({ sendTransaction: mockSend, pollTransaction: mockPoll });
});

// Only admin:all grants write:pool today.
describe.each([
  { path: '/api/loans/submit', scopes: ['write:loans'], type: [] },
  { path: '/api/loans/7/submit', scopes: ['write:loans'], type: [] },
  { path: '/api/pool/submit', scopes: ['admin:all'], type: ['pool'] },
])('POST $path replay protection', ({ path, scopes, type }) => {
  // The role comes from the wallet lists and caps token scopes; pool submit needs an admin.
  beforeEach(() => {
    process.env.ADMIN_WALLETS = type.length ? `${OWNER.publicKey()},${INTRUDER.publicKey()}` : '';
  });

  const submit = (body: object, { signer = OWNER, key = '' } = {}) => {
    const req = request(app).post(path).set('Authorization', bearer(signer, scopes));
    if (key) req.set('Idempotency-Key', key);
    return req.send(body);
  };
  const row = (hash: string, status: string) => [hash, status, OWNER.publicKey(), ...type];

  it('submits once and records the final result', async () => {
    const res = await submit({ signedTxXdr: signedXdr() });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      txHash: 'hash-1',
      status: 'SUCCESS',
      resultXdr: 'result-xdr',
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(recorded()).toEqual([row('hash-1', 'SUCCESS')]);
  });

  describe('duplicate hashes', () => {
    it('replays the first response for the same Idempotency-Key without resubmitting', async () => {
      const body = { signedTxXdr: signedXdr() };
      const first = await submit(body, { key: 'k1' });
      await flush();
      const retry = await submit(body, { key: 'k1' });

      expect(retry.status).toBe(200);
      expect(retry.body).toEqual(first.body);
      expect(retry.headers['x-idempotent-replayed']).toBe('true');
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(recorded()).toHaveLength(1);
    });

    it('rejects a key reused for a different envelope with 409', async () => {
      await submit({ signedTxXdr: signedXdr() }, { key: 'k1' });
      await flush();
      const res = await submit(
        { signedTxXdr: signedXdr(OWNER, { sequence: '101' }) },
        { key: 'k1' },
      );

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error:
          'This Idempotency-Key was already used for a different request (method, path, or body).',
      });
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('rejects a copy sent while the first is in flight with 409', async () => {
      let release!: (result: SendResult) => void;
      let started!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        started = resolve;
      });
      mockSend.mockImplementationOnce(() => {
        started();
        return new Promise<SendResult>((resolve) => {
          release = resolve;
        });
      });
      const body = { signedTxXdr: signedXdr() };

      const first = submit(body, { key: 'k1' }).then((res) => res);
      await inFlight;
      const copy = await submit(body, { key: 'k1' });
      release({ hash: 'hash-1', status: 'PENDING' });

      expect(copy.status).toBe(409);
      expect(copy.body).toEqual({
        error: 'A request with this Idempotency-Key is already in progress.',
      });
      expect((await first).status).toBe(200);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('upserts on tx_hash when the network reports DUPLICATE', async () => {
      mockSend.mockResolvedValue({ hash: 'hash-1', status: 'DUPLICATE' });
      const body = { signedTxXdr: signedXdr() };

      const first = await submit(body);
      const again = await submit(body);

      expect(again.status).toBe(200);
      expect(again.body).toEqual(first.body);
      expect(recorded()).toEqual([row('hash-1', 'SUCCESS'), row('hash-1', 'SUCCESS')]);
      const [sql] = mockClientQuery.mock.calls.find(([text]) => text.includes('INSERT'))!;
      expect(sql).toContain('ON CONFLICT (tx_hash) DO UPDATE');
    });
  });

  describe('stale sequence numbers and upstream rejection', () => {
    // Sequence numbers are checked by the network, not the API: a rejection is
    // a 200 whose `status` carries the outcome.
    it.each([
      ['a stale sequence number (txBadSeq)', 'ERROR'],
      ['a congested network', 'TRY_AGAIN_LATER'],
    ])('returns and records %s as %s without polling', async (_case, status) => {
      mockSend.mockResolvedValue({ hash: 'hash-stale', status });

      const res = await submit({ signedTxXdr: signedXdr(OWNER, { sequence: '1' }) });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, txHash: 'hash-stale', status });
      expect(mockPoll).not.toHaveBeenCalled();
      expect(recorded()).toEqual([row('hash-stale', status)]);
    });

    it.each(['FAILED', 'NOT_FOUND'])(
      'reports a %s poll result with no resultXdr',
      async (status) => {
        mockPoll.mockResolvedValue({ status });

        const res = await submit({ signedTxXdr: signedXdr() });

        expect(res.body).toEqual({ success: true, txHash: 'hash-1', status });
        expect(recorded()).toEqual([row('hash-1', status)]);
      },
    );

    it.each([
      ['the RPC call throws', () => mockSend.mockRejectedValueOnce(new Error('ECONNRESET'))],
      [
        'the RPC returns no hash',
        () => mockSend.mockResolvedValueOnce({ hash: '', status: 'PENDING' }),
      ],
    ])('returns 500, records nothing and allows a retry when %s', async (_case, fail) => {
      fail();
      const body = { signedTxXdr: signedXdr() };

      const failed = await submit(body, { key: 'k1' });
      expect(failed.status).toBe(500);
      expect(failed.body.error.code).toBe('INTERNAL_ERROR');
      expect(recorded()).toEqual([]);

      await flush();
      const retry = await submit(body, { key: 'k1' });
      expect(retry.status).toBe(200);
      expect(retry.headers['x-idempotent-replayed']).toBe('false');
      expect(mockSend).toHaveBeenCalledTimes(2);
    });
  });

  describe('rejected before reaching the network', () => {
    afterEach(() => {
      expect(mockSend).not.toHaveBeenCalled();
      expect(recorded()).toEqual([]);
    });

    it.each([
      ['a missing envelope', {}],
      ['an empty envelope', { signedTxXdr: '' }],
      ['an unparseable envelope', { signedTxXdr: 'not-xdr' }],
      ['an unsigned envelope', { signedTxXdr: signedXdr(OWNER, { sign: false }) }],
      ["another wallet's envelope", { signedTxXdr: signedXdr(INTRUDER) }],
    ])('returns 400 for %s', async (_case, body) => {
      const res = await submit(body);

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('returns 401 without a token', async () => {
      const res = await request(app).post(path).send({ signedTxXdr: signedXdr() });

      expect(res.status).toBe(401);
    });

    it('returns 403 without the write scope', async () => {
      const res = await request(app)
        .post(path)
        .set('Authorization', bearer(OWNER, ['read:loans']))
        .send({ signedTxXdr: signedXdr() });

      expect(res.status).toBe(403);
    });
  });

  it("never replays one wallet's cached response to another wallet", async () => {
    await submit({ signedTxXdr: signedXdr() }, { key: 'shared' });
    await flush();
    mockQuery.mockResolvedValue({ rows: [{ address: INTRUDER.publicKey() }], rowCount: 1 });
    mockSend.mockResolvedValue({ hash: 'hash-2', status: 'PENDING' });

    const res = await submit(
      { signedTxXdr: signedXdr(INTRUDER) },
      { signer: INTRUDER, key: 'shared' },
    );

    expect(res.body.txHash).toBe('hash-2');
    expect(res.headers['x-idempotent-replayed']).toBe('false');
  });
});

it("returns 403 when submitting against another borrower's loan", async () => {
  process.env.ADMIN_WALLETS = '';
  const res = await request(app)
    .post('/api/loans/7/submit')
    .set('Authorization', bearer(INTRUDER, ['write:loans']))
    .send({ signedTxXdr: signedXdr(INTRUDER) });

  expect(res.status).toBe(403);
  expect(mockSend).not.toHaveBeenCalled();
});
