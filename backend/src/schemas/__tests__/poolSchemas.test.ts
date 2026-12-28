import { describe, expect, it } from '@jest/globals';
import { Keypair } from '@stellar/stellar-sdk';
import { buildPoolTransactionSchema, emergencyWithdrawSchema } from '../poolSchemas.js';

const depositorPublicKey = Keypair.random().publicKey();
const token = Keypair.random().publicKey();

describe.each([
  {
    name: 'buildPoolTransactionSchema',
    schema: buildPoolTransactionSchema,
    body: { depositorPublicKey, token, amount: 100 },
  },
  {
    name: 'emergencyWithdrawSchema',
    schema: emergencyWithdrawSchema,
    body: { depositorPublicKey, token, shares: 100 },
  },
])('$name minAssetsOut', ({ schema, body }) => {
  it.each([99.5, 0.25, 100, 0])('accepts %p and keeps it unchanged', (minAssetsOut) => {
    expect(schema.parse({ ...body, minAssetsOut })).toEqual({ ...body, minAssetsOut });
  });

  it('stays optional', () => {
    expect(schema.parse(body)).toEqual(body);
  });

  it.each([-1, -0.5, '99.5', Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects %p and reports the minAssetsOut field',
    (minAssetsOut) => {
      const result = schema.safeParse({ ...body, minAssetsOut });

      expect(result.success).toBe(false);
      expect(result.error?.issues.map((issue) => issue.path)).toEqual([['minAssetsOut']]);
    },
  );
});
