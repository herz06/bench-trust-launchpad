/**
 * The instructions of one trade on a Bench token's pool, built by the code
 * of the AMM the token is on. A member's browser builds its trades here
 * (app/lib/trade/client.ts); what a trade is made of, and what it refuses
 * to build, is each AMM's own to say.
 *
 * Every token is on DAMM v2 today: app/lib/trade/instructions.ts.
 *
 * No server-only code and no Node API: it runs in a browser.
 */
import type { Instruction } from "@solana/kit";
import { getTradeInstructions, type TradeInput } from "../trade/instructions";
import type { TradePool } from "./trade";
import type { TokenVenue } from "./venue";

/**
 * The instructions of one trade of `input` on the token at `venue`, in
 * order: the swap on the venue's AMM, with what wrapped SOL and a private
 * trade's tip need around it.
 *
 * `pool` is the pool as it was read for this trade, for an AMM whose swap
 * names accounts that follow from where the pool's price stands. DAMM v2's
 * names the same accounts wherever it stands, and takes no notice of it.
 *
 * Rejects as the AMM's own builder does: for an amount or a minimum that
 * isn't between 1 and the largest u64, and for a tip outside a trade's
 * limits (app/lib/trade/instructions.ts: getTradeInstructions).
 */
export function getTradeInstructionsFor(
  venue: TokenVenue,
  pool: TradePool,
  input: TradeInput
): Promise<Instruction[]> {
  switch (venue.amm) {
    case "damm":
      return getTradeInstructions(venue, input);
    case "dlmm":
      // PLACEHOLDER until DLMM Pro's trading lands (docs-index.md, step 11,
      // part 8): no DLMM Pro token can be traded yet (trade/chain.ts reads
      // none).
      return Promise.reject(new Error("This app can't trade on DLMM Pro yet"));
  }
}
