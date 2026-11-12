import { TOTAL_SUPPLY } from "../launch-template";
import type { MarketPull } from "./types";

/**
 * What a token's page works out in the browser from what the routes give
 * (app/components/site/token-view.tsx). Pure, so the page only draws it.
 */

/**
 * The share of the fixed supply that `baseUnits` are, as a page writes it:
 * "3.79%", rounded down to hundredths of a percent; "<0.01%" for less than
 * that; "0%" for none. "—" if it is no amount.
 *
 * A token's page must show the share its trusted sale bought
 * (docs/creator-withdrawal-model.md, Template, Transparency).
 */
export function supplyShareLabel(baseUnits: string): string {
  if (!/^[0-9]+$/.test(baseUnits)) return "—";
  const tokens = BigInt(baseUnits);
  if (tokens === 0n) return "0%";
  const hundredths = (tokens * 10_000n) / TOTAL_SUPPLY;
  if (hundredths === 0n) return "<0.01%";
  const rest = (hundredths % 100n).toString().padStart(2, "0");
  return `${hundredths / 100n}.${rest}%`;
}

/**
 * A token's pulls as its page lists them: the newest first. Null while
 * Bench's record of them can't be read.
 */
export function pullsNewestFirst(
  history: readonly MarketPull[] | null
): MarketPull[] | null {
  if (history === null) return null;
  return [...history].sort(
    (a, b) => b.at - a.at || (b.number ?? 0) - (a.number ?? 0)
  );
}
