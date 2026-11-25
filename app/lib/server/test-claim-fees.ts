import type { Address } from "@solana/kit";
import { SYSTEM_PROGRAM } from "./test-pull";
import { rentFor, type FakeChain } from "./test-token-chain";

/**
 * What the claim's server tests share (claim-fees-relay.test.ts,
 * claim-fees-handlers.test.ts, test-dlmm-claim-fees.ts): the rents a claim
 * meets, the fees a position owes unless a test says otherwise, and System
 * Program accounts that hold lamports.
 */

/** The rent minimum of an account without data. */
export const RENT = rentFor(0);
/** What bench_payer lends a claim: the rent of its wrapped-SOL account. */
export const WSOL_RENT = rentFor(165);
export const SOL = 1_000_000_000n;
/** What the position owes unless a test says otherwise: 6,000,001 lamports for the owner, 6,000,000 for Bench. */
export const FEES = 12_000_001n;

/** A System Program account without data that holds `lamports`. */
export function hold(chain: FakeChain, address: Address, lamports: bigint) {
  chain.set({
    address,
    owner: SYSTEM_PROGRAM,
    lamports,
    executable: false,
    data: new Uint8Array(),
  });
}
