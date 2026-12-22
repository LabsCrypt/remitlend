/**
 * Recipient privacy boundaries for the remittance endpoints (#2053).
 *
 * Two authenticated senders share one in-memory `remittances` table. Every
 * test asserts that one sender can never read, search, count, submit or
 * replay another sender's remittance, and that a denied request carries no
 * recipient address, amount, memo or transaction hash in its body.
 *
 * The list query is served by a small SQL stand-in that honours the
 * `sender_id = $1` predicate the controller binds, so the isolation checked
 * here is the result a client actually receives, not only the SQL text.
 */
import express, { type Express } from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { Keypair } from '@stellar/stellar-sdk';

process.env.JWT_SECRET = 'test-jwt-secret-min-32-chars-long!!';

const ALICE = Keypair.random().publicKey();
const BOB = Keypair.random().publicKey();
const ALICE_RECIPIENT = Keypair.random().publicKey();
const BOB_RECIPIENT = Keypair.random().publicKey();

type RemittanceRow = {
  id: string;
  seq: number;
  sender_id: string;
  recipient_address: string;
  amount: string;
  from_currency: string;
  to_currency: string;
  memo: string | null;
  status: string;
  tx_hash: string | null;
  created_at: string;
};

const ALICE_ROWS: RemittanceRow[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    seq: 1,
    sender_id: ALICE,
    recipient_address: ALICE_RECIPIENT,
    amount: '250',
    from_currency: 'USDC',
    to_currency: 'USDC',
    memo: 'rent for mum',
    status: 'completed',
    tx_hash: 'alice-tx-hash',
    created_at: '2024-06-01T10:00:00.000Z',
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    seq: 3,
    sender_id: ALICE,
    recipient_address: ALICE_RECIPIENT,
    amount: '75',
    from_currency: 'USDC',
    to_currency: 'USDC',
    memo: 'school fees',
    status: 'pending',
    tx_hash: null,
    created_at: '2024-06-03T10:00:00.000Z',
  },
];

const BOB_ROWS: RemittanceRow[] = [
  {
    id: '33333333-3333-4333-8333-333333333333',
    seq: 2,
    sender_id: BOB,
    recipient_address: BOB_RECIPIENT,
    amount: '900',
    from_currency: 'EURC',
    to_currency: 'EURC',
    memo: 'bob private memo',
    status: 'pending',
    tx_hash: null,
    created_at: '2024-06-02T10:00:00.000Z',
  },
];

const TABLE = [...ALICE_ROWS, ...BOB_ROWS];

/** Service-layer (camelCase) view of a row, as remittanceService returns it. */
const toRemittance = (row: RemittanceRow) => ({
  id: row.id,
  senderId: row.sender_id,
  recipientAddress: row.recipient_address,
  amount: row.amount,
  fromCurrency: row.from_currency,
  toCurrency: row.to_currency,
  memo: row.memo,
  status: row.status,
  txHash: row.tx_hash,
  createdAt: row.created_at,
});

type QueryResult = { rows: Record<string, unknown>[]; rowCount?: number };

/**
 * Minimal stand-in for the three list queries. It applies the sender and
 * recipient/memo search predicates the controller binds and ignores the rest,
 * which is enough to observe cross-user leakage.
 */
const fakeRemittancesQuery = async (text: string, params: unknown[] = []): Promise<QueryResult> => {
  if (/MAX\(seq\)/i.test(text)) {
    return { rows: [{ max_seq: Math.max(...TABLE.map((r) => r.seq)) }] };
  }

  const where = text.slice(text.indexOf('WHERE'));
  const sender = params[0];
  let rows = TABLE.filter((r) => /sender_id = \$1/.test(where) && r.sender_id === sender);

  const search = where.match(/recipient_address ILIKE \$(\d+)/);
  if (search) {
    const term = String(params[Number(search[1]) - 1])
      .replace(/%/g, '')
      .toLowerCase();
    rows = rows.filter(
      (r) =>
        r.recipient_address.toLowerCase().includes(term) ||
        (r.memo ?? '').toLowerCase().includes(term),
    );
  }

  if (/COUNT\(\*\)/i.test(text)) {
    return { rows: [{ count: String(rows.length) }] };
  }

  const limit = Number(params[params.length - 1]);
  const sorted = [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at));
  return { rows: sorted.slice(0, limit) };
};

