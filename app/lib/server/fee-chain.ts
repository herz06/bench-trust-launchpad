import "server-only";
import type { Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS, findBenchFeesPda } from "../../generated/bench";
import { unclaimedFees } from "../claim-fees/claimable";
import { previewFees, type FeePreview } from "../claim-fees/preview";
import { decodeDammPool, decodeDammPosition } from "../damm-pool";
import {
  findDlmmTokenAccounts,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import { dlmmFeeAccountsOf, dlmmFeesOf } from "../dlmm/fee-read";
import { DAMM_V2_PROGRAM_ADDRESS } from "../launch-addresses";
import { findPullAccounts } from "../pull/accounts";
import type { AccountReader } from "./token-chain";

/**
 * What a fee claim or a collection would move for one live token, read from
 * the chain (docs/creator-withdrawal-model.md, Requirement 5 and Fees). The
 * owner's claim and Bench's collection in the settle job both decide from
 * this before anything is signed or paid for.
 */
export type FeeState = FeePreview & {
  /** The rent minimum of an account without data, which the numbers use. */
  rentMinimum: bigint;
  /**
   * Only on DLMM Pro, only where it is so: DLMM Pro opened the token's pool
   * (app/lib/dlmm/pool.ts: dlmmPoolOpened). Bench's program claims none of
   * its fees any more: it refuses every collection of it for good, and the
   * owner's claim pays only what waits in the token's SOL vault. The
   * numbers are then those of no fees: `owner` is what waits.
   */
  opened?: true;
};

/**
 * The chain answered, but a DLMM Pro token's pool and position don't read
 * as its own (app/lib/dlmm/fee-read.ts): what a change of Meteora's to the
 * pool could leave, rewards added to it for example, not a read that
 * failed. Bench's settle job counts such a token on its own and goes on
 * collecting from the others (launcher.ts). Its message names no address.
 */
export class UnrecognizedPoolError extends Error {
  constructor() {
    super("The token's pool and position don't read as its own");
    this.name = "UnrecognizedPoolError";
  }
}

/**
 * The same for a token on DLMM Pro (`dlmm`: the pool's accounts from the
 * token's DLMM Pro record): the pool, its two tick arrays and the position,
 * the token's SOL vault and the program's fee account, in one request.
 * Whatever Meteora's operators switched off in the pool, its fees are read
 * (app/lib/dlmm/pool.ts: dlmmPoolPaused). Throws `UnrecognizedPoolError` if
 * the accounts don't read as this token's pool and position; its errors
 * name no address.
 */
async function readDlmmFeeState(
  reader: Pick<AccountReader, "getAccounts" | "minimumBalance">,
  token: { owner: Address; mint: Address; dlmm: DlmmPoolAccounts },
  programAddress: Address
): Promise<FeeState> {
  const bench = await findDlmmTokenAccounts(token, programAddress);
  const [benchFeesAddress] = await findBenchFeesPda({ programAddress });
  const [
    [pool, floorTickArray, topTickArray, position, saleVault, benchFees],
    rentMinimum,
  ] = await Promise.all([
    reader.getAccounts([
      ...dlmmFeeAccountsOf(token.dlmm),
      bench.saleVault,
      benchFeesAddress,
    ]),
    reader.minimumBalance(0),
  ]);
  // DLMM Pro never closes a pool or a position Bench's program holds: an
  // answer without one isn't a reading of them.
  if (!pool || !position)
    throw new Error("The token's pool or position isn't in the answer");
  const fees = dlmmFeesOf({
    address: token.dlmm.pool,
    mint: token.mint,
    bench: {
      tokenState: bench.tokenState,
      reserveX: token.dlmm.reserveX,
      reserveY: token.dlmm.reserveY,
    },
    pool,
    floorTickArray,
    topTickArray,
    position,
  });
  if (!fees) throw new UnrecognizedPoolError();
  return {
    ...previewFees({
      fees: fees.opened ? 0n : fees.lamports,
      saleVaultLamports: saleVault?.lamports ?? 0n,
      benchFeesLamports: benchFees?.lamports ?? 0n,
      rentMinimum,
    }),
    rentMinimum,
    ...(fees.opened ? { opened: true as const } : {}),
  };
}

/**
 * Reads the token's pool, the program's position in it, the token's SOL vault
 * and the program's fee account at "confirmed", and works out what
 * `claim_fees` and `collect_fees` would move right now.
 *
 * The four accounts come from one request, so they are one moment of the
 * chain. Read one by one, a position could be answered from a later slot
 * than its pool (two nodes behind one RPC URL): just after a claim, its
 * checkpoint would then be ahead of the pool's counter, and the fees would
 * come out as an absurd amount.
 *
 * `pool` is the one in the token's launch record. Throws if the pool or the
 * position isn't DAMM v2's, or the position belongs to another pool; its
 * errors name no address.
 */
export async function readFeeState(
  reader: Pick<AccountReader, "getAccounts" | "minimumBalance">,
  token: {
    owner: Address;
    mint: Address;
    pool: Address;
    /** A token on DLMM Pro: its pool's accounts, from its DLMM Pro record (launch-chain.ts: readTokenVenue). */
    dlmm?: DlmmPoolAccounts | null;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<FeeState> {
  if (token.dlmm)
    return await readDlmmFeeState(
      reader,
      { owner: token.owner, mint: token.mint, dlmm: token.dlmm },
      programAddress
    );
  const accounts = await findPullAccounts(token, { programAddress });
  const [[pool, position, saleVault, benchFees], rentMinimum] =
    await Promise.all([
      reader.getAccounts([
        token.pool,
        accounts.position,
        accounts.saleVault,
        accounts.benchFees,
      ]),
      reader.minimumBalance(0),
    ]);
  if (!pool || pool.owner !== DAMM_V2_PROGRAM_ADDRESS)
    throw new Error("The token's pool isn't a DAMM v2 account");
  if (!position || position.owner !== DAMM_V2_PROGRAM_ADDRESS)
    throw new Error("The token's position isn't a DAMM v2 account");
  const decoded = decodeDammPosition(position.data);
  if (decoded.pool !== token.pool)
    throw new Error("The position belongs to another pool");
  return {
    ...previewFees({
      // What the position hasn't claimed, as DAMM v2 counts it.
      fees: unclaimedFees(decodeDammPool(pool.data), decoded).lamports,
      saleVaultLamports: saleVault?.lamports ?? 0n,
      benchFeesLamports: benchFees?.lamports ?? 0n,
      rentMinimum,
    }),
    rentMinimum,
  };
}
