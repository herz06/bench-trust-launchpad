/**
 * What the page tells a member when a trade didn't go through, in the words
 * of the AMM the token is on. Where a program refused a trade, all the page
 * has is the number of that program's error, and each AMM numbers its own:
 * the same number can stand for a price that moved on one and for something
 * else on another. So the words are picked by the token's AMM, never by the
 * number alone.
 *
 * Every token is on DAMM v2 today: app/lib/trade/errors.ts, which knows
 * DAMM v2's numbers.
 *
 * No server-only code: it runs in a browser.
 */
import { tradeErrorMessage } from "../trade/errors";
import type { AmmKind } from "./venue";

/** What to tell the member about a trade that failed, on a token whose pool is on `amm`. */
export function tradeErrorMessageOn(error: unknown, amm: AmmKind): string {
  switch (amm) {
    case "damm":
      return tradeErrorMessage(error);
    case "dlmm":
      // PLACEHOLDER until DLMM Pro's trading lands (docs-index.md, step 11,
      // part 8): no DLMM Pro token can be traded yet (trade/chain.ts reads
      // none), and DAMM v2's words would be wrong for DLMM Pro's numbers.
      return "The trade couldn't be made. Nothing was sent.";
  }
}
