import { jest, describe, it, expect, beforeAll, beforeEach } from '@jest/globals';

let mockQuery: jest.MockedFunction<
  (text: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>
>;
let hasUnresolvedLedgerGaps: (contract: string) => Promise<boolean>;

const TEST_CONTRACT_ID = 'CONTRACT001';

beforeAll(async () => {
  mockQuery = jest
    .fn<(...args: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>>()
    .mockResolvedValue({ rows: [], rowCount: 0 } as never);

  jest.unstable_mockModule('../../db/connection.js', () => ({
    withAdvisoryLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
    query: mockQuery,
    getClient: jest.fn(),
    closePool: jest.fn(),
    withTransaction: jest.fn(),
    TRANSIENT_ERROR_CODES: new Set(['08006', '57P01', '40001']),
  }));

  jest.unstable_mockModule('../ledgerCheckpoints.js', () => ({
    hasUnresolvedLedgerGaps,
  }));

  const mod = await import('../ledgerCheckpoints.js');
  hasUnresolvedLedgerGaps = (
    mod as unknown as { hasUnresolvedLedgerGaps: typeof hasUnresolvedLedgerGaps }
  ).hasUnresolvedLedgerGaps;
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('hasUnresolvedLedgerGaps', () => {
  it('returns true when the contract has a suspect ledger range', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('has_suspect')) {
        return { rows: [{ has_suspect: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    await expect(hasUnresolvedLedgerGaps(TEST_CONTRACT_ID)).resolves.toBe(true);
  });

  it('returns false when no suspect ranges exist for the contract', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('has_suspect')) {
        return { rows: [{ has_suspect: false }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    await expect(hasUnresolvedLedgerGaps(TEST_CONTRACT_ID)).resolves.toBe(false);
  });

  it('fails open (returns false) when the checkpoint query throws', async () => {
    mockQuery.mockImplementation(async () => {
      throw new Error('connection refused');
    });

    await expect(hasUnresolvedLedgerGaps(TEST_CONTRACT_ID)).resolves.toBe(false);
  });

  it('returns false for an empty contract string', async () => {
    await expect(hasUnresolvedLedgerGaps('')).resolves.toBe(false);
  });
});
