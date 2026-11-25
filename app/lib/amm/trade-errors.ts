/**
 * What the page tells a member when a trade didn't go through. Where DLMM
 * Pro refused a trade, all the page has is the number of its error, read
 * as DLMM Pro numbers its errors (app/lib/trade/errors.ts: dlmmRefusalOf).
 *
 * No server-only code: it runs in a browser.
 */
import { dlmmRefusalOf, tradeErrorMessageWith } from "../trade/errors";
import type { AmmKind } from "./venue";

/** What to tell the member about a trade that failed, on a token whose pool is on `amm`. */
export function tradeErrorMessageOn(error: unknown, amm: AmmKind): string {
  void amm;
  return tradeErrorMessageWith(error, dlmmRefusalOf);
}
