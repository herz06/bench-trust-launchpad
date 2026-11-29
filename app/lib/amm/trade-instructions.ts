/**
 * The instructions of one trade on a Bench token's pool. A member's browser
 * builds its trades here (app/lib/trade/client.ts): DLMM Pro's `swap`
 * (app/lib/dlmm/swap.ts), with the steps a trade needs around it
 * (app/lib/trade/instructions.ts: wrapTradeSwap) and the checks of the
 * amounts first.
 *
 * No server-only code and no Node API: it runs in a browser.
 */
import type { Instruction } from "@solana/kit";
import { swapTickArraysOf, type DlmmBenchPool } from "../dlmm/pool";
import { getDlmmSwapInstruction } from "../dlmm/swap";
import {
  assertTradeAmounts,
  findTradeWsolAccount,
  wrapTradeSwap,
  type TradeInput,
} from "../trade/instructions";
import type { TradePool } from "./trade";
import type { TokenVenue } from "./venue";

/**
 * The tick arrays a trade on a Bench pool names, as their indexes, in the
 * order the swap walks them.
 *
 * - A buy names the floor's, then the top's, wherever the price stands.
 *   DLMM Pro walks a buy up from the tick array the price is in when the
 *   trade lands, which may not be the one it was in when the trade was
 *   built: another trade can land first. Measured against mainnet's DLMM
 *   Pro (run 2 of the build, 2026-11-21): a buy naming both, the floor's
 *   first, lands with the price below the arrays' boundary, above it and
 *   across it; one naming the top's alone is refused once a sale has taken
 *   the price back below the boundary (6020), and one naming the floor's
 *   alone is refused above it. Meteora's SDK names the top's alone above
 *   the boundary, so a buy built on its rule could be refused for nothing
 *   but another member's sale.
 * - A sale names what Meteora's SDK names (app/lib/dlmm/pool.ts:
 *   swapTickArraysOf): the floor's, and the top's first where the pool was
 *   bought empty. Measured the same day: a sale naming the floor's lands
 *   from above the boundary and across it.
 */
function tickArraysOf(pool: DlmmBenchPool, side: "buy" | "sell"): number[] {
  return side === "buy"
    ? [pool.floor.tickArrayIndex, pool.top.tickArrayIndex]
    : swapTickArraysOf(pool, "sell");
}

/**
 * The instructions of one trade of `input` on the token at `venue`, in
 * order: DLMM Pro's `swap`, exact in, for at least `minimumOut` (1 or
 * more), between the member's associated token account and the trade's own
 * wrapped-SOL account (app/lib/trade/instructions.ts: findTradeWsolAccount),
 * with what that account and a private trade's tip need around it.
 *
 * `pool` is the pool as it was read for this trade (app/lib/trade/chain.ts).
 * DLMM Pro's swap names accounts that follow from where the pool's range
 * lies and where its price stands, and its own reserves.
 *
 * Rejects for an amount or a minimum that isn't between 1 and the largest
 * u64, and for a tip outside a trade's limits (app/lib/trade/instructions.ts:
 * assertTradeAmounts, wrapTradeSwap). And for another pool than the venue's.
 */
export async function getTradeInstructionsFor(
  venue: TokenVenue,
  pool: TradePool,
  input: TradeInput
): Promise<Instruction[]> {
  // The pool as the trade state read it must be the one the token's launch
  // record names, read as a Bench pool on DLMM Pro.
  if (pool.address !== venue.pool || pool.mint !== venue.mint)
    throw new Error("The pool isn't the token's own pool on DLMM Pro");
  assertTradeAmounts(input);
  const swap = await getDlmmSwapInstruction(pool, {
    trader: input.trader,
    side: input.side,
    amountIn: input.amountIn,
    minimumOut: input.minimumOut,
    referralAccount: input.referralAccount,
    tickArrayIndexes: tickArraysOf(pool, input.side),
    wsolAccount: await findTradeWsolAccount(
      input.trader.address,
      input.wsol.seed
    ),
    // A buy pays into the associated account, or into the member's other
    // account where another wallet holds that one (R-H-04-V1); a sale
    // sells from the one the trade names, if it names one.
    tokenAccount:
      input.side === "sell"
        ? input.tokenAccount
        : (input.buyInto?.account ?? undefined),
  });
  return wrapTradeSwap(venue.mint, input, swap);
}