const mockQuery = jest.fn(fakeRemittancesQuery);
jest.unstable_mockModule('../db/connection.js', () => ({
  withAdvisoryLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
  default: { query: mockQuery },
  query: mockQuery,
  getClient: jest.fn(),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
}));

const mockCreateRemittance = jest.fn<(input: Record<string, unknown>) => Promise<unknown>>();
const mockGetRemittance = jest.fn<(id: string) => Promise<ReturnType<typeof toRemittance>>>();
const mockUpdateRemittanceStatus = jest.fn<(...args: unknown[]) => Promise<unknown>>();
jest.unstable_mockModule('../services/remittanceService.js', () => ({
  remittanceService: {
    createRemittance: mockCreateRemittance,
    getRemittance: mockGetRemittance,
    updateRemittanceStatus: mockUpdateRemittanceStatus,
  },
}));

const mockSubmitSignedTx = jest.fn<(xdr: string) => Promise<unknown>>();
jest.unstable_mockModule('../services/sorobanService.js', () => ({
  sorobanService: { submitSignedTx: mockSubmitSignedTx },
}));

const mockCreateNotification = jest.fn<(input: unknown) => Promise<unknown>>();
jest.unstable_mockModule('../services/notificationService.js', () => ({
  notificationService: { createNotification: mockCreateNotification },
}));

const mockParseEnvelope = jest.fn();
jest.unstable_mockModule('../utils/stellarEnvelope.js', () => ({
  parseAndValidateSignedEnvelope: mockParseEnvelope,
}));

const cacheStore = new Map<string, unknown>();
jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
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
  },
}));

const { default: remittanceRoutes } = await import('../routes/remittanceRoutes.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const { AppError } = await import('../errors/AppError.js');

const buildApp = (): Express => {
  const app = express();
  app.use(express.json());
  app.use('/api/remittances', remittanceRoutes);
  app.use(errorHandler);
  return app;
};

const app = buildApp();

const tokenFor = (
  publicKey: string,
  scopes: string[] = ['read:remittances', 'write:remittances'],
): string =>
  jwt.sign({ publicKey, role: 'borrower', scopes }, process.env.JWT_SECRET!, {
    algorithm: 'HS256',
    expiresIn: '1h',
  });

const as = (publicKey: string) => ({ Authorization: `Bearer ${tokenFor(publicKey)}` });

const listAs = (publicKey: string, queryString = '') =>
  request(app).get(`/api/remittances${queryString}`).set(as(publicKey));

/** Fails if the serialized body mentions any of Bob's private values. */
const expectNoBobData = (body: unknown) => {
  const text = JSON.stringify(body);
  const bob = BOB_ROWS[0]!;
  for (const secret of [bob.id, bob.recipient_address, bob.memo!, '900']) {
    expect(text).not.toContain(secret);
  }
};

const flushFinishHandlers = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  jest.clearAllMocks();
  cacheStore.clear();
  mockQuery.mockImplementation(fakeRemittancesQuery);
  mockGetRemittance.mockImplementation(async (id: string) => {
    const row = TABLE.find((r) => r.id === id);
    if (!row) throw AppError.notFound('Remittance not found');
    return toRemittance(row);
  });
  mockParseEnvelope.mockReturnValue({ source: ALICE, signatureCount: 1 });
});

