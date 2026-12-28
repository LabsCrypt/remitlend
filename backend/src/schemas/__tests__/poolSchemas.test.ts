import { describe, expect, it } from '@jest/globals';
import { Keypair } from '@stellar/stellar-sdk';
import { buildPoolTransactionSchema, emergencyWithdrawSchema } from '../poolSchemas.js';

const depositorPublicKey = Keypair.random().publicKey();
const token = Keypair.random().publicKey();

describe('pool schemas minAssetsOut', () => {
  it('accepts decimal minAssetsOut values for buildPoolTransactionSchema', () => {
    const result = buildPoolTransactionSchema.safeParse({
      depositorPublicKey,
      token,
      amount: 100,
      minAssetsOut: 99.5,
    });

    expect(result.success).toBe(true);
  });

  it('accepts decimal minAssetsOut values for emergencyWithdrawSchema', () => {
    const result = emergencyWithdrawSchema.safeParse({
      depositorPublicKey,
      token,
      shares: 10,
      minAssetsOut: 99.5,
    });

    expect(result.success).toBe(true);
  });

  it('still rejects negative minAssetsOut values', () => {
    expect(
      buildPoolTransactionSchema.safeParse({
        depositorPublicKey,
        token,
        amount: 100,
        minAssetsOut: -0.5,
      }).success,
    ).toBe(false);
    expect(
      emergencyWithdrawSchema.safeParse({
        depositorPublicKey,
        token,
        shares: 10,
        minAssetsOut: -0.5,
      }).success,
    ).toBe(false);
  });
});
