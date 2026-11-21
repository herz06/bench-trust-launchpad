/**
 * What the page tells a member when a trade didn't go through, in the words
 * of the AMM the token is on. Where a program refused a trade, all the page
 * has is the number of that program's error, and each AMM numbers its own:
 * the same number can stand for a price that moved on one and for something
 * else on another. So the words are picked by the token's AMM, never by the
 * number alone (app/lib/trade/errors.ts: dammRefusalOf, dlmmRefusalOf).
 *
 * No server-only code: it runs in a browser.
 */
import {
  dlmmRefusalOf,
  tradeErrorMessage,
  tradeErrorMessageWith,
} from "../trade/errors";
import type { AmmKind } from "./venue";

/** What to tell the member about a trade that failed, on a token whose pool is on `amm`. */
export function tradeErrorMessageOn(error: unknown, amm: AmmKind): string {
  switch (amm) {
    case "damm":
      return tradeErrorMessage(error);
    case "dlmm":
      return tradeErrorMessageWith(error, dlmmRefusalOf);
  }
}
