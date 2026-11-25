/**
 * What a pull costs the owner's wallet (transactions.ts): the fee and what
 * the wallet must hold. That the pull's transaction decodes back to the
 * shape the relay accepts is app/lib/dlmm/pull.test.ts's. No network:
 *   bun test app/lib/pull
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_TIP_LAMPORTS } from "./jito";
import {
  LAMPORTS_PER_SIGNATURE,
  PULL_FEE_LAMPORTS,
  pullWalletNeeds,
} from "./transactions";

describe("what a pull costs the owner's wallet", () => {
  test("the fee: three signatures at 5,000 lamports, the owner's, bench_payer's and the passkey check's", () => {
    expect(LAMPORTS_PER_SIGNATURE).toBe(5_000n);
    expect(PULL_FEE_LAMPORTS).toBe(15_000n);
  });

  test("what the wallet must hold: its minimum, the fee and the tip", () => {
    expect(pullWalletNeeds({ walletMinimum: 650_240n, tipLamports: 0n })).toBe(
      665_240n
    );
    expect(
      pullWalletNeeds({
        walletMinimum: 650_240n,
        tipLamports: DEFAULT_TIP_LAMPORTS,
      })
    ).toBe(765_240n);
    expect(
      pullWalletNeeds({ walletMinimum: 890_880n, tipLamports: 1_000n })
    ).toBe(906_880n);
  });
});
