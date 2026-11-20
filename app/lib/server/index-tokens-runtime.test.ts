/**
 * index-tokens-runtime.ts, `readFinalizedVaults`: a pool's two vaults, read
 * out of the pool's account by the AMM that owns it. On a pool account the
 * program's own test recorded
 * (anchor/programs/bench/tests/fixtures/quote.vectors.json) and on accounts
 * that are no pool. No network: the chain's history is a fake.
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import { getAddressDecoder, getBase64Encoder, type Address } from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { decodeDammPool } from "../damm-pool";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import type { FinalizedAccount } from "./chain-history";
import { readFinalizedVaults } from "./index-tokens-runtime";

const POOL = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;

/** A real DAMM v2 pool account's data, as the Rust test recorded it. */
const poolData = new Uint8Array(
  getBase64Encoder().encode(
    golden.vectors.find((one) => one.note === "1 SOL: sell half back")!.pool
  )
);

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
  test("a DAMM v2 pool: the vault of its token A holds the token, the vault of its token B the SOL", async () => {
    const history = historyWith({
      owner: DAMM_V2_PROGRAM_ADDRESS,
      data: poolData,
    });
    const vaults = await readFinalizedVaults(history, POOL);
    // Where DAMM v2's pool account keeps them, read apart from the decoder:
    // the two mints at bytes 168 and 200, their vaults at 232 and 264.
    const key = (at: number) =>
      getAddressDecoder().decode(poolData.subarray(at, at + 32));
    expect(key(200)).toBe(WSOL_MINT_ADDRESS);
    expect(vaults).toEqual({ tokenVault: key(232), solVault: key(264) });
    expect(vaults?.tokenVault).not.toBe(vaults?.solVault);
    const pool = decodeDammPool(poolData);
    expect(vaults).toEqual({
      tokenVault: pool.tokenAVault,
      solVault: pool.tokenBVault,
    });
    // One read of the pool's account, and nothing else.
    expect(history.asked).toEqual([POOL]);
  });

  test("an account of another program is no pool, whatever its data", async () => {
    for (const owner of [BENCH_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS])
      expect(
        await readFinalizedVaults(historyWith({ owner, data: poolData }), POOL)
      ).toBeNull();
  });

  test("an account of DAMM v2 that isn't a pool, and no account at all: null, and nothing thrown", async () => {
    const notAPool = [
      // Another of DAMM v2's accounts: a pool's size with another discriminator.
      Uint8Array.from(poolData, (byte, at) => (at < 8 ? byte ^ 0xff : byte)),
      // Cut short, and empty.
      poolData.slice(0, poolData.length - 1),
      new Uint8Array(0),
    ];
    for (const data of notAPool)
      expect(
        await readFinalizedVaults(
          historyWith({ owner: DAMM_V2_PROGRAM_ADDRESS, data }),
          POOL
        )
      ).toBeNull();
    expect(await readFinalizedVaults(historyWith(null), POOL)).toBeNull();
  });
});
