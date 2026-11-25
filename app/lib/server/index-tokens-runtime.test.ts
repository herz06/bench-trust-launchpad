/**
 * index-tokens-runtime.ts, `readFinalizedVaults`: a pool's two vaults, read
 * out of the pool's account by the AMM that owns it, on accounts that are
 * no pool. No network: the chain's history is a fake.
 * (index-tokens-runtime.dlmm.test.ts holds DLMM Pro's own pools.)
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { bytes, stateNamed } from "../dlmm/test-pools";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import type { FinalizedAccount } from "./chain-history";
import { readFinalizedVaults } from "./index-tokens-runtime";

const POOL = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;

/** A DLMM Pro pool account's data, as Meteora's SDK wrote it (sdk-parity.vectors.json). */
const poolData = bytes(stateNamed("fresh").pool);

/** The chain's finalized history with `account` at POOL, and what was asked of it. */
function historyWith(account: FinalizedAccount | null) {
  const asked: Address[] = [];
  return {
    asked,
    account: async (address: Address) => {
      asked.push(address);
      return address === POOL ? account : null;
    },
  };
}

describe("a pool's two vaults, at finalized", () => {
  test("an account of another program is no pool, whatever its data", async () => {
    for (const owner of [BENCH_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS])
      expect(
        await readFinalizedVaults(historyWith({ owner, data: poolData }), POOL)
      ).toBeNull();
  });
});
