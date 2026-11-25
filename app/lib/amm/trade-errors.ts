/**
 * What the page tells a member when a trade didn't go through. Where DLMM
 * Pro refused a trade, all the page has is the number of its error, read
 * as DLMM Pro numbers its errors (app/lib/trade/errors.ts: dlmmRefusalOf).
 *
 * No server-only code: it runs in a browser.
 */
import { dlmmRefusalOf, tradeErrorMessageWith } from "../trade/errors";

/** What to tell the member about a trade that failed. */
export function tradeErrorMessageOn(error: unknown): string {
  return tradeErrorMessageWith(error, dlmmRefusalOf);
}
