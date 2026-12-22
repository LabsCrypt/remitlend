import express from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = 'test-jwt-secret-min-32-chars-long!!';
process.env.STELLAR_NETWORK = 'testnet';

const BORROWER = Keypair.random();
const OTHER_WALLET = Keypair.random();
const RECIPIENT = Keypair.random();

const mockQuery = jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>>();
await jest.unstable_mockModule('../db/connection.js', () => ({
  withAdvisoryLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
  default: { query: mockQuery },
  query: mockQuery,
  getClient: jest.fn(),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
}));

await jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
    get: jest.fn<() => Promise<null>>().mockResolvedValue(null),
    set: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    setNotExists: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    delete: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));

// Never reached: every case below is rejected by envelope validation first.
const mockSubmitSignedTx = jest.fn<() => Promise<{ txHash: string; status: string }>>();
await jest.unstable_mockModule('../services/sorobanService.js', () => ({
  sorobanService: {
    submitSignedTx: mockSubmitSignedTx,
  },
}));

const { default: loanRoutes } = await import('../routes/loanRoutes.js');
const { errorHandler } = await import('../middleware/errorHandler.js');

const app = express();
app.use(express.json());
app.use('/api/loans', loanRoutes);
app.use(errorHandler);

const token = (publicKey: string): string =>
  jwt.sign(
    { publicKey, role: 'borrower', scopes: ['read:loans', 'write:loans'] },
    process.env.JWT_SECRET!,
    { algorithm: 'HS256', expiresIn: '1h' },
  );

const buildXdr = (options: {
  source: Keypair;
  passphrase?: string;
  sign?: boolean;
}): string => {
  const account = new Account(options.source.publicKey(), '12345');
  const tx = new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: options.passphrase ?? Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: RECIPIENT.publicKey(),
        asset: Asset.native(),
        amount: '1',
      }),
    )
    .setTimeout(30)
    .build();
  if (options.sign !== false) {
    tx.sign(options.source);
  }
  return tx.toXDR();
};

const submit = (signedTxXdr: string) =>
  request(app)
    .post('/api/loans/submit')
    .set('Authorization', `Bearer ${token(BORROWER.publicKey())}`)
    .send({ signedTxXdr });

describe('POST /api/loans/submit signed envelope validation (#2384)', () => {
  it('rejects an unsigned envelope with 400', async () => {
    const res = await submit(buildXdr({ source: BORROWER, sign: false }));

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(mockSubmitSignedTx).not.toHaveBeenCalled();
  });

  it('rejects an envelope signed for the wrong network with 400', async () => {
    const res = await submit(buildXdr({ source: BORROWER, passphrase: Networks.PUBLIC }));

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(mockSubmitSignedTx).not.toHaveBeenCalled();
  });

  it('rejects an envelope whose source does not match the authenticated wallet with 400', async () => {
    const res = await submit(buildXdr({ source: OTHER_WALLET }));

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(mockSubmitSignedTx).not.toHaveBeenCalled();
  });
});
