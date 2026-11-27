import { describe, expect, test } from "bun:test";
import { address, type Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import type { WalletAccount } from "../chain/plain-wallet";
import {
  CLAIM_MIN_PAYOUT_LAMPORTS,
  claimRefusal,
  previewFees,
  walletCanTake,
} from "./preview";

/** The rent minimum of an account without data, as on devnet and mainnet on 2026-11-10. */
const RENT = 650_240n;
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

/** The owner's wallet holding `lamports`: a plain wallet, an account of the System Program without data. */
const holding = (lamports: bigint): WalletAccount => ({
  owner: SYSTEM_PROGRAM,
  lamports,
  data: new Uint8Array(),
});
/** The owner's wallet changed by a signature of its key: an account of `owner` with `size` bytes of data. */
const changed = (
  owner: Address,
  size: number,
  lamports = 5n * RENT
): WalletAccount => ({ owner, lamports, data: new Uint8Array(size) });
/** The three ways a wallet's key can change it: handed to another program, given data, made a nonce account. */
const NOT_PLAIN = [
  changed(BENCH_PROGRAM_ADDRESS, 0),
  changed(SYSTEM_PROGRAM, 10),
  changed(SYSTEM_PROGRAM, 80),
];

const preview = (
  fees: bigint,
  saleVaultLamports = RENT,
  benchFeesLamports = RENT
) =>
  previewFees({
    // What the position hasn't claimed, as DLMM Pro counts it
    // (app/lib/dlmm/claimable.test.ts holds that count).
    fees,
    saleVaultLamports,
    benchFeesLamports,
    rentMinimum: RENT,
  });

describe("previewFees", () => {
  test("splits the position's fees in half, the odd lamport to the owner", () => {
    expect(preview(12_000_000n)).toEqual({
      fees: 12_000_000n,
      bench: 6_000_000n,
      waiting: 0n,
      owner: 6_000_000n,
    });
    expect(preview(12_000_001n)).toEqual({
      fees: 12_000_001n,
      bench: 6_000_000n,
      waiting: 0n,
      owner: 6_000_001n,
    });
    expect(preview(1n)).toEqual({
      fees: 1n,
      bench: 0n,
      waiting: 0n,
      owner: 1n,
    });
  });

  test("nothing owed and nothing waiting is nothing for anyone", () => {
    expect(preview(0n)).toEqual({
      fees: 0n,
      bench: 0n,
      waiting: 0n,
      owner: 0n,
    });
  });

  test("what waits in the SOL vault above its rent minimum is the owner's", () => {
    // After a collection: the owner's half of earlier fees waits there.
    expect(preview(0n, RENT + 5_000_000n)).toEqual({
      fees: 0n,
      bench: 0n,
      waiting: 5_000_000n,
      owner: 5_000_000n,
    });
    // With newer fees on top: Bench gets half of those only.
    expect(preview(2_000_000n, RENT + 5_000_000n)).toEqual({
      fees: 2_000_000n,
      bench: 1_000_000n,
      waiting: 5_000_000n,
      owner: 6_000_000n,
    });
  });

  test("a SOL vault at or below its rent minimum holds nothing for the owner", () => {
    expect(preview(10n, RENT).waiting).toBe(0n);
    expect(preview(10n, RENT - 1n).waiting).toBe(0n);
    expect(preview(10n, 0n).waiting).toBe(0n);
  });

  test("without a fee account, a half below the rent minimum is the owner's", () => {
    // No treasury was ever set: the account doesn't exist.
    expect(preview(12_000n, RENT, 0n)).toEqual({
      fees: 12_000n,
      bench: 0n,
      waiting: 0n,
      owner: 12_000n,
    });
    // A half that reaches the minimum creates it.
    expect(preview(2n * RENT, RENT, 0n)).toEqual({
      fees: 2n * RENT,
      bench: RENT,
      waiting: 0n,
      owner: RENT,
    });
  });
});

describe("walletCanTake", () => {
  test("an empty wallet takes a payout only from the rent minimum on", () => {
    expect(walletCanTake(RENT - 1n, holding(0n), RENT)).toBe(false);
    expect(walletCanTake(RENT, holding(0n), RENT)).toBe(true);
    expect(walletCanTake(RENT + 1n, holding(0n), RENT)).toBe(true);
    // A wallet that never held a lamport isn't on the chain at all.
    expect(walletCanTake(RENT - 1n, null, RENT)).toBe(false);
    expect(walletCanTake(RENT, null, RENT)).toBe(true);
  });

  test("a wallet that holds SOL takes any payout", () => {
    expect(walletCanTake(1n, holding(RENT), RENT)).toBe(true);
    expect(walletCanTake(1n, holding(5n * RENT), RENT)).toBe(true);
  });

  test("what the wallet holds counts towards the minimum", () => {
    expect(walletCanTake(100n, holding(RENT - 100n), RENT)).toBe(true);
    expect(walletCanTake(100n, holding(RENT - 101n), RENT)).toBe(false);
  });

  test("a wallet that isn't plain any more takes nothing, whatever it holds", () => {
    for (const wallet of NOT_PLAIN) {
      expect(walletCanTake(1n, wallet, RENT)).toBe(false);
      expect(walletCanTake(100n * RENT, wallet, RENT)).toBe(false);
    }
  });
});

describe("claimRefusal", () => {
  test("nothing to pay is refused first, whatever the wallet holds", () => {
    expect(claimRefusal(0n, holding(0n), RENT)).toBe("nothing_to_claim");
    expect(claimRefusal(0n, null, RENT)).toBe("nothing_to_claim");
    expect(claimRefusal(0n, holding(5n * RENT), RENT)).toBe("nothing_to_claim");
  });

  test("a payout that leaves the wallet below its rent minimum is refused, also above Bench's minimum", () => {
    expect(claimRefusal(RENT - 1n, holding(0n), RENT)).toBe("owner_below_rent");
    expect(claimRefusal(1n, null, RENT)).toBe("owner_below_rent");
    expect(claimRefusal(RENT, holding(0n), RENT)).toBeNull();
  });

  test("a payout below the fee Bench pays for a claim is refused, exactly that fee isn't", () => {
    expect(CLAIM_MIN_PAYOUT_LAMPORTS).toBe(10_000n);
    expect(claimRefusal(9_999n, holding(RENT), RENT)).toBe("below_minimum");
    expect(claimRefusal(1n, holding(RENT), RENT)).toBe("below_minimum");
    expect(claimRefusal(10_000n, holding(RENT), RENT)).toBeNull();
  });

  test("a wallet that isn't plain any more is refused before anything else, as the program does: whatever is owed and whatever it holds", () => {
    for (const wallet of NOT_PLAIN)
      for (const payout of [0n, 1n, 9_999n, RENT, 100n * RENT])
        expect(claimRefusal(payout, wallet, RENT)).toBe("owner_not_wallet");
    // An empty one too: no SOL put in would make the claim go through.
    expect(
      claimRefusal(RENT, changed(BENCH_PROGRAM_ADDRESS, 0, 0n), RENT)
    ).toBe("owner_not_wallet");
  });
});