describe('GET /api/remittances — list isolation', () => {
  it("returns only the caller's own remittances", async () => {
    const alice = await listAs(ALICE);
    const bob = await listAs(BOB);

    expect(alice.status).toBe(200);
    expect(alice.body.data.map((r: RemittanceRow) => r.id)).toEqual([
      ALICE_ROWS[1]!.id,
      ALICE_ROWS[0]!.id,
    ]);
    expect(alice.body.data.every((r: RemittanceRow) => r.sender_id === ALICE)).toBe(true);
    expectNoBobData(alice.body);

    expect(bob.status).toBe(200);
    expect(bob.body.data.map((r: RemittanceRow) => r.id)).toEqual([BOB_ROWS[0]!.id]);
    expect(JSON.stringify(bob.body)).not.toContain(ALICE_RECIPIENT);
  });

  it("counts only the caller's own remittances in total_at_snapshot", async () => {
    const res = await listAs(ALICE);

    expect(res.body.page.total_at_snapshot).toBe(ALICE_ROWS.length);
    const countCall = mockQuery.mock.calls.find(([text]) => /COUNT\(\*\)/i.test(text));
    expect(countCall?.[1]?.[0]).toBe(ALICE);
  });

  it("finds nothing when searching for another sender's recipient address", async () => {
    const res = await listAs(ALICE, `?q=${BOB_RECIPIENT}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(res.body.page.total_at_snapshot).toBe(0);
  });

  it("finds nothing when searching for another sender's memo", async () => {
    const res = await listAs(ALICE, '?q=bob%20private');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  it.each(['sender_id', 'senderId', 'senderAddress', 'userId'])(
    'ignores a %s query parameter naming another sender',
    async (param) => {
      const res = await listAs(ALICE, `?${param}=${BOB}`);

      expect(res.status).toBe(200);
      expect(res.body.data.every((r: RemittanceRow) => r.sender_id === ALICE)).toBe(true);
      expectNoBobData(res.body);
      for (const [, params] of mockQuery.mock.calls.filter(([text]) => !/MAX\(seq\)/.test(text))) {
        expect(params?.[0]).toBe(ALICE);
      }
    },
  );

  it('binds the sender from the JWT as a parameter, never into the SQL text', async () => {
    await listAs(ALICE);

    for (const [text] of mockQuery.mock.calls) {
      expect(text).not.toContain(ALICE);
    }
  });

  it('rejects a token without the read:remittances scope', async () => {
    const res = await request(app)
      .get('/api/remittances')
      .set('Authorization', `Bearer ${tokenFor(ALICE, ['read:loans'])}`);

    expect(res.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('requires a bearer token', async () => {
    const res = await request(app).get('/api/remittances');

    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('GET /api/remittances/:id — single-record isolation', () => {
  it('returns the full record, recipient included, to its sender', async () => {
    const res = await request(app).get(`/api/remittances/${BOB_ROWS[0]!.id}`).set(as(BOB));

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      senderId: BOB,
      recipientAddress: BOB_RECIPIENT,
      memo: 'bob private memo',
    });
  });

  it("denies another sender's record without leaking any of its fields", async () => {
    const res = await request(app).get(`/api/remittances/${BOB_ROWS[0]!.id}`).set(as(ALICE));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      success: false,
      message: 'You do not have access to this remittance',
      error: { code: 'FORBIDDEN', message: 'You do not have access to this remittance' },
    });
    expectNoBobData({ ...res.body, id: undefined });
    expect(JSON.stringify(res.body)).not.toContain(BOB_RECIPIENT);
  });

  it('denies a completed record including its transaction hash', async () => {
    const res = await request(app).get(`/api/remittances/${ALICE_ROWS[0]!.id}`).set(as(BOB));

    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('alice-tx-hash');
    expect(JSON.stringify(res.body)).not.toContain(ALICE_RECIPIENT);
  });

  it('rejects a token without the read:remittances scope before the lookup', async () => {
    const res = await request(app)
      .get(`/api/remittances/${ALICE_ROWS[0]!.id}`)
      .set('Authorization', `Bearer ${tokenFor(ALICE, ['write:remittances'])}`);

    expect(res.status).toBe(403);
    expect(mockGetRemittance).not.toHaveBeenCalled();
  });
});

describe('POST /api/remittances/:id/submit — ownership', () => {
  it("rejects submitting another sender's remittance and leaves it untouched", async () => {
    const res = await request(app)
      .post(`/api/remittances/${BOB_ROWS[0]!.id}/submit`)
      .set(as(ALICE))
      .send({ signedXdr: 'c2lnbmVk' });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expectNoBobData({ ...res.body, id: undefined });
    expect(mockParseEnvelope).not.toHaveBeenCalled();
    expect(mockUpdateRemittanceStatus).not.toHaveBeenCalled();
    expect(mockSubmitSignedTx).not.toHaveBeenCalled();
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it("does not notify the caller about another sender's remittance", async () => {
    await request(app)
      .post(`/api/remittances/${BOB_ROWS[0]!.id}/submit`)
      .set(as(ALICE))
      .send({ signedXdr: 'c2lnbmVk' });

    expect(mockCreateNotification).not.toHaveBeenCalled();
  });
});

describe('Idempotency-Key replays are private to their sender', () => {
  const body = {
    recipientAddress: ALICE_RECIPIENT,
    amount: 120,
    fromCurrency: 'USDC',
    toCurrency: 'USDC',
    memo: 'shared key test',
  };

  it("never replays one sender's cached remittance to another sender using the same key", async () => {
    mockCreateRemittance.mockImplementation(async (input) => ({
      id: input.senderAddress === ALICE ? 'alice-new-remittance' : 'bob-new-remittance',
      senderId: input.senderAddress,
      recipientAddress: input.recipientAddress,
      amount: String(input.amount),
      status: 'pending',
    }));

    const first = await request(app)
      .post('/api/remittances')
      .set(as(ALICE))
      .set('Idempotency-Key', 'shared-key-1')
      .send(body);
    await flushFinishHandlers();

    const second = await request(app)
      .post('/api/remittances')
      .set(as(BOB))
      .set('Idempotency-Key', 'shared-key-1')
      .send(body);

    expect(first.status).toBe(201);
    expect(first.body.data.id).toBe('alice-new-remittance');

    expect(second.status).toBe(201);
    expect(second.headers['x-idempotent-replayed']).toBe('false');
    expect(second.body.data).toMatchObject({ id: 'bob-new-remittance', senderId: BOB });
    expect(JSON.stringify(second.body)).not.toContain('alice-new-remittance');
    expect(mockCreateRemittance).toHaveBeenCalledTimes(2);
    expect(mockCreateRemittance).toHaveBeenLastCalledWith({ ...body, senderAddress: BOB });
  });

  it('still replays the cached response to the sender who created it', async () => {
    mockCreateRemittance.mockResolvedValue({ id: 'alice-new-remittance', senderId: ALICE });

    await request(app)
      .post('/api/remittances')
      .set(as(ALICE))
      .set('Idempotency-Key', 'shared-key-2')
      .send(body);
    await flushFinishHandlers();

    const replay = await request(app)
      .post('/api/remittances')
      .set(as(ALICE))
      .set('Idempotency-Key', 'shared-key-2')
      .send(body);

    expect(replay.status).toBe(201);
    expect(replay.headers['x-idempotent-replayed']).toBe('true');
    expect(replay.body.data.id).toBe('alice-new-remittance');
    expect(mockCreateRemittance).toHaveBeenCalledTimes(1);
  });

  it('derives the sender from the JWT, so a body cannot create on behalf of another wallet', async () => {
    mockCreateRemittance.mockResolvedValue({ id: 'x', senderId: ALICE });

    const res = await request(app)
      .post('/api/remittances')
      .set(as(ALICE))
      .send({ ...body, senderAddress: BOB });

    expect(res.status).toBe(201);
    expect(mockCreateRemittance).toHaveBeenCalledWith(
      expect.objectContaining({ senderAddress: ALICE }),
    );
  });
});
